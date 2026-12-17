// What Pendulum knows of OpenRouter (https://openrouter.ai), the second hosted provider beside the Vercel AI Gateway: its
// decider kind and key, its hosts and API paths, the shape of its keys and generation ids, where an answer says what it
// cost, its spend-limit errors and its key's limits. It imports nothing, so the settings (inputs.mjs), the decider
// contract's registry (decider.mjs), the gateway relay (gateway-relay.mjs) and doctor read it without loading an adapter.
// Every request Pendulum sends or relays to OpenRouter carries `provider.data_collection: "deny"` (OPENROUTER_PRIVACY):
// OpenRouter then routes only to providers that do not store or train on the data.

export const OPENROUTER = Object.freeze({
  /** The decider kind (decider.mjs DECIDER_VENDORS), as an answer's `name` and a usage record's `decider` carry it. */
  kind: "openrouter",
  /** How a log line, a progress line or a doctor row names it. */
  label: "OpenRouter",
  /** Pendulum's own key for it: on Actions the `openrouter_api_key` input (inputs.mjs), off Actions this file in ~/.config/pendulum. */
  keyInput: "openrouterApiKey",
  keyFile: "openrouter-api-key",
  /** The default decision models: the gateway's (vercel-ai-gateway.mjs), which OpenRouter serves under the same ids. */
  models: Object.freeze({ triage: "perplexity/pplx-decider-v1.2", drift: "baseten/elephant-1" }),
});

/** The one host Pendulum calls and relays to. */
export const OPENROUTER_ORIGIN = "https://openrouter.ai";
/** Its API's path on that host: every endpoint is under it (`/api/v1/chat/completions`, `/api/v1/key`). */
export const OPENROUTER_API = "/api/v1";
/** Sent as `provider` on every request (merged over what a caller sent): no provider that stores or trains on prompts. */
export const OPENROUTER_PRIVACY = Object.freeze({ data_collection: "deny" });
/** An OpenRouter API key's shape (worker-relay.mjs relays one, or withholds it under any other name). */
export const OPENROUTER_KEY_SHAPE = /^sk-or-/i;
/** A generation id: `gen-<digits>-<id>`, a decision's `gen-dec-<digits>-<id>`. */
export const OPENROUTER_GEN_ID = /^gen-[A-Za-z0-9-]{6,96}$/;

/**
 * The `limit_source` values of a spend limit that is spent, so retrying will not help: the account's credits (a 402),
 * the key's own limit, a guardrail's or the workspace's budget (a 403, before the request reaches a provider).
 */
export const OPENROUTER_REFUSALS = new Set(["openrouter_credits", "openrouter_key_limit", "openrouter_guardrail_budget", "openrouter_workspace_budget"]);
/** The one transient spend limit: requests in flight fill the in-flight budget; wait for its Retry-After and send again. */
export const OPENROUTER_IN_FLIGHT = "openrouter_in_flight_budget";
/** The most one in-flight wait takes, and how many sends one call gets in all. */
export const IN_FLIGHT_WAIT_MAX_MS = 60_000;
export const IN_FLIGHT_TRIES = 4;

const obj = (o) => (o && typeof o === "object" && !Array.isArray(o) ? o : null);
const num = (v) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
};
const oneLine = (t, max = 160) => {
  const s = String(t ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};

/** An error answer's `error.metadata.limit_source`, or null. */
export const limitSourceOf = (doc) => {
  const s = obj(obj(obj(doc)?.error)?.metadata)?.limit_source;
  return typeof s === "string" && s.length > 0 && s.length <= 64 ? s : null;
};

/**
 * OpenRouter's refusal for a spent limit, or null: a 402 that is not the in-flight budget (the account's credits; a 402
 * with no `limit_source` is "insufficient credits" too), or a 403 whose `limit_source` is one of OPENROUTER_REFUSALS.
 * `{type, message, provider}`: `type` the limit_source, its message on one line with `cut` (the key cut out).
 */
export function openrouterRefusalOf(status, doc, cut = (t) => t) {
  const source = limitSourceOf(doc);
  if (!((status === 402 && source !== OPENROUTER_IN_FLIGHT) || (status === 403 && source && OPENROUTER_REFUSALS.has(source)))) return null;
  return { type: source ?? "openrouter_credits", message: oneLine(cut(obj(obj(doc)?.error)?.message ?? "")), provider: OPENROUTER.label };
}

/**
 * The wait before sending again a call OpenRouter refused for its in-flight budget (a 402, `limit_source`
 * OPENROUTER_IN_FLIGHT): its Retry-After in seconds, else 2 s, at most IN_FLIGHT_WAIT_MAX_MS. Null for any other answer.
 */
export function inFlightWaitMs(status, doc, retryAfter = null) {
  if (status !== 402 || limitSourceOf(doc) !== OPENROUTER_IN_FLIGHT) return null;
  const s = Number(retryAfter);
  return Math.min(Number.isFinite(s) && s > 0 ? s * 1000 : 2000, IN_FLIGHT_WAIT_MAX_MS);
}

/** A JSON request body with OPENROUTER_PRIVACY merged over its `provider`, as a Buffer; null when it is no JSON object. */
export function withPrivacy(body) {
  let doc;
  try {
    doc = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body));
  } catch {
    return null;
  }
  if (!obj(doc)) return null;
  return Buffer.from(JSON.stringify({ ...doc, provider: { ...(obj(doc.provider) ?? {}), ...OPENROUTER_PRIVACY } }), "utf8");
}

