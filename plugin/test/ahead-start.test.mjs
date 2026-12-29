// The start of an Objective built ahead (#1729, lib/ahead-start.mjs): which waiting Objective may start on its
// blocker's finished code, from plain facts, and where the picks place it.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { aheadVerdict, blockerUnfinished, builtOnCandidate } from "../scripts/lib/ahead-start.mjs";
import { aheadBody, builtOnBodyLine, endsBuiltAhead, stackOf } from "../scripts/lib/ahead.mjs";
import { continueDecision, pauseRecord } from "../scripts/lib/continue.mjs";
import { cleanFetch } from "../scripts/lib/seed.mjs";
import { prTextOf, withBuiltOnLine } from "../scripts/lib/handoff.mjs";
import { CHURN, aheadLine, aheadTime, markChurn } from "../scripts/lib/finish-card.mjs";
import { prNotes, rebaseCostMarker, rebaseCostOf, selectReady } from "../scripts/lib/logic.mjs";
import { branchRun } from "../scripts/lib/reds.mjs";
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
  assert.deepEqual(builtOnCandidate(listed(7, [[3, "open"], [2, "closed"]]), fresh, "acme/app"), { number: 3, record: null, dropped: null });
  assert.equal(builtOnCandidate(listed(7, [[3, "open"], [4, "open"]]), fresh, "acme/app"), null);
  assert.equal(builtOnCandidate(listed(7, [[3, "open", "acme/other"]]), fresh, "acme/app"), null);
  assert.equal(builtOnCandidate(listed(7, [[3, "open"]]), { ...fresh, exits: [{ kind: "blocked", stage: "work" }] }, "acme/app"), null);
  // One built on that blocker already goes on from its record; on another blocker it waits.
  const record = { phase: "built", on: 3, pr: 30, head: HEAD };
  assert.deepEqual(builtOnCandidate(listed(7, [[3, "open"]]), { exits: [{ kind: "stopped", stage: "work" }], pr: null, ahead: record }, "acme/app"), { number: 3, record });
  assert.equal(builtOnCandidate(listed(7, [[4, "open"]]), { exits: [{ kind: "stopped", stage: "work" }], pr: null, ahead: record }, "acme/app"), null);
});

test("#1729: a head a stage found it could not be built on is not offered again until the blocker's pull request moves", () => {
  const c = builtOnCandidate(listed(7, [[3, "open"]]), { exits: [], pr: null, ahead: { phase: "dropped", on: 3, pr: 30, head: HEAD } }, "acme/app");
  assert.deepEqual(c, { number: 3, record: null, dropped: HEAD });
  assert.equal(typeof blockerUnfinished(finished(), { dropped: c.dropped }), "string");
  const moved = finished();
  moved.facts.pr.head = "c".repeat(40);
  assert.equal(blockerUnfinished(moved, { dropped: c.dropped }), null);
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
  const [{ key, at, data }] = prNotes([{ body }], 7, "rebase");
  assert.deepEqual([key, data], [HEAD, { at, n: 2, limit: 3, on: "blocker", overtaken: true }]);
});

test("#1729: the move of a built-ahead Objective onto the default branch is its own overhead row on the finish card, with what it cost", () => {
  const stage = (rebase) => ({ kind: "rebase", ...rebaseCostOf(rebaseCostMarker(rebase)) });
  const stages = [stage({ usd: 0, conflict: false, restack: true }), stage({ usd: 0.4, conflict: true, restack: true }), stage({ usd: 0, conflict: false })];
  markChurn(stages);
  assert.deepEqual(stages.map((s) => [s.churn[0].row, s.usd]), [["restack-clean", 0], ["restack-conflict", 0.4], ["rebase-clean", 0]]);
  assert.deepEqual(["restack-clean", "restack-conflict"].map((row) => typeof CHURN[row]), ["string", "string"]);
});

test("#1729: the finish card says how long an Objective built ahead ran while its blocker was still open, beside the move's cost", () => {
  const at = (m) => `2030-01-01T10:${String(m).padStart(2, "0")}:00Z`;
  const note = (phase) => ({ created_at: at(5), body: aheadBody(7, { phase, on: 3, pr: 4, head: HEAD }) });
  // One stage before the record, the stage built ahead (10 of its 15 minutes before the blocker closed), one after.
  const stages = [{ start: at(0), end: at(2) }, { start: at(10), end: at(25) }, { start: at(30), end: at(40) }];
  const read = (phase, blocker) => aheadTime({ repo: "o/r", issue: 7, comments: [note(phase)], blockers: [{ repo: "o/r", number: 3, ...blocker }], stages });
  const ahead = read("landed", { state: "closed", closed_at: at(20) });
  assert.deepEqual(ahead, { on: 3, ms: 600_000 });
  // Still open: every stage from the record on. Dropped, the work was never on the blocker's code.
  assert.deepEqual([read("built", { state: "open", closed_at: null }).ms, read("dropped", { state: "closed", closed_at: at(20) })], [1_500_000, null]);
  assert.equal(aheadLine(ahead, [{ row: "restack-conflict", stages: 1, usd: 0.4, cents: 40, unknown: 0 }]), "**Built ahead:** its stages ran 10 min while its blocker #3 was still open; the move onto the default branch after it took 1 stage ($0.40).");
});

