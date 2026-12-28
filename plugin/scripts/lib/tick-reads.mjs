// What a tick of serve read of GitHub, and what GitHub's answers say is left of a login's hourly requests. github.mjs
// hands every answer here (noteAnswer), so what a tick read is never a list kept by hand; quiet.mjs decides on it.

import { AsyncLocalStorage } from "node:async_hooks";

const READING = new AsyncLocalStorage();
/** Each quota as GitHub's last answer gave it, `{used, remaining, resetAt}`, by its resource and token. In memory only. */
const QUOTAS = new Map();

/** The pages one tick read (`pages`) and the quotas its calls went against (`quotas`), those made inside `during`. */
export class TickReads {
  constructor() {
    this.pages = new Map();
    this.quotas = new Set();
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
 */
export function noteAnswer({ url, method = "GET", accept = null, cut = false, sent = null, status, headers, token = null }) {
  const reads = READING.getStore();
  const [used, remaining, reset] = ["used", "remaining", "reset"].map((k) => Number.parseInt(headers.get(`x-ratelimit-${k}`) ?? "", 10));
  if ([used, remaining, reset].every(Number.isFinite)) {
    const quota = `${headers.get("x-ratelimit-resource")} ${token}`;
    QUOTAS.set(quota, { used, remaining, resetAt: reset * 1000 });
    reads?.quotas.add(quota);
  }
  if (!reads || method !== "GET" || cut) return;
  const etag = status === 304 ? sent : status === 200 ? headers.get("etag") : null;
  const key = `${token} ${accept} ${url}`;
  if (etag && !reads.pages.has(key)) reads.pages.set(key, { url, accept, token, etag });
}

/** The quotas a tick's calls went against (TickReads `quotas`), as GitHub last gave them. */
export const quotasOf = (reads) => [...reads.quotas].map((q) => QUOTAS.get(q));

/** GitHub counts a login's requests by the hour: a quota's window began this long before its reset. */
export const RATE_WINDOW_MS = 60 * 60_000;

/**
 * How long one round of a loop (a tick and its pause, `roundMs` at its interval) takes at `now` so that the login's
 * requests last until GitHub's reset: `{ms, quota}`, `quota` the one that asks for the longest, null for none. A quota's
 * use since its window began, by everything on that login, is taken to go on; where that is more than what is left, the
 * round grows by as much, and never past the reset. Every loop of the login does the same, so together they fit.
 */
export function pacedRound(quotas, { roundMs, now }) {
  let out = { ms: roundMs, quota: null };
  for (const q of quotas) {
    const left = q.resetAt - now;
    const gone = RATE_WINDOW_MS - left;
    if (left <= 0 || gone <= 0) continue;
    const need = (q.used / gone) * left;
    if (need <= q.remaining) continue;
    const ms = q.remaining > 0 ? Math.min(left, (roundMs * need) / q.remaining) : left;
    if (ms > out.ms) out = { ms, quota: q };
  }
  return out;
}
