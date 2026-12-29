// What a fix pass gets about a red the required checks found, and whether the red is the change's at all: each failing
// CI job's whole log (a file, not a tail), the diff since the PR's last green head, and, per job, whether the default
// branch fails the same job with the same failure, steadily (a base failure, not this change's). "The same failure" is
// decided on structure only where structure says another failure (triage.mjs otherFailure: another job or failed step),
// else by a decision call (triage.mjs openTriage `same`); with no decision call, it is left unjudged, never "another".
// A time-varying check (a vulnerability scan, an outside service) fails the world, not a commit: where the default
// branch's newest run of a job predates the red, that job is rerun there once and its fresh run read (the probe, #727).
// A base failure stands only on a commit that never passed the job, in a run made for the default branch (#1474): a
// commit that both passed and failed it shows the job intermittent, and a run made for another ref is never made for
// the default branch again; neither is waited on (intermittentOn, branchRun).
// A red the local validation commands found gets the same decision (#1103): each failing command is run on the default
// branch's head (base-runs.mjs), and its red there, the same failure, is the base's (commandsDetail).
import { commandEnd, commandInterrupted } from "./checkout.mjs";
import { withFailureLines } from "./failure-lines.mjs";
import { checkRuns, getRepo, jobLog, listComments, logWindow, rest } from "./github.mjs";
import { log as logLine } from "./inputs.mjs";
import { sameRepo, filesDiff, trustedAuthor } from "./logic.mjs";
import { FAILURE_WINDOW, MAX_JOBS, cachedAnnotations, cachedJob, checkCancel, failedStep, failureSignature, failureSpots, failureWindow, fileLines, isAggregate, logRead, namedFiles, needsOf, otherFailure, rerunJob, workflowJobs } from "./triage.mjs";

/** The largest log or diff handed to the harness as one file; past it the head is cut and the tail kept. */
export const RED_FILE_CAP = 8 * 1024 * 1024;
/** How many of the default branch's newest runs of a job are read, and how many must fail the same way. */
export const BASE_RUNS = 3;
export const BASE_MATCHES = 2;
/**
 * The runs the probe reruns: the default branch's own integration runs (a push, the merge queue). A run started by
 * hand or on a schedule may feed something else (a deploy's evidence, #1515), so the probe never reruns or reads it
 * (ownRuns); with no other run on the head, the steady rule decides.
 */
export const PROBE_EVENTS = ["push", "merge_group"];

/**
 * The check runs of `checks` (one commit's) that belong to a workflow run of `workflowRuns` (the same commit's Actions
 * runs) whose event is one of `events`: the probe's choices (#1515), matched by check suite. A commit status or another
 * app's check belongs to no such suite, and has no Actions job to rerun.
 */
export function ownRuns(checks, workflowRuns, events = PROBE_EVENTS) {
  const own = new Set(workflowRuns.filter((w) => events.includes(w.event)).map((w) => w.check_suite_id));
  return checks.filter((c) => c.check_suite?.id != null && own.has(c.check_suite.id));
}

/** The longest the default branch's probe (a rerun of its job, #727) is waited for, within the stage's own time. */
export const BASE_PROBE_MS = 30 * 60_000;
/** How many of the default branch's newest commits are read back through for a job's runs (and by base-wait.mjs's wake). */
export const BASE_LOOKBACK = 5;
/** What a probe needs at least, when the base run it reruns has no duration to go by. */
const PROBE_FLOOR_MS = 5 * 60_000;
const PASSED = ["success", "neutral", "skipped"];
/** Check runs newest first: by `completed_at`, a tie by the higher id. */
const newestFirst = (a, b) => String(b.completed_at).localeCompare(String(a.completed_at)) || (b.id ?? 0) - (a.id ?? 0);

/** A run that ran and passed. */
const RAN_GREEN = ["success", "neutral"];

/**
 * Whether job `name` is intermittent on one commit (#1474): among that commit's check runs (`runs`, every attempt), it
 * has a completed run that passed and one that did not; a skipped run is neither. One commit that both passes and
 * fails a check says the check varies, not that the commit fails it: such a red on the default branch is never a base
 * failure, whoever made its runs (the merge queue, a push, Pendulum's own probe). Returns the newest of each,
 * {passed, failed}, or null.
 */
export function intermittentOn(name, runs) {
  const mine = (runs || []).filter((r) => r.name === name && r.status === "completed" && r.conclusion !== "skipped").sort(newestFirst);
  const passed = mine.find((r) => RAN_GREEN.includes(r.conclusion));
  const failed = mine.find((r) => !RAN_GREEN.includes(r.conclusion));
  return passed && failed ? { passed, failed } : null;
}

/**
 * Whether a check's run on a commit of the default branch `branch` is that branch's own (#1474). `run` is the workflow
 * run its check suite came from, as GitHub gives it; null (no Actions suite, or one that could not be read) says
 * nothing, and counts as the branch's. A run made for another ref that only shares the commit (the merge queue's, on
 * its own branch; a pull request's, on its head) is not: nothing runs it for the default branch again, so its red is
 * no base failure and no wait depends on it.
 */
export const branchRun = (run, branch, repo) => !run || (run.head_branch === branch && (run.head_repository?.full_name == null || sameRepo(run.head_repository.full_name, repo.full)));

/** The workflow run a check suite came from, or null when GitHub names none (not an Actions suite). */
export const suiteRun = async (repo, suite, actions) => (await rest(`repos/${repo.full}/actions/runs?check_suite_id=${suite}&per_page=1`, actions))?.workflow_runs?.[0] ?? null;

/**
 * The default branch's probe of one red job (#727, redDetail freshBase), before any rerun: `{no}` why there is none
 * (the steady rule decides); `{newer}` the base's newest run of it (`runs`, newest first, each {run, sha}) when that
 * started at or after the red `red` did, read rather than made again; else `{going, last, until}`, the run on the
 * branch's head (`head`, its check runs `headRuns`) to wait for (`going`) or rerun (`last`), by `until` (the stage's
 * `until`, at most BASE_PROBE_MS from `now`). No probe when what is left by then is under what `last` took (or
 * PROBE_FLOOR_MS). A skipped run is no evidence: never read as the fresh run, never rerun. `{reused}`: the run this
 * stage's own probe of the job already read on `head` (`probed`, keepProbe), read again rather than rerun while the
 * branch's head has not moved (#862), so a stage pays one probe per job and base head, however many reds it sees.
 */
