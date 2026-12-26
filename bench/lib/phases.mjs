// phases.mjs: minutes per phase of an Objective, and each run's dispatch latency, read from Pendulum's progress comments.
//
// Each run (work, review) writes one `<!-- pendulum:N:progress:... -->` comment, from its first post (the stage's start)
// to its last write (its exit), and on it the records that time what it did: the ledger line (logic.mjs
// ledgerOfComment: each harness pass with its start and end) and the steps line (plugin objective-time.mjs stepsOf: each
// validation command, each wait on the required checks, and a local stage's first-time clone). Categories, each moment
// of a run in one of them: firstSetup (the first-time clone, which ran before the run's first post), setup (from the
// run's start to its first pass, command or wait), model (harness passes: work, fix, conflict, reviewer, answer
// passes), ciWait (waiting for required checks), overlap (a pass running while a wait on checks it runs beside is still
// going: in neither model nor ciWait), other (the rest of the run). A run's display lines are never read.
import { firstPostedAt, ledgerOfComment, sandboxRecord, spendParts } from "../../plugin/scripts/lib/logic.mjs";
import { stepsOf } from "../../plugin/scripts/lib/objective-time.mjs";
import { waitingLabels } from "../../plugin/scripts/lib/issue-meta.mjs";
import { PR_STATUS, STATE_LABELS } from "../../plugin/scripts/lib/reconcile.mjs";

/**
 * Whether timeline event `e` of an issue, or of a PR (`pr`), is of a label that only shows: a status label (reconcile.mjs
 * PR_STATUS; two of them are state labels on the issue) or why a draft waits (issue-meta.mjs waitingLabels). It is no
 * trigger, no input and no work.
 */
export const showsOnly = (e, pr = false) => !!e?.label && ((e.label.name in PR_STATUS && (pr || !STATE_LABELS.includes(e.label.name))) || waitingLabels([e.label]).length > 0);

const MARK = (issue) => `<!-- pendulum:${issue}:progress`;
const iso = (v) => (typeof v === "string" ? Date.parse(v) : NaN);
const span = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b > a ? [a, b] : null);
/** `spans` merged where they touch, oldest first. */
function union(spans) {
  const out = [];
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (out.length && a <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], b);
    else out.push([a, b]);
  }
  return out;
}
const total = (spans) => spans.reduce((s, [a, b]) => s + (b - a), 0);
/** Two unions' common time, in ms. */
function overlapMs(x, y) {
  let ms = 0;
  for (const [a, b] of x) for (const [c, d] of y) ms += Math.max(0, Math.min(b, d) - Math.max(a, c));
  return ms;
}

/**
 * One run's minutes by phase from its records (module header), or null when it has neither a ledger nor a steps line.
 * `cut`: the ledger line was written in its cut form (logic.mjs ledgerCut: the pass count alone), so its passes count
 * nowhere and `model` is 0 for want of them.
 */
export function runPhases(c) {
  const start = Date.parse(firstPostedAt(c));
  const end = lastWrite(c);
  const read = ledgerOfComment(c.body);
  const ledger = read?.ledger;
  const steps = stepsOf(c.body);
  if (!Array.isArray(ledger) && !steps) return null;
  const within = (x) => (x && Number.isFinite(start) && end !== null ? span(Math.max(x[0], start), Math.min(x[1], end)) : null);
  const passes = union((ledger || []).filter((p) => p && !p.decision).map((p) => within(span(iso(p.started), iso(p.ended)))).filter(Boolean));
  const waits = union((steps?.waits || []).map((w) => within(span(w[0], w[1]))).filter(Boolean));
  const commands = union((steps?.commands || []).map((x) => within(span(x.ms[0], x.ms[1]))).filter(Boolean));
  const both = overlapMs(passes, waits);
  const first = Math.min(...[passes, waits, commands].flatMap((u) => u.map(([a]) => a)));
  const setup = Number.isFinite(first) && Number.isFinite(start) ? first - start : 0;
  const run = Number.isFinite(start) && end !== null ? Math.max(0, end - start) : 0;
  const busy = total(union([...passes, ...waits, ...commands]));
  const clone = steps?.clone ? steps.clone[1] - steps.clone[0] : 0;
  const min = (ms) => ms / 60_000;
  return { firstSetup: min(clone), setup: min(setup), model: min(total(passes) - both), ciWait: min(total(waits) - both), overlap: min(both), other: min(Math.max(0, run - setup - busy)), cut: !!read && !Array.isArray(ledger) };
}

