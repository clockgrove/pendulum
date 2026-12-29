// Whether this machine reaches the services a stage needs, and the one wait while it does not (#228).
// A request that never left this machine (DNS, a refused or unreachable connect, a connect that timed out, a proxy's 5xx
// to its CONNECT) is no answer from GitHub or the model provider: it is this machine's network. A process that waits
// outages out (waitOutages: the stages and `pendulum serve`) sends no such request again until a cheap probe of the same
// host gets an answer. One probe loop per host, however many calls wait on it, and one log line when the host is lost and one
// when it answers again. Any HTTP answer, a 5xx or a 429 included, is GitHub (or the provider) answering: the client's
// own retries handle those (github.mjs RETRY), until a 5xx outlasts them: then GitHub is down for the caller, an outage
// of its host (github.mjs outlasted) named by the status (#353). A connection cut mid-request (resetCode) may have reached
// the host, so it goes again only as its caller allows, after waiting for the host while a probe of it gets no answer; one
// that outlasts the retries is an outage of its host too, named by its code (#1338), as is a git network command with no
// final answer past its own (outbox.mjs netFailed). One exception: GitHub's primary rate limit spent (#250). That answer
// says no request will pass until its reset, a known moment, so it is an outage of known length of that one quota (the
// host, the quota GitHub counts the request against, the token: quotaKey): a process that waits outages out sends nothing
// more against that quota until the reset (plus a little jitter), one sleep and two log lines for all its callers, no
// probe. Its other quotas, and other tokens, go on.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { log } from "./inputs.mjs";
import { logTime, whenText } from "./clock.mjs";
import { BARE_BUSY_TYPES } from "./usage.mjs";

/** freshProbe's code for the proxy's 502 to an http origin it forwarded (the request sent as an absolute URL). */
const PROXY_502 = "ERR_PROXY_502";

/** Node fetch's connect-level failures: no byte of the request left this machine, or its connect timed out. */
const UNREACHABLE = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * Node fetch's failures of a connection cut while its request was under way (#1338): reset or aborted by the network, a
 * socket undici found closed, an answer whose headers or body stopped coming. The request may have reached the host, so
 * this is no proof that nothing was done (not UNREACHABLE), but no answer from the host either: this machine's network,
 * a Wi-Fi that comes and goes. A proxy's or the caller's abort (UND_ERR_ABORTED) is not one.
 */
const RESET = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/** Whether a code (causeCode) is a connection cut mid-request (RESET). */
export const resetCode = (code) => RESET.has(code);

/**
 * The first system or undici code on an error or its causes (fetch wraps them as TypeError("fetch failed")). No
 * message is read: a request undici's proxy agent ended because the proxy would not open its tunnel is UND_ERR_ABORTED,
 * as any aborted request is, and fetchFailureCode asks the proxy itself what it answers.
 */
export const causeCode = (e) => {
  for (let c = e, i = 0; c && i < 4; c = c.cause, i += 1) if (typeof c.code === "string" && /^[A-Z0-9_]+$/.test(c.code)) return c.code;
  return "";
};

/**
 * The code of a proxy's refusal to open a tunnel, from Node's own CONNECT (freshProbe): its ERR_PROXY_TUNNEL carries the
 * proxy's status as `statusCode`, read as `PROXY_TUNNEL_<status>`. Null for any other error.
 */
export const tunnelCode = (e) => (e?.code === "ERR_PROXY_TUNNEL" && Number.isInteger(e.statusCode) ? `PROXY_TUNNEL_${e.statusCode}` : null);

/**
 * Whether a code (causeCode) says the request never reached its host from this machine: a connect-level failure
 * (UNREACHABLE), or the proxy's 5xx to its CONNECT: the proxy could not reach the host (or failed itself), and the
 * host never saw the request. A host's own 5xx through a working proxy comes inside the tunnel, an HTTP answer, never
 * this. A proxy's 4xx to CONNECT (407 for its credentials, 403 for its policy) is the proxy refusing this machine, which
 * no wait mends: not this. The proxy's 502 to an http origin it forwards rather than tunnels (PROXY_502, freshProbe's)
 * is the same: the proxy could not reach the host.
 */
export const unreachableCode = (code) => UNREACHABLE.has(code) || code === PROXY_502 || /^PROXY_TUNNEL_5\d\d$/.test(code);

/**
 * The code on an error GitHub's primary rate limit refused (github.mjs: a 403 or 429, or a GraphQL RATE_LIMITED, with
 * x-ratelimit-remaining 0, a reset and no Retry-After, and GitHub's count of the quota at none (spentResetOf) or its
 * body citing the rate-limit page (github.mjs spentMark)), with
 * `resetAt` (ms), in every process; and on the
 * NetworkDown a waiting process throws when the reset is past its limit or the caller's deadline.
 */
export const RATE_LIMIT_SPENT = "RATE_LIMIT_SPENT";

/**
 * The quota GitHub counts a request to `url` against: GraphQL, the search APIs (code search apart), else REST's core.
 * Decided on the path before the request is sent, so every caller of one quota waits on the same key.
 */