export function probeTarget({ red, runs, branch, head, headRuns, until: stageUntil, now, probed = null }) {
  const short = (s) => String(s).slice(0, 7);
  const redAt = Date.parse(red.started_at);
  if (!Number.isFinite(redAt)) return { no: "the red run's start is not known" };
  // GitHub's own state first: a base run that started at or after the red (another stage's probe) is read, not made again.
  if (runs[0] && Date.parse(runs[0].run.started_at) >= redAt) return runs[0].run.conclusion === "skipped" ? { no: `${branch}'s newest run of it was skipped` } : { newer: runs[0] };
  const kept = head ? (probed?.get(probeKey(red.name, head)) ?? null) : null;
  if (kept) return { reused: kept };
  const mine = head ? headRuns.filter((x) => x.name === red.name) : [];
  const going = mine.find((x) => x.status !== "completed");
  const last = mine.filter((x) => x.status === "completed").sort(newestFirst)[0];
  if (!going && !last) return { no: `${branch}@${short(head || "")} has no run of it to rerun` };
  if (!going && last.conclusion === "skipped") return { no: `${branch}@${short(head)}'s newest run of it was skipped, so a rerun says nothing` };
  // Not rerun at all when what is left of the stage's time is under what the run took last (or PROBE_FLOOR_MS).
  const until = Math.min(Number.isFinite(stageUntil) ? stageUntil : 0, now + BASE_PROBE_MS);
  const need = Math.max(0, Date.parse(last?.completed_at) - Date.parse(last?.started_at)) || PROBE_FLOOR_MS;
  if (until - now < need) return { no: `${Math.max(0, Math.round((until - now) / 60_000))} min of the stage is left, under the ${Math.round(need / 60_000)} min its run takes` };
  return { going, last, until };
}

/** A stage's probe results (keepProbe, probeTarget `probed`): by job name and the default branch's head the probe read. */
export const probeKey = (name, head) => `${name}\n${head}`;

/**
 * Keep the base run a probe read (`fresh`, redDetail freshBase: {run, sha, how}) in the stage's results (`probed`, a
 * Map: validationLoop `probes`), by job `name` and the default branch's `head`, for probeTarget to reuse while that head
 * stands. Only a run on that head is kept: a run on an older commit says nothing of it.
 */
export function keepProbe(probed, { name, head }, fresh) {
  if (probed && head && fresh?.sha === head) probed.set(probeKey(name, head), fresh);
  return fresh;
}

/** `text` within `cap` characters: the tail kept, with a first line that says what was cut. */
export function capped(text, cap = RED_FILE_CAP) {
  const s = String(text ?? "");
  return s.length <= cap ? s : `(the first ${s.length - cap} characters are cut; the rest is the end of the file)\n${s.slice(-cap)}`;
}

/**
 * The newest head of the PR that Pendulum recorded as validation green (its validated marker), or null: the last such
 * line of the newest trusted comment that has one (session.mjs recordOnPr appends each record as a line).
 */
export function lastGreenHead(comments, issue) {
  const re = new RegExp(`<!-- pendulum:${issue}:validated:([0-9a-f]{40}) -->`, "g");
  let best = null;
  for (const c of comments || []) {
    const m = [...String(c?.body || "").matchAll(re)].at(-1);
    if (!m || !trustedAuthor(c)) continue;
    if (!best || Date.parse(c.created_at) >= Date.parse(best.at)) best = { sha: m[1], at: c.created_at };
  }
  return best?.sha ?? null;
}

/**
 * "The same failure" by structure alone (triage.mjs otherFailure: the job and its failed step), what baseMatch decides
 * with no same-failure check (triage.mjs openTriage `same`), as with no decider: structure says only another failure, and
 * what it leaves open is unjudged (`undecided`, Pendulum's), never another failure, so a base failure is never read as
 * the change's for want of a decider (reds.mjs undecidedOnBase). Each side is {name, step}, `step` a value or a
 * function giving one.
 */
export async function sameByStructure(a, b) {
  const read = (v) => Promise.resolve().then(() => (typeof v === "function" ? v() : v)).catch(() => null);
  const [x, y] = [{ name: a?.name, step: await read(a?.step) }, { name: b?.name, step: await read(b?.step) }];
  const known = otherFailure(x, y);
  if (known) return { same: false, different: true, exact: true, said: known };
  return { same: false, different: false, exact: true, undecided: true, cause: "pendulum", said: "no answer: the failed step does not tell, and no decision model judges it" };
}

/**
 * The steady rule's judge while triage keeps the decision model out (session.mjs baseJudge: a failing job read as the
 * change's at the floor, or annotated on a file the PR changes): structure alone (sameByStructure), and what it leaves
 * open is not the same, so that red gets its fix pass first; the probe and every red after a fix pass ask the decision
 * model whatever triage read (#862).
 */
export async function sameKeptOut(a, b) {
  const j = await sameByStructure(a, b);
  return j.undecided ? { same: false, different: false, exact: true, said: "not judged: triage points at the change, so the fix pass goes first" } : j;
}

/**
 * Whether the default branch fails a job the same way, steadily: its newest completed run of the job (attempts
 * included, newest first) is red with the same failure, and at least BASE_MATCHES of its newest BASE_RUNS are. One red
 * run on the base (a flake, an outage) is not enough. `job` is this failure and `runs` the base's, [{run, side}] newest
 * first, each side as `same` takes it (triage.mjs openTriage `same`: structure, else the decision model where it
 * cannot tell; sameByStructure by default), or [{run, step}]. A run that passed is not asked about, nor any run
 * once the answer is settled. Resolves {base, said, exact, undecided}: `said` how the base's newest run was judged and
 * `exact` whether without the decision model; `undecided` the first judgement with no answer that could have made it a
 * base failure (its `cause`, `said`, `limited`; one the stage harness's usage limit stopped ends the questions and is
 * always returned), else null. `need`: how many must fail the same way (BASE_MATCHES; 1 for a base run newer than the red,
 * which is a second, independent red beside it: #727).
 */
export async function baseMatch(job, runs, same = sameByStructure, need = BASE_MATCHES) {
  const newest = (runs || []).slice(0, BASE_RUNS);
  let matches = 0;
  let open = 0;
  let undecided = null;
  let said = "";
  let exact = true;
  let newestSame = false;
  for (const [i, x] of newest.entries()) {
    if (PASSED.includes(x.run.conclusion)) {
      if (i === 0) break;
      continue;
    }
    // Settled: already steady, or too few runs left to get there.
    if ((newestSame && matches >= need) || matches + open + newest.length - i < need) break;
    const j = await same(job, x.side ?? { name: job.name, step: x.step ?? "", sig: x.sig ?? null });
    if (i === 0) {
      said = j.said;
      exact = j.exact !== false;
      newestSame = !!j.same;
    }
    if (j.same) matches += 1;
    else if (j.undecided) {
      open += 1;
      undecided ??= j;
      // The stage harness's usage limit stopped it: no later question gets an answer either.
      if (j.limited) break;
    } else if (i === 0) break;
  }
  const base = newestSame && matches >= need;
  return { base, said, exact, undecided: !base && undecided && (undecided.limited || matches + open >= need) ? undecided : null };
}

/**
 * Whether failing run `r` only gathers the others (redDetail's `aggregate`, the rule triage.mjs jobsToTriage leaves an
 * aggregate out by): a structural aggregate (isAggregate) whose job its workflow file `text` (the run's, at its head)
 * says `needs` another failing job of its own check suite (needsOf). Its log is never read for it; a job whose needs are
 * not known (no file, not found in it) is no aggregate, so it is asked like any other.
 */
