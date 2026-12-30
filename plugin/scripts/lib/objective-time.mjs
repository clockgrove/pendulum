// Where an Objective's time went (#1224): its wall clock in parts, each moment counted once, from records Pendulum
// writes, and the one record a stage writes for what no other record times.
// - A stage's steps line (stepsMarker), on its progress comment at every write, so it is current while the stage runs:
//   each validation command it ran with its start, end and whether it passed (runValidation and the regeneration check
//   note each as it ends, noteCommandRun); each wait on GitHub's checks (its `ci` wait steps' own spans); the check
//   each fix pass was started for (its `fix` steps); and a local stage's first-time clone (its `setup` step marked `first`).
// - objectiveTime: the clock from its start to its end, each moment in the first of these layers that covers it: a
//   harness pass by kind (the stage's ledger times), a validation command, a wait on checks in a stage, the rest of a
//   stage, Draft, a Block, a hold (paused, a Question), blocking issues, the merge queue, then what the last exit record before
//   it says the Objective waited on until its next stage, then the time before its first stage (`starting`: no record
//   says what held it); else `between`. The parts add up to the clock.
import { FINDINGS_MAX, lastRecord, recordLine } from "./logic.mjs";
import { checkFields } from "./check-costs.mjs";
import { passKind } from "./usage.mjs";

/** The finish card's holds in priority order, with the part each contributes to. */
const HOLD_PART = Object.freeze({ draft: "draft", blocked: "blocked", question: "onHold", paused: "onHold", "blocked-by": "blockedBy" });
const HOLD_PARTS = [...new Set(Object.values(HOLD_PART))];
/** The parts of an Objective's clock, in the order a moment is given to the first that covers it. */
export const TIME_PARTS = Object.freeze(["build", "conflict", "review", "answer", "fix", "validation", "checks", "stage", ...HOLD_PARTS, "mergeQueue", "defaultBranch", "outsideReview", "ready", "queued", "starting", "between"]);
/** Bound display names. Local checks keep the configured text for exact comparisons. */
export const STEP_COMMAND_CHARS = 200;
const commandName = (command, kind) => kind ? command : command.slice(0, STEP_COMMAND_CHARS);
/** The longest steps line, in characters: a findings line's bound (logic.mjs FINDINGS_MAX). */
export const STEPS_MAX = FINDINGS_MAX;

const at = (v) => (typeof v === "number" ? (Number.isFinite(v) ? v : null) : typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
const span = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b >= a ? [a, b] : null);

// ------------------------------------------------------------------ the stage's steps line

/** The validation commands this stage ran, as each ended (noteCommandRun). */
const RUNS = [];
/** Record that validation command `command` ran from `start` to `end` (ms) and passed (`ok`) or not. */
export const noteCommandRun = (command, start, end, { ok, started, stopped }, check = null) => {
  if (started === false || stopped) return;
  if (typeof command === "string" && command && span(start, end)) RUNS.push({ command: commandName(command, check?.kind), start, end, ok: ok === true, ...check });
};
/** The validation commands noted so far, oldest first. */
export const stageCommandRuns = () => RUNS.map((r) => ({ ...r }));

/**
 * The stage's steps record (pure), from its progress lines (`lines`, [t, text, step] as the reporter keeps them) and the
 * commands it ran (`runs`, stageCommandRuns), each at or after the stage's `since` (its start): `commands`
 * `[{command, ms: [start, end], ok, ...checkFields}]`, `waits` `[[start, end]]` (each `ci` wait step that has its end: from its own start,
 * else its line, to that end), `fixes` `[{at, check}]` (each `fix` step that names its check, at its line's time), and
 * `clone` `[start, end]` when a `setup` step marked `first` (worker.mjs: a local stage's first clone on the machine, which
 * ran before the stage's first line) has its span.
 */
