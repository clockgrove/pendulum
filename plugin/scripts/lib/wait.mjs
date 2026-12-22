// `pendulum wait` (#272): an orchestrating session waits on the queue and is told when an Objective Blocks, asks a
// Question, goes In review, merges or closes, or the queue drains. It reads GitHub only, so it works for every route
// (the Action, a cloud sandbox, any machine's `pendulum serve`) with or without a loop on this machine. Each poll reads
// the repository's issue events back through the cursor's window, and the open Objectives when an event is new, all
// conditional: an unchanged page is a 304, which GitHub's rate limit does not count. Blocks, Questions, In review and
// closes are events, each told once by id; drained is the open Objectives' state. A hand-over left for a person (#1102)
// is told once, when it starts waiting: its Objective's PR merged, or it was published with no PR to wait for. Decided
// on structure only: the event's type, the label it names, the issue's labels and its PR's merge time, and for a
// hand-over owed.mjs's read of it (whether anything applied it, and where it stands on the default branch). A stall
// (attention.mjs attentionOf: an Objective nothing on any route takes on) is a state, told once per anchor. So is a
// spend cap holding ready work (`held`, cap-hold.mjs): the dispatcher's note on each Objective it holds, read with the
// Objective's facts, told once per hold (its cap and start), again only after its notes were deleted (it lifted) and a new hold began.
import { listTimeline, openIssuesOf, ownHeadPrs, primeSelf, rest as restCall } from "./github.mjs";
import { attentionAnchor, attentionOf, draftedOf } from "./attention.mjs";
import { drive } from "./steps.mjs";
import { pendulumNotice } from "./answer-check.mjs";
import { HANDOVER_LABEL } from "./handover.mjs";
import { headSteps, owedIo, owedSteps } from "./owed.mjs";
import { pendulumAppId, selfLogin, setPendulumApp } from "./logic.mjs";
import { PROJECTION, exitedUnder, labelsKey, readFacts, reconcile, stateSettings, STATE_LABELS } from "./reconcile.mjs";
import { DRAFT_LABEL, isDraft } from "./stop.mjs";
import { HOLD_CAPS, heldOf, holdsOf } from "./cap-hold.mjs";

/** What `pendulum wait` tells, in this order in its usage. */
export const WAIT_KINDS = ["blocked", "question", "in-review", "merged", "closed", "handover", "stalled", "held", "drained"];
/** The exit code when --timeout passes with nothing told. */
export const WAIT_TIMEOUT_EXIT = 3;
/** How often it reads by default: within a minute of the change, as #272 asks. */
export const WAIT_POLL_MS = 30_000;
/** The events page size: small enough that a poll reads little, and the page's ETag changes with few issues. */
export const WAIT_PAGE = 30;
/** The most pages one read goes back for a cursor: past it, a `gap` line says events before it may be missing. */
export const WAIT_MAX_PAGES = 10;
/**
 * How far back, from the newest event read, the ids read are kept (and carried on the cursor), so an event GitHub lists
 * late, below one already read, is still told, after a restart too; at most WAIT_SEEN of them.
 */
export const WAIT_LOOKBACK_MS = 5 * 60_000;
export const WAIT_SEEN = 50;
/** The most stall anchors a cursor carries (attention.mjs attentionAnchor): one per stalled Objective at most. */
export const WAIT_STALLS = 50;
/** The most hold anchors a cursor carries (cap-hold.mjs holdAnchor): one per cap that holds work (HOLD_CAPS). */
export const WAIT_HOLDS = Object.keys(HOLD_CAPS).length;

/** The states a wait tells, by the Objective's state as reconcile reads it from its facts. */
const STATE_KINDS = { Blocked: "blocked", Question: "question", "In review": "in-review" };
/**
 * Pendulum's state labels: one going on is only the cue to read the Objective's facts, never the state told. Not
 * Waiting's (#1356): a Queued Objective's, which no wait tells.
 */
const CUES = new Set(STATE_LABELS.filter((l) => l !== PROJECTION.Waiting.label));
const names = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l.name));