export const rollUp = (r, failedRuns, required, text) => isAggregate(r, failedRuns, required) && needsOf(text, r, failedRuns)?.length > 0;

/**
 * The jobs a fix pass is told about and the base-failure decision covers, at most MAX_JOBS: every failing job, aggregates
 * included, the required ones first so none is ever left out for an optional one. `truncated` when more failed.
 */
export function jobsToDetail(failedRuns, required = []) {
  const runs = failedRuns || [];
  const ordered = [...runs.filter((r) => required.includes(r.name)), ...runs.filter((r) => !required.includes(r.name))];
  return { jobs: ordered.slice(0, MAX_JOBS), truncated: ordered.length > MAX_JOBS };
}

/**
 * What the default branch shows for one job, as evidence for the fix pass (never an instruction): how many of its newest
 * runs there are red, and the failure lines of the newest red one. Null when none of them is red.
 */
export function baseEvidence(runs) {
  const red = (runs || []).filter((x) => !PASSED.includes(x.run.conclusion));
  if (!red.length) return null;
  return { sha: red[0].sha, red: red.length, of: runs.length, lines: (red[0].sig?.lines || []).slice(0, 5) };
}

/** The evidence line for the fix prompt: the base's red runs of the job and their failure lines beside this run's. */
export function evidenceText({ branch, job, evidence, lines }) {
  const show = (ls) => (ls.length ? ls.map((l) => `    ${l.slice(0, 200)}`).join("\n") : "    (no failure line found)");
  return `${branch}@${evidence.sha.slice(0, 7)}'s latest runs of ${job} are also red (${evidence.red} of ${evidence.of}) with these failure lines:\n${show(evidence.lines)}\nCompare with this run's failure lines:\n${show((lines || []).slice(0, 5))}`;
}

/**
 * The default branch's run of a job that passed (redDetail's `passed`), as the fact a triage line, a fix pass and the
 * progress check are given (#1396): which commit and job, and how it was read. `how`: the probe's run beside the red
 * (`probe` a rerun, `newer` a run already there), which makes the red the change's; or `newest`, the branch's newest
 * run of the job, from before the red, which says only that.
 */
export const passedFact = (p) => `${p.branch}@${String(p.sha).slice(0, 7)} passes it (job ${p.id}, ${{ probe: "rerun beside this red", newer: "a run newer than this red", newest: "its newest run there, from before this red" }[p.how] ?? "read beside this red"})`;

/** Whether a base pass is the probe's (passedFact): a run beside the red, not one from before it. */
export const besideRed = (p) => !!p && p.how !== "newest";

/**
 * The base comparison of one failing job the default branch passes (`passed`: {branch, sha, id, how, files, lines,
 * own}), as evidence for the fix prompt and the progress check's question, never an instruction: the fact, and, when
 * the failure's lines name files (triage.mjs namedFiles), the passing run's log lines that name them (`lines`) beside
 * this run's (`own`, triage.mjs fileLines): the same test's result and duration on each side. Only the fact when the
 * passing run's log names none of them.
 */
export function passedText({ job, passed }) {
  const show = (ls) => ls.map((l) => `    ${l}`).join("\n");
  const fact = `${job}: ${passedFact(passed)}${besideRed(passed) ? ", so its failure here is this change's" : ""}.`;
  if (!passed.lines?.length) return fact;
  return `${fact}\nThat passing run's log lines that name ${passed.files.join(", ")}:\n${show(passed.lines)}\nThis run's log lines that name ${passed.files.length > 1 ? "them" : "it"}:\n${show(passed.own?.length ? passed.own : ["(none)"])}`;
}

/**
 * The detail of a checks red on `sha`: {jobs: [{name, id, required, log, window, sig, base, baseUndecided, evidence, passed, cancel}],
 * truncated, branch, green, diff, diffError}. `base` is {sha, said} when the job fails the same way, steadily, on the
 * default branch (baseMatch, with `same`: session.mjs baseJudge, triage.mjs openTriage `same` when nothing on the head
 * points at the change or a fix pass was handed a red, else sameKeptOut; none, sameByStructure), else null;
 * `baseUndecided` ({cause, said, limited?}) when a judgement that could have made it so got no answer; `evidence` is
 * what the base's newest runs of it show (baseEvidence), for the prompt; `passed` the base comparison of a job the default branch's probe saw pass (passedText); `cancel` (triage.mjs checkCancel) when the job
 * was cancelled (at its time limit, by fail-fast or otherwise), else null, read through `cache` (triage's: openTriage
 * `cache`), so a job triage read is not read again. `green` is the PR's last green head; `diff` the
 * two-dot diff from it to `sha`, made by `diffOf(from, to)` (Pendulum's own mirror) or, when the red head descends from
 * it, GitHub's compare; `diffError` says why there is none.
 * With `sinceGreen` false (a merge queue commit, no head of the PR) neither is read: `green` and `diff` are null.
 * `token` reads the repository and the PR; `actionsToken` the job logs and jobs, and reruns the probe's job.
 * `probe` ({defer(r), until, signal, pollMs?, probed?}, #727; `probed` the stage's probe results, keepProbe): for each failing job (probeJobs; `defer` may put it off past
 * one fix pass, session.mjs probeDeferral, never skip it), the default branch is
 * read beside the red rather than steadily (freshBase): its newest run of the job, when that started at or after the red
 * did (another stage's probe, a later push: GitHub's own state, so no second probe), else that job on the branch's head
 * rerun once (triage.mjs rerunJob) and waited for until `until` (at most BASE_PROBE_MS) or `signal`. That one run decides:
 * red the same way (`probeSame`, triage.mjs openTriage `same` whatever triage read, #862; else `same`, else
 * sameByStructure) is a base failure, green is not. No run of the job on the head, a rerun
 * refused or not done in time: the steady rule, as without `probe`, and the log says why. Such a job's `base` carries
 * `fresh` ("newer" or "probe").
 * A base failure read on a commit that also passed the job, or in a run made for another ref (#1474), is not kept:
 * `base` is null and `intermittent` is {branch, sha, passed, failed, said, otherRef?} (the check runs' ids there;
 * `passed` null and `otherRef` for a run made for another ref). A head that already shows the job mixed is read so
 * with no rerun there.
 */