/**
 * `{runs, firstSetupMinutes, setupMinutes, modelMinutes, ciWaitMinutes, overlapMinutes, otherMinutes, basis, cutRuns}`;
 * minutes null without a progress comment that has records. `cutRuns`: the runs counted whose ledger was cut (runPhases),
 * so `modelMinutes` misses their passes; `basis` names them.
 */
export function phaseMinutes(comments, issue) {
  const runs = (comments || []).filter((c) => (c.body || "").startsWith(MARK(issue)));
  const timed = runs.map(runPhases).filter(Boolean);
  if (!timed.length) return { runs: runs.length, firstSetupMinutes: null, setupMinutes: null, modelMinutes: null, ciWaitMinutes: null, overlapMinutes: null, otherMinutes: null, basis: runs.length ? `${runs.length} progress comment(s), none with a ledger or steps line` : "no progress comment" };
  const sum = (k) => Math.round(timed.reduce((s, r) => s + r[k], 0) * 10) / 10;
  const cut = timed.filter((r) => r.cut).length;
  const cutNote = cut ? `; ${cut} with its ledger cut for size, whose model minutes are not counted` : "";
  return { runs: runs.length, firstSetupMinutes: sum("firstSetup"), setupMinutes: sum("setup"), modelMinutes: sum("model"), ciWaitMinutes: sum("ciWait"), overlapMinutes: sum("overlap"), otherMinutes: sum("other"), basis: `${timed.length}/${runs.length} progress comment(s) with a ledger or steps line${cutNote}`, cutRuns: cut };
}

// Dispatch latency: for each run, the seconds from the GitHub event that started it to the run picking it up (its
// progress comment appearing), on the Actions path, the sandbox path and the local loop alike.
// Trigger events: the Objective filed, a label applied (not Running, which pickup itself sets, nor Waiting, which a tick sets), a
// holding state label removed, a human comment, a reopen, a draft marked ready, a review submitted.
// The latest one since the previous run's pickup counts; a run with none (a cron sweep's recovery)
// has no latency.
//
// A work stage can wait for a concurrency slot (PENDULUM_MAX_CONCURRENT): it is then started by a later tick, not by
// the Objective's own event. That tick is the run's: the sandbox record's launch entry for the run, else the Actions
// run that launched it (collect.mjs `stageRuns`: its creation). Only a tick that frees a slot for another Objective
// makes the gap a slot wait (SLOT_TICKS): a Pendulum PR merged (the dispatcher runs on a merged pendulum/ PR only, and
// the Objective's own merge ends it), or a `workflow_dispatch` tick (a worker or review job's end on the runner path;
// a stage stopped, or an answered Question requeued, on the sandbox path; a manual run). A `workflow_dispatch` tick
// the Objective's own stages explain is not one: its own review's end (the review job's tick, or the launcher's after
// the review's sandbox stopped, starting the fix pass: a tick at most OWN_TICK_MS after the review's last progress
// write; a later one is another Objective's) or an answered Question (a person's comment, or Pendulum's unlabel of
// pendulum:question that the launcher's requeue for the answer makes just before its tick). Any
// other later tick, such as the cron recovering a lost or replaced dispatcher run, or a stage's end
// (`repository_dispatch`) starting the Objective's next stage, stays in dispatch seconds from the Objective's own
// trigger and is named as `tickEvent`. A review takes no slot.
//
// No tick is a slot wait when the Objective was already picked between its own trigger and the tick: Pendulum labelled
// it Running in between, or the sandbox record shows a failed start of the stage there. A dispatcher run that really
// waited for a slot applies Running only after its own tick. If the label came off again (a launch that failed with a
// transient code sends a work stage back to Queued), the gap is named `requeued`; if it stayed on (a launch lost with
// no record entry, which the dispatcher's sweep launches again on a later tick), `relaunched`. Either way the slot was
// held or free, and the gap stays in dispatch seconds.
const HOLDING = new Set(["pendulum:blocked", "pendulum:question", "pendulum:in-review"]);
const SLOT_TICKS = new Set(["pull_request", "workflow_dispatch"]);
const OWN_TICK_MS = 5 * 60_000;
function triggerAt(ev) {
  switch (ev.event) {
    case "labeled":
      return ["pendulum:running", "pendulum:waiting", "pendulum:active"].includes(ev.label?.name) ? null : ev.created_at;
    case "unlabeled":
      return HOLDING.has(ev.label?.name) ? ev.created_at : null;
    case "commented":
      return (ev.body || "").includes("<!-- pendulum:") || ev.user?.type === "Bot" ? null : ev.created_at;
    case "reopened":
    case "ready_for_review":
      return ev.created_at;
    case "reviewed":
      return ev.submitted_at;
    default:
      return null;
  }
}

