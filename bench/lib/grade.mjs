/**
 * What the judge (lib/judge.mjs), the auto-grader (lib/grade-auto.mjs) and
 * its mutation pass (lib/mutate.mjs) share: a checkout of one commit, and a
 * command run in it under a timeout.
 *
 * Grader contract (bench/README.md#Grader), which bench/grade-auto.mjs
 * keeps: the command runs in a shell, its working directory the checkout,
 * with BENCH_TREE (the checkout), BENCH_COMMIT (the commit),
 * BENCH_DEFINITION (the definition file) and BENCH_OUT (where to write) in
 * its environment. It writes `{ graderVersion, criteria: [{ id, text,
 * verdict, method, evidence }], metrics }` to BENCH_OUT, each verdict
 * `pass`, `fail` or `unknown`; `metrics`, optional, maps a name to a number,
 * such as the delivered tests' mutation score (#2224). Also optional, from a
 * grader that reviews as well as grades (#2273): `findings` (each `{ id,
 * severity, title, evidence, reproduce }`, severity `defect`, `quality` or
 * `minor`), `mutation` (`{ survived, killed, examples }`), `cost` and
 * `durationMs`.
 */
import { execFileSync, spawn } from "node:child_process";

/** A finding's severity: `defect` violates a criterion the Objective states. */
export const SEVERITIES = ["defect", "quality", "minor"];
/** How much of a command's output is kept: its end. */
const TAIL = 2000;

/**
 * `commit` of repository `repo` checked out into the new directory `tree`: a
 * clone sharing `repo`'s objects, so nothing is fetched and `repo` is only
 * read. LFS files stay pointers (no smudge from an unknown remote); a
 * command that needs them runs `git lfs pull` itself.
 */
export function checkoutInto(repo, commit, tree) {
  const env = { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" };
  const run = (args) =>
    execFileSync("git", args, { env, stdio: ["ignore", "pipe", "pipe"] });
  try {
    run(["clone", "--quiet", "--shared", "--no-checkout", repo, tree]);
    run(["-C", tree, "checkout", "--quiet", "--detach", commit]);
  } catch (error) {
    throw new Error(
      `can't check out ${commit} from ${repo}: ${String(error.stderr ?? error.message).trim()}`,
      { cause: error },
    );
  }
}

/** How long a command that timed out has, after SIGTERM, before its process group is killed. */
const GRACE_MS = 5_000;

/**
 * The command run in a shell of its own process group, stopped whole at
 * `timeoutMs`: SIGTERM, then SIGKILL once it exits or GRACE_MS later, so
 * whatever it started in its group goes too, and a command that keeps
 * process groups of its own (bench/grade-auto.mjs) can stop them first.
 * `groups`, a Set, holds the group's id while it runs.
 */
export function runCommand(command, { cwd, env, timeoutMs, groups }) {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) groups?.add(child.pid);
    let output = "";
    const keep = (text) => {
      output = (output + text).slice(-TAIL);
    };
    child.stdout.setEncoding("utf8").on("data", keep);
    child.stderr.setEncoding("utf8").on("data", keep);
    const signalGroup = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    let timedOut = false;
    let grace;
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup("SIGTERM");
      grace = setTimeout(() => signalGroup("SIGKILL"), GRACE_MS);
    }, timeoutMs);
    const settle = (result) => {
      clearTimeout(timer);
      clearTimeout(grace);
      // Whatever of its group outlived it.
      if (timedOut) signalGroup("SIGKILL");
      groups?.delete(child.pid);
      resolve(result);
    };
    child.on("error", (error) => {
      settle({ code: null, output: error.message, timedOut });
    });
    child.on("close", (code, signal) => {
      settle({ code, signal, output, timedOut });
    });
  });
}
