// The progress comment's card (#589): a stage's progress comment read at a glance, in the finish card's look
// (card-kit.mjs). Three layers, each pure:
//   stepOf        each line's step, as the stage wrote it (`{step, ...fields}`), its fields checked and kept; the card
//                 decides on those fields and on the passes' labels, never on a line's words. A step object the stage
//                 keeps may get its end (`end`) and its result (`outcome`) later: they are read at each write;
//   progressData  the steps as rows in time order: consecutive steps of one kind fold into one row, ×N for repeats,
//                 and a step written after a step of another kind is a row of its own (a CI loop is a row per wait
//                 and a row per fix); each row's
//                 Took from recorded starts and ends only (an AI run's record; a wait's own span, from the line that
//                 began its round to its end), its cost from the AI runs that ended in it; the AI judge calls in a row
//                 of their own. The table and the timeline chart read this one data;
//   progressCard  the markdown: the two-line headline, the action line, the table, the timeline chart, Run details.
// Run details ends with the Full log: the comment as every reader reads it (session.mjs progressReporter writes it there
// byte for byte: its header, its `- <time> <text>` lines with their hidden UTC stamps). The card itself never writes a
// line that starts `- ` and a clock, nor "min at the last line".
import { clockText, timeZone, zoneDay } from "./clock.mjs";
import { githubWaitText } from "./network.mjs";
import { less } from "./stage-time.mjs";
import { resumeHow } from "./activation.mjs";
import { AGENTS, BASIS_NOTE, codeSpan, unionMs, basisText, causeSentences, causesShort, cellCost, centsOf, durationText, ganttChart, kindsOf, many, minutesText, modelId, modelName, moneyText, plainText, stateBadge, stateWords, tableCell } from "./card-kit.mjs";
import { passKind } from "./usage.mjs";
import { sanitize } from "./handoff.mjs";
import { outsideFailure, outsideFields } from "./base-wait.mjs";
import { queueRedCause, resumeReason, recordLine, waitingText, WHOLE_ANSWER } from "./logic.mjs";

/** The rows' words: [name, what the Now row says]. */
export const ROWS = Object.freeze({
  setup: ["Set up", "setting up"],
  edit: ["Checked your edit", "checking your edit"],
  build: ["Built the change", "building the change"],
  compare: ["Compared the project's list with its goal", "comparing the project's list with its goal"],
  rebased: ["Resolved conflicts", "resolving conflicts"],
  conflict: ["Resolved a conflict", "resolving a conflict"],
  drift: ["Drift advisory", "checking for drift"],
  github: ["Waited for GitHub", "waiting for GitHub"],
  ci: ["Waited for CI", "waiting for CI"],
  proven: ["Used CI's result", "reading CI's result"],
  commands: ["Validated locally", "validating locally"],
  crossOs: ["Waited for cross-OS CI", "waiting for cross-OS CI"],
  pathChecks: ["Ran path checks", "running path checks"],
  flake: ["Flake check", "checking for a flake"],
  fix: ["Fixed CI", "fixing CI"],
  handoff: ["Handed CI to the review", "handing CI to the review"],
  scope: ["Kept the change in scope", "putting files back"],
  review: ["Reviewed the change", "reviewing the change"],
  queue: ["Merge queue failure", "reading the merge queue"],
  outside: ["Outside reviewer", "waiting for an outside reviewer"],
  answer: ["Answered", "answering the review"],
  check: ["Checked the answers", "checking the answers"],
  comments: ["Read new comments", "reading new comments"],
  wrapup: ["Wrap-up", "wrapping up"],
  judge: ["AI judge calls", "asking the AI judge"],
  note: ["Note", "working"],
});
/** The rows whose steps are AI runs: each open until an ended run of its kind closes it. */
const AI = new Set(["build", "compare", "rebased", "conflict", "review", "answer", "fix", "scope"]);
/** A line's step (the stage's `step` code) to its row's kind. */
export const ROW_OF = Object.freeze({ github: "github", setup: "setup", edit: "edit", work: "build", compare: "compare", conflict: "conflict", drift: "drift", ci: "ci", commands: "commands", triage: "flake", fix: "fix", handoff: "handoff", scope: "scope", review: "review", queue: "queue", thirdParty: "outside", answer: "answer", check: "check", comments: "comments", note: "note" });
/** Rows whose count shows (×N) when more than one of their steps happened. */
const COUNTED = new Set(["build", "rebased", "conflict", "ci", "commands", "crossOs", "pathChecks", "flake", "fix", "review", "answer"]);
/** The CI waits' rows: each wait runs from the line that began its round, and its chart section says how it ended. */
const WAITS = new Set(["ci", "crossOs", "pathChecks"]);
/** A waits row's name in the timeline chart, by its kind. */
const WAIT_NAMES = Object.freeze({ ci: "CI", crossOs: "Cross-OS CI", pathChecks: "Path checks" });
/** A step cell's detail clause, in characters (Step-cell details are cut to SHORT_DETAIL when the comment is near the limit). */
export const DETAIL_MAX = 140;
export const SHORT_DETAIL = 60;
/** A timeline section's name, in characters, and the room the chart keeps for it (and the chart's width with that room). */
const SECTION_MAX = 32;
const SECTION_PAD = 360;
const SECTION_MODEL_MAX = 9;
const CHART_WIDTH = 900;

/** The stage's name in its headline, by its kind (a work stage that only rebases is a Rebase). */
const STAGE_NAMES = Object.freeze({ work: "Work", compare: "Comparison", review: "Review", merge: "Merge check", deliver: "Delivery" });

const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
const sha7 = (v) => (typeof v === "string" && /^[0-9a-f]{7,64}$/.test(v) ? v.slice(0, 7) : null);
/**
 * Text a stage or its harness gave, as the card may print it: sanitised as all harness text is (handoff.mjs sanitize: no
 * live mention, no marker, no bot command, no closing keyword), on one line, cut at `max`; null for none.
 */
export const clean = (v, max = 2000) => (typeof v === "string" && v.trim() ? sanitize(v, { max: max + 100 }).replace(/\s+/g, " ").trim().slice(0, max) : null);
const text = clean;
const logins = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/.test(x)) : []);
const time = (v) => (Number.isFinite(v) ? v : null);
const code = (v) => (typeof v === "string" && /^[a-z][a-z-]{0,30}$/.test(v) ? v : null);
const tally = (v) => (v && typeof v === "object" ? { a: count(v.proven ?? v.resolved), of: count(v.of), off: count(v.failed ?? v.unjudged) } : null);
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const bytes = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
/** Bytes as whole megabytes (1,048,576 bytes each, as git-lfs and `du -m` count them), at least 1 for any byte. */
const megabytes = (n) => (n > 0 ? Math.max(1, Math.round(n / 1048576)) : 0).toLocaleString("en-US");
/**
 * A checkout step's Git LFS download in words (#1072): "430 of 993 MB" while it runs or when it ended short, "993 MB"
 * once all of it arrived; null with no total yet or nothing to download.
 */
