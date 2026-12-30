// A loop's pause for the machine's memory: the measure and its limits (machine.mjs readStall, stallStep), the newest
// stage paused through its real host and stop (local.mjs watchMemory), and what resumes and names it.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Local, answeredOut, holderId, outageBlocks, reapLeftRuns } from "../scripts/local.mjs";
import { STAGE_RECORD, launchStage } from "../scripts/stage-host.mjs";
import { sh } from "../scripts/lib/checkout.mjs";
import { continueDecision } from "../scripts/lib/continue.mjs";
import { finishData } from "../scripts/lib/finish-card.mjs";
import { STALL, readStall, slotHolders, slotsDir, stageToPause, stallStep, stallText, takeSlot } from "../scripts/lib/machine.mjs";
import { setSelf, spendMarker, spendParts, stageSpendLine } from "../scripts/lib/logic.mjs";
import { stopWaiting } from "../scripts/lib/network.mjs";
import { groupRecordName, processRecord } from "../scripts/lib/proc.mjs";
import { progressBody, progressCard } from "../scripts/lib/progress-card.mjs";
import { exitRecord, exitsBody, waitFields } from "../scripts/lib/reconcile.mjs";
import { endStep } from "../scripts/lib/session.mjs";
import { nowOf, nowText, pausedNowOf } from "../scripts/lib/status.mjs";
import { requestStageStop, resetStageStop } from "../scripts/lib/stop.mjs";
import * as F from "./fixtures/finish-ends.mjs";

const LIB = (f) => new URL(`../scripts/lib/${f}`, import.meta.url).href;
const psi = (some, full) => `some avg10=${some.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=${full.toFixed(2)} avg60=0.00 avg300=0.00 total=1\n`;
/** A /proc whose machine memory pressure is `full` (null: none), and whose process is in cgroup `/a/b`. */
function proc(full, dir = mkdtempSync(join(tmpdir(), "proc-"))) {
  mkdirSync(join(dir, "pressure"), { recursive: true });
  mkdirSync(join(dir, "self"), { recursive: true });
  writeFileSync(join(dir, "self", "cgroup"), "0::/a/b\n");
  if (full !== null) writeFileSync(join(dir, "pressure", "memory"), psi(99, full));
  return dir;
}
/** Settles once `file` is in `dir`. */
const appears = (dir, file) =>
  new Promise((r) => {
    const w = watch(dir, () => existsSync(join(dir, file)) && (w.close(), r()));
    if (existsSync(join(dir, file))) (w.close(), r());
  });
/** Whether `text` holds the reason `why`, once. */
const says = (text, why) => text.split(why).length === 2;
/** The reason of a stall at 95% that lasted, as the machine here measures it (its own proc has no cgroup tree). */
const WHY = stallText({ full: 95, of: "machine" }, 0, STALL.heldMs);
const loopOf = (extra = {}) => Object.assign(Object.create(Local.prototype), { repo: { owner: "o", name: "r", full: "o/r" }, repoFull: "o/r", dev: mkdtempSync(join(tmpdir(), "loop-")), opts: { token: "t" }, holder: holderId(), wf: {}, baseEnv: () => ({}), ...extra });

test("readStall: `full`, of this process's own control group, else of the machine, else nothing", () => {
  const cgroups = mkdtempSync(join(tmpdir(), "cg-"));
  assert.deepEqual(readStall({ root: proc(12), cgroups }), { full: 12, of: "machine" });
  mkdirSync(join(cgroups, "a", "b"), { recursive: true });
  writeFileSync(join(cgroups, "a", "b", "memory.pressure"), psi(97, 95));
  assert.deepEqual(readStall({ root: proc(12), cgroups }), { full: 95, of: "group" });
  assert.deepEqual(readStall({ root: proc(12), cgroups, scoped: true }), { full: 12, of: "machine" });
  assert.equal(readStall({ root: proc(null), cgroups: mkdtempSync(join(tmpdir(), "cg-")) }), null);
});

