// One machine's room for Pendulum's local stages, shared by every local loop on it (serve and run, any repository, any
// harness login): the machine's stage budget, the slots its loops hold against it, and how loaded the machine is now.
// Both live under the user's ~/.cache/pendulum, which no sandbox may write:
//   machine.json   {"stages": N}: the budget, set once per machine; without it, from the machine's size (defaultStages);
//                  beside it the machine's limits (machineLimits): when it counts as saturated, and how long a usage
//                  limit with no reset passes an account over
//   slots/         numbered slots, each a file <slot>.<generation>.json: its holder's process record (pid, start time,
//                  boot) and what it runs (repository, issue, stage), or {"free": true} once let go; either with `ran`,
//                  the CPU time and run time of the stages the slot's last holder ran (stageDemand)
// Three things admit a start (machineRoom), each read from the machine: its load now (saturation), one start per
// reading of that load (CPU_WINDOW_MS), and the stages its threads fit by the CPU the stages here used (stageDemand).
// A slot's highest generation says who holds it. Taking a slot is creating its next generation, which the file system
// lets exactly one loop do (a hard link, refused when the name exists), so two loops never hold one slot. A slot frees
// itself when its holder dies: a record whose process is gone (another boot, no such pid, or a pid whose start time
// differs) holds nothing, so a crash, a SIGKILL or a reboot leaves nothing held. The highest generation is never
// removed (a name removed could be taken again by a loop that read the slot before), only the generations below it.
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { availableParallelism, homedir, loadavg, totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { writeNew } from "./fsafe.mjs";
import { SPENT_GUESS_MS } from "./holds.mjs";
import { GUESS_MAX_HOURS, guessHoursValid } from "./inputs.mjs";
import { processRecord, sameProcess, startTime } from "./proc.mjs";

const GB = 2 ** 30;

/** Where the machine's budget setting and its slots live. */
export const machineFile = (home = homedir()) => join(home, ".cache", "pendulum", "machine.json");
export const slotsDir = (home = homedir()) => join(home, ".cache", "pendulum", "slots");

/**
 * The budget a machine gets without a setting: one stage per CPU thread, at least 1 (#908): a stage taken to use one
 * thread, until the stages that ran here say what one uses (stageDemand, which machineRoom then holds the budget to).
 * A stage spends most of its time waiting on its model or on GitHub, using no CPU, so the earlier quarter of the
 * threads and one stage per 8 GB (no measurement behind either) held starts on a machine with room. This number bounds
 * no burst (#1361: at 24 it let 14 stages start inside one minute's CPU reading, and their checks then ran the machine
 * at a load of 50 to 60): the pace of starts does (CPU_WINDOW_MS), and the load holds them (saturation).
 */
export const defaultStages = ({ cpus = availableParallelism() } = {}) => Math.max(1, Math.floor(cpus));

/**
 * The machine's stage budget: `{stages, from: "setting" | "default", file, cpus, memBytes, problem?}`. A setting that
 * cannot be read or is no positive whole number gives the default, with `problem` saying why.
 */
export function machineBudget({ home = homedir(), cpus = availableParallelism(), memBytes = totalmem() } = {}) {
  const fallback = { stages: defaultStages({ cpus, memBytes }), from: "default", file: machineFile(home), cpus, memBytes };
  const { data, problem } = readMachine(home);
  if (problem) return { ...fallback, problem };
  const stages = data?.stages;
  if (stages === undefined) return fallback;
  if (!Number.isSafeInteger(stages) || stages < 1) return { ...fallback, problem: `${fallback.file}: "stages" is not a positive whole number` };
  return { ...fallback, stages, from: "setting" };
}

/** machine.json as `{data}` (null when there is none), or `{problem}` when it cannot be read or is not a JSON object. */
function readMachine(home) {
  const file = machineFile(home);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    return e?.code === "ENOENT" ? { data: null } : { problem: `${file} cannot be read (${e?.code || "error"})` };
  }
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" && !Array.isArray(data) ? { data } : { problem: `${file} is not a JSON object` };
  } catch {
    return { problem: `${file} is not JSON` };
  }
}

