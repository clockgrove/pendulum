import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { parseBlockedBy, priorityOf, selectReady, stateOf, sumSpend } from "../scripts/lib/logic.mjs";
import { claimBody } from "../scripts/lib/local.mjs";

const source = (f) => readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8");

const issue = (number, labels = [], body = "", extra = {}) => ({ number, labels: labels.map((name) => ({ name })), body, ...extra });

test("priority: P0 before P1 before P2 before unlabelled, then by number", () => {
  const issues = [issue(30, ["P2"]), issue(10), issue(20, ["P0"]), issue(15, ["P1"]), issue(12, ["P0"])];
  const { ready } = selectReady({ issues, maxConcurrent: 10, dailyUsd: 100, spentToday: 0 });
  assert.deepEqual(ready, [12, 20, 15, 30, 10]);
  assert.equal(priorityOf(issue(1, ["bug", "P1"])), 1);
  assert.equal(priorityOf(issue(1, ["P2", "P0"])), 0);
});

test("blocked by an open issue (body lines) is skipped; closed blockers do not block", () => {
  const issues = [issue(1, [], "Blocked by #5"), issue(2, [], "- blocked-by: #6, #7"), issue(3, [], "Blocked by: #9")];
  const { ready, skipped } = selectReady({ issues, openIssues: new Set([5, 7]), maxConcurrent: 5, dailyUsd: 100 });
  assert.deepEqual(ready, [3]);
  assert.deepEqual(skipped.map((s) => [s.number, s.reason]), [[1, "blocked by #5"], [2, "blocked by #7"]]);
  assert.deepEqual(parseBlockedBy("intro\nBlocked by #12 and #13\nnot a blocker #99"), [12, 13]);
  assert.deepEqual(parseBlockedBy("Depends on #4"), []);
});

test("Running, Blocked, Question and In review are excluded, from the card first, then the label", () => {
  const issues = [issue(1), issue(2, ["pendulum:running"]), issue(3, ["pendulum:blocked"]), issue(4, ["pendulum:question"]), issue(5), issue(6, ["pendulum:in-review"])];
  const statuses = { 1: "Queued", 5: "Running" };
  const { ready, running, skipped } = selectReady({ issues, statuses, maxConcurrent: 10, dailyUsd: 100 });
  assert.deepEqual(ready, [1]);
  assert.equal(running, 2);
  assert.deepEqual(skipped.map((s) => s.reason), ["Running", "Blocked", "Question", "Running", "In review"]);
  assert.equal(stateOf(issue(9, ["pendulum:blocked"]), "Queued"), "Blocked", "a Queued card with a blocked label: the label wins");
  assert.equal(stateOf(issue(9, ["pendulum:blocked"]), "Running"), "Running", "a non-Queued card wins over the label");
  // The board has no Question column: a Question's card sits in In review, and its label says Question (#57).
  assert.equal(stateOf(issue(9, ["pendulum:question"]), "In review"), "Question");
  assert.equal(stateOf(issue(9, ["pendulum:in-review"]), "In review"), "In review");
  assert.equal(stateOf(issue(9, ["pendulum:question"]), "Running"), "Running", "a stale question label on a Running card is no Question");
  assert.deepEqual(selectReady({ issues: [issue(4, ["pendulum:question"])], statuses: { 4: "In review" }, maxConcurrent: 10, dailyUsd: 100 }).skipped, [{ number: 4, reason: "Question" }]);
});

test("max_concurrent minus running caps the start list", () => {
  const issues = [issue(1), issue(2), issue(3), issue(4, ["pendulum:running"]), issue(5, ["pendulum:running"])];
  const r = selectReady({ issues, maxConcurrent: 4, dailyUsd: 100 });
  assert.deepEqual(r.ready, [1, 2]);
  assert.equal(r.running, 2);
  assert.ok(r.skipped.some((s) => s.number === 3 && s.reason === "max_concurrent reached"));
  const full = selectReady({ issues, maxConcurrent: 2, dailyUsd: 100 });
  assert.deepEqual(full.ready, []);
  assert.equal(full.reason, "max_concurrent reached");
});

test("daily_usd reached starts nothing; a run of unknown cost adds no dollars and is named beside them", () => {
  const records = [{ usd: 40.5 }, { usd: null }, { usd: 60 }, { usd: "x" }];
  assert.deepEqual(sumSpend(records), { usd: 100.5, unknown: 2 });
  const spent = sumSpend(records);
  const r = selectReady({ issues: [issue(1, ["P0"])], maxConcurrent: 3, dailyUsd: 100, spentToday: spent.usd, unknownToday: spent.unknown });
  assert.deepEqual(r.ready, []);
  assert.equal(r.reason, "daily_usd reached");
  assert.match(r.skipped[0].reason, /daily_usd reached \(\$100\.50 plus 2 runs of unknown cost of \$100\)/);
  const under = selectReady({ issues: [issue(1)], maxConcurrent: 3, dailyUsd: 100, spentToday: 99.99 });
  assert.deepEqual(under.ready, [1]);
  const uncapped = selectReady({ issues: [issue(1)], maxConcurrent: 3, dailyUsd: 0, spentToday: 1e6 });
  assert.deepEqual(uncapped.ready, [1], "daily_usd 0 means no daily cap");
});