test("stallStep and stageToPause: over 60% for 30 s pauses the newest of two or more; a dip, or a stage still ending, starts the count over", () => {
  const over = { full: 95, of: "group" };
  assert.deepEqual(stallStep({ stall: over, now: 1000 }), { since: 1000, held: false });
  assert.deepEqual(stallStep({ stall: over, since: 1000, now: 30_999 }), { since: 1000, held: false });
  assert.deepEqual(stallStep({ stall: over, since: 1000, now: 31_000 }), { since: 1000, held: true });
  for (const x of [{ stall: { full: 60, of: "group" } }, { stall: null }, { stall: over, ending: true }]) assert.deepEqual(stallStep({ since: 1000, now: 90_000, ...x }), { since: null, held: false });
  assert.equal(stageToPause([{ issue: 5, started: 1 }]), null);
  assert.equal(stageToPause([{ issue: 5, started: 1 }, { issue: 9, started: 3 }, { issue: 7, started: 2 }]).issue, 9);
});

/** A loop on a machine stalled at 95%, #5's stage running here since 1000, and a slot each for #5 and #7. */
function stalled() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const loop = loopOf({ machine: { home, proc: proc(95) }, children: new Set(), now: 0, clock: () => loop.now });
  const slots = [5, 7].map(() => takeSlot({ dir: slotsDir(home), budget: 9 }));
  loop.stagesHere = new Map([[5, { issue: 5, slot: slots[0] }], [7, { issue: 7, slot: slots[1] }]]);
  loop.inStage = new Map([[5, { issue: 5, stage: "work", started: 1000 }]]);
  /** Look now, then after the stall lasted. */
  const look = () => {
    loop.watchMemory();
    loop.now += STALL.heldMs;
    loop.watchMemory();
  };
  return { loop, home, look, pausing: () => slotHolders(slotsDir(home)).filter((h) => h.pausing).length };
}

/** #7's stage under its real host. */
async function launch(t, loop, body) {
  const usageDir = join(loop.dev, ".pendulum", "7", "usage-work-2026-12-27T00-00-00-000Z");
  mkdirSync(usageDir, { recursive: true });
  const up = join(usageDir, "up");
  const script = join(loop.dev, "stage.mjs");
  writeFileSync(script, body({ usageDir, up }));
  const card = { holder: loop.holder, loop: processRecord(process.pid), issue: 7, stage: "work", pr: null, started: 2000, log: join(usageDir, "stage.log"), harness: "claude", account: null };
  const host = await launchStage({ script, env: { ...process.env }, usageDir, prefix: "[#7 work]", payload: { card } });
  t.after(() => {
    try {
      process.kill(-host.pid, "SIGKILL");
    } catch {
      // ended
    }
  });
  const rec = JSON.parse(readFileSync(join(usageDir, STAGE_RECORD), "utf8"));
  assert.equal(rec.pid, host.pid);
  await appears(usageDir, "up");
  return { usageDir, rec, host };
}

async function runStage(t, loop, body) {
  const { usageDir, rec, host } = await launch(t, loop, body);
  const ended = loop.awaitStage(usageDir, rec, host.gone);
  return { ended, usageDir };
}

// Both the detached harness and its child must close fd 9 before the reader gets EOF.
function descendants(t, loop) {
  const held = join(loop.dev, "held");
  execFileSync("mkfifo", [held, join(loop.dev, "gate")]);
  const reader = createReadStream(held);
  t.after(() => {
    if (reader.readableEnded) return;
    reader.destroy();
    try {
      const pid = Number(readFileSync(join(loop.dev, "harness"), "utf8"));
      if (pid > 1) process.kill(-pid, "SIGKILL");
    } catch {
      // ended
    }
  });
  const gone = once(reader, "end");
  reader.resume();
  const start = ({ usageDir, up }) => `
    import { exec } from ${JSON.stringify(LIB("proc.mjs"))};
    await exec("sh", ["-c", 'exec 9>held; echo $$ > harness; (touch "$1"; read x < gate) & wait', "sh", ${JSON.stringify(up)}],
      { cwd: ${JSON.stringify(loop.dev)}, group: true, record: ${JSON.stringify(usageDir)} });`;
  return { start, gone };
}

