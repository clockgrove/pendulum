import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Local, MACHINE_PROBE_EVERY_MS, PAUSED_EXIT, START_BACKOFF_MAX_MS, START_BACKOFF_MS, START_DISK_FLOOR, answeredOut, answeredWait, asksStatusPage, heldHere, heldLines, holderId, holderUnknown, lapseJudged, lapseReason, lapseResumes, machineIdentity, mergeEnd, outageBlock, outageBlocks, outageDue, pausedRead, releaseStops, resumeLeaves, reviewAsked, runExit, serverVerdictOf, startBackoffMs, startBlockReason, startCause, startCount, startsHeld, tickPause, tickWakeAt, unstartStep } from "../scripts/local.mjs";
import { LEASE_PAUSE_MS, factsOf, reconcile } from "../scripts/lib/reconcile.mjs";
import { stopHold } from "../scripts/lib/local.mjs";
import { commentHold, heldStarts, jobMayReview, roomHold, startOrder, startPicks, stopStep } from "../scripts/dispatch.mjs";
import { NO_ROOM, selectReady, startRanks } from "../scripts/lib/logic.mjs";
import { statusOf } from "../scripts/lib/adapters/github-status.mjs";
import { contentHold } from "../scripts/lib/content-hold.mjs";
import { CONTENT, OUTAGE, RATE_LIMIT_SPENT, githubOrigin, networkBack, serverWait, stopWaiting } from "../scripts/lib/network.mjs";
import { postedError } from "../scripts/lib/inputs.mjs";
import { fakeProc } from "./fixtures/machine.mjs";
import { addUse, tally, urgentElsewhere } from "../scripts/lib/machine.mjs";
import { noteAnswer } from "../scripts/lib/tick-reads.mjs";
import { openLapseCheck } from "../scripts/lib/lapse-check.mjs";
import { accountHolds } from "../scripts/lib/holds.mjs";

const MIN = 60_000;
const source = (f) => readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8");
const me = holderId(machineIdentity());
const other = holderId({ ...machineIdentity(), host: "other-box" }, 4242);
const iso = (ms) => new Date(ms).toISOString();

/** A loop with no GitHub behind it: only its in-memory bookkeeping is driven. */
const bareLoop = (extra = {}) => Object.assign(Object.create(Local.prototype), { repo: { owner: "o", name: "r", full: "o/r" }, repoFull: "o/r", dev: mkdtempSync(join(tmpdir(), "loop-")), opts: { token: "t" }, holder: me, wf: {}, baseEnv: () => ({}), ...extra });

/** Every line this process logs while `fn` runs, as well as printed. */
async function logged(fn) {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...rest));
  try {
    await fn();
  } finally {
    process.stdout.write = write;
  }
  return lines;
}

test("serve: a Question or Block exit is held through a stale Running or Queued listing until a fresh read shows it Queued or a trusted answer comes; a dispatch releases only the stops it was given (#2667)", () => {
  assert.match(stopHold({ exit: "question" }), /ended with a Question/);
  assert.match(stopHold({ exit: "blocked" }), /Blocked/);
  assert.equal(stopHold({ exit: "delivered" }), null);
  // A stale listing still Running keeps the stop; a stale Queued one is read again before the stop is let go.
  assert.equal(stopStep({ listed: true, cleared: false, state: "Running" }), null);
  assert.equal(stopStep({ listed: true, cleared: false, state: "Queued" }), "read");
  assert.equal(stopStep({ listed: true, cleared: true, state: "Question" }), "release", "a trusted answer re-queues it");
  assert.equal(stopStep({ listed: false, cleared: false, state: undefined }), "release", "it left the Objectives");
  // Each stop is an object of its own, and the dispatch is given a copy: a stop recorded while it ran survives its release.
  const given = { why: "its stage here Blocked; waiting for a human" };
  const newer = { why: "its stage here Blocked; waiting for a human" };
  const stopped = new Map([[7, newer], [8, given]]);
  releaseStops(stopped, new Map([[7, given], [8, given]]), [7, 8]);
  assert.deepEqual([...stopped.keys()], [7]);
  const serve = source("local.mjs");
  assert.match(serve, /if \(why\) stopped\.set\(n, \{ why \}\);/);
  assert.ok(serve.indexOf("const given = new Map(stopped);") < serve.indexOf("releaseStops(stopped, given, result.released);"));
});