export async function redDetail({ repo, issue, prNumber, sha, failedRuns, required = [], token, actionsToken = token, diffOf = null, lookBack = BASE_LOOKBACK, sinceGreen = true, same = null, probeSame = null, cache = new Map(), probe = null }) {
  const opts = { token };
  const actions = { token: actionsToken };
  const { jobs: picked, truncated } = jobsToDetail(failedRuns, required);
  const branch = (await getRepo(repo, opts).catch(() => null))?.default_branch || null;
  // The default branch's newest commits, newest first; each one's runs (every attempt) read once.
  const baseCommits = branch ? ((await rest(`repos/${repo.full}/commits?sha=${encodeURIComponent(branch)}&per_page=${lookBack}`, opts).catch(() => [])) || []).map((c) => c.sha) : [];
  const runsOn = new Map();
  const onCommit = async (s) => {
    if (!runsOn.has(s)) runsOn.set(s, await checkRuns(repo, s, opts, { all: true }).catch(() => []));
    return runsOn.get(s);
  };
  const baseRunsOf = async (name) => {
    const out = [];
    for (const s of baseCommits) {
      const mine = (await onCommit(s)).filter((r) => r.name === name && r.status === "completed").sort(newestFirst);
      for (const run of mine) out.push({ run, sha: s });
      if (out.length >= BASE_RUNS) break;
    }
    return out.slice(0, BASE_RUNS);
  };
  // A job's Actions job, read once: its failed step's name, when a same-failure judgement needs it, and the step's times,
  // which cut the failed job's window (github.mjs logWindow). Its check run's failure annotations, read once, only when a
  // same-failure judgement needs them.
  const jobOf = (id) => cachedJob(repo, id, { actionsToken, cache });
  const stepOf = (id) => jobOf(id).then((j) => failedStep(j)?.name || "");
  const spotsOf = (id) => cachedAnnotations(repo, id, { token, cache }).then(failureSpots);
  const short = (s) => String(s).slice(0, 7);
  // A red base run's log, read once, and only its failure window kept.
  const readSide = async (x, name) => {
    if (PASSED.includes(x.run.conclusion) || x.side) return x;
    const text = logRead(await jobLog(repo, x.run.id, actions, { cache: false }).catch(() => ""));
    x.sig = failureSignature(name, text);
    x.side = { id: x.run.id, name, sig: x.sig, step: () => stepOf(x.run.id), spots: () => spotsOf(x.run.id), window: failureWindow(text), label: `job ${x.run.id}, on ${branch}@${short(x.sha)}` };
    return x;
  };
  const no = (r, why) => (logLine(`base probe of ${r.name} on ${branch}: ${why}; the steady rule (${BASE_MATCHES} of ${BASE_RUNS} runs) decides`), null);
  // The probe (#727): the one base run read beside the red, {run, sha, how}, or null for the steady rule. `runs` are the
  // base's newest completed runs of the job. A skipped run is no evidence: never read as the fresh run, never rerun.
  // `free`: only a run GitHub or this stage already has (`newer`, `reused`) is read; nothing is rerun and nothing said.
  const freshBase = async (r, runs, free = false) => {
    const head = baseCommits[0];
    // The head's runs from a push or the merge queue alone (#1515): a run started by hand or on a schedule may feed
    // something else (a deploy's evidence), so it is never rerun, nor read as the probe's run.
    const ownOn = async () => ownRuns(await onCommit(head), (await rest(`repos/${repo.full}/actions/runs?head_sha=${head}&per_page=100`, actions).catch(() => null))?.workflow_runs ?? []);
    const t = probeTarget({ red: r, runs, branch, head, headRuns: head ? await ownOn() : [], until: probe.until, now: Date.now(), probed: probe.probed });
    if (free && !t.newer && !t.reused) return null;
    if (t.no) return no(r, t.no);
    // Kept with what readSide reads of it, so a reuse reads no log again.
    if (t.newer) return keepProbe(probe.probed, { name: r.name, head }, { ...t.newer, how: "newer" });
    if (t.reused) {
      logLine(`base probe of ${r.name}: ${branch}@${short(head)} has not moved since this stage's probe of it read job ${t.reused.run.id}, so that run is read again, not rerun`);
      return { ...t.reused, reused: true };
    }
    let going = t.going;
    const { last, until } = t;
    const waitFor = { token: actionsToken, until, signal: probe.signal, ...(probe.pollMs !== undefined ? { pollMs: probe.pollMs } : {}) };
    logLine(`base probe of ${r.name}: ${branch}'s newest run of it started before this red; ${going ? "waiting for its run already going" : "rerunning it"} on ${branch}@${short(head)} (job ${(going ?? last).id})`);
    let p = await rerunJob(repo, (going ?? last).id, { ...waitFor, running: !!going });
    if (p.refused && !going) {
      // Another stage's probe may have rerun it since this stage read the head: read it afresh, and wait for that run.
      runsOn.delete(head);
      going = (await ownOn()).find((x) => x.name === r.name && x.status !== "completed");
      if (going) {
        logLine(`base probe of ${r.name}: the rerun was refused (${p.status || "error"}), as the job is running again on ${branch}@${short(head)}; waiting for that run`);
        p = await rerunJob(repo, going.id, { ...waitFor, running: true });
      } else if (p.status === 403 && !p.rateLimited) return no(r, `the rerun of job ${last.id} was refused (403, no permission to rerun jobs: Actions write)`);
    }
    if (!p.done) return no(r, p.why);
    runsOn.delete(head);
    const after = (await ownOn()).filter((x) => x.name === r.name && x.status === "completed" && x.id !== last?.id).sort(newestFirst)[0];
    if (!after) return no(r, `no new run of it on ${branch}@${short(head)} could be read`);
    if (after.conclusion === "skipped") return no(r, `its run on ${branch}@${short(head)} was skipped`);
    return keepProbe(probe.probed, { name: r.name, head }, { run: after, sha: head, how: "probe" });
  };
  // A check suite's workflow file at its run's head (workflowAt), read once; "" when it cannot be read.
  const suiteText = new Map();
  const suiteWorkflow = (suite) => {
    if (!suiteText.has(suite)) suiteText.set(suite, workflowAt(repo, suite, opts, actions).catch(() => ""));
    return suiteText.get(suite);
  };
  const jobs = [];
  // Each job's base reads and its own side, for the probe after the steady rule (#727).
  const kept = new Map();
  for (const r of picked) {
    const log = logRead(await jobLog(repo, r.id, actions).catch(() => ""));
    const sig = failureSignature(r.name, log);
    // Its Actions job: when its failed step ran, so the window is that step's lines by time (github.mjs logWindow).
    const job = log ? await jobOf(r.id) : null;
    // The base's newest runs of the job; each red one's log is read once, and only its failure window kept.
    const runs = await baseRunsOf(r.name);
    for (const x of runs) await readSide(x, r.name);
    // A required check that only gathers the others (rollUp): never asked, whatever its log prints. Only a structural
    // aggregate's workflow file is read for it.
    const aggregate = isAggregate(r, failedRuns, required) && rollUp(r, failedRuns, required, await suiteWorkflow(r.suite));
    const side = { id: r.id, name: r.name, head: sha, sig, step: () => stepOf(r.id), spots: () => spotsOf(r.id), window: failureWindow(log, job), label: `job ${r.id}, on the head ${short(sha)}` };
    // Handed back only on a steady match of the same failure (`same`: structure, else the decision model).
    const match = aggregate ? { base: false, said: "", undecided: null } : await baseMatch(side, runs, same ?? sameByStructure);
    const base = match.base ? { sha: runs[0].sha, said: match.said, exact: match.exact } : null;
    // A job that was cancelled (triage.mjs checkCancel): what the fix pass and a Block say of it.
    const cancel = await checkCancel(repo, r, { token, actionsToken, sha, runs: failedRuns, cache }).catch(() => null);
    const j = { name: r.name, id: r.id, suite: r.suite ?? null, required: required.includes(r.name), log: capped(log), window: logWindow(log, 4000, job), sig, base, baseUndecided: undecidedOf(match), aggregate, evidence: baseEvidence(runs), cancel };
    kept.set(j, { r, runs, side });
    jobs.push(j);
  }
  // A job the default branch's head already both passes and fails (#1474) is intermittent there by GitHub's own runs:
  // nothing is rerun on that head for it (a rerun that passed would only hide what the head already shows), with or
  // without a probe. This red is judged once against the head's newest failed run of the job: the same failure is the
  // intermittent one (`intermittent`). A judgement an outage or the stage harness's usage limit left unanswered is
  // `baseUndecided`, as any; one nothing could tell (no decision model, and structure alone does not say) is not, so
  // the red goes on to its fix pass: only one rerun was at stake, and no Block is owed for it. `headMixed` keeps the
  // probe off the job.
  const head = baseCommits[0] ?? null;
  if (branch && head && !truncated) {
    for (const j of jobs) {
      const mixed = j.aggregate ? null : intermittentOn(j.name, await onCommit(head));
      if (!mixed) continue;
      j.headMixed = true;
      const { side } = kept.get(j);
      const there = await readSide({ run: mixed.failed, sha: head }, j.name);
      const match = await baseMatch(side, [there], probeSame ?? same ?? sameByStructure, 1);
      const open = undecidedOf(match);
      j.base = null;
      j.baseUndecided = open && (open.cause === "outage" || open.limited) ? open : null;
      if (match.base) j.intermittent = { branch, sha: head, passed: mixed.passed.id, failed: mixed.failed.id, said: match.said };
      logLine(`${j.name} both passes and fails on ${branch}@${short(head)} (jobs ${mixed.passed.id} and ${mixed.failed.id}), so nothing is rerun there: this red ${match.base ? "fails the same way, and is read as intermittent" : "is not judged the same failure"}`);
    }
  }
  // The probe (#727, #862): probeJobs, each job's fresh base run read (freshBase) and judged as one independent red.
  if (probe && branch) {
    await probeJobs({
      jobs,
      branch,
      truncated,
      defer: (j) => probe.defer?.(kept.get(j).r) ?? null,
      fresh: async (j, { free = false } = {}) => {
        const { r, runs, side } = kept.get(j);
        const fresh = await freshBase(r, runs, free);
        if (!fresh || (free && !PASSED.includes(fresh.run.conclusion))) return null;
        await readSide(fresh, r.name);
        return { ...fresh, match: await baseMatch(side, [fresh], probeSame ?? same ?? sameByStructure, 1), runs };
      },
    });
  }
  // A base failure stands only on a commit that never passed the job, in a run the default branch's own (#1474): a
  // commit that both passed and failed it shows the job intermittent, and a run made for another ref (the merge
  // queue's, a pull request's: `otherRef`) is one nothing makes again for the default branch. Neither is waited on:
  // both are `intermittent`, so the stage reruns the PR's failed jobs once, then the fix pass.
  const suiteRuns = new Map();
  const runOfSuite = (suite) => {
    if (!suiteRuns.has(suite)) suiteRuns.set(suite, suiteRun(repo, suite, actions).catch(() => null));
    return suiteRuns.get(suite);
  };
  for (const j of jobs) {
    if (!j.base) continue;
    const there = await onCommit(j.base.sha);
    const mixed = intermittentOn(j.name, there);
    const red = mixed ? null : there.filter((r) => r.name === j.name && r.status === "completed" && !PASSED.includes(r.conclusion)).sort(newestFirst)[0];
    const other = red?.check_suite?.id != null && !branchRun(await runOfSuite(red.check_suite.id), branch, repo);
    if (!mixed && !other) continue;
    j.intermittent = mixed ? { branch, sha: j.base.sha, passed: mixed.passed.id, failed: mixed.failed.id, said: j.base.said } : { branch, sha: j.base.sha, passed: null, failed: red.id, said: j.base.said, otherRef: true };
    logLine(`base failure of ${j.name} on ${branch}@${short(j.base.sha)} not taken: ${mixed ? `that commit also passes it (job ${mixed.passed.id}), so the job is intermittent` : `its run there (job ${red.id}) was made for another ref, and nothing runs it for ${branch} again`}`);
    j.base = null;
  }
  // The base comparison of each job the default branch passes (#1396): that passing run's log, read once, for the lines
  // that name the files this run's failure lines name. A log that cannot be read leaves the fact alone.
  // A job no probe read (the red was already the change's) still has the branch's newest run of it, when that passed.
  for (const j of jobs) {
    const newest = kept.get(j).runs[0];
    if (!j.passed && !j.probed && !j.base && !j.intermittent && !j.aggregate && branch && newest?.run.conclusion === "success") j.passed = { branch, sha: newest.sha, id: newest.run.id, how: "newest" };
    if (!j.passed) continue;
    const files = namedFiles({ lines: j.sig.lines });
    const lines = files.length ? fileLines(files, logRead(await jobLog(repo, j.passed.id, actions).catch(() => ""))) : [];
    j.passed = { ...j.passed, files, lines, own: lines.length ? fileLines(files, j.log) : [] };
  }
  // A red required check whose run has other failing jobs: its workflow file at the run's head says which of them it
  // needs and which may fail without failing the run (triage.mjs workflowJobs), so the Block's lead (leadJobs) quotes a
  // roll-up from the right job and calls no job a required check counts "not required".
  for (const suite of rollupSuites(jobs)) placeJobs(jobs.filter((j) => j.suite === suite), await suiteWorkflow(suite));
  // Not for a commit that is no head of the PR (the merge queue's: `sinceGreen` false): no diff from the PR's green head.
  if (!sinceGreen) return { jobs, truncated, branch, green: null, diff: null, diffError: "" };
  const comments = await listComments(repo, prNumber, opts).catch(() => []);
  const green = lastGreenHead(comments, issue);
  let diff = null;
  let diffError = "";
  if (green && green !== sha) {
    try {
      diff = capped(await diffSince({ repo, green, sha, opts, diffOf }));
    } catch (e) {
      diffError = String(e?.message || e).slice(0, 200);
    }
  }
  return { jobs, truncated, branch, green, diff, diffError };
}