export function stepsRecord(lines = [], runs = [], since = -Infinity) {
  const commands = runs.filter((r) => r.start >= since).map((r) => ({ command: r.command, ms: [r.start, r.end], ok: r.ok, ...checkFields(r) }));
  const waits = [];
  const fixes = [];
  let clone = null;
  for (const [t, , s] of lines) {
    if (!s || typeof s !== "object") continue;
    if (s.step === "setup" && s.first === true) clone = span(s.start, s.end) ?? clone;
    else if (s.step === "ci" && s.wait === true) {
      const w = span(Number.isFinite(s.start) ? s.start : t, s.end);
      if (w) waits.push(w);
    } else if (s.step === "fix" && typeof s.check === "string" && s.check && Number.isFinite(t)) fixes.push({ at: t, check: s.check.slice(0, STEP_COMMAND_CHARS) });
  }
  return { commands, waits, fixes, ...(clone ? { clone } : {}) };
}

/**
 * The steps line a progress comment carries (stepsRecord), at most STEPS_MAX characters: when longer, its oldest entries
 * go first, counted in `more` (their time is then the stage's own, `stage`, in objectiveTime).
 */
export function stepsMarker(rec) {
  const all = [...rec.commands.map((x) => ["commands", x.ms[0], x]), ...rec.waits.map((x) => ["waits", x[0], x]), ...rec.fixes.map((x) => ["fixes", x.at, x])].sort((a, b) => a[1] - b[1]);
  const line = (kept) => recordLine("steps", { commands: kept.filter((e) => e[0] === "commands").map((e) => e[2]), waits: kept.filter((e) => e[0] === "waits").map((e) => e[2]), fixes: kept.filter((e) => e[0] === "fixes").map((e) => e[2]), ...(rec.clone ? { clone: rec.clone } : {}), ...(all.length > kept.length ? { more: all.length - kept.length } : {}) });
  let kept = all;
  let text = line(kept);
  while (text.length > STEPS_MAX && kept.length) text = line((kept = kept.slice(1)));
  return text;
}

/** A progress comment's steps record (stepsMarker), each entry checked (`clone` only when it has one); null when it has none. */
export function stepsOf(body) {
  const v = lastRecord(body, "steps");
  if (!v) return null;
  const list = (x) => (Array.isArray(x) ? x : []);
  const commands = list(v.commands).filter((c) => typeof c?.command === "string" && c.command && Array.isArray(c.ms) && span(c.ms[0], c.ms[1])).map((c) => {
    const fields = checkFields(c);
    return { command: commandName(c.command, fields.kind), ms: [c.ms[0], c.ms[1]], ok: c.ok === true, ...fields };
  });
  const waits = list(v.waits).filter((w) => Array.isArray(w) && span(w[0], w[1])).map((w) => [w[0], w[1]]);
  const fixes = list(v.fixes).filter((f) => Number.isFinite(f?.at) && typeof f.check === "string" && f.check).map((f) => ({ at: f.at, check: f.check.slice(0, STEP_COMMAND_CHARS) }));
  const clone = Array.isArray(v.clone) ? span(v.clone[0], v.clone[1]) : null;
  return { commands, waits, fixes, ...(clone ? { clone } : {}), more: Number.isSafeInteger(v.more) && v.more > 0 ? v.more : 0 };
}

// ------------------------------------------------------------------ the Objective's roll-up

/** A pass's part by its ledger label (usage.mjs passKind); a pass of no kind is its stage's own time. */
const PASS_PART = Object.freeze({ work: "build", conflict: "conflict", review: "review", answer: "answer", fix: "fix" });

/**
 * What the Objective waited on after an exit record (reconcile.mjs exitRecord) until its next stage started: a Block,
 * a hold (a Question, a pause, a stop, a wait on an account, a usage limit, an outage or a lease), the blocker it was
 * built ahead on (ahead.mjs), the checks on its
 * head, the default branch's failing checks, an outside reviewer, its ready PR's merge (a review stage delivered it:
 * the merge order behind other PRs, the queue) or its review's start (a work stage delivered it). Null for a record that
 * says none (a followed part, a finished or answered record, a cancelled stage).
 */
