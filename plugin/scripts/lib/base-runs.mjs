// Whether a local validation command's red is the default branch's (#1103). A test that fails on the default branch
// fails in every Objective's stage that runs it: each spent a fix pass on a red no change of its own could fix, and often
// Blocked as the work's. So a failing command is run once on the default branch's head (checkout.mjs scratchRun), and
// how it ended there is kept by that head: in the stage (every red the stage sees on that head reads it) and, in local
// mode, in one file beside the Objectives' directories (PENDULUM_LOCAL_BASE_RUNS, which `pendulum serve` hands every
// stage on the machine), so another Objective's stage that meets the red reads the record and runs nothing on the base.
// The file holds one head: a run on another head replaces it. It is a cache of what a run would say, never a state:
// GitHub holds the wait itself (base-wait.mjs), and a lost file costs one more run. Whether a red there is the same
// failure is reds.mjs commandsDetail's decision; nothing here reads a command's output.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { commandInterrupted, scratchRun } from "./checkout.mjs";
import { log, redactSecrets } from "./inputs.mjs";
import { takeSlot } from "./machine.mjs";
import { commandRun } from "./reds.mjs";

/** The machine's record of the commands' runs on `sha` (`file`: {sha, commands}), by command; empty for another head, no file or one that does not parse. */
export function readBaseRuns(file, sha) {
  try {
    const d = JSON.parse(readFileSync(file, "utf8"));
    if (d?.sha !== sha || !d.commands || typeof d.commands !== "object") return new Map();
    return new Map(Object.entries(d.commands).filter(([, r]) => typeof r?.ok === "boolean"));
  } catch {
    return new Map();
  }
}

/**
 * Add `runs` (by command) to the machine's record of `sha`: the file's own commands are kept when it holds that head,
 * and replaced whole when it holds another (the record of a head the default branch has left is no use). Written beside
 * and renamed, so a reader never sees half a file. A record that cannot be written costs the next stage a run.
 */
export function keepBaseRuns(file, sha, runs, refresh = false) {
  // Serialize the read and rename too. A stage can finish between them in another process.
  let writer;
  try {
    writer = takeSlot({ dir: `${file}.lock`, budget: 1 });
    if (!writer) return;
    const commands = readBaseRuns(file, sha);
    const known = commands.size;
    for (const [command, run] of runs) {
      if (!refresh || !commands.has(command)) commands.set(command, run);
    }
    if (refresh && known === commands.size) return;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ sha, commands: Object.fromEntries(commands) }));
    renameSync(tmp, file);
  } catch (e) {
    log(`base runs: the record of ${String(sha).slice(0, 7)} could not be written (${String(e?.message || e).slice(0, 120)})`);
  } finally {
    writer?.release();
  }
}

/** A niced refresh can fail under load. Its passes only fill gaps in the stage verdicts for this head. */
export function recordBaseRuns(file, sha, results, { refresh = false } = {}) {
  const runs = new Map(results.map((r) => [r.command, commandRun(r)]));
  const finished = new Map();
  for (const [command, kept] of runs) if (!commandInterrupted(kept) && (!refresh || kept.ok)) finished.set(command, redactSecrets(kept));
  if (file && finished.size) keepBaseRuns(file, sha, finished, refresh);
  return runs;
}

/**
 * How `commands` ran on the default branch's head `sha`: {sha, runs, ran, skipped}. `runs`: by command, what is known of
 * its run there (reds.mjs commandRun), from this stage's own results (`memo`, a Map the stage keeps), else the machine's
 * record (`file`; `recorded` on those), else `run(missing)` now: the commands neither holds, run there once together
 * (resolving {results} as checkout.mjs runValidation gives them, or {skipped} with why it could not run them, and
 * `sandboxStart` when a sandbox did not start, which is not kept), said
 * first (`onRun(missing, sha)`). `ran`: the commands run now. A run that finished (passed, or failed with its exit) is
 * kept in both. One its bound ended says nothing of the commit: the stage keeps it, so its next red does not run it
 * again, and the machine's record does not. A default branch that could not be run (`skipped`) is kept by the stage too, unless a sandbox did not start.
 */
export async function baseRunsOf({ sha, commands, memo = new Map(), file = null, run, onRun = null }) {
  const key = (c) => `${sha}\n${c}`;
  const recorded = file ? readBaseRuns(file, sha) : new Map();
  const runs = new Map();
  for (const c of commands) {
    const known = memo.get(key(c)) ?? (recorded.has(c) ? { ...recorded.get(c), recorded: true } : null);
    if (known) runs.set(c, known);
  }
  const missing = commands.filter((c) => !runs.has(c));
  if (!missing.length) return { sha, runs, ran: [], skipped: null };
  const unrun = `${sha}\n`;
  if (memo.has(unrun)) return { sha, runs, ran: [], skipped: memo.get(unrun) };
  if (onRun) await onRun(missing, sha);
  const made = await run(missing);
  if (made.skipped) {
    // A sandbox that did not start (`sandboxStart`) says nothing of the commit: the stage's next red runs it again.
    if (!made.sandboxStart?.length) memo.set(unrun, made.skipped);
    return { sha, runs, ran: [], skipped: made.skipped };
  }
  for (const [command, kept] of recordBaseRuns(file, sha, made.results || [])) {
    runs.set(command, kept);
    memo.set(key(command), kept);
  }
  return { sha, runs, ran: missing, skipped: null };
}

/**
 * A stage's reading of the default branch for its local validation reds (validationLoop `baseRuns`): `branch`, the
 * default branch's name, and `of({commands, env, timeoutMs, onRun})`, baseRunsOf on the default branch's head as Pendulum's
 * mirror has it now (`head()`: outbox.mjs box.trunk), with the stage's install (`install`, `tools`: checkout.mjs
 * installCommand, installTools), its Git LFS copy (`media`: checkout.mjs openScratchMedia) and the machine's record
 * (`file`, null where no stage shares a disk: each stage runs the base itself). Null from `of` when the mirror names no
 * commit. Before a run, `store(sha, {timeoutMs})` (outbox.mjs box.lfsStore) brings the Git LFS objects that head's
 * `.lfsconfig` fetches into the checkout's store, within the run's own `timeoutMs`: the run gets what it leaves, and a
 * download that spends it all leaves the head unrun (`skipped`); a head whose fetched media the store still lacks is
 * not run (checkout.mjs scratchRun `skipped`), and nothing is said of it.
 */
export function openBaseRuns({ checkout, branch, head, install = null, tools = [], media = null, store = null, file = null, run = scratchRun }) {
  const memo = new Map();
  return {
    branch,
    of: async ({ commands, env, timeoutMs, onRun = null }) => {
      const sha = head();
      if (!sha) return null;
      const runOn = async (missing) => {
        // The download and the run share the one bound (#1138): the run gets what the download leaves, and none is
        // started once it is spent. A failed download leaves the objects missing, which the run then names.
        const from = Date.now();
        if (store) await Promise.resolve().then(() => store(sha, { timeoutMs })).catch(() => "");
        const left = timeoutMs ? timeoutMs - (Date.now() - from) : timeoutMs;
        if (timeoutMs && left <= 0) return { skipped: `the Git LFS download for ${sha.slice(0, 7)} took the whole of its run's bound` };
        return run(checkout, { sha, commands: missing, install, tools, media, env, timeoutMs: left });
      };
      return baseRunsOf({ sha, commands, memo, file, onRun, run: runOn });
    },
  };
}
