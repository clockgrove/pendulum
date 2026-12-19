// The decision-model adapter contract (docs/ADAPTERS.md). Every vendor that answers Pendulum's typed questions sits behind
// this one shape, so a second vendor is one module beside the others (decider-*.mjs) and one entry in the registry below,
// not a refactor. No vendor-side state: each question is one stateless call. Callers open a decider through
// lib/decider.mjs, which picks the vendor by the decision route, and name none: a vendor's origin, model ids, error
// shapes and pricing stay in its own module.
import { OPENROUTER } from "./openrouter.mjs";
import { VERCEL_AI_GATEWAY } from "./vercel-ai-gateway.mjs";

/**
 * @typedef {{ type: "choice", name: string, instructions: string, choices: { value: string, description?: string }[] }} Question
 * @typedef {{ verdict: string | null, confidence: number | null, error?: string, spend?: object }} Answer  `error` is one
 *   of DECIDER_ERRORS. `spend`: what a vendor that bills per call reports it cost (a gateway's: `usd`, its tries of
 *   unknown cost as `usdUnknown`/`usdUnknownWhy`, `calls`, `model`, `started`, `ended`, `settled`); a vendor that keeps
 *   its own usage record (decider-harness.mjs) gives none.
 *
 * @typedef {object} DeciderAdapter
 * @property {string} name  The vendor.
 * @property {string} model  The decision model asked.
 * @property {string} [basis]  A vendor that bills per call: how its decision record says the dollars were found.
 * @property {(input: string, question: Question, options?: { signal?: AbortSignal, issue?: number, repo?: string }) => Promise<Answer>} decide  Never
 *   throws: a failure is `error` with no verdict. `signal` ends the call early; `issue` and `repo` (`owner/name`) name
 *   the Objective a call made outside a stage is about, for its spend record (lib/decision-spend.mjs).
 */

// A decision call can cost under a millionth of a dollar ($0.0000096): its dollars are kept to 1e-10, not rounded to
// the micro-dollar per call, so a sum of many is not inflated (#565).
export const roundCallUsd = (n) => Math.round(n * 1e10) / 1e10;

/**
 * The error codes an answer carries. Callers decide on the code, never on a message. `budget` is the interface's own
 * (lib/decider.mjs): a non-essential call not made because the stage's max_usd has less known left than its cap.
 */
export const DECIDER_ERRORS = Object.freeze(["auth", "billing", "rate_limited", "unavailable", "timeout", "invalid", "refused", "no_answer", "vendor", "budget"]);

/**
 * The codes that are the vendor's outage, never a judgement: no answer came from the provider (a network error, a 5xx),
 * or a limit refused the call. Such an answer carries `outage`, {origin, code}: the provider's origin, for a probe, and
 * what the call came back with (`HTTP <status>`, a network error's code, or ""), unless the caller ended the call.
 * `timeout` is none: the stage's harness ran out of its call's time while its provider's host answered.
 */
export const OUTAGE_ERRORS = Object.freeze(["unavailable", "rate_limited"]);

/**
 * The codes of an unmade judgement whose Block is the vendor's (cause `outage`), any other Pendulum's: OUTAGE_ERRORS and
 * `timeout`. What triage, the fence check and the fix-progress check read; the conflict check alone asks a timed-out
 * question again and Blocks on a second timeout as Pendulum's (kept.mjs).
 */
export const UNJUDGED_OUTAGE = Object.freeze([...OUTAGE_ERRORS, "timeout"]);

/** An HTTP status as one of DECIDER_ERRORS: 402 is the vendor's credits or billing. */
export const errorOf = (status) => (status === 401 || status === 403 ? "auth" : status === 402 ? "billing" : status === 429 ? "rate_limited" : status >= 500 ? "unavailable" : status >= 400 ? "invalid" : "vendor");

/**
 * The gateway adapter: the one the decision route's `gateway`, and `auto` with its key, open (lib/decider.mjs) when
 * Pendulum has a key for it. `{kind, label, keyInput, keyFile, models}`: its kind (DECIDER_VENDORS), the name a line
 * gives it, the resolved input and the ~/.config/pendulum file Pendulum's own key for it comes from, and its default
 * model for each model setting (`triage`, `drift`). Callers read these, never a vendor's own names.
 */
export const GATEWAY = VERCEL_AI_GATEWAY;

/**
 * The hosted providers a decision call can go to, in the order a key picks them: the Vercel AI Gateway, then OpenRouter.
 * With keys for both, the gateway answers (docs/ADAPTERS.md, Decision model). Each has GATEWAY's fields.
 */
export const HOSTED = Object.freeze([VERCEL_AI_GATEWAY, OPENROUTER]);
/** The hosted provider of kind `kind`, or null (the stage's harness, or none). */
export const hostedOf = (kind) => HOSTED.find((h) => h.kind === kind) ?? null;
/** How a line names the hosted providers: "the Vercel AI Gateway or OpenRouter". */
export const HOSTED_LABEL = `the ${HOSTED.map((h) => h.label).join(" or ")}`;
/** How a sentence names one hosted provider (`kind`, or the provider itself): "the Vercel AI Gateway", "OpenRouter". */
export const hostedName = (h) => {
  const p = typeof h === "string" ? hostedOf(h) : h;
  return p === VERCEL_AI_GATEWAY ? `the ${p.label}` : (p?.label ?? "");
};

/** The vendors: each hosted provider's decision model (HOSTED), and the stage's own harness on its own login. */
export const DECIDER_VENDORS = Object.freeze([...HOSTED.map((h) => h.kind), "harness"]);

/** The adapter for `vendor` (DECIDER_VENDORS). The vendor module loads only here. */
export async function openVendor({ vendor = GATEWAY.kind, ...options }) {
  if (vendor === VERCEL_AI_GATEWAY.kind) {
    const { gatewayDecider } = await import("./decider-vercel-ai-gateway.mjs");
    return gatewayDecider(options);
  }
  if (vendor === OPENROUTER.kind) {
    const { openrouterDecider } = await import("./decider-openrouter.mjs");
    return openrouterDecider(options);
  }
  if (vendor === "harness") {
    const { harnessDecider } = await import("./decider-harness.mjs");
    return harnessDecider(options);
  }
  throw new TypeError(`unknown decider vendor ${vendor}`);
}
