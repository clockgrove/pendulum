import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CPU_WINDOW_MS, cpuFits, cpuReading, cpuRoom, cpuWindow, dearest, machineRoom, readCpu, readPressure, saturatedAt, saveCpu, slotHolders, slotsDir, stagePeaks, stageUse, takeSlot, takenSince, treeCpu, windowBase } from "../scripts/lib/machine.mjs";
import { Local } from "../scripts/local.mjs";
import { bootId, procRows } from "../scripts/lib/proc.mjs";
import { fakeProc } from "./fixtures/machine.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const GB = 2 ** 30;
const home = (stages = null) => {
  const dir = mkdtempSync(join(tmpdir(), "home-"));
  if (stages !== null) {
    mkdirSync(join(dir, ".cache", "pendulum"), { recursive: true });
    writeFileSync(join(dir, ".cache", "pendulum", "machine.json"), JSON.stringify({ stages }));
  }
  return dir;
};
const proc = (load) => fakeProc(mkdtempSync(join(tmpdir(), "proc-")), load);

test("machineRoom: the budget's free slots and the loop's cap; nothing new while saturated, but one stage for a loop holding none", () => {
  const calm = { cpuPsi: 0, memPsi: 0, load: 1, cpus: 24, memAvailable: 30 * GB };
  const busy = { ...calm, cpuPsi: 40 };
  assert.deepEqual(pick(machineRoom({ running: 0, cap: 5, budget: 5, held: 2, pressure: calm })), [3, false]);
  assert.deepEqual(pick(machineRoom({ running: 1, cap: 2, budget: 5, held: 1, pressure: calm })), [1, false]);
  assert.deepEqual(pick(machineRoom({ running: 2, cap: 5, budget: 5, held: 5, pressure: calm })), [0, false]);
  assert.match(machineRoom({ running: 2, cap: 5, budget: 5, held: 5, pressure: calm }).why, /5 of 5 stage\(s\) held on this machine/);
  assert.deepEqual(pick(machineRoom({ running: 1, cap: 5, budget: 5, held: 1, pressure: busy })), [0, false]);
  assert.match(machineRoom({ running: 1, cap: 5, budget: 5, held: 1, pressure: busy }).why, /the machine is saturated: CPU pressure 40%/);
  // A loop that holds none always starts one, saturated or with the budget full.
  assert.deepEqual(pick(machineRoom({ running: 0, cap: 5, budget: 5, held: 1, pressure: busy })), [1, true]);
  assert.deepEqual(pick(machineRoom({ running: 0, cap: 5, budget: 5, held: 5, pressure: calm })), [1, true]);
});
const pick = (r) => [r.room, r.force];

test("#1620: a job its own CPU quota holds back does not make the machine saturated; the load then judges it", () => {
  const room = (load) => pick(machineRoom({ running: 1, cap: 5, budget: 5, held: 1, pressure: readPressure({ root: proc(load), cpus: 24 }) }));
  assert.deepEqual(room({ cpu: 57, load: 8, quota: 60 }), [4, false], "the pressure is the capped job's own");
  assert.deepEqual(room({ cpu: 57, load: 23, quota: 60 }), [0, false], "the machine is full as well");
  assert.deepEqual(room({ cpu: 57, load: 8, quota: 2 }), [0, false], "the capped job hardly waits: the pressure is the machine's");
  assert.deepEqual(room({ cpu: 57, load: 8 }), [0, false], "no capped job");
  assert.deepEqual(room({ cpu: 40, load: 18, quota: 20, throttled: 0 }), [0, false], "a capped job inside its quota waits for the machine");
  // Read again: the quota holds the job back now only when its count of throttled periods moved.
  const dir = proc({ cpu: 57, load: 8, quota: 60, throttled: 100 });
  const held = () => readPressure({ root: dir, cpus: 24 }).quota?.group ?? null;
  assert.equal(held(), "capped.service");
  assert.equal(held(), null, "throttled once, not since");
  fakeProc(dir, { cpu: 57, load: 8, quota: 60, throttled: 140 });
  assert.equal(held(), "capped.service");
  const level = { clear: 12, sat: 20 };
  assert.deepEqual(saturatedAt(level, reading(18), null, { cpuPsi: 57, cpuPsi10: 57, capped: true }), level, "and it teaches no level");
});

