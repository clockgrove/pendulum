// `pendulum status` (#652): the repository's open issues as one read-only triage view. Ordinary issues by owner (no
// assignee: "needs an owner", with the evidence; assigned: who, and the open PRs GitHub links to it), the Objectives by
// state, and each parent's GitHub sub-issues with their progress, the blocked children by number and link with the
// reason Pendulum's own Blocked notice records, and what could not be read as unknown. Reads only, within a call budget
// (report.mjs Budget), through the GitHub client (github.mjs rest and graphql: retries, rate limits, outages). It writes
// nothing, starts nothing and judges no issue ready: admission stays the pendulum-file skill's explicit Start a draft.
// Issue titles and notice text are untrusted: printed as one plain line each, never followed. Owed hand-overs (owed.mjs,
// #1102) are listed too, open and closed issues alike, with where each stands on the default branch's head.

import { Budget, BudgetStop, githubReads, pagedReads } from "./report.mjs";
import { drive } from "./steps.mjs";
import { sameRepo, DONE_WINDOW_HOURS, REVIEW_LABEL, WHOLE_ANSWER, STATE_LABELS, acceptanceEntries, blockCauseOf, blockNextOf, blockReasonOf, dependenciesRefused, evaluateChecks, issueRepo, lastRecord, latestByName, noBlockersCounted, openBlockersOf, rebaseTally, setPendulumApp, setSelf, spendParts } from "./logic.mjs";
import { pendulumOwn } from "./finish-card.mjs";
import { closedIn, compareIn, lineKey, lineStates, linesIn } from "./project.mjs";
import { groupIn } from "./project-group.mjs";
import { DRAFT_LABEL } from "./stop.mjs";
import { BUILT_AHEAD_LABEL } from "./ahead.mjs";
import { activationEvents, resumeCommand } from "./activation.mjs";
import { LOCAL_LABEL, workflowEnv } from "./local.mjs";
import { issueTypesOf, metaOf, metaProblems, unexplained } from "./issue-meta.mjs";
import { WAIT_KINDS, overlapOf } from "./overlap.mjs";
import { baseWaitRead, baseWaitRecord, jobEvidence } from "./base-wait.mjs";
import { BASE_LOOKBACK, branchRun } from "./reds.mjs";
import { sendBacksOf } from "./updates.mjs";
import { checkRunSteps, githubNow, lacksPermission, unseenWhy, labeledAtIn, openIssuesOf, ownHeadPrs, statusChecks } from "./github.mjs";
import { DEFAULTS, settingLayers } from "./inputs.mjs";
import { attentionOf, attentionText, draftedOf, noServeOf } from "./attention.mjs";
import { GO_AFTER, exitsOf, factsOf, leaseOf, reconcile, stageCardOf, stateSettings, unreadBlockersWhy } from "./reconcile.mjs";
import { HANDOVER_LABEL } from "./handover.mjs";
import { heldOf, holdFix } from "./cap-hold.mjs";
import { headSteps, owedSteps, owedText, standingRun } from "./owed.mjs";

/** The view's JSON schema: its name and major version. */
export const STATUS_SCHEMA = "pendulum-status/1";
/** The default ceiling on GitHub API calls (`--max-calls`). */
export const STATUS_MAX_CALLS = 100;
/** Where an ordinary issue goes to become an Objective: an explicit step, never this view's. */
export const ADMISSION = "the pendulum-file skill, Start a draft (plugin/skills/pendulum-file/reference.md#start-a-draft)";
/** Issues per linked-PR query (one GraphQL call each). */
const LINK_BATCH = 50;

const names = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
/** Untrusted text as one plain line: control, bidi-override and zero-width characters and line breaks become spaces, clipped. */
export const plain = (s, max = 200) => {
  const t = String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const httpWhy = (e) => (e?.status ? `HTTP ${e.status}` : plain(e?.message, 80) || "read failed");
/**
 * Whether a failed read is GitHub refusing it for this token (REST 403 or 404, GraphQL NOT_FOUND or FORBIDDEN on every
 * error), which the view shows as unknown. Anything else (an outage, a rate limit, a transport failure, a budget stop)
 * is rethrown, as report.mjs does: the view is never printed as if complete.
 */
const refused = (e) =>
  !(e instanceof BudgetStop) && !e?.rateLimited && !e?.transport && (e?.status === 403 || e?.status === 404 || (e?.status === 0 && Array.isArray(e?.body?.errors) && e.body.errors.length > 0 && e.body.errors.every((x) => x?.type === "NOT_FOUND" || x?.type === "FORBIDDEN")));

/** An open issue's Pendulum state as its label shows it (the projection reconcile.mjs draws; this view decides nothing): Draft, its state label's, or Queued; closed: Done. */
export const objectiveState = (i) => (i.state === "closed" ? "Done" : names(i).includes(DRAFT_LABEL) ? "Draft" : (STATE_LABELS[names(i).find((n) => STATE_LABELS[n])] ?? "Queued"));

/** Whether an issue is an Objective: it carries `objectiveLabel`, or the Draft label. */
const objectiveBy = (objectiveLabel) => (i) => names(i).includes(objectiveLabel) || names(i).includes(DRAFT_LABEL);

/**
 * The view's rows from the open issues (`open`, pull requests left out): the Objectives (`objectiveLabel` or the Draft
 * label) by state and route; each ordinary issue assigned (who) or needing an owner, with that evidence and nothing
 * more (never ready on it), its linked PRs still unknown (null); and each parent with sub-issues, its children not yet
 * read. `ordinary`: the ordinary issues' numbers, in order; `blocked`: the Blocked Objectives' rows, by `repo#number`,
 * whose reason the caller reads.
 */
export function statusRows(open, { repoFull, objectiveLabel = "pendulum:objective" }) {
  const isObjective = objectiveBy(objectiveLabel);
  const rows = { needsOwner: [], assigned: [], objectives: [], parents: [], ordinary: [], blocked: new Map() };
  const row = (i) => ({ number: i.number, title: plain(i.title), url: i.html_url, labels: names(i) });
  for (const i of open) {
    if (isObjective(i)) {
      const o = { ...row(i), state: objectiveState(i), route: names(i).includes(LOCAL_LABEL) ? "local" : "action", blockedReason: null, command: null, now: null, attention: null };
      rows.objectives.push(o);
      if (o.state === "Blocked") rows.blocked.set(`${repoFull}#${i.number}`, { repo: repoFull, number: i.number, rows: [o] });
    } else {
      rows.ordinary.push(i.number);
      const assignees = (i.assignees || []).map((a) => a.login);
      const r = { ...row(i), assignees, linkedPrs: null };
      if (assignees.length) rows.assigned.push(r);
      // No assignee: needs an owner, and nothing more; never ready on that evidence.
      else rows.needsOwner.push({ ...r, evidence: ["no assignee", `no ${objectiveLabel} label`] });
    }
  }
  for (const p of open.filter((i) => i.sub_issues_summary?.total > 0)) {
    const s = p.sub_issues_summary;
    rows.parents.push({ ...row(p), state: isObjective(p) ? objectiveState(p) : null, owner: isObjective(p) ? "pendulum" : (p.assignees || []).map((a) => a.login), total: s.total, completed: s.completed ?? null, children: [], blocked: [], lines: null, unknown: s.total, unknownWhy: "not read (call budget)" });
  }
  return rows;
}

/**
 * The open issues (`open`) whose metadata is not whole (#918): no issue type where the owner has issue types (`types`;
 * null: not read, so only the priority is checked), or not exactly one priority label. Each with what it lacks.
 */
export function metaRows(open, types) {
  const out = [];
  for (const i of open) {
    const lacks = metaProblems(types ? metaOf(i) : { labels: i.labels }, types ?? []);
    if (lacks.length) out.push({ number: i.number, title: plain(i.title), url: i.html_url, lacks });
  }
  return out;
}

/** The open PRs GitHub links to issue `n` (closing references) in a linked-PR query's data `d`, or null when it gave none. */
export function linkedPrsOf(d, n) {
  const nodes = d?.repository?.[`i${n}`]?.closedByPullRequestsReferences?.nodes;
  return Array.isArray(nodes) ? nodes.filter((x) => x?.state === "OPEN").map((x) => ({ number: x.number, url: x.url, draft: !!x.isDraft })) : null;
}

/**
 * The linked set Objective `n` was told about (project-group.mjs): `{members, judge}` when Pendulum's own record on it
 * reads them as one project with no parent, else null. `comments`: its comments as read, or anything else for unread.
 */
export function toldOf(comments, n, own) {
  const g = Array.isArray(comments) ? groupIn(comments, n, own) : null;
  return g?.verdict === "project" ? { members: g.members ?? [], judge: g.judge ?? n } : null;
}

/** That notice in one line, for an Objective that still has no parent. */
export const toldText = (t) => `with ${t.members.map((m) => `#${m}`).join(", ")} it looks like one project with no parent: the draft of one is in Pendulum's comment on #${t.judge}`;

/**
 * What is still missing from a project's whole, in one line (#1738): its parent row `p`'s `lines` (project.mjs
 * lineStates; null when its list was not compared with its goal, or not read), counted by state, and each line with no
 * home named: nothing asks for it, or the sub-issue that did closed without delivering it.
 */
export function projectText(p) {
  if (!p.lines) return `its list: never compared with its goal${p.state === "Blocked" ? ` (the compare did not finish: #${p.number} is Blocked)` : ""}; nothing has checked that its sub-issues cover it`;
  const n = (state) => p.lines.filter((l) => l.state === state).length;
  const none = p.lines.filter((l) => l.state === "none");
  return `its list: ${p.lines.length} line(s): ${n("proved")} delivered, ${n("asked")} with an open sub-issue, ${n("true")} already true (proved at the end), ${none.length} planned nowhere${none.length ? `: ${none.map((l) => `${l.id} (${l.text})`).join("; ")}` : ""}`;
}

/** A parent closed with lines of its list not proved (its row `p`, `lines` as its Done pass reported them), in one line (#1750). */
export const closedText = (p) => `closed with ${p.lines.length} line(s) of its list not proved: ${p.lines.map((l) => (l.text === null ? `${l.id}` : `${l.id} (${l.text})`)).join("; ")}`;

/**
 * A parent's sub-issues as read (`kids`) into its row `p`: each child with its kind and Pendulum state, the Blocked ones
 * also in `p.blocked` and in `blocked` (by `repo#number`, whose reason the caller reads); and what GitHub's summary
 * counts that the list did not give (another repository's issue this token cannot read, say) as unknown.
 */
export function subIssueChildren(p, kids, { repoFull, objectiveLabel = "pendulum:objective", blocked = new Map() }) {
  const isObjective = objectiveBy(objectiveLabel);
  for (const k of kids) {
    const full = issueRepo(k);
    const kidRepo = !full || sameRepo(full, repoFull) ? repoFull : full;
    const objective = isObjective(k);
    const c = { number: k.number, repo: kidRepo, title: plain(k.title), url: k.html_url, state: k.state, kind: objective ? "objective" : "ordinary", pendulumState: objective ? objectiveState(k) : null, assignees: (k.assignees || []).map((a) => a.login), blockedReason: null, command: null };
    p.children.push(c);
    if (c.pendulumState === "Blocked") {
      p.blocked.push(c);
      const key = `${kidRepo}#${k.number}`;
      if (!blocked.has(key)) blocked.set(key, { repo: kidRepo, number: k.number, rows: [] });
      blocked.get(key).rows.push(c);
    }
  }
  p.unknown = Math.max(0, p.total - p.children.length);
  p.unknownWhy = p.unknown ? "counted by GitHub, not readable with this token" : null;
  return p;
}

/**
 * Blocked Objective `number`'s reason from its `comments`: the newest Blocked notice of Pendulum's own (`own`), never
 * anyone else's paste, as {stage, cause, text, next, url, at}, from its record (logic.mjs blockMarker, blockReasonOf,
 * blockNextOf). Null
 * when there is no notice.
 */
export function blockedReasonOf(comments, number, own) {
  // Newest by its last write: a Block repeating one condition updates its earlier notice (session.mjs applyExit `key`).
  const when = (c) => Date.parse(c.updated_at ?? c.created_at) || 0;
  const notice = comments.filter((c) => own(c) && String(c.body || "").startsWith(`<!-- pendulum:${number}:blocked:`)).reduce((a, c) => (a && when(a) > when(c) ? a : c), null);
  if (!notice) return null;
  const r = blockReasonOf(notice.body);
  return { stage: r?.stage ? plain(r.stage, 40) : null, cause: blockCauseOf(notice.body), text: r?.reason ? plain(r.reason, 300) : null, next: blockNextOf(notice.body), url: notice.html_url ?? null, at: notice.updated_at ?? notice.created_at ?? null };
}

/**
 * The command that moves Blocked Objective `number` of `repo` on, from its reason (blockedReasonOf): its resume
 * (activation.mjs resumeCommand); for a Block only a restart gets past (`replan`), `pendulum restart --check`, which
 * names what the restart would discard and writes nothing (the restart itself only on a yes); none when its notice says
 * neither gets past it (`none`). A reason not read still gives the resume: it reads the notice itself and refuses then.
 */
export const blockedCommand = (reason, number, repo) => (reason?.next === "none" ? null : reason?.next === "replan" ? `pendulum restart ${number} --repo ${repo} --check` : resumeCommand(number, repo));

/** The newest of `comments` that is Pendulum's own (`own`) and whose body starts with `prefix`. */
const newestOwn = (comments, own, test) => (comments || []).filter((c) => own(c) && test(String(c.body || ""))).sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0)).at(-1) ?? null;

