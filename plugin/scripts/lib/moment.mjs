// One moment of a pass: a stretch of its code that reads GitHub and decides, with no wait in it, where a second read of
// the same thing would ask what was answered just now. Inside one, a read made again takes the first one's answer.
import { AsyncLocalStorage } from "node:async_hooks";
import { pooled } from "./logic.mjs";

/** The moment the running code is in: its answers by the read cache they were asked through, then by what was asked. */
const here = new AsyncLocalStorage();
/** The moments still open. */
const moments = new Set();

/** The open moment the running code is in, or null. Code a moment started that outlives it is in none. */
const current = () => (moments.has(here.getStore()) ? here.getStore() : null);

/**
 * Run `fn` as one moment (askOnce); inside another it goes on in that one. Work of this process outside it (a timer, a
 * watch, another pass) reads for itself. No wait on time and no model's run belongs in one: momentOver ends what it
 * holds where such a wait is made (waitOut).
 */
export async function sameMoment(fn) {
  if (current()) return fn();
  const moment = new Map();
  moments.add(moment);
  try {
    return await here.run(moment, fn);
  } finally {
    moments.delete(moment);
  }
}

/**
 * Forget what every open moment was answered: the next read of anything asks GitHub again. A write of this process does
 * (github.mjs call) as it is sent and as it is answered, so nothing read before it, or while it was under way, passes for
 * what stands after it; and so does a wait (waitOut).
 */
export function momentOver() {
  for (const m of moments) m.clear();
}

/** Run `fn`, which takes time (a wait, a model's run, a trial merge): nothing read before it or during it answers a read after it. */
export async function waitOut(fn) {
  momentOver();
  try {
    return await fn();
  } finally {
    momentOver();
  }
}

/**
 * `read()`'s answer; in a moment, the answer an equal read of it got or is about to get. Equal reads have the same `key`
 * and go through the same read cache (`by`): one made with a cache of its own to be answered in full never takes a
 * conditional read's answer. A failure is the answer of those who asked while the read was under way, and of nobody after.
 */
export async function askOnce(by, key, read) {
  const moment = current();
  if (!moment) return read();
  const asked = moment.get(by) ?? new Map();
  moment.set(by, asked);
  if (asked.has(key)) return asked.get(key);
  const mine = read();
  asked.set(key, mine);
  try {
    return await mine;
  } catch (e) {
    if (asked.get(key) === mine) asked.delete(key);
    throw e;
  }
}

/** As many reads as a moment sends at once: GitHub's secondary rate limit counts concurrent requests. */
export const READS_AT_ONCE = 6;

/**
 * Start `reads` (functions, each making one read, those needed first named first) together, READS_AT_ONCE at a time, and
 * wait for none: the code that follows makes its reads in its own order, stops where it stops, and takes the answers
 * that are there or on their way (askOnce). A failed one that code has not asked for by then is asked again when it
 * does. Nothing is read outside a moment, and nothing more once the moment has ended.
 */
export function askAhead(reads) {
  const moment = current();
  if (!moment) return;
  void pooled(reads, READS_AT_ONCE, async (read) => {
    if (!moments.has(moment)) return;
    try {
      await read();
    } catch {
      // Asked again by the code that needs it, if any does.
    }
  });
}