test("integration failure: a behind (no queue) or conflicting (any) In-review PR goes back each time, Blocking only when stuck or at the bound; drafts and clean PRs are left alone", async () => {
  const { REBASE_LIMIT, staleDecision } = await import("../scripts/lib/logic.mjs");
  const behind = { draft: false, auto_merge: null, mergeable_state: "behind" };
  const dirty = { ...behind, mergeable_state: "dirty" };
  const stuck = { from: "a".repeat(40), base: "b".repeat(40), files: ["docs/decisions.md"] };
  assert.equal(REBASE_LIMIT, 5);
  assert.equal(staleDecision({ pr: behind }), "update", "no queue: GitHub updates a behind branch; no worker");
  assert.equal(staleDecision({ pr: dirty }), "rebase");
  assert.equal(staleDecision({ pr: dirty, rebases: 1 }), "rebase", "a conflict after a rebase, on a new base, goes back again");
  assert.equal(staleDecision({ pr: dirty, rebases: REBASE_LIMIT - 1 }), "rebase");
  assert.equal(staleDecision({ pr: dirty, rebases: REBASE_LIMIT }), "limit", "the bound");
  assert.equal(staleDecision({ pr: dirty, rebases: 1, stuck }), "stuck", "the same conflict on the same base");
  assert.equal(staleDecision({ pr: { ...behind, mergeable_state: "clean" } }), "ignore");
  // A review job that began before a sibling's merge made the PR conflict is still running: no send-back to race it.
  assert.equal(staleDecision({ pr: dirty, reviewing: true, reviewRunning: true }), "ignore");
  assert.equal(staleDecision({ pr: dirty, reviewing: true, reviewRunning: false }), "rebase", "labelled but no review job alive: back to rebase");
  assert.equal(staleDecision({ pr: { ...behind, draft: true } }), "ignore");
  assert.equal(staleDecision({ pr: null }), "ignore");
  assert.equal(staleDecision({ pr: behind, queue: true }), "ignore", "with a queue, behind is the queue's job");
  assert.equal(staleDecision({ pr: dirty, queue: true }), "rebase", "with a queue, an evicted conflicting PR goes back");
  assert.equal(staleDecision({ pr: dirty, queue: true, rebases: 1 }), "rebase");
  assert.equal(staleDecision({ pr: dirty, queue: true, rebases: REBASE_LIMIT }), "limit");
});

test("blocking: an issue whose REST relations were rate limited is not picked this tick, even with no body lines", () => {
  const issues = [issue(4, [], "", { relationsUnread: true }), issue(6)];
  const { ready, skipped } = selectReady({ issues, maxConcurrent: 5, dailyUsd: 100 });
  assert.deepEqual(ready, [6]);
  assert.match(skipped.find((s) => s.number === 4).reason, /rate limited/);
});

test("queueRetry: a PR the merge queue dropped goes back in once; dropped again since its review, it Blocks with the queue's codes", async () => {
  const { HUNG_CODE, QUEUE_TRIES, STALL_CODE, queueRetry } = await import("../scripts/lib/logic.mjs");
  const since = "2026-11-09T09:30:00Z";
  const q = "github-merge-queue";
  const timedOut = { at: "2026-11-09T10:40:04Z", reason: "checks_timed_out", actor: q };
  const lastOf = (r) => ({ at: r.at, code: r.reason });
  assert.equal(QUEUE_TRIES, 2);
  assert.deepEqual(queueRetry([], { since }), { enqueue: true, drops: 0, last: null }, "never queued: the first enqueue");
  assert.deepEqual(queueRetry([timedOut], { since }), { enqueue: true, drops: 1, last: lastOf(timedOut) }, "#295's drop (no CI run on the queue's commit): enqueued once more");
  const again = queueRetry([timedOut, { at: "2026-11-09T11:45:00Z", reason: "failed_checks", actor: q }], { since });
  assert.equal(again.drops, 2);
  assert.match(again.block, /dropped the reviewed PR 2 times.*\(checks_timed_out, failed_checks\)/, "the notice names why");
  assert.deepEqual(queueRetry([{ at: "2026-11-09T08:00:00Z", reason: "checks_timed_out", actor: q }, { at: "2026-11-09T09:00:00Z", reason: "checks_timed_out", actor: q }, timedOut], { since }), { enqueue: true, drops: 1, last: lastOf(timedOut) }, "drops before the review the merge rests on belong to an earlier review");
  assert.deepEqual(queueRetry([{ at: "2026-11-09T11:08:05Z", reason: "merged", actor: q }, timedOut], { since }), { enqueue: true, drops: 1, last: lastOf(timedOut) }, "leaving the queue merged is no drop");
  assert.match(queueRetry([timedOut, { at: "2026-11-09T11:00:00Z", reason: "<b>x</b>", actor: q }], { since }).block, /\(checks_timed_out, unknown\)/, "only GitHub's plain codes reach the notice");
  assert.equal(queueRetry([{ at: "2026-11-09T10:40:04Z", reason: "checks_timed_out", actor: null }], { since }).drops, 1, "a removal with no actor is the queue's");
  assert.equal(queueRetry([{ at: "2026-11-09T10:40:04Z", reason: "dequeued", actor: "some-automation", person: false }], { since }).drops, 1, "a bot's removal is a drop: only a person's is a hold");

  // A person's removal (a writer's dequeue) is a hold: Pendulum neither puts it back nor counts it toward the Block.
  const manual = { at: "2026-11-09T10:50:00Z", reason: "dequeued", actor: "kirk", person: true };
  assert.deepEqual(queueRetry([manual], { since }), { hold: { at: manual.at, code: "dequeued" }, drops: 0 }, "a hand removal stays out");
  assert.deepEqual(queueRetry([timedOut, manual], { since, self: "pendulum-app[bot]" }).hold, { at: manual.at, code: "dequeued" }, "a hand removal after a drop is still a hold");
  assert.deepEqual(queueRetry([manual, { at: "2026-11-09T11:30:00Z", reason: "failed_checks", actor: q }], { since }), { enqueue: true, drops: 1, last: { at: "2026-11-09T11:30:00Z", code: "failed_checks" } }, "re-enqueued by the person and dropped by the queue: one drop, the hold not counted");
  assert.equal(queueRetry([manual, manual], { since: "2026-11-09T11:00:00Z" }).enqueue, true, "a new review after the hold puts it back");

  // Pendulum's own removal of a stalled entry is a drop, by its login (the timeline names the App without [bot]) or
  // marked `self` before the timeline shows it.
  const stalled = { at: "2026-11-09T09:47:00Z", reason: "dequeued", actor: "pendulum-app", person: false };
  assert.deepEqual(queueRetry([stalled], { since, self: "pendulum-app[bot]" }), { enqueue: true, drops: 1, last: { at: stalled.at, code: STALL_CODE, pendulum: true } });
  // #2683 F2: an earlier removal of a hung entry, its code read back from Pendulum's requeue record, keeps that code.
  const hungBefore = { ...stalled, code: HUNG_CODE };
  const hungTwice = queueRetry([hungBefore, { at: "2026-11-09T09:58:00Z", reason: STALL_CODE, code: HUNG_CODE, self: true }], { since, self: "pendulum-app[bot]" });
  assert.deepEqual(hungTwice.codes, [HUNG_CODE], "never read as checks_never_started");
  const twice = queueRetry([stalled, { at: "2026-11-09T09:58:00Z", reason: STALL_CODE, self: true }], { since, self: "pendulum-app[bot]" });
  assert.match(twice.block, new RegExp(`2 times without merging it \\(${STALL_CODE}\\)`));
  assert.deepEqual(queueRetry([stalled], { since }), { enqueue: true, drops: 1, last: { at: stalled.at, code: "dequeued" } }, "without Pendulum's login known, its App is still a bot: a drop, never a hold that leaves the PR out");
});