/**
 * Whether a run's spend line (logic.mjs spendParts) records it ended with no harness pass, `skipped` or `stopped`: a
 * stop a person made before any pass (one met before the stage began ends `stopped`, worker.mjs) is no stage's work.
 */
const skipped = (body) => {
  const parts = spendParts(body);
  return (parts?.exit === "skipped" || parts?.exit === "stopped") && parts.noPass === true;
};

/**
 * The runs that did work, oldest first: {stage, run (the launching Actions run's id, or null), at, comment}. `at` is the
 * comment's first post: a card posted again below a newer comment (#1018) records it (`posted`).
 */
function progressRuns(comments, issue) {
  return (comments || [])
    .filter((c) => (c.body || "").startsWith(MARK(issue)))
    // A run whose spend line records it skipped or stopped with no harness pass was a duplicate trigger (ready_for_review
    // beside the label, a draft PR) or a person's stop, and did no work.
    .filter((c) => !skipped(c.body))
    .map((c) => {
      const m = /^<!-- pendulum:\d+:progress:(\w+):?([A-Za-z0-9-]*)/.exec(c.body);
      return { stage: m?.[1] ?? "?", run: /^(\d{1,20})(?:-|$)/.exec(m?.[2] ?? "")?.[1] ?? null, at: Date.parse(firstPostedAt(c)), comment: c };
    })
    .sort((a, b) => a.at - b.at);
}

const loginKey = (l) => String(l ?? "").trim().replace(/^@/, "").toLowerCase();
/**
 * Pendulum's own login, the plugin's `isSelf`: `given` (score.mjs --app), else the App that applied `pendulum:running`
 * to the issue (the dispatcher's label; a person's is not an App's). Null when neither is known: nothing is Pendulum's.
 */
export function pendulumLogin(timeline, given = null) {
  if (given) return loginKey(given);
  const e = (timeline || []).find((x) => x?.event === "labeled" && x.label?.name === "pendulum:running" && x.actor?.type === "Bot" && /\[bot\]$/i.test(x.actor?.login ?? ""));
  return e ? loginKey(e.actor.login) : null;
}
/** Whether a comment is Pendulum's own (its login is `self`, from pendulumLogin). */
export const bySelf = (comment, self) => !!self && loginKey(comment?.user?.login) === self;

/**
 * The stage starts the sandbox record shows (launch.mjs): {stage, run, event, at}, `at` being the event's time: the
 * entry's `eventAt`, else (an entry written before launchers recorded it) its `at` less its `latencyMs`. That fallback
 * reads late: the launcher stamps `at` after the stage started and after any lost stage's usage and vendor booking,
 * while `latencyMs` ends at the stage start, so it understates the dispatch by that gap (0.3 s in the wave-5 drill;
 * seconds when a lost stage's usage is collected). Pendulum's own comments only (`self`, from pendulumLogin), merged as
 * the plugin merges them (logic.mjs sandboxRecord): a start whose launcher's write never came is the stage's entry.
 */
export function launchesOf(comments, issue, self) {
  const eventAt = (l) => (Number.isFinite(Date.parse(l.eventAt)) ? Date.parse(l.eventAt) : Number.isFinite(l.latencyMs) && Number.isFinite(Date.parse(l.at)) ? Date.parse(l.at) - l.latencyMs : NaN);
  return recordLaunches(comments, issue, self)
    .filter((l) => l?.ok === true && Number.isFinite(eventAt(l)))
    .map((l) => ({ stage: String(l.stage), run: String(l.run ?? ""), event: String(l.event ?? ""), at: eventAt(l) }));
}

/** The stage starts that failed, from the same record: {stage, at}, `at` being when the launcher recorded the failure. */
export function failedStartsOf(comments, issue, self) {
  return recordLaunches(comments, issue, self)
    .filter((l) => l?.ok === false && Number.isFinite(Date.parse(l.at)))
    .map((l) => ({ stage: String(l.stage), at: Date.parse(l.at) }));
}