/** The stage kinds a progress comment's `stage` record names (progress-card.mjs stageRecord). */
const STAGE_KINDS = new Set(["work", "rebase", "review", "merge"]);

/**
 * Objective `number`'s stage as its newest progress comment of Pendulum's own (`own`) records it: {stage, kind (the
 * running stage's kind as its headline names it: work, rebase, review or merge, from its record: progress-card.mjs
 * stageRecord; null when ended or unrecorded), rebase (for a running rebase: `{number}`, which send-back rebase of the
 * Objective it is, from the ended ones' rebase lines before it: logic.mjs rebaseTally), ended (the final spend line's
 * exit; null while it runs), step (the Now row's words, from its record: progress-card.mjs nowRecord; null between
 * steps), since (the step's start, ISO; null when unrecorded), asOf (the comment's last write), url}; null when there is
 * none.
 */
export function progressNowOf(comments, number, own) {
  const marker = new RegExp(`^<!-- pendulum:${number}:progress:(work|review):[^\\n]* -->`);
  const c = newestOwn(comments, own, (b) => marker.test(b));
  if (!c) return null;
  const parts = spendParts(c.body);
  const now = lastRecord(c.body, "now");
  const ended = parts && !parts.running ? (parts.exit ?? null) : null;
  const recorded = lastRecord(c.body, "stage")?.kind;
  const kind = !ended && STAGE_KINDS.has(recorded) ? recorded : null;
  const rebase = kind === "rebase" ? { number: rebaseTally((comments || []).filter((x) => x !== c), number, own).count + 1 } : null;
  return { stage: marker.exec(c.body)[1], kind, rebase, ended, step: typeof now?.step === "string" ? plain(now.step, 300) : null, since: typeof now?.since === "string" ? now.since : null, asOf: c.updated_at ?? c.created_at ?? null, url: c.html_url ?? null };
}

/**
 * The pause Objective `number` stands in: its newest exit record, `paused`, while its newest progress comment of
 * Pendulum's own (`own`) ended so and no stage has posted since: nowOf's `paused`, its reason as recorded (for memory,
 * the measure); null for none.
 */
export function pausedNowOf(comments, number, own) {
  const p = progressNowOf(comments, number, own);
  const last = p?.ended === "paused" ? exitsOf(comments, number, { writersKnown: false }).records?.at(-1) : null;
  return last?.kind === "paused" && last.reason ? { kind: "paused", stage: last.stage, event: last.event ?? null, why: last.reason, since: last.at, url: p.url } : null;
}

/**
 * The newest send-back's count on a PR, from its notice of Pendulum's own (`own`) among the PR's `comments`
 * (session.mjs rebaseNotice's `sendback` record, updates.mjs sendBacksOf): `{n, limit}`, the n-th send-back of the `rebase_limit` window; null
 * when none records it, or it counts toward none.
 */
export function sendBackOf(comments, number, own) {
  const r = sendBacksOf(comments, number, own).at(-1);
  return r && !r.overtaken ? { n: r.n, limit: r.limit } : null;
}

/** The label of the Question state (logic.mjs STATE_LABELS); its last `labeled` event dates the current Question. */
const QUESTION_LABEL = Object.keys(STATE_LABELS).find((l) => STATE_LABELS[l] === "Question");
/** A Question notice's record (session.mjs questionComments): `{stage, text}`, the stage that asked and the question's short form. */
const questionRecord = (body) => lastRecord(body, "question");

/**
 * Objective `number`'s current Question from Pendulum's own notices (`own`) posted or edited since `since` (the issue's
 * last pendulum:question label, as answer-check.mjs questionAsked reads it), so an earlier Question's notice never
 * stands in: {stage, text, form (where it is answered: `issue` or `pr`, the newest notice's marker), url}; null when
 * there is none (a Question its PR asks often has none).
 */
