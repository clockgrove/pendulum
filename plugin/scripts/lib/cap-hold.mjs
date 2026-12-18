// A spend cap holding ready work, recorded on GitHub (`pendulum wait`'s `held`). daily_usd is the one cap that holds
// work rather than Blocking it: once the UTC day's known spend reaches it, the dispatcher (logic.mjs selectReady, skips
// of code DAILY_CAP) starts no Queued Objective and relaunches no lost stage until UTC midnight or until the cap is
// raised. max_usd (a stage's) and max_objective_usd (an Objective's) Block, which `pendulum wait` tells as `blocked`.
//
// The dispatcher, on every route (the Action's tick and a local loop's serve run the same tick), keeps one note on each
// Objective the cap holds, only while it holds it: a comment that starts with its marker (`<!-- pendulum:<n>:held -->`),
// then its record (logic.mjs recordLine `held`: the cap, the day's spend and its text, the cap's value, when the hold
// began and when it lifts, and the setting to change), then a line for people. A hold's note is posted once, and
// deleted once the tick finds the Objective no longer held (it started, the cap was raised, the day turned, it is no
// longer ready), so nothing stays behind; either write moves the issue's comment count, which every reader keys on
// (`pendulum wait`, serve's kept reads). Before it posts, the tick reads the Objective's comments afresh, so a note its
// own read missed (a read handed over from an earlier listing) is never posted twice. An Objective whose weighing
// bailed on an unread fact keeps its note as it is; one that leaves the weighed set (a draft, closed, unlabelled) has
// its note found by a read of the repository's recent comments and deleted. Only Pendulum's own notes are deleted. A
// tick whose spend could not be read writes nothing: that hold is a retry, not the cap. Nothing here decides a pick.
import { recordAuthor } from "./reconcile.mjs";
import { CLOCK_SKEW_MS, lastRecord, marker, nextUtcMidnight, ownRecord, recordLine, spendText } from "./logic.mjs";

/** The caps that hold ready work (and the setting each is changed by). */
export const HOLD_CAPS = Object.freeze({ daily_usd: "PENDULUM_DAILY_USD" });

const MARK = (n) => marker(Number(n), "held");
const iso = (ms) => new Date(ms).toISOString();
const money = (v) => Math.round(Number(v) * 100) / 100;

/**
 * What lifts a hold of `cap` before it lifts by itself at `until` (ISO): the setting raised in the reviewed workflow file,
 * since a repository variable may only lower a money cap (inputs.mjs MONEY_BOUNDS), and any such variable deleted.
 */
export const holdFix = (cap, until) =>
  `Raise \`${cap}\` in the workflow file (${HOLD_CAPS[cap]} in .github/workflows/pendulum.yml's env block on the default branch, or a re-render with setup's \`--${cap.replace(/_/g, "-")} <dollars>\`), or set it to 0 there for no cap, and delete any ${HOLD_CAPS[cap]} repository variable, which can only lower it; else the hold lifts at ${until} (UTC midnight)`;

/** The hold's reason as a line and the note say it: the cap, the day's spend against it, and what is held. */
export const holdReason = (rec) => `today's spend (UTC) is ${rec.spend}, which has reached ${rec.cap} ($${rec.limit}); no Queued Objective starts and no lost stage relaunches until it lifts`;

/** The note on Objective `n` for hold record `rec` (holdRecord): its marker, its record line, then a line for people. */
export const holdBody = (n, rec) => `${MARK(n)}\n${recordLine("held", rec)}\nPendulum: this Objective is ready to start, and ${holdReason(rec)}. ${holdFix(rec.cap, rec.until)}.`;

/**
 * A hold's record: `cap`, the day's known dollars (`spent`), its runs of unknown cost (`unknown`) and the two as text
 * (`spend`, logic.mjs spendText, its billing named), the cap's value (`limit`), the hold's start (`since`) and when it
 * lifts by itself (`until`, the next UTC midnight after `now`), the setting (`setting`) and when it was written (`at`).
 */
export const holdRecord = ({ cap = "daily_usd", spent, unknown = 0, byBilling = null, limit, since, now }) => ({
  cap,
  spent: money(spent),
  unknown,
  spend: spendText({ usd: spent, unknown, byBilling }),
  limit: Number(limit),
  since: iso(since),
  until: iso(nextUtcMidnight(now)),
  setting: HOLD_CAPS[cap],
  at: iso(now),
});

