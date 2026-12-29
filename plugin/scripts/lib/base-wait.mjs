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
// A wait depends only on a red something runs again (#1474): a job the default branch's commit both passed and failed is
// intermittent, and a run made for another ref (the merge queue's, a pull request's) is never made for the default
// branch again, so on either the tick puts the review label back and the stage reads the red again, as a flake's or the
// change's (reds.mjs intermittentOnBase, branchRun). No stage ends in such a wait, and one already recorded ends so.
// A red of the local validation commands that the default branch's head shares (#1103, reds.mjs commandsDetail) waits
// the same way, its record marked `commands`. No check on GitHub says when a local command passes on the default
// branch, so that wait is over when the default branch's head is no longer the commit the commands failed on: the PR's
// branch is updated with it and the review label goes back, and the stage that starts runs the commands again (and
// reads them against the new head when they are still red).
// Several Objectives waiting on one such red (#1124) start one stage between them per move, not one each: the first the
// dispatcher's tick takes up checks the new head for all of them (baseChecks `check`: a base-check record on its PR names
// the commands, and its stage runs them there first, baseCheckRun); the others read how each command ended there, and
// wait on (baseChecks `adopt`: their record moves to that head) while every one of theirs fails with the exit it had, or
// go on at once when one passes, times out, exits otherwise or could not be run. A result that ends some wait ticks the
// dispatcher there and then (baseCheckTick), so those go on in that tick, not at the cron backstop.
// A red of the commands outside the change that passes on the default branch's head (#1223, `outside`) waits the same
// way when a sibling Objective's stage fails it the same way (shared-reds.mjs, its record naming them: `shared`), or when
// the Objective's own fix pass, fenced to its files, left it as it was: until that head moves, with no check of the new
// head, since it passed there already.
import { commandEnd, commandInterrupted } from "./checkout.mjs";
import { project } from "./reconcile.mjs";
import { addLabels, checkRuns, listComments, markReady, objectiveLabeledAt, rest, transientError, updatePrBranch, workflowFile } from "./github.mjs";
import { log } from "./inputs.mjs";
import { REVIEW_LABEL, isSelf, quietRef, trustedAuthor, validationGroups } from "./logic.mjs";
import { BASE_LOOKBACK, branchRun, intermittentOn, suiteRun } from "./reds.mjs";
import { outageMet } from "./network.mjs";
import { waitEnd } from "./third-party-review.mjs";
import { branchUpdated } from "./updates.mjs";

const MARK = (issue) => `<!-- pendulum:${Number(issue)}:base-wait `;
const CHECK_MARK = (issue) => `<!-- pendulum:${Number(issue)}:base-check `;
const JOBS_MAX = 10;
// A run that passed; a skipped one is no evidence either way, and the wake looks further back past it.
const PASSED = ["success", "neutral"];
const newestFirst = (a, b) => String(b.completed_at).localeCompare(String(a.completed_at)) || (b.id ?? 0) - (a.id ?? 0);
const SHA = /^[0-9a-f]{40,64}$/;

/** A record's JSON as a comment's marker holds it: no `<` or `>`, so nothing in it ends the HTML comment. */
export const recordJson = (data) => JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

/** Only a command wait can be red outside the change. Its siblings are Objective numbers, never free text. */
export const outsideFields = ({ commands, outside, shared }) => commands === true && outside === true ? { outside: true, shared: Array.isArray(shared) ? shared.filter((n) => Number.isSafeInteger(n) && n > 0) : [] } : {};

const siblings = (shared) => shared?.length ? `, the same way in ${shared.map(quietRef).join(", ")}` : "";

export const outsideFailure = (jobs, shared, format = String) => `${jobs.map((j) => format(j)).join(", ")} ${jobs.length > 1 ? "fail" : "fails"} in files this change does not touch${siblings(shared)}`;