/**
 * The default branch's probe over a red's read jobs (redDetail's `jobs`, #727): only where it can make the red the
 * base's, so no job was left out (`truncated`) and every failing job not already a steady base match (an aggregate
 * aside) is probed now. `defer(j)` says why a job's probe waits (session.mjs probeDeferral: triage reads it as the
 * change's on a red no fix pass was handed yet, #862), else null; one deferred job defers them all, as the red cannot be
 * all the base's without it. A deferral is never a veto: the stage probes again, with nothing deferred, before any fix
 * pass, fresh worker pass or Block that follows a fix pass handed that job. The jobs are probed in order, up to the
 * first whose fresh run says the red is not all the base's (or that could not be read); `fresh(j)` is that one base
 * run ({run, sha, how, match, runs}: redDetail freshBase, `match` its baseMatch with `need` 1, `runs` the steady rule's),
 * or null when there is none (the steady rule decides, and freshBase said why). Each fresh run decides its job alone:
 * one independent red beside the PR's. Sets each probed job's `base`, `baseUndecided` and `evidence`, `probed` (true) and `passed`
 * ({branch, sha, id, how}) on one whose fresh run passed. After the first job that is not the base's, the jobs left are
 * read with `fresh(j, {free: true})`: a run already there that passed, or null; none is rerun for it.
 * A job the default branch's head already both passes and fails (`headMixed`, redDetail, #1474) is never probed.
 */
