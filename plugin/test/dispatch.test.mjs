import "./temp.mjs";
import assert from "node:assert/strict";
import { drive } from "../scripts/lib/steps.mjs";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { commentChange, relationsSteps } from "../scripts/lib/github.mjs";
import { marker, dailyCapWake, dependenciesRefused, noBlockersCounted, priorityOf, relationFacts, selectReady as selectReadyOf, stageOrder, sumSpend, longestSteps } from "../scripts/lib/logic.mjs";

const source = (f) => readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8");

/** selectReady with each Objective's state (reconcile's, as the dispatcher hands it on) as the fixture's labels name it. */
const STATE = { "pendulum:running": "Running", "pendulum:blocked": "Blocked", "pendulum:question": "Question", "pendulum:in-review": "In review" };
const selectReady = (o) => selectReadyOf({ statuses: Object.fromEntries(o.issues.map((i) => [i.number, i.labels.map((l) => STATE[l.name]).find(Boolean) ?? "Queued"])), ...o });
const issue = (number, labels = [], body = "", extra = {}) => ({ number, labels: labels.map((name) => ({ name })), body, ...extra });

test("priority: P0 before P1 before P2 before unlabelled, then by number", () => {
  const issues = [issue(30, ["P2"]), issue(10), issue(20, ["P0"]), issue(15, ["P1"]), issue(12, ["P0"])];
  const { ready } = selectReady({ issues, maxConcurrent: 10, dailyUsd: 100, spentToday: 0 });
  assert.deepEqual(ready, [12, 20, 15, 30, 10]);
  assert.equal(priorityOf(issue(1, ["bug", "P1"])), 1);
  assert.equal(priorityOf(issue(1, ["P2", "P0"])), 0);
});

test("#1651: an Objective starts at the highest priority waiting for it, through a blocker or the merge order; a stopped one lends nothing", () => {
  const by = (...on) => ({ blockedBy: on.map((number) => ({ number, state: "open" })) });
  const start = (rest, waits) => selectReady({ issues: [issue(1, ["P1"]), issue(9, ["P2"]), ...rest], waits, maxConcurrent: 10, dailyUsd: 100 }).ready;
  assert.deepEqual(start([]), [1, 9]);
  assert.deepEqual(start([issue(20, ["P0"], "", by(9))]), [9, 1], "blocked by it");
  assert.deepEqual(start([issue(20, ["P0", "pendulum:in-review"])], { 20: 9 }), [9, 1], "its PR waits for it");
  assert.deepEqual(start([issue(20, ["P2", "pendulum:in-review"]), issue(21, ["P0"], "", by(20))], { 20: 9 }), [9, 1], "through another");
  assert.deepEqual(start([issue(20, ["P0", "pendulum:blocked"], "", by(9))]), [1, 9], "a person has to act first");
  assert.deepEqual(start([issue(20, ["P0"], "", { blockedBy: [{ number: 9, state: "open", repo: "other/repo" }] })]), [1, 9], "another repository's #9");
  assert.deepEqual(start([issue(20, ["P2"], "", by(21)), issue(21, ["P0"], "", by(20))]), [1, 9], "a cycle ends");
});

test("an Objective with an open PR or a paused stage takes max_concurrent's room before new work of any priority but P0; the older PR first, an early start last", () => {
  const issues = [issue(1, ["P1"], "", { blockedBy: [{ number: 90, state: "open" }] }), issue(2, ["P1"]), issue(3, ["P1"]), issue(4, ["P0"]), issue(5, ["P2"]), issue(6), issue(7, ["P1"])];
  const given = { issues, openPrs: { 2: 31, 3: 30, 5: 29 }, paused: [6], ahead: { 1: "#90" }, dailyUsd: 100 };
  assert.deepEqual(selectReady({ ...given, maxConcurrent: 10 }).ready, [4, 3, 2, 5, 6, 7, 1]);
  assert.deepEqual(selectReady({ ...given, maxConcurrent: 5 }).ready, [4, 3, 2, 5, 6]);
  // Built ahead with its own PR open, it is under way.
  assert.deepEqual(selectReady({ ...given, openPrs: { 1: 32 }, paused: [], maxConcurrent: 3 }).ready, [4, 1, 2]);
});

test("one order for every start: a P0, then work under way by priority, by who is waited for, by kind and by when it became due, then new work", () => {
  const stage = (issue, kind, priority, more = {}) => ({ issue, kind, priority, ...more });
  const stages = [
    stage(1, "work", 1),
    stage(2, "review", 2, { since: "2026-12-02T00:00:00Z" }),
    stage(3, "review", 2, { since: "2026-12-01T00:00:00Z" }),
    stage(4, "work", 2, { underWay: true }),
    stage(5, "rebase", 2),
    stage(6, "resume", 3),
    stage(7, "review", 2, { since: "2026-12-03T00:00:00Z", waitedFor: true }),
    stage(8, "review", 1),
    stage(9, "work", 0),
    stage(10, "review", 0),
    // New work another waits for keeps its place in the new work.
    stage(11, "work", 1, { waitedFor: true }),
  ];
  assert.deepEqual(stageOrder(stages).map((s) => s.issue), [10, 9, 8, 7, 5, 3, 2, 4, 6, 1, 11]);
});

