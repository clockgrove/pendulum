// The one loop behind each hosted provider's decider (decider-vercel-ai-gateway.mjs, decider-openrouter.mjs): a question
// sent to the provider's decisions endpoint with plain fetch, retried as below, and each try priced by the provider's own
// rules. A provider module gives the request body, the answer's parse, what an answer says it cost and how a generation's
// record is looked up; nothing here names a provider. The key is held in the caller's closure only; an error names a code,
// never the request or the key. The verdict comes back at once; the price settles beside it (`spend.settled`), for the
// caller to book (lib/decider.mjs).
import { setTimeout as sleep } from "node:timers/promises";
import { causeCode } from "../network.mjs";
import { DECIDER_ERRORS, OUTAGE_ERRORS, errorOf, roundCallUsd } from "./decider.mjs";

/** Fetch failures whose request never left this machine (its socket never connected): no generation ran, $0. */
export const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
/** How many "no record" answers (404) end a lookup: a provider writes a record seconds after the answer, or not at all. */
export const LOOKUP_NONE_TRIES = 2;

/**
 * A generation's cost from its record, tried at `delaysMs` within `maxMs` by `lookupOnce(id, signal)` (gateway-relay.mjs
 * generationCost's answer): `{usd}`, or `{none: true}` when the provider said LOOKUP_NONE_TRIES times it has no record
 * (it stops then), or `{failed: true}` when the tries or the bound ran out on failed lookups (a 5xx, a 429, a network
 * error, a record with no cost yet).
 */
async function lookedUp(id, { lookupOnce, delaysMs, maxMs }) {
  const started = Date.now();
  let wait = 0;
  let none = 0;
  for (const ms of delaysMs) {
    const delay = Math.max(ms, wait);
    if (Date.now() + delay >= started + maxMs) break;
    await sleep(delay);
    const left = started + maxMs - Date.now();
    if (left <= 0) break;
    const r = await lookupOnce(id, AbortSignal.timeout(Math.min(60_000, left)));
    if (r.usd !== undefined) return { usd: r.usd };
    if (r.none && (none += 1) >= LOOKUP_NONE_TRIES) return { none: true };
    wait = r.retryAfterMs || 0;
  }
  return { failed: true };
}

/**
 * Why a hosted decision try is of unknown cost (usage.mjs UNKNOWN_WHY), decided by what came back, never by text:
 * - `decision-no-cost`: the provider answered (2xx) and gave no cost for it: its answer reported none, and it named no
 *   generation or its generation has no record;
 * - `decision-lookup`: the generation it named was looked up and every lookup failed, or the lookup's bound passed;
 * - `decision`: the call failed after it was sent, with no figure and no record to price it.
 */
export const DECISION_UNKNOWN = Object.freeze({ noCost: "decision-no-cost", lookup: "decision-lookup", failed: "decision" });

