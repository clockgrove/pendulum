// The metering relay for an opted-in Vercel AI Gateway or OpenRouter key (#97). A repository that opts its own gateway key
// in to the worker's shell (lib/worker-secrets.mjs, NAME VERCEL_AI_GATEWAY_API_KEY or AI_GATEWAY_API_KEY, or OpenRouter's
// OPENROUTER_API_KEY: RELAYED_NAMES, RELAY_PROVIDERS) no longer hands the key to the sandbox: Pendulum's stage process holds it and runs this relay; the worker's shell gets a per-stage token
// under that name and the relay's address
// in PENDULUM_GATEWAY_URL. Each call the relay forwards is priced and counted into the Objective's spend (the pass's usage
// record: max_usd, daily_usd, `usd`, the progress line, the scorecard), and the relay refuses calls once the cap is
// reached, so a pipeline's spend through the key is capped live by numbers the model cannot edit.
//
// - Where it listens: a Unix socket (mode 600, or 660 for the agent's group on a runner) in a directory the agent cannot
//   write, and, with no sandbox at all (a developer's own session), a TCP port on this machine's 127.0.0.1. Sandboxed
//   commands reach the socket through a forwarder Pendulum's bwrap shim starts on the command namespace's own 127.0.0.1
//   (relay-shim.mjs). The token gates every call: another local user or process that reaches the socket or the port
//   gets nothing without it.
// - What it forwards: only the gateway's generation endpoints (POST; an image edit's multipart body as sent) and its
//   read-only model list (GET) on ROUTES, only to GATEWAY_ORIGIN, and OpenRouter's (under /api/v1, each JSON body with
//   `provider.data_collection: "deny"` merged in) only to openrouter.ai; to each provider only with its own key, in
//   place of the token, and an allowlist of
//   request and response headers. Never another path or method, a method override, a redirect it follows, an absolute
//   URL, CONNECT or an upgrade. The key is cut out of every response in each form a text can carry it.
// - A video job (the AI SDK's start and status calls, #843): its cost is known only when it ends, so the relay follows
//   it. Its start is checked against the cap as any call, and the job it names (its `operation`) is in flight and
//   unbooked until a status answer says it ended (completed, error or cancelled), which books its cost as any answer's.
//   A status call is relayed only for a job this relay started in this pass, and is no billable call of its own. With a
//   cap, no new billable call is relayed while a job is unbooked, so spend cannot stack past the cap on a cost not yet
//   known. At the pass's end the relay polls each job still unbooked itself, until a status answer ends it. A job whose
//   status answers 404 or 410, or still unended UPSTREAM_TIMEOUT_MS after its start, is of unknown cost (the start's
//   reported cost, if it gave one), so no job holds a pass for ever. A start with a webhook (`callbackUrl`), or with a
//   body that is no JSON object, is refused: its end would never pass the relay, or the relay cannot tell.
// - Pricing, from what the caller cannot write: the gateway's own fields at fixed top-level places (an AI SDK protocol
//   response's or an image edit's `providerMetadata.gateway`, a stream's last event's), and the generation's cost looked up with the same key
//   (`/v1/generation?id=` by the answer's top-level generation id, or its x-generation-id header on a stream); the larger
//   of the two counts. A reported cost is booked at once and the lookup reconciles it aside (the gateway records a
//   generation seconds after the answer); with no reported cost the call waits for the lookup. OpenRouter's the same way:
//   its answer's `usage.cost` (on the user's own provider key, plus the provider's charge), its `/api/v1/generation`; its
//   spent credit, key, guardrail or workspace limit (a 402 or 403 naming it) is its refusal, and its in-flight budget (a
//   402 that says so) is waited out and the call sent again (IN_FLIGHT_TRIES sends). A request body echoed
//   into a response (a tool's schema, a tool call's input) is never read.
// - A call that cost nothing, by structure: one that never left this machine (its socket never connected, or never
//   finished its TLS handshake: `unsent`); a refusal before any model ran (the gateway's known 4xx, or its error type
//   for one, PRE_MODEL_ERRORS; a 5xx saying no generation ran, UNAVAILABLE_ERRORS); a redirect, which is never followed.
// - A failed call whose cost the gateway did not report (an error status, a broken answer, a timeout, a stream that
//   carried an error and no finish) is a call of unknown cost (#483): never $0, never an estimate. It adds nothing to the
//   dollars, is counted in the pass's and the stage's `unknown`, and marks the pass's usage record (usage.mjs
//   UNKNOWN_WHY `relay`); relaying goes on. One that names its generation is looked up, and when the gateway's record
//   comes its cost is booked and the call is no longer unknown; with a cap, one such call at a time waits for its record
//   (HOLD_MAX_MS). A complete answer that cannot be priced is a call of unknown cost too. No count of such calls stops
//   the relay or the stage: the stage goes on, and only the gateway key's own budget bounds what they really cost.
// - The call log: one line per call in the stage's usage directory (CALL_LOG), no body and no key; a video job's status
//   polls only on the line of the one that books it.
// - The cap: calls are relayed only while a harness pass runs, and only while the pass's spend through the key is under
//   the pass's budget (what max_usd left when the pass started). Reserve before send (#903): each billable call is
//   bounded before it is sent, its worst case from its request and the gateway's own price list (`GET /v1/models`, read
//   once per pass; boundOf), and is admitted while the pass's booked dollars, the reservations of the calls in flight
//   and its bound fit in the budget; else it waits, in arrival order, holding no reservation and no body, until
//   settlements free enough. Its reservation is freed once its cost is booked and any lookup that may add to it has
//   ended. A call the price list cannot bound runs alone, as every call did before (every OpenRouter call: its routing
//   may pick a provider dearer than the model's listed price); so does one whose bound does not fit
//   even with nothing else in flight, so the cap can be passed by that one call's cost. A call booked above its bound
//   is marked in the call log, and its model runs alone for the rest of the pass. Spend the gateway did not report is
//   unknown and never counted against the cap, so the cap can be passed by it; the harness's own spend in a running
//   pass is not read here either (only its final, reported figure counts, between passes). The gateway key's own
//   budget bounds what is really spent.
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { dirname, join } from "node:path";
import { OPENROUTER, OPENROUTER_API, OPENROUTER_GEN_ID, OPENROUTER_ORIGIN, costChunk, errorChunk, inFlightWaitMs, IN_FLIGHT_TRIES, openrouterCostOf, openrouterRecordCost, openrouterRefusalOf, withPrivacy } from "./adapters/openrouter.mjs";
import { VERCEL_AI_GATEWAY } from "./adapters/vercel-ai-gateway.mjs";
import { RELAYED_SECRET_KEYS, RELAYED_OPENROUTER_KEYS, secretForms } from "./inputs.mjs";
import { markUnknown } from "./usage.mjs";

/** The Vercel AI Gateway's host (RELAY_PROVIDERS has OpenRouter's). */
export const GATEWAY_ORIGIN = "https://ai-gateway.vercel.sh";
/**
 * The worker secret NAMEs whose value is relayed, never handed over (inputs.mjs RELAYED_SECRET_KEYS): the shell gets the
 * relay's token under the name its `worker_secrets` entry uses. AI_GATEWAY_API_KEY goes once Assetgrove, Clockgrove and
 * raccoon-world have renamed to VERCEL_AI_GATEWAY_API_KEY.
 */
export const RELAYED_NAMES = RELAYED_SECRET_KEYS;
/** How a line names them: "VERCEL_AI_GATEWAY_API_KEY, AI_GATEWAY_API_KEY or OPENROUTER_API_KEY". */
export const RELAYED_LABEL = `${RELAYED_NAMES.slice(0, -1).join(", ")} or ${RELAYED_NAMES.at(-1)}`;
/**
 * The providers the relay forwards to, by kind: each one's label, host, the worker secret names that carry its key (new
 * name first), its key's shape, and its generation ids' shape. One relay holds a key for each provider the worker
 * secrets name, and a route reaches only a provider it holds a key for.
 */
export const RELAY_PROVIDERS = Object.freeze({
  [VERCEL_AI_GATEWAY.kind]: Object.freeze({ kind: VERCEL_AI_GATEWAY.kind, label: VERCEL_AI_GATEWAY.label, origin: GATEWAY_ORIGIN, names: RELAYED_SECRET_KEYS.filter((n) => !RELAYED_OPENROUTER_KEYS.includes(n)), keyShape: /^vck_/i, genId: /^gen_[A-Za-z0-9]{6,64}$/, generation: "/v1/generation", models: "/v1/models" }),
  [OPENROUTER.kind]: Object.freeze({ kind: OPENROUTER.kind, label: OPENROUTER.label, origin: OPENROUTER_ORIGIN, names: RELAYED_OPENROUTER_KEYS, keyShape: /^sk-or-/i, genId: OPENROUTER_GEN_ID, generation: `${OPENROUTER_API}/generation`, recordCost: openrouterRecordCost, models: `${OPENROUTER_API}/models` }),
});
/** The provider of a worker secret NAME the relay relays (RELAYED_NAMES), or null. */
export const relayedProviderOf = (name) => Object.values(RELAY_PROVIDERS).find((p) => p.names.includes(name)) ?? null;
/** The relay's address in the worker's shell (`http://127.0.0.1:<port>`): the AI SDK's createGateway takes `${it}/v4/ai` as baseURL. */
export const RELAY_URL_ENV = "PENDULUM_GATEWAY_URL";
/** The worker's own state directory, outside the checkout, kept for the stage. */
export const STATE_DIR_ENV = "PENDULUM_STATE_DIR";
/** A path the relay answers without the token, with its probe id: Pendulum's probes check a command reaches this relay. */
export const RELAY_PING = "/.pendulum-relay/ping";
/** A value with a Vercel AI Gateway or OpenRouter key's shape (worker-relay.mjs relays it, or withholds it under any other name). */
export const GATEWAY_KEY_SHAPE = /^(vck_|sk-or-)/i;
/** The most of one JSON answer the relay keeps to price it (a stream keeps only its first and last events). */
export const MAX_PRICED_BYTES = 128 * 1024 * 1024;
/** When a generation's cost is looked up after the call (the gateway records it a little later). */
export const LOOKUP_DELAYS_MS = [1000, 3000, 6000, 12000, 20000, 30000];
/** The most those tries take, each given what is left of it: their waits come to 72 s. */
export const LOOKUP_MAX_MS = 2 * 60_000;
/**
 * How long a pass's end waits for the lookups once its calls in flight have ended: the prices of calls just answered,
 * and the records of failed calls of unknown cost. Past it no lookup is tried again: a call still unpriced stays of
 * unknown cost, and a record that comes later is never read, so a pass's totals are final when given. The wait for the
 * calls in flight before it is not bounded here: each may take up to UPSTREAM_TIMEOUT_MS (20 minutes).
 */
export const ENDPASS_LOOKUP_MS = 5 * 60_000;
/**
 * How long a complete answer's lookup goes on while the lookup itself fails (a 5xx, a 429, a network error: anything but
 * a cost or "no record"), and how far apart its further tries are. The call was billed and only this endpoint prices it,
 * so the relay waits, holding the call's place at the cap, for the real figure. Ten minutes is half of what one relayed call may itself
 * take (UPSTREAM_TIMEOUT_MS), so a queued caller waits no longer than it already may; past it the call is of unknown
 * cost, as for a record that never comes.
 */
export const LOOKUP_OUTAGE_MS = 10 * 60_000;
export const LOOKUP_RETRY_MS = 15_000;
/** The most of a lookup's Retry-After the relay waits before its next try. */
export const LOOKUP_RETRY_AFTER_MAX_MS = 60_000;
/**
 * How long a call may take upstream, sending to the last byte of its answer (a long image generation, a video's one-call
 * stream): the relay's only time limit on a sent call, with no first-byte or idle limit beside it. A video takes minutes,
 * and the AI SDK's own wait for a polled one is ten (generateVideo's poll timeoutMs default), well inside it.
 */
export const UPSTREAM_TIMEOUT_MS = 20 * 60_000;
/**
 * The TCP keepalive on each upstream call's socket (#145). Node's global agent probes after 1 s idle and then every
 * second; Vercel's edge answers about 27 probes on a connection and then none, so ten unanswered probes later the kernel
 * ended a call whose answer was still silent with ETIMEDOUT, about 38 s in. One probe a minute keeps a silent call (and
 * any NAT on the path) alive past UPSTREAM_TIMEOUT_MS (27 probes a minute apart outlast it), and still finds a dead peer
 * about 70 s after its last answer.
 */
export const UPSTREAM_KEEPALIVE_MS = 60_000;
/** How long a request's body may take to arrive once the relay reads it (not while it waits its turn under a cap). */
export const BODY_TIMEOUT_MS = 5 * 60_000;

/**
 * An image edit's body cap: its reference images travel in it, base64 in JSON (a real four-photo turnaround came to
 * 38.5 MiB). A call waiting at the cap holds no body; the first in line reads its own to bound it.
 */
export const EDITS_MAX_BYTES = 128 * 1024 * 1024;

