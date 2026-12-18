import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LAUNCH_JOB_MS, RETRY_WAKE_MS, START_RETRY_MS, WAKE_KINDS, WAKE_SLACK_MS, failedSince, launchDecision, launchJobName, launchJobState, lostLaunch, pendingMarkers, marker, nextUtcMidnight, nextWake, parseWake, rateLimitDeadlines, sandboxRecordOf, wakeKindText, setSelf, settleStale, startBackoffMs, startFailures, startRetryAt, transientHold, refusalStreakAt, vendorEvidence, wakeKinds } from "../scripts/lib/logic.mjs";
import { recordBody, recordWrite } from "../scripts/launch.mjs";

const T = Date.parse("2026-11-10T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const min = 60_000;

test("nextWake: the earliest sleeper deadline still ahead; owners' kinds, past ones and covered ones arm nothing", () => {
  const deadlines = [
    { issue: 4, kind: "launch-grace", at: iso(T + 1 * min) },
    { issue: 5, kind: "quota", at: iso(T + 7 * min) },
    { issue: 6, kind: "lease", at: iso(T + 4 * min) },
    { issue: 7, kind: "lease", at: iso(T - 1 * min) },
    { issue: null, kind: "daily-cap", at: iso(nextUtcMidnight(T)) },
  ];
  assert.deepEqual(nextWake(deadlines, { now: T }), { kind: "lease", at: iso(T + 4 * min), issue: 6 });
  assert.equal(nextWake([{ kind: "answer-grace", at: iso(T + min) }, { kind: "lease", at: iso(T - min) }], { now: T }), null, "only WAKE_KINDS, only ahead");
  // A wake already queued or sleeping covers a deadline it fires before, or within the slack after.
  assert.equal(nextWake(deadlines, { now: T, armed: [{ kind: "quota", at: iso(T + 2 * min) }] }), null);
  assert.equal(nextWake(deadlines, { now: T, armed: [{ kind: "quota", at: iso(T + 4 * min + WAKE_SLACK_MS) }] }), null);
  assert.equal(nextWake(deadlines, { now: T, armed: [{ kind: "quota", at: iso(T + 4 * min + WAKE_SLACK_MS + 1000) }] })?.issue, 6, "a later sleeper does not cover it");
  assert.equal(nextWake(deadlines, { now: T, armed: [{ kind: "lease", at: iso(T - 30_000) }] })?.issue, 6, "one already past its deadline (firing, or this run's own) covers nothing");
  assert.deepEqual(WAKE_KINDS, ["lease", "quota", "start-retry", "daily-cap", "retry", "rate-limit", "third-party", "job-grace", "sweep"]);
  // A private repository sleeps only to the short waits: the lease, the day's turn and a third-party or sibling wait's bound wait for events and the cron.
  assert.deepEqual(wakeKinds(true), ["lease", "quota", "start-retry", "daily-cap", "retry", "rate-limit", "third-party", "job-grace"], "the sweep's and the image's kinds are theirs, not the dispatcher's");
  for (const v of [false, null, undefined]) assert.deepEqual(wakeKinds(v), ["quota", "start-retry", "retry", "rate-limit", "job-grace"], `visibility ${v}`);
  assert.deepEqual(nextWake(deadlines, { now: T, kinds: wakeKinds(false) }), { kind: "quota", at: iso(T + 7 * min), issue: 5 });
  assert.equal(nextWake([{ kind: "daily-cap", at: iso(nextUtcMidnight(T)) }, { kind: "lease", at: iso(T + min) }], { now: T, kinds: wakeKinds(false) }), null);
});

test("a read that met GitHub's rate limit spent is read again just after its reset, wake after wake while it stays spent (bench accept-merge #2)", () => {
  const reset = T + 15 * min;
  const unread = [{ issue: null, kind: "retry", at: iso(T + RETRY_WAKE_MS) }];
  // The tick that met it: its retry waits for the reset, on a private repository too.
  const first = rateLimitDeadlines(unread, reset, T);
  assert.deepEqual(first, [{ issue: null, kind: "rate-limit", at: iso(reset + WAKE_SLACK_MS) }]);
  assert.deepEqual(nextWake(first, { now: T, kinds: wakeKinds(false) }), { kind: "rate-limit", at: iso(reset + WAKE_SLACK_MS), issue: null });
  // A run a retry wake started that meets it spent arms the reset's wake; a plain retry it does not arm.
  const retried = { kind: "retry", at: iso(T) };
  assert.equal(nextWake(unread, { now: T, firedBy: retried, kinds: wakeKinds(false) }), null);
  assert.equal(nextWake(first, { now: T, firedBy: retried, kinds: wakeKinds(false) })?.kind, "rate-limit");
  // The reset's own run, spent again in the next window: the next wake, never at once (a stale reset).
  const fired = { kind: "rate-limit", at: iso(reset + WAKE_SLACK_MS) };
  const now = reset + WAKE_SLACK_MS + 5000;
  const again = rateLimitDeadlines(unread, reset, now);
  assert.deepEqual(nextWake(again, { now, firedBy: fired, kinds: wakeKinds(false) }), { kind: "rate-limit", at: iso(now + RETRY_WAKE_MS), issue: null });
  assert.equal(rateLimitDeadlines(unread, null, T), unread, "nothing spent: the one short retry");
});

test("#1434: a tick whose read met the rate limit spent arms the reset's wake after a retry wake, though a later read with the same token was answered", async () => {
  const { restQuota, tickHoldUntil, tickLimit } = await import("../scripts/dispatch.mjs");
  const { answerError, withRetry } = await import("../scripts/lib/github.mjs");
  const { noteSpent, resetNetwork, spentMeetings, spentUntil } = await import("../scripts/lib/network.mjs");
  resetNetwork();
  const now = Date.now();
  const reset = now + 15 * min;
  const quota = restQuota("t");
  const since = spentMeetings();
  const retried = { kind: "retry", at: iso(now) };
  const answered = () => withRetry("GET repos/o/r/issues", async () => ({ ok: 1 }), async () => true, { quota });
  const refused = (e, opts = {}) => assert.rejects(withRetry("GET repos/o/r/pulls", async () => { throw e; }, async () => true, { quota, ...opts }), (x) => x === e);
  // The facts read refused (the client's record of it), then another read with the same token answered.
  noteSpent(quota, reset);
  await answered();
  assert.equal(spentUntil(quota), null, "the answer cleared the quota's record");
  assert.deepEqual(tickLimit(since, ["t"]), { at: reset, asked: true });
  const deadlines = rateLimitDeadlines([{ issue: null, kind: "retry", at: iso(now + RETRY_WAKE_MS) }], reset, now);
  assert.deepEqual(deadlines, [{ issue: null, kind: "rate-limit", at: iso(reset + WAKE_SLACK_MS) }]);
  assert.deepEqual(nextWake(deadlines, { now, firedBy: retried, kinds: wakeKinds(false) }), deadlines[0]);
  assert.equal(tickHoldUntil(since, "t", now), reset, "and it starts nothing until then");
  assert.deepEqual([tickHoldUntil(since, "u", now), tickLimit(since, ["u"])], [null, null], "another token's quota is not this tick's");
  assert.equal(tickLimit(spentMeetings(), ["t"]), null, "the next tick, refused nothing: its own short retry");
  // A refusal that is no primary limit spent (points left, a Retry-After past the client's retries): GitHub's own time.
  let mark = spentMeetings();
  await refused(answerError("GET repos/o/r/pulls", 403, new Headers({ "retry-after": "600", "x-ratelimit-remaining": "4000" }), "{}"));
  await answered();
  const asked = tickLimit(mark, ["t"]);
  assert.ok(asked.asked && asked.at >= now + 10 * min && asked.at <= Date.now() + 10 * min, JSON.stringify(asked));
  // A 403 on the last quota point that cites another page (no access) is no limit: no wake at its reset, no hold.
  mark = spentMeetings();
  await refused(answerError("GET repos/o/r/collaborators", 403, new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(reset / 1000)) }), JSON.stringify({ documentation_url: "https://docs.github.com/rest/collaborators/collaborators" })));
  assert.equal(tickLimit(mark, ["t"]), null);
  // A limit GitHub names no time for, its documented minute over before the tick ends: still the tick's, with no hold
  // left; each rate-limit wake in a row that meets it again waits twice as long, and the wake carries the count.
  await refused(answerError("GET repos/o/r/pulls", 429, new Headers(), "{}"), { noRateWait: true });
  const end = Date.now() + 5 * min;
  const untimed = tickLimit(mark, ["t"]);
  assert.ok(untimed.asked === false && untimed.at < end, JSON.stringify(untimed));
  assert.equal(tickHoldUntil(mark, "t", end), null);
  const late = rateLimitDeadlines([{ issue: null, kind: "retry", at: iso(end + RETRY_WAKE_MS) }], untimed.at, end, { untimed: true });
  const first = nextWake(late, { now: end, firedBy: retried, kinds: wakeKinds(false) });
  assert.deepEqual(first, { kind: "rate-limit", at: iso(end + RETRY_WAKE_MS), issue: null, step: 1 });
  const second = nextWake(late, { now: end, firedBy: parseWake(`${wakeKindText(first)} ${first.at}`), kinds: wakeKinds(false) });
  assert.deepEqual(second, { kind: "rate-limit", at: iso(end + 2 * RETRY_WAKE_MS), issue: null, step: 2 });
  assert.equal(parseWake(`wake (${wakeKindText(second)} ${second.at})`).step, 2);
  assert.equal(nextWake(late, { now: end, firedBy: { kind: "rate-limit", at: iso(end - min) }, kinds: wakeKinds(false) }).step, 1, "after a wake at a time GitHub gave: from the start");
  resetNetwork();
});