/** machine.json's names for PRESSURE's limits (`available_gb` in GB, memAvailable in bytes), each a number above 0. */
const PRESSURE_KEYS = { cpu_psi: "cpuPsi", load: "load", memory_psi: "memPsi", available_gb: "memAvailable" };

/**
 * The machine's limits a person owns, from machine.json beside `stages`: `pressure` (an object of PRESSURE_KEYS's
 * names, each optional) is when the machine counts as saturated (saturation); `guess_hours` (a list of hours, each
 * above 0 and at most inputs.mjs GUESS_MAX_HOURS) is how long automatic account choice passes over an account whose usage limit reported no reset, by how
 * many in a row (holds.mjs SPENT_GUESS_MS). Returns `{pressure, guessMs, from: {pressure, guess}, file, problems}`:
 * a value that is not given, or cannot be used (named in `problems`), is Pendulum's default.
 */
export function machineLimits({ home = homedir() } = {}) {
  const file = machineFile(home);
  const { data, problem } = readMachine(home);
  const problems = problem ? [problem] : [];
  const pressure = { ...PRESSURE };
  const from = { pressure: "default", guess: "default" };
  const given = data?.pressure;
  if (given !== undefined && (!given || typeof given !== "object" || Array.isArray(given))) problems.push(`${file}: "pressure" is not an object`);
  else if (given) {
    for (const [k, v] of Object.entries(given)) {
      const to = Object.hasOwn(PRESSURE_KEYS, k) ? PRESSURE_KEYS[k] : null;
      if (!to) problems.push(`${file}: "pressure" has no limit "${k}" (${Object.keys(PRESSURE_KEYS).join(", ")})`);
      else if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) problems.push(`${file}: "pressure.${k}" is not a number above 0`);
      else {
        pressure[to] = to === "memAvailable" ? v * GB : v;
        from.pressure = "setting";
      }
    }
  }
  let guessMs = SPENT_GUESS_MS;
  const hours = data?.guess_hours;
  if (hours !== undefined) {
    if (!guessHoursValid(hours)) problems.push(`${file}: "guess_hours" is not a list of hours, each above 0 and at most ${GUESS_MAX_HOURS}`);
    else {
      guessMs = hours.map((h) => h * 3600_000);
      from.guess = "setting";
    }
  }
  return { pressure: Object.freeze(pressure), guessMs, from, file, problems };
}

/** The limits in force as one line, for doctor: when the machine counts as saturated, and the no-reset guess's steps. */
export function limitsLine({ pressure, guessMs }) {
  const h = (ms) => `${Number((ms / 3600_000).toFixed(2))} h`;
  return `saturated at CPU pressure ${pressure.cpuPsi}% over a minute (without PSI, a load of ${pressure.load} per CPU thread), memory pressure ${pressure.memPsi}%, or under ${gb(pressure.memAvailable)} memory available; a usage limit with no reset passes its account over for ${guessMs.map(h).join(", ")} by how many in a row`;
}

/**
 * The per-loop cap: PENDULUM_LOCAL_MAX_CONCURRENT when it is a positive whole number, else the machine's budget. The
 * budget binds every loop whatever its cap.
 */