/**
 * What the relay forwards: method, path (no query) and the request's size cap. `family` says where its cost is read:
 * `sdk` (the AI SDK's gateway protocol: `providerMetadata.gateway` at the top level, or in a stream's `costEvent`: a
 * language model's `finish`, a video's one `result` event, as @ai-sdk/gateway's gatewayVideoEventSchema has it),
 * `openai` (an OpenAI- or Anthropic-compatible answer: its top-level generation id, looked up), `image` (an OpenAI-compatible
 * image edit: the gateway's `providerMetadata.gateway` at the top level if it adds one, else as `openai`), `free` (the
 * model list). An image edit's body is multipart form data (the AI SDK's OpenAI provider, fetch with FormData) or JSON
 * with data URLs; either passes as sent, its content-type and boundary untouched, up to a few reference images. `job`: a
 * video job's `start` or `status` call (the header's video-job bullet), each answer one JSON body. `openrouter`: OpenRouter's
 * OpenAI-compatible calls under /api/v1 (its `usage.cost`, in a stream's last chunk that carries it), each JSON body
 * sent with `provider.data_collection: "deny"` merged in. `provider`: the one RELAY_PROVIDERS entry it goes to.
 */
const VERCEL = VERCEL_AI_GATEWAY.kind;
export const ROUTES = [
  { method: "POST", path: /^\/v[1-9]\/ai\/(language-model|image-model|embedding-model|decision-model|reranking-model)$/, family: "sdk", provider: VERCEL, maxBytes: 64 * 1024 * 1024 },
  { method: "POST", path: /^\/v[1-9]\/ai\/video-model$/, family: "sdk", costEvent: "result", provider: VERCEL, maxBytes: 64 * 1024 * 1024 },
  { method: "POST", path: /^\/v[1-9]\/ai\/video-model\/start$/, family: "sdk", job: "start", provider: VERCEL, maxBytes: 64 * 1024 * 1024 },
  { method: "POST", path: /^\/v[1-9]\/ai\/video-model\/status$/, family: "sdk", job: "status", provider: VERCEL, maxBytes: 64 * 1024 * 1024 },
  { method: "POST", path: /^\/v1\/(chat\/completions|responses|embeddings|messages|images\/generations)$/, family: "openai", provider: VERCEL, maxBytes: 64 * 1024 * 1024 },
  { method: "POST", path: /^\/v1\/images\/edits$/, family: "image", provider: VERCEL, maxBytes: EDITS_MAX_BYTES },
  { method: "GET", path: /^\/v[1-9]\/ai\/config$|^\/v1\/models$/, family: "free", provider: VERCEL, maxBytes: 0 },
  { method: "POST", path: /^\/api\/v1\/(chat\/completions|completions|embeddings|decisions)$/, family: "openrouter", provider: OPENROUTER.kind, maxBytes: 64 * 1024 * 1024 },
  { method: "GET", path: /^\/api\/v1\/models$/, family: "free", provider: OPENROUTER.kind, maxBytes: 0 },
];
/** The most of a 402's body the relay reads to tell OpenRouter's in-flight refusal; one longer is no such refusal. */
const IN_FLIGHT_BODY_MAX = 64 * 1024;

/**
 * The request headers passed on; every other one is dropped. The AI SDK's own (ai@7.0.165, @ai-sdk/gateway 4.0.138, as
 * recorded in plugin/test/fixtures/ai-sdk-7.0.165-requests.json): ai-gateway-protocol-version, ai-gateway-auth-method,
 * the model in ai-model-id or, for a language model, ai-language-model-id, ai-<kind>-model-specification-version,
 * ai-language-model-streaming, and ai-o11y-* on Vercel. The gateway refuses a call without its model header (400).
 * idempotency-key: the AI SDK sends one with a video job's start, so a start it retries is not a second job.
 * http-referer and x-title: OpenRouter's optional attribution of a call to an app, sent on its routes alone.
 */
export const REQUEST_HEADERS = /^(content-type|accept|accept-language|user-agent|idempotency-key|anthropic-version|anthropic-beta|http-referer|x-title|ai-(gateway-protocol-version|gateway-auth-method|model-id|[a-z]+-model-(id|specification-version|streaming)|o11y-[a-z-]+))$/;
/** The response headers passed back; every other one is dropped. */
const RESPONSE_HEADERS = /^(content-type|retry-after|x-vercel-id|x-request-id|request-id|x-ratelimit-[a-z-]+)$/;

const num = (v) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
};
export const GEN_ID = RELAY_PROVIDERS[VERCEL_AI_GATEWAY.kind].genId;
/** The provider whose generation id `id` is (each provider's ids have a shape of their own), or null. */
const idProvider = (id) => (typeof id === "string" ? (Object.values(RELAY_PROVIDERS).find((p) => p.genId.test(id)) ?? null) : null);
/** The answers that bill nothing: the gateway refused the call before any model ran. */
export const UNBILLED = new Set([400, 401, 403, 404, 413, 422, 429]);
/**
 * The gateway's own 402 refusals, by their error type: a team, project, key or user budget spent
 * (`quota_for_entity_exceeded`), or no Vercel AI Gateway Credits left (`insufficient_funds`). Refused before any model ran, so
 * $0; any other 402 is a failed call of unknown cost.
 */
export const GATEWAY_REFUSALS = new Set(["quota_for_entity_exceeded", "insufficient_funds"]);
/**
 * The gateway's error types for a call it refused before any model ran (as `@ai-sdk/gateway` reads them): a key, a
 * request, a rate limit, a model or a route it would not take. Such an answer costs $0 only with a 4xx status and the
 * type at `error.type`; a 5xx is looked up, or is of unknown cost, whatever its type. A provider's failure (`failed_dependency`)
 * or the gateway's own (`internal_server_error`) may come after a model ran: not these.
 */
export const PRE_MODEL_ERRORS = new Set(["authentication_error", "invalid_request_error", "rate_limit_exceeded", "model_not_found", "not_found", "forbidden", "customer_verification_required"]);
/**
 * The 5xx error types for a call no generation ran for (#148): the gateway or its provider had no capacity
 * (`service_unavailable_error`: the gateway's 503, "provider capacity or gateway service unavailable" in Vercel's AI
 * Gateway reference), a provider overloaded (`overloaded_error`, Anthropic's, through `/v1/messages`) or rate limited
 * (`rate_limit_exceeded`, the gateway's; `rate_limit_error`, Anthropic's). With such a type at `error.type`, or at the
 * body's top level when it has no `error` object (the gateway writes both shapes, as for its 402), and no generation id
 * in the body or header, the call costs $0 and is no unknown cost; with an id it is of unknown cost until its record comes.
 */
export const UNAVAILABLE_ERRORS = new Set(["service_unavailable_error", "overloaded_error", "rate_limit_exceeded", "rate_limit_error"]);
/**
 * With a cap, how long a failed call that names its generation holds its place at the cap waiting for another such call's record.
 * Past it the call goes on as a failure that names no generation (of unknown cost, never looked up), so a record that
 * never comes holds each later failure for this long at most, not for its lookup's two minutes.
 */
export const HOLD_MAX_MS = 15_000;
/**
 * The longest path a Unix socket may have, in bytes: 108 on Linux and 104 on macOS (sun_path), less the closing NUL.
 * openRelay refuses a longer one with this reason, not the kernel's EINVAL.
 */
export const UNIX_SOCKET_PATH_MAX = process.platform === "darwin" ? 103 : 107;
/** The per-call log, in the stage's usage directory (no sandbox writes there): one JSON line per call. */
export const CALL_LOG = "relay-calls.jsonl";
/** The most lines the call log takes; past them, one closing line counts the calls left out. */
export const CALL_LOG_MAX_LINES = 2000;

/**
 * The gateway's error type in an error answer's body, at `error.type` (its standard error shape); else null. `topLevel`:
 * a body with no `error` object is read at its own `type` too, the other shape the gateway writes (gatewayRefusalOf).
 */
export function errorTypeOf(doc, { topLevel = false } = {}) {
  const top = (o) => (o && typeof o === "object" && !Array.isArray(o) ? o : null);
  const d = top(doc);
  const e = top(d?.error) ?? (topLevel ? d : null);
  return typeof e?.type === "string" && /^[a-z0-9_]{1,64}$/.test(e.type) ? e.type : null;
}

/**
 * One try at a generation's record (`<path>?id=`, its `data.total_cost`: the gateway's `/v1/generation`, OpenRouter's
 * `/api/v1/generation`, the same answer; `cost(data)` reads it, OpenRouter's adding the provider's charge on the user's
 * own key, openrouterRecordCost) with `key`, ended by `signal`: {usd}, {none}
 * (the gateway answered 404: no record), or {failed} (anything else: a 5xx, a 429, a redirect, a network error, a record
 * with no cost yet), with the wait its Retry-After asks for (`retryAfterMs`). The relay's lookups and the gateway
 * decider's (adapters/decider-vercel-ai-gateway.mjs) both price a call by it.
 */
export async function generationCost(id, { key, origin = GATEWAY_ORIGIN, path = "/v1/generation", cost = (data) => num(data?.total_cost), fetchImpl = globalThis.fetch, signal = null }) {
  try {
    const r = await fetchImpl(`${origin}${path}?id=${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${key}`, accept: "application/json" }, redirect: "manual", ...(signal ? { signal } : {}) });
    if (r.ok) {
      const usd = cost((await r.json())?.data);
      return usd !== null ? { usd } : { failed: true };
    }
    const after = Number(r.headers?.get?.("retry-after"));
    // The answer's body is not read: dropped, so its connection is not held.
    await Promise.resolve(r.body?.cancel?.()).catch(() => {});
    if (r.status === 404) return { none: true };
    return { failed: true, retryAfterMs: Number.isFinite(after) && after > 0 ? Math.min(after * 1000, LOOKUP_RETRY_AFTER_MAX_MS) : 0 };
  } catch {
    return { failed: true };
  }
}

/** An error answer's generation id, from the provider's own places: its top-level `generationId` or `id`, or the header; `genId` its shape. */
export function errorGenerationId(doc, headerId = null, genId = GEN_ID) {
  const d = doc && typeof doc === "object" && !Array.isArray(doc) ? doc : null;
  return [d?.generationId, d?.id, headerId].find((v) => typeof v === "string" && genId.test(v)) || null;
}

/**
 * The model a call names, for the call log: its allowlisted model header, else a JSON body's or a form's `model`; kept
 * only when it has a model id's shape (`provider/name`, at most 80 characters). The caller chose it: the stage's held
 * secrets are masked in the log (worker.mjs finish).
 */
export function modelOf(headers, body, type = "") {
  const clean = (v) => (typeof v === "string" && v.length <= 80 && /^[a-z0-9][a-z0-9.-]*\/[A-Za-z0-9][\w.:-]*$/.test(v) ? v : null);
  const h = clean(headers?.["ai-language-model-id"]) ?? clean(headers?.["ai-model-id"]);
  if (h || !body?.length) return h;
  if (/^application\/json/i.test(type)) {
    try {
      const j = JSON.parse(body.toString("utf8"));
      return clean(j && typeof j === "object" && !Array.isArray(j) ? j.model : null);
    } catch {
      return null;
    }
  }
  if (/^multipart\/form-data/i.test(type)) return clean(/name="model"\r\n(?:[^\r\n]*\r\n)*\r\n([^\r\n]{1,120})\r\n/.exec(body.subarray(0, 64 * 1024).toString("latin1"))?.[1]);
  return null;
}

/**
 * The gateway's budget or credits refusal in a 402 answer's body, or null: its error type (at `error.type`, or `type` at
 * the top level) one of GATEWAY_REFUSALS, with its message on one line, clipped, and `cut` (the key cut out).
 */