/**
 * The wait's record: the PR's head, the default branch and the sha its jobs failed on, the jobs (`commands`: they are
 * local validation commands, #1103, with `codes`, each one's exit on `sha`), then a line for people (`adopted`: the
 * wait moved to `sha` on another Objective's check of it, #1124, so the PR's head was not run against it). `outside`:
 * a red of the commands outside the change (#1223), `sha` the default branch's head it passes on and `codes` the exits on
 * the PR's head; `shared` the other Objectives whose stages fail them the same way (shared-reds.mjs), none when this
 * Objective's own fix pass, fenced to its files, left it as it was.
 */
export function baseWaitBody(issue, { head, branch, sha, jobs, codes = null, commands = false, adopted = false, outside = false, shared = [] }) {
  const out = outsideFields({ commands, outside, shared });
  const data = recordJson({ head, branch, sha, jobs: jobs.slice(0, JOBS_MAX), ...(commands ? { codes: codes ?? {}, commands: true } : {}), ...out });
  if (out.outside) return `${MARK(issue)}${data} -->\nPendulum: on ${String(head).slice(0, 7)}, ${outsideFailure(jobs, out.shared)}, and not on \`${branch}\`${out.shared.length ? ", so no fix pass here" : "; its fix pass, fenced to this Objective's files, committed nothing"}. Waiting for \`${branch}\`'s head to move from ${String(sha).slice(0, 7)}; the review goes on by itself then, and runs ${jobs.length > 1 ? "them" : "it"} again.`;
  const until = commands ? `Waiting for \`${branch}\`'s head to move from that commit; the review goes on by itself then, and runs ${jobs.length > 1 ? "them" : "it"} again.` : `Waiting for ${jobs.length > 1 ? "them" : "it"} to pass on \`${branch}\`'s head; the review goes on by itself then.`;
  const how = adopted ? `still ${jobs.length > 1 ? "fail" : "fails"} with the same exit on \`${branch}\` (${String(sha).slice(0, 7)}), as Pendulum's one run there for every Objective waiting on this red found, so the red on ${String(head).slice(0, 7)} is still not this change's` : `${jobs.length > 1 ? "fail" : "fails"} the same way on \`${branch}\` (${String(sha).slice(0, 7)}), so the red on ${String(head).slice(0, 7)} is not this change's`;
  return `${MARK(issue)}${data} -->\nPendulum: ${jobs.join(", ")} ${how}. ${until}`;
}

/** The commit a command wait names failed the commands only for an ordinary base red. */
function commandRed(wait, format, moved = false) {
  const jobs = wait.jobs.map((j) => format(j)).join(", ");
  if (wait.outside) return `${jobs} ${wait.jobs.length > 1 ? "are" : "is"} red outside the change${siblings(wait.shared)}`;
  return `where ${jobs} ${moved ? "failed" : wait.jobs.length > 1 ? "fail" : "fails"}`;
}

/** What the stage waits for, in plain text or status's code spans. */
export function baseWaitFor(wait, format = String) {
  const branch = format(wait.branch);
  if (!wait.commands) return `${wait.jobs.map((j) => format(j)).join(", ")} to pass on ${branch}'s head`;
  return `${branch}'s head to move from ${format(String(wait.sha).slice(0, 7))}${wait.outside ? ". " : ", "}${commandRed(wait, format)}`;
}

export function baseWaitMoved(wait, why) {
  const moved = `${wait.branch}'s head moved from ${wait.sha.slice(0, 7)}`;
  return wait.outside ? `${moved}. ${commandRed(wait, String)}` : `${moved}, ${commandRed(wait, String, true)}${why ? ` (${why})` : ""}`;
}

/**
 * The PR's newest base-wait record, by Pendulum itself or someone who can push (a local loop writes as its developer):
 * {id, head, branch, sha, jobs, commands, updatedAt, own}, or null.
 */
export function baseWaitRecord(comments, issue) {
  return newestRecord(comments, MARK(issue), (d, jobs, c) => {
    if (!isSha(d.head)) return null;
    const commands = d.commands === true;
    return { id: c.id, head: d.head, branch: d.branch, sha: d.sha, jobs, ...(commands ? { codes: codesOf(d.codes, jobs) } : {}), commands, ...outsideFields(d), updatedAt: Date.parse(c.updated_at || c.created_at), own: isSelf(c) };
  });
}

