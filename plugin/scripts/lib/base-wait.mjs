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
// A red of the local validation commands that the default branch's head shares (#1103, reds.mjs commandsDetail) waits
// the same way, its record marked `commands`. No check on GitHub says when a local command passes on the default
// branch, so that wait is over when the default branch's head is no longer the commit the commands failed on: the PR's
// branch is updated with it and the review label goes back, and the stage that starts runs the commands again (and
// reads them against the new head when they are still red).
import { project } from "./reconcile.mjs";
import { addLabels, checkRuns, listComments, markReady, objectiveLabeledAt, rest, transientError, updatePrBranch } from "./github.mjs";
import { log } from "./inputs.mjs";
import { REVIEW_LABEL, isSelf, trustedAuthor } from "./logic.mjs";
import { BASE_LOOKBACK } from "./reds.mjs";
import { outageMet } from "./network.mjs";
import { waitEnd } from "./third-party-review.mjs";
import { branchUpdated } from "./updates.mjs";

const MARK = (issue) => `<!-- pendulum:${Number(issue)}:base-wait `;
const JOBS_MAX = 10;
// A run that passed; a skipped one is no evidence either way, and the wake looks further back past it.
const PASSED = ["success", "neutral"];
const newestFirst = (a, b) => String(b.completed_at).localeCompare(String(a.completed_at)) || (b.id ?? 0) - (a.id ?? 0);
const SHA = /^[0-9a-f]{40,64}$/;

/**
 * The wait's record: the PR's head, the default branch and the sha its jobs failed on, the jobs (`commands`: they are
 * local validation commands, #1103), then a line for people.
 */
export function baseWaitBody(issue, { head, branch, sha, jobs, commands = false }) {
  const data = JSON.stringify({ head, branch, sha, jobs: jobs.slice(0, JOBS_MAX), ...(commands ? { commands: true } : {}) }).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  const until = commands ? `Waiting for \`${branch}\`'s head to move from that commit; the review goes on by itself then, and runs ${jobs.length > 1 ? "them" : "it"} again.` : `Waiting for ${jobs.length > 1 ? "them" : "it"} to pass on \`${branch}\`'s head; the review goes on by itself then.`;
  return `${MARK(issue)}${data} -->\nPendulum: ${jobs.join(", ")} ${jobs.length > 1 ? "fail" : "fails"} the same way on \`${branch}\` (${String(sha).slice(0, 7)}), so the red on ${String(head).slice(0, 7)} is not this change's. ${until}`;
}

/**
 * What a base wait waits for, as a stage's end and its progress say it: the jobs to pass on the default branch's head,
 * or, for local validation commands (`commands`, #1103), that head to move from the commit they fail on.
 */
export const baseWaitFor = (wait) => (wait.commands ? `${wait.branch}'s head to move from ${String(wait.sha).slice(0, 7)}, where ${wait.jobs.join(", ")} ${wait.jobs.length > 1 ? "fail" : "fails"}` : `${wait.jobs.join(", ")} to pass on ${wait.branch}'s head`);

/**
 * The PR's newest base-wait record, by Pendulum itself or someone who can push (a local loop writes as its developer):
 * {id, head, branch, sha, jobs, commands, updatedAt, own}, or null.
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
    return { id: c.id, head: d.head, branch: d.branch, sha: d.sha, jobs, commands: d.commands === true, updatedAt: Date.parse(c.updated_at || c.created_at), own: isSelf(c) };
  }
  return null;
}

/**
 * A stage's end on a base failure (decideExit `waiting`, its `baseWait`: reds.mjs baseWaitOf): the record on the PR (this
 * process's own record rewritten, else a new one), the review label off and the Objective In review (third-party-review.mjs
 * waitEnd; `labels`, the issue's as the stage read them), the PR marked ready and the card moved when the work stage
 * ends so (`work`). {ok} when the stage may end waiting; else {ok: false, why, outage}, `outage` the outage the failed
 * step met, if any (network.mjs outageMet), and the stage Blocks (baseWaitBlock).
 */
