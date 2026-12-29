import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { baseBranchBlock, reviewBegin, reviewCued, reviewUnready } from "../scripts/review.mjs";

const job = { issue: 7, inputs: { objectiveLabel: "pendulum:objective" } };
const pr = { number: 8, base: { ref: "main", repo: { default_branch: "main" } } };
const open = { state: "open", labels: [job.inputs.objectiveLabel] };

function ends(calls) {
  return {
    drop: async () => calls.push("drop"),
    block: async (fields) => calls.push(fields),
    finish: async (exit) => calls.push(exit),
  };
}

test("review Blocks an agent user error at the doctor step", async () => {
  const calls = [];
  const result = await reviewUnready({ pr, agentError: { name: "agent" } }, ends(calls));
  assert.equal(result, null);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cause, "setup");
  assert.equal(calls[0].stage, "doctor");
  assert.equal(calls[1], "blocked");
});

test("a draft PR loses the review label before review skips", async () => {
  const calls = [];
  const result = await reviewUnready({ pr: { ...pr, draft: true } }, ends(calls));
  assert.equal(result, null);
  assert.deepEqual(calls, ["drop", "skipped"]);
});

async function cued({ issueNow = open, hold = null, cue = true }) {
  const calls = [];
  const result = await reviewCued(job, { pr, issueNow, startNotes: [], startEvents: [], prEvents: [], byReady: false }, {
    ...ends(calls),
    labelTrust: () => async () => true,
    draftActivationHold: async () => hold,
    reviewCueTrusted: async () => cue,
  });
  assert.equal(result, null);
  return calls;
}

test("a stopped Objective loses the review label before review skips", async () => {
  assert.deepEqual(await cued({ issueNow: { state: "closed" } }), ["drop", "skipped"]);
});

test("a draft activation hold skips review with the label still on", async () => {
  assert.deepEqual(await cued({ hold: "held" }), ["skipped"]);
});

test("a review cue whose author could not be read keeps the label", async () => {
  assert.deepEqual(await cued({ cue: "unread" }), ["skipped"]);
});

test("a review cue from someone who cannot push loses the label before review skips", async () => {
  assert.deepEqual(await cued({ cue: false }), ["drop", "skipped"]);
});

test("review passes the lease wait to its end", async () => {
  const waiting = { event: "lease", on: "other" };
  const calls = [];
  const result = await reviewBegin(job, {}, { pr }, {
    beginStage: async () => ({ ok: false, skip: "held", waiting }),
    finish: async (...args) => calls.push(args),
  });
  assert.equal(result, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "waiting");
  assert.equal(calls[0][4], waiting);
});

test("a quiet review skip is quiet by the time it finishes", async () => {
  const st = {};
  const calls = [];
  const result = await reviewBegin(job, st, { pr }, {
    beginStage: async () => ({ ok: false, skip: "route", quiet: true }),
    finish: async (exit) => calls.push([exit, st.quiet]),
  });
  assert.equal(result, null);
  assert.deepEqual(calls, [["skipped", true]]);
});

const who = { holder: "review" };
const stopLease = async () => {};
const lease = {
  beginStage: async () => ({ ok: true, who }),
  keepLease: () => stopLease,
};

test("review applies the runner's Block without notification and finishes blocked even if writing it fails", async () => {
  const calls = [];
  const noTools = { exit: "blocked", reason: "tools", cause: "outage", stage: "outage", notify: null };
  const st = {};
  const result = await reviewBegin(job, st, { pr }, {
    ...lease,
    runnerToolsEnd: () => noTools,
    block: async (fields) => {
      calls.push(fields);
      throw new Error("write failed");
    },
    finish: async (exit) => calls.push(exit),
  });
  assert.equal(result, null);
  assert.deepEqual(calls, [noTools, "blocked"]);
  assert.equal(st.leased, who);
  assert.equal(st.stopLease, stopLease);
});

test("a PR off the default branch ends review with the base branch Block", async () => {
  const moved = { ...pr, base: { ...pr.base, ref: "other" } };
  const offBase = baseBranchBlock(moved);
  const calls = [];
  const result = await reviewBegin(job, {}, { pr: moved }, { ...lease, ...ends(calls), runnerToolsEnd: () => null });
  assert.equal(result, null);
  assert.deepEqual(calls, [{ reason: offBase.reason, cause: offBase.cause }, "blocked"]);
});