// The CPU room (#1361): a 24-thread machine, its counters over a window, and the slots held on it.
const calm = { cpuPsi: 0, memPsi: 0, load: 1, cpus: 24, memAvailable: 30 * GB };
/** A /proc of a 24-thread machine whose counters stand at `user` busy and `idle` idle ticks. */
const stat = (user, idle, dir = mkdtempSync(join(tmpdir(), "stat-"))) => (writeFileSync(join(dir, "stat"), `cpu  ${user} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\n`), dir);
/** A reading with `busy` of 24 threads busy, from two /proc/stat files a window apart as readCpu reads them. */
/** In that /proc, process `pid` (started at tick `pid`) below `ppid`: `cpu` ticks of its own and `reaped` of children it waited for. */
const process_ = (dir, pid, ppid, cpu, reaped = 0) => (mkdirSync(join(dir, String(pid)), { recursive: true }), writeFileSync(join(dir, String(pid), "stat"), `${pid} (a b) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 ${cpu} 0 ${reaped} 0 20 0 1 0 ${pid} 0 0\n`));
const reading = (busy, from = 1_000_000) => cpuReading(readCpu({ root: stat(5000, 9000), now: from }), readCpu({ root: stat(5000 + busy * 100, 9000 + (24 - busy) * 100), now: from + CPU_WINDOW_MS }), 24);

test("the CPU room: a reading starts from the newest snapshot a whole window old, whichever loop left it", () => {
  const now = 10_000_000;
  const shots = [90_000, 70_000, 30_000, 5_000].map((ago) => ({ at: now - ago, busy: 0, idle: 0 }));
  assert.equal(windowBase(shots, now).at, now - 70_000);
  assert.equal(windowBase(shots.slice(2), now), null, "an early wake reads no shorter window");
  // Over the snapshots loops left: 12 of 24 threads busy since the one 70 s ago, which stays for the next reading.
  const homeDir = home();
  const root = stat(1000, 1000);
  const boot = "b1";
  saveCpu(homeDir, [{ at: now - 70_000, busy: 400, idle: 400, boot }, { at: now - 30_000, busy: 990, idle: 400, boot }], { starts: 1 }, { from: 0, at: 0 });
  const win = cpuWindow({ home: homeDir, root, cpus: 24, now, boot });
  assert.deepEqual([win.cpu.busy, win.cpu.idle, win.cpu.from, win.shots.map((s) => s.at)], [12, 12, now - 70_000, [now - 70_000, now - 30_000, now]]);
});

test("the CPU room: a stage started inside the window is not counted in a stage's cost and uses one stage's cost of the room", () => {
  // 12 threads busy over the window, a stage read to use 4; of 4 stages held, one started 40 s ago: the 12 idle fit 3,
  // less that one.
  const read = reading(12, Date.now() - CPU_WINDOW_MS);
  const holders = [100_000, 90_000, 80_000, 40_000].map((ago) => ({ since: new Date(Date.now() - ago).toISOString() }));
  const cpu = cpuRoom(read, holders.length, takenSince(holders, read.from), null, 4);
  assert.deepEqual([cpu.seen, cpu.newer, cpu.dear, cpu.starts], [3, 1, 4, 2]);
  assert.equal(takenSince([...holders, { since: "soon" }, {}], read.from), 3, "a holder whose time does not read is not known to have been held through it");
});

test("the CPU room: room is measured up to the threads busy at which this machine saturated, and to its thread count until it has", () => {
  // 13 of 24 busy, 1.3 a stage. This machine saturated at 18 busy: 5 to spare fit 3, not the 8 that the 11 idle
  // threads would (the six picks of #1361).
  const read = reading(13);
  assert.deepEqual([cpuRoom(read, 10, 0, { sat: 18 }, 1.3).starts, cpuRoom(read, 10, 0, null, 1.3).starts], [3, 8]);
  assert.equal(cpuRoom(read, 10, 0, { sat: 12 }, 1.3).starts, 0, "busier than where it saturated: none");
});