/** The record's launches, read as the plugin reads the record: the claim comment with its stage's part merged in. */
function recordLaunches(comments, issue, self) {
  const record = sandboxRecord(comments, issue, { self: (c) => bySelf(c, self) });
  return Array.isArray(record?.launches) ? record.launches : [];
}

/**
 * When a run's progress comment was last written, in ms: its `updated_at` (every write of the stage's reporter edits it,
 * the exit line's last), else its `created_at` (written once). Null when neither is known.
 */
export function lastWrite(comment) {
  const t = [comment?.updated_at, comment?.created_at].map(iso).find(Number.isFinite);
  return t ?? null;
}

/**
 * `{runs: [{stage, seconds, slotWaitSeconds, from, tickEvent}], maxSeconds, slotWaitSeconds, basis}`. `seconds` is null
 * for a run no event explains; `slotWaitSeconds` is null where no tick is known (a review, or a run whose launch is
 * unrecorded); `from` says what the run was timed from: its own trigger, or the launch record's or the Actions run's
 * tick; `tickEvent` names the event of a later tick that started the run (null when its own trigger did, or no tick
 * is known). `app`: Pendulum's login when known (score.mjs --app); else pendulumLogin reads it from the timeline.
 */
export function dispatchLatency(collected, issue, { app = null } = {}) {
  const runs = progressRuns(collected.issueComments, issue);
  const timelines = [collected.issueTimeline?.filter((ev) => !showsOnly(ev)), ...Object.values(collected.pullDetails || {}).map((d) => d.timeline?.filter((ev) => !showsOnly(ev, true)))];
  const events = [{ at: collected.issue?.created_at, kind: "opened" }, ...timelines.flat().filter(Boolean).map((ev) => ({ at: triggerAt(ev), kind: ev.event, label: ev.label?.name ?? null, actor: loginKey(ev.actor?.login) }))]
    .map((e) => ({ ...e, at: e.at ? Date.parse(e.at) : NaN }))
    .filter((e) => Number.isFinite(e.at))
    .sort((a, b) => a.at - b.at);
  const self = pendulumLogin(collected.issueTimeline, app);
  const launches = launchesOf(collected.issueComments, issue, self);
  const failed = failedStartsOf(collected.issueComments, issue, self);
  // Pendulum's own Running label on the issue: [applied, removed] spans (removed Infinity while it stays).
  const picks = [];
  for (const ev of [...(collected.issueTimeline || [])].sort((a, b) => Date.parse(a?.created_at) - Date.parse(b?.created_at))) {
    if (ev?.label?.name !== "pendulum:running" || !self || loginKey(ev.actor?.login) !== self) continue;
    const t = Date.parse(ev.created_at);
    if (ev.event === "labeled" && Number.isFinite(t)) picks.push([t, Infinity]);
    else if (ev.event === "unlabeled" && picks.length && picks.at(-1)[1] === Infinity) picks.at(-1)[1] = t;
  }
  const tickOf = (r) => {
    const l = r.run && launches.find((x) => x.stage === r.stage && x.run === r.run);
    if (l) return { at: l.at, event: l.event, from: "launch record" };
    const run = r.run ? collected.stageRuns?.[r.run] : null;
    return run && Number.isFinite(Date.parse(run.created_at)) ? { at: Date.parse(run.created_at), event: String(run.event ?? ""), from: "launching run" } : null;
  };
  // Picked between its trigger and the tick: Pendulum's Running label applied in between (whether it came off again, a
  // transient failed start, or stayed on, a lost launch the dispatcher relaunched), or a failed start in between.
  // `relaunched` when the latest such pick still held Running at the tick, `requeued` otherwise; null when not picked.
  const pickedBefore = (r, tick, trigger) => {
    const held = picks.filter(([on]) => on > trigger.at && on < tick.at);
    if (held.length && held.at(-1)[1] >= tick.at) return "relaunched";
    return held.length || failed.some((f) => f.stage === r.stage && f.at > trigger.at && f.at < tick.at) ? "requeued" : null;
  };
  // A workflow_dispatch tick after a review is the review's own when it came no later than OWN_TICK_MS after the review's
  // last progress write (its exit); a review whose last write is unknown keeps it as its own.
  const reviewTick = (tick, previous) => {
    if (previous?.stage !== "review") return false;
    const end = lastWrite(previous.comment);
    return end === null || tick.at <= end + OWN_TICK_MS;
  };
  // An answered Question: the trigger is a person's comment, or Pendulum's own unlabel of pendulum:question (the
  // launcher's requeue for the answer, which comes before its tick), or any unlabel of it after a person's comment
  // since the previous run. The launcher's workflow_dispatch tick then is the Objective's own.
  const answered = (trigger, since) =>
    trigger.kind === "commented" ||
    (trigger.kind === "unlabeled" && trigger.label === "pendulum:question" && ((!!self && trigger.actor === self) || events.some((e) => e.kind === "commented" && e.at > since && e.at <= trigger.at)));
  // Whether the tick freed a slot for this run, rather than following from the Objective's own stages or trigger.
  const freedSlot = (tick, previous, trigger, since) => SLOT_TICKS.has(tick.event) && !(tick.event === "workflow_dispatch" && (reviewTick(tick, previous) || answered(trigger, since)));
  let prev = -Infinity;
  const out = runs.map((r, i) => {
    const since = prev;
    const own = events.filter((e) => e.at > prev && e.at <= r.at).at(-1);
    prev = r.at;
    if (own === undefined) return { stage: r.stage, seconds: null, slotWaitSeconds: null, from: null, tickEvent: null };
    const tick = r.stage === "work" ? tickOf(r) : null;
    const later = tick && tick.at > own.at && tick.at <= r.at;
    const picked = later ? pickedBefore(r, tick, own) : null;
    if (picked) return { stage: r.stage, seconds: Math.round((r.at - own.at) / 1000), slotWaitSeconds: 0, from: "own trigger", tickEvent: picked };
    if (later && freedSlot(tick, runs[i - 1], own, since)) return { stage: r.stage, seconds: Math.round((r.at - tick.at) / 1000), slotWaitSeconds: Math.round((tick.at - own.at) / 1000), from: tick.from, tickEvent: tick.event };
    // GitHub's delivery lag of the Objective's own kind of event (its label, a comment) is no later tick either.
    const named = later && !["issues", "issue_comment"].includes(tick.event) ? tick.event : null;
    return { stage: r.stage, seconds: Math.round((r.at - own.at) / 1000), slotWaitSeconds: tick ? 0 : null, from: "own trigger", tickEvent: named };
  });
  const known = out.map((r) => r.seconds).filter((s) => s !== null);
  const waits = out.map((r) => r.slotWaitSeconds).filter((s) => s !== null);
  const waited = out.filter((r) => r.slotWaitSeconds).length;
  const late = out.filter((r) => r.from === "own trigger" && r.tickEvent);
  return {
    runs: out,
    maxSeconds: known.length ? Math.max(...known) : null,
    slotWaitSeconds: waits.length ? waits.reduce((a, b) => a + b, 0) : null,
    basis: runs.length
      ? `${known.length}/${runs.length} run(s) matched to an event${waited ? `; ${waited} waited for a slot` : ""}${late.length ? `; ${late.length} started by a later tick that freed no slot (${[...new Set(late.map((r) => r.tickEvent))].join(", ")})` : ""}`
      : "no progress comment",
  };
}

/**
 * Setup per run in seconds: from its progress comment appearing (the stage's first write) to its harness starting (the
 * usage record's `started`, the first harness start at or after the comment and before the next run's). The progress
 * lines carry whole minutes only. `{runs: [{stage, seconds}], maxSeconds, basis}`; seconds null for a run no record matches.
 */
export function setupSeconds(collected, issue) {
  const runs = progressRuns(collected.issueComments, issue);
  const starts = (collected.usage || []).map((u) => Date.parse(u?.started)).filter(Number.isFinite).sort((a, b) => a - b);
  const out = runs.map((r, i) => {
    const until = runs[i + 1]?.at ?? Infinity;
    const t = starts.find((s) => s >= r.at && s < until);
    return { stage: r.stage, seconds: t === undefined ? null : Math.round((t - r.at) / 1000) };
  });
  const known = out.map((r) => r.seconds).filter((s) => s !== null);
  return { runs: out, maxSeconds: known.length ? Math.max(...known) : null, basis: runs.length ? `${known.length}/${runs.length} run(s) matched to a usage record's harness start` : "no progress comment" };
}