test("queueRetry: a hung removal of Pendulum's whose step then finished green in time counts toward no try; anything else counts (#437)", async () => {
  const { HUNG_CODE, STALL_CODE, queueRetry } = await import("../scripts/lib/logic.mjs");
  const since = "2026-11-09T09:30:00Z";
  const self = "pendulum-app[bot]";
  const hung = { at: "2026-11-09T09:47:00Z", reason: "dequeued", actor: "pendulum-app", person: false, code: HUNG_CODE };
  const again = { at: "2026-11-09T09:58:00Z", reason: STALL_CODE, code: HUNG_CODE, self: true };
  assert.ok(queueRetry([hung, again], { since, self }).block, "both count: two drops Block");
  assert.deepEqual(queueRetry([{ ...hung, cleared: true }, again], { since, self }), { enqueue: true, drops: 1, last: { at: again.at, code: HUNG_CODE, pendulum: true }, cleared: 1 }, "the slow step's removal leaves the tries as they were");
  assert.deepEqual(queueRetry([{ ...hung, cleared: true }], { since, self }), { enqueue: true, drops: 0, last: { at: hung.at, code: HUNG_CODE, pendulum: true, cleared: true }, cleared: 1 }, "a cleared removal is never a hold: the PR goes back");
  assert.ok(queueRetry([{ ...hung, code: STALL_CODE, cleared: true }, again], { since, self }).block, "only a hung removal can be cleared");
  const person = { at: "2026-11-09T09:40:00Z", reason: "dequeued", actor: "kirk", person: true, code: HUNG_CODE, cleared: true };
  assert.deepEqual(queueRetry([person], { since, self }).hold, { at: person.at, code: "dequeued" }, "a person's removal stays a hold");
  const queue = { at: "2026-11-09T09:50:00Z", reason: "checks_timed_out", actor: "github-merge-queue", code: HUNG_CODE, cleared: true };
  assert.ok(queueRetry([queue, again], { since, self }).block, "the queue's own drop counts whatever it carries");
  // A step slow on every try: one removal at most is cleared, so the third hung removal Blocks, never an endless loop.
  const slow = (min) => ({ at: `2026-11-09T${String(9 + Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}:00Z`, reason: "dequeued", actor: "pendulum-app", person: false, code: HUNG_CODE, cleared: true });
  assert.deepEqual(queueRetry([slow(40), slow(80)], { since, self }), { enqueue: true, drops: 1, last: { at: slow(80).at, code: HUNG_CODE, pendulum: true }, cleared: 1 });
  const thrice = queueRetry([slow(40), slow(80), slow(120)], { since, self });
  assert.equal(thrice.drops, 2);
  assert.equal(thrice.cleared, 1);
  assert.ok(thrice.block, "three slow-but-green removals still Block");
  assert.ok(queueRetry([slow(40), slow(80), slow(120), slow(160), slow(200), slow(240)], { since, self }).block, "and so do six");
});