export const quotaResource = (url) => {
  const path = new URL(url).pathname;
  if (/\/graphql$/.test(path)) return "graphql";
  if (/\/search\/code$/.test(path)) return "code_search";
  if (/\/search\//.test(path)) return "search";
  return "core";
};

/**
 * One GitHub quota: the host, its quota (quotaResource) and the token (a hash of it; none for an anonymous call), since
 * GitHub counts each token's quotas apart (the local token, the notice App's, the agent's read token).
 */
export const quotaKey = (url, token = null) => `${new URL(url).origin} ${quotaResource(url)} ${token ? createHash("sha256").update(String(token)).digest("hex").slice(0, 12) : "anonymous"}`;
const quotaName = (key) => String(key).split(" ")[1] || "core";

/** The quota name (quotaName) of a wait on GitHub's limit on creating content (content-hold.mjs), and on any other secondary limit that refused a core request. */
export const CONTENT = "content";
export const SECONDARY = "secondary";
/** The key a wait for a secondary limit met on core quota `key` goes under: apart from the quota's own, which is not spent. */
export const secondaryKey = (key) => String(key).replace(/ core /, ` ${SECONDARY} `);
/** "GitHub's core API rate limit on api.github.com is spent until 5:04 PM": which limit of GitHub's on `host` holds until `until` (written out). */
export const limitText = (quota, host, until) =>
  quota === CONTENT ? `GitHub takes no new comment, review, issue or PR from this account on ${host} until ${until} (its secondary rate limit)` : quota === SECONDARY ? `GitHub's secondary rate limit on ${host} holds until ${until}` : `GitHub's ${quota} API rate limit on ${host} is spent until ${until}`;

/**
 * Whether an answer may be GitHub's primary rate limit spent: x-ratelimit-remaining 0 with an x-ratelimit-reset, and no
 * Retry-After (a secondary limit's own wait). GitHub's count (GET /rate_limit: quotaNow) then says whether it is.
 */
export const spentCandidate = (headers) => headers?.get?.("x-ratelimit-remaining") === "0" && !headers.has("retry-after") && Number(headers.get("x-ratelimit-reset")) > 0;

/**
 * GitHub's own count of one quota, from its answer to GET /rate_limit (`body`, the answer's JSON, and `date`, its Date
 * header; GitHub does not count the read against the primary rate limit, though it can count toward the secondary one):
 * `resource` (the answer's x-ratelimit-resource, else quotaResource) as {remaining, reset (s), date}; null when the
 * answer holds no such count.
 */
export function quotaNow(body, resource, date = null) {
  const r = body?.resources?.[resource];
  return Number.isInteger(r?.remaining) && Number(r?.reset) > 0 ? { remaining: r.remaining, reset: Number(r.reset), date } : null;
}

/**
 * When GitHub's primary rate limit resets (ms, on this machine's clock), for an answer refused because that limit is
 * spent; else null. Only a candidate (spentCandidate) can be one, and GitHub's count of its quota, read just after it
 * (`count`, quotaNow), decides: spent when it has none remaining, until its reset. One with some remaining is no primary
 * limit, whatever the answer's words: a secondary limit, or a refusal for another reason (no access, SAML) that met the
 * last quota point. With no count (`count` null: GET /rate_limit failed) the answer's own headers stand, as GitHub
 * documents them: no request until x-ratelimit-reset. The reset is moved onto this machine's clock by the Date header of
 * the answer it came from, so a clock ahead of GitHub's neither sends again into the limit nor resumes before it. `now`
 * is this machine's time once that answer (the count's, when there is one) has arrived: the Date drops the sub-second,
 * so the reset read that way is never before the stated one.
 */
export function spentResetOf(headers, count = null, now = OUTAGE.now()) {
  if (!spentCandidate(headers) || (count && count.remaining > 0)) return null;
  const reset = count ? count.reset : Number(headers.get("x-ratelimit-reset"));
  const date = Date.parse((count ? count.date : headers.get("date")) || "");
  return Number.isFinite(date) ? now + Math.max(0, reset * 1000 - date) : reset * 1000;
}

/**
 * Whether an error is a host out of this machine's reach: a code on it or its causes that says so (unreachableCode), a
 * NetworkDown, or GitHub's 5xx or rate limit past the client's retries (`offline`: github.mjs outlasted).
 */
export const unreachable = (e) => !!e && (e.offline === true || unreachableCode(causeCode(e)));

/**
 * Whether an outage's code is a host that answered, and failed or was busy, past the retries ("HTTP 500"): GitHub's 5xx
 * past the client's, or a model provider's busy answer (408, 425, 429 or 5xx, or the gateway's bare 5xx type with no
 * status, usage.mjs BARE_BUSY_TYPES: providerBusy) past runHarness's
 * waits. Not a lost network. The code alone does not say whose: the outage's origin does (GitHub's is githubOrigin(); a
 * provider pause carries the provider's, harness.mjs providerOrigin), so anything that judges GitHub guards on it.
 */
export const serverDown = (code) => /^HTTP (5\d\d|408|425|429)$/.test(String(code)) || BARE_BUSY_TYPES.has(String(code));

/**
 * The wait before going again after the `pauses`th busy or failed answer from a host (serverDown): 1, 2, 4… minutes, up
 * to OUTAGE.serverResumeMaxMs. serve's resume of such a pause, and runHarness's wait for a busy provider in place.
 */
export const serverWait = (pauses) => Math.min(OUTAGE.serverResumeMaxMs, OUTAGE.serverResumeMs * 2 ** Math.max(0, pauses - 1));

/**
 * How an outage of `host` with `code` reads in a reason: GitHub's 5xx (on `endpoint`, the request that met it, when
 * known), or this machine not reaching the host.
 */
export const lostText = (host, code, endpoint = null) => (serverDown(code) ? `${host} answered ${code} to every try${endpoint ? ` of ${endpoint}` : ""}` : `this machine could not reach ${host} (${code})`);

/** A GitHub wait's reason, without the account key. */
export function githubWaitText({ host, code, quota, resetAt }, at = whenText) {
  if (!quota) return `waiting for GitHub · ${lostText(host, code)}`;
  return `${quota === CONTENT ? "waiting to post" : "waiting for GitHub"} · ${limitText(quota, host, at(resetAt))}`;
}

/**
 * The bounds. `stageWaitMs`: how long a local stage waits in place for the network before it ends `paused` for its serve
 * to resume (fifteen minutes by default: a DNS flap or a router restart passes, and a longer outage costs the stage no
 * more of its wall clock than the claim's own freshness, local.mjs CLAIM_FRESH_MS; the repository's or this machine's
 * PENDULUM_LOCAL_WAIT_MINUTES, at most an hour, which a stage sets here when it starts, harness.mjs stageLimits, and serve
 * each tick for its own same-outage window, local.mjs applyLocalLimits). `blockMs`: how long an
 * Objective may stay paused on one outage before serve Blocks it with the External cause `outage` (twelve hours by
 * default: a night's outage, from late evening to the next morning, fits with room; PENDULUM_LOCAL_OUTAGE_HOURS, which
 * serve sets here each tick). It stays under the dispatcher's bound for a claim gone quiet (claim_pause_hours, a day by
 * default), so an outage between the two Blocks naming the outage, while one that keeps the machine off GitHub for longer
 * meets the dispatcher's Block first; doctor names a pair that is not so ordered. `probeMs`: the pause before each probe, the last
 * repeated. `passReruns`: how many times one pass cut off by its provider or the network (passCutOff) runs again
 * before its failure stands. `flapMs`: a host lost again this soon after answering is the same
 * outage (its first loss and its limit carried over). `quotaJitterMs`: the most a wait for a rate limit's reset runs past
 * it (a tenth of it at least), so the callers of several processes on one quota do not all go again at once; a limit
 * still refused after its stated reset waits `probeMs` (doubling) instead. `exitWaitMs`: how long past its deadline a
 * stage off the local route that ended on a rate limit may wait for the reset to write its Block (the job keeps fifteen
 * minutes after its deadline, session.mjs deadline, which also pay for the steps before Pendulum runs and the upload
 * after). `serverResumeMs`, `serverResumeMaxMs`: serve resumes an Objective paused on a host that answered, and failed
 * or was busy, past the retries (serverDown: GitHub's 5xx, a model provider's busy answer) after 1, 2, 4… minutes,
 * doubling up to half an hour (serverWait), since a probe of the host answers while one endpoint fails; it waits on up
 * to `blockMs`, and for GitHub's own 5xx GitHub's status page decides whether the request gets one more try and then
 * Blocks (adapters/github-status.mjs, local.mjs resume). runHarness waits a busy provider out in place on the same
 * doubling. `lookup` (the resolver) and `check` (a set-up step's general check, freshProbe) are what a set-up step's
 * judgement uses (stepCutOff); `probe` (probe) is what a wait for a lost host, givenUp and passCutOff ask. `now`,
 * `sleep`, `random`, `lookup`, `check` and `probe` are replaced in tests.
 */
export const OUTAGE = {
  stageWaitMs: 15 * 60_000,
  blockMs: 12 * 60 * 60_000,
  probeMs: [5_000, 10_000, 20_000, 30_000, 60_000],
  probeTimeoutMs: 10_000,
  passReruns: 2,
  flapMs: 60_000,
  quotaJitterMs: 10_000,
  exitWaitMs: 12 * 60_000,
  serverResumeMs: 60_000,
  serverResumeMaxMs: 30 * 60_000,
  now: () => Date.now(),
  random: Math.random,
  lookup: (host, opts, cb) => dnsLookup(host, opts, cb),
  check: (origin) => freshProbe(origin, process.env, { privateOk: true }),
  probe: (origin) => probe(origin),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const t = setTimeout(done, Math.max(0, ms));
      signal?.addEventListener("abort", done, { once: true });
    }),
};

