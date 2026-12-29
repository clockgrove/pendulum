import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { authorGate } from "../scripts/lib/objective-trust.mjs";
import { workCapacity, workGates, workPlanGate } from "../scripts/worker.mjs";

const job = () => ({ repo: { full: "o/r" }, issue: 7, inputs: { harness: "claude", objectiveLabel: "pendulum:objective", decisionRoute: "off", maxUsd: 5 }, keeper: {}, records: [], tmp: {} });
const prNow = { number: 8 };
const trusted = { ok: true, issueData: { title: "Goal", body: "" }, sha: "current", labels: ["pendulum:harness:codex"] };
const chosen = { ok: true, inputs: { harness: "codex" }, labels: trusted.labels, hosts: [], choice: { harness: "codex" }, foundation: true };
const afterBlock = "2026-01-01T00:00:00Z";

function stage() {
  const calls = [];
  const st = { progress: { runId: "run", ran: (ran) => { calls.push(ran.harness); }, billing: () => {} }, access: {} };
  const block = async (fields) => {
    calls.push(fields);
    return { exit: fields.exit ?? "blocked", reason: fields.reason };
  };
  const on = { block, gateExit: (_repo, fields) => block(fields), finish: async (exit, reason) => { calls.push([exit, reason]); } };
  return { calls, st, on };
}

async function gates({ textTrust = trusted, choice = chosen, account = { ok: true, account: null, note: "" } } = {}) {
  const { st, calls, on } = stage();
  const work = job();
  const result = await workGates(work, st, { events: [], issueData: {}, textTrust, prNow }, {
    ...on, authorGate,
    choiceGate: async () => choice,
    accountGate: async ({ harness }) => {
      assert.equal(harness, chosen.inputs.harness);
      return account;
    },
  });
  return { st, calls, result, inputs: work.inputs };
}

test("work ends on the author gate before choosing a harness", async () => {
  const { result, calls, st } = await gates({ textTrust: { ok: false, reason: "author" } });
  assert.equal(result, null);
  assert.equal(st.chosenLabels, undefined);
  assert.equal(calls[0].stage, "author");
  assert.deepEqual(calls.slice(1), [["blocked", calls[0].reason]]);
});

test("work ends on a refused choice before opening its labels", async () => {
  const choice = { ok: false, reason: "choice" };
  const { result, calls, st } = await gates({ choice });
  assert.equal(result, null);
  assert.equal(st.chosenLabels, undefined);
  assert.deepEqual(calls, [["blocked", choice.reason]]);
});

test("work skips on an account wait with the choice recorded", async () => {
  const account = { ok: false, wait: "two accounts" };
  const { result, calls, st } = await gates({ account });
  assert.equal(result, null);
  assert.equal(st.chosenLabels, chosen.labels);
  assert.deepEqual(calls, [["skipped", account.wait]]);
});

test("work blocks on an account refusal", async () => {
  const account = { ok: false, reason: "account" };
  const { result, calls, st } = await gates({ account });
  assert.equal(result, null);
  assert.equal(st.chosenLabels, chosen.labels);
  assert.deepEqual(calls, [["blocked", account.reason]]);
});

test("work hands on the trusted issue and reader, recording the chosen harness in place", async () => {
  const { result, calls, st, inputs } = await gates();
  assert.equal(result.issueData, trusted.issueData);
  assert.equal(result.trusted, trusted);
  assert.equal(result.labeledAt, null);
  assert.equal(result.foundation, true);
  assert.ok(result.readerChoice.harness);
  assert.equal(st.chosenLabels, chosen.labels);
  assert.equal(st.limits, null);
  assert.equal(inputs.harness, chosen.inputs.harness);
  assert.deepEqual(calls, [inputs.harness]);
});

test("work applies the doctor Block before finishing", async () => {
  const { st, on, calls } = stage();
  const result = await workCapacity(job(), st, { prNow }, { ...on, jobChecks: async () => [{ status: "FAIL", name: "tool" }] });
  assert.equal(result, null);
  assert.equal(st.afterBlock, undefined);
  assert.equal(calls[0].stage, "doctor");
  assert.equal(calls[0].cause, "setup");
  assert.deepEqual(calls.slice(1), [["blocked", calls[0].reason]]);
});

