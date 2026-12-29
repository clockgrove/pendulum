import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { authorGate } from "../scripts/lib/objective-trust.mjs";
import { reviewCapacity, reviewGates, reviewPlanGate } from "../scripts/review.mjs";

const trusted = { ok: true, issueData: { title: "Goal", body: "" }, labels: ["pendulum:harness:codex"], sha: "current" };
const chosen = { ok: true, inputs: { harness: "codex", reviewerHarness: "codex" }, labels: trusted.labels, hosts: [], foundation: true, choice: { harness: "codex" } };
const acct = { ok: true, account: null, note: "" };
const afterBlock = "2026-01-01T00:00:00Z";
const failed = [{ status: "FAIL", name: "login" }];

function stage(inputs = {}) {
  const calls = [];
  const st = { pr: { number: 8 }, reviewerUse: null };
  const job = { repo: { full: "o/r" }, issue: 7, inputs: { ...chosen.inputs, ...inputs }, progress: { runId: "run", ran: (ran) => { calls.push(ran.harness); }, billing: () => {} }, records: [], access: {}, tmp: {} };
  const applyExit = async (_repo, fields) => {
    calls.push(fields);
    return { exit: fields.exit, reason: fields.reason };
  };
  const on = {
    drop: async () => { calls.push("drop"); },
    finish: async (...args) => { calls.push(args); },
    gateExit: applyExit, applyExit, authorGate,
    choiceGate: async () => chosen,
    accountGate: async () => acct,
    credentialChecks: async () => [],
    stageStart: async () => ({ ok: true, afterBlock, spent: null }),
  };
  return { job, st, on, calls };
}

function refusal(on, value) {
  return async ({ before, apply }) => {
    assert.equal(before, on.drop);
    assert.equal(apply, on.gateExit);
    await before();
    return value;
  };
}

test("review drops the label and blocks on untrusted text", async () => {
  const { job, st, on, calls } = stage();
  const textTrust = { ok: false, reason: "author" };
  assert.equal(await reviewGates(job, st, { textTrust }, on), null);
  assert.equal(st.chosenLabels, undefined);
  assert.equal(calls[1].stage, "author");
  assert.equal(calls[1].pr, st.pr);
  assert.deepEqual(calls, ["drop", calls[1], ["blocked", textTrust.reason]]);
});

test("a refused review choice drops the label before the end", async () => {
  const { job, st, on, calls } = stage();
  const choice = { ok: false, reason: "choice" };
  on.choiceGate = refusal(on, choice);
  assert.equal(await reviewGates(job, st, { textTrust: trusted }, on), null);
  assert.equal(st.chosenLabels, undefined);
  assert.deepEqual(calls, ["drop", ["blocked", choice.reason]]);
});

test("review waits on the account labels without dropping the cue", async () => {
  const { job, st, on, calls } = stage();
  const account = { ok: false, wait: "two accounts" };
  on.accountGate = async () => account;
  assert.equal(await reviewGates(job, st, { textTrust: trusted }, on), null);
  assert.equal(st.chosenLabels, chosen.labels);
  assert.deepEqual(calls, [["waiting", account.wait, null, null, { event: "account-labels" }]]);
});

test("review drops the label and blocks on an account refusal", async () => {
  const { job, st, on, calls } = stage();
  const account = { ok: false, reason: "account" };
  on.accountGate = refusal(on, account);
  assert.equal(await reviewGates(job, st, { textTrust: trusted }, on), null);
  assert.equal(st.chosenLabels, chosen.labels);
  assert.deepEqual(calls, ["drop", ["blocked", account.reason]]);
});

test("review hands on the trusted text, choice, account and live label check", async () => {
  const { job, st, on } = stage({ harness: "claude" });
  on.getIssue = async () => ({ labels: chosen.labels });
  const result = await reviewGates(job, st, { textTrust: trusted }, on);
  assert.equal(result.trusted, trusted);
  assert.equal(result.issueData, trusted.issueData);
  assert.equal(result.chosen, chosen);
  assert.equal(result.acct, acct);
  assert.equal(result.foundation, true);
  assert.equal(job.inputs.harness, chosen.inputs.harness);
  assert.equal(st.chosenLabels, chosen.labels);
  assert.equal(await result.choiceUnchanged(), true);
  st.chosenLabels = [];
  assert.equal(await result.choiceUnchanged(), false);
});