/** Spread the callers of one quota over the first moments after its reset. */
export const quotaWakeAt = (resetAt) => resetAt + Math.round(OUTAGE.quotaJitterMs * (0.1 + 0.9 * OUTAGE.random()));

const hostOf = (origin) => {
  try {
    return new URL(origin).host;
  } catch {
    return String(origin);
  }
};
/** "GitHub's core API rate limit on api.github.com": a quota as the log and the stage's reason name it. */
const limitName = (origin, key) => `GitHub's ${quotaName(key)} API rate limit on ${hostOf(origin)}`;
export const minutesText = (ms) => (ms >= 2 * 60 * 60_000 ? `${Math.round(ms / (60 * 60_000))} h` : ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`);

/** GitHub's REST origin, as github.mjs calls it. */
export const githubOrigin = (env = process.env) => {
  try {
    return new URL(env.GITHUB_API_URL || "https://api.github.com").origin;
  } catch {
    return "https://api.github.com";
  }
};

/**
 * Whether `origin` is GitHub's own, of the deployment githubOrigin() names: its REST origin, or its git host (the REST
 * origin without its `api.` label: github.com for api.github.com; a GitHub Enterprise Server serves both on one origin).
 */
export const isGithubOrigin = (origin, env = process.env) => {
  const api = githubOrigin(env);
  return !!origin && (origin === api || origin === api.replace(/^(https?:\/\/)api\./, "$1"));
};

/** An origin to probe for a URL, or null (a path, a local remote). */
export const originOf = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
};

/**
 * A wait that ended without the host answering: the process's limit (waitOutages `until`) or the caller's deadline came
 * first, or the process stopped waiting. Shaped as the transport error it stands for (status 0, `transport`, `unsent`), so
 * a caller that tells transient failures apart still does, plus `offline`, `origin`, `code` and `since` (ms). With
 * `resetAt` (ms) it is GitHub's primary rate limit spent until then (code RATE_LIMIT_SPENT): nothing was done.
 */
export class NetworkDown extends Error {
  constructor({ origin, code, since, resetAt = null, key = null }) {
    const spent = Number.isFinite(resetAt);
    super(spent ? `${limitText(quotaName(key), hostOf(origin), whenText(resetAt))} (met at ${whenText(since)})` : serverDown(code) ? `${hostOf(origin)} answered ${code} to every try since ${whenText(since)}` : `${hostOf(origin)} unreachable from this machine since ${whenText(since)} (${code || "no answer"})`);
    this.name = "NetworkDown";
    Object.assign(this, { offline: true, transport: true, unsent: true, status: 0, origin, code: spent ? RATE_LIMIT_SPENT : code || "", since, ...(spent ? { resetAt, key } : {}) });
    if (spent && quotaName(key) === CONTENT) this.heldUntil = resetAt;
  }
}

// null: the process does not wait outages out (the client's own retry bound applies). Else {until(since) -> ms, limited}.
let MODE = null;
// Card traffic can wait alongside a stage request without reporting a wait of its own.
const card = new AsyncLocalStorage();
export const cardRequest = (fn, edit = null) => card.run({ edit }, fn);
let STOPPED = false;
const EPISODES = new Map();
// The outages this process met that have ended, newest last ({origin, code, since, back, kind}, ms; the last 20): a host
// lost to this machine's network (`network`), or a model provider's busy answer (`busy`, noteBusy). What passCutOff
// reads for an outage met while a pass ran.
const PAST = [];
// The outage each host was in when this process stopped waiting for it (given up, or stopWaiting): what a later request
// to it, or the stage's end, names (downFor, outageOf), so the host and the first loss are never lost to a caller that
// swallowed the wait's own NetworkDown.
const GIVEN_UP = new Map();
// The last outage each host came back from, for a host lost again soon after (OUTAGE.flapMs): the same outage.
const RECENT = new Map();
// The reset (ms) of each quota's spent primary rate limit (quotaKey) as this process last met it, whether it waits or not
// (spentUntil); gone once that quota answers.
const SPENT = new Map();
// Each quota's last rate-limited refusal (noteLimit), kept past its next answer (limitsSince): `{resetAt, asked, n}`,
// `n` its place among this process's meetings.
const MET = new Map();
let MEETINGS = 0;
// Bumped by resetNetwork: an episode from before it records nothing after it.
let GEN = 0;

/**
 * Wait outages out in this process: a request that cannot leave this machine waits for its host to answer again, up to
 * `until(since)` (ms; Infinity for serve). Called by the stages and serve; every other command keeps the client's bound.
 * `limited`: the same bound for a secondary limit of GitHub's, which a stage waits out to its deadline (#1585): ending on
 * it would run again what the refused write is the result of. Null (serve, which writes again at a later tick): a call's
 * own retry bound. `onWait` receives the wait and may return a function to call when this request stops waiting.
 */
export function waitOutages({ until = () => Infinity, limited = null, onWait = null } = {}) {
  MODE = { until, limited, onWait };
  STOPPED = false;
}

/** Whether this process waits outages out now: on, and not stopped (stopWaiting). */
export const waitingOutages = () => MODE !== null && !STOPPED;

/**
 * The latest moment (ms) this process waits in place for something that began at `since` (waitOutages's `until`), or
 * null when it does not wait. A harness's usage limit with a known reset is waited for within it (harness.mjs runHarness).
 */
export const waitBound = (since = OUTAGE.now()) => (waitingOutages() ? MODE.until(since) : null);

/** The latest moment (ms) this process waits in place for a secondary limit met at `since` (waitOutages `limited`), or null for a call's own bound. */
export const limitBound = (since = OUTAGE.now()) => (waitingOutages() && MODE.limited ? MODE.limited(since) : null);

/** Whether this process waited outages out and has stopped (stopWaiting): a request that cannot leave fails at once. */
export const stoppedWaiting = () => MODE !== null && STOPPED;

/** Stop waiting: every wait ends with NetworkDown, and a request that cannot leave this machine fails at once from now on. */
export function stopWaiting() {
  STOPPED = true;
  for (const ep of EPISODES.values()) ep.stop.abort();
}

/** Whether this process gave up waiting for srt (harness.mjs srtBack): a later miss fails at once while srt is not back. */
export const SRT_WAIT = { givenUp: false };

/** Tests: back to a process that does not wait. */
export function resetNetwork() {
  SRT_WAIT.givenUp = false;
  stopWaiting();
  MODE = null;
  STOPPED = false;
  GEN += 1;
  EPISODES.clear();
  PAST.length = 0;
  GIVEN_UP.clear();
  RECENT.clear();
  SPENT.clear();
  MET.clear();
}

/**
 * The NetworkDown for `origin` once this process stopped waiting for it: its outage's host, code and first loss. Null when
 * this process never gave up on that host.
 */
export const downFor = (origin) => {
  const g = origin && GIVEN_UP.get(origin);
  return g ? new NetworkDown(g) : null;
};

/**
 * A host this process gave up waiting for (past its limit, or stopped waiting while it was lost) that still fails a probe
 * now, as the NetworkDown its requests fail with: its host, code and first loss. Null when there is none, or each such host
 * answers again. A spent rate limit is no such host: it cuts no harness pass off. While one is down, a pass that failed
 * with no structured error or with a provider or network failure, and a run left with no exit record, are that outage's
 * (harness.mjs outageCut, session.mjs exitRecord).
 */
export async function givenUp() {
  const hosts = [...GIVEN_UP.values()].filter((g) => !Number.isFinite(g.resetAt)).sort((a, b) => b.since - a.since);
  for (const g of hosts) if ((await OUTAGE.probe(g.origin)) !== null) return new NetworkDown(g);
  return null;
}

/**
 * The outage a failed call met, as its error: a host this machine could not reach (unreachable: a NetworkDown, or a bare
 * connect-level failure), or GitHub's core REST quota spent, the one every write of Pendulum's goes against. Else null: a
 * spent GraphQL or search quota is no outage of the stage's writes, and any answer from the host is no outage at all. A
 * secondary limit on those writes is one too.
 */
export const outageMet = (e) => (unreachable(e) && (e.code !== RATE_LIMIT_SPENT || ["core", CONTENT, SECONDARY].includes(quotaName(e.key))) ? e : null);

/** Record that quota `key` (quotaKey) answered spent until `resetAt` (ms), its latest answer; any process (spentUntil). */
export function noteSpent(key, resetAt) {
  if (!key || !Number.isFinite(resetAt)) return;
  SPENT.set(key, resetAt);
  noteLimit(key, resetAt);
}

/**
 * Quota `key` refused a request this process went on without, to be asked again at `until` (ms): a primary limit spent
 * (noteSpent), or any other rate limit of GitHub's past the client's retries (github.mjs metLimit). `asked`: GitHub gave
 * that time itself (a reset, a Retry-After); false when it named none and `until` is only the minute it documents.
 * Read by limitsSince only: spentUntil, and so the route of a comment's edit, stays the primary limit's. One entry a
 * quota, kept for the process's life, so a caller's mark still finds a limit whose time has passed.
 */
export function noteLimit(key, until, { asked = true } = {}) {
  if (key && Number.isFinite(until)) MET.set(key, { resetAt: until, asked, n: (MEETINGS += 1) });
}

/** How many times this process has met a quota's rate limit (noteLimit): a caller's mark for limitsSince. */
export const spentMeetings = () => MEETINGS;

/**
 * The rate limits quotas `keys` met after the mark `since` (spentMeetings), each quota's as last met: `[{resetAt,
 * asked}]`, a time already past included. Unlike spentUntil, an answer since does not forget one: GitHub can refuse one
 * path and answer the next with the same token, and a caller that went on past the refusal still waits for its time
 * (dispatch.mjs: a tick's `rate-limit` wake and its hold on starts).
 */
export const limitsSince = (since, keys) => keys.map((k) => MET.get(k)).filter((m) => m && m.n > since).map(({ resetAt, asked }) => ({ resetAt, asked }));

/** Quota `key` answered a request: no longer spent. */
export function clearSpent(key) {
  SPENT.delete(key);
}

/** The reset (ms) of quota `key` when this process last met it spent and the reset is still ahead, else null. */
export const spentUntil = (key) => {
  const at = key ? SPENT.get(key) : undefined;
  return at !== undefined && at > OUTAGE.now() ? at : null;
};

/**
 * The NetworkDown for quota `key` once this process gave up waiting for its reset (past its limit, or stopped waiting),
 * while that reset is still ahead: a request against it is not sent, since it would be refused. Else null.
 */
export const spentOn = (key) => {
  const g = key && GIVEN_UP.get(key);
  return g && Number.isFinite(g.resetAt) && g.resetAt > OUTAGE.now() ? new NetworkDown(g) : null;
};

/**
 * The code of a fetch to `url` that failed with `e` (causeCode), with a proxy's refusal to open the tunnel read from the
 * proxy itself. Behind the proxy Node's fetch takes from the environment (NODE_USE_ENV_PROXY 1, as local mode's stages
 * run), undici ends a request whose CONNECT the proxy answered with anything but 200 as UND_ERR_ABORTED, the code of any
 * aborted request, and puts the proxy's status on no field. Pendulum then sends its own CONNECT for the same origin
 * through the same proxy settings (freshProbe's check) and takes what it meets (proxyFailureCode). The status is the
 * second CONNECT's, not the failed one's: a proxy that answers it now leaves the code as it was.
 */
export async function fetchFailureCode(e, url, env = process.env) {
  const code = causeCode(e);
  if (code !== "UND_ERR_ABORTED" || env.NODE_USE_ENV_PROXY !== "1") return code;
  return proxyFailureCode(code, await headCheck(new URL(url).origin, env, { privateOk: true }));
}

/**
 * The code of a request undici aborted behind the proxy (`code`), given Pendulum's own check of the same origin through
 * it (`probed`, headCheck's {code, tunnel}): the proxy's refusal of the tunnel (PROXY_TUNNEL_<status>), else the check's
 * code when it is this machine's network unreached (unreachableCode: a connect failure, the proxy's 502 to an http
 * origin it forwards), else `code` as it was.
 */
export const proxyFailureCode = (code, probed) => probed?.tunnel ?? (unreachableCode(probed?.code) ? probed.code : code);

/**
 * The code of a fetch to `url` that got HTTP `status`: null (an answer), except a 502 to an http origin behind the
 * proxy, which Pendulum's own check of the origin through the same proxy settings reads (proxyFailureCode): a proxy
 * sends a plain-http origin as an absolute-URL request (Node 26's fetch does) or a CONNECT (Node 24's), and its 502 to
 * either is the host unreached, as headCheck's PROXY_502 or a tunnel's PROXY_TUNNEL_502, not the host's answer.
 */
export async function answerCode(status, url, env = process.env) {
  if (status !== 502 || env.NODE_USE_ENV_PROXY !== "1" || new URL(url).protocol !== "http:") return null;
  return proxyFailureCode(null, await headCheck(new URL(url).origin, env, { privateOk: true }));
}

/** One probe: null when `origin` gives any HTTP answer (answerCode), else why not (a connect-level code, or "no answer"). */
export async function probe(origin) {
  try {
    const r = await fetch(origin, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(OUTAGE.probeTimeoutMs) });
    await r.body?.cancel?.().catch(() => {});
    return await answerCode(r.status, origin);
  } catch (e) {
    return (await fetchFailureCode(e, origin)) || "no answer";
  }
}

/** The first of `origins` that does not answer a probe now, as {origin, code}, or null. */
export async function unreachableNow(origins) {
  const list = [...new Set(origins.filter(Boolean))];
  const codes = await Promise.all(list.map((o) => probe(o)));
  const i = codes.findIndex((c) => c !== null);
  return i < 0 ? null : { origin: list[i], code: codes[i] };
}

/**
 * The outage on `origin` under way, or a new one: its probe loop runs until the host answers or the limit passes. With
 * `resetAt` (ms), quota `key`'s spent rate limit: one sleep to the reset instead (spentEpisode).
 */
function episode(origin, code, resetAt = null, key = origin, check = OUTAGE.probe, limit = undefined) {
  const known = EPISODES.get(key);
  if (known) return known;
  if (Number.isFinite(resetAt)) return spentEpisode(origin, resetAt, key, limit);
  // A host lost again within OUTAGE.flapMs of answering (a network that comes and goes): the same outage, its first loss
  // and its limit carried over, and no new log line, so a flapping network neither floods the log nor waits afresh. One
  // that then stays down past OUTAGE.flapMs is a loss of its own in the log: one line when it has, one when it answers.
  const last = RECENT.get(key);
  const flap = !!last && !Number.isFinite(last.resetAt) && OUTAGE.now() - last.back < OUTAGE.flapMs;
  const since = flap ? last.since : OUTAGE.now();
  const end = flap ? last.end : MODE.until(since);
  const stop = new AbortController();
  const gen = GEN;
  const ep = { origin, code: flap ? last.code : code, since, end, stop, back: null };
  EPISODES.set(key, ep);
  const host = hostOf(origin);
  if (!flap) log(`network: ${host} is unreachable from this machine (${code || "no answer"}); waiting for it to answer again${Number.isFinite(end) ? `, for up to ${minutesText(end - since)}` : ""}`);
  const lostAt = OUTAGE.now();
  let quiet = flap;
  ep.done = (async () => {
    for (let i = 0; ; i += 1) {
      const left = ep.end - OUTAGE.now();
      if (left <= 0 || stop.signal.aborted) break;
      await OUTAGE.sleep(Math.min(OUTAGE.probeMs[Math.min(i, OUTAGE.probeMs.length - 1)], left), stop.signal);
      if (stop.signal.aborted) break;
      if ((await check(origin)) === null) {
        ep.back = OUTAGE.now();
        if (!quiet) log(`network: ${host} answers again after ${minutesText(ep.back - lostAt)} (unreachable since ${logTime(lostAt)}${flap ? `; on and off since ${logTime(since)}` : ""})`);
        if (gen === GEN) RECENT.set(key, { since, end, code: ep.code, back: ep.back });
        return true;
      }
      if (quiet && OUTAGE.now() - lostAt >= OUTAGE.flapMs) {
        quiet = false;
        log(`network: ${host} is unreachable from this machine again (${ep.code || "no answer"}) since ${logTime(lostAt)}; on and off since ${logTime(since)}; waiting for it to answer again${Number.isFinite(end) ? `, until ${logTime(end)}` : ""}`);
      }
    }
    if (!stop.signal.aborted) {
      log(`network: ${host} still unreachable after ${minutesText(OUTAGE.now() - since)} (since ${logTime(since)}); no longer waiting`);
      // Past the process's limit it waits no more for anything: a caller that swallowed this wait's NetworkDown and
      // goes on gets its next unreachable request's error at once, not a fresh wait of its own.
      stopWaiting();
    }
    if (gen === GEN) GIVEN_UP.set(key, { origin, code: ep.code, since });
    return false;
  })().finally(() => {
    if (gen !== GEN) return;
    EPISODES.delete(key);
    PAST.push({ origin, code: ep.code, since, back: ep.back ?? OUTAGE.now(), kind: "network" });
    if (PAST.length > 20) PAST.shift();
  });
  return ep;
}

/**
 * Quota `key`'s spent primary rate limit on `origin`, reset at `resetAt` (ms): the wait is known, so it is one sleep to
 * the reset plus OUTAGE's jitter, no probe. A reset past the process's limit is not waited for at all: the quota is
 * given up (spentOn), so its callers fail at once and the stage ends on the first that cannot go on without it; its
 * other quotas go on. One log line when met (or given up), one when the reset has passed. A refusal that comes after the
 * stated reset has passed here (GitHub not refreshed yet) waits OUTAGE.probeMs, doubling, not the jitter again; one within
 * OUTAGE.flapMs of a reset whose new reset is that near is the same wait, not logged again. A quota spent again until a
 * later reset is a new wait with its own two lines. A secondary limit waits the same way, `limit` (ms) its bound; its
 * end is no news, since only GitHub's next answer says whether it has lifted, so it has the first line alone.
 */
function spentEpisode(origin, resetAt, key, bound) {
  const now = OUTAGE.now();
  const last = RECENT.get(key);
  const again = !!last && Number.isFinite(last.resetAt) && now - last.back < OUTAGE.flapMs && resetAt - now <= OUTAGE.flapMs;
  const since = again ? last.since : now;
  const stale = resetAt <= now;
  const backoffMs = stale ? Math.min(OUTAGE.probeMs.at(-1), again && last.backoffMs ? last.backoffMs * 2 : OUTAGE.probeMs[0]) : 0;
  // Content creates already take turns in arrival order.
  const end = quotaName(key) === CONTENT ? resetAt : quotaWakeAt(stale ? now + backoffMs : resetAt);
  const limit = bound ?? MODE.until(since);
  const stop = new AbortController();
  const gen = GEN;
  const ep = { origin, key, code: RATE_LIMIT_SPENT, since, end, resetAt, stop, back: null };
  EPISODES.set(key, ep);
  const name = limitText(quotaName(key), hostOf(origin), logTime(resetAt));
  const secondary = [CONTENT, SECONDARY].includes(quotaName(key));
  const givenUp = () => {
    if (gen === GEN) GIVEN_UP.set(key, { origin, key, code: RATE_LIMIT_SPENT, since, resetAt });
  };
  ep.done = (async () => {
    if (end > limit) {
      log(`network: ${name}, past this process's wait (until ${logTime(limit)}); no longer waiting for it`);
      givenUp();
      return false;
    }
    if (!again) log(`network: ${name}; ${quotaName(key) === CONTENT ? "reads and edits go on, and what is new is written then" : "no request goes against it until then"} (${minutesText(end - now)})`);
    await OUTAGE.sleep(end - OUTAGE.now(), stop.signal);
    if (stop.signal.aborted) {
      givenUp();
      return false;
    }
    ep.back = OUTAGE.now();
    if (!again && !secondary) log(`network: ${limitName(origin, key)} has reset; requests go again after ${minutesText(ep.back - since)}`);
    if (gen === GEN) RECENT.set(key, { since, end, code: RATE_LIMIT_SPENT, back: ep.back, resetAt, backoffMs });
    return true;
  })().finally(() => {
    if (gen === GEN) EPISODES.delete(key);
  });
  return ep;
}

