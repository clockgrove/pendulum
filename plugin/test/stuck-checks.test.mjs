import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ACTIONS_APP_ID, decideExit, queueHangs, setSelf } from "../scripts/lib/logic.mjs";
import { checkWaitSteps, statusRun } from "../scripts/lib/github.mjs";
import { CHECKS_WAIT_MS, checkHungMs, endedSteps, headPastSteps, hungChecks, jobReadDue, noProgressMarker, noProgressStuck, progressSteps, settleSteps, stuckWait } from "../scripts/lib/session.mjs";
import { checksNotStarted, filterSkips, sourceSteps } from "../scripts/lib/triage.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

// #72: a required check GitHub never started is no red: no fix pass, no counted pass, a bounded wait in the stage, and
// then a Block naming the stuck run, never "validation red". The wait's readers run as steps (steps.mjs), driven here
// with GitHub's answers as plain values: github.mjs checkWaitSteps (awaitChecks), triage.mjs sourceSteps (checkSources),
// session.mjs endedSteps, progressSteps and settleSteps (validationLoop's wait).

const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const min = 60_000;
const ago = (m) => new Date(Date.now() - m * min).toISOString();
const SESSION = readFileSync(new URL("../scripts/lib/session.mjs", import.meta.url), "utf8");

/** A step's name: what it reads, checks or writes, or "sleep". */
const key = (s) => s.read ?? s.check ?? s.write ?? (s.sleep !== undefined ? "sleep" : JSON.stringify(s));
/** Drive `steps` with `answers` by step name (fixtures/steps.mjs inOrder). */
const run = (steps, answers) => stepsOf(steps, inOrder(answers, key));
/** The names of the steps asked. */
const names = (asked) => asked.map(key);

/** checkWaitSteps on a clock only its own pauses move, a minute between reads (no backoff): `reads`, check-run reads. */
async function waitOn(required, opts, answers) {
  const clock = { t: Date.parse("2026-01-01T00:00:00Z") };
  const r = await run(checkWaitSteps(required, { pollMs: min, now: () => clock.t, ...opts }), { ...answers, sleep: (s) => void (clock.t += s.sleep) });
  return { ...r, reads: r.asked.filter((s) => s.read === "checkRuns").length };
}

const ciRun = (over = {}) => ({ id: 77, name: "CI", status: "queued", conclusion: null, check_suite_id: 9, workflow_id: 5, path: ".github/workflows/ci.yml", created_at: ago(47), updated_at: ago(47), ...over });
const ci = { id: 5, path: ".github/workflows/ci.yml", state: "active" };
const CI = "jobs:\n  quality:\n    name: quality\n    runs-on: ubuntu-latest\n";
const ciFiltered = (on) => `on:\n${on}\njobs:\n  quality:\n    runs-on: x\n`;
/** A wait that ended with nothing failed and something unfinished (awaitChecks' answer). */
const unfinished = (over = {}) => ({ green: false, timedOut: true, failedRuns: [], runs: [], ...over });
const stage = { sha: SHA, stuckWaitMs: CHECKS_WAIT_MS, guardMs: 5 * min, left: () => ({ remainingMs: 300 * min, boundLeftMs: Infinity }) };
const blocked = (stuck) => decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: { passes: 0, green: false, stuck: stuck.reason, stuckCause: stuck.cause } });

// ------------------------------------------------------------------ #72: the bounded wait, then the Block

