import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { workBegin, workReady, workStopped } from "../scripts/worker.mjs";

const job = { issue: 7, inputs: { objectiveLabel: "pendulum:objective" } };
const closed = { issueData: { state: "closed" } };
const who = { holder: "pick" };

test("a stopped Objective holds the pick's lease when it records the stop", async () => {
  const st = {};
  const stops = [];
  const finish = async () => {};
  const result = await workStopped(job, st, closed, {
    takePick: async () => who,
    stoppedEnd: async (fields) => stops.push({ ...fields, leased: st.leased }),
    finish,
  });
  assert.equal(result, null);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].cause, "closed");
  assert.equal(stops[0].leased, who);
  assert.equal(stops[0].finish, finish);
});

test("a stopped Objective skips if taking the pick's lease fails", async () => {
  const exits = [];
  const result = await workStopped(job, {}, closed, {
    takePick: async () => { throw new Error("lease"); },
    finish: async (exit) => exits.push(exit),
  });
  assert.equal(result, null);
  assert.deepEqual(exits, ["skipped"]);
});

test("work passes the lease wait to its end", async () => {
  const waiting = { event: "lease", on: "other" };
  const calls = [];
  const result = await workBegin(job, {}, {}, {
    beginStage: async () => ({ ok: false, skip: "held", waiting }),
    finish: async (...args) => calls.push(args),
  });
  assert.equal(result, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "waiting");
  assert.equal(calls[0][4], waiting);
});

test("a quiet work skip is quiet by the time it finishes", async () => {
  const st = {};
  const calls = [];
  const result = await workBegin(job, st, {}, {
    beginStage: async () => ({ ok: false, skip: "route", quiet: true }),
    finish: async (exit) => calls.push([exit, st.quiet]),
  });
  assert.equal(result, null);
  assert.deepEqual(calls, [["skipped", true]]);
});

test("a built-ahead hold skips with the lease and PR already set and never starts renewals", async () => {
  const st = {};
  const startPr = { number: 8 };
  const calls = [];
  const result = await workBegin(job, st, { startPr, aheadHeld: true, built: { unread: true } }, {
    beginStage: async () => ({ ok: true, who }),
    keepLease: () => calls.push("renew"),
    finish: async (exit) => calls.push([exit, st.leased, st.pr]),
  });
  assert.equal(result, null);
  assert.deepEqual(calls, [["skipped", who, startPr]]);
});

test("work starts renewing its lease and returns the facts it began on", async () => {
  const st = { progress: {} };
  const begun = { ok: true, who };
  const stop = async () => {};
  const result = await workBegin(job, st, {}, { beginStage: async () => begun, keepLease: () => stop });
  assert.equal(result.begun, begun);
  assert.equal(st.stopLease, stop);
});

test("#1962: the worker names its comparison when taking the lease before checkout", async () => {
  const issueData = { sub_issues_summary: { total: 2, completed: 1 } };
  const st = { progress: {} };
  await workBegin(job, st, { issueData }, {
    beginStage: async (_repo, _issue, _stage, _token, { compares }) => ({ ok: true, who: { ...who, compares } }),
    keepLease: () => {},
  });
  assert.equal(st.leased.compares, true);
});

async function ready({ hold = null, noTools = null, agentError = null }) {
  const calls = [];
  const result = await workReady(job, { begun: { facts: { events: [] } }, agentError }, {
    labelTrust: () => async () => true,
    draftActivationHold: async () => hold,
    runnerToolsEnd: () => noTools,
    block: async (fields) => {
      calls.push(fields);
      if (noTools) throw new Error("write failed");
    },
    finish: async (exit) => calls.push(exit),
  });
  assert.equal(result, null);
  return calls;
}

test("a draft activation hold skips work", async () => {
  assert.deepEqual(await ready({ hold: "held" }), ["skipped"]);
});

test("work applies the runner's Block before finishing blocked even if writing it fails", async () => {
  const noTools = { exit: "blocked", reason: "tools", cause: "outage", stage: "outage", notify: null };
  assert.deepEqual(await ready({ noTools }), [noTools, "blocked"]);
});

test("work Blocks an agent user error at the doctor step", async () => {
  const calls = await ready({ agentError: { name: "agent" } });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cause, "setup");
  assert.equal(calls[0].stage, "doctor");
  assert.equal(calls[1], "blocked");
});
