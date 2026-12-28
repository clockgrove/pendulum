// A bench repository's .github/workflows/pendulum.yml as the commit under test's own setup renders it (bench/lib/fresh.mjs,
// as the release check makes each repository). Setup's render (plugin/scripts/setup.mjs --apply workflow) keeps every
// setting the file states (the review policy, the spend caps, PENDULUM_INSTALL, the runner, the CI workflow) and takes the
// jobs from the commit's own template, so the check runs the commit's code under the commit's jobs.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { repinWorkflow } from "./scenarios.mjs";

const run = promisify(execFile);

/**
 * The environment the commit's setup and doctor run in: this shell's, without any PENDULUM_* (each would be a setting
 * given over the file's), GITHUB_ACTIONS, GITHUB_OUTPUT or RUNNER_* (they would read themselves as a job's step).
 */
export const setupEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PENDULUM_") && !k.startsWith("RUNNER_") && k !== "GITHUB_ACTIONS" && k !== "GITHUB_OUTPUT"));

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
    throw new Error(`could not take plugin/ from ${sha.slice(0, 8)} (${String(e.stderr || e.message).trim().slice(0, 160)})`, { cause: e });
  }
  return { plugin: join(dir, "plugin"), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Renders the pendulum.yml in the working tree `tree` (repository `repo`'s first commit) with `plugin`'s setup (its
 * workflow step alone, which changes nothing on GitHub), every Pendulum step of every workflow then pinned to `sha` and labelled `label`
 * (repinWorkflow). Throws when setup fails.
 */
export async function renderWorkflowIn(tree, { repo, plugin, sha, label }) {
  const args = [join(plugin, "scripts", "setup.mjs"), "--repo", repo, "--checkout", tree, "--apply", "workflow", "--action", `clockgrove/pendulum@${sha}`, "--yes"];
  await run(process.execPath, args, { cwd: tree, env: setupEnv(), maxBuffer: 16 * 1024 * 1024 }).catch((e) => {
    throw new Error(`setup's workflow step failed: ${String(e.stderr || e.message).trim().split("\n").at(-1).slice(0, 200)}`);
  });
  // Every workflow: a scenario's own (its `fresh` files) may run Pendulum's action too.
  const dir = join(tree, ".github", "workflows");
  for (const name of readdirSync(dir)) writeFileSync(join(dir, name), repinWorkflow(readFileSync(join(dir, name), "utf8"), sha, label));
}