/**
 * Wait for `origin` to answer again after a request to it failed with `code` (unreachable): resolves once a probe gets
 * an answer; throws NetworkDown when the process's limit or `deadlineAt` comes first, or the process stops waiting.
 * With `resetAt` (ms), quota `key`'s primary rate limit is spent until then: resolves once the reset has passed; a
 * reset past `deadlineAt` throws at once, since that wait cannot end in time. `check`: the probe the wait makes, `probe`
 * unless the caller waits on another reading of the network under a `key` of its own (machineDown). `signal` (an
 * AbortSignal) ends this caller's wait, which throws the signal's reason; the outage and its other waiters go on.
 * `limit` (ms): the bound of a secondary limit's wait, in place of the process's.
 */
export async function networkBack(origin, code, { deadlineAt = Infinity, resetAt = null, key = origin, check = OUTAGE.probe, signal = null, limit = undefined } = {}) {
  signal?.throwIfAborted();
  if (!waitingOutages()) {
    const since = OUTAGE.now();
    // Stopped waiting: the rate limit is recorded as the one this process gave up on, for the stage's end (outageOf).
    if (Number.isFinite(resetAt) && MODE !== null) GIVEN_UP.set(key, { origin, key, code: RATE_LIMIT_SPENT, since, resetAt });
    throw new NetworkDown({ origin, code, since, resetAt, ...(Number.isFinite(resetAt) ? { key } : {}) });
  }
  const ep = episode(origin, code, resetAt, key, check, limit);
  const request = card.getStore();
  const resumed = !request && MODE.onWait?.({ origin, host: hostOf(origin), code: ep.code, quota: Number.isFinite(ep.resetAt) ? quotaName(key) : null, since: ep.since, resetAt: ep.resetAt ?? null });
  // The caller's own end of the wait, raced in each wait below; its listener goes once the wait is over.
  let cut = null;
  const done = signal ? Promise.race([ep.done, new Promise((_, no) => signal.addEventListener("abort", (cut = () => no(signal.reason)), { once: true }))]) : ep.done;
  const sleepEnd = new AbortController();
  let back;
  try {
    if (Number.isFinite(deadlineAt) && deadlineAt < ep.end) {
      if (Number.isFinite(ep.resetAt)) back = false;
      else back = await Promise.race([done, OUTAGE.sleep(deadlineAt - OUTAGE.now(), sleepEnd.signal).then(() => false)]);
    } else back = await done;
  } finally {
    sleepEnd.abort();
    if (typeof resumed === "function") resumed();
    if (cut) signal.removeEventListener("abort", cut);
  }
  if (!back) throw new NetworkDown({ origin, code: ep.code, since: ep.since, resetAt: ep.resetAt, key: ep.key ?? null });
  // The editor rebuilds the body from GitHub before retrying.
  request?.edit?.abort();
}