test("#1434: a run in a spent window that cannot list the armed wakes arms the reset's wake anyway, after a retry wake too; with the list, one", async () => {
  const { armWake } = await import("../scripts/dispatch.mjs");
  const reset = T + 40 * min;
  const tick = (t) => rateLimitDeadlines([{ issue: 2, kind: "retry", at: iso(t + RETRY_WAKE_MS) }], reset, t);
  const unlisted = () => Promise.reject(new Error("403"));
  const armedUnlisted = [];
  for (const t of [T, T + min, T + 2 * min]) armedUnlisted.push(await armWake({}, tick(t), { now: t, readJobs: unlisted }));
  assert.deepEqual(armedUnlisted.map((w) => w.kind), ["rate-limit", "rate-limit", "rate-limit"], "one sleeper to the reset each: the list may be what the limit refuses");
  assert.deepEqual(await armWake({}, tick(T), { now: T, firedBy: { kind: "retry", at: iso(T) }, readJobs: unlisted }), { kind: "rate-limit", at: iso(reset + WAKE_SLACK_MS), issue: null }, "and after a retry wake");
  // Listed (the App's quota spent, the job token's read of the jobs answering): the first run arms it, the rest see it.
  const wakes = [];
  for (const t of [T, T + min, T + 2 * min]) {
    const w = await armWake({}, tick(t), { now: t, readJobs: async () => ({ wakes: [...wakes] }) });
    if (w) wakes.push(w);
  }
  assert.deepEqual(wakes, [{ kind: "rate-limit", at: iso(reset + WAKE_SLACK_MS), issue: null }]);
  // Unlisted, GitHub keeps the newest of those sleepers: the wake job's group is shared by rate-limit kinds only.
  const { parseYaml } = await import("../scripts/lib/yaml.mjs");
  const { renderWorkflow } = await import("../scripts/setup.mjs");
  const { jobs } = parseYaml(renderWorkflow(readFileSync(join(import.meta.dirname, "..", "workflow-template.yml"), "utf8"), { harness: "claude", runs_on: "ubuntu-latest", action: "clockgrove/pendulum@v1.2.3", ci_workflow: "Quality", sandbox: "vercel", default_branch: "main" }));
  assert.deepEqual(jobs.wake.concurrency, { group: "${{ startsWith(needs.dispatch.outputs.wake_kind, 'rate-limit') && 'pendulum-wake-rate-limit' || format('pendulum-wake-{0}', github.run_id) }}", "cancel-in-progress": "true" });
  assert.deepEqual([jobs["sweep-wake"].concurrency, jobs["image-wake"].concurrency], [undefined, undefined]);
});