export function questionOf(comments, number, own, since) {
  const at = Date.parse(since);
  if (!Number.isFinite(at)) return null;
  const marker = new RegExp(`^<!-- pendulum:${number}:question:[^\\n]*:(issue|pr) -->`);
  const current = (comments || []).filter((c) => Math.max(Date.parse(c.created_at) || 0, Date.parse(c.updated_at) || 0) >= at);
  const latest = newestOwn(current, own, (b) => marker.test(b));
  if (!latest) return null;
  const asked = newestOwn(current, own, (b) => marker.test(b) && !!questionRecord(b));
  const q = asked ? questionRecord(asked.body) : null;
  const str = (x, max) => (typeof x === "string" && x ? plain(x, max) : null);
  return { stage: str(q?.stage, 40), text: str(q?.text, 300), form: marker.exec(latest.body)[1], ...(asked === latest && q?.whole === true ? { whole: true } : {}), url: (asked ?? latest).html_url ?? null };
}

/** The required check names of a branch's active rules (`rules/branches/{branch}`) and, with none there, its protection. */
export const requiredOf = (rules, branch) => {
  const fromRules = (rules || []).filter((r) => r?.type === "required_status_checks").flatMap((r) => (r.parameters?.required_status_checks || []).map((c) => c.context));
  const rsc = branch?.protection?.required_status_checks;
  const names = fromRules.length ? fromRules : [...(rsc?.checks || []).map((c) => c.context), ...(rsc?.contexts || [])];
  return [...new Set(names.filter(Boolean))];
};

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d+Z$/, "Z") : null);
const oldest = (times) => iso(Math.min(...times.map((t) => Date.parse(t)).filter(Number.isFinite)));
/** A fact that could not be read: `{unknown: why}`. */
const unread = (x) => (x && typeof x === "object" && "unknown" in x ? x.unknown : null);
const unknownNow = (why) => ({ kind: "unknown", why });

/**
 * What an Objective is on now (#925), from structure only (labels, Pendulum's own records, GitHub's fields), never from
 * prose or a clock: times are reported, never compared. `f`: {state, number, progress (progressNowOf), question
 * (questionOf), wait (overlap.mjs overlapOf), pr ({number, url, sha, base}), required (check names), checks (check runs
 * and statuses on the head), lacks (the permissions the token was refused for: github.mjs tokenLacks), runs (workflow runs on the head), pushedAt (the head's push, ISO), blockers (the open
 * issues that block it, each `#n`, or `owner/name#n` in another repository: logic.mjs blockerName), running (the
 * repository's Running Objectives), max (max_concurrent), held (its newest spend-cap hold note, cap-hold.mjs heldOf)};
 * a fact that could not be read is `{unknown: why}`, and a
 * decision that needs it is unknown too, never a guess. Returns one of:
 * - `running`: {stage, kind, rebase, step, since, asOf, url, ended} (ended: the stage's exit, no stage has posted since;
 *   kind and rebase: progressNowOf's, a rebase's `sendBack` the PR's newest send-back count, sendBackOf: `f.sendBack`);
 * - `waiting-on`: {issue, issues, why, since, url, wait, on}: a sibling's PR ahead in the merge order that Pendulum's
 *   overlap note records (`wait` its kind: rebasewait, queuewait, mergewait or turnwait, overlap.mjs WAIT_KINDS; `on` the sibling's
 *   PR), an open dependency (blocked by), or the blocker an Objective is built ahead on (`builtAhead`, ahead.mjs); each
 *   issue named as blockers are;
 * - `base-waiting`: {jobs, branch, sha, commands, pr, url, stuck, passes, command}: its review waits on a red read as the
 *   default branch's (`f.baseWait`: {wait, read}, the PR's base-wait record, base-wait.mjs baseWaitRecord, and for a
 *   wait for jobs what the default branch's checks say of it, baseWaitRead). `stuck`: why the wait has no way out by
 *   waiting (a job intermittent there, or a red run nothing makes for the default branch again, #1474), else null;
 *   `passes` when the jobs pass there again; `headRed` the jobs red on the default branch's newest commit in its own
 *   run, which nothing runs there again until a new commit, a schedule or a rerun; `command` the resume that takes the Objective up without the wait;
 * - `check-waiting`: {check, sha, since, reported, pr}: a required check pending (since its oldest pending run's start),
 *   or not reported yet while a workflow run on the head goes on (since that run's creation);
 * - `check-no-run`: {check, checks, sha, pushedAt, pr}: a required check with no check run or status on the head, and no
 *   workflow run going there;
 * - `paused`: {stage, event (a reconcile.mjs exit record's), why, since, url} (pausedNowOf);
 * - `checks-done`: {sha, failed, pr}: every required check reported on the head;
 * - `blocked`, `question` ({stage, text, form, url}), `draft`;
 * - `queued`: {holds ("daily_usd", "max_concurrent" or null), running, max}, and with daily_usd `held` ({since, until,
 *   spend, limit, fix, url}: the dispatcher's note, there only while it holds; its `until` is reported, never compared with a clock);
 * - `unknown`: {why}.
 */
export function nowOf(f) {
  if (f.state === "Draft") return { kind: "draft" };
  if (f.paused) return f.paused;
  if (f.state === "Blocked") return { kind: "blocked" };
  if (f.state === "Question") {
    if (unread(f.question)) return unknownNow(`the Question notice: ${unread(f.question)}`);
    return f.question ? { kind: "question", ...f.question } : unknownNow("no Question notice of Pendulum's own on the issue since its label (a Question its PR asks is in the PR's body)");
  }
  if (f.state === "Running") {
    const p = f.progress;
    if (unread(p)) return unknownNow(`the progress comment: ${unread(p)}`);
    if (!p) return unknownNow("no progress comment of Pendulum's own on the issue");
    const rebase = p.rebase ? { ...p.rebase, sendBack: unread(f.sendBack) ? null : (f.sendBack ?? null) } : null;
    return { kind: "running", stage: p.stage, stageKind: p.kind ?? null, rebase, step: p.ended ? null : p.step, since: p.ended ? null : p.since, asOf: p.asOf, url: p.url, ended: p.ended };
  }
  if (f.state === "In review") return reviewNow(f);
  return queuedNow(f);
}