const isSha = (s) => SHA.test(s || "");

/**
 * The newest comment of `comments` by Pendulum itself or someone who can push that starts with `mark` and holds a
 * record (JSON) naming a branch, a commit (`sha`) and at least one job: what `read(data, jobs, comment)` makes of it,
 * or, when that is null, the next one's. Null when none.
 */
export function newestRecord(comments, mark, read) {
  for (const c of [...(comments || [])].reverse()) {
    const body = String(c?.body || "");
    if (!trustedAuthor(c) || !body.startsWith(mark)) continue;
    const m = /^(\{[^\n]*\}) -->/.exec(body.slice(mark.length));
    let d;
    try {
      d = m ? JSON.parse(m[1]) : null;
    } catch {
      d = null;
    }
    const jobs = Array.isArray(d?.jobs) ? d.jobs.filter((j) => typeof j === "string" && j).slice(0, JOBS_MAX) : [];
    if (!d || !isSha(d.sha) || typeof d.branch !== "string" || !d.branch || !jobs.length) continue;
    const r = read(d, jobs, c);
    if (r) return r;
  }
  return null;
}

/** A record's exits by command, for `jobs` alone: an integer, or null for a command a signal ended; anything else is left out. */
const codesOf = (codes, jobs) => Object.fromEntries(jobs.filter((j) => codes && typeof codes === "object" && Object.hasOwn(codes, j) && (codes[j] === null || Number.isInteger(codes[j]))).map((j) => [j, codes[j]]));

/** One command's run on a commit as a base check keeps it (reds.mjs commandRun's): passed, its exit, its bound ended. */
const checkRun = (r) => ({ ok: r?.ok === true, code: Number.isInteger(r?.code) ? r.code : null, timedOut: r?.timedOut === true, ...(r?.hungMs > 0 ? { hungMs: r.hungMs } : {}) });

const checkEnd = (c, r) => `${c} ${r.ok ? "passes" : commandInterrupted(r) ? commandEnd(r) : `exits ${r.code ?? "on a signal"}`}`;

/**
 * The record of a check of the default branch's head for the Objectives waiting on a red of the local commands
 * (#1124), on the PR whose stage runs it: the branch, the head `sha`, the commands (`jobs`) and, by command, the exits
 * the waiting Objectives had on their commit (`codes`, null for one with none: baseChecks `check`); once the stage has
 * run them there, `runs` (by command, checkRun's) or `skipped` (why none ran); then a line for people.
 */
export function baseCheckBody(issue, { branch, sha, jobs, codes = null, runs = null, skipped = null }) {
  const data = recordJson({ branch, sha, jobs: jobs.slice(0, JOBS_MAX), ...(codes ? { codes: checkCodesOf(codes, jobs) } : {}), ...(runs ? { runs: Object.fromEntries([...runs].map(([c, r]) => [c, checkRun(r)])) } : {}), ...(skipped ? { skipped: String(skipped).slice(0, 300) } : {}) });
  const at = `\`${branch}\` (${String(sha).slice(0, 7)})`;
  const said = runs ? `ran on ${at}: ${[...runs].map(([c, r]) => checkEnd(c, r)).join(", ")}` : skipped ? `could not run ${jobs.join(", ")} on ${at}: ${skipped}` : `runs ${jobs.join(", ")} on ${at} first in this PR's stage`;
  return `${CHECK_MARK(issue)}${data} -->\nPendulum ${said}, for every Objective waiting on that red, which reads this rather than start a stage of its own.`;
}

/** A base check's waiting exits by command (baseCheckBody `codes`), for `jobs` alone: each a list of integers or null. */
const checkCodesOf = (codes, jobs) => Object.fromEntries(jobs.filter((j) => codes && typeof codes === "object" && Array.isArray(codes[j])).map((j) => [j, [...new Set(codes[j].map((c) => (Number.isInteger(c) ? c : null)))]]));

/**
 * The PR's newest base-check record (baseCheckBody), by Pendulum itself or someone who can push: {id, branch, sha,
 * jobs, codes (or null), runs (a Map by command, or null), skipped (or null), own}, or null.
 */
