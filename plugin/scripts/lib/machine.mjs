// One machine's room for Pendulum's local stages, shared by every local loop on it (serve and run, any repository, any
// harness login): the machine's stage budget, the slots its loops hold against it, and how loaded the machine is now.
// Both live under the user's ~/.cache/pendulum, which no sandbox may write:
//   machine.json   {"stages": N}: the budget, set once per machine; without it, from the machine's size (defaultStages);
//                  beside it the machine's limits (machineLimits): when it counts as saturated, and how long a usage
//                  limit with no reset passes an account over; and the shell variables a stage may receive (machineEnv)
//   slots/         numbered slots, each a file <slot>.<generation>.json: its holder's process record (pid, start time,
//                  boot) and what it runs (repository, issue, stage), or {"free": true} once let go
//   cpu.json       the machine's CPU counters as its loops read them over the last minute or more (cpuWindow); the
//                  most threads seen busy with the machine not saturated and the fewest above that seen saturated
//                  (saturatedAt); and the last room a loop found (cpuRoom), for doctor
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
import { bootId, processRecord, sameProcess, startTime } from "./proc.mjs";

const GB = 2 ** 30;

/** Where the machine's budget setting and its slots live. */
export const machineFile = (home = homedir()) => join(home, ".cache", "pendulum", "machine.json");
export const slotsDir = (home = homedir()) => join(home, ".cache", "pendulum", "slots");

/**
 * The budget a machine gets without a setting: one stage per CPU thread, at least 1 (#908). What stops new starts on a
 * loaded machine is measured, not guessed: saturation reads CPU and memory pressure (PSI, the load, the memory
 * available) at each tick, and a saturated machine starts nothing new. A stage spends most of its time waiting on its
 * model or on GitHub, using no CPU, so a fixed share of the threads or of memory would hold starts on a machine with
 * room. This number bounds no burst: many stages can start inside one minute's pressure reading (#1361). What bounds one is the CPU the stages held are measured to use (cpuRoom).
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

/**
 * The shell variables this machine lets local stages receive, from machine.json, each key a list of variable names:
 * `env`, the names the repository's PENDULUM_LOCAL_ENV may pass to every stage (lib/local.mjs localEnvNames), and
 * `secrets`, the SOURCEs the worker_secrets setting may read for the worker alone (lib/worker-secrets.mjs
 * localSecretValues). Two lists, so a SOURCE opted in for the worker never reaches every stage through PENDULUM_LOCAL_ENV:
 * a name in `secrets` never passes as PENDULUM_LOCAL_ENV's. The workflow file is repository content and a merged change
 * can name any variable, while machine.json is the person's own, under ~/.cache/pendulum, which no sandbox may write.
 * Returns `{names, secrets, file, problem}`: none for a missing key, and none at all, with `problem` saying why, when
 * either is not a list of variable names.
 */
export function machineEnv({ home = homedir() } = {}) {
  const file = machineFile(home);
  const { data, problem } = readMachine(home);
  if (problem) return { names: [], secrets: [], file, problem };
  const lists = {};
  for (const key of ["env", "secrets"]) {
    const given = data?.[key];
    if (given === undefined) lists[key] = [];
    else if (!Array.isArray(given) || !given.every((n) => typeof n === "string")) return { names: [], secrets: [], file, problem: `${file}: "${key}" is not a list of variable names` };
    else lists[key] = [...new Set(given)];
  }
  return { names: lists.env, secrets: lists.secrets, file, problem: null };
}

/** `env` cut to the variables `names` lists: what a worker-secret read may see of the shell (machineEnv's `secrets`). */
export const onlyNames = (env = {}, names = []) => Object.fromEntries(names.filter((n) => Object.hasOwn(env, n)).map((n) => [n, env[n]]));

/** The limits in force as one line, for doctor: when the machine counts as saturated, and the no-reset guess's steps. */
export function limitsLine({ pressure, guessMs }) {
  const h = (ms) => `${Number((ms / 3600_000).toFixed(2))} h`;
  return `saturated at CPU pressure ${pressure.cpuPsi}% over a minute (without PSI, a load of ${pressure.load} per CPU thread), memory pressure ${pressure.memPsi}%, or under ${gb(pressure.memAvailable)} memory available; a usage limit with no reset passes its account over for ${guessMs.map(h).join(", ")} by how many in a row`;
}

