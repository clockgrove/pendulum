// A spend cap holding ready work, recorded on GitHub (`pendulum wait`'s `held`). daily_usd is the one cap that holds
// work rather than Blocking it: once the UTC day's known spend reaches it, the dispatcher (logic.mjs selectReady, skips
// of code DAILY_CAP) starts no Queued Objective and relaunches no lost stage until UTC midnight or until the cap is
// raised. max_usd (a stage's) and max_objective_usd (an Objective's) Block, which `pendulum wait` tells as `blocked`.
//
// The dispatcher, on every route (the Action's tick and a local loop's serve run the same tick), keeps one note on each
// Objective the cap holds: a comment that starts with its marker (`<!-- pendulum:<n>:held -->`), then its record
// (logic.mjs recordLine `held`: the cap, the day's spend and its text, the cap's value, when the hold began and when it
// lifts, and the setting to change), then a line for people. A new hold is a new comment, so the issue's comment count moves and every reader that keys on it
// (`pendulum wait`, serve's kept reads) reads it; once the cap no longer holds the Objective (it started, the cap was
// raised, the day turned, it is no longer ready), the tick edits the note to say so (`lifted`). A tick whose spend could
// not be read writes nothing: that hold is a retry, not the cap. Nothing here decides a pick: the notes only tell.
import { recordAuthor } from "./reconcile.mjs";
import { lastRecord, marker, nextUtcMidnight, recordLine, spendText } from "./logic.mjs";
import { rest } from "./github.mjs";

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
export function holdBody(n, rec) {
  const line = rec.lifted
    ? `Pendulum: ${rec.cap} no longer holds this Objective (held from ${rec.since} to ${rec.lifted}).`
    : `Pendulum: this Objective is ready to start, and ${holdReason(rec)}. ${holdFix(rec.cap, rec.until)}.`;
  return `${MARK(n)}\n${recordLine("held", rec)}\n${line}`;
}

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
 * Issue `n`'s newest hold note among `comments` (oldest first) by Pendulum or someone who can push (`own`,
 * reconcile.mjs recordAuthor): its record with `id` (the comment's) and `url`; null when none holds a readable one.
 */
export function heldOf(comments, n, own = recordAuthor) {
  const mark = MARK(n);
  for (const c of [...(comments || [])].reverse()) {
    const body = String(c?.body || "");
    if (!body.startsWith(mark) || !own(c)) continue;
    const d = lastRecord(body, "held");
    if (!d || !Object.hasOwn(HOLD_CAPS, d.cap) || !Number.isFinite(Date.parse(d.since)) || !Number.isFinite(Date.parse(d.until))) continue;
    return { ...d, id: c.id, url: c.html_url ?? null };
  }
  return null;
}

/** Whether hold note `h` (heldOf) still holds at `now` (ms): not lifted, and its UTC day not over. */
export const holdLive = (h, now) => !!h && !h.lifted && now < Date.parse(h.until);

/**
 * The note writes a tick owes (pure): `read` is each Objective the tick read (`{n, comments}`), `held` the numbers the
 * cap holds now (the DAILY_CAP skips and the relaunches it held), `spend` the tick's read ({spent, unknown, byBilling}),
 * `limit` the cap's value. A held one with no live note for this UTC day gets a new one (`post`; an older note still
 * unlifted is lifted first), its `since` the earliest live note's among the held ones (one hold, however many Objectives
 * join it), else `now`; any other one read with a live-looking note (not lifted) has it lifted. Notes count by `own`'s
 * authors (heldOf). `[{issue, method, id?, body}]`.
 */
export function holdWrites({ read, held, spend, limit, cap = "daily_usd", now, own = recordAuthor }) {
  const holding = new Set(held);
  const until = nextUtcMidnight(now);
  const notes = new Map(read.map(({ n, comments }) => [n, heldOf(comments, n, own)]));
  const today = (h) => holdLive(h, now) && h.cap === cap && Date.parse(h.until) === until;
  const starts = [...holding].map((n) => notes.get(n)).filter(today).map((h) => Date.parse(h.since));
  const since = starts.length ? Math.min(...starts) : now;
  const lift = (n, h) => ({ issue: n, method: "PATCH", id: h.id, body: holdBody(n, { ...stripped(h), lifted: iso(Math.min(now, Date.parse(h.until))) }) });
  const out = [];
  for (const { n } of read) {
    const h = notes.get(n);
    if (holding.has(n)) {
      if (today(h)) continue;
      if (h && !h.lifted) out.push(lift(n, h));
      out.push({ issue: n, method: "POST", body: holdBody(n, holdRecord({ cap, ...spend, limit, since, now })) });
    } else if (h && !h.lifted) out.push(lift(n, h));
  }
  return out;
}
const stripped = ({ id, url, ...rec }) => rec;

/** Make holdWrites' writes on `repo`, each failure said in the log; they decide nothing. */
export async function writeHolds(repo, writes, opts, log) {
  for (const w of writes) {
    const path = w.method === "PATCH" ? `repos/${repo.full}/issues/comments/${w.id}` : `repos/${repo.full}/issues/${w.issue}/comments`;
    await rest(path, { ...opts, method: w.method, body: { body: w.body } }).then(
      () => log(`  #${w.issue}: ${w.method === "POST" ? "daily_usd holds it; noted on the issue" : "its daily_usd hold note marked lifted"}`),
      (e) => log(`  #${w.issue}: its daily_usd hold note could not be written (${String(e?.message || e).slice(0, 120)})`),
    );
  }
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
