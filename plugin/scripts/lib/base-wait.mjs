// A red that is the default branch's (reds.mjs allOnBase: every failing job fails there the same way) is no Block (#727).
// A time-varying check (a vulnerability scan, an outside service) fails the world, not a commit: with several Objectives
// in flight, a Block each, until a person fixes the default branch, costs every one of them a person's resume. So the
// stage that read it ends `waiting`, holding nothing, as a third-party review's wait does (third-party-review.mjs): it
// records the wait on the PR (the PR's head, the default branch, the sha the jobs failed on and the jobs), takes the
// review label off and leaves the Objective In review. The dispatcher's tick, on every route (the Action's, a cloud
// sandbox's, `serve`'s), reads the default branch's head and its check runs conditionally (rest's ETag cache, #715), and
// once every recorded job passes there it refreshes the PR's own red (GitHub's update-branch when the default branch
// moved, else a rerun of those jobs on the PR's head) and puts the review label back, which starts the review stage again
// as it always does. A person can still resume or restart it meanwhile.
import { addLabels, checkRuns, findProject, listComments, markReady, moveCard, objectiveLabeledAt, rest, updatePrBranch } from "./github.mjs";
import { log } from "./inputs.mjs";
import { REVIEW_LABEL, isSelf, trustedAuthor } from "./logic.mjs";
import { waitEnd } from "./third-party-review.mjs";

const MARK = (issue) => `<!-- pendulum:${Number(issue)}:base-wait `;
const JOBS_MAX = 10;
const PASSED = ["success", "neutral", "skipped"];
const SHA = /^[0-9a-f]{40,64}$/;

/** The wait's record: the PR's head, the default branch and the sha its jobs failed on, the jobs, then a line for people. */
export function baseWaitBody(issue, { head, branch, sha, jobs }) {
  const data = JSON.stringify({ head, branch, sha, jobs: jobs.slice(0, JOBS_MAX) }).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return `${MARK(issue)}${data} -->\nPendulum: ${jobs.join(", ")} ${jobs.length > 1 ? "fail" : "fails"} the same way on \`${branch}\` (${String(sha).slice(0, 7)}), so the red on ${String(head).slice(0, 7)} is not this change's. Waiting for ${jobs.length > 1 ? "them" : "it"} to pass on \`${branch}\`'s head; the review goes on by itself then.`;
}

/**
 * The PR's newest base-wait record, by Pendulum itself or someone who can push (a local loop writes as its developer):
 * {id, head, branch, sha, jobs, updatedAt, own}, or null.
 */
export function baseWaitRecord(comments, issue) {
  const mark = MARK(issue);
  for (const c of [...(comments || [])].reverse()) {
    const body = String(c?.body || "");
    if (!trustedAuthor(c) || !body.startsWith(mark)) continue;
    const m = /^(\{[^\n]*\}) -->/.exec(body.slice(mark.length));
    let d = null;
    try {
      d = m ? JSON.parse(m[1]) : null;
    } catch {
      d = null;
    }
    const jobs = Array.isArray(d?.jobs) ? d.jobs.filter((j) => typeof j === "string" && j).slice(0, JOBS_MAX) : [];
    if (!d || !SHA.test(d.head || "") || !SHA.test(d.sha || "") || typeof d.branch !== "string" || !d.branch || !jobs.length) continue;
    return { id: c.id, head: d.head, branch: d.branch, sha: d.sha, jobs, updatedAt: Date.parse(c.updated_at || c.created_at), own: isSelf(c) };
  }
  return null;
}

/**
 * A stage's end on a base failure (decideExit `waiting`, its `baseWait`: reds.mjs baseWaitOf): the record on the PR (this
 * process's own record rewritten, else a new one), the review label off and the Objective In review (third-party-review.mjs
 * waitEnd; `labels`, the issue's as the stage read them), the PR marked ready and the card moved when the work stage
 * ends so (`work`). {ok} when the stage may end waiting; else {ok: false, why}, and the stage Blocks as before.
 */
export async function baseWaitEnd({ repo, issue, pr, head, wait, labels = [], work = false, token }) {
  const opts = { token };
  try {
    const body = baseWaitBody(issue, { head, ...wait });
    const mine = baseWaitRecord(await listComments(repo, pr.number, opts), issue);
    if (mine?.own) await rest(`repos/${repo.full}/issues/comments/${mine.id}`, { ...opts, method: "PATCH", body: { body } });
    else await rest(`repos/${repo.full}/issues/${pr.number}/comments`, { ...opts, method: "POST", body: { body } });
  } catch (e) {
    return { ok: false, why: `the wait could not be recorded on PR #${pr.number} (${String(e?.message || e).slice(0, 80)})` };
  }
  if (work) {
    try {
      await markReady(repo, pr, opts);
    } catch (e) {
      return { ok: false, why: `PR #${pr.number} could not be marked ready (${String(e?.message || e).slice(0, 80)})` };
    }
  }
  const end = await waitEnd({ repo, issue, prNumber: pr.number, labels, token });
  if (!end.ok) return end;
  if (work) await moveCard(await findProject(repo, opts).catch(() => null), repo, issue, "In review", opts).catch((e) => log(`card: ${String(e?.message || e).slice(0, 120)}`));
  return { ok: true };
}

