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
import { ghApi, ghGraphql } from "./lib/gh.mjs";
import { pinLabel, pinRefs, repinWorkflow, SCRATCH_SET, unpushed } from "./lib/scenarios.mjs";

const run = promisify(execFile);
const root = join(resolve(new URL(".", import.meta.url).pathname), "..");
const PATH = ".github/workflows/pendulum.yml";
const CHECKS_MS = 30 * 60_000;
const MERGE_MS = 30 * 60_000;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A REST write through `gh api`, its string fields as `-f`; the parsed answer. Throws with `status` on an HTTP error. */
const write = async (method, path, fields = {}) => {
  let out;
  try {
    out = (await run("gh", ["api", "-X", method, path, ...Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`])], { maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
  } catch (e) {
    const text = String(e.stderr || e.message || "");
    throw Object.assign(new Error(`gh api ${method} ${path}: ${text.trim().slice(0, 200)}`), { status: Number(/HTTP (\d{3})/.exec(text)?.[1]) || 0 });
  }
  return out ? JSON.parse(out) : null;
};
/** Deletes `branch` on `repo`; true when it is gone (a 404 is gone already). */
const dropBranch = (repo, branch) => write("DELETE", `repos/${repo}/git/refs/heads/${branch}`).then(() => true, (e) => e.status === 404);
/** PR `number`'s state on `repo` over GraphQL: {state, merged, queued}. */
const prState = async (repo, number) => {
  const [owner, name] = repo.split("/");
  const p = (await ghGraphql("query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){state merged mergeQueueEntry{state}}}}", { owner, name, n: number })).repository.pullRequest;
  return { state: p.state, merged: p.merged, queued: !!p.mergeQueueEntry };
};
/** Polls `probe` every 15 s until it returns non-null, for at most `ms`; throws with `what` past it, or the probe's `final` error. */
const until = async (what, ms, probe) => {
  const end = Date.now() + ms;
  for (;;) {
    // A read that failed is read again; a probe's own verdict (`final`) ends the wait.
    const v = await probe().catch((e) => {
      if (e.final) throw e;
      return null;
    });
    if (v !== null) return v;
    if (Date.now() > end) throw new Error(`${what}: not within ${Math.round(ms / 60_000)} minutes`);
    await sleep(15_000);
  }
};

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
  const head = (await ghApi(`repos/${repo}/git/ref/heads/${base}`)).object.sha;
  await write("POST", `repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: head });
  let pr = null;
  try {
    await write("PUT", `repos/${repo}/contents/${PATH}`, { message: title, branch, sha: cur.sha, content: Buffer.from(next).toString("base64") });
    pr = await write("POST", `repos/${repo}/pulls`, { title, head: branch, base, body: `Pins every clockgrove/pendulum step to ${sha} (${label}) for a release check of that commit (bench/repin.mjs).` });
    say(`PR #${pr.number} opened`);
    const rules = await ghApi(`repos/${repo}/rules/branches/${encodeURIComponent(base)}`, { paginate: true });
    const required = [...new Set(rules.filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []).map((c) => c.context))];
    const prSha = (await ghApi(`repos/${repo}/pulls/${pr.number}`)).head.sha;
    for (const name of required)
      await until(`PR #${pr.number}'s ${name} check`, CHECKS_MS, async () => {
        const runs = (await ghApi(`repos/${repo}/commits/${prSha}/check-runs?check_name=${encodeURIComponent(name)}&per_page=20`))?.check_runs ?? [];
        const last = runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0];
        if (last?.status !== "completed") return null;
        if (last.conclusion !== "success") throw Object.assign(new Error(`PR #${pr.number}'s ${name} check ended ${last.conclusion}`), { final: true });
        return true;
      });
    say(`PR #${pr.number}: required checks green (${required.join(", ") || "none required"})`);
    const queue = rules.some((r) => r.type === "merge_queue");
    if (queue) await ghGraphql("mutation($id:ID!){enqueuePullRequest(input:{pullRequestId:$id}){mergeQueueEntry{position}}}", { id: pr.node_id });
    else await run("gh", ["pr", "merge", String(pr.number), "-R", repo, "--squash", "--delete-branch"]);
    say(`PR #${pr.number} ${queue ? "enqueued" : "merging"}`);
    await until(`PR #${pr.number} merged`, MERGE_MS, async () => {
      const p = await prState(repo, pr.number);
      if (p.merged) return true;
      if (p.state === "CLOSED") throw Object.assign(new Error(`PR #${pr.number} closed unmerged`), { final: true });
      // Open, unmerged and out of the queue: the queue refused it (a failed merge-group check, a conflict).
      if (queue && !p.queued) throw Object.assign(new Error(`PR #${pr.number} left the merge queue unmerged`), { final: true });
      return null;
    });
    const gone = queue ? await dropBranch(repo, branch) : true;
    return `OK ${repo}: pinned ${label} (${sha.slice(0, 8)}) by PR #${pr.number}, merged${gone ? "" : `; its branch ${branch} is left: delete it by hand`}`;
  } catch (e) {
    // The cleanup, reported as it ended: the PR re-read after the close, the branch after its delete.
    let after;
    if (pr) {
      await run("gh", ["pr", "close", String(pr.number), "-R", repo, "--delete-branch", "--comment", "Closed by bench/repin.mjs: the repin did not complete."]).catch(() => {});
      const p = await prState(repo, pr.number).catch(() => null);
      after = !p ? `PR #${pr.number} not re-read: check it by hand` : p.merged ? `PR #${pr.number} merged after all: ${label} is pinned` : p.state === "CLOSED" ? `PR #${pr.number} closed` : `PR #${pr.number} still open: close it by hand`;
    } else after = (await dropBranch(repo, branch)) ? `branch ${branch} deleted` : `branch ${branch} left: delete it by hand`;
    return `FAIL ${repo}: ${String(e.message).slice(0, 240)}; ${after}`;
  }
}

const lines = await Promise.all(repos.map((r) => repin(r).catch((e) => `FAIL ${r}: ${String(e.message).slice(0, 240)}`)));
for (const l of lines) process.stdout.write(`${l}\n`);
process.exit(lines.every((l) => l.startsWith("OK ")) ? 0 : 1);