export async function baseWaitEnd({ repo, issue, pr, head, wait, labels = [], work = false, token }) {
  const opts = { token };
  try {
    const body = baseWaitBody(issue, { head, ...wait });
    const mine = baseWaitRecord(await listComments(repo, pr.number, opts), issue);
    if (mine?.own) await rest(`repos/${repo.full}/issues/comments/${mine.id}`, { ...opts, method: "PATCH", body: { body } });
    else await rest(`repos/${repo.full}/issues/${pr.number}/comments`, { ...opts, method: "POST", body: { body } });
  } catch (e) {
    return { ok: false, why: `the wait could not be recorded on PR #${pr.number} (${String(e?.message || e).slice(0, 80)})`, outage: outageMet(e) };
  }
  if (work) {
    try {
      await markReady(repo, pr, opts);
    } catch (e) {
      return { ok: false, why: `PR #${pr.number} could not be marked ready (${String(e?.message || e).slice(0, 80)})`, outage: outageMet(e) };
    }
  }
  const end = await waitEnd({ repo, issue, prNumber: pr.number, labels, token });
  if (!end.ok) return end;
  if (work) await project(repo, issue, "In review", opts, { note: log }).catch((e) => log(`state: ${String(e?.message || e).slice(0, 120)}`));
  return { ok: true };
}

/**
 * The Block of a stage whose base wait could not be put in place (`end`, baseWaitEnd's {ok: false}), set on its exit
 * decision `d` (logic.mjs decideExit `waiting`). The red is the default branch's, so the Block is never the work's
 * (#1103): the outage's when the failed step met one (`d.outage`, for session.mjs outageFirst where the stage ends on
 * it), else Pendulum's, which could not record the wait. The reason names which.
 */
export const baseWaitBlock = (d, end) =>
  Object.assign(d, { exit: "blocked", cause: end.outage ? "outage" : "pendulum", reason: `${d.reason}; ${end.outage ? "an outage's" : "Pendulum's"} Block, not the work's: ${end.why}`, ...(end.outage ? { outage: end.outage } : {}) });

/**
 * A wait for local validation commands (#1103), read against the default branch's newest commit `tip`: over
 * ({resume: "moved", tip}) once that is no longer the commit the commands failed on (`wait.sha`), since no check on
 * GitHub says whether they pass there and the next stage runs them; else {waiting, why}.
 */
export const commandsWaitState = (wait, tip) => (tip === wait.sha ? { waiting: true, why: `${wait.branch}'s head is still ${wait.sha.slice(0, 7)}, where ${wait.jobs.join(", ")} ${wait.jobs.length > 1 ? "fail" : "fails"}` } : { resume: "moved", tip });

/**
 * The dispatcher's read of an unlabelled In-review PR's base wait (`wait`, baseWaitRecord over the comments it already
 * read). Null when there is none, or the PR is closed. Otherwise:
 *  - {stale}: the review label went on since the record was last written, so a stage has taken the wait up;
 *  - {resume: "head"}: the PR's head moved during the wait (a person's push, GitHub's update): that head needs its checks;
 *  - {resume: "green", tip}: each recorded job passed on its newest evidence on the default branch: its newest completed
 *    run that was not skipped, on the newest of the branch's last BASE_LOOKBACK commits that has one (a head a path filter
 *    or `[skip ci]` gave no run, or whose run still goes, is passed over), `tip` the branch's newest commit;
 *  - {resume: "moved", tip}: a wait for local validation commands (`commands`, #1103) whose default branch's head (`tip`)
 *    is no longer the commit they failed on: no check says whether they pass there, and the next stage runs them;
 *  - {waiting, why}: not yet (or a read failed, `unread`): the PR is left as it is (no merge pass, no update, no send-back).
 * The default branch's commits and their check runs are read through `opts.cache` (rest's ETag cache: an unchanged page
 * answers 304, outside the rate limit), and once a tick per branch and commit (`reads`, the tick's Map).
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
  const once = (key, make) => (reads.has(key) || reads.set(key, make()), reads.get(key));
  const commits = await once(`base-wait:${wait.branch}`, () => rest(`repos/${repo.full}/commits?sha=${encodeURIComponent(wait.branch)}&per_page=${BASE_LOOKBACK}`, opts).then((c) => (Array.isArray(c) && c.length ? c.map((x) => x.sha) : null), () => null));
  if (!commits) return { waiting: true, unread: true, why: `${wait.branch}'s newest commits could not be read` };
  if (wait.commands) return commandsWaitState(wait, commits[0]);
  const runsOf = (sha) => once(`base-wait-runs:${sha}`, () => checkRuns(repo, sha, opts, { all: true }).catch(() => null));
  const open = [];
  for (const job of wait.jobs) {
    let seen = null;
    for (const sha of commits) {
      const runs = await runsOf(sha);
      if (!runs) return { waiting: true, unread: true, why: `the checks on ${wait.branch}@${sha.slice(0, 7)} could not be read` };
      const newest = runs.filter((r) => r.name === job && r.status === "completed" && r.conclusion !== "skipped").sort(newestFirst)[0];
      if (newest) {
        seen = { sha, passed: PASSED.includes(newest.conclusion) };
        break;
      }
    }
    if (!seen?.passed) open.push(seen ? `${job} (red on ${wait.branch}@${seen.sha.slice(0, 7)})` : `${job} (no completed run on ${wait.branch}'s last ${commits.length} commits)`);
  }
  if (open.length) return { waiting: true, why: `not passed yet: ${open.join(", ")}` };
  return { resume: "green", tip: commits[0] };
}

/**
 * How a base wait's resume refreshes the PR's red (pure): "update" (GitHub's update-branch: the default branch moved
 * since the wait, `state.tip` is not `wait.sha`, and the merge order holds nothing, `held` null), "held" (it moved, but
 * the merge order holds the update, or could not be read: the wait stays) or "rerun" (it did not move).
 */
