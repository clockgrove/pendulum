// The start of an Objective built ahead (#1729, lib/ahead-start.mjs): which waiting Objective may start on its
// blocker's finished code, from plain facts, and where the picks place it.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockerUnfinished, builtOnCandidate } from "../scripts/lib/ahead-start.mjs";
import { CHURN, markChurn } from "../scripts/lib/finish-card.mjs";
import { lastRecord, rebaseCostMarker, rebaseCostOf, selectReady } from "../scripts/lib/logic.mjs";
import { rebaseNotice } from "../scripts/lib/session.mjs";

const HEAD = "b".repeat(40);
const listed = (number, blockers = []) => ({ number, labels: [], issue_dependencies_summary: { total_blocked_by: blockers.length }, blockedBy: blockers.map(([n, state, repo = null]) => ({ number: n, state, repo })) });
const ledger = { items: [{ id: "a", text: "item a", acceptance: ["1"] }], revisions: [], proofs: [{ entry: "1", by: "diff" }] };
/** A blocker as a tick reconciled it: In review, its work stage's delivery of its open, ready PR the newest record, that PR its whole plan. */
const finished = (more = {}) => ({
  decision: { state: "In review", action: "start review" },
  facts: { issue: { number: 3, open: true, blocked: [] }, exits: [{ kind: "delivered", stage: "work", pr: 30, delivers: ["a"] }], ledger, pr: { number: 30, state: "open", draft: false, head: HEAD, base: "clean" }, ...more },
});

test("#1729: only an Objective with nothing built, and one open blocker in its own repository, may be built ahead on it", () => {
  const fresh = { exits: [], pr: null, ahead: null };
  assert.deepEqual(builtOnCandidate(listed(7, [[3, "open"], [2, "closed"]]), fresh, "acme/app"), { number: 3, record: null });
  assert.equal(builtOnCandidate(listed(7, [[3, "open"], [4, "open"]]), fresh, "acme/app"), null);
  assert.equal(builtOnCandidate(listed(7, [[3, "open", "acme/other"]]), fresh, "acme/app"), null);
  assert.equal(builtOnCandidate(listed(7, [[3, "open"]]), { ...fresh, exits: [{ kind: "blocked", stage: "work" }] }, "acme/app"), null);
  // One built on that blocker already goes on from its record; on another blocker it waits.
  const record = { phase: "built", on: 3, pr: 30, head: HEAD };
  assert.deepEqual(builtOnCandidate(listed(7, [[3, "open"]]), { exits: [{ kind: "stopped", stage: "work" }], pr: null, ahead: record }, "acme/app"), { number: 3, record });
  assert.equal(builtOnCandidate(listed(7, [[4, "open"]]), { exits: [], pr: null, ahead: record }, "acme/app"), null);
});

test("#1729: a blocker has finished code once its work stage delivered its ready PR, that PR is its whole plan and it waits on no blocker of its own", () => {
  assert.equal(blockerUnfinished(finished()), null);
  const not = (more, decision = {}) => assert.equal(typeof blockerUnfinished({ ...finished(more), decision: { ...finished().decision, ...decision } }), "string");
  assert.equal(typeof blockerUnfinished(null), "string");
  not({}, { state: "Running" });
  not({ pr: { ...finished().facts.pr, draft: true } });
  not({ pr: { ...finished().facts.pr, base: "conflicting" } });
  not({ exits: [{ kind: "waiting", stage: "work", pr: 30, event: "blocker" }] });
  not({ issue: { number: 3, open: true, blocked: ["#1"] } });
  // One part of a plan: items are left after this PR's.
  not({ ledger: { ...ledger, items: [...ledger.items, { id: "b", text: "item b", acceptance: ["1"] }] } });
});

test("#1729: an Objective built ahead is picked despite its one blocker, after those of its priority that nothing blocks", () => {
  const issues = [listed(5, [[3, "open"]]), listed(6, [[3, "open"]]), listed(8)];
  const picks = (ahead, maxConcurrent = 3) => selectReady({ issues, repo: "acme/app", statuses: {}, ahead, maxConcurrent }).ready;
  assert.deepEqual(picks({}), [8]);
  assert.deepEqual(picks({ 5: "#3" }), [8, 5]);
  assert.deepEqual(picks({ 5: "#3" }, 1), [8]);
  // Named for another blocker than the one open: it waits.
  assert.deepEqual(picks({ 6: "#4" }), [8]);
});

test("#1729: the send-back that puts a built-ahead branch onto the default branch counts toward no rebase limit", () => {
  const body = rebaseNotice(7, { head: { sha: HEAD }, base: { ref: "main" }, mergeable_state: "clean" }, 2, 3, null, false, true);
  assert.deepEqual(lastRecord(body, "sendback"), { n: 2, limit: 3, on: "blocker", from: HEAD, overtaken: true });
});

test("#1729: the move of a built-ahead Objective onto the default branch is its own overhead row on the finish card, with what it cost", () => {
  const stage = (rebase) => ({ kind: "rebase", ...rebaseCostOf(rebaseCostMarker(rebase)) });
  const stages = [stage({ usd: 0, conflict: false, restack: true }), stage({ usd: 0.4, conflict: true, restack: true }), stage({ usd: 0, conflict: false })];
  markChurn(stages);
  assert.deepEqual(stages.map((s) => [s.churn[0].row, s.usd]), [["restack-clean", 0], ["restack-conflict", 0.4], ["rebase-clean", 0]]);
  assert.deepEqual(["restack-clean", "restack-conflict"].map((row) => typeof CHURN[row]), ["string", "string"]);
});