export function loopCap(setting, budget) {
  const n = Number.parseInt(setting, 10);
  return Number.isFinite(n) && n > 0 ? n : budget;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/**
 * Whether a slot's holder is gone: proc.mjs sameProcess; where that cannot tell (no boot id), whether its pid runs at all
 * and, when both start times read, whether that pid started when the record says.
 */
const holderGone = (rec) => {
  const same = sameProcess(rec);
  if (same !== null) return !same;
  const pid = Number(rec?.pid);
  if (!Number.isInteger(pid) || pid <= 1 || !alive(pid)) return true;
  const now = startTime(pid);
  return !!now && /^\d+$/.test(String(rec.start ?? "")) && now !== String(rec.start);
};

const SLOT = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.json$/;
const slotName = (slot, gen) => `${slot}.${gen}.json`;

/** A dot file older than this is a killed writer's leftover: far longer than any take stalls (a stopped or suspended loop). */
const STALE_DOT_MS = 10 * 60_000;
/** A slot file that does not parse counts as held this long after it was written, then as free. */
const UNPARSED_HELD_MS = 5 * 60_000;
/** A slot file of the one-file-per-holder layout, <pid>-<nonce>.json: removed once its pid has ended, never counted. */
const OLD_SLOT = /^(\d+)-[0-9a-f]+\.json$/;

/**
 * The slot files in `dir`: a Map of slot number to its generations, highest first. When `reap`, a dot file older than
 * STALE_DOT_MS and an OLD_SLOT file whose pid has ended are removed.
 */
function slotFiles(dir, reap) {
  const by = new Map();
  for (const name of readdirSync(dir)) {
    const old = OLD_SLOT.exec(name);
    if (name.startsWith(".") || old) {
      try {
        if (reap && (old ? !alive(Number(old[1])) : Date.now() - statSync(join(dir, name)).mtimeMs > STALE_DOT_MS)) rmSync(join(dir, name), { force: true });
      } catch {
        // gone already, or this process may not remove it
      }
      continue;
    }
    const m = SLOT.exec(name);
    if (!m) continue;
    const slot = Number(m[1]);
    by.set(slot, [...(by.get(slot) || []), Number(m[2])]);
  }
  for (const gens of by.values()) gens.sort((a, b) => b - a);
  return by;
}

/** A slot that counts as held without a record of its holder: its file cannot be read, or does not parse yet. */
const UNKNOWN = Object.freeze({ unknown: true });

/**
 * A slot file's content: its record or `{free: true}`; undefined when the file is gone (a higher generation replaced
 * it). UNKNOWN when it cannot be read, or does not parse and is younger than UNPARSED_HELD_MS: every slot file is
 * written whole, so such a file is no loop's and frees once it is older; until then no loop takes the slot over it.
 */
const readSlot = (file) => {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    return e?.code === "ENOENT" ? undefined : UNKNOWN;
  }
  try {
    const rec = JSON.parse(raw);
    if (rec && typeof rec === "object") return rec;
  } catch {
    // judged by its age below
  }
  try {
    return Date.now() - statSync(file).mtimeMs < UNPARSED_HELD_MS ? UNKNOWN : { free: true };
  } catch (e) {
    return e?.code === "ENOENT" ? undefined : UNKNOWN;
  }
};

/** Whether a slot's content holds it: UNKNOWN, or a record whose holder still runs. */
const holds = (rec) => rec === UNKNOWN || (!!rec && !rec.free && !holderGone(rec));

/** Remove a slot's generations below its highest: none of them says anything any more. */
const dropBelow = (dir, slot, gens) => {
  for (const gen of gens.slice(1)) {
    try {
      rmSync(join(dir, slotName(slot, gen)), { force: true });
    } catch {
      // this process may not remove it: a lower generation is never read
    }
  }
};

/**
 * The slots held on this machine now, by slot number: each live holder's record with its `file` and `slot` (a slot held
 * without a readable record has only those two). A slot whose holder is gone holds nothing; when `reap`, the
 * generations below each slot's highest are removed, as are a killed writer's dot files. A slot whose highest
 * generation keeps moving while it is read counts as held. Doctor reads with `reap` false and removes nothing.
 */
export function slotHolders(dir = slotsDir(), { reap = true } = {}) {
  let by;
  try {
    by = slotFiles(dir, reap);
  } catch {
    return [];
  }
  const out = [];
  for (const [slot, listed] of [...by].sort((a, b) => a[0] - b[0])) {
    let gens = listed;
    let file = null;
    let rec;
    for (let look = 0; look < 5 && gens?.length; look += 1) {
      file = join(dir, slotName(slot, gens[0]));
      rec = readSlot(file);
      if (rec !== undefined) break;
      // a loop took this slot's next generation since the listing: list it again
      gens = slotFiles(dir, false).get(slot);
    }
    if (!gens?.length) continue;
    if (rec === undefined) rec = UNKNOWN;
    if (reap) dropBelow(dir, slot, gens);
    if (holds(rec)) out.push(rec === UNKNOWN ? { file, slot } : { ...rec, file, slot });
  }
  return out;
}