const SINCE = "2026-11-10T11:00:00.000Z";
const at = (m) => iso(Date.parse(SINCE) + m * min);
const fail = (m, code, stage = "work") => ({ stage, ok: false, at: at(m), ...(code ? { code } : {}) });

test("a vendor's transient start failures back off 2, 4, 8, 16, then every 30 minutes and never Block", async () => {
  const { startFailure } = await import("../scripts/launch.mjs");
  for (const code of ["unavailable", "rate_limited", "timeout"]) assert.equal(startFailure({ code }), "retry", code);
  assert.equal(startFailure({ code: "quota" }), "quota");
  assert.equal(startFailure({ code: "auth" }), "block", "any other error Blocks at once");
  // Its Block's cause: the vendor's plan quota after the wait is external (provider-quota); any other failed start is Pendulum's.
  const { failedStartCause } = await import("../scripts/launch.mjs");
  assert.equal(failedStartCause(startFailure({ code: "quota" })), "provider-quota");
  assert.equal(failedStartCause(startFailure({ code: "auth" })), "pendulum");
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(startBackoffMs), [2, 4, 8, 16, 30, 30, 30].map((m) => m * min));
  // An hour-long outage: eight transient failures in the stint, no Block, the next try 30 minutes after the last.
  const outage = { state: "failed", launches: [1, 3, 7, 15, 31, 61, 91, 121].map((m) => fail(m, "unavailable")) };
  const now = Date.parse(at(125));
  assert.equal(failedSince(outage, SINCE, now), 0);
  assert.deepEqual(launchDecision({ ev: { kind: "swept", issue: 1 }, state: "Running", runningSince: SINCE, record: outage, now }), { stage: "work" });
  assert.equal(startRetryAt(outage, SINCE, now), Date.parse(at(121)) + 30 * min);
  // However many refusals in a row: whether they hold the route is the other Objectives' records' to say (vendorEvidence).
  assert.equal(transientHold(outage, SINCE, now), true);
  assert.equal(refusalStreakAt(outage, SINCE, now), Date.parse(at(1)), "the streak began at the first refusal");
  const other = (launches) => ({ state: "running", launches });
  assert.equal(vendorEvidence(Date.parse(at(1)), [other([{ stage: "work", ok: true, at: at(90) }])], now), "up", "another Objective started since: this refusal is its own");
  assert.equal(vendorEvidence(Date.parse(at(1)), [other([{ stage: "work", ok: true, at: at(-5) }])], now), "none", "a start before the streak says nothing");
  assert.equal(vendorEvidence(Date.parse(at(1)), [other([{ stage: "work", ok: true, at: iso(Date.parse(at(1)) - 30_000) }])], now), "none", "nor one inside the clock allowance before it");
  assert.equal(vendorEvidence(Date.parse(at(1)), [other([fail(20, "rate_limited"), { stage: "work", event: "dispatch", ok: null, at: at(25) }])], now), "trying", "a try in flight is waited for, even after a refusal");
  assert.equal(vendorEvidence(Date.parse(at(1)), [other([fail(20, "rate_limited")])], now), "refused", "refused too: the vendor is down");
  assert.equal(vendorEvidence(Date.parse(at(1)), [other([{ stage: "work", event: "dispatch", ok: null, at: at(123) }])], now), "trying", "a try in flight: wait for it");
  assert.equal(vendorEvidence(Date.parse(at(1)), [other([fail(20, "error")])], now), "none", "a failure of its own says nothing of the vendor");
  // Real failures keep three strikes, whatever transient ones came between.
  const real = { state: "failed", launches: [fail(1, "error"), fail(3, "unavailable"), fail(7, "error"), fail(15, "error")] };
  assert.match(launchDecision({ ev: { kind: "swept", issue: 1 }, state: "Running", runningSince: SINCE, record: real, now }).block, /3 sandbox starts failed/);
  assert.equal(startRetryAt(real, SINCE, now), Date.parse(at(15)), "at once: the launcher Blocks it");
  assert.equal(transientHold(real, SINCE, now), false);
});