export async function probeJobs({ jobs, branch, truncated = false, defer = () => null, fresh }) {
  const open = branch && !truncated ? jobs.filter((j) => !j.base && !j.aggregate && !j.headMixed) : [];
  const deferred = [];
  for (const j of open) {
    // A deferral that cannot be read is no reason to wait: the job is probed now.
    const why = await Promise.resolve()
      .then(() => defer(j))
      .catch(() => null);
    if (why) deferred.push({ name: j.name, why });
  }
  if (deferred.length) {
    for (const d of deferred) logLine(`base probe of ${d.name} on ${branch}: deferred, as ${d.why}; the fix pass goes first, and ${branch} is probed before any later fix pass, fresh worker pass or Block on a red where ${d.name} still fails; the steady rule (${BASE_MATCHES} of ${BASE_RUNS} runs) decides for now`);
    return;
  }
  const short = (s) => String(s).slice(0, 7);
  // Once a job's probe says the red is not all the base's, no later job is rerun there for it: only a run GitHub or the
  // stage already has is read (`free`), for the fact that the base passes that job (`passed`, #1396).
  let settled = false;
  for (const j of open) {
    const f = await fresh(j, { free: settled });
    if (!f && !settled) break;
    if (!f) continue;
    const { match } = f;
    logLine(`base probe of ${j.name}: ${branch}@${short(f.sha)}'s ${f.reused ? "run this stage's probe read" : f.how === "probe" ? "rerun" : "run newer than this red"} ${PASSED.includes(f.run.conclusion) ? "passed: the red is this change's" : match.base ? "fails the same way: a base failure" : "fails another way, or could not be judged"}`);
    // The fact the red's triage, fix pass and progress check are given: the base passes this job beside the red.
    if (PASSED.includes(f.run.conclusion)) j.passed = { branch, sha: f.sha, id: f.run.id, how: f.how };
    j.probed = true;
    if (settled) continue;
    j.base = match.base ? { sha: f.sha, said: match.said, exact: match.exact, fresh: f.how } : null;
    j.baseUndecided = undecidedOf(match);
    const runs = f.runs || [];
    if (!runs.some((x) => x.run.id === f.run.id)) j.evidence = baseEvidence([f, ...runs].slice(0, BASE_RUNS));
    if (!j.base && (!j.baseUndecided || j.baseUndecided.limited)) settled = true;
  }
}

/** A baseMatch's judgement with no answer, as a job's `baseUndecided` ({cause, said, limited?}), else null. */
const undecidedOf = (match) => {
  const u = match.undecided;
  return u ? { cause: u.cause || "pendulum", said: u.said, ...(u.limited ? { limited: u.limited } : {}) } : null;
};

/**
 * What is kept of one validation command's run (checkout.mjs runValidation's result for it) to say whether another run
 * of the command fails the same way: how it ended (`ok`, `code`, `timedOut`, `hungMs`) and, for a failure, what the same-failure
 * check shows of it: its failure lines and then its output's end, in triage.mjs FAILURE_WINDOW characters as a job log's window is (`window`), and its
 * failure lines (`lines`, failureSignature's). Input for that check, never a verdict of its own.
 */
export function commandRun(r) {
  if (r.ok) return { ok: true, code: r.code ?? 0, timedOut: false };
  return { ok: false, code: r.code ?? null, timedOut: !!r.timedOut, hungMs: r.hungMs, window: commandWindow(r), lines: failureSignature(r.command, r.full || r.output || "").lines };
}

/** What a decision question shows of one failed validation command (runValidation's result for it): its output's end, its failure lines first. */
export const commandWindow = (r) => withFailureLines(r.lines || [], `${r.output || ""}${r.hungMs ? `\n[pendulum] ${commandEnd(r)}` : ""}`, FAILURE_WINDOW);

/**
 * The lines of a failed validation command that mark and locate its failure: the runner's own marks (`lines`,
 * failure-lines.mjs failureLines) and its failure signature's lines and stack frames. What the change's files are
 * looked up in (triage.mjs changeMentions), never a verdict.
 */
export function commandNames(r) {
  const sig = failureSignature(r.command, r.full || r.output || "");
  return [...(r.lines || []), ...sig.lines, ...sig.context];
}

/** A command's failed run (commandRun) as the same-failure check takes a side: the command as the job; a command has no failed step and no annotation. */
export const commandSide = (command, run, label) => ({ name: command, step: "", spots: null, window: run.window ?? "", sig: { lines: run.lines ?? [] }, label });

/**
 * A red the local validation commands found (#1103), read against the same commands run on the default branch's head:
 * the detail the base-failure decision takes, as a required-check red's (allOnBase, baseFailureReason, baseWaitOf,
 * undecidedOnBase), each failing command a job. `failures`: the head's failing commands (checkout.mjs runValidation);
 * `base`: {sha, runs}, the default branch's commit and each command's run on it (a Map by command of commandRun's
 * values, `recorded` on one read from the machine's record: base-runs.mjs); `branch`: the default branch's name.
 * A command is the base's when its run there failed the same way. Structure says only that it did not: no run there, a
 * run that passed, hung or timed out, or another exit code. What structure leaves open, `same` judges (triage.mjs openTriage
 * `same`, the check a required check's base failure gets): the base's run is one independent red beside the head's
 * (baseMatch, need 1). With no such check, a red there with the same exit is not called the same: the scratch clone the
 * base runs in can fail a command for its own reasons (base-runs.mjs), and nothing else would tell that from the
 * change's own red, so it goes to the fix pass as before. `there` on a command that is not the base's says why, and
 * `passes` is true on one whose run there passed. The commands after the first that is the change's are not judged: the red goes to its fix pass.
 */