test("the CPU room: starts are sized by the most a stage running now was read to use of its own processes (#1361), which work outside Pendulum is no part of and which ends with the stage (#1444)", async () => {
  // A stage's host (pid 100), its worker below it and a test run below that; and a process outside Pendulum (pid 900).
  const root = stat(5000, 9000);
  const hosts = [{ pid: 100, start: "100" }, { pid: 300, start: "300" }];
  const shot = async (now) => ({ ...readCpu({ root, now }), trees: treeCpu(hosts, await procRows(root)) });
  for (const [pid, ppid, cpu] of [[100, 1, 10], [101, 100, 50], [102, 101, 40], [900, 1, 0]]) process_(root, pid, ppid, cpu);
  const first = await shot(0);
  assert.deepEqual(first.trees, { "100:100": 100 }, "a host that does not run has no tree");
  // A minute on, 24 threads' worth of 100 ticks each: the stage's test run used 200 ticks more and ended, its time now
  // its parent's; beside it an outside burst kept 14 threads busy. 16 of 24 busy, and the stage used 2.
  stat(5000 + 1600, 9000 + 800, root);
  rmSync(join(root, "102"), { recursive: true });
  process_(root, 101, 100, 50, 240);
  process_(root, 900, 1, 1400);
  const second = await shot(CPU_WINDOW_MS);
  let peaks = stagePeaks(stagePeaks(null, {}, first.trees), stageUse(first, second), second.trees);
  assert.deepEqual([cpuReading(first, second, 24).busy, dearest(peaks, 24)], [16, 2], "not the 16 a stage the whole machine's busy threads would make it");
  // The next minute the stage waits on its model, 8 busy on the machine: the 16 idle fit 8 more at the 2 it was read
  // to use, not the many its quiet minute alone would start at once.
  stat(5000 + 2400, 9000 + 2400, root);
  const third = await shot(2 * CPU_WINDOW_MS);
  const quiet = cpuReading(second, third, 24);
  peaks = stagePeaks(peaks, stageUse(second, third), third.trees);
  const room = cpuRoom(quiet, 1, 0, null, dearest(peaks, 24));
  assert.deepEqual([stageUse(second, third), room.dear, room.starts], [{ "100:100": 0 }, 2, 8]);
  assert.equal(cpuFits(room, 0)(Array.from({ length: 8 }, () => ({ since: new Date(1).toISOString() }))), false, "a take asks at that cost too: 8 started since leave none");
  // A stage read to use more than the machine was busy (a child counted in itself and in its parent) is no reading.
  assert.deepEqual(stageUse(second, { ...third, trees: { "100:100": second.trees["100:100"] + 801 } }), {});
  // A heavy stage sizes the starts while it runs (16 threads: none fit beside it in the 16 idle but one), and none
  // once it ended: nothing of it is kept, and one stage starts alone until a running stage is read.
  const heavy = { ...peaks, "300:300": 16 / 24 };
  const gone = stagePeaks(heavy, {}, {});
  assert.deepEqual([cpuRoom(quiet, 2, 0, null, dearest(heavy, 24)).starts, dearest(gone, 24), cpuRoom(quiet, 0, 0, null, dearest(gone, 24)).starts], [1, null, 1]);
  assert.equal(cpuRoom(quiet, 1, 0, null, dearest(stagePeaks(heavy, {}, third.trees), 24)).starts, 8, "the stages still running size them again");
});

test("the CPU room: where a machine saturates is learned from a saturated reading above every clear one, never from the load of the moment (#1444)", () => {
  const sat = { code: "cpu" };
  const tenth = (l) => [l.clear, l.sat].map((n) => (n === null ? null : Number(n.toFixed(1))));
  // A serve's ticks on a 24-thread machine whose CPU pressure hovers at the bar, as its log had them: the threads
  // busy over a minute, the stages held through it, and the minute's and the last 10 seconds' pressure. Of the
  // loop's stages, one was read to use 2 threads at the most.
  const ticks = [
    { busy: 15.9, held: 8, psi: 12, psi10: 13 },
    { busy: 9.1, held: 5, psi: 17, psi10: 21 },
    { busy: 8.4, held: 6, psi: 16, psi10: 18 },
    { busy: 8.4, held: 6, psi: 12, psi10: 9 },
    // Then the machine saturates in earnest, with more threads busy than it ever had under the bar, and comes back.
    { busy: 21, held: 12, psi: 40, psi10: 46 },
    { busy: 19, held: 10, psi: 13, psi10: 14 },
  ];
  let level = { clear: null, sat: null };
  const seen = ticks.map((t) => {
    const pressure = { ...calm, cpuPsi: t.psi, cpuPsi10: t.psi10 };
    const read = reading(t.busy);
    level = saturatedAt(level, read, t.psi >= 15 ? sat : null, pressure);
    return [...tenth(level), machineRoom({ running: 1, cap: 24, budget: 24, held: t.held, pressure, cpu: cpuRoom(read, t.held, 0, level, 2) }).room];
  });
  assert.deepEqual(seen, [
    [15.9, null, 4], // under the bar with 15.9 busy: that many is known clear, and the 8.1 idle fit 4 at 2 a stage
    [15.9, null, 0], // over the bar at 9.1 busy: starts held, and nothing learned of the thread count
    [15.9, null, 0],
    [15.9, null, 7], // under the bar again: the 15.6 idle fit 7 at 2 a stage, where the load as the level left 0
    [15.9, 21, 0], // saturated above every clear reading: it saturates at 21
    [19, 21, 1], // and room is what is below that: 2 threads, 2 a stage
  ]);
  assert.deepEqual(tenth(saturatedAt(level, reading(22), null)), [22, null], "clear with more busy than where it saturated: where it does is not known");
  assert.deepEqual(tenth(saturatedAt(level, reading(20), sat)), [19, 20], "saturated with fewer busy, above the clear ones: it saturates there");
  // A reading that began long before the minute pressure covers teaches nothing, either way; nor does one with no window.
  const long = { ...reading(23), from: 1_000_000 - 2 * CPU_WINDOW_MS };
  assert.deepEqual([saturatedAt(level, long, null), saturatedAt(level, { ...long, busy: 20 }, sat), saturatedAt(level, { busy: null, idle: null, from: 0, at: 0 }, sat)], [level, level, level]);
  // While pressure falls (the last 10 s under the minute's) the reading still counts a burst the pressure has left
  // behind: saturated, the busy threads read the quiet after it; clear, they read the burst.
  assert.deepEqual([saturatedAt(level, reading(20), sat, { cpuPsi: 20, cpuPsi10: 3 }), saturatedAt(level, reading(22), null, { cpuPsi: 12, cpuPsi10: 3 })], [level, level]);
});