export function lfsWords(e) {
  if (!e || !(e.lfsTotal > 0)) return null;
  const done = Math.min(e.lfsDone ?? 0, e.lfsTotal);
  return done >= e.lfsTotal ? `${megabytes(e.lfsTotal)} MB` : `${megabytes(done)} of ${megabytes(e.lfsTotal)} MB`;
}
/** A reasoning effort as a step or a pass names it (low, xhigh, ...): a code (`code`); null for none. */
const effortWord = (v) => code(v);
const firstClause = (s) => String(s ?? "").split(/[;:(]/)[0].trim();
/** The conflicted files a conflict pass's step names (update.mjs draft `conflicts`): repository paths, at most 100 (its `count` says how many conflicted). */
const pathList = (v) => (Array.isArray(v) ? v.map((x) => clean(x, 300)).filter(Boolean).slice(0, 100) : []);
/** How many conflicted files a row's name lists before "and N more". */
const FILES_SHOWN = 3;

/**
 * A base failure's wait on its step (#727, session.mjs baseWaitStep): the jobs it waits for to pass on the default
 * branch and the sha they failed on; `waitCommands` when they are local validation commands (#1103), whose wait is for
 * the default branch's head to move.
 */
function baseWaitFields(s) {
  if (!Array.isArray(s.waitJobs)) return {};
  const { outside, shared } = outsideFields({ commands: s.waitCommands, outside: s.waitOutside, shared: s.waitShared });
  return { waitJobs: s.waitJobs.map((j) => clean(j, 100)).filter(Boolean).slice(0, 10), base: text(s.base, 100), baseSha: sha7(s.baseSha), waitCommands: s.waitCommands === true, ...(outside ? { waitOutside: outside, waitShared: shared } : {}) };
}

function checkoutFields(e, s) {
  Object.assign(e, { first: s.first === true, installFailed: s.installFailed === true, resumeCause: resumeReason(s.resumeCause) ? s.resumeCause : null, session: text(s.session, 400), resumed: s.resumed === true, unpriced: text(s.unpriced, 600), account: text(s.account, 600) });
  // The stage's first step (#1072, session.mjs checkoutStep): its checkout prepared, and the Git LFS download's
  // bytes done of its total once known (null before; a total of 0: nothing to download).
  Object.assign(e, { checkout: s.checkout === true, lfsDone: bytes(s.lfsDone), lfsTotal: bytes(s.lfsTotal) });
}

/**
 * A line's step as the card reads it, at `t` (the line's time): its kind (ROW_OF; none or an unknown step is a `note`
 * with `line` as its words) and its fields, each checked as its kind. Its span: `start` (else `t`) to `end`, when set.
 */
export function stepOf(step, t, line = "") {
  const s = step && typeof step === "object" && Object.hasOwn(ROW_OF, step.step) ? step : { step: "note" };
  // A CI step of checks the stage ran itself (session.mjs validationLoop's `dispatched` flag, workValidation's path checks),
  // or the required checks' result already green on the head, used as its validation (`proven`, #1222).
  const kind = s.step === "ci" && s.crossOs === true ? "crossOs" : s.step === "ci" && s.pathCheck === true ? "pathChecks" : s.step === "ci" && s.proven === true ? "proven" : s.step === "work" && s.rebase === true ? "rebased" : ROW_OF[s.step];
  // `aside`: a line the stage wrote beside a step that runs (a drift advisory mid-pass, a CI result while the reviewer
  // runs). A GitHub wait can take the Now row without splitting the step it interrupted.
  const e = { kind, t, start: time(s.start) ?? t, end: time(s.end), sha: sha7(s.sha), pass: s.pass !== false, aside: s.aside === true };
  // Git LFS files the agent asked for during the step (#1074, lfs-request.mjs): files, and bytes downloaded of the total.
  if (count(s.lfsAsked) > 0) Object.assign(e, { lfsAsked: count(s.lfsAsked), lfsDone: bytes(s.lfsDone), lfsTotal: bytes(s.lfsTotal) });
  if (s.step === "github") return { ...e, aside: true, host: text(s.host), code: text(s.code), quota: text(s.quota), resetAt: time(s.resetAt), since: time(s.since) ?? e.start };
  switch (s.step) {
    case "setup":
      checkoutFields(e, s);
      break;
    case "edit":
      e.kept = s.kept === true;
      break;
    case "work":
      Object.assign(e, { model: modelId(s.model), freshAfterFail: s.freshAfterFail === true, counts: s.pass !== false });
      // A send-back's conflict pass (worker.mjs): the branch it merged and the files that conflicted, and its effort.
      if (s.rebase === true) Object.assign(e, { base: text(s.base, 100), files: pathList(s.files), conflicted: count(s.count), effort: effortWord(s.effort) });
      break;
    case "conflict":
      Object.assign(e, { base: text(s.base, 100), files: pathList(s.files), conflicted: count(s.count), model: modelId(s.model), effort: effortWord(s.effort), counts: true });
      break;
    case "drift":
      Object.assign(e, { verdict: code(s.verdict?.replace?.(/_/g, "-")), model: modelId(s.model) });
      break;
    case "ci":
      Object.assign(e, { wait: s.wait === true, counts: s.wait === true, outcome: code(s.outcome), red: code(s.red), check: text(s.check, 200), clause: text(s.clause, 300), minutes: count(s.minutes), result: text(s.result, 300), late: s.late === true });
      Object.assign(e, baseWaitFields(s));
      // A line that begins a CI round is no wait of its own: its row's Took is the waits'.
      if (s.begin === true) e.end = e.start;
      break;
    case "commands":
      // `red`: a red of the commands that is the default branch's, or could not be judged (#1103); it is no run of them.
      Object.assign(e, { commands: count(s.commands), red: code(s.red), counts: !s.red, ...baseWaitFields(s) });
      // One command the stage ran on the machine (#1221, session.mjs validationLoop localStep): a row of its own.
      Object.assign(e, { command: clean(s.command, 200), hungMs: count(s.hungMs), regeneration: s.regeneration === true, outcome: code(s.outcome) });
      break;
    case "triage":
      Object.assign(e, { outcome: code(s.outcome), jobs: Array.isArray(s.jobs) ? s.jobs.map((j) => clean(j, 100)).filter(Boolean).slice(0, 10) : [], counts: true });
      break;
    case "fix":
      Object.assign(e, { check: text(s.check, 200), why: code(s.why), denied: text(s.denied, 300), capped: text(s.capped, 40), counts: s.pass !== false });
      break;
    case "handoff":
      break;
    case "scope":
      Object.assign(e, { files: count(s.files), answer: s.answer === true });
      break;
    case "review":
      Object.assign(e, { model: modelId(s.model), bug: s.bug === true, counts: true });
      break;
    case "queue":
      Object.assign(e, { state: code(s.state), cancelled: text(s.cancelled), limit: text(s.limit), unsure: !!s.unsure });
      break;
    case "thirdParty":
      Object.assign(e, { reviewed: logins(s.reviewed), missing: logins(s.missing), waiting: logins(s.waiting), until: time(s.until), minutes: count(s.minutes), failed: text(s.failed, 200) });
      break;
    case "answer":
      Object.assign(e, { comments: count(s.comments), thirdParty: count(s.thirdParty), decisions: count(s.decisions), question: s.question === true, queue: s.queue === true, freshAfterFail: s.freshAfterFail === true, counts: s.pass !== false });
      break;
    case "check":
      Object.assign(e, { tests: tally(s.tests), judged: tally(s.judged), open: Array.isArray(s.open) ? s.open.map((x) => clean(x, 200)).filter(Boolean).slice(0, 5) : [], again: count(s.again), verdicts: Array.isArray(s.verdicts) ? s.verdicts.slice(0, 20).map((v) => ({ place: clean(v?.place, 200) ?? "?", verdict: code(String(v?.verdict ?? "").replace(/_/g, "-")) })) : [] });
      break;
    case "comments":
      e.count = count(s.count);
      break;
    default:
      e.line = text(line, 2000);
  }
  return e;
}

/** A pass record's row kind, by its label (usage.mjs passKind; `decision` records are the AI judge's row). */
export function passRow(p, { rebase = false } = {}) {
  if (p?.decision) return "judge";
  const label = typeof p?.label === "string" ? p.label : "";
  if (label === "answer-scope" || /-scope-\d+$/.test(label)) return "scope";
  const kind = passKind(label);
  if (kind === "work") return rebase ? "rebased" : "build";
  return kind ?? "wrapup";
}

function currentStep(steps, ended, snap, stageRebase) {
  // The AI step whose run the live snapshot shows running (session.mjs liveActivity: its pass started, not yet ended),
  // open whatever earlier pass of it ended: a rerun after a usage limit, a busy provider, a refused resume, a background
  // command.
  const rerun = snap?.snap && snap.snap.ended === false ? steps.findLast((e) => AI.has(e.kind) && e.pass !== false) : null;
  const timed = (e) => e.kind === "github" || e.step?.wait === true || e.step?.span === true;
  // When a step closed: an AI step at its run's recorded end, a wait or a span at its own; null while it is open, or
  // for a step that is no span at all.
  const closedAt = (e) => {
    if (e === rerun) return null;
    if (AI.has(e.kind)) {
      const p = e.pass !== false ? ended.find((x) => passRow(x, { rebase: stageRebase }) === e.kind && Date.parse(x.started) >= e.t - 1000) : null;
      return p ? Date.parse(p.ended) : null;
    }
    return timed(e) && Number.isFinite(e.end) ? e.end : null;
  };
  const open = (e) => (AI.has(e.kind) ? e.pass !== false && closedAt(e) === null : timed(e) && !Number.isFinite(e.end));
  const inProgress = (c) => !!c && !c.aside && closedAt(c) === null;
  const last = steps.findLast((e) => e.kind !== "github");
  return steps.findLast((e) => e.kind === "github" && open(e)) ?? steps.findLast(open) ?? (inProgress(last) ? last : null);
}

/**
 * The card's data (pure): `{stage, name, subject, issue, started, now, crosses, zone, exit, live, rows, current, snap,
 * snapNow, spend, parts, unknown}`. `name` is null while a work stage's kind is `pending`. `current` is the Now row's step, with `since`, the time its row shows: its own, or
 * that of the first line that began it. `lines`: [t, text, step] as the stage wrote them (a `logOnly` step only appears
 * in the full log); `passes`: the
 * stage's ended AI runs (harness.mjs stagePasses' records, else the ledger line's entries), each with its label, its
 * dollars, its runs of unknown cost, its start and end; `snap`: the running pass's activity (logic.mjs harnessActivity)
 * and its model, for the Now row. A row: {kind, t, events, passes, count, took (ms, null when nothing recorded an end),
 * spans, usd (null: no AI ran), unknown, cents}.
 */
export function progressData({ stage, subject = null, issue, started, now, lines = [], exit = null, live = true, spend = null, parts = null, passes = [], snap = null, rebase = false, pending = false, commit = null, held = [], zone = timeZone().zone }) {
  const events = lines.filter(([, , step]) => step?.logOnly !== true).map(([t, line, step]) => ({ ...stepOf(step, t, line), step }));
  const end = events.find((e) => e.step?.step === "exit");
  const steps = events.filter((e) => e.step?.step !== "exit");
  // Running: the Now row is the last step still open (a span with no end yet; an AI step no ended run of its kind has
  // closed, or whose run is running again), else the last step written when it is still in progress: not closed itself,
  // and no line written beside a step (`aside`). A closed step is never the Now row; with none in progress there is none.
  // A rebase stage: the stage says so (progress.rebaseStage), or its conflict pass's step does (a send-back's, worker.mjs).
  const stageRebase = rebase || steps.some((e) => e.kind === "rebased");
  const ended = (passes || []).filter((p) => p && !p.noRun && Number.isFinite(Date.parse(p.ended)));
  const current = live && !exit ? currentStep(steps, ended, snap, stageRebase) : null;
  // The rows, ordered by their first time (a step's line, else its first AI run's start): steps of one kind fold into
  // one row only while consecutive, and one written after a step of another kind opens a row of its own, at its own
  // time (a line beside a step, `aside`, opens none and ends no run). The AI judge's calls and the wrap-up, which no
  // line writes, have one row each; the Now row follows them all.
  const rows = [];
  const rowFor = (kind, t, fresh = false) => {
    let r = fresh ? null : rows.findLast((x) => x.kind === kind);
    if (!r) rows.push((r = { kind, t, events: [], passes: [] }));
    return r;
  };
  // The lines that began the wait in progress (a CI round's first line, `begin`) are that wait's own: they are in the Now
  // row with it, from the first one's time, never a finished row of their own above it (#617: one wait, one row). Once
  // the wait ends, they are in its row as before.
  const began = [];
  if (current?.step?.wait === true) {
    const same = steps.filter((e) => e.kind === current.kind);
    for (let i = same.indexOf(current) - 1; i >= 0 && same[i].step?.begin === true; i -= 1) began.unshift(same[i]);
  }
  let lastKind = null;
  for (const e of steps) {
    // Each step of local validation (#1221: a command run on the machine, a red of the commands) is a row of its own.
    if (e !== current && !began.includes(e)) rowFor(e.kind, e.t, !e.aside && (lastKind !== e.kind || e.kind === "commands")).events.push(e);
    if (!e.aside) lastKind = e.kind;
  }
  // A CI wait runs from the line that began its round (`begin`: the validation pass that waits) to the checks' result,
  // as the Now row's does while it runs.
  for (const r of rows.filter((x) => WAITS.has(x.kind))) {
    let from = null;
    for (const e of r.events) {
      if (e.step?.begin === true) from ??= e.t;
      else {
        if (e.step?.wait === true && from !== null && time(e.step.start) === null) e.start = from;
        from = null;
      }
    }
  }
  for (const p of (passes || []).filter((x) => x && !x.noRun)) {
    const at = Date.parse(p.started);
    const kind = passRow(p, { rebase: stageRebase });
    const of = rows.filter((x) => x.kind === kind);
    // Its step's row: the last of its kind written by its start; else a row of its kind no line wrote (the AI judge's,
    // the wrap-up's); else a row of its own.
    const r = (Number.isFinite(at) ? of.findLast((x) => x.t <= at + 1000) : of.at(-1)) ?? of.find((x) => !x.events.length) ?? rowFor(kind, Number.isFinite(at) ? at : now, true);
    if (Number.isFinite(at) && at < r.t) r.t = at;
    r.passes.push(p);
  }
  const all = rows.sort((a, b) => a.t - b.t);
  const waits = steps.filter((e) => e.kind === "github" && e.end !== null).map((e) => [e.start, e.end]);
  for (const r of all) {
    r.count = r.kind === "judge" ? r.passes.reduce((n, p) => n + (count(p.calls) || 1), 0) : r.events.filter((e) => e.counts).length;
    // Took: AI runs from their records; any other step from its own recorded span. Nothing recorded: null.
    r.spans = (r.passes.length ? r.passes.map((p) => [Date.parse(p.started), Date.parse(p.ended)]) : r.events.map((e) => [e.start, e.end])).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a);
    if (waits.length && r.kind !== "github") r.spans = r.spans.flatMap(([a, b]) => less(a, b, waits));
    r.took = r.kind === "judge" || !r.spans.length ? null : unionMs(r.spans);
    const priced = r.passes.filter((p) => typeof p.usd === "number");
    r.usd = r.passes.length ? priced.reduce((s, p) => s + p.usd, 0) : null;
    r.unknown = r.passes.reduce((n, p) => n + (count(p.usdUnknown) || (typeof p.usd === "number" ? 0 : 1)), 0);
    // A pass through a bring-your-own-key provider (`byok`) names a model id the provider owns: never shown.
    const own = r.passes.find((p) => p.model && !p.decision && p.byok !== true);
    r.model = modelId(own?.model) ?? r.events.findLast((e) => e.model)?.model ?? null;
    // The reasoning effort its AI run ran at (the pass's record, as the ledger's `e`), else the one its step asked for.
    r.effort = effortWord(own?.effort) ?? r.events.findLast((e) => e.effort)?.effort ?? null;
  }
  const cents = centsOf(all.map((r) => r.usd));
  all.forEach((r, i) => (r.cents = cents[i]));
  const n = parts?.usdUnknown ?? 0;
  const running = parts?.running ? Math.min(parts.usdRunning ?? 0, n) : 0;
  const rebaseStage = stage === "work" && stageRebase;
  return {
    stage,
    rebaseStage,
    // `pending` (#1072): a running work stage that does not know yet whether it only rebases has no name, so no write
    // of its card names it wrongly (#617); one that ends before it knows is a Work stage.
    name: rebaseStage ? "Rebase" : pending && live && !exit ? null : (STAGE_NAMES[stage] ?? stage),
    subject,
    issue,
    started,
    now,
    zone,
    crosses: zoneDay(started, zone) !== zoneDay(now, zone),
    exit,
    end: end ? stepOf(end.step, end.t) : null,
    endStep: end?.step ?? null,
    live,
    rows: all,
    current: current ? { ...current, row: current.kind, since: current.since ?? began[0]?.t ?? current.t } : null,
    snap,
    // The running AI step's own activity: a snapshot only while its run has not ended, and only for an AI step.
    snapNow: current && AI.has(current.kind) && snap?.snap && !snap.snap.ended ? snap : null,
    spend,
    parts,
    unknown: { runs: n, running, why: parts?.usdUnknownWhy ?? [] },
    // The stage's latest commit in its checkout (#1018): {sha, at, subject}, or null.
    commit: commit && typeof commit.sha === "string" && Number.isFinite(commit.at) ? commit : null,
    // The spans GitHub held the card's writes (#1019): {from, to, why}, oldest first.
    held: (Array.isArray(held) ? held : []).filter((h) => Number.isFinite(h?.from) && Number.isFinite(h?.to)),
  };
}

