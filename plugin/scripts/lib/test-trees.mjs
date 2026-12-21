// A test run on the PR's head and on an earlier commit's tree with only the test's own files as the head has them: what
// tells whether a test fails without the change it stands for. Two checks use it: the test a reply to a review finding
// names (finding-check.mjs namedTestRunner, #516) and the test plan.json names for an acceptance entry (base-proofs.mjs,
// #1556). Both run in the stage's checkout itself, through its validation path (checkout.mjs runValidation: the stage's
// sandbox and env), so nothing is cloned or installed for them; its git runs in the agent's sandbox too.
import { backend } from "./backend.mjs";
import { runValidation } from "./checkout.mjs";
import { scrubbedEnv } from "./harness.mjs";
import { log } from "./inputs.mjs";
import { coverReads, dependencyFile, dependencyKind, governingLock, lockCandidates, lockfileChanged, packageInstallChanged, packageOutsideLockChanged } from "./logic.mjs";
import { exec } from "./proc.mjs";

/** The time a test's run leaves the stage for its exit, and the least a run is worth starting with. */
export const TEST_RESERVE_MS = 3 * 60_000;
export const TEST_MIN_MS = 60_000;

/** A commit as a note names it. */
const short = (sha) => String(sha || "").slice(0, 7);

/** git in the checkout `cwd`, through the stage's sandbox (backend.mjs) on `env` scrubbed: `{code, stdout, stderr}`, never throws. */
export function checkoutGit(cwd, env) {
  const gitEnv = { ...scrubbedEnv(env), GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" };
  return (args) => exec(...backend(gitEnv).sandbox.git(["git", "-C", cwd, ...args], gitEnv), { env: gitEnv }).catch((e) => ({ code: null, stdout: "", stderr: String(e?.message || e) }));
}

/**
 * The checkout on the PR's head (`head`) as a place to run a test on two trees:
 * - `onHead(line)`: the command on the head;
 * - `onBefore(before, files, line)`: the command on the tree of commit `before` with the head's copy of each of `files`
 *   put back, then the checkout back on the head (`git reset --hard`), HEAD and a clean tracked tree checked. Not run
 *   where a dependency manifest or lockfile changed since (`moved`, those paths): the checkout's installed dependencies
 *   are the head's (dependencyFile: an npm lockfile changed in what an install puts in place, logic.mjs lockfileChanged,
 *   or any other lockfile; a package.json a lockfile records as a project where what no lockfile records changed, one
 *   with none where a field an install reads changed: governingLock, packageOutsideLockChanged, packageInstallChanged);
 * - `onlyHere(paths)`: those of `paths` that name a file or folder on the head;
 * - `broken()`: why no further test runs, once the checkout could not be put back on the head.
 * Each run gets the stage's time left (`timeoutMs()`) less `reserveMs`, and none starts with under `minMs` of it. A run
 * resolves `{green, code, output, failed}` (`failed`: runValidation's result of a red), or `{unchecked: why}` when it says nothing: a checkout not at the head or not clean,
 * a sandbox that did not start, a run that timed out or changed tracked files, a `before` the checkout lacks, too little
 * time.
 */
export function openTestTree({ checkout, env = process.env, head = null, timeoutMs, reserveMs = TEST_RESERVE_MS, minMs = TEST_MIN_MS }) {
  const git = checkoutGit(checkout, env);
  let broken = null;
  // The checkout as the stage left it: HEAD at the head, and no tracked file changed.
  const atHead = async () => {
    const h = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
    if (h.code !== 0 || h.stdout.trim() !== head) return `the checkout is on ${short(h.stdout.trim()) || "no commit"}, not the PR's head ${short(head)}`;
    const s = await git(["status", "--porcelain", "--untracked-files=no"]);
    return s.code !== 0 ? "the checkout's status could not be read" : s.stdout.trim() ? "the checkout has changed tracked files" : null;
  };
  const back = async () => {
    const r = await git(["reset", "-q", "--hard", head]);
    const left = r.code === 0 ? await atHead() : "git reset failed";
    if (left) {
      broken = `the checkout could not be put back on the PR's head (${left})`;
      log(`test runs: ${broken}; no further test runs on another tree in this stage`);
    }
    return left;
  };
  const run = async (line) => {
    const cap = timeoutMs() - reserveMs;
    if (cap < minMs) return { unchecked: "too little of the stage's time is left to run it" };
    const r = await runValidation(checkout, [line], { timeoutMs: cap, env }).catch((e) => ({ error: String(e?.message || e).slice(0, 160) }));
    if (r.error) return { unchecked: `\`${line}\` could not start (${r.error})` };
    if (r.sandboxStart?.length) return { unchecked: `\`${line}\` did not start: its sandbox failed to start` };
    if (r.failed?.timedOut) return { unchecked: `\`${line}\` timed out` };
    return { green: !!r.green, code: r.failed ? r.failed.code : 0, output: r.failed?.output ?? "", failed: r.failed ?? null };
  };
  const onHead = async (line) => {
    if (broken) return { unchecked: broken };
    const wrong = await atHead();
    if (wrong) return { unchecked: wrong };
    const r = await run(line);
    if (!r.unchecked && !(await atHead())) return r;
    const left = await back();
    return { unchecked: r.unchecked || left || "the test changed tracked files" };
  };
  // The dependency files that changed between `before` and the head: a run on `before` keeps the head's node_modules,
  // which a lockfile decides (logic.mjs). An npm lockfile counts only where it changed in what an install puts in place
  // (lockfileChanged: a release bump does not); any other lockfile counts. A package.json that a lockfile there at both
  // ends records as a project (governingLock) counts only where what no lockfile records changed
  // (packageOutsideLockChanged); one with none, where a field an install reads changed (packageInstallChanged). A file
  // added, deleted or unreadable at either end counts.
  const dependenciesMoved = async (before, changed) => {
    const textAt = async (sha, p) => {
      const r = await git(["show", `${sha}:${p}`]);
      return r.code === 0 && !r.truncated ? r.stdout : null;
    };
    const governed = async (p) => {
      const candidates = lockCandidates(p);
      const at = async (sha) => {
        const r = await git(["ls-tree", "-r", "--name-only", "-z", sha, "--", ...candidates]);
        return r.code === 0 && !r.truncated ? new Set(r.stdout.split("\0").filter(Boolean)) : new Set();
      };
      const [was, now] = [await at(before), await at(head)];
      const present = candidates.filter((c) => was.has(c) && now.has(c));
      // An ancestor's lockfile, read at the head: the one that governs is unchanged, so the same at both ends.
      const texts = new Map();
      for (const c of coverReads(p, present)) texts.set(c, await textAt(head, c));
      return governingLock(p, present, texts).length > 0;
    };
    const deps = [];
    for (const p of changed) {
      if (!p || !dependencyFile(p)) continue;
      const kind = dependencyKind(p);
      if (kind === "npm-lock" && !lockfileChanged(p, await textAt(before, p), await textAt(head, p))) continue;
      if (kind === "package") {
        const [was, now] = [await textAt(before, p), await textAt(head, p)];
        if (!((await governed(p)) ? packageOutsideLockChanged(was, now) : packageInstallChanged(was, now))) continue;
      }
      deps.push(p);
    }
    return deps;
  };
  const onBefore = async (before, files, line) => {
    if (broken) return { unchecked: broken };
    const wrong = await atHead();
    if (wrong) return { unchecked: wrong };
    const changed = await git(["diff", "--name-only", "-z", before, head, "--"]);
    if (changed.code !== 0) return { unchecked: `the commit ${short(before)} is not in the checkout` };
    const moved = await dependenciesMoved(before, changed.stdout.split("\0"));
    if (moved.length) return { moved, unchecked: `a dependency manifest or lockfile changed since ${short(before)} (${moved.slice(0, 3).join(", ")}), so its code cannot run as it was` };
    const restored = await git(["restore", `--source=${before}`, "--staged", "--worktree", "--", "."]);
    // Each file by its name alone: a `[` in a path is no pattern.
    const kept = restored.code === 0 && files.length ? await git(["--literal-pathspecs", "restore", `--source=${head}`, "--staged", "--worktree", "--", ...files]) : restored;
    const r = kept.code === 0 ? await run(line) : { unchecked: `the tree of ${short(before)} could not be set out in the checkout` };
    const left = await back();
    return r.unchecked || left ? { unchecked: r.unchecked || left } : r;
  };
  const onlyHere = async (paths) => {
    const here = [];
    for (const p of paths) if ((await git(["cat-file", "-e", `${head}:${p}`])).code === 0) here.push(p);
    return here;
  };
  return { onHead, onBefore, onlyHere, broken: () => broken };
}