test("jobStall: a job is stalled only when its current step runs past max(3 x its normal duration, it + 15 min) (#2683)", async () => {
  const { QUEUE_HUNG_MS, jobStall, needsBaseline } = await import("../scripts/lib/logic.mjs");
  const t0 = Date.parse("2026-11-10T04:57:09Z");
  const min = 60_000;
  const iso = (m) => new Date(t0 + m * min).toISOString();
  // A job started at t0; its steps before `step` took `before` minutes; `step` runs from then on.
  const job = (step, before = 0.1, extra = {}) => ({
    id: 9,
    name: "Quality",
    workflow_name: "Quality",
    status: "in_progress",
    started_at: iso(0),
    steps: [
      { name: "Set up job", status: "completed", started_at: iso(0), completed_at: iso(before) },
      { name: step, status: "in_progress", started_at: iso(before), completed_at: null },
      { name: "Run npm test", status: "pending", started_at: null, completed_at: null },
    ],
    ...extra,
  });
  const at = (m) => ({ now: t0 + m * min, fallbackMs: QUEUE_HUNG_MS });
  // Tonight's case (the scratch repository's run 42759031247): setup.sh normally about a minute, running 15.
  const setup = job("Run scripts/ci/setup.sh");
  // Stalled past max(3 x baseline, baseline + 15 min): 16 minutes for a 1-minute step.
  assert.equal(jobStall(setup, { ...at(15.1), baselineMs: 1 * min }), null, "15 minutes of a normal 1: not yet");
  assert.deepEqual(jobStall(setup, { ...at(16.6), baselineMs: 1 * min }), { name: "Quality", step: "Run scripts/ci/setup.sh", elapsedMs: 16.5 * min, baselineMs: 1 * min });
  assert.equal(jobStall(setup, { ...at(14), baselineMs: 0 }), null, "never under 15 minutes");
  // A warm-cache build: 6 minutes normally, 20 running: under max(18, 21).
  const build = job("Run npm run build", 2);
  assert.equal(jobStall(build, { ...at(22), baselineMs: 6 * min }), null);
  assert.ok(jobStall(build, { ...at(23.5), baselineMs: 6 * min }), "past 21 minutes");
  // A long but normal step: tests usually 20 minutes, running 25, in a job 55 minutes old.
  const tests = job("Run npm test", 30);
  assert.equal(jobStall(tests, { ...at(55), baselineMs: 20 * min }), null, "25 of a normal 20: progress, not a hang, whatever the job's age");
  // Past three times its baseline: stalled.
  assert.equal(jobStall(tests, { ...at(85), baselineMs: 20 * min }), null, "55 of a normal 20: under 60");
  assert.equal(jobStall(tests, { ...at(91), baselineMs: 20 * min })?.step, "Run npm test", "61 of a normal 20");
  // A running step with no start time: the fallback from the check run's start, then the job's; never skipped.
  const blind = job("Run scripts/ci/setup.sh");
  blind.steps[1].started_at = null;
  assert.equal(jobStall(blind, { ...at(30), baselineMs: 1 * min, checkStartedAt: iso(0) }), null, "within the fallback");
  assert.equal(jobStall(blind, { ...at(51), baselineMs: 1 * min, checkStartedAt: iso(0) })?.step, "Run scripts/ci/setup.sh", "past it from the check run's start");
  assert.ok(jobStall(blind, { ...at(51), baselineMs: 1 * min }), "no check run start: the job's");
  // No history for the step: the fallback bound from the job's own start.
  assert.equal(jobStall(setup, { ...at(15.1), baselineMs: null }), null, "no history, 15 minutes: within the fallback");
  assert.equal(jobStall(setup, { ...at(51), baselineMs: null })?.baselineMs, null, "no history, past 50 minutes: stalled");
  assert.ok(jobStall(setup, { ...at(51), baselineMs: null }));
  // Queued or waiting for a runner, or no steps yet: never stalled.
  assert.equal(jobStall({ ...setup, status: "queued", steps: [] }, { ...at(59), baselineMs: null }), null, "queued for a runner");
  assert.equal(jobStall({ ...setup, status: "waiting" }, { ...at(59), baselineMs: 1 * min }), null);
  assert.equal(jobStall({ ...setup, steps: [] }, { ...at(59), baselineMs: null }), null, "a runner, no steps yet");
  // History is read only once a step could be judged.
  assert.equal(needsBaseline(setup, at(14)), false);
  assert.equal(needsBaseline(setup, at(16)), true);
  assert.equal(needsBaseline({ ...setup, status: "queued" }, at(59)), false);
});

test("requeueLine: the issue's one line at a re-enqueue, codes and times only", async () => {
  const { requeueLine } = await import("../scripts/lib/session.mjs");
  assert.equal(requeueLine(300, { at: "2026-11-09T10:40:04Z", code: "checks_timed_out" }, 2), "Pendulum: the merge queue dropped PR #300 (checks_timed_out) at Nov 9, 10:40 AM UTC; enqueued again (try 2).");
  assert.equal(requeueLine(300, { at: "<b>", code: "unknown" }, 2), "Pendulum: the merge queue dropped PR #300 (unknown) at an unknown time; enqueued again (try 2).");
  assert.equal(requeueLine(300, { at: "2026-11-09T10:40:04.123Z", code: "failed_checks" }, 2).includes("\n"), false);
});