/**
 * What an answer says it cost, `{usd, id}` (either null): `usage.cost` in USD at the body's top level (a stream's last
 * chunk that carries `usage`), and its generation id, the body's `id` (or a stream's first chunk's) or the
 * `x-generation-id` header.
 */
export function openrouterCostOf(doc, first = null, headerId = null) {
  const d = obj(doc);
  const id = [d?.id, obj(first)?.id, headerId].find((v) => typeof v === "string" && OPENROUTER_GEN_ID.test(v)) || null;
  return { usd: num(obj(d?.usage)?.cost), id };
}

/** Whether a stream's chunk carries the call's cost (`usage.cost`), or an error after the answer's status was sent. */
export const costChunk = (e) => num(obj(obj(e)?.usage)?.cost) !== null;
export const errorChunk = (e) => !!obj(obj(e)?.error);

/** OpenRouter's per-token rates and per-use fees (`/api/v1/models` `pricing`), by the gateway price list's keys (gateway-relay.mjs ratesOf). */
const RATE_KEYS = { prompt: "input", input_cache_read: "input", input_cache_write: "input", input_cache_write_1h: "input", completion: "output", internal_reasoning: "output", request: "request", web_search: "web_search" };

/**
 * OpenRouter's model list (`GET /api/v1/models`) as the relay's price list: a Map of model id to an entry in the gateway's
 * shape (`pricing` with its keys, `max_tokens`), so the relay bounds a call the same way. A price that is no listed
 * per-token rate or per-use fee (an image or audio price, a variable `-1`) is kept under its own name when it is not
 * 0, so that model is not bounded and its calls run alone. Null when the answer is no such list.
 */
export function openrouterPriceList(doc) {
  const data = Array.isArray(obj(doc)?.data) ? doc.data : null;
  if (!data) return null;
  const out = new Map();
  for (const m of data) {
    if (!obj(m) || typeof m.id !== "string") continue;
    const pricing = {};
    for (const [k, v] of Object.entries(obj(m.pricing) ?? {})) {
      const to = RATE_KEYS[k];
      // A rate that is no figure (a variable `-1`) stays as it is, so no later one hides it.
      if (to && to in pricing && num(pricing[to]) === null) continue;
      if (to) pricing[to] = num(v) === null ? v : String(Math.max(num(pricing[to]) ?? 0, num(v)));
      else if (num(v) !== 0) pricing[k] = v;
    }
    const most = num(obj(m.top_provider)?.max_completion_tokens) || num(m.context_length) || null;
    out.set(m.id, { id: m.id, pricing, ...(most ? { max_tokens: most } : {}), ...(Array.isArray(m.supported_parameters) ? { supported_parameters: m.supported_parameters } : {}) });
  }
  return out;
}

/**
 * A key's limits from `GET /api/v1/key`'s answer: `{limit, reset, remaining, usage, daily, weekly, monthly, budget}`,
 * `limit` and `remaining` null for a key with no limit, `reset` the limit's period (daily, weekly, monthly) or null for
 * all-time, `budget` the first budget that would refuse (`effective_budget`: its scope, limit and remaining), else
 * null. Null when the answer is no key's.
 */
export function keyLimitsOf(doc) {
  const d = obj(obj(doc)?.data);
  if (!d || num(d.usage) === null) return null;
  const b = obj(d.effective_budget);
  return {
    limit: num(d.limit),
    reset: typeof d.limit_reset === "string" ? d.limit_reset : null,
    remaining: num(d.limit_remaining),
    usage: num(d.usage),
    daily: num(d.usage_daily),
    weekly: num(d.usage_weekly),
    monthly: num(d.usage_monthly),
    budget: b ? { scope: typeof b.scope === "string" ? b.scope : null, limit: num(b.limit_usd), remaining: num(b.remaining_usd), resets: typeof b.resets_at === "string" ? b.resets_at : null } : null,
  };
}

/**
 * Read a key's limits (`GET /api/v1/key`, which spends nothing): `{limits}` (keyLimitsOf), or `{error}`: `auth` (401 or
 * 403), `http-<status>`, `unreadable` or a network error's code. The key goes in the Authorization header only.
 */
export async function readKeyLimits(key, { origin = OPENROUTER_ORIGIN, fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 15_000 } = {}) {
  try {
    const r = await fetchImpl(`${origin}${OPENROUTER_API}/key`, { headers: { authorization: `Bearer ${key}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) {
      await Promise.resolve(r.body?.cancel?.()).catch(() => {});
      return { error: r.status === 401 || r.status === 403 ? "auth" : `http-${r.status}` };
    }
    const limits = keyLimitsOf(await r.json().catch(() => null));
    return limits ? { limits } : { error: "unreadable" };
  } catch (e) {
    return { error: String(e?.cause?.code || e?.name || "error").slice(0, 40) };
  }
}