/** A red the default branch shares (#727; a local command's, #1103), as its row says it: `e` its step. */
const BASE_RED = (e) => (e.waitOutside ? `${outsideFailure(e.waitJobs, e.waitShared, codeSpan)}; waiting for the default branch's head to move` : e.waitJobs?.length ? `fails the same way on the default branch; not this change: waiting for ${e.waitCommands ? "that branch's head to move" : "it to pass there"}` : "fails the same way on the default branch; not this change");
const UNJUDGED_RED = "could not tell whether the default branch fails the same way";

function setupDetails(ev) {
  const w = [];
  // Pendulum's own resume of a Block (reconcile.mjs ownResume): why this stage started with no person's go, by the
  // `resumed` record's cause (logic.mjs RESUME_REASONS).
  if (ev.some((e) => e.resumeCause)) w.push(resumeReason(ev.findLast((e) => e.resumeCause).resumeCause));
  if (ev.some((e) => e.first)) w.push("first clone on this machine");
  // What the stage's checkout step downloaded (#1072): all of it, or how much of it when the download ended short.
  if (ev.some((e) => e.checkout && e.lfsTotal > 0)) w.push(`${lfsWords(ev.findLast((e) => e.checkout && e.lfsTotal > 0))} of Git LFS files downloaded`);
  if (ev.some((e) => e.installFailed)) w.push("install failed; the agent finishes it");
  return w;
}

