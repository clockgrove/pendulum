// The Vercel AI Gateway's decisions endpoint behind the decider contract (decider.mjs), the decision route's gateway
// adapter (decider.mjs GATEWAY; vercel-ai-gateway.mjs names it and its default models). Plain fetch, no SDK. Everything
// Vercel's lives here or in the gateway relay it shares its pricing with: the endpoint, the answer's shape, the cost
// fields and the refusal types. The key is held in this closure only; an error names a code, never the request or the
// key. Each call is priced as the gateway relay prices one (gateway-relay.mjs): the cost the answer reports, else the
// generation it names looked up (`/v1/generation`, its `total_cost`); a call the gateway refused before any model ran is
// $0; any other call with no figure is of unknown cost (usage.mjs UNKNOWN_WHY, decider-hosted.mjs DECISION_UNKNOWN), never $0 or an
// estimate. The verdict comes back at once; the price settles beside it (`spend.settled`), for the caller to book
// (lib/decider.mjs).
import { hostedDecider } from "./decider-hosted.mjs";
import { VERCEL_AI_GATEWAY } from "./vercel-ai-gateway.mjs";
import { GATEWAY_ORIGIN, GEN_ID, LOOKUP_DELAYS_MS, LOOKUP_MAX_MS, PRE_MODEL_ERRORS, UNAVAILABLE_ERRORS, UNBILLED, costOf, errorGenerationId, errorTypeOf, gatewayRefusalOf, generationCost } from "../gateway-relay.mjs";

export { DECIDE_RETRY, DECISION_UNKNOWN, LOOKUP_NONE_TRIES, NEVER_SENT } from "./decider-hosted.mjs";

export const GATEWAY_DECISIONS = `${GATEWAY_ORIGIN}/v1/decisions`;

/** One answer of the endpoint as {verdict, confidence}: a refusal, an unknown choice or no answer is no verdict. */
export function parseDecision(json, question) {
  const answers = Array.isArray(json?.answers) ? json.answers : [];
  const a = answers.find((x) => x?.name === question.name) ?? answers[0];
  if (!a) return { verdict: null, confidence: null, error: "no_answer" };
  if (a.type === "refusal") return { verdict: null, confidence: null, error: "refused" };
  if (a.type !== "choice" || !question.choices.some((c) => c.value === a.choice)) return { verdict: null, confidence: null, error: "no_answer" };
  const c = Number(a.confidence);
  return { verdict: a.choice, confidence: Number.isFinite(c) ? c : null };
}

/**
 * What a 2xx answer of the endpoint says it cost, `{usd, id}` (either null): the endpoint answers in the OpenAI
 * Decisions API's shape, so its gateway metadata is at `provider_metadata.gateway` (`cost`, a string such as
 * "0.0000096", and `generationId`), as Vercel's reference for `/v1/decisions` shows it; `providerMetadata.gateway`, the
 * AI SDK protocol's place (gateway-relay.mjs costOf `sdk`), is read when that is absent. The id falls back to the
 * `x-generation-id` header.
 */
export function decisionCostOf(doc, headerId = null) {
  const top = (o) => (o && typeof o === "object" && !Array.isArray(o) ? o : null);
  const d = top(doc);
  const gw = top(top(d?.provider_metadata)?.gateway) ?? top(top(d?.providerMetadata)?.gateway);
  return costOf({ providerMetadata: { gateway: gw } }, "sdk", null, headerId);
}

/** Whether an answer's `usage` counts tokens: `input_tokens` or `output_tokens` (the endpoint's), or the AI SDK's camelCase. */
const usedTokens = (doc) => {
  const u = doc && typeof doc === "object" && !Array.isArray(doc) && doc.usage && typeof doc.usage === "object" ? doc.usage : null;
  return [u?.input_tokens, u?.output_tokens, u?.inputTokens, u?.outputTokens].some((n) => typeof n === "number" && n > 0);
};

