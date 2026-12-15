#!/usr/bin/env node
/**
 * `node bench/repin.mjs REF`: pins the scratch set (bench/lib/scenarios.mjs SCRATCH_SET) to REF and renders each
 * repository's .github/workflows/pendulum.yml from REF's own template, so a release check of REF (`node bench/drill.mjs
 * --run-selected BASE..REF`) runs REF's code under REF's jobs. REF resolves in this checkout: a tag, a branch or a SHA.
 * On every repository at once, with the operator's `gh` login:
 *
 *   - renders its pendulum.yml with REF's own setup (REF's plugin/, `setup.mjs --apply workflow` on a shallow clone,
 *     bench/lib/render.mjs): REF's jobs, every setting the file states kept (the review policy, the spend caps,
 *     PENDULUM_INSTALL, the board), every Pendulum step pinned to REF's full commit SHA with a `# vX.Y.Z` comment (git
 *     describe; else its short SHA);
 *   - skips it when its file already is that render (every pin REF's SHA; the `# label` beside a pin aside);
 *   - closes what earlier bench runs left open on it, each logged with the run that left it (an issue or PR with the
 *     bench's mark, or Pendulum's PR of such an issue, whose run's process has ended; lib/scenarios.mjs clearLeftovers),
 *     and refuses it at once, naming each, when anything else is open (a person's, or a run still going: a new
 *     workflow would change it mid-run);
 *   - otherwise opens a PR with the render, waits for the base's required checks on it, enqueues it in the merge queue
 *     (`enqueuePullRequest`: auto-merge is off; a squash merge where the base has no queue) and waits for the merge; it
 *     fails at once if the queue drops the PR. Its branch is then deleted. A PR that fails is closed with its branch,
 *     and the line says how it ended.
 *
 * A scenario that needs a setting the file does not state sets it for its own run (store-cache's PENDULUM_INSTALL).
 * REF's commit must be on GitHub (clockgrove/pendulum) before anything is written.
 *
 * One line per repository. Exit 0 when every one is pinned and rendered (already, or now merged), 1 otherwise, 64 usage.
 *
 *   --repo OWNER/NAME   only this repository of the set (repeatable)
 *   --help              this text
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { ghApi } from "./lib/gh.mjs";
import { landFiles } from "./lib/land.mjs";
import { firstDifference, pluginAt, rendered, renderedWorkflow } from "./lib/render.mjs";
import { benchMark, benchProcess, clearLeftovers, pinLabel, pinRefs, SCRATCH_SET, unpushed } from "./lib/scenarios.mjs";

const run = promisify(execFile);
const root = join(resolve(new URL(".", import.meta.url).pathname), "..");
const PATH = ".github/workflows/pendulum.yml";

const usage = (m) => {
  process.stderr.write(`${m}\nSee the header of bench/repin.mjs.\n`);
  process.exit(64);
};
let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, options: { repo: { type: "string", multiple: true }, help: { type: "boolean", short: "h" } } });
} catch (e) {
  usage(e.message.split("\n")[0]);
}
const { values, positionals } = parsed;
if (values.help) {
  process.stdout.write(`${/\/\*\*([\s\S]*?)\*\//.exec(readFileSync(new URL(import.meta.url), "utf8"))[1].replace(/^ \* ?/gm, "").trim()}\n`);
  process.exit(0);
}
if (positionals.length !== 1 || positionals[0].startsWith("-")) usage("give one REF");
const ref = positionals[0];
const repos = values.repo ?? SCRATCH_SET;
for (const r of repos) if (!SCRATCH_SET.includes(r.toLowerCase())) usage(`${r} is not in the scratch set (${SCRATCH_SET.join(", ")})`);

const git = async (...args) => (await run("git", ["-C", root, ...args])).stdout.trim();
const commitOf = (r) => git("rev-parse", "--verify", "-q", `${r}^{commit}`).catch(() => "");
const sha = await commitOf(ref);
if (!sha) usage(`${ref} does not resolve to a commit in this checkout; fetch it first`);
// Before any write: a commit GitHub does not have would be pinned everywhere and never run.
const away = await unpushed(sha, ghApi).catch((e) => `its commit could not be read on GitHub (${String(e.message).slice(0, 160)})`);
if (away) {
  process.stdout.write(`FAIL: ${ref} ${away}; nothing was changed\n`);
  process.exit(1);
}
const label = await pinLabel(sha, git);
const stamp = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, "");
// The bench's mark on the PRs this repin opens: a release check knows one this process left open for a leftover.
const mark = benchMark({ run: `repin ${label}`, startedAt: new Date().toISOString(), ...benchProcess() });

/** One repository's repin and render (`plugin`, REF's extracted plugin/); its report line. */
async function repin(repo, plugin) {
  const say = (l) => process.stderr.write(`[${repo}] ${l}\n`);
  const base = (await ghApi(`repos/${repo}`)).default_branch;
  const r = await renderedWorkflow(repo, { plugin, sha, label });
  const refs = pinRefs(r.before);
  if (!refs?.length) return `FAIL ${repo}: its ${PATH} ${refs === null ? "does not parse" : "has no clockgrove/pendulum pin"}`;
  if (rendered(r, sha, label)) return `OK ${repo}: already pins ${label} (${sha.slice(0, 8)}) and is its template's render`;
  if (!pinRefs(r.after)?.every((x) => x === sha)) return `FAIL ${repo}: the render of its ${PATH} has a Pendulum pin the rewrite does not reach (a multi-line uses:?); render it by hand`;
  const close = (item, comment) => (item.head ? run("gh", ["pr", "close", String(item.number), "-R", repo, "--delete-branch", "--comment", comment]) : run("gh", ["issue", "close", String(item.number), "-R", repo, "--reason", "not planned", "--comment", comment]));
  const { refusal } = await clearLeftovers(repo, { read: ghApi, close, by: "the bench's repin (bench/repin.mjs)", log: say });
  if (refusal) return `FAIL ${repo}: not idle: ${refusal}; its workflow stays as it is (pins ${refs.join(", ")})`;
  const branch = `bench/repin-${sha.slice(0, 8)}-${stamp}`;
  const title = `${PATH}: pin clockgrove/pendulum at ${label}, rendered from its template`;
  say(`its ${PATH} differs from ${label}'s render from line ${firstDifference(r.before, r.after)}`);
  try {
    const landed = await landFiles(repo, { base, branch, title, body: `Pins every clockgrove/pendulum step to ${sha} (${label}) and renders the jobs from that commit's plugin/workflow-template.yml with its own setup (\`setup.mjs --apply workflow\`, every setting the file states kept), for a release check of that commit (bench/repin.mjs).\n\n${mark}\n`, files: [{ path: PATH, content: r.after }], say });
    return `OK ${repo}: pinned ${label} (${sha.slice(0, 8)}) and rendered by PR #${landed.number}, merged${landed.branchLeft ? `; its branch ${landed.branchLeft} is left: delete it by hand` : ""}`;
  } catch (e) {
    return `FAIL ${repo}: ${String(e.message).slice(0, 240)}${e.after ? `; ${e.after}` : ""}`;
  }
}

let at;
try {
  at = await pluginAt(root, sha);
} catch (e) {
  process.stdout.write(`FAIL: ${e.message}; nothing was changed\n`);
  process.exit(1);
}
let lines;
try {
  lines = await Promise.all(repos.map((r) => repin(r, at.plugin).catch((e) => `FAIL ${r}: ${String(e.message).slice(0, 240)}`)));
} finally {
  at.remove();
}
for (const l of lines) process.stdout.write(`${l}\n`);
process.exit(lines.every((l) => l.startsWith("OK ")) ? 0 : 1);