/**
 * The dispatcher's read of an unlabelled In-review PR's base wait (`wait`, baseWaitRecord over the comments it already
 * read). Null when there is none, or the PR is closed. Otherwise:
 *  - {stale}: the review label went on since the record was last written, so a stage has taken the wait up;
 *  - {resume: "head"}: the PR's head moved during the wait (a person's push, GitHub's update): that head needs its checks;
 *  - {resume: "green", tip}: every recorded job's newest completed run on the default branch's head (`tip`) passed;
 *  - {waiting, why}: not yet (or a read failed, `unread`): the PR is left as it is (no merge pass, no update, no send-back).
 * The default branch's head and its check runs are read through `opts.cache` (rest's ETag cache: an unchanged page
 * answers 304, outside the rate limit), and once a tick per branch (`reads`, the tick's Map).
 */
export async function baseWaitState({ repo, pr, wait, opts, reads = new Map() }) {
  if (!wait || !pr || pr.state === "closed") return null;
  let labelled;
  try {
    labelled = await objectiveLabeledAt(repo, pr.number, REVIEW_LABEL, opts);
  } catch {
    return { waiting: true, unread: true, why: "the review label's history could not be read" };
  }
  if (labelled && Date.parse(labelled) >= wait.updatedAt) return { stale: true };
  if (pr.head?.sha && pr.head.sha !== wait.head) return { resume: "head" };
  const key = `base-wait:${wait.branch}`;
  if (!reads.has(key)) reads.set(key, tipRuns(repo, wait.branch, opts));
  const read = await reads.get(key);
  if (!read) return { waiting: true, unread: true, why: `${wait.branch}'s head or its checks could not be read` };
  const newest = (name) => read.runs.filter((r) => r.name === name && r.status === "completed").sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)) || (b.id ?? 0) - (a.id ?? 0))[0];
  const red = wait.jobs.filter((j) => !PASSED.includes(newest(j)?.conclusion));
  if (red.length) return { waiting: true, why: `${red.join(", ")} ${red.length > 1 ? "have" : "has"} not passed on ${wait.branch}@${read.tip.slice(0, 7)}` };
  return { resume: "green", tip: read.tip };
}

/** The default branch's head and its check runs (every attempt), read conditionally; null when either fails. */
async function tipRuns(repo, branch, opts) {
  const tip = await rest(`repos/${repo.full}/git/ref/heads/${encodeURIComponent(branch)}`, opts).then((r) => r?.object?.sha ?? null, () => null);
  if (!tip) return null;
  const runs = await checkRuns(repo, tip, opts, { all: true }).catch(() => null);
  return runs ? { tip, runs } : null;
}

/**
 * The dispatcher's resume of a base wait (baseWaitState `resume`): for `green`, the PR's red refreshed first, as the red
 * check runs on the PR's head are still the old ones: GitHub's update-branch when the default branch moved since the wait
 * (`tip` is not the sha the jobs failed on; a new head, new checks), else, or when GitHub refuses it, the recorded jobs'
 * failed runs on the PR's head rerun (with `actionsToken`, Actions write). A refresh that fails is logged; the review
 * goes on either way. Then the review label goes back on and the record is removed. Throws when the label cannot be put
 * back (the next tick tries again).
 */
export async function resumeBaseWait({ repo, pr, wait, state, opts, actionsToken = opts.token }) {
  if (state.resume === "green") {
    let refreshed = "";
    if (state.tip !== wait.sha) {
      refreshed = await updatePrBranch(repo, pr.number, opts).then(
        () => `PR #${pr.number} updated with ${wait.branch}`,
        (e) => (log(`PR #${pr.number}: update-branch refused (${e?.status || "error"}); rerunning its failed jobs instead`), ""),
      );
    }
    if (!refreshed) {
      const runs = await checkRuns(repo, pr.head.sha, opts).catch(() => []);
      const failed = runs.filter((r) => wait.jobs.includes(r.name) && r.status === "completed" && !PASSED.includes(r.conclusion));
      const made = [];
      for (const r of failed) {
        await rest(`repos/${repo.full}/actions/jobs/${r.id}/rerun`, { token: actionsToken, method: "POST", body: {} }).then(
          () => made.push(r.name),
          (e) => log(`PR #${pr.number}: ${r.name} could not be rerun (${e?.status || "error"}${e?.status === 403 ? ", no permission: Actions write" : ""})`),
        );
      }
      refreshed = made.length ? `${made.join(", ")} rerun on ${pr.head.sha.slice(0, 7)}` : "nothing rerun";
    }
    log(`PR #${pr.number}: ${wait.jobs.join(", ")} pass on ${wait.branch}@${state.tip.slice(0, 7)}; ${refreshed}`);
  }
  await addLabels(repo, pr.number, [REVIEW_LABEL], opts);
  await rest(`repos/${repo.full}/issues/comments/${wait.id}`, { ...opts, method: "DELETE" }).catch((e) => log(`base-wait record: ${String(e?.message || e).slice(0, 120)}`));
}