export async function commandsDetail({ failures, base, branch, same = null }) {
  const at = `${branch}@${String(base.sha).slice(0, 7)}`;
  const jobs = [];
  let ours = false;
  for (const f of failures) {
    const job = { name: f.command, id: null, aggregate: false, base: null, baseUndecided: null, there: null, passes: false };
    jobs.push(job);
    if (ours) continue;
    const head = commandRun(f);
    const there = base.runs.get(f.command) ?? null;
    if (commandInterrupted(head)) job.there = `${commandEnd(head)} on the branch`;
    else if (!there) job.there = `not run on ${at}`;
    else if (there.ok) (job.there = `passes on ${at}`), (job.passes = true);
    else if (commandInterrupted(there)) job.there = `${commandEnd(there)} on ${at}`;
    else if (there.code !== head.code) job.there = `exits ${there.code} on ${at}, ${head.code} on the branch`;
    else if (!same) job.there = `fails on ${at} too, with no same-failure check to say whether the same way`;
    else {
      const match = await baseMatch(commandSide(f.command, head, "on the branch's head"), [{ run: { conclusion: "failure" }, side: commandSide(f.command, there, `on ${at}`) }], same, 1);
      if (match.base) job.base = { sha: base.sha, said: match.said, exact: match.exact, fresh: there.recorded ? "recorded" : "run", code: there.code };
      else {
        job.baseUndecided = undecidedOf(match);
        job.there = `fails on ${at} too: ${match.said}`;
      }
    }
    ours = !job.base && !job.baseUndecided;
  }
  return { branch, sha: base.sha, commands: true, truncated: false, jobs };
}

/**
 * The commands to rerun once on the head before any fix pass (#1221), or null: every failing command of a red of the
 * commands (commandsDetail's `read`, with `flaky`: the commands triage read as a flake or infrastructure at its floor,
 * triage.mjs commandBase) passes on the default branch's head and is in `flaky`, and no such rerun was made on `head`
 * (`rerun`, the heads rerun so far). A rerun that is red again goes to its fix pass as any red.
 */
export function flakyRerun(read, { head, rerun = new Set() } = {}) {
  if (!read?.commands || !head || rerun.has(head) || !read.jobs?.length) return null;
  const flaky = new Set(read.flaky ?? []);
  return read.jobs.every((j) => j.passes && flaky.has(j.name)) ? read.jobs.map((j) => j.name) : null;
}

/** The workflow file a check suite's run came from, at that run's head: "" when GitHub names none (not an Actions suite). */
async function workflowAt(repo, suite, opts, actions) {
  const run = await suiteRun(repo, suite, actions);
  const path = String(run?.path || "").replace(/@.*$/, "");
  if (!path || !/^[0-9a-f]{40,64}$/.test(run?.head_sha || "")) return "";
  return String(await rest(`repos/${repo.full}/contents/${path}?ref=${run.head_sha}`, { ...opts, raw: "Accept: application/vnd.github.raw+json" }));
}

/** The check suites of a red's failing `jobs` (redDetail's) whose workflow file is read to place them: each with a required job and a job not required. */
export const rollupSuites = (jobs) => [...new Set(jobs.filter((j) => j.required && j.suite != null && jobs.some((o) => !o.required && o.suite === j.suite)).map((j) => j.suite))];

/**
 * One check suite's failing jobs (`inSuite`, redDetail's) placed by its workflow file (`text`, triage.mjs workflowJobs):
 * each job's `coe`, whether it may fail without failing the run (null: unknown), and each required job's `gathers`,
 * the jobs it needs (null: unknown). Sets them on the jobs and returns them.
 */
export function placeJobs(inSuite, text) {
  const said = workflowJobs(text, inSuite);
  for (const j of inSuite) {
    j.coe = said.coe.get(j.id) ?? null;
    if (j.required) j.gathers = said.needs.get(j.id) ?? null;
  }
  return inSuite;
}

/**
 * The failing jobs a Block quotes (session.mjs failureLead), in order, each named for what it is. Every red required
 * check comes first, as `<name> (required check)` with its own failure lines; a required roll-up (`aggregate`, rollUp)
 * with none of its own is quoted from a failing job it gathers, `<name> (required check), from <job>`: one whose job may not
 * fail without failing the run first (`coe` false, then unknown, then true). A required check with no failure line
 * anywhere says so. The other failing jobs with failure lines follow, a job no required check counts marked `not
 * required`. What a required check counts, whether it printed its own failure or not: the failing jobs of its own run
 * (`suite`) its job `needs`, directly or not (`gathers`), less those that may fail without failing the run; when its
 * workflow file could not say (or, for a roll-up, names none with a failure line), every failing job of its run may
 * count, and none of them is called not required. `jobs` are redDetail's.
 * None when no failing job printed a failure line: the Block then quotes the output's tail.
 */
export function leadJobs(jobs) {
  // A cancelled job's line is that it was cancelled (triage.mjs jobCancel), before anything its log printed.
  const all = (jobs || []).map((j) => (j.cancel ? { ...j, sig: { ...j.sig, line: j.cancel.text, lines: j.sig?.lines || [] } } : j));
  const lined = (j) => !!(j.sig?.line || j.sig?.lines?.length);
  if (!all.some(lined)) return [];
  const rank = (j) => (j.coe === false ? 0 : j.coe === true ? 2 : 1);
  const out = [];
  const quoted = new Set();
  const counted = new Set();
  // Jobs that may count toward a required roll-up whose gathered jobs are not known (its workflow could not say).
  const maybe = new Set();
  for (const r of all.filter((j) => j.required)) {
    quoted.add(r);
    // The failing jobs a required check counts, in its own run only: the ones it needs when its workflow said so, else
    // every failing job of its run, which may count. A roll-up's known set holding no failing job with a failure line
    // explains nothing: read as unknown.
    const ofRun = all.filter((j) => !j.required && r.suite != null && j.suite === r.suite);
    const named = Array.isArray(r.gathers) ? ofRun.filter((j) => r.gathers.includes(j.name)) : null;
    const known = !!named && (lined(r) || named.some(lined));
    const under = known ? named : ofRun;
    for (const j of under) {
      if (!known) maybe.add(j);
      else if (j.coe !== true) counted.add(j);
    }
    if (lined(r)) {
      out.push({ name: `${r.name} (required check)`, line: r.sig.line, lines: r.sig.lines });
      continue;
    }
    const from = r.aggregate ? under.filter(lined).sort((x, y) => rank(x) - rank(y))[0] : null;
    if (from) quoted.add(from);
    out.push(from ? { name: `${r.name} (required check), from ${from.name}${from.coe === true ? " (continue-on-error)" : ""}`, line: from.sig.line, lines: from.sig.lines } : { name: `${r.name} (required check)`, line: `no failure line found in its log${r.aggregate && under.length ? " or in the jobs it gathers" : ""}`, lines: [] });
  }
  for (const j of all) {
    if (quoted.has(j) || !lined(j)) continue;
    const note = j.required || counted.has(j) || maybe.has(j) ? "" : j.coe === true ? " (not required: continue-on-error)" : " (not required)";
    out.push({ name: `${j.name}${note}`, line: j.sig.line, lines: j.sig.lines });
  }
  return out;
}