test("a named reviewer without a credential blocks before the work login check", async () => {
  const { job, st, on, calls } = stage({ reviewerHarness: "claude", reviewerFrom: "label" });
  on.credentialChecks = async ({ inputs }) => {
    assert.equal(inputs.harness, "claude");
    return failed;
  };
  assert.equal(await reviewCapacity(job, st, { chosen, acct }, on), null);
  assert.equal(st.reviewerUse, null);
  const block = calls[1];
  assert.equal(block.stage, "doctor");
  assert.equal(block.cause, "setup");
  assert.equal(block.pr, st.pr);
  assert.deepEqual(calls, ["drop", block, ["blocked", block.reason]]);
});

test("review drops the label and applies the work credential Block before finishing", async () => {
  const { job, st, on, calls } = stage();
  on.credentialChecks = async () => failed;
  assert.equal(await reviewCapacity(job, st, { chosen, acct }, on), null);
  assert.equal(st.limits, null);
  const block = calls[2];
  assert.equal(block.stage, "doctor");
  assert.equal(block.exit, "blocked");
  assert.equal(block.pr, st.pr);
  assert.deepEqual(calls, [job.inputs.harness, "drop", block, ["blocked", block.reason]]);
});

test("review records the prior Block when the cap stops it", async () => {
  const { job, st, on, calls } = stage();
  const capped = { ok: false, reason: "cap", spent: { usd: 5 }, since: null, afterBlock };
  on.stageStart = refusal(on, capped);
  assert.equal(await reviewCapacity(job, st, { chosen, acct }, on), null);
  assert.equal(st.afterBlock, afterBlock);
  assert.deepEqual(calls, [job.inputs.harness, "drop", ["blocked", capped.reason]]);
});

test("the default reviewer gives way in the original inputs when its login fails", async () => {
  const { job, st, on } = stage({ reviewerHarness: "claude", reviewerFrom: "default" });
  const { inputs } = job;
  on.credentialChecks = async ({ inputs: asked }) => asked.harness === "claude" ? failed : [];
  const result = await reviewCapacity(job, st, { chosen, acct }, on);
  assert.equal(inputs.reviewerHarness, inputs.harness);
  assert.equal(result.split, false);
  assert.equal(st.reviewerUse, null);
  assert.equal(st.afterBlock, afterBlock);
});

test("a split review hands on the environment used for its version and records its harness", async () => {
  const { job, st, on } = stage({ reviewerHarness: "claude", reviewerFrom: "setting" });
  on.harnessVersion = () => "1.2.3";
  const result = await reviewCapacity(job, st, { chosen, acct }, on);
  assert.equal(result.split, true);
  assert.equal(st.reviewerUse.harness, job.inputs.reviewerHarness);
  assert.equal(st.reviewerUse.env, result.reviewerBaseEnv);
  assert.equal(st.reviewerUse.version, "1.2.3");
  assert.equal(st.limits, null);
  assert.equal(st.afterBlock, afterBlock);
});

const found = { trusted, split: true, reviewsNow: [] };

test("a changed plan drops the review label and blocks", async () => {
  const { job, st, on, calls } = stage({ decisionRoute: "off" });
  const changed = { ok: false, state: "changed", reason: "changed", record: null };
  on.planGate = refusal(on, changed);
  assert.equal(await reviewPlanGate(job, st, found, on), null);
  assert.equal(st.sandboxCheck.off, "route-off");
  assert.deepEqual(calls, ["drop", ["blocked", changed.reason]]);
});

test("review carries the initial reviews and the edit check uses the later harness environment", async () => {
  const { job, st, on } = stage({ workReviewerModel: "work", reviewerModel: "other" });
  const planned = { ok: true, state: "same", record: { sha256: trusted.sha } };
  const env = { TEST_KEY: "early" };
  let judged = null;
  on.planGate = async ({ check, text }) => { judged = text; await check(); return planned; };
  on.credentialEnv = async () => ({ env, billing: "api", basis: "test" });
  const result = await reviewPlanGate(job, st, found, on);
  assert.equal(result.planned, planned);
  assert.deepEqual(judged, { title: trusted.issueData.title, body: trusted.issueData.body, labels: trusted.labels }, "only the text the trust check read");
  assert.equal(result.carry.reviews, found.reviewsNow);
  assert.deepEqual(result.covered, { reviewed: false, foundation: false });
  assert.equal(st.decisionCred, env);
  assert.equal(st.credentialBilling, "api");
  assert.equal(st.sandboxCheck.off, null);
  assert.equal(result.decisionStage.model, job.inputs.workReviewerModel);
  assert.equal(result.decisionStage.env().TEST_KEY, env.TEST_KEY);
  result.decision.env = {};
  assert.equal(result.decisionStage.env(), result.decision.env);
  assert.equal((await result.editCheck()).off, null);
});