test("a loop taking up a stage stops the host's whole tree through the recorded pid", { skip: process.platform !== "linux" }, async (t) => {
  const loop = loopOf();
  const children = descendants(t, loop);
  const { host } = await launch(t, loop, children.start);
  const restarted = loopOf({ dev: loop.dev, holder: loop.holder });
  const [left] = restarted.leftHere(new Map());
  assert.equal(left.rec.pid, host.pid);
  restarted.stageHandle(left.usageDir, left.rec).kill("SIGTERM");
  await Promise.all([host.gone, children.gone]);
  assert.equal(reapLeftRuns(dirname(left.usageDir)), 0);
});

test("a dead stage's recorded harness and its child are reaped from their scope", { skip: process.platform !== "linux" }, async (t) => {
  const loop = loopOf();
  const children = descendants(t, loop);
  const { host, usageDir } = await launch(t, loop, children.start);
  const harness = Number(readFileSync(join(loop.dev, "harness"), "utf8"));
  // The run's child can be up before its host has written the record.
  await appears(usageDir, groupRecordName(harness));
  const { owner } = JSON.parse(readFileSync(join(usageDir, groupRecordName(harness)), "utf8"));
  // Leave its host to reap the stage. Only then is the owner known gone.
  process.kill(owner, "SIGKILL");
  await host.gone;
  assert.equal(reapLeftRuns(dirname(usageDir)), 1);
  await children.gone;
});

test("a stall that lasted pauses the newest stage through its real host and stop; its Objective waits for the stages it stalled with, then resumes, never Blocked", async (t) => {
  const { loop, look, pausing } = stalled();
  const children = descendants(t, loop);
  const { ended, usageDir } = await runStage(t, loop, ({ usageDir, up }) => `
    import { writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";
    import { stopStage, writeUsage } from ${JSON.stringify(LIB("session.mjs"))};
    import { onPause, stagePause } from ${JSON.stringify(LIB("stop.mjs"))};
    const dir = ${JSON.stringify(usageDir)};
    const finish = async (exit, reason, outage, usageLimit, wait) => writeUsage(dir, { harness: "claude", model: null, records: [], passes: 0, exit, reason, credentialBasis: "login", memory: wait?.event === "memory" ? stagePause() : null });
    onPause(join(dir, ${JSON.stringify(STAGE_RECORD)}), async (cause) => {
      await stopStage({ cause, label: "pendulum:objective", repo: { full: "o/r" }, issue: 7, records: [], finish, opts: {}, tidy: async () => writeFileSync(join(dir, "tidied"), "") });
      process.exit(0);
    });
    ${children.start({ usageDir, up })}`);
  look();
  assert.equal(pausing(), 1, "its slot says so while it ends");
  const end = await ended;
  await children.gone;
  assert.deepEqual([end.code, end.exit, end.memory], [0, "paused", { why: WHY, beside: [{ issue: 5, stage: "work", started: 1000 }] }]);
  assert.equal(existsSync(join(usageDir, "tidied")), false, "no person's stop: its PR and labels are left as they stand");
  loop.stagesHere.delete(7);
  await loop.outagePaused(7, end);
  const off = loop.offline.get(7);
  const due = () => loop.pausedDue(7, off, [], null, loop.now);
  assert.equal(await due(), false);
  assert.deepEqual([!!loop.besideText(7), says(loop.memoryLine(), WHY)], [true, true]);
  loop.now += 30 * 24 * 3600_000;
  assert.deepEqual([outageBlocks(off, loop.now, null), answeredOut(off)], [false, false]);
  // #5's review, started since, is another stage than the one it stalled with.
  loop.inStage.set(5, { issue: 5, stage: "review", started: 3000 });
  assert.deepEqual([await due(), loop.besideText(7)], [true, null]);
});

test("a stage the pause ends before it can write its end is paused all the same, no lapse", async (t) => {
  const { loop, look } = stalled();
  loop.repo = null;
  const { ended } = await runStage(t, loop, ({ up }) => `import { writeFileSync } from "node:fs";\nsetInterval(() => {}, 1 << 30);\nwriteFileSync(${JSON.stringify(up)}, "");`);
  look();
  const end = await ended;
  assert.deepEqual([end.exit, end.signal, end.memory.beside.length], ["paused", "SIGUSR2", 1]);
});