test("#72 a required check whose workflow run GitHub left queued: a bounded wait in the stage, no fix run, then a Block naming the run", async () => {
  const stuck = checksNotStarted({ sha: SHA, names: ["quality"], workflowRuns: [ciRun()], producers: new Map([["quality", new Set([5])]]), skips: new Map([[5, { key: null, skips: false }]]) });
  assert.equal(stuck.waits, true);
  assert.match(stuck.reason, /^GitHub has not started the required check\(s\) quality on a{7}: workflow run CI \(run 77\) queued 4\d min with no job started \(infrastructure, not this change\)$/);
  const { value, asked } = await run(settleSteps(unfinished(), stage), { classify: stuck, phase: undefined, wait: unfinished() });
  assert.deepEqual(value, { stuck });
  assert.deepEqual(names(asked), ["classify", "phase", "wait", "classify"]);
  assert.match(asked[1].text, /; waiting up to 60 min for it to start, no fix run$/);
  assert.deepEqual(asked[2], { read: "wait", ignoreIds: null, capMs: 60 * min, more: { appearMs: Infinity, backoffAfterMs: 0, progress: null } }, "the not-started bound, no appearMs, backoff or hang judgement");
  assert.deepEqual(blocked(stuck), { exit: "blocked", reason: stuck.reason, cause: "outage" });
  // No time left in the stage past its guard: the Block comes now, with no wait.
  const late = await run(settleSteps(unfinished(), { ...stage, left: () => ({ remainingMs: 5 * min, boundLeftMs: Infinity }) }), { classify: stuck });
  assert.deepEqual([late.value, names(late.asked)], [{ stuck }, ["classify"]]);
  // A stuck result is no counted pass and no fix pass: validationLoop takes the pass back and ends there.
  assert.match(SESSION, /if \(v\.stuck\) \{\s*passes -= 1;[\s\S]{0,400}?return \{ green: false, passes, lastOutput: "", command: v\.command, usage, stuck: v\.stuck, sha: v\.sha \};/);
  // The stage's bounds reach that wait: CHECKS_WAIT_MS, within the wall clock less CHECKS_WAIT_GUARD_MS.
  assert.match(SESSION, /settleSteps\(x, \{ sha, ignoreIds, unmade: checks\.unmade, stuckWaitMs: checks\.stuckWaitMs \?\? CHECKS_WAIT_MS, guardMs: checks\.guardMs \?\? CHECKS_WAIT_GUARD_MS,/);
});

test("stuckWait: up to the not-started bound, within the stage's wall clock less its guard and the checks' own bound; 0 Blocks now", () => {
  const waits = { waits: true };
  assert.equal(stuckWait(waits, { stuckWaitMs: 60 * min, remainingMs: 300 * min, guardMs: 5 * min }), 60 * min);
  assert.equal(stuckWait(waits, { stuckWaitMs: 60 * min, remainingMs: 30 * min, guardMs: 5 * min }), 25 * min);
  assert.equal(stuckWait(waits, { stuckWaitMs: 60 * min, remainingMs: 300 * min, guardMs: 5 * min, boundLeftMs: 7 * min }), 7 * min);
  assert.equal(stuckWait(waits, { stuckWaitMs: 60 * min, remainingMs: 4 * min, guardMs: 5 * min }), 0);
  assert.equal(stuckWait({ waits: false }, { stuckWaitMs: 60 * min, remainingMs: 300 * min, guardMs: 5 * min }), 0, "nothing to wait for");
});

test("settleSteps: a check that started during the wait is waited for as usual; an ended wait is the answer; a requested run's missing check and a wait at its bound Block", async () => {
  const notStarted = { waits: true, kind: "not-started", runs: [], reason: "GitHub has not started it" };
  const running = { waits: false, kind: "running", runs: [], reason: "required check(s) quality not finished on aaaaaaa after 70 min: CI (run 77) still in progress; no failing run to fix" };
  const green = { green: true, timedOut: false, failedRuns: [] };
  const late = await run(settleSteps(unfinished(), stage), { classify: [notStarted, running], phase: undefined, wait: [unfinished(), green] });
  assert.equal(late.value, green);
  assert.deepEqual(names(late.asked), ["classify", "phase", "wait", "classify", "phase", "wait"]);
  assert.match(late.asked[4].text, /^required checks on a{7} started late; waiting for them as usual$/);
  assert.deepEqual(late.asked[5], { read: "wait", ignoreIds: null }, "the usual wait: no cap");
  // A red or green wait is no stuck one.
  for (const x of [green, { green: false, timedOut: false, failedRuns: [{ id: 1 }] }, unfinished({ failedRuns: [{ id: 1 }] })]) assert.deepEqual(await run(settleSteps(x, stage), {}), { value: x, asked: [] });
  // A conflict during the stuck wait ends it as a conflict.
  const conflict = unfinished({ conflict: true });
  assert.equal((await run(settleSteps(unfinished(), stage), { classify: notStarted, phase: undefined, wait: conflict })).value, conflict);
  // A requested run that completed without the check (cross-os.mjs): its own Block, nothing classified.
  const unmade = { reason: "the requested run made no quality" };
  assert.deepEqual(await run(settleSteps(unfinished(), { ...stage, unmade: () => unmade }), {}), { value: { stuck: unmade }, asked: [] });
  // At the checks' own bound: no wait, and the Block says the bound.
  const bound = await run(settleSteps(unfinished({ atBound: true }), { ...stage, boundText: "the cross-OS wait reached its bound" }), { classify: notStarted });
  assert.deepEqual(bound.value, { stuck: { ...notStarted, waits: false, reason: "GitHub has not started it; the cross-OS wait reached its bound" } });
});

// ------------------------------------------------------------------ awaitChecks' reads

test("after a triage rerun the wait leaves out the runs the rerun replaced: a rerun queued with no runner ends at the not-started bound, unfinished", async () => {
  const failed = { id: 1, name: "quality", status: "completed", conclusion: "failure", check_suite: { id: 9 }, started_at: ago(10), completed_at: ago(5) };
  const rerun = { id: 2, name: "quality", status: "queued", conclusion: null, check_suite: { id: 9 }, started_at: null };
  const { value, reads } = await waitOn(["quality"], { ignoreIds: new Set([1]), progress: true, idleMs: 10 * min }, { checkRuns: [[failed, rerun]], progress: { running: false, hung: [] } });
  assert.deepEqual([value.timedOut, value.failedRuns, value.runs.map((r) => r.id)], [true, [], [2]], "the replaced red is not read: no fix pass for it");
  assert.equal(reads, 12, "the not-started bound (idleMs) with nothing running ends it");
  const stuck = checksNotStarted({ sha: SHA, names: ["quality"], checkRuns: value.runs, workflowRuns: [ciRun({ status: "in_progress" })], jobs: new Map([[2, { id: 2, status: "queued", runner_id: 0, runner_name: "" }]]) });
  assert.match(stuck.reason, /: quality queued with no runner in workflow run CI \(run 77\)/);
});

test("a required check queued with no runner keeps the not-started bound, never the stage's wall clock; one running is waited for to the wall clock", async () => {
  const queued = [{ id: 2, name: "quality", status: "queued", conclusion: null, check_suite: { id: 9 }, started_at: null, app: { id: ACTIONS_APP_ID } }];
  const idle = await waitOn(["quality"], { progress: true, idleMs: CHECKS_WAIT_MS, timeoutMs: 300 * min }, { checkRuns: [queued], progress: { running: false, hung: [] } });
  assert.deepEqual([idle.value.timedOut, idle.value.minutes], [true, 61]);
  // An unanswered progress reading counts as running, as one running does: only the wall clock ends those.
  for (const progress of [{ running: true, hung: [] }, refusal(502)]) {
    const busy = await waitOn(["quality"], { progress: true, idleMs: CHECKS_WAIT_MS, timeoutMs: 300 * min }, { checkRuns: [queued], progress });
    assert.equal(busy.value.minutes, 300, "the wall clock, its last pause cut to it");
  }
  // The stage's wait passes the not-started bound as idleMs.
  assert.match(SESSION, /progress, idleMs: checks\.stuckWaitMs \?\? CHECKS_WAIT_MS,/);
});

test("a required check run GitHub lists in_progress with its conclusion set ends the wait with that conclusion; it is no check still running", async () => {
  // demo-beach PR #13's head 917925a: CI run 49702936103 completed, its wgsl check run still listed in_progress.
  const wgsl = { id: 501, name: "wgsl", status: "in_progress", conclusion: "success", check_suite: { id: 9 }, started_at: "2026-12-16T02:36:05Z", completed_at: "2026-12-16T02:36:12Z", app: { id: ACTIONS_APP_ID } };
  const green = await waitOn(["wgsl"], { progress: true, idleMs: CHECKS_WAIT_MS, timeoutMs: 300 * min }, { checkRuns: [[wgsl]], progress: { running: true, hung: [] } });
  assert.deepEqual([green.value.green, green.value.timedOut, green.reads, green.value.runs.map((r) => r.status)], [true, false, 1, ["completed"]]);
  const red = await waitOn(["wgsl"], { timeoutMs: 300 * min }, { checkRuns: [[{ ...wgsl, conclusion: "failure" }]], logTail: "" });
  assert.deepEqual([red.value.green, red.value.timedOut, red.value.failedRuns.map((r) => r.id)], [false, false, [501]]);
  // Read as unfinished, its workflow run would be the one still in progress; read as finished, none is.
  const read = (r) => checksNotStarted({ sha: SHA, names: ["wgsl"], checkRuns: [r], workflowRuns: [ciRun({ id: 49702936103, status: "completed", conclusion: "success" })] });
  assert.deepEqual(read(wgsl).runs, []);
  assert.deepEqual(read({ ...wgsl, conclusion: null }).runs.map((w) => w.id), [49702936103]);
});

test("#694 a check wait that ends on a leg GitHub never started Blocks as an outage", () => {
  const queued = [{ id: 2, name: "quality", status: "queued", conclusion: null, check_suite: { id: 9 }, started_at: null }];
  const stuck = checksNotStarted({ sha: SHA, names: ["quality"], checkRuns: queued, workflowRuns: [ciRun({ status: "in_progress" })], jobs: new Map([[2, { id: 2, status: "queued", runner_id: 0, runner_name: "" }]]) });
  assert.equal(stuck.cause, "outage");
  assert.equal(decideExit({ harness: { ok: true }, pr: { exists: true, draft: false, body: "" }, commits: 1, validation: { passes: 1, green: false, stuck: stuck.reason, stuckCause: stuck.cause } }).cause, "outage");
});

test("a failed read of the check runs keeps the last good reading: the wait goes on to its own end; with none ever, it ends at appearMs, never the timeout", async () => {
  const running = [{ id: 3, name: "quality", status: "in_progress", conclusion: null, check_suite: { id: 9 }, started_at: ago(1) }];
  const green = [{ ...running[0], status: "completed", conclusion: "success" }];
  const kept = await waitOn(["quality"], { appearMs: 0, timeoutMs: 300 * min }, { checkRuns: [running, refusal(502), refusal(502), green] });
  assert.equal(kept.value.green, true, "the run was still going: a failed read is no proof that nothing ran");
  assert.equal(kept.reads, 4);
  assert.ok(!kept.asked.some((s) => s.read === "statuses"), "every required name has a check run: no commit status read");
  // A good reading of nothing yet, then failed reads past appearMs: those are no reading that nothing ran.
  const late = await waitOn(["quality"], { appearMs: min, timeoutMs: 300 * min }, { checkRuns: [[], refusal(502), refusal(502), green], statuses: [[]] });
  assert.deepEqual([late.value.green, late.reads], [true, 4]);
  const never = await waitOn(["quality"], { appearMs: 15 * min, timeoutMs: 300 * min }, { checkRuns: refusal(502) });
  assert.deepEqual([never.value.green, never.value.timedOut, never.value.minutes], [false, true, 16]);
  assert.match(never.value.output, /^required check\(s\) not finished after 16 min: missing quality; pending none$/);
});

test("a required commit status is read: green when it is, a failed one a red the fix pass is handed (no job log read); one a service posts later is waited for", async () => {
  const quality = [{ id: 3, name: "quality", status: "completed", conclusion: "success", check_suite: { id: 9 }, started_at: ago(2) }];
  const deploy = (state) => [{ id: 50, context: "deploy", state, created_at: ago(3), target_url: "https://ci.example/50" }];
  const green = await waitOn(["quality", "deploy"], {}, { checkRuns: [quality], statuses: [deploy("success")] });
  assert.deepEqual([green.value.green, names(green.asked)], [true, ["checkRuns", "statuses"]]);
  const red = await waitOn(["quality", "deploy"], {}, { checkRuns: [quality], statuses: [deploy("failure")] });
  assert.equal(red.value.green, false);
  assert.equal(red.value.output, "--- deploy: failure\ncommit status https://ci.example/50");
  assert.deepEqual(red.value.failedRuns.map((r) => r.name), ["deploy"]);
  // A commit status a service posts after CI completed (Codecov's way): pending until it is there, at the third read.
  const posted = await waitOn(["quality", "coverage"], { timeoutMs: 300 * min }, { checkRuns: [quality], statuses: [[], [], [{ id: 60, context: "coverage", state: "success", created_at: ago(0) }]] });
  assert.deepEqual([posted.value.green, posted.value.minutes, posted.reads], [true, 2, 3]);
  // A failed statuses read keeps the last ones read; a selected reading (cross-os.mjs) reads none.
  const going = [{ ...quality[0], status: "in_progress", conclusion: null }];
  const keep = await waitOn(["quality", "deploy"], { timeoutMs: 3 * min }, { checkRuns: [going, quality], statuses: [deploy("success"), refusal(502)] });
  assert.deepEqual([keep.value.green, keep.reads], [true, 2]);
  const selected = await waitOn(["quality", "deploy"], { selected: true, timeoutMs: 2 * min }, { checkRuns: [quality] });
  assert.ok(!selected.asked.some((s) => s.read === "statuses"));
  // A commit status as a check run: pending is in progress, every other state completed.
  assert.deepEqual(statusRun({ id: 1, context: "deploy", state: "pending", created_at: "t0" }), { id: 1, name: "deploy", status: "in_progress", conclusion: null, started_at: "t0", completed_at: null, details_url: null, commitStatus: true });
  assert.deepEqual([statusRun({ id: 1, context: "d", state: "error", created_at: "t0", updated_at: "t1" }).conclusion, statusRun({ id: 1, context: "d", state: "error", created_at: "t0", updated_at: "t1" }).completed_at], ["error", "t1"]);
});

test("a required check no workflow produces, filtered or ended early is asked about only once a check reported and others did: `ended` yes ends the wait at once", async () => {
  const lint = [{ id: 8, name: "lint", status: "completed", conclusion: "success", check_suite: { id: 9 }, started_at: ago(2) }];
  const ended = await waitOn(["quality"], { ended: true, timeoutMs: 300 * min }, { checkRuns: [lint], statuses: [[]], ended: true });
  assert.deepEqual([ended.value.timedOut, ended.reads, names(ended.asked)], [true, 1, ["checkRuns", "statuses", "ended"]]);
  // No: the wait goes on; and a failed read asks nothing.
  const on = await waitOn(["quality"], { ended: true, timeoutMs: 2 * min }, { checkRuns: [lint, refusal(502), lint], statuses: [[]], ended: false });
  assert.equal(on.asked.filter((s) => s.check === "ended").length, on.reads - 1, "asked on each good reading only");
});

// ------------------------------------------------------------------ #81: who has not started it, and why (checkSources)

const filtered = ciFiltered("  pull_request:\n    paths: ['src/**', '!src/**/*.md']");
/** checkSources over plain answers: `files` by path, `changed` the PR's files. */
const sources = (o) => run(sourceSteps({ names: o.names ?? ["quality"], checkRuns: o.checkRuns ?? [] }), { workflowRuns: [o.workflowRuns ?? []], workflows: [o.workflows ?? [ci]], file: (s) => o.files[s.path] ?? null, files: [o.changed ?? null], history: [o.history ?? []], olderRun: (s) => o.older?.[s.name] ?? null, suiteRun: (s) => o.suites?.[s.suite] ?? null, statuses: (s) => o.statuses?.[s.sha] ?? [] });
const classified = (read, more = {}) => checksNotStarted({ sha: SHA, names: ["quality"], checkRuns: [], ...read.value, waitedMin: 15, ...more });

test("a required workflow whose pull_request path filter skips the change Blocks at once naming the filter; one that would run is waited for", async () => {
  const skip = await sources({ files: { [ci.path]: filtered }, changed: ["docs/readme.md", "src/notes.md"] });
  assert.deepEqual(names(skip.asked), ["workflowRuns", "workflows", "file", "files"], "a producer found: no older commit read");
  assert.deepEqual(skip.value.skips.get(5), { key: "on.pull_request.paths", skips: true });
  const stuck = classified(skip);
  assert.equal(stuck.kind, "filtered");
  assert.match(stuck.reason, /^required check\(s\) quality never run on a{7}: on\.pull_request\.paths of its workflow skips this change, so GitHub starts no run for it; run the check on every change, or stop requiring it/);
  const settled = await run(settleSteps(unfinished(), stage), { classify: stuck });
  assert.deepEqual([settled.value, names(settled.asked)], [{ stuck }, ["classify"]], "no wait on a run GitHub will never create");
  const runs = classified(await sources({ files: { [ci.path]: filtered }, changed: ["src/app.js"] }));
  assert.deepEqual([runs.kind, runs.waits], ["not-started", true]);
  assert.match(runs.reason, /^GitHub has not started .*no workflow run for it was created in 15 min \(infrastructure/);
  const unknown = classified(await sources({ files: { [ci.path]: filtered }, changed: null }));
  assert.match(unknown.reason, /no workflow run for it was created in 15 min \(its workflow's path filter, on\.pull_request\.paths, may skip this change\)/);
});

test("filterSkips: paths runs on a match (a ! pattern excludes again), paths-ignore unless every file matches", () => {
  const paths = (patterns) => ({ key: "on.pull_request.paths", ignore: false, patterns, sole: true });
  assert.equal(filterSkips(paths(["src/**"]), ["src/a/b.js"]), false);
  assert.equal(filterSkips(paths(["src/**", "!src/**/*.md"]), ["src/a/b.md"]), true);
  assert.equal(filterSkips(paths(["*.js"]), ["src/a.js"]), true, "* stays within one segment");
  assert.equal(filterSkips({ key: "on.pull_request.paths-ignore", ignore: true, patterns: ["docs/**"], sole: true }, ["docs/a.md"]), true);
  assert.equal(filterSkips({ key: "on.pull_request.paths-ignore", ignore: true, patterns: ["docs/**"], sole: true }, ["docs/a.md", "src/a.js"]), false);
  assert.equal(filterSkips(paths(["src/**"]), null), null, "files unknown");
  assert.equal(filterSkips(paths(["src/**"]), []), null, "an empty changed-file list is unknown, never a skip");
  assert.equal(filterSkips(paths(["**/*.[jt]s"]), ["src/a.ts"]), null, "GitHub's ?, + and [] operators are not guessed at");
  assert.equal(filterSkips({ ...paths(["src/**"]), sole: false }, ["docs/a.md"]), null, "another trigger beside pull_request may start it");
});

test("a check two workflows produce is filtered out only when both skip: GitHub's ci.yml and ci-skip.yml pair waits, listed in either order", async () => {
  const skip = { id: 6, path: ".github/workflows/ci-skip.yml", state: "active" };
  const companion = ciFiltered("  pull_request:\n    paths-ignore: ['src/**']");
  for (const [workflows, other, kind] of [[[ci, skip], companion, "not-started"], [[skip, ci], companion, "not-started"], [[ci, skip], ciFiltered("  pull_request:\n    paths: ['lib/**']"), "filtered"], [[skip, ci], ciFiltered("  pull_request:\n    paths: ['lib/**']"), "filtered"]]) {
    const read = await sources({ workflows, files: { [ci.path]: ciFiltered("  pull_request:\n    paths: ['src/**']"), [skip.path]: other }, changed: ["docs/a.md"] });
    assert.deepEqual(read.value.producers.get("quality"), new Set([5, 6]));
    assert.equal(read.asked.filter((s) => s.read === "files").length, 1, "the PR's files read once");
    const stuck = classified(read);
    assert.equal(stuck.kind, kind, workflows.map((w) => w.path).join(" then "));
    if (kind === "not-started") assert.match(stuck.reason, /may skip this change/);
  }
});

test("checkSources: a check with no producer at the head is found on an older commit, by its run's workflow or as a commit status; each commit's statuses read once", async () => {
  const lintOnly = "jobs:\n  lint:\n    runs-on: x\n";
  const quality = { id: 3, name: "quality", status: "completed", conclusion: "success", check_suite: { id: 9 }, started_at: ago(2) };
  // Codecov's way: `coverage` is a commit status older commits got.
  const read = await sources({ names: ["quality", "coverage"], checkRuns: [quality], files: { [ci.path]: lintOnly }, history: [OLD, SHA], statuses: { [OLD]: [{ context: "coverage" }] } });
  assert.deepEqual(names(read.asked), ["workflowRuns", "workflows", "file", "history", "olderRun", "olderRun", "statuses"]);
  assert.deepEqual([...read.value.posted], ["coverage"]);
  const stuck = checksNotStarted({ sha: SHA, names: ["quality", "coverage"], checkRuns: [quality], ...read.value });
  assert.equal(stuck.waits, true);
  assert.match(stuck.reason, /^the service posting it has not started the required check\(s\) coverage on a{7}: coverage is a commit status earlier commits got/);
  // Its run on an older commit names its workflow: that is its producer, and no status is read.
  const older = await sources({ files: { [ci.path]: lintOnly }, history: [OLD], older: { quality: { check_suite: { id: 44 } } }, suites: { 44: { workflow_id: 7 } } });
  assert.deepEqual([names(older.asked).at(-1), older.value.producers.get("quality")], ["suiteRun", new Set([7])]);
  // Unread workflow runs prove nothing; an unread workflow file may run on workflow_run (chained).
  const unread = await run(sourceSteps({ names: ["quality"] }), { workflowRuns: refusal(403) });
  assert.deepEqual([unread.value.workflowRuns, unread.value.readError], [null, "403"]);
  assert.equal(checksNotStarted({ sha: SHA, names: ["quality"], ...unread.value }).waits, false);
  assert.equal((await sources({ files: {}, history: [] })).value.chained, true);
});

test("checksNotStarted: no workflow run at all is GitHub's; a check still running is not", () => {
  const none = checksNotStarted({ sha: SHA, names: ["quality"], workflowRuns: [], waitedMin: 15 });
  assert.equal(none.waits, true);
  assert.match(none.reason, /quality on a{7}: no workflow run for it was created in 15 min/);
  const running = checksNotStarted({ sha: SHA, names: ["quality"], checkRuns: [{ id: 1, name: "quality", status: "in_progress", check_suite: { id: 9 } }], workflowRuns: [ciRun({ status: "in_progress" })] });
  assert.equal(running.waits, false);
  assert.match(running.reason, /CI \(run 77\) still in progress; no failing run to fix$/);
  assert.equal(checksNotStarted({ sha: SHA, names: ["quality"], workflowRuns: null, readError: "403" }).waits, false, "unread runs prove nothing");
  assert.equal(checksNotStarted({ sha: SHA, names: ["quality"], checkRuns: [{ id: 1, name: "quality", status: "waiting", check_suite: { id: 9 } }], workflowRuns: [ciRun({ status: "in_progress" })] }).waits, false, "a job waiting for an approval");
});

// ------------------------------------------------------------------ when the wait ends early (endedSteps)

const lint = [{ id: 8, name: "lint", status: "completed", conclusion: "success", suite: 9, app: "github-actions", started_at: ago(2) }];
const completedCi = { total_count: 1, workflow_runs: [ciRun({ status: "completed", conclusion: "success" })] };
const actionsSuite = { id: 9, app: { id: ACTIONS_APP_ID }, status: "completed" };
// Apps that leave a suite queued with no runs on every head (as on clockgrove/pendulum).
const stale = [1, 2, 3].map((k) => ({ id: 20 + k, app: { id: 900 + k }, status: "queued" }));
const unreported = checksNotStarted({ sha: SHA, names: ["quality"], checkRuns: lint, workflowRuns: completedCi.workflow_runs });
const endedOn = (o, answers) => run(endedSteps(o.runs ?? lint, o.ignoreIds ?? null, { sha: SHA, names: ["quality"], memo: o.memo ?? { specs: null }, seen: o.seen ?? { last: null }, unmade: o.unmade, runOf: o.runOf }), { workflowRuns: completedCi, specs: [[]], suites: [[actionsSuite]], classify: { ...unreported, chained: false }, ...answers });

test("a required check no workflow produces Blocks as soon as every workflow run on the head completed", async () => {
  assert.equal(unreported.kind, "unreported");
  assert.equal(unreported.reason, "required check(s) quality never reported on aaaaaaa: no workflow run on it produces it (CI (run 77) completed success); check the required check names; no failing run to fix");
  const memo = { specs: null };
  const seen = { last: null };
  const wrong = await endedOn({ memo, seen }, {});
  assert.deepEqual([wrong.value, names(wrong.asked)], [true, ["workflowRuns", "specs", "suites", "classify"]]);
  // The same reading again: the rulesets are not read again, and nothing is classified again.
  const again = await endedOn({ memo, seen }, {});
  assert.deepEqual([again.value, names(again.asked)], [true, ["workflowRuns", "suites"]]);
  // A workflow run still going, or past one page of runs: not yet, and nothing else is read.
  for (const page of [{ total_count: 1, workflow_runs: [ciRun({ status: "in_progress" })] }, { total_count: 101, workflow_runs: completedCi.workflow_runs }, { total_count: 0, workflow_runs: [] }]) assert.deepEqual(await endedOn({}, { workflowRuns: page }), { value: false, asked: [{ read: "workflowRuns" }] });
  // An unread ruleset binds nothing; an unread suite list may still report it.
  assert.equal((await endedOn({}, { specs: refusal(502) })).value, true);
  assert.deepEqual(names((await endedOn({}, { suites: refusal(502) })).asked), ["workflowRuns", "specs", "suites"]);
  assert.equal((await endedOn({}, { suites: refusal(502) })).value, false);
});

test("a required check the ruleset binds to Actions ignores other apps' stale suites; unbound, they hold it to the not-started bound; bound to another app, it never ends early", async () => {
  const bound = await endedOn({}, { specs: [[{ name: "quality", app: ACTIONS_APP_ID }]], suites: [[actionsSuite, ...stale]] });
  assert.deepEqual([bound.value, names(bound.asked)], [true, ["workflowRuns", "specs", "classify"]], "no suite read for a check Actions alone reports");
  const unbound = await endedOn({}, { suites: [[actionsSuite, ...stale]] });
  assert.deepEqual([unbound.value, names(unbound.asked)], [false, ["workflowRuns", "specs", "suites"]]);
  const foreign = await endedOn({}, { specs: [[{ name: "quality", app: 4242 }]] });
  assert.deepEqual([foreign.value, names(foreign.asked)], [false, ["workflowRuns", "specs"]]);
});

test("a check an `on: workflow_run` workflow may post, or one awaited after a triage rerun, is never Blocked as a wrong name at once", async () => {
  const chained = await sources({ workflows: [ci, { id: 6, path: ".github/workflows/post.yml", state: "active" }], files: { [ci.path]: "jobs:\n  lint:\n    runs-on: x\n", ".github/workflows/post.yml": "on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]\njobs:\n  report:\n    runs-on: x\n" } });
  assert.equal(chained.value.chained, true);
  assert.equal((await endedOn({}, { classify: { ...unreported, chained: true } })).value, false);
  // While a triage rerun is awaited (ignoreIds) a missing check is not settled: nothing is classified.
  const rerun = await endedOn({ ignoreIds: new Set([1]) }, {});
  assert.deepEqual([rerun.value, names(rerun.asked)], [false, ["workflowRuns", "specs", "suites"]]);
  // A requested run (cross-os.mjs) decides alone once it says a check is missing for good; until its own run completed, nothing ends.
  assert.deepEqual(await endedOn({ unmade: () => ({ reason: "x" }) }, {}), { value: true, asked: [] });
  assert.deepEqual(names((await endedOn({ runOf: () => ({ id: 99 }) }, {})).asked), ["workflowRuns"]);
});

test("a producing workflow run that ended startup_failure, or was cancelled before any job, Blocks at once naming that conclusion, not the check names", async () => {
  for (const conclusion of ["startup_failure", "cancelled"]) {
    const runs = [ciRun({ status: "completed", conclusion })];
    const stuck = checksNotStarted({ sha: SHA, names: ["quality"], checkRuns: [], workflowRuns: runs, producers: new Map([["quality", new Set([5])]]) });
    assert.equal(stuck.kind, "ended");
    assert.match(stuck.reason, new RegExp(`^required check\\(s\\) quality never reported on a{7}: workflow run CI \\(run 77\\) ended ${conclusion} before its job ran`));
    assert.doesNotMatch(stuck.reason, /check the required check names/);
    assert.match(stuck.reason, /rerun it on GitHub or fix the workflow, then resume; no failing run to fix$/);
    // GitHub could not start it: most often the workflow file, the repository's; a cancellation may be its own concurrency setting.
    const cause = conclusion === "startup_failure" ? "setup" : "work";
    assert.equal(stuck.cause, cause);
    assert.deepEqual(blocked(stuck), { exit: "blocked", reason: stuck.reason, cause });
    // Ended early is asked about even while a rerun is awaited or another app may report: it ends the wait.
    const early = await endedOn({ ignoreIds: new Set([1]) }, { workflowRuns: { total_count: 1, workflow_runs: runs }, classify: stuck });
    assert.deepEqual([early.value, names(early.asked).at(-1)], [true, "classify"]);
    assert.equal((await endedOn({ ignoreIds: new Set([1]) }, { workflowRuns: { total_count: 1, workflow_runs: runs }, classify: unreported })).value, false, "early, but not ended: settled only decides the rest");
    const settled = await run(settleSteps(unfinished(), stage), { classify: stuck });
    assert.deepEqual(names(settled.asked), ["classify"], "no wait for a run that has ended");
  }
});

// ------------------------------------------------------------------ #401: progress decides, not a hidden 60 minutes

const runningCheck = [{ id: 2, name: "quality", status: "in_progress", conclusion: null, started_at: ago(17), completed_at: null, app: ACTIONS_APP_ID }];
const setupHung = [{ name: "quality", step: "Run scripts/ci/setup.sh", elapsedMs: 17 * min, baselineMs: min }];

test("a required check whose step runs past its usual duration has hung: the wait ends there naming the step and the way past it; a trusted re-applied label's marker waives it", async () => {
  setSelf("pendulum-app[bot]");
  try {
    const memo = { hungMs: null, waived: new Map() };
    const hung = await run(progressSteps(runningCheck, { names: ["quality"], sha: SHA, issue: 4, memo }), { timeout: null, hangs: [setupHung], comments: [[]] });
    assert.deepEqual(hung.value, { running: true, hung: setupHung });
    assert.deepEqual(hung.asked, [{ read: "timeout" }, { read: "hangs", hungMs: Infinity }, { read: "comments" }]);
    // The same head again: neither the bound nor the comments are read again.
    assert.deepEqual(names((await run(progressSteps(runningCheck, { names: ["quality"], sha: SHA, issue: 4, memo }), { hangs: [setupHung] })).asked), ["hangs"]);
    // The label re-applied: Pendulum's own marker on that head waives the judgement; a person's pasted one, someone who cannot push, does not.
    const own = { id: 1, user: { login: "pendulum-app[bot]" }, body: `${noProgressMarker(4, SHA)}\nPendulum: …` };
    const pasted = { id: 2, user: { login: "drive-by" }, author_association: "NONE", body: own.body };
    const waiving = (comments) => run(progressSteps(runningCheck, { names: ["quality"], sha: SHA, issue: 4, memo: { hungMs: 30 * min, waived: new Map() } }), { hangs: [setupHung], comments: [comments] });
    assert.deepEqual((await waiving([own])).value.hung, []);
    assert.deepEqual((await waiving([pasted])).value.hung, setupHung);
    assert.deepEqual((await waiving([{ ...own, body: noProgressMarker(4, OLD) }])).value.hung, setupHung, "another head's");
    assert.deepEqual((await run(progressSteps(runningCheck, { names: ["quality"], sha: SHA, issue: 4, memo: { hungMs: 1, waived: new Map() } }), { hangs: [setupHung], comments: refusal(502) })).value.hung, setupHung, "unread: no waiver");
    // Nothing running: nothing read. Nothing hung: the comments are not read.
    assert.deepEqual(await run(progressSteps([{ ...runningCheck[0], status: "queued" }], { names: ["quality"], sha: SHA, issue: 4 }), {}), { value: { running: false, hung: [] }, asked: [] });
    assert.deepEqual(names((await run(progressSteps(runningCheck, { names: ["quality"], sha: SHA, issue: 4, memo: { hungMs: 1, waived: new Map() } }), { hangs: [[]] })).asked), ["hangs"]);
  } finally {
    setSelf(null);
  }
  const running = checksNotStarted({ sha: SHA, names: ["quality"], checkRuns: [{ id: 2, name: "quality", status: "in_progress", check_suite: { id: 9 } }], workflowRuns: [ciRun({ status: "in_progress" })], waitedMin: 17 });
  const stuck = noProgressStuck(setupHung, running, SHA);
  assert.equal(stuck.reason, "no progress: `quality` / `Run scripts/ci/setup.sh` running 17 min, normally ~1 min; required check(s) quality not finished on aaaaaaa after 17 min: CI (run 77) still in progress; no failing run to fix; when this change makes that step slower, resume: aaaaaaa is then waited for up to the stage's wall clock");
  assert.equal(noProgressStuck([], running, SHA), running, "nothing hung");
  assert.equal(noProgressStuck(setupHung, { ...running, kind: "not-started" }, SHA).noProgress, undefined, "only a running check");
  // The Block records the waiver's marker on the PR first; a failed write still Blocks.
  for (const noProgress of [undefined, refusal(502)]) {
    const ended = await run(settleSteps(unfinished({ hung: setupHung }), stage), { classify: running, noProgress });
    assert.deepEqual([ended.value, names(ended.asked)], [{ stuck }, ["classify", "noProgress"]]);
  }
});

test("a required check with no history waits up to the merge queue rule's check timeout, else to the stage's wall clock", async () => {
  assert.equal(checkHungMs(30), 30 * min);
  assert.equal(checkHungMs(null), Infinity);
  assert.equal((await run(progressSteps(runningCheck, { names: ["quality"], sha: SHA, issue: 4 }), { timeout: refusal(502), hangs: [[]] })).asked[1].hungMs, Infinity, "an unread ruleset: the wall clock");
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  const at = (m) => new Date(t0 + m * min).toISOString();
  const check = { id: 2, name: "quality", status: "in_progress", started_at: at(0), app: ACTIONS_APP_ID };
  const job = { id: 2, run_id: 42, name: "quality", status: "in_progress", started_at: at(0), steps: [{ name: "Set up job", status: "completed", started_at: at(0), completed_at: at(0) }, { name: "Run npm test", status: "in_progress", started_at: at(0) }] };
  const hangs = (m, hungMs) => queueHangs({ names: ["quality"], checks: [check], jobs: new Map([[2, job]]), headAt: at(0), now: t0 + m * min, hungMs });
  assert.deepEqual(hangs(30, 30 * min), []);
  assert.match(hungChecks(hangs(31, 30 * min)), /^`quality` \/ `Run npm test` running 31 min$/);
  assert.deepEqual(hangs(301, Infinity), [], "no bound: only the stage's wall clock ends it, with no \"no progress\"");
});

test("on the local route no Actions job is read: a running required check is judged by the time bound only", () => {
  const now = Date.now();
  const target = { id: 2, app: ACTIONS_APP_ID, started_at: new Date(now - 20 * min).toISOString() };
  assert.equal(jobReadDue({ target, kept: undefined, now, soonest: 15 * min, actionsToken: "t" }), true);
  assert.equal(jobReadDue({ target, kept: undefined, now, soonest: 15 * min, actionsToken: null }), false, "no Actions token");
  assert.equal(jobReadDue({ target: { ...target, app: 4242 }, kept: undefined, now, soonest: 15 * min, actionsToken: "t" }), false, "another app's check");
  assert.equal(jobReadDue({ target: { ...target, started_at: new Date(now - 10 * min).toISOString() }, kept: undefined, now, soonest: 15 * min, actionsToken: "t" }), false, "too soon to be stalled");
  assert.equal(jobReadDue({ target, kept: { job: null, at: new Date(now - 5 * min).toISOString() }, now, soonest: 15 * min, actionsToken: "t" }), false, "a failed read is not read again sooner");
  assert.equal(jobReadDue({ target, kept: { job: null, at: new Date(now - 15 * min).toISOString() }, now, soonest: 15 * min, actionsToken: "t" }), true);
  // With no job, the time bound: past the rule's 30 minutes.
  const hung = queueHangs({ names: ["quality"], checks: [{ ...target, name: "quality", status: "in_progress", started_at: new Date(now - 31 * min).toISOString() }], headAt: new Date(now - 31 * min).toISOString(), now, hungMs: 30 * min });
  assert.equal(hungChecks(hung), "`quality` running 31 min");
  // The local route's wait hands hangsOn no Actions token.
  assert.match(SESSION, /hungMs: s\.hungMs, actionsToken: backend\(\)\.name === "local" \? null : checks\.actionsToken \|\| checks\.token,/);
});

test("#1663: a review's wait on a head ends once another push replaced it, never on GitHub still naming the head before it", async () => {
  const [NEW, statusOf] = ["c".repeat(40), (status) => ({ status })];
  /** The polls' heads in order, each with GitHub's comparison when asked: the head the wait ends for, and the comparisons made. */
  const polls = async (heads, compare) => {
    const moved = { to: null, seen: false, not: null };
    let asked = 0;
    for (const head of heads) asked += (await stepsOf(headPastSteps(head, SHA, moved), () => compare)).asked.length;
    return [moved.to, asked];
  };
  assert.deepEqual(await polls([NEW], statusOf("ahead")), [NEW, 1], "pushed on top before the first poll");
  assert.deepEqual(await polls([OLD, OLD, SHA], statusOf("behind")), [null, 1], "the head before, still named");
  assert.deepEqual(await polls([OLD], statusOf("diverged")), [null, 1], "the head before a rebase, still named");
  assert.deepEqual(await polls([SHA, NEW], statusOf("diverged")), [NEW, 1], "the branch rewritten since");
});