test("the CPU room: the level a machine saturates at is kept for a machine of its thread count and its bar, across boots", () => {
  const homeDir = home();
  const now = 10_000_000;
  const first = cpuWindow({ home: homeDir, root: stat(1000, 1000), cpus: 24, now, boot: "b1" });
  const level = { clear: 12, sat: 16 };
  saveCpu(homeDir, first.shots, cpuRoom(first.cpu, 0, 0), first.cpu, level, 24, "psi 15");
  const next = (cpus, bar = "psi 15") => cpuWindow({ home: homeDir, root: stat(10, 10), cpus, now: now + 1000, boot: "b2", bar });
  // After a reboot the counters' snapshots count for nothing, the level does; on a machine resized, or judged
  // saturated at another bar, neither.
  const none = { clear: null, sat: null };
  assert.deepEqual([next(24).level, next(24).shots.length, next(8).level, next(24, "psi 10").level], [level, 1, none, none]);
});

test("the CPU room: a stage taken up by a loop started again keeps its own start in its slot, so a reading counts it as held throughout", () => {
  const homeDir = home();
  const dir = slotsDir(homeDir);
  const loop = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", wf: {}, machine: { home: homeDir } });
  const slots = loop.takeSlots({ room: 0, budget: 24, dir }, new Map());
  slots.take(2, { force: true });
  const began = Date.now() - 10 * 60_000;
  slots.start(7, "work", () => new Promise(() => {}), null, {}, began);
  slots.start(8, "work", () => new Promise(() => {}));
  // #7 ran through the minute before this loop took its slot; #8 starts now.
  assert.equal(takenSince(slotHolders(dir), Date.now() - CPU_WINDOW_MS), 1);
  assert.deepEqual(slotHolders(dir).map((h) => [h.issue, Date.parse(h.since) === began]), [[7, true], [8, false]]);
});

test("the CPU room: a loop's first tick has no window to read, so one stage starts whatever is held, and none beside it at the next", () => {
  const homeDir = home();
  const root = stat(1000, 1000);
  const now = 10_000_000;
  const first = cpuWindow({ home: homeDir, root, cpus: 24, now, boot: "b1" });
  assert.deepEqual([first.cpu.busy, first.cpu.from], [null, now]);
  // A serve started again with five stages in flight on the machine and a queue to resume: one, not the budget's 19.
  const cpu = cpuRoom(first.cpu, 5, 0);
  assert.deepEqual(pick(machineRoom({ running: 0, cap: 24, budget: 24, held: 5, pressure: calm, cpu })), [1, false]);
  saveCpu(homeDir, first.shots, cpu, first.cpu);
  // Half a minute on, still no window: the stage that tick started is unmeasured, so nothing starts beside it.
  const next = cpuWindow({ home: homeDir, root: stat(1500, 1500, root), cpus: 24, now: now + 30_000, boot: "b1" });
  assert.deepEqual([next.cpu.busy, next.cpu.from, cpuRoom(next.cpu, 6, 1).starts], [null, now, 0]);
  // Snapshots of an earlier boot count for nothing: its counters started again.
  assert.equal(cpuWindow({ home: homeDir, root, cpus: 24, now: now + 90_000, boot: "b2" }).cpu.busy, null);
});

test("the CPU room: the idle threads fit as many more stages as a stage's cost leaves", () => {
  // 13 threads busy, a stage read to use 1.3: the 11 idle fit 8 more, whatever the budget has free.
  const cpu = cpuRoom(reading(13), 10, 0, null, 1.3);
  assert.deepEqual([cpu.dear, cpu.idle, cpu.seen, cpu.starts], [1.3, 11, 10, 8]);
  assert.deepEqual(pick(machineRoom({ running: 10, cap: 24, budget: 24, held: 10, pressure: calm, cpu })), [8, false]);
  assert.equal(machineRoom({ running: 10, cap: 12, budget: 24, held: 10, pressure: calm, cpu }).room, 2, "the cap and the budget still bound it");
});

test("the CPU room: with no stage's use read a stage's cost is unknown, so one starts and the next reading measures it", () => {
  const cpu = cpuRoom(reading(2), 0, 0);
  assert.deepEqual([cpu.dear, cpu.starts], [null, 1]);
  assert.equal(machineRoom({ running: 0, cap: 24, budget: 24, held: 0, pressure: calm, cpu }).room, 1);
  // That one started since the reading began: nothing beside it until a reading has held it throughout.
  assert.equal(cpuRoom(reading(2), 1, 1).starts, 0);
});