/** What a resume's result (resumeBaseWait) says of the merge order: "held" (it holds the PR), "retry" (it could not be read) or null. */
export const orderWaitOf = (back) => (back?.order?.held ? "held" : back?.order?.retry ? "retry" : null);

export const baseRefresh = ({ state, wait, held = null }) => (state.tip === wait.sha ? "rerun" : held ? "held" : "update");

/**
 * The dispatcher's resume of a base wait (baseWaitState `resume`): for `green`, the PR's red refreshed first, as the red
 * check runs on the PR's head are still the old ones: GitHub's update-branch when the default branch moved since the wait
 * (`tip` is not the sha the jobs failed on; a new head, new checks), else, or when GitHub refuses it, the failed jobs of
 * each workflow run on the PR's head that the recorded jobs failed in rerun, one rerun-failed-jobs call per run (one job
 * rerun alone would be refused once its run is going again; with `actionsToken`, Actions write). Every rerun refused and
 * the branch not updated: the stale reds would be read again, so the label stays off, the record stays and the result is
 * {resumed: false, why} (a person, or a later tick, takes it). Otherwise the review label goes back on, the record is
 * removed and the result is {resumed: true}. Throws when the label cannot be put back (the next tick tries again).
 * For `moved` (local validation commands, #1103): GitHub's update-branch first, so the stage that starts runs the
 * commands on the default branch's new head with the change. One GitHub refuses (422 for a branch that conflicts or is
 * up to date) resumes all the same: a conflict is the dispatcher's send-back's to rebase, and the next stage reads a
 * red against the default branch's head as it is then, so nothing waits on the old commit again. A call that only
 * failed for now (github.mjs transientError: a server error, the rate limit, the network) leaves the wait for the next
 * tick ({resumed: false, why}).
 * Every update goes through the merge order first (`ordered`: act.mjs ordered, null when nothing holds it): a PR it
 * holds (a sibling ahead conflicts, or it is not its turn), or whose order could not be read, is neither updated nor
 * rerun, and the result is {resumed: false, why, order} (`order` that answer: orderWaitOf): the wait and its record
 * stay, the review label stays off (baseRefresh).
 * Each update it makes is recorded and counted with Pendulum's other moves of Objective `issue`'s PR (updates.mjs
 * branchUpdated; `notify`, the mention the issue's line on them carries when first posted).
 */