/** What a row's events say, in one clause (at most `max` characters), the stage's own words cut, never rewritten. */
function rowDetail(r, { at, max, data }) {
  const ev = r.events;
  const last = (f) => ev.findLast(f);
  const w = [];
  switch (r.kind) {
    case "setup":
      w.push(...setupDetails(ev));
      break;
    case "build":
    case "answer":
      if (ev.some((e) => e.freshAfterFail)) w.push("resume failed, started a new session");
      break;
    case "drift": {
      const v = last((e) => e.verdict)?.verdict;
      w.push(`AI judge flagged ${v === "looping" ? "possible looping" : "possible scope creep"}; advice only`);
      break;
    }
    case "edit":
      if (ev.some((e) => e.kept)) w.push("wording only, plan kept");
      break;
    case "ci":
    case "crossOs":
    case "pathChecks": {
      const wait = ev.findLastIndex((e) => e.wait);
      const red = ev.findLastIndex((e) => e.red);
      const sha = last((e) => e.sha)?.sha;
      const result = last((e) => e.result)?.result;
      if (red > wait || (red >= 0 && wait < 0)) {
        const e = ev[red];
        // A held red the stage's next pass fixed: with the review's comments when that pass answered them, else alone.
        const following = (kind) => Math.min(...eventsOf(data, kind).filter((a) => a.pass && a.t >= e.t).map((a) => a.t), data.current?.kind === kind && data.current.t >= e.t ? data.current.t : Infinity);
        const answered = following("answer") < following("fix");
        const words = { "late-start": `CI had not started; waited up to ${e.minutes} min`, "held-answer": `failed: ${codeSpan(e.check)}; ${answered ? "fixed while answering the review" : "fixed in the next step"}`, "held-next": `failed: ${codeSpan(e.check)}; fixed in the next step`, stuck: `CI did not finish: ${firstClause(e.clause)}`, "not-started": "CI did not start (GitHub's side)", base: BASE_RED(e), unjudged: UNJUDGED_RED, setting: `setting problem: ${e.clause}` }[e.red];
        if (words) w.push(words);
      } else if (result && r.kind !== "ci") w.push(result);
      else {
        const outcome = last((e) => e.outcome)?.outcome;
        // A failed round's failing check, from the fix that followed it.
        const failedCheck = outcome === "failed" ? [...data.rows.filter((x) => x.kind === "fix").flatMap((x) => x.events), ...(data.current?.kind === "fix" ? [data.current] : [])].find((e) => e.check && e.t >= ev.at(-1).t)?.check : null;
        const where = sha ? `${r.count > 1 ? "last " : ""}on \`${sha}\`` : "";
        if (outcome === "passed") w.push(`passed${where ? `${r.count > 1 ? ", " : " "}${where}` : ""}`);
        else if (outcome === "failed") w.push(failedCheck ? `failed: ${codeSpan(failedCheck)}` : `failed${where ? ` ${where}` : ""}`);
        else if (outcome === "finished") w.push(`finished${where ? ` ${where}` : ""}`);
        else if (where) w.push(where);
      }
      break;
    }
    case "proven": {
      const sha = last((e) => e.sha)?.sha;
      w.push(`already passed${sha ? ` on \`${sha}\`` : ""}; nothing run on the machine`);
      break;
    }
    case "commands": {
      const n = last((e) => e.commands)?.commands;
      if (n) w.push(many(n, "command"));
      const { outcome, hungMs } = last((e) => e.command) ?? {};
      if (outcome) w.push(hungMs ? `hung for ${minutesText(hungMs)}` : ({ passed: "passed", failed: "failed", "timed-out": "timed out", stopped: "stopped" }[outcome] ?? ""));
      // The red's end when the default branch shares it (#1103), in the CI row's words.
      const red = last((e) => e.red);
      if (red?.red === "base") w.push(BASE_RED(red));
      else if (red?.red === "unjudged") w.push(UNJUDGED_RED);
      break;
    }
    case "flake": {
      const said = { fix: "the change's; fixing", "flake-rerun": "a flake; failed jobs rerun", "flake-nofix": "a flake; no fix needed", cancelled: "a cancelled job is not a flake; fixing", off: "off", refused: "rerun not permitted", "rerun-once": "already rerun once", "not-rerunnable": "not rerunnable", "rerun-unchanged": "failed jobs rerun once" };
      const short = { fix: "the change's", "flake-rerun": "flake rerun", "flake-nofix": "flake, no fix needed", cancelled: "cancelled, not a flake", "rerun-green": "rerun passed", off: "off", refused: "rerun not permitted", "rerun-once": "already rerun once", "not-rerunnable": "not rerunnable", "rerun-unchanged": "failed jobs rerun once" };
      if (ev.length === 1) {
        const e = ev[0];
        w.push(e.outcome === "rerun-green" ? `rerun passed with no change: ${e.jobs.join(", ")}` : (said[e.outcome] ?? ""));
      } else {
        const by = new Map();
        for (const e of ev) by.set(short[e.outcome] ?? "checked", (by.get(short[e.outcome] ?? "checked") ?? 0) + 1);
        w.push([...by].map(([k, n]) => `${n} ${k}`).join(", "));
      }
      break;
    }
    case "fix": {
      const why = last((e) => e.why);
      const check = last((e) => e.check)?.check;
      const said = why && { rerun: "a fix changed nothing; failed jobs rerun", fresh: "a fix changed nothing; one more attempt in a new session", "no-fresh": `no further attempt: ${why.denied ?? ""}`, capped: `reached the ${why.capped ?? ""} limit; not checked`, unchanged: "the failure is unchanged", handover: "a fix asked about the hand-over the failure waits for", "no-progress": "the last fix made no progress", scope: "a fix touched build or CI files outside the plan; put back" }[why.why];
      if (said && ev.indexOf(why) > ev.findLastIndex((e) => e.check)) w.push(said);
      else if (check) w.push(`last failure: ${codeSpan(check)}`);
      break;
    }
    case "handoff": {
      const sha = last((e) => e.sha)?.sha;
      w.push(sha ? `CI on \`${sha}\` still running` : "CI still running");
      break;
    }
    case "scope": {
      const files = ev.reduce((n, e) => n + (e.files || 0), 0);
      w.push(files ? `${many(files, "build or CI file")} put back` : "build or CI files put back");
      break;
    }
    case "review":
      if (ev.some((e) => e.bug)) w.push("bug pass");
      break;
    case "queue": {
      const e = last((e) => e.state);
      const cause = queueRedCause(e);
      const said = { fixing: `${cause}; one fix`, requeued: "not this change; queued again", superseded: "not read: the branch moved on", pending: "read again by the next review", blocked: `${cause}; Blocked` }[e?.state];
      if (said) w.push(said);
      break;
    }
    case "outside": {
      const e = ev.at(-1);
      if (e?.waiting?.length) w.push(`waiting for ${e.waiting.join(", ")} until ${e.until ? at(e.until) : "?"}`);
      else if (e?.failed) w.push(`could not wait: ${e.failed}; went on`);
      else {
        if (e?.reviewed?.length) w.push(`${e.reviewed.join(", ")} reviewed`);
        if (e?.missing?.length) w.push(`${e.missing.join(", ")} did not review within ${e.minutes} min; went on`);
      }
      break;
    }
    case "check": {
      const sum = (k) => ev.reduce((a, e) => (e[k] ? { a: a.a + e[k].a, of: a.of + e[k].of, off: a.off + e[k].off } : a), { a: 0, of: 0, off: 0 });
      const tests = sum("tests");
      const judged = sum("judged");
      const parts = [];
      if (tests.of) parts.push(`${tests.a} of ${tests.of} ${tests.of === 1 ? "fix" : "fixes"} proven by tests`);
      if (judged.of) parts.push(`${judged.a} of ${judged.of} judged resolved`);
      const again = ev.reduce((n, e) => n + e.again, 0);
      if (again) parts.push(`${again} judged again`);
      const open = [...new Set(ev.flatMap((e) => e.open))];
      const not = judged.off;
      w.push(`${parts.join(", ")}${open.length ? `; still open: ${open.map((p) => codeSpan(p)).join(", ")}` : ""}${not ? `; ${not} not judged` : ""}`);
      break;
    }
    case "github":
      w.push(ev.map((e) => `${at(e.start)} – ${at(e.end)}`).join(", "));
      break;
    case "comments":
      w.push("nothing asked; the merge goes on");
      break;
    case "note":
      w.push(ev.at(-1)?.line ?? "");
      break;
    default:
      break;
  }
  // The Git LFS files the agent asked for in this row's steps (#1074): their count, and their download in lfsWords' terms.
  const asked = ev.filter((e) => e.lfsAsked > 0);
  if (asked.length) {
    const sum = (k) => asked.reduce((n, e) => n + (e[k] ?? 0), 0);
    const size = lfsWords({ lfsDone: sum("lfsDone"), lfsTotal: sum("lfsTotal") });
    w.push(`${sum("lfsAsked")} Git LFS file(s) fetched on request${size ? `, ${size} downloaded` : ""}`);
  }
  return clip(w.filter(Boolean).join("; "), max);
}