test("every launch attempt ends stored: a marker whose launch job ended and a cut-off claim become entries no later write erases", async () => {
  const { startingRecord } = await import("../scripts/dispatch.mjs");
  const { failedStartRecord, settledLaunches } = await import("../scripts/launch.mjs");
  const named = startingRecord(null, { vendor: "vercel", stage: "work", at: at(1), run: "5" });
  assert.equal(named.launches[0].ok, null);
  assert.equal(settleStale(named, Date.parse(at(600))), named, "no age turns a marker into a failure");
  assert.deepEqual(pendingMarkers(named, SINCE).map((l) => l.run), ["5"]);
  // Where its launch job stands, from its dispatcher run's jobs as GitHub lists them.
  const job = (status, extra = {}) => ({ id: 2, name: launchJobName(7), status, run_attempt: 1, ...extra });
  assert.deepEqual(launchJobState([{ name: "dispatch", status: "completed" }, job("queued")], 7), { running: true, until: null }, "waiting for a runner: no time bounds it");
  assert.deepEqual(launchJobState([job("in_progress", { started_at: at(2) })], 7), { running: true, until: Date.parse(at(2)) + LAUNCH_JOB_MS }, "running: its own limit ends it");
  assert.deepEqual(launchJobState([job("completed", { completed_at: at(4) })], 7), { ended: at(4) });
  assert.deepEqual(launchJobState([job("completed", { completed_at: at(4) }), job("in_progress", { id: 3, run_attempt: 2, started_at: at(5) })], 7).running, true, "a rerun's attempt is the latest");
  assert.deepEqual(launchJobState([{ name: "dispatch", status: "completed", completed_at: at(1) }, job("queued", { name: launchJobName(8) })], 7), { running: true, until: null, unlisted: true }, "none listed yet: the run's status decides");
  assert.deepEqual(launchJobState([{ name: "dispatch", status: "completed", completed_at: at(1) }], 7, { status: "in_progress" }), { running: true, until: null }, "the matrix is not listed yet: still to come");
  assert.deepEqual(launchJobState([{ name: "dispatch", status: "completed", completed_at: at(1) }, job("completed", { name: launchJobName(8) })], 7, { status: "completed", updated_at: at(3) }), { ended: at(3) }, "the run ended: the matrix never had it");
  assert.deepEqual(launchJobState([{ name: "dispatch", status: "in_progress" }], 7, { status: "in_progress" }), { running: true, until: null });
  const stored = lostLaunch(named, { run: "5", stage: "work", at: at(4) });
  assert.deepEqual(stored.launches, [{ stage: "work", event: "dispatch", ok: false, run: "5", at: at(4), code: "lost" }]);
  assert.equal(lostLaunch(stored, { run: "5", stage: "work", at: at(4) }), null, "settled already: nothing to store");
  // An outcome settles a pending marker; a stored failure is never dropped.
  assert.deepEqual(settledLaunches(named.launches), []);
  assert.deepEqual(settledLaunches(stored.launches).map((l) => l.code), ["lost"]);
  const failed = failedStartRecord(stored, { vendor: "vercel", stage: "work", event: "issues", run: "6", at: at(13), code: "error" });
  assert.deepEqual(failed.launches.map((l) => l.code), ["lost", "error"]);
  // A launcher cut off in its vendor calls: its claim's lease ran out with no start after it.
  const cut = { stage: "work", state: "running", claim: "abcabcabcabc", at: at(2), claimedAt: at(2), leaseUntil: at(12), launches: [] };
  const settled = settleStale(cut, Date.parse(at(13)));
  assert.deepEqual([settled.state, settled.leaseUntil, settled.launches.map((l) => [l.code, l.at])], ["failed", null, [["timeout", at(12)]]]);
  assert.equal(settleStale({ ...cut, launches: [{ stage: "work", ok: true, at: at(3) }] }, Date.parse(at(13))).launches.length, 1, "a stage that started is no failed start");
  // The launch job's limit is the workflow template's own.
  const { parseYaml } = await import("../scripts/lib/yaml.mjs");
  const { renderWorkflow } = await import("../scripts/setup.mjs");
  const doc = parseYaml(renderWorkflow(readFileSync(join(import.meta.dirname, "..", "workflow-template.yml"), "utf8"), { harness: "claude", runs_on: "ubuntu-latest", action: "clockgrove/pendulum@v1.2.3", ci_workflow: "Quality", sandbox: "vercel", default_branch: "main" }));
  assert.equal(doc.jobs.launch["timeout-minutes"] * 60_000, LAUNCH_JOB_MS);
  assert.equal(doc.jobs.launch.name.replace("${{ matrix.issue }}", "7"), launchJobName(7));
});