export function baseCheckRecord(comments, issue) {
  return newestRecord(comments, CHECK_MARK(issue), (d, jobs, c) => {
    const ran = d.runs && typeof d.runs === "object" ? jobs.filter((j) => Object.hasOwn(d.runs, j) && typeof d.runs[j]?.ok === "boolean").map((j) => [j, checkRun(d.runs[j])]) : null;
    const skipped = !ran && typeof d.skipped === "string" && d.skipped ? d.skipped : null;
    return { id: c.id, branch: d.branch, sha: d.sha, jobs, codes: d.codes && typeof d.codes === "object" ? checkCodesOf(d.codes, jobs) : null, runs: ran ? new Map(ran) : null, skipped, own: isSelf(c) };
  });
}

/** Write a base-check record on PR `prNumber`: over `existing` (baseCheckRecord) when it is Pendulum's own, else a new comment. */
async function putBaseCheck({ repo, prNumber, existing, body, opts }) {
  if (existing?.own) await rest(`repos/${repo.full}/issues/comments/${existing.id}`, { ...opts, method: "PATCH", body: { body } });
  else await rest(`repos/${repo.full}/issues/${prNumber}/comments`, { ...opts, method: "POST", body: { body } });
}

/**
 * A stage's part in a base check (#1124), run before its own validation: when its PR carries one with nothing run yet
 * (baseCheckRecord over `comments`), its commands that are among the stage's validation commands (`commands`: a record
 * runs nothing else) run on the default branch's head through `baseRuns` (base-runs.mjs openBaseRuns: the stage's memo
 * and the machine's record, so a red of the stage's own read against that head later runs nothing there again; `env`,
 * `timeoutMs`, `onRun` as its `of` takes them), and the record is rewritten with how each ended there, or why none ran.
 * Returns what was written ({sha, runs, ends} or {sha, skipped, ends}; `ends`, whether it ends some wait: baseCheckEnds),
 * or null when nothing was owed or the write failed (logged: the Objectives waiting on it then go on when this stage
 * ends, each with a stage of its own). `put` is for tests.
 */
export async function baseCheckRun({ repo, issue, pr, comments, baseRuns, commands, env, timeoutMs, onRun = null, token, put = putBaseCheck }) {
  const check = baseCheckRecord(comments, issue);
  if (!check || check.runs || check.skipped || !baseRuns) return null;
  const known = new Set(validationGroups(commands).flat());
  const jobs = check.jobs.filter((j) => known.has(j));
  const base = jobs.length ? await baseRuns.of({ commands: jobs, env, timeoutMs, onRun }) : null;
  const sha = base?.sha ?? check.sha;
  const done = !jobs.length ? { skipped: `none of ${check.jobs.join(", ")} is a validation command of this stage` } : !base ? { skipped: "Pendulum's mirror names no commit of it" } : base.skipped ? { skipped: base.skipped } : { runs: new Map(jobs.filter((j) => base.runs.has(j)).map((j) => [j, checkRun(base.runs.get(j))])) };
  try {
    await put({ repo, prNumber: pr.number, existing: check, body: baseCheckBody(issue, { branch: check.branch, sha, jobs: check.jobs, codes: check.codes, ...done }), opts: { token } });
  } catch (e) {
    log(`base check of ${check.branch}@${sha.slice(0, 7)}: its record could not be written on PR #${pr.number} (${String(e?.message || e).slice(0, 120)})`);
    return null;
  }
  log(`base check of ${check.branch}@${sha.slice(0, 7)} for the Objectives waiting on its red: ${done.runs ? [...done.runs].map(([c, r]) => checkEnd(c, r)).join(", ") : `nothing ran (${done.skipped})`}`);
  return { sha, ...done, ends: baseCheckEnds({ jobs: check.jobs, codes: check.codes, ...done }) };
}