test("the CPU room: a saturated machine starts nothing, whatever room the reading shows", () => {
  const cpu = cpuRoom(reading(6), 6, 0, null, 1);
  assert.deepEqual(pick(machineRoom({ running: 6, cap: 24, budget: 24, held: 6, pressure: { ...calm, cpuPsi: 40 }, cpu })), [0, false]);
});

test("the CPU room: where the CPU counters do not read (macOS), room is the budget's and the cap's, as without it", () => {
  assert.equal(readCpu({ root: proc({}) }), null);
  assert.equal(cpuRoom(cpuReading(null, null, 24), 2, 0), null);
  assert.deepEqual(pick(machineRoom({ running: 2, cap: 24, budget: 24, held: 2, pressure: calm, cpu: null })), [22, false]);
  assert.ok(takeSlot({ dir: slotsDir(home()), budget: 2, fits: cpuFits(null, undefined) }));
});

test("the CPU room: a slot taken since the reading began uses one stage's cost of it, in this loop or another", () => {
  // 12 threads busy with 4 stages held through the reading, 3 a stage: room for 4; 2 more started since: room for 2.
  const dir = slotsDir(home());
  const from = Date.now() - CPU_WINDOW_MS;
  const old = Array.from({ length: 4 }, () => takeSlot({ dir, budget: 24 }));
  for (const s of old) s.assign({ since: new Date(from - 60_000).toISOString() });
  const read = reading(12, from);
  const since = [takeSlot({ dir, budget: 24 }), takeSlot({ dir, budget: 24, force: true })];
  const holders = slotHolders(dir);
  const cpu = cpuRoom(read, holders.length, takenSince(holders, read.from), null, 3);
  assert.deepEqual([cpu.dear, cpu.seen, cpu.newer, cpu.starts], [3, 4, 2, 2]);
  // A loop that read the room before those two were taken (room for 4) gets only what they left of it.
  const fits = cpuFits(cpuRoom(read, 4, 0, null, 3), read.from);
  const got = Array.from({ length: 4 }, () => takeSlot({ dir, budget: 24, fits }));
  assert.deepEqual(got.map(Boolean), [true, true, false, false]);
  for (const s of [...old, ...since, ...got]) s?.release();
});