export function gatewayRefusalOf(doc, cut = (t) => t) {
  const top = (o) => (o && typeof o === "object" && !Array.isArray(o) ? o : null);
  const d = top(doc);
  const e = top(d?.error) ?? d;
  if (!e || typeof e.type !== "string" || !GATEWAY_REFUSALS.has(e.type)) return null;
  const one = cut(typeof e.message === "string" ? e.message : "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { type: e.type, message: one.length > 160 ? `${one.slice(0, 159).trimEnd()}…` : one, provider: VERCEL_AI_GATEWAY.label };
}

/**
 * A provider's refusal for its own budget or credits in an answer, or null: the gateway's 402 (gatewayRefusalOf), or
 * OpenRouter's spent credit, key, guardrail or workspace limit (a 402 or 403, adapters/openrouter.mjs
 * openrouterRefusalOf). `{type, message, provider}`.
 */
export function providerRefusalOf(provider, status, doc, cut = (t) => t) {
  if (provider === OPENROUTER.kind) return openrouterRefusalOf(status, doc, cut);
  return status === 402 ? gatewayRefusalOf(doc, cut) : null;
}

/** How a Block reason or a log line names a provider's refusal: `Vercel AI Gateway refused: <type> (<message>)`, or OpenRouter's. */
export const gatewayRefusalText = (r) => `${r.provider || VERCEL_AI_GATEWAY.label} refused: ${r.type}${r.message ? ` (${r.message})` : ""}`;

/** A Blocked stage's reason with the gateway's refusal in this stage named first (the worker may have stopped on it). */
export function withGatewayRefusal(reason, refused) {
  if (!refused) return reason;
  const named = gatewayRefusalText(refused);
  return !reason ? named : reason.includes(named) ? reason : `${named}; ${reason}`;
}

/**
 * A Blocked stage's reason with what the relay saw named first: the gateway's own refusal (withGatewayRefusal).
 * `totals`: the relay's (totals()).
 */
export const stageBlockReason = (reason, totals) => withGatewayRefusal(reason, totals?.gatewayRefused ?? null);

/**
 * A Blocked stage's cause (logic.mjs BLOCK_CAUSES) beside stageBlockReason: the gateway's budget or credits refusal in
 * this stage is the cause (the worker may have stopped on it); anything else keeps `cause`.
 */
export function stageBlockCause(cause, totals) {
  if (totals?.gatewayRefused) return "gateway-budget";
  return cause;
}
/** What a call after a provider's budget or credits refusal is told, after the refusal itself. */
const refusedMore = (label) => `Pendulum's gateway relay refuses further calls to ${label} in this stage: this is ${label}'s own budget or credits, not Pendulum's max_usd. Stop and report it`;
/** A video job's status answers that say it ended (@ai-sdk/gateway's gatewayVideoStatusResponseSchema): its cost is booked then. */
export const JOB_ENDS = new Set(["completed", "error", "cancelled"]);
/** How often the relay polls an unbooked video job's status at a pass's end: the AI SDK's own interval (generateVideo's poll intervalMs default). */
export const JOB_POLL_MS = 5000;
/**
 * How long the relay waits for the gateway's price list (`GET /v1/models`) at a pass's first billable call. Past it, or
 * on any failure, the pass has no price list: every billable call is one the relay cannot bound and runs alone, as
 * before reservations.
 */
export const PRICES_TIMEOUT_MS = 60_000;

/** A price list's per-token rates: input-side and output-side keys, and their `<key>_tiers` lists of {cost}. */
const INPUT_RATES = new Set(["input", "input_cache_read", "input_cache_write", "audio_input_token_cost"]);
const OUTPUT_RATES = new Set(["output", "audio_output_token_cost"]);
/** The keys an `image_dimension_quality_pricing` entry or a `video_duration_pricing` entry may carry beside its cost. */
const IMAGE_PRICE_KEYS = new Set(["cost", "size", "quality", "style", "min_pixels", "max_pixels"]);
const VIDEO_PRICE_KEYS = new Set(["cost_per_second", "resolution", "mode", "audio", "voice_control", "duration_over_seconds"]);
/** Per-use fees: charged per search the model runs, which only a search tool or a model that searches unasked runs (boundOf). */
const PER_USE_FEES = new Set(["web_search", "maps_search"]);

/**
 * The highest of each rate a model's `pricing` lists (the gateway's `/v1/models`), over every variant it names (tiers by
 * length, a service tier's `long_context`, `regional`, `service_tiers`, `fast`), times its peak multiplier: {input,
 * output, request, image, second, mult, perUse}, `perUse` true when it lists a per-use fee (PER_USE_FEES), which boundOf
 * decides on from the request; or null when a term in it cannot be bounded from the request (a price that
 * `varies_by_provider`, a token price per video, an image price per operation, or any key not named here) or it lists no
 * rate at all.
 */
export function ratesOf(pricing) {
  const r = { input: 0, output: 0, request: 0, image: 0, second: 0, mult: 1, perUse: false, any: false };
  const take = (k, v) => {
    const n = num(v);
    if (n === null) return false;
    r[k] = Math.max(r[k], n);
    r.any = true;
    return true;
  };
  const walk = (p) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) return false;
    for (const [k, v] of Object.entries(p)) {
      const tiers = k.endsWith("_tiers") ? k.slice(0, -"_tiers".length) : null;
      if (INPUT_RATES.has(k) || OUTPUT_RATES.has(k)) {
        if (!take(INPUT_RATES.has(k) ? "input" : "output", v)) return false;
      } else if (tiers && (INPUT_RATES.has(tiers) || OUTPUT_RATES.has(tiers))) {
        if (!Array.isArray(v) || !v.every((t) => take(INPUT_RATES.has(tiers) ? "input" : "output", t?.cost))) return false;
      } else if (k === "request" || k === "image") {
        if (!take(k, v)) return false;
      } else if (k === "image_dimension_quality_pricing") {
        if (!Array.isArray(v) || !v.every((e) => e && typeof e === "object" && Object.keys(e).every((x) => IMAGE_PRICE_KEYS.has(x)) && take("image", e.cost))) return false;
      } else if (k === "video_duration_pricing") {
        if (!Array.isArray(v) || !v.every((e) => e && typeof e === "object" && Object.keys(e).every((x) => VIDEO_PRICE_KEYS.has(x)) && take("second", e.cost_per_second))) return false;
      } else if (k === "fast") {
        if (!walk(v)) return false;
      } else if (k === "long_context") {
        // A tier's rates past a prompt length: the highest of them bounds any length.
        const { threshold, ...rates } = v && typeof v === "object" && !Array.isArray(v) ? v : {};
        if (num(threshold) === null || !walk(rates)) return false;
      } else if (PER_USE_FEES.has(k)) {
        if (num(v) === null) return false;
        r.perUse = true;
      } else if (k === "regional" || k === "service_tiers") {
        if (!v || typeof v !== "object" || Array.isArray(v) || !Object.values(v).every(walk)) return false;
      } else if (k === "peak_pricing") {
        const m = num(v?.multiplier);
        if (m === null) return false;
        r.mult = Math.max(r.mult, m);
      } else if (k === "varies_by_provider") {
        if (v !== false && v !== null) return false;
      } else return false;
    }
    return true;
  };
  return walk(pricing) && r.any ? r : null;
}

/** The gateway's price list (`GET /v1/models`'s answer) as a Map of model id to its entry; null when it is no such list. */
export function priceList(doc) {
  const data = doc && typeof doc === "object" && Array.isArray(doc.data) ? doc.data : null;
  if (!data) return null;
  const out = new Map();
  for (const m of data) if (m && typeof m === "object" && typeof m.id === "string") out.set(m.id, m);
  return out;
}

/** Part types that carry media other than an image, and keys that name a file the body does not hold. */
const MEDIA_TYPES = new Set(["input_audio", "input_file", "document", "video", "audio"]);
const FILE_KEYS = new Set(["file_id", "fileId", "file_data", "fileData", "input_audio", "inlineData", "inline_data"]);
const MEDIA_TYPE_KEYS = ["mediaType", "media_type", "mimeType", "mime_type"];

/**
 * What a JSON request carries that its own bytes do not bound in tokens: `remote`, content named by address (a URL of any
 * scheme, but a JSON schema's own `$schema`, `$id` or `$ref`); `media`, media other than an image (an audio, video or
 * document part, a media type or data URL that is no image, a file by id). An inline image is bounded by its bytes, as
 * text is: base64 of a compressed image runs to far more bytes than the tokens the providers bill for it. Walked
 * without recursion, so no depth of nesting throws.
 */
export function carriesOf(doc) {
  const out = { remote: false, media: false };
  const stack = [["", doc]];
  while (stack.length) {
    const [key, v] = stack.pop();
    if (FILE_KEYS.has(key)) out.media = true;
    if (typeof v === "string") {
      if (/^data:/i.test(v)) out.media ||= !/^data:image\//i.test(v);
      else if (!/^\$(schema|id|ref)$/.test(key) && /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) out.remote = true;
      if (key === "type" && MEDIA_TYPES.has(v)) out.media = true;
      if (MEDIA_TYPE_KEYS.includes(key) && !/^image\//i.test(v)) out.media = true;
    } else if (Array.isArray(v)) for (const x of v) stack.push(["", x]);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) stack.push([k, x]);
  }
  return out;
}

/** The request field that caps a route's output tokens, by the API each route speaks; none for the others. */
const OUTPUT_CAPS = [
  [/\/ai\/(language|decision)-model$/, ["maxOutputTokens"]],
  [/^(\/api)?\/v1\/(chat\/)?completions$/, ["max_tokens", "max_completion_tokens"]],
  [/^\/v1\/responses$/, ["max_output_tokens"]],
  [/^\/v1\/messages$/, ["max_tokens"]],
];

/**
 * A billable call's worst-case cost in dollars before it is sent, from its request and the gateway's price list
 * (`prices`, priceList): null when the list cannot bound it, and the relay then sends it alone.
 * - JSON bodies only: a multipart body (an image edit) is not bounded.
 * - Input tokens are at most the body's bytes (a tokenizer makes at most one token per byte), at the model's highest
 *   input-side rate. A body that names content by URL, or carries media other than an inline image (a document's or a
 *   clip's tokens follow its pages or seconds, not its bytes), is not bounded (carriesOf).
 * - Output tokens are at most the request's own cap in the field its route honours (OUTPUT_CAPS), else the model's
 *   listed `max_tokens`, at its highest output-side rate; with an output rate and neither, the call is not bounded.
 *   Times the request's `n`.
 * - A per-image price: `n` images (1 when unnamed, as the APIs default) at the highest per-image price listed, on an
 *   image-generation route only. A per-second price: `n` videos of the model's longest supported duration (or the
 *   request's `duration`, if longer or the model lists none), at the highest per-second price, on a video route only.
 *   Either with provider options set is not bounded: they may ask for more. A per-request fee once.
 * - A per-use fee (a search) is charged only for a search the model runs: none when the request enables no tool
 *   (searchAsked) and the model runs none unasked (searchesUnasked). Otherwise the call is not bounded. A call booked
 *   above its bound all the same makes its model run alone for the rest of the pass, as any call does.
 * - All of it times the model's peak multiplier.
 */
export function boundOf({ path, model, body, type = "", prices }) {
  const entry = model && prices ? prices.get(model) : null;
  const r = entry ? ratesOf(entry.pricing) : null;
  if (!r) return null;
  // JSON only: a multipart body (an image edit) is not read field by field, so it runs alone.
  if (!/^application\/json/i.test(type)) return null;
  const bytes = body?.length ?? 0;
  let doc;
  try {
    doc = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const carries = carriesOf(doc);
  if (carries.remote || carries.media) return null;
  if (r.perUse && (searchesUnasked(entry) || searchAsked(doc))) return null;
  const count = (v, dflt) => {
    if (v === undefined || v === null) return dflt;
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 ? n : null;
  };
  const n = count(doc.n, 1);
  if (n === null) return null;
  let usd = r.request + bytes * r.input;
  if (r.output > 0) {
    const names = OUTPUT_CAPS.find(([re]) => re.test(path))?.[1] ?? [];
    const caps = names.map((k) => doc[k]).filter((v) => v !== undefined && v !== null);
    if (caps.some((v) => count(v, null) === null)) return null;
    const listed = num(entry.max_tokens);
    const most = caps.length ? Math.max(...caps.map(Number)) : listed > 0 ? listed : null;
    if (most === null) return null;
    usd += n * most * r.output;
  }
  // Provider options may ask for more images or seconds than `n` and `duration` say: such a call is not bounded.
  const options = doc.providerOptions && typeof doc.providerOptions === "object" ? Object.values(doc.providerOptions).some((o) => o && typeof o === "object" && Object.keys(o).length) : doc.providerOptions !== undefined && doc.providerOptions !== null;
  if (r.image > 0) {
    if (!/\/ai\/image-model$|^\/v1\/images\/generations$/.test(path) || options) return null;
    usd += n * r.image;
  }
  if (r.second > 0) {
    if (!/\/video-model(\/start)?$/.test(path) || options) return null;
    const asked = num(doc.duration);
    const listed = entry.video_capabilities?.supported_durations_seconds;
    const longest = Array.isArray(listed) && listed.length && listed.every((d) => num(d) !== null) ? Math.max(...listed.map(Number)) : null;
    // A model bills at least its shortest supported clip: the longest it supports bounds any request.
    const seconds = longest !== null ? Math.max(longest, asked ?? 0) : asked;
    if (seconds === null) return null;
    usd += n * seconds * r.second;
  }
  return usd * r.mult;
}

/**
 * Whether a model searches without being asked, from its price-list entry: it is tagged `web-search` and takes no
 * `tools` among its `supported_parameters`, so a search is its own (perplexity/sonar), not a tool the request enables.
 */
export function searchesUnasked(entry) {
  const tags = Array.isArray(entry?.tags) ? entry.tags : [];
  const params = Array.isArray(entry?.supported_parameters) ? entry.supported_parameters : [];
  return tags.includes("web-search") && !params.includes("tools");
}

/**
 * Whether a request enables a tool or a search, by the fields each API names them in: any `tools` (the AI SDK's, OpenAI's
 * and Anthropic's), OpenAI's `web_search_options` or xAI's `search_parameters`. Any tool counts: a provider's search
 * tool is one of them, under whatever name.
 */
export function searchAsked(doc) {
  const tools = doc.tools;
  const some = (v) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length) && !(typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length);
  return some(tools) || some(doc.web_search_options) || some(doc.search_parameters);
}

/** The route a request takes, or null: refused. */
export function routeOf(method, target) {
  if (typeof target !== "string" || target.includes("?") || target.includes("#")) return null;
  return ROUTES.find((r) => r.method === method && r.path.test(target)) || null;
}

/**
 * What one answer says it cost, from fixed places the caller cannot write: {usd, id}, either null. `doc` is the parsed JSON
 * body (or, for a stream, its last event that names the gateway's metadata: the `finish` event), `first` a stream's first
 * event, `headerId` the answer's `x-generation-id` header (the gateway sends it on a stream). An `sdk` answer's cost and
 * id: `providerMetadata.gateway.cost` (a string, "0.007") and `.generationId` at its top level, else the header's id. An
 * `openai` answer's: its top-level generation id (or the header's), looked up. An `image` answer's: the gateway's
 * top-level `providerMetadata.gateway` cost and id when it adds them, else as `openai`. Any other shape names neither, and
 * the call fails closed.
 */