/**
 * A `--since` cursor: the `cursor` of a line `pendulum wait` printed, base64url JSON (Node's Buffer and JSON, no format of
 * our own) of {id, drained, seen, stalled, held}: the newest event id read, the watched queue's state there (null when
 * unknown), the other ids read within WAIT_LOOKBACK_MS of it, as distances below `id`, the stalls told already
 * (attentionAnchor; absent for none) and the spend-cap holds told already (cap-hold.mjs holdAnchor; absent for none).
 * Parsed as {id, drained, seen, stalled, held} (`seen` with the id itself). Also a bare
 * event id (state unknown, nothing else read), or a time with its zone, which GitHub's events are compared with, as
 * {at} (ms). Null for anything else.
 */
export function parseCursor(text) {
  const s = String(text ?? "").trim();
  if (/^\d+$/.test(s)) return Number.isSafeInteger(Number(s)) ? { id: Number(s), drained: null, seen: [Number(s)] } : null;
  // A time with its zone, so the cursor means the same on every machine.
  if (/^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:?\d\d)$/.test(s)) {
    const at = Date.parse(s);
    return Number.isFinite(at) ? { at } : null;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  let o;
  try {
    o = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const { id, drained = null, seen = [], stalled = [], held = [] } = o ?? {};
  if (!Number.isSafeInteger(id) || id < 0 || ![true, false, null].includes(drained) || !Array.isArray(seen) || !Array.isArray(stalled) || !Array.isArray(held)) return null;
  if (!seen.every((d) => Number.isSafeInteger(d) && d > 0 && d < id)) return null;
  if (stalled.length > WAIT_STALLS || !stalled.every((a) => typeof a === "string" && a.length <= 80)) return null;
  if (held.length > WAIT_HOLDS || !held.every((a) => typeof a === "string" && a.length <= 80)) return null;
  return { id, drained, seen: [id, ...seen.map((d) => id - d)], stalled, held };
}

/**
 * A cursor as a line prints it, which --since takes back: with the queue's state at it, when known, `seen`, the other
 * ids read, `stalled`, the stall anchors told, and `held`, the hold anchors told (none: left out).
 */
export function cursorText(c, drained = null, seen = [], stalled = [], held = []) {
  if (c.id === undefined) return new Date(c.at).toISOString();
  const below = [...seen].filter((id) => id < c.id).sort((a, b) => b - a);
  const told = [...stalled].slice(-WAIT_STALLS);
  const holds = [...held].slice(-WAIT_HOLDS);
  return Buffer.from(JSON.stringify({ id: c.id, drained, seen: below.map((id) => c.id - id), ...(told.length ? { stalled: told } : {}), ...(holds.length ? { held: holds } : {}) })).toString("base64url");
}

/**
 * One event as the line `pendulum wait` prints: JSON, with the line and paragraph separators (U+2028, U+2029) and NEL
 * (U+0085), which JSON.stringify leaves as they are, escaped, so a reader that splits on them never splits a title.
 */
export const jsonLine = (o) => JSON.stringify(o).replace(/[\u2028\u2029\u0085]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** `--on`'s kinds, checked: the list, or null when one is not a kind. Empty means every kind. */
export function parseKinds(text) {
  const list = String(text ?? "").split(/[\s,]+/).filter(Boolean);
  if (list.some((k) => !WAIT_KINDS.includes(k))) return null;
  return list.length ? list : [...WAIT_KINDS];
}

/**
 * The kind one repository issue event tells, on its own payload only: `labeled` with a state label (blocked, question,
 * in-review), which only Pendulum sets, `labeled` with the hand-over label (`handover`: a hand-over published), or
 * `closed` (told apart as merged or closed by closedAs). Null for any other event and any event on a pull request.
 */
export function eventKind(e) {
  if (!e?.issue || e.issue.pull_request) return null;
  if (e.event === "labeled") return CUES.has(e.label?.name) ? "state" : e.label?.name === HANDOVER_LABEL ? "handover" : null;
  if (e.event === "closed") return "closed";
  return null;
}

/** The open Objectives a wait watches: not a PR, not a draft, and among `watched` (issue numbers; null for the whole queue). */
export const watchedOf = (open, watched = null) => open.filter((i) => !i.pull_request && !isDraft(i) && (!watched || watched.has(i.number)));

/**
 * Whether the watched Objectives are drained: none of them open, not a draft, and neither Blocked, a Question nor
 * stalled (so none Queued, Running or In review with anything to take it on). `open` is every open issue with the
 * Objective label; `watched` the named issue numbers, or null for the whole queue (a named one no longer open counts as
 * done); `states` each one's reading (a Map by issue number): `{state, attention}`, its state as reconcile reads it from
 * its facts and its stall (attention.mjs), if any. With the Blocked, Question and stalled ones left.
 */
export function drainedOf(open, watched = null, states = new Map()) {
  const mine = watchedOf(open, watched);
  const blocked = mine.filter((i) => states.get(i.number)?.state === "Blocked").map((i) => i.number);
  const question = mine.filter((i) => states.get(i.number)?.state === "Question").map((i) => i.number);
  const stalled = mine.filter((i) => !["Blocked", "Question"].includes(states.get(i.number)?.state) && states.get(i.number)?.attention).map((i) => i.number);
  return { drained: mine.length === blocked.length + question.length + stalled.length, blocked, question, stalled };
}

/**
 * The repository's issue events after `cursor`, oldest first, as steps (steps.mjs): each page a `{read: "events", page}`
 * (newest first, WAIT_PAGE a page), back until one reaches the cursor's window, at most WAIT_MAX_PAGES (`gap` when it was
 * not reached). For an id cursor the window is `seen` (the ids already read, the cursor's own included): an unseen event
 * above its oldest id is new too, since GitHub listed it after a newer one was read, so the pages go back to that oldest
 * id, not to the first id seen. For a time cursor, to an event at or before it. Deduplicated by id, since events
 * arriving while pages are read shift older ones onto the next page. `read` is every event read. A cursor newer than
 * every event of the repository (`repo`, its full name) is no cursor of it: an error with code `cursor-elsewhere`.
 */
export function* eventsAfterSteps(repo, cursor, seen = null) {
  const floor = cursor.id !== undefined ? Math.min(cursor.id, ...(seen?.keys() ?? [])) : null;
  const isNew = (e) => (cursor.id !== undefined ? e.id > cursor.id || (e.id > floor && !seen?.has(e.id)) : Date.parse(e.created_at) > cursor.at);
  const reaches = (e) => (cursor.id !== undefined ? e.id <= floor : !isNew(e));
  const found = new Map();
  const read = [];
  for (let page = 1; ; page += 1) {
    if (page > WAIT_MAX_PAGES) return { events: sorted(found), read, gap: true };
    const list = (yield { read: "events", page }) || [];
    if (page === 1 && cursor.id !== undefined && list.length && list.every((e) => e.id < cursor.id)) {
      throw Object.assign(new Error(`the cursor ${cursor.id} is newer than every event of ${repo}: it is no cursor of this repository`), { code: "cursor-elsewhere" });
    }
    let reached = list.length < WAIT_PAGE;
    for (const e of list) {
      read.push(e);
      if (isNew(e)) found.set(e.id, e);
      if (reaches(e)) reached = true;
    }
    if (reached) return { events: sorted(found), read, gap: false };
  }
}
const sorted = (found) => [...found.values()].sort((a, b) => a.id - b.id);

/** How a closed Objective ended, from its pendulum/<issue> branch's newest PR (`prs`, newest first): merged when it is merged, else closed. */
export function closedAs(prs) {
  const pr = Array.isArray(prs) ? prs[0] : null;
  return pr?.merged_at ? { kind: "merged", pr: pr.number } : { kind: "closed", pr: pr?.number ?? null };
}

/**
 * The line a hand-over owed (owed.mjs owedOf: `o`) tells, at event `e`; null when it is not owed, Pendulum's comment
 * carries no patch yet (`posted` false), or it still waits for its Objective's PR to merge (told then, at the merge).
 */
export function handoverLine(o, e) {
  if (!o || !o.posted || o.waitsFor) return null;
  const s = o.standing ?? { kind: "unknown" };
  return { event: "handover", issue: o.number, title: e.issue.title, url: e.issue.html_url, at: e.created_at, pr: o.pr, files: o.files, command: o.command, since: o.since, comment: o.comment, standing: s.kind, ...(s.kind === "stale" ? { conflicts: s.conflicts } : {}), ...(s.kind === "unknown" ? { why: s.why ?? null } : {}) };
}

/**
 * Wait on the queue of `repo` (repoOf) and print one JSON line per event through `emit`: {event, issue, title, url, at,
 * cursor} (and `pr` for merged and closed; `blocked` and `question`, the numbers left, for drained; for handover,
 * handoverLine's fields; for held, `issue` null and cap-hold.mjs holdsOf's fields: `cap`, `issues`, `since`, `until`,
 * `spent`, `unknown`, `spend`, `limit`, `setting`, `reason`, `fix`, `url`). Every line of one
 * read carries the same `cursor`, the newest event read: `--since` it to go on with nothing missed or told twice.
 * Without `since` it starts from now. `issues` (numbers) narrows it to those Objectives, drained included; `kinds` to
 * those kinds. Drained is a state, not a replay of events: a read with any new event reads the open Objectives (a
 * conditional read, free while they are unchanged) and each watched one's state from its facts, and drained is told when that finds the queue drained and the read
 * before did not (or its state was unknown). A wait that starts from now reads whether it already is, and the cursor
 * carries that state on, so neither a queue already drained nor one still drained after a restart is told again. Every
 * other kind is an event, told once by its id: a state label of Pendulum's going on is the cue to read the Objective's
 * facts, and its state as reconcile reads them is what is told (once a read, at its newest cue), or a close
 * of an issue with a PR on pendulum/<issue> or the Objective label.
 *
 * A read moves the cursor only once all its reads (events, PRs, the open Objectives) have answered, so a read cut off
 * leaves it where it was. Besides the events: a `gap` line when the cursor was more than WAIT_MAX_PAGES pages back
 * (events before the oldest read may be missing; the read's other lines follow it); a `timeout` line once `timeoutMs`
 * passed with nothing told, or `opts.signal` aborted a read (the command's deadline); an `error` line (with `message`)
 * before a failure is thrown. Returns {code, cursor}: 0 after the first read that told something (with `follow`, it
 * never returns so), WAIT_TIMEOUT_EXIT after the timeout line. Its reads, each conditional (`cache`), are waitSteps'.
 * `maxParts` and `settings` are the repository's settings as read at the start (local.mjs repoSettings); `refresh`, when
 * given, reads them again after each poll's sleep (`{maxParts, settings}`, or null to keep the last), and a change has
 * every watched Objective's facts read again on the next poll (waitSteps `refresh`).
 */
export async function waitQueue(repo, { opts, objectiveLabel = "pendulum:objective", maxParts, settings = {}, refresh = null, appId = null, ...rest }) {
  const cache = new Map();
  let now = { maxParts, settings };
  const key = () => JSON.stringify([now.maxParts, stateSettings(now.settings)]);
  // Pendulum's own hand-over comments: its login (primed once), or its App by id.
  const own = (c) => pendulumNotice(c, appId);
  const io = owedIo(repo, opts);
  return drive(waitSteps(repo.full, { objectiveLabel, ...rest, refresh: refresh ? key() : null, aborted: () => !!opts?.signal?.aborted }), async (step) => {
    if (step.read === "settings") {
      now = (await refresh(now)) ?? now;
      return key();
    }
    if (step.read === "handover") {
      if (!selfLogin()) await primeSelf(opts);
      return drive(owedSteps(repo, step.data, { own, head: await drive(headSteps(), io) }), io);
    }
    if (step.read === "events") return restCall(`repos/${repo.full}/issues/events?per_page=${WAIT_PAGE}${step.page > 1 ? `&page=${step.page}` : ""}`, { ...opts, cache });
    if (step.read === "state") return objectiveRead(repo, step, { opts: { ...opts, cache }, objectiveLabel, maxParts: now.maxParts, settings: now.settings, appId });
    if (step.read === "open") return restCall(`repos/${repo.full}/issues?state=open&labels=${encodeURIComponent(objectiveLabel)}&per_page=100`, { ...opts, paginate: true, cache });
    // Newest first; a page, so a newer PR from another repository's branch of that name never hides this one's (ownHeadPrs).
    return ownHeadPrs(await restCall(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:pendulum/${step.issue}`)}&per_page=20`, opts));
  });
}

/**
 * Whether the stage holding `lease` ended with its newest exit record (reconcile.mjs exitedUnder): written in the
 * lease's stint, of a kind no stint goes on after. A Block or a Question ends it whichever stage wrote it: a conflict
 * pass runs the worker (`work`) under a review or start lease (#1497). Any other record ends it only when the lease's
 * own stage wrote it: a `waiting` or `paused` one, or the other stage's (a review chained after its work under one
 * lease), leaves the lease's stage the state.
 */
const stageEnded = (lease, exits) => {
  const last = exits?.at(-1);
  if (!exitedUnder(lease, exits)) return false;
  if (last.kind === "blocked" || last.kind === "question") return true;
  return last.stage === lease.action && last.kind !== "waiting" && last.kind !== "paused";
};

/**
 * One watched Objective's reading for a `{read: "state", issue, data, attention}` step: its facts read (reconcile.mjs
 * readFacts; `data`, the issue as the open listing gave it, when given, is not read again; `given`, more reads made
 * already) and reconciled, and with `attention` its stall (attention.mjs attentionOf), its PR's timeline read only when
 * the decision waits for a ready mark (who made it a draft). Pendulum's App (`appId`) is set first, as `pendulum status`
 * sets it, so the App's lease, exit records, cards and plan ledger count as Pendulum's on an Action's Objective. Under a
 * live lease whose stage wrote its exit record already (reconcile.mjs exitedUnder), the state is the record's, not the
 * lease's stage: that stage sets its label and notice after the record, so the label's cue reads the Block, Question
 * or In review the record says. `maxParts` and `settings` (auto_merge and the claim pause, reconcile.mjs stateSettings)
 * are the repository's settings as the dispatcher reads them (local.mjs repoSettings, #1312).
 * `{state, attention, expires, pr, held}`: `expires`, a live lease's expiry (ms), when the wait reads it again; `pr`, its
 * PR's number, whose close or draft among the events is the cue to; `held`, its newest spend-cap hold note (cap-hold.mjs
 * heldOf, from the comments its facts read), live or not, or null.
 */
export async function objectiveRead(repo, step, { opts, objectiveLabel, maxParts, settings = {}, appId = null, given = {}, timeline = listTimeline }) {
  if (appId && pendulumAppId() !== Number(appId)) setPendulumApp(Number(appId));
  const facts = await readFacts(repo, step.issue, opts, { label: objectiveLabel, maxParts, ...stateSettings(settings), ...given, ...(step.data ? { issue: step.data } : {}) });
  const decision = reconcile(facts);
  const state = facts.lease?.live && stageEnded(facts.lease, facts.exits) ? reconcile({ ...facts, lease: null }).state : decision.state;
  let attention = null;
  if (step.attention) {
    const drafted = decision.action === "wait" && decision.event === "ready" && facts.pr ? draftedOf(await timeline(repo, facts.pr.number, opts), { local: facts.issue.local }) : null;
    attention = attentionOf({ ...facts, drafted }, decision, { repo: repo.full });
  }
  return { state, attention, expires: facts.lease?.live ? facts.lease.expires : null, pr: facts.pr?.number ?? null, held: heldOf(facts.read?.comments, step.issue) };
}

/**
 * waitQueue as steps (steps.mjs) of the repository `repo` (its full name): `{read: "events", page}` (eventsAfterSteps;
 * page 1 alone at the start), `{read: "state", issue, data, attention}` (the Objective's reading, objectiveRead), `{read: "open"}` (the open issues with the Objective label, every page) and
 * `{read: "pulls", issue}` (the newest PR on pendulum/<issue>, closedAs), `{read: "handover", issue, data}` (owed.mjs
 * owedSteps' answer for the issue `data`); each sleep `{await}`. `aborted()` is whether
 * the command's deadline ended a read that failed. With `refresh` (the key of the repository's settings the wait starts
 * on), after each sleep `{read: "settings"}`: those settings read again, answered with their key; a key unlike the last
 * forgets every reading kept, so each watched Objective is read again under the new settings.
 */
export function* waitSteps(repo, { objectiveLabel = "pendulum:objective", refresh = null, issues = null, kinds = WAIT_KINDS, since = null, follow = false, intervalMs = WAIT_POLL_MS, timeoutMs = null, emit, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), aborted = () => false }) {
  const watched = issues?.length ? new Set(issues) : null;
  const deadline = timeoutMs ? now() + timeoutMs : Infinity;
  // The kinds asked for, as a set: a stall (`stalled`) and drained are states read each poll, not events.
  const on = new Set(kinds);
  const stalls = on.has("stalled");
  // A spend cap's hold (`held`) is a state too, read from the same readings: no read of its own.
  const holds = on.has("held");
  // What this wait last read of each watched open Objective (objectiveRead's reading), with `key`: its comment count
  // and labels as the listing gave them then. Its facts are read again only when that key changed, its live lease
  // fell due, or a cue names it (a state label, its PR's close or draft): a lease's renewal or a card's edit moves
  // only the issue's time, so a long stage is read again once per lease, never every poll.
  const known = new Map();
  // One whose reading carried a hold note (cap-hold.mjs) keys on its `updated_at` too: a new hold's note posted as an
  // old one is deleted leaves the count as it was, and no stage edits a held Objective's comments.
  const keyOf = (i, held = null) => `${i.comments ?? ""}|${labelsKey(i)}${held ? `|${i.updated_at ?? ""}` : ""}`;
  const due = (i) => {
    const k = known.get(i.number);
    return !k || k.key !== keyOf(i, k.held) || (k.expires !== null && now() >= k.expires);
  };
  const readOne = (n, data = null) => ({ read: "state", issue: n, ...(data ? { data } : {}), ...(stalls ? { attention: true } : {}) });
  // The open listing (a conditional read), and the watched Objectives' readings: every one (`all`), else those due or
  // cued; the rest are known. Returns drainedOf's answer with `mine`, the watched open issues.
  const openRead = function* (states = new Map(), { all = true, cued = new Set() } = {}) {
    const open = openIssuesOf(yield { read: "open" });
    const mine = watchedOf(open, watched);
    const fresh = new Set();
    for (const i of mine) {
      if (states.has(i.number) || !(all || due(i) || cued.has(i.number))) continue;
      states.set(i.number, yield readOne(i.number, i));
      fresh.add(i.number);
    }
    // A reading made before this listing (a state cue's) is kept with no key, so the next poll reads it again.
    for (const i of mine) if (states.has(i.number)) known.set(i.number, { ...states.get(i.number), key: fresh.has(i.number) ? keyOf(i, states.get(i.number).held) : null });
    for (const n of [...known.keys()]) if (!mine.some((i) => i.number === n)) known.delete(n);
    return { ...drainedOf(open, watched, new Map(mine.map((i) => [i.number, states.get(i.number) ?? known.get(i.number)]))), mine };
  };
  // The stall anchors told (attention.mjs attentionAnchor), carried on the cursor so a restart tells none again.
  let told = new Set(since?.stalled ?? []);
  /** The `stalled` lines for the watched open issues `mine`, from their readings, and the anchors told after them. */
  const stallLines = (mine) => {
    const next = new Set();
    const lines = [];
    for (const i of mine) {
      const a = known.get(i.number)?.attention;
      if (!a) continue;
      const anchor = attentionAnchor(i.number, a);
      next.add(anchor);
      if (!told.has(anchor)) lines.push({ event: "stalled", issue: i.number, title: i.title, url: i.html_url, at: at(), ...a });
    }
    return { lines, told: next };
  };
  // The hold anchors told (cap-hold.mjs holdAnchor), carried on the cursor so a restart tells none again.
  let heldTold = new Set(since?.held ?? []);
  /** The `held` lines for the watched open issues `mine`, from their readings' hold notes, and the anchors held now. */
  const holdLines = (mine) => {
    const found = holdsOf(mine.map((i) => ({ issue: i.number, held: known.get(i.number)?.held ?? null })), now());
    const lines = found.filter((h) => !heldTold.has(h.anchor)).map(({ anchor, ...h }) => ({ event: "held", issue: null, at: at(), ...h }));
    return { lines, told: new Set(found.map((h) => h.anchor)) };
  };
  let cursor = since;
  // The repository's settings' key as last read (`refresh`).
  let settingsKey = refresh;
  // Carried on only by a wait that keeps it current: one whose kinds leave drained out never reads it again.
  let wasDrained = kinds.includes("drained") ? (since?.drained ?? null) : null;
  // The ids read within WAIT_LOOKBACK_MS of the newest one read (id -> its time, null until read here), at most
  // WAIT_SEEN: the cursor's own, so a restart from it tells an event GitHub lists late as this wait would.
  const seen = new Map((since?.seen ?? []).map((id) => [id, null]));
  const remember = (events) => {
    for (const e of events) seen.set(e.id, Date.parse(e.created_at));
    const times = [...seen.values()].filter(Number.isFinite);
    // Ids rise with creation time: the window starts at the oldest id read within it.
    const top = Math.max(...times);
    const from = Math.min(...[...seen].filter(([, t]) => t >= top - WAIT_LOOKBACK_MS).map(([id]) => id));
    const keep = new Set([...seen.keys()].filter((id) => !(id < from)).sort((a, b) => b - a).slice(0, WAIT_SEEN));
    for (const id of [...seen.keys()]) if (!keep.has(id)) seen.delete(id);
  };
  const at = () => new Date(now()).toISOString();
  const text = () => (cursor ? cursorText(cursor, wasDrained, seen.keys(), told, heldTold) : null);
  // A read cut off at the deadline ends as a timeout; any other failure gets its line, with the cursor to go on from.
  const failed = (e) => {
    if (aborted()) {
      emit({ event: "timeout", issue: null, at: at(), cursor: text() });
      return { code: WAIT_TIMEOUT_EXIT, cursor: text() };
    }
    emit({ event: "error", issue: null, at: at(), cursor: text(), message: String(e?.message || e).slice(0, 300) });
    throw e;
  };
  try {
    if (!cursor) {
      const page = (yield { read: "events", page: 1 }) || [];
      const start = { id: page.reduce((m, e) => Math.max(m, e.id), 0) };
      // The cursor to go on from as soon as it is read, so a timeout or failure in the checks below still prints it.
      cursor = start;
      wasDrained = null;
      remember(page);
      // The queue's state at the cursor, when no event came between the two event reads (the second then a 304); else
      // it stays unknown, so a drain the events after the cursor make is told, never taken as the state at the start.
      if (kinds.includes("drained")) {
        const d = (yield* openRead()).drained;
        const again = (yield { read: "events", page: 1 }) || [];
        if (again.reduce((m, e) => Math.max(m, e.id), 0) === start.id) wasDrained = d;
      }
    }
  } catch (e) {
    return failed(e);
  }
  for (;;) {
    let r;
    try {
      r = yield* poll();
    } catch (e) {
      return failed(e);
    }
    cursor = r.cursor;
    wasDrained = r.drained;
    told = r.told;
    heldTold = r.heldTold;
    remember(r.read);
    const c = text();
    for (const line of r.lines) emit({ ...line, cursor: c });
    if (r.lines.length && !follow) return { code: 0, cursor: c };
    const left = deadline - now();
    if (left <= 0) {
      emit({ event: "timeout", issue: null, at: at(), cursor: c });
      return { code: WAIT_TIMEOUT_EXIT, cursor: c };
    }
    yield { await: sleep(Math.min(intervalMs, left)) };
    if (refresh !== null && now() < deadline) {
      const k = yield { read: "settings" };
      if (k !== settingsKey) known.clear();
      settingsKey = k;
    }
  }

  /** One read: its lines and the cursor, drained state and ids read it leads to, nothing changed until it all answered. */
  function* poll() {
    const { events, read, gap } = yield* eventsAfterSteps(repo, cursor, seen);
    // A time cursor (`--since <time>`) becomes an id cursor at its first read, as a wait from now starts on one: the newest
    // event read, so the cursor it prints carries the anchors told (stalled, held), which a time cursor cannot.
    const top = read.reduce((m, e) => Math.max(m, e.id), 0);
    const next = cursor.id === undefined ? (top ? { id: top } : cursor) : events.length ? { id: Math.max(cursor.id, events.at(-1).id) } : cursor;
    const lines = gap ? [{ event: "gap", issue: null, at: at() }] : [];
    const states = new Map();
    const cued = new Map();
    // A hand-over is told once a poll, when it starts waiting (handoverLine).
    const handed = new Set();
    const handover = function* (e) {
      if (!kinds.includes("handover") || handed.has(e.issue.number)) return;
      const line = handoverLine(yield { read: "handover", issue: e.issue.number, data: e.issue }, e);
      if (!line) return;
      handed.add(e.issue.number);
      lines.push(line);
    };
    // A PR's close or draft is the cue to read its Objective (its stall: pr-closed, drafted-silently) when this wait knows it.
    const prCued = new Set();
    for (const e of events) {
      if (!stalls || !e.issue?.pull_request || !["closed", "convert_to_draft"].includes(e.event)) continue;
      for (const [n, k] of known) if (k.pr === e.issue.number) prCued.add(n);
    }
    for (const e of events) {
      if (watched && !watched.has(e.issue?.number)) continue;
      let kind = eventKind(e);
      if (!kind) continue;
      let pr;
      if (kind === "handover") {
        yield* handover(e);
        continue;
      }
      if (kind === "state") {
        // A state label went on: the cue. What is told is the Objective's state from its facts, read once a poll, at
        // its newest cue; a state already left by then is not told.
        if (cued.has(e.issue.number)) lines.splice(lines.indexOf(cued.get(e.issue.number)), 1);
        if (!states.has(e.issue.number)) states.set(e.issue.number, yield readOne(e.issue.number));
        kind = STATE_KINDS[states.get(e.issue.number).state] ?? null;
        if (!kind || !kinds.includes(kind)) continue;
        cued.set(e.issue.number, { event: kind, issue: e.issue.number, title: e.issue.title, url: e.issue.html_url, at: e.created_at });
        lines.push(cued.get(e.issue.number));
        continue;
      }
      if (kind === "closed") {
        if (!kinds.includes("merged") && !kinds.includes("closed") && !kinds.includes("handover")) continue;
        ({ kind, pr } = closedAs(yield { read: "pulls", issue: e.issue.number }));
        // An Objective's close: it has a PR on pendulum/<issue>, or its issue carries the Objective label.
        if (pr === null && !names(e.issue).includes(objectiveLabel)) continue;
      }
      if (kinds.includes(kind)) lines.push({ event: kind, issue: e.issue.number, title: e.issue.title, url: e.issue.html_url, at: e.created_at, ...(pr !== undefined ? { pr } : {}) });
      // A merge with the hand-over label on: its hand-over starts waiting now.
      if (kind === "merged" && names(e.issue).includes(HANDOVER_LABEL)) yield* handover(e);
    }
    let drained = wasDrained;
    let toldNext = told;
    let heldNext = heldTold;
    // Drained is read again after new events, every watched Objective; a stall or a hold at each poll, only those due or cued.
    const all = events.length > 0 && on.has("drained");
    if (all || stalls || holds) {
      const d = yield* openRead(states, { all, cued: prCued });
      if (stalls) {
        const st = stallLines(d.mine);
        lines.push(...st.lines);
        toldNext = st.told;
      }
      if (holds) {
        const h = holdLines(d.mine);
        lines.push(...h.lines);
        heldNext = h.told;
      }
      if (on.has("drained")) {
        if (d.drained && wasDrained !== true) lines.push({ event: "drained", issue: null, at: at(), blocked: d.blocked, question: d.question, stalled: d.stalled });
        drained = d.drained;
      }
    }
    return { lines, cursor: next, drained, read, told: toldNext, heldTold: heldNext };
  }
}
