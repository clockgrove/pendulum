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
// own read missed (a read handed over from an earlier listing) is never posted twice. A tick whose spend could not be
// read writes nothing: that hold is a retry, not the cap. Nothing here decides a pick: the notes only tell.
import { recordAuthor } from "./reconcile.mjs";
import { lastRecord, marker, nextUtcMidnight, recordLine, spendText } from "./logic.mjs";

/** The caps that hold ready work (and the setting each is changed by). */
export const HOLD_CAPS = Object.freeze({ daily_usd: "PENDULUM_DAILY_USD" });

const MARK = (n) => marker(Number(n), "held");
const iso = (ms) => new Date(ms).toISOString();
const money = (v) => Math.round(Number(v) * 100) / 100;

/** What lifts a hold of `cap` before it lifts by itself at `until` (ISO): the setting to raise, and where it is set. */
export const holdFix = (cap, until) =>
  `Raise \`${cap}\` (\`gh variable set ${HOLD_CAPS[cap]} --body <dollars>\`, which a running \`pendulum serve\` takes at its next settings read; where the workflow's env or, in local mode, the machine's environment sets ${HOLD_CAPS[cap]}, change it there), or set it to 0 for no cap; else the hold lifts at ${until} (UTC midnight)`;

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
 * recordAuthor), newest first: each its record with `id` (the comment's) and `url`. A note whose record cannot be read
 * is none.
 */
export function notesOf(comments, n, own = recordAuthor) {
  const mark = MARK(n);
  const out = [];
  for (const c of [...(comments || [])].reverse()) {
    const body = String(c?.body || "");
    if (!body.startsWith(mark) || !own(c)) continue;
    const d = lastRecord(body, "held");
    if (!d || !Object.hasOwn(HOLD_CAPS, d.cap) || !Number.isFinite(Date.parse(d.since)) || !Number.isFinite(Date.parse(d.until))) continue;
    out.push({ ...d, id: c.id, url: c.html_url ?? null });
  }
  return out;
}

/** Issue `n`'s newest hold note (notesOf), or null. */
export const heldOf = (comments, n, own = recordAuthor) => notesOf(comments, n, own)[0] ?? null;

/** Whether hold note `h` (heldOf) still holds at `now` (ms): its UTC day not over. */
export const holdLive = (h, now) => !!h && now < Date.parse(h.until);

/**
 * A tick's hold notes as steps (steps.mjs): `{read: "comments", issue}` (the Objective's comments, read afresh: an
 * error is thrown in), `{write: "post", issue, body}` and `{write: "delete", issue, id}`. `read` is each Objective the
 * tick read (`{n, comments}`, as the tick has them: they may be older than now), `evaluated` the numbers the tick
 * weighed against the cap (selectReady's Objectives, and the lost stages it would relaunch), `held` those the cap holds
 * now (the DAILY_CAP skips and the relaunches it held), `spend` the tick's read ({spent, unknown, byBilling}), `limit`
 * the cap's value.
 * - One weighed and not held has every note deleted. One the tick did not weigh is left as it is.
 * - One held whose comments, as the tick read them, carry a note of this cap for this UTC day keeps it, and any other
 *   note of its is deleted. Any other held one has its comments read afresh first: a note there is kept as above;
 *   with none, a note is posted (then any older one deleted), its `since` the earliest of this day's notes the tick
 *   read on any Objective (one hold, however many Objectives join it, whichever tick posts), else `now`. A failed read
 *   posts nothing (the next tick tries again).
 * Returns the numbers noted. Notes count by `own`'s authors (notesOf).
 */
export function* holdSteps({ read, evaluated, held, spend, limit, cap = "daily_usd", now, own = recordAuthor }) {
  const holding = new Set(held);
  const until = nextUtcMidnight(now);
  const notes = new Map(read.map(({ n, comments }) => [n, notesOf(comments, n, own)]));
  const today = (h) => holdLive(h, now) && h.cap === cap && Date.parse(h.until) === until;
  const extra = (list, keep) => list.filter((h) => h !== keep).map((h) => h.id);
  const drop = function* (n, ids) {
    for (const id of ids) yield { write: "delete", issue: n, id };
  };
  for (const n of new Set(evaluated)) if (!holding.has(n)) yield* drop(n, (notes.get(n) ?? []).map((h) => h.id));
  const owed = [];
  for (const n of holding) {
    const kept = (notes.get(n) ?? []).find(today);
    if (kept) yield* drop(n, extra(notes.get(n), kept));
    else owed.push(n);
  }
  if (!owed.length) return [];
  // The comments of each owed one, read now: a note the tick's own read missed is found, never posted again.
  const fresh = new Map();
  for (const n of owed) {
    try {
      fresh.set(n, notesOf((yield { read: "comments", issue: n }) || [], n, own));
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
    yield* drop(n, extra(list, kept));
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