/** A process that takes one slot with the real takeSlot and holds it: resolves {child, taken} once it has tried. */
function holder(dir, budget, holderFields = {}) {
  const lib = pathToFileURL(join(here, "..", "scripts", "lib", "machine.mjs")).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import { takeSlot } from ${JSON.stringify(lib)}; const s = takeSlot({ dir: ${JSON.stringify(dir)}, budget: ${budget}, holder: ${JSON.stringify(holderFields)} }); process.stdout.write(s ? "taken\\n" : "full\\n"); setInterval(() => {}, 60000);`], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((ok, fail) => {
    let out = "";
    child.stdout.on("data", (c) => {
      out += c;
      if (out.includes("\n")) ok({ child, taken: out.startsWith("taken") });
    });
    child.on("exit", (code) => fail(new Error(`holder exited ${code}`)));
  });
}
const killed = (child, sig = "SIGKILL") => new Promise((ok) => (child.removeAllListeners("exit"), child.on("exit", ok), child.kill(sig)));

test("slots: processes share the budget, and a holder killed with SIGKILL frees its slot for the next reader", async () => {
  const dir = slotsDir(home());
  const a = await holder(dir, 2, { repo: "o/a", issue: 1 });
  const b = await holder(dir, 2, { repo: "o/b", issue: 2 });
  const c = await holder(dir, 2, { repo: "o/c", issue: 3 });
  try {
    assert.deepEqual([a.taken, b.taken, c.taken], [true, true, false], "the third process finds the budget of 2 full");
    assert.deepEqual(slotHolders(dir).map((h) => [h.pid, h.repo, h.issue]), [[a.child.pid, "o/a", 1], [b.child.pid, "o/b", 2]]);
    assert.deepEqual(readdirSync(dir).sort(), ["0.0.json", "1.0.json"], "one file per slot, its first generation");
    await killed(a.child);
    assert.deepEqual(slotHolders(dir).map((h) => h.pid), [b.child.pid], "the killed holder's slot is gone");
    const d = await holder(dir, 2, { repo: "o/d", issue: 4 });
    assert.equal(d.taken, true, "its slot is free again");
    assert.deepEqual(slotHolders(dir).map((h) => [h.slot, h.pid]), [[0, d.child.pid], [1, b.child.pid]], "taken as the slot's next generation");
    assert.deepEqual(readdirSync(dir).sort(), ["0.1.json", "1.0.json"], "the killed holder's generation removed");
    await killed(d.child);
  } finally {
    for (const p of [a, b, c]) if (p.child.exitCode === null && p.child.signalCode === null) await killed(p.child);
  }
});


test("slots: a loop whose clock reads earlier than the holder's cannot take the slot it holds (#323)", () => {
  // A take stalled between reading the clock and writing its slot, or another process's clock behind this one's: either
  // way the later take reads an earlier time. Who holds a slot is the file system's to say, not a clock's.
  const dir = slotsDir(home());
  const held = takeSlot({ dir, budget: 1, holder: { repo: "o/a" } });
  const now = performance.now;
  performance.now = () => -1e9;
  let late;
  try {
    late = takeSlot({ dir, budget: 1, holder: { repo: "o/b" } });
  } finally {
    performance.now = now;
  }
  try {
    assert.equal(late, null, "the budget is full");
    assert.deepEqual(slotHolders(dir).map((h) => h.repo), ["o/a"]);
  } finally {
    late?.release();
    held.release();
  }
});

/** Budget 3 with slot 0 held, a forced slot 3 taken while 0-2 were full, and slots 1 and 2 let go since: 2 live. */
function forcedOverBudget() {
  const dir = slotsDir(home());
  const held = [0, 1, 2].map(() => takeSlot({ dir, budget: 3 }));
  const forced = takeSlot({ dir, budget: 3, force: true });
  assert.equal(forced.file, join(dir, "3.0.json"));
  held[1].release();
  held[2].release();
  assert.equal(slotHolders(dir).length, 2);
  return { dir, mine: [held[0], forced] };
}

test("slots: a forced slot above the budget counts when two loops take the free slots below it at once (#323)", () => {
  const { dir, mine } = forcedOverBudget();
  // Both count 2 live first; the other loop's whole take lands between this one's count and its take.
  let other = null;
  const late = takeSlot({ dir, budget: 3, afterCount: () => (other = takeSlot({ dir, budget: 3, holder: { repo: "o/other" } })) });
  try {
    assert.ok(other, "the first to land keeps its slot");
    assert.equal(late, null, "the one that lands after finds the budget over and lets its slot go");
    assert.deepEqual(slotHolders(dir).map((h) => h.slot), [0, 1, 3]);
  } finally {
    for (const s of [...mine, other, late]) s?.release();
  }
});

test("slots: a record from another boot, or a pid now running another process, holds nothing", () => {
  const dir = slotsDir(home());
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "0.0.json"), JSON.stringify({ pid: process.pid, start: "1", boot: "another-boot", repo: "o/a" }));
  writeFileSync(join(dir, "1.0.json"), JSON.stringify({ pid: process.pid, start: "1", boot: bootId(), repo: "o/a" }));
  assert.deepEqual(slotHolders(dir), []);
  const s = takeSlot({ dir, budget: 1, holder: { repo: "o/a" } });
  assert.ok(s);
  assert.equal(takeSlot({ dir, budget: 1, holder: { repo: "o/b" } }), null, "the budget is full");
  const forced = takeSlot({ dir, budget: 1, force: true, holder: { repo: "o/b" } });
  assert.ok(forced, "force takes one whatever the count");
  s.assign({ issue: 9, stage: "work" });
  assert.deepEqual(slotHolders(dir).map((h) => [h.slot, h.repo, h.issue ?? null, h.stage ?? null]), [[0, "o/a", 9, "work"], [1, "o/b", null, null]]);
  assert.deepEqual(readdirSync(dir).sort(), ["0.1.json", "1.1.json"], "each gone holder's slot taken as its next generation");
  s.release();
  assert.equal(takeSlot({ dir, budget: 1, holder: { repo: "o/c" } }), null, "a forced slot counts against the budget");
  forced.release();
  assert.deepEqual(slotHolders(dir), []);
  assert.deepEqual(readdirSync(dir).sort(), ["0.1.json", "1.1.json"], "a slot let go keeps its file, which says free");
  const again = takeSlot({ dir, budget: 1, holder: { repo: "o/c" } });
  assert.deepEqual(readdirSync(dir).sort(), ["0.2.json", "1.1.json"]);
  again.release();
});



test("run and review hold one slot of the machine's budget for each stage while it runs, whatever the machine holds, and none after it (#309)", async () => {
  const homeDir = home(1);
  const dir = slotsDir(homeDir);
  const other = takeSlot({ dir, budget: 1, holder: { repo: "o/x", issue: 4 } });
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...rest));
  try {
    const during = [];
    const loop = Object.assign(Object.create(Local.prototype), {
      repoFull: "o/r",
      wf: {},
      solo: "run",
      machine: { home: homeDir, proc: proc({}) },
      startStage: async (issue, name) => {
        during.push(slotHolders(dir).map((h) => [h.repo, h.issue, h.stage ?? null, h.cmd ?? null]).sort());
        return { exit: "delivered", stage: name };
      },
    });
    await loop.stage(12, "work", "worker.mjs", []);
    assert.deepEqual(during, [[["o/r", 12, "work", "run"], ["o/x", 4, null, null]]], "the stage holds a slot while it runs");
    assert.ok(lines.some((l) => /#12: the machine's budget is full \(1 of 1 stage\(s\) held on this machine\); one stage starts, as this loop holds none/.test(l)));
    assert.deepEqual(slotHolders(dir).map((h) => h.repo), ["o/x"], "and none once it ends: following the PR to its merge holds no slot");
    await assert.rejects(loop.stage.call(Object.assign(loop, { startStage: async () => { throw new Error("no clone"); } }), 12, "review", "review.mjs", []), /no clone/);
    assert.deepEqual(slotHolders(dir).map((h) => h.repo), ["o/x"], "a stage that fails to start lets its slot go");
  } finally {
    process.stdout.write = write;
    other.release();
  }
});

/**
 * `n` processes that each load takeSlot, say so and spin until all have, then each take a slot of `budget` with the real
 * takeSlot and hold what they got: {child, taken} for each.
 */
async function racers(dir, budget, n) {
  const lib = pathToFileURL(join(here, "..", "scripts", "lib", "machine.mjs")).href;
  // The start line: a file made once every racer is ready, so they take at once however long each took to start.
  const go = join(mkdtempSync(join(tmpdir(), "racers-")), "go");
  const racing = Array.from({ length: n }, () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { existsSync } from "node:fs"; import { takeSlot } from ${JSON.stringify(lib)}; process.stdout.write("ready\\n"); while (!existsSync(${JSON.stringify(go)})); const s = takeSlot({ dir: ${JSON.stringify(dir)}, budget: ${budget} }); process.stdout.write(s ? "taken\\n" : "full\\n"); setInterval(() => {}, 60000);`], { stdio: ["ignore", "pipe", "inherit"] });
    let ready;
    const started = new Promise((r) => (ready = r));
    const answer = new Promise((ok, fail) => {
      let out = "";
      child.stdout.on("data", (c) => {
        out += c;
        if (out.startsWith("ready\n")) ready();
        const m = /^ready\n(taken|full)\n/.exec(out);
        if (m) ok({ child, taken: m[1] === "taken" });
      });
      child.on("exit", (code) => fail(new Error(`racer exited ${code}`)));
    });
    return { started, answer };
  });
  try {
    await Promise.all(racing.map((r) => Promise.race([r.started, r.answer])));
  } finally {
    writeFileSync(go, "");
  }
  return Promise.all(racing.map((r) => r.answer));
}

