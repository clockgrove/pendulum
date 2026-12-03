import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Local, MACHINE_PROBE_EVERY_MS, PAUSED_EXIT, START_BACKOFF_MAX_MS, START_BACKOFF_MS, START_DISK_FLOOR, asksStatusPage, claimAside, claimEnd, claimHere, claimResumable, heldHere, holderId, holderUnknown, lapseJudged, lapseReason, lapseResumes, machineIdentity, mergeEnd, outageBlock, outageBlocks, outageDue, pausedRead, releaseStops, runExit, serverVerdictOf, startBackoffMs, startBlockReason, startCause, startCount, unstartStep } from "../scripts/local.mjs";
import { stopHold } from "../scripts/lib/local.mjs";
import { stopStep } from "../scripts/dispatch.mjs";
import { statusOf } from "../scripts/lib/adapters/github-status.mjs";
import { OUTAGE, githubOrigin, serverWait } from "../scripts/lib/network.mjs";
import { postedError } from "../scripts/lib/inputs.mjs";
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
  assert.match(source("dispatch.mjs"), /if \(step === "release"\) released\.push\(n\);\n\s+else if \(step === "read"\) \{\n\s+const fresh = await getIssue\(repo, n, opts\)\.catch\(\(\) => null\);\n\s+if \(fresh && stateOf\(fresh, statuses\[n\] \?\? null\) === "Queued"\) \{\n\s+released\.push\(n\);\n[^\n]*\n\s+\} else held\[n\] \?\?= reason;/);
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

test("withClaim: a stage that ends with no exit record keeps its claim and is resumed once; a second such end Blocks it with its exit and log (cause pendulum); an exit record drops the claim (#167)", () => {
  const died = { code: 137, signal: null, exit: null, usd: null, stage: "work", log: "/x/.pendulum/7/usage/stage.log" };
  assert.equal(claimEnd({ result: died }), "lapse");
  assert.equal(claimEnd({ failure: new Error("threw") }), "lapse");
  assert.equal(claimEnd({ result: { exit: "delivered" } }), "drop");
  assert.equal(claimEnd({ result: { exit: null } }), "drop", "a merge followed and not merged yet is no stage's end");
  assert.equal(claimEnd({ result: { exit: "paused", stage: "work" } }), "paused", "a pause is no lapse");
  assert.equal(claimEnd({ stopping: true, result: died }), "kept", "stopping serve pauses its work");
  assert.equal(claimEnd({ failure: { startFailed: "claim" } }), "kept", "a failed start is unstart's");
  assert.equal(claimEnd({ lost: other, result: died }), "ceded");
  assert.equal(claimEnd({ lost: other, stopping: true, result: died }), "ceded", "a claim another loop took is that loop's, stopping or not");
  assert.equal(claimEnd({ failure: new Error("threw after"), result: { exit: "delivered" } }), "drop", "an exit record drops it");
  // With no verdict: resumed once, and the second in a row Blocks.
  assert.equal(lapseResumes({ verdict: null, count: 1, max: 3 }), true);
  assert.equal(lapseResumes({ verdict: null, count: 2, max: 3 }), false);
  assert.equal(lapseReason({ stage: "work", result: died, count: 2, judged: "" }), "the work stage ended with no exit record (exit code 137) twice in a row on this machine; its log on this machine: /x/.pendulum/7/usage/stage.log");
  const local = source("local.mjs");
  assert.match(local, /await this\.block\(issue, stage, lapseReason\(\{ stage, result, failure, count, judged \}\), \{ cause: "pendulum", /);
  assert.match(local, /if \(lapseResumes\(\{ verdict, count, max: this\.bounded\("PENDULUM_LOCAL_LAPSE_MAX"\) \}\)\) \{\n\s+lapsed\.set\(issue, \{ count, facts \}\);/);
  // Each end as claimEnd names it: the claim ceded, paused, lapsed or dropped.
  assert.match(local, /const end = claimEnd\(\{ lost, stopping: !!this\.stopping, failure, result \}\);\n[^\n]*\n\s+if \(end === "ceded"\) \{\n\s+\(this\.ceded \?\?= new Set\(\)\)\.add\(issue\);\n\s+this\.lapsed\?\.delete\(issue\);\n\s+this\.offline\?\.delete\(issue\);\n\s+\}/);
  assert.match(local, /else if \(end === "paused"\) await this\.outagePaused\(issue, result\);/);
  assert.match(local, /else if \(end === "lapse"\) \{\n\s+this\.offline\?\.delete\(issue\);\n\s+await this\.lapse\(issue, result, failure\);\n\s+\} else if \(end === "drop"\) \{\n\s+this\.lapsed\?\.delete\(issue\);\n\s+this\.offline\?\.delete\(issue\);\n\s+await dropClaim\(/);
  // Its one resume is at once (its own claim, still fresh), not while it runs here; once Blocked nothing is left to resume.
  assert.equal(claimResumable({ holder: me, fresh: true }, { holder: me, lapsed: true }), true);
  assert.equal(claimResumable({ holder: me, fresh: true }, { holder: me, lapsed: false }), false);
  assert.match(local, /if \(running\.has\(issue\.number\) \|\| out\.includes\(issue\.number\)\) continue;/);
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

test("resume: a pause on this machine's network Blocks with cause outage past the 12 h bound, naming the host and since when; a usage limit's pause never does, a weekly reset past the bound included (#228, #254)", () => {
  const since = Date.parse("2026-11-14T08:47:00Z");
  const off = { since, stage: "work", origin: "https://api.anthropic.test", host: "api.anthropic.test", code: "EAI_AGAIN" };
  assert.equal(outageBlocks(off, since + OUTAGE.blockMs - 1, null), false);
  assert.equal(outageBlocks(off, since + OUTAGE.blockMs, null), true);
  assert.equal(asksStatusPage(off, since), false, "only GitHub's own 5xx asks its status page");
  assert.equal(asksStatusPage({ ...off, code: "HTTP 500", server: { at: since, pauses: 1 } }, since), false, "a provider's 5xx is not GitHub's page's to judge");
  const resume = source("local.mjs").slice(source("local.mjs").indexOf("  async resume(issue,"));
  assert.match(resume, /const verdict = asksStatusPage\(off, now\) \? await this\.serverVerdict\(issue, off\) : null;\n\s+const own = verdict\?\.block \?\? null;/);
  assert.match(resume, /if \(outageBlocks\(off, now, own\)\) \{/);
  const back = outageBlock({ off, now: since + OUTAGE.blockMs, own: null, back: true });
  assert.match(back.reason, /^this machine could not reach api\.anthropic\.test \(EAI_AGAIN\) from Nov 14, 8:47 AM UTC for 12 h, past Pendulum's 12 h bound for an outage\. The network is back: resume through Draft/);
  assert.equal(back.cause, "outage");
  assert.match(outageBlock({ off, now: since + OUTAGE.blockMs, own: null, back: false }).reason, /api\.anthropic\.test is still unreachable from this machine: resume through Draft once it answers/);
  // Blocked, then its claim goes and its pause is over.
  const local = source("local.mjs");
  assert.match(local, /await this\.block\(issue, off\.stage \|\| "work", reason, \{ cause \}\);\n\s+await dropClaim\(this\.repo, issue, this\.holder, this\.opts\);\n\s+this\.offline\.delete\(issue\);/);
  // A usage limit's pause keeps its claim with no lapse, and waits for its reset however far.
  assert.equal(claimEnd({ result: { exit: "paused", stage: "review", usageLimit: { harness: "claude" } } }), "paused");
  const limit = { harness: "claude", reset: since + OUTAGE.blockMs + MIN, since, hold: { key: "claude", shared: true } };
  assert.equal(outageBlocks(limit, since + OUTAGE.blockMs + MIN, null), false);
  assert.equal(outageBlocks({ pinWait: true, since }, since + OUTAGE.blockMs, null), false, "nor one waiting on its account labels");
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
  assert.deepEqual(statusOf(summary({ "API Requests": "operational" })), { state: null, components: [{ name: "API Requests", status: "operational" }], incidents: [], maintenances: [], error: "missing Issues" });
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
    assert.match(line, /waiting it out as an incident, up to 12 h from Nov 14, 8:47 AM UTC/);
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
  assert.equal(end.reason, `${apiHost} answered HTTP 500 to every try of ${ENDPOINT} from Nov 14, 8:47 AM UTC, through 13 pauses over 12 h, past Pendulum's 12 h bound for ${apiHost} failing. Resume through Draft to run it again once ${apiHost} answers that request.`);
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
  assert.equal(end.reason, `${apiHost} answered HTTP 500 to every try of ${ENDPOINT} from Nov 14, 8:47 AM UTC; GitHub's status page reported API Requests operational, Issues operational, Pull Requests operational, before and after one more try, so the failure is this request's, not a GitHub incident. Resume through Draft to run it again once that request is fixed.`);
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

test("withClaim: a read-back or a Running stint that cannot be read keeps the claim, which this loop resumes once stale and not while it runs here (#167)", () => {
  assert.deepEqual(claimAside({ mine: undefined, holder: me, picked: "s", after: "s" }), { stay: true });
  assert.deepEqual(claimAside({ mine: { holder: me }, holder: me, picked: "s", after: undefined }), { stay: true });
  assert.equal(claimResumable({ holder: me, fresh: false }, { holder: me, lapsed: false }), true, "a stale claim of this loop's own");
  assert.equal(claimResumable({ holder: other, fresh: true }, { holder: me, lapsed: false }), false);
  assert.equal(claimHere({ holder: other, fresh: false }, { holder: me, ceded: false }), false, "another machine's is never this one's to resume");
  // Another live loop of this machine (this test's parent process stands in for it): never at once, lapse or not.
  assert.equal(claimResumable({ holder: holderId(machineIdentity(), process.ppid), fresh: true }, { holder: me, lapsed: true }), false);
  const here = source("local.mjs").slice(source("local.mjs").indexOf("  async pausedHere("));
  assert.match(here, /if \(!claimHere\(c, \{ holder: this\.holder, ceded: !!this\.ceded\?\.has\(issue\.number\) \}\)\) continue;/);
  assert.match(here, /if \(claimResumable\(c, \{ holder: this\.holder, lapsed: !!this\.lapsed\?\.has\(issue\.number\) \}\)\) out\.push\(issue\.number\);/);
  assert.match(source("local.mjs"), /const verdict = claimAside\(\{ mine, holder: this\.holder, picked, after \}\);\n\s+if \(verdict\?\.stay\) \{\n[^\n]*\n[^\n]*\n\s+return \{ exit: "skipped" \};\n\s+\}\n\s+if \(verdict\) \{/);
  // A claim that cannot be read is a failed start whose holder is unknown: nothing about the Objective changes.
  assert.match(source("local.mjs"), /held = await this\.readClaim\(issue\);\n\s+\} catch \(e\) \{\n[^\n]*\n\s+throw Object\.assign\(e, \{ startFailed: "claim-read" \}\);/);
});

test("unstart: a failed start goes back to Queued and is held for a doubling backoff; the third in a row Blocks once with its error (setup); one no longer Running is forgotten; an unread claim changes nothing; a start clears it (#167, #305)", () => {
  assert.deepEqual([1, 2, 3, 10].map(startBackoffMs), [START_BACKOFF_MS, 2 * START_BACKOFF_MS, 4 * START_BACKOFF_MS, START_BACKOFF_MAX_MS]);
  assert.deepEqual([1, 2, 3].map((count) => unstartStep({ running: true, count, unknown: false })), ["requeue", "requeue", "block"]);
  assert.equal(unstartStep({ running: false, count: 3, unknown: false }), "forget", "a person moved it: no label changes");
  assert.equal(unstartStep({ running: true, count: 1, unknown: holderUnknown({ startFailed: "claim-read" }) }), "recheck");
  assert.equal(holderUnknown({ startFailed: "claim", othersClaim: true }), true);
  assert.equal(holderUnknown({ startFailed: "work" }), false);
  // A system error as Node throws it: its message names the path; GitHub gets its code and call (#305).
  const e = Object.assign(new Error("ENOSPC: no space left on device, mkdir '/srv/accounts/claude-x/hooks'"), { errno: -28, code: "ENOSPC", syscall: "mkdir", path: "/srv/accounts/claude-x/hooks", startFailed: "work" });
  const reason = startBlockReason(3, e, postedError(e));
  assert.match(reason, /^could not start on this machine 3 times in a row \(work, ENOSPC\): ENOSPC from mkdir; the local loop's log names the path\./);
  assert.ok(!reason.includes("/srv/accounts"), "no path of this machine's set-up");
  const local = source("local.mjs");
  assert.match(local, /await this\.block\(issue, "work", startBlockReason\(count, e, error\)\);\n\s+failures\.delete\(issue\);\n\s+if \(!unknown\) await dropClaim/);
  assert.match(local, /async block\(issue, name, reason, \{ key = null, cause = "setup", /);
  assert.match(local, /if \(step === "forget"\) \{\n[^\n]*\n\s+failures\.delete\(issue\);\n\s+\} else if \(step === "block"\) \{/);
  assert.match(local, /\} else if \(step === "recheck"\) log\(`[^`]*`\);\n\s+else \{\n\s+await this\.requeue\(issue\);/);
  // Held until its backoff ends; this loop's count only.
  let now = Date.parse("2026-11-13T08:00:00Z");
  const loop = bareLoop({ clock: () => now, startFailures: new Map([[7, { count: 1, retryAt: now + START_BACKOFF_MS, recheck: false }]]) });
  assert.match(loop.startHolds()[7], /its last start here failed \(1 in a row\)/);
  now += START_BACKOFF_MS - 1000;
  assert.ok(loop.startHolds()[7], "still held before the backoff ends");
  now += 2000;
  assert.deepEqual(loop.startHolds(), {}, "free to pick once it ends");
  assert.match(local, /throw Object\.assign\(e instanceof Error \? e : new Error\(String\(e\)\), \{ startFailed: "work" \}\);\n\s+\}\);\n\s+\/\/ The stage started: [^\n]*\n\s+this\.startFailures\?\.delete\(issue\);/);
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
  assert.match(source("local.mjs"), /const localHeld = heldHere\(\{ starts: this\.startHolds\(\), pending, running: \[\.\.\.running\.keys\(\)\] \}\);/);
  assert.match(source("dispatch.mjs"), /if \(!kept && hasLocalLabel\(issue\) && !localHeld\?\.\[issue\.number\] && stateOf\(issue, statuses\[issue\.number\] \?\? null\) === "In review" && \(await reviewLapsed\(issue\)\)\) continue;/);
});

test("runObjective: a stage of this Objective still running on this machine is never doubled, and its claim is left alone (#167)", () => {
  assert.match(source("local.mjs"), /const live = liveStage\(this\.ws\(issue\)\);\n\s+if \(live\) \{\n\s+log\(`\$\{liveStageLine\(issue, live\)\}; not starting beside it`\);\n\s+return \{ exit: "skipped" \};\n\s+\}\n\s+try \{\n\s+return await this\.withClaim\(/);
});

test("#575: run --wait exits 0 only once its PR merged: a merge follow that ends without a merge exits 1; a pause on its merge path is that pause", () => {
  assert.equal(runExit(mergeEnd(true)), 0);
  assert.equal(runExit(mergeEnd(false)), 1);
  assert.deepEqual(mergeEnd("next"), { exit: "delivered", next: true });
  assert.equal(mergeEnd(true).next, false);
  assert.match(source("local.mjs"), /async followToMerge\(issue, prNumber\) \{\n\s+return mergeEnd\(await this\.followMerge\(issue, prNumber\)\);/);
  assert.equal(runExit(mergeEnd({ exit: "paused", stage: "review" })), PAUSED_EXIT);
  assert.match(source("local.mjs"), /const merged = await this\.followToMerge\(issue, prNumber\);\n\s+if \(merged\.exit !== "delivered"\) return merged;/);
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
  assert.match(source("local.mjs"), /if \(read === "stopped"\) \{\n\s+this\.offline\.delete\(issue\);\n\s+if \(c\?\.holder === this\.holder\) await dropClaim\(/);
  assert.match(source("local.mjs"), /if \(read === "taken"\) \{\n\s+this\.offline\.delete\(issue\);\n[^\n]*\n\s+return \{ exit: "skipped" \};/);
});

test("serve: while the loop's harness's usage limit is spent, no new work or review starts on it (#254)", () => {
  const holds = accountHolds();
  holds.limit({ harness: "claude", account: "claude", reset: Date.now() + 60 * MIN, now: Date.now() });
  const loop = bareLoop({ harness: "claude", holds, holdOf: (account) => ({ key: account.name, shared: true }) });
  assert.match(loop.limitHold(["pendulum:objective"], 7), /usage limit is spent until /);
  assert.equal(loop.limitHold(["pendulum:objective", "pendulum:harness:codex"], 7), null);
  assert.match(source("local.mjs"), /const free = pending\.filter\(\(r\) => !this\.limitHold\(r\.labels, r\.issue, r\.updatedAt \?\? null\)\);/);
  assert.match(source("dispatch.mjs"), /if \(localHold\) for \(const issue of wanted\) \{\n\s+const why = localHold\(issue\);\n\s+if \(why\) held\[issue\.number\] \?\?= why;/);
});

test("resume: a failed read of the issue or its PR keeps the claim and runs nothing; read fine with nothing left, the claim goes (#167)", () => {
  const resume = source("local.mjs").slice(source("local.mjs").indexOf("  async resume(issue,"));
  assert.match(resume, /try \{\n\s+pr = await findPr\(this\.repo, `pendulum\/\$\{issue\}`, this\.opts\);\n\s+data = await getIssue\(this\.repo, issue, this\.opts\);\n\s+\} catch \(e\) \{\n\s+log\([^\n]*the claim stays and the next tick tries again`\);\n\s+return \{ exit: "skipped" \};/);
  assert.ok(resume.indexOf("data = await getIssue(this.repo, issue, this.opts);") < resume.indexOf("nothing left to run here"));
});