export function exitPart(r) {
  if (r?.kind === "blocked") return "blocked";
  if (r?.kind === "question" || r?.kind === "paused" || r?.kind === "stopped") return "onHold";
  if (r?.kind === "waiting") return { checks: "checks", base: "defaultBranch", "third-party": "outsideReview", blocker: "blockedBy" }[r.event] ?? "onHold";
  if (r?.kind === "delivered") return r.stage === "review" ? "ready" : "queued";
  return null;
}

/** Each moment of [from, to] given to the first layer ({part, spans}) that covers it, else `between`: ms per part. */
function partition(from, to, layers) {
  const clipped = layers.map((l) => ({ part: l.part, spans: l.spans.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a) }));
  const cuts = [...new Set([from, to, ...clipped.flatMap((l) => l.spans.flat())])].sort((a, b) => a - b);
  const out = Object.fromEntries(TIME_PARTS.map((p) => [p, 0]));
  for (let i = 0; i + 1 < cuts.length; i += 1) {
    const [a, b] = [cuts[i], cuts[i + 1]];
    const layer = clipped.find((l) => l.spans.some(([x, y]) => x <= a && b <= y));
    out[layer ? layer.part : "between"] += b - a;
  }
  return out;
}

/**
 * The Objective's time roll-up (pure), or null with no clock (`started` or `ended` unknown, or the end before the start):
 *  stages   its stages in time order, each {key, start, end, ledger (its passes: label, started, ended, decision), steps
 *           (stepsOf, null for none)}
 *  holds    the finish card's holds: {kind (blocked, question, paused, blocked-by, draft), start, end}
 *  queue    its PRs' merge queue entries: {start, end}
 *  exits    its exit records (reconcile.mjs), oldest first: each one's wait runs from its time to the next stage's start
 * Returns {started, ended, wallMs, parts (ms per TIME_PARTS, adding up to wallMs), commands ({command, runs, failed, ms}:
 * each validation command's own time, summed by kind and text; commands run side by side overlap, so these do not add up to
 * `parts.validation`), fixes ({stage, check, ms}: each fix pass and the check its fix step names, null for none), rounds
 * ({pr, reviews}: review stages per PR, from the exit records in the clock), unsplit (the stages with no steps line: their validation
 * and checks waits are in `stage`)}.
 */