/** A row's name in its Step cell, with its count and its model. */
function rowName(r) {
  const [name] = ROWS[r.kind];
  const ev = r.events;
  let base = name;
  if (r.kind === "conflict" || r.kind === "rebased") {
    const b = ev.findLast((e) => e.base)?.base;
    base = conflictWords(ev) ?? (r.kind === "conflict" && b ? `Resolved a conflict with ${codeSpan(b)}` : base);
  }
  if (r.kind === "answer") {
    const comments = ev.reduce((n, e) => n + e.comments, 0);
    const third = ev.reduce((n, e) => n + e.thirdParty, 0);
    const decisions = ev.reduce((n, e) => n + e.decisions, 0);
    const question = ev.some((e) => e.question);
    const sha = ev.findLast((e) => e.sha)?.sha;
    if (comments) base = `Answered ${many(comments, "review comment")}${third ? ` (${third} from an outside reviewer)` : ""}${question ? " and your answer" : ""}${sha ? ` and the failed CI on \`${sha}\`` : ""}`;
    else if (decisions) base = `Applied ${many(decisions, "maintainer decision")}`;
    else if (question) base = "Applied your answer";
    else if (sha) base = `Fixed the failed CI on \`${sha}\``;
    else base = "Answered the review";
  }
  if (r.kind === "comments") {
    const n = ev.reduce((a, e) => a + e.count, 0);
    base = `Read ${many(n, "new comment")}`;
  }
  const command = r.kind === "commands" ? ev.find((e) => e.command) : null;
  if (command) base = `${name}: ${command.regeneration ? "regeneration " : ""}${codeSpan(command.command)}`;
  const shown = COUNTED.has(r.kind) || r.kind === "judge" ? r.count : 0;
  // A conflict pass's effort beside its model: rebase_effort may set it apart from the worker's.
  const effort = r.effort && ["rebased", "conflict"].includes(r.kind) ? ` at ${r.effort}` : "";
  return `${base}${shown > 1 || (r.kind === "judge" && shown) ? ` ×${shown}` : ""}${r.model && ["build", "rebased", "conflict", "review", "answer"].includes(r.kind) ? ` · ${modelName(r.model)}${effort}` : ""}`;
}

/**
 * A row's conflicted files (the last of its steps that names any): `{files, n}`, the names (at most 100) and how many
 * conflicted (its `count`, else the names'); `n` 0 for none.
 */
const conflictedOf = (ev) => {
  const e = ev.findLast((x) => x.files?.length);
  return e ? { files: e.files, n: Math.max(e.conflicted, e.files.length) } : { files: [], n: 0 };
};

/**
 * A conflict pass's row name from its steps' recorded facts (the branch merged in, the files that conflicted), never the
 * agent's words: "Resolved conflicts with `main` in `a.js`", "... in 3 files: `a`, `b`, `c`", "... in 5 files: `a`, `b`,
 * `c` and 2 more". null when its steps name no files (a rerun's own step).
 */
function conflictWords(ev) {
  const { files, n } = conflictedOf(ev);
  if (!n) return null;
  const b = ev.findLast((e) => e.base)?.base;
  const shown = files.slice(0, FILES_SHOWN).map((f) => codeSpan(f));
  const list = n > shown.length ? `${shown.join(", ")} and ${n - shown.length} more` : shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0];
  return `Resolved conflicts${b ? ` with ${codeSpan(b)}` : ""} in ${n > 1 ? `${n} files: ` : ""}${list}`;
}

/**
 * A delivered rebase stage's headline state when its conflict pass ran: what Pendulum did, from the rebased row's facts
 * ("Merged `main`, resolved conflicts in 3 files"); null for a clean rebase (no conflict pass), which keeps its name.
 */
function mergedWords(d) {
  if (!d.rebaseStage || d.exit !== "delivered") return null;
  const ev = d.rows.filter((r) => r.kind === "rebased").flatMap((r) => r.events);
  const { n } = conflictedOf(ev);
  if (!n) return null;
  const b = ev.findLast((e) => e.base)?.base;
  return `Merged ${b ? codeSpan(b) : "the default branch"}, resolved conflicts in ${many(n, "file")}`;
}

/** How a CI row's waits ended, from its steps: `red` (a red that stands, or a failed round), else the last outcome; null for none. */
function waitEnd(r) {
  const ev = r.events;
  const wait = ev.findLastIndex((e) => e.wait);
  const red = ev.findLastIndex((e) => e.red && e.red !== "late-start");
  if (red >= 0 && red > wait) return ev[red].outcome ?? "red";
  const outcome = ev.findLast((e) => e.outcome)?.outcome ?? null;
  return outcome === "failed" ? "red" : outcome;
}

