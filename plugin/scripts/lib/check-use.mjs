// Stages run several commands at once. Each command gets its own tree readings and shell counters.
import { spawnSync } from "node:child_process";
import { Worker, parentPort, workerData } from "node:worker_threads";

// Reuse the sandbox's start FIFO. Its sh has exactly one child to reap. POSIX times' second pair is that child's
// user and system time, including children it waited for. The start byte goes first as usual. No launcher to install,
// file to poll or measurement in the command's output, and a lost reading leaves its exit alone.
const SCRIPT = '"$@"; rc=$?; { times; } 2>/dev/null 1<>"$0" || :; exit "$rc"';

function childSeconds(text) {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 4) return null;
  const seconds = (s) => {
    const [min, sec, end, ...rest] = s.split(/[ms]/);
    return min && sec && end === "" && !rest.length ? Number(min) * 60 + Number(sec.replace(",", ".")) : NaN;
  };
  const user = seconds(parts[2]);
  const system = seconds(parts[3]);
  return user >= 0 && system >= 0 && Number.isFinite(user + system) ? user + system : null;
}

// One off-thread reader shared by simultaneous checks. A late reading belongs only to its launch,
// even if the sandbox was relaunched or its pid was reused.
let sampler;
const live = new Map();
let serial = 0;
export function treeReader(child, sample) {
  if (!sampler) {
    const worker = new Worker(new URL(import.meta.url), { workerData: { checkUse: true }, execArgv: [] });
    worker.on("error", () => {});
    worker.on("exit", () => { if (sampler === worker) sampler = null; });
    worker.on("message", ({ id, use }) => live.get(id)?.(use));
    worker.unref();
    sampler = worker;
  }
  const worker = sampler;
  const id = ++serial;
  live.set(id, sample);
  child.once("exit", () => live.delete(id));
  return () => worker.postMessage({ id, pid: child.pid });
}

if (workerData?.checkUse) {
  const { commandUse } = await import("./machine.mjs");
  const hz = Number(spawnSync("/usr/bin/getconf", ["CLK_TCK"], { encoding: "utf8" }).stdout);
  parentPort.on("message", ({ id, pid }) => {
    const use = commandUse(pid);
    if (!use) return;
    if (hz > 0) use.cpuSeconds = use.ticks / hz;
    parentPort.postMessage({ id, use });
  });
}

/** Best effort. Times includes reaped children. A tree reading can also catch children the shell never waits for. */
export function measureCheck({ read = treeReader, every = setInterval } = {}) {
  let use = {};
  let launched = false;
  const cpu = (seconds) => {
    if (Number.isFinite(seconds) && seconds >= 0) use.cpuSeconds = Math.max(use.cpuSeconds ?? 0, seconds);
  };
  const sample = ({ bytes, peakBytes, cpuSeconds }) => {
    cpu(cpuSeconds);
    // The launch reading can be just the sandbox starting up.
    if (!launched) {
      launched = true;
      return;
    }
    if (peakBytes > 0) Object.assign(use, { peak: "exact", peakBytes });
    else if (use.peak !== "exact" && bytes > (use.peakBytes ?? 0)) Object.assign(use, { peak: "sampled", peakBytes: bytes });
  };
  return {
    script: SCRIPT,
    sample,
    watch(child) {
      use = {};
      launched = false;
      try {
        const take = read(child, sample);
        take();
        const timer = every(take, 1000);
        child.once("exit", () => clearInterval(timer));
      } catch {
        // Losing the sampler must leave the command and its exit alone.
      }
    },
    ended: (text) => cpu(childSeconds(text)),
    reading: () => ({ ...use }),
  };
}