/**
 * What one answer of the endpoint cost, before any lookup, by the relay's rules: `{usd, id, reported}`.
 * - $0 for a call the gateway refused before any model ran: a redirect (never followed); a 400 or 422 whose
 *   `error.type` is one of PRE_MODEL_ERRORS (with any other type, or none, the model may have run: unknown); a 401, 403,
 *   404, 413 or 429; its budget or credits 402 (gatewayRefusalOf); another 4xx with a PRE_MODEL_ERRORS type; a 5xx whose
 *   type is one of UNAVAILABLE_ERRORS that names no generation. A refusal that names a generation is looked up all the
 *   same, as the relay does, and a cost its record gives counts.
 * - A 2xx answer's own reported cost (decisionCostOf): `reported`, and no lookup; a reported $0 for an answer whose
 *   `usage` counts tokens is null (unknown), with no lookup either: under BYOK the gateway may report 0.
 * - Else null (unknown), unless the generation it names (`id`: the gateway's metadata, its top-level `generationId` or
 *   `id`, or the `x-generation-id` header) is looked up and found.
 */
export function answerCost(status, doc, headerId = null) {
  const ok = status >= 200 && status < 300;
  const said = ok ? decisionCostOf(doc, headerId) : { usd: null, id: null };
  const id = said.id || errorGenerationId(doc, headerId);
  if (status >= 300 && status < 400) return { usd: 0, id: null, reported: false };
  const type = errorTypeOf(doc);
  if (status === 400 || status === 422) return type && PRE_MODEL_ERRORS.has(type) ? { usd: 0, id, reported: false } : { usd: null, id, reported: false };
  if (UNBILLED.has(status)) return { usd: 0, id, reported: false };
  if (status === 402 && gatewayRefusalOf(doc)) return { usd: 0, id: null, reported: false };
  // A reported $0 for an answer that used tokens is no figure (#565): under BYOK the provider bills the user's own key
  // and the gateway may report 0, so the call is of unknown cost (`decision-no-cost`), never looked up to a $0 record.
  if (ok && said.usd === 0 && usedTokens(doc)) return { usd: null, id: null, reported: false };
  if (ok) return { usd: said.usd, id, reported: said.usd !== null };
  if (type && status >= 400 && status < 500 && PRE_MODEL_ERRORS.has(type)) return { usd: 0, id, reported: false };
  const top = type ?? errorTypeOf(doc, { topLevel: true });
  if (top && status >= 500 && UNAVAILABLE_ERRORS.has(top) && !id) return { usd: 0, id: null, reported: false };
  return { usd: null, id, reported: false };
}

/** How a decision record says its dollars were found (lib/decider.mjs gatewayRecord). */
export const BASIS = "the Vercel AI Gateway's cost of each decision call (the cost its answer reports, else its generation's total_cost)";

/**
 * The gateway's decider (decider-hosted.mjs hostedDecider): its `/v1/decisions` asked with the question as the endpoint
 * takes it, each try priced by answerCost and, when the answer gave no figure, by the generation it names
 * (`/v1/generation`). One retry on a 429, a 5xx or a network error.
 */
export function gatewayDecider({ key, model, endpoint = GATEWAY_DECISIONS, origin = GATEWAY_ORIGIN, timeoutMs = 30_000, lookupDelaysMs = LOOKUP_DELAYS_MS, lookupMaxMs = LOOKUP_MAX_MS, fetchImpl = (...a) => globalThis.fetch(...a) }) {
  return hostedDecider({
    name: VERCEL_AI_GATEWAY.kind,
    model,
    basis: BASIS,
    key,
    endpoint,
    timeoutMs,
    fetchImpl,
    body: (input, question) => ({ model, input, questions: [question] }),
    parse: parseDecision,
    cost: answerCost,
    genId: GEN_ID,
    lookupOnce: (id, signal) => generationCost(id, { key, origin, fetchImpl, signal }),
    lookupDelaysMs,
    lookupMaxMs,
  });
}