/**
 * The paths under the home directory this machine lets every local stage read beside its own, from machine.json's
 * `read` (a list of paths, each absolute or starting `~/`): every local sandbox hides the home but what a stage needs
 * (lib/local.mjs stageReads, which judges each entry). The person's own file, under ~/.cache/pendulum, which no sandbox
 * may write; read at every stage start, so a change needs no restart. Returns `{entries, file, problem}`: none without
 * the key, and none, with `problem` saying why, when it is not a list of paths.
 */
export function machineRead({ home = homedir() } = {}) {
  const file = machineFile(home);
  const { data, problem } = readMachine(home);
  if (problem) return { entries: [], file, problem };
  const given = data?.read;
  if (given === undefined) return { entries: [], file, problem: null };
  if (!Array.isArray(given) || !given.every((p) => typeof p === "string")) return { entries: [], file, problem: `${file}: "read" is not a list of paths` };
  return { entries: [...new Set(given)], file, problem: null };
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
export const holderGone = (rec) => {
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
    writeSlot(h.file, { free: true });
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
 * withdrawn and the slot read again.
 */
function claimSlot(dir, slot, rec) {
  for (let look = 0; look < 8; look += 1) {
    const gens = slotFiles(dir, false).get(slot) || [];
    if (gens.length) {
      const cur = readSlot(join(dir, slotName(slot, gens[0])));
      if (cur === undefined) continue;
      if (holds(cur)) return null;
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
 * Take one slot of the machine's budget for this process: a slot handle, or null when the budget is full. When the
 * live slots already reach the budget, none is taken; otherwise the first free slot of 0 .. budget-1 is, and loops
 * taking the last one at once cannot both have it (claimSlot), so one keeps it and the others find the budget full.
 * The live slots are counted again once it is taken: a forced slot at or above the budget counts too, and loops that
 * took two free slots below it at once may together be over the budget, so a loop that finds it over lets its slot go
 * (both may, and then neither runs this tick). `force`: taken whatever the count, as the first free slot of any number
 * (a loop holding no slot always runs one stage). `holder`: what it runs, {repo, issue, stage, cmd}. `afterCount`: a
 * test's hook, run between the first count and the take.
 * `fits`: the machine's CPU room for one more stage beside the slots held (a loop's: cpuFits on its reading), asked of
 * the other holders before the take and again after it, as the count is: a slot another loop took since this loop
 * read the CPU uses that room first, so loops taking at once never together start more than the reading had room for
 * (each may let go, and then neither starts this tick). Never asked with `force`.
 */
export function takeSlot({ dir = slotsDir(), budget, force = false, holder = {}, fits = null, afterCount = null }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let rec = { ...selfRecord(), ...holder, since: new Date().toISOString() };
  const before = force ? [] : slotHolders(dir);
  if (!force && (before.length >= budget || (fits && !fits(before)))) return null;
  afterCount?.();
  let file = null;
  for (let slot = 0; !file && (force || slot < budget); slot += 1) file = claimSlot(dir, slot, rec);
  if (!file) return null;
  const after = force ? [] : slotHolders(dir);
  if (!force && (after.length > budget || (fits && !fits(after.filter((h) => h.file !== file))))) {
    try {
      writeSlot(file, { free: true });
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
    release() {
      if (!held) return;
      held = false;
      try {
        writeSlot(file, { free: true });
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
 * 10-second CPU pressure swings across any threshold from one tick to the next; and on `some`, the one CPU line the
 * kernel measures for a whole machine (its `full` there is always 0). `some` counts any wait: it is over the bar when
 * work comes in bursts that queue for a moment beside idle threads, so it says the machine's work is waiting now, at
 * any number of threads busy, and not how many threads the machine can keep busy (saturatedAt). It also counts a thread
 * its own cgroup's CPU quota holds back, on an idle machine too: with a throttled group at the bar itself (quotaPressure),
 * the load judges CPU, which counts no such thread (#1620).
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
 * The cgroup under `root` its own CPU quota holds back (cgroup v2) whose threads waited the most: `{group, psi}`, its
 * name and its own CPU pressure's `some` avg60, or null with none. A quota alone is not enough: on a full machine a
 * group well inside its quota waits too, and that wait is the machine's (throttled).
 */
function quotaPressure(root) {
  let most = null;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // no cgroup v2 here, or a group that ended
    }
    if (throttled(dir)) {
      const psi = psiSome(join(dir, "cpu.pressure"), "avg60");
      if (psi !== null && psi > (most?.psi ?? -1)) most = { group: basename(dir), psi };
    }
    for (const e of entries) if (e.isDirectory()) walk(join(dir, e.name));
  };
  walk(root);
  return most;
}
/** Each group's count of throttled periods when this process last read it (throttled). */
const throttledPeriods = new Map();
/**
 * Whether its quota is holding the group `dir` back: its cpu.stat's nr_throttled (always 0 without a quota) moved since
 * this process last read it, or, on the first read, ever did.
 */
function throttled(dir) {
  let count;
  try {
    count = Number(Object.fromEntries(readFileSync(join(dir, "cpu.stat"), "utf8").split("\n").map((line) => line.split(" "))).nr_throttled ?? 0);
  } catch {
    return false; // no cgroup v2 CPU controller, or a group that ended
  }
  const before = throttledPeriods.get(dir) ?? 0;
  if (count > 0) throttledPeriods.set(dir, count);
  return count > 0 && count !== before;
}

/**
 * The machine's load now, read from `root` (Linux's /proc; a test's own directory laid out the same):
 * `{cpuPsi, cpuPsi10, quota, memPsi, load, cpus, memAvailable}` (cpuPsi CPU pressure's avg60, cpuPsi10 its avg10, which only
 * saturatedAt reads; quota quotaPressure's, from `cgroups`; memPsi memory pressure's avg10), each null
 * where it cannot be read. Without a loadavg file there, the
 * load is Node's (macOS); MemAvailable is read on Linux only, so elsewhere memory is not judged.
 */
export function readPressure({ root = "/proc", cgroups = root === "/proc" ? "/sys/fs/cgroup" : join(root, "cgroup"), cpus = availableParallelism() } = {}) {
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
  return { cpuPsi: psiSome(join(root, "pressure", "cpu"), "avg60"), cpuPsi10: psiSome(join(root, "pressure", "cpu"), "avg10"), quota: quotaPressure(cgroups), memPsi: psiSome(join(root, "pressure", "memory"), "avg10"), load: Number.isFinite(load) ? load : null, cpus, memAvailable };
}

/**
 * The machine's CPU counters now, from `root`'s stat file (Linux /proc/stat's first line: clock ticks since boot, summed
 * over every thread): `{busy, idle, at}`, `idle` with iowait, `busy` everything else but the guest columns (user and
 * nice hold those already). Null where there is none (macOS), or it does not read.
 */
export function readCpu({ root = "/proc", now = Date.now() } = {}) {
  let fields;
  try {
    // The first line is the sum over every thread: "cpu", then its counters.
    fields = readFileSync(join(root, "stat"), "utf8").split("\n", 1)[0].trim().split(/\s+/);
  } catch {
    return null;
  }
  const n = fields.slice(1, 9).map(Number);
  if (fields[0] !== "cpu" || n.length < 5 || n.some((v) => !Number.isFinite(v))) return null;
  const idle = n[3] + n[4];
  return { busy: n.reduce((a, b) => a + b, 0) - idle, idle, at: now };
}

/**
 * The CPU reading between two readCpu samples on a machine of `cpus` threads: `{busy, idle, from, at}`, the threads
 * busy and idle on average from `from` to `at`. Null without both samples, or when no tick passed between them.
 */
export function cpuReading(prev, cur, cpus) {
  if (!prev || !cur) return null;
  const busy = cur.busy - prev.busy;
  const all = busy + cur.idle - prev.idle;
  if (!(all > 0) || busy < 0 || busy > all) return null;
  return { busy: (busy / all) * cpus, idle: (1 - busy / all) * cpus, from: prev.at, at: cur.at };
}

/**
 * The CPU each of `hosts` (stage hosts' process records, `{pid, start}`) and everything below it has used, in `rows`
 * (proc.mjs procRows, Linux): `{"<pid>:<start>": clock ticks}`, a host that is not running left out. A stage's
 * processes are its host's descendants (its worker, harness, sandboxes and what runs in them), and each counts its
 * own time and that of the children it has waited for, so a process that ended inside a reading is still counted, in
 * its parent. Not counted: a process whose parent ended before it (it is no longer below the host), and one whose
 * parent did not collect its time, each from then on with what it used before; so a stage's total can fall.
 */
export function treeCpu(hosts, rows) {
  const children = new Map();
  for (const [p, r] of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), p]);
  const out = {};
  for (const h of hosts) {
    if (String(rows.get(Number(h.pid))?.start) !== String(h.start)) continue;
    const seen = new Set();
    const walk = [Number(h.pid)];
    let cpu = 0;
    while (walk.length) {
      const p = walk.pop();
      if (seen.has(p)) continue;
      seen.add(p);
      if (Number.isFinite(rows.get(p).cpu)) cpu += rows.get(p).cpu;
      walk.push(...(children.get(p) ?? []));
    }
    out[`${h.pid}:${h.start}`] = cpu;
  }
  return out;
}

/**
 * The share of the machine's CPU each stage's own processes used between two samples (`prev`, `cur`: readCpu's, each
 * with `trees`, treeCpu's then): `{"<pid>:<start>": share}`, its clock ticks over the machine's in that time, for the
 * stages in both, so held all through it. Empty with none, or when no tick passed. Only the stages' own processes
 * count: work outside Pendulum is in the machine's busy threads (cpuReading) and in no stage's use.
 * - A stage whose total fell (treeCpu) reads 0: it used no less. When the whole chain of a sandbox ends inside a
 *   window, its time may go with it, so that window does not show the stage at its peak.
 * - A stage that reads more than the machine was busy is left out: the processes are read one after another, so a
 *   child's time can be counted in its parent and in itself, and no stage used more than the machine did.
 */
export function stageUse(prev, cur) {
  const busy = prev && cur ? cur.busy - prev.busy : 0;
  const all = prev && cur ? busy + cur.idle - prev.idle : 0;
  if (!(all > 0)) return {};
  const out = {};
  for (const [k, ticks] of Object.entries(cur.trees ?? {})) {
    const used = Math.max(0, ticks - prev.trees?.[k]);
    if (used <= busy) out[k] = used / all;
  }
  return out;
}

/**
 * Each stage's peak so far: the most of the machine's CPU its own processes used in any window since it started
 * (`use`, stageUse's, beside `peaks`, what was read before), for the stages running now (`trees`, treeCpu's); null
 * for one not read yet. A stage that ended is in it no more: its peak sizes no start once it is gone.
 */
export const stagePeaks = (peaks, use, trees) => Object.fromEntries(Object.keys(trees).map((k) => [k, Math.max(peaks?.[k] ?? -1, use[k] ?? -1)]).map(([k, v]) => [k, v < 0 ? null : v]));

/** The most threads one of the stages running now was read to use on a machine of `cpus` threads (`peaks`, stagePeaks), or null with none read. */
export function dearest(peaks, cpus) {
  const read = Object.values(peaks ?? {}).filter((v) => v !== null);
  return read.length ? Math.max(...read) * cpus : null;
}

/**
 * The window a stage's CPU use is measured over, in milliseconds: the one saturation judges CPU on (PSI avg60, the
 * 1-minute load average), so the cost of a stage is read over no less time than the pressure that holds starts. A
 * reading may run longer: it starts at a snapshot a loop left, and none may have been left for a while (windowBase).
 * One tick's interval is too short to: a loop woken early reads a few seconds, in which a stage waiting on its model
 * costs nothing.
 */
export const CPU_WINDOW_MS = 60_000;

/** The snapshot of `shots` (each `{at, busy, idle}`) a reading at `now` starts from: the newest at least CPU_WINDOW_MS old, or null. */
export const windowBase = (shots, now) => shots.filter((s) => s.at <= now - CPU_WINDOW_MS).reduce((a, b) => (a && a.at >= b.at ? a : b), null);

/** Where the machine's loops keep its CPU snapshots (cpuWindow) and the last room one found (saveCpu). */
export const cpuFile = (home = homedir()) => join(home, ".cache", "pendulum", "cpu.json");

/**
 * The machine's CPU over the last window, from the snapshots every loop here leaves in cpuFile: `{cpu, shots, level}`,
 * or null where the counters do not read (readCpu: macOS), when a loop admits as it does without them. `level`: what
 * was learned of where this machine saturates (saturatedAt's `{clear, sat}`), as the file has it for a machine
 * of `cpus` threads judged saturated at `bar` (cpuBar), each null without: what was learned against another thread
 * count or another bar says nothing here. It is the machine's and its work's, so it outlasts a boot; the snapshots,
 * counters since boot, do not.
 * `cpu` is the reading from windowBase's snapshot to now (cpuReading). Until a snapshot that old exists (the machine's
 * first loop, in its first minute; a reboot, by the boot the snapshots name), or when the two do not make a reading,
 * `cpu` is `{busy: null, idle: null, from, at}`: nothing is measured, and `from` is the oldest snapshot there is (now,
 * with none), so cpuRoom lets one stage start and no other while that one is unmeasured. `shots`: what saveCpu keeps,
 * the snapshots from the base on and this one.
 */
export function cpuWindow({ home = homedir(), root = "/proc", cpus = availableParallelism(), now = Date.now(), boot = bootId(), bar = null } = {}) {
  const sample = readCpu({ root, now });
  if (!sample) return null;
  let kept = [];
  let level = { clear: null, sat: null };
  try {
    const file = JSON.parse(readFileSync(cpuFile(home), "utf8"));
    kept = (Array.isArray(file.shots) ? file.shots : []).filter((s) => s?.boot === boot && [s.at, s.busy, s.idle].every(Number.isFinite) && s.at <= now);
    const known = (n) => (Number.isFinite(n) && n > 0 ? n : null);
    if (file.level?.cpus === cpus && (file.level.bar ?? null) === bar) level = { clear: known(file.level.clear), sat: known(file.level.sat) };
  } catch {
    // none yet
  }
  const base = windowBase(kept, now);
  const oldest = kept.reduce((a, b) => Math.min(a, b.at), now);
  const cpu = cpuReading(base, sample, cpus) ?? { busy: null, idle: null, from: base?.at ?? oldest, at: now };
  return { cpu, shots: [...kept.filter((s) => !base || s.at >= base.at), { ...sample, boot }], level };
}

/**
 * Where this machine saturates on CPU, learned from each loop's reading (`cpu`, cpuWindow's) and whether the machine
 * is saturated on CPU now (`sat`, saturation's answer, on `pressure`, readPressure's): `{clear, sat}`, from `level`,
 * what was learned before (cpuWindow's).
 * - `clear`: the most threads a reading has had busy with the machine not saturated on CPU, null until one has. The
 *   machine is known to keep that many busy under the bar, and no later reading takes that back.
 * - `sat`: the fewest threads busy, above `clear`, a reading has had with the machine saturated: the threads busy at
 *   which it saturates, short of every thread (processes wait for a CPU while others idle), so room measured against
 *   the thread count admits stages into saturation (cpuRoom). Null until the machine is seen saturated above `clear`,
 *   and again once it is seen not saturated with that many busy or more: then where it saturates is not known.
 * A reading is never the level by being the latest. Saturated with `clear` threads busy or fewer says nothing of the
 * thread count: the machine has kept that many busy under the bar, so this pressure is from work that queues in
 * bursts, and it passes with them (saturation holds starts meanwhile). Taking it for the level would make the level
 * the load of the moment, with no room below it, whenever pressure hovers at the bar (#1444).
 * A reading teaches only while pressure is not falling (PSI's avg10 at least its avg60). After a burst the minute's
 * pressure stays over the bar for about a minute more while the threads busy already read the quiet after it, which
 * is no `sat`; and once it is back under the bar a reading that began in the burst still counts its busy threads,
 * which the machine did not keep busy under the bar, so that is no `clear`. Without PSI (the load judges), every
 * reading counts.
 * Only a reading that spans less than twice CPU_WINDOW_MS teaches: pressure is the last minute's, and a reading that
 * began long before it (no loop left a snapshot since) averages in a time the pressure says nothing of, so a quiet
 * hour before a busy minute would teach a level far too low, and a busy hour before a quiet minute one too high.
 * Under twice the window, the minute pressure covers is most of the reading. A reading with no window teaches nothing,
 * and neither does one beside a group its own quota holds back (`pressure.capped`, local.mjs): PSI did not judge it.
 */
export function saturatedAt(level, cpu, sat, pressure = {}) {
  const { clear = null, sat: at = null } = level ?? {};
  if (!Number.isFinite(cpu?.busy) || !(cpu.busy > 0) || !(cpu.at - cpu.from < 2 * CPU_WINDOW_MS)) return { clear, sat: at };
  if (pressure.capped) return { clear, sat: at };
  if (Number.isFinite(pressure.cpuPsi) && Number.isFinite(pressure.cpuPsi10) && pressure.cpuPsi10 < pressure.cpuPsi) return { clear, sat: at };
  if (sat?.code === "cpu") return { clear, sat: (clear === null || cpu.busy > clear) && (at === null || cpu.busy < at) ? cpu.busy : at };
  const most = clear === null || cpu.busy > clear ? cpu.busy : clear;
  return { clear: most, sat: at !== null && at > most ? at : null };
}

/**
 * Keep `shots` (cpuWindow's), what was learned of where this machine of `cpus` threads saturates at `bar` (`level`,
 * saturatedAt's; cpuBar) and the room found (`room`, cpuRoom, with its reading's times) in cpuFile, whole; a failure loses one snapshot. A dot file a writer killed
 * mid-write left beside it goes once older than STALE_DOT_MS, as the slots' do.
 */
export function saveCpu(home, shots, room, { from, at }, level = null, cpus = availableParallelism(), bar = null) {
  const learned = level && (level.clear !== null || level.sat !== null) ? { level: { clear: level.clear, sat: level.sat, cpus, bar } } : {};
  try {
    const file = cpuFile(home);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dirname(file))) {
      if (!name.startsWith(`.${basename(file)}.`)) continue;
      try {
        if (Date.now() - statSync(join(dirname(file), name)).mtimeMs > STALE_DOT_MS) rmSync(join(dirname(file), name), { force: true });
      } catch {
        // gone already
      }
    }
    writeSlot(file, { shots, ...learned, note: { ...room, starts: Number.isFinite(room.starts) ? room.starts : null, from, at } });
  } catch {
    // the next tick's reading is from an older snapshot, or unmeasured
  }
}
/** The last room a loop here found (saveCpu), for doctor, or null. */
export function readCpuNote(home = homedir()) {
  try {
    const r = JSON.parse(readFileSync(cpuFile(home), "utf8")).note;
    return Number.isFinite(r?.at) ? { ...r, starts: r.starts ?? Number.POSITIVE_INFINITY } : null;
  } catch {
    return null;
  }
}

/**
 * How many of `holders` (slotHolders) took their slot after `from`: stages a CPU reading from then has not wholly
 * seen. A holder whose time does not read counts as one: not known to have been held through it.
 */
export const takenSince = (holders, from) => holders.filter((h) => !(Date.parse(h.since) <= from)).length;

/**
 * The machine's CPU room for new stages by what a stage uses, measured (#1361): `{dear, idle, busy, seen, newer,
 * starts, level, ms}`, or null without the counters (`cpu`, cpuWindow's; not Linux), when nothing bounds starts here.
 * `ms`: how long the reading ran; `seen`: the slots held all through it (`held` less `newer`, those taken since it
 * began, takenSince).
 * - `dear`: what a stage started now may come to use: the most threads one of the loop's stages running now was read
 *   to use (`dear`, dearest's), since a minute of stages waiting on their models reads far under what the same
 *   stages use once they build and test. It is theirs while they run and nothing is kept of it: a stage that once
 *   kept many threads busy sizes no start after it ended. Null with none read, and with no window read.
 * - `idle`: the threads to spare: those between the busy ones and `level`, the threads busy at which this machine
 *   saturates (`learned`'s `sat`, saturatedAt); while that is not known, every idle thread it has. The busy ones are
 *   the whole machine's, work outside Pendulum included.
 * - `starts`: the stages those threads have room for at `dear` each, each stage taken since the window began using
 *   one stage's cost of the room first: the window has not held it throughout. With no cost read, 1 when no stage was
 *   taken since and 0 otherwise: one stage starts alone, on a quiet machine or a loop's first tick alike, and nothing
 *   beside it until a stage's use is read.
 */
export function cpuRoom(cpu, held, newer, learned = null, dear = null) {
  if (!cpu) return null;
  const level = learned?.sat ?? null;
  const seen = Math.max(0, held - newer);
  const idle = cpu.busy === null ? null : level === null ? cpu.idle : Math.max(0, level - cpu.busy);
  const cost = cpu.busy !== null && dear > 0 ? dear : null;
  const starts = cost === null ? (newer > 0 ? 0 : 1) : Math.max(0, Math.floor(idle / cost) - newer);
  return { dear: cost, idle, busy: cpu.busy, seen, newer, starts, level, ms: cpu.at - cpu.from };
}

/**
 * takeSlot's `fits` for a loop's reading (`room`, cpuRoom, and the time the reading began): whether one more stage
 * fits beside `holders` at that cost (`dear`). Always, without a reading.
 */
export const cpuFits = (room, from) => (holders) => !room || (room.dear === null ? takenSince(holders, from) === 0 : Math.floor(room.idle / room.dear) - takenSince(holders, from) >= 1);

const threads = (n) => Number(n.toFixed(1));
/** A cpuRoom as one line, for the tick line and doctor: the reading, the cost of a stage and the room it leaves. */
export function cpuLine(room, cpus) {
  const alone = `${room.newer ? `nothing starts beside the ${room.newer} stage(s) started since` : "one stage starts"}, until a minute or more of the processes of a stage of this loop is read`;
  if (room.busy === null) return `no minute of this machine's CPU is read yet: ${alone}`;
  const read = `${threads(room.busy)} of ${cpus} CPU threads busy over the last ${Math.round(room.ms / 1000)} s`;
  if ((room.dear ?? null) === null) return `${read}, and no stage of this loop has its own processes' use read yet: ${alone}`;
  const spare = room.level === null ? `the ${threads(room.idle)} idle` : `the ${threads(room.idle)} below the ${threads(room.level)} busy this machine saturated at`;
  return `${read}; of this loop's stages running now, one's own processes were read to use ${threads(room.dear)} at the most, so ${spare} have room for ${room.starts} more${room.newer ? ` beside the ${room.newer} started since` : ""}`;
}

const pct = (n) => `${Number(n.toFixed(1))}%`;
const gb = (n) => `${(n / GB).toFixed(1)} GB`;

/** Whether a group's own CPU quota accounts for the machine's CPU pressure by `limits`, so the load judges CPU instead (PRESSURE). */
export const quotaHeld = (p, limits = PRESSURE) => (p.cpuPsi ?? 0) >= limits.cpuPsi && (p.quota?.psi ?? 0) >= limits.cpuPsi;

/** The machine's load as one line, for the tick line and doctor. */
export function pressureLine(p, limits = PRESSURE) {
  const cpu = quotaHeld(p, limits) ? `load ${p.load?.toFixed(1) ?? "unknown"} on ${p.cpus} CPU threads (CPU pressure ${pct(p.cpuPsi)} is not judged: ${p.quota.group} waits on its own CPU quota)` : p.cpuPsi !== null ? `CPU pressure ${pct(p.cpuPsi)} over a minute` : p.load !== null ? `load ${p.load.toFixed(1)} on ${p.cpus} CPU threads` : "CPU load unknown";
  const mem = [p.memPsi !== null ? `memory pressure ${pct(p.memPsi)}` : "", p.memAvailable !== null ? `${gb(p.memAvailable)} memory available` : ""].filter(Boolean).join(", ");
  return mem ? `${cpu}, ${mem}` : cpu;
}

/** The bar this machine's CPU is judged saturated at, by `limits`: PSI's where it reads (`p`, readPressure's), else the load's. What was learned against one says nothing against another (cpuWindow). */
export const cpuBar = (p, limits = PRESSURE) => (p.cpuPsi !== null ? `psi ${limits.cpuPsi}` : `load ${limits.load}`);

/** Why the machine is saturated by PRESSURE (`limits`), `{code: "cpu" | "memory", why}`, or null when it is not. */
export function saturation(p, limits = PRESSURE) {
  const psi = p.cpuPsi !== null && !quotaHeld(p, limits);
  if (psi ? p.cpuPsi >= limits.cpuPsi : p.load !== null && p.load >= limits.load * p.cpus) {
    return { code: "cpu", why: psi ? `CPU pressure ${pct(p.cpuPsi)} over a minute (at least ${limits.cpuPsi}%)` : `load ${p.load.toFixed(1)} on ${p.cpus} CPU threads (at least ${limits.load} per thread${quotaHeld(p, limits) ? `; CPU pressure is not judged, as ${p.quota.group} waits on its own CPU quota` : ""})` };
  }
  if (p.memPsi !== null && p.memPsi >= limits.memPsi) return { code: "memory", why: `memory pressure ${pct(p.memPsi)} (at least ${limits.memPsi}%)` };
  if (p.memAvailable !== null && p.memAvailable < limits.memAvailable) return { code: "memory", why: `${gb(p.memAvailable)} memory available (under ${gb(limits.memAvailable)})` };
  return null;
}

/**
 * How many new stages a loop may start now (resumes count as starts): `{room, force, why, limit, budget, held, pressure, cpu}`.
 * `running`: the stages this loop holds; `cap`: its own cap (loopCap). Room is what the machine's budget and the loop's
 * cap leave, and none while the machine is saturated; but a loop that holds no stage may always start one (`force`),
 * so no loop waits forever behind the others or behind work outside Pendulum. `why` says what holds starts, or null.
 * `limits`: when the machine counts as saturated (machineLimits's `pressure`).
 * `cpu`: the machine's CPU room by what its stages use (cpuRoom), or null where it is not measured, when the room is
 * as above. With it, the room is no more than its `starts`: the pressure a start is judged on is a minute's average
 * and a stage's CPU builds after its start, so pressure alone admits a burst it has not seen (#1361). `limit` says so
 * when that is what bounds this tick's starts short of the budget and the cap; it is `why` when it leaves none.
 */
export function machineRoom({ running, cap, budget, held, pressure, limits = PRESSURE, cpu = null }) {
  const sat = saturation(pressure, limits);
  const free = Math.max(0, budget - held);
  const mine = Math.max(0, cap - running);
  const open = Math.min(free, mine);
  let room = sat ? 0 : Math.min(open, cpu ? cpu.starts : open);
  const limit = !sat && room < open ? `the machine's CPU holds this tick's starts to ${room}: ${cpuLine(cpu, pressure.cpus)}` : null;
  const holds = `${held} of ${budget} stage(s) held on this machine`;
  let why = sat ? `the machine is saturated: ${sat.why}` : free === 0 ? `the machine's budget is full (${holds})` : limit && room === 0 ? limit : free < mine ? `the machine's budget has room for ${free} more (${holds})` : null;
  const force = running === 0 && room === 0 && mine > 0;
  if (force) {
    room = 1;
    why = `${why}; one stage starts, as this loop holds none`;
  }
  return { room, force, why, limit, budget, held, pressure, cpu };
}