export async function resumeBaseWait({ repo, issue, pr, wait, state, opts, actionsToken = opts.token, ordered = async () => null, notify = "" }) {
  const counted = () => branchUpdated(repo, issue, { prNumber: pr.number, branch: wait.branch, on: "base", from: pr.head?.sha ?? null }, opts, { log, notify });
  if (state.resume === "moved") {
    const order = await ordered();
    if (order) return { resumed: false, why: order.why ?? `the merge order could not be read, so its update with ${wait.branch} waits`, order };
    const updated = await updatePrBranch(repo, pr.number, opts).then(
      () => ({ ok: true }),
      (e) => ({ ok: false, status: e?.status ?? null, later: transientError(e) }),
    );
    if (updated.later) {
      const why = `${wait.branch}'s head moved to ${state.tip.slice(0, 7)}, but PR #${pr.number} could not be updated with it (${updated.status || "error"}); the next tick tries again`;
      log(`PR #${pr.number}: ${why}`);
      return { resumed: false, why };
    }
    log(`PR #${pr.number}: ${wait.branch}'s head moved from ${wait.sha.slice(0, 7)} to ${state.tip.slice(0, 7)}; ${updated.ok ? `PR #${pr.number} updated with it` : `GitHub refused to update the PR's branch (${updated.status})`}`);
    if (updated.ok) await counted();
  }
  if (state.resume === "green") {
    let refreshed = "";
    const order = state.tip !== wait.sha ? await ordered() : null;
    const how = baseRefresh({ state, wait, held: order });
    // Held by the merge order (or the order unread): no update, and no rerun of the old jobs on the old merge commit;
    // the wait stays, and a later tick resumes it once nothing holds it.
    if (how === "held") return { resumed: false, why: order.why ?? `the merge order could not be read, so its update with ${wait.branch} waits`, order };
    if (how === "update") {
      refreshed = await updatePrBranch(repo, pr.number, opts).then(
        () => `PR #${pr.number} updated with ${wait.branch}`,
        (e) => (log(`PR #${pr.number}: update-branch refused (${e?.status || "error"}); rerunning its failed jobs instead`), ""),
      );
      if (refreshed) await counted();
    }
    if (!refreshed) {
      const runs = await checkRuns(repo, pr.head.sha, opts).catch(() => []);
      const failed = runs.filter((r) => wait.jobs.includes(r.name) && r.status === "completed" && !PASSED.includes(r.conclusion));
      // Each failed job's workflow run, read once per job: the failed jobs are rerun per run.
      const byRun = new Map();
      for (const r of failed) {
        const runId = (await rest(`repos/${repo.full}/actions/jobs/${r.id}`, { token: actionsToken }).catch(() => null))?.run_id;
        if (runId) byRun.set(runId, [...(byRun.get(runId) || []), r.name]);
        else log(`PR #${pr.number}: ${r.name} is no Actions job that can be read, so it cannot be rerun`);
      }
      const made = [];
      const refused = [];
      for (const [runId, names] of byRun) {
        await rest(`repos/${repo.full}/actions/runs/${runId}/rerun-failed-jobs`, { token: actionsToken, method: "POST", body: {} }).then(
          () => made.push(...names),
          (e) => refused.push(`${[...new Set(names)].join(", ")} (${e?.status || "error"}${e?.status === 403 && !e.rateLimited ? ", no permission: Actions write" : ""})`),
        );
      }
      if (failed.length && !made.length) {
        const why = `${wait.jobs.join(", ")} pass on ${wait.branch} again, but the PR's stale reds could not be rerun (${refused.join("; ") || "no Actions job could be read"}); the wait stays for a person or a later tick`;
        log(`PR #${pr.number}: ${why}`);
        return { resumed: false, why };
      }
      if (refused.length) log(`PR #${pr.number}: rerun refused for ${refused.join("; ")}`);
      refreshed = made.length ? `${[...new Set(made)].join(", ")} rerun on ${pr.head.sha.slice(0, 7)}` : "no stale red to rerun";
    }
    log(`PR #${pr.number}: ${wait.jobs.join(", ")} pass on ${wait.branch} again (its head ${state.tip.slice(0, 7)}); ${refreshed}`);
  }
  await addLabels(repo, pr.number, [REVIEW_LABEL], opts);
  await rest(`repos/${repo.full}/issues/comments/${wait.id}`, { ...opts, method: "DELETE" }).catch((e) => log(`base-wait record: ${String(e?.message || e).slice(0, 120)}`));
  return { resumed: true };
}
