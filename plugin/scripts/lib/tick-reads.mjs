// What a tick of serve read of GitHub, and what GitHub's answers say is left of a login's hourly requests. github.mjs
// hands every answer here (noteAnswer), so what a tick read is never a list kept by hand; quiet.mjs decides on it.

import { AsyncLocalStorage } from "node:async_hooks";

const READING = new AsyncLocalStorage();
/** Each quota as GitHub's last answer gave it, `{used, remaining, resetAt}`, by its resource and token. In memory only. */
const QUOTAS = new Map();

/**
 * What one tick read, of what is read inside `during`: its pages (`pages`), what GraphQL alone gave it that a round asks
 * again (`waits`, noteWait), the quotas its calls went against (`quotas`), the first moment at which time alone
 * changes what it judged (`until`, noteMoment), and whether a read of it got no answer (`failed`, noteFailed).
 */
export class TickReads {
  constructor() {
    this.pages = new Map();
    this.waits = new Map();
    this.quotas = new Set();
    this.until = Infinity;
    this.failed = false;
  }

  /**
   * Keep the text of each page noted so far, from the loop's cache (`kept(page)`: `{etag, text}`), while that still has
   * the page as this tick first read it: a stage's edits change the listings many times within one long tick.
   */
  keepTexts(kept) {
    for (const page of this.pages.values()) {
      const had = page.text === undefined ? kept(page) : null;
      if (had?.etag === page.etag) page.text = had.text;
    }
  }

  /** Run `fn`, every GitHub answer to it noted here, whatever else this process reads meanwhile. */
  during(fn) {
    return READING.run(this, fn);
  }
}

/**
 * One answer of GitHub's to `method url`, sent with `token`, `accept` and the ETag `sent`. A page is noted with the ETag
 * it had at the tick's first read of it: a change between two reads of one tick is a change since the first. An answer
 * with no page to compare (a refusal, GraphQL, a log cut to its end: `cut`) is not noted: the next whole tick reads it.
 * Nor is the quota of a `spare` token (app-reads.mjs), whose reads the login makes once it is used up.
 */
export function noteAnswer({ url, method = "GET", accept = null, cut = false, sent = null, status, headers, token = null, spare = false }) {
  const reads = READING.getStore();
  const [used, remaining, reset] = ["used", "remaining", "reset"].map((k) => Number.parseInt(headers.get(`x-ratelimit-${k}`) ?? "", 10));
  if (!spare && [used, remaining, reset].every(Number.isFinite)) {
    const quota = `${headers.get("x-ratelimit-resource")} ${token}`;
    QUOTAS.set(quota, { used, remaining, resetAt: reset * 1000 });
    reads?.quotas.add(quota);
  }
  if (!reads || method !== "GET" || cut) return;
  const etag = status === 304 ? sent : status === 200 ? headers.get("etag") : null;
  if (etag) notePage({ url, accept, token, etag });
}

/** A page the tick decides on, as `etag` names it: one GitHub answered, or one the loop's cache still has as GitHub has it. */
export function notePage(page) {
  const pages = READING.getStore()?.pages;
  const key = `${page.token} ${page.accept} ${page.url}`;
  if (pages && !pages.has(key)) pages.set(key, page);
}

/**
 * What GraphQL gave the tick of a pull request (`kind` "pull") or a blocker ("issue"), `facts` as github.mjs waitFacts has
 * them. The first answer to each fact stands, as a page's does; `wrote`: the tick changed it itself since, to these.
 */
export function noteWait({ kind, repo, number, facts, wrote = false }) {
  const waits = READING.getStore()?.waits;
  if (!waits) return;
  const key = `${kind} ${repo.toLowerCase()}#${number}`;
  const had = waits.get(key)?.facts;
  waits.set(key, { key, kind, repo, number: Number(number), facts: wrote ? { ...had, ...facts } : { ...facts, ...had } });
}

/** That a read the tick made got no answer for now, its retries included: no page of it is there to ask again, so the next round is a whole tick. */
export function noteFailed() {
  const reads = READING.getStore();
  if (reads) reads.failed = true;
}

/** That time alone changes, at `at` (ms), what the tick judged at `now`. */
export function noteMoment(at, now = Date.now()) {
  const reads = READING.getStore();
  if (reads && at > now) reads.until = Math.min(reads.until, at);
}

/** The quotas a tick's calls went against (TickReads `quotas`), as GitHub last gave them. */
export const quotasOf = (reads) => [...reads.quotas].map((q) => QUOTAS.get(q));

/** GitHub counts a login's requests by the hour: a quota's window began this long before its reset. */
export const RATE_WINDOW_MS = 60 * 60_000;

/**
 * How long one round of a loop (a tick and its pause, `roundMs` at its interval) takes at `now` so that the login's
 * requests last until GitHub's reset: `{ms, quota}`, `quota` the one that asks for the longest, null for none. The pace is
 * that of everything on that login, taken to go on: its use since the window began, with the hour before counted as one
 * that used the whole limit, evenly. So an even use slows nothing, and a burst just after a reset (every loop that waited
 * for it goes at once) is no pace of its own. Where that pace needs more than what is left, the round grows by as much,
 * and never past the reset. Every loop of the login does the same, so together they fit.
 */
export function pacedRound(quotas, { roundMs, now }) {
  let out = { ms: roundMs, quota: null };
  for (const q of quotas) {
    const left = q.resetAt - now;
    const gone = RATE_WINDOW_MS - left;
    if (left <= 0 || gone <= 0) continue;
    const need = ((q.used + q.remaining + q.used) / (RATE_WINDOW_MS + gone)) * left;
    if (need <= q.remaining) continue;
    const ms = q.remaining > 0 ? Math.min(left, (roundMs * need) / q.remaining) : left;
    if (ms > out.ms) out = { ms, quota: q };
  }
  return out;
}