/** Whether the overlap note `w` (overlapOf) says the Objective waits in the merge order (overlap.mjs WAIT_KINDS). */
const orderWait = (w) => WAIT_KINDS.includes(w?.kind) && !!w.on;
const sibling = (w) => `#${w.on}${w.pr ? ` (PR #${w.pr})` : ""}`;
/** What each merge-order wait holds, in words (Pendulum's overlap note records it). */
const ORDER_WHY = {
  rebasewait: (w) => `its rebase waits for ${sibling(w)}, ahead of it in the merge order, which its change conflicts with (Pendulum's overlap note)`,
  queuewait: (w) => `its rebase waits for ${sibling(w)}, which is merging and which its change conflicts with (Pendulum's overlap note)`,
  mergewait: (w) => `its merge waits for ${sibling(w)}, ahead of it in the merge order, which its change conflicts with (Pendulum's overlap note)`,
  turnwait: (w) => `it waits its turn behind ${sibling(w)}: the default branch requires up-to-date branches and has no merge queue (Pendulum's overlap note)`,
};

function reviewNow(f) {
  if (f.blockers?.unseen) return { kind: "waiting-on", issue: null, issues: [], unseen: f.blockers.unseen, why: unreadBlockersWhy(f.blockers.unseen), since: null, url: f.pr?.url ?? null };
  if (unread(f.blockers)) return unknownNow(`its dependencies: ${unread(f.blockers)}`);
  if (f.builtAhead && f.blockers?.length) return { kind: "waiting-on", issue: f.blockers[0], issues: f.blockers, why: "it is built ahead on that issue's pull request; its own draft PR waits for it to close", since: null, url: f.pr?.url ?? null };
  if (unread(f.wait)) return unknownNow(`Pendulum's overlap note: ${unread(f.wait)}`);
  const w = f.wait;
  if (orderWait(w)) return { kind: "waiting-on", issue: `#${w.on}`, issues: [`#${w.on}`], why: ORDER_WHY[w.kind](w), since: iso(w.since), url: w.url ?? null, wait: w.kind, on: w.pr ?? null };
  for (const [k, what] of [["pr", "its PR"], ["required", "the required checks"]]) if (unread(f[k])) return unknownNow(`${what}: ${unread(f[k])}`);
  if (!f.pr) return unknownNow(`no open PR from pendulum/${f.number}`);
  const pr = f.pr.number;
  const sha = f.pr.sha;
  if (unread(f.baseWait)) return unknownNow(`PR #${pr}'s base-wait record: ${unread(f.baseWait)}`);
  if (f.baseWait) {
    const { wait, read } = f.baseWait;
    return { kind: "base-waiting", jobs: wait.jobs, branch: wait.branch, sha: wait.sha, commands: wait.commands, pr, url: f.pr.url, stuck: read?.resume === "reread" ? read.why : null, passes: read?.resume === "green", headRed: read?.headRed ?? [], command: resumeCommand(f.number, f.repo) };
  }
  if (unread(f.checks)) return unknownNow(`the checks on ${sha.slice(0, 7)}: ${unread(f.checks)}`);
  const st = evaluateChecks(f.required, f.checks);
  if (st.missing.length) {
    if (unread(f.runs)) return unknownNow(`the workflow runs on ${sha.slice(0, 7)}: ${unread(f.runs)}`);
    const going = f.runs.filter((r) => r.status !== "completed");
    if (going.length) return { kind: "check-waiting", check: st.missing[0], sha, since: oldest(going.map((r) => r.created_at)), reported: false, pr };
    // No run the token can see, which is not no run (github.mjs unseenWhy).
    if (f.lacks?.checks || f.lacks?.statuses) return unknownNow(`the token sees no run of required check ${st.missing.join(", ")} on ${sha.slice(0, 7)}; if no workflow makes it: ${unseenWhy(f.lacks)}`);
    return { kind: "check-no-run", check: st.missing[0], checks: st.missing, sha, pushedAt: unread(f.pushedAt) ? null : (f.pushedAt ?? null), pr };
  }
  if (st.pending.length) {
    const latest = latestByName(f.checks);
    const pending = st.pending.map((name) => latest.get(name)).sort((a, b) => (Date.parse(a.started_at) || Infinity) - (Date.parse(b.started_at) || Infinity));
    return { kind: "check-waiting", check: pending[0].name, sha, since: iso(Date.parse(pending[0].started_at)), reported: true, pr };
  }
  return { kind: "checks-done", sha, failed: st.failed.map((x) => x.name), pr };
}

function queuedNow(f) {
  if (unread(f.blockers)) return unknownNow(`its dependencies: ${unread(f.blockers)}`);
  if (f.blockers?.length) return { kind: "waiting-on", issue: f.blockers[0], issues: f.blockers, why: "a dependency (blocked by) is open", since: null, url: null };
  const h = f.held && !unread(f.held) ? f.held : null;
  const held = h ? { holds: h.cap, held: { since: h.since, until: h.until, spend: h.spend, limit: h.limit, fix: holdFix(h.cap, h.until), url: h.url } } : null;
  if (unread(f.max)) return { kind: "queued", holds: null, running: f.running, max: null, maxWhy: unread(f.max), ...held };
  return { kind: "queued", holds: f.running >= f.max ? "max_concurrent" : null, running: f.running, max: f.max, ...held };
}

/**
 * Read the view of `repo` ({owner, name, full}) within `maxCalls` GitHub calls: `token`, `appId` (Pendulum's App, whose
 * notices count as Pendulum's own beside the token's login), `objectiveLabel`, `maxParts` and `settings` (auto_merge and the
 * claim pause, reconcile.mjs stateSettings) as the repository sets them (local.mjs repoSettings, #1312), and `here`, the
 * serve of the repository on this machine and its clone (`{serve, checkout}`: attention.mjs noServeOf; null: not
 * looked for). A call budget stop keeps what was read
 * and leaves the rest unknown (`stoppedAt`). Every request is a GET or a GraphQL query: statusReads' steps, made on
 * GitHub (report.mjs githubReads).
 */
export function readStatus(repo, { token, ...o } = {}) {
  const github = githubReads(repo, { token });
  // The owed hand-overs' standing check runs here, on blobs read from GitHub (owed.mjs standingRun): no request.
  return drive(statusReads(repo, o), (step) => (step.read === "standing" ? standingRun(step) : github(step)));
}

/**
 * readStatus's reads as steps (steps.mjs): each yields the read it needs next (`read`: user, issues, linked, sub-issues,
 * comments; with its `path`, or a linked-PR query's `query` and `variables`; `standing`, the owed hand-overs' check, no
 * request). Returns readStatus's view.
 */
export function* statusReads(repo, { appId = null, objectiveLabel = "pendulum:objective", maxParts = Number(DEFAULTS.max_parts), settings = {}, here = null, maxCalls = STATUS_MAX_CALLS, now = Date.now(), log = () => {} } = {}) {
  // Pendulum's App, whose records (the lease, the exit records) count as Pendulum's beside the token's own login.
  if (appId) setPendulumApp(Number(appId));
  const budget = new Budget(maxCalls, log, "pendulum status");
  const view = { schema: STATUS_SCHEMA, repo: repo.full, needsOwner: [], assigned: [], objectives: [], parents: [], closedParents: [], incomplete: [], unexplained: [], handovers: [], handoversRead: false, admission: ADMISSION, unknown: [], issuesRead: false, stoppedAt: null, calls: 0 };
  let blocked;
  try {
    // Pendulum's own login, so its Blocked notices are told from a paste; a failed read leaves only the App's.
    budget.take("user");
    try {
      const u = yield { read: "user", path: "user" };
      if (u?.login) setSelf(u.type === "Bot" && !u.login.endsWith("[bot]") ? `${u.login}[bot]` : u.login);
    } catch (e) {
      if (!refused(e)) throw e;
      view.unknown.push(`the token's own login (${httpWhy(e)}): only notices through Pendulum's App count as Pendulum's`);
    }
    // The owner's issue types, so an issue without one is named: none for a user account (404).
    budget.take("issue types");
    let types = null;
    try {
      types = issueTypesOf(yield { read: "issue-types", path: `orgs/${repo.owner}/issue-types` });
    } catch (e) {
      if (e?.status === 404) types = [];
      else if (!refused(e)) throw e;
      else view.unknown.push(`the owner's issue types (${httpWhy(e)}): only the priority label is checked`);
    }
    // The open issues: a stop partway keeps the pages read (`into`), and the view says the list is incomplete.
    const listed = [];
    let stop = null;
    try {
      yield* pagedReads(`repos/${repo.full}/issues?state=open`, budget, "issues", { into: listed, read: { read: "issues" } });
    } catch (e) {
      if (!(e instanceof BudgetStop)) throw e;
      stop = e;
    }
    view.issuesRead = !stop;
    const open = openIssuesOf(listed);
    const rows = statusRows(open, { repoFull: repo.full, objectiveLabel });
    for (const k of ["needsOwner", "assigned", "objectives"]) view[k].push(...rows[k]);
    view.incomplete.push(...metaRows(open, types));
    view.unexplained.push(...unexplained(open).map((i) => ({ number: i.number, title: plain(i.title), url: i.html_url })));
    blocked = rows.blocked;
    const prs = new Map(rows.ordinary.map((n) => [n, null]));
    if (open.some((i) => !i.sub_issues_summary)) view.unknown.push("sub-issues of the issues GitHub gave no sub-issue summary for");
    view.parents.push(...rows.parents);
    if (stop) throw stop;
    // The open PRs GitHub links to each ordinary issue (closing references), one GraphQL query per LINK_BATCH issues.
    const numbers = [...prs.keys()];
    for (let at = 0; at < numbers.length; at += LINK_BATCH) {
      const batch = numbers.slice(at, at + LINK_BATCH);
      budget.take("linked prs");
      let d = null;
      try {
        const fields = batch.map((n) => `i${n}: issue(number: ${n}) { closedByPullRequestsReferences(first: 10, includeClosedPrs: false) { nodes { number url isDraft state } } }`).join(" ");
        d = yield { read: "linked", batch, query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`, variables: { owner: repo.owner, name: repo.name } };
      } catch (e) {
        if (!refused(e)) throw e;
        // A refusal of some issues keeps the data GitHub gave for the rest; those it refused stay unknown.
        d = e.body?.data ?? null;
        view.unknown.push(`some linked PRs of ${batch.map((n) => `#${n}`).join(", ")} (${httpWhy(e)})`);
      }
      for (const n of batch) {
        const linked = linkedPrsOf(d, n);
        if (linked) prs.set(n, linked);
      }
      // Set per batch, so a stop at the next batch keeps this one's.
      for (const r of [...view.assigned, ...view.needsOwner]) if (batch.includes(r.number)) r.linkedPrs = prs.get(r.number);
    }
    for (const p of view.parents) {
      let kids;
      try {
        kids = yield* pagedReads(`repos/${repo.full}/issues/${p.number}/sub_issues`, budget, "sub-issues", { read: { read: "sub-issues", issue: p.number } });
      } catch (e) {
        if (!refused(e)) throw e;
        p.unknownWhy = `unreadable (${httpWhy(e)})`;
        continue;
      }
      subIssueChildren(p, kids, { repoFull: repo.full, objectiveLabel, blocked });
    }
    // An issue's comments, read once for its Blocked reason and its now line; a refused read is `{unknown: why}`.
    const comments = new Map();
    const commentsOf = function* (r, n) {
      const key = `${r}#${n}`;
      if (!comments.has(key)) {
        try {
          comments.set(key, yield* pagedReads(`repos/${r}/issues/${n}/comments`, budget, "comments", { read: { read: "comments", repo: r, issue: n } }));
        } catch (e) {
          if (!refused(e)) throw e;
          comments.set(key, { unknown: `comments unreadable (${httpWhy(e)})` });
        }
      }
      return comments.get(key);
    };
    // Each Blocked Objective's reason: the newest Blocked notice of Pendulum's own, never anyone else's.
    const own = pendulumOwn(appId);
    for (const b of blocked.values()) {
      const cs = yield* commentsOf(b.repo, b.number);
      const reason = Array.isArray(cs) ? blockedReasonOf(cs, b.number, own) : null;
      for (const r of b.rows) {
        r.blockedReason = reason ?? { unknown: Array.isArray(cs) ? "no Blocked notice of Pendulum's own" : cs.unknown };
        r.command = blockedCommand(reason, b.number, b.repo);
      }
    }
    // A project's parent (an Objective with sub-issues, project.mjs): each line of its list with its state, computed
    // from its compare record and the lines its closed sub-issues' reviews judged. `lines` null: not compared yet.
    for (const p of view.parents.filter((x) => x.owner === "pendulum")) {
      const cs = yield* commentsOf(repo.full, p.number);
      const record = Array.isArray(cs) ? compareIn(cs, p.number, own) : null;
      if (!record) continue;
      const homes = new Set(Object.values(record.homes ?? {}));
      const children = [];
      for (const c of p.children.filter((k) => sameRepo(k.repo, repo.full))) {
        const judged = c.state === "closed" && homes.has(c.number) ? yield* commentsOf(repo.full, c.number) : null;
        children.push({ number: c.number, open: c.state === "open", lines: Array.isArray(judged) ? linesIn(judged, c.number, own) : null });
      }
      p.lines = lineStates({ entries: acceptanceEntries(open.find((i) => i.number === p.number)?.body), record, children }).map((l) => ({ ...l, text: plain(l.text) }));
    }
    // Each Objective's now line (nowOf) and stall (attentionRead): the facts its state needs, each read once, GETs only.
    yield* nowReads(repo, view.objectives, open, { budget, own, commentsOf, objectiveLabel, maxParts, settings, here });
    yield* owedReads(repo, view, { budget, own, commentsOf });
    yield* closedParentReads(repo, view, { budget, own, commentsOf, objectiveLabel, now });
  } catch (e) {
    if (!(e instanceof BudgetStop)) throw e;
    view.stoppedAt = e.message;
  }
  for (const r of [...view.objectives, ...view.parents.flatMap((p) => p.blocked)]) {
    if ((r.state !== "Blocked" && r.pendulumState !== "Blocked") || r.blockedReason) continue;
    r.blockedReason = { unknown: "not read (call budget)" };
    r.command = blockedCommand(null, r.number, r.repo ?? repo.full);
  }
  for (const o of view.objectives) o.now ??= o.state === "Draft" || o.state === "Blocked" ? nowOf({ state: o.state }) : unknownNow("not read (call budget)");
  // A full first page with no Link header: whether more pages follow cannot be told.
  for (const [path, { what }] of budget.unlinked) view.unknown.push(`${what} past the first page of ${path.replace(/^repos\/[^/]+\/[^/]+\//, "")}: GitHub gave a full page and no Link header`);
  view.calls = budget.made;
  return view;
}

/**
 * The owed hand-overs (owed.mjs owedSteps): the issues carrying the hand-over label, open or closed, each read for its
 * hand-over comment, its PRs and where the hand-over stands on the default branch's head (one GraphQL query for the
 * head, one per hand-over for its blobs). Fills `view.handovers`, oldest issue first; `handoversRead` once all are.
 */
function* owedReads(repo, view, { budget, own, commentsOf }) {
  const labelled = yield* pagedReads(`repos/${repo.full}/issues?labels=${encodeURIComponent(HANDOVER_LABEL)}&state=all`, budget, "hand-over issues", { read: { read: "issues", label: HANDOVER_LABEL } });
  const issues = labelled.filter((i) => !i.pull_request).sort((a, b) => a.number - b.number);
  if (!issues.length) return void (view.handoversRead = true);
  const graphql = function* (query, variables) {
    budget.take("graphql");
    try {
      return yield { read: "graphql", query, variables };
    } catch (e) {
      if (!refused(e)) throw e;
      return { unknown: `GitHub refused the read (${httpWhy(e)})` };
    }
  };
  const ask = {
    head: () => graphql("query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name target { oid } } } }", { owner: repo.owner, name: repo.name }),
    comments: (n) => commentsOf(repo.full, n),
    // The branch's PRs from this repository itself (github.mjs ownHeadPrs); a refused read stays as getPages gives it.
    *pulls(head) {
      const prs = yield* getPages(budget, "pulls", `repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:${head}`)}`, { head });
      return Array.isArray(prs) ? ownHeadPrs(prs) : prs;
    },
    graphql,
    *standing(args) {
      return yield { read: "standing", ...args };
    },
  };
  const head = yield* headSteps(ask);
  for (const issue of issues) {
    const o = yield* owedSteps(repo, issue, { own, head, ask });
    if (o) view.handovers.push(o);
  }
  view.handoversRead = true;
}

/**
 * The parents closed with open lines (#1750): the Objectives with sub-issues closed inside the Done pass's own window
 * (logic.mjs DONE_WINDOW_HOURS, as the dispatcher lists them), each read for the comment its Done pass left
 * of this close (project.mjs closedIn: one reopened and closed again since says nothing). Fills `view.closedParents`,
 * `{number, title, url, lines}`, each line `{id, key, state, issue, text}` (`text` null for a line reworded since); a
 * closed Objective that is no parent is not read.
 */
function* closedParentReads(repo, view, { budget, own, commentsOf, objectiveLabel, now }) {
  const since = new Date(now - DONE_WINDOW_HOURS * 3600_000).toISOString();
  const listed = yield* pagedReads(`repos/${repo.full}/issues?state=closed&labels=${encodeURIComponent(objectiveLabel)}&since=${encodeURIComponent(since)}`, budget, "closed Objectives", { read: { read: "closed", label: objectiveLabel } });
  for (const p of listed.filter((i) => !i.pull_request && i.state === "closed" && i.sub_issues_summary?.total > 0)) {
    const cs = yield* commentsOf(repo.full, p.number);
    const lines = Array.isArray(cs) ? closedIn(cs, p.number, own, p.closed_at) : null;
    // The record names a line by its key: its text is the list's own, as the closed issue has it now.
    const text = new Map(acceptanceEntries(p.body).map((e) => [lineKey(e.text), e.text]));
    if (lines?.length) view.closedParents.push({ number: p.number, title: plain(p.title), url: p.html_url, lines: lines.map((l) => ({ ...l, text: text.has(l.key) ? plain(text.get(l.key)) : null })) });
  }
}

/**
 * A single GET of `path` as a step (`read` names it), counted; GitHub's refusal (403, 404) is `{unknown: why}`, or
 * `on404`'s answer, or `onRefused`'s when it gives one (it is handed the error).
 */
function* getOne(budget, read, path, { on404, onRefused } = {}) {
  budget.take(read);
  try {
    return yield { read, path };
  } catch (e) {
    const own = onRefused?.(e);
    if (own !== undefined) return own;
    if (on404 && e?.status === 404 && !e.rateLimited) return on404();
    if (!refused(e)) throw e;
    return { unknown: `${read} unreadable (${httpWhy(e)})` };
  }
}
/** A paged GET (pagedReads) as getOne. */
function* getPages(budget, read, path, extra = {}) {
  try {
    return yield* pagedReads(path, budget, read, { read: { read, ...extra } });
  } catch (e) {
    if (!refused(e)) throw e;
    return { unknown: `${read} unreadable (${httpWhy(e)})` };
  }
}

/** A commit's check runs (github.mjs checkRunSteps, `lacks` the view's own) as getPages. */
function* getChecks(budget, read, repo, sha, { lacks, all = false }) {
  try {
    return yield* checkRunSteps(repo, sha, { list: (path) => pagedReads(path, budget, read, { read: { read } }), lacks, all });
  } catch (e) {
    if (!refused(e)) throw e;
    return { unknown: `${read} unreadable (${httpWhy(e)})` };
  }
}

/**
 * What the default branch's checks say of a base wait for jobs (`wait`, base-wait.mjs baseWaitRecord), read as the
 * dispatcher's tick reads it (baseWaitState): the branch's newest commits, each recorded job's newest evidence there
 * (jobEvidence) and, for a red one, the workflow run its check suite came from (reds.mjs branchRun). baseWaitRead's
 * answer; null when a read was refused (the wait is still named, with nothing said of its way out).
 */
function* baseWaitReads(repo, wait, budget, lacks) {
  const listed = yield* getOne(budget, "base-commits", `repos/${repo.full}/commits?sha=${encodeURIComponent(wait.branch)}&per_page=${BASE_LOOKBACK}`);
  const commits = Array.isArray(listed) ? listed.map((c) => c.sha) : [];
  if (!commits.length) return null;
  const runsOn = new Map();
  const seen = [];
  for (const job of wait.jobs) {
    let e = jobEvidence(job, commits, runsOn);
    for (; e.need; e = jobEvidence(job, commits, runsOn)) {
      const runs = yield* getChecks(budget, "base-check-runs", repo, e.need, { lacks, all: true });
      if (!Array.isArray(runs)) return null;
      runsOn.set(e.need, runs);
    }
    const suite = e.sha && !e.passed && !e.intermittent ? (e.run.check_suite?.id ?? null) : null;
    const made = suite === null ? null : yield* getOne(budget, "base-suite-run", `repos/${repo.full}/actions/runs?check_suite_id=${suite}&per_page=1`);
    seen.push({ job, ...e, own: branchRun(made?.workflow_runs?.[0] ?? null, wait.branch, repo) });
  }
  return baseWaitRead(wait, seen, { tip: commits[0], lookback: commits.length });
}

/**
 * The facts each Objective's now line needs (nowOf), read in the order its state decides on them, and nothing it does
 * not: Pendulum's own comments for a Running, Question or In-review one; for any but a Queued or Waiting one, its open PR (from
 * `pendulum/<n>`: its opening time is the row's `openPr`); for a running rebase, that PR's comments (its send-back
 * count, sendBackOf); for an In-review one with no sibling wait whose PR's review label is off, that PR's comments (its
 * base-wait record) and, for a wait for jobs, the default branch's checks (baseWaitReads); for an In-review one with
 * neither wait, its base's required checks (once per base), the check runs and statuses on its
 * head, then only when a required check has none, the head's workflow runs and, with none going, the head's push (the
 * branch's activity); for a Queued or Waiting one, its open dependencies, then with none its comments (a spend cap's hold note,
 * cap-hold.mjs) and the repository's max_concurrent (once: the default branch's workflow, under the repository
 * variable). Sets each row's `now`, and its `attention`: a stall (attentionRead), else for a local Objective that
 * `here` has no serve for, that (attention.mjs noServeOf), under no lease its comments show.
 */
function* nowReads(repo, objectives, open, { budget, own, commentsOf, objectiveLabel, maxParts, settings, here }) {
  const byNumber = new Map(open.map((i) => [i.number, i]));
  const running = objectives.filter((o) => o.state === "Running").length;
  const required = new Map();
  // What GitHub refused the token for lack of a permission (github.mjs checkRunSteps).
  const lacks = { checks: false, statuses: false };
  let max;
  for (const o of objectives) {
    const n = o.number;
    const f = { state: o.state, number: n, running };
    // Its comments, where a read below has them: a linked set it was told about is read from them (toldOf).
    let mine = null;
    if (o.state === "Running" || o.state === "Question" || o.state === "In review") {
      const cs = yield* commentsOf(repo.full, n);
      mine = cs;
      const ok = Array.isArray(cs);
      if (o.state === "Running") f.progress = ok ? progressNowOf(cs, n, own) : cs;
      // The current Question's notices only: those since its label (the timeline), as the answer check reads them.
      const events = ok && o.state === "Question" ? yield* getPages(budget, "timeline", `repos/${repo.full}/issues/${n}/timeline`, { issue: n }) : null;
      if (o.state === "Question") f.question = !ok ? cs : unread(events) ? events : questionOf(cs, n, own, labeledAtIn(events, QUESTION_LABEL));
      if (o.state === "In review") f.wait = ok ? overlapOf(cs, n, own) : cs;
      if (ok && o.state !== "Question") f.paused = pausedNowOf(cs, n, own);
    }
    // Its open PR (from pendulum/<n>), in any state but Queued or Waiting: when it was opened, on the now line.
    let p = null;
    const queued = o.state === "Queued" || o.state === "Waiting";
    if (!queued) {
      const listed = yield* getPages(budget, "pulls", `repos/${repo.full}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:pendulum/${n}`)}`, { issue: n });
      // This repository's own (github.mjs ownHeadPrs); a refused read stays as getPages gives it.
      const prs = Array.isArray(listed) ? ownHeadPrs(listed) : listed;
      p = Array.isArray(prs) ? (prs.find((x) => x?.head?.ref === `pendulum/${n}` && x.state !== "closed") ?? null) : null;
      f.pr = Array.isArray(prs) ? (p ? { number: p.number, url: p.html_url ?? null, sha: p.head.sha, base: p.base?.ref } : null) : prs;
      o.openPr = Array.isArray(prs) ? (p ? { number: p.number, url: p.html_url ?? null, openedAt: p.created_at ?? null } : null) : prs;
    }
    // An order wait recorded at another head is over: a push since (a person's, say) cleared what it waited for (#1657).
    if (p && orderWait(f.wait) && f.wait.head !== p.head.sha) f.wait = null;
    // A running rebase: the PR's newest send-back notice, for its count in the rebase_limit window.
    if (p && f.progress?.kind === "rebase") {
      const pcs = yield* getPages(budget, "pr-comments", `repos/${repo.full}/issues/${p.number}/comments`, { issue: p.number });
      f.sendBack = Array.isArray(pcs) ? sendBackOf(pcs, n, own) : pcs;
    }
    // In review, no sibling wait recorded, its PR's review label off: the PR's base-wait record, and for a wait for
    // jobs their evidence on the default branch as the dispatcher's tick reads it (base-wait.mjs baseWaitState).
    const reviewing = (p?.labels || []).some((l) => l?.name === REVIEW_LABEL);
    if (o.state === "In review" && !unread(f.wait) && !orderWait(f.wait) && p && !reviewing) {
      f.repo = repo.full;
      const pcs = yield* commentsOf(repo.full, p.number);
      const wait = Array.isArray(pcs) ? baseWaitRecord(pcs, n) : null;
      // A record for another head is one the tick ends (the PR's head moved), and one older than the review label's
      // last application is one a stage took up since (the tick's stale rule, baseWaitState): neither is a wait now,
      // and the checks on this head are the line.
      const events = wait && wait.head === p.head.sha ? yield* getPages(budget, "timeline", `repos/${repo.full}/issues/${p.number}/timeline`, { issue: p.number }) : null;
      const labelled = Array.isArray(events) ? labeledAtIn(events, REVIEW_LABEL) : null;
      if (!Array.isArray(pcs)) f.baseWait = pcs;
      else if (unread(events)) f.baseWait = events;
      else if (events && !(labelled && Date.parse(labelled) >= wait.updatedAt)) f.baseWait = { wait, read: wait.commands ? null : yield* baseWaitReads(repo, wait, budget, lacks) };
    }
    // In review, no sibling wait and no base wait recorded: the required checks on its PR's head.
    if (o.state === "In review" && !unread(f.wait) && !orderWait(f.wait) && !f.baseWait) {
      if (p) {
        if (!required.has(p.base.ref)) {
          const branch = encodeURIComponent(p.base.ref);
          const rules = yield* getPages(budget, "rules", `repos/${repo.full}/rules/branches/${branch}`);
          let names = Array.isArray(rules) ? requiredOf(rules, null) : rules;
          if (Array.isArray(names) && !names.length) {
            const b = yield* getOne(budget, "branch", `repos/${repo.full}/branches/${branch}`);
            names = unread(b) ? b : requiredOf([], b);
          }
          required.set(p.base.ref, names);
        }
        f.required = required.get(p.base.ref);
        const sha = p.head.sha;
        if (!unread(f.required)) {
          const runs = yield* getChecks(budget, "check-runs", repo, sha, { lacks });
          const st = Array.isArray(runs) ? yield* getOne(budget, "status", `repos/${repo.full}/commits/${sha}/status?per_page=100`, { onRefused: (e) => ((lacks.statuses = lacksPermission(e, "statuses")) ? { statuses: [] } : undefined) }) : null;
          f.checks = !Array.isArray(runs) ? runs : unread(st) ? st : [...runs, ...statusChecks(st)];
          f.lacks = lacks;
          // A required check with no run or status: the head's workflow runs, and with none going, the head's push.
          if (!unread(f.checks) && evaluateChecks(f.required, f.checks).missing.length) {
            f.runs = yield* getPages(budget, "workflow-runs", `repos/${repo.full}/actions/runs?head_sha=${sha}`);
            if (Array.isArray(f.runs) && !f.runs.some((r) => r.status !== "completed")) {
              const acts = yield* getOne(budget, "activity", `repos/${repo.full}/activity?ref=${encodeURIComponent(`refs/heads/pendulum/${n}`)}&per_page=100`);
              f.pushedAt = Array.isArray(acts) ? (acts.find((a) => a?.after === sha)?.timestamp ?? null) : acts;
            }
          }
        }
      }
    }
    // Built ahead (#1729): its status label says its draft PR waits for a blocker, named by the same relations.
    const i = byNumber.get(n) ?? {};
    f.builtAhead = o.state === "In review" && names(i).includes(BUILT_AHEAD_LABEL);
    const merging = o.state === "In review" && p && !p.draft && !reviewing && settings.autoMerge !== false;
    if (queued || f.builtAhead || (merging && i.issue_dependencies_summary?.total_blocked_by > 0)) {
      // The listing's summary decides only "no blocker at all"; its open count lags a just-added one (#1157).
      if (noBlockersCounted(i)) f.blockers = [];
      else {
        // GitHub's relations only; refused (no issue dependencies, or a token that may not read them) they are unknown,
        // with the cause and the fix the dispatcher names (logic.mjs dependenciesRefused).
        const rel = yield* getOne(budget, "blocked-by", `repos/${repo.full}/issues/${n}/dependencies/blocked_by?per_page=100`, {
          onRefused: (e) => {
            const d = dependenciesRefused(e);
            return d ? { unknown: `${d.cause}; ${d.fix}` } : undefined;
          },
        });
        // A counted blocker the list left out (one the token may not see) holds the Objective, as in the dispatcher.
        const open = unread(rel) ? null : openBlockersOf({ issue_dependencies_summary: i.issue_dependencies_summary, blockedBy: (rel || []).map((x) => ({ number: x.number, state: x.state, repo: issueRepo(x) })) }, repo.full);
        f.blockers = !open ? rel : open.names.length || !open.unseen ? open.names : { unseen: open.unseen, unknown: `${open.unseen} blocking issue${open.unseen === 1 ? "" : "s"} whose state was not read` };
      }
      if (queued && !f.blockers?.length && !unread(f.blockers)) {
        // Ready: a spend cap may hold it (daily_usd), as the dispatcher's note on it says.
        const cs = yield* commentsOf(repo.full, n);
        mine = cs;
        f.held = Array.isArray(cs) ? heldOf(cs, n, own) : cs;
        max ??= yield* maxConcurrentRead(repo, budget);
        f.max = max;
      }
    }
    o.now = nowOf(f);
    o.told = toldOf(mine, n, own);
    // A Running or In-review one may have stalled: its facts from these reads, reconciled (attentionRead).
    if (o.state === "Running" || o.state === "In review") o.attention = yield* attentionRead(repo, byNumber.get(n), { comments: yield* commentsOf(repo.full, n), openPr: p, budget, objectiveLabel, maxParts, settings });
    const started = { local: o.route === "local", state: o.state };
    if (here && !o.attention && noServeOf(started, { repo: repo.full, ...here })) {
      // A queued one with an open or unread dependency holds no stage, so its comments are not read for a lease: no call beyond the reads above.
      const cs = queued && (unread(f.blockers) || f.blockers?.length) ? [] : yield* commentsOf(repo.full, n);
      o.attention = noServeOf({ ...started, lease: Array.isArray(cs) ? leaseOf(cs, n, githubNow(), { writersKnown: false }) : { unread: true } }, { repo: repo.full, ...here });
    }
  }
}

/**
 * Whether a Running or In-review Objective (`issue`, as listed) needs attention (attention.mjs attentionOf), from its
 * facts as reconcile reads them, built from the reads made already (its `comments`, its `openPr`) and, only as needed,
 * one more: the PR its newest exit record names when none is open, its PR's timeline when reconcile waits for a ready
 * mark (who made it a draft), and its own timeline once a stall is found, so a person's go after the newest exit record
 * (stop.mjs requeuedIn's event; any author, so a doubtful go tells nothing) silences it. Records whose author this token
 * cannot vouch for (not its own login, not Pendulum's App) read as unknown: a lease no one can read is never taken for
 * none. A refused read is null, never a guess.
 */
function* attentionRead(repo, issue, { comments, openPr, budget, objectiveLabel, maxParts, settings }) {
  if (!issue || !Array.isArray(comments)) return null;
  const n = issue.number;
  const exits = exitsOf(comments, n, { writersKnown: false });
  if (exits.unread) return null;
  let pr = openPr;
  const named = exits.records.findLast((x) => x.pr)?.pr ?? null;
  if (!pr && named) {
    pr = yield* getOne(budget, "pull", `repos/${repo.full}/pulls/${named}`);
    if (unread(pr)) return null;
  }
  const facts = { ...factsOf({ issue, comments, pr, now: githubNow(), label: objectiveLabel, writersKnown: false, maxParts, blocked: { names: [], unseen: 0 }, ...stateSettings(settings) }), progress: stageCardOf(comments, n) };
  const decision = reconcile(facts);
  if (decision.action === "wait" && decision.event === "ready" && facts.pr) {
    const events = yield* getPages(budget, "timeline", `repos/${repo.full}/issues/${facts.pr.number}/timeline`, { issue: facts.pr.number });
    if (unread(events)) return null;
    facts.drafted = draftedOf(events, { local: facts.issue.local });
  }
  const a = attentionOf(facts, decision, { repo: repo.full });
  const last = facts.exits.at(-1);
  if (!a || !last || !GO_AFTER.has(last.kind)) return a;
  const events = yield* getPages(budget, "timeline", `repos/${repo.full}/issues/${n}/timeline`, { issue: n });
  if (unread(events)) return null;
  const go = activationEvents(events, objectiveLabel, { assumeObjective: true }).at(-1);
  return go && Date.parse(go.created_at) >= Date.parse(last.at) ? null : a;
}

/**
 * The repository's max_concurrent: the repository variable PENDULUM_MAX_CONCURRENT over the default branch's workflow's
 * env block (inputs.mjs settingLayers), else Pendulum's default; `{unknown: why}` when either read is refused.
 */
function* maxConcurrentRead(repo, budget) {
  const file = yield* getOne(budget, "workflow", `repos/${repo.full}/contents/.github/workflows/pendulum.yml`, { on404: () => null });
  if (unread(file)) return file;
  let workflow;
  try {
    workflow = file?.content ? workflowEnv(Buffer.from(file.content, "base64").toString("utf8"), { warn: () => {} }) : {};
  } catch (e) {
    return { unknown: `the default branch's workflow does not parse (${plain(e.message, 80)})` };
  }
  const v = yield* getOne(budget, "setting", `repos/${repo.full}/actions/variables/PENDULUM_MAX_CONCURRENT`, { on404: () => null });
  if (unread(v)) return v;
  const value = Number(settingLayers({ workflow, variables: v?.value !== undefined ? { PENDULUM_MAX_CONCURRENT: String(v.value) } : {} }).values.PENDULUM_MAX_CONCURRENT);
  return Number.isFinite(value) ? value : Number(DEFAULTS.max_concurrent);
}

const link = (r) => `#${r.number}${r.url ? ` (${r.url})` : ""}`;
/** Untrusted text as a Markdown code span, fenced with more backticks than any run inside it. */
export const codeSpan = (t) => {
  const text = String(t);
  const fence = "`".repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  return fence.length > 1 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
};
/** The title last on its line, as a code span, so nothing in it reads as the evidence before it. */
const titled = (r) => `; title ${codeSpan(r.title)}`;
const prsText = (prs) => (prs === null ? "linked PRs unknown" : prs.length ? `linked PR ${prs.map((p) => `#${p.number}${p.draft ? " (draft)" : ""} ${p.url}`).join(", ")}` : "no linked PR");
/** A Blocked reason (blockedReasonOf) in words: a notice with no stage or reason recorded gives its cause and its link. */
function reasonText(r) {
  if (r?.unknown) return `reason unknown: ${r.unknown}`;
  if (!r) return "reason unknown";
  const why = [r.stage, r.cause ? `cause ${r.cause}` : null].filter(Boolean).join(", ");
  const text = r.text ? codeSpan(r.text) : `its reason is in the notice${r.url ? ` (${r.url})` : ""}`;
  return `Blocked${why ? ` (${why})` : ""}: ${text}`;
}
/** A Blocked row's reason (reasonText) and, when a resume gets past it, its command once the cause is fixed. */
const blockedText = (o) => `${reasonText(o.blockedReason)}${o.command ? `; once fixed, run: ${codeSpan(o.command)}` : ""}`;
const at = (t, none = "an unknown time") => t ?? none;
const short = (sha) => codeSpan(String(sha).slice(0, 7));
/** An Objective's now line (nowOf's value) in words, with its open PR's opening time; `o` its row (a Blocked one's reason, its route, its `openPr`). */
export function nowText(o) {
  const opened = o.openPr && !unread(o.openPr) ? `; PR #${o.openPr.number} opened ${at(o.openPr.openedAt)}` : "";
  return `${nowWords(o)}${opened}`;
}

/** A running stage's kind in words: a rebase with which of the Objective's it is and its send-back's count. */
function stageWords(n) {
  if (!n.stageKind) return `${n.stage} stage`;
  if (n.stageKind !== "rebase") return `${n.stageKind} stage`;
  const sent = n.rebase?.sendBack ? `, send-back ${n.rebase.sendBack.n} of ${n.rebase.sendBack.limit} in the rebase_limit window` : "";
  return `rebase stage (rebase ${n.rebase?.number ?? "?"} of this Objective${sent})`;
}

function nowWords(o) {
  const n = o.now ?? { kind: "unknown", why: "not read" };
  const pr = n.pr ? ` (PR #${n.pr})` : "";
  switch (n.kind) {
    case "running":
      if (n.ended) return `its ${n.stage} stage ended (${n.ended}); no stage has posted since (progress comment as of ${at(n.asOf)}, ${n.url})`;
      return `${stageWords(n)}, ${n.step ? `${codeSpan(n.step)} since ${at(n.since)}` : "between steps"} (progress comment as of ${at(n.asOf)}, ${n.url})`;
    case "paused":
      return `its ${n.stage} stage is paused since ${at(n.since)}: ${n.why} (${n.url})`;
    case "waiting-on":
      if (n.unseen) return `Waiting on dependencies. ${n.why}`;
      return `waiting on ${n.issues.join(", ")}: ${n.why}${n.since ? ` since ${n.since}` : ""}${n.url ? ` (${n.url})` : ""}`;
    case "base-waiting": {
      const jobs = n.jobs.map((c) => codeSpan(c)).join(", ");
      const what = n.commands ? `${codeSpan(n.branch)}'s head to move from ${short(n.sha)}, where ${jobs} ${n.jobs.length > 1 ? "fail" : "fails"}` : `${jobs} to pass on ${codeSpan(n.branch)}'s head (red on ${short(n.sha)})`;
      const way = n.stuck ? `: no way out by waiting, as ${n.stuck}; Pendulum's next tick starts its review again, and ${codeSpan(n.command)} takes it up without one` : n.passes ? `: passing there again; Pendulum's next tick starts its review again, and ${codeSpan(n.command)} takes it up without one` : `${n.headRed?.length ? `: ${n.headRed.map((c) => codeSpan(c)).join(", ")} ${n.headRed.length > 1 ? "are" : "is"} red on ${codeSpan(n.branch)}'s newest commit, and nothing runs ${n.headRed.length > 1 ? "them" : "it"} there again until a new commit, a schedule or a rerun` : ""}; ${codeSpan(n.command)} takes it up without waiting`;
      return `its review${pr} waits for ${what}${way}`;
    }
    case "check-waiting":
      return `waiting on required check ${codeSpan(n.check)} on ${short(n.sha)}${pr} since ${at(n.since)}${n.reported ? "" : " (not reported yet; a workflow run on the head is going)"}`;
    case "check-no-run":
      return `no run of required check ${n.checks.map((c) => codeSpan(c)).join(", ")} on ${short(n.sha)}${pr}: no check run or status for it on that commit and no workflow run going there; the commit was pushed at ${at(n.pushedAt)}`;
    case "checks-done":
      return `required checks reported on ${short(n.sha)}${pr}: ${n.failed.length ? `failed ${n.failed.map((c) => codeSpan(c)).join(", ")}` : "all passed"}`;
    case "blocked":
      return blockedText(o);
    case "question":
      return `Question${n.stage ? ` (${n.stage})` : ""}: ${n.text ? codeSpan(n.text) : "its text is in the notice"}; ${n.whole ? WHOLE_ANSWER : `answer ${n.form === "pr" ? "on the issue or the PR, then mark the PR ready" : "in a comment on the issue"}`} (${n.url})`;
    case "draft":
      return "held by pendulum:draft until it is removed";
    case "queued": {
      const limit = n.max === null ? `max_concurrent unknown (${n.maxWhy})` : `${n.running} of max_concurrent ${n.max} Running`;
      const machine = o.route === "local" ? "; a local loop also waits for its machine's stage budget, which is not on GitHub" : "";
      if (n.held) return `queued: held by ${n.holds} (today's spend ${n.held.spend} of $${n.held.limit}, since ${n.held.since}; ${n.held.url}). ${n.held.fix}; ${limit}${machine}`;
      return `queued: ${n.holds ? "held by max_concurrent, " : "no open dependency; "}${limit}${machine}`;
    }
    default:
      return `unknown: ${n.why}`;
  }
}

/** The view as plain Markdown for a terminal. */
export function renderStatus(v) {
  const out = [`# ${v.repo}: open issues (read-only)`, ""];
  // A section the issue list's stop left incomplete says so, never "None.".
  const section = (rows, line) => {
    for (const r of rows) out.push(line(r));
    if (!v.issuesRead) out.push(`${rows.length ? "- more " : ""}unknown (not read: ${v.stoppedAt ?? "the issue list"})`);
    else if (!rows.length) out.push("None.");
  };
  out.push("## Needs an owner", "");
  section(v.needsOwner, (r) => `- ${link(r)}: needs an owner (${r.evidence.join("; ")}; ${prsText(r.linkedPrs)})${titled(r)}`);
  out.push("", `Not a claim that any is ready. To hand one to Pendulum: ${v.admission}.`, "", "## Assigned", "");
  section(v.assigned, (r) => `- ${link(r)}: assigned to ${r.assignees.join(", ")}; ${prsText(r.linkedPrs)}${titled(r)}`);
  out.push("", "## Missing type or priority", "");
  section(v.incomplete, (r) => `- ${link(r)}: needs ${r.lacks.join("; ")}${titled(r)}`);
  out.push("", "## Drafts with no reason", "");
  section(v.unexplained, (r) => `- ${link(r)}: a draft with no waiting label${titled(r)}`);
  out.push("", "## Objectives", "");
  section(v.objectives, (o) => `- ${link(o)}: ${o.state}, ${o.route}${titled(o)}\n  - now: ${nowText(o)}${o.attention ? `\n  - ${attentionText(o.number, o.attention)}` : ""}${o.told && !v.parents.some((p) => p.children.some((c) => c.number === o.number && sameRepo(c.repo, v.repo))) ? `\n  - ${toldText(o.told)}` : ""}`);
  out.push("", "## Owed hand-overs", "");
  for (const o of v.handovers) out.push(`- ${link(o)} (${o.state}): ${owedText(o)}${titled(o)}`);
  if (!v.handoversRead) out.push(`${v.handovers.length ? "- more " : ""}unknown (not read: ${v.stoppedAt ?? "the hand-over issues"})`);
  else if (!v.handovers.length) out.push("None.");
  out.push("", "## Parents", "");
  // The parents closed with open lines follow the open ones in the one list.
  section([...v.parents, ...(v.closedParents ?? []).map((p) => ({ ...p, closed: true }))], (p) => {
    if (p.closed) return `- ${link(p)}: ${closedText(p)}${titled(p)}`;
    const lines = [`- ${link(p)}: ${p.completed ?? "unknown"} of ${p.total} sub-issues done; ${p.blocked.length} blocked${titled(p)}`];
    for (const c of p.children) {
      const ref = sameRepo(c.repo, v.repo) ? `#${c.number}` : `${c.repo}#${c.number}`;
      const what = c.kind === "objective" ? `Objective, ${c.pendulumState}` : `${c.state}, ${c.assignees.length ? `assigned to ${c.assignees.join(", ")}` : "no assignee"}`;
      lines.push(`  - ${ref} (${c.url}): ${what}${c.pendulumState === "Blocked" ? `; ${blockedText(c)}` : ""}${titled(c)}`);
    }
    if (p.unknown) lines.push(`  - ${p.unknown} sub-issue(s) unknown: ${p.unknownWhy}`);
    if (p.owner === "pendulum") lines.push(`  - ${projectText(p)}`);
    return lines.join("\n");
  });
  if (v.unknown.length) out.push("", "## Unknown", "", ...v.unknown.map((u) => `- ${u}`));
  if (v.stoppedAt) out.push("", `Partial: ${v.stoppedAt}; a higher --max-calls reads the rest.`);
  out.push("", `${v.calls} GitHub calls, no writes.`, "");
  return out.join("\n");
}
