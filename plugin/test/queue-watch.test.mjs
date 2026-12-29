import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { watchStep } from "../scripts/dispatch.mjs";
import { ACTIONS_APP_ID, HUNG_CODE, QUEUE_CLEARED_MAX, STALL_DEFAULTS, hungOutcome, queueGate, queueHangs, queueSince, queueStall, setSelf, setVerified, stepKey } from "../scripts/lib/logic.mjs";
import { mergeBlockReason, queueRedBody, queueRedKind, queueRedMarker, queueRedRecords, queueRedSteps, queueTryEnd, requeueBody, slowHangSteps } from "../scripts/lib/session.mjs";
import { exitRecord, exitsBody, lastBlockAt } from "../scripts/lib/reconcile.mjs";
import { recoveryEpoch } from "../scripts/lib/stop.mjs";
import { jobCancel, unsureRed } from "../scripts/lib/triage.mjs";
import { openProgressCheck } from "../scripts/lib/fix-progress.mjs";
import { stepOf } from "../scripts/lib/progress-card.mjs";
import { HEAD, SELF, mergeOf, stepName } from "./fixtures/merge-steps.mjs";
import { inOrder, stepsOf } from "./fixtures/steps.mjs";

// #2683: in the scratch repository, PR #468's queue commit hung in CI's setup step; the queue dropped it with checks_timed_out, and
// the `dequeued` run that would re-enqueue it was held for approval (its actor, github-merge-queue[bot], is an outside
// contributor under all_external_contributors). Recovery must come from the queue watch, which no approval holds.
// The merge pass (session.mjs mergeSteps, on PR #12 of Objective 2: fixtures/merge-steps.mjs) and the review stage's
// read of a red drop (queueRedSteps) are driven with GitHub's answers as plain values.

setSelf(SELF);
const ISSUE = 2;
const PR = 12;
const MIN = 60_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
/** A removal from the merge queue as github.mjs mergeQueueRemovals gives it. */
const queueDrop = (at, reason = "FAILED_CHECKS") => ({ at, reason, actor: "github-merge-queue", person: false });
/** Pendulum's record of a red drop (queueRedBody) as an issue comment, by Pendulum's login unless `user`. */
const redComment = (rec, user = SELF) => ({ id: Date.parse(rec.at), user: { login: user }, body: `${queueRedMarker(ISSUE, rec.at)}\n${queueRedBody(ISSUE, PR, rec)}`, created_at: rec.at });
/** The head's commit as GitHub's REST gives it, committed at `date`. */
const commitAt = (date) => ({ sha: HEAD, commit: { committer: { date } }, parents: [] });
/** The merge pass's answers after a queue drop: reviewed 5 h ago, its head committed then, no re-entry since. */
const dropped = (removals, more = {}) => ({
  reviews: [[{ id: 1, user: { login: SELF }, body: `<!-- pendulum:${ISSUE}:review -->\nPendulum reviewer`, submitted_at: ago(5 * 3600_000) }]],
  removals: [removals],
  comments: [[]],
  epoch: null,
  commit: commitAt(ago(5 * 3600_000)),
  slow: { cleared: false, pending: null, unread: false },
  "not-started": [[]],
  "failure-lines": "",
  "queue-red": null,
  unlabel: null,
  label: null,
  "requeue-notice": null,
  "requeue-wait": null,
  ...more,
});
const writes = (r, name) => r.asked.filter((s) => s.write === name);

test("queue watch: a PR out of the queue ticks whatever its checks did; a stalled one ticks; an unread one stays watched (#2683)", () => {
  assert.equal(watchStep(null), "left", "the drop after CI started is never left to the `dequeued` run");
  assert.equal(watchStep({ state: "AWAITING_CHECKS", head: "b".repeat(40), stalled: true, hung: [] }), "stalled");
  assert.equal(watchStep({ unread: true }), "unread");
  assert.equal(watchStep({ state: "AWAITING_CHECKS", head: "b".repeat(40), waitMs: 1000 }), "watch");
});

test("#1873: the queue's checks can be seconds old after an hour in line", () => {
  const at = (time) => `2026-12-28T${time}Z`;
  const entry = { state: "AWAITING_CHECKS", head: HEAD, headAt: at("04:38:58") };
  const first = queueStall(entry, { started: false, checksAt: at("05:52:41"), now: Date.parse(at("05:52:42")) });
  const suite = { app: { id: ACTIONS_APP_ID }, created_at: at("06:50:12") };
  const check = { checks: [], headAt: at("05:52:48"), ...queueGate(["ci"], [], [suite]) };
  const second = queueHangs({ ...check, now: Date.parse(at("06:50:14")) });
  assert.deepEqual([first.waitMs, second.length, Date.parse(check.checksAt)], [STALL_DEFAULTS.queueMs - 1000, 0, Date.parse(suite.created_at)]);
});