/**
 * Issue `n`'s hold notes among `comments` (oldest first) by Pendulum or someone who can push (`own`, reconcile.mjs
 * recordAuthor), newest first: each its record with `id` (the comment's), `url` and `ours`, whether the comment is
 * Pendulum's own (`mine`, logic.mjs ownRecord: its login or its App), the only ones a tick deletes. A note whose record
 * cannot be read is none.
 */
export function notesOf(comments, n, own = recordAuthor, mine = ownRecord) {
  const mark = MARK(n);
  const out = [];
  for (const c of [...(comments || [])].reverse()) {
    const body = String(c?.body || "");
    if (!body.startsWith(mark) || !own(c)) continue;
    const d = lastRecord(body, "held");
    if (!d || !Object.hasOwn(HOLD_CAPS, d.cap) || !Number.isFinite(Date.parse(d.since)) || !Number.isFinite(Date.parse(d.until))) continue;
    out.push({ ...d, id: c.id, url: c.html_url ?? null, ours: !!mine(c) });
  }
  return out;
}

/** Issue `n`'s newest hold note (notesOf), or null. */
export const heldOf = (comments, n, own = recordAuthor) => notesOf(comments, n, own)[0] ?? null;

/** Whether hold note `h` (heldOf) still holds at `now` (ms): its UTC day not over. */
export const holdLive = (h, now) => !!h && now < Date.parse(h.until);