/**
 * Whether a base check's result ends the wait of some Objective waiting on that red, as the dispatcher's tick reads it
 * (baseChecks `state`): it ran nothing (`skipped`), or a command of the record (`jobs`) did not run, passed, timed out,
 * or exited otherwise than some waiting Objective's exit for it on its commit (`codes`, baseCheckBody's; a command
 * with none, or a record with none, counts as another exit). False only when every one failed every waiting Objective
 * the way it did: they wait on, and the tick that moves their wait to that head starts nothing.
 */
export function baseCheckEnds({ jobs, codes = null, runs = null, skipped = null }) {
  if (skipped || !runs) return true;
  return jobs.some((j) => {
    const r = runs.get(j);
    const had = codes?.[j];
    return !r || r.ok || commandInterrupted(r) || !Array.isArray(had) || !had.length || had.some((c) => c === null || c !== r.code);
  });
}

/**
 * The dispatcher's tick after a base check whose result ends some wait (baseCheckEnds, #1124), so the Objectives it
 * ends go on in that tick, not at the cron backstop. By the stage's route (`route`, cross-os.mjs crossOsRoute):
 *  - actions: a dispatch of this run's workflow (github.mjs workflowFile) on the default branch (`branch`), with the job
 *    token (`actionsToken`: the review job has Actions write);
 *  - sandbox: an ask over the IPC channel (`send`) to stage.mjs, which sends `want: tick` on its `pendulum-stage`
 *    channel; the launcher's gate answers it with its merge tick;
 *  - local: nothing; serve's next tick reads the record.
 * Returns how it ticked ("dispatched", "asked") or null; a tick that fails is logged, and the stage's end ticks.
 */
export async function baseCheckTick({ repo, branch, route, actionsToken = null, send = typeof process.send === "function" ? process.send.bind(process) : null }) {
  try {
    if (route === "sandbox" && send) {
      send({ type: "pendulum-tick-ask" });
      return "asked";
    }
    if (route === "actions" && actionsToken) {
      await rest(`repos/${repo.full}/actions/workflows/${encodeURIComponent(workflowFile())}/dispatches`, { token: actionsToken, method: "POST", body: { ref: branch } });
      return "dispatched";
    }
  } catch (e) {
    log(`base check: the dispatcher could not be ticked (${String(e?.status || e?.message || e).slice(0, 120)}); the Objectives it ends go on when this stage ends`);
  }
  return null;
}

/**
 * A tick's reading of the default branch for the Objectives waiting on a red of the local commands (#1124), from what
 * their PRs say (`note`, once per Objective: its base-wait record `wait`, its base-check record `check`, and whether
 * its review label is on, `reviewing`), keyed by branch and commit:
 *  - how each command ended on a commit: a check's runs there, and a wait's own (its jobs failed on its `sha` with its
 *    `codes`); a check that could not run there;
 *  - the checks still going: a check with nothing run yet on a PR whose stage runs (its label on), and those started
 *    this tick (`started`).
 * `state(wait, tip)`, for a wait not taken up and `tip` the default branch's newest commit:
 *  - {waiting, why}: `tip` is still the commit the commands failed on, or a check going on `tip` covers every command
 *    of the wait;
 *  - {adopt: tip, why}: every command of the wait failed on `tip` with the exit it has in the wait: the wait moves to
 *    `tip` (adoptBaseWait) and no stage starts;
 *  - {resume: "moved", tip, why}: a command of the wait passed on `tip`, timed out, exited otherwise, or the check
 *    could not run there: the review goes on (resumeBaseWait);
 *  - {resume: "moved", tip, check: {jobs, codes}}: nothing says yet how `tip` runs them: this Objective's review goes on
 *    and its stage checks `tip` first, for the commands of every Objective waiting on that branch (`jobs`; `codes`, by
 *    command, the exits they had, null for one with none, so the stage knows which result ends a wait: baseCheckEnds).
 *  A wait on a red outside the change (`outside`, #1223) is {waiting} on its `sha` and {resume: "moved", tip} on any
 *    other head: it passes on the default branch's head, so no check there says it is fixed, and its exits are no run
 *    of that head.
 * Nothing here is a timer: each answer is read again on the dispatcher's next tick.
 */
