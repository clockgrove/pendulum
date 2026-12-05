// The safety-only review policy's decision, with plain values (it replaced the release check's safety-only scenario,
// bench/lib/scenarios.mjs): a follow-up finding still open after the one answer round is listed on the Objective and
// does not hold the PR; a blocking (safety) finding does. The review stage's exit (session.mjs findingsExitSteps) and
// the merge pass's review threads (session.mjs conversationSteps), each driven step by step with the answers given.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationSteps, findingsExitSteps } from "../scripts/lib/session.mjs";

/** Runs `steps` to its end, answering each step by its name (`read` or `write`) from `answers`; {value, steps}. */
function walk(steps, answers = {}) {
  const seen = [];
  let r = steps.next();
  while (!r.done) {
    seen.push(r.value);
    r = steps.next(answers[r.value.read ?? r.value.write]);
  }
  return { value: r.value, steps: seen, names: seen.map((s) => s.read ?? s.write) };
}

// Pendulum's reviewer's findings, each with the class line its review put first (logic.mjs classLine).
const follow = { id: 200, path: "src/a.mjs", line: 3, body: "**Class: follow-up.** A missing test, no safety risk.\n\nThe RangeError case has no test." };
const blocking = { id: 201, path: "src/a.mjs", line: 7, body: "**Class: blocking.** The token is written to the log.\n\nDrop the log line." };
// decideExit's exit with findings open after the answer pass (logic.mjs), which findingsExitSteps settles.
const open = () => ({ exit: "blocked", reason: "reviewer finding(s) still open after the answer pass", cause: "work", findingsOpen: true });
const listed = { url: "https://github.com/acme/app/issues/7#issuecomment-900", count: 1 };
const noRounds = { rounds: [], checks: [] };

test("safety-only, review stage: an open follow-up finding is listed and the PR goes on; an open blocking finding Blocks it", () => {
  const ctx = { issue: 7, prNumber: 12, policy: "safety-only", note: () => {} };
  const goes = walk(findingsExitSteps(open(), { ...ctx, open: [follow] }), { "follow-ups": listed });
  assert.equal(goes.value.exit, "delivered");
  assert.equal(goes.value.rerun, undefined, "no further answer round");
  assert.deepEqual(goes.value.followUp, listed);
  assert.deepEqual(goes.names, ["follow-ups"]);
  assert.deepEqual(goes.steps[0].findings.map((f) => f.id), [200]);
  const held = walk(findingsExitSteps(open(), { ...ctx, open: [follow, blocking] }), { "follow-ups": listed, rounds: noRounds });
  assert.deepEqual([held.value.exit, held.value.cause], ["blocked", "work"]);
  assert.match(held.value.reason, /^1 blocking reviewer finding\(s\) still open on PR #12 after its answer round \(review policy safety-only; 1 follow-up finding\(s\) left open/);
  assert.deepEqual(held.names, ["follow-ups", "rounds"]);
  // Under `all` the same follow-up finding holds the PR for another answer round.
  assert.equal(walk(findingsExitSteps(open(), { ...ctx, policy: "all", open: [follow] }), { rounds: noRounds }).value.rerun, true);
});

test("safety-only, merge pass: an App reviewer's open thread is listed and the merge goes on; code scanning's holds it past its one answer round", () => {
  const ctx = () => ({ issue: 7, prNumber: 12, base: "main", policy: "safety-only" });
  const app = { id: "T1", rootId: 501, resolved: false, author: "coderabbitai[bot]", path: "src/a.mjs", line: 3, by: "named", answered: false };
  const goes = walk(conversationSteps(ctx(), {}), { threads: [app], "line-comments": [{ id: 501, body: "Consider a guard here." }] });
  assert.equal(goes.value, null, "nothing holds the merge");
  assert.deepEqual(goes.names, ["threads", "line-comments", "follow-ups"]);
  const scan = { ...app, id: "T2", rootId: 502, author: "github-advanced-security[bot]" };
  assert.equal(walk(conversationSteps(ctx(), {}), { threads: [scan], rounds: noRounds }).value, "answer-threads");
  const report = {};
  const held = walk(conversationSteps(ctx(), report), { threads: [scan], rounds: { rounds: ["2026-12-04T10:00:00.000Z"], checks: [] } });
  assert.equal(held.value, "threads");
  assert.match(report.reason, /^code scanning still has 1 open alert\(s\) on PR #12 after 1 answer rounds/);
});