export function costOf(doc, family, first = null, headerId = null) {
  const top = (o) => (o && typeof o === "object" && !Array.isArray(o) ? o : null);
  const d = top(doc);
  const fromHeader = typeof headerId === "string" && GEN_ID.test(headerId) ? headerId : null;
  if (family === "sdk") {
    const gw = top(top(d?.providerMetadata)?.gateway);
    return { usd: num(gw?.cost), id: typeof gw?.generationId === "string" && GEN_ID.test(gw.generationId) ? gw.generationId : fromHeader };
  }
  if (family === "openai" || family === "image") {
    const gw = family === "image" ? top(top(d?.providerMetadata)?.gateway) : null;
    const id = [gw?.generationId, d?.id, top(first)?.id, fromHeader].find((v) => typeof v === "string" && GEN_ID.test(v)) || null;
    return { usd: num(gw?.cost), id };
  }
  if (family === "openrouter") return openrouterCostOf(doc, first, headerId);
  return { usd: null, id: null };
}

/**
 * The key (or each of a list of keys) cut out of a byte stream in each form a text can carry it (inputs.mjs secretForms: itself, JSON-escaped,
 * URL-encoded, base64 at each offset): each occurrence becomes `***`, also one split across two chunks.
 */
export function keyCutter(key) {
  const forms = [...new Set([key].flat().flatMap((k) => [String(k), ...secretForms(k)]))].filter(Boolean).map((f) => Buffer.from(f, "utf8"));
  const longest = Math.max(...forms.map((f) => f.length));
  const mask = Buffer.from("***");
  let carry = Buffer.alloc(0);
  const cut = (buf) => {
    let out = buf;
    for (const k of forms) {
      const parts = [];
      let from = 0;
      for (let i = out.indexOf(k, from); i !== -1; i = out.indexOf(k, from)) {
        parts.push(out.subarray(from, i), mask);
        from = i + k.length;
      }
      parts.push(out.subarray(from));
      out = Buffer.concat(parts);
    }
    return out;
  };
  return {
    push(chunk) {
      const data = cut(Buffer.concat([carry, Buffer.from(chunk)]));
      // A form's start at the end waits for the next chunk.
      const keep = Math.min(data.length, longest - 1);
      carry = data.subarray(data.length - keep);
      return data.subarray(0, data.length - keep);
    },
    end() {
      const rest = cut(carry);
      carry = Buffer.alloc(0);
      return rest;
    },
    /** Whether `text` (a header value) carries the key in any form. */
    carries: (text) => forms.some((f) => String(text).includes(f.toString("utf8"))),
  };
}

/**
 * One upstream call through Node's own http(s) client, with `timeoutMs` for the whole of it (fetch's agent would cut a
 * slow model's first byte at 300 s): {status, headers: Map, body: async iterable of decoded bytes}. Never follows a
 * redirect. A compressed answer is decoded, so its cost can be read. Its socket probes the peer every `keepAliveMs`
 * (UPSTREAM_KEEPALIVE_MS), not the global agent's every second, and is its own (`connection: close`): never a pooled
 * socket that probed every second while it waited. The agent stays Node's own, so an operator's proxy (HTTPS_PROXY with
 * NODE_USE_ENV_PROXY) still applies.
 *
 * Two facts about a call that failed are told by structure, never by an error's text. A rejection carries `unsent`: the
 * request cannot have left this machine, because its socket was still connecting when the request got it and never
 * became ready to carry data (`connect`; over TLS `secureConnect`, before which Node encrypts none of the request), or
 * because no socket was ever given to it. Through an operator's proxy the TLS handshake with the gateway runs over the
 * proxy's tunnel and is waited for the same way. A socket handed over already connected (a pooled one) may carry the
 * request at once, so such a call is never `unsent`. `timedOut()` on the answer, and `relayTimeout` on a
 * rejection, say this function's own timer ended the call, which a peer's reset does not.
 */
export function upstreamRequest(url, { method, headers, body = null, timeoutMs = UPSTREAM_TIMEOUT_MS, keepAliveMs = UPSTREAM_KEEPALIVE_MS }) {
  const u = new URL(url);
  const tls = u.protocol === "https:";
  const client = tls ? https : http;
  const state = { ready: false, timedOut: false };
  return new Promise((resolve, reject) => {
    const req = client.request(u, { method, headers: { ...headers, connection: "close", ...(body ? { "content-length": body.length } : {}) } }, (res) => {
      const h = new Map(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v)]));
      const enc = (h.get("content-encoding") || "").toLowerCase();
      const decoder = enc === "gzip" ? zlib.createGunzip() : enc === "br" ? zlib.createBrotliDecompress() : enc === "deflate" ? zlib.createInflate() : null;
      if (decoder) {
        h.delete("content-encoding");
        res.on("error", (e) => decoder.destroy(e));
      }
      resolve({ status: res.statusCode, headers: { get: (k) => h.get(String(k).toLowerCase()) ?? null, [Symbol.iterator]: () => h[Symbol.iterator]() }, body: decoder ? res.pipe(decoder) : res, timedOut: () => state.timedOut });
    });
    const timer = setTimeout(() => {
      state.timedOut = true;
      req.destroy(new Error("timed out"));
    }, timeoutMs);
    timer.unref();
    req.on("socket", (sock) => {
      // After the agent's own setting (one second): the socket is handed to this request with it already applied.
      sock.setKeepAlive(true, keepAliveMs);
      if (!sock.connecting) state.ready = true;
      else sock.once(tls ? "secureConnect" : "connect", () => (state.ready = true));
    });
    req.on("close", () => clearTimeout(timer));
    req.on("error", (e) => reject(Object.assign(e, { unsent: !state.ready, relayTimeout: state.timedOut })));
    req.end(body || undefined);
  });
}

/** Whether `header` (an Authorization value) is `Bearer <token>`, compared in constant time. */
export function tokenMatches(header, token) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(header || ""));
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The relay's own refusal: `pendulum_relay`, or `pendulum_max_usd` for Pendulum's dollar cap. `gateway`: an earlier answer's
 * provider refusal repeated (its type and message, `source` the provider's kind), so a client tells the two 402s apart.
 */
const refusal = (res, status, message, { type = "pendulum_relay", gateway = null, retryAfter = null } = {}) => {
  if (res.headersSent) return res.destroy();
  // What the client still sends is read and dropped, so the refusal reaches it.
  res.req?.resume?.();
  const error = gateway ? { message: `${gatewayRefusalText(gateway)}. ${message}`, type: gateway.type, source: Object.values(RELAY_PROVIDERS).find((p) => p.label === gateway.provider)?.kind ?? VERCEL_AI_GATEWAY.kind } : { message: `Pendulum's gateway relay: ${message}`, type };
  const body = JSON.stringify({ error });
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...(retryAfter ? { "retry-after": String(retryAfter) } : {}) });
  res.end(body);
};

/**
 * A server-sent event stream read as it passes: its first event, its last `costEvent` event (`finish`, or a video's
 * `result`: the one that carries the gateway's cost and generation id) and how many it carried (`finishes`), and whether
 * it carried an `error` event (the AI SDK protocol's and Anthropic's `type: "error"`: the provider failed after the
 * answer's status was sent), never the whole stream. A stream of several such events names no one cost: the relay
 * prices it from its generation's record. OpenRouter's (`openrouter`): its cost event is a chunk that carries
 * `usage.cost` (the last), its error a chunk with an `error` object.
 */
function eventReader(costEvent = "finish", openrouter = false) {
  const isCost = openrouter ? costChunk : (e) => e.type === costEvent;
  const isError = openrouter ? errorChunk : (e) => e.type === "error";
  let pending = "";
  let first = null;
  let finish = null;
  let finishes = 0;
  let errored = false;
  const take = (block) => {
    const line = block.split(/\r?\n/).find((l) => l.startsWith("data:"));
    if (!line) return;
    let e;
    try {
      e = JSON.parse(line.slice(5).trim());
    } catch {
      return;
    }
    if (!e || typeof e !== "object") return;
    first ??= e;
    // The gateway's cost rides on its `finish` (or `result`) event; no other event's metadata is read.
    if (isCost(e)) {
      finish = e;
      finishes += 1;
    }
    if (isError(e)) errored = true;
  };
  return {
    push(text) {
      // Only the new text, with the end of what came before, is searched for an event's end: one long event (a video's
      // base64 data) is not split again with each chunk.
      const seam = pending.slice(-3) + text;
      pending += text;
      if (!/\r?\n\r?\n/.test(seam)) {
        if (pending.length > MAX_PRICED_BYTES) pending = "";
        return;
      }
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop();
      for (const b of blocks) take(b);
      // An event longer than the cap is no event the relay prices.
      if (pending.length > MAX_PRICED_BYTES) pending = "";
    },
    end() {
      if (pending) take(pending);
      return { first, doc: finish, finishes, errored };
    },
  };
}

/**
 * Start the relay for `key`. `dir`: a directory only Pendulum's user writes, where the socket goes (made 700, or 711 when
 * `group` is given, the agent's group, which then owns the socket at 660 through `chgrp`, an async (path, group) =>
 * void that throws when it cannot). `tcp`: also listen on 127.0.0.1 (no sandbox). `maxUsd`: the stage's max_usd (0 or
 * less: no cap). `socketDir`: where the socket goes, when not in `dir` (worker-relay.mjs relaySocketDir: a short
 * directory the caller made, mode 700); its path must fit UNIX_SOCKET_PATH_MAX. `editsMaxBytes`: an image edit's body
 * cap (EDITS_MAX_BYTES; a test sets it small, as it sets the other limits and delays). Returns the relay: {url, port,
 * tcpPort, socketPath, dir, socketDir, token, probeId, beginPass(budget), endPass(), totals(), close()}.
 */
