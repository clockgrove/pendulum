// Landing files on a scratch repository's default branch the way a person would, through a PR and its required checks:
// bench/repin.mjs's pins and bench/drill.mjs's medium base. With the operator's `gh` login (writing a workflow file
// needs its workflow scope).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ghApi, ghGraphql } from "./gh.mjs";

const run = promisify(execFile);
const CHECKS_MS = 30 * 60_000;
const MERGE_MS = 30 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A REST write through `gh api` with a JSON body; the parsed answer. Throws with `status` on an HTTP error. */
async function write(method, path, body = null) {
  const call = run("gh", ["api", "-X", method, path, ...(body ? ["--input", "-"] : [])], { maxBuffer: 16 * 1024 * 1024 });
  if (body) call.child.stdin.end(JSON.stringify(body));
  let out;
  try {
    out = (await call).stdout.trim();
  } catch (e) {
    const text = String(e.stderr || e.message || "");
    throw Object.assign(new Error(`gh api ${method} ${path}: ${text.trim().slice(0, 200)}`), { status: Number(/HTTP (\d{3})/.exec(text)?.[1]) || 0 });
  }
  return out ? JSON.parse(out) : null;
}

/** Deletes `branch` on `repo`; true when it is gone (a 404 is gone already). */
const dropBranch = (repo, branch) => write("DELETE", `repos/${repo}/git/refs/heads/${branch}`).then(() => true, (e) => e.status === 404);

/** PR `number`'s state on `repo` over GraphQL: {state, merged, queued}. */
async function prState(repo, number) {
  const [owner, name] = repo.split("/");
  const p = (await ghGraphql("query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){state merged mergeQueueEntry{state}}}}", { owner, name, n: number })).repository.pullRequest;
  return { state: p.state, merged: p.merged, queued: !!p.mergeQueueEntry };
}

/** Polls `probe` every 15 s until it returns non-null, for at most `ms`; throws with `what` past it, or the probe's `final` error. */
async function until(what, ms, probe) {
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
}

/**
 * Lands `files` (`{ path, content }`, content a Buffer or string) on `repo`'s branch `base` in one commit: a new branch
 * `branch` from its head, a PR, the base's required checks green on it, then the merge queue (`enqueuePullRequest`) or,
 * where the base has no queue, a squash merge, and the wait for the merge; it fails at once if the queue drops the PR.
 * The branch is deleted after. Returns `{ number, branchLeft }`. On any failure it closes the PR with its branch (or
 * deletes the branch) and throws, its `after` saying how that cleanup ended.
 */
export async function landFiles(repo, { base, branch, title, body, files, say = () => {} }) {
  const head = (await ghApi(`repos/${repo}/git/ref/heads/${base}`)).object.sha;
  const baseTree = (await ghApi(`repos/${repo}/git/commits/${head}`)).tree.sha;
  // Each file as a blob from its exact bytes, so the branch holds them byte for byte.
  const tree = [];
  for (const f of files) {
    const blob = await write("POST", `repos/${repo}/git/blobs`, { content: Buffer.from(f.content).toString("base64"), encoding: "base64" });
    tree.push({ path: f.path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const treeSha = (await write("POST", `repos/${repo}/git/trees`, { base_tree: baseTree, tree })).sha;
  const commit = (await write("POST", `repos/${repo}/git/commits`, { message: title, tree: treeSha, parents: [head] })).sha;
  await write("POST", `repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit });
  let pr = null;
  try {
    pr = await write("POST", `repos/${repo}/pulls`, { title, head: branch, base, body });
    say(`PR #${pr.number} opened`);
    const rules = await ghApi(`repos/${repo}/rules/branches/${encodeURIComponent(base)}`, { paginate: true });
    const required = [...new Set(rules.filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []).map((c) => c.context))];
    for (const name of required)
      await until(`PR #${pr.number}'s ${name} check`, CHECKS_MS, async () => {
        const runs = (await ghApi(`repos/${repo}/commits/${commit}/check-runs?check_name=${encodeURIComponent(name)}&per_page=20`))?.check_runs ?? [];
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
    return { number: pr.number, branchLeft: gone ? null : branch };
  } catch (e) {
    // The cleanup, reported as it ended: the PR re-read after the close, the branch after its delete.
    let after;
    if (pr) {
      await run("gh", ["pr", "close", String(pr.number), "-R", repo, "--delete-branch", "--comment", "Closed by the Pendulum bench: the change did not land."]).catch(() => {});
      const p = await prState(repo, pr.number).catch(() => null);
      after = !p ? `PR #${pr.number} not re-read: check it by hand` : p.merged ? `PR #${pr.number} merged after all` : p.state === "CLOSED" ? `PR #${pr.number} closed` : `PR #${pr.number} still open: close it by hand`;
    } else after = (await dropBranch(repo, branch)) ? `branch ${branch} deleted` : `branch ${branch} left: delete it by hand`;
    throw Object.assign(e, { after });
  }
}
