// OpenRouter's decisions endpoint (`POST /api/v1/decisions`) behind the decider contract (decider.mjs), the hosted
// decider a key picks when Pendulum has no Vercel AI Gateway key (decider.mjs HOSTED). Plain fetch, no SDK, through the
// loop every hosted decider shares (decider-hosted.mjs). Everything OpenRouter's lives here or in openrouter.mjs: the
// endpoint, the question's and the answer's shape (questions and answers by name, the input as `state`), the cost
// (`usage.cost`, else the generation's `total_cost`), its spend-limit errors, and `provider.data_collection: "deny"` on
// every request. A call refused before any model ran is $0; any other call with no figure is of unknown cost, never $0 or
// an estimate.
import { hostedDecider } from "./decider-hosted.mjs";
import { IN_FLIGHT_TRIES, OPENROUTER, OPENROUTER_API, OPENROUTER_GEN_ID, OPENROUTER_ORIGIN, OPENROUTER_PRIVACY, inFlightWaitMs, openrouterCostOf, openrouterRecordCost, openrouterRefusalOf } from "./openrouter.mjs";
import { LOOKUP_DELAYS_MS, LOOKUP_MAX_MS, generationCost } from "../gateway-relay.mjs";

/** The request's JSON: the input as the one `state` entry, the question by its name, with each choice's description as its criterion. */
export function decisionBody(model, input, question) {
  const criteria = Object.fromEntries(question.choices.map((c) => [c.value, c.description || c.value]));
  return { model, state: [input], questions: { [question.name]: { type: "choice", instructions: question.instructions, criteria } }, provider: { ...OPENROUTER_PRIVACY } };
}

/** The answer to the question, by its name, as {verdict, confidence}: a refusal, an unknown choice or no answer is no verdict. */
export function parseAnswer(json, question) {
  const answers = json?.answers && typeof json.answers === "object" && !Array.isArray(json.answers) ? json.answers : {};
  const a = answers[question.name];
  if (!a || typeof a !== "object") return { verdict: null, confidence: null, error: "no_answer" };
  if (a.type === "refusal") return { verdict: null, confidence: null, error: "refused" };
  if (a.type !== "choice" || !question.choices.some((c) => c.value === a.choice)) return { verdict: null, confidence: null, error: "no_answer" };
  const c = Number(a.confidence);
  return { verdict: a.choice, confidence: Number.isFinite(c) ? c : null };
}

/** The answers that bill nothing: OpenRouter refused the call before it reached a provider (a 402 or 403 spend limit among them). */
const UNBILLED = new Set([400, 401, 402, 403, 404, 413, 422, 429]);

/**
 * What one answer cost, before any lookup: `{usd, id, reported}`. $0 for a redirect (never followed) and for UNBILLED; a
 * 2xx answer's cost (openrouterCostOf: `usage.cost`, on the user's own provider key plus the provider's charge) as
 * `reported`; else unknown, looked up by the generation it names (its `id`, or the `x-generation-id` header; none on the
 * user's own provider key).
 */
export function answerCost(status, doc, headerId = null) {
  if (status >= 300 && status < 400) return { usd: 0, id: null, reported: false };
  const { usd, id } = openrouterCostOf(doc, null, headerId);
  if (UNBILLED.has(status)) return { usd: 0, id: null, reported: false };
  const ok = status >= 200 && status < 300;
  if (ok && usd !== null) return { usd, id, reported: true };
  return { usd: null, id, reported: false };
}

/** How a decision record says its dollars were found (lib/decider.mjs gatewayRecord). */
export const BASIS = "OpenRouter's cost of each decision call (its answer's usage.cost, else its generation's total_cost)";

/**
 * OpenRouter's decider (decider-hosted.mjs hostedDecider). One retry on a 429, a 5xx or a network error; a 402 for the
 * in-flight budget waits its Retry-After and is sent again (IN_FLIGHT_TRIES sends at most, then `rate_limited`); a spent
 * credit, key, guardrail or workspace limit is `billing` (402) or `auth` (403) with OpenRouter's reason as `refused`;
 * any other 402 is `vendor` and any other 403 `refused`, for that call alone.
 */
export function openrouterDecider({ key, model, origin = OPENROUTER_ORIGIN, timeoutMs = 30_000, lookupDelaysMs = LOOKUP_DELAYS_MS, lookupMaxMs = LOOKUP_MAX_MS, fetchImpl = (...a) => globalThis.fetch(...a) }) {
  return hostedDecider({
    name: OPENROUTER.kind,
    model,
    basis: BASIS,
    key,
    endpoint: `${origin}${OPENROUTER_API}/decisions`,
    timeoutMs,
    fetchImpl,
    body: (input, question) => decisionBody(model, input, question),
    parse: parseAnswer,
    cost: answerCost,
    genId: OPENROUTER_GEN_ID,
    lookupOnce: (id, signal) => generationCost(id, { key, origin, path: `${OPENROUTER_API}/generation`, cost: openrouterRecordCost, fetchImpl, signal }),
    lookupDelaysMs,
    lookupMaxMs,
    wait: inFlightWaitMs,
    waitTries: IN_FLIGHT_TRIES,
    refusal: (status, doc) => openrouterRefusalOf(status, doc),
  });
}
