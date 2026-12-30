import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CPU_WINDOW_MS, addUse, carries, cpuFits, cpuReading, cpuRoom, cpuWindow, groupMemory, groupPressure, machineRoom, noteUrgent, placeTaken, placesBeside, readCpu, readPressure, saveCpu, slotHolders, slotsDir, stageTakes, stageUse, takeSlot, takenSince, tally, treeUse, urgentElsewhere, useFile, windowBase, working } from "../scripts/lib/machine.mjs";
import { STAGE_IDLE, STAGE_RECORD } from "../scripts/stage-host.mjs";
import { Local } from "../scripts/local.mjs";
import { bootId, processRecord, processStopped } from "../scripts/lib/proc.mjs";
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
  const calm = { memPsi: 0, load: 1, cpus: 24, memAvailable: 30 * GB };
  const busy = { ...calm, memPsi: 40 };
  assert.deepEqual(pick(machineRoom({ running: 0, cap: 5, budget: 5, held: 2, pressure: calm })), [3, false]);
  assert.deepEqual(pick(machineRoom({ running: 1, cap: 2, budget: 5, held: 1, pressure: calm })), [1, false]);
  assert.deepEqual(pick(machineRoom({ running: 2, cap: 5, budget: 5, held: 5, pressure: calm })), [0, false]);
  assert.match(machineRoom({ running: 2, cap: 5, budget: 5, held: 5, pressure: calm }).why, /5 of 5 stage\(s\) held on this machine/);
  assert.deepEqual(pick(machineRoom({ running: 1, cap: 5, budget: 5, held: 1, pressure: busy })), [0, false]);
  assert.match(machineRoom({ running: 1, cap: 5, budget: 5, held: 1, pressure: busy }).why, /the machine is saturated: memory pressure 40%/);
  // A loop that holds none always starts one, saturated or with the budget full.
  assert.deepEqual(pick(machineRoom({ running: 0, cap: 5, budget: 5, held: 1, pressure: busy })), [1, true]);
  assert.deepEqual(pick(machineRoom({ running: 0, cap: 5, budget: 5, held: 5, pressure: calm })), [1, true]);
});
const pick = (r) => [r.room, r.force];

/** A cgroup tree of `groups`, by path: `some`, its pressure's avg10, and `max`, how often it met its own limit. */
const cgroupTree = (groups, dir = mkdtempSync(join(tmpdir(), "cg-"))) => {
  for (const [path, { some, max = 0 }] of Object.entries(groups)) {
    mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(join(dir, path, "memory.pressure"), `some avg10=${some.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`);
    writeFileSync(join(dir, path, "memory.events.local"), `low 0\nhigh 0\nmax ${max}\noom 0\n`);
  }
  return dir;
};