test("the cap ends work with the prior Block and PR recorded", async () => {
  const { st, on, calls } = stage();
  const capped = { ok: false, afterBlock, reason: "cap", spent: { usd: 5 }, since: null };
  const result = await workCapacity(job(), st, { prNow }, { ...on, jobChecks: async () => [], stageStart: async () => capped });
  assert.equal(result, null);
  assert.equal(st.afterBlock, afterBlock);
  assert.equal(st.prBefore, true);
  assert.deepEqual(calls, [["blocked", capped.reason]]);
});

test("work passes capacity with the prior Block and no previous PR", async () => {
  const { st, on } = stage();
  const result = await workCapacity(job(), st, { prNow: null }, { ...on, jobChecks: async () => [], stageStart: async () => ({ ok: true, afterBlock, spent: null }) });
  assert.equal(result, true);
  assert.equal(st.afterBlock, afterBlock);
  assert.equal(st.prBefore, false);
});

const planned = { ok: true, state: "same", record: { sha256: "kept" } };
const found = { prNow, trusted };

test("a changed plan blocks work before the answer check", async () => {
  const { st, on, calls } = stage();
  const refusal = { ok: false, state: "changed", record: null, reason: "changed" };
  const result = await workPlanGate(job(), st, found, { ...on, planGate: async () => refusal });
  assert.equal(result, null);
  assert.equal(st.sandboxCheck.off, "route-off");
  assert.deepEqual(calls, [["blocked", refusal.reason]]);
});

test("a declared repository asks on the issue with the freshly read PR", async () => {
  const { st, on, calls } = stage();
  const asking = { number: 9 };
  const issueData = { body: "Pendulum-Repository: o/other" };
  const result = await workPlanGate(job(), st, { ...found, trusted: { ...trusted, issueData } }, { ...on, planGate: async () => planned, findPr: async () => asking });
  assert.equal(result, null);
  assert.equal(st.sandboxCheck.off, "route-off");
  assert.deepEqual(calls, [{ exit: "question", stage: "work", askOnIssue: true, pr: asking, reason: calls[0].reason }, ["question", calls[0].reason]]);
});

test("the answer guard can end work with a whole Question", async () => {
  const { st, on, calls } = stage();
  const result = await workPlanGate(job(), st, found, {
    ...on, planGate: async () => planned,
    finish: async (...args) => { calls.push(args); },
    answerGuard: async ({ finish }) => {
      await finish("question", "open", { whole: true });
      return true;
    },
  });
  assert.equal(result, null);
  assert.equal(st.sandboxCheck.off, "route-off");
  assert.deepEqual(calls, [["question", "open", null, null, null, null, true]]);
});

test("a failed answer notice can block and end work", async () => {
  const { st, on, calls } = stage();
  const result = await workPlanGate(job(), st, found, {
    ...on, planGate: async () => planned,
    answerGuard: async ({ block, finish }) => {
      await block({ reason: "notice", cause: "pendulum" });
      await finish("blocked", "notice");
      return true;
    },
  });
  assert.equal(result, null);
  assert.equal(st.sandboxCheck.off, "route-off");
  assert.deepEqual(calls, [{ reason: "notice", cause: "pendulum" }, ["blocked", "notice"]]);
});

test("work keeps the plan hash and the decision calls see the early and later credentials", async () => {
  const { st, on } = stage();
  const work = job();
  work.inputs.decisionRoute = "auto";
  const env = { TEST_KEY: "early" };
  const decisions = [];
  let judged = null;
  const result = await workPlanGate(work, st, found, {
    ...on, planGate: async ({ check, text }) => { judged = text; await check(); return planned; },
    credentialEnv: async () => ({ env, billing: "api", basis: "test" }),
    answerGuard: async ({ prepare }) => { assert.equal(await prepare(), true); return false; },
    objectiveDecisions: async (_repo, { prNumber }) => { assert.equal(prNumber, prNow.number); return decisions; },
  });
  assert.equal(st.decisionCred, env);
  assert.equal(st.credentialBilling, "api");
  assert.equal(st.sandboxCheck.off, null);
  assert.equal(result.planned, planned);
  assert.deepEqual(judged, { title: trusted.issueData.title, body: trusted.issueData.body, labels: trusted.labels }, "only the text the trust check read");
  assert.equal(result.planText, planned.record.sha256);
  assert.ok(result.passCap() > 0);
  assert.equal(await result.decisionsNow(), decisions);
  assert.equal(result.decisionStage.env().TEST_KEY, env.TEST_KEY);
  result.decision.env = {};
  assert.equal(result.decisionStage.env(), result.decision.env);
  result.decisionStage.record(planned);
  assert.equal(work.records[0], planned);
});