export function baseChecks() {
  const key = (branch, sha) => `${branch}\n${sha}`;
  const runs = new Map();
  const skips = new Map();
  const going = new Map();
  const waiting = new Map();
  const at = (map, k, make) => map.get(k) ?? (map.set(k, make()), map.get(k));
  const go = (k, issue, jobs) => at(going, k, () => new Map()).set(issue, jobs);
  return {
    note({ issue, wait = null, check = null, reviewing = false }) {
      if (check?.runs) for (const [c, r] of check.runs) at(runs, key(check.branch, check.sha), () => new Map()).set(c, r);
      else if (check?.skipped) skips.set(key(check.branch, check.sha), check.skipped);
      else if (check && reviewing) go(key(check.branch, check.sha), issue, check.jobs);
      // A red outside the change (#1223) passed on its `sha`: its exits are its PR head's, never the default branch's.
      if (!wait?.commands || wait.outside) return;
      const codes = wait.codes ?? {};
      const there = at(runs, key(wait.branch, wait.sha), () => new Map());
      for (const j of wait.jobs) if (Object.hasOwn(codes, j) && !there.has(j)) there.set(j, { ok: false, code: codes[j], timedOut: false });
      if (!reviewing) at(waiting, wait.branch, () => new Map()).set(issue, wait);
    },
    started({ issue, branch, sha, jobs }) {
      go(key(branch, sha), issue, jobs);
    },
    state(wait, tip) {
      const on = `${wait.branch}@${tip.slice(0, 7)}`;
      const names = wait.jobs.join(", ");
      if (tip === wait.sha) return { waiting: true, why: `${wait.branch}'s head is still ${wait.sha.slice(0, 7)}, ${wait.outside ? "and " : ""}${commandRed(wait, String)}` };
      // A red outside the change (#1223) passes on the default branch's head alone, so no check of a new head says it is
      // fixed: the stage that goes on runs the commands on the PR updated with it.
      if (wait.outside) return { resume: "moved", tip, why: `${wait.branch}'s head moved to ${tip.slice(0, 7)}` };
      const k = key(wait.branch, tip);
      const there = runs.get(k);
      if (there && wait.jobs.every((j) => there.has(j))) {
        const codes = wait.codes ?? {};
        const ended = (j, r) => (r.ok || commandInterrupted(r) ? `${checkEnd(j, r)} there` : !Object.hasOwn(codes, j) || r.code !== codes[j] ? `${checkEnd(j, r)} there, not ${codes[j] ?? "as it did"}` : null);
        const differ = wait.jobs.map((j) => ended(j, there.get(j))).filter(Boolean);
        return differ.length ? { resume: "moved", tip, why: `${on}: ${differ.join(", ")}` } : { adopt: tip, why: `${names} still ${wait.jobs.length > 1 ? "fail" : "fails"} on ${on} with the same exit` };
      }
      if (skips.has(k)) return { resume: "moved", tip, why: `the check of ${on} ran nothing (${skips.get(k)})` };
      const by = [...(going.get(k) ?? [])].find(([, jobs]) => wait.jobs.every((j) => jobs.includes(j)));
      if (by) return { waiting: true, why: `${quietRef(by[0])}'s stage checks ${names} on ${on} for every Objective waiting on that red` };
      const waits = [wait, ...(waiting.get(wait.branch)?.values() ?? [])];
      const jobs = [...new Set(waits.flatMap((w) => w.jobs))];
      const codes = Object.fromEntries(jobs.map((j) => [j, [...new Set(waits.filter((w) => w.jobs.includes(j)).map((w) => (Object.hasOwn(w.codes ?? {}, j) ? w.codes[j] : null)))]]));
      return { resume: "moved", tip, check: { jobs, codes } };
    },
  };
}

/**
 * A wait that moves to the default branch's newer head `tip` (baseChecks `adopt`, #1124): its record rewritten (this
 * process's own; else a new one) with `tip` as the commit its commands fail on, the PR left as it is. Throws when it
 * cannot be written (the next tick reads it again).
 */