test("queue drop: the merge pass enqueues a dropped PR again once, said on the issue as the queue's drop, and has it watched (#2683)", async () => {
  const report = {};
  const r = await mergeOf({ report }, dropped([queueDrop(ago(5 * MIN), "CHECKS_TIMED_OUT")]));
  assert.equal(r.value, "queued");
  assert.equal(report.watch, true, "the re-enqueued PR is watched again");
  assert.deepEqual(writes(r, "requeue-notice").map((s) => s.tryNo), [2]);
  assert.match(writes(r, "requeue-notice")[0].body, /the merge queue dropped PR #12 \(checks_timed_out\).*enqueued again \(try 2\)/);
  assert.deepEqual(writes(r, "label"), [], "a drop of another kind than a red run is never handed to the review stage");
  // Still in the queue, the PR is watched until it leaves, whatever its checks show.
  const again = {};
  const q = await mergeOf({ report: again }, { "in-queue": true, "queue-checks": [["ci"]], "queue-timeout": 60, entry: { state: "AWAITING_CHECKS", head: "b".repeat(40), checksAt: ago(MIN), waitMs: 1000 } });
  assert.equal(q.value, "in-queue");
  assert.equal(again.watch, true);
});

test("hung queue check: a setup step normally ~1 min is left at 15 min and stalled past 16; the merge pass takes it out, puts it back once naming the step, then Blocks naming it (#2683)", async () => {
  const head = "d".repeat(40);
  const job = (since) => ({ id: 77, name: "Quality", status: "in_progress", started_at: ago(since + 1000), steps: [{ name: "Set up job", number: 1, status: "completed", started_at: ago(since + 1000), completed_at: ago(since) }, { name: "Run scripts/ci/setup.sh", number: 2, status: "in_progress", started_at: ago(since) }] });
  const hangs = (since) => queueHangs({ names: ["Quality"], checks: [{ id: 77, name: "Quality", status: "in_progress", started_at: ago(since + 1000), app: 15368 }], jobs: new Map([[77, job(since)]]), baselines: new Map([[stepKey(job(since), "Run scripts/ci/setup.sh"), 60_000]]), checksAt: ago(since + 2000) });
  // max(3 x ~1 min, ~1 min + 15 min): not stalled at 15 minutes, stalled at 16.2.
  assert.deepEqual(hangs(15 * MIN), []);
  const hung = hangs(16.2 * MIN);
  assert.deepEqual(hung.map((h) => [h.name, h.step, h.job, h.number]), [["Quality", "Run scripts/ci/setup.sh", 77, 2]]);
  const entry = { state: "AWAITING_CHECKS", head, checksAt: ago(17 * MIN), enqueuedAt: ago(17 * MIN) };
  assert.deepEqual(queueStall(entry, { started: true, checksAt: entry.checksAt, hung }), { stalled: true, hung });
  assert.equal(watchStep({ ...entry, stalled: true, hung }), "stalled", "the watch ticks");

  // The merge pass takes it out (CI restarts on the new queue commit) and puts it back once, naming the stuck step.
  const report = {};
  const r = await mergeOf({ report }, { "in-queue": true, "queue-checks": [["Quality"]], "queue-timeout": 60, entry: { ...entry, stalled: true, hung }, "removal-record": null, dequeue: null, ...dropped([]) });
  assert.equal(r.value, "queued");
  assert.deepEqual(writes(r, "dequeue").length, 1);
  assert.equal(writes(r, "requeue-notice")[0].tryNo, 2);
  assert.match(writes(r, "requeue-notice")[0].body, new RegExp(`Pendulum took PR #12 out of the merge queue \\(${HUNG_CODE}; no progress: \`Quality\` / \`Run scripts/ci/setup\\.sh\` running 16 min, normally ~1 min\\).*try 2`));

  // Hung again: whether the first removal counts waits for its job, before the queue's own deadline: out, unwatched,
  // its removal recorded, nothing Blocked.
  const first = { at: ago(10 * MIN), reason: "STALLED", actor: SELF, person: false };
  const notice = { id: 9, user: { login: SELF }, body: writes(r, "requeue-notice")[0].body.replace(/"at":"[^"]+"/, `"at":"${first.at}"`), created_at: first.at };
  const waiting = {};
  const w = await mergeOf({ report: waiting }, { "in-queue": true, "queue-checks": [["Quality"]], "queue-timeout": 60, entry: { ...entry, stalled: true, hung }, "removal-record": null, dequeue: null, ...dropped([first], { comments: [[notice]], slow: { cleared: false, pending: { at: first.at, by: ago(-30 * MIN) }, unread: false } }) });
  assert.equal(w.value, "pending");
  assert.equal(waiting.watch, undefined, "out of the queue and unwatched: the run's end or the next tick brings the next pass");
  assert.equal(writes(w, "requeue-wait").length, 1, "this removal's record goes on the issue");
  assert.deepEqual(writes(w, "merge"), []);
  // The deadline passed with the jobs still running: they hung, and the Objective Blocks with the step named.
  const blocked = {};
  const b = await mergeOf({ report: blocked }, { "in-queue": true, "queue-checks": [["Quality"]], "queue-timeout": 60, entry: { ...entry, stalled: true, hung }, "removal-record": null, dequeue: null, ...dropped([first], { comments: [[notice]] }) });
  assert.equal(b.value, "dropped");
  assert.deepEqual(writes(b, "merge"), [], "no third enqueue");
  assert.match(mergeBlockReason("dropped", blocked), /`Quality` \/ `Run scripts\/ci\/setup\.sh` running 16 min, normally ~1 min.*re-enqueued the PR once/);
  assert.ok(!b.names.includes("not-started"), "a hang names its step, never checks_never_started");
});

test("hung queue check: a hung step whose job then finished green before the queue's deadline was slow, not hung; one still running waits; failed or late counts (#437)", () => {
  const by = ago(-10 * MIN);
  const hung = [{ name: "Quality", job: 5, step: "Run scripts/ci/setup.sh", number: 2, head: "d".repeat(40), by }];
  const done = (at, conclusion = "success") => ({ status: "completed", conclusion, completed_at: at });
  const job = (at, conclusion) => ({ id: 5, ...done(at, conclusion), steps: [{ name: "Run scripts/ci/setup.sh", number: 2, ...done(at, conclusion) }] });
  const checks = (at, conclusion) => new Map([["d".repeat(40), [{ id: 5, name: "Quality", started_at: ago(30 * MIN), ...done(at, conclusion) }]]]);
  assert.equal(hungOutcome(hung, { jobs: new Map([[5, job(ago(MIN))]]), checks: checks(ago(MIN)), names: ["Quality"] }), "green");
  assert.equal(hungOutcome(hung, { jobs: new Map([[5, { id: 5, status: "in_progress", steps: [] }]]), checks: checks(ago(MIN)), names: ["Quality"] }), "pending");
  assert.equal(hungOutcome(hung, { jobs: new Map(), checks: new Map(), names: ["Quality"] }, Date.parse(by) + 1), "counted", "never past the deadline");
  assert.equal(hungOutcome(hung, { jobs: new Map([[5, job(ago(MIN), "failure")]]), checks: checks(ago(MIN), "failure"), names: ["Quality"] }), "counted");
  assert.equal(hungOutcome(hung, { jobs: new Map([[5, job(ago(-20 * MIN))]]), checks: checks(ago(-20 * MIN)), names: ["Quality"] }, Date.now() + 30 * MIN), "counted", "green after the deadline");
  assert.equal(QUEUE_CLEARED_MAX, 1, "one removal at most is cleared, so a step slow on every try still Blocks");
});

/** A hung removal's record (requeueBody `hung`) of job `job` on queue commit `head`, its deadline `by`. */
const hungAt = (at, job, head, by) => ({ at, reason: "STALLED", code: HUNG_CODE, hung: [{ name: "Quality", job, step: "Run scripts/ci/setup.sh", number: 2, head, by }] });
const greenBy = (id) => ({ id, status: "completed", conclusion: "success", completed_at: ago(MIN), steps: [{ name: "Run scripts/ci/setup.sh", number: 2, status: "completed", conclusion: "success", completed_at: ago(2 * MIN) }] });
const greenChecks = (s) => [{ id: s.sha.charCodeAt(0), name: "Quality", status: "completed", conclusion: "success", started_at: ago(30 * MIN), completed_at: ago(MIN) }];
/** clearSlowHangs' decision (slowHangSteps) on `removals`, the jobs and checks read as `answers`. */
const slowOf = (removals, answers = { job: (s) => greenBy(s.id), checks: greenChecks }, actions = true) => stepsOf(slowHangSteps({ issue: ISSUE, prNumber: PR, removals, since: ago(3 * 3600_000), names: ["Quality"], actions }), inOrder(answers, stepName));

test("hung queue check: a hung removal whose step and job then finished green in time is cleared, one at most; an undecided one stops the reading; no Actions token reads nothing (#437)", async () => {
  const by = ago(-30 * MIN);
  const removals = [hungAt(ago(50 * MIN), 5, "d".repeat(40), by), hungAt(ago(20 * MIN), 6, "e".repeat(40), by)];
  const r = await slowOf(removals);
  assert.deepEqual(r.value, { cleared: true, pending: null, unread: false });
  assert.deepEqual(removals.map((x) => !!x.cleared), [true, false], "a step slow on every try still Blocks");
  assert.deepEqual(r.asked.map((s) => s.id ?? s.sha), [5, "d".repeat(40)], "nothing past QUEUE_CLEARED_MAX is read");
  const running = [hungAt(ago(50 * MIN), 5, "d".repeat(40), by), hungAt(ago(20 * MIN), 6, "e".repeat(40), by)];
  const p = await slowOf(running, { job: { id: 5, status: "in_progress", steps: [] }, checks: greenChecks });
  assert.deepEqual(p.value.pending, { at: running[0].at, by });
  assert.equal(p.asked.length, 2, "the later removal waits on the first");
  const unread = await slowOf([hungAt(ago(50 * MIN), 5, "d".repeat(40), by)], { job: new Error("HTTP 502"), checks: greenChecks });
  assert.equal(unread.value.unread, true);
  assert.deepEqual((await slowOf([hungAt(ago(50 * MIN), 5, "d".repeat(40), by)], {}, false)).asked, []);
  const red = [hungAt(ago(50 * MIN), 5, "d".repeat(40), by)];
  const failed = await slowOf(red, { job: { ...greenBy(5), conclusion: "failure" }, checks: greenChecks });
  assert.deepEqual([failed.value.cleared, !!red[0].cleared], [false, false], "a step that failed was hung, never cleared");
  // In the merge pass: a cleared removal counts toward no try, so the PR goes back in rather than Blocking.
  const first = hungAt(ago(50 * MIN), 5, "d".repeat(40), by);
  const notice = { id: 9, user: { login: SELF }, body: `<!-- pendulum:${ISSUE}:requeue:2 -->\n${requeueBody(ISSUE, PR, { at: first.at, code: HUNG_CODE, self: true }, 2, first.hung)}`, created_at: first.at };
  const m = await mergeOf({}, dropped([{ ...first, code: undefined, hung: undefined, actor: SELF }, queueDrop(ago(10 * MIN), "CHECKS_TIMED_OUT")], { comments: [[notice]], slow: async (s) => (await slowOf(s.removals)).value }));
  assert.equal(m.value, "queued");
});

test("hung queue check: Pendulum's removal has the PR watched before the enqueue, so an enqueue that then fails still brings the next pass (#2683 F3)", async () => {
  const report = {};
  const r = await mergeOf({ report }, { "in-queue": true, "queue-checks": [["ci"]], "queue-timeout": 60, entry: { state: "AWAITING_CHECKS", head: "4".repeat(40), checksAt: ago(52 * MIN), stalled: true }, "removal-record": null, dequeue: null, ...dropped([]), merge: new Error("HTTP 502"), "pr-settled": new Error("HTTP 502") });
  assert.ok(r.error, "the enqueue failed");
  assert.equal(report.watch, true, "the caller has it watched, so its next pass comes without a cron");
  assert.equal(watchStep(null), "left", "the watch's first read sees it out and ticks");
});

// #9: the queue dropped the PR twice (GitHub never started its merge_group jobs: a billing lock), the Objective Blocked,
// and a re-entry pushed a new head and delivered with the old review standing. The old drops are not this head's.
test("queue drops: drops before the issue's last re-entry or Block, or before the head's commit, do not count; a future head date is ignored; drops after them still Block (#9)", async () => {
  const drops = [queueDrop(ago(4 * 3600_000)), queueDrop(ago(3.5 * 3600_000))];
  const read = (r) => redComment({ at: r.at, state: "requeued", kind: "flaky" });
  const comments = [drops.map(read)];
  const labeled = (name, at) => ({ event: "labeled", label: { name }, actor: { login: "kirk" }, created_at: at });
  const trusted = async () => true;
  // The drops count from the Objective's last Block, read from its exit record (reconcile.mjs lastBlockAt): a
  // pendulum:blocked label, which is Pendulum's own projection, starts nothing over.
  const blockedAt = lastBlockAt([{ kind: "blocked", at: ago(3.4 * 3600_000) }, { kind: "delivered", at: ago(3.3 * 3600_000) }]);
  const states = { blockedAt };
  const reentry = ago(3 * 3600_000);
  assert.equal(await recoveryEpoch([labeled("pendulum:objective", reentry)], ISSUE, "pendulum:objective", trusted, states), reentry, "the re-entry");
  assert.ok(Math.abs(Date.parse(await recoveryEpoch([], ISSUE, "pendulum:objective", trusted, states)) - Date.parse(ago(3.4 * 3600_000))) < 1000, "the Block record alone");
  assert.equal(await recoveryEpoch([labeled("pendulum:blocked", ago(3600_000))], ISSUE, "pendulum:objective", trusted), null, "the state label alone starts nothing over");
  const re = await mergeOf({}, dropped(drops, { comments, epoch: ago(3 * 3600_000) }));
  assert.equal(re.value, "queued", "the re-entry starts the count over");
  assert.deepEqual(writes(re, "requeue-notice"), [], "no drop counted");
  const head = await mergeOf({}, dropped(drops, { comments, commit: commitAt(ago(3 * 3600_000)) }));
  assert.equal(head.value, "queued", "a head committed after the drops: they were the old head's");
  // A head date in the future is no time GitHub recorded: the review is the bound again, and two drops Block.
  const reviewed = ago(5 * 3600_000);
  assert.equal(queueSince([reviewed, ago(-24 * 3600_000)]), reviewed);
  const future = {};
  const f = await mergeOf({ report: future }, dropped(drops, { comments, commit: commitAt(ago(-24 * 3600_000)) }));
  assert.equal(f.value, "dropped");
  assert.match(mergeBlockReason("dropped", future), /dropped the reviewed PR 2 times/);
  // Two drops after the re-entry still Block.
  const later = [queueDrop(ago(2 * 3600_000)), queueDrop(ago(3600_000))];
  const after = {};
  const a = await mergeOf({ report: after }, dropped([...drops, ...later], { comments: [[...drops, ...later].map(read)], epoch: ago(3 * 3600_000) }));
  assert.equal(a.value, "dropped");
  assert.match(mergeBlockReason("dropped", after), /dropped the reviewed PR 2 times/);
});

// ------------------------------------------------------------------ a red merge-queue run (#312)

test("queue red: a red run on the queue's commit goes to the review stage once per drop, before any re-enqueue or Block; other drops do not (#312)", async () => {
  const drop = queueDrop(ago(5 * MIN));
  const report = { watch: true };
  const r = await mergeOf({ report }, dropped([drop]));
  assert.equal(r.value, "queue-red");
  assert.deepEqual(writes(r, "queue-red").map((s) => [s.rec.at, s.rec.state, s.rec.head]), [[drop.at, "handed", HEAD]]);
  assert.deepEqual(r.names.slice(r.names.indexOf("queue-red")), ["queue-red", "unlabel", "label"], "the review label back on, and nothing enqueued");
  assert.equal(report.watch, undefined);
  // Not read yet (the stage did not run): handed again, with the one record.
  const handed = redComment({ at: drop.at, state: "handed", head: HEAD });
  const again = await mergeOf({}, dropped([drop], { comments: [[handed]] }));
  assert.equal(again.value, "queue-red");
  assert.deepEqual(writes(again, "queue-red"), []);
  assert.deepEqual(writes(again, "label").length, 1);
  // A second red drop after a re-enqueue is its own: handed too, before the Block the two drops would make.
  const second = queueDrop(ago(2 * MIN));
  const read = redComment({ at: drop.at, state: "requeued", kind: "flaky" });
  const two = await mergeOf({}, dropped([drop, second], { comments: [[read]] }));
  assert.equal(two.value, "queue-red");
  assert.deepEqual(writes(two, "queue-red").map((s) => [s.rec.at, s.rec.state]), [[second.at, "handed"]]);
  assert.ok(!two.names.includes("not-started") && !two.names.includes("failure-lines"), "handed before any Block");
  // Read as the review stage's, the same two drops Block.
  const both = await mergeOf({ report: {} }, dropped([drop, second], { comments: [[read, redComment({ at: second.at, state: "requeued", kind: "flaky" })]] }));
  assert.equal(both.value, "dropped");
});

/** A drop's record the merge pass wrote (`handed`), as the review stage reads it. */
const handedAt = (at, more = {}) => redComment({ at, state: "handed", head: HEAD, ...more });
const sig = (n) => `sig:${String(n).repeat(12)}`;
/** queueRedOf's reading of the drop: the PR's own change, failing job Quality with signature `n`. */
const ownRed = (n, more = {}) => ({ kind: "own", sha: "c".repeat(40), reason: `Quality (required check): failure ${n}`, sigs: [sig(n)], jobs: [["Quality", String(n).repeat(12), `f${n}`]], passed: [], red: { sha: "c".repeat(40), lead: `--- Quality (required check): failure ${n}`, queue: true }, ...more });

/**
 * The review stage's read (queueRedSteps) of the records `comments`, the drop read as `red` (queueRedOf's answer), the
 * last re-entry `epoch`; `progressCheck` the fix-progress check (none: exactJudge). `{value, records}`: the step and
 * the records written.
 */
async function reviewReads(comments, red, { epoch = null, progressCheck = null, head = HEAD } = {}) {
  const r = await stepsOf(queueRedSteps({ issue: ISSUE, head, progressCheck }), inOrder({ comments: [comments], names: [["Quality"]], red, epoch, "queue-red": null }, stepName));
  if (r.error) throw r.error;
  return { value: r.value, records: writes(r, "queue-red").map((s) => s.rec), asked: r.asked };
}
/** A fix-progress check whose decision model answers `verdict` (closer by default); `asked` the questions. */
const closer = (verdict = { verdict: "closer", confidence: 0.9 }) => {
  const check = openProgressCheck({ inputs: {}, decider: { name: "fake", decide: async (input) => (check.asked.push(input), verdict) } });
  check.asked = [];
  return check;
};
/** The record a fix pass that committed leaves (recordQueueFix). */
const fixedOf = (rec) => redComment({ ...rec, state: "fixed", ends: [...(rec.ends ?? []), "committed"] });

test("queue red: the PR's own change gets one fix pass; red again the same way after it, judged no closer, it Blocks; a new failure judged closer gets its fix pass (#312)", async () => {
  const at = ago(18 * MIN);
  const step = await reviewReads([handedAt(at)], ownRed(1));
  assert.equal(step.value.state, "fixing");
  assert.match(step.value.line, /^merge queue run red on ccccccc: Quality \(required check\): .+; the PR's own change, one fix pass \(the answer pass\)$/);
  assert.deepEqual(step.records.map((r) => [r.state, r.tries, r.sigs]), [["handed", 1, [sig(1)]]]);
  // Read once: nothing is pending now.
  const fixed = fixedOf(step.value.record);
  assert.equal((await reviewReads([fixed], ownRed(1))).value, null);
  // Back in, red again the same way, judged no closer: no second fix pass, Blocked.
  const at2 = ago(10 * MIN);
  const blocked = await reviewReads([fixed, handedAt(at2)], ownRed(1, { sha: "d".repeat(40) }), { progressCheck: closer({ verdict: "not_closer", confidence: 0.9 }) });
  assert.equal(blocked.value.state, "blocked");
  assert.match(blocked.value.reason, /^the merge queue's run on its commit ddddddd failed in this PR's own change \(Quality \(required check\): .+\) after Pendulum's fix pass, which made no progress/);
  assert.deepEqual(blocked.records.map((r) => r.state), ["blocked"]);
  // #964: no decider, red the same way: progress unknown ends the queue's passes as Pendulum's, never another pass
  // (each is a new review stage, whose max_usd and wall clock start over).
  const unjudged = await reviewReads([fixed, handedAt(at2)], ownRed(1, { sha: "d".repeat(40) }));
  assert.deepEqual([unjudged.value.state, unjudged.value.cause, unjudged.records.map((r) => r.state)], ["blocked", "pendulum", ["blocked"]]);
  const why = "the same jobs fail with the same folded failure lines, which folded lines cannot tell from another failure, and no decision model can judge it: progress unknown, so the next pass goes on";
  assert.equal(unjudged.value.reason, `the merge queue's run on its commit ddddddd failed (Quality (required check): failure 1) again after Pendulum's fix pass, which could not be judged for progress: ${why}; without a decision model Pendulum cannot tell whether its fix passes are getting closer, so it stops: set vercel_ai_gateway_key, or decision_route to auto, or fix it on the branch, then resume`);
  // #1126: closer under the floor is no judgement, as no decider is: the same Block, Pendulum's, never the work's.
  const low = await reviewReads([fixed, handedAt(at2)], ownRed(1, { sha: "d".repeat(40) }), { progressCheck: closer({ verdict: "closer", confidence: 0.5 }) });
  assert.deepEqual([low.value.state, low.value.cause], ["blocked", "pendulum"]);
  // Another failure on a later drop, judged closer: its fix pass.
  assert.equal((await reviewReads([fixed, handedAt(at2)], ownRed(2), { progressCheck: closer() })).value.state, "fixing");
  // Not the PR's own change: enqueued again as any drop, recorded with its kind; a head moved on is not read.
  const flaky = await reviewReads([handedAt(at)], { kind: "flaky", sha: "c".repeat(40), reason: "triage reads every failing job as a flake" });
  assert.equal(flaky.value.state, "requeued");
  assert.deepEqual(flaky.records.map((r) => [r.state, r.kind]), [["requeued", "flaky"]]);
  const moved = await stepsOf(queueRedSteps({ issue: ISSUE, head: "e".repeat(40) }), inOrder({ comments: [[handedAt(at)]], "queue-red": null }, stepName));
  assert.equal(moved.value.state, "superseded");
  assert.ok(!moved.asked.some((s) => s.read === "red"), "the drop is not read");
});

test("#1859: the queue note and the card carry the stopped job through the fix pass and the Block", async () => {
  const read = async (red, comments = []) => {
    const { value, records } = await reviewReads([...comments, handedAt(ago(comments.length ? MIN : 2 * MIN))], red);
    const card = stepOf({ step: "queue", ...value.failure }, Date.now());
    const field = red.limit ? "limit" : "cancelled";
    assert.deepEqual([records[0].failure?.[field], card[field]], [red.reason, red.reason]);
    return value;
  };
  const cancel = await read({ kind: "cancelled", sha: HEAD, reason: jobCancel({ name: "quality", conclusion: "cancelled" }).text });
  assert.equal(cancel.state, "blocked");
  const timedOut = jobCancel({ name: "quality", conclusion: "timed_out" }, "jobs:\n  quality:\n    timeout-minutes: 20");
  const limit = ownRed(1, { limit: true, reason: timedOut.past });
  const fix = await read(limit);
  assert.equal(fix.state, "fixing");
  assert.equal((await read(limit, [fixedOf(fix.record)])).state, "blocked");
});

test("queue red: a job cancelled at its time limit gets one fix pass, said as the limit, never as the PR's own change, and so is its Block (#519)", async () => {
  const leg = "test (windows-2025, 1/1)";
  const limit = (sha, n) => ownRed(n, { sha, limit: true, reason: `the ${leg} job ran past its 20-minute limit on the queue's commit ${sha.slice(0, 7)}` });
  const step = await reviewReads([handedAt(ago(38 * MIN))], limit("8".repeat(40), 1));
  assert.equal(step.value.state, "fixing");
  assert.equal(step.value.line, `merge queue run red on 8888888: the ${leg} job ran past its 20-minute limit on the queue's commit 8888888; one fix pass (the answer pass)`);
  const blocked = await reviewReads([fixedOf(step.value.record), handedAt(ago(14 * MIN))], limit("9".repeat(40), 1), { progressCheck: closer({ verdict: "not_closer", confidence: 0.9 }) });
  assert.equal(blocked.value.state, "blocked");
  assert.match(blocked.value.reason, /^the merge queue's run on its commit 9999999 failed: the test \(windows-2025, 1\/1\) job ran past its 20-minute limit on the queue's commit 9999999, after Pendulum's fix pass, which made no progress/);
  for (const said of [step.value.line, blocked.value.line, blocked.value.reason]) assert.doesNotMatch(said, /own change/);
});

test("queue red: the queue's fix passes go on while each makes progress; a failure back by its folded lines is the model's to judge, and Blocks naming both when judged no closer; a re-entry starts over (#399, #964)", async () => {
  const check = closer();
  const comments = [];
  const states = [];
  for (let i = 0; i < 3; i++) {
    const at = ago((38 - 10 * i) * MIN);
    const r = await reviewReads([...comments, handedAt(at)], ownRed(i + 1), { progressCheck: check });
    states.push(r.value.state);
    comments.push(fixedOf(r.value.record));
  }
  assert.deepEqual(states, ["fixing", "fixing", "fixing"], "each a new failure the decision model reads as closer");
  assert.equal(check.asked.length, 2, "the first red is not judged");
  // The first failure comes back by its folded lines: no exact answer (two failures can fold alike), so the model is
  // asked; judged closer, the pass goes on, judged no closer, it Blocks.
  const backAt = handedAt(ago(8 * MIN));
  assert.equal((await reviewReads([...comments, backAt], ownRed(1), { progressCheck: check })).value.state, "fixing");
  assert.equal(check.asked.length, 3);
  const no = closer({ verdict: "not_closer", confidence: 0.9 });
  const back = await reviewReads([...comments, backAt], ownRed(1), { progressCheck: no });
  assert.equal(back.value.state, "blocked");
  assert.equal(no.asked.length, 1);
  assert.match(back.value.reason, /after Pendulum's fix pass, which made no progress: the decision model \(\S+\) judged it no closer to green at 0\.90/);
  // A person re-applies the Objective label: the fixes before it are not this re-entry's.
  assert.equal((await reviewReads([...comments, handedAt(ago(3 * MIN))], ownRed(1), { epoch: ago(5 * MIN) })).value.state, "fixing");
});

test("queue red: a later part's first red gets its fix pass, an earlier merged part's fix pass not judged against it; its second red is (#1469)", async () => {
  // Part 1's red fixed, then its PR merged and the next part started (the dispatcher's `followed` exit record).
  const fixed = fixedOf({ at: ago(60 * MIN), state: "handed", head: HEAD, sigs: [sig(1)], jobs: [["Quality", "1".repeat(12), "f1"]], lead: "--- Quality (required check): failure 1", tries: 1, ends: [] });
  const followedAt = ago(40 * MIN);
  const exits = { id: 1, user: { login: SELF }, created_at: followedAt, updated_at: followedAt, body: exitsBody(ISSUE, [exitRecord({ kind: "followed", stage: "work", followed: 11, at: followedAt })]) };
  const no = closer({ verdict: "not_closer", confidence: 0.9 });
  const first = await reviewReads([exits, fixed, handedAt(ago(20 * MIN))], ownRed(1), { progressCheck: no });
  assert.equal(first.value.state, "fixing");
  assert.equal(no.asked.length, 0, "part 1's fix pass is not judged against part 2's red");
  // Part 2's own fix pass, then red again the same way, judged no closer: Blocked.
  const again = await reviewReads([exits, fixed, fixedOf(first.value.record), handedAt(ago(5 * MIN))], ownRed(1, { sha: "d".repeat(40) }), { progressCheck: no });
  assert.equal(again.value.state, "blocked");
});

test("queue red: each try's end is recorded; tries whose pass never ran never count, one that ran and committed nothing Blocks (#399)", async () => {
  const at = ago(18 * MIN);
  const COMMITTED = { before: "a".repeat(40), after: "b".repeat(40), pushed: true, rec: { ok: true } };
  const IDLE = { before: "a".repeat(40), after: "a".repeat(40), pushed: true, rec: { ok: true } };
  const NEVER_RAN = { before: "a".repeat(40), after: "a".repeat(40), pushed: true, rec: null };
  assert.deepEqual([COMMITTED, IDLE, NEVER_RAN].map(queueTryEnd), ["committed", "idle", null]);
  // A stage ended before its pass ran: its record stays handed with the try counted and no end; taken up again.
  const first = await reviewReads([handedAt(at)], ownRed(1));
  assert.deepEqual([first.value.record.tries, first.value.record.ends], [1, []]);
  const second = await reviewReads([redComment(first.value.record)], ownRed(1));
  assert.equal(second.value.state, "fixing", "an early end never counts");
  // That one ran and committed nothing (recordQueueIdle): the next read Blocks as no progress.
  const idle = redComment({ ...second.value.record, state: "handed", ends: ["idle"] });
  assert.deepEqual(queueRedRecords([idle], ISSUE).map((r) => [r.state, r.tries, r.ends]), [["handed", 2, ["idle"]]]);
  const blocked = await reviewReads([idle], ownRed(1));
  assert.equal(blocked.value.state, "blocked");
  assert.match(blocked.value.reason, /fix pass that ran and committed nothing for it/);
});

test("queue red: a record another trusted writer wrote is read (the merge pass and the review can run under different logins)", async () => {
  const rec = { at: ago(5 * MIN), state: "handed", head: HEAD };
  // #605: a MEMBER is a writer once its permission read says write (github.mjs verifyAuthors); a read-only one is not.
  assert.equal(queueRedRecords([{ ...redComment(rec, "viewer"), author_association: "MEMBER" }], ISSUE).length, 0, "a read-only member's record does not count");
  setVerified("o/r", "kirk", true);
  const kirk = { ...redComment(rec, "kirk"), author_association: "MEMBER" };
  assert.equal(queueRedRecords([kirk], ISSUE).length, 1, "a writer's record counts");
  assert.equal((await reviewReads([kirk], ownRed(1))).value.state, "fixing");
  assert.equal(queueRedRecords([{ ...redComment(rec, "stranger"), author_association: "NONE" }], ISSUE).length, 0, "a stranger's pasted record does not");
});

test("queue red: what a red drop is, from its reads: a flake, the base's, unjudged (its outage), the PR's own with or without triage, and a job past its time limit, own with or without triage but said as the limit (#312, #413, #519, #964)", () => {
  const sha = "8".repeat(40);
  const job = (more = {}) => ({ name: "Quality", log: "not ok 1 - adds\n  AssertionError [ERR_ASSERTION]: 2 == 3", sig: { id: "1".repeat(12), folds: "f1" }, ...more });
  const kind = (jobs, verdict, past = []) => queueRedKind({ sha, detail: { branch: "main", jobs }, verdict, past, names: ["Quality"], passed: ["lint"] });
  const caused = { flaky: false, off: false };
  assert.equal(kind([job({ log: "" })], caused).kind, "none", "no log read: no fix pass spent");
  assert.equal(kind([job()], { flaky: true }).kind, "flaky");
  assert.equal(kind([job({ base: { exact: true } })], caused).kind, "base");
  assert.equal(kind([job({ intermittent: { branch: "main", sha, passed: 1, failed: 2 } })], caused).kind, "intermittent", "#1474: the default branch's commit both passes and fails it: not the PR's, enqueued again");
  assert.equal(kind([job({ baseUndecided: { cause: "outage", said: "no answer" } })], caused).kind, "unjudged-outage");
  assert.equal(kind([job({ baseUndecided: { cause: "pendulum", said: "a timeout" } })], caused).kind, "unjudged");
  // #964: triage off, with no annotation on a file the PR changes: the fix pass, never enqueued again as any drop.
  for (const off of [null, { flaky: false, off: true }]) assert.equal(kind([job()], off).kind, "own", "triage off");
  const own = kind([job()], caused);
  assert.deepEqual([own.kind, own.limit, own.sigs, own.jobs, own.passed, own.red.queue], ["own", undefined, [`sig:${"1".repeat(12)}`], [["Quality", "1".repeat(12), "f1"]], ["lint"], true]);
  const past = [{ atLimit: true, past: "the test (windows-2025, 1/1) job ran past its 20-minute limit" }];
  for (const verdict of [null, caused, { ...caused, unsure: { text: "unsure" } }]) {
    const limit = kind([job()], verdict, past);
    assert.deepEqual([limit.kind, limit.limit, limit.unsure], ["own", true, undefined], "never a re-enqueue as a flake, never unsure");
    assert.equal(limit.reason, "the test (windows-2025, 1/1) job ran past its 20-minute limit on the queue's commit 8888888");
  }
  assert.equal(kind([job()], { ...caused, unsure: { text: "base_failure 0.64, under the 0.7 floor" } }).unsure, "base_failure 0.64, under the 0.7 floor");
});

test("#413: queue red: a red not known to be the change's (unjudged, its outage, the base's) is enqueued again with its kind, which the merge pass reads as an outage or a try", async () => {
  for (const kind of ["unjudged-outage", "unjudged", "base"]) {
    const r = await reviewReads([handedAt(ago(18 * MIN))], { kind, sha: "c".repeat(40), reason: "why" });
    assert.equal(r.value.state, "requeued");
    assert.match(r.value.line, new RegExp(`not known to be the PR's change \\(${kind}\\), enqueued again as any drop$`));
    assert.deepEqual(r.records.map((x) => [x.state, x.kind]), [["requeued", kind]]);
  }
  // A red drop the review stage read as GitHub's side counts toward no try: three such drops are enqueued again.
  const drops = [queueDrop(ago(30 * MIN)), queueDrop(ago(20 * MIN)), queueDrop(ago(10 * MIN))];
  const outage = await mergeOf({}, dropped(drops, { comments: [drops.map((d) => redComment({ at: d.at, state: "requeued", kind: "infra" }))] }));
  assert.equal(outage.value, "queued");
});

test("queue red: a red that is the change's only because no verdict reached the floor says so, never as the PR's own change, and so does its Block (#637)", async () => {
  const unsure = "base_failure 0.64, under the 0.7 floor; no failure line in the log";
  const red = (sha) => ownRed(1, { sha, unsure, red: { sha, lead: "", queue: true, unsure } });
  const step = await reviewReads([handedAt(ago(18 * MIN))], red("c".repeat(40)));
  assert.equal(step.value.state, "fixing");
  const blocked = await reviewReads([fixedOf(step.value.record), handedAt(ago(10 * MIN))], red("d".repeat(40)), { progressCheck: closer({ verdict: "not_closer", confidence: 0.9 }) });
  assert.equal(blocked.value.state, "blocked");
  for (const said of [step.value.line, blocked.value.line, blocked.value.reason]) {
    assert.doesNotMatch(said, /own change/);
    assert.ok(said.includes(unsure), said);
  }
  // Only when every verdict is under the floor: one above it keeps the red as the change's in today's words.
  assert.equal(unsureRed([{ name: "a", verdict: "base_failure", confidence: 0.92 }, { name: "b", verdict: "flaky_or_infra", confidence: 0.55 }]), null);
  assert.match(unsureRed([{ name: "a", verdict: "base_failure", confidence: 0.64 }])?.text ?? "", /base_failure 0\.64, under the 0\.7 floor/);
});