const N7 = 7;
const BOT = { login: "pendulum-app[bot]", type: "Bot" };
/**
 * Writers of Objective #7's record in turn, each over the claim comment as the one before left it (launch.mjs
 * recordWrite, what each writes under the record lock): `[next, at]` pairs. Returns each write's result and the record.
 */
function inTurn(writes, start = null) {
  let comments = start ? [{ id: 1, user: BOT, body: `${marker(N7, "sandbox")}\n${recordBody(start)}` }] : [];
  const results = writes.map(([next, m]) => {
    const w = recordWrite(comments, N7, next, Date.parse(at(m)));
    if (w.write) comments = [{ id: 1, user: BOT, body: w.write.body }];
    return w.result;
  });
  return { results, record: sandboxRecordOf(comments[0]?.body) };
}

test("repeated cut-off launches Block after three in a row, and never hold the vendor's route", () => {
  setSelf(BOT.login);
  // Each launcher claims the record (its write stores the earlier claim's cut-off first), then is cut off; the next
  // writer (the dispatcher's marker) stores the third cut-off before its own change.
  const claims = [[1, 1], [2, 25], [3, 49]].map(([k, m]) => [(cur) => ({ ...cur, stage: "work", state: "running", claim: `${k}`.repeat(12), at: at(m), claimedAt: at(m), leaseUntil: at(m + 10) }), m]);
  const { results, record: rec } = inTurn([...claims, [(cur) => ({ ...cur }), 61]], { vendor: "vercel", stage: "work", state: "stopped", at: at(0), launches: [] });
  assert.ok(results.every((r) => r.ok));
  const now = Date.parse(at(62));
  assert.deepEqual(startFailures(rec, SINCE, now).map((f) => f.code), ["timeout", "timeout", "timeout"]);
  assert.match(launchDecision({ ev: { kind: "swept", issue: N7 }, state: "Running", runningSince: SINCE, record: rec, now }).block, /3 sandbox starts in a row ran past the launch job's limit \(timeout\)/);
  assert.equal(transientHold(rec, SINCE, now), false, "a cut-off says nothing about the vendor");
  assert.equal(startRetryAt(rec, SINCE, now), Date.parse(at(59)), "at once: the launcher Blocks it");
  setSelf(null);
});

test("recordFailedStart writes over the record read under the record lock: a sweep's destroy in between is kept, a live claim is left alone", async () => {
  const { failedStartNext } = await import("../scripts/launch.mjs");
  const fail = { claim: null, vendor: "vercel", stage: "work", event: "workflow_dispatch", run: "9", at: at(1), code: "unavailable", now: Date.parse(at(1)) };
  // The sweep destroyed the old sandbox between this launcher's read and its failure's write.
  const destroyed = { vendor: "vercel", id: null, destroyedAt: at(1), stage: "work", state: "stopped", claim: "000000000000", at: at(0), launches: [] };
  const rec = failedStartNext(destroyed, fail);
  assert.deepEqual([rec.id, rec.destroyedAt, rec.state, rec.launches.at(-1).code], [null, at(1), "stopped", "unavailable"], "the destroyed sandbox stays destroyed; the failed start is in");
  const live = { ...destroyed, state: "running", claim: "eeeeeeeeeeee", leaseUntil: at(11) };
  assert.equal(failedStartNext(live, fail), null, "another launcher's live claim: its own outcome counts");
  assert.ok(failedStartNext(live, { ...fail, now: Date.parse(at(12)) }), "its lease past: the failure goes in");
  const own = failedStartNext(live, { ...fail, claim: "eeeeeeeeeeee" });
  assert.deepEqual([own.state, own.leaseUntil, own.error, own.claim], ["failed", null, { code: "unavailable", status: null }, "eeeeeeeeeeee"], "its own claim released with the failure");
  assert.deepEqual(failedStartNext(null, fail).launches.map((l) => l.code), ["unavailable"], "no record yet: one that says only this");
});

test("dispatch: a starting marker is settled by its launch job as GitHub lists it, never by its age", async () => {
  const { markerSteps, relaunchAfter } = await import("../scripts/dispatch.mjs");
  const { inOrder, refusal, stepsOf } = await import("./fixtures/steps.mjs");
  const HOUR = 60 * min;
  const now = Date.parse("2026-11-10T14:00:00.000Z");
  const since = iso(now - 2 * HOUR);
  const claimPause = 24 * HOUR;
  // Each Running for two hours, named by a dispatcher an hour ago (its marker far past any fixed window).
  const named = (run, m = 60) => ({ vendor: "vercel", stage: "work", state: "named", at: iso(now - m * min), launches: [{ stage: "work", event: "dispatch", ok: null, run, at: iso(now - m * min) }] });
  const job = (name, status, extra = {}) => ({ id: 2, name, status, run_attempt: 1, ...extra });
  const dispatchJob = { id: 1, name: "dispatch", status: "completed", completed_at: iso(now - HOUR) };
  /** markerSteps for issue `n`'s record, the run's jobs and the run itself as GitHub lists them; `write`: the record write's answer. */
  const settle = (n, record, { jobs, run = null, write = (s) => ({ ok: true, record: s.next(record) }), dryRun = false, at: t = now } = {}) =>
    stepsOf(markerSteps(n, record, since, { claimPause, dryRun, ownRun: "70", now: () => t }), inOrder({ jobs, run, retry: null, base: { repositoryId: "R_1", tree: "t" }, record: write }, (s) => s.read ?? s.lock ?? ("retry" in s ? "retry" : "record")));
  const relaunch = (settled, t = now, failed = false) => relaunchAfter(settled, since, t, { grace: "launch-grace", failed });
  // #41's launch job still waits for a runner: in flight, no strike, not named again; its own end ticks (no wake).
  const r41 = await settle(41, named("71"), { jobs: { value: [dispatchJob, job("launch (41)", "queued", { started_at: null })] } });
  assert.deepEqual([r41.value.flight, r41.value.record.launches.at(-1).ok], [Infinity, null]);
  assert.deepEqual(relaunch(r41.value), { due: "start-retry", at: Infinity }, "a launch waiting for a runner is not named again");
  assert.ok(!r41.asked.some((s) => s.record), "no strike for a launch in flight");
  const running = await settle(41, named("71"), { jobs: { value: [dispatchJob, job("launch (41)", "in_progress", { started_at: iso(now - 2 * min) })] } });
  assert.equal(running.value.flight, now - 2 * min + LAUNCH_JOB_MS + 1000, "a running job: looked at again once its own limit is past");
  // #42's job ended without writing any outcome: a lost start, stored at the job's end under the lock; named again after its pause.
  const r42 = await settle(42, named("72"), { jobs: { value: [dispatchJob, job("launch (42)", "completed", { conclusion: "failure", started_at: iso(now - HOUR + min), completed_at: iso(now - HOUR + 5 * min) })] } });
  const lost = r42.value.record.launches.find((l) => l.run === "72");
  assert.deepEqual([lost.ok, lost.code, lost.at], [false, "lost", iso(now - HOUR + 5 * min)]);
  assert.deepEqual(r42.asked.map((s) => s.read ?? s.lock ?? (s.record ? "record" : "retry")), ["jobs", "base", "record"]);
  assert.deepEqual(r42.asked[2].next(named("72")).launches.map((l) => l.code), ["lost"], "the write stores the lost start over the record read there");
  assert.deepEqual(relaunch(r42.value), { relaunch: true }, "its pause has passed: named again");
  assert.deepEqual((await settle(42, named("72"), { jobs: { value: [dispatchJob, job("launch (42)", "completed", { completed_at: iso(now - HOUR + 5 * min) })] }, dryRun: true })).asked.map((s) => s.read), ["jobs"], "a dry run only reads");
  // #43's run cannot be read (a 502): in flight, read again on a retry; past the unread-claim bound, the read is named.
  const r43 = await settle(43, named("73"), { jobs: { error: refusal(502) } });
  assert.deepEqual([r43.value.flight, r43.value.unread, r43.asked.map((s) => s.retry).filter(Boolean)], [Infinity, null, ["#43's launch job"]]);
  const late = await settle(43, named("73"), { jobs: { error: refusal(502) }, at: now - HOUR + claimPause + 1 });
  assert.deepEqual(late.value.unread, { run: "73", read: "run 73's jobs", code: "HTTP 502" });
  assert.equal((await settle(43, named("73"), { jobs: { error: refusal(403, { rateLimited: true }) }, at: now - HOUR + claimPause + 1 })).value.unread, null, "a rate limit is waited out, never a Block");
  // #44's dispatch job completed and its run goes on, but GitHub has not listed the launch matrix yet: still to come.
  const r44 = await settle(44, named("74"), { jobs: { value: [{ ...dispatchJob, id: 5 }] }, run: { value: { status: "in_progress", updated_at: iso(now - HOUR) } } });
  assert.deepEqual([r44.value.flight, r44.asked.map((s) => s.read)], [Infinity, ["jobs", "run"]], "no strike while the run goes on; the run read only where no launch job is listed");
  // #46's run completed with no launch job for it: the matrix never had it, lost at the run's end.
  const r46 = await settle(46, named("76"), { jobs: { value: [{ ...dispatchJob, id: 8 }, job("launch (99)", "completed", { completed_at: iso(now - HOUR + 3 * min) })] }, run: { value: { status: "completed", updated_at: iso(now - HOUR + 4 * min) } } });
  assert.deepEqual(r46.value.record.launches.filter((l) => l.run === "76").map((l) => [l.code, l.at]), [["lost", iso(now - HOUR + 4 * min)]]);
  // #47's run was deleted (a 404): no launch job can be in flight, so it is lost at its marker's time.
  const r47 = await settle(47, named("77"), { jobs: { error: refusal(404) } });
  assert.deepEqual(r47.value.record.launches.filter((l) => l.run === "77").map((l) => [l.code, l.at]), [["lost", iso(now - HOUR)]]);
  assert.deepEqual(relaunch(r47.value), { relaunch: true });
  // #45's launch job ended and its launcher's failure landed after this tick read the record: refused under the lock,
  // the record read there decides, and it waits its pause.
  const failedAt = iso(now - 30_000);
  const r45 = await settle(45, named("75"), { jobs: { value: [dispatchJob, job("launch (45)", "completed", { completed_at: iso(now - HOUR + 2 * min) })] }, write: () => ({ refused: true, record: { vendor: "vercel", stage: "work", state: "failed", at: failedAt, launches: [{ stage: "work", event: "dispatch", ok: false, run: "75", at: failedAt, code: "error" }] } }) });
  assert.deepEqual(r45.value.record.launches.map((l) => l.code), ["error"], "the launcher's own failure, not a lost start an hour ago");
  assert.deepEqual(relaunch(r45.value), { due: "start-retry", at: now - 30_000 + START_RETRY_MS }, "it waits its pause");
  // A write that does not go in stores nothing: read again on a retry.
  const unwritten = await settle(42, named("72"), { jobs: { value: [dispatchJob, job("launch (42)", "completed", { completed_at: iso(now - HOUR + 5 * min) })] }, write: refusal(502) });
  assert.deepEqual([unwritten.value.flight, unwritten.value.record.launches.at(-1).ok, unwritten.asked.at(-1).retry], [Infinity, null, "#42's lost launch"]);
  // This run's own marker is in flight; a marker that names no run names no launch job: lost at its time, unread.
  assert.equal((await settle(48, named("70"), { jobs: null })).value.flight, Infinity);
  const runless = await settle(49, { ...named("x"), launches: [{ stage: "work", event: "dispatch", ok: null, at: iso(now - HOUR) }] }, { jobs: null });
  assert.deepEqual([runless.value.record.launches.at(-1).code, runless.asked.map((s) => s.read ?? s.lock ?? "record")], ["lost", ["base", "record"]]);
  // Before any start: the stint's first launch gets its grace, then is named again.
  const none = { record: { vendor: "vercel", launches: [] }, flight: null };
  assert.deepEqual(relaunch(none, Date.parse(since) + 60_000), { due: "launch-grace", at: Date.parse(since) + 3 * 60_000 + 1000 });
  assert.deepEqual(relaunch(none, Date.parse(since) + 60_000, true), { due: "start-retry", at: Date.parse(since) + 3 * 60_000 + 1000 }, "its launch job just failed: a wake of its own, not the cron's");
  assert.deepEqual(relaunch(none, Date.parse(since) + 4 * 60_000), { relaunch: true });
  assert.deepEqual(relaunch({ ...none, flight: now + min }, Date.parse(since) + 4 * 60_000), { due: "start-retry", at: now + min }, "in flight, past the grace: never named again (two launchers)");
  // The dispatcher's wiring of these: both stage starts follow relaunchAfter; a dry run writes no lost start; each run's
  // jobs read before the run itself; the starting marker written under the record lock as startingRecord says.
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "dispatch.mjs"), "utf8");
  for (const [since2, grace] of [["since", "launch-grace"], ["labelledAt", "review-grace"]]) {
    assert.ok(src.includes(`const next = relaunchAfter(settled, ${since2}, Date.now(), { grace: "${grace}", failed: issue.number === failedLaunch });\n            if (next.relaunch) relaunch.push(issue.number);\n            else due(issue.number, next.due, next.at);`), grace);
  }
  assert.ok(src.includes("drive(markerSteps(n, record, since, { claimPause, dryRun }), async (step) => {"), "the tick's dry run reaches the steps");
  assert.match(src, /if \(step\.read === "jobs"\) return readOnce\(step\.what, \(\) => runJobs\(repo, step\.run, readToken\)\);\n\s+if \(step\.read === "run"\) return readOnce\(step\.what, \(\) => actionsRun\(repo, step\.run, readToken\)\);/);
  assert.ok(src.includes('writeSandboxRecord(repo, n, opts, (cur) => startingRecord(cur, { vendor: inputs.sandbox, stage, at: markedAt, run: process.env.GITHUB_RUN_ID || "" }), { base })'), "the starting marker, under the record lock");
});

