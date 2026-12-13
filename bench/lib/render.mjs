// A scratch repository's .github/workflows/pendulum.yml as the pinned commit's own setup renders it (bench/repin.mjs,
// and the release check's preflight in bench/drill.mjs --run-selected). A repin that only swapped `uses:` pins left
// every scratch drill running the commit's code under the jobs of the template the file was first rendered from (#1146:
// no pendulum-store cache steps months on). Setup's re-render (plugin/scripts/setup.mjs --apply workflow) keeps every
// setting the file states (the review policy, the spend caps, PENDULUM_INSTALL, the board, the runner, the CI workflow)
// and takes the jobs from the commit's own template, so a scenario that needs another setting sets it for its run.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { pinRefs, repinWorkflow } from "./scenarios.mjs";

const run = promisify(execFile);
const PATH = ".github/workflows/pendulum.yml";

/**
 * The environment the commit's setup runs in: this shell's, without any PENDULUM_* (each would be a setting given over
 * the file's), GITHUB_ACTIONS, GITHUB_OUTPUT or RUNNER_* (setup would read itself as a job's step), as doctor runs in
 * the release check.
 */
const setupEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PENDULUM_") && !k.startsWith("RUNNER_") && k !== "GITHUB_ACTIONS" && k !== "GITHUB_OUTPUT"));

/**
 * Commit `sha`'s plugin/ (`git archive` in the checkout at `root`), extracted under a new temp directory: `{plugin,
 * remove}`, `plugin` the extracted plugin/ directory, `remove()` deleting it all. The plugin runs with nothing installed.
 */
export async function pluginAt(root, sha) {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-render-"));
  try {
    await run("git", ["-C", root, "archive", "--format=tar", "-o", join(dir, "plugin.tar"), sha, "plugin"]);
    await run("tar", ["-xf", join(dir, "plugin.tar"), "-C", dir]);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`could not take plugin/ from ${sha.slice(0, 8)} (${String(e.stderr || e.message).trim().slice(0, 160)})`);
  }
  return { plugin: join(dir, "plugin"), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * `repo`'s pendulum.yml on its default branch (`before`) and as `plugin`'s setup renders it over that file with every
 * Pendulum step pinned to `sha` and labelled `label` (`after`, repinWorkflow): setup's workflow step, run on a shallow
 * clone (its setup command's files are read there), changes nothing on GitHub. Throws when the clone or setup fails.
 */
export async function renderedWorkflow(repo, { plugin, sha, label, signal }) {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-render-clone-"));
  try {
    const clone = join(dir, "clone");
    await run("gh", ["repo", "clone", repo, clone, "--", "--depth", "1", "--quiet"], { signal }).catch((e) => {
      throw new Error(`the clone failed: ${String(e.stderr || e.message).trim().slice(0, 160)}`);
    });
    const file = join(clone, PATH);
    const before = readFileSync(file, "utf8");
    const args = [join(plugin, "scripts", "setup.mjs"), "--repo", repo, "--checkout", clone, "--apply", "workflow", "--action", `clockgrove/pendulum@${sha}`, "--yes"];
    await run(process.execPath, args, { cwd: clone, env: setupEnv(), signal, maxBuffer: 16 * 1024 * 1024 }).catch((e) => {
      throw new Error(`setup's workflow step failed: ${String(e.stderr || e.message).trim().split("\n").at(-1).slice(0, 200)}`);
    });
    return { before, after: repinWorkflow(readFileSync(file, "utf8"), sha, label) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Whether `before` (a pendulum.yml) is already `after` (renderedWorkflow's for commit `sha`, labelled `label`): every
 * Pendulum pin is `sha` itself and the rest is the same text, but for the label beside the pins. A pin's `# label` alone
 * (a short SHA, written before the commit was tagged) is no reason to land a PR.
 */
export const rendered = ({ before, after }, sha, label) => !!pinRefs(before)?.length && pinRefs(before).every((r) => r === sha) && repinWorkflow(before, sha, label) === after;

/** The first line (1-based) where `a` and `b` differ, or 0 when they are the same text. */
export function firstDifference(a, b) {
  const [x, y] = [String(a).split("\n"), String(b).split("\n")];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return i + 1;
  return 0;
}