test("slots: loops taking the last slot at once leave exactly one of them holding it (#309, #323)", async () => {
  const dir = slotsDir(home());
  const raced = await racers(dir, 1, 3);
  try {
    const taken = raced.filter((r) => r.taken);
    assert.equal(taken.length, 1, "one racer keeps the slot");
    assert.deepEqual(slotHolders(dir).map((h) => h.pid), [taken[0].child.pid]);
  } finally {
    for (const r of raced) await killed(r.child);
  }
});

/** A fake home whose machine.json holds `data`, written as is. */
const homeWith = (data) => {
  const dir = home();
  mkdirSync(join(dir, ".cache", "pendulum"), { recursive: true });
  writeFileSync(join(dir, ".cache", "pendulum", "machine.json"), typeof data === "string" ? data : JSON.stringify(data));
  return dir;
};

test("#1374: a variable PENDULUM_LOCAL_ENV names reaches a stage only when this machine's machine.json `env` allows it", () => {
  const shell = { DATABASE_URL: "postgres://x", AWS_SECRET_ACCESS_KEY: "aws-secret" };
  const was = Object.fromEntries(Object.keys(shell).map((k) => [k, process.env[k]]));
  Object.assign(process.env, shell);
  const stageEnv = (homeDir) => Object.assign(Object.create(Local.prototype), { repoFull: "o/r", harness: "claude", wf: { PENDULUM_LOCAL_ENV: "DATABASE_URL AWS_SECRET_ACCESS_KEY" }, machine: { home: homeDir } }).baseEnv();
  try {
    const allowed = stageEnv(homeWith({ stages: 2, env: ["DATABASE_URL"] }));
    assert.deepEqual([allowed.DATABASE_URL, allowed.AWS_SECRET_ACCESS_KEY], ["postgres://x", undefined], "the workflow named both; the machine allows one");
    for (const data of [{ stages: 2 }, { env: "DATABASE_URL" }, { env: ["DATABASE_URL", 1] }, "not json"]) {
      const env = stageEnv(homeWith(data));
      assert.deepEqual([env.DATABASE_URL, env.AWS_SECRET_ACCESS_KEY], [undefined, undefined], `none passes: ${JSON.stringify(data)}`);
    }
  } finally {
    for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("#1374: doctor names each PENDULUM_LOCAL_ENV name this machine does not allow, with the machine.json fix", async () => {
  const { localEnvChecks } = await import("../scripts/doctor.mjs");
  const { LOCAL_ENV_FIX, localEnvRefusedLine } = await import("../scripts/lib/local.mjs");
  const { machineEnv } = await import("../scripts/lib/machine.mjs");
  const env = { PENDULUM_LOCAL_ENV: "DATABASE_URL, AWS_SECRET_ACCESS_KEY" };
  const [warn] = localEnvChecks({ env, local: true, home: homeWith({ env: ["DATABASE_URL"] }) });
  assert.deepEqual([warn.name, warn.status, warn.detail], ["machine.json env and secrets", "WARN", localEnvRefusedLine({ refused: ["AWS_SECRET_ACCESS_KEY"] })]);
  assert.equal(warn.fix, LOCAL_ENV_FIX);
  const unusable = homeWith({ env: 1 });
  assert.ok(machineEnv({ home: unusable }).problem);
  assert.equal(localEnvChecks({ env, local: true, home: unusable })[0].detail, localEnvRefusedLine({ refused: ["DATABASE_URL", "AWS_SECRET_ACCESS_KEY"], problem: machineEnv({ home: unusable }).problem }), "an unusable list allows none, and says why");
  assert.deepEqual(localEnvChecks({ env, local: true, home: homeWith({ env: ["DATABASE_URL", "AWS_SECRET_ACCESS_KEY"] }) }).map((c) => c.status), ["PASS"]);
  assert.deepEqual(localEnvChecks({ env, local: false, home: home() }), [], "local mode's alone");
});

test("#1386: a worker_secrets SOURCE reaches the worker from the shell only when machine.json's `secrets` lists it (never its `env`), and doctor names the one it does not", async () => {
  const { localEnvChecks } = await import("../scripts/doctor.mjs");
  const { localEnvFix, localEnvRefusedLine } = await import("../scripts/lib/local.mjs");
  const { localSecretValues } = await import("../scripts/lib/worker-secrets.mjs");
  const spec = "NPM_TOKEN, DEPLOY_KEY=SHELL_DEPLOY_KEY";
  const shell = { NPM_TOKEN: "npm-1", SHELL_DEPLOY_KEY: "deploy-1" };
  const machine = homeWith({ secrets: ["NPM_TOKEN"], env: ["SHELL_DEPLOY_KEY"] });
  const local = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", harness: "claude", wf: { PENDULUM_WORKER_SECRETS: spec }, machine: { home: machine } }).localEnv();
  assert.deepEqual([local.secrets, local.allowed], [{ passed: ["NPM_TOKEN"], refused: ["SHELL_DEPLOY_KEY"] }, ["NPM_TOKEN"]]);
  assert.equal(localSecretValues(spec, shell, local.allowed), "NPM_TOKEN=npm-1", "the stage's values: the source `secrets` lists alone");
  assert.equal(localSecretValues(spec, shell, null), "NPM_TOKEN=npm-1\nSHELL_DEPLOY_KEY=deploy-1", "null: no gate (the redaction scan's read)");
  const [row] = localEnvChecks({ env: {}, local: true, home: machine, secretSpec: spec });
  assert.deepEqual([row.name, row.status, row.detail], ["machine.json env and secrets", "WARN", localEnvRefusedLine({ secrets: ["SHELL_DEPLOY_KEY"] })]);
  assert.deepEqual([row.misplaced, row.fix], [["SHELL_DEPLOY_KEY"], localEnvFix(["SHELL_DEPLOY_KEY"])], "listed under `env`: the fix says to move it to `secrets`");
});

test("#1386: a name machine.json's `secrets` lists never reaches a stage through PENDULUM_LOCAL_ENV, even once the workflow drops its worker_secrets entry and `env` lists it too", async () => {
  const { localEnvChecks } = await import("../scripts/doctor.mjs");
  const machine = homeWith({ secrets: ["WORKER_KEY"], env: ["WORKER_KEY", "DATABASE_URL"] });
  const was = { WORKER_KEY: process.env.WORKER_KEY, DATABASE_URL: process.env.DATABASE_URL };
  Object.assign(process.env, { WORKER_KEY: "sk-worker-1", DATABASE_URL: "postgres://x" });
  try {
    // A merged workflow: worker_secrets gone, PENDULUM_LOCAL_ENV naming the worker's SOURCE.
    const loop = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", harness: "claude", wf: { PENDULUM_LOCAL_ENV: "WORKER_KEY DATABASE_URL" }, machine: { home: machine } });
    const env = loop.baseEnv();
    assert.deepEqual([env.WORKER_KEY, env.DATABASE_URL], [undefined, "postgres://x"]);
    assert.deepEqual(loop.localEnv().refused, ["WORKER_KEY"]);
    assert.equal(localEnvChecks({ env: { PENDULUM_LOCAL_ENV: "WORKER_KEY" }, local: true, home: machine })[0].status, "WARN", "doctor names it");
  } finally {
    for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
