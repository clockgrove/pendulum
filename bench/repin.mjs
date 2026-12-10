#!/usr/bin/env node
/**
 * `node bench/repin.mjs REF`: pins the scratch set (bench/lib/scenarios.mjs SCRATCH_SET) to REF, so a release check of
 * REF (`node bench/drill.mjs --run-selected BASE..REF`) can start. REF resolves in this checkout: a tag, a branch or a
 * SHA. On every repository at once, with the operator's `gh` login:
 *
 *   - skips it when every `clockgrove/pendulum` pin in its .github/workflows/pendulum.yml already resolves to REF's commit;
 *   - refuses it when it has an open issue or PR (a run may be using it: a new pin would change it mid-run);
 *   - otherwise opens a PR setting every such pin to REF's full commit SHA with a `# vX.Y.Z` comment (git describe), waits
 *     for the base's required checks on it, enqueues it in the merge queue (`enqueuePullRequest`: auto-merge is off; a
 *     squash merge where the base has no queue) and waits for the merge; it fails at once if the queue drops the PR. Its
 *     branch is then deleted. A PR that fails is closed with its branch, and the line says how it ended.
 *
 * REF's commit must be on GitHub (clockgrove/pendulum) before anything is written; its `# label` is its own release tag,
 * else its short SHA.
 *
 * One line per repository. Exit 0 when every one is pinned (already, or now merged), 1 otherwise, 64 usage.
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
import { pinLabel, pinRefs, repinWorkflow, SCRATCH_SET, unpushed } from "./lib/scenarios.mjs";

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

/** One repository's repin; its report line. */
async function repin(repo) {
  const say = (l) => process.stderr.write(`[${repo}] ${l}\n`);
  const base = (await ghApi(`repos/${repo}`)).default_branch;
  const cur = await ghApi(`repos/${repo}/contents/${PATH}?ref=${encodeURIComponent(base)}`);
  const text = Buffer.from(cur.content || "", "base64").toString("utf8");
  const refs = pinRefs(text);
  if (!refs?.length) return `FAIL ${repo}: its ${PATH} ${refs === null ? "does not parse" : "has no clockgrove/pendulum pin"}`;
  const resolved = await Promise.all(refs.map(commitOf));
  if (resolved.every((c) => c === sha)) return `OK ${repo}: already pins ${label} (${sha.slice(0, 8)})`;
  const issues = (await ghApi(`repos/${repo}/issues?state=open&per_page=100`, { paginate: true })).filter((x) => !x.pull_request).length;
  const prs = (await ghApi(`repos/${repo}/pulls?state=open&per_page=100`, { paginate: true })).length;
  if (issues || prs) return `FAIL ${repo}: not idle (${issues} open issue(s), ${prs} open PR(s)); a run may be using it, so its pin stays ${refs.join(", ")}`;
  const next = repinWorkflow(text, sha, label);
  if (!pinRefs(next)?.every((r) => r === sha)) return `FAIL ${repo}: its ${PATH} has a Pendulum pin the rewrite does not reach (a multi-line uses:?); pin it by hand`;
  const branch = `bench/repin-${sha.slice(0, 8)}-${stamp}`;
  const title = `${PATH}: pin clockgrove/pendulum at ${label}`;
  try {
    const landed = await landFiles(repo, { base, branch, title, body: `Pins every clockgrove/pendulum step to ${sha} (${label}) for a release check of that commit (bench/repin.mjs).`, files: [{ path: PATH, content: next }], say });
    return `OK ${repo}: pinned ${label} (${sha.slice(0, 8)}) by PR #${landed.number}, merged${landed.branchLeft ? `; its branch ${landed.branchLeft} is left: delete it by hand` : ""}`;
  } catch (e) {
    return `FAIL ${repo}: ${String(e.message).slice(0, 240)}${e.after ? `; ${e.after}` : ""}`;
  }
}

const lines = await Promise.all(repos.map((r) => repin(r).catch((e) => `FAIL ${r}: ${String(e.message).slice(0, 240)}`)));
for (const l of lines) process.stdout.write(`${l}\n`);
process.exit(lines.every((l) => l.startsWith("OK ")) ? 0 : 1);