export async function openRelay({ key = null, openrouterKey = null, dir, socketDir = null, group = null, chgrp = null, tcp = false, maxUsd = 0, origin = GATEWAY_ORIGIN, openrouterOrigin = OPENROUTER_ORIGIN, fetchImpl = globalThis.fetch, lookupDelaysMs = LOOKUP_DELAYS_MS, lookupMaxMs = LOOKUP_MAX_MS, lookupOutageMs = LOOKUP_OUTAGE_MS, lookupRetryMs = LOOKUP_RETRY_MS, endPassLookupMs = ENDPASS_LOOKUP_MS, holdMaxMs = HOLD_MAX_MS, upstreamTimeoutMs = UPSTREAM_TIMEOUT_MS, bodyTimeoutMs = BODY_TIMEOUT_MS, editsMaxBytes = EDITS_MAX_BYTES, jobPollMs = JOB_POLL_MS, maxPricedBytes = MAX_PRICED_BYTES, callLog = null, callLogMaxLines = CALL_LOG_MAX_LINES, pricesTimeoutMs = PRICES_TIMEOUT_MS, log = () => {} }) {
  // Each provider's key and host (RELAY_PROVIDERS): a route reaches only a provider the relay holds a key for.
  const keys = { [VERCEL]: typeof key === "string" && key ? key : null, [OPENROUTER.kind]: typeof openrouterKey === "string" && openrouterKey ? openrouterKey : null };
  const origins = { [VERCEL]: origin, [OPENROUTER.kind]: openrouterOrigin };
  const held = Object.values(keys).filter(Boolean);
  if (!held.length) throw new Error("the relay needs a key");
  const heldLabel = Object.values(RELAY_PROVIDERS).filter((p) => keys[p.kind]).map((p) => p.label).join(" and ");
  const token = `pendulum-relay-${randomBytes(32).toString("base64url")}`;
  const probeId = randomBytes(12).toString("hex");
  const keyForms = keyCutter(held);
  const cutText = (t) => {
    const c = keyCutter(held);
    return Buffer.concat([c.push(Buffer.from(String(t), "utf8")), c.end()]).toString("utf8");
  };
  const s = { pings: 0, spent: 0, late: 0, calls: 0, failed: 0, refused: { cap: 0, token: 0, pass: 0, route: 0, gateway: 0, gone: 0, job: 0 }, jobs: 0, gatewayRefused: null, refusedBy: new Map(), lookupsEndBy: null, lookupsEnd: new AbortController(), lookupDown: false, unknown: 0, lateUnknown: 0, logged: 0, unlogged: 0, queue: [], live: new Set(), capped: false, pass: null, inflight: new Set(), pending: new Set(), checks: new Set(), reconciles: new Set(), said: new Set() };
  const once = (what, line) => {
    if (s.said.has(what)) return;
    s.said.add(what);
    log(line);
  };
  const capOn = Number(maxUsd) > 0;

  // One JSON line per call in the stage's usage directory (CALL_LOG): never a body, a header's value or the key. A log
  // that cannot be written is said once; the call goes on.
  const record = (entry) => {
    if (!callLog) return;
    if (s.logged >= callLogMaxLines) {
      s.unlogged += 1;
      return;
    }
    try {
      mkdirSync(dirname(callLog), { recursive: true, mode: 0o700 });
      const { model: m, ...rest } = entry;
      appendFileSync(callLog, `${JSON.stringify({ t: new Date().toISOString(), ...rest, ...(m ? { model: m } : {}) })}\n`, { mode: 0o600 });
      s.logged += 1;
    } catch (e) {
      once("calllog", `gateway relay: the per-call log could not be written (${String(e?.code || e?.message || e).slice(0, 60)})`);
    }
  };
  const round6 = (n) => Math.round(n * 1e6) / 1e6;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());
  // Dollars the gateway reported, added to the stage's spend: in the pass that runs, else kept for the next endPass (a
  // call that finished after its pass ended).
  // `slot`: the call's place at the cap (admit, below), whose reservation the dollars fill; a call booked above its
  // reservation is over its bound (overBound).
  const add = (usd, slot = null) => {
    s.spent += usd;
    if (s.pass) s.pass.usd += usd;
    else s.late += usd;
    if (slot) {
      slot.booked += usd;
      if (slot.bound !== null && slot.booked > slot.bound) overBound(slot);
    }
  };
  // One call's reported cost.
  const book = (usd, slot = null) => {
    add(usd, slot);
    if (s.pass) s.pass.calls += 1;
  };
  // A looked-up cost above what the call was booked at: added to the spend, not counted as a call of its own.
  const bookExtra = (usd, slot = null) => add(usd, slot);
  // A call booked above its bound: the price list did not bound its model, so that model runs alone for the rest of the
  // pass, and its line in the call log says so (`overBound`). Its dollars are booked already, so the calls admitted
  // next count them.
  const overBound = (slot) => {
    if (slot.over) return;
    slot.over = true;
    if (slot.model && slot.pass) slot.pass.distrust.add(slot.model);
    log(`gateway relay: a call${slot.model ? ` to ${slot.model}` : ""} cost $${slot.booked.toFixed(6)}, above its bound of $${slot.bound.toFixed(6)} from the gateway's price list; that model's calls run alone for the rest of the pass`);
  };
  // A call whose cost the gateway did not report: counted as a call, and as one of unknown cost (in the pass that runs,
  // else kept for the next endPass), with nothing added to the dollars. Returns what dropUnknown takes back.
  const bookUnknown = () => {
    const pass = s.pass;
    s.unknown += 1;
    if (pass) {
      pass.calls += 1;
      pass.unknown += 1;
    } else s.lateUnknown += 1;
    return { pass };
  };
  // A call of unknown cost whose generation's record came: its cost is booked by the caller, and it is unknown no more.
  const dropUnknown = ({ pass }) => {
    s.unknown -= 1;
    if (pass && pass === s.pass) pass.unknown -= 1;
    else if (!pass && s.lateUnknown) s.lateUnknown -= 1;
  };
  // A call whose cost stays unknown, already counted (bookUnknown): logged, and the call log's basis for it. Relaying
  // goes on and the stage goes on (#483): no count of such calls stops either.
  const unknownSaid = (why) => {
    log(`gateway relay: a call's cost could not be determined (${why}); counted as a call of unknown cost (${s.unknown} in the stage), not against max_usd, and relaying goes on`);
    return "unknown";
  };
  // A call that failed (a network error after it was sent, a broken or truncated answer, a timeout, an error status, a
  // stream that carried an error and no finish), or a complete answer, that nothing prices: a call of unknown cost.
  // Returns what the call log records (`usd` null: not reported).
  const unknown = (why) => {
    bookUnknown();
    return { usd: null, basis: unknownSaid(why), unpriced: why };
  };
  // One try at a generation's record, given `timeoutMs` (generationCost). A try already waiting on the gateway when the
  // pass's lookup time ends is stopped there too.
  // The provider is the id's (idProvider): only one the relay holds a key for is asked.
  const lookupOnce = (id, timeoutMs) => {
    const p = idProvider(id);
    if (!p || !keys[p.kind]) return Promise.resolve({ none: true });
    return generationCost(id, { key: keys[p.kind], origin: origins[p.kind], path: p.generation, cost: p.recordCost, fetchImpl, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), s.lookupsEnd.signal]) });
  };
  // A generation's cost from its record, tried at lookupDelaysMs (the gateway writes it seconds after the answer), all
  // within lookupMaxMs: {usd} (null: none found), `failed` (the last try was no answer at all) and `cut` (the pass's
  // end stopped it: endPass gives the lookups ENDPASS_LOOKUP_MS, then none is tried again). `wait`: for a complete
  // answer, whose only price this is. When any try failed otherwise than "no record", the tries go on every
  // lookupRetryMs (or the Retry-After) until the lookup answers, a cost or "no record", or lookupOutageMs has passed.
  // Once one such wait has run out (`s.lookupDown`), later answers get the usual tries only, holding their place no
  // longer, until a lookup finds a cost again: an endpoint that stays down never holds every call for the whole bound.
  const lookup = async (id, { wait = false } = {}) => {
    const started = Date.now();
    let last = null;
    let failed = false;
    let cut = false;
    // One try after `delay`, if it can start before `limit` and the pass's end: false when it cannot.
    const attempt = async (delay, limit) => {
      const endBy = () => Math.min(limit, s.lookupsEndBy ?? Infinity);
      if (Date.now() + delay >= endBy()) {
        cut = s.lookupsEndBy !== null && s.lookupsEndBy < limit;
        return false;
      }
      await sleep(delay);
      const left = endBy() - Date.now();
      if (left <= 0) {
        cut = s.lookupsEndBy !== null && s.lookupsEndBy < limit;
        return false;
      }
      last = await lookupOnce(id, Math.min(60_000, left));
      if (last.failed) failed = true;
      if (last.usd !== undefined && last.usd !== null) s.lookupDown = false;
      return true;
    };
    for (const ms of lookupDelaysMs) {
      if (!(await attempt(Math.max(ms, last?.retryAfterMs || 0), started + lookupMaxMs))) break;
      if (last.usd !== undefined) return { usd: last.usd, failed: false, cut: false };
    }
    cut ||= s.lookupsEndBy !== null && Date.now() >= s.lookupsEndBy;
    if (wait && failed && !cut && !s.lookupDown) {
      let answered = false;
      while (await attempt(Math.max(lookupRetryMs, last?.retryAfterMs || 0), started + lookupOutageMs)) {
        if (last.usd !== undefined) return { usd: last.usd, failed: false, cut: false };
        if (last.none) {
          answered = true;
          break;
        }
      }
      // The whole bound passed with the endpoint failing (not cut by the pass's end): it is down for now.
      if (!answered && !(s.lookupsEndBy !== null && Date.now() >= s.lookupsEndBy)) s.lookupDown = true;
    }
    return { usd: null, failed: !!last?.failed, cut: cut || (s.lookupsEndBy !== null && Date.now() >= s.lookupsEndBy) };
  };
  // A lookup that runs beside the calls, never holding a place at the cap. What it throws is said, never left unhandled.
  const aside = (set, job) => {
    const guarded = job.catch((e) => once("aside", `gateway relay: a cost lookup failed in the relay (${String(e?.code || e?.name || "error").slice(0, 40)})`));
    set.add(guarded);
    guarded.finally(() => set.delete(guarded));
    return guarded;
  };
  // A call booked at `booked` whose generation is known: a record that says more adds the difference, on a line of the
  // call log of its own. For a reported cost, and for a refusal that names a generation (booked at $0).
  const reconcileUp = (id, booked, call, slot = null) =>
    keepFor(
      slot,
      aside(
        s.checks,
        lookup(id).then((looked) => {
          if (looked.usd === null || looked.usd <= booked) return;
          bookExtra(looked.usd - booked, slot);
          record({ ...call, id, usd: looked.usd, basis: "lookup", reconciled: round6(looked.usd - booked), ...(slot?.over ? { overBound: true } : {}) });
        }),
      ),
    );
  // A lookup that may still book a call's dollars: its reservation is held until it ends (admit, below).
  const keepFor = (slot, job) => {
    slot?.asides.push(job);
    return job;
  };
  // A failed call that names its generation: of unknown cost at once, so the next call need not wait for the record,
  // which then books the gateway's cost and makes it known (a priced call, on a line of its own). A record that never
  // comes, or has not come when the pass's end stops the lookups, leaves it of unknown cost.
  // endPass waits for these (ENDPASS_LOOKUP_MS at most), so a pass's totals are final when given. With a cap, only one
  // such call waits for its record at a time (price, below).
  const unknownThenLookup = (id, why, call, slot = null) => {
    const counted = bookUnknown();
    keepFor(
      slot,
      aside(
        s.reconciles,
        lookup(id).then((looked) => {
          if (looked.usd !== null) {
            add(looked.usd, slot);
            dropUnknown(counted);
            record({ ...call, id, usd: looked.usd, basis: "lookup", reconciled: round6(looked.usd), ...(slot?.over ? { overBound: true } : {}) });
            return;
          }
          const unpriced = `${why}; generation ${id} ${looked.cut ? "had no record when the pass ended" : "has no record"}`;
          record({ ...call, id, usd: null, basis: unknownSaid(unpriced), unpriced, reconciled: 0 });
        }),
      ),
    );
    return { usd: null, basis: "unknown", id, unpriced: `${why}; generation ${id} is looked up` };
  };
  // A video job's start answered whole: the job its `operation` names is in flight and unbooked in the pass (its status
  // answer books it, settle below), with the generation and cost its start names, if any, and what the relay needs to
  // poll it itself at the pass's end (`poll`: the status URL, the start's forwarded headers but its idempotency key, the
  // body {operation}). A start answer that names no operation starts no job the relay can follow: a call of unknown
  // cost. The same operation again (a start the SDK retried with its idempotency key) is the one job.
  const startJob = (o, headerId, call, statusUrl, sent) => {
    const d = o.doc && typeof o.doc === "object" && !Array.isArray(o.doc) ? o.doc : null;
    const pass = s.pass;
    if (!pass || o.overflow || o.stream || !d || d.operation === undefined) return unknown("the video job's start answer named no operation, so its end could not be followed");
    const key = JSON.stringify(d.operation);
    const { id, usd } = costOf(d, "sdk", null, headerId);
    let job = pass.jobs.get(key);
    if (!job) {
      s.jobs += 1;
      const { "idempotency-key": _idem, ...headers } = sent;
      job = { n: s.jobs, key, id, usd, call, started: Date.now(), settling: false, poll: { url: statusUrl, headers, body: Buffer.from(JSON.stringify({ operation: d.operation })) } };
      pass.jobs.set(key, job);
    }
    return { usd: null, basis: "started", job: job.n, ...(id ? { id } : {}) };
  };
  // A video job ended without a status answer that prices it (its status answered 404 or 410, it was in flight longer
  // than upstreamTimeoutMs, or the pass's end polled it that long): booked at its start's reported cost if it gave one,
  // else a call of unknown cost (#483: never $0, and relaying goes on). Never priced from a lookup: a running video's
  // record may say 0 or a part.
  const endJob = (pass, job, why, status = null) => {
    if (job.settling) return;
    job.settling = true;
    job.settled = Promise.resolve();
    pass.jobs.delete(job.key);
    queueMicrotask(pump);
    if (job.usd !== null) book(job.usd);
    record({ ...job.call, status, job: job.n, ...(job.usd !== null ? { usd: job.usd, basis: "reported", why } : unknown(`video job ${job.n} ${why}`)), ...(job.id ? { id: job.id } : {}) });
  };
  // Jobs past their bound end of unknown cost, so none holds the pass for ever.
  const expireJobs = (pass) => {
    for (const job of [...pass.jobs.values()]) if (!job.settling && Date.now() - job.started >= upstreamTimeoutMs) endJob(pass, job, `was in flight longer than ${Math.round(upstreamTimeoutMs / 60_000)} minutes`);
  };
  // One status poll of the relay's own: {status, doc, headerId}, or {sentError} when it got no answer.
  const pollJob = async (job) => {
    try {
      const up = await upstreamRequest(job.poll.url, { method: "POST", headers: job.poll.headers, body: job.poll.body, timeoutMs: upstreamTimeoutMs });
      const parts = [];
      let size = 0;
      for await (const c of up.body ?? []) {
        size += c.length;
        if (size <= maxPricedBytes) parts.push(Buffer.from(c));
      }
      let doc = null;
      try {
        doc = size <= maxPricedBytes ? JSON.parse(Buffer.concat(parts).toString("utf8")) : null;
      } catch {
        doc = null;
      }
      return { status: up.status, doc, overflow: size > maxPricedBytes, headerId: up.headers.get("x-generation-id") };
    } catch (e) {
      return { sentError: true, error: String(e?.code || e?.name || "error").slice(0, 40) };
    }
  };
  // At a pass's end, each video job still unbooked is polled by the relay every jobPollMs until a status answer ends it
  // (settle), its status answers 404 or 410, or its bound passes (endJob).
  const pollJobs = async (pass) => {
    while (pass.jobs.size) {
      expireJobs(pass);
      for (const job of [...pass.jobs.values()]) {
        if (job.settling) {
          await job.settled;
          continue;
        }
        await settle(pass, job, await pollJob(job));
      }
      if (pass.jobs.size) await sleep(jobPollMs);
    }
  };
  // A video job's status answer: one saying the job ended (completed, error or cancelled) books its cost as any answer's
  // (the gateway's reported cost, else its generation's record, else a call of unknown cost), on one line of the call
  // log, and the job is in flight no more. Any other answer (pending, a failed poll) books nothing: the job stays in
  // flight and is polled again. Only the first poll that says it ended books it; `settled` says when it is booked.
  const settle = async (pass, job, o) => {
    if (!o.sentError && !o.broken && (o.status === 404 || o.status === 410)) return endJob(pass, job, `ended unpriced: its status answered ${o.status}`, o.status);
    const d = !o.sentError && !o.broken && !o.overflow && !o.stream && o.status >= 200 && o.status < 300 && o.doc && typeof o.doc === "object" && !Array.isArray(o.doc) ? o.doc : null;
    if (!JOB_ENDS.has(d?.status) || job.settling) return;
    let booked;
    job.settling = true;
    job.settled = new Promise((r) => (booked = r));
    const headerId = typeof o.headerId === "string" && GEN_ID.test(o.headerId) ? o.headerId : null;
    const named = costOf(d, "sdk", null, headerId);
    const id = named.id ?? job.id;
    const usd = named.usd ?? job.usd;
    const entry = { ...job.call, status: o.status, job: job.n, ended: d.status, ms: Date.now() - job.started };
    try {
      if (usd !== null) {
        book(usd);
        if (id) reconcileUp(id, usd, job.call);
        Object.assign(entry, { usd, basis: "reported", ...(id ? { id } : {}) });
        return;
      }
      const looked = id ? await lookup(id, { wait: true }) : null;
      if (looked && looked.usd !== null) {
        book(looked.usd);
        Object.assign(entry, { usd: looked.usd, basis: "lookup", id });
        return;
      }
      Object.assign(entry, unknown(!id ? "the video job ended naming no cost and no generation" : looked.cut ? "the video job ended with no cost reported and its generation's record had not come when the pass ended" : "the video job ended with no cost reported and its generation's record never came"), id ? { id } : {});
    } catch (e) {
      Object.assign(entry, unknown(`the relay could not price the video job (${String(e?.code || e?.name || "error").slice(0, 40)})`));
    } finally {
      pass.jobs.delete(job.key);
      record(entry);
      booked();
      pump();
    }
  };
  // The cap's gate, reserve before send (#903). With a cap on, each billable call takes a slot: it waits in arrival order
  // (`s.queue`), unread, holding no reservation and no body. The first in line reads its body and is bounded (boundOf);
  // it is admitted when the pass's booked dollars, the reservations of the calls admitted and not yet settled
  // (`s.live`), and its bound fit in the pass's budget. A call with no bound, or one whose bound does not fit with
  // nothing else in flight, runs alone, as every call did before: the cap can then be passed by that one call's cost, as
  // the check on booked dollars always allowed. A call whose pass ended, whose budget is spent or whose stage the
  // gateway refused is admitted at once, to be refused by the checks after it.
  const reserved = () => {
    let sum = 0;
    for (const x of s.live) if (x.bound !== null) sum += Math.max(0, x.bound - x.booked);
    return sum;
  };
  const pump = () => {
    while (s.queue.length) {
      const head = s.queue[0];
      if (head.state === "waiting") {
        head.state = "reading";
        return head.go();
      }
      if (head.state === "reading") return;
      const p = s.pass;
      // A model booked above its bound after this call was bounded: its bound is no longer trusted, so it runs alone.
      if (head.model && head.pass?.distrust.has(head.model)) head.bound = null;
      const closed = !p || p.ended || p.budget === null || s.refusedBy.has(head.provider) || p.usd >= p.budget;
      const alone = [...s.live].some((x) => x.alone);
      // A video job being booked: its dollars are not in the pass's yet, so nothing is admitted against them (settle
      // looks at the line again once it is booked).
      const settling = [...p.jobs.values()].some((j) => j.settling);
      let admitAlone;
      if (closed) admitAlone = false;
      else if (alone || settling) return;
      else if (head.bound !== null && p.usd + reserved() + head.bound <= p.budget) admitAlone = false;
      else if (!s.live.size) admitAlone = true;
      else return;
      s.queue.shift();
      head.state = "admitted";
      head.alone = admitAlone;
      if (closed) head.bound = 0;
      s.live.add(head);
      head.go();
    }
  };
  // A billable call takes its place in line; resolves when it is first and may read its body.
  const enqueue = (slot) =>
    new Promise((resolve) => {
      slot.go = resolve;
      s.queue.push(slot);
      pump();
    });
  // The first in line, bounded (null: no bound): resolves when it is admitted.
  const offer = (slot, bound) =>
    new Promise((resolve) => {
      slot.bound = bound;
      slot.state = "ready";
      slot.go = resolve;
      pump();
    });
  // A slot leaves the line or the calls in flight: its reservation is freed and the next in line is looked at.
  const leave = (slot) => {
    const i = s.queue.indexOf(slot);
    if (i !== -1) s.queue.splice(i, 1);
    s.live.delete(slot);
    pump();
  };
  // An admitted call whose fit a video job's booking changed meanwhile: back to the head of the line, to be admitted again.
  const refit = (slot) =>
    new Promise((resolve) => {
      s.live.delete(slot);
      slot.state = "ready";
      slot.go = resolve;
      s.queue.unshift(slot);
      pump();
    });
  // A provider's price list, read once per pass at its first billable call to it: null when it could not be read.
  const pricesOf = (pass, kind) =>
    (pass.prices[kind] ??= (async () => {
      try {
        const r = await fetchImpl(`${origins[kind]}${RELAY_PROVIDERS[kind].models}`, { headers: { authorization: `Bearer ${keys[kind]}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(pricesTimeoutMs) });
        if (r.ok) return priceList(await r.json());
        await Promise.resolve(r.body?.cancel?.()).catch(() => {});
        return null;
      } catch {
        return null;
      }
    })().then((list) => {
      if (!list) once(`prices-${kind}`, `gateway relay: ${RELAY_PROVIDERS[kind].label}'s price list (${RELAY_PROVIDERS[kind].models}) could not be read; with a dollar cap on, its billable calls run one at a time this pass`);
      return list;
    }));

  // Each waiting or admitted call not yet sent, by its request: its place's release.
  const unsent = new WeakMap();
  const handle = async (req, res) => {
    // The request's body arrives within BODY_TIMEOUT_MS of its being read (a refused one's too), else the connection drops.
    const bodyDeadline = () => setTimeout(() => !req.complete && req.destroy(), bodyTimeoutMs).unref();
    let bodyTimer = bodyDeadline();
    if (req.method === "GET" && (req.url === RELAY_PING || req.url === `${RELAY_PING}?shim`)) {
      // A command sandbox's forwarder came up (relay-shim.mjs): counted for the pass, as the shim's proof of life.
      if (req.url.endsWith("?shim")) {
        s.pings += 1;
        if (s.pass) s.pass.pings += 1;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(`pendulum-relay ${probeId}\n`);
    }
    if (!tokenMatches(req.headers.authorization, token)) {
      s.refused.token += 1;
      return refusal(res, 401, `the request lacks this run's relay token: send the value of ${RELAYED_LABEL} as a Bearer token`);
    }
    const found = Object.keys(req.headers).some((h) => /^x-(http-)?method-override$/i.test(h)) ? null : routeOf(req.method, req.url);
    // Only to a provider the relay holds a key for.
    const route = found && keys[found.provider] ? found : null;
    if (!route) {
      s.refused.route += 1;
      record({ status: 403, refused: "route" });
      return refusal(res, 403, `${String(req.method).slice(0, 10)} ${String(req.url).split("?")[0].slice(0, 80)} is not relayed: only ${heldLabel}'s generation calls (POST) and model list (GET)${keys[OPENROUTER.kind] ? `, OpenRouter's under ${OPENROUTER_API}` : ""}`);
    }
    const provider = RELAY_PROVIDERS[route.provider];
    // Every call, the model list included, only while a pass runs.
    if (!s.pass || s.pass.ended) {
      s.refused.pass += 1;
      return refusal(res, 403, "calls are relayed only while a Pendulum pass runs");
    }
    // A video job's status poll is no billable call of its own: never queued, capped or refused for the gateway's
    // refusal (the job it polls is billed whatever happens), and it books the job when its answer says the job ended.
    const poll = route.job === "status";
    const billable = route.family !== "free" && !poll;
    // The provider refused an earlier call for its own budget or credits: every later billable call to it gets that refusal.
    const gatewayRefused = () => {
      const r = s.refusedBy.get(route.provider);
      s.refused.gateway += 1;
      record({ method: req.method, path: req.url, status: 402, refused: "gateway", type: r.type });
      return refusal(res, 402, refusedMore(provider.label), { gateway: r });
    };
    if (billable && s.refusedBy.has(route.provider)) return gatewayRefused();
    // The body's cap: its route's, an image edit's editsMaxBytes. One its declared length puts over it is refused before
    // it is read or waits.
    const maxBytes = route.family === "image" ? editsMaxBytes : route.maxBytes;
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      record({ method: req.method, path: req.url, status: 413, refused: "size" });
      return refusal(res, 413, `a request over ${maxBytes} bytes is not relayed`);
    }
    // With a cap on, a billable call takes its place in line before its body is read (the gate above). The body's
    // deadline stops while it waits and starts again once it is first in line.
    const slot = billable && capOn ? { provider: route.provider, state: "waiting", bound: null, booked: 0, alone: false, over: false, model: null, pass: null, asides: [], go: null } : null;
    if (slot) {
      clearTimeout(bodyTimer);
      await enqueue(slot);
      bodyTimer = bodyDeadline();
    }
    let holding = !!slot;
    const free = () => {
      if (holding) {
        holding = false;
        leave(slot);
      }
    };
    // A failure in the relay before the call is sent frees its place too (the server's catch, unsent below).
    if (slot) unsent.set(req, free);
    // The request body, whole and under its cap, before anything is sent.
    const chunks = [];
    let size = 0;
    try {
      for await (const c of req) {
        size += c.length;
        if (size > maxBytes) {
          free();
          return refusal(res, 413, `a request over ${maxBytes} bytes is not relayed`);
        }
        chunks.push(c);
      }
    } catch {
      free();
      return res.destroy();
    }
    // Read whole: the deadline is done (a body refused over its cap keeps it while the rest is drained).
    clearTimeout(bodyTimer);
    // OpenRouter: every call goes with `provider.data_collection: "deny"` merged over the caller's, so no provider that
    // stores or trains on prompts serves it; a body that is no JSON object cannot carry it and is refused.
    if (route.family === "openrouter") {
      const sent = withPrivacy(Buffer.concat(chunks));
      if (!sent) {
        free();
        s.refused.route += 1;
        record({ method: req.method, path: req.url, status: 400, refused: "body" });
        return refusal(res, 400, `an OpenRouter call is relayed only with a JSON object body: Pendulum adds provider.data_collection "deny" to each`);
      }
      chunks.splice(0, chunks.length, sent);
    }
    // A video job's start or status body, read for the job alone: a start's webhook, a poll's operation.
    let job = null;
    let jobPass = null;
    if (route.job) {
      let j = null;
      try {
        j = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        j = null;
      }
      const d = j && typeof j === "object" && !Array.isArray(j) ? j : null;
      // Fail closed: a body that is no JSON object may carry a webhook the relay cannot see.
      if (route.job === "start" && (!d || Object.hasOwn(d, "callbackUrl"))) {
        free();
        s.refused.route += 1;
        record({ method: req.method, path: req.url, status: 403, refused: "webhook" });
        return refusal(res, 403, "a video job's start is relayed only with a body that is a JSON object and no webhook (callbackUrl): a webhook's end would never pass the relay, and a body the relay cannot read may carry one, so its cost could not be booked. Send JSON and use generateVideo's poll option");
      }
      if (poll) {
        jobPass = s.pass && !s.pass.ended ? s.pass : null;
        job = jobPass && d && d.operation !== undefined ? (jobPass.jobs.get(JSON.stringify(d.operation)) ?? null) : null;
        if (!job) {
          s.refused.job += 1;
          record({ method: req.method, path: req.url, status: 403, refused: "job" });
          return refusal(res, 403, "a video job's status is relayed only for a job this relay started in this pass (its operation, as the start answered it)");
        }
      }
    }
    const model = billable || poll ? modelOf(req.headers, chunks.length ? Buffer.concat(chunks) : null, String(req.headers["content-type"] || "")) : null;
    if (slot) {
      // Bounded from the pass's price list (a model that settled above its bound in this pass is not), then admitted
      // once it fits; the checks below run after the wait. An OpenRouter call is never bounded: its routing picks the
      // provider, and a dearer one than the model's listed price may serve it (or a fallback model, plugin or preset the
      // body names), so it runs alone.
      const pass = s.pass && !s.pass.ended ? s.pass : null;
      const bounded = pass && route.provider !== OPENROUTER.kind && !pass.distrust.has(model);
      const prices = bounded ? await pricesOf(pass, route.provider) : null;
      Object.assign(slot, { model, pass });
      await offer(slot, bounded ? boundOf({ path: req.url, model, body: Buffer.concat(chunks), type: String(req.headers["content-type"] || ""), prices }) : null);
    }
    const started = Date.now();
    if (billable) {
      // A video job a poll just said ended is being booked (its record may be looked up): the call waits for that, then
      // is checked against what it cost, never refused for a job about to be booked.
      // An admitted call that waited here is admitted again only if it still fits once the job is booked (refit).
      for (let j; capOn && (j = [...(s.pass?.jobs.values() ?? [])].find((x) => x.settling)); ) {
        await j.settled;
        const q = s.pass;
        if (slot && !slot.alone && q && !q.ended && q.budget !== null && q.usd + reserved() > q.budget && s.live.size > 1) await refit(slot);
      }
      const running = s.pass && !s.pass.ended ? s.pass : null;
      // Checked once the calls before it are priced or known to be of unknown cost: the cap counts reported dollars only,
      // so it can be passed by this call's cost and by spend the gateway never reports. And checked after the wait above:
      // a pass that ended meanwhile gave its totals, so the call is refused, never sent.
      const p = running && !running.ended && s.pass === running ? running : null;
      if (p && s.refusedBy.has(route.provider)) {
        free();
        return gatewayRefused();
      }
      const over = !!p && p.budget !== null && p.usd >= p.budget;
      if (!p || over) {
        free();
        if (over) {
          s.refused.cap += 1;
          s.capped = true;
          p.capped = true;
          record({ method: req.method, path: req.url, model, status: 402, refused: "max_usd" });
          once("cap", `gateway relay: max_usd reached ($${p.usd.toFixed(4)} through the key this pass, $${p.budget.toFixed(4)} was left); further calls are refused`);
          return refusal(res, 402, `Pendulum's dollar cap is reached: the Objective's max_usd ($${p.usd.toFixed(2)} spent through the key in this pass, of the $${p.budget.toFixed(2)} left); no further call is relayed. Stop and report it: the cap is Pendulum's, for this Objective, not ${provider.label}'s budget`, { type: "pendulum_max_usd" });
        }
        s.refused.pass += 1;
        record({ method: req.method, path: req.url, model, status: 403, refused: "pass" });
        return refusal(res, 403, "calls are relayed only while a Pendulum pass runs");
      }
      // With a cap, a video job still unbooked holds every new billable call: its cost is known only when it ends, and
      // the cap is checked against booked dollars. One past its bound ends of unknown cost first.
      if (capOn) expireJobs(p);
      const unbooked = capOn ? p.jobs.values().next().value : null;
      if (unbooked) {
        free();
        s.refused.job += 1;
        record({ method: req.method, path: req.url, model, status: 402, refused: "video-job", job: unbooked.n });
        return refusal(res, 402, `Pendulum's dollar cap holds every new call while video job ${unbooked.n} (${unbooked.call.model ?? "its model unnamed"}, started in this pass) is unbooked: its cost is known only when it ends. Poll its status (POST video-model/status with its operation) until it is completed, error or cancelled, which books its cost, then call again`, { type: "pendulum_max_usd" });
      }
    }
    // The client may have hung up while the call waited its turn: one nobody waits for is never sent,
    // so never billed.
    if (res.destroyed || req.socket?.destroyed) {
      free();
      s.refused.gone += 1;
      record({ method: req.method, path: req.url, model, status: null, refused: "gone" });
      return;
    }
    unsent.delete(req);
    if (billable) s.calls += 1;
    const headers = {};
    // OpenRouter's attribution headers go to OpenRouter alone; its body was written again as JSON (withPrivacy), so it says so.
    const openrouter = route.provider === OPENROUTER.kind;
    for (const [k, v] of Object.entries(req.headers)) {
      const name = k.toLowerCase();
      if (!REQUEST_HEADERS.test(name) || (name === "idempotency-key" && route.job !== "start") || ((name === "http-referer" || name === "x-title") && !openrouter) || (name === "content-type" && route.family === "openrouter")) continue;
      headers[k] = v;
    }
    if (route.family === "openrouter") headers["content-type"] = "application/json";
    headers.authorization = `Bearer ${keys[route.provider]}`;
    headers["accept-encoding"] = "identity";
    // Sent: from here the call may be billed whatever the client does, so it runs to its end (never aborted on a client's
    // hang-up) and is priced then; an end that leaves its cost unknown is a call of unknown cost.
    const done = (async () => {
      let upstream;
      // OpenRouter's in-flight budget (a 402 whose limit_source says so) is transient: the relay waits its Retry-After and
      // sends the call again, IN_FLIGHT_TRIES sends at most, so the worker sees it only if it outlasts them.
      for (let sends = 1; ; sends += 1) {
        try {
          upstream = await upstreamRequest(`${origins[route.provider]}${req.url}`, { method: req.method, headers, body: route.method === "GET" ? null : Buffer.concat(chunks), timeoutMs: upstreamTimeoutMs });
        } catch (e) {
          // `relayTimeout` and `unsent` are upstreamRequest's own facts about the call, not read from the error's text.
          const code = String(e?.relayTimeout ? "timeout" : e?.code || e?.cause?.code || e?.name || "error").slice(0, 40);
          const unsent = e?.unsent === true;
          if (!res.headersSent && !res.destroyed) refusal(res, 502, unsent ? `${provider.label} could not be reached (${code}): the call never left this machine, so nothing was billed, and it can be tried again` : `the ${provider.label} call failed (${code})`);
          return { sentError: true, error: code, unsent };
        }
        if (route.family !== "openrouter" || upstream.status !== 402) break;
        // Read up to IN_FLIGHT_BODY_MAX: a longer body is no in-flight refusal, and goes on to the worker whole.
        const it = upstream.body?.[Symbol.asyncIterator]?.() ?? null;
        const parts = [];
        let size = 0;
        let over = false;
        try {
          for (let r = it ? await it.next() : { done: true }; !r.done; r = await it.next()) {
            const b = Buffer.from(r.value);
            parts.push(b);
            size += b.length;
            if (size > IN_FLIGHT_BODY_MAX) {
              over = true;
              break;
            }
          }
        } catch {
          // what came is what the worker gets
        }
        const kept = Buffer.concat(parts);
        let doc = null;
        try {
          doc = over ? null : JSON.parse(kept.toString("utf8"));
        } catch {
          doc = null;
        }
        const ms = inFlightWaitMs(402, doc, upstream.headers.get("retry-after"));
        if (ms !== null && sends < IN_FLIGHT_TRIES && !res.destroyed) {
          once("inflight", `gateway relay: OpenRouter's in-flight budget is full (a 402 that says so); the relay waits its Retry-After and sends the call again, ${IN_FLIGHT_TRIES} sends at most`);
          await sleep(ms);
          // The worker hung up while it waited: nothing was billed, so nothing is sent again.
          if (!res.destroyed) continue;
        }
        upstream.body = over ? (async function* () {
          yield kept;
          for (let r = await it.next(); !r.done; r = await it.next()) yield r.value;
        })() : [kept];
        break;
      }
      const outHeaders = {};
      for (const [k, v] of upstream.headers) if (RESPONSE_HEADERS.test(k.toLowerCase()) && !keyForms.carries(v)) outHeaders[k] = v;
      if (!res.destroyed) res.writeHead(upstream.status, outHeaders);
      const cutter = keyCutter(held);
      const sse = /event-stream/i.test(upstream.headers.get("content-type") || "");
      // Read to price it: a billable call's answer, and a video job's status answer, which may book the job.
      const read = billable || poll;
      const events = read && sse ? eventReader(route.costEvent, route.family === "openrouter") : null;
      const decoder = new TextDecoder();
      const kept = [];
      let keptBytes = 0;
      let overflow = false;
      let broken = false;
      try {
        if (upstream.body) {
          for await (const chunk of upstream.body) {
            if (events) events.push(decoder.decode(chunk, { stream: true }));
            else if (read && !overflow) {
              keptBytes += chunk.length;
              if (keptBytes > maxPricedBytes) {
                overflow = true;
                kept.length = 0;
              } else kept.push(Buffer.from(chunk));
            }
            if (!res.destroyed) {
              const out = cutter.push(chunk);
              if (out.length) res.write(out);
            }
          }
        }
        if (!res.destroyed) res.end(cutter.end());
      } catch (e) {
        // The relay's own timer ends a call by destroying it, which reads as a reset: upstreamRequest says which it was.
        broken = String(upstream.timedOut() ? "timeout" : e?.code || e?.cause?.code || e?.name || "error").slice(0, 40);
        if (!res.destroyed) res.destroy();
      }
      if (!read) return { free: true };
      let parsed = { doc: null, first: null, errored: false };
      if (events) parsed = events.end();
      else if (!overflow) {
        try {
          parsed.doc = JSON.parse(Buffer.concat(kept).toString("utf8"));
        } catch {
          parsed.doc = null;
        }
      }
      return { status: upstream.status, broken, overflow, stream: !!events, headerId: upstream.headers.get("x-generation-id"), ...parsed };
    })().catch(() => ({ sentError: true, error: "relay" }));
    // In flight until its answer ends (endPass waits for these first, then gives the lookups ENDPASS_LOOKUP_MS).
    s.inflight.add(done);
    done.finally(() => s.inflight.delete(done));
    if (poll) {
      // endPass waits for it, so a job that ends in a poll answered before the pass's end is booked into the pass.
      const settling = done.then((o) => settle(jobPass, job, o)).catch((e) => once("settle", `gateway relay: a video job's status could not be read in the relay (${String(e?.code || e?.name || "error").slice(0, 40)})`));
      s.pending.add(settling);
      settling.finally(() => s.pending.delete(settling));
      return;
    }
    if (!billable) return;
    // The lock passes to the next call once this one is priced (finally), whatever happened to it. Each call's outcome is
    // one line of the call log.
    const pricing = done.then(async (o) => {
      const entry = { method: req.method, path: req.url, model, status: o.status ?? null, ms: Date.now() - started };
      try {
        Object.assign(entry, await price(o));
      } catch (e) {
        // Pricing itself failed: never $0, and never an unhandled failure that ends the stage's process.
        Object.assign(entry, unknown(`the relay could not price the call (${String(e?.code || e?.name || "error").slice(0, 40)})`));
      } finally {
        // A call admitted beside others keeps what is left of its reservation while a lookup may still book its dollars;
        // a call that ran alone frees the line once it is priced, as before.
        if (slot) Object.assign(entry, { bound: slot.bound === null ? null : round6(slot.bound), ...(slot.alone ? { alone: true } : {}), ...(slot.over ? { overBound: true } : {}) });
        record(entry);
        if (slot && !slot.alone && slot.asides.length) Promise.allSettled(slot.asides).then(free);
        else free();
      }
    });
    // What one call cost, and how that was found: {usd, basis, id?, unpriced?, why?, type?}.
    const price = async (o) => {
      const genId = provider.genId;
      const headerId = typeof o.headerId === "string" && genId.test(o.headerId) ? o.headerId : null;
      const call = { method: req.method, path: req.url, model };
      // Never sent: the request cannot have left this machine (upstreamRequest `unsent`: its socket never connected, or
      // never finished its TLS handshake), so the gateway saw nothing and billed nothing. $0, and no unknown cost.
      if (o.sentError && o.unsent) {
        s.failed += 1;
        return { usd: 0, basis: "unsent", why: `the call never left this machine: ${o.error}` };
      }
      // A redirect: the relay follows none, and the gateway ran nothing to answer with one. $0, and no unknown cost.
      if (!o.sentError && !o.broken && o.status >= 300 && o.status < 400) {
        s.failed += 1;
        return { usd: 0, basis: "redirect" };
      }
      // The provider's budget or credits refusal (the gateway's 402 with its error type; OpenRouter's 402, or its 403
      // for a key, guardrail or workspace budget): refused before any model ran, so $0. The pass goes on (the worker sees
      // the answer and decides); later billable calls to that provider get the same refusal.
      const refused = (o.status === 402 || o.status === 403) && !o.broken && !o.overflow && !o.first ? providerRefusalOf(route.provider, o.status, o.doc, cutText) : null;
      if (refused) {
        s.failed += 1;
        s.gatewayRefused ??= refused;
        if (!s.refusedBy.has(route.provider)) s.refusedBy.set(route.provider, refused);
        if (s.pass) s.pass.gatewayRefused ??= refused;
        once(`gateway-${route.provider}`, `gateway relay: ${gatewayRefusalText(refused)}; the call cost $0, and later calls to ${provider.label} in this stage get the same refusal`);
        return { usd: 0, basis: "gateway-refused", type: refused.type };
      }
      // A known refusal (a bad or unauthorised request, a missing model, too large, unprocessable, rate limited; on
      // OpenRouter also a 402 for its in-flight budget the relay's sends outlasted): the provider refused the call, which
      // is not billed. Should it name a generation all the same, that is looked up aside, and a cost its record gives is booked.
      if ((UNBILLED.has(o.status) || (route.family === "openrouter" && o.status === 402)) && !o.broken) {
        s.failed += 1;
        const id = errorGenerationId(o.overflow || o.stream ? null : o.doc, headerId, genId);
        if (id) reconcileUp(id, 0, call, slot);
        return { usd: 0, basis: "refused", type: errorTypeOf(o.doc), ...(id ? { id } : {}) };
      }
      const ok = !o.sentError && o.status >= 200 && o.status < 300;
      // A stream's `finish` event carries the gateway's cost: once it came, the call is priced however the socket ended.
      const finished = ok && o.stream && !!o.doc && costOf(o.doc, route.family, o.first, headerId).usd !== null;
      // A stream that ended cleanly with an `error` event and no `finish`: the provider failed after the answer's status
      // was sent. A failed call, which the caller did not shape.
      const streamFailed = ok && !o.broken && o.stream && o.errored && !o.doc;
      const complete = ok && (!o.broken || finished) && !streamFailed;
      if (complete && route.job === "start") return startJob(o, headerId, call, `${origins[route.provider]}${req.url.replace(/\/start$/, "/status")}`, headers);
      // A complete answer too large to read its cost: priced by its header's generation when it names one; else the
      // caller can ask for such an answer, so it never passes as an unknown cost.
      if (complete && o.overflow) {
        const looked = headerId ? await lookup(headerId, { wait: true }) : null;
        if (looked && looked.usd !== null) {
          book(looked.usd, slot);
          return { usd: looked.usd, basis: "lookup", id: headerId };
        }
        if (looked?.cut) return { ...unknown("the answer was too large to read its cost and its generation's record had not come when the pass ended"), id: headerId };
        return { ...unknown(headerId ? "the answer was too large to read its cost and its generation's record never came" : "the answer was too large to read its cost"), ...(headerId ? { id: headerId } : {}) };
      }
      if (!complete) {
        // Any other error answered whole: a 4xx the gateway gave before any model ran (its `error.type`, never its status
        // alone, never a type elsewhere in the body) is $0.
        const whole = !o.sentError && !o.broken && !o.overflow && !o.stream && !o.first;
        const type = whole ? errorTypeOf(o.doc) : null;
        // Its generation, when the answer names one: the error body's, the header's, a stream's first or finish event's.
        const streamId = o.stream ? [costOf(o.doc, route.family, o.first, headerId).id, o.first?.id].find((v) => typeof v === "string" && genId.test(v)) || null : null;
        const id = o.sentError ? null : errorGenerationId(o.overflow || o.stream ? null : o.doc, headerId, genId) || streamId;
        if (type && o.status >= 400 && o.status < 500 && PRE_MODEL_ERRORS.has(type)) {
          s.failed += 1;
          if (id) reconcileUp(id, 0, call, slot);
          return { usd: 0, basis: "refused", type, ...(id ? { id } : {}) };
        }
        // A 5xx saying no generation ran (the gateway or its provider unavailable, overloaded or rate limited; the type at
        // `error.type`, or at the top level of a body with no `error` object), naming no generation: $0, and no unknown
        // cost.
        const said = type ?? (whole ? errorTypeOf(o.doc, { topLevel: true }) : null);
        if (said && o.status >= 500 && UNAVAILABLE_ERRORS.has(said) && !id) {
          s.failed += 1;
          return { usd: 0, basis: "unavailable", type: said };
        }
        // Else its cost is unknown. With a generation named, looked up, and its record's cost booked when that comes;
        // with none, a call of unknown cost now.
        const why = o.sentError ? `the call failed after it was sent: ${o.error}` : o.broken ? `the answer broke off: ${o.broken}` : streamFailed ? "the stream carried an error event and no finish" : o.overflow ? "the error answer was too large to read" : `the gateway answered ${o.status}${said ? ` (${said})` : ""}`;
        // With a cap, one such call at a time waits for its record: the cap is checked against reported dollars, and a
        // record still to come would leave its cost out, so while one waits this call holds its place until it settles,
        // holdMaxMs at most. Past that it goes on as a failure that names no generation (of unknown cost, never looked
        // up). Without a cap nothing is checked against it, and the lookups run side by side.
        if (id && capOn && s.reconciles.size) {
          const until = Date.now() + holdMaxMs;
          while (s.reconciles.size && Date.now() < until) await Promise.race([...s.reconciles, sleep(until - Date.now())]);
          if (s.reconciles.size) return { ...unknown(`${why}; generation ${id} not looked up: another failed call's record was still awaited`), id, ...(said ? { type: said } : {}) };
        }
        return { ...(id ? unknownThenLookup(id, why, call, slot) : unknown(`${why}; no generation id`)), ...(said ? { type: said } : {}) };
      }
      const named = costOf(o.doc, route.family, o.first, headerId);
      const id = named.id;
      // Several `finish` events name no one cost: the generation's record (the lookup's total_cost) prices it, or nothing.
      const usd = o.finishes > 1 ? null : named.usd;
      if (usd !== null) {
        // The gateway's own top-level cost: booked now, so the next call need not wait for the generation's record,
        // which the gateway writes seconds later. The lookup then runs aside, and a larger looked-up cost is booked on
        // top (in the pass still running, else in the next one).
        book(usd, slot);
        if (id) reconcileUp(id, usd, call, slot);
        return { usd, basis: "reported", ...(id ? { id } : {}), ...(o.broken ? { why: `the answer broke off after its finish event: ${o.broken}` } : {}) };
      }
      // No cost reported: the lookup is the only figure, so the next call waits for it (LOOKUP_OUTAGE_MS while the lookup
      // itself fails). A complete answer that stays unpriced is a call of unknown cost, like a failed one.
      const looked = id ? await lookup(id, { wait: true }) : null;
      if (looked?.cut && looked.usd === null) return { ...unknown("the gateway reported no cost and its generation's record had not come when the pass ended"), id };
      if (!looked || looked.usd === null) return { ...unknown(!id ? "the answer named no cost and no generation" : looked.failed ? "the gateway reported no cost and the lookup of its generation's cost kept failing" : "the gateway reported no cost and its generation's record never came"), ...(id ? { id } : {}) };
      book(looked.usd, slot);
      return { usd: looked.usd, basis: "lookup", id };
    };
    s.pending.add(pricing);
    pricing.finally(() => s.pending.delete(pricing));
  };

  const listen = (srv) => {
    srv.on("upgrade", (_req, sock) => sock.destroy());
    srv.on("connect", (_req, sock) => sock.destroy());
    srv.headersTimeout = 60_000;
    // The headers within a minute; the body's own deadline (BODY_TIMEOUT_MS) runs only while it is read, never while a
    // call waits its turn (Node's requestTimeout would drop a large body queued behind a long call).
    srv.requestTimeout = 0;
    return srv;
  };
  const server = listen(
    http.createServer((req, res) => {
      handle(req, res).catch(() => {
        unsent.get(req)?.();
        refusal(res, 500, "the call failed in the relay");
      });
    }),
  );

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, group ? 0o711 : 0o700);
  const socketPath = join(socketDir ?? dir, `relay-${randomBytes(6).toString("hex")}.sock`);
  const bytes = Buffer.byteLength(socketPath);
  if (bytes > UNIX_SOCKET_PATH_MAX) throw new Error(`its socket's path would be ${bytes} bytes, over this system's limit of ${UNIX_SOCKET_PATH_MAX} for a Unix socket (${socketPath})`);
  rmSync(socketPath, { force: true });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  chmodSync(socketPath, 0o600);
  if (group) {
    await chgrp(socketPath, group);
    chmodSync(socketPath, 0o660);
  }
  let tcpServer = null;
  let tcpPort = null;
  if (tcp) {
    tcpServer = listen(
      http.createServer((req, res) => {
        handle(req, res).catch(() => {
        unsent.get(req)?.();
        refusal(res, 500, "the call failed in the relay");
      });
      }),
    );
    await new Promise((resolve, reject) => {
      tcpServer.once("error", reject);
      tcpServer.listen(0, "127.0.0.1", resolve);
    });
    tcpPort = tcpServer.address().port;
  }
  // The port the worker's shell names: the TCP one with no sandbox, else one for the forwarder in each command namespace
  // (its own loopback, empty but for what the command starts).
  const port = tcpPort ?? randomInt(20000, 60000);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    tcpPort,
    socketPath,
    dir,
    socketDir: socketDir ?? dir,
    token,
    probeId,
    /** The hosts the relay forwards to: one per provider it holds a key for. */
    hosts: Object.values(RELAY_PROVIDERS).filter((p) => keys[p.kind]).map((p) => new URL(origins[p.kind]).hostname),
    /** A command reached the relay's way in another than its forwarder (sandbox-proxy.mjs): counted as the forwarder's ping is. */
    ping() {
      s.pings += 1;
      if (s.pass) s.pass.pings += 1;
    },
    /**
     * A harness pass starts: calls are relayed while the key's reported spend in it stays under `budget` (null: no cap).
     */
    beginPass(budget) {
      s.lookupsEndBy = null;
      s.lookupsEnd = new AbortController();
      s.pass = { budget: capOn ? Math.max(0, Number(budget) || 0) : null, usd: 0, calls: 0, unknown: 0, capped: false, pings: 0, jobs: new Map(), prices: {}, distrust: new Set() };
      pump();
    },
    /**
     * The pass ended: its spend through the key once every call in it is priced (or known to be of unknown cost), with
     * any spend booked since the last pass ended (a call that finished after it), so every dollar reaches a usage record:
     * {usd, calls, unknown, capped, pings, gatewayRefused}. `usd` is the gateway's reported dollars only;
     * `unknown` counts the calls whose cost it did not report (addKeySpend marks the pass's record so).
     */
    async endPass() {
      // Ended first: a call still waiting for its turn sees the pass ended and is refused, never sent. What is in flight
      // still books into it.
      const p = s.pass || { usd: 0, calls: 0, unknown: 0, capped: false, pings: 0 };
      p.ended = true;
      // The calls in line are admitted, to be refused.
      pump();
      // Every call in flight, to the end of its answer (UPSTREAM_TIMEOUT_MS at most). Then the lookups: the calls' prices
      // and the records of failed calls get ENDPASS_LOOKUP_MS in all, after which no lookup is tried again and a call
      // still unpriced stays of unknown cost. So the totals given below are final, and no later record changes them.
      while (s.inflight.size) await Promise.allSettled([...s.inflight]);
      s.lookupsEndBy = Date.now() + endPassLookupMs;
      const ending = s.lookupsEnd;
      setTimeout(() => ending.abort(), endPassLookupMs).unref();
      while (s.pending.size || s.reconciles.size) await Promise.allSettled([...s.pending, ...s.reconciles]);
      // A video job still unbooked (its status not polled to its end in the pass): the relay polls it itself until it
      // ends (pollJobs), its status is never relayed after the pass. The lookups are open again meanwhile (an ended job
      // with no reported cost is looked up), and their own lookup time starts once every job is booked.
      if (s.pass?.jobs.size) {
        s.lookupsEndBy = null;
        s.lookupsEnd = new AbortController();
        await pollJobs(s.pass);
        s.lookupsEndBy = Date.now() + endPassLookupMs;
        const jobsEnding = s.lookupsEnd;
        setTimeout(() => jobsEnding.abort(), endPassLookupMs).unref();
        while (s.pending.size || s.reconciles.size) await Promise.allSettled([...s.pending, ...s.reconciles]);
      }
      // The reported costs' lookups: waited for a while (the gateway records a generation within seconds); one still
      // running books its difference into the next pass.
      await Promise.race([Promise.allSettled([...s.checks]), new Promise((r) => setTimeout(r, 15_000).unref())]);
      s.pass = null;
      const late = s.late;
      const lateUnknown = s.lateUnknown;
      s.late = 0;
      s.lateUnknown = 0;
      return { usd: Math.max(0, Math.round((p.usd + late) * 1e6) / 1e6), calls: p.calls, unknown: p.unknown + lateUnknown, capped: p.capped, pings: p.pings, gatewayRefused: p.gatewayRefused ?? null };
    },
    /**
     * The stage's totals: `usd` the gateway's reported dollars, `unknown` the calls whose cost it did not report, `waiting`
     * the billable calls in line at the cap now.
     */
    totals: () => ({ usd: Math.max(0, Math.round(s.spent * 1e6) / 1e6), waiting: s.queue.length, pings: s.pings, calls: s.calls, failed: s.failed, unknown: s.unknown, capped: s.capped, gatewayRefused: s.gatewayRefused, callLog: callLog && s.logged ? { file: CALL_LOG, lines: s.logged, ...(s.unlogged ? { unlogged: s.unlogged } : {}) } : null, refused: { ...s.refused } }),
    async close() {
      while (s.pending.size || s.reconciles.size) await Promise.allSettled([...s.pending, ...s.reconciles]);
      await Promise.allSettled([...s.checks]);
      // The calls past the log's cap, counted on one closing line.
      if (callLog && s.unlogged && !s.summarised) {
        s.summarised = true;
        try {
          appendFileSync(callLog, `${JSON.stringify({ t: new Date().toISOString(), unlogged: s.unlogged, note: `${s.unlogged} more calls past the log's ${callLogMaxLines} lines` })}\n`, { mode: 0o600 });
        } catch {
          // said once when the log first failed
        }
      }
      for (const srv of [server, tcpServer].filter(Boolean)) {
        srv.closeAllConnections?.();
        await new Promise((r) => srv.close(() => r()));
      }
      rmSync(socketPath, { force: true });
    },
  };
}

/** The relay this process runs for its stage, when there is one: what runHarness meters each pass with. */
let ACTIVE = null;
export const setActiveRelay = (r) => {
  ACTIVE = r;
};
export const activeRelay = () => ACTIVE;

/**
 * A pass's spend through the key added to its usage record: `workerKeyUsd` and `workerKeyCalls` beside the harness's own
 * dollars (`harnessUsd`), `usd` their known sum, so max_usd between passes, daily_usd and the progress line count it.
 * Calls whose cost the gateway did not report (`pass.unknown`) are `workerKeyUnknown`, and the record has spend of
 * unknown cost (usage.mjs UNKNOWN_WHY `relay`): nothing is added for them. A pass the relay refused at the cap is over
 * budget, as one the harness stopped at its own cap. Calls of unknown cost never stop the pass or the stage.
 */
export function addKeySpend(rec, pass) {
  if (!rec || !pass) return rec;
  rec.harnessUsd = rec.usd ?? null;
  rec.workerKeyUsd = pass.usd;
  rec.workerKeyCalls = pass.calls;
  if (pass.usd > 0 || rec.usd !== null) rec.usd = Math.round(((rec.usd ?? 0) + pass.usd) * 1e6) / 1e6;
  if (pass.unknown > 0) {
    rec.workerKeyUnknown = pass.unknown;
    markUnknown(rec, "relay");
  }
  if (pass.capped) {
    rec.budgetExceeded = true;
    rec.workerKeyCapped = true;
  }
  // The gateway's own refusal is no cap of Pendulum's: the pass is not over budget for it.
  if (pass.gatewayRefused) rec.workerKeyGatewayRefused = pass.gatewayRefused;
  return rec;
}