test("#1927 a held stall stops the refresh before judging the stages anew", () => {
  const { loop, look } = stalled();
  loop.inStage.set(7, { issue: 7, stage: "work", started: 2000 });
  const paused = [];
  loop.pauseNewest = (rec) => paused.push(rec.issue);
  loop.cacheRun = Promise.resolve();
  loop.cacheStop = new AbortController();
  look();
  assert.deepEqual([loop.cacheStop.signal.aborted, loop.stallSince, paused], [true, null, []]);
  loop.cacheRun = loop.cacheStop = null;
  loop.watchMemory();
  assert.deepEqual(paused, []);
  look();
  assert.deepEqual(paused, [7]);
});

test("watchMemory: the only stage here is never paused and is named; none is while another loop pauses one, or while one ends", () => {
  const { loop, home, look, pausing } = stalled();
  const signals = [];
  loop.children.add({ issue: 5, kill: (s) => signals.push([5, s]) }).add({ issue: 7, kill: (s) => signals.push([7, s]) });
  look();
  assert.deepEqual([signals, loop.stalled.issue, says(loop.memoryLine(), WHY)], [[], 5, true]);
  const rec = { issue: 7, stage: "work", started: 2000 };
  loop.inStage.set(7, rec);
  const other = takeSlot({ dir: slotsDir(home), budget: 9 });
  other.assign({ pausing: true });
  look();
  assert.deepEqual([signals, pausing()], [[], 1]);
  other.assign({ pausing: false });
  look();
  assert.deepEqual([signals, pausing()], [[[7, "SIGUSR2"]], 1]);
  rec.stopped = true;
  look();
  assert.equal(signals.length, 1);
  rec.stopped = false;
  proc(0, loop.machine.proc);
  look();
  assert.deepEqual([signals.length, loop.stalled], [1, null]);
});

test("serve looks at memory every STALL.everyMs, starts no review of an Objective paused for it, and its tick line gives the measure", async (t) => {
  t.after(stopWaiting);
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const looks = [];
  const started = [];
  t.mock.method(globalThis, "setInterval", (fn, ms) => (looks.push(ms), fn(), { unref() {} }));
  const loop = loopOf({
    pendulum: { version: "0.0.0", root: home },
    machine: { home },
    children: new Set(),
    inStage: new Map([[5, { issue: 5, stage: "work", started: 1 }]]),
    offline: new Map([[7, { stage: "review", memory: { why: WHY, beside: [{ issue: 5, stage: "work", started: 1 }] } }]]),
    watched: 0,
    watchMemory: () => (loop.watched += 1),
    stopOnSignals() {},
    refreshSettings: async () => {},
    applyLocalLimits() {},
    followPin: async () => false,
    cleanup: async () => {},
    recheckStarts: async () => {},
    actionState: async () => null,
    objectiveLabel: () => "pendulum:objective",
    machineBox: () => ({ room: 4, cap: 4, budget: 4, why: null, dir: join(home, "slots") }),
    slotFor: () => ({ assign() {}, release() {} }),
    machineWait: async () => ({}),
    probeGate: () => null,
    probeHolds: async () => {},
    pausedHere: async () => [],
    pendingReviews: async () => [{ issue: 7, pr: 17, labels: [] }],
    limitHold: () => null,
    startHolds: () => ({}),
    withLease: async (n) => (started.push(n), { exit: "delivered" }),
    dispatchTick: async () => {
      setImmediate(() => ((loop.stopping = true), loop.wake?.()));
      return { ready: [], spentToday: 0 };
    },
  });
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...rest));
  try {
    await loop.serve({ intervalMs: 50 });
  } finally {
    process.stdout.write = write;
  }
  assert.deepEqual([looks.includes(STALL.everyMs), loop.watched > 0, started, lines.filter((l) => says(l, WHY)).length], [true, true, [], 1]);
});