/** The issue number a repository-wide comment (`issue_url` .../issues/<n>) is on, or null. */
const issueOf = (c) => {
  const n = Number(String(c?.issue_url ?? "").split("/").at(-1));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * A tick's hold notes as steps (steps.mjs): `{read: "comments", issue}` (the Objective's comments, read afresh),
 * `{read: "recent", since}` (the repository's issue comments updated since `since`, every page), `{write: "post",
 * issue, body}` and `{write: "delete", issue, id}`; a failed read is thrown in and decides nothing.
 * - `read`: each Objective the tick read (`{n, comments}`, as the tick has them: they may be older than now).
 * - `evaluated`: the numbers the tick weighed against the cap (selectReady's Objectives, and the lost stages it would
 *   relaunch); `undecided`, those among them whose weighing bailed on an unread fact or a backoff (selectReady's
 *   UNDECIDED skips, a lost stage whose relaunch was not decided): their notes are left as they are.
 * - `held`: those the cap holds now (the DAILY_CAP skips and the relaunches it held).
 * - `keep`: open Objectives the tick did not weigh that a later tick will (another route's, one a narrowed tick left).
 * - `sweep`: read the repository's comments since yesterday's UTC start for notes on Objectives neither weighed nor
 *   kept (a draft, a closed or unlabelled one): each is deleted, so no note outlives its hold; on an undecided or kept
 *   one, a note whose UTC day is over is deleted too. A note written (created or updated) since `listedAt` (ms, when the
 *   tick listed its Objectives) less CLOCK_SKEW_MS is left alone: it may be on an Objective filed, labelled or undrafted
 *   after the listing, which another tick holds and this one could not weigh.
 * Rules: one weighed and not held has its notes deleted; an undecided one, only those whose UTC day is over. One held whose comments, as the tick read them, carry a note
 * of this cap for this UTC day keeps it, and any other note of its is deleted. Any other held one has its comments
 * read afresh first: a note there is kept as above; with none, a note is posted (then any older one deleted), its
 * `since` the earliest of this day's notes the tick read on any Objective (one hold, however many Objectives join it,
 * whichever tick posts), else `now`; a failed read posts nothing. Only Pendulum's own notes (`ours`) are deleted.
 * `spend` is the tick's read ({spent, unknown, byBilling}), `limit` the cap's value. Returns the numbers noted.
 */
export function* holdSteps({ read, evaluated, undecided = [], held, keep = [], sweep = false, listedAt = null, spend, limit, cap = "daily_usd", now, own = recordAuthor, mine = ownRecord }) {
  const holding = new Set(held);
  const unsure = new Set(undecided);
  const weighed = new Set([...evaluated].filter((n) => !unsure.has(n)));
  const until = nextUtcMidnight(now);
  const notes = new Map(read.map(({ n, comments }) => [n, notesOf(comments, n, own, mine)]));
  const today = (h) => holdLive(h, now) && h.cap === cap && Date.parse(h.until) === until;
  const gone = new Set();
  const drop = function* (n, list) {
    for (const h of list) {
      if (!h.ours || gone.has(h.id)) continue;
      gone.add(h.id);
      yield { write: "delete", issue: n, id: h.id };
    }
  };
  for (const n of weighed) if (!holding.has(n)) yield* drop(n, notes.get(n) ?? []);
  // An undecided one's note whose UTC day is over holds nothing, whatever this tick would have decided.
  for (const n of unsure) yield* drop(n, (notes.get(n) ?? []).filter((h) => !holdLive(h, now)));
  const owed = [];
  for (const n of holding) {
    if (unsure.has(n)) continue;
    const list = notes.get(n) ?? [];
    const kept = list.find(today);
    if (kept) yield* drop(n, list.filter((h) => h !== kept));
    else owed.push(n);
  }
  // The comments of each owed one, read now: a note the tick's own read missed is found, never posted again.
  const fresh = new Map();
  for (const n of owed) {
    try {
      fresh.set(n, notesOf((yield { read: "comments", issue: n }) || [], n, own, mine));
    } catch {
      // Unread: nothing posted for it this tick.
    }
  }
  const starts = [...notes].filter(([n]) => !fresh.has(n)).flatMap(([, l]) => l).concat([...fresh.values()].flat()).filter(today).map((h) => Date.parse(h.since));
  const since = starts.length ? Math.min(...starts) : now;
  const noted = [];
  for (const [n, list] of fresh) {
    const kept = list.find(today);
    if (!kept) {
      yield { write: "post", issue: n, body: holdBody(n, holdRecord({ cap, ...spend, limit, since, now })) };
      noted.push(n);
    }
    yield* drop(n, list.filter((h) => h !== kept));
  }
  if (!sweep) return noted;
  const decided = new Set([...weighed, ...holding]);
  const later = new Set([...unsure, ...keep]);
  let recent;
  try {
    // Since the start of the day before, as the day's spend read lists them (github.mjs localSpendToday): one read.
    recent = (yield { read: "recent", since: `${iso(until - 2 * 86_400_000).slice(0, 10)}T00:00:00Z` }) || [];
  } catch {
    return noted;
  }
  const listedFrom = (listedAt ?? now) - CLOCK_SKEW_MS;
  const written = (c) => Math.max(...[c.created_at, c.updated_at].map((t) => Date.parse(t ?? "")).filter(Number.isFinite), -Infinity);
  for (const c of recent) {
    const n = issueOf(c);
    if (n === null || decided.has(n) || !(written(c) < listedFrom)) continue;
    yield* drop(n, notesOf([c], n, own, mine).filter((h) => !later.has(n) || !holdLive(h, now)));
  }
  return noted;
}

/** A hold's key `pendulum wait` tells it once by: its cap and start (seconds). */
export const holdAnchor = (h) => `${h.cap}:${Math.floor(Date.parse(h.since) / 1000) || 0}`;

/**
 * The holds `pendulum wait` tells, from the live hold notes (holdLive) on the watched open Objectives (`notes`: `[{issue,
 * held}]`, heldOf's per issue) at `now` (ms): one per cap, its `since` the earliest note's (holdAnchor), its figures the
 * newest note's, with the issues it holds. `[{anchor, cap, issues, since, until, spent, unknown, spend, limit, setting,
 * reason, fix, url}]`.
 */
export function holdsOf(notes, now) {
  const byCap = new Map();
  for (const { issue, held } of notes) {
    if (!holdLive(held, now)) continue;
    const list = byCap.get(held.cap) ?? [];
    list.push({ issue, held });
    byCap.set(held.cap, list);
  }
  return [...byCap].map(([cap, list]) => {
    const since = list.map((x) => x.held.since).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    const newest = [...list].sort((a, b) => Date.parse(b.held.at) - Date.parse(a.held.at) || b.issue - a.issue)[0].held;
    const h = { cap, since, until: newest.until, spent: newest.spent, unknown: newest.unknown ?? 0, spend: newest.spend, limit: newest.limit };
    return {
      anchor: holdAnchor(h),
      ...h,
      issues: list.map((x) => x.issue).sort((a, b) => a - b),
      setting: HOLD_CAPS[cap],
      reason: holdReason(h),
      fix: holdFix(cap, h.until),
      url: newest.url ?? null,
    };
  });
}