/**
 * How many files GitHub's compare API lists at most. Unlike a PR's files they cannot be paged: `page` pages the
 * comparison's commits, and every page past the first lists no file (checked on a 300-plus-file comparison).
 */
const COMPARE_FILES_CAP = 300;

/**
 * The two-dot diff green..sha: Pendulum's mirror first (a diff too large for it throws, so it falls through); GitHub's
 * compare only when sha descends from green (then it is the same), made from the comparison's file list (its diff media
 * type refuses one over 300 files; the list stops there, and the diff then says it is incomplete).
 */
async function diffSince({ repo, green, sha, opts, diffOf }) {
  if (diffOf) {
    try {
      return await diffOf(green, sha);
    } catch {
      // the mirror could not get the old head (a rebase left it unreachable): GitHub's compare below
    }
  }
  const cmp = await rest(`repos/${repo.full}/compare/${green}...${sha}`, opts);
  if (!["ahead", "identical"].includes(cmp?.status)) throw new Error(`the branch was rebased since ${green.slice(0, 7)} (GitHub compares ${cmp?.status ?? "nothing"}), so no diff from it alone can be made`);
  const files = Array.isArray(cmp?.files) ? cmp.files : [];
  return `${filesDiff(files)}${files.length >= COMPARE_FILES_CAP ? `(GitHub lists at most ${COMPARE_FILES_CAP} files of a comparison; files past them are not shown)\n` : ""}`;
}

/**
 * Every failing job is a base failure, and none was left out: the red is handed back as the base's, with no fix pass.
 * A required check that only gathers the others (`aggregate`, rollUp) is never asked whether it matches the base; it
 * is passed over when at least one other job is a steady base match, since it is red only because they are.
 */
export const allOnBase = (detail) => !!detail?.jobs?.length && !detail.truncated && detail.jobs.every((j) => j.base || j.aggregate) && detail.jobs.some((j) => j.base && !j.aggregate);

/**
 * A red that would be all base failures (allOnBase) but for jobs the default branch's same commit both passes and
 * fails (`intermittent`, #1474): those jobs' names, else null. Such a red is a flake's: the PR's failed jobs are rerun
 * once on its head, and one red again goes to its fix pass; it never waits on the default branch.
 */
export function intermittentOnBase(detail) {
  const jobs = detail?.jobs || [];
  const mixed = jobs.filter((j) => j.intermittent && !j.base && !j.aggregate);
  if (!mixed.length || detail.truncated || !jobs.every((j) => j.base || j.aggregate || j.intermittent)) return null;
  return mixed.map((j) => j.name);
}

/**
 * What the default branch shows of an intermittent job (`intermittent`, redDetail's), as a fact for a fix pass and a
 * Block, never an instruction: the commit that fails it the same way and also passes it (or whose red run was made for
 * another ref), and with `rerun` that this head's failed jobs were already rerun once for it.
 */
export function intermittentFact({ job, intermittent: i, rerun = false }) {
  const at = `${i.branch}@${String(i.sha).slice(0, 7)}`;
  const there = i.otherRef ? `${at} fails it the same way (job ${i.failed}) in a run made for another ref, which nothing makes for ${i.branch} again` : `${at} fails it the same way (job ${i.failed}) and also passes it (job ${i.passed}), so it is intermittent there`;
  return `${job}: ${there}${rerun ? "; the failed jobs on this head were already rerun once" : ""}. The evidence does not say this change caused it.`;
}

/**
 * The one-line reason for a red that is all base failures (the base matches named, each with how the same failure was
 * decided: structure, or the same-failure check's verdict, confidence and floor; an aggregate beside them).
 */
export const baseFailureReason = (detail) => {
  const based = detail.jobs.filter((j) => j.base);
  const gathered = detail.jobs.filter((j) => !j.base && j.aggregate);
  // A local command's (commandsDetail): run on that commit by this stage, or read from the machine's record of it.
  const fresh = (j) => ({ probe: ", on its rerun there now", newer: ", on a run there newer than this red", run: ", run there by this stage", recorded: ", as recorded on this machine for that commit" })[j.base.fresh] ?? "";
  const how = (j) => `${j.name}: ${j.base.said}${fresh(j)}`;
  return `base failure: ${based.map((j) => j.name).join(", ")} ${based.length > 1 ? "fail" : "fails"} the same way on ${detail.branch}@${String(based[0].base.sha).slice(0, 7)} (${based.map(how).join(", ")})${gathered.length ? `, and ${gathered.map((j) => j.name).join(", ")} only ${gathered.length > 1 ? "gather" : "gathers"} ${based.length > 1 ? "them" : "it"}` : ""}; not this change`;
};

/**
 * What a red that is all base failures (allOnBase) waits for (#727): the default branch, its sha the base failure was
 * read on, and the jobs that fail there (an aggregate that only gathers them goes with them, so it is not named). For a
 * red of the local validation commands (commandsDetail, #1103) `jobs` are those commands, `codes` each one's exit there
 * and `commands` is true: no check on GitHub says when they pass there, so the wait is for the default branch's head to
 * move from `sha`, and the exits are what a later head's run is compared with (base-wait.mjs baseChecks, #1124).
 */
export const baseWaitOf = (detail) => {
  const based = (detail?.jobs || []).filter((j) => j.base && !j.aggregate);
  if (!based.length) return null;
  const wait = { branch: detail.branch, sha: based[0].base.sha, jobs: [...new Set(based.map((j) => j.name))] };
  return detail.commands ? { ...wait, codes: Object.fromEntries(based.map((j) => [j.name, j.base.code ?? null])), commands: true } : wait;
};

/**
 * A red that would be all base failures (allOnBase) but for jobs whose same-failure judgement got no answer
 * (`baseUndecided`): {cause, why, limited?}, the Block's cause (`outage` when every such judgement met its vendor's
 * outage, else `pendulum`), why, and the stage harness's usage limit that stopped one. Null otherwise, and when a job is
 * the change's (judged not the same failure) or one was left out.
 */
export function undecidedOnBase(detail) {
  const jobs = detail?.jobs || [];
  if (!jobs.length || detail.truncated) return null;
  const open = jobs.filter((j) => !j.base && !j.aggregate);
  if (!open.length || !open.every((j) => j.baseUndecided)) return null;
  const limited = open.find((j) => j.baseUndecided.limited)?.baseUndecided.limited ?? null;
  const cause = !limited && open.every((j) => j.baseUndecided.cause === "outage") ? "outage" : "pendulum";
  const names = open.map((j) => j.name).join(", ");
  return { cause, why: `whether ${detail.branch} fails ${names} the same way could not be judged: the same-failure check got ${open.map((j) => j.baseUndecided.said).join("; ")}`, ...(limited ? { limited } : {}) };
}