let self = null;
/** This process's record, read once: its pid, start time and boot. */
const selfRecord = () => (self ??= processRecord(process.pid));

/** A dot file beside slot file `file` to write it whole in: readers skip dot files. */
const tempFor = (file) => join(dirname(file), `.${basename(file)}.${randomBytes(4).toString("hex")}`);

/**
 * Write `rec` whole to a dot file beside `file` and `place` it (rename or link). A take stalled past STALE_DOT_MS finds
 * its dot file removed (ENOENT): it writes it again and places it once more.
 */
const viaDot = (file, rec, place) => {
  for (let tries = 0; ; tries += 1) {
    const tmp = tempFor(file);
    writeNew(tmp, JSON.stringify(rec));
    try {
      return place(tmp);
    } catch (e) {
      if (e?.code !== "ENOENT" || tries > 0) throw e;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
};

/** Replace a slot file whole: a dot file first, renamed into place, so a reader never sees half of one. */
const writeSlot = (file, rec) => viaDot(file, rec, (tmp) => renameSync(tmp, file));

/**
 * Free every slot in `dir` this process holds (its pid, start time and boot): after it started again on a new release
 * in this same process (local.mjs restartOn), what its earlier image held is no one's. Returns how many it freed.
 */
export function freeOwnSlots(dir = slotsDir()) {
  const me = selfRecord();
  let n = 0;
  for (const h of slotHolders(dir)) {
    if (!h.file || Number(h.pid) !== me.pid || String(h.start) !== String(me.start) || h.boot !== me.boot) continue;
    writeSlot(h.file, freed(h));
    n += 1;
  }
  return n;
}

/** Create slot file `file` whole, only if no file has that name: true when this call created it. */
const linkSlot = (file, rec) =>
  viaDot(file, rec, (tmp) => {
    try {
      linkSync(tmp, file);
      return true;
    } catch (e) {
      if (e?.code === "EEXIST") return false;
      throw e;
    }
  });

/**
 * Take slot `slot` for `rec` when nobody holds it: its file, or null when a live holder has it. The slot's next
 * generation is created only if no file has that name, so of loops taking it at once exactly one creates it. When a
 * higher generation turns up after (this loop read a listing older than a generation since removed), the new file is
 * withdrawn and the slot read again. The new record keeps what the slot's last holder ran (`ran`), which `rec` gets too.
 */
function claimSlot(dir, slot, rec) {
  for (let look = 0; look < 8; look += 1) {
    const gens = slotFiles(dir, false).get(slot) || [];
    delete rec.ran;
    if (gens.length) {
      const cur = readSlot(join(dir, slotName(slot, gens[0])));
      if (cur === undefined) continue;
      if (holds(cur)) return null;
      if (ranOf(cur)) rec.ran = ranOf(cur);
    }
    const gen = gens.length ? gens[0] + 1 : 0;
    const file = join(dir, slotName(slot, gen));
    if (!linkSlot(file, rec)) continue;
    const now = slotFiles(dir, false).get(slot) || [];
    if (now[0] !== gen) {
      rmSync(file, { force: true });
      continue;
    }
    dropBelow(dir, slot, now);
    return file;
  }
  return null;
}

/**
 * How long a start takes to show in the machine's CPU reading, in milliseconds: the window of the reading saturation
 * judges, Linux PSI's avg60 (and the 1-minute load average without PSI), so a reading taken this long after a start
 * holds nothing from before it. One stage starts on the machine per window (machineRoom, takeSlot's `pace`): each
 * start is admitted on a reading that has seen the start before it. Without it every start of a tick, and of every
 * loop's tick inside the window, was admitted on one reading none of them showed in (#1361).
 */
export const CPU_WINDOW_MS = 60_000;

/**
 * Whether a stage among `holders` (slotHolders) started within `ms` of `now`: its slot was taken for a start (`fresh`)
 * that long ago or less. A time ahead of this clock by less than `ms` counts too; one further ahead is no start's.
 */
export const startedWithin = (holders, ms, now = Date.now()) => ms > 0 && holders.some((h) => h.fresh === true && Math.abs(now - Date.parse(h.since)) < ms);

/** What a slot record says its slot's last holder ran, `{cpuMs, ms}` (takeSlot's release), or null when it says none. */
const ranOf = (rec) => (Number.isFinite(rec?.ran?.cpuMs) && rec.ran.cpuMs >= 0 && Number.isFinite(rec.ran.ms) && rec.ran.ms > 0 ? { cpuMs: rec.ran.cpuMs, ms: rec.ran.ms } : null);

/** A slot let go: free, keeping what `rec` says was run in it. */
const freed = (rec) => ({ free: true, ...(ranOf(rec) ? { ran: ranOf(rec) } : {}) });

/**
 * What a stage uses of this machine's CPU, measured: `{cores, stages}`, the CPU threads a running stage kept busy on
 * average (CPU time over run time, summed over the `stages` slots that say what their last holder ran: stage-host.mjs
 * measures each stage's whole process tree as it ends), or `cores` null when no slot says. A stage's CPU comes minutes
 * after its start (its checks: a type check, a test run), so no reading of the load at a start can count it; what the
 * stages before it used is the measure of what it will (#1361). Linux only: elsewhere no stage is measured.
 */
export function stageDemand(dir = slotsDir()) {
  let by;
  try {
    by = slotFiles(dir, false);
  } catch {
    return demandOf([]);
  }
  return demandOf([...by].map(([slot, gens]) => ranOf(readSlot(join(dir, slotName(slot, gens[0]))))));
}

/** stageDemand over `runs`, each `{cpuMs, ms}` or null. */
export function demandOf(runs) {
  const said = runs.filter(Boolean);
  const ms = said.reduce((n, r) => n + r.ms, 0);
  return { cores: ms > 0 ? said.reduce((n, r) => n + r.cpuMs, 0) / ms : null, stages: said.length };
}

/**
 * The stages `cpus` CPU threads fit at once by what a stage uses (`demand`, stageDemand): as many as keep the threads
 * busy on average and no more, at least 1; null when nothing is measured.
 */
export const stagesThatFit = (demand, cpus) => (demand?.cores > 0 && cpus > 0 ? Math.max(1, Math.floor(cpus / demand.cores)) : null);

/**
 * Take one slot of the machine's budget for this process: a slot handle, or null when the budget is full. When the
 * live slots already reach the budget, none is taken; otherwise the first free slot of 0 .. budget-1 is, and loops
 * taking the last one at once cannot both have it (claimSlot), so one keeps it and the others find the budget full.
 * The live slots are counted again once it is taken: a forced slot at or above the budget counts too, and loops that
 * took two free slots below it at once may together be over the budget, so a loop that finds it over lets its slot go
 * (both may, and then neither runs this tick). `force`: taken whatever the count, as the first free slot of any number
 * (a loop holding no slot always runs one stage). `holder`: what it runs, {repo, issue, stage, cmd}. `afterCount`: a
 * test's hook, run between the first count and the take.
 * `fresh`: the slot is for a stage that starts now (false: one that runs already, taken up by a new loop), which its
 * record says. `pace` (milliseconds, CPU_WINDOW_MS in a loop; 0 for none): none is taken while another slot's stage
 * started within that long (startedWithin), read again once it is taken as the count is, so of loops on this machine
 * that take at once at most one keeps its slot (all may let go, and then none starts this tick). Never with `force`.
 * `release(ran)`: `ran`, the CPU time and run time of the stages it held the slot for ({cpuMs, ms}), stays in the slot's
 * file for stageDemand; without one, what the slot's holder before it ran stays.
 */
export function takeSlot({ dir = slotsDir(), budget, force = false, fresh = true, pace = 0, holder = {}, afterCount = null }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let rec = { ...selfRecord(), ...holder, since: new Date().toISOString(), ...(fresh ? { fresh: true } : {}) };
  const before = force ? [] : slotHolders(dir);
  if (!force && (before.length >= budget || startedWithin(before, pace))) return null;
  afterCount?.();
  let file = null;
  for (let slot = 0; !file && (force || slot < budget); slot += 1) file = claimSlot(dir, slot, rec);
  if (!file) return null;
  const after = force ? [] : slotHolders(dir);
  if (!force && (after.length > budget || startedWithin(after.filter((h) => h.file !== file), pace))) {
    try {
      writeSlot(file, freed(rec));
    } catch {
      // the record still names this process: the slot frees when it ends
    }
    return null;
  }
  let held = true;
  return {
    file,
    /** Name what the slot now runs (an issue and its stage). */
    assign(fields) {
      if (!held) return;
      rec = { ...rec, ...fields };
      try {
        writeSlot(file, rec);
      } catch {
        // the slot still counts; only its label is older
      }
    },
    /** Let the slot go: its file says free (the file stays, the slot's highest generation). */
    release(ran = null) {
      if (!held) return;
      held = false;
      try {
        writeSlot(file, freed(ranOf({ ran }) ? { ran } : rec));
      } catch {
        // the record still names this process, which frees the slot when it ends
      }
    },
  };
}

/**
 * When the machine counts as saturated, so a loop holds new starts: CPU pressure (Linux PSI, `some` avg60, percent of
 * time a runnable task waited for a CPU over the last minute) at or above `cpuPsi`; without PSI, the 1-minute load
 * average at or above `load` per CPU thread; memory pressure (PSI `some` avg10) at or above `memPsi`; or less than
 * `memAvailable` bytes of memory available (Linux MemAvailable). CPU is judged on the minute, since a busy machine's
 * 10-second CPU pressure swings across any threshold from one tick to the next.
 */
export const PRESSURE = Object.freeze({ cpuPsi: 15, load: 0.9, memPsi: 10, memAvailable: 4 * GB });

/** A PSI file's `some` line's average over `window` (avg10 or avg60), a percent; null when it cannot be read. */
const psiSome = (file, window) => {
  try {
    const m = new RegExp(`^some .*\\b${window}=(\\d+(?:\\.\\d+)?)`, "m").exec(readFileSync(file, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
};

/**
 * The machine's load now, read from `root` (Linux's /proc; a test's own directory laid out the same):
 * `{cpuPsi, memPsi, load, cpus, memAvailable}` (cpuPsi CPU pressure's avg60, memPsi memory pressure's avg10), each null
 * where it cannot be read. Without a loadavg file there, the
 * load is Node's (macOS); MemAvailable is read on Linux only, so elsewhere memory is not judged.
 */
export function readPressure({ root = "/proc", cpus = availableParallelism() } = {}) {
  let load = null;
  try {
    load = Number(readFileSync(join(root, "loadavg"), "utf8").trim().split(/\s+/)[0]);
  } catch {
    load = loadavg()[0];
  }
  let memAvailable = null;
  try {
    const kb = /^MemAvailable:\s+(\d+)\s*kB/m.exec(readFileSync(join(root, "meminfo"), "utf8"))?.[1];
    if (kb) memAvailable = Number(kb) * 1024;
  } catch {
    // not Linux
  }
  return { cpuPsi: psiSome(join(root, "pressure", "cpu"), "avg60"), memPsi: psiSome(join(root, "pressure", "memory"), "avg10"), load: Number.isFinite(load) ? load : null, cpus, memAvailable };
}

const pct = (n) => `${Number(n.toFixed(1))}%`;
const gb = (n) => `${(n / GB).toFixed(1)} GB`;

/** The machine's load as one line, for the tick line and doctor. */
export function pressureLine(p) {
  const cpu = p.cpuPsi !== null ? `CPU pressure ${pct(p.cpuPsi)} over a minute` : p.load !== null ? `load ${p.load.toFixed(1)} on ${p.cpus} CPU threads` : "CPU load unknown";
  const mem = [p.memPsi !== null ? `memory pressure ${pct(p.memPsi)}` : "", p.memAvailable !== null ? `${gb(p.memAvailable)} memory available` : ""].filter(Boolean).join(", ");
  return mem ? `${cpu}, ${mem}` : cpu;
}

/** Why the machine is saturated by PRESSURE (`limits`), `{code: "cpu" | "memory", why}`, or null when it is not. */
export function saturation(p, limits = PRESSURE) {
  if (p.cpuPsi !== null ? p.cpuPsi >= limits.cpuPsi : p.load !== null && p.load >= limits.load * p.cpus) {
    return { code: "cpu", why: p.cpuPsi !== null ? `CPU pressure ${pct(p.cpuPsi)} over a minute (at least ${limits.cpuPsi}%)` : `load ${p.load.toFixed(1)} on ${p.cpus} CPU threads (at least ${limits.load} per thread)` };
  }
  if (p.memPsi !== null && p.memPsi >= limits.memPsi) return { code: "memory", why: `memory pressure ${pct(p.memPsi)} (at least ${limits.memPsi}%)` };
  if (p.memAvailable !== null && p.memAvailable < limits.memAvailable) return { code: "memory", why: `${gb(p.memAvailable)} memory available (under ${gb(limits.memAvailable)})` };
  return null;
}

/**
 * How many new stages a loop may start now (resumes count as starts): `{room, force, why, paced, budget, held, pressure, window}`.
 * `running`: the stages this loop holds; `cap`: its own cap (loopCap). Three measures of the machine admit a start:
 * - its load now: none while it is saturated (`limits`, machineLimits's `pressure`);
 * - the start before: one start per CPU_WINDOW_MS on the machine (`starting`: a stage started within it, startedWithin),
 *   so each is admitted on a reading of the load that has seen the one before, and no burst outruns the reading;
 * - what stages use: no more stages at once than the threads fit (`demand`, stagesThatFit), which bounds the CPU of
 *   stages already started that the load does not show yet. `budget` is the machine's, or that number when it is lower.
 * A loop that holds no stage may always start one (`force`), so no loop waits forever behind the others or behind work
 * outside Pendulum: at most one stage for each loop on the machine. `why` says what holds starts, or null; `paced`
 * what holds the starts after this tick's one, when only the pace does.
 */
export function machineRoom({ running, cap, budget: set, held, pressure, limits = PRESSURE, demand = null, starting = false }) {
  const sat = saturation(pressure, limits);
  const fit = stagesThatFit(demand, pressure.cpus);
  const budget = fit !== null && fit < set ? fit : set;
  const free = Math.max(0, budget - held);
  const mine = Math.max(0, cap - running);
  const open = Math.min(free, mine);
  let room = sat || starting ? 0 : Math.min(open, 1);
  const holds = `${held} of ${budget} stage(s) held on this machine${budget < set ? `: its ${pressure.cpus} CPU threads fit ${budget}, at the ${Number(demand.cores.toFixed(1))} a stage here used` : ""}`;
  const pace = "one stage starts on this machine per minute, each on a CPU reading that has seen the one before";
  let why = sat ? `the machine is saturated: ${sat.why}` : free === 0 ? `the machine's budget is full (${holds})` : starting && mine > 0 ? `a stage started on this machine within the last minute (${pace})` : free < mine ? `the machine's budget has room for ${free} more (${holds})` : null;
  const force = running === 0 && room === 0 && mine > 0;
  if (force) {
    room = 1;
    why = `${why}; one stage starts, as this loop holds none`;
  }
  return { room, force, why, paced: room === 1 && !force && open > 1 ? pace : null, budget, held, pressure, window: CPU_WINDOW_MS };
}