/** The outage under way on `origin` (or on quota `key`), if any: a request to it waits (networkBack) instead of being sent. */
export const outageOn = (origin) => (origin && EPISODES.get(origin)) || null;

/**
 * Record that a model provider (`origin`) answered a pass busy (`code`, `HTTP 429`) at `at` (ms): an outage of that host
 * as passCutOff reads one met while another pass ran (harness.mjs runBusy).
 */
export function noteBusy(origin, code, at = OUTAGE.now()) {
  if (!origin) return;
  PAST.push({ origin, code, since: at, back: at, kind: "busy" });
  if (PAST.length > 20) PAST.shift();
}

/**
 * Whether a failed harness pass, run from `startedMs` to `endedMs`, was cut off by its provider or this machine's
 * network, `origin` being the provider's API: {origin, code, since, ongoing}, else null. `failure` is the provider or
 * network failure its harness reported (a record's `providerOutage`: its own structured error, usage.mjs outageError,
 * or Codex giving up on a request it was retrying, codexGaveUp), or null for a pass whose harness reported none (a
 * failure printed as prose only with no retry before it, a crash, a structured error with no status that names no
 * outage). Such a pass is decided on exact facts instead: an
 * outage this process met between the pass's start and its end (one under way, or one that ended since the pass began),
 * of any kind on the provider's own host (lost, or a busy answer: noteBusy), or on any host a connect-level loss (this
 * machine's network down); a GitHub 5xx or any other host's answer is none. Else the provider's API not answering a
 * probe now. Ongoing when the outage is under way or the provider does not answer: the pass waits for it (networkBack)
 * before it runs again. With the provider answering, a reported failure runs the pass again at once, its code the
 * failure's status, else its code or type.
 */