test("#1729: the pull request of an Objective built ahead says what it is built on and waits for, until its commits are on the default branch", () => {
  const plain = "The change.\n\nCloses #7\n";
  const line = builtOnBodyLine(7, { on: 3, pr: 4, head: HEAD });
  assert.equal(line.split("\n")[1], "Pendulum built this on #3's pull request #4 at bbbbbbb, which has not merged, so the changes shown include that pull request's. It stays a draft until #3 closes; Pendulum then moves its own commits onto the default branch and its review starts.");
  const said = withBuiltOnLine(plain, 7, line);
  assert.equal(said, `${line}\n\n${plain}`);
  // A later publish of the harness's text keeps it, and the harness's own copy of it is no second one.
  const kept = prTextOf({ issue: 7, parsed: { title: "t", body: `${line}\n\nNew text.` }, existing: { title: "t", body: said }, checks: line, footer: "Closes #7" });
  assert.equal(kept.body, `${line}\n\nNew text.\n\nCloses #7\n`);
  assert.equal(withBuiltOnLine(said, 7, ""), plain);
});

test("#1729: a work stage runs on its blocker's head only while the record says built and that blocker is read open", () => {
  const record = { phase: "built", on: 3, pr: 30, head: HEAD };
  const at = (r, o) => stackOf(r, o);
  assert.deepEqual(at(record, { blockers: ["#3"] }), { stack: HEAD, held: false });
  // Closed, or another's: the default branch. Not read: unknown, so the stage does nothing either way.
  assert.deepEqual([at(record, { blockers: [] }).stack, at(record, { blockers: ["#4"] }).stack, at({ ...record, phase: "landed" }, { blockers: ["#3"] }).stack, at(null, { blockers: ["#3"] }).stack], [null, null, null, null]);
  assert.deepEqual(at(record, { blockers: [], unread: true }), { stack: null, held: true });
});

test("#1729: a stage whose pushed branch still carries the head it was built on ends waiting for its blockers, never with a ready PR", () => {
  const pr = { number: 40 };
  const ends = (exit, more = {}) => endsBuiltAhead({ exit, pr, carried: HEAD, ...more });
  // A delivery, and a wait on the default branch's red, both mark the PR ready: neither does while it carries that head.
  assert.deepEqual([ends("delivered"), ends("waiting"), ends("blocked"), ends("question")], [true, true, false, false]);
  assert.deepEqual([ends("delivered", { carried: null }), ends("delivered", { pr: null })], [false, false]);
});

test("#1729: a paused stage built ahead continues on its kept checkout only while it is still built on that head", () => {
  const guards = { branch: "", restart: null, running: "2030-01-01T00:00:00Z", text: "t" };
  const last = (stack) => ({ name: "usage-work-x", result: { exit: "paused", usageLimit: { continue: pauseRecord({ ...guards, stack, harness: "claude" }) } } });
  const now = (stack) => ({ ...guards, stack, harness: "claude" });
  assert.equal(continueDecision({ last: last(HEAD), now: now(HEAD) }).continue, true);
  // Its blocker closed during the pause: nothing was pushed, so the checkout, on that blocker's commits, is not gone on from.
  assert.deepEqual(continueDecision({ last: last(HEAD), now: now(null) }).changed, ["stack"]);
});

test("#1729: an install on a blocker's unmerged code is no clean fetch of the default branch's: it fills no shared store", () => {
  const install = { resumed: false, ok: true, choice: { fetchOnly: true } };
  assert.deepEqual([cleanFetch(install), cleanFetch({ ...install, stacked: true })], [true, false]);
});

test("#1729: an Objective starts ahead only on a PR that changes no protected path and whose named checks are done and green on the head read", () => {
  const pr = { number: 30, head: HEAD };
  const run = (name, conclusion) => ({ name, status: conclusion ? "completed" : "in_progress", conclusion, started_at: "2030-01-01T00:00:00Z" });
  const ok = { on: 3, pr, files: ["src/a.mjs"], protectedList: [".github/"], names: ["test"], runs: [run("test", "success"), run("review (pendulum/3)", null)], now: { state: "open", draft: false, head: { sha: HEAD } } };
  // Pendulum's own review job, still running on that head, is no named check: it holds nothing up.
  assert.deepEqual(aheadVerdict(ok), { record: { phase: "built", on: 3, pr: 30, head: HEAD } });
  const why = (more) => typeof aheadVerdict({ ...ok, ...more }).why;
  assert.deepEqual([why({ files: ["src/a.mjs", ".github/workflows/ci.yml"] }), why({ runs: [run("test", null)] }), why({ runs: [run("test", "failure")] }), why({ runs: [] }), why({ names: [] }), why({ now: { ...ok.now, head: { sha: "c".repeat(40) } } }), why({ now: { ...ok.now, draft: true } })], Array(7).fill("string"));
  // A named check that is not among the runs read (a commit status the token may not read, say) refuses the start.
  assert.equal(why({ names: ["test", "deploy/preview"] }), "string");
});

test("#1729: a built record nothing was built on is not started from again: its blocker's PR is read anew", () => {
  const facts = (more) => ({ exits: [], pr: null, ahead: { phase: "built", on: 3, pr: 30, head: HEAD, commentId: 1 }, ...more });
  assert.deepEqual(builtOnCandidate(listed(7, [[3, "open"]]), facts(), "acme/app"), { number: 3, record: null, dropped: null });
  assert.equal(builtOnCandidate(listed(7, [[3, "open"]]), facts({ pr: { number: 40 } }), "acme/app").record.head, HEAD);
});

test("#1865: a blocker and default branch run belong to the clone regardless of origin case", () => {
  const full = "O/R";
  const issue = listed(8, [[7, "open", "o/r"]]);
  const run = (full_name) => branchRun({ head_branch: "main", head_repository: { full_name } }, "main", { full });
  assert.equal(builtOnCandidate(issue, { exits: [] }, full)?.number, 7);
  assert.equal(run("o/r"), true);
  assert.equal(run("o/r-two"), false);
});