/** Spans (ms pairs) with the overlapping ones merged, in time order. */
function merged(spans) {
  const out = [];
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (out.length && a <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * A row in the timeline chart: its section's name as its table row's (`name`, then `tail`: a CI wait's how it ended,
 * `CI · red`, `CI · passed`; an AI row's model), and its bars, one per recorded span (overlapping spans as one): an AI
 * run amber (`active`) with its cost, a wait or any other step grey (`done`), a CI wait that ended red red (`crit`).
 */
function chartRow(r, waits) {
  const end = WAITS.has(r.kind) ? waitEnd(r) : null;
  const name = WAITS.has(r.kind) ? WAIT_NAMES[r.kind] : `${ROWS[r.kind][0]}${COUNTED.has(r.kind) && r.count > 1 ? ` ×${r.count}` : ""}`;
  const tail = WAITS.has(r.kind) ? (end ? ` · ${end}` : "") : r.model && AI.has(r.kind) ? ` · ${clip(modelName(r.model), SECTION_MODEL_MAX)}` : "";
  let bars;
  if (r.passes.length) {
    const tag = AI.has(r.kind) ? "active" : "done";
    bars = r.passes.map((p) => ({ start: Date.parse(p.started), end: Date.parse(p.ended), label: typeof p.usd === "number" && p.usd >= 0.005 ? `· ${moneyText(p.usd)}` : "", tag }));
  } else if (WAITS.has(r.kind)) {
    const lastWait = r.events.findLast((e) => e.wait);
    bars = r.events.filter((e) => e.wait).map((e) => ({ start: e.start, end: e.end, tag: (e === lastWait ? end === "red" : e.outcome === "failed") ? "crit" : "done" }));
  } else {
    bars = merged(r.spans).map(([start, end]) => ({ start, end, tag: "done" }));
  }
  bars = bars.filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end) && b.end > b.start);
  if (waits.length && WAITS.has(r.kind)) bars = bars.flatMap((b) => less(b.start, b.end, waits).map(([start, end]) => ({ ...b, start, end })));
  return { name, tail, bars };
}

/**
 * The chart's sections from its rows: each named `name` + `tail`, a name that repeats numbered before its tail
 * ("CI 1 · red", "Fixed CI 2 · Opus 5.5": Mermaid merges sections of one name), cut to SECTION_MAX.
 */
function chartSections(rows) {
  const waits = rows.find((r) => r.kind === "github")?.spans ?? [];
  const drawn = rows.map((r) => chartRow(r, waits)).filter((r) => r.bars.length);
  const seen = new Map();
  for (const r of drawn) seen.set(r.name + r.tail, (seen.get(r.name + r.tail) ?? 0) + 1);
  const n = new Map();
  return drawn.map((r) => {
    const k = (n.get(r.name + r.tail) ?? 0) + 1;
    n.set(r.name + r.tail, k);
    return { section: clip(`${r.name}${seen.get(r.name + r.tail) > 1 ? ` ${k}` : ""}${r.tail}`, SECTION_MAX), bars: r.bars };
  });
}

/** A row's cost cell: its AI runs' known cents and runs of unknown cost; "—" when no AI ran in it. */
const costCell = (r) => ((r.usd === null || r.usd === 0) && !r.unknown ? "—" : cellCost(r.cents ? r.cents / 100 : (r.usd ?? 0), r.unknown));

/**
 * The Now row's record (`<!-- pendulum:now {step, since} -->`, logic.mjs recordLine), which progressBody writes and
 * `pendulum status` reads (status.mjs progressNowOf): the row's words and its step's start in UTC, to the second (left
 * out when unknown). "" for none.
 */
export const nowRecord = (now) => (now ? `\n${recordLine("now", { step: now.step, ...(Number.isFinite(now.since) ? { since: new Date(now.since).toISOString().replace(/\.\d+Z$/, "Z") } : {}) })}` : "");

/**
 * The running stage's kind record (`<!-- pendulum:stage {kind} -->`, logic.mjs recordLine), which progressBody writes
 * while the stage runs and its kind is known, and `pendulum status` reads (status.mjs progressNowOf). "" for none.
 */
export const stageRecord = (kind) => (kind ? `\n${recordLine("stage", { kind })}` : "");

/** The words of the Now row's step, its model and what its agent last reported. */
function nowWords(d) {
  const c = d.current;
  if (c.kind === "github") return githubWaitText(c, (t) => clockText(t, { zone: d.zone, date: zoneDay(t, d.zone) !== zoneDay(d.now, d.zone) }));
  // The stage's first step names itself: its checkout is prepared, with the Git LFS download's size once known (#1072).
  const lfs = c.checkout ? lfsWords(c) : null;
  // A conflict pass names the branch it merged and how many files conflicted, and its effort beside its model.
  const resolving = (c.kind === "rebased" || c.kind === "conflict") && c.files?.length ? `resolving conflicts${c.base ? ` with ${codeSpan(c.base)}` : ""} in ${many(conflictedOf([c]).n, "file")}` : null;
  const doing = c.checkout ? `preparing the checkout${lfs ? ` · downloading Git LFS files, ${lfs}` : ""}` : c.command ? `${ROWS[c.kind][1]}: ${c.regeneration ? "regeneration " : ""}${codeSpan(c.command)}` : (resolving ?? ROWS[c.kind][1]);
  const named = d.snapNow?.model ? modelName(d.snapNow.model) : c.model ? modelName(c.model) : null;
  const model = named && resolving && c.effort ? `${named} at ${c.effort}` : named;
  const s = d.snapNow?.snap;
  // What the step's agent last reported (its run's activity snapshot), else how long the step has run. An ended run's
  // snapshot is never the Now row's: its step is closed. A turn that ended on background work names what it waits on (#920).
  const state = (x) => (x.waiting ? `waiting on ${clean(waitingText(x), 300)}` : x.idleMin === 0 || x.idleMin === null ? "active now" : `last activity ${x.idleMin} min ago`);
  const activity = s ? `${s.elapsedMin} min, ${many(s.turns, "turn")}, ${many(s.toolCalls, "tool call")}, ${state(s)}` : minutesText(Math.max(0, d.now - c.since));
  const where = WAITS.has(c.kind) && c.sha ? ` on \`${c.sha}\`` : "";
  return `${doing}${where}${model ? ` · ${model}` : ""} · ${activity}`;
}

/**
 * The card's markdown (pure), from progressData's arguments and: `status` (the live line: the Now row's words before
 * the stage's first step), `ran` (choice.mjs ranWith), `harness`, `runId`, `runUrl`, `where` (`actions`,
 * `sandbox`, `local`), `detailMax` (the Step cells' clause: DETAIL_MAX, SHORT_DETAIL near the limit), `chart` (false: no
 * timeline chart), `explain` (false: Run details without its explanatory sentences), `table` (false: no table, near
 * GitHub's limit), `notes` (Run details' lines the
 * reporter adds: the ledger cut). Returns `{card, details, chart, now, kind}`: the headline, action line and table; Run
 * details' own lines (the Full log goes after them, progressBody); the timeline chart's block ("" for none); the Now
 * row's `{step, since}` (null for none), whose record progressBody writes (nowRecord); the running stage's kind
 * (`work`, `compare`, `rebase`, `review`, `merge`; null when ended or not known yet), whose record progressBody writes (stageRecord).
 */
export function progressCard({ status = "", ran = null, harness = null, runId = null, runUrl = null, where = "local", detailMax = DETAIL_MAX, chart = true, explain = true, table: showTable = true, notes = [], ...args }) {
  const d = progressData(args);
  const at = (t) => clockText(t, { zone: d.zone, abbr: false, date: d.crosses });
  const atZ = (t) => clockText(t, { zone: d.zone, date: d.crosses });
  const running = d.live && !d.exit;
  const u = d.unknown;
  const usd = d.spend;
  const byBilling = d.parts?.usdByBilling;
  // Line 1: badge and state, where, how long, the cost.
  const merged = mergedWords(d);
  const state = merged ? `${stateBadge(d.exit)} ${merged}` : !d.live ? `✅ ${d.name}` : d.name === null ? `${stateBadge(d.exit)} Starting` : `${stateBadge(d.exit)} ${d.name} ${stateWords(d.exit)}`;
  const target = d.subject ? d.subject.label : `issue #${d.issue}`;
  const wall = d.now - d.started;
  const cost = usd === null ? "" : running ? ` · **${moneyText(usd)}** so far` : ` · **${cellCost(usd, u.runs)}**`;
  const line1 = `**${state}** · ${target} · ${running ? `${minutesText(wall)} so far` : minutesText(wall)}${cost}`;
  // Line 2: times, what the dollars are, the runs of unknown cost.
  const basis = usd === null ? "" : basisText(usd, byBilling);
  const rest = u.runs - u.running;
  const unknownWords = [...(running && u.running ? [`${many(u.running, "AI run")} ${u.running === 1 ? "has" : "have"} not reported a cost yet`] : []), ...(usd !== null && rest > 0 ? [`plus ${many(rest, "AI run")} of unknown cost${u.why.length ? ` (${causesShort(u.why)})` : ""}`] : [])];
  const times = running ? `Started ${atZ(d.started)} · updated ${atZ(d.now)}` : d.live ? `${at(d.started)} – ${atZ(d.now)}` : atZ(d.now);
  const line2 = [times, basis, ...unknownWords].filter(Boolean).join(" · ");
  const head = [line1, line2];
  // The stage's latest commit, pushed or not (#1018): what it last finished, and when.
  // When GitHub held this card's writes, and why (#1019): a stalled card is not read as a stalled stage. The last three.
  for (const h of d.held.slice(-3)) head.push(`GitHub writes held ${at(h.from)} to ${atZ(h.to)}${clean(h.why, 80) ? ` (${clean(h.why, 80)})` : ""}`);
  if (d.commit) head.push(`Latest commit ${codeSpan(d.commit.sha)} at ${atZ(d.commit.at)}${clean(d.commit.subject, 200) ? `: ${plainText(clip(clean(d.commit.subject, 200), 120))}` : ""}`);
  if (d.exit === "stopped" && clean(d.endStep?.reason, 300)) head.push(plainText(clean(d.endStep.reason, 300)));
  // A send-back's rebase: which rebase of the Objective it was, and all its rebases' cost (session.mjs rebaseExitLine).
  const rebaseLine = clean(d.endStep?.rebase, 300);
  if (rebaseLine) head.push(plainText(`${rebaseLine[0].toUpperCase()}${rebaseLine.slice(1)}`));
  // The action line, for the states that need a person, and why.
  const act = actionLines(d, atZ);
  if (act.length) head.push("", ...act);
  // The table: the rows in time order, the Now row while running, the Total once ended.
  const rows = d.rows.map((r) => {
    const detail = rowDetail(r, { at, max: detailMax, data: d });
    return `| ${at(r.t)} | ${tableCell(`${rowName(r)}${detail ? ` · ${detail}` : ""}`, 400)} | ${r.took === null ? "—" : durationText(r.took)} | ${costCell(r)} |`;
  });
  // The Now row, last: the step in progress; "starting" before any step; none between steps. Its words and its step's
  // start are also `now`, the record progressBody writes (nowRecord) and `pendulum status` reads.
  let now = null;
  if (running && d.current) {
    now = { step: nowWords(d), since: d.current.since };
    rows.push(`| ${at(d.current.since)} | **Now:** ${tableCell(now.step)} | running | ${AI.has(d.current.kind) && d.current.pass !== false ? "when it ends" : "—"} |`);
  } else if (running && !d.rows.length) {
    now = { step: clean(status, 400) ?? "starting", since: null };
    rows.push(`| ${at(d.started)} | **Now:** ${tableCell(now.step)} | running | — |`);
  }
  // Once ended, the stage's time no step's recorded start and end covers is a row of its own (its start-up before the
  // first step, and the steps with no Took), so with no steps overlapping the Took column adds up to the Total.
  if (!running && d.live) {
    const other = wall - unionMs(d.rows.filter((r) => r.took !== null).flatMap((r) => r.spans).map(([a, b]) => [Math.max(a, d.started), Math.min(b, d.now)]));
    if (other >= 500) rows.push(`| | Other time · start-up and steps with no Took | ${durationText(other)} | — |`);
    rows.push(`| | **Total** | **${durationText(wall)}** | **${usd === null ? "—" : cellCost(usd, u.runs)}** |`);
  }
  const table = !showTable ? ["", "The steps are in Run details' Full log: this comment is near GitHub's size limit."] : rows.length ? ["", "| Time | Step | Took | Cost |", "| :-- | :-- | --: | --: |", ...rows] : [];
  // The timeline chart: at the end only, with three or more rows that took a recorded time, one section per row in the
  // table's order (chartRow).
  const timed = d.rows.filter((r) => r.took !== null && r.spans.length);
  const gantt = chart && !running && timed.length >= 3 ? ganttChart(chartSections(timed), { zone: d.zone, days: d.crosses, leftPadding: SECTION_PAD, width: CHART_WIDTH }) : null;
  const chartBlock = gantt ? `<details><summary>Timeline chart</summary>\n\n${gantt}\n\nEvery bar's figures are in the table above.\n\n</details>` : "";
  // The stage's kind while it runs (stageRecord): "rebase" for a work stage that only rebases (progressData's
  // `rebaseStage`), else its stage; null once it ends, or while a work stage does not know yet whether it only rebases.
  const kind = running && d.name !== null ? (d.rebaseStage ? "rebase" : d.stage) : null;
  return { card: [...head, ...table].join("\n"), details: runDetails(d, { ran, harness, runId, runUrl, where, explain, notes, at }), chart: chartBlock, now, kind };
}

/**
 * Whether the stage ran a pass at the rebase passes' effort (choice.mjs stageEfforts): a conflict pass (a row of its own,
 * or the Now row), or a fix pass of a rebase stage. Only then do Run details name the rebase passes' effort.
 */
const rebasePassRan = (d) => [...d.rows, ...(d.current ? [{ kind: d.current.kind, passes: [d.current] }] : [])].some((r) => r.kind === "rebased" || r.kind === "conflict" || (d.rebaseStage && r.kind === "fix" && r.passes.length > 0));

/** Every step of `kind` in the card's rows, in time order. */
const eventsOf = (d, kind) => d.rows.filter((r) => r.kind === kind).flatMap((r) => r.events);

/** The action line (a blockquote) for Blocked, Question, paused and waiting: what to do, then why. [] for the rest. */
function actionLines(d, atZ) {
  const s = d.endStep;
  const why = (r) => {
    const first = (clean(r, 2000) ?? "").split(/(?<=[.!?])\s/)[0];
    return plainText(clip(first, 300));
  };
  if (d.exit === "blocked") {
    const todo = s?.next === "none" ? "a resume or a restart does not get past this; the Blocked notice on this issue says why." : `fix the cause below, then ${resumeHow(d.issue)}. The Blocked notice on this issue has the full steps.`;
    return [`> **What to do:** ${todo}`, ">", `> **Why:** ${why(s?.reason)}`];
  }
  if (d.exit === "question") {
    const todo = s?.whole ? `${WHOLE_ANSWER}.` : s?.form === "pr" && s.pr ? `answer in a comment on this issue or PR #${s.pr}, then mark PR #${s.pr} ready. Pendulum goes on from where it stopped.` : "answer the question in a comment on this issue. Pendulum goes on from where it stopped.";
    // A short form (#1225): it says where the Question is whole, the PR it is asked on or the Question comment.
    const whole = s?.form === "pr" && s.pr ? `on PR #${s.pr}` : "in the Question comment on this issue";
    return [`> **What to do:** ${todo}`, ">", `> **Question:** ${plainText(clip((clean(s?.reason, 2000) ?? "").replace(/^question:\s*/i, ""), 300))} (whole ${whole})`];
  }
  // Its loop's pause for the machine's memory (stop.mjs stagePause), its reason with the measure.
  if (d.exit === "paused" && s?.event === "memory") return ["> **What to do:** nothing; Pendulum goes on by itself once the machine's memory has room.", ">", `> **Why:** ${why(s.reason)}`];
  if (d.exit === "paused") return [`> **What to do:** nothing; Pendulum goes on when the usage limit resets${s?.resetAt ? ` at ${atZ(s.resetAt)}` : ""}.`];
  if (d.exit === "waiting") {
    const b = [...eventsOf(d, "ci"), ...eventsOf(d, "commands")].findLast((e) => e.red === "base" && e.waitJobs?.length);
    // A red outside the change (#1223): it passes on the default branch, so its head moving ends the wait.
    if (b?.waitOutside) return [`> **What to do:** ${outsideFailure(b.waitJobs, b.waitShared, codeSpan)}. ${b.waitJobs.length > 1 ? "They pass" : "It passes"} on ${b.base ? codeSpan(b.base) : "the default branch"}. Pendulum retries when that branch's head moves.`];
    // Local validation commands (#1103): no check says when they pass on the default branch, so its head moving ends the wait.
    if (b?.waitCommands) return [`> **What to do:** nothing here; ${b.waitJobs.map((j) => codeSpan(j)).join(", ")} ${b.waitJobs.length > 1 ? "fail" : "fails"} the same way on ${b.base ? codeSpan(b.base) : "the default branch"} (at ${b.baseSha ? codeSpan(b.baseSha) : "its head"}), so not this change's: fix ${b.waitJobs.length > 1 ? "them" : "it"} there. Pendulum goes on by itself when that branch's head moves.`];
    if (b) return [`> **What to do:** nothing; waiting for ${b.waitJobs.map((j) => codeSpan(j)).join(", ")} to pass on ${b.base ? codeSpan(b.base) : "the default branch"}'s head (failing there at ${b.baseSha ? codeSpan(b.baseSha) : "its last run"}, so not this change's). Pendulum goes on by itself then.`];
    const o = eventsOf(d, "outside").findLast((e) => e.waiting?.length);
    if (o) return [`> **What to do:** nothing; waiting for ${o.waiting.join(", ")} until ${o.until ? atZ(o.until) : "its bound"}.`];
    // Any other wait (#1518) says its own reason, such as the required checks a review waits on. Two account labels
    // wait on a person (account-wait.mjs): one of them comes off.
    const todo = s?.event === "account-labels" ? "remove one of the account labels; Pendulum goes on then." : "nothing; Pendulum goes on by itself.";
    return [`> **What to do:** ${todo}`, ...(clean(s?.reason) ? [">", `> **Why:** ${why(s.reason)}`] : [])];
  }
  return [];
}

/** Run details' own lines: the run, the models, the session, now, the unknown cost, the cost notes, the legend. */
function runDetails(d, { ran, harness, runId, runUrl, where, explain, notes, at }) {
  const out = [];
  const setups = eventsOf(d, "setup");
  const account = ran?.account ? ` · account ${codeSpan(ran.account)}` : "";
  const place = { actions: "on GitHub Actions", sandbox: "in the cloud sandbox", local: "on this machine" }[where] ?? "on this machine";
  const labels = ran?.labels?.length ? ` · chosen by ${ran.labels.map((l) => codeSpan(l)).join(", ")}` : "";
  if (runId) out.push(`- **Run:** ${runUrl ? `[${runId}](${runUrl})` : runId} ${place}${harness ? ` · agent ${AGENTS[harness] ?? harness}` : ""}${account}${labels}`);
  // A reviewer on another harness than the work's (#1050) says which.
  const reviewerOn = ran?.reviewerHarness && ran.reviewerHarness !== harness ? ` on ${AGENTS[ran.reviewerHarness] ?? ran.reviewerHarness}` : "";
  // Each role's model and reasoning effort as the stage set them (choice.mjs ranWith), the reviewer's as its calls ran
  // (session.mjs writeUsage: each model and effort when a rerun ran another); no effort: the harness's own.
  const one = (id, effort) => `${modelName(id)}${effort ? ` at ${plainText(effort)}` : ""}`;
  const reviewers = Array.isArray(ran?.reviewers) && ran.reviewers.length > 1 ? ran.reviewers.map((r) => one(r?.model, r?.effort)).join(eventsOf(d, "review").some((e) => e.bug) ? " and " : ", then ") : null;
  // The rebase and conflict passes run the worker's model, at their own effort where the repository sets one (rebase_effort).
  const models = ran ? [["worker", ran.worker, ran.effort], ...(ran.rebaseEffort && rebasePassRan(d) ? [["rebase passes", ran.worker, ran.rebaseEffort]] : []), ["sub-agents", ran.subagent, ran.subagentEffort], ["reviewer", ran.reviewer, ran.reviewerEffort]].filter(([, id]) => id).map(([k, id, effort]) => `${k} ${k === "reviewer" && reviewers ? reviewers : one(id, effort)}${k === "reviewer" ? reviewerOn : ""}`) : [];
  if (models.length) out.push(`- **Models:** ${models.join(" · ")}`);
  const session = setups.findLast((e) => e.session);
  if (session) out.push(`- **Session:** ${session.resumed ? "resumed" : "new"} (${plainText(session.session.replace(/^fresh \((.*)\)$/, "$1"))})`);
  for (const e of setups.filter((x) => x.account)) out.push(`- **Account:** ${plainText(e.account)}`);
  const s = d.snapNow?.snap;
  if (d.live && !d.exit && s) {
    const bits = [];
    if (s.subagentsActive?.length) bits.push(`${many(s.subagentsActive.length, "sub-agent")} running (${s.subagentsActive.map((a) => `${clean(a.type, 60) ?? "?"}: ${clean(a.description, 200) ?? "?"}, ${a.minutes} min`).join("; ")})`);
    if (s.waiting) bits.push(`its turn ended; waiting on ${clean(waitingText(s), 300)}`);
    else if (s.backgroundCommands) bits.push(`${many(s.backgroundCommands, "background command")} running`);
    if (clean(s.lastTool, 300)) bits.push(`last tool ${clean(s.lastTool, 300)}`);
    const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
    if (s.tokens) bits.push(`${k(s.tokens.input)} tokens in, ${k(s.tokens.output)} out`);
    if (bits.length) out.push(`- **Right now:** ${plainText(bits.join("; "))}`);
  }
  const verdicts = explain ? eventsOf(d, "check").flatMap((e) => e.verdicts) : [];
  if (verdicts.length) out.push(`- **Re-check verdicts:** ${plainText(verdicts.map((v) => `${codeSpan(v.place)} ${String(v.verdict ?? "no verdict").replace(/-/g, " ")}`).join("; "))}`);
  // The unknown cost, one sentence per cause with its count (from the AI runs' own records), else the spend line's causes.
  const counts = [];
  for (const r of d.rows) for (const p of r.passes) if (count(p.usdUnknown) || typeof p.usd !== "number") counts.push([(p.usdUnknownWhy ?? [])[0] ?? (p.decision ? "decision" : "unreported"), count(p.usdUnknown) || 1]);
  const said = causeSentences(counts.length ? counts : d.unknown.runs ? [[d.unknown.why[0] ?? "unreported", d.unknown.runs]] : []);
  if (said) out.push(`- **Unknown cost:** ${said}`);
  const costNotes = [];
  const kinds = d.spend ? kindsOf(d.spend, d.parts?.usdByBilling) : [];
  for (const k of kinds) if (BASIS_NOTE[k || "unknown"]) costNotes.push(BASIS_NOTE[k || "unknown"]);
  for (const e of setups.filter((x) => x.unpriced)) costNotes.push(`This model has no listed price, so its runs show as unknown (${plainText(e.unpriced)}).`);
  if (explain && d.live && !d.exit) costNotes.push("An AI run reports its cost when it ends.");
  if (costNotes.length) out.push(`- **Cost notes:** ${[...new Set(costNotes)].join(" ")}`);
  // A fix row that folds more than one AI run (a fix and its fresh attempt, with no CI wait between): each run's cost.
  for (const fix of d.rows.filter((r) => r.kind === "fix" && r.passes.length > 1)) out.push(`- **Fixed CI at ${at(fix.t)}, each run:** ${fix.passes.map((p, i) => `${i + 1}: ${typeof p.usd === "number" ? cellCost(p.usd, count(p.usdUnknown)) : "unknown"}`).join(" · ")}`);
  const premium = d.rows.flatMap((r) => r.passes).reduce((n, p) => n + (typeof p.premiumRequests === "number" ? p.premiumRequests : 0), 0);
  if (premium) out.push(`- **Copilot:** ${premium} premium requests`);
  for (const n of notes) out.push(`- ${plainText(n)}`);
  if (explain) out.push(d.live && !d.exit ? "- In Took, — means no recorded start and end; in Cost, — means no AI ran in that step or it cost nothing. Consecutive steps of one kind share a row; the full log below is in time order." : "- In Took, — means no recorded start and end; in Cost, — means no AI ran in that step or it cost nothing, and AI judge calls are counted in their own row. Other time is the stage's time no step's recorded start and end covers. Steps can overlap, so the Took column can add up to more than the total; the full log below is in time order.");
  return out.join("\n");
}

/**
 * The whole comment body after its key (pure): the card, the timeline chart, then Run details with its own lines and the
 * Full log (`log`: the stage's header and lines, as every reader reads them); the Now row's record (nowRecord) and the
 * stage's kind record (stageRecord), when the card has them; `tail`, the marker lines (with the carried decision-spend
 * text), after it, unchanged.
 */
export function progressBody(card, log, tail = "") {
  return `${card.card}${card.chart ? `\n\n${card.chart}` : ""}\n\n<details><summary>Run details</summary>\n\n${card.details ? `${card.details}\n\n` : ""}**Full log**\n\n${log}\n\n</details>${nowRecord(card.now)}${stageRecord(card.kind)}${tail}`;
}