test("#1157: only a summary counting no blocker at all skips the relations; GitHub's lagging open count never starts a blocked Objective", () => {
  const summary = (open, total) => ({ issue_dependencies_summary: { blocked_by: open, total_blocked_by: total, blocking: 0, total_blocking: 0 } });
  // #1: no blocker at all, nothing read; #2: just blocked (GitHub's open count still 0), its blocker open; #3: its one
  // blocker closed; #4: a blocker counted whose relations were not read; #5: a counted blocker the read list left out.
  const issues = [issue(1, [], "", summary(0, 0)), issue(2, [], "", { ...summary(0, 1), blockedBy: [{ number: 9, state: "open" }] }), issue(3, [], "", { ...summary(1, 1), blockedBy: [{ number: 9, state: "closed" }] }), issue(4, [], "", summary(0, 1)), issue(5, [], "", { ...summary(0, 1), blockedBy: [] })];
  assert.deepEqual(issues.map(noBlockersCounted), [true, false, false, false, false]);
  const { ready, skipped } = selectReady({ issues, maxConcurrent: 5, dailyUsd: 100 });
  assert.deepEqual(ready, [1, 3]);
  assert.deepEqual(skipped.map((s) => s.number), [2, 4, 5]);
});

test("#1157: a closed issue's tick is skipped only when GitHub counts it blocking no issue at all, never on its lagging open count", async () => {
  const { closedIssueTicks } = await import("../scripts/dispatch.mjs");
  const closed = (summary) => closedIssueTicks("issues", { action: "closed", issue: { number: 9, labels: [], ...(summary && { issue_dependencies_summary: summary }) } }, { objectiveLabel: "pendulum:objective" });
  assert.deepEqual([closed({ blocking: 0, total_blocking: 0 }), closed({ blocking: 0, total_blocking: 1 }), closed(null)], [false, true, true]);
});

test("#963: only GitHub's blocked-by relations block; a `Blocked by #N` body line does not", () => {
  const issues = [issue(1, [], "Blocked by #5", { blockedBy: [] }), issue(2, [], "", { blockedBy: [{ number: 5, state: "open" }] })];
  const { ready, skipped } = selectReady({ issues, maxConcurrent: 5, dailyUsd: 100 });
  assert.deepEqual(ready, [1]);
  assert.deepEqual(skipped.map((s) => s.number), [2]);
});

