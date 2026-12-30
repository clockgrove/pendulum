// Local stages run beside the loop, each in a transient user scope. systemd-run execs the host in place.
import { spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { REASON_MAX, maskCredentials, redactSecrets, withoutLocalPaths } from "./inputs.mjs";
import { gb, ownGroup } from "./machine.mjs";
import { COMMAND_SCORE } from "./proc.mjs";

export const scopeCommand = (limit, command) => limit
  ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", "-p", `MemoryMax=${limit}`, "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue", "--", ...command]
  : command;

// Check the files the host will actually use, including that one kill leaves the rest of the scope alive.
function probeScope() {
  // The same page-aligned limit the integration test exercises, so memory.max can be compared exactly.
  const limit = 200 * 2 ** 20;
  const [cmd, ...args] = scopeCommand(limit, ["/bin/sh", "-ec", `
    while IFS=: read -r id controllers path; do
      if [ "$id" = 0 ]; then
        cd "/sys/fs/cgroup$path"
        test "$(cat memory.max)" = "${limit}"
        test "$(cat memory.swap.max)" = 0
        test "$(cat memory.oom.group)" = 0
        test -r memory.events
        test -r cgroup.procs
        echo ${COMMAND_SCORE} > /proc/self/oom_score_adj
        exit 0
      fi
    done < /proc/self/cgroup
    exit 1`]);
  const { status, error, stderr } = spawnSync(cmd, args, { encoding: "utf8" });
  return status === 0 ? null : error?.message || stderr?.trim() || "the user scope did not provide the requested memory controls";
}

let works = false;
/** Probe the user manager until it first works. The size is a machine setting, read anew at every start. */
export function scopeProblem(limit) {
  if (!(limit > 0)) return "the memory floor leaves no space for a stage";
  const problem = works ? null : probeScope();
  works = problem === null;
  return problem;
}

export const MEMORY_LIMIT = "memory limit";
/** How often the host looks. A command can fill its limit in seconds, and only a look that saw it can name it. */
export const LOOK_MS = 1000;
/** Where the host tells the agent what it stopped, in the stage's temp directory: what every harness's commands can read. */
export const MEMORY_NOTE = "memory-limit.txt";

/** A process as its group's look needs it, null once it has ended. `init`: the first process of a sandbox. */
function processAt(path) {
  try {
    const status = Object.fromEntries(readFileSync(join(path, "status"), "utf8").split("\n").map((l) => l.split(":")));
    const last = (field) => status[field]?.trim().split(/\s+/).at(-1);
    return {
      parent: status.PPid?.trim(),
      init: last("NSpid") === "1",
      bytes: parseInt(status.RssAnon ?? 0, 10) * 1024,
      score: Number(readFileSync(join(path, "oom_score_adj"), "utf8")),
      args: readFileSync(join(path, "cmdline"), "utf8").split("\0").filter(Boolean),
    };
  } catch {
    return null;
  }
}

// eslint-disable-next-line pendulum/no-text-match -- the shell's own `-c` option (POSIX sh), the only sign that an argument is its text
const shellText = (p) => /^-[a-z]*c$/.test(p.args[1] ?? "");

/**
 * The command that holds the most, with all its workers. Only the harness and its commands score above the host. A
 * worker, or a browser's page, belongs to the process that a shell's text (`sh -c`) or the sandbox started.
 */
function largestCommand(dir, root) {
  const own = Number(readFileSync(join(root, "self/oom_score_adj"), "utf8"));
  const all = new Map(readFileSync(join(dir, "cgroup.procs"), "utf8").trim().split(/\s+/).map((pid) => [pid, processAt(join(root, pid))]));
  const held = new Map();
  for (const [pid, p] of all) {
    if (!p?.args.length || p.score <= own) continue;
    let top = pid;
    for (let up = all.get(p.parent); up?.args.length && up.score > own && !up.init && !shellText(up); up = all.get(up.parent)) top = all.get(top).parent;
    held.set(top, (held.get(top) ?? 0) + p.bytes);
  }
  const [pid, bytes] = [...held].reduce((a, b) => (b[1] > a[1] ? b : a), [null, 0]);
  if (!pid) return null;
  const { args } = all.get(pid);
  let cwd = "";
  try {
    cwd = readlinkSync(join(root, pid, "cwd"));
  } catch {
    // Unreadable: the arguments alone name it.
  }
  return { pid, bytes, key: JSON.stringify([cwd, ...args]), args };
}

// Far more than a reason shows, so a secret cut here is never seen, and little enough to mask at once.
const NAME_BYTES = 4096;
const nameOf = ({ args }) => withoutLocalPaths(maskCredentials(redactSecrets(args.map((a) => (isAbsolute(a) ? basename(a) : a)).join(" ").slice(0, NAME_BYTES)))).replace(/\s+/g, " ").trim().replaceAll("`", "'");

/**
 * Count looks with a new local OOM, not victims: a machine OOM raises oom_kill alone. One run of a command is stopped
 * once, however many of its workers die. The same command run again and stopped again ends the stage.
 */
function memoryStep({ seen, last, runs }, { oom, command, at }, limit) {
  const next = { seen: oom, last: command, runs };
  // The one that held more, before the stop or after it: a quick command shows in only one of the two. The same command
  // in both may be its next run already, so the stop is the earlier one's.
  const stopped = command && command.key !== last?.key && command.bytes > (last?.bytes ?? 0) ? command : last;
  const key = stopped?.key ?? "";
  const before = runs.get(key);
  if (oom <= seen || (before && before.pid === stopped?.pid)) return next;
  runs.set(key, { pid: stopped?.pid, at });
  const why = `The stage hit its ${gb(limit)} memory limit at ${before ? `${before.at} and ${at}` : at}.${before ? " Make the command lighter or raise pressure.stage_gb." : ""}`;
  let reason = `${why} No command was visible.`;
  if (stopped) {
    const size = stopped.bytes < 2 ** 30 ? `${(stopped.bytes / 2 ** 20).toFixed(1)} MB` : gb(stopped.bytes);
    const prefix = `${why} Largest command around then (${size}) `;
    const room = REASON_MAX - prefix.length - 2;
    const name = nameOf(stopped);
    reason = `${prefix}\`${name.length > room ? `${name.slice(0, room - 1)}…` : name}\``;
  }
  return { ...next, reason, exit: before ? MEMORY_LIMIT : null };
}

/** One fresh scope per host, so its counter starts at zero even if a command dies before the first look. */
export function stageMonitor(limit, { root = "/proc", cgroups = "/sys/fs/cgroup" } = {}) {
  const group = ownGroup(root);
  if (!group || group === "/" || group.split("/").includes("..")) throw new Error("the stage has no private memory group");
  const dir = join(cgroups, group);
  let state = { seen: 0, last: null, runs: new Map() };
  return () => {
    try {
      const events = Object.fromEntries(readFileSync(join(dir, "memory.events"), "utf8").split("\n").map((l) => l.split(" ")));
      if (!Number.isFinite(Number(events.oom))) return null;
      state = memoryStep(state, { oom: Number(events.oom), at: new Date().toISOString(), command: largestCommand(dir, root) }, limit);
      return state;
    } catch {
      // A missed reading leaves the counter for the next look. The host must outlive its stage.
      return null;
    }
  };
}