test("a stage's stop ends the command it runs in local mode's sandbox, and what the command started", { skip: process.platform !== "linux" }, async (t) => {
  t.after(resetStageStop);
  const bin = mkdtempSync(join(tmpdir(), "bin-"));
  // A stand-in srt: it runs the command after `--`, as a child of its own.
  writeFileSync(join(bin, "srt"), '#!/bin/bash\nwhile [ "$1" != "--" ]; do shift; done\nshift\n"$@"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PENDULUM_LOCAL_SRT: join(bin, "srt.json") };
  writeFileSync(env.PENDULUM_LOCAL_SRT, "{}");
  // The command and its child hold the FIFO open: it ends once both have.
  const held = join(bin, "held");
  execFileSync("mkfifo", [held]);
  const line = createReadStream(held, "utf8");
  void sh(bin, `exec 9>${held}; sleep 60 & echo $! >&9; wait`, { env, echo: false });
  const [child] = await once(line, "data");
  t.after(() => {
    try {
      process.kill(Number(child), "SIGKILL");
    } catch {
      // ended
    }
  });
  const from = Date.now();
  requestStageStop("memory");
  await once(line, "end");
  assert.equal(Date.now() - from < 60_000, true);
});

test("the next work stage continues a pass paused for memory as one paused on a usage limit", () => {
  const guards = { branch: "a", restart: null, running: "r", text: "t", harness: "claude", login: "l", stack: null };
  const last = { name: "usage-work-1", result: { exit: "paused", memory: { why: "w", beside: [], continue: { stage: "work", ...guards } } } };
  const { continue: goes, carry, memory } = continueDecision({ last, now: guards });
  assert.deepEqual({ goes, carry, memory }, { goes: true, carry: "", memory: true });
});

test("the issue's progress comment, `pendulum status` and the finish card say that memory paused a stage, with its measure", (t) => {
  setSelf("me");
  t.after(() => setSelf(null));
  const why = WHY;
  const at = Date.parse("2026-12-27T10:00:00Z");
  const step = endStep({ issue: 7, exit: "paused", reason: why, event: "memory" });
  const card = progressCard({ stage: "work", issue: 7, started: at, now: at + 60_000, lines: [[at + 50_000, "exit: paused", step]], zone: "UTC", runId: "r1", spend: 0, exit: "paused" });
  assert.equal(says(card.card, why), true);
  const me = { login: "me", type: "User" };
  const comment = (body, t) => ({ id: t, user: me, created_at: new Date(t).toISOString(), updated_at: new Date(t).toISOString(), html_url: `u${t}`, body });
  const comments = [
    comment(`<!-- pendulum:7:progress:work:r1 -->\n${progressBody(card, "- the log")}\n${spendMarker(0, { memoryPaused: true, exit: "paused" })}`, at),
    comment(exitsBody(7, [exitRecord({ kind: "paused", stage: "work", reason: why, ...waitFields("paused", { wait: { event: "memory" } }), at: new Date(at).toISOString() })], { env: {} }), at + 1),
  ];
  const paused = pausedNowOf(comments, 7, (c) => c.user === me);
  assert.deepEqual([paused.kind, paused.stage, paused.event, paused.why], ["paused", "work", "memory", why]);
  for (const state of ["Running", "In review"]) assert.equal(says(nowText({ now: nowOf({ state, paused }) }), why), true);
  // A stage that posted since runs.
  const next = comment(`<!-- pendulum:7:progress:work:r2 -->\nrunning\n${spendMarker(0, { running: true })}`, at + 2);
  assert.equal(pausedNowOf([...comments, next], 7, (c) => c.user === me), null);
  const line = stageSpendLine({ usd: 0, exit: "paused", memory: { why } });
  assert.equal(spendParts(spendMarker(line.usd, line.parts)).memoryPaused, true);
  setSelf(F.SELF);
  const o = F.blockedThenPaused();
  const d = finishData({ ...o, comments: o.comments.map((c) => ({ ...c, body: c.body.replace('"limitPaused":true,', '"memoryPaused":true,') })) });
  assert.equal(d.holds.find((h) => h.kind === "paused").why, "memory");
});