export async function passCutOff(failure, origin, { startedMs = null, endedMs = null } = {}) {
  const own = origin ? [...EPISODES.values()].find((o) => o.origin === origin) : null;
  if (own) return { origin, code: own.code, since: own.since, ongoing: true };
  if (!failure) {
    const end = Number.isFinite(endedMs) ? endedMs : OUTAGE.now();
    // A host lost to this machine's network (every episode but a spent rate limit's), on any host.
    const live = [...EPISODES.values()].find((o) => !Number.isFinite(o.resetAt) && o.since <= end);
    if (live) return { origin: live.origin, code: live.code, since: live.since, ongoing: true };
    const counts = (p) => p.origin === origin || p.kind === "network";
    const past = Number.isFinite(startedMs) ? PAST.findLast((p) => p.back >= startedMs && p.since <= end && counts(p)) : null;
    if (past) return { origin: past.origin, code: past.code, since: past.since, ongoing: false };
  }
  const code = origin ? await OUTAGE.probe(origin) : null;
  if (code !== null) return { origin, code, since: OUTAGE.now(), ongoing: true };
  if (!failure) return null;
  return { origin, code: failure.status !== null ? `HTTP ${failure.status}` : failure.code || failure.type || "no answer", since: OUTAGE.now(), ongoing: false };
}

/**
 * The outage of this machine's network this process met between `startedMs` and `endedMs` (ms), on any host: one under
 * way, or one that ended since `startedMs` and is not in `seen` (pastKey: one the caller already answered). A spent
 * rate limit and a host's 5xx are none. {origin, code, since, ongoing} or null.
 */