test("every kind a wake is armed for is read back from its job name and its tick: an armed start-retry covers its deadline", async () => {
  const { firedByWake } = await import("../scripts/dispatch.mjs");
  assert.ok(WAKE_KINDS.every((k) => parseWake(`wake (${k} ${iso(T + 5 * min)})`)?.kind === k), "no sleeper the dispatcher cannot see");
  assert.deepEqual(firedByWake("workflow_dispatch", { inputs: { wake: `start-retry ${iso(T + 5 * min)}` } }), { kind: "start-retry", at: iso(T + 5 * min) });
  const armed = [{ ...parseWake(`wake (start-retry ${iso(T + 5 * min)})`), startedAt: iso(T - min) }];
  assert.equal(nextWake([{ issue: 20, kind: "start-retry", at: iso(T + 5 * min) }], { now: T, armed, kinds: wakeKinds(false) }), null, "one sleeper, not one per tick");
});

test("an orphan starting marker: none over a live claim, and a skipping launcher drops its own (#42)", async () => {
  const { startingRecord } = await import("../scripts/dispatch.mjs");
  const { withoutOwnMarker } = await import("../scripts/launch.mjs");
  setSelf(BOT.login);
  // An event launcher claims work; the dispatcher, which read the record before that claim, then tries to mark its own
  // launch of the same stage (that launch will skip: the stage holds). Then the event's start fails transiently.
  const { results, record: rec } = inTurn([
    [() => ({ vendor: "vercel", stage: "work", state: "running", at: at(3), claimedAt: at(3), leaseUntil: at(13), claim: "eeeeeeeeeeee", launches: [] }), 3],
    [(cur) => startingRecord(cur, { vendor: "vercel", stage: "work", at: at(3.1), run: "900" }), 3.1],
    [(cur) => (cur?.claim === "eeeeeeeeeeee" ? { ...cur, state: "failed", error: { code: "unavailable", status: 503 }, at: at(4), leaseUntil: null, launches: [...cur.launches, { stage: "work", ok: false, code: "unavailable", at: at(4) }] } : null), 4],
    [(cur) => ({ ...cur }), 14],
  ]);
  assert.equal(results[1].ok, undefined, "no marker over a live claim");
  assert.deepEqual(startFailures(rec, SINCE, Date.parse(at(14))).map((f) => f.code), ["unavailable"]);
  assert.equal(failedSince(rec, SINCE, Date.parse(at(14))), 0, "a transient failure stays transient: no orphan strike");
  // A launch that skips drops its own run's pending marker only.
  const two = { launches: [{ stage: "work", ok: false, code: "error", at: at(1) }, { stage: "work", event: "dispatch", ok: null, run: "800", at: at(2) }, { stage: "work", event: "dispatch", ok: null, run: "900", at: at(3) }] };
  assert.deepEqual(withoutOwnMarker(two, { run: "900", stage: "work" }).launches.map((l) => l.run ?? l.code), ["error", "800"]);
  assert.equal(withoutOwnMarker(two, { run: "900", stage: "review" }), null, "another stage's marker is not its own");
  assert.equal(withoutOwnMarker(two, { run: "901" }), null);
  assert.equal(withoutOwnMarker(null, { run: "900" }), null);
  setSelf(null);
});
