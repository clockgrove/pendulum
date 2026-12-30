// A local validation command has its own sandbox but shares its cgroup with other work. The stage process also
// waits for many commands at once. Neither set of counters belongs to this command.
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

// One off-thread treeUse for all commands running together. Never wait for a sample, even on exit. Only take
// readings that came back while this particular launch was alive (a sandbox can be relaunched).
let sampler;
const live = new Map();
let serial = 0;
function watch(child, sample) {
  const id = ++serial;
  try {
    if (!sampler) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { checkUse: true }, execArgv: [] });
      worker.on("error", () => {});
      worker.on("exit", () => { if (sampler === worker) sampler = null; });
      worker.on("message", (samples) => {
        for (const [key, bytes] of samples) live.get(key)?.(bytes);
      });
      worker.unref();
      sampler = worker;
    }
    const worker = sampler;
    worker.postMessage({ id, pid: child.pid });
    live.set(id, sample);
    child.once("exit", () => {
      live.delete(id);
      if (sampler === worker) worker.postMessage({ id });
    });
  } catch {
    // No sample.
  }
}

if (workerData?.checkUse) {
  const { treeUse, STALL } = await import("./machine.mjs");
  const hosts = new Map();
  let timer;
  let pending = false;
  const sample = () => {
    pending = false;
    if (!hosts.size) return;
    const look = treeUse([...hosts.values()]);
    if (look) parentPort.postMessage([...hosts].map(([id, pid]) => [id, look.hosts.get(pid)?.bytes]));
    timer = setTimeout(sample, STALL.everyMs);
  };
  parentPort.on("message", ({ id, pid }) => {
    if (pid) hosts.set(id, pid);
    else hosts.delete(id);
    if (!hosts.size) clearTimeout(timer);
    else if (pid && !pending) {
      // Batch new launches in this turn, even when a longer command already has a sample scheduled.
      pending = true;
      clearTimeout(timer);
      setImmediate(sample);
    }
  });
}

/** Best effort. The wall span is recorded on every platform, independent of these Linux counters. */
export function measureCheck() {
  const use = {};
  return {
    script: SCRIPT,
    sample(bytes) {
      if (bytes > 0) use.peakBytes = Math.max(use.peakBytes ?? 0, bytes);
    },
    watch(child) {
      delete use.peakBytes;
      watch(child, this.sample);
    },
    ended: (text) => {
      const cpuSeconds = childSeconds(text);
      if (cpuSeconds !== null) use.cpuSeconds = cpuSeconds;
    },
    reading: () => ({ ...use, ...(use.peakBytes ? { peak: "sampled" } : {}) }),
  };
}