export function lostDuring(startedMs, endedMs = OUTAGE.now(), seen = new Set()) {
  const lost = (o) => !Number.isFinite(o.resetAt) && !serverDown(o.code);
  const live = [...EPISODES.values()].find((o) => lost(o) && o.since <= endedMs);
  if (live) return { origin: live.origin, code: live.code, since: live.since, ongoing: true };
  const past = PAST.findLast((p) => p.kind === "network" && lost(p) && p.back >= startedMs && p.since <= endedMs && !seen.has(pastKey(p)));
  return past ? { origin: past.origin, code: past.code, since: past.since, ongoing: false } : null;
}

/**
 * What held this process's GitHub requests between `startedMs` and `endedMs` (ms) (#1019): the outage or spent rate
 * limit under way then, or the latest one that ended in that span. {code, since, back (null while under way), quota
 * (the spent quota's name, for a rate limit)} or null.
 */
export function heldDuring(startedMs, endedMs = OUTAGE.now()) {
  // A spent quota holds a REST write only when it is the core one: a GraphQL or search quota's wait is not this write's.
  const core = (key, code) => code !== RATE_LIMIT_SPENT || ["core", SECONDARY].includes(quotaName(key));
  const live = [...EPISODES.entries()].map(([key, o]) => ({ ...o, key })).find((o) => o.since <= endedMs && core(o.key, o.code));
  // A spent quota's wait that ended is kept in RECENT (spentEpisode), a host's in PAST.
  const spent = [...RECENT.entries()].map(([key, r]) => ({ ...r, key })).findLast((r) => r.code === RATE_LIMIT_SPENT && core(r.key, r.code) && r.back >= startedMs && r.since <= endedMs);
  const past = PAST.findLast((p) => p.kind === "network" && p.back >= startedMs && p.since <= endedMs);
  const o = live ?? spent ?? past;
  return o ? { code: o.code, since: o.since, back: live ? null : o.back, quota: o.code === RATE_LIMIT_SPENT ? quotaName(o.key ?? "") : null } : null;
}

/** One ended outage, as lostDuring's `seen` holds it. */
export const pastKey = ({ origin, since }) => `${origin} ${since}`;

/** Every ended outage of this machine's network this process keeps, as pastKey names them. */
export const pastKeys = () => PAST.filter((p) => p.kind === "network").map(pastKey);

// The addresses no probe of a set-up step connects to: loopback, private, link-local, carrier-grade NAT, unspecified and
// unique-local ones (IPv4, IPv6, and IPv4 mapped into IPv6).
const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10]]) PRIVATE.addSubnet(net, bits, "ipv6");
/** Whether `address` (an IP) is one no probe connects to (PRIVATE). */
export const privateAddress = (address) => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ip = mapped || address;
  const family = isIP(ip);
  return family === 0 || PRIVATE.check(ip, family === 4 ? "ipv4" : "ipv6");
};

/**
 * The resolver codes that say the lookup could not be made for now (the resolver unreachable or timing out), never
 * that the name does not exist: getaddrinfo's EAI_AGAIN.
 */
export const TEMPORARY_DNS = new Set(["EAI_AGAIN"]);

/**
 * The most allowed hosts a set-up step's judgement looks up: enough for every built-in, operator and host-label entry
 * (all the operator's, and lookups only, never a connection), with a bound all the same.
 */
export const STEP_HOSTS_MAX = 64;

/** Whether `host` is one of GitHub's own names (github.com and its subdomains, githubusercontent.com's). */
const githubHost = (host) => host === "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com");

// The proxy settings Node reads when NODE_USE_ENV_PROXY is on, as the stage process's own environment holds them.
const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"];

/**
 * The proxy settings of Pendulum's own git (the outbox mirror's fetch and push, its scratch repositories') for `remote`
 * (its URL): exactly the ones the stage's Node fetch uses, read from the stage process's own environment, and nothing
 * else. Node's fetch (undici's EnvHttpProxyAgent) takes a proxy from it only when NODE_USE_ENV_PROXY is 1 (as local mode's
 * stages run): each name's lower-case form before its upper-case one, an https URL through the https proxy or else the
 * http one, and NO_PROXY's entries split on commas and white space, each a host (a leading `.` or `*.` dropped) that
 * covers itself and its subdomains, with `host:port` covering that port only, and `*` as the whole value covering every
 * host. Curl, which git and its proxy settings go through, reads https_proxy alone for an https URL, http_proxy only in
 * lower case, and a NO_PROXY of comma-separated plain hosts. So git gets the resolved proxies in both cases, and NO_PROXY
 * rewritten to the hosts Node's fetch keeps off the proxy on the remote's port; none of it when the fetch goes directly.
 * An https remote goes through the proxy as a CONNECT tunnel carrying TLS (curl tunnels every https URL), so the
 * mirror's GitHub credential reaches the proxy only encrypted.
 */
export function gitProxyEnv(env = process.env, remote = "") {
  if (env.NODE_USE_ENV_PROXY !== "1") return {};
  const httpProxy = env.http_proxy ?? env.HTTP_PROXY;
  const httpsProxy = (env.https_proxy ?? env.HTTPS_PROXY) || httpProxy;
  const out = {};
  if (httpsProxy) Object.assign(out, { HTTPS_PROXY: httpsProxy, https_proxy: httpsProxy });
  if (httpProxy) Object.assign(out, { HTTP_PROXY: httpProxy, http_proxy: httpProxy });
  const noProxy = env.no_proxy ?? env.NO_PROXY ?? "";
  let hosts;
  if (noProxy === "*") hosts = ["*"];
  else {
    let port = 0;
    try {
      const u = new URL(remote);
      port = Number(u.port) || { "https:": 443, "http:": 80 }[u.protocol] || 0;
    } catch {
      // A path: no network, so no port.
    }
    hosts = [];
    for (const entry of noProxy.split(/[,\s]/).filter(Boolean)) {
      const m = /^(.+):(\d+)$/.exec(entry);
      if (m && Number(m[2]) !== port) continue;
      const host = (m ? m[1] : entry).replace(/^\*?\./, "").toLowerCase();
      // Node's fetch matches a host by name alone: `*` within a list, an address range, matches none.
      if (host && host !== "*" && !host.includes("/")) hosts.push(host);
    }
  }
  if (hosts.length) Object.assign(out, { NO_PROXY: hosts.join(","), no_proxy: hosts.join(",") });
  return out;
}