/** The pause before the one retry, 2 s; `sleep` is its clock, which tests replace. */
export const DECIDE_RETRY = { ms: 2_000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * A decider (decider.mjs DeciderAdapter) for one hosted provider. `body(input, question)` is the request's JSON,
 * `parse(doc, question)` the answer, `cost(status, doc, headerId)` what one answer says it cost before any lookup
 * (`{usd, id, reported}`, usd null: unknown), `genId` the shape of a generation id the provider can look up and
 * `lookupOnce(id, signal)` one try at its record. `wait(status, doc, retryAfter)` (optional): the ms to wait before
 * sending again a call the provider refused for a transient limit (OpenRouter's in-flight budget), null for any other
 * answer; such a send is no retry of the two below and no call of its own, `waitTries` sends at most, then
 * `rate_limited`. `refusal(status, doc)` (optional): the provider's own refusal for a spent limit, `{type, message}`,
 * carried on the answer as `refused`; with it, a 402 or 403 is `billing` or `auth` only when it names one.
 *
 * One retry on a 429, a 5xx or a network error, after DECIDE_RETRY's pause. The verdict comes back as soon as the
 * provider answers; the answer carries `spend`: `calls` (the tries that reached the provider: one that never left this
 * machine, or that `signal` ended before it was sent, costs nothing and is no call), `model`, `started`, `ended`, and
 * `settled`, a promise (never rejected) of what they cost in usage.mjs's unknown-spend shape: `usd` the known dollars
 * (null when none was priced), `usdUnknown` the tries of unknown cost with `usdUnknownWhy` their reasons
 * (DECISION_UNKNOWN). A lookup runs aside, up to `lookupMaxMs`. `call()` (optional), asked before each try is sent, counts
 * it against the caller's calls and says whether it may be sent; refused, the answer is `budget`. An answer that is the
 * provider's outage (OUTAGE_ERRORS) carries `outage`, the provider's `origin` and the last try's `code`, unless `signal` ended the call.
 */
export function hostedDecider({ name, model, basis, key, endpoint, timeoutMs = 30_000, fetchImpl = (...a) => globalThis.fetch(...a), body: bodyOf, parse, cost: costOf, genId, lookupOnce, lookupDelaysMs, lookupMaxMs, wait = null, waitTries = 0, refusal = null }) {
  // One try's dollars, or `{why}` (unknown, DECISION_UNKNOWN): the reported cost as is; else the larger of its base and
  // its record's cost. `answered`: the provider answered 2xx.
  const price = async (cost, answered) => {
    const unknown = (lookup = null) => (typeof cost.usd === "number" ? cost.usd : { why: lookup?.failed ? DECISION_UNKNOWN.lookup : answered ? DECISION_UNKNOWN.noCost : DECISION_UNKNOWN.failed });
    if (cost.reported || !cost.id || !genId.test(cost.id)) return unknown();
    const looked = await lookedUp(cost.id, { lookupOnce, delaysMs: lookupDelaysMs, maxMs: lookupMaxMs }).catch(() => ({ failed: true }));
    return typeof looked.usd === "number" ? Math.max(looked.usd, cost.usd ?? 0) : unknown(looked);
  };
  return {
    name,
    model,
    basis,
    async decide(input, question, { signal = null, call = null } = {}) {
      const body = JSON.stringify(bodyOf(input, question));
      const started = new Date().toISOString();
      const tries = [];
      const done = (answer) => {
        const settled = Promise.all(tries).then((each) => {
          const known = each.filter((u) => typeof u === "number");
          const why = [...new Set(each.filter((u) => typeof u !== "number").map((u) => u?.why ?? DECISION_UNKNOWN.failed))];
          return { usd: known.length ? roundCallUsd(known.reduce((s, u) => s + u, 0)) : null, ...(why.length ? { usdUnknown: each.length - known.length, usdUnknownWhy: why } : {}) };
        });
        return { ...answer, spend: { model, calls: tries.length, started, ended: new Date().toISOString(), settled } };
      };
      let error = "vendor";
      // What the last try came back with, for an answer that is the provider's outage: its HTTP status, or the code of
      // the network error that ended it.
      let code = "";
      let refused = null;
      let waits = 0;
      // A send again after a transient limit is the same call: counted once, by the caller and in `spend.calls`.
      let resend = false;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (signal?.aborted) break;
        // The caller's count of calls (outbox.mjs judgeCalls) refused this try: none is sent.
        const again = resend;
        resend = false;
        if (!again && call && !call()) {
          error = "budget";
          break;
        }
        try {
          const res = await fetchImpl(endpoint, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body, redirect: "manual", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
          const text = await res.text().catch(() => null);
          let doc = null;
          try {
            doc = text === null ? null : JSON.parse(text);
          } catch {
            doc = null;
          }
          // A transient limit (no model ran, nothing billed): wait as the provider asks and send again, as no retry of the
          // two; one that outlasts waitTries sends is `rate_limited`.
          const transient = !res.ok && wait ? wait(res.status, doc, res.headers.get("retry-after")) : null;
          if (transient !== null && waits < waitTries - 1) {
            waits += 1;
            attempt -= 1;
            resend = true;
            await sleep(transient, null, signal ? { signal } : {}).catch(() => {});
            continue;
          }
          // A body that broke off is no answer the cost can be read from: only the generation it names prices it.
          const cost = text === null ? { usd: null, id: res.headers.get("x-generation-id"), reported: false } : costOf(res.status, doc, res.headers.get("x-generation-id"));
          tries.push(price(cost, res.ok && text !== null));
          if (res.ok) return done(doc ? parse(doc, question) : { verdict: null, confidence: null, error: "vendor" });
          error = errorOf(res.status);
          code = `HTTP ${res.status}`;
          // With a refusal reader, `auth` and `billing` (which hand the stage's later calls to its harness) are only a
          // spent limit it names; another 402 or 403 is this call's alone.
          if (refusal && (res.status === 402 || res.status === 403)) {
            refused = refusal(res.status, doc);
            if (!refused) error = transient !== null ? "rate_limited" : res.status === 403 ? "refused" : "vendor";
          }
          if (res.status !== 429 && res.status < 500) break;
        } catch (e) {
          // Sent, then timed out, reset or ended: the provider may have run the model, so the try is of unknown cost.
          if (!NEVER_SENT.has(e?.cause?.code)) tries.push(Promise.resolve({ why: DECISION_UNKNOWN.failed }));
          error = "unavailable";
          code = causeCode(e);
        }
        if (signal?.aborted) break;
        if (attempt < 2) await DECIDE_RETRY.sleep(DECIDE_RETRY.ms);
      }
      return done({ verdict: null, confidence: null, error: DECIDER_ERRORS.includes(error) ? error : "vendor", ...(refused ? { refused } : {}), ...(OUTAGE_ERRORS.includes(error) && !signal?.aborted ? { outage: { origin: new URL(endpoint).origin, code } } : {}) });
    },
  };
}