test("#421: the lapse check decides a stage's lapse: same_again Blocks at once naming the verdict; transient resumes, and the PENDULUM_LOCAL_LAPSE_MAX-th lapse in a row Blocks; a verdict under the floor is none", async () => {
  assert.equal(lapseResumes({ verdict: "same_again", count: 1, max: 3 }), false);
  assert.deepEqual([1, 2, 3].map((count) => lapseResumes({ verdict: "transient", count, max: 3 })), [true, true, false]);
  assert.deepEqual([3, 4].map((count) => lapseResumes({ verdict: "transient", count, max: 4 })), [true, false]);
  const result = { code: 127, signal: null, exit: null, stage: "work", log: "/x/stage.log" };
  assert.match(lapseReason({ stage: "work", result, count: 1, judged: lapseJudged("same_again", "m1") }), /^the work stage ended with no exit record \(exit code 127\) on this machine; the lapse check \(m1\) judged it likely to end the same way again; its log on this machine: \/x\/stage\.log$/);
  assert.match(lapseReason({ stage: "work", result, count: 3, judged: lapseJudged("transient", "m1") }), /3 times in a row on this machine; the lapse check \(m1\) judged it transient/);
  // The decision model is asked the stage_lapse question; under the confidence floor its answer is none.
  const asked = [];
  const sure = openLapseCheck({ decider: { name: "fake", decide: async (input, question) => (asked.push(question.name), { verdict: "transient", confidence: 0.9 }) } });
  assert.equal(await sure.judge("x"), "transient");
  assert.deepEqual(asked, ["stage_lapse"]);
  assert.equal(await openLapseCheck({ decider: { decide: async () => ({ verdict: "same_again", confidence: 0.5 }) } }).judge("x"), null);
  // The loop's count in a row, and what the check is given: the end of the log (its last 150 lines), the machine, and the lapse before it.
  const log = join(mkdtempSync(join(tmpdir(), "lapse-")), "stage.log");
  writeFileSync(log, `${Array.from({ length: 200 }, (_, i) => `[#7 work] line ${i}`).join("\n")}\n[#7 work] bash: pnpm: command not found\n`);
  const inputs = [];
  const loop = bareLoop({ wf: { PENDULUM_LOCAL_LAPSE_MAX: "4" }, lapseCheck: { judge: async (input) => (inputs.push(input), "transient"), asked: () => ({ model: "m1" }) } });
  for (let i = 0; i < 3; i += 1) await loop.lapse(7, { ...result, log });
  assert.equal(loop.lapsed.get(7).count, 3, "the third transient lapse resumes under a max of 4");
  assert.match(inputs[0], /Stage: work\nEnded with: exit code 127/);
  assert.match(inputs[0], /bash: pnpm: command not found/);
  assert.ok(!inputs[0].includes("line 49\n"), "its last 150 lines only");
  assert.match(inputs[0], /Machine at the end: /);
  assert.ok(!inputs[0].includes("The time before"), "no lapse before the first");
  assert.match(inputs[1], /The time before \(resumed after it\):/);
});

test("outagePaused: pauses on GitHub's spent rate limit one after another count from the first, however long the runs between; a network pause within the carry-over of a resume is the same outage, one long after is new (#337, #228)", () => {
  const loop = bareLoop();
  const first = Date.parse("2026-11-15T22:40:00Z");
  let t = first;
  loop.clock = () => t;
  const quota = (at) => ({ exit: "paused", stage: "work", code: 0, outage: { host: "api.github.com", origin: "https://api.github.com", code: "RATE_LIMIT_SPENT", since: iso(at), reset: iso(at + 40 * MIN), quota: "core" } });
  const net = (at) => ({ exit: "paused", stage: "work", code: 0, outage: { host: "api.anthropic.test", origin: "https://api.anthropic.test", code: "EAI_AGAIN", since: iso(at) } });
  loop.outagePaused(7, quota(first));
  // Resumed after the reset; the run lasts an hour, then meets the spent quota again: the same pause.
  t = first + 41 * MIN;
  loop.offline.get(7).resumedAt = t;
  t += 60 * MIN;
  loop.outagePaused(7, quota(t));
  assert.equal(loop.offline.get(7).since, first);
  // A network pause long after a resume is an outage of its own; one within the carry-over is the same.
  loop.offline.get(7).resumedAt = t;
  const lost = t + OUTAGE.stageWaitMs + MIN;
  loop.outagePaused(7, net(lost));
  assert.equal(loop.offline.get(7).since, lost);
  loop.offline.get(7).resumedAt = lost + 20 * MIN;
  loop.outagePaused(7, net(lost + 21 * MIN));
  assert.equal(loop.offline.get(7).since, lost);
});

test("#1338: a mirror fetch that fails the same way on each resume, github.com answering, is resumed after 2, 4, 8 min and then Blocks on git's own cause; a host that does not answer stays an outage", async () => {
  const loop = bareLoop();
  const first = Date.parse("2026-11-15T22:40:00Z");
  let t = first;
  loop.clock = () => t;
  const said = "git fetch in Pendulum's mirror failed (exit 128): fatal: write error: No space left on device; this machine's log has its output";
  const fetch = (at, more = {}) => ({ exit: "paused", stage: "work", code: 0, outage: { host: "github.com", origin: "https://github.com", code: "git exit 128", since: iso(at), endpoint: "git fetch", answered: true, said, ...more } });
  const answers = async () => null;
  const noProbe = async () => assert.fail("no probe before its wait");
  const max = loop.bounded("PENDULUM_LOCAL_LAPSE_MAX");
  const waits = [];
  // Each pause is held for its wait, though github.com answers; resumed after it, the stage fails at the same fetch again.
  for (let i = 1; i <= max; i += 1) {
    loop.outagePaused(7, fetch(t));
    const off = loop.offline.get(7);
    assert.equal(answeredOut(off), false, `pause ${i}: below the bound`);
    const due = off.answered.at + answeredWait(off.answered.pauses);
    waits.push((due - t) / MIN);
    assert.equal(await outageDue(off, due - 1, noProbe), false, `pause ${i}: held until its wait has passed`);
    t = due;
    assert.equal(await outageDue(off, t, answers), true, `pause ${i}: resumed after it`);
    off.resumedAt = t;
    t += 10_000;
  }
  assert.deepEqual(waits, [2, 4, 8]);
  // The try after the last wait fails too: due at once, and resume Blocks it on git's own cause, never in seconds.
  loop.outagePaused(7, fetch(t));
  const off = loop.offline.get(7);
  assert.equal(answeredOut(off), true);
  assert.equal(await outageDue(off, t, noProbe), true);
  assert.ok(t - first >= 14 * MIN && t - off.since < OUTAGE.blockMs, "after the waits, long before the outage bound");
  const end = outageBlock({ off, now: t, own: null, back: true, repeated: true });
  assert.equal(end.cause, "pendulum");
  assert.ok(end.reason.startsWith(said), "git's own cause, as the crash posted it");
  // A pass served between is no progress past the request that fails: the count goes on (a review POST after its pass).
  t += MIN;
  loop.outagePaused(7, { ...fetch(t), served: true });
  assert.equal(loop.offline.get(7).answered.pauses, max + 2);
  // Another request failing is another failure: the count starts again.
  t += MIN;
  loop.outagePaused(7, fetch(t, { endpoint: "git ls-remote" }));
  assert.equal(loop.offline.get(7).answered.pauses, 1);
  // A host that did not answer a probe is no such failure: no count and no wait, the outage bound alone.
  for (let i = 0; i < 2 * max; i += 1) {
    t += MIN;
    loop.outagePaused(7, fetch(t, { answered: undefined, said: undefined, code: "ECONNREFUSED" }));
  }
  assert.equal(answeredOut(loop.offline.get(7)), false);
  assert.equal(await outageDue(loop.offline.get(7), t, answers), true, "resumed once the host answers");
});

test("outageDue: a network pause resumes once its host answers a probe; GitHub's spent rate limit at its reset with no probe; either at once past the 12 h bound (#228, #250)", async () => {
  const since = Date.parse("2026-11-14T08:47:00Z");
  const probes = [];
  const probe = (answers) => async (origin) => (probes.push(origin), answers ? null : "EAI_AGAIN");
  const noProbe = async () => assert.fail("no probe");
  const net = { since, stage: "work", origin: "https://api.anthropic.test", host: "api.anthropic.test", code: "EAI_AGAIN" };
  assert.equal(await outageDue(net, since + 20 * MIN, probe(false)), false);
  assert.equal(await outageDue(net, since + 20 * MIN, probe(true)), true);
  assert.deepEqual(probes, ["https://api.anthropic.test", "https://api.anthropic.test"]);
  assert.equal(await outageDue(net, since + OUTAGE.blockMs, noProbe), true);
  assert.equal(await outageDue({ ...net, origin: null }, since + MIN, noProbe), true, "no host to probe: resumed at once");
  // GitHub's 5xx: due at the bound, its doubling wait not over.
  const server = { since, code: "HTTP 500", origin: "https://api.github.com", server: { at: since + OUTAGE.blockMs - 1, pauses: 1 } };
  assert.equal(await outageDue(server, since + OUTAGE.blockMs, noProbe), true);
  assert.equal(await outageDue(server, since + OUTAGE.blockMs - 1, noProbe), false);
  // serve's tick and run --wait ask the same.
  assert.match(source("local.mjs"), /async outageDue\(off, now\) \{\n\s+return outageDue\(off, now\);\n\s+\}/);
  // GitHub answers any probe while its limit is spent: the reset decides, not a probe.
  const reset = since + 20 * MIN;
  const quota = { ...net, origin: "https://api.github.com", host: "api.github.com", code: "RATE_LIMIT_SPENT", reset };
  assert.equal(await outageDue(quota, reset - 1, noProbe), false);
  assert.equal(await outageDue(quota, reset, noProbe), true);
});

/** GitHub's status page's summary.json as it answers: `components` as {name: status}; `more`: its incidents and maintenances. */
const summary = (components, more = {}) => ({ page: { id: "x", name: "GitHub" }, components: Object.entries(components).map(([name, status]) => ({ id: name, name, status })), incidents: [], scheduled_maintenances: [], status: { indicator: "none" }, ...more });
const parts = (api, rest = "operational") => ({ "Git Operations": "major_outage", "API Requests": api, Issues: rest, "Pull Requests": rest });
const api = githubOrigin();
const apiHost = new URL(api).host;
const ENDPOINT = "POST repos/acme/app/issues/7/labels";
/** A loop with an Objective paused on GitHub's 5xx of ENDPOINT at `t()`. */
function serverPaused(first) {
  const at = { t: first };
  const loop = bareLoop({ clock: () => at.t });
  const pause = (endpoint = ENDPOINT) => loop.outagePaused(7, { exit: "paused", stage: "work", code: 0, outage: { host: apiHost, origin: api, code: "HTTP 500", since: iso(at.t), endpoint } });
  pause();
  return { loop, at, pause, off: () => loop.offline.get(7) };
}

test("#389: GitHub's status page: a part of GitHub Pendulum's requests use not operational, or an unresolved incident on one, is an incident; a component it no longer lists breaks the contract; another part's outage is not Pendulum's", () => {
  assert.equal(statusOf(summary(parts("degraded_performance"))).state, "degraded");
  assert.equal(statusOf(summary(parts("operational"))).state, "operational", "Git Operations is not a part Pendulum's requests use");
  const incident = (status, components) => statusOf(summary(parts("operational"), { incidents: [{ name: "Slow API", status, ...(components ? { components: components.map((name) => ({ name })) } : {}) }] }));
  assert.deepEqual(incident("investigating", ["Issues"]).incidents, ["Slow API"]);
  assert.equal(incident("investigating", ["Copilot"]).state, "operational");
  assert.equal(incident("resolved", ["Issues"]).state, "operational");
  assert.match(incident("investigating", null).incidents[0], /lists no components/);
  assert.equal(statusOf(summary(parts("operational"), { scheduled_maintenances: [{ name: "db", status: "in_progress" }] })).state, "degraded");
  assert.deepEqual(statusOf(summary({ "API Requests": "operational" })), { state: null, components: [{ name: "API Requests", status: "operational" }], incidents: [], maintenances: [], error: "missing Issues", missing: "Issues" });
  assert.equal(statusOf({ page: {} }).error, "invalid");
});

test("#389: a stage paused on GitHub's 5xx waits on while GitHub's status page reports an incident or cannot be read, past any count of resumes, each after its doubling wait, and Blocks at 12 h as an outage", async () => {
  const first = Date.parse("2026-11-14T08:47:00Z");
  const { at, pause, off } = serverPaused(first);
  const noProbe = async () => assert.fail("a probe answers while one endpoint fails");
  const unread = { state: null, components: [], incidents: [], maintenances: [], error: "HTTP 503" };
  for (let i = 1; i <= 12; i++) {
    const wait = off().server.at + serverWait(off().server.pauses);
    assert.equal(await outageDue(off(), wait - 1, noProbe), false, "not before its wait");
    at.t = wait;
    assert.equal(await outageDue(off(), at.t, noProbe), true);
    assert.equal(asksStatusPage(off(), at.t), true);
    const page = [statusOf(summary(parts("degraded_performance"))), unread, statusOf(summary({ "API Requests": "operational" }))][i % 3];
    const { verdict, line } = serverVerdictOf(page, off());
    assert.equal(verdict, null, `resume ${i}: no Block while the page says nothing is operational`);
    assert.match(line, /waiting it out as an incident, up to 12 h from Nov 14, 8:47:00 AM UTC/);
    assert.equal(outageBlocks(off(), at.t, null), false);
    // The resumed stage runs longer than a network outage's carry-over before it meets the 5xx again.
    at.t += OUTAGE.stageWaitMs + MIN;
    pause();
    assert.equal(off().server.pauses, i + 1);
    assert.equal(off().since, first);
  }
  assert.ok(at.t < first + OUTAGE.blockMs);
  // Twelve hours from the first pause: due at once, the page not asked, Blocked as an outage.
  at.t = first + OUTAGE.blockMs;
  assert.equal(await outageDue(off(), at.t, noProbe), true);
  assert.equal(asksStatusPage(off(), at.t), false);
  assert.equal(outageBlocks(off(), at.t, null), true);
  const end = outageBlock({ off: off(), now: at.t, own: null, back: true });
  assert.equal(end.reason, `${apiHost} answered HTTP 500 to every try of ${ENDPOINT} from Nov 14, 8:47:00 AM UTC, through 13 pauses over 12 h, past Pendulum's 12 h bound for ${apiHost} failing. Resume to run it again once ${apiHost} answers that request.`);
  assert.equal(end.cause, "outage");
});

test("#389: a stage paused on GitHub's 5xx while GitHub's status page reports its parts operational gets one more try, then Blocks naming the request (cause pendulum); an incident between, or a 5xx on another request, starts the try afresh", () => {
  const first = Date.parse("2026-11-14T08:47:00Z");
  const { loop, at, pause, off } = serverPaused(first);
  const operational = statusOf(summary(parts("operational")));
  const incident = statusOf(summary(parts("partial_outage")));
  // resume grants the one more try; the stage's process starting makes it (tryStarted); then it pauses on the same 5xx.
  const resumed = (verdict) => {
    if (verdict?.once) off().server.tryGranted = true;
    loop.tryStarted(7);
    at.t += OUTAGE.stageWaitMs + MIN;
    pause();
  };
  let r = serverVerdictOf(operational, off());
  assert.deepEqual(r.verdict, { once: true });
  assert.match(r.line, /the 5xx is this request's: one more try/);
  resumed(r.verdict);
  assert.equal(off().server.tried, true, "the try was made");
  off().server.tryGranted = true;
  r = serverVerdictOf(incident, off());
  assert.equal(r.verdict, null);
  assert.equal(off().server.tryGranted, false, "a try granted and not made is withdrawn at each verdict");
  resumed(r.verdict);
  assert.equal(off().server.tried, false, "an incident starts the try afresh");
  r = serverVerdictOf(operational, off());
  assert.deepEqual(r.verdict, { once: true }, "operational again: one more try, not a Block");
  resumed(r.verdict);
  r = serverVerdictOf(operational, off());
  assert.equal(r.verdict.block, "GitHub's status page reported API Requests operational, Issues operational, Pull Requests operational");
  const end = outageBlock({ off: off(), now: at.t, own: r.verdict.block, back: true });
  assert.equal(end.reason, `${apiHost} answered HTTP 500 to every try of ${ENDPOINT} from Nov 14, 8:47:00 AM UTC; GitHub's status page reported API Requests operational, Issues operational, Pull Requests operational, before and after one more try, so the failure is this request's, not a GitHub incident. Resume to run it again once that request is fixed.`);
  assert.equal(end.cause, "pendulum");
  assert.equal(outageBlocks(off(), at.t, r.verdict.block), true);
  // A 5xx on another request starts its try and its first failure afresh.
  pause("GET repos/acme/app/pulls");
  assert.equal(off().server.tried, false);
  assert.equal(off().server.requestSince, at.t);
  // The try is granted only once nothing skipped the resume: when its stage is about to start.
  const resume = source("local.mjs").slice(source("local.mjs").indexOf("  async resume(issue,"));
  assert.ok(resume.indexOf("const next = stageFor(") < resume.indexOf("if (verdict?.once) off.server.tryGranted = true;"));
  // The page as githubStatus reads it.
  assert.match(readFileSync(new URL("../scripts/lib/adapters/github-status.mjs", import.meta.url), "utf8"), /return none\(e instanceof SyntaxError \? "invalid" : causeCode\(e\) \|\| "no answer"\);\n\s+\}\n\s+return statusOf\(body\);/);
  // A stage that ends any other way starts the count again.
  assert.match(source("local.mjs"), /\} else if \(end === "drop"\) \{\n\s+this\.lapsed\?\.delete\(issue\);\n\s+this\.offline\?\.delete\(issue\);/);
});

test("unstart: a failed start goes back to Queued and is held for a doubling backoff; the third in a row Blocks once with its error (setup); one no longer Running is forgotten; an unread claim changes nothing; a start clears it (#167, #305)", () => {
  assert.deepEqual([1, 2, 3, 10].map(startBackoffMs), [START_BACKOFF_MS, 2 * START_BACKOFF_MS, 4 * START_BACKOFF_MS, START_BACKOFF_MAX_MS]);
  assert.deepEqual([1, 2, 3].map((count) => unstartStep({ running: true, count, unknown: false })), ["requeue", "requeue", "block"]);
  assert.equal(unstartStep({ running: false, count: 3, unknown: false }), "forget", "a person moved it: no label changes");
  assert.equal(unstartStep({ running: true, count: 1, unknown: holderUnknown({ startFailed: "lease-read" }) }), "recheck");
  assert.equal(holderUnknown({ startFailed: "lease", othersLease: true }), true);
  assert.equal(holderUnknown({ startFailed: "work" }), false);
  // A system error as Node throws it: its message names the path; GitHub gets its code and call (#305).
  const e = Object.assign(new Error("ENOSPC: no space left on device, mkdir '/srv/accounts/claude-x/hooks'"), { errno: -28, code: "ENOSPC", syscall: "mkdir", path: "/srv/accounts/claude-x/hooks", startFailed: "work" });
  const reason = startBlockReason(3, e, postedError(e));
  assert.match(reason, /^could not start on this machine 3 times in a row \(work, ENOSPC\): ENOSPC from mkdir; the local loop's log names the path\./);
  assert.ok(!reason.includes("/srv/accounts"), "no path of this machine's set-up");
  // Held until its backoff ends; this loop's count only.
  let now = Date.parse("2026-11-13T08:00:00Z");
  const loop = bareLoop({ clock: () => now, startFailures: new Map([[7, { count: 1, retryAt: now + START_BACKOFF_MS, recheck: false }]]) });
  assert.match(loop.startHolds()[7], /its last start here failed \(1 in a row\)/);
  now += START_BACKOFF_MS - 1000;
  assert.ok(loop.startHolds()[7], "still held before the backoff ends");
  now += 2000;
  assert.deepEqual(loop.startHolds(), {}, "free to pick once it ends");
});

test("a missing Node holds work, resumes and reviews until the first tick with a match", async () => {
  const major = Number(process.versions.node.split(".")[0]) + 1;
  const loop = bareLoop({ nodeRange: `${major}.x` });
  const home = mkdtempSync(join(tmpdir(), "node-"));
  const env = { HOME: home, PATH: home };
  symlinkSync(process.execPath, join(home, "node"));
  const held = await loop.machineWait(env);
  assert.ok(held.work);
  assert.equal(held.all, held.work);
  const bin = join(home, ".asdf/installs/nodejs", String(major), "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "node"), `#!/bin/sh\necho v${major}.0.0\n`, { mode: 0o755 });
  assert.deepEqual(await loop.machineWait(env), { work: null, all: null });
});

test("machineFault: the same failed start on two Objectives is the machine's: no start is counted while new starts are held, said once, until the disk probe passes; a cause on one Objective alone is its own (#370)", async () => {
  let now = Date.parse("2026-11-15T08:00:00Z");
  let free = 1024 ** 2;
  const read = [];
  const loop = bareLoop({ clock: () => now, machineProbes: { statfs: (dir) => (read.push(dir), { bavail: free, bsize: 1 }) } });
  const err = (n, code = "ENOSPC") => Object.assign(new Error(`${code}: mkdir '/srv/box/.pendulum/${n}/usage-work'`), { code, errno: -28, syscall: "mkdir", path: `/srv/box/.pendulum/${n}/usage-work`, startFailed: "work" });
  const fault = (n, code) => loop.machineFault(n, startCause(err(n, code)), err(n, code));
  const lines = await logged(async () => {
    assert.equal(fault(7), false, "one Objective alone is no fault of the machine");
    assert.deepEqual(await loop.machineWait(), { work: null, all: null });
    // #8 fails the same way a minute later: the machine's, and every failed start while the hold lasts too.
    now += MIN;
    assert.equal(fault(8), true);
    for (let i = 0; i < 4; i += 1) {
      now += 60 * MIN;
      for (const n of [7, 8]) assert.equal(fault(n), true);
    }
  });
  assert.equal(startCount(1, true), 1, "a machine's failed start charges no Objective");
  const said = lines.filter((l) => /holding every new stage on this machine/.test(l));
  assert.equal(said.length, 1, "said once");
  assert.match(said[0], /#7, #8 failed to start the same way \(setup, ENOSPC\), which is this machine's fault, not theirs; no Objective is charged for it while the hold lasts\. Fix: free disk space on this machine/);
  assert.match(said[0], /New starts resume once the probe passes: 2 GB free on its disk\./);
  // Still full: nothing starts, resumes and reviews included; the disk read is the one the error named, once a minute.
  const held = await loop.machineWait();
  assert.match(held.work, /^this machine's starts fail \(setup, ENOSPC\): 0\.0 GB free on its disk/);
  assert.equal(held.all, held.work);
  assert.ok(read.at(-1).startsWith("/srv/box/.pendulum/"));
  const probed = read.length;
  free = START_DISK_FLOOR;
  assert.ok((await loop.machineWait()).work, "within the minute: the last probe's answer");
  assert.equal(read.length, probed);
  // Another cause on one Objective, during the hold: its own.
  assert.equal(fault(9, "EACCES"), false);
  // The disk freed, a minute on: the hold ends, said once.
  now += MACHINE_PROBE_EVERY_MS;
  const back = await logged(async () => assert.deepEqual(await loop.machineWait(), { work: null, all: null }));
  assert.ok(back.some((l) => /this machine's start fault \(setup, ENOSPC\) is gone \(2 GB free on its disk\): new starts resume/.test(l)));
});

test("serve: a review this loop owes is held from its own dispatch, so a day-old In-review Objective is reviewed, never Blocked as no loop running its review (#167)", () => {
  assert.deepEqual(heldHere({ starts: { 5: "its last start here failed (1 in a row)" }, pending: [{ issue: 7, pr: 9 }], running: [8] }), { 5: "its last start here failed (1 in a row)", 7: "its review runs on this box", 8: "its stage runs on this box" });
});

test("#575: run --wait exits 0 only once its PR merged: a merge follow that ends without a merge exits 1; a pause on its merge path is that pause", () => {
  assert.equal(runExit(mergeEnd(true)), 0);
  assert.equal(runExit(mergeEnd(false)), 1);
  assert.deepEqual(mergeEnd("next"), { exit: "delivered", next: true });
  assert.equal(mergeEnd(true).next, false);
  assert.match(source("local.mjs"), /async followToMerge\(issue, prNumber, lease = null\) \{\n\s+return mergeEnd\(await this\.followMerge\(issue, prNumber, \{ lease \}\)\);/);
  assert.equal(runExit(mergeEnd({ exit: "paused", stage: "review" })), PAUSED_EXIT);
  assert.match(source("local.mjs"), /const merged = await this\.followToMerge\(issue, prNumber, lease\);\n\s+if \(merged\.exit !== "delivered"\) return merged;/);
});

test("#575: run --wait resumes nothing for an Objective stopped while paused (its claim goes, as a stopped stage's does), nor for one whose claim another loop took", () => {
  const issue = (labels) => ({ number: 7, state: "open", labels: labels.map((name) => ({ name })) });
  const running = issue(["pendulum:objective", "pendulum:local", "pendulum:running"]);
  const read = (data, claim) => pausedRead({ data, claim, holder: me, objectiveLabel: "pendulum:objective" });
  assert.equal(read(issue(["pendulum:local", "pendulum:running"]), { holder: me }), "stopped");
  assert.equal(read(issue(["pendulum:local", "pendulum:running"]), { holder: other }), "stopped", "stopped first, whoever holds the claim");
  assert.equal(read(running, { holder: other }), "taken");
  assert.equal(read(running, null), "taken", "no claim at all is no longer this run's");
  assert.equal(read(running, { holder: me }), null);
  assert.equal(read(running, undefined), null, "an unread claim waits on");
  assert.equal(read(null, undefined), null, "an unread issue waits on");
});

test("serve: while the loop's harness's usage limit is spent, no new work or review starts on it (#254)", async () => {
  const holds = accountHolds();
  holds.limit({ harness: "claude", account: "claude", reset: Date.now() + 60 * MIN, now: Date.now() });
  const loop = bareLoop({ harness: "claude", holds, holdOf: (account) => ({ key: account.name, shared: true }) });
  assert.match(loop.limitHold(["pendulum:objective"], 7), /usage limit is spent until /);
  assert.equal(loop.limitHold(["pendulum:objective", "pendulum:harness:codex"], 7), null);
  assert.deepEqual((await oneTick({ room: 2, pending: [P(1, 0), P(2, 2)], picks: [], limited: [1] })).started, ["review 2"]);
  assert.match(source("dispatch.mjs"), /if \(localHold\) for \(const issue of wanted\) \{\n\s+const why = localHold\(issue\);\n\s+if \(why\) held\[issue\.number\] \?\?= why;/);
});

test("resume: a failed read of the issue or its PR keeps the lease and runs nothing; read fine with no stage to run, the lease goes (#167)", () => {
  const resume = source("local.mjs").slice(source("local.mjs").indexOf("  async resume(issue,"));
  assert.match(resume, /try \{\n\s+pr = await findPr\(this\.repo, `pendulum\/\$\{issue\}`, this\.opts\);\n\s+data = await getIssue\(this\.repo, issue, this\.opts\);\n\s+\} catch \(e\) \{\n\s+log\([^\n]*the lease stays and the next tick tries again`\);\n\s+return \{ exit: "skipped" \};/);
  assert.ok(resume.indexOf("data = await getIssue(this.repo, issue, this.opts);") < resume.indexOf("resumeLeaves(decided, pr)"));
});

test("#1109 resume: an Objective it runs no stage of is released naming what comes next, never as nothing left: a review that resumes after its wait is a wait", () => {
  const pr = { number: 51 };
  const next = (decision, p = pr) => resumeLeaves(decision, p).next;
  assert.deepEqual(
    [
      next({ state: "In review", action: "wait", event: "checks", why: "PR #51: pending" }),
      next({ state: "In review", action: "wait", event: "order", why: "PR #51: its merge waits for #40" }),
      next({ state: "In review", action: "merge", why: "PR #51 is reviewed" }),
      next({ state: "In review", action: "update branch", why: "PR #51 is behind its base" }),
      next({ state: "In review", action: "nothing", why: "auto_merge is off: a person merges it" }),
      next({ state: "Done", action: "wait", why: "PR #51 merged" }, null),
    ],
    ["wait", "wait", "merge", "update", "person", "dispatcher"],
  );
});

test("#911 serve: dispatch takes this tick's reads of an Objective no stage of the loop touched since they were read", async () => {
  const { reusableReads } = await import("../scripts/local.mjs");
  const reads = new Map([[1, { comments: [] }], [2, { comments: [] }], [3, { comments: [] }]]);
  assert.deepEqual([...reusableReads(reads, { running: [2, 3] }).keys()], [1]);
});

test("serve: an Objective a stage of this loop runs is not read for a review: nor a draft PR's, nor a fork's", async () => {
  const { reviewable } = await import("../scripts/local.mjs");
  const pr = (n, more = {}) => ({ number: n + 10, draft: false, head: { ref: `pendulum/${n}`, repo: { full_name: "acme/app" } }, ...more });
  const prs = [pr(1), pr(2), pr(3, { draft: true }), pr(4, { head: { ref: "pendulum/4", repo: { full_name: "fork/app" } } }), pr(5)];
  assert.deepEqual(reviewable(prs, "acme/app", new Set([1])).map(({ issue, at }) => [issue, at]), [[2, 1], [5, 4]]);
});

test("#911 serve: a review this tick started after the reads keeps dispatch off them, though it ended before the dispatch", async () => {
  const { reusableReads } = await import("../scripts/local.mjs");
  const reads = new Map([[1, { comments: [] }], [4, { comments: [] }]]);
  assert.deepEqual([...reusableReads(reads, { started: [4], running: [] }).keys()], [1]);
});

test("#1352 serve: one stage per Objective here: a resume whose stage has no record yet and the review its tick lists for the same Objective start one stage; a second start finds the first and does nothing", async (t) => {
  t.after(stopWaiting);
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const started = [];
  let readsEnd;
  const reads = new Promise((r) => (readsEnd = r));
  let resumed;
  const loop = bareLoop({
    pendulum: { version: "0.0.0", root: home },
    machine: { home },
    children: new Set(),
    stopOnSignals() {},
    async refreshSettings() {},
    applyLocalLimits() {},
    async followPin() {
      return false;
    },
    async cleanup() {},
    async recheckStarts() {},
    machineBox: (running) => ({ room: 4 - running, cap: 4, budget: 4, why: null, dir: join(home, "slots") }),
    slotFor: () => ({ assign() {}, release() {} }),
    async machineWait() {
      return {};
    },
    probeGate: () => null,
    async pausedHere() {
      return [6];
    },
    // The resume reads GitHub before its review stage starts: no stage record exists while the tick lists reviews.
    resume(n) {
      resumed = reads.then(() => (started.push(`#${n} resume`), { exit: "delivered" }));
      return resumed;
    },
    async pendingReviews() {
      this.stopping = true;
      return [{ issue: 6, pr: 24, labels: [] }];
    },
    limitHold: () => null,
    startHolds: () => ({}),
    withLease: (n, stage, fn) => fn({ act: async () => {} }),
    async review(n, pr) {
      started.push(`#${n} review of PR #${pr}`);
      return { exit: "delivered" };
    },
  });
  const lines = await logged(() => loop.serve({ once: true }));
  readsEnd();
  await resumed;
  assert.deepEqual(started, ["#6 resume"]);
  // The tick never lists the resumed Objective's review: no review start is tried and turned down beside it.
  assert.deepEqual(lines.filter((l) => l.includes("no review start beside it")), []);
  // Any path's second start on an Objective whose stage runs here (a take-up, a resume, a review, a pick).
  const running = new Map();
  const slots = loop.takeSlots(loop.machineBox(0), running);
  slots.take(2);
  const ran = [];
  slots.start(7, "review", () => (ran.push("take-up"), new Promise(() => {})), 9);
  slots.start(7, "resume", () => (ran.push("resume"), Promise.resolve()));
  assert.deepEqual([ran, running.size, slots.left()], [["take-up"], 1, 3]);
});

const listed = (byNumber) => new Map(Object.entries(byNumber).map(([n, labels]) => [Number(n), { number: Number(n), state: "open", labels: ["pendulum:objective", "pendulum:local", ...labels].map((name) => ({ name })) }]));

/**
 * One tick of a loop on a machine with `room` slots: `pending` reviews, `paused` stages and the listing's `issues`.
 * Without `picks` it stops before its dispatch; with them, its localTake is asked for them once `during(machine, loop)` ran, and `after(machine)` runs behind it. `limited`: those whose account's usage limit is spent.
 * What it starts, in order, and what localTake answered.
 */
async function oneTick({ room, pending = [], paused = [], issues = {}, noRoom = [], ranks = null, picks = null, limited = [], during = () => {}, after = () => {} }) {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const started = [];
  let got = null;
  let held = 0;
  const machine = { room };
  const loop = bareLoop({
    pendulum: { version: "0.0.0", root: home },
    machine: { home },
    children: new Set(),
    noRoom,
    ranks,
    stopOnSignals() {},
    async refreshSettings() {},
    applyLocalLimits() {},
    followPin: async () => false,
    async cleanup() {},
    async recheckStarts() {},
    objectiveLabel: () => "pendulum:objective",
    actionState: async () => null,
    machineBox: () => ({ room: machine.room - held, cap: 12, budget: 12, why: null, dir: join(home, "slots") }),
    slotFor: () => ((held += 1), { assign() {}, release() {} }),
    machineWait: async () => ({}),
    probeGate: () => null,
    async pausedHere() {
      this.listing = { at: Date.now(), issues: listed(issues) };
      return paused;
    },
    async pendingReviews() {
      if (!picks) this.stopping = true;
      return pending.map((r) => ({ labels: [], ...r, pr: r.issue + 10 }));
    },
    limitHold: (labels, n) => (limited.includes(n) ? "its account's usage limit is spent" : null),
    startHolds: () => ({}),
    withLease: (n, stage, fn) => fn({ act: async () => {} }),
    review: async (n) => (started.push(`review ${n}`), { exit: "delivered" }),
    resume: async (n) => (started.push(`resume ${n}`), { exit: "delivered" }),
    runObjective: async (n) => (started.push(`work ${n}`), { exit: "delivered" }),
    dispatchTick: async (inputs, { localTake }) => {
      await during(machine, loop);
      const asked = picks.map((p) => ({ kind: "work", ...p }));
      got = asked.length ? localTake(asked, new Map()).got : 0;
      after(machine);
      return { ready: asked.slice(0, got).filter((p) => !p.refused).map((p) => p.issue), noRoom: asked.slice(got), spentToday: 0 };
    },
  });
  const lines = await logged(() => loop.serve({ once: true }));
  return { started, got, lines };
}

const P = (issue, p, since = null) => ({ issue, labels: [`P${p}`], since });

test("a standing content hold reaches every pick before the first place or lease", async () => {
  const token = "held";
  const { until } = contentHold(githubOrigin(), token).refused(Date.now(), null, Date.now());
  const picked = { ready: [3, 4], skipped: [] };
  const left = await startPicks(picked, { token, ranks: new Map(), sentBack: [3], localTake: assert.fail, mark: assert.fail });
  const hold = commentHold(token);
  assert.equal(picked.contentUntil, until);
  assert.deepEqual([picked.ready, left], [[], []]);
  assert.deepEqual(picked.skipped.map((s) => [s.number, s.code]), [[3, CONTENT], [4, CONTENT]]);
  const held = heldStarts(picked.skipped, { issues: [], statuses: {} });
  assert.deepEqual(heldLines(held), [{ issues: [3, 4], why: hold.reason }]);
});

test("a content refusal during a pick releases its place and ends the attempts", async () => {
  const token = "mid-pick";
  const picked = { ready: [4, 5], skipped: [] };
  let kept;
  const localTake = () => ({ got: 1, release: (n) => (kept = n) });
  const mark = () => {
    contentHold(githubOrigin(), token).refused(Date.now(), null, Date.now());
    return commentHold(token);
  };
  const left = await startPicks(picked, { token, ranks: new Map(), sentBack: [], localTake, mark, refill: assert.fail });
  assert.deepEqual([kept, picked.ready, left], [0, [], []]);
  assert.deepEqual(picked.skipped.map((s) => s.code), [CONTENT, CONTENT]);
});

test("a content hold leaves no turn for a review or a resume needing a new lease", () => {
  const token = "due";
  const loop = bareLoop({ token, limitHold: () => null, machine: { home: tmpdir() } });
  const { until } = contentHold(githubOrigin(), token).refused(Date.now(), null, Date.now());
  const review = { issue: 2, pr: 12, kind: "review", priority: 0 };
  const resume = { issue: 3, kind: "resume", priority: 0 };
  const due = new Map([[2, review], [3, resume]]);
  const slots = { box: () => ({}), look: () => ({ capLeft: 2 }) };
  loop.sayReady([...due.values()], slots);
  assert.equal(loop.urgentSaid.ready, 0);
  const waits = loop.startWaits({ result: {}, slots, due, unstarted: [review] });
  assert.equal(waits.contentUntil, until);
  assert.deepEqual([...waits.held, ...waits.waits].map((w) => w.why), [commentHold(token).reason, commentHold(token).reason]);
  loop.listing = { leases: new Map([[3, { holder: loop.stageOf(3), expires: until }]]) };
  assert.deepEqual(loop.ableStarts([...due.values()]), [resume]);
});

test("a loop spreads its wake past the shared content hold", () => {
  const until = Date.now();
  const wake = tickWakeAt(null, until);
  assert.ok(wake > until && wake <= until + OUTAGE.quotaJitterMs);
});

test("a GitHub failure ends the tick's attempts to refill a place", async () => {
  const picked = { ready: [1, 2], skipped: [] };
  const mark = () => ({ error: { status: 502 } });
  const left = await startPicks(picked, { ranks: new Map(), sentBack: [], localTake: () => ({ got: 1 }), mark, refill: assert.fail });
  assert.deepEqual(left.map((x) => x.issue), [2]);
});

test("a refusal about one issue, or a lease that could not be read, says whether the next pick may start", async () => {
  for (const [result, started] of [[{ error: { status: 404 } }, [2]], [{ error: { status: 422 } }, [2]], [{ unread: true }, []]]) {
    const picked = { ready: [1, 2], skipped: [] };
    const mark = (n) => (n === 1 ? result : { ok: true });
    await startPicks(picked, { ranks: new Map(), sentBack: [], localTake: () => ({ got: 1 }), mark, refill: () => ({}) });
    assert.deepEqual(picked.ready, started);
  }
});

test("a pick another holder owns gives its place to the next pick within both caps", async () => {
  const loop = bareLoop({ machine: { home: tmpdir() }, machineBox: (running) => ({ room: 2 - running, budget: 2, dir: tmpdir() }) });
  const slots = loop.takeSlots(loop.machineBox(0), new Map());
  const issues = [1, 2, 3, 4].map((number) => ({ number }));
  const refill = (failed) => selectReady({ issues, maxConcurrent: 3, held: Object.fromEntries(failed) });
  const picked = refill([]);
  const mark = (n) => n === 2 ? { other: { holder: other, action: "work" } } : { ok: true };
  const localTake = (stages, started) => slots.picks(stages, started, new Map());
  const left = await startPicks(picked, { ranks: startRanks({ issues }), sentBack: [], localTake, mark, refill });
  assert.deepEqual(picked.ready, [1, 3]);
  assert.deepEqual(left.map((x) => x.issue), [4]);
  assert.deepEqual(picked.skipped.filter((s) => s.code === NO_ROOM).map((s) => s.number), [4]);
  slots.spare();
});

test("serve: a slot goes to a P2's review before new P1 work, listed or picked, and to a P0's start before either", async (t) => {
  t.after(stopWaiting);
  const start = async (p) => (await oneTick({ room: 1, pending: [P(1, 2)], issues: { 7: [`P${p}`] }, picks: [{ issue: 7, priority: p }] })).started;
  assert.deepEqual([await start(1), await start(0)], [["review 1"], ["work 7"]]);
  // A Queued P1 the last dispatch found with an open PR keeps its slot from it.
  const begun = { priority: 1, underWay: true };
  assert.deepEqual((await oneTick({ room: 1, pending: [P(1, 2)], issues: { 7: ["P1"] }, ranks: new Map([[7, begun]]), picks: [{ issue: 7, ...begun }] })).started, ["work 7"]);
  // A slot that frees while the dispatch runs is weighed the same way.
  const { got, started } = await oneTick({ room: 0, pending: [P(1, 2)], picks: [{ issue: 7, priority: 1 }], during: (machine) => (machine.room = 1) });
  assert.deepEqual([got, started], [0, ["review 1"]]);
});

test("#1717 serve: a slot goes by priority, then the kind of stage, then since when a review is due", async (t) => {
  t.after(stopWaiting);
  const first = async (given) => (await oneTick({ room: 1, ...given })).started;
  // The newest PR is listed first; a P0's older one still goes before it, and of one priority the longest due.
  assert.deepEqual(await first({ pending: [P(3, 2, iso(3 * MIN)), P(1, 0, iso(MIN))] }), ["review 1"]);
  assert.deepEqual(await first({ pending: [P(3, 1, iso(3 * MIN)), P(2, 1, iso(2 * MIN))] }), ["review 2"]);
  assert.deepEqual(await first({ pending: [{ ...P(1, 0), waits: "its rebase" }, P(2, 2)] }), ["review 2"], "a PR that waits for its rebase takes no start");
  // A paused stage first within its priority only.
  assert.deepEqual(await first({ paused: [5], issues: { 5: ["P1", "pendulum:running"] }, pending: [P(1, 1)] }), ["resume 5"]);
  assert.deepEqual(await first({ paused: [5], issues: { 5: ["P2", "pendulum:running"] }, pending: [P(1, 1)] }), ["review 1"]);
  // A rebase the last dispatch had no room for keeps a slot from the reviews of its priority, never from a higher one's.
  const noRoom = [{ issue: 9, kind: "rebase", priority: 1 }];
  assert.deepEqual([await first({ pending: [P(1, 1), { ...P(9, 1), waits: "its rebase" }], noRoom }), await first({ pending: [P(1, 0)], noRoom })], [[], ["review 1"]]);
});

test("#1717 serve: a slot that frees while the dispatch runs goes to the waiting review, not to new work of lower priority", async (t) => {
  t.after(stopWaiting);
  const during = (machine) => (machine.room = 1);
  const { started, got } = await oneTick({ room: 0, pending: [P(1, 0)], picks: [{ issue: 7, priority: 2 }], during });
  assert.deepEqual([got, started], [0, ["review 1"]]);
  const stop = (machine, loop) => ([machine.room, loop.stopping] = [1, true]);
  assert.deepEqual((await oneTick({ room: 0, pending: [P(1, 0)], picks: [], during: stop })).started, [], "a stop meanwhile starts none");
});

test("#1717 serve: a P0's new work goes before a P2's review, which starts the same tick when that work does not", async (t) => {
  t.after(stopWaiting);
  const given = { room: 1, pending: [P(1, 2)], issues: { 7: ["P0"] } };
  assert.deepEqual((await oneTick({ ...given, picks: [{ issue: 7, priority: 0 }] })).started, ["work 7"]);
  assert.deepEqual((await oneTick({ ...given, picks: [] })).started, ["review 1"], "it was not ready");
  assert.deepEqual((await oneTick({ ...given, picks: [{ issue: 7, priority: 0, refused: true }] })).started, ["review 1"], "its start was refused");
});

test("#1717 serve: a slot kept for a rebase that is not ready goes to a review the same tick, and the tick's line names the PR still waiting", async (t) => {
  t.after(stopWaiting);
  const { started, lines } = await oneTick({ room: 1, pending: [P(1, 2), { ...P(2, 1), waits: "its rebase" }], noRoom: [{ issue: 9, kind: "rebase", priority: 2 }], picks: [] });
  assert.deepEqual(started, ["review 1"]);
  const line = lines.find((l) => l.includes("tick: "));
  assert.deepEqual([line.includes("PR #11"), /PR #12\b[^;]*its rebase/.test(line)], [true, true]);
});

test("#1788 serve: an Objective the dispatch picks is due nothing else that tick, with a slot for its rebase or without", async (t) => {
  t.after(stopWaiting);
  // Its review found no slot; the dispatch then sent its conflicting PR back for the rebase, and slots came free.
  const given = { pending: [P(9, 1)], picks: [{ issue: 9, kind: "rebase", priority: 1 }] };
  const free = (room) => (machine) => (machine.room = room);
  const { started, got } = await oneTick({ ...given, room: 0, during: free(2) });
  assert.deepEqual([got, started], [1, ["work 9"]], "its rebase starts, and no review beside it");
  const late = await oneTick({ ...given, picks: [{ issue: 8, priority: 0 }, ...given.picks], room: 0, during: free(1) });
  assert.deepEqual([late.got, late.started], [1, ["work 8"]]);
  const freed = await oneTick({ ...given, room: 0, after: free(1) });
  assert.deepEqual([freed.got, freed.started], [0, []], "a slot that frees after it keeps the rebase's turn");
});

/** What a dispatch's GitHub reads take of a mocked clock. */
const reads = async (loop, ms = 2_000) => {
  loop.reading = true;
  await tickPause(ms, () => {});
  loop.reading = false;
};

/**
 * Loops (`loops`, each what it overrides) serving side by side for `forS` seconds of a mocked clock, on one machine under
 * `load` (fakeProc's) and at an interval of `everyS`. Each dispatch takes its loop's `readMs` (default 2 s), asks for two
 * starts and takes `afterTakeMs` more if it got a place. Stages last `stageMs` (default forever). With `use`, the machine
 * has measured a budget's worth of stages.
 * Each loop's `ticks` and `starts`, by the second they came, and its `lines`' ticks' own seconds (`took`).
 */
async function served(t, loops, { forS, load = {}, everyS = 300, stages = 24, stageMs, use }) {
  t.after(stopWaiting);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const t0 = Date.now();
  const at = () => (Date.now() - t0) / 1000;
  const home = mkdtempSync(join(tmpdir(), "home-"));
  mkdirSync(join(home, ".cache", "pendulum"), { recursive: true });
  writeFileSync(join(home, ".cache", "pendulum", "machine.json"), JSON.stringify({ stages, pressure: { stage_gb: 2 } }));
  const proc = fakeProc(mkdtempSync(join(tmpdir(), "proc-")), load);
  writeFileSync(join(proc, "stat"), "cpu  100 0 0 900 0 0 0 0 0 0\n");
  if (use) for (let i = 0; i < stages; i++) addUse(home, use);
  const out = loops.map(() => ({ ticks: [], starts: [] }));
  const all = loops.map((more, i) => {
    let next = 1;
    const loop = bareLoop({
      pendulum: { version: "0.0.0", root: home },
      machine: { home, proc },
      children: new Set(),
      stopOnSignals() {},
      async refreshSettings() {
        // Advance the idle counter for the thread estimate.
        if (use) writeFileSync(join(proc, "stat"), `cpu  100 0 0 ${900 + at()} 0 0 0 0 0 0\n`);
      },
      applyLocalLimits() {},
      followPin: async () => false,
      async cleanup() {},
      async recheckStarts() {},
      objectiveLabel: () => "pendulum:objective",
      actionState: async () => null,
      machineWait: async () => ({}),
      probeGate: () => null,
      pausedHere: async () => [],
      pendingReviews: async () => [],
      startHolds: () => ({}),
      runObjective() {
        out[i].starts.push(at());
        return stageMs ? tickPause(stageMs, () => {}).then(() => ({ exit: "delivered" })) : new Promise(() => {});
      },
      async dispatchTick(inputs, { localTake }) {
        out[i].ticks.push(at());
        await reads(this, more.readMs);
        const picks = [next++, next++].map((issue) => ({ issue, kind: "work", priority: 2 }));
        const { got } = localTake(picks, new Map());
        if (got && more.afterTakeMs) await reads(this, more.afterTakeMs);
        return { ready: picks.slice(0, got).map((p) => p.issue), noRoom: picks.slice(got), spentToday: 0 };
      },
      ...more,
    });
    return loop;
  });
  const lines = await logged(async () => {
    const ends = all.map((loop) => loop.serve({ intervalMs: everyS * 1000 }));
    // A second passes once every loop pauses or waits for its dispatch.
    const settle = async () => {
      do await new Promise(setImmediate);
      while (all.some((loop) => !loop.wake && !loop.reading));
    };
    for (let s = 0; s < forS; s += 1) {
      await settle();
      t.mock.timers.tick(1_000);
    }
    await settle();
    for (const loop of all) loop.stopping = true;
    t.mock.timers.tick(300_000);
    void Promise.allSettled(ends);
  });
  return { loops: out, lines, took: lines.flatMap((l) => /tick: .* (\d+) s\s*$/.exec(l)?.[1] ?? []).map(Number) };
}

test("#1927 serve offers a quiet tick's free room to the refresh", async (t) => {
  const offers = [];
  await served(t, [{
    dispatchTick: async () => ({ ready: [] }),
    refreshCache: (look, waiting) => offers.push([look().room > 0, waiting]),
  }], { forS: 0 });
  assert.deepEqual(offers, [[true, 0]]);
});

test("serve: a start only the CPU's pace holds comes when a reading next admits one, and two loops waiting for it tick once for it; the tick's line says how long it took", async (t) => {
  const { loops: [a, b], took } = await served(t, [{ repoFull: "o/a" }, { repoFull: "o/b" }], { forS: 240 });
  assert.deepEqual([a.starts, b.starts], [[2, 126], [64, 188]]);
  assert.deepEqual([a.ticks, b.ticks], [[0, 62, 124, 186], [0, 62, 124, 186]]);
  assert.deepEqual(took, Array(8).fill(2));
});

test("#1947: a pick reserves memory throughout a long dispatch and for a whole reading after launch", async (t) => {
  // Three limits fit. The other loop looks both before and after the first loop launches its pick.
  const slow = { repoFull: "o/a", wf: { PENDULUM_LOCAL_MAX_CONCURRENT: "1" }, readMs: 1000, afterTakeMs: 1.5 * MIN };
  const { loops: [a, b] } = await served(t, [slow, { repoFull: "o/b" }], {
    forS: 120, everyS: 10, load: { availGb: 10 }, use: tally(null, { threads: 0.1 }),
  });
  assert.deepEqual([a.starts.length, b.starts.length], [1, 2]);
});

test("#1917: a waiting start keeps its turn through a slower tick", async (t) => {
  let waiting;
  const loop = {
    async dispatchTick() {
      await reads(this, this.noRoom ? 2_000 : 1_000);
      if (this.noRoom) waiting = urgentElsewhere({ dir: this.machinePlaces().dir, repo: "o/peer" }).map((x) => x.issue);
      return { noRoom: [{ issue: 5, kind: "work", priority: 0 }] };
    },
  };
  await served(t, [loop], { everyS: 2, forS: 5 });
  assert.deepEqual(waiting, [5]);
});

test("serve: quick and slow loops share starts both when memory fills and when the CPU paces them", async (t) => {
  const work = Array.from({ length: 5 }, (_, i) => ({ repoFull: `o/loop${i}`, readMs: i === 0 ? 90_000 : 1_000 }));
  const simulate = async (use) => {
    // A stage's end wakes its own loop first. All five always have another stage ready.
    const { loops } = await served(t, work, { forS: 45 * 60, everyS: 30, stageMs: 2 * MIN, load: { availGb: 6 }, use });
    t.mock.timers.reset();
    return loops.map((loop) => loop.starts.length);
  };
  const fair = (machine, starts) => {
    const average = starts.reduce((a, b) => a + b) / starts.length;
    assert.ok(average > 0 && Math.min(...starts) >= average / 2, `${machine} starts per loop: ${starts}`);
  };
  // Two GB above the floor fit exactly one stage with or without thread history.
  fair("Memory-limited", await simulate(tally(null, { threads: 1 })));
  fair("CPU-paced", await simulate(null));
});

/**
 * The second loop's own on a machine it shares: P0s #5 and #6 from its first tick, each until it starts (`begun`, when
 * each did). With `limited`, GitHub's rate limit is spent for hours from its second tick on.
 */
const withP0s = (begun, limited = false) => {
  let tick = 0;
  return {
    repoFull: "o/p0",
    runObjective: (n) => ((begun[n] = Date.now()), new Promise(() => {})),
    async dispatchTick(inputs, { localTake }) {
      tick += 1;
      // Later than the other loop's, which has looked for a place by then.
      await reads(this);
      await reads(this);
      if (limited && tick > 1) {
        this.reading = true;
        await networkBack(githubOrigin(), RATE_LIMIT_SPENT, { resetAt: Date.now() + 600 * MIN, key: "core" });
      }
      const picks = [5, 6].filter((n) => !begun[n]).map((issue) => ({ issue, kind: "work", priority: 0 }));
      const got = picks.length ? localTake(picks).got : 0;
      return { ready: picks.slice(0, got).map((p) => p.issue), noRoom: picks.slice(got), spentToday: 0 };
    },
  };
};

test("#1825 serve: the start the machine's pace next admits goes to the loop with a P0 waiting, though another looks first", async (t) => {
  const begun = {};
  const { loops: [first] } = await served(t, [{}, withP0s(begun)], { forS: 200, everyS: 30 });
  assert.equal((begun[6] - begun[5]) / 1000, 64);
  // Each P0 takes a reading, including the first stage of its loop.
  assert.deepEqual(first.starts, [2, 192]);
});

test("#1825 serve: loops that hold no stage between their own do not start one past a waiting P0, by the pace or a full budget; on a saturated machine each still does", async (t) => {
  // The P0's loop keeps one stage running; each of `n` others runs stages of 160 s, more always queued, and they end by turns.
  const stageSeconds = 160;
  const run = async (n, given) => {
    const begun = {};
    const starts = [];
    const other = (i) => {
      let ms = (stageSeconds * 1000 * (i + 1)) / n;
      const stage = () => {
        starts.push(Date.now());
        const ends = tickPause(ms, () => {}).then(() => ({ exit: "delivered" }));
        ms = stageSeconds * 1000;
        return ends;
      };
      return { repoFull: `o/other${i}`, wf: { PENDULUM_LOCAL_MAX_CONCURRENT: "1" }, runObjective: stage };
    };
    await served(t, [...Array.from({ length: n }, (_, i) => other(i)), withP0s(begun)], { forS: 600, everyS: 30, ...given });
    t.mock.timers.reset();
    const since = (at) => (at - starts[0]) / 1000;
    return { p0: begun[6] && since(begun[6]), starts: starts.map(since) };
  };
  // The pace admits both P0s within a stage's duration. With only two slots the second waits for the first slot to free.
  const paced = await run(4, { stages: 24 });
  const full = await run(1, { stages: 2 });
  assert.ok(paced.p0 < stageSeconds && full.p0 >= stageSeconds);
  assert.deepEqual(paced.starts.filter((s) => s < paced.p0), [0]);
  assert.deepEqual(full.starts.filter((s) => s < full.p0), [0]);
  assert.deepEqual(await run(1, { load: { mem: 40 } }), { p0: undefined, starts: [0, 162, 324, 486] });
});

test("#1825 serve: a loop that waits for GitHub's rate limit keeps no place for its P0", async (t) => {
  const begun = {};
  const { loops: [first] } = await served(t, [{}, withP0s(begun, true)], { forS: 100, everyS: 30 });
  assert.deepEqual([first.starts, begun[6]], [[2, 64], undefined]);
});

test("#1884 serve takes up stages during its first fetch and starts work, resumes and reviews as soon as that fetch fails", async (t) => {
  const ref = "v1.4.14";
  const version = "1.4.13";
  const cause = "ENETDOWN";
  const git = Promise.withResolvers();
  const starts = {};
  const picks = [];
  function stage(issue) {
    starts[issue] = this.repin.state;
    return new Promise(() => {});
  }
  const loop = {
    pendulum: { version, release: true, root: "/f" }, pins: [ref], settingsBranch: "main",
    followPin: Local.prototype.followPin,
    releaseOpts: { git: () => git.promise },
    machineBox: () => ({ room: 4, cap: 4, budget: 4 }),
    slotFor: () => ({ assign() {}, release() {} }),
    leftHere: (running) => running.has(7) ? [] : [{ issue: 7, rec: { stage: "work" } }],
    takeUp({ issue }) { return stage.call(this, issue); },
    pausedHere: async () => [8],
    pendingReviews: async () => [{ ...P(9, 1), pr: 19 }],
    limitHold: () => null,
    withLease: (n, kind, fn) => fn(),
    resume: stage, review: stage, runObjective: stage,
    async dispatchTick(inputs, { localTake }) {
      const { got, why } = localTake([{ issue: 10, kind: "work", priority: 2 }]);
      picks.push(got);
      git.resolve({ code: 1, stderr: cause });
      return got ? { ready: [10] } : { ready: [], held: [{ number: 10, reason: why }] };
    },
  };
  const { lines } = await served(t, [loop], { forS: 0 });
  assert.deepEqual(picks, [0, 1]);
  assert.deepEqual(starts, { 7: "fetching", 8: "failed", 9: "failed", 10: "failed" });
  const tick = lines.find((l) => l.includes("tick: "));
  assert.deepEqual([tick.split(ref).length - 1, tick.split(`v${version}`).length - 1], [1, 1]);
  assert.equal(lines.filter((l) => l.includes(cause) && l.includes(`v${version}`)).length, 1);
});

async function pausedPastClaim(t, hold) {
  const issue = listed({ 8: ["pendulum:running"] }).get(8);
  const lease = { route: "local", action: "work", live: false, renewed: Date.now() - LEASE_PAUSE_MS - 1 };
  const resumed = [];
  let decision;
  await served(t, [{
    ...hold,
    pausedHere: async () => [8],
    resume: async (n) => resumed.push(n),
    async dispatchTick(inputs, { localHeld }) {
      decision = reconcile(factsOf({ issue, lease, comments: [], now: Date.now(), maxParts: inputs.maxParts, localHeld: localHeld[8] }));
      return { ready: [] };
    },
  }], { forS: 0 });
  return [resumed, decision.state, decision.action];
}

test("#1884 during the startup fetch a stage paused past the claim pause waits here without resuming or being Blocked", async (t) => {
  const hold = {
    pendulum: { version: "1.4.13", release: true, root: "/f" }, pins: ["v1.4.14"], settingsBranch: "main", settingsRead: {},
    followPin: Local.prototype.followPin,
    releaseOpts: { git: () => new Promise(() => {}) },
  };
  assert.deepEqual(await pausedPastClaim(t, hold), [[], "Running", "wait"]);
});

test("a machine hold keeps a paused lease past the claim pause without resuming it", async (t) => {
  const hold = { machineWait: async () => ({ work: "node", all: "node" }) };
  assert.deepEqual(await pausedPastClaim(t, hold), [[], "Running", "wait"]);
});

test("serve: a review only the CPU's pace holds starts when a reading next admits one", async (t) => {
  const reviewed = [];
  const loop = {
    pendingReviews: async () => [1, 2, 3].filter((n) => !reviewed.some((r) => r.n === n)).map((n) => ({ ...P(n, 1), pr: n + 10 })),
    limitHold: () => null,
    withLease: (n, stage, fn) => fn({ act: async () => {} }),
    review: (n) => (reviewed.push({ n, at: Date.now() }), new Promise(() => {})),
    async dispatchTick() {
      await reads(this);
      return { spentToday: 0, ready: [], noRoom: [] };
    },
  };
  await served(t, [loop], { forS: 130 });
  assert.deepEqual(reviewed.map((r) => (r.at - reviewed[0].at) / 1000), [0, 60, 120]);
});

test("serve: starts the machine's memory holds wait the interval", async (t) => {
  const { loops: [a] } = await served(t, [{}], { forS: 400, load: { mem: 40 } });
  assert.deepEqual([a.ticks, a.starts], [[0, 302], [2]]);
});

test("serve: a stage that ends while a tick runs starts the next tick right after it; a resume that ends in the tick that started it does not", async (t) => {
  let end;
  const none = { spentToday: 0, ready: [], noRoom: [] };
  const seen = { ticks: [], resumed: 0 };
  const loop = {
    pausedHere: async () => [5],
    resume: async () => ((seen.resumed += 1), { exit: "skipped" }),
    runObjective: () => new Promise((r) => (end = r)),
    async dispatchTick() {
      seen.ticks.push(Date.now());
      await reads(this);
      if (seen.ticks.length === 1) return { ...none, ready: [7] };
      if (seen.ticks.length === 2) end({ exit: "delivered" });
      return none;
    },
  };
  await served(t, [loop], { forS: 700 });
  assert.deepEqual([seen.ticks.map((x) => (x - seen.ticks[0]) / 1000), seen.resumed], [[0, 302, 304, 606], 4]);
});

test("#1755 serve: while nothing it read has changed, its rounds make no whole tick until the settings interval; a change makes one at the next round", async (t) => {
  let etag = "e1";
  const lists = ["issues?labels=pendulum%3Aobjective&state=open", "pulls?state=open"].map((x) => `https://api.github.com/repos/o/r/${x}`);
  const ticks = [];
  const loop = {
    async dispatchTick() {
      ticks.push(Date.now());
      if (ticks.length === 1) setTimeout(() => (etag = "e2"), 80_000);
      for (const url of lists) noteAnswer({ url, status: 200, headers: new Headers({ etag }) });
      await reads(this);
      return { spentToday: 0, ready: [], noRoom: [] };
    },
    askAgain: async () => ({ etag, text: "[]" }),
  };
  await served(t, [loop], { forS: 300, everyS: 30 });
  assert.deepEqual(ticks.map((x) => (x - ticks[0]) / 1000), [0, 92, 274]);
});

test("#1755 serve: a stage that ends while a whole tick runs has the next one look at what it left", async (t) => {
  let end;
  const lists = ["issues?labels=pendulum%3Aobjective&state=open", "pulls?state=open"].map((x) => `https://api.github.com/repos/o/r/${x}`);
  const ticks = [];
  const loop = {
    runObjective: () => new Promise((r) => (end = r)),
    async dispatchTick() {
      ticks.push(Date.now());
      for (const url of lists) noteAnswer({ url, status: 200, headers: new Headers({ etag: "e1" }) });
      if (ticks.length === 2) end({ exit: "died" });
      await reads(this);
      return { spentToday: 0, ready: ticks.length === 1 ? [7] : [], noRoom: [] };
    },
    askAgain: async () => ({ etag: "e1", text: "[]" }),
  };
  await served(t, [loop], { forS: 250, everyS: 30 });
  assert.deepEqual(ticks.map((x) => (x - ticks[0]) / 1000), [0, 182, 184]);
});

const ranked = (byNumber) => Object.entries(byNumber).map(([number, p]) => ({ number: Number(number), labels: [`P${p}`] }));

test("#1628 dispatch: a rebase others wait for starts first", () => {
  const ranks = startRanks({ issues: ranked({ 2: 1, 4: 1, 7: 1, 9: 1 }), waits: { 7: 9 } });
  assert.deepEqual(startOrder({ sentBack: [4, 9], ready: [2, 4], ranks }).map((s) => s.issue), [9, 4, 2]);
});

test("#1704 dispatch: a ready P0 starts before a P1's rebase, and a rebase before new work of any other priority", () => {
  const issues = ranked({ 1: 0, 2: 1, 3: 2, 4: 1, 5: 2, 6: 0 });
  const order = (waits) => startOrder({ sentBack: [5, 4], ready: [1, 2, 3], ranks: startRanks({ issues, waits }) }).map((s) => s.issue);
  assert.deepEqual(order({}), [1, 4, 5, 2, 3]);
  assert.deepEqual(order({ 6: 5 }), [5, 1, 4, 2, 3], "a P0 held this tick lends its priority to the rebase it waits for");
});

test("dispatch: a project's compare starts before other new work of its priority, and takes the priority of a sub-issue it holds", () => {
  const order = (p) => {
    const issues = ranked({ 1: 0, 2: 1, 3: 1, 8: 2, 9: p });
    const parent = Object.assign(issues.find((i) => i.number === 9), { compares: true });
    issues.find((i) => i.number === 3).comparing = parent;
    return startOrder({ sentBack: [8], ready: [1, 2, 9], ranks: startRanks({ issues }) }).map((s) => s.issue);
  };
  assert.deepEqual([order(1), order(2)], [[1, 8, 9, 2], [1, 8, 9, 2]]);
});

test("#1685 dispatch: every Queued Objective a tick could start and did not is held with its reason, one a full machine cut included; one with an open blocker is not", () => {
  const picked = { ready: [4, 1, 2], skipped: [{ number: 3, reason: "backoff" }, { number: 5, reason: "blocked by #1" }, { number: 6, reason: "In review" }], reason: "" };
  roomHold(picked, 1, "full");
  const statuses = { 1: "Queued", 2: "Queued", 3: "Queued", 4: "Queued", 5: "Queued", 6: "In review" };
  const issues = [1, 2, 3, 4, 5, 6].map((number) => ({ number, blockedBy: number === 5 ? [{ number: 1, state: "open" }] : [] }));
  const held = heldStarts(picked.skipped, { issues, statuses });
  assert.deepEqual(held, [{ number: 3, reason: "backoff" }, { number: 1, reason: "full" }, { number: 2, reason: "full" }]);
  assert.deepEqual(heldLines(held), [{ why: "backoff", issues: [3] }, { why: "full", issues: [1, 2] }]);
  // The CPU's pace is what cut them, not the budget's count above it.
  assert.equal(startsHeld({ limit: "pace", why: "budget has room", force: false }), "pace");
});

test("#1628 serve: a PR owed its review that conflicts with its base is no review due; one that merges cleanly, or that GitHub has not judged yet, is", () => {
  // As GitHub's list gives it: no mergeable_state.
  const pr = { number: 5, state: "open", draft: false, head: { sha: "a".repeat(40) }, labels: [{ name: "pendulum:review-trigger" }] };
  const issue = { number: 7, state: "open", labels: [{ name: "pendulum:objective" }, { name: "pendulum:in-review" }] };
  const facts = { ...factsOf({ issue, comments: [], pr, now: Date.now(), maxParts: 6 }), exits: [{ kind: "delivered", stage: "work", at: iso(Date.now() - MIN), pr: 5 }] };
  assert.equal(reviewAsked(facts)?.action, "start review");
  const now = (mergeable_state) => reviewAsked(facts, { ...pr, mergeable_state })?.action ?? null;
  assert.deepEqual(["dirty", "clean", "behind", "unknown"].map(now), [null, "start review", "start review", "start review"]);
});

test("#1628 dispatch: the live jobs hold back a conflicting PR's rebase only where an Action's job may review it", () => {
  const of = (label, mergeable_state) => jobMayReview({ issue: { labels: [{ name: label }] }, pr: { mergeable_state }, reviewing: true });
  assert.deepEqual([of("pendulum:in-review", "dirty"), of("pendulum:local", "dirty"), of("pendulum:in-review", "clean")], [true, false, false]);
});