export async function adoptBaseWait({ repo, issue, pr, wait, tip, opts }) {
  const body = baseWaitBody(issue, { head: wait.head, branch: wait.branch, sha: tip, jobs: wait.jobs, codes: wait.codes, commands: true, adopted: true });
  if (wait.own) await rest(`repos/${repo.full}/issues/comments/${wait.id}`, { ...opts, method: "PATCH", body: { body } });
  else await rest(`repos/${repo.full}/issues/${pr.number}/comments`, { ...opts, method: "POST", body: { body } });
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
 * A recorded job's newest evidence on the default branch (pure): its newest completed run that was not skipped, on the
 * newest of `commits` (the branch's, newest first) that has one. `runsOn` holds the check runs read so far, by commit
 * (every attempt). {need: sha} when that commit's are not read yet; {none} when no commit has such a run; else {sha,
 * run, passed, intermittent}: `intermittent` when it is red there and that commit also passed it (reds.mjs
 * intermittentOn, #1474).
 */
export function jobEvidence(job, commits, runsOn) {
  for (const sha of commits) {
    if (!runsOn.has(sha)) return { need: sha };
    const run = runsOn.get(sha).filter((r) => r.name === job && r.status === "completed" && r.conclusion !== "skipped").sort(newestFirst)[0];
    if (!run) continue;
    const passed = PASSED.includes(run.conclusion);
    return { sha, run, passed, intermittent: !passed && !!intermittentOn(job, runsOn.get(sha)) };
  }
  return { none: true };
}

/**
 * What a wait for jobs to pass on the default branch reads from their evidence (pure, #1474): `seen`, one per recorded
 * job, {job, ...jobEvidence's, own}, `own` false when its red run was made for another ref (reds.mjs branchRun); `tip`
 * the branch's newest commit and `lookback` how many were read.
 *  - {resume: "reread", tip, why}: a job's red is one no wait may depend on (intermittent on its commit, or a run
 *    nothing makes for the default branch again): the red is not the base's, and the review reads it again;
 *  - {resume: "green", tip}: every job passed on its newest evidence;
 *  - {waiting, why, headRed}: a job is still red there, or has no run; `headRed` the jobs red on `tip` itself, which
 *    run there again only when something runs them (a new commit, a schedule, a rerun).
 */
export function baseWaitRead(wait, seen, { tip, lookback }) {
  const at = (e) => `${wait.branch}@${e.sha.slice(0, 7)}`;
  const off = seen.filter((e) => e.intermittent || (e.sha && !e.passed && e.own === false));
  if (off.length) return { resume: "reread", tip, why: off.map((e) => (e.intermittent ? `${e.job} has both passed and failed on ${at(e)}, so it is intermittent` : `${e.job}'s red run on ${at(e)} was made for another ref, and nothing runs it for ${wait.branch} again`)).join(", ") };
  const open = seen.filter((e) => !e.passed).map((e) => (e.sha ? `${e.job} (red on ${at(e)})` : `${e.job} (no completed run on ${wait.branch}'s last ${lookback} commits)`));
  if (open.length) return { waiting: true, why: `not passed yet: ${open.join(", ")}`, headRed: seen.filter((e) => !e.passed && e.sha === tip).map((e) => e.job) };
  return { resume: "green", tip };
}

/**
 * The dispatcher's read of an unlabelled In-review PR's base wait (`wait`, baseWaitRecord over the comments it already
 * read). Null when there is none, or the PR is closed. Otherwise:
 *  - {stale}: the review label went on since the record was last written, so a stage has taken the wait up;
 *  - {resume: "head"}: the PR's head moved during the wait (a person's push, GitHub's update): that head needs its checks;
 *  - {resume: "green", tip}: each recorded job passed on its newest evidence on the default branch: its newest completed
 *    run that was not skipped, on the newest of the branch's last BASE_LOOKBACK commits that has one (a head a path filter
 *    or `[skip ci]` gave no run, or whose run still goes, is passed over), `tip` the branch's newest commit;
 *  - {resume: "reread", tip, why}: a recorded job's red there is one no wait may depend on (baseWaitRead, #1474); the
 *    workflow run of such a red's check suite is read with `actionsToken`, and one that cannot be read counts as the
 *    default branch's own;
 *  - for a wait for local validation commands (`commands`, #1103), what `checks` (baseChecks, the tick's: #1124) says
 *    of it against the default branch's head: {resume: "moved", tip, check?}, {adopt: tip} or {waiting};
 *  - {waiting, why}: not yet (or a read failed, `unread`): the PR is left as it is (no merge pass, no update, no send-back).
 * The default branch's commits and their check runs are read through `opts.cache` (rest's ETag cache: an unchanged page
 * answers 304, outside the rate limit), and once a tick per branch and commit (`reads`, the tick's Map).
 */
export async function baseWaitState({ repo, pr, wait, opts, actionsToken = opts.token, reads = new Map(), checks = baseChecks() }) {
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
  if (wait.commands) return checks.state(wait, commits[0]);
  const runsOf = (sha) => once(`base-wait-runs:${sha}`, () => checkRuns(repo, sha, opts, { all: true }).catch(() => null));
  const runOf = (suite) => once(`base-wait-suite:${suite}`, () => suiteRun(repo, suite, { token: actionsToken, cache: opts.cache }).catch(() => null));
  const runsOn = new Map();
  const seen = [];
  for (const job of wait.jobs) {
    let e = jobEvidence(job, commits, runsOn);
    for (; e.need; e = jobEvidence(job, commits, runsOn)) {
      const runs = await runsOf(e.need);
      if (!runs) return { waiting: true, unread: true, why: `the checks on ${wait.branch}@${e.need.slice(0, 7)} could not be read` };
      runsOn.set(e.need, runs);
    }
    const suite = e.sha && !e.passed && !e.intermittent ? (e.run.check_suite?.id ?? null) : null;
    seen.push({ job, ...e, own: suite === null || branchRun(await runOf(suite), wait.branch, repo) });
  }
  return baseWaitRead(wait, seen, { tip: commits[0], lookback: commits.length });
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
 * A `moved` that checks the new head for every Objective waiting on that red (`state.check`, #1124) writes the
 * base-check record on the PR (over `check`, its last one, baseCheckRecord) before the label goes back, so the stage
 * runs it first (baseCheckRun); one that cannot be written leaves the wait for the next tick ({resumed: false, why}).
 * Every update goes through the merge order first (`ordered`: act.mjs ordered, null when nothing holds it): a PR it
 * holds (a sibling ahead conflicts, or it is not its turn), or whose order could not be read, is neither updated nor
 * rerun, and the result is {resumed: false, why, order} (`order` that answer: orderWaitOf): the wait and its record
 * stay, the review label stays off (baseRefresh).
 * For `reread` (#1474: the red is not the default branch's to wait on): nothing is updated or rerun; the review label
 * goes back and the record is removed, and the stage that starts reads the PR's red again.
 * Each update it makes is recorded and counted with Pendulum's other moves of Objective `issue`'s PR (updates.mjs
 * branchUpdated; `notify`, the mention the issue's line on them carries when first posted).
 */
export async function resumeBaseWait({ repo, issue, pr, wait, state, opts, actionsToken = opts.token, ordered = async () => null, notify = "", check = null }) {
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
    if (state.check) {
      const body = baseCheckBody(issue, { branch: wait.branch, sha: state.tip, jobs: state.check.jobs, codes: state.check.codes });
      const why = await putBaseCheck({ repo, prNumber: pr.number, existing: check, body, opts }).then(
        () => null,
        (e) => `the check of ${wait.branch}@${state.tip.slice(0, 7)} could not be recorded on PR #${pr.number} (${String(e?.message || e).slice(0, 80)}); the next tick tries again`,
      );
      if (why) {
        log(`PR #${pr.number}: ${why}`);
        return { resumed: false, why };
      }
      log(`PR #${pr.number}: its stage runs ${state.check.jobs.join(", ")} on ${wait.branch}@${state.tip.slice(0, 7)} first, for every Objective waiting on that red`);
    }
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