test("#1007: a blocker in another repository is named owner/name#n, one in this repository #n", () => {
  const blockedBy = [{ number: 12, state: "open", repo: "clockgrove/pendulum-scratch-2" }, { number: 5, state: "open", repo: "Clockgrove/Pendulum-Scratch" }];
  const { skipped } = selectReady({ issues: [issue(1, [], "", { blockedBy })], repo: "clockgrove/pendulum-scratch", maxConcurrent: 5, dailyUsd: 100 });
  assert.equal(skipped[0].reason, "blocked by clockgrove/pendulum-scratch-2#12, #5");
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

test("#962: daily_usd's hold is its skips' code, whatever they say: the wake at the UTC day's turn, never on a spend not read", () => {
  const now = Date.parse("2026-12-10T15:00:00Z");
  const held = selectReady({ issues: [issue(1)], maxConcurrent: 3, dailyUsd: 1, spentToday: 2 }).skipped.map((s) => ({ ...s, reason: "reworded" }));
  const said = [{ number: 1, reason: "daily_usd reached ($2 of $1)" }];
  assert.deepEqual([dailyCapWake(held, { now }), dailyCapWake(held, { usageError: "HTTP 502", now }), dailyCapWake(said, { now })], [Date.parse("2026-12-11T00:00:00Z"), null, null]);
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
  const issues = [issue(4, [], "", relationFacts({ error: { status: 403, rateLimited: true } })), issue(6)];
  const { ready, skipped } = selectReady({ issues, maxConcurrent: 5, dailyUsd: 100 });
  assert.deepEqual(ready, [6]);
  assert.match(skipped.find((s) => s.number === 4).reason, /rate limited\); next tick$/);
});

test("#1681: one query gives every issue's blockers with the facts a read of each gives; an issue not answered whole is left to its own read", () => {
  const blocker = (number, more = {}) => ({ id: `B${number}`, number, state: "OPEN", stateReason: null, title: `t${number}`, closedAt: null, repository: { nameWithOwner: "o/r" }, ...more });
  const page = (nodes, totalCount = nodes.length) => ({ totalCount, nodes });
  const far = blocker(9, { state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-12-24T00:00:00Z", repository: { nameWithOwner: "o/other" } });
  const answers = {
    relations: [{ id: "I1", blockedBy: page([blocker(3), far]) }, { id: "I2", blockedBy: page([blocker(3)], 101) }, { id: "I4", blockedBy: page([null, blocker(3)]) }, null, { id: "I6", blockedBy: page([blocker(8)]) }, { id: "I7", blockedBy: page([]) }],
    labels: [{ id: "B3", labels: page([{ name: "pendulum:running" }]) }, { id: "B9", labels: page([]) }, null],
  };
  const steps = relationsSteps([1, 2, 4, 5, 6, 7].map((number) => ({ number, node_id: `I${number}` })));
  const asked = [];
  let r = steps.next();
  while (!r.done) {
    asked.push(r.value);
    r = steps.next(answers[r.value.read]);
  }
  assert.deepEqual(asked, [{ read: "relations", ids: ["I1", "I2", "I4", "I5", "I6", "I7"] }, { read: "labels", ids: ["B3", "B9", "B8"] }]);
  assert.deepEqual([...r.value], [
    [1, [{ number: 3, state: "open", repo: "o/r", title: "t3", labels: ["pendulum:running"], closedAt: null, stateReason: null }, { number: 9, state: "closed", repo: "o/other", title: "t9", labels: [], closedAt: "2026-12-24T00:00:00Z", stateReason: "completed" }]],
    [7, []],
  ]);
});

test("#970: a refused blocked_by read keeps the issue unpicked with its cause and fix: 404/410 unavailable, 403 a permission, never a next tick", () => {
  assert.deepEqual(relationFacts({ relations: [{ number: 3, state: "closed" }] }), { blockedBy: [{ number: 3, state: "closed" }] });
  assert.equal(relationFacts({ error: { status: 500 } }), null, "any other error is the caller's to throw");
  const unavailable = relationFacts({ error: { status: 404 } }).relationsUnread;
  const forbidden = relationFacts({ error: { status: 403 } }).relationsUnread;
  assert.deepEqual([unavailable.next, forbidden.next], [false, false]);
  assert.equal(relationFacts({ error: { status: 410 } }).relationsUnread.why, unavailable.why.replace("404", "410"));
  assert.notEqual(dependenciesRefused({ status: 404 }).fix, dependenciesRefused({ status: 403 }).fix, "unavailable and forbidden have different fixes");
  const { ready, skipped } = selectReady({ issues: [issue(4, [], "", relationFacts({ error: { status: 404 } })), issue(5, [], "", relationFacts({ error: { status: 403 } })), issue(6)], maxConcurrent: 5, dailyUsd: 100 });
  assert.deepEqual(ready, [6]);
  assert.deepEqual(
    skipped.map((s) => s.reason),
    [`blocked-by relations not read: ${unavailable.why}`, `blocked-by relations not read: ${forbidden.why}`],
  );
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
  assert.deepEqual(queueRetry([manual], { since }), { hold: { at: manual.at, code: "dequeued", by: "kirk" }, drops: 0 }, "a hand removal stays out");
  assert.deepEqual(queueRetry([timedOut, manual], { since, self: "pendulum-app[bot]" }).hold, { at: manual.at, code: "dequeued", by: "kirk" }, "a hand removal after a drop is still a hold");
  assert.deepEqual(queueRetry([manual, { at: "2026-11-09T11:30:00Z", reason: "failed_checks", actor: q }], { since }), { enqueue: true, drops: 1, last: { at: "2026-11-09T11:30:00Z", code: "failed_checks" } }, "re-enqueued by the person and dropped by the queue: one drop, the hold not counted");
  assert.equal(queueRetry([manual, manual], { since: "2026-11-09T11:00:00Z" }).enqueue, true, "a new head after the hold puts it back");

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

test("#1194: a maintainer's hand removal holds through a later review, under the serve's own login too; only Pendulum's recorded removal is a drop", async () => {
  const { STALL_CODE, queueRetry } = await import("../scripts/lib/logic.mjs");
  // clockgrove#965's PR: the local serve and the maintainer act as one person's login; the review stage ran again after the dequeue.
  const self = "kirk";
  const head = "2026-12-13T20:20:29Z";
  const review = "2026-12-13T20:32:00Z";
  const byHand = { at: "2026-12-13T20:31:35Z", reason: "manual", actor: "kirk", person: true };
  assert.equal(queueRetry([byHand], { since: review, holdSince: head, self }).hold.at, byHand.at, "the review after it does not put it back");
  assert.equal(queueRetry([byHand], { since: review, holdSince: "2026-12-13T20:40:00Z", self }).enqueue, true, "a new head does");
  assert.deepEqual(queueRetry([{ ...byHand, code: STALL_CODE }], { since: head, self }).last, { at: byHand.at, code: STALL_CODE, pendulum: true }, "the serve's own removal, its record read back, is a drop");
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
  assert.deepEqual(queueRetry([person], { since, self }).hold, { at: person.at, code: "dequeued", by: "kirk" }, "a person's removal stays a hold");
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
  assert.equal(requeueLine(300, { at: "2026-11-09T10:40:04Z", code: "checks_timed_out" }, 2), "Pendulum: the merge queue dropped PR #300 (checks_timed_out) at Nov 9, 10:40:04 AM UTC; enqueued again (try 2).");
  assert.equal(requeueLine(300, { at: "<b>", code: "unknown" }, 2), "Pendulum: the merge queue dropped PR #300 (unknown) at an unknown time; enqueued again (try 2).");
  assert.equal(requeueLine(300, { at: "2026-11-09T10:40:04.123Z", code: "failed_checks" }, 2).includes("\n"), false);
});

test("#962: a work job is finishing once its final tick step has started, by GitHub's step number from the run's own workflow file, whatever the step is named", async () => {
  const { finalTickStep, liveJobsOf } = await import("../scripts/lib/github.mjs");
  const { parseYaml } = await import("../scripts/lib/yaml.mjs");
  const { renderWorkflow } = await import("../scripts/setup.mjs");
  const doc = parseYaml(renderWorkflow(readFileSync(new URL("../workflow-template.yml", import.meta.url), "utf8"), { harness: "claude", runs_on: "ubuntu-latest", action: "clockgrove/pendulum@v1.2.3", ci_workflow: "Quality", default_branch: "main" }));
  // GitHub's "Set up job" is step 1; the template's steps follow in order, so the tick, its last step, has the last number.
  const tick = finalTickStep(doc);
  assert.equal(doc.jobs.work.steps[tick - 2], doc.jobs.work.steps.at(-1));
  // A file rendered from an older template, or one whose work job runs in a container, numbers the tick differently.
  const steps = (n) => Array.from({ length: n }, () => ({ run: "x" }));
  assert.deepEqual([finalTickStep({ jobs: { work: { steps: steps(5) } } }), finalTickStep({ jobs: { work: { container: "node:24", steps: steps(5) } } }), finalTickStep({ jobs: {} })], [6, 7, null]);
  const job = (number, status) => ({ name: "work (12)", status: "in_progress", steps: [{ name: "renamed", number, status }] });
  assert.deepEqual([job(tick, "in_progress"), job(tick - 1, "completed"), job(tick, "queued")].map((j) => liveJobsOf([j], undefined, tick).finishing.has(12)), [true, false, false]);
  assert.equal(liveJobsOf([job(tick, "in_progress")], undefined, null).finishing.has(12), false);
});

test("activePendulumJobs: a run's jobs not yet completed are live, by Objective; a failed listing throws for the strict callers, so the dispatcher leaves a Running Objective alone instead of Blocking it as vanished", async () => {
  const { liveJobsOf } = await import("../scripts/lib/github.mjs");
  assert.deepEqual([...liveJobsOf([{ name: "work (12)", status: "in_progress" }, { name: "work (13)", status: "completed" }]).work], [12]);
  const github = source("lib/github.mjs");
  assert.match(github, /const read = \(path\) => rest\(path, opts\)\.catch\(\(e\) => \{\n {4}if \(strict\) throw e;\n {4}return null;/, "a failed listing is no answer, never 'no job alive'; the lenient listing reads it as none");
  assert.match(source("dispatch.mjs"), /: await activePendulumJobs\(repo, readToken, \{ strict: true \}\)\.catch\(\(e\) => \{\n\s+log\(`live jobs could not be listed[^\n]*stale Running left alone`\);\n\s+retry\("live jobs"\);\n\s+return null;/);
});

const HOUR = 3600_000;

test("#896: a process keeps its whole count and the lowest quota left per token, which a later, higher answer does not raise", async () => {
  const { noteCall } = await import("../scripts/lib/github.mjs");
  const calls = { by: new Map(), left: new Map(), all: new Map(), low: new Map() };
  const at = (n) => new Headers({ "x-ratelimit-remaining": String(n), "x-ratelimit-resource": "core" });
  noteCall(calls, "repo", 200, at(900), "t");
  calls.by.clear(); // an hourly take
  noteCall(calls, "repo", 200, at(4800), "t"); // after the quota's reset
  assert.deepEqual([calls.all.get("repo"), calls.left.get("core@e3b98a"), calls.low.get("core@e3b98a")], [{ n: 2, free: 0 }, 4800, 900]);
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
  assert.equal(callsLine({ ...calls, since: Date.now() - HOUR }), "GitHub calls in the last 60 min: 2 counted (2 core, 0 GraphQL), 1 answered 304 (not counted): repo 2 (+1 304); quota left: core@e3b98a 4321");
  // Every read of a tick goes with its page's last ETag, and serve keeps the pages across its ticks.
  assert.match(source("dispatch.mjs"), /const opts = \{ token, notice, cache: readCache \?\? new Map\(\), project: inputs\.project \};/);
  assert.match(source("local.mjs"), /readCache: \(this\.timelines \?\?= new ReadCache\(\)\), kept: \(this\.kept \?\?= new Map\(\)\) \}\);/);
});

test("#1980: a loop whose token may not see the board says so once and asks again within the hour, at once with a new token", async () => {
  const { boardOf } = await import("../scripts/dispatch.mjs");
  const { graphqlError } = await import("../scripts/lib/github.mjs");
  const { boardRefusedLine } = await import("../scripts/lib/local.mjs");
  const refusal = graphqlError(200, new Headers(), { data: { repository: null }, errors: [{ type: "FORBIDDEN", path: ["repository", "projectsV2"], message: "m" }] }, "");
  const board = { id: "PVT_1" };
  const held = {};
  const said = [];
  let asked = 0;
  const tick = async (token, minutes, answer, local = true) => {
    const before = asked;
    const r = await boardOf(held, { token, now: minutes * 60_000, local, find: async () => { asked += 1; if (answer instanceof Error) throw answer; return answer; }, say: (line) => said.push(line) });
    return [r, asked - before];
  };
  assert.deepEqual(await tick("t", 0, refusal), [null, 1]);
  assert.deepEqual(await tick("t", 59, board), [null, 0]);
  assert.deepEqual(await tick("t", 60, refusal), [null, 1]);
  assert.deepEqual(said, [boardRefusedLine]);
  assert.deepEqual(await tick("u", 61, board), [board, 1]);
  assert.equal(said.length, 2);
  // An outage is no refusal, and Actions has no local token: each is said and asked again at the next tick.
  const away = graphqlError(502, new Headers(), null, "away");
  for (const [answer, local] of [[away, true], [refusal, false]]) for (let i = 0; i < 2; i += 1) assert.deepEqual(await tick("u", 62, answer, local), [null, 1]);
  assert.equal(said.length, 6);
});

test("#1020: calls Pendulum already knows the answer to are not made; the calls line splits core from GraphQL", async () => {
  const { callsLine, closedSince, noteCall } = await import("../scripts/lib/github.mjs");
  const { workflowFileReader } = await import("../scripts/lib/triage.mjs");
  const { refusalHeld } = await import("../scripts/lib/local.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // The closed-Objectives listing asks one URL an hour, so its kept page can answer 304.
  const at = Date.parse("2026-12-10T09:05:00Z");
  assert.deepEqual([closedSince(at), closedSince(at + 50 * 60_000), closedSince(at + 56 * 60_000)], ["2026-12-10T09:00:00.000Z", "2026-12-10T09:00:00.000Z", "2026-12-10T10:00:00.000Z"]);
  // A refused variables read stands an hour for the token refused, and a new token asks at once.
  const refusal = { refused: 403, refusedWith: "t", refusedAt: at };
  assert.deepEqual([refusalHeld({ ...refusal, token: "t", now: at + 59 * 60_000 }), refusalHeld({ ...refusal, token: "t", now: at + HOUR }), refusalHeld({ ...refusal, token: "u", now: at + 60_000 })], [true, false, false]);
  // A workflow file at the head is read from the stage's clone: no repository or token to reach GitHub with is needed.
  const dir = mkdtempSync(join(tmpdir(), "wf-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: CI\n");
  git("add", ".");
  git("commit", "-qm", "ci");
  const read = workflowFileReader({ repo: null, sha: git("rev-parse", "HEAD"), token: null, dir });
  assert.equal(await read(".github/workflows/ci.yml"), "name: CI\n");
  // GraphQL's calls are named apart from core's.
  const calls = { by: new Map(), left: new Map() };
  noteCall(calls, "repo", 200, new Headers(), "t");
  noteCall(calls, "graphql", 200, new Headers(), "t");
  assert.equal(callsLine({ ...calls, since: Date.now() - HOUR }), "GitHub calls in the last 60 min: 2 counted (1 core, 1 GraphQL), 0 answered 304 (not counted): repo 1, graphql 1; quota left: not seen");
});

test("an unchanged marked comment needs no edit after its header is computed", () => {
  const mark = marker(7, "plan");
  const existing = { body: `${mark} v1\ntext` };
  assert.equal(commentChange(existing, mark, "text", (now) => now), null);
  assert.equal(commentChange(existing, mark, "text", " v2"), `${mark} v2\ntext`);
});

test("#1021: a stage keeps its issue's comments between reads of the issue, and lists them again at one that shows any change", async () => {
  const { keptComments, listComments, mirrorComments, noteCommentWrite, noteIssueRead, repoOf, unmirrorComments } = await import("../scripts/lib/github.mjs");
  const repo = repoOf("Acme/App");
  mirrorComments(repo, 7);
  const m = keptComments(repo, 7);
  const listed = () => Object.assign(m, { list: [{ id: 1, body: "plan", updated_at: "2026-12-11T06:00:00Z" }], known: Date.parse("2026-12-11T06:00:00Z") });
  // As its first listing leaves it; nothing changed since: the copy stands.
  listed();
  noteIssueRead("repos/acme/app/issues/7", { comments: 1, updated_at: "2026-12-11T06:00:00Z" });
  assert.equal(m.list.length, 1);
  // Its own writes are in the copy at once, and the copy is listed from with no call (no token, no GitHub to answer).
  noteCommentWrite({ method: "POST", path: "repos/acme/app/issues/7/comments", data: { id: 2, body: "card", updated_at: "2026-12-11T06:01:00Z" } });
  noteCommentWrite({ method: "PATCH", path: "repos/acme/app/issues/comments/1", data: { id: 1, body: "plan v2", updated_at: "2026-12-11T06:02:00Z" } });
  noteCommentWrite({ method: "POST", path: "repos/acme/app/issues/8/comments", data: { id: 3, body: "elsewhere", updated_at: "2026-12-11T06:02:30Z" } });
  assert.deepEqual((await listComments(repo, 7, {})).map((c) => [c.id, c.body]), [[1, "plan v2"], [2, "card"]]);
  noteCommentWrite({ method: "DELETE", path: "repos/acme/app/issues/comments/2", status: 204 });
  assert.deepEqual(m.list.map((c) => c.id), [1]);
  // A read of the issue after its own write: someone's edit before that write would show the same time, so it lists again.
  noteIssueRead("repos/acme/app/issues/7", { comments: 1, updated_at: "2026-12-11T06:02:00Z" });
  assert.equal(m.list, null);
  // Someone else's comment.
  listed();
  noteIssueRead("repos/acme/app/issues/7", { comments: 2, updated_at: "2026-12-11T06:00:00Z" });
  assert.equal(m.list, null);
  // An edit of a comment of this issue the copy lacks: it was not current.
  listed();
  noteCommentWrite({ method: "PATCH", path: "repos/acme/app/issues/comments/9", data: { id: 9, body: "lease", updated_at: "2026-12-11T06:06:00Z", issue_url: "https://api.github.com/repos/Acme/App/issues/7" } });
  assert.equal(m.list, null);
  unmirrorComments(repo, 7);
});

test("#1022: a lease renewed every five minutes, a failed renewal again in a minute, stays live through three expiries", async (t) => {
  const { LEASE_MS, LEASE_RENEW_MS, LEASE_RETRY_MS, renewEvery, renewalNext } = await import("../scripts/lib/reconcile.mjs");
  assert.deepEqual([LEASE_RENEW_MS, LEASE_RETRY_MS, Math.floor(LEASE_MS / LEASE_RENEW_MS)], [5 * 60_000, 60_000, 3]);
  assert.deepEqual([renewalNext({ ok: true }), renewalNext({ unread: true }), renewalNext({ ok: false, lost: "other" })], ["ok", "retry", "end"]);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const settle = () => new Promise((r) => setImmediate(r));
  // A stage that runs three expiries long, its clock a second a step.
  const run = async (renew, ms = 3 * LEASE_MS + 60_000) => {
    for (let at = 0; at < ms; at += 1000) {
      t.mock.timers.tick(1000);
      await settle();
    }
    return renew;
  };
  let landed = 0;
  let worst = 0;
  let n = 0;
  // Two renewals in a row fail (a throw, then an unread answer), and later one more.
  const answers = ["ok", "throw", "retry", "ok", "ok", "throw", "ok"];
  const stop = renewEvery(async () => {
    const a = answers[n++] ?? "ok";
    if (a === "throw") throw new Error("ECONNRESET");
    if (a === "ok") {
      worst = Math.max(worst, Date.now() - landed);
      landed = Date.now();
    }
    return a;
  });
  await run();
  const ended = stop();
  await settle();
  await ended;
  worst = Math.max(worst, Date.now() - landed);
  // The longest time without a renewal: 5 min, then two that failed a minute apart, then one that landed.
  assert.deepEqual([worst, worst < LEASE_MS, n > 9], [7 * 60_000, true, true]);
  // "end": the lease is another holder's; no renewal follows.
  let after = 0;
  const gone = renewEvery(async () => (after++, "end"));
  await run(null, 3 * LEASE_RENEW_MS);
  await gone();
  assert.equal(after, 1);
});

test("#911: a settle-loop read made before the tick's first merge is not used after it", async () => {
  const { prefetched } = await import("../scripts/dispatch.mjs");
  const pre = new Map([[7, { open: { number: 70 } }]]);
  assert.ok(prefetched(pre, 7, []));
  assert.equal(prefetched(pre, 7, [5]), null);
});

test("#1023: an event's tick reads only the Objective it names, a schedule's every one, and none a local loop routes", async () => {
  const { closedHere, tickReads, tickScope } = await import("../scripts/dispatch.mjs");
  const { hasLocalLabel } = await import("../scripts/lib/local.mjs");
  const routes = (i) => !hasLocalLabel(i);
  const repository = { full_name: "o/r" };
  // #1 Running, #2 a Question, #3 In review, #4 a local loop's and Queued: nothing Queued the Action could start.
  const listed = [issue(1, ["pendulum:running"]), issue(2, ["pendulum:question"]), issue(3, ["pendulum:in-review"]), issue(4, ["pendulum:local"])];
  const pr = (ref, full = "o/r") => ({ head: { ref, repo: { full_name: full } } });
  const scope = (name, payload, o = {}) => tickScope(name, { repository, ...payload }, { listed, routes, maxConcurrent: 3, ...o });
  const full = { full: true };
  assert.deepEqual(
    [
      scope("issues", { action: "labeled", issue: { number: 2 } }),
      scope("issue_comment", { action: "created", issue: { number: 2 } }),
      scope("issue_comment", { action: "created", issue: { number: 3, pull_request: {} } }),
      scope("pull_request", { action: "dequeued", pull_request: pr("pendulum/3") }),
      scope("pull_request", { action: "dequeued", pull_request: pr("pendulum/3", "fork/r") }),
      scope("pull_request_review", { action: "submitted", pull_request: pr("pendulum/3") }),
      scope("check_suite", { action: "completed", check_suite: { head_branch: "pendulum/3", head_repository: repository } }),
      scope("workflow_run", { action: "completed", workflow_run: { head_branch: "pendulum/3", head_repository: repository } }),
      scope("workflow_run", { action: "completed", workflow_run: { head_branch: "pendulum/3", head_repository: { full_name: "fork/r" } } }),
    ],
    [{ issues: [2] }, { issues: [2] }, full, full, full, { issues: [3] }, { issues: [3] }, { issues: [3] }, full],
  );
  // #1101: a stop of an Objective (a Block, a Question, Draft, a restart, its label off) or a dequeue may release PRs the
  // merge order held behind it: the full pass reads them on that event.
  assert.deepEqual([scope("issues", { action: "labeled", issue: { number: 3 }, label: { name: "pendulum:blocked" } }), scope("issues", { action: "unlabeled", issue: { number: 3 }, label: { name: "pendulum:objective" } })], [full, full]);
  // A close or a merge frees others, a wait for the default branch may be any Objective's, and a schedule, a manual
  // run, a wake and a job's last step are the full pass.
  assert.deepEqual(
    [
      scope("issues", { action: "closed", issue: { number: 2 } }),
      scope("pull_request", { action: "closed", pull_request: { ...pr("pendulum/3"), merged: true } }),
      scope("check_suite", { action: "completed", check_suite: { head_branch: "main", head_repository: repository } }),
      scope("schedule", {}),
      scope("workflow_dispatch", { inputs: { wake: "retry 2026-12-11T00:00:00Z" } }),
    ],
    [full, full, full, full, full],
  );
  // A Queued Objective of this route the event does not name, with a slot free, is a dropped full tick's start: full.
  // Not with every slot taken, nor blocked by GitHub's count.
  const queued = [...listed, issue(5)];
  const blocked = [...listed, issue(5, [], "", { issue_dependencies_summary: { blocked_by: 1 } })];
  const comment = ["issue_comment", { action: "created", issue: { number: 2 } }];
  assert.deepEqual([scope(...comment, { listed: queued }), scope(...comment, { listed: queued, maxConcurrent: 1 }), scope(...comment, { listed: blocked })], [{ full: true, issues: [2] }, { issues: [2] }, { issues: [2] }]);
  // #1356: a Waiting label left on one whose last blocker GitHub counts closed is no state: its start is owed.
  const unblocked = [...listed, issue(5, ["pendulum:waiting"], "", { issue_dependencies_summary: { blocked_by: 0 } })];
  assert.deepEqual(scope(...comment, { listed: unblocked }), { full: true, issues: [2] });
  // A local loop's Objective is read on no tick, named or not.
  const numbers = (s) => tickReads(listed, s, routes).map((i) => i.number);
  assert.deepEqual([numbers(full), numbers({ issues: [3] }), numbers({ issues: [4] })], [[1, 2, 3], [3], []]);
  // The Done pass of a tick other than the scheduled one reads only closed Objectives whose finish may be due (#1038):
  // named, still labelled (its close's tick may have been replaced by this one), or closed within the hour.
  const now = Date.parse("2026-12-11T09:00:00Z");
  const closed = [issue(8, [], "", { closed_at: "2026-12-10T09:00:00Z" }), issue(9, [], "", { closed_at: "2026-12-10T09:00:00Z" }), issue(10, ["pendulum:in-review"], "", { closed_at: "2026-12-10T09:00:00Z" }), issue(11, [], "", { closed_at: "2026-12-11T08:30:00Z" })];
  const read = (s, sweep = false) => closedHere(closed, s, { sweep, now }).map((i) => i.number);
  // A full tick its event still names (a start was owed) reads that one too.
  assert.deepEqual([read(full, true), read(full), read({ issues: [9] }), read({ full: true, issues: [8] })], [[8, 9, 10, 11], [10, 11], [9, 10, 11], [8, 10, 11]]);
});

test("#1356: a Queued-Waiting draw waits for the starts; the stopped pass takes pendulum:waiting off an Objective made a Draft or with its label off, and off no other", async () => {
  const { waitingDraw, waitingOrder, waitingStops } = await import("../scripts/dispatch.mjs");
  // A move between Queued and Waiting waits until after the tick's starts; any other draw is made at once.
  assert.deepEqual([waitingDraw("Waiting", []), waitingDraw("Queued", ["pendulum:waiting"]), waitingDraw("Queued", []), waitingDraw("Running", ["pendulum:waiting"])], [true, true, false, false]);
  // A card the token cannot move stays mismatched every tick: those still missing or keeping a wrong label go first.
  const d = (n, state, labels) => ({ issue: { number: n }, r: { facts: { labels } }, state });
  const order = waitingOrder([d(1, "Waiting", ["pendulum:waiting"]), d(2, "Waiting", []), d(3, "Queued", ["pendulum:waiting"]), d(4, "Waiting", ["pendulum:waiting"])]);
  assert.deepEqual(order.map((x) => x.issue.number), [2, 3, 1, 4]);
  const list = [issue(1, ["pendulum:objective", "pendulum:waiting", "pendulum:draft"]), issue(2, ["pendulum:waiting"]), issue(3, ["pendulum:objective", "pendulum:waiting"]), issue(4, ["pendulum:objective", "pendulum:waiting", "pendulum:restart"])];
  assert.deepEqual(waitingStops(list, "pendulum:objective").map((i) => i.number), [1, 2]);
  assert.deepEqual(waitingStops(list, "pendulum:objective", (i) => i.number !== 2).map((i) => i.number), [1]);
});

test("#1021: a stage's start checks read each workflow path once per token, however many checks read it", async () => {
  const { readOnce } = await import("../scripts/doctor.mjs");
  const asked = [];
  const read = async (path, opts) => (asked.push([path, opts.token]), path);
  const memo = new Map();
  const raw = { raw: "Accept: application/vnd.github.raw+json" };
  for (let i = 0; i < 3; i += 1) await readOnce(memo, "repos/o/r/contents/.github/workflows/ci.yml", { token: "job", ...raw }, read);
  await readOnce(memo, "repos/o/r/contents/.github/workflows/ci.yml", { token: "app", ...raw }, read);
  await readOnce(null, "repos/o/r/actions/workflows", { token: "job" }, read);
  await readOnce(null, "repos/o/r/actions/workflows", { token: "job" }, read);
  assert.equal(asked.length, 4);
});

test("#1021: every GET of a stage goes through its read cache, a raw one included; a write and a log's tail do not", async () => {
  const { readsFor } = await import("../scripts/lib/github.mjs");
  const stage = new Map();
  const own = new Map();
  assert.deepEqual(
    [readsFor({ method: "GET" }, stage), readsFor({ method: "GET", cache: own }, stage), readsFor({ method: "PATCH" }, stage), readsFor({ method: "GET", maxBytes: 1024 }, stage), readsFor({ method: "GET" }, null)],
    [stage, own, null, null, null],
  );
});

test("#1021: the pages a stage read go back to the reads file over the file's current copy; one it only loaded overwrites no newer one", async () => {
  const { ReadCache, loadReads, saveReads } = await import("../scripts/lib/github.mjs");
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const file = join(mkdtempSync(join(tmpdir(), "reads-")), "reads", "acme--app.json");
  const page = (etag, n = 10) => ({ etag, text: "x".repeat(n), link: null });
  const first = new ReadCache();
  first.set("t1 repos/acme/app", page('"a"'));
  first.set("t1 repos/acme/app/rulesets", page('"r1"'));
  first.set("t1 repos/acme/app/contents/ci.yml", page('"w"', 1_000_000));
  saveReads(file, first);
  // Two stages start from that file; the other one saves a newer rulesets page first.
  const mine = new ReadCache();
  loadReads(file, mine);
  mine.read = new Set();
  const other = new ReadCache();
  other.set("t1 repos/acme/app/rulesets", page('"r2"'));
  saveReads(file, other);
  mine.set("t1 repos/acme/app/collaborators", page('"c"'));
  mine.read.add("t1 repos/acme/app/collaborators");
  saveReads(file, mine);
  const pages = JSON.parse(readFileSync(file, "utf8")).pages.map(([k, v]) => [k, v.etag]);
  assert.deepEqual(pages, [["t1 repos/acme/app", '"a"'], ["t1 repos/acme/app/rulesets", '"r2"'], ["t1 repos/acme/app/collaborators", '"c"']]);
});

test("#1742: a loop's read cache keeps every page it read in the last two hours, however many or large, and drops what it stopped reading", async () => {
  const { ReadCache, READ_KEPT_MS } = await import("../scripts/lib/github.mjs");
  let now = 0;
  const cache = new ReadCache({ now: () => now });
  const stage = new ReadCache({ now: () => now, keptMs: Infinity });
  stage.set("rulesets", { etag: "r", text: "", link: null });
  const page = { etag: "e", text: "x".repeat(20_000), link: null };
  const keys = Array.from({ length: 2_500 }, (_, i) => `issues/${i}/comments`);
  cache.set("a closed pull request", page);
  let missed = 0;
  // Each tick reads every page in turn, as the loop does.
  for (const at of [0, READ_KEPT_MS / 2, READ_KEPT_MS, READ_KEPT_MS + 1]) {
    now = at;
    for (const k of keys) {
      if (at && !cache.has(k)) missed++;
      cache.set(k, page);
    }
  }
  assert.equal(missed, 0);
  assert.deepEqual([cache.size, cache.has("a closed pull request")], [keys.length, false]);
  // A stage's own cache keeps what it read once at its start, however long it runs.
  stage.set("issues/1/comments", page);
  assert.deepEqual([...stage.keys()], ["rulesets", "issues/1/comments"]);
});

test("#1021: a full reads file drops the pages the fewest stages read first, an issue's or a PR's before those every start reads; keys part by token and Accept", async () => {
  const { keptPages, readKey } = await import("../scripts/lib/github.mjs");
  const page = (stages) => ({ etag: "e", text: "x".repeat(50), link: null, stages });
  const before = [["rulesets", page(3)], ["issues/7/comments", page(1)], ["collaborators", page(3)], ["pulls/8 diff", page(1)], ["user", page(2)]];
  assert.deepEqual(keptPages(before, [], { maxBytes: 300 }).map(([k]) => k), ["rulesets", "collaborators", "user"]);
  // A page this process read counts its stage, and is the newest: the issue's comments outlast the diff no stage read
  // again and the older page read as often.
  assert.deepEqual(keptPages(before, [["issues/7/comments", page(1)]], { maxBytes: 300 }).map(([k, v]) => [k, v.stages]), [["rulesets", 3], ["collaborators", 3], ["issues/7/comments", 2]]);
  const api = "https://api.github.com/repos/acme/app/contents/a";
  const keys = new Set([readKey(api, { token: "one" }), readKey(api, { token: "two" }), readKey(api, { token: "one", raw: "application/vnd.github.raw" })]);
  assert.equal(keys.size, 3);
});

test("#1502: a closed issue wakes only the open Objectives it blocks in other repositories, and the wake's tick reads the one it names", async () => {
  const { crossWakes, WAKE_EVENT } = await import("../scripts/lib/logic.mjs");
  const { tickScope } = await import("../scripts/dispatch.mjs");
  const blocked = (repo, number, state, labels) => ({ number, state, labels: labels.map((name) => ({ name })), repository_url: `https://api.github.com/repos/${repo}` });
  const items = [blocked("clockgrove/text", 7, "open", ["pendulum:objective"]), blocked("Clockgrove/Engine", 8, "open", ["pendulum:objective"]), blocked("clockgrove/text", 9, "closed", ["pendulum:objective"]), blocked("clockgrove/text", 10, "open", ["bug"])];
  assert.deepEqual(crossWakes(items, { here: "clockgrove/engine", objectiveLabel: "pendulum:objective" }), [{ repo: "clockgrove/text", issue: 7 }]);
  assert.deepEqual(tickScope("repository_dispatch", { action: WAKE_EVENT, client_payload: { issue: 7 } }, { listed: [] }), { issues: [7] });
});

test("a tick's write GitHub fails under the lease is owed to the next tick, and the tick goes on", async () => {
  const { leasedWrite } = await import("../scripts/dispatch.mjs");
  const retries = [];
  const io = { retry: (what) => retries.push(what), note: () => {} };
  assert.equal(await leasedWrite(7, "resume", () => Promise.reject(Object.assign(new Error("Validation Failed"), { status: 422 })), io), null);
  assert.equal(await leasedWrite(7, "resume", async () => ({ held: { holder: "run:1", action: "work" } }), io), null);
  assert.equal(retries.length, 2);
  assert.equal(await leasedWrite(7, "resume", async () => ({ result: false }), io), false);
  assert.equal(retries.length, 2);
});

test("a refused restart's label comes off only once its Block is on record", async () => {
  const { refusedRestartBlock, refusedRestartSteps } = await import("../scripts/dispatch.mjs");
  const run = async (block) => {
    const asked = [];
    const done = await drive(refusedRestartSteps(7, () => {}), (s) => (asked.push(s.write), s.write === "block" ? block() : null));
    return { done, asked };
  };
  assert.deepEqual(await run(async () => ({})), { done: true, asked: ["block", "unlabel"] });
  assert.deepEqual(await run(() => Promise.reject(Object.assign(new Error("x"), { status: 502 }))), { done: false, asked: ["block"] });
  // The label still on at a later tick, with this restart's Block the newest record: the pass only takes the label off.
  const asked = "2026-12-03T12:00:00Z";
  const record = (more) => ({ kind: "blocked", stage: "restart", at: "2026-12-03T12:00:05Z", ...more });
  assert.deepEqual([record({}), record({ at: "2026-12-03T11:00:00Z" }), record({ stage: "work" }), undefined].map((r) => refusedRestartBlock(r, asked)), [true, false, false, false]);
});

test("#1729: a check's end on a blocker's branch is a full tick when an Objective waits on one blocker: that end may be what it starts on", async () => {
  const { tickScope } = await import("../scripts/dispatch.mjs");
  const repository = { full_name: "acme/app" };
  const issue = (number, labels, summary) => ({ number, labels: labels.map((name) => ({ name })), issue_dependencies_summary: summary });
  const listed = [issue(3, ["pendulum:in-review"], { blocking: 1, blocked_by: 0 }), issue(7, ["pendulum:waiting"], { blocking: 0, blocked_by: 1 })];
  const scope = (name, payload, l = listed) => tickScope(name, { repository, ...payload }, { listed: l, maxConcurrent: 3 });
  assert.deepEqual(scope("check_suite", { check_suite: { head_branch: "pendulum/3" } }), { full: true, issues: [3] });
  // No dependent of its own, a dependent with two open blockers, or an event that is no check's end: its own Objective alone.
  assert.deepEqual(scope("check_suite", { check_suite: { head_branch: "pendulum/3" } }, [listed[0], issue(7, ["pendulum:waiting"], { blocked_by: 2 })]), { issues: [3] });
  assert.deepEqual(scope("pull_request_review", { pull_request: { head: { ref: "pendulum/3", repo: repository }, base: { repo: repository } } }), { issues: [3] });
});

test("#1794: a tick names its three longest steps, and none that took no time", () => {
  assert.deepEqual([longestSteps({ issues: 400, done: 86_000, locks: 9_000, facts: 8_000, review: 2_000 }), longestSteps({ issues: 400, facts: 1_200 }), longestSteps({ issues: 400 }), longestSteps(null)], ["done 86 s, locks 9 s, facts 8 s", "facts 1 s", "", ""]);
});