export function objectiveTime({ started, ended, stages = [], holds = [], queue = [], exits = [] }) {
  const from = at(started);
  const to = at(ended);
  if (from === null || to === null || to < from) return null;
  const layers = [];
  const add = (part, spans) => layers.push({ part, spans: spans.filter(Boolean) });
  const passes = stages.flatMap((s) => (Array.isArray(s.ledger) ? s.ledger.filter((p) => p && !p.decision).map((p) => ({ stage: s, p, part: PASS_PART[passKind(p.label)] ?? null, ms: span(at(p.started), at(p.ended)) })) : []));
  for (const part of ["build", "conflict", "review", "answer", "fix"]) add(part, passes.filter((x) => x.part === part).map((x) => x.ms));
  add("validation", stages.flatMap((s) => (s.steps?.commands ?? []).map((c) => span(c.ms[0], c.ms[1]))));
  add("checks", stages.flatMap((s) => (s.steps?.waits ?? []).map((w) => span(w[0], w[1]))));
  add("stage", stages.map((s) => span(at(s.start), at(s.end))));
  for (const part of HOLD_PARTS) add(part, holds.filter((h) => HOLD_PART[h.kind] === part).map((h) => span(at(h.start), at(h.end))));
  add("mergeQueue", queue.map((q) => span(at(q.start), at(q.end))));
  // Each exit record's wait: from its time to the first stage that started after it, else the clock's end.
  const starts = stages.map((s) => at(s.start)).filter((t) => t !== null).sort((a, b) => a - b);
  const waits = exits.map((r) => ({ part: exitPart(r), t: at(r.at) })).filter((x) => x.part && x.t !== null).map((x) => ({ part: x.part, ms: span(x.t, starts.find((s) => s > x.t) ?? to) }));
  for (const part of ["blocked", "onHold", "blockedBy", "checks", "defaultBranch", "outsideReview", "ready", "queued"]) add(part, waits.filter((w) => w.part === part).map((w) => w.ms));
  // From the clock's start to its first stage's first record, whatever held it: no record names it (a hold's is above).
  add("starting", starts.length ? [span(from, starts[0])] : []);
  const parts = partition(from, to, layers);

  const within = (s) => (s ? Math.max(0, Math.min(s[1], to) - Math.max(s[0], from)) : 0);
  const commands = new Map();
  for (const c of stages.flatMap((s) => s.steps?.commands ?? [])) {
    const key = JSON.stringify([c.kind, c.command]);
    const row = commands.get(key) ?? { command: c.command, ...(c.kind ? { kind: c.kind } : {}), runs: 0, failed: 0, ms: 0 };
    row.runs += 1;
    row.failed += c.ok ? 0 : 1;
    row.ms += within(span(c.ms[0], c.ms[1]));
    commands.set(key, row);
  }
  // A fix pass's check: the last fix step of its stage written at or before the pass started.
  const fixes = passes.filter((x) => x.part === "fix").map((x) => ({ stage: x.stage.key ?? null, check: (x.stage.steps?.fixes ?? []).filter((f) => x.ms && f.at <= x.ms[0]).at(-1)?.check ?? null, ms: within(x.ms) }));
  const rounds = new Map();
  for (const r of exits) if (r?.stage === "review" && Number.isSafeInteger(r.pr) && r.pr > 0 && at(r.at) >= from && at(r.at) <= to) rounds.set(r.pr, (rounds.get(r.pr) ?? 0) + 1);
  return {
    started: new Date(from).toISOString(),
    ended: new Date(to).toISOString(),
    wallMs: to - from,
    parts,
    commands: [...commands.values()].sort((a, b) => b.ms - a.ms || a.command.localeCompare(b.command)),
    fixes,
    rounds: [...rounds].map(([pr, reviews]) => ({ pr, reviews })),
    unsplit: stages.filter((s) => !s.steps).length,
  };
}

const count = (v) => Number.isSafeInteger(v) && v >= 0;
/**
 * A roll-up read back (a finish card's summary): objectiveTime's shape, every figure checked; null for none or a broken
 * one.
 */
export function timeRollupRead(v) {
  if (!v || typeof v !== "object" || !count(v.wallMs) || at(v.started) === null || at(v.ended) === null || !v.parts || typeof v.parts !== "object") return null;
  const parts = Object.fromEntries(TIME_PARTS.map((p) => [p, v.parts[p]]));
  if (!TIME_PARTS.every((p) => count(parts[p])) || TIME_PARTS.reduce((s, p) => s + parts[p], 0) !== v.wallMs) return null;
  const list = (x) => (Array.isArray(x) ? x : null);
  const commands = list(v.commands)?.filter((c) => typeof c?.command === "string" && (c.kind === undefined ? c.command.length <= STEP_COMMAND_CHARS : checkFields(c).kind) && count(c.runs) && count(c.failed) && count(c.ms));
  const fixes = list(v.fixes)?.filter((f) => (f?.stage === null || typeof f?.stage === "string") && (f?.check === null || typeof f?.check === "string") && count(f?.ms));
  const rounds = list(v.rounds)?.filter((r) => Number.isSafeInteger(r?.pr) && r.pr > 0 && count(r.reviews));
  if (!commands || commands.length !== v.commands.length || !fixes || fixes.length !== v.fixes.length || !rounds || rounds.length !== v.rounds.length || !count(v.unsplit)) return null;
  return {
    started: v.started,
    ended: v.ended,
    wallMs: v.wallMs,
    parts,
    commands: commands.map((c) => ({ command: c.command, ...(c.kind ? { kind: c.kind } : {}), runs: c.runs, failed: c.failed, ms: c.ms })),
    fixes: fixes.map((f) => ({ stage: f.stage, check: f.check, ms: f.ms })),
    rounds: rounds.map((r) => ({ pr: r.pr, reviews: r.reviews })),
    unsplit: v.unsplit,
  };
}