/**
 * One reachability check on a fresh connection: a new agent with no kept-alive socket, so no pooled connection answers
 * for a network that is gone, and a HEAD to `origin`. It reaches the network as Pendulum's GitHub client does (Node's
 * fetch): through the proxy the stage process's own environment names (HTTPS_PROXY, HTTP_PROXY, NO_PROXY) when
 * NODE_USE_ENV_PROXY is 1, as local mode's stages run, else directly; never a setting of the checkout's. Directly, it
 * makes its own DNS lookup (OUTAGE.lookup) and, unless `privateOk`, connects to no private, loopback or link-local
 * address (privateAddress): such an origin gets null, no claim either way. Through the proxy, the proxy resolves the
 * origin, and the proxy's failure to reach it is the origin unreached: a tunnel it could not open (Node's
 * ERR_PROXY_TUNNEL, its status read as PROXY_TUNNEL_<status>, tunnelCode) or, for an http origin it forwarded (the
 * request sent as an absolute URL), its 502 (ERR_PROXY_502).
 * null on any other HTTP answer, else why not (a connect-level code, or "no answer"). The general check (OUTAGE.check)
 * is `privateOk`: its origin is the operator's own (GITHUB_API_URL; a GitHub Enterprise Server on a private network).
 */
export const freshProbe = (origin, env = process.env, { privateOk = false } = {}) => headCheck(origin, env, { privateOk }).then((r) => r.code);

/** freshProbe's check: {code, tunnel}, `tunnel` the proxy's refusal of the tunnel (tunnelCode) or null. */
function headCheck(origin, env, { privateOk }) {
  const u = new URL(origin);
  // An address given as such is never looked up: judged as written.
  const literal = u.hostname.replace(/^\[|\]$/g, "");
  if (!privateOk && isIP(literal) && privateAddress(literal)) return Promise.resolve({ code: null, tunnel: null });
  const mod = u.protocol === "https:" ? https : http;
  const proxyEnv = env.NODE_USE_ENV_PROXY === "1" ? Object.fromEntries(PROXY_VARS.filter((k) => env[k]).map((k) => [k, env[k]])) : null;
  const agent = new mod.Agent({ keepAlive: false, ...(proxyEnv ? { proxyEnv } : {}) });
  return new Promise((resolve) => {
    let refused = false;
    const lookup = (host, opts, cb) =>
      OUTAGE.lookup(host, opts, (err, address, family) => {
        if (err) return cb(err);
        const list = Array.isArray(address) ? address : [{ address, family }];
        if (!privateOk && list.some((a) => privateAddress(a.address))) {
          refused = true;
          return cb(Object.assign(new Error(`${host} resolves to a private address`), { code: "PRIVATE_ADDRESS" }));
        }
        cb(null, address, family);
      });
    const req = mod.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, path: "/", method: "HEAD", agent, lookup, headers: { "user-agent": "clockgrove-pendulum" } }, (res) => {
      res.resume();
      resolve({ code: proxyEnv && /^https?:\/\//.test(req.path) && res.statusCode === 502 ? PROXY_502 : null, tunnel: null });
    });
    req.setTimeout(OUTAGE.probeTimeoutMs, () => req.destroy(Object.assign(new Error("no answer"), { code: "" })));
    req.on("error", (e) => {
      if (refused) return resolve({ code: null, tunnel: null });
      const tunnel = tunnelCode(e);
      resolve({ code: tunnel ?? (causeCode(e) || "no answer"), tunnel });
    });
    req.on("close", () => agent.destroy());
    req.end();
  });
}

/**
 * The first of `hosts` whose lookup fails with a temporary resolver code, as {host, code}, or null. Lookups only, never
 * a connection; at most STEP_HOSTS_MAX, the hosts that are not GitHub's own first (a resolver can keep GitHub's names
 * while it fails the rest: the registry's, the operator's).
 */
export async function resolverDown(hosts) {
  const unique = [...new Set(hosts)];
  const list = [...unique.filter((h) => !githubHost(h)), ...unique.filter(githubHost)].slice(0, STEP_HOSTS_MAX);
  const codes = await Promise.all(list.map((h) => new Promise((done) => OUTAGE.lookup(h, {}, (err) => done(err ? causeCode(err) : "")))));
  const i = codes.findIndex((c) => TEMPORARY_DNS.has(c));
  return i < 0 ? null : { host: list[i], code: codes[i] };
}

/**
 * This machine's network, as a set-up step's wait reads it: the general check (OUTAGE.check, a fresh connection to
 * `general`, GitHub's origin) failing, else one of `hosts` (the stage's own allowed hosts, never one a step named) failing
 * its lookup with a temporary resolver code. null when both answer, else the code.
 */
export const machineDown = async (general, hosts) => (await OUTAGE.check(general)) ?? (await resolverDown(hosts))?.code ?? null;

/** The key a set-up step's wait for this machine's network goes under (networkBack `key`), apart from GitHub's calls'. */
export const machineKey = (general) => `${general} machine`;

/**
 * Whether a set-up step that needs the network (the repository's install or setup), run from `startedMs` to `endedMs`
 * and failed, met this machine's network down: {origin, code, since, ongoing}, or null (the network was up). Down is an
 * outage this process recorded meanwhile, on any host, that is not in `seen` (lostDuring; pastKey: one a run since has
 * answered), or the general check failing now (`general`, GitHub's origin, on a fresh connection), or one of `hosts`
 * (the stage's own allowed hosts) failing its lookup with a temporary resolver code. Nothing the step printed and
 * nothing its checkout configures is ever probed.
 */
export async function stepCutOff(hosts, { startedMs, endedMs = OUTAGE.now(), seen = new Set(), general = githubOrigin() }) {
  const met = lostDuring(startedMs, endedMs, seen);
  if (met) return met;
  const code = await machineDown(general, hosts);
  return code === null ? null : { origin: general, code, since: OUTAGE.now(), ongoing: true };
}

/**
 * The outage a NetworkDown (or a bare connect-level error) names, for an exit: {origin, host, code, since} (ms), plus
 * `resetAt` (ms) and `quota` (quotaResource's name) for GitHub's spent rate limit, and `answered` for a failure its host
 * answered a probe after (github.mjs withRetry, outbox.mjs netFailed).
 */
export function outageOf(e, now = OUTAGE.now()) {
  // An error that names no outage (a bare connect failure): the one this process last gave up on, if any.
  const known = e?.origin && Number.isFinite(e?.since) ? e : (e?.origin && GIVEN_UP.get(e.origin)) || [...GIVEN_UP.values()].at(-1) || e;
  const origin = known?.origin ?? null;
  return { origin, host: origin ? hostOf(origin) : "the network", code: known?.code || causeCode(e) || "no answer", since: Number.isFinite(known?.since) ? known.since : now, ...(typeof known?.endpoint === "string" ? { endpoint: known.endpoint } : {}), ...(known?.answered === true ? { answered: true } : {}), ...(Number.isFinite(known?.resetAt) ? { resetAt: known.resetAt, quota: quotaName(known.key) } : {}) };
}

/** A paused or Blocked stage's reason for an outage (outageOf's fields, `since` and `resetAt` in ms). */
export const outageReason = ({ host, code, since, resetAt, quota = "core", endpoint = null }, now = OUTAGE.now()) =>
  Number.isFinite(resetAt) ? `${limitText(quota, host, whenText(resetAt))} (met at ${whenText(since)})` : `${lostText(host, code, endpoint)} from ${whenText(since)}, ${minutesText(Math.max(0, now - since))} so far`;