test("#1790: a group at its own memory limit holds its own loop's starts and no other's; a machine short of memory holds them all", () => {
  // `me`: the group this loop runs in; the machine's own pressure reads 40% throughout. `ago`: this loop's earlier look.
  const room = (me, groups, { ago = 60_000, cgroups = cgroupTree({ user: { some: 40 }, "user/a": { some: 0, max: 5 }, "user/b": { some: 0 }, "user/b/job": { some: 0 } }) } = {}) => {
    const root = fakeProc(mkdtempSync(join(tmpdir(), "proc-")), { mem: 40 });
    mkdirSync(join(root, "self"));
    writeFileSync(join(root, "self", "cgroup"), `0::/${me}\n`);
    const { looks } = groupPressure({ root, cgroups, now: 0 });
    cgroupTree(groups, cgroups);
    const at = (now, looks) => {
      const g = groupPressure({ root, cgroups, looks, now });
      const r = machineRoom({ running: 1, cap: 5, budget: 5, held: 1, pressure: readPressure({ root, cpus: 24, groups: g }) });
      return { looks: g.looks, got: [r.room, /this loop's memory group is saturated/.test(r.why ?? "")] };
    };
    const first = at(ago, looks);
    // Asked again in the same tick, it answers the same.
    assert.deepEqual(at(ago + 5, first.looks).got, first.got);
    return first.got;
  };
  const capped = { "user/a": { some: 40, max: 9 } };
  assert.deepEqual([room("user/b", capped), room("user/a", capped)], [[4, false], [0, true]]);
  // The groups in one at its limit wait for it too: another loop starts, and one inside it does not, though it waits for nothing itself.
  const slice = { "user/b": { some: 40, max: 1 }, "user/b/job": { some: 40 } };
  assert.deepEqual([room("user/a", slice), room("user/b/idle", { ...slice, "user/b/idle": { some: 0 } })], [[4, false], [0, true]]);
  // The others wait as well, each a little: the machine's. So is it with no limit met, and where no group can be read.
  const few = Object.fromEntries(["c", "d", "e"].map((g) => [`user/${g}`, { some: 6 }]));
  assert.deepEqual([room("user/b", { ...capped, ...few }), room("user/b", { ...few, "user/a": { some: 8, max: 5 } }), room("user/b", {}, { cgroups: join(tmpdir(), "no-cgroups") })], [[0, false], [0, false], [0, false]]);
  // A tree that shows 2% of the machine's 40%: the rest waits outside it.
  assert.deepEqual(room("user/b", { ...capped, "": { some: 2 } }), [0, false]);
  assert.deepEqual(room("user/b", capped, { ago: 1000 }), [0, false], "a look too new says nothing of the waits before it");
});

// The CPU room (#1361): a 24-thread machine, its counters over a window, and the slots held on it.
const calm = { memPsi: 0, load: 1, cpus: 24, memAvailable: 30 * GB };
/** A /proc of a 24-thread machine whose counters stand at `user` busy and `idle` idle ticks. */
const stat = (user, idle, dir = mkdtempSync(join(tmpdir(), "stat-"))) => (writeFileSync(join(dir, "stat"), `cpu  ${user} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\n`), dir);

test("#1653: the CPU holds starts only with fewer threads idle than the square root of those busy, whatever waits beside idle ones", () => {
  const room = (busy, { running = 1, load = 1, threads = 24 } = {}) => {
    const cpu = busy === null ? { busy: null, idle: null, from: 0, at: 0 } : { busy, idle: threads - busy, from: 0, at: CPU_WINDOW_MS };
    return pick(machineRoom({ running, cap: 5, budget: 5, held: 1, pressure: { ...calm, load, cpus: threads }, cpu: cpuRoom(cpu, 1, 0) }));
  };
  assert.deepEqual([room(13.5), room(19), room(20)], [[1, false], [1, false], [0, false]]);
  assert.deepEqual(room(4, { load: 60 }), [1, false], "#1620: a job its own quota holds back waits beside idle threads");
  assert.deepEqual(room(20, { running: 0 }), [1, true], "a loop holding none starts one");
  assert.deepEqual(room(null), [1, false], "no window read yet: the pace alone");
  assert.deepEqual([room(0.9, { threads: 2 }), room(1.1, { threads: 2 })], [[1, false], [0, false]]);
});

test("the CPU room: a reading starts from the newest snapshot a whole window old, whichever loop left it", () => {
  const now = 10_000_000;
  const shots = [90_000, 70_000, 30_000, 5_000].map((ago) => ({ at: now - ago, busy: 0, idle: 0 }));
  assert.equal(windowBase(shots, now).at, now - 70_000);
  assert.equal(windowBase(shots.slice(2), now), null, "an early wake reads no shorter window");
  // Over the snapshots loops left: 12 of 24 threads busy since the one 70 s ago, which stays for the next reading.
  const homeDir = home();
  const root = stat(1000, 1000);
  const boot = "b1";
  saveCpu(homeDir, [{ at: now - 70_000, busy: 400, idle: 400, nice: 0, boot }, { at: now - 30_000, busy: 990, idle: 400, nice: 0, boot }], { starts: 1 }, { from: 0, at: 0 });
  const win = cpuWindow({ home: homeDir, root, cpus: 24, now, boot });
  assert.deepEqual([win.cpu.busy, win.cpu.idle, win.cpu.from, win.shots.map((s) => s.at)], [12, 12, now - 70_000, [now - 70_000, now - 30_000, now]]);
});

test("#1623: one stage starts per CPU reading, whatever the stages running were read to use; none beside one started since, and none on a full CPU", () => {
  // Six slots held all through a reading of 24 threads, and a loop holding them whose stages used `used` threads each.
  const homeDir = home(24);
  const dir = slotsDir(homeDir);
  const from = Date.now() - CPU_WINDOW_MS - 1000;
  const held = Array.from({ length: 6 }, () => takeSlot({ dir, budget: 24 }));
  for (const s of held) s.assign({ since: new Date(from - 1000).toISOString() });
  const box = ({ busy, used }) => {
    const shot = { at: from, busy: 5000, idle: 9000, nice: 0, boot: bootId() };
    saveCpu(homeDir, [shot], { busy: null, newer: 0 }, { from, at: from });
    const root = stat(shot.busy + busy * 100, shot.idle + (24 - busy) * 100, proc({}));
    const loop = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", wf: {}, machine: { home: homeDir, proc: root }, stagePeaks: { "1:1": used / 24 } });
    return loop.machineBox(6);
  };
  assert.equal(box({ busy: 9, used: 16 }).room, 1, "a heavy stage holds nothing on a half-idle machine");
  const light = box({ busy: 7.8, used: 0.47 });
  assert.equal(light.room, 1, "light stages admit no burst");
  assert.equal(box({ busy: 20, used: 0.47 }).room, 0, "a full CPU");
  // Two loops that read the machine together: one stage between them, and none at the next look.
  const got = [1, 2].map(() => takeSlot({ dir, budget: 24, fits: light.fits }));
  assert.deepEqual([got.map(Boolean), box({ busy: 7.8, used: 0.47 }).room], [[true, false], 0]);
  for (const s of [...held, ...got]) s?.release();
});

test("#1685: a start taken after a long dispatch is judged by the machine then, not by the reading the tick began with", () => {
  const homeDir = home(24);
  const dir = slotsDir(homeDir);
  const began = Date.now() - 4 * CPU_WINDOW_MS;
  const shot = { at: began, busy: 5000, idle: 9000, nice: 0, boot: bootId() };
  const keep = (shots) => saveCpu(homeDir, shots, null, { from: began, at: began });
  keep([shot]);
  const loop = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", wf: {}, machine: { home: homeDir, proc: stat(5000 + 300, 9000 + 2100, proc({})) } });
  const slots = loop.takeSlots(loop.machineBox(1), new Map([[1, null]]));
  // While the dispatch reads GitHub, another loop starts a stage, and a whole reading passes with it running.
  const other = takeSlot({ dir, budget: 24, holder: { repo: "o/other" } });
  other.assign({ since: new Date(began + CPU_WINDOW_MS).toISOString() });
  keep([shot, { ...shot, at: began + 2 * CPU_WINDOW_MS, busy: 5100, idle: 9700 }]);
  assert.equal(slots.take(7), 1);
  assert.equal(slots.take(7), 0, "still one start per reading");
  slots.spare();
  other.release();
});

test("#1653: doctor judges the CPU by a running loop's reading, never by an average since a loop stopped hours ago", async () => {
  const { machineChecks } = await import("../scripts/doctor.mjs");
  const load = (ago) => {
    const homeDir = home(24);
    const at = Date.now() - ago;
    saveCpu(homeDir, [{ at, busy: 5000, idle: 9000, nice: 0, boot: bootId() }], { busy: null, newer: 0 }, { from: at, at });
    return machineChecks({ env: {}, local: true, home: homeDir, proc: stat(5000 + 2300, 9000 + 100, proc({})) }).find((c) => c.name === "machine load").status;
  };
  assert.deepEqual([load(CPU_WINDOW_MS + 5000), load(8 * 3600_000)], ["WARN", "PASS"]);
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
  assert.equal(takenSince([{ since: "soon" }, {}], Date.now()), 2, "a holder whose time does not read is not known to have been held through it");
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

test("#1658: niced background work leaves its threads free for a stage; the same threads at normal priority hold it", () => {
  const at = (user, nice, idle, now) => {
    const root = mkdtempSync(join(tmpdir(), "stat-"));
    writeFileSync(join(root, "stat"), `cpu  ${user} ${nice} 0 ${idle} 0 0 0 0 0 0\n`);
    return readCpu({ root, now });
  };
  // 21 of 24 threads at work: 13 of them niced, or none.
  const start = (user, nice) => machineRoom({ running: 1, cap: 24, budget: 24, held: 1, pressure: calm, cpu: cpuRoom(cpuReading(at(0, 0, 0, 0), at(user, nice, 300, CPU_WINDOW_MS), 24), 1, 0) }).room;
  assert.deepEqual([start(800, 1300), start(2100, 0)], [1, 0]);
  // A snapshot an older release's loop left, with no niced time, starts no reading.
  const homeDir = mkdtempSync(join(tmpdir(), "home-"));
  const now = Date.now();
  const window = (shot) => {
    saveCpu(homeDir, [{ busy: 0, idle: 0, at: now - CPU_WINDOW_MS, boot: "b1", ...shot }], {}, { from: now, at: now });
    return cpuWindow({ home: homeDir, root: stat(2100, 300), cpus: 24, now, boot: "b1" }).cpu.busy;
  };
  assert.deepEqual([window({}), window({ nice: 0 })], [null, 21]);
});

test("the CPU room: without /proc/stat (macOS) the counters are the threads' own times; where none read, room is the budget's and the cap's", () => {
  const times = (user, idle) => ({ times: { user, nice: 1, sys: 2, idle, irq: 3 } });
  assert.deepEqual(readCpu({ root: proc({}), now: 7, threads: () => [times(10, 100), times(20, 200)] }), { busy: 42, idle: 300, nice: 2, at: 7 });
  assert.equal(readCpu({ root: proc({}) }), null);
  assert.equal(cpuRoom(cpuReading(null, null, 24), 2, 0), null);
  assert.deepEqual(pick(machineRoom({ running: 2, cap: 24, budget: 24, held: 2, pressure: calm, cpu: null })), [22, false]);
  assert.ok(takeSlot({ dir: slotsDir(home()), budget: 2, fits: cpuFits(null, undefined) }));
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

test("#1784: a stage's take is its host's and every process's below it, and ends with it", () => {
  const root = mkdtempSync(join(tmpdir(), "proc-"));
  // One process: its parent, its own ticks, and those of its ended children.
  const proc = (pid, parent, own, ended = 0, kb = 0) => {
    mkdirSync(join(root, String(pid)), { recursive: true });
    writeFileSync(join(root, String(pid), "stat"), `${pid} (a) b (c) S ${parent} 0 0 0 0 0 0 0 0 0 ${own} 0 ${ended} 0 20 0\n`);
    writeFileSync(join(root, String(pid), "status"), `Name:\ta\nVmRSS:\t${kb + 4096} kB\nRssAnon:\t${kb} kB\nRssFile:\t4096 kB\n`);
  };
  const machine = (busy, idle) => writeFileSync(join(root, "stat"), `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0\n`);
  machine(0, 0);
  proc(10, 1, 100, 0, 1024);
  proc(11, 10, 50, 0, 1024);
  proc(12, 11, 30, 0, 2048);
  proc(20, 1, 5);
  proc(30, 1, 900);
  const before = treeUse([10, 20, 99], { root });
  // 2,400 ticks pass on 24 threads. Stage 10's grandchild ended, and its parent holds what it took; another program is no stage's.
  machine(1000, 1400);
  proc(11, 10, 50, 30 + 170);
  rmSync(join(root, "12"), { recursive: true });
  rmSync(join(root, "20"), { recursive: true });
  proc(30, 1, 1700);
  const after = treeUse([10, 20], { root });
  assert.deepEqual([...stageTakes(before, after, 24)], [[10, { threads: 1.7, bytes: 1024 ** 2 }]]);
  assert.deepEqual([stageTakes(null, after, 24).size, stageTakes(before, before, 24).size, treeUse([], { root })], [0, 0, null]);
});


test("#1784: what a stage takes is learned from whole stages that ended, as many as the budget holds", () => {
  const homeDir = home();
  // A light start, a heavy end: a stage's own minutes, two of 0 threads and two of 2, and 3 GB at its most.
  const stage = [[0, 1], [0, 1], [2, 3], [2, 2]].reduce((was, [threads, gb]) => tally(was, { threads, bytes: gb * GB }), null);
  for (let i = 0; i < 3; i++) addUse(homeDir, stage);
  assert.equal(stageUse(homeDir, 4), null);
  addUse(homeDir, stage);
  assert.deepEqual(stageUse(homeDir, 4), { threads: { mean: 1, variance: 1 }, bytes: { mean: 3 * GB, variance: 0 } });
  // The file keeps the newest: heavier ones take over from the older.
  const heavy = tally(null, { threads: 5, bytes: GB });
  for (let i = 0; i < 2000; i++) addUse(homeDir, heavy);
  assert.deepEqual(stageUse(homeDir, 4).threads, { mean: 5, variance: 0 });
});

test("#1872: use the past day's comparable peaks, reaching back just far enough to fill the budget", (t) => {
  const dir = home(2);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const stage = tally(null, { threads: 1, bytes: GB });
  writeFileSync(useFile(dir), `${JSON.stringify({ ...stage, at: Date.now(), peak: 4 * GB })}\n`, { flag: "a" });
  addUse(dir, stage);
  assert.equal(stageUse(dir, 2), null);
  addUse(dir, { ...stage, peak: 5 * GB });
  t.mock.timers.tick(24 * 3600_000);
  addUse(dir, stage);
  assert.equal(stageUse(dir, 2)?.bytes.mean, 3 * GB);
  addUse(dir, { ...stage, peak: 4 * GB });
  addUse(dir, { ...stage, peak: 7 * GB });
  assert.equal(stageUse(dir, 2).bytes.mean, 4 * GB);
});

test("#1916: a light stage fits beside its own work where a heavy stage does not", () => {
  const dir = home(2);
  const light = { repo: "o/a", stage: "work" };
  const heavy = { repo: "o/b", stage: "work" };
  const review = { ...light, stage: "review" };
  for (let i = 0; i < 2; i++) {
    addUse(dir, { ...light, ...tally(null, { threads: 1, bytes: 2 * GB }) });
    addUse(dir, { ...heavy, ...tally(null, { threads: 1, bytes: 8 * GB }) });
    addUse(dir, { ...review, ...tally(null, { threads: 1, bytes: GB }) });
  }
  const use = stageUse(dir, 2);
  const cpu = { busy: 1, idle: 3, from: 0, at: CPU_WINDOW_MS };
  const beside = (next) => cpuRoom(cpu, 1, 0, { use, next, cpus: 4, holders: [light], memory: { available: 4 * GB, keep: 0 } });
  const room = beside(light);
  assert.equal(room.starts, 1);
  assert.equal(beside(heavy).starts, 0);
  assert.equal(beside(review).peak.mean, GB);
  assert.equal(cpuFits(room, cpu.from)([{ ...heavy, since: new Date(0).toISOString() }]), false);
});

test("#1927 a refresh uses its repository's history both as a start and as a holder", () => {
  const dir = home(2);
  const next = { repo: "o/r", stage: "refresh" };
  const sample = { ...next, ...tally(null, { threads: 1, bytes: GB }) };
  addUse(dir, { ...sample, repo: "o/b", peak: 7 * GB });
  addUse(dir, sample);
  const room = () => cpuRoom({ busy: 0, idle: 4, from: 0, at: CPU_WINDOW_MS }, 1, 0, {
    use: stageUse(dir, 2), next, cpus: 4, holders: [next], memory: { available: 2 * GB, keep: 0 },
  });
  assert.equal(room().starts, 0);
  addUse(dir, sample);
  assert.equal(room().starts, 1);
});

test("#1927 the first refresh cannot use a stage's exception to the memory reserve", () => {
  const use = { threads: { mean: 1, variance: 0 }, bytes: { mean: 2 * GB, variance: 0 } };
  const room = cpuRoom({ busy: 0, idle: 4, from: 0, at: CPU_WINDOW_MS }, 0, 0, { use, next: { stage: "refresh" }, cpus: 4, memory: { available: 5 * GB, keep: 4 * GB } });
  assert.equal(room.starts, 0);
});

test("#1927 a refresh holds a machine place but leaves the Objective cap to a returning review", () => {
  const dir = slotsDir(home());
  const repo = "o/r";
  takeSlot({ dir, budget: 2, holder: { repo, issue: 1, idle: true, cap: 1 } });
  takeSlot({ dir, budget: 2, holder: { repo, stage: "refresh" } });
  assert.equal(placeTaken({ repo, issue: 1, dir, budget: 2 }), false);
});

test("#1916: work reserves the peak of a heavier review from the start until the handoff", () => {
  const work = { repo: "o/a", stage: "work" };
  const cost = (gb) => ({ threads: { mean: 1, variance: 0 }, bytes: { mean: gb * GB, variance: 0 } });
  const use = { ...cost(4), byStage: new Map([["o/a:work", cost(3)], ["o/a:review", cost(5)]]) };
  const cpu = { busy: 0, idle: 24, from: 0, at: CPU_WINDOW_MS };
  const room = cpuRoom(cpu, 0, 0, { use, next: work, cpus: 24, memory: { available: 41 * GB, keep: 0 } });
  assert.equal(room.starts, 8);
  assert.equal(cpuFits(room, cpu.from)(Array(8).fill(work)), false);
});

test("a stage above its own average peak leaves no credit toward another stage's peak", () => {
  const next = { repo: "o/heavy", stage: "work" };
  const light = { threads: { mean: 1, variance: 0 }, bytes: { mean: GB, variance: 0 } };
  const use = { ...light, byStage: new Map([["o/heavy:work", { ...light, bytes: { mean: 7.6 * GB, variance: 0 } }]]) };
  const holders = [{ ...next, use: { threads: 1, bytes: 31 * GB, at: 0 } }];
  const memory = { available: 5.5 * GB, keep: 4 * GB };
  const room = cpuRoom({ busy: 1, idle: 23, from: 0, at: CPU_WINDOW_MS }, 1, 0, { use, next, cpus: 24, holders, memory });
  assert.equal(room.starts, 0);
});

test("#1784: as many stages start as the threads, the memory and the loop's own limit carry; with nothing measured, one per reading", () => {
  // Sixteen of them take 16 threads, and 8 more in their worst minutes; one that never varies is carried 24 times.
  assert.deepEqual([carries(24, { mean: 1, variance: 1 }), carries(24, { mean: 1, variance: 0 }), carries(0, { mean: 1, variance: 1 }), carries(-5, { mean: 1, variance: 1 })], [16, 24, 0, 0]);
  const even = { threads: { mean: 1, variance: 1 }, bytes: { mean: 2 * GB, variance: 0 } };
  const at = 60_000;
  // `each`: what every held stage says it takes now; `quiet`: those that say nothing.
  const room = (busy, held, { newer = 0, each = [1, 2], quiet = 0, available = 100, use = even, left = null, running = held } = {}) => {
    const holders = Array.from({ length: held }, (_, i) => ({ file: `s${i}`, since: new Date(0).toISOString(), ...(i < held - quiet ? { use: { threads: each[0], bytes: each[1] * GB, at } } : {}) }));
    const mine = { running, left: left === null ? null : left * GB, files: new Set(holders.slice(0, running).map((h) => h.file)) };
    return cpuRoom({ busy, idle: 24 - busy, from: 0, at }, held, newer, { use, cpus: 24, holders, memory: { available: available * GB, keep: 4 * GB }, mine });
  };
  const starts = (...a) => room(...a).starts;
  // Four run: twelve more start together, and beside twelve just started none does.
  assert.deepEqual([starts(4, 4), starts(4, 16, { newer: 12 }), starts(4, 10, { newer: 6 })], [12, 0, 6]);
  // Ten stages take little now beside a build of 7 threads: the build's are not theirs, nor are those of a stage that says nothing.
  assert.deepEqual([starts(8, 10, { each: [0.1, 1] }), starts(8, 10, { each: [0.8, 1] }), starts(8, 10, { each: [1, 1], quiet: 8 })], [1, 6, 1]);
  // Ten GB free over what is kept: five stages at their most. Those that run at half of theirs will take the rest first.
  assert.deepEqual([starts(4, 4, { available: 14 }), starts(4, 4, { available: 14, each: [1, 1] })], [5, 3]);
  // The loop's own limit leaves room for two more, whatever the machine has.
  assert.deepEqual([starts(4, 4, { left: 4 }), starts(4, 4, { left: 4, running: 1 }), starts(4, 4, { left: 0, newer: 1 })], [2, 2, 0]);
  assert.deepEqual([room(4, 4), room(4, 4, { available: 14 }), room(4, 4, { left: 4 }), room(4, 4, { use: null })].map((r) => r.by), ["threads", "memory", "limit", null]);
  // Full, one starts per reading as before; so with nothing measured.
  assert.deepEqual([starts(16, 16), starts(4, 4, { use: null }), starts(4, 4, { use: null, newer: 1 })], [1, 1, 0]);
  const fits = (n) => cpuFits(room(4, 4), 0)(Array.from({ length: n }, () => ({ since: new Date().toISOString() })));
  assert.deepEqual([fits(15), fits(16)], [true, false], "a loop that read before another's starts takes no slot past what the machine carries");
});

test("an empty machine starts one stage even when the reserve leaves less than its average peak", () => {
  const use = { threads: { mean: 1, variance: 0 }, bytes: { mean: 1.8 * GB, variance: 0 } };
  const empty = (available) => {
    const cpu = cpuRoom({ busy: 0, idle: 24, from: 0, at: CPU_WINDOW_MS }, 0, 0, { use, cpus: 24, memory: { available, keep: 4 * GB } });
    return machineRoom({ running: 0, held: 0, cap: 4, budget: 4, pressure: { ...calm, memAvailable: available }, cpu });
  };
  const small = empty(5.5 * GB);
  assert.equal(small.room, 1);
  assert.equal(cpuFits(small.cpu, 0)([]), true);
  assert.equal(empty(3 * GB).room, 1, "even below the reserve");
});

test("an idle loop gets its first stage under its own memory limit while another loop runs", () => {
  const use = { threads: { mean: 1, variance: 0 }, bytes: { mean: 2 * GB, variance: 0 } };
  const mine = { running: 0, left: GB, files: new Set() };
  const room = cpuRoom({ busy: 1, idle: 23, from: 0, at: CPU_WINDOW_MS }, 1, 0, { use, cpus: 24, mine });
  assert.equal(room.starts, 1);
});

test("#1833: past what fits at once, a stage starts only while memory holds each at the average of the most one held; short of threads alone, one per reading", () => {
  const at = CPU_WINDOW_MS;
  // One in two holds 1 GB at its most, the other 5; each held here takes 1 now.
  const heavy = { threads: { mean: 1, variance: 0 }, bytes: { mean: 3 * GB, variance: (2 * GB) ** 2 } };
  const room = (held, { available = 100, left = null, running = held, use = heavy, busy = 4 } = {}) => {
    const holders = Array.from({ length: held }, (_, i) => ({ file: `s${i}`, since: new Date(0).toISOString(), use: { threads: 1, bytes: GB, at } }));
    return cpuRoom({ busy, idle: 24 - busy, from: 0, at }, held, 0, { use, cpus: 24, holders, memory: { available: available * GB, keep: 4 * GB }, mine: { running, left: left === null ? null : left * GB, files: new Set(holders.slice(0, running).map((h) => h.file)) } });
  };
  const got = (...a) => (({ starts, full }) => [starts, full])(room(...a));
  // 26 GB are the stages' own: eight at their average. The seventh finds room for one more, the eighth for none.
  assert.deepEqual([got(7, { available: 23 }), got(8, { available: 22 })], [[1, null], [0, "memory"]]);
  // The same under the loop's own limit, on a machine with room; another loop may still start there.
  assert.deepEqual([got(7, { left: 19 }), got(8, { left: 18 }), room(8, { left: 18 }).carried > 0], [[1, null], [0, "limit"], true]);
  assert.deepEqual([got(23, { available: 200, busy: 23 }), got(24, { available: 200, busy: 23 }), got(8, { available: 5, use: null })], [[1, null], [1, null], [1, null]]);
  // Two loops that read at once: the second to take a slot finds the first's, though it read before.
  const fits = (n) => cpuFits(room(7, { available: 23 }), at)(Array.from({ length: n }, () => ({ since: new Date(0).toISOString() })));
  assert.deepEqual([fits(7), fits(8)], [true, false]);
  const box = (running) => machineRoom({ running, cap: 24, budget: 24, held: 8, pressure: calm, cpu: room(8, { available: 22, running }) });
  assert.deepEqual([box(8).room, box(8).places, box(0).room, box(0).force], [0, 0, 0, false]);
});

test("#1784: the memory left to a loop is its lowest limit's, less what is used and not only cached", () => {
  const cgroups = mkdtempSync(join(tmpdir(), "cg-"));
  const root = mkdtempSync(join(tmpdir(), "proc-"));
  mkdirSync(join(root, "self"));
  const group = (path, max, current, cache) => {
    mkdirSync(join(cgroups, path), { recursive: true });
    for (const [name, text] of [["memory.max", max], ["memory.current", current], ["memory.stat", `anon 1\ninactive_file ${cache / 4}\nactive_file ${(3 * cache) / 4}`]]) writeFileSync(join(cgroups, path, name), `${text}\n`);
  };
  group("slice", 8 * GB, 5 * GB, GB);
  group("slice/loop", "max", 2 * GB, 0);
  group("free", "max", 2 * GB, 0);
  const left = (path) => {
    writeFileSync(join(root, "self", "cgroup"), `0::/${path}\n`);
    return groupMemory({ root, cgroups });
  };
  assert.deepEqual([left("slice/loop"), left("free"), groupMemory({ root: join(root, "none"), cgroups })], [4 * GB, null, null]);
});

test("#1801: a stage that only waits for its checks leaves its slot to another, and counts again once it works", async () => {
  const homeDir = home(1);
  const dir = slotsDir(homeDir);
  const usage = join(homeDir, "usage");
  mkdirSync(usage);
  const loop = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", wf: {}, machine: { home: homeDir } });
  const running = new Map();
  const slots = loop.takeSlots({ room: 0, budget: 1, dir }, running);
  slots.take(1, { force: true });
  slots.start(7, "review", () => new Promise(() => {}));
  assert.deepEqual([loop.workingHere(running), takeSlot({ dir, budget: 1 })], [1, null]);
  // As the loop's own launch has it: its end is a promise, the stage's marks are read beside it.
  let end;
  writeFileSync(join(usage, STAGE_RECORD), "{}");
  writeFileSync(join(usage, STAGE_IDLE), "");
  loop.children = new Set();
  loop.opts = {};
  loop.stageEnded = () => ({ exit: "waiting" });
  const ended = loop.awaitStage(usage, { issue: 7, stage: "review", pid: process.pid }, new Promise((r) => (end = r)), {});
  const other = takeSlot({ dir, budget: 1, holder: { repo: "o/x" } });
  const taken = (budget) => placeTaken({ repo: "o/r", issue: 7, dir, budget });
  assert.deepEqual([taken(1), taken(2)], [true, false]);
  other.assign({ repo: "o/r" });
  assert.equal(taken(2), true, "its loop's own cap of one stage");
  assert.deepEqual([loop.workingHere(running), working(slotHolders(dir)).length, slotHolders(dir).length], [0, 1, 2]);
  assert.equal(takeSlot({ dir, budget: 1 }), null);
  rmSync(join(usage, STAGE_IDLE));
  loop.noteIdle(usage, 7);
  assert.deepEqual([loop.workingHere(running), working(slotHolders(dir)).length], [1, 2]);
  other.release();
  rmSync(join(usage, STAGE_RECORD));
  for (const check of loop.stageChecks) check();
  end();
  assert.equal((await ended).exit, "waiting");
});

/** Two loops on a machine of `stages` places, `a` and `b`, each running `runs` stages: each one's slots, and its loop. */
const twoLoops = (stages, runs, load = {}) => {
  const homeDir = home(stages);
  const root = proc(load);
  const [a, b] = ["o/a", "o/b"].map((repoFull) => {
    const loop = Object.assign(Object.create(Local.prototype), { repoFull, wf: {}, machine: { home: homeDir, proc: root }, limitHold: () => null });
    const running = new Map();
    const slots = loop.takeSlots(loop.machineBox(0), running);
    const ends = [];
    slots.take(runs[repoFull], { force: true });
    for (let n = 1; n <= runs[repoFull]; n += 1) slots.start(n, "work", () => new Promise((r) => ends.push(r)));
    return { loop, slots, end: async () => (ends.shift()(), await new Promise(setImmediate)) };
  });
  return { a, b, dir: slotsDir(homeDir) };
};
const P0 = { issue: 5, kind: "work", priority: 0 };

function fullCpu(t, load) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { a, b } = twoLoops(4, { "o/a": 1, "o/b": 0 }, load);
  const root = a.loop.machine.proc;
  stat(0, 0, root);
  a.slots.look();
  t.mock.timers.tick(CPU_WINDOW_MS);
  stat(1, 0, root);
  return { a, b };
}

test("#1927 an empty loop gets no refresh start beside a full CPU", (t) => {
  const { b } = fullCpu(t);
  assert.equal(b.loop.machineBox(0, "refresh").room, 0);
});

test("#1917: a full CPU leaves the reading's one start to the waiting P0 review", (t) => {
  const { a, b } = fullCpu(t);
  const review = { ...P0, issue: 6, kind: "review" };
  assert.equal(a.slots.left([review]), 1);
  a.loop.sayReady([review], a.slots);
  assert.equal(b.slots.take(1), 0);
  b.loop.lastStart = Date.now();
  assert.equal(b.slots.left([P0]), 0);
  assert.deepEqual(a.slots.reserve([review, P0]), [review]);
  assert.equal(b.slots.left([P0]), 0);
});

test("#1917: a full CPU cannot hide memory pressure from a P0", (t) => {
  const { a } = fullCpu(t, { mem: 40 });
  assert.equal(a.slots.take(1, { urgent: [P0] }), 0);
});

test("#1917: an idle loop can start its P0 beside a full CPU and a full budget", () => {
  const cpu = cpuRoom({ busy: 24, idle: 0, from: 0, at: CPU_WINDOW_MS }, 1, 0);
  assert.deepEqual(pick(machineRoom({ running: 0, cap: 1, budget: 1, held: 1, pressure: calm, cpu, urgent: true })), [1, true]);
});

test("#1917: even light stages cannot claim a second slot on a full CPU reading", () => {
  const use = { threads: { mean: 1, variance: 0 }, bytes: { mean: GB, variance: 0 } };
  const cpu = { busy: 20, idle: 4, from: 0, at: CPU_WINDOW_MS };
  const room = cpuRoom(cpu, 0, 0, { use, cpus: calm.cpus });
  assert.equal(cpuFits(room, cpu.from)([{ since: new Date(cpu.at).toISOString() }]), false);
});

test("#1917: ordinary work cannot reuse a refused P0 rebase's place on a full CPU", (t) => {
  const { a } = fullCpu(t);
  const pick = (stage) => a.slots.picks([stage], new Set(), new Map()).got;
  assert.equal(pick({ ...P0, kind: "rebase" }), 1);
  assert.equal(pick({ issue: 6, kind: "work", priority: 1 }), 0);
});

test("a chained review keeps its work slot at the review's estimate", async () => {
  const { a, dir } = twoLoops(1, { "o/a": 1, "o/b": 0 });
  const file = a.loop.stagesHere.get(1).slot.file;
  await a.loop.inFlightAs(1, "review", 5);
  const [held] = slotHolders(dir);
  assert.deepEqual([held.file, held.stage], [file, "review"]);
});

test("a waiting heavy stage keeps its turn as memory frees for lighter stages", () => {
  const dir = slotsDir(home());
  const light = { threads: { mean: 1, variance: 0 }, bytes: { mean: 2 * GB, variance: 0 } };
  const use = { ...light, byStage: new Map([["o/a:work", { ...light, bytes: { mean: 8 * GB, variance: 0 } }]]) };
  const cpu = cpuRoom({ busy: 1, idle: 23, from: 0, at: CPU_WINDOW_MS }, 1, 0, { use, cpus: 24, memory: { available: 6 * GB, keep: 0 } });
  noteUrgent({ dir, repo: "o/a", stages: ["work"], issues: [5], until: Date.now() + CPU_WINDOW_MS });
  const waiting = urgentElsewhere({ dir, repo: "o/b", cpu });
  assert.equal(placesBeside({ room: cpu.starts, cpu, waiting, held: 1, budget: 4 }, 0, null, 0).open, 0);
});

test("#1874: a quick loop leaves the next paced start to a ready loop whose tick spans more than a reading", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { a: slow, b: quick } = twoLoops(6, { "o/a": 1, "o/b": 1 });
  stat(100, 2300, slow.loop.machine.proc);
  const ready = ({ loop, slots }, tickMs) => {
    loop.noRoom = [{ issue: 3, priority: 1 }];
    loop.sayReady(loop.readyLeft({ due: [] }), slots, tickMs);
  };
  ready(slow, 2.5 * CPU_WINDOW_MS);
  t.mock.timers.tick(CPU_WINDOW_MS);
  assert.equal(quick.slots.take(1), 1);
  quick.slots.start(2, "work", () => new Promise(() => {}));
  ready(quick, CPU_WINDOW_MS);
  t.mock.timers.tick(CPU_WINDOW_MS);
  const again = quick.slots.take(1);
  t.mock.timers.tick(CPU_WINDOW_MS / 2);
  assert.deepEqual([again, slow.slots.take(1)], [0, 1]);
});

test("a hung loop keeps just one place for at most its measured tick", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { a: slow, b: quick } = twoLoops(4, { "o/a": 1, "o/b": 1 });
  const tickMs = 90_000;
  quick.loop.lastStart = Date.now();
  slow.loop.sayReady([{ issue: 3, priority: 1 }], slow.slots, tickMs);
  t.mock.timers.tick(tickMs - 1);
  assert.equal(quick.slots.left(), 1);
  t.mock.timers.tick(2);
  assert.equal(quick.slots.left(), 2);
});

test("#1825: the next free place goes to a P0 waiting in another loop, though a loop holding none looks first; a P0 of its own is never held for it", async () => {
  const { a, b } = twoLoops(2, { "o/a": 1, "o/b": 1 });
  a.loop.sayReady([P0], a.slots);
  await b.end();
  assert.deepEqual([b.slots.take(1), b.slots.box().leaves, b.slots.box().why.includes("o/a#5")], [0, true, true]);
  // Both wait with a P0: whichever looks first has the place.
  b.loop.sayReady([{ ...P0, issue: 8 }], b.slots);
  assert.deepEqual([b.slots.left([P0]), a.slots.left([P0]), a.slots.left()], [1, 1, 0]);
  assert.equal(a.slots.take(1, { urgent: [P0] }), 1);
  // A loop's own P0 takes a place, and its other work leaves one for the other loop's.
  const roomy = twoLoops(5, { "o/a": 1, "o/b": 1 });
  roomy.a.loop.sayReady([P0], roomy.a.slots);
  assert.deepEqual([roomy.b.slots.left(), roomy.b.slots.take(3, { urgent: [{ ...P0, issue: 8 }] })], [2, 2]);
});

test("#1825: a P0 that cannot start keeps no place: its loop gone, stopping, at its own cap or on a spent account", () => {
  const { a, b, dir } = twoLoops(3, { "o/a": 1, "o/b": 1 });
  const left = (more, stages = [P0]) => {
    a.loop.sayReady([P0], a.slots);
    assert.equal(b.slots.left(), 0);
    const was = { ...a.loop };
    Object.assign(a.loop, more);
    a.loop.sayReady(stages, a.slots);
    Object.assign(a.loop, { stopping: false, wf: was.wf, limitHold: was.limitHold });
    return b.slots.left();
  };
  assert.deepEqual([left({}, []), left({ stopping: true }), left({ wf: { PENDULUM_LOCAL_MAX_CONCURRENT: "1" } }), left({ limitHold: () => "spent" })], [1, 1, 1, 1]);
  // What a loop said ends with its process: another process has its pid now.
  noteUrgent({ dir, repo: "o/a", issues: [5], until: Date.now() + CPU_WINDOW_MS });
  assert.deepEqual(urgentElsewhere({ dir, repo: "o/b" }), [{ repo: "o/a", issue: 5, now: true, last: null }]);
  const [file] = readdirSync(join(dir, "urgent"));
  writeFileSync(join(dir, "urgent", file), JSON.stringify({ pid: process.pid, start: "1", boot: bootId(), repo: "o/a", issues: [5] }));
  assert.deepEqual([b.slots.left(), readdirSync(join(dir, "urgent"))], [1, []]);
});

test("#1825: a stopped loop's P0 keeps no place", async (t) => {
  const { b, dir } = twoLoops(3, { "o/a": 1, "o/b": 1 });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"]);
  t.after(() => child.kill("SIGKILL"));
  mkdirSync(join(dir, "urgent"));
  writeFileSync(join(dir, "urgent", `${child.pid}.o%2Fc.json`), JSON.stringify({ ...processRecord(child.pid), repo: "o/c", issues: [5], own: null, until: Date.now() + CPU_WINDOW_MS }));
  assert.equal(b.slots.left(), 0);
  child.kill("SIGSTOP");
  while (!processStopped(child.pid)) await new Promise(setImmediate);
  assert.equal(b.slots.left(), 1);
});

test("#1825: on a saturated machine, where a waiting P0 finds no place either, a loop holding no stage starts its one", () => {
  const { a, b } = twoLoops(4, { "o/a": 1, "o/b": 0 }, { mem: 40 });
  a.loop.sayReady([P0], a.slots);
  assert.deepEqual([a.slots.left([P0]), b.slots.take(1)], [0, 1]);
  // Held through a dispatch that did not start its pick, the slot goes to the loop's due review.
  b.slots.reclaim();
  assert.equal(b.slots.left(), 1);
});

test("#1874: on a saturated machine that runs no stage, the loops still take turns for the first one", () => {
  const { a, b } = twoLoops(4, { "o/a": 0, "o/b": 0 }, { mem: 40 });
  b.loop.lastStart = 1;
  a.loop.sayReady([{ ...P0, labels: [] }], a.slots);
  assert.deepEqual([b.slots.left(), a.slots.left()], [0, 1]);
});

test("#1825: the place left for a P0 comes off the machine's free ones, not off what the loop's own cap leaves it", () => {
  const { a, b } = twoLoops(6, { "o/a": 1, "o/b": 1 });
  a.loop.sayReady([P0], a.slots);
  b.loop.wf = { PENDULUM_LOCAL_MAX_CONCURRENT: "2" };
  assert.equal(b.slots.left(), 1);
});

test("#1825: a P0 that has its slot keeps no second place", () => {
  const { a, b } = twoLoops(5, { "o/a": 1, "o/b": 1 });
  a.loop.sayReady([P0, { ...P0, issue: 6 }], a.slots);
  assert.equal(b.slots.left(), 1);
  a.slots.take(1, { urgent: [P0] });
  assert.deepEqual([b.slots.left(), b.loop.machineBox(1).waiting], [1, [{ repo: "o/a", issue: 6, now: true, last: a.loop.lastStart }]]);
});

test("#1825: a loop with no room under its own memory limit keeps a place only while the pace would give it one", () => {
  const { a, dir } = twoLoops(5, { "o/a": 1, "o/b": 1 });
  const use = { threads: { mean: 1, variance: 0 }, bytes: { mean: GB, variance: (GB / 2) ** 2 } };
  // 2.2 GB hold two stages at their average, and one at its worst; one GB holds the one that runs.
  const cpu = (newer, left = 2.2) => cpuRoom({ busy: 2, idle: 22, from: 0, at: CPU_WINDOW_MS }, 2, newer, { use, cpus: 24, memory: { available: 14 * GB, keep: 4 * GB }, mine: { running: 1, left: left * GB, files: new Set() } });
  assert.deepEqual([cpu(1).own, cpu(1).starts, cpu(1).carried], [0, 0, 5]);
  const now = (left) => {
    a.loop.sayReady([P0], { look: () => ({ capLeft: 4, cpu: cpu(1, left) }) });
    return [1, 0].map((newer) => urgentElsewhere({ dir, repo: "o/b", cpu: cpu(newer) })[0].now);
  };
  assert.deepEqual([now(2.2), now(1)], [[false, true], [false, false]]);
});

test("#1825: a loop started again in its process keeps no place while its start waits", async () => {
  const { a, b } = twoLoops(3, { "o/a": 1, "o/b": 1 });
  a.loop.sayReady([P0], a.slots);
  let left;
  a.loop.startVariables = async () => {
    left = b.slots.left();
    throw new Error("unread");
  };
  await assert.rejects(a.loop.init({ serve: true }));
  assert.equal(left, 1);
});

test("#1833: with no memory for one more stage, even a loop holding none waits and no CPU reading can open a place", () => {
  const { a, b } = twoLoops(4, { "o/a": 1, "o/b": 0 }, { availGb: 5 });
  const { home: homeDir, proc: root } = a.loop.machine;
  for (let i = 0; i < 4; i++) addUse(homeDir, tally(null, { threads: 1, bytes: 3 * GB }));
  stat(100, 2300, root);
  const now = Date.now();
  saveCpu(homeDir, [{ at: now - CPU_WINDOW_MS - 1000, busy: 0, idle: 0, nice: 0, boot: bootId() }], { starts: 1 }, { from: 0, at: 0 });
  a.loop.sayReady([P0], a.slots);
  // One of the 5 GB is the stages' own, and one takes 3.
  assert.deepEqual([a.slots.take(1, { urgent: [P0] }), a.slots.opens(), a.slots.box().cpu.full], [0, null, "memory"]);
  assert.equal(b.slots.take(1), 0);
  // 10 GB hold three: the reading paces the third.
  fakeProc(root, { availGb: 14 });
  const roomy = a.loop.machineBox(1);
  assert.deepEqual([roomy.cpu.full, roomy.saturated], [null, false]);
});

test("#1839: what a stage let go of since its last measure is no room for another; one whose host ended holds nothing", () => {
  const { a } = twoLoops(4, { "o/a": 0, "o/b": 0 }, { availGb: 8 });
  const { home: homeDir, proc: root } = a.loop.machine;
  for (let i = 0; i < 4; i++) addUse(homeDir, tally(null, { threads: 1, bytes: 3 * GB }));
  stat(100, 2300, root);
  const at = Date.now();
  saveCpu(homeDir, [{ at: at - CPU_WINDOW_MS - 1000, busy: 0, idle: 0, nice: 0, boot: bootId() }], { starts: 1 }, { from: 0, at: 0 });
  // Measured at 6 GB. 4 GB are left to stages now, which take 3 each.
  const slot = takeSlot({ dir: slotsDir(homeDir), budget: 4, holder: { repo: "o/b", issue: 1 } });
  slot.assign({ since: new Date(at - 2 * CPU_WINDOW_MS).toISOString(), use: { threads: 0, bytes: 6 * GB, host: 77, at } });
  const spare = (gb) => {
    const dir = join(root, "77");
    rmSync(dir, { recursive: true, force: true });
    if (gb !== null) {
      mkdirSync(dir);
      writeFileSync(join(dir, "stat"), "77 (a) S 1 0 0 0 0 0 0 0 0 0 5 0 0 0 20 0\n");
      writeFileSync(join(dir, "status"), `RssAnon:\t${gb * 1024 ** 2} kB\n`);
    }
    return a.loop.machineBox(0).cpu.spare;
  };
  assert.deepEqual([spare(6), spare(1), spare(null)], [1, 0, 0]);
});
