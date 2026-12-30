// One machine's room for Pendulum's local stages, shared by every local loop on it (serve and run, any repository, any
// harness login): the machine's stage budget, the slots its loops hold against it, and how loaded the machine is now.
// Both live under the user's ~/.cache/pendulum, which no sandbox may write:
//   machine.json   {"stages": N}: the budget, set once per machine; without it, from the machine's size (defaultStages);
//                  beside it the machine's limits (machineLimits): when it counts as saturated, and how long a usage
//                  limit with no reset passes an account over; and the shell variables a stage may receive (machineEnv)
//   slots/         numbered slots, each a file <slot>.<generation>.json: its holder's process record (pid, start time,
//                  boot) and what it runs (repository, issue, stage), or {"free": true} once let go; in urgent/,
//                  <pid>.<repository>.json, a loop's ready work, P0s and last start (noteUrgent)
//   cpu.json       the machine's CPU counters as its loops read them over the last minute or more (cpuWindow), and
//                  the last room a loop found (cpuRoom), for doctor
// A slot's highest generation says who holds it. Taking a slot is creating its next generation, which the file system
// lets exactly one loop do (a hard link, refused when the name exists), so two loops never hold one slot. A slot frees
// itself when its holder dies: a record whose process is gone (another boot, no such pid, or a pid whose start time
// differs) holds nothing, so a crash, a SIGKILL or a reboot leaves nothing held. The highest generation is never
// removed (a name removed could be taken again by a loop that read the slot before), only the generations below it.
import { sameRepo } from "./logic.mjs";
import { randomBytes } from "node:crypto";
import { appendFileSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { availableParallelism, cpus as osCpus, homedir, loadavg, totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { writeNew } from "./fsafe.mjs";
import { SPENT_GUESS_MS } from "./holds.mjs";
import { GUESS_MAX_HOURS, guessHoursValid } from "./inputs.mjs";
import { bootId, processRecord, processStopped, sameProcess, startTime, statFields } from "./proc.mjs";

const GB = 2 ** 30;

/** Where the machine's budget setting and its slots live. */
export const machineFile = (home = homedir()) => join(home, ".cache", "pendulum", "machine.json");
export const slotsDir = (home = homedir()) => join(home, ".cache", "pendulum", "slots");

/**
 * The budget a machine gets without a setting: one stage per CPU thread, at least 1 (#908). What stops new starts on a
 * loaded machine is measured, not guessed: saturation reads the busy CPU threads and the memory (its pressure, and what
 * is available) at each take. A stage spends most of its time waiting on its
 * model or on GitHub, using no CPU, so a fixed share of the threads or of memory would hold starts on a machine with
 * room. This number bounds no burst: many stages can start inside one CPU reading (#1361). The pace of
 * starts, one per CPU reading, does (cpuRoom).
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
const PRESSURE_KEYS = { memory_psi: "memPsi", available_gb: "memAvailable" };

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
  return `saturated with fewer CPU threads idle than the square root of those busy, memory pressure ${pressure.memPsi}%, or under ${gb(pressure.memAvailable)} memory available; a usage limit with no reset passes its account over for ${guessMs.map(h).join(", ")} by how many in a row`;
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

/** The holders that use the machine: a stage that only waits for its checks (`idle`) keeps its file and counts for no room. */
export const working = (holders) => holders.filter((h) => !h.idle);

/**
 * Whether the stage of `repo`'s `issue`, done waiting, finds its place taken: the others that work fill the machine's
 * budget, or its loop's cap (`cap`, on its slot). What little it has left to do it does all the same; a pass it does not start.
 */
export function placeTaken({ repo, issue, dir = slotsDir(), budget = machineBudget().stages }) {
  const all = slotHolders(dir, { reap: false });
  const mine = all.find((h) => sameRepo(h.repo, repo) && h.issue === issue);
  const others = working(all).filter((h) => h !== mine);
  return others.length >= budget || (Number.isInteger(mine?.cap) && others.filter((h) => h.stage !== "refresh" && sameRepo(h.repo, repo)).length >= mine.cap);
}

let self = null;
/** This process's record, read once: its pid, start time and boot. */
const selfRecord = () => (self ??= processRecord(process.pid));

/** One notice per loop. A loop's own notice never costs it a place. */
const urgentDir = (dir) => join(dir, "urgent");

/** Of `ready` starts waiting until the next tick (`until`), `issues` are the P0s. Keep the last start even after its slot frees. */
export function noteUrgent({ dir, repo, stages = [], issues, until, ready = issues.length, last = null, own = null, ownSpare = null }) {
  const file = join(urgentDir(dir), `${process.pid}.${encodeURIComponent(repo)}.json`);
  if (!ready) return rmSync(file, { force: true });
  mkdirSync(urgentDir(dir), { recursive: true, mode: 0o700 });
  writeSlot(file, { ...selfRecord(), repo, stages, issues, until, ready, last, own, ownSpare });
}

/**
 * The P0s waiting elsewhere and one turn per other ready loop (issue null). A dead, stopped or overdue loop holds nothing.
 * `now`: what the loop's own limit allows at this reading. Reserve its turn even while the machine lacks its peak,
 * or lighter stages can keep taking the memory as it frees.
 */
export function urgentElsewhere({ dir, repo, cpu = null }) {
  let files;
  try {
    files = readdirSync(urgentDir(dir)).map((n) => join(urgentDir(dir), n));
  } catch {
    return [];
  }
  return files.flatMap((file) => {
    try {
      const rec = JSON.parse(readFileSync(file, "utf8"));
      if (rec.pid === process.pid && rec.repo === repo) return [];
      if (holderGone(rec)) rmSync(file, { force: true });
      else if (rec.until >= Date.now() && basename(file)[0] !== "." && !processStopped(rec.pid)) {
        const own = !cpu || rec.own === null ? Infinity : startsWithPace(rec.own, cpu.newer, rec.ownSpare);
        return (rec.issues.length ? rec.issues : [null]).map((issue, i) => {
          const peer = { repo: rec.repo, issue, last: rec.last, now: i < own };
          // Ordinary turns distinguish an earned refresh even without a CPU reading.
          if (cpu || issue === null) peer.stage = rec.stages[i];
          return peer;
        });
      }
    } catch {
      // removed meanwhile, or no loop's: it keeps no place
    }
    return [];
  });
}

/**
 * Leave one of the machine's free places per longer-waiting peer, including when a stage just freed its memory.
 * Equal times can race for the slot. P0s elsewhere also go before ordinary work here, whatever their last start.
 */
export function placesBeside(box, urgent, last, unclaimed) {
  const { room, places = room, waiting = [], saturated } = box;
  const available = room + unclaimed;
  if (!available || !waiting.length) return { open: available };
  const ready = waiting.filter((x) => x.now && (!saturated || !box.held || (box.cpuOnly && x.issue !== null)));
  const p0 = ready.filter((x) => x.issue !== null);
  const after = (peers) => {
    const free = box.cpu && places ? Math.min(box.budget - box.held - peers.length, box.cpu.after(peers)) : places - peers.length;
    return unclaimed + Math.max(0, free);
  };
  const open = p0.length ? Math.min(available, Math.max(urgent, after(p0))) : available;
  const peers = urgent || p0.length ? p0 : ready;
  const before = peers.filter((x) => (x.last ?? -Infinity) < (last ?? -Infinity));
  const left = after(before);
  if (before.length && left < open) return { open: left, leaves: before };
  return { open, leaves: open < available ? p0 : null };
}

/** A dot file beside slot file `file` to write it whole in: readers skip dot files. */
const tempFor = (file) => join(dirname(file), `.${basename(file)}.${randomBytes(4).toString("hex")}`);

/**
 * Write `rec` whole (as `text` gives it) to a dot file beside `file` and `place` it (rename or link). A take stalled past STALE_DOT_MS finds
 * its dot file removed (ENOENT): it writes it again and places it once more.
 */
const viaDot = (file, rec, place, text = JSON.stringify) => {
  for (let tries = 0; ; tries += 1) {
    const tmp = tempFor(file);
    writeNew(tmp, text(rec));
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
 * (an idle loop may exceed the budget). `holder`: what it runs, {repo, issue, stage, cmd}. `afterCount`: a
 * test's hook, run between the first count and the take.
 * `fits`: whether one more stage may start beside the slots held (a loop's: cpuFits on its reading), asked of the other
 * holders before the take and again after it, as the count is: a slot another loop took since the reading began is
 * the reading's one start, so loops taking at once never together start more than one on it (each may let go, and
 * then neither starts this tick). Forcing the budget never waives this check.
 */
export function takeSlot({ dir = slotsDir(), budget, force = false, holder = {}, fits = null, afterCount = null }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let rec = { ...selfRecord(), ...holder, since: new Date().toISOString() };
  const all = force && !fits ? [] : slotHolders(dir);
  const before = working(all);
  // The idle ones hold numbered files too: as many more numbers are looked at.
  const numbers = budget + all.length - before.length;
  if ((!force && before.length >= budget) || (fits && !fits(before))) return null;
  afterCount?.();
  let file = null;
  for (let slot = 0; !file && (force || slot < numbers); slot += 1) file = claimSlot(dir, slot, rec);
  if (!file) return null;
  const after = force && !fits ? [] : working(slotHolders(dir));
  if ((!force && after.length > budget) || (fits && !fits(after.filter((h) => h.file !== file)))) {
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
 * When the machine's memory counts as saturated, so a loop holds new starts: memory pressure (Linux PSI, `some` avg10,
 * the percent of time a task waited for memory) at or above `memPsi`, or less than `memAvailable` bytes available (Linux
 * MemAvailable). CPU has no limit to set: cpuFull judges it.
 */
export const PRESSURE = Object.freeze({ memPsi: 10, memAvailable: 4 * GB });

/** A PSI file's `line` (`some`: a task waited; `full`: no task got on) over the last 10 seconds (avg10), a percent; null when it cannot be read. */
const psiAvg10 = (file, line) => {
  try {
    const m = new RegExp(`^${line} .*\\bavg10=(\\d+(?:\\.\\d+)?)`, "m").exec(readFileSync(file, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
};

/** The process's cgroup v2 path (hierarchy 0, `0::<path>`), null without one. */
function ownGroup(root, pid = "self") {
  try {
    const entry = readFileSync(join(root, String(pid), "cgroup"), "utf8").split("\n").map((l) => l.split(":")).find(([id]) => id === "0");
    return entry ? entry.slice(2).join(":") : null;
  } catch {
    return null;
  }
}

/** How long a wait stays in PSI's avg10, an average that fades: three of its 10 seconds leave a twentieth of it. */
const PSI_FADE_MS = 30_000;

/**
 * Whose memory pressure the machine's is. Linux counts a wait in the machine's pressure whoever caused it: a group at
 * its own limit (systemd's MemoryMax=) waits for its own memory while the machine has plenty, and every loop here would
 * hold its starts for it. A group is at its limit when it met it (memory.events.local `max`) since an earlier look
 * (`looks`, this loop's, each `{at, hits}`) at least PSI_FADE_MS old, so every wait the pressure still shows is covered.
 * Returns `{looks, others, own}`: the looks to keep for the next call; `others`, the pressure (PSI `some` avg10) of the
 * groups not at a limit and of what lies outside this tree, summed, which is never less than the time any waited; and `own`, that of the highest
 * group at its limit that holds this loop (null: none). `others` is null when no group is known to be at a limit, or
 * none can be read: the machine's pressure is then its own.
 */
export function groupPressure({ root = "/proc", cgroups = "/sys/fs/cgroup", looks = [], now = Date.now() } = {}) {
  const hits = new Map();
  const base = looks.findLast((l) => now - l.at >= PSI_FADE_MS) ?? null;
  const mine = ownGroup(root);
  const here = mine === null ? null : join(cgroups, mine);
  const free = [];
  let limits = 0;
  let own = null;
  const walk = (dir, within) => {
    let groups = [];
    let met = 0;
    try {
      groups = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
      met = Number(Object.fromEntries(readFileSync(join(dir, "memory.events.local"), "utf8").split("\n").map((l) => l.split(" "))).max ?? 0);
    } catch {
      // ended meanwhile, or one with no memory of its own to count (the tree's root)
    }
    if (met) hits.set(dir, met);
    // One first seen now has met its limit since it began. The groups in one at its limit wait for it too.
    const limited = !within && !!base && met > (base.hits.get(dir) ?? 0);
    if (limited) {
      limits += 1;
      if (here !== null && (here === dir || here.startsWith(`${dir}/`))) own = psiAvg10(join(dir, "memory.pressure"), "some");
    }
    for (const g of groups) walk(join(dir, g.name), within || limited);
    // Only a group with none in it: any other's pressure holds theirs.
    const waits = within || limited || groups.length ? null : psiAvg10(join(dir, "memory.pressure"), "some");
    if (waits !== null) free.push(waits);
  };
  walk(cgroups, false);
  const known = limits > 0 && (free.length > 0 || own !== null);
  // A tree that is not the whole machine's (a container's, one of several WSL distros'): the waits outside it are others' too.
  const [whole, top] = [join(root, "pressure", "memory"), join(cgroups, "memory.pressure")].map((f) => psiAvg10(f, "some"));
  if (whole !== null && top !== null) free.push(Math.max(0, whole - top));
  return { looks: [...looks.filter((l) => l.at >= (base?.at ?? 0)), { at: now, hits }], others: known ? free.reduce((a, b) => a + b, 0) : null, own };
}

/**
 * The machine's load now, read from `root` (Linux's /proc; a test's own directory laid out the same):
 * `{memPsi, load, cpus, memAvailable}` (memPsi memory pressure's avg10), each null where it cannot be read. `load`, the
 * 1-minute load average, is only said (pressureLine), never judged; without a loadavg file there it is Node's (macOS).
 * MemAvailable is read on Linux only, so elsewhere memory is not judged. With `groups` (groupPressure), memPsi leaves
 * out what other groups at limits of their own wait for; `own` then says that the wait is at the limit this loop is under,
 * and `others` what the rest of the machine waits for.
 */
export function readPressure({ root = "/proc", cpus = availableParallelism(), groups = null } = {}) {
  let load;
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
  const whole = psiAvg10(join(root, "pressure", "memory"), "some");
  const apart = whole !== null && Number.isFinite(groups?.others);
  const own = apart && (groups.own ?? 0) > groups.others;
  return { memPsi: apart ? Math.min(whole, Math.max(groups.others, groups.own ?? 0)) : whole, ...(own ? { own, others: groups.others } : {}), load: Number.isFinite(load) ? load : null, cpus, memAvailable };
}

/**
 * The machine's CPU counters now, from `root`'s stat file (Linux /proc/stat's first line: clock ticks since boot, summed
 * over every thread): `{busy, idle, nice, at}`, `idle` with iowait, `busy` everything else but the guest columns (user and
 * nice hold those already), `nice` the part of `busy` at low priority (cpuReading). Loops of different releases share
 * the snapshots (cpuFile), so `busy` and `idle` keep that meaning. Without that file (macOS) they are the sums of `threads`' times, Node's os.cpus() (none for
 * a test's own `root`). Null when neither reads.
 */
export function readCpu({ root = "/proc", now = Date.now(), threads = root === "/proc" ? osCpus : () => [] } = {}) {
  let fields;
  try {
    // The first line is the sum over every thread: "cpu", then its counters.
    fields = readFileSync(join(root, "stat"), "utf8").split("\n", 1)[0].trim().split(/\s+/);
  } catch {
    const times = threads().map((t) => t.times);
    const sum = (f) => times.reduce((n, t) => n + f(t), 0);
    return times.length ? { busy: sum((t) => t.user + t.nice + t.sys + t.irq), idle: sum((t) => t.idle), nice: sum((t) => t.nice), at: now } : null;
  }
  const n = fields.slice(1, 9).map(Number);
  if (fields[0] !== "cpu" || n.length < 5 || n.some((v) => !Number.isFinite(v))) return null;
  const idle = n[3] + n[4];
  return { busy: n.reduce((a, b) => a + b, 0) - idle, idle, nice: n[1], at: now };
}

/**
 * The CPU reading between two readCpu samples on a machine of `cpus` threads: `{busy, idle, from, at}`, the threads
 * busy and idle on average from `from` to `at`. Niced work counts as idle: it gives way to a stage's own (#1658). Null without both samples, or when no tick passed between them.
 */
export function cpuReading(prev, cur, cpus) {
  if (!prev || !cur) return null;
  const all = cur.busy - prev.busy + cur.idle - prev.idle;
  const busy = cur.busy - prev.busy - (cur.nice - prev.nice);
  if (!(all > 0) || busy < 0 || busy > all) return null;
  return { busy: (busy / all) * cpus, idle: (1 - busy / all) * cpus, from: prev.at, at: cur.at };
}

/**
 * The least time a CPU reading covers, in milliseconds: a minute, which a busy machine's bursts even out over, so the
 * next stage starts once a reading covers a minute with the last one running. A reading may run longer: it starts at a snapshot a loop left, and none may have been left for a while (windowBase).
 */
export const CPU_WINDOW_MS = 60_000;

/** The snapshot of `shots` (each `{at, busy, idle}`) a reading at `now` starts from: the newest at least CPU_WINDOW_MS old, or null. */
export const windowBase = (shots, now) => shots.filter((s) => s.at <= now - CPU_WINDOW_MS).reduce((a, b) => (a && a.at >= b.at ? a : b), null);

/** Where the machine's loops keep its CPU snapshots (cpuWindow) and the last room one found (saveCpu). */
export const cpuFile = (home = homedir()) => join(home, ".cache", "pendulum", "cpu.json");

/**
 * The machine's CPU over the last window, from the snapshots every loop here leaves in cpuFile: `{cpu, shots}`, or
 * null where the counters do not read (readCpu), when a loop admits as it does without them.
 * `cpu` is the reading from windowBase's snapshot to now (cpuReading). Until a snapshot that old exists (the machine's
 * first loop, in its first minute; a reboot, by the boot the snapshots name), or when the two do not make a reading,
 * `cpu` is `{busy: null, idle: null, from, at}`: nothing is measured, and `from` is the oldest snapshot there is (now,
 * with none), so cpuRoom still lets one stage start and no other beside it. `shots`: what saveCpu keeps, the snapshots
 * from the base on and this one.
 */
export function cpuWindow({ home = homedir(), root = "/proc", cpus = availableParallelism(), now = Date.now(), boot = bootId() } = {}) {
  const sample = readCpu({ root, now });
  if (!sample) return null;
  let kept = [];
  try {
    const file = JSON.parse(readFileSync(cpuFile(home), "utf8"));
    kept = (Array.isArray(file.shots) ? file.shots : []).filter((s) => s?.boot === boot && [s.at, s.busy, s.idle, s.nice].every(Number.isFinite) && s.at <= now);
  } catch {
    // none yet
  }
  const base = windowBase(kept, now);
  const oldest = kept.reduce((a, b) => Math.min(a, b.at), now);
  const cpu = cpuReading(base, sample, cpus) ?? { busy: null, idle: null, from: base?.at ?? oldest, at: now };
  return { cpu, shots: [...kept.filter((s) => !base || s.at >= base.at), { ...sample, boot }] };
}

/**
 * Keep `shots` (cpuWindow's) and the room found (`room`, cpuRoom, with its reading's times) in cpuFile, whole; a
 * failure loses one snapshot. A dot file a writer killed mid-write left beside it goes once older than STALE_DOT_MS, as
 * the slots' do.
 */
export function saveCpu(home, shots, room, { from, at }) {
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
    writeSlot(file, { shots, note: room ? { ...room, from, at } : readCpuNote(home) });
  } catch {
    // the next tick's reading is from an older snapshot, or unmeasured
  }
}
/** The last room a loop here found (saveCpu), for doctor, or null. */
export function readCpuNote(home = homedir()) {
  try {
    const { note } = JSON.parse(readFileSync(cpuFile(home), "utf8"));
    return Number.isFinite(note?.at) ? note : null;
  } catch {
    return null;
  }
}

/** Where the machine's loops keep what each stage that ended took (addUse), a line each. */
export const useFile = (home = homedir()) => join(home, ".cache", "pendulum", "stage-use.jsonl");
// A peak only compares with others from the same /proc field.
const MEMORY_FIELD = "RssAnon";
const USE_DAY_MS = 24 * 3600_000;
/** Bound the file read at every take, keeping at least enough stages to estimate a full budget. */
const useCount = (budget) => Math.max(1000, budget);

// User and system ticks, including reaped children (utime through cstime).
const processTicks = (f) => Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]);
function memory(dir) {
  try {
    const line = readFileSync(join(dir, "status"), "utf8").split("\n").find((l) => l.startsWith(MEMORY_FIELD + ":"));
    return line ? parseInt(line.split(":")[1], 10) * 1024 : 0;
  } catch {
    return 0;
  }
}

// A shared group's lifetime peak belongs to no one command. Check the whole membership, including subgroups.
function commandPeak(root, cgroups, host, members) {
  const group = ownGroup(root, host);
  if (!group || group === "/" || group.split("/").includes("..") || group === ownGroup(root)) return null;
  try {
    const dir = join(cgroups, group);
    const pids = new Set();
    for (const dirs = [dir]; dirs.length; ) {
      const here = dirs.pop();
      for (const pid of readFileSync(join(here, "cgroup.procs"), "utf8").trim().split(/\s+/).filter(Boolean)) {
        if (!members.has(Number(pid))) return null;
        pids.add(Number(pid));
      }
      for (const entry of readdirSync(here, { withFileTypes: true })) if (entry.isDirectory()) dirs.push(join(here, entry.name));
    }
    if (pids.size !== members.size) return null;
    const bytes = Number(readFileSync(join(dir, "memory.peak"), "utf8"));
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
  } catch {
    return null;
  }
}

// Each thread has its own children file, even though stat and status count the whole process.
function addChildren(tasks, tids, members) {
  for (const tid of tids) {
    try {
      for (const child of readFileSync(join(tasks, tid, "children"), "utf8").trim().split(/\s+/)) {
        if (Number(child) > 0) members.add(Number(child));
      }
    } catch {
      // The thread ended.
    }
  }
}

/** Walk only a command's process tree. A process may have ended since its parent was read. */
export function commandUse(host, { root = "/proc", cgroups = "/sys/fs/cgroup" } = {}) {
  const members = new Set([host]);
  let ticks = 0;
  let bytes = 0;
  for (const pid of members) {
    const dir = join(root, String(pid));
    let fields;
    try {
      fields = statFields(readFileSync(join(dir, "stat"), "utf8"));
      ticks += processTicks(fields);
    } catch {
      if (pid === host) return null;
      continue;
    }
    bytes += memory(dir);
    try {
      const tasks = join(dir, "task");
      // Field 20 (num_threads) saves a directory read for each single-threaded process.
      addChildren(tasks, fields[17] === "1" ? [String(pid)] : readdirSync(tasks), members);
    } catch {
      // The process ended.
    }
  }
  return { ticks, bytes, peakBytes: commandPeak(root, cgroups, host, members) };
}

/**
 * What the stages of `hosts` took so far, each with every process below it. A stage has its host pid,
 * a refresh the list of its concurrent command pids. Read from `root`
 * (Linux's /proc): `{at, all, ticks, hosts}`: the machine's clock ticks at `now` (readCpu, busy and idle), those of its
 * ended children included with each process (stat's cutime), and `hosts` by pid `{ticks, bytes}`, `bytes` its memory
 * now (RssAnon: only what each process holds alone. Pages that programs share, and mapped files, which groupMemory counts
 * as left, would count once per process and make room that is not there, #1839). Null where /proc cannot be read.
 */
export function treeUse(hosts, { root = "/proc", now = Date.now() } = {}) {
  const cpu = readCpu({ root, now });
  if (!cpu || !hosts.length) return null;
  const below = new Map();
  const ticks = new Map();
  let pids;
  try {
    pids = readdirSync(root).filter((d) => Number(d) > 0);
  } catch {
    return null;
  }
  for (const d of pids) {
    try {
      const f = statFields(readFileSync(join(root, d, "stat"), "utf8"));
      ticks.set(Number(d), processTicks(f));
      const parent = Number(f[1]);
      below.set(parent, [...(below.get(parent) ?? []), Number(d)]);
    } catch {
      // ended meanwhile
    }
  }
  const out = new Map();
  for (const host of hosts) {
    const roots = Array.isArray(host) ? host : [host];
    const next = roots.filter((pid) => ticks.has(pid));
    if (roots.length && !next.length) continue;
    const sum = { ticks: 0, bytes: 0 };
    while (next.length) {
      const pid = next.pop();
      sum.ticks += ticks.get(pid);
      sum.bytes += memory(join(root, String(pid)));
      next.push(...(below.get(pid) ?? []));
    }
    out.set(host, sum);
  }
  return { at: now, all: cpu.busy + cpu.idle, hosts: out };
}

/**
 * `holders` (slotHolders) with the memory each measured stage holds at this moment, by the host its slot names
 * (`use.host`): cpuRoom adds it to the memory left at this moment, and what a stage let go of since its last measure
 * would count in both (#1839). One whose host ended holds nothing. As written where /proc cannot be read.
 */
export function holdingNow(holders, { root = "/proc" } = {}) {
  const look = treeUse(holders.map((h) => h.use?.host).filter(Boolean), { root });
  return !look ? holders : holders.map((h) => (h.use?.host ? { ...h, use: { ...h.use, bytes: look.hosts.get(h.use.host)?.bytes ?? 0 } } : h));
}

/**
 * What each stage took between two looks (treeUse), those running at both, by its host's pid: `{threads, bytes}`. Of
 * the machine's own ticks, which stand still while it sleeps, over its `all` threads. A stage whose count fell (a
 * process below it left its tree) is left out.
 */
export function stageTakes(prev, cur, all) {
  const ticks = cur && prev ? cur.all - prev.all : 0;
  if (!(ticks > 0)) return new Map();
  return new Map([...cur.hosts].filter(([pid, u]) => u.ticks >= (prev.hosts.get(pid)?.ticks ?? Infinity)).map(([pid, u]) => [pid, { threads: ((u.ticks - prev.hosts.get(pid).ticks) / ticks) * all, bytes: u.bytes }]));
}

/** A stage's takes so far (`was`, or null) with one minute's more: `{minutes, threads: [sum, sum of squares], peak}`, `peak` its most memory. */
export const tally = (was, { threads, bytes }) => ({ minutes: (was?.minutes ?? 0) + 1, threads: [(was?.threads[0] ?? 0) + threads, (was?.threads[1] ?? 0) + threads ** 2], peak: Math.max(was?.peak ?? 0, bytes) });

/** The file's newest stages (addUse), oldest first. A line cut short is none. */
function endedStages(home, keep) {
  let lines;
  try {
    lines = readFileSync(useFile(home), "utf8").split("\n");
  } catch {
    return [];
  }
  const out = [];
  for (const line of lines) {
    try {
      const u = JSON.parse(line);
      if (u.measure !== MEMORY_FIELD || !Number.isFinite(u.at)) continue;
      if ([u.minutes, u.peak, ...u.threads].every((v) => Number.isFinite(v) && v >= 0) && u.minutes > 0) out.push(u);
    } catch {
      // cut short, or the last line's end
    }
  }
  return out.sort((a, b) => a.at - b.at).slice(-keep);
}

/** Keep what an ended stage took (`stage`, tally's) for every loop here. One line is appended, so loops writing at once keep both; past twice what stageUse reads, the older go. */
export function addUse(home, stage) {
  const file = useFile(home);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify({ ...stage, measure: MEMORY_FIELD, at: Date.now() })}\n`);
    const keep = useCount(machineBudget({ home }).stages);
    if (readFileSync(file, "utf8").split("\n").length > 2 * keep) viaDot(file, endedStages(home, keep), (tmp) => renameSync(tmp, file), (all) => all.map((u) => `${JSON.stringify(u)}\n`).join(""));
  } catch {
    // the next stage's is kept
  }
}

const stageKey = ({ repo, stage }) => typeof repo === "string" && repo && (stage === "work" || stage === "review" || stage === "refresh") ? `${repo.toLowerCase()}:${stage}` : null;

/** A day's stages, going back further only to fill the budget. Minutes weight threads, whole stages weight peaks. */
function typical(ended, budget, since) {
  const day = ended.filter((u) => u.at > since);
  const all = day.length < budget ? ended.slice(-budget) : day;
  const of = (n, sum, squares) => ({ mean: sum / n, variance: Math.max(0, squares / n - (sum / n) ** 2) });
  const total = (f) => all.reduce((a, u) => a + f(u), 0);
  return { threads: of(total((u) => u.minutes), total((u) => u.threads[0]), total((u) => u.threads[1])), bytes: of(all.length, total((u) => u.peak), total((u) => u.peak ** 2)) };
}

/** Each repository and stage with a budget's worth of samples gets its own estimate. Every sample counts for the machine. */
export function stageUse(home, budget) {
  const ended = endedStages(home, useCount(budget));
  if (!ended.length || ended.length < budget) return null;
  const since = Date.now() - USE_DAY_MS;
  const use = typical(ended, budget, since);
  for (const [key, stages] of Map.groupBy(ended, stageKey)) {
    if (key && stages.length >= budget) (use.byStage ??= new Map()).set(key, typical(stages, budget, since));
  }
  return use;
}

/**
 * The memory left to this loop's processes under the lowest limit on a group above them (cgroup v2 memory.max; file
 * cache counts as left, as it gives way), or null with no limit or no groups to read.
 */
export function groupMemory({ root = "/proc", cgroups = "/sys/fs/cgroup" } = {}) {
  const mine = ownGroup(root);
  if (mine === null) return null;
  let left = null;
  const read = (dir, name) => readFileSync(join(dir, name), "utf8");
  for (let dir = join(cgroups, mine); dir.startsWith(cgroups) && dir !== dirname(dir); dir = dirname(dir)) {
    try {
      const max = Number(read(dir, "memory.max"));
      if (!Number.isFinite(max)) continue;
      const stat = Object.fromEntries(read(dir, "memory.stat").split("\n").map((l) => l.split(" ")));
      const cache = Number(stat.inactive_file ?? 0) + Number(stat.active_file ?? 0);
      left = Math.min(left ?? Infinity, Math.max(0, max - Number(read(dir, "memory.current")) + cache));
    } catch {
      // the tree's root, which has no limit of its own
    }
  }
  return left;
}

/** Additional stages within two standard deviations, adding the running stages' means and variances first. */
export function carries(room, { mean, variance }, running = { mean: 0, variance: 0 }) {
  if (!(mean > 0)) return 0;
  const left = room - running.mean;
  if (left <= 2 * Math.sqrt(running.variance)) return 0;
  // n * mean + 2 * sqrt(running.variance + n * variance) = left.
  const rate = variance / mean;
  const spread = Math.sqrt(running.variance + rate * (rate + left)) - rate;
  const n = Math.round((left - 2 * spread) / mean);
  return n * mean + 2 * Math.sqrt(running.variance + n * variance) <= left ? n : n - 1;
}

/**
 * How many of `holders` (slotHolders) took their slot after `from`: stages a CPU reading from then has not wholly
 * seen. A holder whose time does not read counts as one: not known to have been held through it.
 */
export const takenSince = (holders, from) => holders.filter((h) => !(Date.parse(h.since) <= from)).length;

/**
 * The starts the pace itself admits, with `newer` stages started since the CPU reading began (cpuRoom): none past the
 * memory, for `spare` more stages (null: not measured). Too few threads only slow the stages; memory that runs out stalls them.
 */
const startsWithPace = (carried, newer, spare) => (spare !== null && spare < 1 ? 0 : Math.max(carried, newer > 0 ? 0 : 1));

/**
 * Serve can hand work's slot to review, except when only collecting a stopped stage.
 * Named commands release it between stages. Keep the current stage's threads and the
 * larger average peak with its variance. Waiting peers are always serve starts.
 */
function estimate(use, { repo, stage, cmd = "serve", collect }) {
  const history = (kind) => use.byStage?.get(stageKey({ repo, stage: kind })) ?? use;
  const current = history(stage);
  const review = stage === "work" && cmd === "serve" && !collect ? history("review") : null;
  const heavier = review && review.bytes.mean > current.bytes.mean;
  const memory = heavier ? review : current;
  const source = memory === use ? null : { repo, stage: heavier ? "review" : stage };
  return { threads: current.threads, bytes: memory.bytes, source, specific: current !== use || memory !== use };
}

/** Unidentified slots count at the machine estimate. */
function occupied(use, holders, count, field) {
  const missing = Math.max(0, count - holders.length);
  let mean = missing * use[field].mean;
  let variance = missing * use[field].variance;
  for (const holder of holders) {
    const cost = estimate(use, holder)[field];
    mean += cost.mean;
    variance += cost.variance;
  }
  return { mean, variance };
}

/** Only an Objective can take the first place when its peak exceeds the memory left. */
function onAverage(bytes, running, { mean }, first) {
  if (!(mean > 0)) return null;
  const left = bytes - running.mean;
  return { bytes: left, mean, spare: Math.max(first ? 1 : 0, Math.floor(left / mean)) };
}

/** Both the machine and the loop reserve each holder's own peak before sizing more starts. */
function memoryRoom(bytes, use, cost, holders, count, stage) {
  if (bytes === Infinity) return { more: Infinity, spare: null, peak: null };
  const running = occupied(use, holders, count, "bytes");
  const peak = onAverage(bytes, running, cost, !count && stage !== "refresh");
  return { more: carries(bytes, cost, running), spare: peak?.spare ?? null, peak };
}

function capacity({ use, threads, bytes, mine }, next, holders, held, newer) {
  if (!use) {
    const starts = startsWithPace(0, newer, null);
    return { starts, carried: starts, by: null, full: null, own: null, spare: null, ownSpare: null };
  }
  const cost = estimate(use, next);
  const machine = memoryRoom(bytes, use, cost.bytes, holders, held, next.stage);
  const byThreads = carries(threads, cost.threads, occupied(use, holders, held, "threads"));
  const more = Math.min(byThreads, machine.more);
  const carried = startsWithPace(more, newer, machine.spare);
  const group = mine && memoryRoom(mine.bytes, use, cost.bytes, holders.filter((h) => mine.files.has(h.file)), mine.running, next.stage);
  const own = group?.more ?? null;
  const ownSpare = group?.spare ?? null;
  const starts = Math.min(carried, startsWithPace(own ?? Infinity, newer, ownSpare));
  const full = machine.spare === 0 ? "memory" : ownSpare === 0 ? "limit" : null;
  const by = own !== null && own < more ? "limit" : machine.more < byThreads ? "memory" : "threads";
  const peak = (full ?? by) === "limit" ? group.peak : machine.peak;
  return { starts, carried, by, full, own, spare: machine.spare, ownSpare, peak, source: cost.source, specific: cost.specific };
}

/**
 * Starts together at two standard deviations, then one per CPU reading while average peaks still fit.
 * Keep the measured capacity fixed across a claim, but count the actual slots on each side of it.
 */
export function cpuRoom(cpu, held, newer, { use = null, next = {}, cpus = 0, holders = [], memory = null, mine = null } = {}) {
  if (!cpu) return null;
  const now = use ? holders.filter((h) => h.use?.at >= cpu.from - CPU_WINDOW_MS && [h.use.threads, h.use.bytes].every(Number.isFinite)) : [];
  // Each holder can cover only its own estimated peak. Any excess is already gone from available memory.
  const credit = (slots) => slots.reduce((sum, h) => sum + Math.min(h.use.bytes, estimate(use, h).bytes.mean), 0);
  const bytes = memory?.available == null ? Infinity : memory.available - memory.keep + credit(now);
  // Even a light stage must take the single paced start on a full CPU.
  const busy = now.reduce((sum, h) => sum + h.use.threads, 0);
  const threads = cpu.busy === null || cpuFull(cpu) ? 0 : cpus - Math.max(0, cpu.busy - busy);
  const group = mine?.left == null ? null : { ...mine, bytes: mine.left + credit(now.filter((h) => mine.files.has(h.file))) };
  const reading = { use, threads, bytes, mine: group };
  const room = capacity(reading, next, holders, held, newer);
  const fits = (slots, recent) => capacity(reading, next, slots, slots.length, recent).starts > 0;
  // Other loops have their own limits. Reserve their turns against the machine only.
  const after = (peers, start = next) => capacity({ use, threads, bytes }, start, [...holders, ...peers], held + peers.length, newer + peers.length).carried;
  return { ...room, busy: cpu.busy, idle: cpu.idle, seen: Math.max(0, held - newer), newer, held, ms: cpu.at - cpu.from, fits, after };
}

/** Recheck the reading beside every current holder, including slots another loop claimed since. */
export const cpuFits = (room, from) => (holders) => !room || room.fits(holders, takenSince(holders, from));

/**
 * When the pace (cpuRoom) next admits a start beside `holders`, in ms: once the first of `shots` (cpuWindow's) left since
 * the last of them took its slot is a whole window old, as a reading then begins there (windowBase). Later than now
 * whenever the pace holds a start now. Null with none left since, or with a holder whose time does not read.
 */
export function paceOpens(shots, holders) {
  const last = Math.max(...holders.map((h) => Date.parse(h.since)));
  const from = Math.min(...shots.filter((s) => s.at >= last).map((s) => s.at));
  return Number.isFinite(from) ? from + CPU_WINDOW_MS : null;
}

const threads = (n) => Number(n.toFixed(1));
/** What sets a cpuRoom's starts, as the lines say it. */
const CARRIED = { threads: "its threads", memory: "its memory", limit: "this loop's own memory limit" };
/** Name the estimate used for a start, also when it fell back to the machine's history. */
export const peakLine = ({ peak, source }) => peak ? `${gb(peak.mean)} average peak for ${source ? `${source.repo} ${source.stage}` : "all stages"}` : "";

/** A cpuRoom as one line, shared by the tick and doctor. */
export function cpuLine(room, cpus) {
  const left = room.peak?.bytes;
  const memory = room.peak ? ` (${peakLine(room)}, ${gb(Math.abs(left))} ${left < 0 ? "short" : "left"} after running stages)` : "";
  if (room.full && !room.starts) return `no more fit ${CARRIED[room.full]}${memory}`;
  const pace = room.newer ? `nothing starts beside the ${room.newer} stage(s) started since the CPU reading began` : "one stage starts per CPU reading";
  const line = room.by ? `${room.starts} start(s) allowed by ${CARRIED[room.by]}${memory}, then ${pace}` : pace;
  return room.busy === null ? line : `${line} (${threads(room.busy)} of ${cpus} CPU threads busy over the last ${Math.round(room.ms / 1000)} s)`;
}

const pct = (n) => `${Number(n.toFixed(1))}%`;
const gb = (n) => `${(n / GB).toFixed(1)} GB`;

/**
 * Whether the machine's CPU is full by a reading (`cpu`: `{busy, idle}` threads, cpuRoom's or cpuWindow's `cpu`): fewer
 * threads idle than the square root of those busy, the square-root staffing rule: with less to spare than that, work
 * that arrives waits for a thread. It scales with the machine (about 20 busy of 24, 6 of 8), and counts what runs, never what
 * waits: a job its own CPU quota or affinity holds back waits beside idle threads (#1620), and so does a burst (#1653).
 * Not full without a reading: the pace of starts bounds those.
 */
export const cpuFull = (cpu) => Number.isFinite(cpu?.busy) && cpu.idle < Math.sqrt(cpu.busy);

/** The machine's load as one line, for the tick line and doctor: the CPU by its reading (`cpu`, as cpuFull's), else by the load average. */
export function pressureLine(p, cpu = null) {
  const busy = Number.isFinite(cpu?.busy) ? `${threads(cpu.busy)} of ${p.cpus} CPU threads busy` : p.load !== null ? `load ${p.load.toFixed(1)} on ${p.cpus} CPU threads` : "CPU load unknown";
  const mem = [p.memPsi !== null ? `memory pressure ${pct(p.memPsi)}` : "", p.memAvailable !== null ? `${gb(p.memAvailable)} memory available` : ""].filter(Boolean).join(", ");
  return mem ? `${busy}, ${mem}` : busy;
}

const lowMemory = (p, limits) => p.memAvailable !== null && p.memAvailable < limits.memAvailable;

/** Why the machine is saturated, by its CPU reading (cpuFull) or memory (`limits`), `{code: "cpu" | "memory", why}`, or null when it is not; `own`: only this loop's memory group is. */
export function saturation(p, limits = PRESSURE, cpu = null) {
  if (p.memPsi !== null && p.memPsi >= limits.memPsi) return { code: "memory", why: `memory pressure ${pct(p.memPsi)} (at least ${limits.memPsi}%)`, ...(p.own ? { own: true } : {}) };
  if (lowMemory(p, limits)) return { code: "memory", why: `${gb(p.memAvailable)} memory available (under ${gb(limits.memAvailable)})` };
  if (cpuFull(cpu)) return { code: "cpu", why: `${threads(cpu.busy)} of ${p.cpus} CPU threads busy (${threads(cpu.idle)} idle, fewer than the square root of those busy)` };
  return null;
}

/**
 * When memory stalls a loop's running stages for so long that it pauses one: systemd-oomd's defaults, which it holds
 * against the same measure (PSI `full` avg10): DefaultMemoryPressureLimit= 60% and DefaultMemoryPressureDurationSec=
 * 30 s (oomd.conf(5), https://www.freedesktop.org/software/systemd/man/latest/oomd.conf.html). `everyMs`: how often a
 * loop looks, the measure's own window, so no stretch goes unseen.
 */
export const STALL = Object.freeze({ full: 60, heldMs: 30_000, everyMs: 10_000 });

/**
 * How much of the last 10 seconds memory kept every task from getting on (PSI `full`): `{full, of}`, a percent, of this
 * process's own control group (`group`), which holds every stage it started and counts their waits whoever took the
 * memory, else of the machine (`machine`); null where neither reads (macOS, a kernel without PSI). `root` and `cgroups`:
 * Linux's /proc and cgroup v2 tree, or a test's own.
 */
export function readStall({ root = "/proc", cgroups = "/sys/fs/cgroup" } = {}) {
  const own = ownGroup(root);
  const group = own === null ? null : psiAvg10(join(cgroups, own, "memory.pressure"), "full");
  if (group !== null) return { full: group, of: "group" };
  const full = psiAvg10(join(root, "pressure", "memory"), "full");
  return full === null ? null : { full, of: "machine" };
}

/**
 * One look at a stall (`stall`, readStall) at `now`: `{since, held}`, since when it has been over STALL.full, and
 * whether for STALL.heldMs. `since`: the last look's. While a stage is `ending` the count starts over: what its memory
 * gives back shows only once it has ended.
 */
export function stallStep({ stall, since = null, ending = false, now }) {
  if (!stall || stall.full <= STALL.full || ending) return { since: null, held: false };
  const from = since ?? now;
  return { since: from, held: now - from >= STALL.heldMs };
}

/** The stage a stalled loop pauses, of those it runs (`stages`, each with its start, `started`): the newest; null with fewer than two. */
export const stageToPause = (stages) => (stages.length < 2 ? null : stages.reduce((a, b) => (b.started > a.started ? b : a)));

/** A stall that lasted (stallStep `held`, over since `since`) in words, with its measure: a pause's reason. */
export const stallText = (stall, since, now) => `memory pressure kept every task ${stall.of === "group" ? "of this loop" : "on this machine"} waiting ${pct(stall.full)} of the time (PSI full avg10, over ${STALL.full}% for ${Math.round((now - since) / 1000)} s)`;

/**
 * How many new stages a loop may start now (resumes count as starts): `{room, force, why, limit, budget, held, pressure, cpu, capLeft, places, saturated}`.
 * `running`: the stages this loop holds; `cap`: its own cap (loopCap). Room is what the machine's budget and the loop's
 * cap leave. A loop holding none may start one beyond the budget or under load (`force`) if memory holds it or no stage runs,
 * so no loop waits forever behind the others or behind work outside Pendulum. `why` says what holds starts, or null.
 * `limits`: when the machine counts as saturated (machineLimits's `pressure`).
 * `cpu`: the machine's pace of starts (cpuRoom), or null where the CPU is not measured, when the room is as above.
 * A full CPU holds ordinary starts. A P0 (`urgent`) still gets the paced start: a start is judged on a minute's
 * average and a stage's CPU builds after its start, so the reading alone admits a burst it has not seen (#1361). `limit` says so when that is
 * what bounds this tick's starts short of the budget and the cap; it is `why` when it leaves none. `capLeft`: how many
 * starts wait for the machine alone: what the cap leaves, none while this loop's own memory group holds them.
 * `places`: the machine's free places now, whoever takes them: this loop's cap and its own memory limits not counted;
 * `saturated`: whether the machine is, for every loop, or its memory holds no stage more (cpuRoom's `full`).
 */
export function machineRoom({ running, cap, budget, held, pressure, limits = PRESSURE, cpu = null, urgent = false, stage }) {
  const load = saturation(pressure, limits, cpu);
  const cpuOnly = load?.code === "cpu";
  // Only Objectives have a priority or a claim to an idle loop's first start.
  const objective = stage !== "refresh";
  const besideCpu = objective && urgent && cpuOnly;
  const sat = besideCpu ? null : load;
  const free = Math.max(0, budget - held);
  const mine = Math.max(0, cap - running);
  const open = Math.min(free, mine);
  let room = sat ? 0 : Math.min(open, cpu ? cpu.starts : open);
  const limit = !sat && room < open ? `the machine holds this tick's starts to ${room}: ${cpuLine(cpu, pressure.cpus)}` : null;
  // Saturated for every loop, not for this one's memory group alone.
  const full = load?.own ? saturation({ ...pressure, memPsi: pressure.others ?? null, own: false }, limits, cpu) : load;
  const holds = `${held} of ${budget} stage(s) held on this machine`;
  let why = sat ? `${sat.own ? "this loop's memory group" : "the machine"} is saturated: ${sat.why}` : free === 0 ? `the machine's budget is full (${holds})` : limit && room === 0 ? limit : free < mine ? `the machine's budget has room for ${free} more (${holds})` : null;
  const memoryFull = held > 0 && (cpu?.full || sat?.own || lowMemory(pressure, limits));
  const force = objective && running === 0 && room === 0 && mine > 0 && !memoryFull && (!cpu || cpu.starts > 0);
  if (force) {
    room = 1;
    why = `${why}; one stage starts, as this loop holds none`;
  }
  return { room, force, why, limit, budget, held, pressure, cpu, cpuOnly, capLeft: sat?.own ? 0 : mine, places: full?.code === "memory" ? 0 : Math.min(free, cpu ? cpu.carried : free), saturated: !!full || cpu?.full === "memory" };
}