test("activePendulumJobs: a run's jobs not yet completed are live, by Objective; a failed listing throws for the strict callers, so the dispatcher leaves a Running Objective alone instead of Blocking it as vanished", async () => {
  const { liveJobsOf } = await import("../scripts/lib/github.mjs");
  assert.deepEqual([...liveJobsOf([{ name: "work (12)", status: "in_progress" }, { name: "work (13)", status: "completed" }]).work], [12]);
  const github = source("lib/github.mjs");
  assert.match(github, /export async function activeWorkIssues\(repo, opts\) \{\n {2}return \(await activePendulumJobs\(repo, opts, \{ strict: true \}\)\)\.work;/);
  assert.match(github, /const read = \(path\) => rest\(path, opts\)\.catch\(\(e\) => \{\n {4}if \(strict\) throw e;\n {4}return null;/, "a failed listing is no answer, never 'no job alive'; the lenient listing reads it as none");
  assert.match(source("dispatch.mjs"), /: await activePendulumJobs\(repo, readToken, \{ strict: true \}\)\.catch\(\(e\) => \{\n\s+log\(`live jobs could not be listed[^\n]*stale Running left alone`\);\n\s+retry\("live jobs"\);\n\s+return null;/);
});

test("local loop: every sweep pass acts only on the Objectives it routes; its Done pass records each removal as Pendulum's first (#2668)", async () => {
  const { BACKENDS, holdOf } = await import("../scripts/lib/backend.mjs");
  const { blockReason, localHoldVerdict, waitBlock } = await import("../scripts/dispatch.mjs");
  const { doneTidies } = await import("../scripts/lib/logic.mjs");
  const { CLAIM_PAUSE_MS } = await import("../scripts/lib/local.mjs");
  const now = Date.now();
  const iss = (number, labels, state = "open") => ({ number, state, labels: labels.map((name) => ({ name })), body: "" });
  // #373's shape: an Actions/sandbox Objective merged and closed, still In review; #380 the local loop's own.
  const closed = [iss(373, ["pendulum:objective", "pendulum:in-review"], "closed"), iss(380, ["pendulum:objective", "pendulum:local", "pendulum:in-review"], "closed")];
  const tends = (env) => (i) => BACKENDS.local.trigger.tends(i, env);
  assert.deepEqual(doneTidies(closed, { tends: tends({}) }), [{ number: 380, labels: ["pendulum:in-review"] }]);
  assert.deepEqual(doneTidies(closed, { tends: tends({ PENDULUM_LOCAL_ALL: "1" }) }).map((d) => d.number), [373, 380], "with --all the loop routes, and tends, every Objective");
  assert.deepEqual(doneTidies(closed, { tends: BACKENDS.actions.trigger.tends }).map((d) => d.number), [373, 380]);
  assert.deepEqual(doneTidies([iss(9, ["pendulum:objective", "pendulum:local"], "closed")], { tends: tends({}), project: true, cards: { 9: "In review" } }), [{ number: 9, labels: [] }], "a card left behind moves, with nothing to record");
  assert.equal(BACKENDS.local.trigger.asPerson, true);
  assert.equal(BACKENDS.actions.trigger.asPerson, false, "the App's removals need no record");
  // Under a person's login the record comes first, and no label goes without it: they wait for the next tick.
  const { doneSteps } = await import("../scripts/dispatch.mjs");
  const { drive } = await import("../scripts/lib/steps.mjs");
  const tidy = (asPerson, failed = null) => {
    const steps = [];
    return drive(doneSteps({ number: 380, labels: ["pendulum:in-review"], closed: null, local: true, asPerson, note: () => {} }), (s) => {
      steps.push(s.write);
      if (s.write === failed) throw new Error("HTTP 502");
    }).then((r) => [r.done, steps]);
  };
  assert.deepEqual(await tidy(true), [true, ["done-record", "label", "card-move", "stop"]]);
  assert.deepEqual(await tidy(true, "done-record"), [false, ["done-record"]]);
  assert.deepEqual(await tidy(false), [true, ["label", "card-move", "stop"]]);
  const dispatch = source("dispatch.mjs");
  assert.ok(dispatch.slice(dispatch.indexOf("for (const { number, labels } of doneTidies(")).includes("asPerson: backend().trigger.asPerson, now }), step);"), "the pass's own login decides");

  // Running: #5, an Actions Objective no loop claimed, is that route's to judge; #6, one a loop with --all claimed and left
  // away past the claim pause, a loop without --all still Blocks, naming the holder, and its expired claim goes with the Block.
  const read = { at: new Date(now - 2 * 86_400_000).toISOString() };
  const running = iss(6, ["pendulum:objective", "pendulum:running"]);
  assert.equal(BACKENDS.local.trigger.tends(running, {}), false);
  assert.equal(localHoldVerdict({ read, hold: null, tends: false }), "skip");
  const away = holdOf({ claim: { holder: "box-a", heartbeat: new Date(now - 1.5 * 86_400_000).toISOString(), fresh: false, commentId: 66 } }, now, CLAIM_PAUSE_MS);
  assert.equal(away.state, "expired");
  assert.equal(localHoldVerdict({ read, hold: away, tends: false }), null, "judged on: no loop came back to it");
  const end = waitBlock({ what: "Running", hold: away, local: false, pauseText: "a day", lostEnd: { reason: "lost", cause: "pendulum" } });
  assert.deepEqual([end.hold, end.cause], [away, "setup"]);
  assert.match(blockReason(end.hold, end.noClaim, "a day"), /^the local loop holding it \(box-a\) has been away over a day; start `pendulum serve` on the machine that runs it/);
  assert.match(dispatch, /if \(written && hold\?\.commentId\) await rest\(`repos\/\$\{repo\.full\}\/issues\/comments\/\$\{hold\.commentId\}`, \{ \.\.\.opts, method: "DELETE" \}\)/);
});

const HOUR = 3600_000;
/** A local claim comment on #7 by `login`, its heartbeat and GitHub's update at `at`. */
const claimed = (login, at, holder = "box-a:1:abc:m:b") => ({ id: 70, user: { login, type: "User" }, body: `<!-- pendulum:7:local -->\n${claimBody(holder, new Date(at))}`, updated_at: new Date(at).toISOString() });

test("local claim read: a failed read, or an author that cannot be checked (the writer list unread), is unread, never 'no claim'; a stranger's marker never holds (#167)", async () => {
  const { CLAIM_PAUSE_MS, ClaimUnread, claimOf } = await import("../scripts/lib/local.mjs");
  const { holdOf } = await import("../scripts/lib/backend.mjs");
  const { localHoldVerdict, waitBlock } = await import("../scripts/dispatch.mjs");
  const { setSelf, setWriters } = await import("../scripts/lib/logic.mjs");
  const now = Date.now();
  const read = { at: new Date(now - 40 * 60_000).toISOString() };
  setSelf("pendulum-app[bot]");
  setWriters("acme/app", ["maintainer"]);
  try {
    // The comments read failed: no Block rests on it, and a retry is due.
    const unread = holdOf({ error: new ClaimUnread("#7's comments could not be read (502)") }, now);
    assert.equal(unread.state, "unread");
    assert.equal(localHoldVerdict({ read, hold: unread, tends: true, lapsed: false }), "retry");
    assert.equal(localHoldVerdict({ read: null, hold: null, tends: true }), "retry", "nor on a Running time unread");
    assert.equal(localHoldVerdict({ read, hold: unread, tends: true, lapsed: true }), "block", "past its bound, with no sign of Pendulum on the issue");
    assert.equal(localHoldVerdict({ read, hold: unread, tends: false, lapsed: true }), "retry", "only on an Objective this process tends");
    for (const what of ["Running", "In review"]) {
      const end = waitBlock({ what, hold: unread, pauseText: "a day" });
      assert.deepEqual([end.hold, end.cause], [null, "pendulum"], `${what}: the Block names the read, and deletes no claim`);
    }
    // The next tick reads it: alive, the heartbeat fresh.
    const alive = holdOf({ claim: claimOf([claimed("maintainer", now - 30_000)], 7, { writersKnown: true, now }) }, now);
    assert.equal(alive.state, "alive");
    assert.equal(localHoldVerdict({ read, hold: alive, tends: true }), "skip");
    // A stale heartbeat inside the claim pause: the machine sleeps or its serve stopped, and the claim keeps the Objective
    // paused for that serve to resume, never Blocked or its claim deleted.
    const asleep = holdOf({ claim: claimOf([claimed("maintainer", now - HOUR)], 7, { writersKnown: true, now }) }, now, CLAIM_PAUSE_MS);
    assert.equal(asleep.state, "paused");
    assert.equal(localHoldVerdict({ read, hold: asleep, tends: true }), "paused");
    assert.match(source("dispatch.mjs"), /if \(verdict === "paused"\) \{\n\s+paused\.push\(issue\.number\);\n\s+due\(issue\.number, "local-pause", Date\.parse\(hold\.heartbeat\) \+ claimPause\);\n\s+continue;/);
    // The writer list unread: the developer's marked claim cannot be checked, so it is unread too.
    assert.throws(() => claimOf([claimed("dev", now)], 7, { writersKnown: false, now }), (e) => e instanceof ClaimUnread && e.marked === true);
    // With the writers read, a marker by someone who cannot push is no claim (nor a comment Pendulum deletes): the
    // unclaimed Running one is a lost runner job, relaunched (relaunch.test.mjs).
    assert.equal(claimOf([claimed("stranger", now, "box-x:1:abc:m:b")], 7, { writersKnown: true, now }), null);
    assert.equal(holdOf({ claim: null }, now), null);
  } finally {
    setSelf(null);
  }
});

test("local deadlines: a pendulum:local Objective with no claim waits the claim pause, Running or in review, then Blocks naming pendulum serve; a runner job gets 15 minutes (#167)", async () => {
  const { localHoldVerdict, noClaimWait, reviewOwedSince, waitBlock } = await import("../scripts/dispatch.mjs");
  const { CLAIM_PAUSE_MS: claimPause } = await import("../scripts/lib/local.mjs");
  const now = Date.now();
  const at = (ms) => new Date(now - ms).toISOString();
  // Running 2 hours, unclaimed: no 15-minute grace for a local Objective; a wake at the claim pause's end.
  assert.equal(localHoldVerdict({ read: { at: at(2 * HOUR) }, hold: null, tends: true }), null);
  assert.deepEqual(noClaimWait({ hold: null, local: true, since: at(2 * HOUR), now, claimPause }), { due: now - 2 * HOUR + claimPause });
  // Past the claim pause: Blocked, and the reason names the fix.
  assert.equal(noClaimWait({ hold: null, local: true, since: at(25 * HOUR), now, claimPause }), null);
  for (const what of ["Running", "In review"]) {
    const end = waitBlock({ what, hold: null, local: true, pauseText: "a day" });
    assert.equal(end.cause, "setup", what);
    assert.match(end.noClaim, /no local loop[^]*start `pendulum serve` on the machine that runs it/);
  }
  // An unlabelled Objective's runner job still gets 15 minutes; then it is lost, and relaunched (relaunch.test.mjs).
  assert.deepEqual(noClaimWait({ hold: null, local: false, since: at(10 * 60_000), now, claimPause }), { runner: true });
  assert.equal(noClaimWait({ hold: null, local: false, since: at(20 * 60_000), now, claimPause }), null);
  // In review for three days, but pendulum:review re-applied to its PR 2 hours ago (a re-review): its day counts from that label.
  assert.equal(reviewOwedSince({ entered: at(72 * HOUR), waited: null, owed: at(2 * HOUR) }), at(2 * HOUR));
  assert.equal(reviewOwedSince({ entered: at(25 * HOUR), waited: null, owed: at(26 * HOUR) }), at(25 * HOUR), "a label older than its In-review entry");
  assert.equal(reviewOwedSince({ entered: at(72 * HOUR), waited: { updatedAt: now - 3 * HOUR }, owed: at(HOUR) }), null, "a review label since the wait record's last write took it up");
  assert.equal(reviewOwedSince({ entered: at(72 * HOUR), waited: { updatedAt: now - 3 * HOUR }, owed: null }), at(3 * HOUR), "a third-party wait with no review label since: owed from its last write");
  // Reviewed and waiting on a person (no review label, no wait record): no review is owed, so no deadline.
  assert.match(source("dispatch.mjs"), /waited = waitOf\(comments, n\);\n\s+if \(!waited\) return false;/);
});

test("serve on a repository with a cloud sandbox: an unread sandbox record is no absent lease, and a live lease holds the Objective, from a restart too, until it ends; serve writes no record (#235, #430)", async () => {
  const { leaseHold, leaseWake } = await import("../scripts/dispatch.mjs");
  const { WAKE_SLACK_MS } = await import("../scripts/lib/logic.mjs");
  const { BACKENDS } = await import("../scripts/lib/backend.mjs");
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const leased = { vendor: "vercel", id: "pendulum-63", stage: "work", state: "running", claim: "abcabcabcabc", at: iso(now - 20 * 60_000), leaseUntil: iso(now + 30 * 60_000), launches: [] };
  const timeoutMs = 60 * 60_000;
  assert.equal(leaseHold(null, now, timeoutMs), "unread", "neither Blocked nor sent back to Queued that tick: read again");
  assert.equal(leaseHold({ record: leased }, now, timeoutMs), "lease");
  assert.equal(leaseWake(leased), Date.parse(leased.leaseUntil) + WAKE_SLACK_MS, "looked at again when its lease ends");
  assert.equal(leaseHold({ record: null }, now, timeoutMs), null, "no record: judged on its claim");
  assert.equal(leaseWake(null), null);
  const dispatch = source("dispatch.mjs");
  assert.match(dispatch, /if \(leaseHold\(comments \? \{ record: sandboxRecord\(comments, n\) \} : null, Date\.now\(\), inputs\.timeoutMinutes \* 60_000\)\) return true;/, "a restart waits for it as for a live job");
  // A local loop's dispatcher is never the sandbox route's: it reads a record, and writes no record, launch entry or lock.
  assert.match(dispatch, /const sandbox = !!inputs\.sandbox && backend\(\)\.trigger\.sandboxRoute === true;/);
  assert.equal(BACKENDS.local.trigger.sandboxRoute, false);
});

test("max_concurrent caps the repository as a whole: every route's Running Objectives count, each route picks only its own (#240)", async () => {
  const { BACKENDS } = await import("../scripts/lib/backend.mjs");
  const { stopCause } = await import("../scripts/lib/stop.mjs");
  const obj = (number, ...labels) => issue(number, ["pendulum:objective", ...labels]);
  // #1 the Action's, Running; #2 a local loop's, paused (still Running); #3 a local loop's, alive. #4 the Action's and #5
  // a local loop's, Queued. #6 a draft still labelled Running, never among the tick's Objectives.
  const issues = [obj(1, "pendulum:running"), obj(2, "pendulum:local", "pendulum:running"), obj(3, "pendulum:local", "pendulum:running"), obj(4), obj(5, "pendulum:local")];
  assert.equal(stopCause(obj(6, "pendulum:running", "pendulum:draft"), "pendulum:objective"), "draft");
  const running = issues.filter((i) => stateOf(i, null) === "Running").length;
  const pick = (env, maxConcurrent) => selectReady({ issues: issues.filter((i) => (env.PENDULUM_LOCAL ? BACKENDS.local : BACKENDS.actions).trigger.routes(i, env)), running, maxConcurrent, dailyUsd: 0 });
  for (const env of [{}, { PENDULUM_LOCAL: "1" }, { PENDULUM_LOCAL: "1", PENDULUM_LOCAL_ALL: "1" }]) {
    const r = pick(env, 3);
    assert.deepEqual([r.ready, r.running, r.reason], [[], 3, "max_concurrent reached"], JSON.stringify(env));
  }
  // One slot free: each route takes it with its own Objective; serve --all routes both and takes the first.
  assert.deepEqual(pick({}, 4).ready, [4]);
  assert.deepEqual(pick({ PENDULUM_LOCAL: "1" }, 4).ready, [5]);
  assert.deepEqual(pick({ PENDULUM_LOCAL: "1", PENDULUM_LOCAL_ALL: "1" }, 4).ready, [4]);
  // The count is of the tick's every Objective (`issues`, drafts out), not of the route's own (`wanted`).
  const dispatch = source("dispatch.mjs");
  assert.match(dispatch, /const running = issues\.filter\(\(i\) => stateOf\(i, statuses\[i\.number\] \?\? null\) === "Running"\)\.length;/);
  assert.match(dispatch, /const issues = listed\.filter\(\(i\) => !drafts\.includes\(i\.number\)\);/);
});

test("local loop where no Action runs (adopt): a Queued pick without pendulum:local is read again, labelled first, and Pendulum's mark names that exact label event, before the Running mark (#455)", async () => {
  const { adoptableBy, stillQueued } = await import("../scripts/dispatch.mjs");
  const { localRouteEvent, localRouteMarker } = await import("../scripts/lib/local.mjs");
  const { setSelf } = await import("../scripts/lib/logic.mjs");
  const queued = issue(9, ["pendulum:objective"]);
  assert.equal(adoptableBy(queued, { adopt: true, named: null }), true);
  assert.equal(adoptableBy(queued, { adopt: false, named: null }), false, "an Action runs, or it is unknown: not this loop's, counted for the start line");
  assert.equal(adoptableBy(issue(9, ["pendulum:objective", "pendulum:running"]), { adopt: true, named: null }), false);
  // The Action, turned on mid-tick, took it before the label: read again, it is Running, so it is neither labelled nor started.
  assert.equal(stillQueued(queued, "pendulum:objective"), true);
  assert.equal(stillQueued(issue(9, ["pendulum:objective", "pendulum:running"]), "pendulum:objective"), false);
  assert.equal(stillQueued(null, "pendulum:objective"), false, "unread: not started this tick");
  // The timeline after the label write: the filing, a stranger's earlier pendulum:local event, and this login's own.
  setSelf("maintainer");
  try {
    const timeline = [
      { id: 4000, event: "labeled", label: { name: "pendulum:objective" }, actor: { login: "maintainer", type: "User" } },
      { id: 4100, event: "labeled", label: { name: "pendulum:local" }, actor: { login: "other", type: "User" } },
      { id: 4242, event: "labeled", label: { name: "pendulum:local" }, actor: { login: "maintainer", type: "User" } },
    ];
    assert.deepEqual(localRouteEvent(timeline), { id: "4242", mine: true });
  } finally {
    setSelf(null);
  }
  assert.equal(localRouteMarker(9, "4242"), "<!-- pendulum:9:local-route:4242 -->");
  // The writes: read again, labelled and marked (adoptLocal: the label, then its mark), then Running.
  const local = source("lib/local.mjs");
  assert.match(local, /await addLabels\(repo, n, \[LOCAL_LABEL\], opts\);\n {2}return markLocalRoute\(repo, n, opts, \{ timeline \}\);/);
  const dispatch = source("dispatch.mjs");
  const mark = dispatch.slice(dispatch.indexOf("for (const [i, n] of picked.ready.entries()) {"));
  const order = ["if (issue && adoptable(issue)) {", "if (!stillQueued(fresh, inputs.objectiveLabel)) {", "await adoptLocal(repo, n, opts)", 'await setStateLabel(repo, n, "running", opts);'].map((s) => mark.indexOf(s));
  assert.ok(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), JSON.stringify(order));
  assert.match(dispatch, /const unrouted = inputs\.issue \? \[\] : issues\.filter\(\(i\) => !wanted\.includes\(i\) && stateOf\(i, statuses\[i\.number\] \?\? null\) === "Queued"\)/);
});

test("claimedLocally: a runner job steps aside only for a fresh claim, or a marked claim whose author cannot be checked; a comments read that keeps failing is not claimed (#167)", async () => {
  const { claimedVerdict } = await import("../scripts/lib/backend.mjs");
  const { ClaimUnread, claimOf } = await import("../scripts/lib/local.mjs");
  const { setSelf, setWriters } = await import("../scripts/lib/logic.mjs");
  const now = Date.now();
  assert.equal(claimedVerdict({ error: new ClaimUnread("#7's comments could not be read (502)") }), false, "an unlabelled Objective's runner job works it, never skips");
  assert.equal(claimedVerdict({ error: new ClaimUnread("#7's claim author could not be checked", { marked: true }) }), true, "may be a live loop's");
  assert.equal(claimedVerdict({ claim: null }), false);
  const backend = source("lib/backend.mjs");
  assert.match(backend, /return claimedVerdict\(\{ claim: await localClaim\(repo, issue, opts\) \}\);/);
  assert.match(backend, /return claimedVerdict\(\{ error: e \}\);/);
  setSelf("pendulum-app[bot]");
  setWriters("acme/app", ["maintainer"]);
  try {
    assert.equal(claimedVerdict({ claim: claimOf([claimed("maintainer", now)], 7, { writersKnown: true, now }) }), true);
    assert.equal(claimedVerdict({ claim: claimOf([claimed("maintainer", now - HOUR)], 7, { writersKnown: true, now }) }), false, "a stale claim holds nothing");
  } finally {
    setSelf(null);
  }
});

test("#715: GitHub's 304 is counted apart from the calls its rate limit counts, with the quota left by a tag of the token; serve keeps its read cache across ticks", async () => {
  const { callPurpose, callsLine, noteCall } = await import("../scripts/lib/github.mjs");
  const calls = { by: new Map(), left: new Map() };
  const headers = new Headers({ "x-ratelimit-remaining": "4321", "x-ratelimit-resource": "core" });
  const repo = callPurpose("https://github.test/repos/acme/app");
  assert.equal(repo, "repo");
  for (const status of [200, 200, 304]) noteCall(calls, repo, status, headers, "t");
  assert.deepEqual(calls.by.get("repo"), { n: 2, free: 1 });
  // The quota left is the token's, by a tag of its SHA-256 (token "t": e3b98a), never the token.
  assert.deepEqual([...calls.left], [["core@e3b98a", 4321]]);
  assert.equal(callsLine({ ...calls, since: Date.now() - HOUR }), "GitHub calls in the last 60 min: 2 counted, 1 answered 304 (not counted): repo 2 (+1 304); quota left: core@e3b98a 4321");
  // Every read of a tick goes with its page's last ETag, and serve keeps the pages across its ticks.
  assert.match(source("dispatch.mjs"), /const opts = \{ token, notice, cache: readCache \?\? new Map\(\) \};/);
  assert.match(source("local.mjs"), /readCache: \(this\.timelines \?\?= new ReadCache\(\)\) \}\);/);
});
