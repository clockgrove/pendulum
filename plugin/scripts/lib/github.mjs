// GitHub REST and GraphQL through `gh api`, with the token the caller sets in GH_TOKEN.
// Every write the plan routes through the App (push, PR, review request, card move,
// merge) goes through here with the App token in env; the job token is never passed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { actorUser, reviewStands, sameRepo, ACTIONS_APP, ACTIONS_APP_ID, CLOCK_SKEW_MS, STEP_BASELINE_RUNS, answerableReviewer, evaluateChecks, judgedReply, latestRuns, unverifiedMember, latestByName, filesDiff, issueRepo, fitToFiles, isPlaceholder, isSelf, ownRecord, marker, parseWake, pooled, reviewBody, reviewComment, selfLogin, settledRun, setMaintainers, setSelf, setWriters, withStageSections, spendOf, decisionSpendOf, trustedAuthor, unpatchedFiles, writersRepo, AUTHOR_READS_MAX, VERIFIED_TTL_MS, setReadFailed, setVerified, takeAuthorRead, unverifiedAuthors, writersListed, queueGate } from "./logic.mjs";
import { addBilling } from "./usage.mjs";
import { parseYaml } from "./yaml.mjs";
import { log, redactSecrets } from "./inputs.mjs";
import { exec } from "./proc.mjs";
import { issueTypesOf, labelNames } from "./issue-meta.mjs";
import { countResponse, hosted } from "./hosted-calls.mjs";
import { noteAnswer, noteFailed, notePage, noteWait } from "./tick-reads.mjs";
import { drive } from "./steps.mjs";
import { READS_AT_ONCE, askOnce, waitOut } from "./moment.mjs";
import { LIMIT_WAIT_MS, WRITE_GAP_MS, accountOf, contentHold, createsContent, nextHold, noteAccount } from "./content-hold.mjs";
import { whenText } from "./clock.mjs";
import { OUTAGE, RATE_LIMIT_SPENT, causeCode, clearSpent, downFor, fetchFailureCode, networkBack, noteLimit, noteSpent, outageOn, quotaKey, quotaNow, quotaResource, resetCode, limitBound, limitText, secondaryKey, spentCandidate, spentOn, spentResetOf, spentUntil, stoppedWaiting, unreachableCode, waitingOutages } from "./network.mjs";

// Only a local loop with an App key and its stages set this (app-reads.mjs).
let reader = null;
export const setAppReader = (app) => {
  reader = app;
};

/** Run gh and throw on non-zero exit, with stderr on the error. */
async function run(cmd, args, opts = {}) {
  const r = await exec(cmd, args, opts);
  if (r.code !== 0) {
    const e = new Error(`${cmd} exited ${r.code ?? r.signal}`);
    e.stderr = String(r.stderr);
    throw e;
  }
  return r;
}

export class GitHubError extends Error {
  constructor(message, status, body, { rateLimited = false, limitDoc = false, retryAfter = false, transport = false } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    // A 403 or 429 (or a GraphQL RATE_LIMITED error) that is GitHub throttling, not a refusal of the request itself.
    this.rateLimited = rateLimited;
    // Its body's documentation_url cites GitHub's rate-limit page (RATE_LIMIT_DOC): GitHub's own word that it is one.
    this.limitDoc = limitDoc;
    // It carries a Retry-After: GitHub's own ask for a wait, which its secondary limits send whatever page they cite.
    this.retryAfter = retryAfter;
    // No answer at all (the network, DNS, a timeout): status 0, and nothing GitHub said.
    this.transport = transport;
  }
}

/**
 * Whether GitHub refused the token the read was made with (a 403 that is no rate limit): no passing failure (#1492). Not
 * where the App makes this read and only gave no answer now (rest's `appAway`): the App's next answer decides it.
 */
export const permissionRefused = (e) => e?.status === 403 && !e.rateLimited && !e.appAway;
/** The same of a GraphQL query (graphqlError, status 0): one of its errors is of GitHub's type FORBIDDEN. */
export const graphqlRefused = (e) => e?.status === 0 && Array.isArray(e.body?.errors) && e.body.errors.some((x) => x?.type === "FORBIDDEN");
/**
 * Whether GitHub refused a read because the token lacks `permission` (`checks`, `statuses`, `actions`): such a refusal
 * whose x-accepted-github-permissions header (answerError's `accepts`) names reading it.
 */
export const lacksPermission = (e, permission) => permissionRefused(e) && !!e.accepts?.includes(`${permission}=read`);

/**
 * Whether an error is GitHub or the network failing for now: no answer at all (`transport`, here and in the token
 * mint), a 5xx, a 429 or a rate limit (REST or GraphQL RATE_LIMITED). Anything else is permanent: a refusal (4xx), any
 * other GraphQL error, a git failure, Pendulum's own errors.
 */
export const transientError = (e) => !!e && (e.transport === true || e.rateLimited === true || (Number.isInteger(e.status) && (e.status >= 500 || e.status === 429)));

/**
 * `token` is a string or a getter (the TokenKeeper's, which re-mints during long jobs). Without one, a person's own
 * command on their machine (doctor, setup) reads GitHub as their gh login; inside Actions there is no such fallback.
 * Anything else (a stage's request options, `{token, notice}`, passed as the token itself) is refused before any request:
 * GitHub would read it as a bad credential (#405).
 */
let LOGIN = undefined;
/** The gh login's token (`gh auth token`), else null: no gh, no login, or no answer in 20 s. Never printed or logged. */
export function ghLoginToken({ env = process.env } = {}) {
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000, env }).trim() || null;
  } catch {
    return null;
  }
}
const tokenOf = (token) => {
  const t = typeof token === "function" ? token() : token;
  if (t && typeof t !== "string") throw new TypeError(`a GitHub call's token must be a string or a function giving one, not ${Array.isArray(t) ? "an array" : typeof t}`);
  if (t) return t;
  if (process.env.GITHUB_ACTIONS) return null;
  if (LOGIN === undefined) LOGIN = ghLoginToken();
  return LOGIN;
};
const API = () => (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
const graphqlUrl = () => process.env.GITHUB_GRAPHQL_URL || `${API()}/graphql`;

/** gh's env for the few calls still made through gh (artifact downloads): the token for that one child, no job token. */
function env(token) {
  const e = { ...process.env };
  const t = tokenOf(token);
  if (t) e.GH_TOKEN = t;
  delete e.GITHUB_TOKEN;
  delete e.GH_CONFIG_DIR;
  return e;
}

/** What a GitHub read asks for unless it says another. */
export const JSON_ACCEPT = "application/vnd.github+json";

async function call(url, { method = "GET", write = method !== "GET", ...sent }) {
  // A moment's answers end with each write, sent and answered (moment.mjs).
  return write ? waitOut(() => send(url, { method, write, ...sent })) : send(url, { method, write, ...sent });
}

async function send(url, { method, write, body, token, accept = JSON_ACCEPT, maxBytes = 0, etag = null, signal = null }) {
  const t = tokenOf(token);
  const r = await fetch(url, {
    method,
    headers: {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "clockgrove-pendulum",
      ...(t ? { Authorization: `Bearer ${t}` } : {}),
      ...(etag ? { "If-None-Match": etag } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    // Every request body: no held secret (a worker secret's value, inputs.mjs holdSecrets) is ever posted.
    body: requestBody(body),
    ...(signal ? { signal } : {}),
  });
  countCall(url, method, r, t, write);
  noteAnswer({ url, method, accept, cut: !!maxBytes, sent: etag, status: r.status, headers: r.headers, token: t, spare: appToken(t) });
  if (!maxBytes || !r.ok || !r.body) return { r, text: await r.text() };
  return { r, ...(await tailOf(r.body, maxBytes)) };
}

/**
 * The OAuth scopes of `opts.token` (a gh login's or a classic token's), from GitHub's X-OAuth-Scopes header on
 * GET rate_limit, which its rate limit does not count; null when GitHub sends none (a fine-grained or App token, whose
 * rights are no scopes) or the read fails.
 */
export async function tokenScopes(opts) {
  try {
    const { r } = await call(`${API()}/rate_limit`, { token: opts?.token });
    const h = r.ok ? r.headers.get("x-oauth-scopes") : null;
    return h === null ? null : h.split(",").map((s) => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------- call counts

/**
 * This process's GitHub requests (#715), counted where every one is sent (`call`): by purpose (callPurpose), `n` the
 * answers GitHub's rate limit counts and `free` the 304s (a conditional read of an unchanged page, which it does not),
 * and the last x-ratelimit-remaining seen for each quota (core, graphql, ...) of each token, as `core@<tag>` (tokenTag),
 * with the counted answers on each (`limits`).
 * takeCalls reads them and starts again.
 */
const CALLS = { by: new Map(), writes: new Map(), left: new Map(), all: new Map(), low: new Map(), limits: new Map(), since: Date.now(), started: Date.now() };
/** Path segments a name follows (`*`): one segment (a login, a file), or the rest of the path (a ref or branch, which may hold `/`). Branch names and logins never reach the log. */
const NAME_NEXT = new Set(["collaborators", "workflows", "variables", "environments", "secrets", "tags", "users", "orgs"]);
const NAME_REST = new Set(["ref", "refs", "matching-refs", "labels", "contents", "branches", "compare"]);

/** A request's purpose from its path: the repository's part, numbers as `#`, commit SHAs as `@`, names as `*`; `graphql`. A write is prefixed with its method. */
export function callPurpose(url, method = "GET") {
  let path = String(url);
  try {
    path = new URL(path).pathname;
  } catch {
    // a bare path
  }
  if (/\/graphql$/.test(path)) return "graphql";
  const segs = path.replace(/^\/(api\/v3\/)?/, "").split("/").filter(Boolean);
  const own = segs[0] === "repos" ? segs.slice(3) : segs;
  const out = [];
  for (let i = 0; i < own.length; i += 1) {
    const s = own[i];
    // A commit named by a ref (a branch, a tag), not a SHA: a name.
    out.push(/^\d+$/.test(s) ? "#" : /^[0-9a-f]{40,64}$/i.test(s) ? "@" : own[i - 1] === "commits" ? "*" : s);
    if (NAME_REST.has(s) && i + 1 < own.length) {
      out.push("*");
      break;
    }
    if (NAME_NEXT.has(s) && i + 1 < own.length) {
      out.push("*");
      i += 1;
    }
  }
  const what = out.join("/") || (segs[0] === "repos" ? "repo" : "?");
  return String(method).toUpperCase() === "GET" ? what : `${String(method).toUpperCase()} ${what}`;
}

/** The installation shares its limits, but only tokens with the same permissions share cached pages. */
const appToken = (t) => !!reader && (reader.mine(t) || reader.writers.has(t));
const APP_TAG = "app";
/** A token's tag in the quota figures: the first 6 hex of its SHA-256, never the token; APP_TAG for the App's reader tokens; `none` without one. */
const tokenTag = (t) => (!t ? "none" : reader?.mine(t) ? APP_TAG : createHash("sha256").update(String(t)).digest("hex").slice(0, 6));

/**
 * One answer added to the counts `{by, left}` (CALLS): under its purpose `key`, a 304 as `free` and any other as `n`;
 * GitHub's x-ratelimit-remaining from its `headers`, when given, as the quota left of its resource for `token` (tokenTag).
 */
export function noteCall({ by, left, all = null, low = null, limits = null, writes = null }, key, status, headers, token, write = false) {
  for (const counts of all ? [by, all] : [by]) {
    const c = counts.get(key) ?? { n: 0, free: 0 };
    countResponse(c, status);
    counts.set(key, c);
  }
  // Per token: the App's quota is not the account's.
  const resource = headers?.get?.("x-ratelimit-resource") || (key === "graphql" ? "graphql" : "core");
  const tag = appToken(token) ? APP_TAG : tokenTag(token);
  const quota = `${resource}@${tag}`;
  if (write) {
    const who = reader && token === reader.login() ? "login" : tag;
    writes?.set(who, (writes.get(who) ?? 0) + 1);
  }
  const reset = tag === APP_TAG && status < 400 && spentResetOf(headers, null, reader.now());
  if (reset) reader.held.set(resource, reset);
  if (status !== 304) limits?.set(quota, (limits.get(quota) ?? 0) + 1);
  const remaining = Number.parseInt(headers?.get?.("x-ratelimit-remaining") ?? "", 10);
  if (!Number.isFinite(remaining)) return;
  left.set(quota, remaining);
  // The process's lowest, which a run at scale is gated on (#896): the last one seen may be just after a reset.
  if (low) low.set(quota, Math.min(low.get(quota) ?? remaining, remaining));
}

export function countCall(url, method, r, token, write) {
  const purpose = callPurpose(url, method);
  noteCall(CALLS, purpose, r.status, r.headers, token, write);
  if (hosted && (r.url.startsWith(API() + "/") || r.url === graphqlUrl())) hosted.response(purpose, method, r.status, r.headers, token);
}

/** Calls by purpose and limit, and writes by identity, since the last take. The quota left stays known. */
export function takeCalls(now = Date.now()) {
  const taken = { by: new Map(CALLS.by), writes: new Map(CALLS.writes), left: new Map(CALLS.left), limits: new Map(CALLS.limits), since: CALLS.since };
  CALLS.by.clear();
  CALLS.writes.clear();
  CALLS.limits.clear();
  CALLS.since = now;
  return taken;
}

/**
 * This process's GitHub calls since it started (#896), for its record (session.mjs writeResult's `githubCalls`):
 * `{counted, free, byPurpose: {purpose: counted}, lowestLeft: {"resource@token": n}, ms}`, `free` the 304s GitHub's limit
 * does not count, `lowestLeft` the lowest x-ratelimit-remaining seen per quota and `ms` the process's age. A stage is its own process on every
 * route (local mode runs worker.mjs and review.mjs as children), so these are the stage's.
 */
export function processCalls() {
  const all = [...CALLS.all];
  return {
    counted: all.reduce((s, [, c]) => s + c.n, 0),
    free: all.reduce((s, [, c]) => s + c.free, 0),
    byPurpose: Object.fromEntries(all.sort((a, b) => b[1].n - a[1].n).map(([k, c]) => [k, c.n])),
    lowestLeft: Object.fromEntries(CALLS.low),
    // The span they were made in: the process's life so far (#1021), which a bar per ten minutes divides by.
    ms: Date.now() - CALLS.started,
  };
}

// Every process logs its GitHub calls once as it ends (#896): the dispatcher's tick, a launch, a stage on any route.
// A long-running loop logs them each hour too (logCallsHourly); this line is its last hour's. On stderr, so a command
// that prints JSON on stdout (`pendulum report --json`) stays parseable; the line holds no secret (tokens are tags).
process.once("exit", () => {
  if (CALLS.all.size) process.stderr.write(`[pendulum] ${callsLine(takeCalls())}\n`);
});

/**
 * takeCalls' count as one log line: the counted and free (304) totals, each purpose's, most first, the counted ones on
 * each limit when the App's is one of them (app-reads.mjs), and the quota left.
 */
export function callsLine({ by, left, limits = new Map(), writes = new Map(), since }, now = Date.now()) {
  const all = [...by].sort((a, b) => b[1].n - a[1].n || b[1].free - a[1].free);
  const counted = all.reduce((s, [, c]) => s + c.n, 0);
  const free = all.reduce((s, [, c]) => s + c.free, 0);
  const shown = all.slice(0, CALLS_SHOWN).map(([k, c]) => `${k} ${c.n}${c.free ? ` (+${c.free} 304)` : ""}`);
  const more = all.length > CALLS_SHOWN ? `, ${all.length - CALLS_SHOWN} more purpose(s) ${all.slice(CALLS_SHOWN).reduce((s, [, c]) => s + c.n, 0)}` : "";
  const quota = [...left].map(([q, n]) => `${q} ${n}`).join(", ");
  const onApp = [...limits.keys()].some((q) => q.endsWith(`@${APP_TAG}`));
  const each = onApp ? `; on each limit: ${[...limits].sort((a, b) => b[1] - a[1]).map(([q, n]) => `${q} ${n}`).join(", ")}` : "";
  const written = writes.size && (onApp || reader?.notice) ? `; writes: ${[...writes].map(([tag, n]) => `${tag} ${n}`).join(", ")}` : "";
  // GraphQL's points are a budget of their own: the core count is the rest (#1020).
  const graphqlCalls = all.find(([k]) => k === "graphql")?.[1].n ?? 0;
  return `GitHub calls in the last ${Math.round((now - since) / 60_000)} min: ${counted} counted (${counted - graphqlCalls} core, ${graphqlCalls} GraphQL), ${free} answered 304 (not counted)${all.length ? `: ${shown.join(", ")}${more}` : ""}${each}${written}; quota left: ${quota || "not seen"}`;
}
const CALLS_SHOWN = 12;

/** How often a long-running loop (serve, `pendulum wait`) logs its calls: callsLine, once an hour. */
export const CALLS_LOG_MS = 60 * 60_000;
let callsTimer = null;
/** Log this process's calls (callsLine) every `everyMs`, the first line counting from the process's start; once per process, never keeping it alive. */
export function logCallsHourly(everyMs = CALLS_LOG_MS) {
  if (callsTimer) return;
  callsTimer = setInterval(() => log(callsLine(takeCalls())), everyMs);
  callsTimer.unref?.();
}

/** A request's JSON body with every held secret redacted (inputs.mjs redactSecrets); undefined without one. */
export const requestBody = (body) => (body !== undefined ? JSON.stringify(redactSecrets(body)) : undefined);

/**
 * A response body's last `maxBytes` bytes, read as a stream so no more than about twice that is ever held: {text, cut},
 * `cut` the bytes of its head left out (0 for the whole body), also said on the text's first line.
 */
async function tailOf(stream, maxBytes) {
  let chunks = [];
  let held = 0;
  let total = 0;
  for await (const c of stream) {
    chunks.push(c);
    held += c.length;
    total += c.length;
    if (held > 2 * maxBytes) {
      const all = Buffer.concat(chunks);
      chunks = [all.subarray(all.length - maxBytes)];
      held = maxBytes;
    }
  }
  const all = Buffer.concat(chunks);
  const kept = all.length > maxBytes ? all.subarray(all.length - maxBytes) : all;
  const text = kept.toString("utf8");
  const cut = total - kept.length;
  return { text: cut ? `(the first ${cut} bytes of this log are cut; the rest is its end)\n${text.replace(/^[^\n]*\n/, "")}` : text, cut };
}

// ------------------------------------------------------------------ retries

/**
 * The bound on one call's retries: at most `tries` requests and `maxWaitMs` of added waiting in all, and never a wait
 * that ends past the caller's `deadlineAt`. Ninety seconds covers GitHub's own asks (a secondary rate limit's
 * Retry-After is usually a minute) and a blip of 5xx answers or dropped connections, and stays far inside the 15 minutes
 * a stage keeps after its deadline for its exit (session.mjs deadline). A wait beyond what is left is not taken: the
 * error goes to the caller at once, as without retries. `gatewayMs`: the least wait before a create's check for itself
 * (createAgain) after a 5xx or a cut connection, an answer GitHub may have sent while still making it, or before its
 * lists show it (#1338). `sleep`, `now` and `random`
 * (jitter); tests replace them.
 */
export const RETRY = { tries: 4, maxWaitMs: 90_000, baseMs: 2_000, gatewayMs: 10_000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now(), random: Math.random };


/**
 * Whether a REST call means the same when sent twice: a read; a PUT, PATCH or DELETE, which sets a state (except a
 * merge and an update-branch, which are actions); a POST of labels to an issue or PR, which adds them to the ones it
 * has. Any other POST creates something (a comment, a review, a PR, a dispatch, a rerun) and is not.
 */
export const repeatable = (method, path) => {
  const m = String(method).toUpperCase();
  const route = String(path).split("?")[0];
  if (m === "GET" || m === "HEAD") return true;
  if (m === "PUT" || m === "PATCH" || m === "DELETE") return !/\/(merge|update-branch)$/.test(route);
  return m === "POST" && /\/issues\/\d+\/labels$/.test(route);
};

/** Whether a failed request provably did nothing: it never left this machine, or GitHub's rate limit (403, 429) turned it away. */
export const notDone = (e) => e?.unsent === true || (e?.rateLimited === true && (e.status === 403 || e.status === 429));

/**
 * GitHub's page on its REST rate limits (Rate limits for the REST API), which a rate-limited answer's error body cites
 * in its `documentation_url`: a structured field of the answer, compared as the last segment of a parsed URL's path.
 * The docs version, language and folder before it vary (GitHub's API sends
 * `/free-pro-team@latest/rest/overview/rate-limits-for-the-rest-api`, the docs site names it under
 * `/rest/using-the-rest-api/`). Any section of the page counts (a secondary limit's is `#about-secondary-rate-limits`
 * today), so a renamed heading changes nothing.
 */
export const RATE_LIMIT_DOC = "rate-limits-for-the-rest-api";

/** Whether an error body's `documentation_url` cites GitHub's REST rate-limit page (RATE_LIMIT_DOC). */
const rateLimitDoc = (docUrl) => {
  if (typeof docUrl !== "string" || !docUrl) return false;
  try {
    return new URL(docUrl).pathname.split("/").filter(Boolean).at(-1) === RATE_LIMIT_DOC;
  } catch {
    return false;
  }
};

/**
 * Whether an answer is GitHub's rate limit: a 429, or a 403 with its signals: a spent quota (x-ratelimit-remaining 0),
 * a wait asked (Retry-After), or its body's `documentation_url` citing the rate-limit page (`docUrl`). GitHub sends a
 * secondary limit's 403 with neither header at times and then documents a wait of at least a minute, which withRetry
 * takes for a rate limit that names none. The message is never read. Any other status with those signals (a 5xx that
 * asks for a wait, a 422 on the last quota point) is no rate limit: GitHub may have done the request.
 */
export const rateLimitOf = (status, headers, docUrl = null) => status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after") || rateLimitDoc(docUrl)));

/**
 * Mark a rate-limited GitHubError `err`, GitHub's answer to a request to `url` with `token`, as quota `quota`'s primary
 * limit spent, when it is (spentMark: GitHub's count of the quota, read with the same token from GET /rate_limit,
 * decides, unless the refusal cites the rate-limit page): code RATE_LIMIT_SPENT and `resetAt` (ms), so any caller can tell, and the process's record
 * of it (noteSpent). The count read is of the quota the answer names (its x-ratelimit-resource; else quotaResource of
 * the path) and ends with the caller's `signal`. GET /rate_limit is not counted against the primary rate limit but can
 * count toward the secondary one, so it is not read again while this process holds the quota spent until this answer's
 * reset or later (the same spent window): the answer's own reset stands, the latest answer's as always.
 */
async function markSpent(err, quota, url, token, headers, signal = null) {
  const now = RETRY.now();
  const held = spentUntil(quota);
  let mark = spentMark(err, headers, { held, url, now });
  if (mark?.read) {
    const count = await call(`${API()}/rate_limit`, { token, signal }).then(({ r, text }) => (r.ok ? quotaNow(JSON.parse(text), mark.read, r.headers.get("date")) : null)).catch(() => null);
    // The count's reset goes through the count's own Date, so this machine's time is read once that answer is here.
    mark = spentMark(err, headers, { held, url, now: count ? RETRY.now() : now, count });
  }
  if (!mark) return;
  Object.assign(err, mark);
  noteSpent(quota, mark.resetAt);
}

/**
 * markSpent's decision for a GitHubError `err`, GitHub's answer to `url` with `headers`, `held` the process's record of
 * its quota (spentUntil) and `now` this machine's time: null when it is no primary limit spent; {code RATE_LIMIT_SPENT,
 * resetAt} when it is; or {read}, the quota whose count (GET /rate_limit) decides, when `count` (quotaNow, null for a
 * read that failed) is not given yet. The record held at or after the answer's own reset is the same spent window: the
 * answer's reset stands with no read.
 *
 * A refusal whose body cites GitHub's rate-limit page (`err.limitDoc`) is spent until its own reset, still ahead, even
 * when the count has points left: GitHub documents x-ratelimit-remaining 0 on a rate-limited answer as "no request until
 * x-ratelimit-reset", and the count read with the same token can disagree with the limit that refused it (seen
 * live: "API rate limit exceeded for user ID …" on every core call for minutes while GET /rate_limit
 * counted thousands left; retried as a secondary limit, the review stage ended as a Block that could not be written). A
 * refusal for another reason (no access, SAML) on the last quota point cites another page, and the count decides it.
 */
export function spentMark(err, headers, { held = null, url, now, count = undefined }) {
  if (!err?.rateLimited || !spentCandidate(headers)) return null;
  const stated = spentResetOf(headers, null, now);
  let resetAt = held !== null && stated !== null && held >= stated ? stated : null;
  if (resetAt === null) {
    if (count === undefined) return { read: headers.get("x-ratelimit-resource") || quotaResource(url) };
    resetAt = spentResetOf(headers, count, now) ?? (err.limitDoc && stated > now ? stated : null);
  }
  return resetAt === null ? null : { code: RATE_LIMIT_SPENT, resetAt };
}

/** The wait GitHub asks for, in ms, or null: Retry-After (seconds or an HTTP date), else a spent quota's x-ratelimit-reset. */
export function askedWaitMs(headers, now = Date.now()) {
  const after = headers?.get?.("retry-after");
  if (after) {
    const secs = Number(after);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(after);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  if (headers?.get?.("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - now);
  }
  return null;
}

/**
 * A wait spread by up to 30% so many callers that failed together do not retry together: either way for a backoff of
 * Pendulum's own, only longer for a wait GitHub asked for (never below its value). `RETRY.random` is the source.
 */
const jitter = (ms, asked) => Math.round(ms * (asked ? 1 + 0.3 * RETRY.random() : 0.7 + 0.6 * RETRY.random()));

/** network.mjs networkBack, and RETRY's sleep, as waits (moment.mjs waitOut): what was read before one is read again after it. */
const hostBack = (...args) => waitOut(() => networkBack(...args));
const pauseFor = (ms) => waitOut(() => RETRY.sleep(ms));

/** What withRetry returns a caller's found create under, so it is never read as an answer. */
const LANDED = Symbol("landed");

/**
 * Run `attempt(n, reached)` (one request) until it answers, its failure is not transient (transientError), the bound (RETRY,
 * `deadlineAt`) is spent, or `again(e)` (asked after the wait) says no. `again` returns true to send again, false to
 * throw `e`, or {value} to end with that value (under LANDED). The wait is GitHub's ask (`e.waitMs`), a minute for a
 * rate limit that names none, else 2, 4, 8 s. Each retry is logged once, with its cause and try number; never a token.
 * `reached`: whether an earlier try of this call may have reached GitHub (it failed with anything but notDone), whatever
 * `n` says: a wait for the network is no try, but a request it follows may have taken effect (goneOnRetry).
 *
 * In a process that waits outages out (network.mjs waitOutages), a request that never left this machine (`unsent` with
 * no answer) is no try: it waits for `origin` to answer again (networkBack, one probe loop and one log line for all its
 * callers) and goes again then, a create included, since it did nothing. A request is not sent at all while an outage on
 * `origin` is under way; it waits for it first. Past the process's limit or `deadlineAt` the wait throws NetworkDown.
 * Once the process has stopped waiting (stopWaiting: a stage ending on the outage), such a request fails at once.
 * A request whose connection was cut mid-way (network.mjs resetCode) may have reached GitHub: there, while a probe of
 * `origin` gets no answer, it waits for the host the same way, and that is no try either; it then goes again only as
 * `again` says, since a create may have landed (#1338). With the host answering it is a try like any other, and its
 * error says so (`answered`).
 *
 * GitHub's primary rate limit spent (`e.code` RATE_LIMIT_SPENT) is, in such a process, an outage of its quota (`quota`,
 * network.mjs quotaKey: the host, GraphQL, search or REST's core, and the token) until its reset: no try either, whatever
 * `noRateWait` says. The request waits for the reset (networkBack with `resetAt`, one sleep for all callers, and no
 * request goes against that quota meanwhile) and goes again then, a create included, since the refusal did nothing. A
 * reset past the process's limit or `deadlineAt` throws NetworkDown at once (with `resetAt`), and once the quota is given
 * up no request goes against it until the reset. Any other process keeps the bound: the error, with its code and
 * `resetAt`, goes to the caller when the reset is beyond it. An answer clears the quota's record (clearSpent).
 *
 * A 5xx or a cut connection that is still the answer once the bound is spent (or a create's check for it fails, or a
 * create nothing can look for is not sent again) is thrown as an outage of `origin` from the call's first such failure
 * (outlasted), so the stage ends on it as on a lost network, never a crash; GitHub's own rate limit (githubLimit) the
 * same, as its quota's outage until the wait it asked for.
 *
 * GitHub's secondary limits (#1585): a create one refuses (`gate`, contentGate) waits with every other create of the
 * account and goes again, no try either; any other core request a stage meets one on (limitBound) waits it out in place
 * (nextHold) rather than end the stage, unless `patient` is false (a lease's renewal, whose time would go stale). Every
 * other process keeps the bound.
 *
 * `signal` (the caller's AbortSignal) ends the call: its wait for the network or a reset throws the signal's reason, and a
 * request it ended is thrown as it failed, with no retry.
 */
export async function withRetry(what, attempt, again, { deadlineAt = Infinity, noRateWait = false, origin = null, quota = null, signal = null, gate = null, patient = true } = {}) {
  // The bound starts again after a wait for the network: the time the host was unreachable is no retry's.
  const bound = () => Math.min(RETRY.now() + RETRY.maxWaitMs, Number.isFinite(deadlineAt) ? deadlineAt : Infinity);
  let end = bound();
  // When this call first met a 5xx, GitHub's rate limit or a cut connection (outlasted).
  let failingSince = null;
  // Whether a try has gone out that may have taken effect (`reached`).
  let reached = false;
  // The secondary limit this call met on a core request (nextHold).
  let limited = null;
  const tryOnce = async (n) => {
    if (origin && waitingOutages() && outageOn(origin)) {
      await hostBack(origin, outageOn(origin).code, { deadlineAt, signal });
      end = bound();
    }
    if (quota && waitingOutages() && outageOn(quota)) {
      await hostBack(origin, RATE_LIMIT_SPENT, { deadlineAt, resetAt: outageOn(quota).resetAt, key: quota, signal });
      end = bound();
    }
    // A quota given up on whose reset is still ahead: not sent, as the limit this process gave up on.
    const spent = quota ? spentOn(quota) : null;
    if (spent) throw spent;
    const waited = gate && (await gate.enter({ deadlineAt, signal, end }));
    let sentAt;
    try {
      if (waited && limitBound() !== null) end = bound();
      sentAt = OUTAGE.now();
      if (gate) signal?.throwIfAborted();
      const answer = await attempt(n, reached);
      // An answer from elsewhere (an edit through GraphQL, #1019) leaves the quota spent.
      if (quota && answer?.spentStill !== true) clearSpent(quota);
      gate?.landed();
      return { answer };
    } catch (e) {
      return { e, sentAt, held: gate?.failed(e, sentAt) };
    }
  };
  try {
    for (let n = 1; ; n += 1) {
      const result = await tryOnce(n);
      if ("answer" in result) return result.answer;
      const { e, held, sentAt } = result;
      if (!notDone(e)) reached = true;
      // Ended by its caller: no wait and no retry follows.
      if (signal?.aborted) throw e;
      if (quota && e?.code === RATE_LIMIT_SPENT && Number.isFinite(e.resetAt) && (waitingOutages() || stoppedWaiting())) {
        await hostBack(origin, RATE_LIMIT_SPENT, { deadlineAt, resetAt: e.resetAt, key: quota, signal });
        end = bound();
        n -= 1;
        continue;
      }
      if (origin && e?.transport === true && e.unsent === true && e.status === 0) {
        // Stopped waiting: at once, as the outage this process gave up on (its host and first loss), when it was this host's.
        if (stoppedWaiting()) throw downFor(origin) ?? e;
        if (waitingOutages()) {
          await hostBack(origin, e.code, { deadlineAt, signal });
          end = bound();
          n -= 1;
          continue;
        }
      }
      if (held) {
        n -= 1;
        continue;
      }
      const patience = patient && !noRateWait && !gate && quotaResourceOf(quota) === "core" && githubLimit(e) ? limitBound(limited?.since) : null;
      if (patience !== null) {
        metLimit(e, quota);
        const now = OUTAGE.now();
        limited = { since: limited?.since ?? now, ...nextHold(limited, { askedMs: e.waitMs, sentAt, now }) };
        await hostBack(origin, RATE_LIMIT_SPENT, { deadlineAt, resetAt: limited.until, key: secondaryKey(quota), signal, limit: patience });
        end = bound();
        n -= 1;
        continue;
      }
      const cut = cutOff(e);
      if (serverError(e) || githubLimit(e) || cut) failingSince ??= OUTAGE.now();
      if (noRateWait) metLimit(e, quota);
      if (!transientError(e) || (noRateWait && e.rateLimited)) throw e;
      const may = !again.possible || again.possible(e);
      // Cut mid-request while the host does not answer: this machine's network is down. No try; `again` decides after.
      // With the host answering, the cut is `answered` (serve bounds the pauses on such a failure: local.mjs answeredOut).
      if (origin && cut && waitingOutages()) {
        const down = outageOn(origin)?.code ?? (await OUTAGE.probe(origin));
        if (down === null) e.answered = true;
        else if (may) {
          await hostBack(origin, down, { deadlineAt, signal });
          end = bound();
          const go = await again(e);
          if (go && typeof go === "object") return { [LANDED]: go.value };
          if (!go) throw outlasted(e, what, origin, failingSince, quota);
          n -= 1;
          continue;
        }
      }
      // A create that may have landed and that nothing looks for (createAgain): not sent again, and no crash either.
      if (!may) throw outlasted(e, what, origin, failingSince, quota);
      if (n >= RETRY.tries) throw outlasted(e, what, origin, failingSince, quota);
      // GitHub's ask: its header, or the minute it documents for a rate limit that names none. Spread only upward. A rate
      // limit whose stated wait is not ahead (a stale x-ratelimit-reset, Retry-After: 0) waits that minute too
      // (LIMIT_WAIT_MS): a wait of 0 would send every try at once into the same limit. A near reset GitHub states stands.
      const asked = e.waitMs !== undefined || (e.rateLimited && e.status > 0);
      const gateway = (serverError(e) || cut) && !!again.reads?.(e);
      const stated = e.rateLimited && !(e.waitMs > 0) ? LIMIT_WAIT_MS : e.waitMs;
      const base = Math.max(stated ?? (asked ? LIMIT_WAIT_MS : RETRY.baseMs * 2 ** (n - 1)), gateway ? RETRY.gatewayMs : 0);
      // The bound is held against the unspread wait: jitter never costs a retry, it is cut back to what is left instead.
      if (RETRY.now() + base > end) throw outlasted(e, what, origin, failingSince, quota);
      const wait = Math.min(jitter(base, asked), Math.max(base, end - RETRY.now()));
      const cause = e.transport ? `network${e.code ? ` (${e.code})` : ""}` : e.rateLimited ? `rate limited${e.status ? ` (HTTP ${e.status})` : ""}` : `HTTP ${e.status}`;
      log(`GitHub ${what}: ${cause}; try ${n + 1} of ${RETRY.tries} in ${Math.ceil(wait / 1000)} s`);
      goingQuiet();
      await pauseFor(wait);
      const go = await again(e);
      if (go && typeof go === "object") return { [LANDED]: go.value };
      if (!go) throw outlasted(e, what, origin, failingSince, quota);
    }
  } finally {
    gate?.leave();
  }
}

/**
 * A refreshable token: a getter with `refresh()`, which gets a new App installation token (token-keeper.mjs, and local
 * mode's notice token, session.mjs noticePost), and `mintedAt(token)`, when that token was minted (ms, this machine's
 * clock, as GitHub answered the mint), or null. A fixed token (local mode's own, or one a launcher handed over) has none.
 */
const refreshable = (token) => typeof token === "function" && typeof token.refresh === "function";

/** The local issues token for notices and silent writes, refreshable on a 401. */
async function noticeToken(notice) {
  let m = await notice();
  const get = () => m.token;
  get.refresh = async () => {
    m = await notice({ stale: m.token });
  };
  get.mintedAt = (t) => t === m.token ? m.mintedAt ?? null : null;
  return get;
}

/** Why a refresh failed, for a log line: its message, cut. */
const why = (e) => String(e?.message || e).slice(0, 160);

/**
 * `token.refresh()`, and whether the getter gives another token after it: a refresh that minted the token and then
 * failed after (the agent's read-only token, its hand-over: token-keeper.mjs onRefresh) still replaced it. `failed` is
 * the refresh's error, if any.
 */
async function refreshOf(token) {
  const was = tokenOf(token);
  let failed = null;
  await token.refresh().catch((e) => {
    failed = e;
  });
  return { replaced: tokenOf(token) !== was, failed };
}

/**
 * The token a try sends: the getter's now, refreshed first when it says it is at its expiry (token-keeper.mjs `expired`),
 * so no call goes with an expired App installation token. A refresh that fails leaves the call to GitHub's answer.
 */
export async function currentToken(token) {
  if (refreshable(token) && token.expired?.()) {
    const { replaced, failed } = await refreshOf(token);
    if (failed) log(`the App installation token was at its expiry; ${replaced ? "refreshed it, then" : "its refresh"} failed (${why(failed)})`);
  }
  return tokenOf(token);
}

/**
 * GitHub can refuse an installation token with 401 for a few seconds after it made it, until the token has reached all
 * its servers. @octokit/auth-app (8.3.1, its hook's sendRequestWithRetries) sends the same token again then: while the
 * token was less than 5 s old when the request went, after 1 s, then 2 s, then 3 s, and the 401 stands after that.
 * `tries` is that bound counted (the waits add to 6 s), so it holds whatever the clock does.
 */
export const PROPAGATION = { windowMs: 5_000, stepMs: 1_000, tries: 3 };

/**
 * `send()` (one call, its retries included) after a 401 on a refreshable token (`last()`: the token of its last try and
 * when it went). GitHub refused an App installation token and did nothing, so any call may go again:
 *  - the token was minted less than PROPAGATION.windowMs before the try: GitHub may not have it everywhere yet. The same
 *    token goes again after PROPAGATION's waits, minting nothing (a burst of 401s on a new token mints no more);
 *  - else, once per call: with the token the getter gives now when a refresh came between, else after one refresh. A
 *    refresh counts when the getter gives a new token, even if what it does after the mint failed (logged).
 * Each is logged by its cause, never with a token. A 401 past those, or a refresh that gave no new token, is the call's
 * failure.
 */
export async function refreshedOn401(what, token, last, send) {
  let refreshed = false;
  let waits = 0;
  for (;;) {
    try {
      return await send();
    } catch (e) {
      if (e?.status !== 401 || !refreshable(token)) throw e;
      const { token: was, at } = last();
      const minted = token.mintedAt?.(was) ?? null;
      const age = minted === null ? null : at - minted;
      if (age !== null && age < PROPAGATION.windowMs && waits < PROPAGATION.tries) {
        waits += 1;
        const wait = waits * PROPAGATION.stepMs;
        log(`GitHub ${what}: HTTP 401 on an App installation token minted ${(Math.max(0, age) / 1000).toFixed(1)} s before; GitHub may not have it everywhere yet, so the same token goes again in ${wait / 1000} s (wait ${waits} of ${PROPAGATION.tries})`);
        await pauseFor(wait);
        continue;
      }
      if (refreshed || (age !== null && age < PROPAGATION.windowMs)) throw e;
      refreshed = true;
      const meanwhile = tokenOf(token) !== was;
      const { replaced, failed } = meanwhile ? { replaced: true, failed: null } : await refreshOf(token);
      if (!replaced) {
        log(`GitHub ${what}: HTTP 401 on the App installation token, and its refresh failed (${why(failed)})`);
        throw e;
      }
      log(`GitHub ${what}: HTTP 401 on the App installation token; ${meanwhile ? "it was refreshed meanwhile" : failed ? `refreshed it (what follows a mint failed: ${why(failed)})` : "refreshed it"}, trying once more`);
    }
  }
}

/** A 5xx: GitHub answered, and failed. */
const serverError = (e) => Number.isInteger(e?.status) && e.status >= 500;

/** A connection cut mid-request (network.mjs resetCode): no answer, and the request may have reached GitHub. */
const cutOff = (e) => e?.transport === true && e.status === 0 && resetCode(e.code);

/**
 * Whether a GitHubError is GitHub's own rate limit, by its answer's structure: rate limited (rateLimitOf) and a 429, a
 * body citing the rate-limit page (`limitDoc`, any docs version), a Retry-After (`retryAfter`: GitHub's ask for a wait,
 * sent by a secondary limit whatever page it cites, an older docs URL or none), or GraphQL's RATE_LIMITED error type
 * (status 0). A 403 that only met the last quota point (x-ratelimit-remaining 0, its body citing another page: no
 * access, SAML) is not: a refusal of the request, which no wait mends.
 */
export const githubLimit = (e) => e?.rateLimited === true && (e.status === 429 || e.status === 0 || e.limitDoc === true || e.retryAfter === true);

// The least a rate limit waits: GitHub documents a minute for one that names no wait or whose stated one is past.
export { LIMIT_WAIT_MS };

/** The quota of a quotaKey (`core`, `graphql`...). */
const quotaResourceOf = (key) => String(key ?? "").split(" ")[1];

// Concurrent creates share the first lookup. Only the caller's own token can identify its account.
const lookingUp = new Map();
async function identify(origin, token, deadlineAt, signal) {
  if (!token || accountOf(origin, token) !== undefined || origin !== new URL(API()).origin) return;
  const key = quotaKey(origin, token);
  if (!lookingUp.has(key)) {
    const read = rest("user", { token, appAsked: true, noRateWait: true, holdWait: false, deadlineAt, signal }).catch((e) => {
      if (e.status >= 400 && e.status < 500 && !e.rateLimited) noteAccount(origin, token, null);
    });
    lookingUp.set(key, read.finally(() => lookingUp.delete(key)));
  }
  await lookingUp.get(key);
}

/** A lease declines a standing hold and never reserves a place. */
export function contentGate(what, url, token, wait) {
  const { origin, host } = new URL(url);
  let store = null;
  let given = null;
  let writer;
  const thrown = (until, e = new GitHubError("", 403, "", { rateLimited: true })) => {
    const now = OUTAGE.now();
    if (!e.message) e.message = `${what} not sent: ${limitText("content", host, whenText(until))}`;
    return Object.assign(e, { offline: true, origin, code: RATE_LIMIT_SPENT, since: now, resetAt: until, heldUntil: until, key: store.key, endpoint: what });
  };
  const leave = () => {
    clearTimeout(given);
    store?.leave();
    store = null;
  };
  const acquire = async ({ deadlineAt = Infinity, signal, end = callEnd() }, send) => {
    signal?.throwIfAborted();
    writer = await currentToken(token);
    const limit = Math.min(limitBound() ?? end, deadlineAt);
    const since = OUTAGE.now();
    await identify(origin, writer, limit, signal);
    const account = contentHold(origin, writer);
    if (store?.key !== account.key) {
      leave();
      store = account;
    }
    const queue = wait && send;
    let waited = false;
    let taken = false;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const now = OUTAGE.now();
        const hold = store.read(now);
        const held = hold?.until > now;
        // Even a hold that ended during the wait calls for a fresh lease stamp.
        if (!wait && (held || (hold?.n && hold.at >= since))) throw thrown(hold.until);
        const due = hold && hold.sent + WRITE_GAP_MS;
        if (!held && !(due > now)) {
          if (taken) {
            if (send) store.sending(now, hold);
            // An answer still missing past GitHub's request timeout holds up nobody else.
            given = setTimeout(store.leave, RETRY.gatewayMs).unref();
            return waited;
          }
          taken = store.take(now, queue);
          if (taken) continue; // Read once more under the turn.
        }
        waited = true;
        const until = held ? hold.until : due > now ? due : now + WRITE_GAP_MS;
        if (taken) store.release();
        taken = false;
        if (queue) store.queue(until);
        else store.leave();
        if (held && (waitingOutages() || stoppedWaiting())) {
          const past = spentOn(store.key);
          if (past) throw past;
          goingQuiet();
          await hostBack(origin, RATE_LIMIT_SPENT, { deadlineAt: limit, resetAt: until, key: store.key, signal, limit });
        } else {
          if ((hold?.n && stoppedWaiting()) || until > limit) throw thrown(until);
          if (held) log(`GitHub ${what}: ${limitText("content", host, whenText(until))}`);
          await waitOut(() => OUTAGE.sleep(until - now, signal));
        }
      }
    } catch (e) {
      leave();
      throw e;
    }
  };
  return {
    enter: (opts) => acquire(opts, true),
    open: (opts) => acquire(opts, false),
    get token() {
      return writer;
    },
    landed() {
      store.landed(OUTAGE.now());
      leave();
    },
    leave,
    failed(e, sentAt) {
      if (!githubLimit(e) || e.code === RATE_LIMIT_SPENT) {
        leave();
        return false;
      }
      const hold = store.refused(sentAt, e.waitMs ?? null, OUTAGE.now());
      noteLimit(store.key, hold.until, { asked: e.waitMs > 0 });
      if (!wait) {
        const refusal = thrown(hold.until, e);
        leave();
        throw refusal;
      }
      clearTimeout(given);
      store.release();
      store.queue(hold.until);
      return true;
    },
  };
}

/** The writer of a marked issue comment. A tick with no issue yet asks about its next pick. */
function commentWriter(path, token) {
  const login = tokenOf(token);
  if (!reader?.writer || login !== reader.login()) return login;
  if (path === null) return reader.posts() ? reader.writer.token : login;
  const url = new URL(path, `${API()}/`).href;
  if (!reader.here(url) || callPurpose(url, "POST") !== "POST issues/#/comments") return login;
  const number = Number(new URL(url).pathname.split("/").at(-2));
  return reader.posts(number) ? reader.writer.token : login;
}

/**
 * Until when (ms) GitHub's limit holds a create on `path` with `token`, or null when it does not: the hold's end, or a
 * second from now while another create tries it past that end or waits for it. Taking turns alone holds nothing.
 */
export function contentHeld(path, token) {
  const store = contentHold(new URL(API()).origin, commentWriter(path, token));
  const now = OUTAGE.now();
  const hold = store.read(now);
  if (!hold?.n) return null;
  return hold.until > now ? hold.until : store.busy(now) ? now + WRITE_GAP_MS : null;
}

/** The bound (ms) of one call's waits outside a stage, for a caller that waits (contentOpen) and calls again within it. */
export const callEnd = () => RETRY.now() + RETRY.maxWaitMs;

/** Wait for a turn without recording a send; until `end` (callEnd) at most outside a stage. */
export async function contentOpen(path, { token, deadlineAt = Infinity, signal = null } = {}, end = callEnd(), key = null) {
  const url = `${API()}/${path}`;
  // The App may have been refused permission and the login then hit its own limit.
  const writer = key && contentHold(new URL(url).origin, tokenOf(token)).key === key ? token : commentWriter(path, token);
  const gate = contentGate(`POST ${path}`, url, writer, true);
  await gate.open({ deadlineAt, signal, end: Math.min(end, deadlineAt) });
  gate.leave();
}

/**
 * When a rate-limited answer `e` is asked again (ms): the reset markSpent set, else the wait GitHub asked for (`waitMs`:
 * its Retry-After, else a spent quota's x-ratelimit-reset), and never sooner than the minute it documents for a limit
 * that names no wait (LIMIT_WAIT_MS).
 */
const limitedUntil = (e, now) => Math.max(Number.isFinite(e.resetAt) ? e.resetAt : now + (e.waitMs ?? 0), now + LIMIT_WAIT_MS);

/**
 * The process's record of GitHub's own rate limit (githubLimit, or the primary limit markSpent marked) that a call ends
 * on, for a caller that goes on without its answer (network.mjs noteLimit): its quota is asked again at limitedUntil,
 * `asked` when GitHub gave that time (a reset, a wait ahead) and not when it named none. A 403 that only met the last
 * quota point is no limit and leaves no record.
 */
const metLimit = (e, quota) => {
  if (!quota || !(githubLimit(e) || e?.code === RATE_LIMIT_SPENT)) return;
  noteLimit(quota, limitedUntil(e, OUTAGE.now()), { asked: Number.isFinite(e.resetAt) || e.waitMs > 0 });
};

/**
 * An error that outlasted the client's retries (`since`: the first such answer in the call, ms on OUTAGE's clock), as
 * the outage network.mjs reads (unreachable, outageMet, outageOf), so a stage ends on it (paused locally, the serve
 * resuming it; an External Block elsewhere) rather than crashing into a Block that the same refusal keeps from being
 * written:
 * - a 5xx: an outage of GitHub's `origin`: `offline`, its origin, `code` the status ("HTTP 500"), `since` and `endpoint`
 *   (`what`: the method and path, no query);
 * - a connection cut mid-request (cutOff): this machine's network, an outage of `origin` the same way, `code` the
 *   connection's ("ECONNRESET") (#1338);
 * - GitHub's own rate limit (githubLimit): an outage of its quota (`quota`, quotaKey; secondaryKey when GitHub did not say
 *   the quota is spent) as a spent limit is: `offline`,
 *   `code` RATE_LIMIT_SPENT and `resetAt`, the reset markSpent set, else the wait GitHub asked for (`waitMs`), and
 *   never sooner than the minute it documents (LIMIT_WAIT_MS): a reset already past would resume, or write a Block,
 *   straight into the same limit.
 * Any other error as it is.
 */
function outlasted(e, what, origin, since, quota = null) {
  metLimit(e, quota);
  if (!origin) return e;
  if (serverError(e)) return Object.assign(e, { offline: true, origin, code: `HTTP ${e.status}`, since: since ?? OUTAGE.now(), endpoint: what });
  if (cutOff(e)) return Object.assign(e, { offline: true, origin, since: since ?? OUTAGE.now(), endpoint: what });
  if (!githubLimit(e)) return e;
  const now = OUTAGE.now();
  return Object.assign(e, { offline: true, origin, since: since ?? now, resetAt: limitedUntil(e, now), key: e.code === RATE_LIMIT_SPENT || !quota ? quota : secondaryKey(quota), code: RATE_LIMIT_SPENT, endpoint: what });
}

/**
 * A fetch that got no answer, as a GitHubError: `transport`, its connect-level `code` (network.mjs fetchFailureCode,
 * which asks a proxy that would not open the tunnel for its status; causeCode when not given), and whether it never
 * left (`unsent`).
 */
export function transportError(what, e, code = causeCode(e)) {
  const err = new GitHubError(`${what} failed: ${e.message}${code ? ` (${code})` : ""}`, 0, "", { transport: true });
  err.code = code;
  err.unsent = unreachableCode(code);
  return err;
}

/**
 * Whether to send a create again after `e`: when it provably did nothing, else only on the caller's `landed()` (a read
 * that finds the create): no find (null or false) sends again, a find ({value}) ends the call with it, and a read that
 * fails or no `landed` at all gives up. Used by rest and graphql.
 */
export const createAgain = (landed) => {
  const again = async (e) => {
    if (notDone(e)) return true;
    const got = await landed().catch(() => undefined);
    if (got === undefined) return false;
    return got ? { value: got } : true;
  };
  // Whether a retry could happen at all: else no wait is taken and nothing is logged.
  again.possible = (e) => notDone(e) || typeof landed === "function";
  // Whether the next try first reads for the create: after a 5xx or a cut connection it waits RETRY.gatewayMs at least.
  again.reads = (e) => !notDone(e) && typeof landed === "function";
  return again;
};

/** Whether a REST call is a new comment on an issue or PR: a POST to …/issues/N/comments with a string `body`. */
export const commentCreate = (method, url, body) => String(method).toUpperCase() === "POST" && /\/issues\/\d+\/comments$/.test(new URL(url).pathname) && typeof body?.body === "string";

/**
 * rest's `again` for a call: a call that means the same when sent twice (repeatable) goes again; a create as createAgain
 * allows, with the caller's `landed`, else for a new comment commentLanded (`read` its options), else none.
 */
export const againFor = (method, path, url, body, landed, read) => (repeatable(method, path) ? async () => true : createAgain(landed ?? commentLanded(method, url, body, read)));

/** A comment's body as compared for commentLanded: line ends as \n, no trailing blanks on a line or at the end. */
const sameText = (b) => String(b ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trimEnd();

/**
 * For a new comment on an issue or PR (POST …/issues/N/comments) whose caller gave no `landed`: a read of the comments
 * updated since just before the call (on GitHub's clock, less CLOCK_SKEW_MS) that finds one with the body sent (sameText).
 * Its author must be Pendulum's own login when that is known, unless the body carries a Pendulum marker: a notice is
 * posted with the notice App's token, whose login is not the one Pendulum reads. So a comment GitHub made before failing
 * (a 5xx, a dropped answer) is found, not posted twice. Its reads keep the call's `deadlineAt`. Null for any other call.
 */
function commentLanded(method, url, body, { token, signal, deadlineAt }) {
  if (!commentCreate(method, url, body)) return null;
  const route = new URL(url);
  const from = new Date(githubNow() - CLOCK_SKEW_MS).toISOString();
  return async () => landedComment(await rest(`${route.origin}${route.pathname}?since=${encodeURIComponent(from)}&per_page=100`, { token, paginate: true, signal, deadlineAt }), body.body);
}

/**
 * The comment in `list` (GitHub's comments on the issue) that is the create of `body` (sameText), by Pendulum's own login
 * when that is known unless the body carries a Pendulum marker; else null. commentLanded's read.
 */
export function landedComment(list, body) {
  const text = sameText(body);
  const anyAuthor = /<!-- pendulum:\d+:/.test(text);
  return (list || []).find((c) => sameText(c?.body) === text && (anyAuthor || !selfLogin() || isSelf(c))) || null;
}

/**
 * A DELETE GitHub answers 404 after an earlier try of it may have reached GitHub (`reached`, withRetry's) and failed
 * transiently: that try removed it, so it is done.
 */
export const goneOnRetry = (method, status, reached) => method === "DELETE" && status === 404 && reached === true;

/**
 * GitHub's failed REST answer to `what` (its method and path) as a GitHubError: its status, its message (the JSON's
 * `message`, else the text's start), whether it is the rate limit (rateLimitOf) and whether its body cites the rate-limit
 * page (`limitDoc`), the permissions its x-accepted-github-permissions header names (`accepts`, `["checks=read"]`), and
 * for a transient one the wait GitHub asks for (`waitMs`, askedWaitMs). markSpent then says whether a rate limit is the primary limit spent.
 */
export function answerError(what, status, headers, text) {
  let msg = text.slice(0, 500);
  let doc = null;
  try {
    const body = JSON.parse(text);
    msg = body?.message || msg;
    doc = body?.documentation_url ?? null;
  } catch {
    // not JSON
  }
  const err = new GitHubError(`${what} failed (${status}): ${msg}`, status, text, { rateLimited: rateLimitOf(status, headers, doc), limitDoc: rateLimitDoc(doc), retryAfter: headers.has("retry-after") });
  err.accepts = (headers.get("x-accepted-github-permissions") ?? "").split(/[;,]/).map((x) => x.trim()).filter(Boolean);
  const asked = transientError(err) ? askedWaitMs(headers, RETRY.now()) : null;
  if (asked !== null) err.waitMs = asked;
  return err;
}

/** GitHub's clock less this machine's (ms), from the newest answer's Date header; 0 before any answer. */
let clockSkewMs = 0;
/** Now on GitHub's clock (to its Date header's second): what a time GitHub wrote (a label event's) is compared with. */
export const githubNow = () => Date.now() + clockSkewMs;
/** Take GitHub's clock from an answer's Date header (`date`, its text): githubNow follows it; no valid date changes nothing. */
export function readGitHubClock(date) {
  const at = Date.parse(date || "");
  if (Number.isFinite(at)) clockSkewMs = at - Date.now();
}

/**
 * REST call with Node's fetch and the token in memory: no token in any process environment or file. `body` is sent as
 * JSON; `paginate` follows the Link header and returns every page's items as one array (a page that is an object with
 * one array field, such as {total_count, artifacts}, contributes that array); `raw` is an Accept header whose text is
 * returned as is. Returns parsed JSON or null.
 *
 * A transient failure is sent again within RETRY's bound and before `deadlineAt` (ms) when the call may repeat
 * (repeatable); a create only as createAgain allows, with the caller's optional `landed` (for a comment with none,
 * commentLanded). A 5xx that outlasts the bound is thrown as GitHub's outage (outlasted). A DELETE whose retry finds
 * nothing (404) after a transient failure is done: the first try removed it. A 401 on a refreshable App installation
 * token is sent again as refreshedOn401 says (GitHub's delay with a new token, else one refresh). `noRateWait`: a rate limit is thrown at once,
 * classified (`e.rateLimited`), for a caller that handles it itself (the dispatcher's next tick, a five-minute launch job).
 * `cache` (a Map, kept by the caller across calls; in a stage, the stage's by default: readsFor) makes each GET page a
 * conditional read: the page's last ETag goes as If-None-Match, and GitHub's 304 for an unchanged page, which its rate
 * limit does not count, answers with the page kept.
 * In a moment (moment.mjs sameMoment) a GET page asked for again is answered as it was the first time, with no request.
 * `holdWait` false: a create GitHub's limit on new content holds (contentGate) is thrown at once, with `heldUntil`, and
 * any other call keeps the retry bound on a secondary limit in a stage too.
 * `signal` (an AbortSignal) ends the call: a request in flight, or its wait for the network, and no retry follows.
 * `stopSignal` ends it as `signal` does, but never a write GitHub may already have: a write in flight gets its answer
 * (no retry follows), and one not sent yet is not sent. `onLink(link)` is given each page's Link header (null without
 * one), for a caller that pages itself. `viaApp`: the call askApp makes with the App's token, which waits for no limit:
 * the login is asked instead (a comment's edit through GraphQL waits for none either: editByGraphql).
 */
/** Each listener (onQuiet) on this process starting a wait. */
const quietListeners = new Set();
/**
 * Call `fn()` each time this process starts a wait on GitHub (#1021): a pause of the checks wait, a wait for a PR's
 * merge state, a retry's wait. A stage says nothing new meanwhile, so the progress card writes what it holds then.
 * Returns the call that stops it.
 */
export function onQuiet(fn) {
  quietListeners.add(fn);
  return () => quietListeners.delete(fn);
}
/** A wait on GitHub starts (onQuiet); a listener's failure is its own. */
export function goingQuiet() {
  for (const fn of [...quietListeners]) {
    try {
      fn();
    } catch {
      // The wait goes on regardless.
    }
  }
}
/** Each listener (onCommentPosted) on a comment this process posts on an issue or PR, by `owner/name#n`, lower case. */
const commentListeners = new Map();
/**
 * Call `fn(comment)` on each comment this process posts on issue `number` of `repo` (#1018: a live progress card moves
 * below it). Returns the call that stops it. A listener's failure is its own: the post that called it has landed.
 */
export function onCommentPosted(repo, number, fn) {
  const k = `${repo.full.toLowerCase()}#${number}`;
  const set = commentListeners.get(k) ?? new Set();
  set.add(fn);
  commentListeners.set(k, set);
  return () => set.delete(fn);
}
/** Tell the listeners on `owner/name#n` (onCommentPosted) of the comment POSTed to `path`, the comment GitHub answered. */
export function commentPosted(path, comment) {
  const [repos, owner, name, issues, n, comments, ...more] = String(path).split("?")[0].replace(/^\/+/, "").split("/");
  if (repos !== "repos" || issues !== "issues" || comments !== "comments" || more.length || !Number.isInteger(Number(n))) return;
  for (const fn of commentListeners.get(`${owner}/${name}`.toLowerCase() + `#${Number(n)}`) ?? []) {
    try {
      fn(comment);
    } catch {
      // the listener's own failure
    }
  }
}

// Each issue comment but its text, its GraphQL node id included, by its REST id, from every answer of GitHub's that carried one (#1019): an
// edit of it can go through GraphQL, on a quota of its own (commentEditRoute).
const commentNodes = new Map();
const noteCommentNodes = (data) => {
  for (const c of Array.isArray(data) ? data : [data]) {
    if (c?.html_url || c?.pull_request) reader?.notePull(c);
    if (Number.isInteger(c?.id) && !c.number && typeof c.issue_url === "string") commentNodes.set(c.id, { ...c, body: null });
  }
};
function commentId(path) {
  const [repos, , , issues, comments, id, ...more] = String(path).split("?")[0].replace(/^\/+/, "").split("/");
  return repos === "repos" && issues === "issues" && comments === "comments" && !more.length && Number.isSafeInteger(Number(id)) ? Number(id) : null;
}
/** The REST id of the issue comment a `method` on `path` edits (PATCH repos/O/N/issues/comments/ID), else null. */
export const editedComment = (method, path) => method === "PATCH" ? commentId(path) : null;
/**
 * How an edit of issue comment `id` goes: "graphql" (updateIssueComment, on the GraphQL quota) while its core REST quota
 * is spent (`spent`: rest's spentUntil, or an answer that said so, #1019) or has less left than the GraphQL one (`core`
 * and `graphql`, the requests left of each as GitHub last told this process; #1893), and its node id is known (`node`);
 * else "rest". A progress card's edits and a lease's renewals so leave the core quota to what only REST answers.
 */
export const commentEditRoute = ({ id, spent, node, core = null, graphql = null }) => (id !== null && typeof node === "string" && (spent || (core !== null && graphql !== null && graphql > core)) ? "graphql" : "rest");
/**
 * Edit issue comment `id` to `body` through GraphQL, as REST would answer it: the whole comment, whose author and link
 * callers read. Null when it did not land: the edit then goes through REST, so a spent GraphQL quota is not waited for.
 */
async function editByGraphql(id, body, { token, deadlineAt, signal, landed }) {
  const known = commentNodes.get(id);
  const found = landed && (async () => {
    const c = await landed();
    return c && { updateIssueComment: { issueComment: { body: c.body, updatedAt: c.updated_at } } };
  });
  // No databaseId asked for: a comment's id is past GraphQL's 32-bit Int, and the REST id is known.
  const d = await graphql("mutation($id: ID!, $body: String!) { updateIssueComment(input: {id: $id, body: $body}) { issueComment { body updatedAt } } }", { id: known.node_id, body }, { token, noRateWait: true, viaApp: true, deadlineAt, signal, landed: found });
  const c = d?.updateIssueComment?.issueComment;
  return c ? { ...known, body: c.body, updated_at: c.updatedAt } : null;
}

/**
 * `{value}`, the App's answer (app-reads.mjs AppReader.ask) to a read of `url` that goes with `token`, `kind` its purpose
 * or its GraphQL query, by `send(token)`: this same call with the App's token, sent as `viaApp`. Null: the read goes with
 * `token`, as every read does in a process with no reader.
 */
const askApp = (url, kind, token, send) => reader?.ask({ url, kind, token: tokenOf(token), limitedUntil: (e) => limitedUntil(e, OUTAGE.now()), settlingMs: PROPAGATION.windowMs }, send) ?? null;

/** Whether `token`'s quota for `path` is spent as this process last met it (#1019: a card waits to move till it is not). */
export const restSpent = (path, token) => spentUntil(quotaKey(`${API()}/${path}`, tokenOf(token))) !== null;

/** A stopping stage cannot ask over IPC. Give its thread the last issues token, quotas and this comment's node. */
export function stopWriter(path, token) {
  if (!reader?.writer || token !== reader.login()) return null;
  const { repo, writer, denied, held } = reader;
  return { repo, writer, denied, held, calls: CALLS, comment: commentNodes.get(commentId(path)) };
}

/** The stage waits synchronously, so the thread can take its maps and hand them back when done. */
export function useStopWriter({ denied, held, calls, comment }, app = reader) {
  setAppReader(app);
  reader.denied = denied;
  reader.held = held;
  Object.assign(CALLS, calls);
  noteCommentNodes(comment);
}

/** The App's quota to try for this write. A refused quota leaves the other one available for an edit. */
export function* appWriteSteps(app, number, { id, node }, left = CALLS.left) {
  const first = commentEditRoute({ id, node, spent: app.heldNow("core"), core: left.get(`core@${APP_TAG}`), graphql: left.get(`graphql@${APP_TAG}`) });
  const resources = first === "graphql" ? ["graphql", "core"] : ["core", "graphql"];
  for (const resource of resources) {
    if (app.denied.has(number)) break;
    if (app.heldNow(resource) || (resource === "graphql" && !node)) continue;
    try {
      return yield { resource };
    } catch (e) {
      if (e.rateLimited) app.held.set(resource, limitedUntil(e, app.now()));
      else if (app.refusedWrite(number, e)) break;
      else if (resource !== "graphql" || first !== "graphql" || app.heldNow("core")) throw e;
    }
  }
  return yield { login: true };
}

/** The comment as wanted on GitHub, or null if its edit is still due. */
export const landedEdit = (comment, body) => comment?.body === redactSecrets(body) ? comment : null;

/** After an uncertain edit, check the exact comment and text before sending it again. */
const editLanded = (path, { token, deadlineAt, signal, stopSignal, body }) => async () => {
  const c = await rest(path, { token, deadlineAt, signal, stopSignal });
  return landedEdit(c, body.body);
};

const endSignal = ({ signal, stopSignal }) => signal && stopSignal ? AbortSignal.any([signal, stopSignal]) : signal ?? stopSignal ?? null;

/** The installation's spent quota falls back to the login. A content hold stays with its author. */
export function* appCreateSteps(app, number) {
  if (app.heldNow("core")) return yield { login: true };
  try {
    return yield { post: true };
  } catch (e) {
    if (e.heldUntil != null) throw e;
    if (e.code === RATE_LIMIT_SPENT) app.held.set("core", limitedUntil(e, app.now()));
    else if (e.rateLimited || !app.refusedWrite(number, e)) throw e;
    return yield { login: true, status: e.status };
  }
}

async function createWithApp(app, number, path, opts) {
  const login = () => rest(path, { ...opts, appAsked: true });
  const what = opts.ping || `GitHub #${number}`;
  let token;
  try {
    token = await noticeToken(app.notice);
  } catch (e) {
    log(`${what}: no App token (${why(e)}). The login posts.`);
    return login();
  }
  return drive(appCreateSteps(app, number), (step) => {
    if (step.post) return rest(path, { ...opts, token, viaApp: true });
    if (step.status && !app.denied.has(number)) log(`${what}: the App was refused (HTTP ${step.status}). The login posts.`);
    return login();
  });
}

async function writeWithApp(app, number, path, opts) {
  const login = () => rest(path, { ...opts, appAsked: true });
  let token;
  try {
    token = await noticeToken(app.notice);
  } catch (e) {
    log(`GitHub #${number}: no App token (${why(e)}). The login makes this write.`);
    return login();
  }
  const id = editedComment(opts.method, path);
  const node = typeof opts.body?.body === "string" ? commentNodes.get(id)?.node_id : null;
  const steps = appWriteSteps(app, number, { id, node });
  const landed = id === null ? null : editLanded(path, opts);
  return drive(steps, async (step) => {
    if (step.login) return login();
    if (step.resource === "core") return rest(path, { ...opts, token, viaApp: true, noRateWait: true, landed });
    opts.stopSignal?.throwIfAborted();
    const data = await editByGraphql(id, opts.body.body, { token, deadlineAt: opts.deadlineAt, signal: endSignal(opts), landed });
    if (!data) throw new GitHubError(`GitHub returned no edited comment for ${id}`, 0, null);
    noteCommentWrite({ method: opts.method, path, data });
    return data;
  });
}

/** The App's call with its login fallback, or null to leave the caller's token in place. */
function routeApp(path, opts) {
  const { method = "GET", body, token, paginate = false, raw = false, maxBytes = 0, cache, signal, stopSignal, onLink, onCut } = opts;
  const at = new URL(path.replace(/^\//, ""), `${API()}/`).href;
  const purpose = callPurpose(at, method);
  if (method !== "GET") {
    const number = at.startsWith(API() + "/") && reader.writeTarget(at, purpose, body, commentNodes, opts);
    if (number && tokenOf(token) === reader.login()) return createsContent(method, path) ? createWithApp(reader, number, path, opts) : writeWithApp(reader, number, path, opts);
    return null;
  }
  if (!reader.answers(at, purpose)) return null;
  const ask = async () => {
    const got = await askApp(at, purpose, token, (app) => rest(path, { ...opts, token: app, viaApp: true, noRateWait: true }));
    if (got) return got.value;
    try {
      return await rest(path, { ...opts, appAsked: true });
    } catch (e) {
      if (permissionRefused(e) && reader?.makes(at, purpose)) {
        e.appAway = true;
        noteFailed();
      }
      throw e;
    }
  };
  // Asked once in a moment whoever answers; each caller gets an answer of its own to change.
  if (maxBytes || onLink || onCut || !sharesReads({ ...opts, signal: signal ?? stopSignal })) return ask();
  return askOnce(readsFor({ method, cache, maxBytes }), readKey(at, { raw: JSON.stringify(["either", paginate, raw]), token: tokenOf(token) }), ask).then((x) => structuredClone(x));
}

// Keep retries and both routes inside one turn per comment, including when the previous edit failed.
const edits = new Map();
async function orderedEdit(id, write) {
  const prior = edits.get(id);
  const edit = prior ? prior.then(write, write) : write();
  edits.set(id, edit);
  try {
    return await edit;
  } finally {
    if (edits.get(id) === edit) edits.delete(id);
  }
}

export async function rest(path, opts = {}) {
  const { method = "GET", body, token, paginate = false, raw = false, maxBytes = 0, deadlineAt = Infinity, landed = null, noRateWait = false, cache = null, signal = null, stopSignal = null, onLink = null, onCut = null, holdWait = true, viaApp = false, appAsked = false } = opts;
  const edited = viaApp ? null : editedComment(method, path);
  if (!viaApp && !appAsked) {
    const route = () => reader && routeApp(path, opts);
    if (edited !== null) return orderedEdit(edited, () => route() ?? rest(path, { ...opts, appAsked: true }));
    const routed = route();
    if (routed) return routed;
  }
  const verify = viaApp ? landed : edited !== null && reader?.notice ? editLanded(path, opts) : null;
  const ended = endSignal(opts);
  // A stopped process writes nothing more through GraphQL either, and its waits end with the stop.
  const viaGraphql = (spent) => {
    const left = (resource) => CALLS.left.get(`${resource}@${tokenTag(tokenOf(token))}`) ?? null;
    if (commentEditRoute({ id: edited, spent, node: commentNodes.get(edited)?.node_id, core: left("core"), graphql: left("graphql") }) !== "graphql" || typeof body?.body !== "string") return Promise.resolve(null);
    stopSignal?.throwIfAborted();
    return editByGraphql(edited, body.body, { token, deadlineAt, signal: ended, landed: verify }).catch((e) => {
      log(`GitHub PATCH issues/comments/${edited} through GraphQL: ${String(e?.message || e).slice(0, 120)}`);
      return null;
    });
  };
  let url = /^https?:/.test(path) ? path : `${API()}/${path.replace(/^\//, "")}`;
  const accept = raw ? raw.replace(/^Accept:\s*/i, "") : JSON_ACCEPT;
  const again = verify ? createAgain(verify) : againFor(method, path, url, body, landed, { token, signal, deadlineAt });
  const quota = quotaKey(url, tokenOf(token));
  const gate = createsContent(method, path) ? contentGate(`${method} ${String(path).split("?")[0]}`, url, token, holdWait && !noRateWait) : null;
  const reads = readsFor({ method, cache, maxBytes });
  // An edit of a comment while this quota is spent or the lower one: through GraphQL (#1019, #1893).
  if (edited !== null) {
    const done = await viaGraphql(spentUntil(quota) !== null);
    if (done) {
      noteCommentWrite({ method, path, data: done });
      return done;
    }
  }
  // The token each try carried and when it went: the getter is read per try, so a refresh between tries is the next try's.
  let sent = { token: null, at: 0 };
  const one = async (_n, reached) => {
    // A create already refreshed its token to take the corresponding account's turn.
    if (gate) sent = { token: gate.token, at: Date.now() };
    else sent = { token: await currentToken(token), at: Date.now() };
    const key = reads ? readKey(url, { raw: raw ? accept : null, token: sent.token }) : null;
    const kept = key ? reads.get(key) : undefined;
    let res;
    if (method !== "GET") stopSignal?.throwIfAborted();
    try {
      res = await call(url, { method, body, token: sent.token, accept, maxBytes: raw ? maxBytes : 0, etag: kept?.etag, signal: method === "GET" ? ended : signal });
    } catch (e) {
      throw transportError(`${method} ${path}`, e, await fetchFailureCode(e, url));
    }
    const { r, text, cut = 0 } = res;
    readGitHubClock(r.headers.get("date"));
    if (kept && r.status === 304) {
      // Kept again as the newest, so the cache keeps it (ReadCache) and a full file drops it last (keptPages).
      reads.delete(key);
      reads.set(key, kept);
      reads.read?.add(key);
      return { r, text: kept.text, link: kept.link, unchanged: true };
    }
    if (r.ok) {
      const etag = key ? r.headers.get("etag") : null;
      if (etag) {
        reads.set(key, { etag, text, link: r.headers.get("link") });
        reads.read?.add(key);
      }
      return { r, text, link: r.headers.get("link"), cut };
    }
    if (goneOnRetry(method, r.status, reached)) return { r, text: "" };
    // A comment gone (404 to its edit or delete) is out of the issue's kept copy too (#1021).
    if (r.status === 404 && method !== "GET" && !viaApp) noteCommentWrite({ method, path, status: 404 });
    const err = answerError(`${method} ${path}`, r.status, r.headers, text);
    await markSpent(err, quota, url, sent.token, r.headers, signal);
    // The answer that finds the quota spent: the edit goes through GraphQL now (#1019).
    const done = edited !== null && err.code === RATE_LIMIT_SPENT ? await viaGraphql(true) : null;
    if (done) return { r, text: JSON.stringify(done), link: null, spentStill: true };
    throw err;
  };
  const pages = [];
  for (;;) {
    const what = `${method} ${String(path).split("?")[0]}`;
    const ask = () => refreshedOn401(what, token, () => sent, () => withRetry(what, one, again, { deadlineAt, noRateWait: viaApp || noRateWait, origin: new URL(url).origin, quota: viaApp ? null : quota, signal: ended, gate, patient: holdWait })).catch((e) => unanswered(e, viaApp));
    const res = method === "GET" && !maxBytes && sharesReads({ deadlineAt, noRateWait, signal: ended, holdWait }) ? await askOnce(reads, readKey(url, { raw: raw ? accept : null, token: tokenOf(token) }), ask) : await ask();
    // A create the caller's `landed` found: its value is the answer.
    if (LANDED in res) {
      if (method === "POST") commentPosted(path, res[LANDED]);
      noteCommentWrite({ method, path, data: res[LANDED] });
      return res[LANDED];
    }
    const { text, link } = res;
    onLink?.(link ?? null);
    onCut?.(res.cut ?? 0);
    if (raw) return text;
    const data = text.trim() ? JSON.parse(text) : null;
    noteCommentNodes(data);
    if (method === "POST") commentPosted(path, data);
    if (method === "GET" && path === "user" && sent.token) noteAccount(new URL(url).origin, sent.token, data?.id);
    if (method === "GET") noteIssueRead(path, data);
    else noteCommentWrite({ method, path, data, status: res.r?.status ?? 200 });
    if (!paginate) return data;
    pages.push(data);
    let next = /<([^>]+)>;\s*rel="next"/.exec(link || "")?.[1];
    // A 304 answers with the page's kept Link header, which its ETag may not cover: a full page kept as the last may have
    // a page after it now (an ascending list grew), so that page is asked for anyway; an empty one ends the list.
    if (!next && res.unchanged && fullPage(data, url)) {
      const u = new URL(url);
      u.searchParams.set("page", String((Number(u.searchParams.get("page")) || 1) + 1));
      next = u.href;
    }
    if (!next) break;
    url = next;
  }
  return pages.flatMap((p) => (Array.isArray(p) ? p : p && typeof p === "object" ? Object.values(p).find(Array.isArray) || [p] : []));
}

/** Throw `e`, a call's failure once its retries are over, noted for the loop's tick (tick-reads.mjs noteFailed) when it is one that passes. The App's limit is none: the login reads then. */
function unanswered(e, viaApp) {
  if (transientError(e) && !(viaApp && e.rateLimited)) noteFailed();
  throw e;
}

/** Whether a read with these bounds takes part in its moment's (moment.mjs askOnce): one with none of its own, since another's may wait longer. */
export const sharesReads = ({ deadlineAt = Infinity, noRateWait = false, signal = null, holdWait = true } = {}) => deadlineAt === Infinity && !noRateWait && !signal && holdWait;

/** Whether a page holds a whole per_page of items (GitHub's default 30): one more may follow it. */
const fullPage = (data, url) => {
  const items = Array.isArray(data) ? data : data && typeof data === "object" ? Object.values(data).find(Array.isArray) : null;
  const per = Number(new URL(url).searchParams.get("per_page")) || 30;
  return Array.isArray(items) && items.length >= per;
};

/**
 * A page's key in a read cache (rest `cache`): its URL, the Accept a raw read asks for, and the token's tag (tokenTag),
 * so one token's answer never answers another token's read.
 */
export const readKey = (url, { raw = null, token = null } = {}) => `${tokenTag(token)} ${raw ? `${raw} ` : ""}${url}`;

/**
 * The stage process's read cache (#1021): rest makes every GET of the process conditional through it when its caller
 * gives none, so a page the stage read before answers 304 while it is unchanged, which GitHub's rate limit does not count.
 * With `file` (local mode: stageReadsFile), the cache starts from the pages earlier stages on this machine kept there,
 * and leaves its own there as the process exits (saveReads): a repository's settings, writers and the
 * token's own login, which every stage start reads, answer 304 while unchanged. GitHub still answers every read.
 */
let STAGE_READS = null;
/**
 * The read cache a call goes through (rest): the caller's `cache`, else the stage's (keepStageReads), for every GET, a
 * raw read under its Accept included (readKey); none for a write, or for a read cut to its tail (`maxBytes`, a job log).
 */
export const readsFor = ({ method = "GET", cache = null, maxBytes = 0 }, stage = STAGE_READS) => (method === "GET" && !maxBytes ? (cache ?? stage ?? null) : null);
/**
 * Make `cache` the stage's (readsFor). With `file` (local mode, stageReadsFile), it starts from the pages the file
 * holds, and as the process exits the pages it read itself (`cache.read`: each that answered 200 or 304) go back into
 * it (saveReads).
 */
export function keepStageReads(cache, { file = null } = {}) {
  STAGE_READS = cache;
  if (!file) return cache;
  loadReads(file, cache);
  cache.read = new Set();
  process.once("exit", () => saveReads(file, cache));
  return cache;
}

/** The pages a kept read file holds, as [key, {etag, text, link}] in the order they were kept; [] when it cannot be read. */
export function readsIn(text) {
  try {
    const d = JSON.parse(text);
    return Array.isArray(d?.pages) ? d.pages.filter((e) => Array.isArray(e) && typeof e[0] === "string" && typeof e[1]?.etag === "string" && typeof e[1]?.text === "string") : [];
  } catch {
    return [];
  }
}

/** Load the pages of `file` (readsIn) into `cache`; a missing or unreadable file loads nothing. */
export function loadReads(file, cache) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const [k, v] of readsIn(text)) cache.set(k, v);
}

/** The most a kept read file holds, and the largest page it keeps: a page past it (a long timeline) is read again. */
export const READS_FILE_BYTES = 8 * 1024 * 1024;
export const READS_PAGE_BYTES = 512 * 1024;

/**
 * The pages to keep in the file (saveReads): those already there (`before`), then the process's own (`own`), each key
 * once at its latest place with the number of stages that read it (`stages`, one more for `own`), pages over
 * READS_PAGE_BYTES left out. While the whole passes `maxBytes`, the pages the fewest stages read go first, the oldest of
 * them first: one issue's or PR's pages before the repository's that every stage's start reads.
 */
export function keptPages(before, own, { maxBytes = READS_FILE_BYTES, pageBytes = READS_PAGE_BYTES } = {}) {
  const all = new Map();
  const add = ([k, v], more) => {
    const stages = (all.get(k)?.stages ?? 0) + more;
    all.delete(k);
    if (keptBytes(v) <= pageBytes) all.set(k, { etag: v.etag, text: v.text, link: v.link ?? null, stages: Math.max(stages, (Number(v.stages) || 0) + more) });
  };
  for (const e of before) add(e, 0);
  for (const e of own) add(e, 1);
  let bytes = [...all.values()].reduce((s, v) => s + keptBytes(v), 0);
  const order = [...all].map(([k, v], at) => ({ k, v, at })).sort((a, b) => a.v.stages - b.v.stages || a.at - b.at);
  for (const { k, v } of order) {
    if (bytes <= maxBytes) break;
    all.delete(k);
    bytes -= keptBytes(v);
  }
  return [...all];
}

/**
 * Leave the pages this process read (`cache.read`; every page of `cache` without one) over the file's current pages
 * (keptPages): a page another stage saved meanwhile stays, and one this process only loaded never overwrites it. Written
 * whole and renamed into place, owner-only, so a stage that reads it never sees half a file. A failure leaves the file as
 * it was.
 */
export function saveReads(file, cache) {
  try {
    let before = [];
    try {
      before = readsIn(readFileSync(file, "utf8"));
    } catch {
      before = [];
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    const own = [...cache].filter(([k]) => !cache.read || cache.read.has(k));
    writeFileSync(tmp, JSON.stringify({ pages: keptPages(before, own) }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // kept reads are only a saving: the next stage reads GitHub in full
  }
}

/** A kept page's rough size in bytes (its text and Link header, two bytes a character). */
const keptBytes = (v) => 2 * (String(v?.text ?? "").length + String(v?.link ?? "").length);

/**
 * How long a read cache keeps a page nobody reads: two of GitHub's rate-limit hours. A page read less often costs
 * one counted call when it is, and a spent limit, which answers no read for up to an hour, loses no page.
 */
export const READ_KEPT_MS = 2 * 60 * 60_000;

/**
 * rest's `cache` for a loop that runs for days (serve): each page read (200 or 304) in the last `keptMs`, so what a
 * loop no longer reads does not pile up; a stage, which ends within hours, keeps all of its own (Infinity). No bound on its size: a loop reads its pages in turn, so a cache smaller than
 * one turn drops each page just before it is read again, and GitHub counts every read.
 */
export class ReadCache extends Map {
  constructor({ now = Date.now, keptMs = READ_KEPT_MS } = {}) {
    super();
    this.keptMs = keptMs;
    this.now = now;
    this.at = new Map(); // key to when it was last read, the page read longest ago first
  }

  set(key, value) {
    const now = this.now();
    this.delete(key);
    super.set(key, value);
    this.at.set(key, now);
    for (const [k, at] of this.at) {
      if (now - at <= this.keptMs) break;
      this.delete(k);
    }
    return this;
  }

  delete(key) {
    this.at.delete(key);
    return super.delete(key);
  }

  clear() {
    this.at.clear();
    super.clear();
  }
}

/**
 * The repository's own Actions variables, {NAME: value}, or with `organization`, those shared with this repository.
 * One list call, 30 a page, conditional with `cache` (rest). A token without Variables: read (a local
 * fine-grained token made before it was asked for) gets 403 or 404: `{refused: status}`. Any other failure throws.
 * `deadlineAt`, `signal` and `noRateWait` bound the read as rest's do, so a caller's deadline holds for it too.
 */
export async function repositoryVariables(repo, { token, cache = null, deadlineAt = Infinity, signal = null, noRateWait = false, organization = false } = {}) {
  try {
    const kind = organization ? "organization-variables" : "variables";
    const list = await rest(`repos/${repo.full}/actions/${kind}?per_page=30`, { token, paginate: true, cache, deadlineAt, signal, noRateWait });
    return { vars: Object.fromEntries((list || []).filter((v) => v && typeof v.name === "string").map((v) => [v.name, String(v.value ?? "")])) };
  } catch (e) {
    const refused = variablesRefusal(e);
    if (refused) return { refused };
    throw e;
  }
}

/**
 * The status of a failed read of the repository's variables that says the token may not read them (403, 404, not a
 * rate limit): the workflow's values stand (repositoryVariables `{refused}`). null for any other failure, which fails
 * closed (local.mjs startVariablesStep): a 401 above all, a token that was refused, never falls back.
 */
export const variablesRefusal = (e) => ((e?.status === 403 || e?.status === 404) && !e.rateLimited ? e.status : null);

/**
 * The PENDULUM_* names among the organization variables shared with the repository (one list call, the local token's
 * Variables read), which Pendulum's variable layer does not take (inputs.mjs organizationVariablesLine); null when they
 * could not be listed (a repository a user owns has none to list).
 */
export async function organizationVariableNames(repo, { token } = {}) {
  const { vars } = await repositoryVariables(repo, { token, organization: true }).catch(() => ({}));
  return vars ? Object.keys(vars).map((n) => n.toUpperCase()).filter((n) => n.startsWith("PENDULUM_")).sort() : null;
}

/** Whether a GraphQL document is a mutation (its first operation keyword, comments aside): a create, never resent blindly. */
export const isMutation = (query) => /^mutation\b/.test(String(query).replace(/#[^\n]*/g, "").trim());

/** The keys of an error GitHub's GraphQL answers with that say what in the request it is about. */
const GRAPHQL_REASONS = ["type", "path", "locations", "extensions"];
/**
 * Whether a GraphQL answer says GitHub itself failed (#1836): every error is of its type INTERNAL, or holds only a
 * message in an answer with no data. One about the request says so: another `type` (NOT_FOUND, FORBIDDEN), or the
 * place in the query it refuses.
 */
const graphqlFailed = ({ data, errors }) => errors.every((e) => e?.type === "INTERNAL" || ((data ?? null) === null && !GRAPHQL_REASONS.some((k) => e?.[k] != null)));

/**
 * GitHub's GraphQL answer (`status`, `headers`, `data` its parsed JSON or null, `text`) as the GitHubError it is, or
 * null for an answer with no error. A failed status as rest's (rateLimitOf, askedWaitMs); an `errors` list with status
 * 500 when GitHub itself failed (graphqlFailed), so it is retried and waited out as one, else 0, rate limited when one
 * is RATE_LIMITED, which is a refusal: the operation did not run (`unsent`). Either's wait is GitHub's ask.
 */
export function graphqlError(status, headers, data, text) {
  if (status < 200 || status > 299) {
    const err = new GitHubError(`graphql failed (${status}): ${(data?.message || text).slice(0, 300)}`, status, text, { rateLimited: rateLimitOf(status, headers, data?.documentation_url), limitDoc: rateLimitDoc(data?.documentation_url), retryAfter: headers.has("retry-after") });
    const asked = transientError(err) ? askedWaitMs(headers, RETRY.now()) : null;
    if (asked !== null) err.waitMs = asked;
    return err;
  }
  if (!data?.errors?.length) return null;
  const err = new GitHubError(`graphql: ${data.errors.map((e) => e.message).join("; ")}`, graphqlFailed(data) ? 500 : 0, data, { rateLimited: data.errors.some((e) => e?.type === "RATE_LIMITED") });
  if (err.rateLimited) err.unsent = true;
  const asked = transientError(err) ? askedWaitMs(headers, RETRY.now()) : null;
  if (asked !== null) err.waitMs = asked;
  return err;
}

/**
 * GraphQL call with fetch; `variables` are passed as JSON. A query is retried like a REST read, and in a moment
 * (moment.mjs) asked once, as rest's GETs are; a mutation is retried like a
 * create (createAgain, with the caller's optional `landed`). `deadlineAt`, `noRateWait` and a 401's refresh as for rest.
 * `anyViewer`: a query whose answer is the same whoever asks, or whose caller can tell when it is not whole, so the App
 * may answer it (askApp). A query without it goes with the login: its answer can hold what only the asker sees
 * (`viewer*` and merge fields, a review not submitted yet), another repository's issues, or an organization's project.
 */
export async function graphql(query, variables = {}, { token, deadlineAt = Infinity, landed = null, noRateWait = false, signal = null, anyViewer = false, viaApp = false } = {}) {
  const url = graphqlUrl();
  if (anyViewer && !viaApp) {
    const ask = () => askApp(url, query, token, (app) => graphql(query, variables, { token: app, viaApp: true, deadlineAt, noRateWait: true, signal }));
    const got = await (sharesReads({ deadlineAt, noRateWait, signal }) ? askOnce(null, readKey(url, { raw: JSON.stringify(["either", query, variables]), token: tokenOf(token) }), ask) : ask());
    if (got) return structuredClone(got.value);
  }
  const quota = quotaKey(url, tokenOf(token));
  let sent = { token: null, at: 0 };
  const one = async () => {
    sent = { token: await currentToken(token), at: Date.now() };
    let res;
    try {
      res = await call(url, { method: "POST", write: isMutation(query), body: { query, variables }, token: sent.token, signal });
    } catch (e) {
      throw transportError("graphql", e, await fetchFailureCode(e, url));
    }
    const { r, text } = res;
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // not JSON
    }
    const err = graphqlError(r.status, r.headers, data, text);
    if (err) {
      await markSpent(err, quota, url, sent.token, r.headers);
      throw err;
    }
    const repo = data?.data?.repository;
    if (repo && reader && sameRepo(reader.repo, `${variables.owner}/${variables.name}`)) {
      if (repo.pullRequest) reader.denied.add(Number(repo.pullRequest.number ?? variables.n ?? variables.number));
      for (const pr of repo.pullRequests?.nodes ?? []) if (pr?.number) reader.denied.add(pr.number);
    }
    return { data: data?.data };
  };
  const again = isMutation(query) ? createAgain(landed) : async () => true;
  const ask = () => refreshedOn401("graphql", token, () => sent, () => withRetry("graphql", one, again, { deadlineAt, noRateWait, origin: new URL(url).origin, quota: viaApp ? null : quota, signal })).catch((e) => unanswered(e, viaApp));
  // Each caller of a query asked once in a moment (moment.mjs askOnce) gets an answer of its own to change.
  if (!isMutation(query) && sharesReads({ deadlineAt, noRateWait, signal })) return structuredClone((await askOnce(null, readKey(url, { raw: JSON.stringify([query, variables]), token: tokenOf(token) }), ask)).data);
  const res = await ask();
  return LANDED in res ? res[LANDED] : res.data;
}

// GitHub's characters for an owner (a managed user's login adds `_`) and a repository name (adds `.`).
const ALNUM = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
const OWNER_CHARS = new Set([...ALNUM, "-", "_"]);
const NAME_CHARS = new Set([...OWNER_CHARS, "."]);
/** Whether `s` is 1 to `max` characters, each one of `chars`. */
const within = (s, chars, max) => s.length > 0 && s.length <= max && [...s].every((c) => chars.has(c));

/**
 * A repository as `{owner, name, full}` from "OWNER/NAME", in GitHub's own name patterns only: an owner of letters,
 * digits, hyphens and underscores (a managed user's) starting with a letter or digit, and a name of letters, digits,
 * `.`, `_` and `-` that is not dots alone. Anything else (a third segment, `..`, a slash or space in a part) is refused,
 * so no name read from a setting or an event reaches an API path or a file path as anything but itself.
 */
export const repoOf = (full) => {
  const parts = String(full).split("/");
  const [owner = "", name = ""] = parts;
  const ok = parts.length === 2 && ALNUM.has(owner[0]) && within(owner, OWNER_CHARS, 39) && within(name, NAME_CHARS, 100) && name.replaceAll(".", "").length > 0;
  if (!ok) throw new Error(`--repo must be OWNER/NAME, got ${JSON.stringify(String(full))}`);
  return { owner, name, full: `${owner}/${name}` };
};

// ------------------------------------------------------------------ issues

// One tick or stage's display writes share GitHub's latest list. The facts it decided on stay as read.
const LABELS = Symbol("labels");
export const labelScope = (repo) => ({ ...repo, [LABELS]: { writes: 0, items: new Map() } });
export const labelsNow = (repo, number, shown) => repo?.[LABELS]?.items.get(number)?.labels ?? shown;

/** Capture before sending. A write answered meanwhile supersedes this request for its issue or PR alone. */
export function labelRequest(repo) {
  const scope = repo[LABELS];
  const sent = scope?.writes;
  const keep = (number, labels, write) => {
    if (!scope) return;
    const last = scope.items.get(number);
    if (last?.written > sent) labels = last.labels;
    scope.items.set(number, { labels, written: write ? ++scope.writes : last?.written });
  };
  return {
    read(item) {
      if (Array.isArray(item?.labels)) keep(item.number, item.labels, false);
      return item;
    },
    write(number, labels) {
      keep(number, labels, true);
      return labels;
    },
  };
}

export async function getIssue(repo, number, opts) {
  return labelRequest(repo).read(await rest(`repos/${repo.full}/issues/${number}`, opts));
}

/** recentlyClosedByLabel's `since` for a window opening at `from` (ms): the hour it falls in, so one URL an hour. */
export const closedSince = (from) => new Date(Math.floor(from / 3600_000) * 3600_000).toISOString();

/**
 * Issues with the label closed and updated in the last `hours` (for the Done reconcile). Its `since` is on the hour, so
 * the URL stays one for an hour and the read is conditional with the caller's `cache` (#1020: an unchanged list answers
 * 304, which the rate limit does not count); the hour's extra issues are left out here.
 */
export async function recentlyClosedByLabel(repo, label, hours, opts) {
  const from = Date.now() - hours * 3600_000;
  const since = closedSince(from);
  const { read } = labelRequest(repo);
  const items = await rest(`repos/${repo.full}/issues?state=closed&labels=${encodeURIComponent(label)}&since=${since}&per_page=100`, { ...opts, paginate: true });
  return (items || []).filter((i) => !i.pull_request && !(Date.parse(i.updated_at) < from)).map(read);
}

/**
 * The closed pull requests changed (`updated_at`) at or after `since`, newest change first: GitHub's list sorted by
 * update, page by page, ending at the first page that reaches back before `since` or is not full. Each page is a
 * conditional read (`opts.cache`).
 */
export async function closedPrsUpdatedSince(repo, since, opts) {
  const out = [];
  for (let page = 1; ; page += 1) {
    const items = (await rest(`repos/${repo.full}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`, opts)) || [];
    out.push(...items.filter((p) => Date.parse(p.updated_at) >= Date.parse(since)));
    if (items.length < 100 || Date.parse(items.at(-1).updated_at) < Date.parse(since)) return out;
  }
}

/**
 * The open issues among a `state=open` list's items, pull requests left out. GitHub's list can go on returning an issue
 * for minutes after it closed, with the item's own `state` already `closed` (#989), so each item's own state decides.
 */
export const openIssuesOf = (items) => (items || []).filter((i) => !i.pull_request && i.state === "open");

export async function listIssuesByLabel(repo, label, opts) {
  const { read } = labelRequest(repo);
  return openIssuesOf(await rest(`repos/${repo.full}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`, { ...opts, paginate: true })).map(read);
}

/**
 * The REST "blocked by" relations of an issue: each {number, state, repo, title, labels, closedAt, stateReason}, `repo`
 * the blocker's `owner/name`, which can be another repository's (logic.mjs issueRepo); the rest name it on a waiting
 * Objective (waiting-note.mjs). Any refusal throws, a rate limit (`e.rateLimited`) included: the caller
 * decides what it means (logic.mjs relationFacts, dependenciesRefused). Never "none" for a read that did not answer.
 */
export async function blockedByRelations(repo, number, opts) {
  const items = await rest(`repos/${repo.full}/issues/${number}/dependencies/blocked_by?per_page=100`, { ...opts, paginate: true });
  if (!Array.isArray(items)) throw Object.assign(new Error("blocked_by answered no list"), { status: 0 });
  return items.map((i) => ({ number: i.number, state: i.state, repo: issueRepo(i), title: i.title ?? null, labels: (i.labels || []).map((l) => (typeof l === "string" ? l : l?.name)), closedAt: i.closed_at ?? null, stateReason: i.state_reason ?? null }));
}

/** The ids one relations query names: GitHub's most for `nodes(ids:)`. */
const NODES_MAX = 100;
// The blockers' labels are a query of their own: asked for inside the first, GitHub counts them once per relation, at
// dozens of points where the two cost one each.
const RELATIONS_QUERY = "query($ids: [ID!]!) { nodes(ids: $ids) { ... on Issue { id blockedBy(first: 100, orderBy: {field: DEPENDENCY_ADDED_AT, direction: ASC}) { totalCount nodes { id number state stateReason(enableDuplicate: true) title closedAt repository { nameWithOwner } } } } } }";
const BLOCKER_LABELS_QUERY = "query($ids: [ID!]!) { nodes(ids: $ids) { ... on Issue { id labels(first: 100) { totalCount nodes { name } } } } }";

/**
 * The blocked-by relations of many issues at once (#1681), as steps (steps.mjs): `{read: "relations", ids}` for each
 * NODES_MAX of `issues` (as listed: `number`, `node_id`), then `{read: "labels", ids}` for the blockers they name, each
 * answered with the query's `nodes`. Returns a Map by issue number of the relations as blockedByRelations gives them.
 * An issue GitHub did not answer whole (no node, a blocker or its labels the token may not see, more than one page) is
 * left out, for blockedByRelations to read: unknown here, never none. So is one with another number of blockers than its
 * listing counts, with `counted` (blockedByRelationsAll).
 */
export function* relationsSteps(issues, { counted = false } = {}) {
  const chunks = function* (read, ids) {
    const byId = new Map();
    for (let i = 0; i < ids.length; i += NODES_MAX) for (const n of (yield { read, ids: ids.slice(i, i + NODES_MAX) }) ?? []) if (n?.id) byId.set(n.id, n);
    return byId;
  };
  const whole = (c) => Array.isArray(c?.nodes) && c.nodes.length === c.totalCount && c.nodes.every(Boolean);
  const read = yield* chunks("relations", issues.map((i) => i.node_id).filter(Boolean));
  const answered = issues.filter((i) => !counted || read.get(i.node_id)?.blockedBy?.totalCount === i.issue_dependencies_summary?.total_blocked_by).map((i) => ({ number: i.number, blockedBy: read.get(i.node_id)?.blockedBy })).filter((i) => whole(i.blockedBy));
  const labels = yield* chunks("labels", [...new Set(answered.flatMap((i) => i.blockedBy.nodes.map((b) => b.id)))]);
  return new Map(
    answered
      .filter((i) => i.blockedBy.nodes.every((b) => whole(labels.get(b.id)?.labels)))
      .map((i) => [i.number, i.blockedBy.nodes.map((b) => ({ number: b.number, state: b.state.toLowerCase(), repo: b.repository.nameWithOwner, title: b.title ?? null, labels: labels.get(b.id).labels.nodes.map((l) => l.name), closedAt: b.closedAt ?? null, stateReason: b.stateReason?.toLowerCase() ?? null }))]),
  );
}

/**
 * relationsSteps on GitHub: a point of the GraphQL quota for each query, and none of the core quota. An answer with
 * errors on some nodes keeps the rest. A query that fails (a host without the field, a refusal, a spent limit) answers
 * for no issue, with why on `note`: blockedByRelations reads each then. Where the App may answer (app-reads.mjs), a
 * blocker in another private repository can be missing from its answer, so the count of each issue's listing, which the
 * login read, must be the answer's.
 */
export async function blockedByRelationsAll(issues, opts, { note = log } = {}) {
  if (!issues.length) return new Map();
  const { token, noRateWait } = opts;
  try {
    const all = await drive(relationsSteps(issues, { counted: !!reader }), ({ read, ids }) =>
      graphql(read === "relations" ? RELATIONS_QUERY : BLOCKER_LABELS_QUERY, { ids }, { token, noRateWait, anyViewer: true }).then(
        (d) => d.nodes,
        (e) => (Array.isArray(e?.body?.data?.nodes) ? e.body.data.nodes : Promise.reject(e)),
      ),
    );
    for (const b of [...all.values()].flat()) noteWait({ kind: "issue", repo: b.repo, number: b.number, facts: { state: b.state, stateReason: b.stateReason, labels: b.labels } });
    return all;
  } catch (e) {
    note(`blocked-by relations: the one query for all of them failed (${String(e?.message || e).slice(0, 160)}); each issue's are read`);
    return new Map();
  }
}

const QUEUE_ENTRY = "mergeQueueEntry { state enqueuedAt position headCommit { oid } }";

/** What waitsNow asks of a wait of each kind (tick-reads.mjs noteWait): the facts of it a tick reads by GraphQL. */
const WAIT_FIELDS = {
  pull: `pullRequest(number: $n) { ${QUEUE_ENTRY} reviewThreads(first: 100) { totalCount nodes { isResolved } } }`,
  issue: "issue(number: $n) { state stateReason(enableDuplicate: true) labels(first: 100) { nodes { name } } }",
};

/** The merge queue entry's facts of a wait: `queued`, and the `entry` itself. */
const queueFacts = (e) => ({ queued: !!e, entry: e ? { state: e.state ?? null, enqueuedAt: e.enqueuedAt ?? null, position: e.position ?? null, head: e.headCommit?.oid ?? null } : null });

/** A wait's facts from WAIT_FIELDS' answer `d`, null when GitHub did not give it. A pull request with more threads than one page has them open `null`: not known. */
export function waitFacts(kind, d) {
  if (!d) return null;
  if (kind === "issue") return { state: d.state.toLowerCase(), stateReason: d.stateReason?.toLowerCase() ?? null, labels: d.labels.nodes.map((l) => l.name) };
  const { totalCount: total, nodes } = d.reviewThreads;
  return { ...queueFacts(d.mergeQueueEntry), threads: { total, open: nodes.length === total ? nodes.filter((t) => !t.isResolved).length : null } };
}

/** One query for all of `waits` (tick-reads.mjs noteWait), `w0` the first one's repository. */
export function waitsQuery(waits) {
  const variables = {};
  const parts = waits.map(({ kind, repo, number }, i) => {
    const [owner, name] = repo.split("/");
    Object.assign(variables, { [`o${i}`]: owner, [`r${i}`]: name, [`n${i}`]: number });
    return `w${i}: repository(owner: $o${i}, name: $r${i}) { of: ${WAIT_FIELDS[kind].replace("$n", `$n${i}`)} }`;
  });
  return { query: `query(${waits.map((_, i) => `$o${i}: String!, $r${i}: String!, $n${i}: Int!`).join(", ")}) { ${parts.join(" ")} }`, variables };
}

/** The facts of `waits` as GitHub has them now, in their order, in one GraphQL request, made once with no retry or wait. */
export async function waitsNow(waits, { token }) {
  const { query, variables } = waitsQuery(waits);
  const d = await graphql(query, variables, { token, noRateWait: true, deadlineAt: Date.now() });
  return waits.map(({ kind }, i) => waitFacts(kind, d?.[`w${i}`]?.of));
}

const WATCH_QUERY = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { number state updatedAt comments { totalCount } labels(first: 100) { totalCount nodes { name } } blockedBy(first: 100) { totalCount nodes { number state repository { nameWithOwner } } } } } }";

/**
 * WATCH_QUERY's issue as REST gives the fields a stage's watch decides on (stop.mjs stopCause, objectiveReader;
 * noteIssueRead), its blockers on it (`blockedBy`), or null when GitHub did not answer it whole (no issue, a label or
 * blocker the token may not see, more than one page): unknown here, never none.
 */
export function watchedIssue(i) {
  const whole = (c) => Array.isArray(c?.nodes) && c.nodes.length === c.totalCount && c.nodes.every(Boolean);
  if (!i?.state || !Number.isInteger(i.comments?.totalCount) || !whole(i.labels) || !whole(i.blockedBy)) return null;
  return { number: i.number, state: i.state.toLowerCase(), updated_at: i.updatedAt, comments: i.comments.totalCount, labels: i.labels.nodes.map((l) => ({ name: l.name })), blockedBy: i.blockedBy.nodes.map((b) => ({ number: b.number, state: b.state.toLowerCase(), repo: b.repository.nameWithOwner })) };
}

/**
 * A stage's own issue as its watch reads it every minute, blockers included, for one GraphQL point and none of the core
 * quota (#1688). REST's pages of the two are charged at nearly every read though nothing the watch looks for changed:
 * the issue's carries the `updated_at` each edit of the stage's own progress comment moves, and the blockers' the
 * repository's `pushed_at`. The query goes once, with no retry or wait; unanswered or not whole (watchedIssue), REST's
 * read of the issue decides, so a spent GraphQL quota hides no stop.
 */
export async function readWatched(repo, number, opts) {
  const { read } = labelRequest(repo);
  const d = await graphql(WATCH_QUERY, { owner: repo.owner, name: repo.name, number }, { token: opts.token, noRateWait: true, deadlineAt: Date.now() }).catch(() => null);
  const issue = watchedIssue(d?.repository?.issue);
  if (!issue) return getIssue(repo, number, opts);
  noteIssueRead(`repos/${repo.full}/issues/${number}`, issue);
  return read({ ...issue, repository_url: `${API()}/repos/${repo.full}` });
}

export async function addLabels(repo, number, labels, opts) {
  return labelRequest(repo).write(number, await rest(`repos/${repo.full}/issues/${number}/labels`, { ...opts, method: "POST", body: { labels } }));
}

export async function removeLabel(repo, number, label, opts) {
  const { write } = labelRequest(repo);
  try {
    const labels = await rest(`repos/${repo.full}/issues/${number}/labels/${encodeURIComponent(label)}`, { ...opts, method: "DELETE" });
    return write(number, labels);
  } catch (e) {
    if (e.status !== 404) throw e;
    const shown = labelsNow(repo, number);
    write(number, shown && labelNames(shown).filter((l) => l !== label));
  }
}

export async function ensureLabel(repo, name, color, description, opts) {
  try {
    const had = await rest(`repos/${repo.full}/labels/${encodeURIComponent(name)}`, opts);
    // One GitHub made bare (a label added to an issue before setup ran) gets its description and colour.
    if (description && !had?.description) await rest(`repos/${repo.full}/labels/${encodeURIComponent(name)}`, { ...opts, method: "PATCH", body: { description, color } });
    return false;
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  await rest(`repos/${repo.full}/labels`, { ...opts, method: "POST", body: { name, color, description } });
  return true;
}

/**
 * The issue types `repo`'s owner has (issue-meta.mjs issueTypesOf): an organization's enabled ones; none for a user
 * account, whose GET orgs/{owner}/issue-types answers 404.
 */
export async function ownerIssueTypes(repo, opts) {
  try {
    return issueTypesOf(await rest(`orgs/${repo.owner}/issue-types`, opts));
  } catch (e) {
    if (e?.status === 404) return [];
    // A token without the organization's read: a type is still required, and GitHub's answer to the filing decides it.
    if (e?.status === 403) return null;
    throw e;
  }
}

/**
 * File one issue on `repo` (#918): its `labels` (its one priority among them, issue-meta.mjs PRIORITIES), each made first
 * where the repository lacks it, and its native `type` when given (`pendulum file-issue`). Returns GitHub's answer,
 * the issue as filed.
 */
export async function fileIssue(repo, { title, body, labels = [], type = null }, opts) {
  for (const name of labels) await ensureLabel(repo, name, "ededed", "", opts);
  return rest(`repos/${repo.full}/issues`, { ...opts, method: "POST", body: { title, body, labels, ...(type ? { type } : {}) } });
}

/**
 * One of Pendulum's own record issues (the sandbox image's, image.mjs; the account holds', route-holds.mjs), or null: the
 * oldest issue Pendulum's own login opened with the exact `title`. The `label` is only a hint (the first, cheap query);
 * without it, Pendulum's own issues are searched by creator (every page of them), unless `fallback` is false: then the
 * label's one query alone. On Actions the issue must be locked, as Pendulum leaves it, so an unlocked one (Pendulum's, but
 * not the record's) is not trusted. As steps (steps.mjs): `{read: "issues", creator, label}`, the issues Pendulum's own
 * login (`creator`) opened, oldest first, with `label` (its one page), else (`label` null) every page of them; none
 * without a login.
 */
export function* recordIssueSteps({ label, title }, { actions = process.env.GITHUB_ACTIONS === "true", fallback = true } = {}) {
  const self = selfLogin();
  if (!self) return null;
  const ok = (i) => !i.pull_request && isSelf(i) && i.title === title && (!actions || i.locked === true);
  for (const labelled of [label, ...(fallback ? [null] : [])]) {
    const found = ((yield { read: "issues", creator: self, label: labelled }) || []).filter(ok).sort((a, b) => a.number - b.number)[0];
    if (found) return found;
  }
  return null;
}

/** The read of a recordIssueSteps step. */
export const recordIssueRead = (repo, opts) => ({ creator, label }) => rest(`repos/${repo.full}/issues?creator=${encodeURIComponent(creator)}&state=all&sort=created&direction=asc&per_page=100${label ? `&labels=${encodeURIComponent(label)}` : ""}`, { ...opts, paginate: !label });

/**
 * Open one of Pendulum's own record issues (recordIssueSteps): `label` made when absent, the issue opened with `title` and
 * `body`, then closed and locked, so it neither shows among open issues nor takes comments. Returns its number. Locked
 * is part of what makes it Pendulum's record on Actions: a failed close or lock throws, its error carrying the issue
 * opened (`issue`) for the caller to clean up.
 */
export async function openRecordIssue(repo, { label, color, description, title, body }, opts) {
  await ensureLabel(repo, label, color, description, opts);
  const issue = (await rest(`repos/${repo.full}/issues`, { ...opts, method: "POST", body: { title, body, labels: [label] } })).number;
  try {
    await rest(`repos/${repo.full}/issues/${issue}`, { ...opts, method: "PATCH", body: { state: "closed", state_reason: "completed" } });
    await rest(`repos/${repo.full}/issues/${issue}/lock`, { ...opts, method: "PUT", body: { lock_reason: "resolved" } });
  } catch (e) {
    throw Object.assign(e, { issue });
  }
  return issue;
}

// The comments of the issue a stage process runs on (#1021), read once and kept current from the answers to its own
// writes (rest: noteCommentWrite), so a listing between two reads of the issue costs no call. Read again (`list` null)
// at a read of the issue that shows any change since GitHub's last listing (noteIssueRead: another count, or an update
// newer than the newest comment listed), its own writes included: the issue's update time cannot tell another's edit
// from a later write of its own, so a stage that writes lists once a watch read at most. `known` is that listing's
// newest update; a write of its own never moves it. A read that must see what arrived meanwhile (a merge's, an exit
// record's read-and-write) asks `fresh`. Keyed by issueKey.
const MIRRORS = new Map();
const issueKey = (full, n) => `${String(full).toLowerCase()}#${Number(n)}`;
const stampOf = (c) => Date.parse(c?.updated_at) || 0;

/** Keep issue `number`'s comments in this process from its next listing on (a stage's own issue, #1021). */
export function mirrorComments(repo, number) {
  MIRRORS.set(issueKey(repo.full, number), { list: null, known: 0, writes: 0, cache: new Map() });
}

/** Issue `number`'s mirror, `{list, known, writes}` (`list` null until read, or once dropped), or undefined when none is kept. */
export const keptComments = (repo, number) => MIRRORS.get(issueKey(repo.full, number));

/** Stop keeping issue `number`'s comments (tests; a process that moves on). */
export function unmirrorComments(repo, number) {
  MIRRORS.delete(issueKey(repo.full, number));
}

/**
 * The mirror's whole decision on an answer GitHub gave this process (#1021): `{method, path, data, status}`. A comment
 * posted on a mirrored issue is added; one edited (REST or GraphQL) is replaced; one deleted, or answered 404 to an edit
 * or delete, is taken out. An edit of a comment the mirror lacks drops the copy: it was not current.
 */
export function noteCommentWrite({ method, path, data = null, status = 200 }) {
  const seg = String(path).split("?")[0].replace(/^\/+/, "").split("/");
  if (seg[0] !== "repos" || seg[3] !== "issues") return;
  const full = `${seg[1]}/${seg[2]}`.toLowerCase();
  if (method === "POST" && seg[5] === "comments" && seg.length === 6 && status < 300) {
    const m = MIRRORS.get(issueKey(full, seg[4]));
    if (!m) return;
    m.writes += 1;
    if (m.list && data && Number.isInteger(data.id)) m.list = [...m.list.filter((c) => c.id !== data.id), data];
    return;
  }
  if (seg[4] !== "comments" || seg.length !== 6 || !(method === "PATCH" || method === "DELETE")) return;
  const id = Number(seg[5]);
  for (const [key, m] of MIRRORS) {
    if (!key.startsWith(`${full}#`)) continue;
    // A listing read while this landed may lack it, whichever issue it is on: not kept (listComments).
    m.writes += 1;
    if (!m.list) continue;
    const at = m.list.findIndex((c) => c.id === id);
    if (method === "DELETE" || status === 404) {
      if (at >= 0) m.list = m.list.filter((c) => c.id !== id);
    } else if (at >= 0 && data && typeof data.body === "string") {
      m.list = m.list.map((c) => (c.id === id ? { ...c, ...data } : c));
    } else if (status < 300 && String(data?.issue_url ?? "").toLowerCase().endsWith(`/repos/${full}/issues/${key.split("#")[1]}`)) {
      // An edit of a comment of this issue the copy did not hold: the copy was not current.
      m.list = null;
    }
  }
}

/**
 * A read of an issue (`data`, GET repos/O/N/issues/I) against its mirror (#1021): a count of comments other than the
 * kept one's, or an update newer than any this process knows of (a comment, a label or an edit it did not make), drops
 * the copy, so the next listing reads them again.
 */
export function noteIssueRead(path, data) {
  const seg = String(path).split("?")[0].replace(/^\/+/, "").split("/");
  if (seg.length !== 5 || seg[0] !== "repos" || seg[3] !== "issues" || !data || typeof data !== "object") return;
  const m = MIRRORS.get(issueKey(`${seg[1]}/${seg[2]}`, seg[4]));
  if (!m?.list) return;
  if (data.comments !== m.list.length || stampOf(data) > m.known) m.list = null;
}

/**
 * An issue's or PR's comments, oldest first, their authors' push access verified for trustedAuthor (verifyAuthors).
 * A mirrored issue's (mirrorComments) come from its kept copy once read; `fresh: true` reads them from GitHub whatever
 * is kept. `opts.authors`: the options those permission reads go with when the list itself is read with another token
 * (the Actions job's, dispatch.mjs #1023, which may not read permissions).
 */
export async function listComments(repo, number, opts) {
  const m = MIRRORS.get(issueKey(repo.full, number));
  if (m?.list && !opts?.fresh) return verifyAuthors(repo, m.list.slice(), opts?.authors ?? opts);
  const writes = m?.writes;
  const list = (await rest(`repos/${repo.full}/issues/${number}/comments?per_page=100`, { ...opts, ...(m ? { cache: m.cache } : {}), paginate: true })) || [];
  // A write of this process's that landed while the list was read may be missing from it: kept only when none did.
  if (m && m.writes === writes) {
    m.list = list.slice();
    m.known = Math.max(0, ...list.map(stampOf));
  }
  return verifyAuthors(repo, list, opts?.authors ?? opts);
}

/**
 * Whether `c` is Pendulum's own to edit, with a writer as fallback while its login is unknown.
 */
export const ownComment = (c) => (selfLogin() ? ownRecord(c) : trustedAuthor(c));

/** Only our own comment, with the marker on its first line. Anyone can paste the marker into theirs. */
export async function markedComment(repo, number, mark, opts) {
  return (await listComments(repo, number, opts)).find((c) => ownComment(c) && c.body?.startsWith(mark));
}

/**
 * The whole comment to write, or null when unchanged. `head`: Pendulum's own text
 * after the marker on its first line (the plan comment's record, handoff.mjs planTextMarker), or a function making it
 * from the head the comment has now (null with no comment).
 */
export function commentChange(existing, mark, body, head = "") {
  const now = existing ? /^[^\n]*/.exec(existing.body)[0].slice(mark.length).replace(/\r$/, "") : null;
  if (typeof head === "function") head = head(now);
  const text = `${mark}${head}\n${body}`;
  return existing?.body === redactSecrets(text) ? null : text;
}

/** Post or edit the marked comment, returning it as read when it already says exactly that. */
export async function upsertComment(repo, number, mark, body, opts, { head } = {}) {
  let existing = await markedComment(repo, number, mark, opts);
  if (edits.has(existing?.id)) {
    // What was read may be older than this process's edit under way.
    await edits.get(existing.id).catch(() => {});
    existing = await markedComment(repo, number, mark, { ...opts, fresh: true });
  }
  const text = commentChange(existing, mark, body, head);
  if (text === null) return existing;
  if (!existing) return rest(`repos/${repo.full}/issues/${number}/comments`, { ...opts, method: "POST", body: { body: text } });
  return rest(`repos/${repo.full}/issues/comments/${existing.id}`, { ...opts, method: "PATCH", body: { body: text } });
}

// --------------------------------------------------------------------- PRs

/**
 * Whether PR `pr`'s head branch lives in the repository it targets (#1375), by the two repositories' ids, as report.mjs
 * reads a branch's PRs: a rename or a name's case changes no id. GitHub's `pulls?head=OWNER:BRANCH` lists PRs from every
 * repository OWNER owns with that branch name, so a lookup by branch keeps only these: a PR from another repository is
 * never taken for Pendulum's. A head repository deleted since (null) is not this one.
 */
export const headInRepo = (pr) => pr?.head?.repo?.id != null && pr.head.repo.id === pr.base?.repo?.id;
/** A `pulls?head=` list of a repository's PRs as GitHub returned it, cut to those whose head is in it (headInRepo), in its order. */
export const ownHeadPrs = (list) => (Array.isArray(list) ? list.filter(headInRepo) : []);

/** The open PR from branch `head` of `repo` itself (ownHeadPrs), or null. */
export async function findPr(repo, head, opts) {
  return labelRequest(repo).read(ownHeadPrs(await rest(`repos/${repo.full}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${head}`)}&per_page=10`, opts))[0] ?? null);
}

export async function getPr(repo, number, opts) {
  return labelRequest(repo).read(await rest(`repos/${repo.full}/pulls/${number}`, opts));
}

/** Queue membership at the PR head, never the queue's synthetic merge commit. */
const QUEUE_FIELDS = "number state isDraft headRefOid isInMergeQueue mergeStateStatus";

/**
 * The repository's open PRs by number. A tick asks for prUnchanged's fields on the first page (one GraphQL
 * point) and reads any other PR itself. A standalone merge pass (`order`) has no tick's PR listing, so this
 * replaces its REST listing, every page, with the branch and labels the order needs.
 */
export async function openPrStates(repo, opts, { order = false } = {}) {
  const fields = order ? "headRefName headRepository { nameWithOwner } labels(first: 100) { totalCount nodes { name } }" : "updatedAt baseRefOid baseRefName mergeable";
  const states = new Map();
  let after = null;
  do {
    const d = await graphql(`query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { pullRequests(states: OPEN, first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${QUEUE_FIELDS} ${fields} } } } }`, { owner: repo.owner, name: repo.name, after }, opts);
    const page = d.repository.pullRequests;
    for (const p of page.nodes) if (p) states.set(p.number, p);
    after = order && page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return states;
}

/**
 * Whether `pr`, a PR as REST gave it, is still as GitHub has it now (`now`, openPrStates). GitHub moves `updated_at` for
 * its title, text, labels, reviews and comments; its commits, base and whether it merges are compared themselves. The
 * page's ETag cannot say this: the PR's page carries the repository's own `pushed_at`, so a push to any branch changes
 * every PR's (#1681). One GitHub is still working out (`UNKNOWN`) is never unchanged.
 */
export const prUnchanged = (pr, now) =>
  !!pr && !!now && pr.state === "open" && pr.updated_at === now.updatedAt && pr.draft === now.isDraft && pr.head?.sha === now.headRefOid && pr.base?.sha === now.baseRefOid && pr.base?.ref === now.baseRefName && pr.mergeable === { MERGEABLE: true, CONFLICTING: false }[now.mergeable] && pr.mergeable_state !== "unknown" && pr.mergeable_state === now.mergeStateStatus?.toLowerCase();

/** PR `number` as `opts.cache` keeps its last read, when that is how GitHub has it now (prUnchanged); else null. */
async function keptPr(repo, number, opts, now) {
  if (!now || !opts.cache) return null;
  const url = `${API()}/repos/${repo.full}/pulls/${number}`;
  const token = await currentToken(opts.token);
  const kept = opts.cache.get(readKey(url, { token }));
  const pr = kept ? JSON.parse(kept.text) : null;
  if (!prUnchanged(pr, now)) return null;
  notePage({ url, accept: JSON_ACCEPT, token, etag: kept.etag });
  return pr;
}

/**
 * The PR once GitHub has worked out whether it still merges. Right after a sibling merges its state is `unknown`
 * for a few seconds (the read starts the computation); a decision on that would miss the conflict, and on Actions
 * nothing else wakes the dispatcher. Gives up after `tries` and returns the last answer. With `now` (openPrStates' of
 * it), the copy `opts.cache` keeps is the answer while it is still current (keptPr).
 */
export async function getPrSettled(repo, number, opts, { tries = 6, waitMs = 2500, now = null } = {}) {
  let pr = (await keptPr(repo, number, opts, now)) ?? (await getPr(repo, number, opts));
  for (let i = 1; i < tries && pr && !pr.merged && pr.state === "open" && (pr.mergeable === null || pr.mergeable_state === "unknown"); i += 1) {
    goingQuiet();
    await waitOut(() => new Promise((r) => setTimeout(r, waitMs)));
    pr = await getPr(repo, number, opts);
  }
  return pr;
}

export async function createPr(repo, { head, base, title, body, draft }, opts) {
  return labelRequest(repo).read(await rest(`repos/${repo.full}/pulls`, { ...opts, method: "POST", body: { head, base, title, body, draft: !!draft } }));
}

/** Change a PR's title or body. */
export async function updatePr(repo, number, fields, opts) {
  return labelRequest(repo).read(await rest(`repos/${repo.full}/pulls/${number}`, { ...opts, method: "PATCH", body: fields }));
}

/** A reply in a review comment's thread. */
export async function postReply(repo, number, commentId, body, opts) {
  return rest(`repos/${repo.full}/pulls/${number}/comments/${commentId}/replies`, { ...opts, method: "POST", body: { body } });
}

/**
 * A PR's diff as GitHub shows it (the head against its merge base with the base), for a PR of any size: GitHub's own
 * diff media type refuses one over 300 files (406). `diffOf(base, head)` makes it from local history (a three-dot
 * diff: no file limit); without it, or when it fails, it is made from the paginated files API, which lists at most
 * 3000 files and leaves out the patch of a file too large for it. Returns {text, source: "history" | "files",
 * historyError, unlisted (files the API left out), unpatched (files it lists with changes but no patch)}.
 */
export async function prDiff(repo, pr, opts, { diffOf = null } = {}) {
  let historyError = diffOf ? "" : "no local history";
  if (diffOf) {
    try {
      return { text: String(await diffOf(pr.base.sha, pr.head.sha)), source: "history", historyError: "", unlisted: 0, unpatched: 0 };
    } catch (e) {
      historyError = String(e?.message || e).slice(0, 200);
    }
  }
  const files = (await rest(`repos/${repo.full}/pulls/${pr.number}/files?per_page=100`, { ...opts, paginate: true })) || [];
  return { text: filesDiff(files), source: "files", historyError, unlisted: Math.max(0, (Number(pr.changed_files) || 0) - files.length), unpatched: unpatchedFiles(files) };
}

/**
 * Convert to draft or mark ready: GraphQL is the only API for it. It sets an end state, so one GitHub fails for now (a
 * 5xx, a cut connection) is sent again within the call unless the PR, read again, already stands as wanted (`landed`,
 * createAgain).
 */
export async function setDraft(repo, number, draft, opts) {
  const pr = await getPr(repo, number, opts);
  if (!!pr.draft === !!draft) return;
  const mutation = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  await graphql(`mutation($id: ID!) { ${mutation}(input: {pullRequestId: $id}) { pullRequest { isDraft } } }`, { id: pr.node_id }, { ...opts, landed: draftLanded(draft, () => getPr(repo, number, opts)) });
}

/** setDraft's `landed`: whether the PR, read again (`read`), stands as wanted (`draft`); null sends the mutation again. */
export const draftLanded = (draft, read) => async () => (!!(await read()).draft === !!draft ? true : null);

/**
 * Mark the PR ready for review (delivered) and return it as it now stands, `draft: false`: a Block later in the same exit
 * then says the PR was delivered (session.mjs applyExit), never that it is a draft with what exists.
 */
export async function markReady(repo, pr, opts) {
  if (pr.draft) await setDraft(repo, pr.number, false, opts);
  return { ...pr, draft: false };
}

export async function requestReviewers(repo, number, reviewers, opts) {
  // GitHub refuses a review request to the PR's own author (a local run opens PRs as the developer, who is also notify).
  const author = (await getPr(repo, number, opts).catch(() => null))?.user?.login?.toLowerCase();
  reviewers = reviewers.filter((r) => r && r.toLowerCase() !== author);
  if (!reviewers.length) return;
  await rest(`repos/${repo.full}/pulls/${number}/requested_reviewers`, { ...opts, method: "POST", body: { reviewers } });
}

/** A PR's line comments, their authors' push access verified for trustedAuthor (verifyAuthors). */
export async function listReviewComments(repo, number, opts) {
  return verifyAuthors(repo, (await rest(`repos/${repo.full}/pulls/${number}/comments?per_page=100`, { ...opts, paginate: true })) || [], opts);
}

/** A PR's reviews, their authors' push access verified for trustedAuthor (verifyAuthors). */
export async function listReviews(repo, number, opts) {
  return verifyAuthors(repo, (await rest(`repos/${repo.full}/pulls/${number}/reviews?per_page=100`, { ...opts, paginate: true })) || [], opts);
}

/**
 * The issue events a timeline read may hold before issueTimeline looks for more. GitHub gives a fine-grained token or an
 * App only an issue's oldest events (310, measured on two issues in December 2026) and says nothing of the rest: a label
 * put on after them is not there. Its comments and cross-references all come, and a `gh` login gets everything.
 */
const EVENTS_SHOWN = 300;
/**
 * The kinds of event read past that cut: the event as REST names it, GraphQL's type, where it occurs (an issue, a PR) and
 * its own fields. GraphQL has the same cut, over all the kinds one list asks for, so each kind is a list of its own.
 */
const LATER_EVENTS = [
  ["labeled", "LabeledEvent", "both", "label { name }"],
  ["unlabeled", "UnlabeledEvent", "both", "label { name }"],
  ["closed", "ClosedEvent", "both", ""],
  ["reopened", "ReopenedEvent", "both", ""],
  ["renamed", "RenamedTitleEvent", "both", "previousTitle currentTitle"],
  ["blocked_by_added", "BlockedByAddedEvent", "Issue", "blockingIssue { number repository { nameWithOwner } }"],
  ["blocked_by_removed", "BlockedByRemovedEvent", "Issue", "blockingIssue { number repository { nameWithOwner } }"],
  ["convert_to_draft", "ConvertToDraftEvent", "PullRequest", ""],
  ["ready_for_review", "ReadyForReviewEvent", "PullRequest", ""],
  ["added_to_merge_queue", "AddedToMergeQueueEvent", "PullRequest", ""],
  ["removed_from_merge_queue", "RemovedFromMergeQueueEvent", "PullRequest", ""],
  ["review_dismissed", "ReviewDismissedEvent", "PullRequest", "previousReviewState review { fullDatabaseId } pullRequestCommit { commit { oid } }"],
].map(([event, type, on, fields]) => ({ event, type, on: on === "both" ? ["Issue", "PullRequest"] : [on], fields, before: null }));

/** An issue event's number, REST's `id`, from its node id: the last eight bytes. GraphQL gives it nowhere else. */
const eventNumber = (nodeId) => {
  const bytes = Buffer.from(nodeId.slice(nodeId.indexOf("_") + 1), "base64url");
  return Number(bytes.readBigUInt64BE(bytes.length - 8));
};
/** A GraphQL timeline event in the shape REST gives it. */
const asRestEvent = (event, x) => ({
  id: eventNumber(x.id),
  node_id: x.id,
  event,
  created_at: x.createdAt,
  actor: x.actor ? actorUser(x.actor) : null,
  ...(x.label ? { label: { name: x.label.name } } : {}),
  ...(event === "renamed" ? { rename: { from: x.previousTitle, to: x.currentTitle } } : {}),
  ...(x.blockingIssue ? { blocked_by: { number: x.blockingIssue.number, repository: { full_name: x.blockingIssue.repository.nameWithOwner } } } : {}),
  ...(event === "review_dismissed" ? { dismissed_review: { state: x.previousReviewState, review_id: Number(x.review?.fullDatabaseId), dismissal_commit_id: x.pullRequestCommit?.commit.oid ?? null } } : {}),
});

/** Whether a GraphQL answer's errors are all of blockers this reader may not see: any other may have cut the rest short. */
// eslint-disable-next-line pendulum/no-text-match -- an error's path is a list of the query's own field names
export const onlyBlockersUnseen = (body) => !!body?.data && !!body.errors?.length && body.errors.every((x) => x.path?.includes("blockingIssue"));

/**
 * The issue's or PR's events of LATER_EVENTS from `since` (ms) on, through GraphQL, in REST's shape. Read from the newest
 * back: GraphQL's own `since` filters a page after it is cut, so a kind with over a hundred events loses its newest.
 * An event naming a blocker this reader may not see comes back empty with an error, and the rest stand; any other error throws.
 */
export async function eventsAfter(repo, number, since, opts) {
  const found = [];
  for (let owed = LATER_EVENTS; owed.length; ) {
    const lists = (on) => owed.filter((k) => k.on.includes(on)).map((k) => `${k.event}: timelineItems(last: 100, before: ${JSON.stringify(k.before)}, itemTypes: [${k.type.replace(/(?<!^)[A-Z]/g, "_$&").toUpperCase()}]) { pageInfo { hasPreviousPage startCursor } nodes { ... on ${k.type} { id createdAt actor { __typename login ... on User { databaseId } ... on Bot { databaseId } } ${k.fields} } } }`);
    const on = ["Issue", "PullRequest"].map((t) => [t, lists(t)]).filter(([, l]) => l.length).map(([t, l]) => `... on ${t} { ${l.join(" ")} }`);
    const d = await graphql(`query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { issueOrPullRequest(number: $n) { ${on.join(" ")} } } }`, { owner: repo.owner, name: repo.name, n: Number(number) }, { ...opts, anyViewer: true }).catch((e) => (onlyBlockersUnseen(e?.body) ? e.body.data : Promise.reject(e)));
    const got = d?.repository?.issueOrPullRequest;
    if (!got) throw new Error(`#${number}'s later events could not be read`);
    owed = owed.flatMap((k) => {
      const list = got[k.event];
      const nodes = (list?.nodes ?? []).filter(Boolean);
      const wanted = nodes.filter((x) => Date.parse(x.createdAt) >= since);
      found.push(...wanted.map((x) => asRestEvent(k.event, x)));
      return list?.pageInfo.hasPreviousPage && wanted.length === nodes.length ? [{ ...k, before: list.pageInfo.startCursor }] : [];
    });
  }
  return found;
}

/** An issue event names a commit or null; a comment, a review, a cross-reference and a commit have no such field. */
const issueEvents = (timeline) => timeline.filter((e) => e.commit_url !== undefined);
/** From when (ms) GitHub may have left events out of timeline `shown` (EVENTS_SHOWN), or null when it is short enough to be whole. */
export function eventsCutAt(shown) {
  const events = issueEvents(shown);
  return events.length < EVENTS_SHOWN ? null : Date.parse(events.at(-1).created_at);
}

/** Timeline `shown` with the events of `found` (eventsAfter) it does not hold put in their places. */
export function withLaterEvents(shown, found) {
  const have = new Set(issueEvents(shown).map((e) => e.id));
  const later = found.filter((e) => !have.has(e.id)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
  // What was shown keeps its order: a commit's own date may be older than what stands before it.
  let at = 0;
  const placed = shown.map((e) => ({ e, at: (at = Math.max(at, Date.parse(e.created_at ?? e.submitted_at) || 0)) }));
  return [...placed, ...later.map((e) => ({ e, at: Date.parse(e.created_at) }))].sort((a, b) => a.at - b.at).map((x) => x.e);
}

/**
 * An issue's or PR's timeline as REST gives it, oldest first, with the events GitHub keeps from this reader on a long one
 * (EVENTS_SHOWN). A read of a timeline goes through here, or page by page through report.mjs timelineReads. Throws when
 * either read fails.
 */
export async function issueTimeline(repo, number, opts) {
  const shown = (await rest(`repos/${repo.full}/issues/${number}/timeline?per_page=100`, { ...opts, paginate: true })) || [];
  const cut = eventsCutAt(shown);
  return cut === null ? shown : withLaterEvents(shown, await eventsAfter(repo, number, cut, opts));
}

/** An issue's or PR's timeline (label events and comments), its commenters' push access verified for trustedAuthor (verifyAuthors, with `opts.authors` as listComments). */
export async function listTimeline(repo, number, opts) {
  return verifyAuthors(repo, await issueTimeline(repo, number, opts), opts?.authors ?? opts);
}

/**
 * Post a comment-only review. GitHub refuses the whole review (422) for one line comment it cannot place: on a file its
 * files API lists without a patch, or on a line outside the patch. So each comment is first fitted to the PR's file
 * listing (logic.mjs fitToFiles): one GitHub cannot take moves to a line it can, with a note naming the finding's own
 * file and line, and stays a line comment the answer pass reads. Only with no line anywhere to take it does a comment
 * go in the review body. When GitHub still answers 422, the review is posted once more with every comment in the body,
 * under markers the answer pass reads (session.mjs unaddressedReviewComments), so no review and no finding is lost.
 * A post GitHub answers 5xx, or whose connection is cut, is looked for before it goes again (reviewLanded), so a review
 * GitHub made before failing is not posted twice (#1338).
 * Returns {review, inline, moved, inBody, retried (the status that made it retry, or 0), sent (the line comments as sent)}.
 */
export async function postReview(repo, number, { body, comments, commitId }, opts) {
  return drive(postReviewSteps({ number, body, comments }), (s) =>
    s.read === "files" ? rest(`repos/${repo.full}/pulls/${number}/files?per_page=100`, { ...opts, paginate: true }).then((f) => f || []) : rest(`repos/${repo.full}/pulls/${number}/reviews`, { ...opts, method: "POST", body: { event: "COMMENT", body: s.body, comments: s.comments.map(reviewComment), ...(commitId ? { commit_id: commitId } : {}) }, landed: reviewLanded(repo, number, { body: s.body, commitId }, opts) }),
  );
}

/**
 * postReview's `landed` for one post: a read of the PR's reviews that finds one submitted since just before the post (on
 * GitHub's clock, less CLOCK_SKEW_MS), on `commitId` when given, with the body sent (landedReview).
 */
function reviewLanded(repo, number, { body, commitId }, opts) {
  const from = githubNow() - CLOCK_SKEW_MS;
  return async () => landedReview(await rest(`repos/${repo.full}/pulls/${number}/reviews?per_page=100`, { ...opts, paginate: true }), { body, commitId, from });
}

/**
 * The review in `list` (GitHub's reviews of the PR) that is the post of `body` (landedComment: the same text, by Pendulum's
 * own login unless the body carries a Pendulum marker, as a review's does), submitted at `from` (ms) or after and on
 * `commitId` when given; else null.
 */
export const landedReview = (list, { body, commitId = null, from = -Infinity }) => landedComment((list || []).filter((r) => Date.parse(r?.submitted_at) >= from && (!commitId || r.commit_id === commitId)), body);

/**
 * postReview's reads and writes as steps (steps.mjs): `{read: "files"}`, the PR's file listing (only with comments to
 * fit; a failure thrown in is no listing), then `{write: "review", body, comments}`, the review as posted (`comments`
 * before reviewComment strips Pendulum's own fields), and once more, every comment in the body, when GitHub refuses the
 * first with 422 and it had line comments. Returns postReview's answer; any other refusal, or a second 422, throws.
 */
export function* postReviewSteps({ number, body, comments, note = log }) {
  const all = comments || [];
  let fit = { inline: all, moved: 0, aside: [] };
  if (all.length) {
    try {
      fit = fitToFiles(all, yield { read: "files" });
    } catch (e) {
      // No listing: each comment with a file and line is tried where it is, and a 422 puts them all in the body below.
      // One with neither (a diff that shows no line) goes in the body. The log names the status only, never vendor text.
      note(`PR #${number}: the files listing failed (${e?.status ?? (/^[A-Z0-9_]+$/.test(String(e?.code)) ? e.code : "no status")}); posting each line comment where it is`);
      const placed = (c) => !!c?.path && Number.isInteger(c?.line) && c.line > 0;
      fit = { inline: all.filter(placed), moved: 0, aside: all.filter((c) => !placed(c)) };
    }
  }
  try {
    return { review: yield { write: "review", body: reviewBody(body, fit.aside), comments: fit.inline }, inline: fit.inline.length, moved: fit.moved, inBody: fit.aside.filter((c) => !isPlaceholder(c?.body)).length, retried: 0, sent: fit.inline.map(reviewComment) };
  } catch (e) {
    if (e?.status !== 422 || !fit.inline.length) throw e;
    return { review: yield { write: "review", body: reviewBody(body, all), comments: [] }, inline: 0, moved: 0, inBody: all.filter((c) => !isPlaceholder(c?.body)).length, retried: e.status, sent: [] };
  }
}

/**
 * The PR's review threads as Pendulum sorts them, each `{id, rootId, resolved, author, path, line, by, noFinding}`, and
 * `writer` and `judged` on an unlisted one's, and `unverified` on one whose opener is a member or collaborator whose push
 * access no read settled (logic.mjs unverifiedMember: the read failed or was past its bound), read with `unlisted`: `rootId` the root comment's REST id, `author` the root comment's, named as REST names it (an App's `<slug>[bot]`; GraphQL
 * names a Bot without the suffix), `line` the current line, else the original one. `by` is "ours" for a thread Pendulum's
 * reviewer opened (the root belongs to the review carrying marker(issue, "review"), by a trusted author: trustedAuthor),
 * "named" for one a reviewer Pendulum answers opened (`thirdParty`: third-party-review.mjs answeredReviewers, matched on the
 * root comment's author), with `unlisted` "unlisted" for one any other reviewer the answer pass may take opened (logic.mjs
 * answerableReviewer: someone who can push, `writer` true, or an App but github-actions[bot]), which it takes on every
 * repository (#595, #885), else null. This is the one classification of a thread:
 * the answer pass's list (session.mjs unaddressedReviewComments) and the merge pass both read it, since REST and GraphQL
 * name some Apps differently (Copilot's reviewer is `Copilot` in REST). `noFinding`: the root is Pendulum's placeholder,
 * which holds no finding to settle (#1218). Every other thread holds a finding, which no reply settles, a person's
 * included: a person's reply is their decision for the next answer pass (session.mjs openFindings), and Pendulum's own
 * answer is the finding check's to judge (finding-check.mjs): only its yes resolves the thread (#1190). A thread a person
 * who can push started (`writer`) is settled for the review stage by the finding check's yes, its verdict posted in the
 * thread (`judged`: logic.mjs judgedReply, #752), and resolved only by a person; Pendulum never resolves it.
 */
export async function reviewThreads(repo, number, issue, opts, { thirdParty = [], unlisted = false } = {}) {
  const nodes = [];
  let after = null;
  // Every thread, a page of 100 at a time (THREAD_PAGES at most).
  for (let page = 0; page < THREAD_PAGES; page += 1) {
    const data = await graphql(
      `query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved path line originalLine comments(first: 50) { nodes { databaseId body authorAssociation author { __typename login ... on User { databaseId } } pullRequestReview { databaseId state body authorAssociation author { __typename login } } } } } } } } }`,
      { owner: repo.owner, name: repo.name, n: Number(number), after },
      opts,
    );
    const got = data?.repository?.pullRequest?.reviewThreads;
    nodes.push(...(got?.nodes || []));
    if (!got?.pageInfo?.hasNextPage || !got.pageInfo.endCursor) break;
    after = got.pageInfo.endCursor;
  }
  noteWait({ kind: "pull", repo: repo.full, number, facts: { threads: { total: nodes.length, open: nodes.filter((t) => !t.isResolved).length } } });
  // Every author's push access the trust checks in threadsOf read, verified first (verifyAuthors).
  await verifyAuthors(repo, nodes.flatMap((t) => (t.comments?.nodes || []).flatMap((c) => [asRest(c.author, c.authorAssociation), asRest(c.pullRequestReview?.author, c.pullRequestReview?.authorAssociation)])), opts);
  const timeline = nodes.some((t) => rootReview(t)?.state === "DISMISSED") ? await listTimeline(repo, number, opts) : [];
  return threadsOf(nodes, { issue, thirdParty, unlisted, timeline });
}

const rootReview = (t) => t.comments?.nodes?.[0]?.pullRequestReview;

/** An author as REST shows it (GraphQL names a Bot without "[bot]"), for trustedAuthor. */
const asRest = (author, association, body) => ({ user: { type: author?.__typename, login: author?.__typename === "Bot" ? `${author.login}[bot]` : author?.login, ...(Number.isInteger(author?.databaseId) ? { id: author.databaseId } : {}) }, author_association: association, body });

/**
 * The review threads GitHub's GraphQL gave (`nodes`, reviewThreads' query) as Pendulum sorts them for Objective `issue`
 * (reviewThreads says how), with the trust its authors' reads left (logic.mjs trustedAuthor): `thirdParty`, the named
 * reviewers; `unlisted`, whether any other reviewer's thread is classified.
 */
export function threadsOf(nodes, { issue, thirdParty = [], unlisted = false, timeline = [] }) {
  const mark = marker(issue, "review");
  const named = new Set(thirdParty.map((l) => String(l).toLowerCase()));
  const stands = reviewStands(timeline);
  return (nodes || []).flatMap((t) => {
    const comments = t.comments?.nodes || [];
    const root = comments[0];
    const review = rootReview(t);
    if (!stands(review?.state, review?.databaseId)) return [];
    const ours = !!root && String(review?.body || "").includes(mark) && trustedAuthor(asRest(review?.author, review?.authorAssociation));
    // A reviewer outside Pendulum is told by the root comment's own author, as the answer pass's list tells it.
    const author = root?.author ? asRest(root.author).user.login : null;
    const theirs = !!root && !ours && named.has(String(author || "").toLowerCase());
    const opener = !!root && asRest(root.author, root.authorAssociation);
    const other = unlisted && !!root && !ours && !theirs && answerableReviewer(opener);
    // A writer's own thread is never answered by a reply (its opener's included), nor resolved by Pendulum: only a person resolves it.
    const writer = other && trustedAuthor(opener);
    // A member or collaborator whose push access no read settled (logic.mjs unverifiedMember): maybe a person's thread.
    const unverified = unlisted && !!root && !ours && !theirs && !other && unverifiedMember(opener);
    const replies = comments.slice(1).map((c) => asRest(c.author, c.authorAssociation, c.body));
    // Only Pendulum's placeholder holds no finding (#1218): no reply, a person's included, settles a finding's thread.
    const noFinding = ours && isPlaceholder(root.body);
    return { id: t.id, rootId: root?.databaseId ?? null, resolved: !!t.isResolved, author, path: t.path ?? null, line: t.line ?? t.originalLine ?? null, by: ours ? "ours" : theirs ? "named" : other ? "unlisted" : null, ...(other ? { writer, judged: writer && replies.some(judgedReply) } : {}), ...(unverified ? { unverified, judged: replies.some(judgedReply) } : {}), noFinding };
  });
}
/** The most pages of 100 review threads reviewThreads reads. */
const THREAD_PAGES = 10;

/**
 * The PR body's history (#584), from GitHub's own record of its edits: `{now, revisions, complete}`. `now` is the body
 * as it stands; `revisions`, each `{at, body}` newest first (sorted by `at`, whatever order GitHub gives), every version the body has had (its first one at the PR's
 * opening), with `body` null for a version a person deleted from the history; none when the body was never edited.
 * `complete`: the revisions reach back to the first one (BODY_EDIT_PAGES pages at most).
 */
export async function prBodyHistory(repo, number, opts) {
  const revisions = [];
  let now = "";
  let after = null;
  for (let page = 0; page < BODY_EDIT_PAGES; page += 1) {
    const data = await graphql(
      `query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { body userContentEdits(first: 20, after: $after) { pageInfo { hasNextPage endCursor } nodes { editedAt deletedAt diff } } } } }`,
      { owner: repo.owner, name: repo.name, n: Number(number), after },
      opts,
    );
    const pr = data?.repository?.pullRequest;
    if (!pr) throw new GitHubError(`PR #${number}'s body could not be read`, 404, "");
    if (page === 0) now = String(pr.body ?? "");
    const got = pr.userContentEdits;
    revisions.push(...(got?.nodes || []).map((e) => ({ at: e.editedAt, body: e.deletedAt || typeof e.diff !== "string" ? null : e.diff })));
    if (!got?.pageInfo?.hasNextPage || !got.pageInfo.endCursor) return { now, revisions: newestFirst(revisions), complete: true };
    after = got.pageInfo.endCursor;
  }
  return { now, revisions: newestFirst(revisions), complete: false };
}
/** Versions by their edit time, newest first; one with no time readable last. */
const newestFirst = (list) => list.map((r) => ({ r, t: Date.parse(r.at) })).sort((a, b) => (Number.isFinite(b.t) ? b.t : -Infinity) - (Number.isFinite(a.t) ? a.t : -Infinity) || 0).map((x) => x.r);
/** The most pages of 20 body versions prBodyHistory reads. */
const BODY_EDIT_PAGES = 10;

/** Resolve one review thread (pull requests write, which Pendulum's token has). */
export async function resolveThread(id, opts) {
  await graphql(`mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }`, { id }, opts);
}

/**
 * Resolve Pendulum's own review threads that hold its placeholder (reviewThreads `noFinding`), so a rule that requires
 * resolved conversations can merge; they stay visible on the PR. A thread that holds a finding, its own reviewer's or
 * any other reviewer's, is resolved only by the finding check's yes (finding-check.mjs), never here and never on a
 * person's reply (#1218, #1190). Returns the number resolved.
 */
export async function resolvePendulumThreads(repo, number, issue, opts) {
  return drive(resolveSteps(), (s) => (s.read === "threads" ? reviewThreads(repo, number, issue, opts) : resolveThread(s.id, opts)));
}

/**
 * resolvePendulumThreads' reads and writes as steps (steps.mjs): `{read: "threads"}` (reviewThreads) and `{write:
 * "resolve", id}` for each thread it resolves. Returns the number resolved.
 */
export function* resolveSteps() {
  let resolved = 0;
  for (const t of yield { read: "threads" }) {
    if (t.resolved || !t.noFinding) continue;
    yield { write: "resolve", id: t.id };
    resolved += 1;
  }
  return resolved;
}

/**
 * What on `branch` requires every review conversation resolved before a merge: "branch protection" (its
 * requiresConversationResolution, read through refUpdateRule, which needs no admin), "a ruleset" (an active ruleset's
 * pull_request rule with `required_review_thread_resolution`: GitHub's rules for a branch list only the active ones
 * that apply to it, to anyone who can read the repository), or null for neither.
 */
export async function resolutionRule(repo, branch, opts) {
  return drive(resolutionSteps(), async (s) =>
    s.read === "ref"
      ? graphql(`query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { refUpdateRule { requiresConversationResolution } } } }`, { owner: repo.owner, name: repo.name, ref: `refs/heads/${branch}` }, opts)
      : (await rest(`repos/${repo.full}/rules/branches/${encodeURIComponent(branch)}?per_page=100`, { ...opts, paginate: true })) || [],
  );
}

/**
 * resolutionRule's reads as steps (steps.mjs): `{read: "ref"}` (GraphQL's answer for the branch's refUpdateRule), then,
 * only when branch protection does not require it, `{read: "rules"}` (the branch's active rules).
 */
export function* resolutionSteps() {
  const d = yield { read: "ref" };
  if (d?.repository?.ref?.refUpdateRule?.requiresConversationResolution === true) return "branch protection";
  const rules = yield { read: "rules" };
  return rules.some((r) => r?.type === "pull_request" && r.parameters?.required_review_thread_resolution === true) ? "a ruleset" : null;
}

/**
 * The issues GitHub parsed as closed by this PR (its closing references), as GitHub will act on them: an issue of this
 * repository as its number, one of another as `owner/name#number`, so no number of another repository's reads as one here.
 */
export async function closingIssues(repo, number, opts) {
  const data = await graphql(
    `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { closingIssuesReferences(first: 50) { nodes { number repository { nameWithOwner } } } } } }`,
    { owner: repo.owner, name: repo.name, number },
    opts,
  );
  return (data?.repository?.pullRequest?.closingIssuesReferences?.nodes || []).map((n) => (sameRepo(n.repository?.nameWithOwner, repo.full) ? n.number : `${n.repository?.nameWithOwner}#${n.number}`));
}

/**
 * What GitHub refused each token on each repository for lack of a permission (tokenLacks): `{checks, statuses}`. GitHub
 * lets no fine-grained personal token call the Checks API, which shows on a private repository only (on a public one the
 * read needs no permission).
 */
const LACKS = new Map();
/** What `token` was refused on `repo` so far in this process, for lack of a permission: `{checks, statuses}`. */
export function tokenLacks(repo, token) {
  const key = `${tokenTag(tokenOf(token))} ${repo.full}`;
  if (!LACKS.has(key)) LACKS.set(key, { checks: false, statuses: false });
  return LACKS.get(key);
}

/**
 * The one decision on a read of the Checks API, as steps: `direct`'s, and once GitHub refused this token for lack of
 * Checks: read (`lacks.checks`, kept so that no later read pays for the refusal), `instead`'s. Any other failure, a rate
 * limit, a 404 or an outage among them, is thrown. Both are step generators.
 */
function* checksApi(lacks, direct, instead) {
  if (!lacks.checks) {
    try {
      return yield* direct();
    } catch (e) {
      if (!lacksPermission(e, "checks")) throw e;
      lacks.checks = true;
    }
  }
  return (yield* instead()) ?? null;
}

/** An Actions job of workflow run `run` as its check run: the job's id, name, status, conclusion and times are the check run's own. */
const jobCheckRun = (job, run) => ({ id: job.id, name: job.name, status: job.status, conclusion: job.conclusion ?? null, started_at: job.started_at ?? null, completed_at: job.completed_at ?? null, head_sha: job.head_sha, html_url: job.html_url ?? null, details_url: job.html_url ?? null, check_suite: { id: run.check_suite_id }, app: { id: ACTIONS_APP_ID, slug: ACTIONS_APP } });

/**
 * A commit's check runs as steps, for every reader of them (checkRuns, the status view): the latest attempt of each, or
 * every attempt with `all`. `list(path)`: a step generator that reads every page of a list. Where the token lacks
 * Checks: read (`lacks`, checksApi), the jobs of the commit's workflow runs: its Actions checks, no other app's.
 */
export function* checkRunSteps(repo, sha, { list, lacks, all = false }) {
  const runs = yield* checksApi(
    lacks,
    () => list(`repos/${repo.full}/commits/${sha}/check-runs${all ? "?filter=all" : ""}`),
    function* () {
      const out = [];
      for (const run of yield* list(`repos/${repo.full}/actions/runs?head_sha=${sha}`)) for (const job of yield* list(`repos/${repo.full}/actions/runs/${run.id}/jobs?filter=${all ? "all" : "latest"}`)) out.push(jobCheckRun(job, run));
      return out;
    },
  );
  return runs.map(settledRun);
}

/** Drive checksApi's steps on GitHub: each step is a path to read, with every page (`pages`); the Actions API's with `actionsToken`. */
const onGitHub = (repo, steps, { actionsToken = null, ...opts } = {}) => drive(steps, (s) => rest(s.path, { ...opts, ...(actionsToken && s.path.startsWith(`repos/${repo.full}/actions/`) ? { token: actionsToken } : {}), paginate: s.pages === true }));
/** Every page of a list, as onGitHub's step. */
function* listed(path) {
  return (yield { path: `${path}${path.includes("?") ? "&" : "?"}per_page=100`, pages: true }) || [];
}

/**
 * The check-runs on a commit (Actions jobs and other apps' checks): the latest attempt of each, or every attempt with
 * `all`; one GitHub gave a conclusion reads completed, whatever its status (logic.mjs settledRun). Where the token may
 * not read check runs, the commit's Actions checks from its workflow runs' jobs (checkRunSteps); tokenLacks then says so.
 */
export const checkRuns = (repo, sha, opts, { all = false } = {}) => onGitHub(repo, checkRunSteps(repo, sha, { list: listed, lacks: tokenLacks(repo, opts?.token), all }), opts);

/** The newest check run named `name` on a commit, every attempt read; null when there is none. As checkRuns. */
export function newestCheckRun(repo, sha, name, opts) {
  const lacks = tokenLacks(repo, opts.token);
  const steps = checksApi(
    lacks,
    function* () {
      return (yield { path: `repos/${repo.full}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&filter=all&per_page=5` })?.check_runs?.[0] ?? null;
    },
    function* () {
      return latestByName(yield* checkRunSteps(repo, sha, { list: listed, lacks, all: true })).get(name) ?? null;
    },
  );
  return onGitHub(repo, steps, opts);
}

/** A commit's check suites; where the token may not read them, those of its workflow runs (Actions' own), as checkRuns. */
export const checkSuites = (repo, sha, opts) =>
  onGitHub(
    repo,
    checksApi(
      tokenLacks(repo, opts.token),
      () => listed(`repos/${repo.full}/commits/${sha}/check-suites`),
      function* () {
        return (yield* listed(`repos/${repo.full}/actions/runs?head_sha=${sha}`)).map((w) => ({ id: w.check_suite_id, created_at: w.created_at, status: w.status, conclusion: w.conclusion ?? null, app: { id: ACTIONS_APP_ID, slug: ACTIONS_APP } }));
      },
    ),
    opts,
  );

/** A check run's annotations (its first 50); null where the token may not read them: GitHub gives them nowhere else. */
export const checkAnnotations = (repo, id, opts) =>
  onGitHub(
    repo,
    checksApi(
      tokenLacks(repo, opts.token),
      function* () {
        return yield { path: `repos/${repo.full}/check-runs/${id}/annotations?per_page=50` };
      },
      // No step, and so no answer.
      () => [],
    ),
    opts,
  );

/**
 * A commit's statuses as GitHub lists them. None where the token lacks Commit statuses: read, which tokenLacks then
 * says: whoever finds a required check missing names it (unseenChecks). Asked again each time, since a person can give
 * a token that permission while a loop runs.
 */
export async function commitStatuses(repo, sha, opts) {
  const lacks = tokenLacks(repo, opts?.token);
  try {
    const st = await rest(`repos/${repo.full}/commits/${sha}/status`, opts);
    lacks.statuses = false;
    return st?.statuses || [];
  } catch (e) {
    if (!lacksPermission(e, "statuses")) throw e;
    lacks.statuses = true;
    return [];
  }
}

/** Why a token that `lacks` (tokenLacks) a permission can't see a check no workflow makes, and what would show it. */
export const unseenWhy = (lacks) =>
  [
    ...(lacks.statuses ? ["a commit status needs the token's Commit statuses: read"] : []),
    ...(lacks.checks ? ["another app's check needs Checks: read, which GitHub gives a GitHub App but no fine-grained token (run it from a workflow, stop requiring it, or run the Objective on the Action)"] : []),
  ].join("; ");

/** A job log as text: ANSI colour codes and the runner's per-line timestamps removed. */
export function cleanLog(raw) {
  // eslint-disable-next-line no-control-regex
  return String(raw ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/gm, "");
}

/**
 * The lines of the step that failed: from the last `##[group]` (a step's header) before the first `##[error]` to the
 * next `##[group]` after it. Warnings and failure-shaped lines from steps that passed (setup, caches) stay out of the
 * signature. A log with no `##[error]`, or no group before it, is read whole.
 */
export function failingStep(lines) {
  const err = lines.findIndex((l) => l.startsWith("##[error]"));
  if (err < 0) return lines;
  let start = -1;
  for (let i = err - 1; i >= 0; i -= 1) if (lines[i].startsWith("##[group]")) {
    start = i;
    break;
  }
  if (start < 0) return lines;
  const next = lines.findIndex((l, i) => i > err && l.startsWith("##[group]"));
  return lines.slice(start, next < 0 ? lines.length : next);
}

/** The first failed step of an Actions job that ran ({name, number, conclusion, started_at, completed_at}, GitHub's `steps`), or null. */
export const failedStep = (job) => (Array.isArray(job?.steps) ? (job.steps.find((x) => x?.conclusion === "failure") ?? null) : null);

// A runner log line's own timestamp, to the second (ms), or NaN for a line without one.
const lineSecond = (l) => {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z/.exec(l);
  return m ? Date.parse(`${m[1]}Z`) : NaN;
};

/**
 * The lines of `job`'s failed step (failedStep), cut from the raw log by time: every line the runner stamped within the
 * step's started_at and completed_at, which GitHub states to the second, so both seconds are kept whole. At those two
 * edges other steps can share a second. The first is trimmed only when GitHub's `steps` show an earlier step that ended
 * in it: the step starts at its own `##[group]` header, the one after the headers of the earlier steps that started in
 * that second; with no such step, or fewer headers than that, the whole second is kept. In the last second, lines after
 * the step's last `##[error]` (the runner's own last line of a failed step) are later steps'. A step's own `::group::`
 * output is no boundary. Cleaned
 * (cleanLog). null with no job, no failed step with both times, or no line stamped in that range: the caller cuts by
 * structure (failingStep).
 */
export function stepByTime(raw, job) {
  const step = failedStep(job);
  const from = Math.floor(Date.parse(step?.started_at) / 1000) * 1000;
  const to = Math.floor(Date.parse(step?.completed_at) / 1000) * 1000;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  const kept = [];
  let sec = NaN;
  for (const l of String(raw ?? "").split("\n")) {
    const t = lineSecond(l);
    // A line with no stamp of its own goes with the line before it.
    if (Number.isFinite(t)) sec = t;
    if (sec >= from && sec <= to) kept.push({ sec, line: cleanLog(l) });
  }
  if (!kept.length) return null;
  // The first second is trimmed only when an earlier step ended in it. Each step that ran opens with a `##[group]`
  // header, so the step's own header is the one after those of the earlier steps that started in that second. Where
  // that count does not hold (an earlier step's own groups, a header stamped a second late), more is kept, not less.
  const second = (x) => Math.floor(Date.parse(x) / 1000) * 1000;
  const earlier = job.steps.filter((x) => x !== step && Number(x?.number) < Number(step.number) && x?.conclusion !== "skipped");
  let head = -1;
  if (earlier.some((x) => second(x?.completed_at) === from)) {
    const before = earlier.filter((x) => second(x?.started_at) === from).length;
    const groups = [];
    for (let i = 0; i < kept.length && kept[i].sec === from; i += 1) if (kept[i].line.startsWith("##[group]")) groups.push(i);
    if (groups.length > before) head = groups[before];
  }
  let lastError = -1;
  for (let i = kept.length - 1; i >= 0; i -= 1) if (kept[i].line.startsWith("##[error]")) {
    lastError = i;
    break;
  }
  const end = lastError >= 0 && kept[lastError].sec === to ? lastError + 1 : kept.length;
  const lines = kept.slice(Math.max(0, head), end).map((x) => x.line);
  return lines.length ? lines : null;
}

/** The failed step's lines of a job log: by time when `job` says when it ran (stepByTime), else by structure (failingStep). */
export const stepLines = (text, job = null) => stepByTime(text, job) ?? failingStep(cleanLog(text).split("\n"));

// What a count of lines left out takes in a window, at most: its own line and newline.
const OMITTED = 48;
const omitted = (n) => (n > 0 ? [`(${n} lines of this step not shown)`] : []);

/**
 * Whole lines of `lines` from index `to` back towards `from` (exclusive) while they fit in `room` characters, newlines
 * counted: {start, kept, used}. When not even line `to` fits, its end (`cut` "end") or start ("start") as far as the
 * room goes, nothing when there is none.
 */
function linesBack(lines, from, to, room, cut = "end") {
  const kept = [];
  let used = 0;
  let i = to;
  for (; i > from && used + lines[i].length + 1 <= room; i -= 1) {
    kept.unshift(lines[i]);
    used += lines[i].length + 1;
  }
  if (!kept.length && to > from && room > 1) {
    const part = cut === "end" ? lines[to].slice(-(room - 1)) : lines[to].slice(0, room - 1);
    return { start: to, kept: [part], used: part.length + 1 };
  }
  return { start: i + 1, kept, used };
}

/**
 * The lines of a job log that say why the job failed, in at most `chars` characters: the step that failed (stepLines: by
 * the job's step times when `job`, GitHub's job with its `steps`, is given, else at the step's `##[group]` boundaries),
 * so no other step's output (set-up warnings, caches, post-job cleanup) is in it, cleaned of colour codes and
 * timestamps. A step longer than `chars` (what a prompt holds) keeps the start of its first line (the command it ran,
 * at most a quarter of the room), the step's first `##[error]` with the lines just before it (what explains the failure
 * when the step goes on after it), and as many of its last whole lines as fit (where the runner reports how it ended);
 * the lines left out are counted.
 */
export function logWindow(text, chars = 4000, job = null) {
  const step = stepLines(text, job);
  const whole = step.join("\n");
  if (whole.length <= chars) return whole;
  const head = step[0].slice(0, Math.floor(chars / 4));
  const room = chars - head.length - 2 * OMITTED;
  const last = step.length - 1;
  const firstError = step.findIndex((l, i) => i > 0 && l.startsWith("##[error]"));
  const lead = Math.max(1, firstError - 3);
  // The step's end, as far as all the room goes: enough when it reaches the first error's lead-in.
  const tail = linesBack(step, 0, last, room);
  if (firstError < 0 || tail.start <= lead) return [head, ...omitted(tail.start - 1), ...tail.kept].join("\n");
  // Else the first error and the lines before it (the error line first), in up to half the room; the end in the rest.
  const error = linesBack(step, lead - 1, firstError, Math.floor(room / 2), "start");
  const end = firstError < last ? linesBack(step, firstError, last, room - error.used) : { start: last + 1, kept: [], used: 0 };
  return [head, ...omitted(error.start - 1), ...error.kept, ...omitted(end.start - firstError - 1), ...end.kept].join("\n");
}

/** Whether GitHub refused a read (`e`): a 403 that is no rate limit, or a 404 (its answer for what a token may not see). */
export const actionsRefused = (e) => e?.status === 404 || permissionRefused(e);

/**
 * A refused read on GitHub's Actions API (`e`, of `what`) as an error that names the permission it needs (#1384): a 403
 * that is no rate limit, or a 404 (GitHub's answer for what the token may not see), says the token lacks Actions: read;
 * its status and body are kept. Any other error is returned as it is.
 */
export function actionsReadError(e, what) {
  if (!actionsRefused(e)) return e;
  const more = e.status === 404 ? ", or no Actions job there has that id" : "";
  return new GitHubError(`GitHub answered ${e.status} to ${what}: the token Pendulum reads Actions with lacks Actions: read on that repository${more}`, e.status, e.body);
}

/** The most of one job log Pendulum holds: past it the head is cut while reading and the end kept. */
export const JOB_LOG_CAP = 8 * 1024 * 1024;
// A finished job's log never changes: triage and the fix pass's detail read each one once.
const LOGS = new Map();

/**
 * An Actions job's whole log (a check-run's id is the job's id) up to JOB_LOG_CAP bytes, its end kept. The twelve
 * newest read are kept (a red's own jobs, read by triage and again by the fix pass's detail); `cache: false` for a log
 * read once.
 */
export async function jobLog(repo, jobId, opts, { cache = true } = {}) {
  const key = `${repo.full}#${jobId}`;
  if (LOGS.has(key)) return LOGS.get(key);
  const { text } = await jobLogRead(repo, jobId, opts);
  if (!cache) return text;
  LOGS.set(key, text);
  while (LOGS.size > 12) LOGS.delete(LOGS.keys().next().value);
  return text;
}

/**
 * One read of an Actions job's log, never kept: {text, cut}, `cut` the bytes of its head left out past JOB_LOG_CAP.
 * A 403 or 404 names the permission (actionsReadError).
 */
export async function jobLogRead(repo, jobId, opts) {
  let cut = 0;
  // The logs endpoint redirects to storage; fetch drops the Authorization header on that cross-origin hop.
  const text = String(
    await rest(`repos/${repo.full}/actions/jobs/${jobId}/logs`, { token: opts.token, raw: "application/vnd.github+json", maxBytes: JOB_LOG_CAP, onCut: (n) => (cut = n) }).catch((e) => {
      throw actionsReadError(e, `Pendulum's read of job ${jobId}'s log on ${repo.full}`);
    }),
  );
  return { text, cut };
}

/** The failed step of an Actions job's log (logWindow); empty when unavailable. */
export async function jobLogTail(repo, jobId, opts, chars = 4000) {
  try {
    return logWindow(await jobLog(repo, jobId, opts), chars);
  } catch {
    return "";
  }
}

/**
 * The checks wait's pause, for as long as it does not back off (#910): a stage goes on within it of the checks' end. Its
 * reads are conditional (rest's ETag cache: an unchanged page answers 304, outside the rate limit) and its job reads are
 * timed by the stall floor (hangsOn jobReadDue), so only what changed on the head is counted.
 */
export const CHECKS_POLL_MS = 15_000;

/** `ms` of sleep, cut short when `signal` aborts. */
const pause = (ms, signal = null) =>
  new Promise((r) => {
    if (signal?.aborted) return r();
    goingQuiet();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      r();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Whether a cancelled check run's workflow run was replaced: it is not the newest run of its workflow (`workflow_id`) at
 * its head commit (a concurrency group's cancel-in-progress, a re-trigger on the same head). Read on the jobs and runs
 * APIs with `actionsToken`, each job and run once per `cache`; false when it is no Actions job or cannot be read.
 */
export async function supersededRun(repo, r, { actionsToken, cache = new Map() }) {
  const once = (key, make) => (cache.has(key) ? cache.get(key) : (cache.set(key, make()), cache.get(key)));
  const job = await once(`job:${r.id}`, () => rest(`repos/${repo.full}/actions/jobs/${r.id}`, { token: actionsToken }).catch(() => null));
  if (!job?.run_id) return false;
  const run = await once(`run:${job.run_id}`, () => rest(`repos/${repo.full}/actions/runs/${job.run_id}`, { token: actionsToken }).catch(() => null));
  if (!run?.workflow_id || !run.head_sha) return false;
  const list = await rest(`repos/${repo.full}/actions/workflows/${run.workflow_id}/runs?head_sha=${run.head_sha}&per_page=100`, { token: actionsToken }).catch(() => null);
  return superseded(run, list?.workflow_runs || []);
}

/**
 * Whether workflow run `run` is not the newest of `workflowRuns` (its workflow's runs at its head, as GitHub lists them):
 * the newest by `created_at`, a tie by the higher id. False when there are none.
 */
export function superseded(run, workflowRuns) {
  const newest = (workflowRuns || []).reduce((a, w) => (!a || String(w.created_at || "") > String(a.created_at || "") || (String(w.created_at || "") === String(a.created_at || "") && (w.id ?? 0) > (a.id ?? 0)) ? w : a), null);
  return !!newest && newest.id !== run.id;
}

/** A check run as awaitChecks returns it (and checksNotStarted reads it). */
const runShape = (r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion ?? null, suite: r.check_suite?.id ?? null, app: r.app?.slug ?? null, started_at: r.started_at ?? null });

/** How long a required check may have no run on a head before a wait on it ends: nothing ran for that head. */
export const CHECKS_APPEAR_MS = 15 * 60_000;

/**
 * Wait for the named required checks on `sha`: polls the check-runs until every name has a
 * completed run, or `timeoutMs` passes. A name with no run at all after `appearMs` is a
 * failure (no workflow ran for this head). Returns {green, checks, output, timedOut} where
 * `output` is the failed jobs' log tails (every failed check-run on the head, named or not,
 * since the required check is usually an aggregate of the jobs that actually fail). `conflicted` (async, optional) is
 * asked on every poll; when it says yes the wait ends at once with `conflict: true` (a conflicting PR gets no runs).
 * `failedRuns` are those failed check-runs ({id, name, conclusion, suite, started_at, completed_at}); `ignoreIds` are check-runs a rerun replaces, read
 * as not there yet, so the wait lasts until the rerun's own runs finish. `maxPollMs` above `pollMs` backs the reads off.
 * `unseen(runs)` (async, optional) is asked once for each set of required checks a good read leaves with no run (again
 * after null, not known yet): yes, one of them is a check the token may not see, ends the wait at once, unfinished; so
 * does a token that may read neither the check runs nor the workflow runs.
 * `ended(runs)` (async, optional) is asked on a read with check runs that leaves a required check with none; yes ends
 * the wait unfinished. A required name no check run has is read from the head's commit statuses too (a pending status is
 * a check in progress, a failing one a failed run). `progress(checks)` (async, optional) is asked on a read that leaves a
 * required check unfinished, given the checks as queueCommitChecks shapes them, and answers `{running, hung}`: hung
 * checks (session.mjs hangsOn) end the wait unfinished, returned as `hung`, and so does `idleMs` with no required check
 * running. `timeoutMs` is the caller's bound (the stage's wall clock); the reads back off only past `backoffAfterMs`.
 * A required check red only by a `cancelled` run whose workflow run a newer run of its workflow on this head replaced
 * (supersededRun, its reads through `cache`, the caller's: triage's) is read as not finished. `select(checkRuns)` (async,
 * optional) keeps only the check runs that count, as GitHub returns them (the cross-OS legs' own workflow run's:
 * cross-os.mjs), with no commit status read; the cancel rule above reads what it kept. `onRead(state, runs)` (optional) gets
 * each reading's evaluateChecks state as it is made, with every check run read on the head; `onPoll(state, minutes, runs)`
 * (optional) the same before each pause, with the minutes waited; `signal` (an AbortSignal, optional) ends the wait,
 * unfinished, at its next pause.
 */
export async function awaitChecks(repo, sha, names, { token, actionsToken = token, cache = new Map(), timeoutMs = Infinity, appearMs = CHECKS_APPEAR_MS, pollMs = CHECKS_POLL_MS, maxPollMs = pollMs, backoffAfterMs = 0, onPoll = null, onRead = null, conflicted = null, unseen = null, ended = null, progress = null, idleMs = Infinity, ignoreIds = null, select = null, signal = null, sleep = (ms) => pause(ms, signal) } = {}) {
  // Conditional reads (rest's ETag cache): a page unchanged since the last poll answers 304, outside the rate limit.
  const etags = new Map();
  const steps = checkWaitSteps(names, { timeoutMs, appearMs, pollMs, maxPollMs, backoffAfterMs, idleMs, ignoreIds, selected: !!select, conflicted: !!conflicted, unseen: !!unseen, ended: !!ended, progress: !!progress, onPoll, onRead, signal });
  return drive(steps, (s) =>
    s.read === "checkRuns"
      ? checkRuns(repo, sha, { token, actionsToken, cache: etags }).then((rs) => (select ? select(rs) : rs))
      : s.read === "statuses"
        ? commitStatuses(repo, sha, { token, cache: etags })
        : s.read === "superseded"
          ? supersededRun(repo, s.run, { actionsToken, cache })
          : s.check === "conflicted"
            ? conflicted()
            : s.check === "unseen"
              ? unseen(s.runs)
              : s.check === "ended"
                ? ended(s.runs)
                : s.check === "progress"
                  ? progress(s.checks)
                  : s.sleep !== undefined
                    ? sleep(s.sleep)
                    : jobLogTail(repo, s.id, { token }),
  );
}

/**
 * awaitChecks' reads as steps (steps.mjs), its whole wait: `{read: "checkRuns"}`, the head's check runs (`select`ed,
 * `selected` true: no commit status is then read); `{read: "statuses"}`, the head's commit statuses as GitHub lists
 * them, read only on a good reading that leaves a required name with no check run (a failed read keeps the last ones);
 * `{read: "superseded", run}`, whether a cancelled run's workflow run was replaced (supersededRun), for a done reading
 * with a cancelled red; `{check: "conflicted"}`, `{check: "unseen", runs}`, `{check: "ended", runs}` and
 * `{check: "progress", checks}`, the caller's (asked only when given: `conflicted`, `unseen`, `ended`, `progress` true), as awaitChecks says, a failed one read as no
 * (progress: as running); `{sleep: ms}`, the pause before the next read; `{read: "logTail", id}`, each failed check
 * run's log tail (none for a commit status) once the wait ends. `now()` is the clock. Returns what awaitChecks says.
 */
export function* checkWaitSteps(names, { timeoutMs = Infinity, appearMs = CHECKS_APPEAR_MS, pollMs = CHECKS_POLL_MS, maxPollMs = pollMs, backoffAfterMs = 0, idleMs = Infinity, ignoreIds = null, selected = false, conflicted = false, unseen = false, ended = false, progress = false, onPoll = null, onRead = null, signal = null, now = Date.now } = {}) {
  const started = now();
  // When a required check was last seen running (progress), from the wait's start.
  let ranAt = started;
  // The head's commit statuses as check runs, read while a required name has no check run.
  let statuses = [];
  // The pause between reads: `pollMs`, and past `backoffAfterMs` doubling after each read up to `maxPollMs` (a backoff),
  // never past the timeout.
  let pause = pollMs;
  let runs = [];
  let state;
  let conflict = false;
  let hangs = [];
  // Whether a read of the check runs has succeeded since the wait began.
  let readOnce = false;
  // The required checks with no run that `unseen` last answered for.
  let seenFor = null;
  // Cancelled check runs whose workflow run a newer run of its workflow on this head replaced (supersededRun), by id: read
  // as not finished, so the wait goes on for the newer run's own; `view` is the runs as the wait reads them.
  const replaced = new Set();
  const view = (rs) => rs.map((r) => (replaced.has(r.id) ? { ...r, status: "queued", conclusion: null } : r));
  const asked = function* (step, failed) {
    try {
      return yield step;
    } catch {
      return failed;
    }
  };
  for (;;) {
    // A failed read is no reading: once one has succeeded, the last good one stands and the wait goes on to its own
    // deadline; with none yet, the wait ends at `appearMs` as for nothing ran.
    // `selected` (cross-os.mjs): only the check runs of one workflow run count, and commit statuses never do.
    // One GitHub refuses for lack of Actions: read (checkRuns' own way round a refused Checks API) stays refused.
    let refused = false;
    let read = null;
    try {
      read = yield { read: "checkRuns" };
    } catch (e) {
      refused = lacksPermission(e, "actions");
    }
    if (read) {
      runs = read.filter((r) => !ignoreIds?.has(r.id)).map(settledRun);
      readOnce = true;
      if (!selected && names.some((n) => !runs.some((r) => r.name === n))) {
        const st = yield* asked({ read: "statuses" }, null);
        if (st) statuses = st.map(statusRun);
      }
      runs = [...runs, ...statuses.filter((x) => !runs.some((r) => r.name === x.name))];
    }
    state = evaluateChecks(names, view(runs));
    // A required check red only by a cancel of a replaced run (a concurrency group's cancel-in-progress, a re-trigger on
    // the same head) is still pending: its newer run's check has not reported yet.
    if (state.done && state.failed.some((f) => f.conclusion === "cancelled")) {
      let more = false;
      for (const r of latestRuns(runs)) {
        if (replaced.has(r.id) || r.commitStatus || r.status !== "completed" || r.conclusion !== "cancelled") continue;
        if (yield* asked({ read: "superseded", run: r }, false)) (replaced.add(r.id), (more = true));
      }
      if (more) state = evaluateChecks(names, view(runs));
    }
    // Each reading as it is made (session.mjs validationLoop's `onRead`: whether the head is known red yet).
    onRead?.(state, view(runs).map(runShape));
    if (state.done || refused) break;
    if (conflicted && (yield* asked({ check: "conflicted" }, false))) {
      conflict = true;
      break;
    }
    const elapsed = now() - started;
    if (signal?.aborted) break;
    if (unseen && read && state.missing.length && seenFor !== state.missing.join("\0")) {
      const hidden = yield* asked({ check: "unseen", runs: view(runs).map(runShape) }, null);
      if (hidden) break;
      if (hidden !== null) seenFor = state.missing.join("\0");
    }
    if ((read || !readOnce) && state.missing.length && elapsed > appearMs && !state.pending.length && runs.length === 0) break; // nothing ran for this head
    // A required check with no run while others reported (with none, appearMs above ends the wait), and `ended` (the
    // caller's, given the runs as returned below) says it will get none: its own workflow runs ended before their jobs
    // ran. The wait ends at once, unfinished.
    if (read && state.missing.length && runs.length > 0 && ended && (yield* asked({ check: "ended", runs: view(runs).map(runShape) }, false))) break;
    // A required check that made no progress (its step past its usual duration) ends it too, and so does `idleMs` with
    // none running (queued, waiting or not reported: GitHub's not-started bound). An unanswered reading is running.
    if (read && progress) {
      const p = yield* asked({ check: "progress", checks: view(runs).map(commitCheck) }, null);
      if (!p || p.running) ranAt = now();
      if ((hangs = p?.hung || []).length) break;
    }
    if (progress && now() - ranAt > idleMs) break;
    if (elapsed > timeoutMs) break;
    if (onPoll) yield { await: onPoll(state, Math.round(elapsed / 60000), view(runs).map(runShape)) };
    yield { sleep: Math.max(1, Math.min(pause, timeoutMs - elapsed + 1)) };
    if (elapsed >= backoffAfterMs) pause = Math.min(pause * 2, Math.max(pollMs, maxPollMs));
  }
  const timedOut = !state.done && !conflict;
  // The latest run of each name only (evaluateChecks): a run a re-run or a newer run on this head superseded is no red.
  const failedRuns = latestRuns(view(runs)).filter((r) => r.status === "completed" && !["success", "neutral", "skipped"].includes(r.conclusion));
  const parts = [];
  for (const r of failedRuns.slice(0, 4)) parts.push(`--- ${r.name}: ${r.conclusion}\n${r.commitStatus ? `commit status${r.details_url ? ` ${r.details_url}` : ""}` : yield { read: "logTail", id: r.id }}`);
  if (timedOut) parts.unshift(`required check(s) not finished after ${Math.round((now() - started) / 60000)} min: missing ${state.missing.join(", ") || "none"}; pending ${state.pending.join(", ") || "none"}`);
  if (conflict) parts.unshift("the PR conflicts with its base branch: GitHub starts no required-check run for it");
  // `runs` and `minutes`: what a wait that timed out with nothing failed is read against (triage.mjs checksNotStarted).
  return { green: state.done && state.green, checks: state, output: parts.join("\n"), timedOut, conflict, hung: hangs, minutes: Math.round((now() - started) / 60000), runs: view(runs).map(runShape), failedNames: state.failed.map((f) => f.name), failedRuns: failedRuns.map((r) => ({ id: r.id, name: r.name, conclusion: r.conclusion, suite: r.check_suite?.id ?? null, started_at: r.started_at ?? null, completed_at: r.completed_at ?? null })) };
}

/** GitHub merges the base branch into the PR's branch (its "Update branch" button): 202 accepted; 422 when it is up to date or conflicting. */
export async function updatePrBranch(repo, number, opts) {
  return rest(`repos/${repo.full}/pulls/${number}/update-branch`, { ...opts, method: "PUT", body: {} });
}

export async function prComment(repo, number, body, opts) {
  return rest(`repos/${repo.full}/issues/${number}/comments`, { ...opts, method: "POST", body: { body } });
}

/**
 * Merge exactly `sha`, never a later head: with a merge queue, enqueue with `expectedHeadOid`; without one, the merge
 * endpoint with `sha` (GitHub refuses either when the PR's head is not that commit). The squash commit's title and
 * message are Pendulum's (`title`, `message`), never the branch's commit messages, which could close any issue; the
 * queue takes the repository's squash defaults, which setup sets to the PR's title and body. `node`: the PR's node id,
 * which never changes, when the caller has read it. Returns "queued" or "merged".
 */
export async function mergeVerified(repo, number, sha, { queue, title, message, node = null }, opts) {
  if (queue) {
    const id = node ?? (await getPr(repo, number, opts)).node_id;
    await graphql(`mutation($id: ID!, $oid: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $oid}) { mergeQueueEntry { id } } }`, { id, oid: sha }, opts);
    // Its entry is not read here, so the next round of a loop finds it changed and ticks whole.
    noteWait({ kind: "pull", repo: repo.full, number, facts: { queued: true, entry: null }, wrote: true });
    return "queued";
  }
  await rest(`repos/${repo.full}/pulls/${number}/merge`, { ...opts, method: "PUT", body: { sha, merge_method: "squash", ...(title ? { commit_title: title } : {}), commit_message: message || "" } });
  return "merged";
}

/**
 * Whether the PR is in the merge queue now. A dispatcher's first lower priority pass asks for any missing
 * P0s (`siblings`) in this same repository and request, by PR number from the tick's listing.
 */
export async function inMergeQueue(repo, number, opts, siblings = null) {
  const fields = (siblings?.numbers ?? []).map((n) => `p${n}: pullRequest(number: ${n}) { ${QUEUE_FIELDS} }`).join(" ");
  const d = await graphql(`query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { isInMergeQueue } ${fields} } }`, { owner: repo.owner, name: repo.name, n: Number(number) }, opts);
  for (const n of siblings?.numbers ?? []) {
    const p = d?.repository?.[`p${n}`];
    if (p) siblings.states.set(n, p);
  }
  const queued = !!d?.repository?.pullRequest?.isInMergeQueue;
  noteWait({ kind: "pull", repo: repo.full, number, facts: { queued } });
  return queued;
}

/**
 * GitHub's record of the PR's removals from the merge queue (its timeline), newest 50: `{at, reason, actor, person}`,
 * `reason` GitHub's code, `actor` the login that removed it (`github-merge-queue` for the queue's own drops, Pendulum's
 * App when it took a stalled entry out) and `person` whether that is a user's account (a hand removal), not a bot's.
 */
export async function mergeQueueRemovals(repo, number, opts) {
  const d = await graphql(`query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { timelineItems(itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT], last: 50) { nodes { ... on RemovedFromMergeQueueEvent { createdAt reason actor { login __typename } } } } } } }`, { owner: repo.owner, name: repo.name, n: Number(number) }, opts);
  return (d?.repository?.pullRequest?.timelineItems?.nodes || []).filter(Boolean).map((e) => ({ at: e.createdAt ?? null, reason: e.reason ?? null, actor: e.actor?.login ?? null, person: e.actor?.__typename === "User" }));
}

/**
 * The PR's merge queue entry, or null when it is not in the queue: `{state, enqueuedAt, head, position}`, `state`
 * GitHub's (QUEUED, AWAITING_CHECKS, MERGEABLE, UNMERGEABLE, LOCKED), `head` the queue's merge_group commit once it is
 * made and `position` its place in the queue (1 is next).
 */
export async function mergeQueueEntry(repo, number, opts) {
  const d = await graphql(`query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { ${QUEUE_ENTRY} } } }`, { owner: repo.owner, name: repo.name, n: Number(number) }, opts);
  const facts = queueFacts(d?.repository?.pullRequest?.mergeQueueEntry);
  noteWait({ kind: "pull", repo: repo.full, number, facts });
  return facts.entry;
}

/**
 * The failed Actions runs the merge queue started for the PR since `since` (event `merge_group`), newest first:
 * `{id, sha, at, status, conclusion}`, `sha` the queue's merge_group commit. A run is the PR's when its branch is GitHub's
 * queue ref for it, `gh-readonly-queue/<base>/pr-<number>-<base sha>`. With `any`, runs of every status (one still
 * running when the queue dropped the PR on its first failed required job). Read with a token that reads Actions.
 */
export async function mergeGroupRuns(repo, number, base, since, opts, { any = false } = {}) {
  const created = since ? `&created=${encodeURIComponent(`>=${since}`)}` : "";
  const runs = (await rest(`repos/${repo.full}/actions/runs?event=merge_group${any ? "" : "&status=failure"}&exclude_pull_requests=true&per_page=100${created}`, { ...opts, paginate: true })) || [];
  const prefix = `gh-readonly-queue/${base}/pr-${Number(number)}-`;
  return runs
    .filter((r) => typeof r?.head_branch === "string" && r.head_branch.startsWith(prefix) && /^[0-9a-f]{40,64}$/.test(r.head_branch.slice(prefix.length)) && r.head_sha)
    .map((r) => ({ id: r.id, sha: r.head_sha, at: r.created_at ?? null, status: r.status ?? null, conclusion: r.conclusion ?? null }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/**
 * The branch as GitHub has it now: `{head, headAt}` its head commit and that commit's time, and `queued` how many PRs
 * wait in its merge queue (0 with no queue). One GraphQL read. Throws when the branch is not there.
 */
export async function branchState(repo, branch, opts) {
  const d = await graphql(`query($owner: String!, $name: String!, $ref: String!, $branch: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { oid ... on Commit { committedDate } } } mergeQueue(branch: $branch) { entries { totalCount } } } }`, { owner: repo.owner, name: repo.name, ref: `refs/heads/${branch}`, branch }, opts);
  const target = d?.repository?.ref?.target;
  if (!target?.oid) throw new Error(`the branch ${branch} could not be read`);
  return { head: target.oid, headAt: target.committedDate ?? null, queued: Number(d.repository.mergeQueue?.entries?.totalCount) || 0 };
}

/** Actions run `runId` itself (`status`, `updated_at`). Throws when it cannot be read (a 404 or 410: no such run now). */
export async function actionsRun(repo, runId, opts) {
  return rest(`repos/${repo.full}/actions/runs/${encodeURIComponent(runId)}`, opts);
}

/** The jobs of Actions run `runId`, their latest attempts, every page. Throws when they cannot be read. */
export async function runJobs(repo, runId, opts) {
  return (await rest(`repos/${repo.full}/actions/runs/${encodeURIComponent(runId)}/jobs?filter=latest&per_page=100`, { ...opts, paginate: true })) || [];
}

/**
 * `branch`'s merge queue now: `{base, entries}`, `base` the branch's head commit, `entries` its PRs in the queue's order
 * (`[{pr, head}]`, `head` the commit the queue merges for it). Every page (100 a page); none with no queue. Throws when
 * it cannot be read.
 */
export async function mergeQueueHeads(repo, branch, opts) {
  const out = [];
  let base = null;
  let after = null;
  for (;;) {
    const d = await graphql(`query($owner: String!, $name: String!, $branch: String!, $ref: String!, $after: String) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { oid } } mergeQueue(branch: $branch) { entries(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { position pullRequest { number } headCommit { oid } } } } } }`, { owner: repo.owner, name: repo.name, branch, ref: `refs/heads/${branch}`, after }, opts);
    base ??= d?.repository?.ref?.target?.oid ?? null;
    const got = d?.repository?.mergeQueue?.entries;
    // One that leaves the queue without merging may free a pull request that waits for it.
    for (const e of got?.nodes || []) if (e?.pullRequest?.number) noteWait({ kind: "pull", repo: repo.full, number: e.pullRequest.number, facts: { queued: true } });
    for (const e of got?.nodes || []) if (e?.pullRequest?.number && e.headCommit?.oid) out.push({ pr: e.pullRequest.number, head: e.headCommit.oid, position: e.position ?? null });
    if (!got?.pageInfo?.hasNextPage || !got.pageInfo.endCursor) break;
    after = got.pageInfo.endCursor;
  }
  return { base, entries: out.sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map(({ pr, head }) => ({ pr, head })) };
}

/** Take the PR out of the merge queue (Pendulum's App; the timeline names it as the actor). */
export async function dequeuePr(repo, nodeId, opts) {
  await graphql(`mutation($id: ID!) { dequeuePullRequest(input: {id: $id}) { mergeQueueEntry { id } } }`, { id: nodeId }, opts);
}

/** A check run as logic.mjs queueHangs reads it (queueCommitChecks, awaitChecks' `progress`). */
const commitCheck = (r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion ?? null, started_at: r.started_at ?? null, completed_at: r.completed_at ?? null, app: r.app?.id ?? null });

/** A commit status as a check run: `in_progress` while pending, else completed, `success` or failed; from its creation. */
export const statusRun = (x) => ({ id: x.id, name: x.context, status: x.state === "pending" ? "in_progress" : "completed", conclusion: x.state === "pending" ? null : x.state === "success" ? "success" : x.state, started_at: x.created_at ?? null, completed_at: x.state === "pending" ? null : (x.updated_at ?? x.created_at ?? null), details_url: x.target_url ?? null, commitStatus: true });

/**
 * The checks on a queue commit as logic.mjs queueHangs and hungOutcome read them: each check run `{id, name, status,
 * conclusion, started_at, completed_at, app}`
 * (GitHub's status: `queued`, `in_progress`, `completed`, ...; `app` its integration's id; an Actions run's id is its
 * job's) and each commit status, `in_progress` while pending, from its creation. A failed read throws, so it never reads
 * as "nothing running".
 */
export async function queueCommitChecks(repo, sha, opts) {
  const [runs, statuses] = await Promise.all([checkRuns(repo, sha, opts, { all: true }), commitStatuses(repo, sha, opts)]);
  return [...runs, ...statuses.map(statusRun)].map(commitCheck);
}

/** The gate's first request and the very same checks for judging progress. A failed read never means no CI. */
export async function queueChecks(repo, sha, gate, opts) {
  const [checks, suites] = await Promise.all([queueCommitChecks(repo, sha, opts), checkSuites(repo, sha, opts)]);
  return { checks, ...queueGate(gate, checks, suites) };
}

/**
 * How long one step of one job took in the workflow's recent green runs on the default branch or in the merge queue
 * (logic.mjs STEP_BASELINE_RUNS of them), in ms: the baseline of a step's progress (#2683). `runId` is the run the job
 * belongs to; the step is matched by its job's name and its own, and only a step that succeeded counts. Reads Actions
 * (the job token's `actions: read`). `cache` keeps the workflow, its run list and each run's jobs for one pass or watch,
 * so a step's history is read once.
 */
export async function stepDurations(repo, { runId, jobName, stepName }, opts, cache = {}) {
  cache.workflow ??= new Map();
  cache.runs ??= new Map();
  cache.jobs ??= new Map();
  if (!cache.workflow.has(runId)) cache.workflow.set(runId, rest(`repos/${repo.full}/actions/runs/${runId}`, opts).then((r) => r?.workflow_id ?? null));
  const wf = await cache.workflow.get(runId);
  if (!wf) return [];
  cache.branch ??= getRepo(repo, opts).then((r) => r?.default_branch ?? null);
  const branch = await cache.branch;
  if (!cache.runs.has(wf))
    cache.runs.set(
      wf,
      rest(`repos/${repo.full}/actions/workflows/${wf}/runs?status=success&per_page=50`, opts).then((r) =>
        (r?.workflow_runs || []).filter((x) => x?.event === "merge_group" || (branch && x?.head_branch === branch)).slice(0, STEP_BASELINE_RUNS),
      ),
    );
  const runs = await cache.runs.get(wf);
  const out = [];
  await pooled(runs, 5, async (run) => {
    if (!cache.jobs.has(run.id)) cache.jobs.set(run.id, rest(`repos/${repo.full}/actions/runs/${run.id}/jobs?per_page=100`, opts).then((r) => r?.jobs || [], () => []));
    const step = ((await cache.jobs.get(run.id)).find((j) => j?.name === jobName)?.steps || []).find((x) => x?.name === stepName && x?.conclusion === "success");
    const ms = Date.parse(step?.completed_at) - Date.parse(step?.started_at);
    if (Number.isFinite(ms) && ms >= 0) out.push(ms);
  });
  return out;
}

/**
 * The merge queue's own check timeout on the default branch (`check_response_timeout_minutes` of an active ruleset's
 * merge_queue rule), or null when no such rule is readable.
 */
export async function queueCheckTimeout(repo, opts) {
  const { branch, ids } = await branchRulesets(repo, opts);
  for (const id of ids) {
    const full = await rest(`repos/${repo.full}/rulesets/${id}`, opts);
    const m = Number(rulesOn(full, branch).find((rule) => rule.type === "merge_queue")?.parameters?.check_response_timeout_minutes);
    if (Number.isFinite(m) && m > 0) return m;
  }
  return null;
}

/**
 * Whether a failed branch-protection read shows no classic check this token can gate on: GitHub's 404 (the branch is
 * not protected) or a 403 that is no rate limit (the App's and local mode's tokens have no Administration: read, so
 * classic protection is closed to them, as strictUpToDate takes it). A rate limit, a 5xx or a network failure is not.
 */
export const classicUnseen = (e) => (e?.status === 404 || e?.status === 403) && !e.rateLimited;

/**
 * The required checks on the default branch as `{name, app}`: an active ruleset's, else branch protection's. `app` is
 * the integration the check must come from (the ruleset's `integration_id`, protection's `app_id`), or null for any.
 */
export async function requiredCheckSpecs(repo, opts) {
  const { branch, ids } = await branchRulesets(repo, opts);
  const specs = [];
  const app = (id) => (Number.isInteger(id) && id > 0 ? id : null);
  // A failed read throws, so no caller takes a ruleset unseen for one with no check.
  for (const full of await pooled(ids, READS_AT_ONCE, (id) => rest(`repos/${repo.full}/rulesets/${id}`, opts))) {
    for (const rule of rulesOn(full, branch)) if (rule.type === "required_status_checks") specs.push(...(rule.parameters?.required_status_checks || []).map((c) => ({ name: c.context, app: app(c.integration_id) })));
  }
  if (!specs.length) {
    // No protection, or protection this token cannot read (classicUnseen), is no classic check; a rate limit or a
    // transient failure throws, as a ruleset read does, so the caller waits and reads again (#1376).
    const bp = await rest(`repos/${repo.full}/branches/${encodeURIComponent(branch)}/protection`, opts).catch((e) => {
      if (classicUnseen(e)) return null;
      throw e;
    });
    const rsc = bp?.required_status_checks;
    if (rsc?.checks?.length) specs.push(...rsc.checks.map((c) => ({ name: c.context, app: app(c.app_id) })));
    else specs.push(...(rsc?.contexts || []).map((name) => ({ name, app: null })));
  }
  const key = (s) => `${s.name}\0${s.app ?? ""}`;
  return [...new Map(specs.filter((s) => s.name).map((s) => [key(s), s])).values()];
}

/** The required checks' names on the default branch (requiredCheckSpecs). */
export async function requiredChecks(repo, opts) {
  return [...new Set((await requiredCheckSpecs(repo, opts)).map((s) => s.name))];
}

/** A commit's combined status (GitHub's `commits/{sha}/status`) as check runs: each status by its context, pending in progress. */
export const statusChecks = (st) => (st?.statuses || []).map((x) => ({ name: x.context, id: x.id, started_at: x.updated_at, status: x.state === "pending" ? "in_progress" : "completed", conclusion: x.state === "success" ? "success" : x.state === "pending" ? null : "failure" }));

/** The check runs and commit statuses a stage judges together. */
export async function commitChecks(repo, sha, opts) {
  const [runs, statuses] = await Promise.all([checkRuns(repo, sha, opts), commitStatuses(repo, sha, opts)]);
  return [...runs, ...statusChecks({ statuses })];
}

/** The named checks on a commit, from its check-runs and its commit statuses (logic.mjs evaluateChecks). */
export async function checksOn(repo, sha, names, opts) {
  return evaluateChecks(names, await commitChecks(repo, sha, opts));
}

/** One commit as the REST API shows it (parents, committer, signature verification). */
export async function getCommit(repo, sha, opts) {
  return rest(`repos/${repo.full}/commits/${sha}`, opts);
}

/** Whether `sha` is on the default branch (an ancestor of its tip, or the tip). */
export async function onDefaultBranch(repo, sha, opts) {
  const branch = (await getRepo(repo, opts)).default_branch;
  return headOnBranch(await rest(`repos/${repo.full}/compare/${sha}...${encodeURIComponent(branch)}`, opts).catch(() => null));
}

/** Whether a compare of a head with a branch (`compare`, GitHub's, null when unread) has the head on it: identical, or the branch ahead. */
export const headOnBranch = (compare) => compare?.status === "identical" || compare?.status === "ahead";

// ---------------------------------------------------------------- projects

const PROJECT_FIELDS = `
  id title number
  field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name color description } } }
`;

/** The board's title: one per repository, since org projects share one namespace. */
export const projectTitle = (repo) => `Pendulum: ${repo.name}`;

/**
 * The repository's Pendulum project, or null: by identity, the board whose node id the `project` setting holds
 * (`opts.project`, local mode's settings; else PENDULUM_PROJECT, the workflow's env block on Actions), which setup records
 * as it makes the board, when that board is linked to this repository; with no id recorded, the board linked to the
 * repository titled exactly "Pendulum: <repo>" (projectTitle, the title setup gives it). A recorded id that names no board,
 * or one not linked to this repository, is no board: nothing else stands in.
 */
export async function findProject(repo, opts) {
  return drive(findProjectSteps(repo, String(opts?.project ?? process.env.PENDULUM_PROJECT ?? "").trim()), projectRead(repo, opts));
}

/**
 * findProject as steps (steps.mjs) for the recorded board id `id` ("" with none): `{read: "board", id, after}`, the board
 * and its linked repositories from `after` (with this repository's id); else `{read: "projects"}`, the repository's
 * linked boards, and `{read: "owner projects"}`, the board found from its owner's side (null when not found; thrown when
 * GitHub refuses the token, which the repository's own list may show as empty).
 */
export function* findProjectSteps(repo, id) {
  if (id) {
    // Only a board linked to this repository: a workflow copied from another repository names that one's board. Its
    // linked repositories are read page by page (100 a page) until this one shows or none are left.
    let after = null;
    let board = null;
    let rid = null;
    for (;;) {
      const byId = yield { read: "board", id, after };
      rid ??= byId?.repository?.id ?? null;
      if (!byId?.node?.id || !rid) return null;
      const { repositories, ...fields } = byId.node;
      board ??= fields;
      if ((repositories?.nodes || []).some((r) => r?.id === rid)) return { ...board, repositoryId: rid };
      if (!repositories?.pageInfo?.hasNextPage || !repositories.pageInfo.endCursor) return null;
      after = repositories.pageInfo.endCursor;
    }
  }
  const data = yield { read: "projects" };
  const nodes = data?.repository?.projectsV2?.nodes || [];
  let project = nodes.find((p) => p.title === projectTitle(repo)) || null;
  // A repository's own list of linked projects can stay empty for a while after the link (seen on a new repository
  // for over an hour, while the project listed the repository): look the board up from its owner's side too.
  if (!project && data?.repository?.id) {
    try {
      project = yield { read: "owner projects" };
    } catch (e) {
      // The empty list above was no answer either: this token may not see the owner's boards (#1980).
      if (graphqlRefused(e)) throw e;
      project = null;
    }
  }
  return project ? { ...project, repositoryId: data.repository.id } : null;
}

/** The read of a findProjectSteps step. */
export const projectRead = (repo, opts) => (step) => {
  if (step.read === "board") return graphql(`query($id: ID!, $owner: String!, $name: String!, $after: String) { node(id: $id) { ... on ProjectV2 { ${PROJECT_FIELDS} repositories(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } } } repository(owner: $owner, name: $name) { id } }`, { id: step.id, owner: repo.owner, name: repo.name, after: step.after }, opts);
  if (step.read === "projects") return graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id projectsV2(first: 20) { nodes { ${PROJECT_FIELDS} } } } }`, { owner: repo.owner, name: repo.name }, opts);
  return ownerSideProject(repo, opts);
};

async function ownerSideProject(repo, opts) {
  const list = `projectsV2(first: 20, query: $q) { nodes { ${PROJECT_FIELDS} repositories(first: 50) { nodes { name owner { login } } } } }`;
  const data = await graphql(
    `query($owner: String!, $q: String!) { repositoryOwner(login: $owner) { ... on Organization { ${list} } ... on User { ${list} } } }`,
    { owner: repo.owner, q: projectTitle(repo) },
    opts,
  );
  const linked = (p) => (p.repositories?.nodes || []).some((r) => r.owner?.login && sameRepo(`${r.owner.login}/${r.name}`, repo.full));
  const hit = (data?.repositoryOwner?.projectsV2?.nodes || []).find((p) => p.title === projectTitle(repo) && linked(p));
  if (!hit) return null;
  const { repositories, ...project } = hit;
  return project;
}

export async function repositoryNodeId(repo, opts) {
  const data = await graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id owner { id __typename } } }`, { owner: repo.owner, name: repo.name }, opts);
  return data.repository;
}

/** The project item for an issue, with its Status name, or null. */
export async function projectItem(project, repo, issueNumber, opts) {
  const data = await graphql(
    `query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { issue(number: $n) { id projectItems(first: 20) { nodes { id project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } } }`,
    { owner: repo.owner, name: repo.name, n: Number(issueNumber) },
    opts,
  );
  const issue = data?.repository?.issue;
  if (!issue) return null;
  const item = (issue.projectItems?.nodes || []).find((i) => i.project?.id === project.id);
  return { issueId: issue.id, itemId: item?.id ?? null, status: item?.fieldValueByName?.name ?? null };
}

/** Statuses of many issues in one query (dispatch). Returns {number: status|null}. */
export async function projectStatuses(project, repo, numbers, opts) {
  return (await boardRead(project, repo, numbers, opts)).cards;
}

/** The board's filter for the cards of closed issues not in Done (boardSteps `closed`): GitHub's own Projects filter. */
export const CLOSED_CARDS_QUERY = "is:issue is:closed -status:Done";
/** How many of them one read lists: the next read lists the rest, since each one moved to Done leaves the filter. */
export const CLOSED_CARDS_PAGE = 100;
const STATUSES_CHUNK = 25;

/**
 * The board read (dispatch): `{cards, closed}`, `cards` the Status of each issue in `numbers` on `project` ({number:
 * status|null}), and with `closed` asked for, `closed` the board's cards of closed issues not in Done (CLOSED_CARDS_QUERY,
 * at most CLOSED_CARDS_PAGE), each `{itemId, number, repo, status, closedAt, labels}`, read in the first statuses
 * query, so a tick with Objectives to read pays no call for them; null when not asked for, or when the read with them was
 * refused (a host whose Projects take no filter) and the statuses were read alone.
 */
export async function boardRead(project, repo, numbers, opts, { closed = false } = {}) {
  return drive(boardSteps(project, numbers, { closed }), (step) => statusesRead(project, repo, step, opts));
}

const statusName = (item) => item?.fieldValueByName?.name ?? null;

/**
 * boardRead as steps (steps.mjs): `{read: "statuses", numbers, closed}` for each chunk of 25 issues, the first one
 * carrying the closed cards' list when `closed` is asked for (alone when `numbers` is empty). A first read with them that
 * GitHub refuses (not a passing failure) is made again without them: the statuses never wait on that list.
 */
export function* boardSteps(project, numbers, { closed = false } = {}) {
  const cards = {};
  let list = null;
  const chunks = [];
  for (let i = 0; i < numbers.length; i += STATUSES_CHUNK) chunks.push(numbers.slice(i, i + STATUSES_CHUNK));
  if (closed && !chunks.length) chunks.push([]);
  for (const [k, slice] of chunks.entries()) {
    let data;
    const withClosed = closed && k === 0;
    try {
      data = yield { read: "statuses", numbers: slice, closed: withClosed };
    } catch (e) {
      // A passing failure fails the statuses as it always did; a refusal of the list itself (a host whose Projects take
      // no filter) leaves the statuses to a read of their own.
      if (!withClosed || transientError(e)) throw e;
      log(`the board's closed cards could not be read (${String(e?.message || e).slice(0, 120)}); statuses read alone`);
      if (!slice.length) break;
      data = yield { read: "statuses", numbers: slice, closed: false };
    }
    for (const v of Object.values(data?.repository || {})) {
      if (!v?.number) continue;
      const item = (v.projectItems?.nodes || []).find((it) => it.project?.id === project.id);
      cards[v.number] = statusName(item);
    }
    if (withClosed && data?.board) {
      list = (data.board.items?.nodes || [])
        .filter((it) => Number.isSafeInteger(it?.content?.number))
        .map((it) => ({ itemId: it.id, number: it.content.number, repo: it.content.repository?.nameWithOwner ?? null, status: statusName(it), closedAt: it.content.closedAt ?? null, labels: (it.content.labels?.nodes || []).map((l) => l.name) }));
    }
  }
  return { cards, closed: list };
}

/** The read of one boardSteps step: its issues' Status on `project`, and the closed cards' list with `closed`. */
async function statusesRead(project, repo, { numbers, closed }, opts) {
  const fields = numbers.map((n, j) => `i${j}: issue(number: ${n}) { number projectItems(first: 20) { nodes { project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } }`).join("\n");
  const parts = [];
  const params = [];
  const variables = {};
  if (numbers.length) {
    parts.push(`repository(owner: $owner, name: $name) { ${fields} }`);
    params.push("$owner: String!", "$name: String!");
    Object.assign(variables, { owner: repo.owner, name: repo.name });
  }
  if (closed) {
    parts.push(`board: node(id: $p) { ... on ProjectV2 { items(first: ${CLOSED_CARDS_PAGE}, query: $q) { nodes { id fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } content { ... on Issue { number closedAt repository { nameWithOwner } labels(first: 50) { nodes { name } } } } } } } }`);
    params.push("$p: ID!", "$q: String!");
    Object.assign(variables, { p: project.id, q: CLOSED_CARDS_QUERY });
  }
  return (await graphql(`query(${params.join(", ")}) { ${parts.join(" ")} }`, variables, opts)) ?? {};
}

/** Move an issue's card to a Status column, adding it to the project when absent; a card already there is not written. */
export async function moveCard(project, repo, issueNumber, status, opts) {
  if (!project) return false;
  statusOption(project, status);
  const item = await projectItem(project, repo, issueNumber, opts);
  if (!item) return false;
  if (item.itemId && item.status?.toLowerCase() === status.toLowerCase()) return true;
  let itemId = item.itemId;
  if (!itemId) {
    const added = await graphql(`mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: {projectId: $p, contentId: $c}) { item { id } } }`, { p: project.id, c: item.issueId }, opts);
    itemId = added.addProjectV2ItemById.item.id;
  }
  await setCardStatus(project, itemId, status, opts);
  return true;
}

function statusOption(project, status) {
  const option = project.field?.options?.find((o) => o.name.toLowerCase() === status.toLowerCase());
  if (!option) throw new Error(`project has no Status option ${status}`);
  return option;
}

/** Set the card `itemId` on `project` (one already read, as boardRead's closed cards are) to a Status column: one call. */
export async function setCardStatus(project, itemId, status, opts) {
  const option = statusOption(project, status);
  await graphql(
    `mutation($p: ID!, $i: ID!, $f: ID!, $o: String!) { updateProjectV2ItemFieldValue(input: {projectId: $p, itemId: $i, fieldId: $f, value: {singleSelectOptionId: $o}}) { projectV2Item { id } } }`,
    { p: project.id, i: itemId, f: project.field.id, o: option.id },
    opts,
  );
}

export const COLUMNS = ["Queued", "Waiting", "Running", "In review", "Blocked", "Done"];
/** Each Status option's colour, as setup makes it. */
export const COLUMN_COLORS = Object.freeze({ Queued: "GRAY", Waiting: "PURPLE", Running: "BLUE", "In review": "YELLOW", Blocked: "RED", Done: "GREEN" });

/**
 * A board's Status options with every column of COLUMNS (#1356): each of `existing` (its options as read: `{id, name,
 * color, description}`) kept with its `id`, which GitHub's update needs to keep the cards' values (an option sent
 * without one is a new option, and every card on the old one loses its Status), and each missing column made new,
 * placed before the first existing column it precedes in COLUMNS, else at the end.
 */
export function statusOptions(existing = []) {
  const have = new Set(existing.map((o) => o.name));
  const missing = COLUMNS.filter((c) => !have.has(c));
  const out = [];
  const add = (name) => out.push({ name, color: COLUMN_COLORS[name], description: "" });
  for (const o of existing) {
    const at = COLUMNS.indexOf(o.name);
    if (at >= 0) for (const m of missing) if (COLUMNS.indexOf(m) < at && !out.some((x) => x.name === m)) add(m);
    out.push({ id: o.id, name: o.name, color: o.color || "GRAY", description: o.description || "" });
  }
  for (const m of missing) if (!out.some((x) => x.name === m)) add(m);
  return out;
}

/** statusOptions' list as the GraphQL literal of `singleSelectOptions` (ProjectV2SingleSelectFieldOptionInput). */
export const optionsLiteral = (options) => options.map((o) => `{${o.id ? `id: ${JSON.stringify(o.id)}, ` : ""}name: ${JSON.stringify(o.name)}, color: ${o.color}, description: ${JSON.stringify(o.description)}}`).join(", ");

/** Create the Pendulum project with its Status options (COLUMNS) and link it to the repository. */
export async function createProject(repo, opts) {
  const { id: repositoryId, owner } = await repositoryNodeId(repo, opts);
  const created = await graphql(`mutation($o: ID!, $t: String!) { createProjectV2(input: {ownerId: $o, title: $t}) { projectV2 { id number } } }`, { o: owner.id, t: projectTitle(repo) }, opts);
  const project = created.createProjectV2.projectV2;
  await graphql(`mutation($p: ID!, $r: ID!) { linkProjectV2ToRepository(input: {projectId: $p, repositoryId: $r}) { repository { id } } }`, { p: project.id, r: repositoryId }, opts);
  // A new project already has a Status field with Todo/In Progress/Done; replace its options.
  const fields = await graphql(`query($p: ID!) { node(id: $p) { ... on ProjectV2 { field(name: "Status") { ... on ProjectV2SingleSelectField { id } } } } }`, { p: project.id }, opts);
  const fieldId = fields.node.field?.id;
  const options = optionsLiteral(statusOptions());
  if (fieldId) {
    // UpdateProjectV2FieldInput takes fieldId only (no projectId): the field already belongs to the project.
    await graphql(`mutation($f: ID!) { updateProjectV2Field(input: {fieldId: $f, singleSelectOptions: [${options}]}) { projectV2Field { ... on ProjectV2SingleSelectField { id } } } }`, { f: fieldId }, opts);
  } else {
    await graphql(`mutation($p: ID!) { createProjectV2Field(input: {projectId: $p, dataType: SINGLE_SELECT, name: "Status", singleSelectOptions: [${options}]}) { projectV2Field { ... on ProjectV2SingleSelectField { id } } } }`, { p: project.id }, opts);
  }
  return project;
}

// --------------------------------------------------------------- artifacts

/**
 * Whether an Actions artifact came from a run of this repository's own code, not a fork's: its workflow run's head
 * repository is the run's repository (GitHub's `workflow_run.head_repository_id` and `repository_id` on the artifact). A
 * fork's pull request run can upload an artifact of any name, so its usage records are never Pendulum's; an artifact that
 * names no repository id is not read either.
 */
export const ownRunArtifact = (a) => Number.isSafeInteger(a?.workflow_run?.repository_id) && a.workflow_run.head_repository_id === a.workflow_run.repository_id;

/**
 * Today's spend on every route (dispatch.mjs todaysSpend, #909): the spend lines in
 * the progress comments and a sandbox stage's vendor comments updated today, and the decision-spend lines dated today
 * (decision calls made outside any stage, decision-spend.mjs, on every route) in any Pendulum comment, written by
 * Pendulum or someone who can push, as `{usd, unknown, byBilling}` (logic.mjs spendOf and decisionSpendOf: the known
 * dollars, the runs of unknown cost, the dollars by billing; a decision call's are `api`, billed to the gateway key).
 * The comments read are those updated since the start of the day before, so a line written just after midnight still
 * counts on the day it names. Every stage writes its spend line here and marks its usage artifact `spendInProgress`, so
 * nothing here is counted twice with the artifacts.
 */
export async function localSpendToday(repo, { dateIso = new Date().toISOString().slice(0, 10), token, cache = null, authors = null } = {}) {
  const since = new Date(Date.parse(`${dateIso}T00:00:00Z`) - 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  // One paged read of the repository's comments updated since (issues and PRs alike), not one per Objective.
  // Only Pendulum's marked comments count, so only their authors' push access is verified.
  const comments = await verifyAuthors(repo, ((await rest(`repos/${repo.full}/issues/comments?since=${since}&per_page=100`, { token, paginate: true, cache })) || []).filter((c) => /^<!-- pendulum:\d+:/.test(c.body || "")), authors ?? { token });
  return localSpendOf(comments, dateIso);
}

/**
 * localSpendToday's sum over the repository's `comments` (their authors verified, verifyAuthors) on day `dateIso`:
 * every decision-spend line dated that day in a Pendulum comment, and the spend line of each progress or vendor comment
 * updated that day, by Pendulum or someone who can push (trustedAuthor), as `{usd, unknown, byBilling}`.
 */
export function localSpendOf(comments, dateIso) {
  let usd = 0;
  let unknown = 0;
  const lines = [];
  for (const c of withStageSections(comments)) {
    if (!trustedAuthor(c) || !/^<!-- pendulum:\d+:/.test(c.body || "")) continue;
    const d = decisionSpendOf(c.body, { date: dateIso });
    usd += d.usd;
    unknown += d.unknown;
    lines.push(d.byBilling);
    if (!String(c.updated_at || "").startsWith(dateIso) || !/^<!-- pendulum:\d+:(?:progress|vendor):/.test(c.body || "")) continue;
    const s = spendOf(c.body);
    usd += s.usd;
    unknown += s.unknown;
    lines.push(s.byBilling);
  }
  // The known dollars by what they are (usage.mjs BILLING), said beside the day's figure.
  return { usd, unknown, byBilling: addBilling(...lines) };
}

/**
 * One artifact downloaded into a folder of its own, which `read(dir)` reads before it is removed; `gh run download`
 * unpacks it, so nothing beyond gh is needed. Returns `read`'s value.
 */
export async function downloadArtifact(repo, artifact, token, read, { timeoutMs = 120_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-usage-"));
  try {
    await run("gh", ["run", "download", String(artifact.workflow_run?.id), "-n", artifact.name, "-D", dir, "-R", repo.full], { env: env(token), timeoutMs });
    return await read(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** An artifact's usage record (its result.json, or usage/result.json), or null when it holds none (downloadArtifact). */
export const downloadArtifactResult = (repo, artifact, token) =>
  downloadArtifact(repo, artifact, token, (dir) => {
    const file = [join(dir, "result.json"), join(dir, "usage", "result.json")].find(existsSync);
    return file ? JSON.parse(readFileSync(file, "utf8")) : null;
  });

// ------------------------------------------------------------------- jobs

/** The workflow file this run belongs to (GITHUB_WORKFLOW_REF), else pendulum.yml. */
export const workflowFile = (env = process.env) => /\/(\.github\/workflows\/([^@/]+))@/.exec(env.GITHUB_WORKFLOW_REF || "")?.[2] || "pendulum.yml";

/**
 * The work job's last step, which ticks the dispatcher as the job ends (workflow-template.yml): its `number` as GitHub's
 * jobs API lists the job's steps, from the workflow file `doc` the run ran. GitHub's own "Set up job" is 1, and
 * "Initialize containers" follows it when the job has a `container` or `services`. The job's steps follow in order: a
 * skipped one keeps its number, and a composite action counts as one. Only GitHub's post steps come after the tick, so a
 * step of that number or later that has started says the tick has. Null when the file has no work job with steps.
 */
export function finalTickStep(doc) {
  const work = doc?.jobs?.work;
  if (!Array.isArray(work?.steps) || !work.steps.length) return null;
  return work.steps.length + 1 + (work.container || work.services ? 1 : 0);
}

/**
 * finalTickStep of the workflow file a run ran, at its commit, read once per file and commit. Null when the read
 * failed, even for a strict caller: a job not seen as finishing is still live, and its own tick still comes.
 */
const tickSteps = new Map();
function runTickStep(repo, run, opts) {
  const path = run.path || `.github/workflows/${workflowFile()}`;
  const key = `${repo.full}/${path}@${run.head_sha}`;
  if (!tickSteps.has(key)) {
    const text = rest(`repos/${repo.full}/contents/${path}?ref=${run.head_sha}`, { ...opts, raw: "Accept: application/vnd.github.raw+json" }).catch(() => null);
    tickSteps.set(key, text.then((t) => {
      try {
        return t == null ? null : finalTickStep(parseYaml(String(t)));
      } catch {
        return null;
      }
    }));
  }
  return tickSteps.get(key);
}

/**
 * The Objectives with a live Pendulum job, by kind: `work (N)` and `review (pendulum/N)` jobs not yet completed, and the
 * dispatcher's wakes queued or sleeping (`wake (<kind> <iso>)`, logic.mjs parseWake) as `wakes: [{kind, at, startedAt}]`.
 * `finishing`: the live work jobs whose final tick step (finalTickStep of the run's own workflow file, at its commit)
 * has started or ended, so the tick it fires may read the job before GitHub marks it completed. `strict` throws on a
 * failed read instead of treating it as "none running" (a caller that must fail safe).
 */
export async function activePendulumJobs(repo, opts, { strict = false } = {}) {
  const out = { work: new Set(), review: new Set(), wakes: [], finishing: new Set() };
  const read = (path) => rest(path, opts).catch((e) => {
    if (strict) throw e;
    return null;
  });
  for (const status of ["in_progress", "queued", "waiting", "requested", "pending"]) {
    const runs = (await read(`repos/${repo.full}/actions/workflows/${workflowFile()}/runs?status=${status}&per_page=50`))?.workflow_runs || [];
    for (const run of runs) {
      const jobs = (await read(`repos/${repo.full}/actions/runs/${run.id}/jobs?per_page=100`))?.jobs || [];
      // The workflow file is read only for a run with a live work job.
      liveJobsOf(jobs, out, liveJobsOf(jobs).work.size ? await runTickStep(repo, run, opts) : null);
    }
  }
  return out;
}

/**
 * One run's `jobs` added to activePendulumJobs' `out` by kind (work, finishing, review, wakes); a completed job is none.
 * `tickStep`: the run's finalTickStep; null leaves no job finishing.
 */
export function liveJobsOf(jobs, out = { work: new Set(), review: new Set(), wakes: [], finishing: new Set() }, tickStep = null) {
  for (const j of jobs) {
    if (j.status === "completed") continue;
    const w = /^work \((\d+)\)$/.exec(j.name || "");
    if (w) out.work.add(Number(w[1]));
    const ticked = (st) => Number.isInteger(st?.number) && st.number >= tickStep && (st.status === "in_progress" || st.status === "completed");
    if (w && Number.isInteger(tickStep) && (j.steps || []).some(ticked)) out.finishing.add(Number(w[1]));
    const r = /^review \(pendulum\/(\d+)\)$/.exec(j.name || "");
    if (r) out.review.add(Number(r[1]));
    const wake = parseWake(j.name);
    if (wake) out.wakes.push({ ...wake, startedAt: j.status === "in_progress" ? (j.started_at ?? null) : null });
  }
  return out;
}

/**
 * When the issue's text last changed on its timeline: its latest rename, or the latest `labeled` or `unlabeled` event of a
 * label `labelled(name)` holds for (an Objective's harness and model labels, choice.mjs isChoiceLabel); null when none.
 */
export async function issueTextChangedAt(repo, number, opts, labelled = () => false) {
  return textChangedIn(await issueTimeline(repo, number, opts), labelled);
}

/** issueTextChangedAt on timeline events already read. */
export function textChangedIn(events, labelled = () => false) {
  let last = null;
  for (const e of events) {
    const counts = e.event === "renamed" || ((e.event === "labeled" || e.event === "unlabeled") && labelled(e.label?.name));
    if (counts && (!last || Date.parse(e.created_at) > Date.parse(last))) last = e.created_at;
  }
  return last;
}

/** When `label` (one name, or any of several) was last applied (a human's recovery re-applies the Objective label), or null. */
export async function objectiveLabeledAt(repo, number, label, opts) {
  return labeledAtIn(await issueTimeline(repo, number, opts), label);
}

/** objectiveLabeledAt on timeline events already read. */
export function labeledAtIn(events, label) {
  const names = [].concat(label);
  let last = null;
  for (const e of events) if (e.event === "labeled" && names.includes(e.label?.name) && (!last || Date.parse(e.created_at) > Date.parse(last))) last = e.created_at;
  return last;
}

/**
 * Who last applied each of `names`, from the issue's timeline: {name: {at, actor}} (the actor as GitHub gives it), a name
 * with no `labeled` event left out. With `event` "unlabeled", who last removed each.
 */
export async function labelersOf(repo, number, names, opts, event = "labeled") {
  const want = new Set(names);
  const events = await issueTimeline(repo, number, opts);
  const out = {};
  for (const e of events) {
    const n = e.label?.name;
    if (e.event !== event || !want.has(n)) continue;
    if (!out[n] || Date.parse(e.created_at) > Date.parse(out[n].at)) out[n] = { at: e.created_at, actor: e.actor ?? null };
  }
  return out;
}

/** The issue's latest `labeled` event of `label`: {at, actor} (the actor as GitHub gives it), or null when it has none. */
export async function labeledBy(repo, number, label, opts) {
  const events = await issueTimeline(repo, number, opts);
  let last = null;
  for (const e of events) if (e.event === "labeled" && e.label?.name === label && (!last || Date.parse(e.created_at) > Date.parse(last.at))) last = { at: e.created_at, actor: e.actor ?? null };
  return last;
}

/** When `label` last came off the issue (its latest `unlabeled` event), or null when it never did. */
export async function labelRemovedAt(repo, number, label, opts) {
  const events = await issueTimeline(repo, number, opts);
  let last = null;
  for (const e of events) if (e.event === "unlabeled" && e.label?.name === label && (!last || Date.parse(e.created_at) > Date.parse(last))) last = e.created_at;
  return last;
}

/** Whether an active ruleset puts a merge queue on the default branch. */
export async function hasMergeQueue(repo, opts) {
  const { branch, ids } = await branchRulesets(repo, opts);
  // A failed read throws: the caller's default (a queue) stands, never a "no queue" read from a ruleset unseen.
  const found = await pooled(ids, READS_AT_ONCE, (id) => rest(`repos/${repo.full}/rulesets/${id}`, opts).then((full) => ({ queue: rulesOn(full, branch).some((rule) => rule.type === "merge_queue") }), (error) => ({ error })));
  if (found.some((f) => f.queue)) return true;
  const failed = found.find((f) => f.error);
  if (failed) throw failed.error;
  return false;
}

/** The repository's default `branch` and the `ids` of its active rulesets for branches, which only its own page names the branches of (rulesOn). */
async function branchRulesets(repo, opts) {
  const [{ default_branch: branch }, ids] = await Promise.all([getRepo(repo, opts), activeBranchRulesets(repo, opts)]);
  return { branch, ids };
}

export async function activeBranchRulesets(repo, opts) {
  const list = await listRulesets(repo, opts);
  return list.filter((r) => r.target === "branch" && r.enforcement === "active").map((r) => r.id);
}

/** The rules a ruleset (`full`, its own page) sets on the default branch `branch`; none when it is for other branches. */
export const rulesOn = (full, branch) => ((full?.conditions?.ref_name?.include || []).some((i) => i === `refs/heads/${branch}` || i === "~DEFAULT_BRANCH") ? full.rules || [] : []);

/**
 * Whether the default branch's rules require a PR's branch to be up to date before it merges (GitHub's "require
 * branches to be up to date"): an active ruleset rule on the branch (`rules/branches/{branch}`, which every route's token
 * reads: the App's, a local loop's, the job's) of type `required_status_checks` with
 * `strict_required_status_checks_policy`. Classic branch protection is not read: an App token without Administration:
 * read cannot, so the routes would disagree. A 403 (not a rate limit) or 404 (no rules this token may see) is false;
 * any other failed read throws.
 */
export async function strictUpToDate(repo, opts) {
  const branch = (await getRepo(repo, opts)).default_branch;
  let rules;
  try {
    rules = (await rest(`repos/${repo.full}/rules/branches/${encodeURIComponent(branch)}?per_page=100`, { ...opts, paginate: true })) || [];
  } catch (e) {
    if (e?.status === 404 || (e?.status === 403 && !e.rateLimited)) return false;
    throw e;
  }
  return rules.some((r) => r?.type === "required_status_checks" && r.parameters?.strict_required_status_checks_policy === true);
}

// -------------------------------------------------------------- repo facts

export async function getRepo(repo, opts) {
  return rest(`repos/${repo.full}`, opts);
}

export async function listRulesets(repo, opts) {
  return (await rest(`repos/${repo.full}/rulesets?per_page=100`, opts)) || [];
}

/** Create or update the Pendulum ruleset on the default branch: merge queue (unless `queue: false`), required checks, no deletion/force push. */
export async function ensureRuleset(repo, { branch, checks, queue = true }, opts) {
  const existing = (await listRulesets(repo, opts)).find((r) => r.name === "pendulum");
  const rules = [
    { type: "deletion" },
    { type: "non_fast_forward" },
    { type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: false, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false, allowed_merge_methods: ["squash"] } },
  ];
  if (queue) rules.push({ type: "merge_queue", parameters: { merge_method: "SQUASH", max_entries_to_build: 5, min_entries_to_merge: 1, max_entries_to_merge: 5, min_entries_to_merge_wait_minutes: 5, grouping_strategy: "ALLGREEN", check_response_timeout_minutes: 60 } });
  if (checks.length) rules.push({ type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: checks.map((context) => ({ context })) } });
  const body = {
    name: "pendulum",
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: [`refs/heads/${branch}`], exclude: [] } },
    rules,
  };
  if (existing) return rest(`repos/${repo.full}/rulesets/${existing.id}`, { ...opts, method: "PUT", body });
  return rest(`repos/${repo.full}/rulesets`, { ...opts, method: "POST", body });
}

/**
 * Learn the repository's writers (push or more; org members and owners included, whatever their membership's
 * visibility) so trustedAuthor can tell them apart from strangers. Read again when older than WRITERS_TTL_MS, or for
 * another repository; a failed read is logged, an earlier list of this repository's stays in use, and a MEMBER or
 * COLLABORATOR author the list does not name counts only on its own permission read (verifyAuthors). True when a list
 * read for this repository is in memory.
 */
const WRITERS_TTL_MS = 10 * 60_000;
const primed = new Map();
/**
 * Whether the writer list in memory needs no read for `repoFull` (primeWriters), last read at `at` (ms; undefined for
 * never): it is this repository's (a process serving several reads it again per repository), a list was read (reads for
 * another repository start it over: logic.mjs setVerified) and it is younger than WRITERS_TTL_MS.
 */
export const writersFresh = (repoFull, at, now = Date.now()) => sameRepo(writersRepo(), repoFull) && writersListed() && now - (at ?? -Infinity) < WRITERS_TTL_MS;
export async function primeWriters(repo, opts, { maintainers = null } = {}) {
  if (maintainers) setMaintainers(repo.full, maintainers);
  const [, known] = await Promise.all([selfLogin() || primeSelf(opts), refreshWriters(repo, opts)]);
  return known;
}

async function refreshWriters(repo, opts) {
  // A long-lived loop (local serve) re-reads them, so access revoked meanwhile stops counting within minutes.
  // Fresh and for this repository: the list is one per process, so another repository's read never counts here.
  // Listed too: reads for another repository start the list over (logic.mjs setVerified), so this one's is read again.
  if (writersFresh(repo.full, primed.get(repo.full))) return true;
  try {
    const list = (await rest(`repos/${repo.full}/collaborators?affiliation=all&permission=push&per_page=100`, { ...opts, paginate: true })) || [];
    setWriters(repo.full, list.map((u) => u.login));
    primed.set(repo.full, Date.now());
    log(`${list.length} writer(s) of ${repo.full} known`);
    return true;
  } catch (e) {
    // Not marked primed: the next call tries again. An earlier list of this repository's stays in use meanwhile.
    log(`writers of ${repo.full} could not be read (${e.status || String(e.message).slice(0, 80)}); writers count only by a pinned id or their own permission read`);
    return sameRepo(writersRepo(), repo.full) && writersListed();
  }
}

/**
 * Learn the login this process writes as (logic.mjs setSelf), from its token's own identity and never from a comment:
 * `GET /user` for a person's token (local mode), else GraphQL's viewer (an installation token, as `<slug>[bot]`). On
 * Actions the TokenKeeper already set it from the App's own record when it minted the token. A failed read leaves it
 * unknown, logged; Pendulum then trusts markers by push access alone and Blocks where it must know its own records.
 */
export async function primeSelf(opts) {
  try {
    const u = await rest("user", opts);
    if (u?.login) setSelf(u.type === "Bot" && !u.login.endsWith("[bot]") ? `${u.login}[bot]` : u.login);
  } catch {
    // Ended by its caller (rest's signals): no second read.
    if (opts?.signal?.aborted || opts?.stopSignal?.aborted) return selfLogin();
    try {
      const v = (await graphql("query { viewer { login __typename } }", {}, opts))?.viewer;
      if (v?.login) setSelf(v.__typename === "Bot" && !v.login.endsWith("[bot]") ? `${v.login}[bot]` : v.login);
    } catch (e) {
      log(`Pendulum's own login could not be read from its token (${String(e.message).slice(0, 80)}); its markers count by push access only`);
    }
  }
  return selfLogin();
}

/**
 * Verify the push access of `items`' authors (comments, reviews, timeline events) that only a permission read can tell
 * (logic.mjs unverifiedAuthors: MEMBER and COLLABORATOR authors the writer list does not name), so trustedAuthor, which
 * reads no API, counts each as a writer only on GitHub's own answer of write, maintain or admin. Each login is read at
 * most once per window of logic.mjs VERIFIED_TTL_MS (its answer counts no longer), at most AUTHOR_READS_MAX reads a
 * window in all. A read that fails, or one past that bound, leaves the author untrusted; a failed one is read again only
 * after FAILED_READ_MS, and a login past the bound is logged once a window. For a repository other than the one the
 * writer list is for, that list starts over (logic.mjs setVerified), as primeWriters' does. Returns `items`.
 */
export const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);
const authorReads = new Map();
export async function verifyAuthors(repo, items, opts) {
  if (!Array.isArray(items)) return items;
  for (const login of unverifiedAuthors(repo.full, items)) {
    const key = `${repo.full}\n${login}`;
    if (!authorReads.has(key)) {
      const take = takeAuthorRead(repo.full, login);
      if (take !== true) {
        if (take === "over") log(`writers: ${login}'s permission on ${repo.full} is not read (over ${AUTHOR_READS_MAX} reads in ${VERIFIED_TTL_MS / 60_000} minutes); their comments count as no writer's until then`);
        continue;
      }
      authorReads.set(
        key,
        collaboratorPermission(repo, login, opts).then(
          (p) => setVerified(repo.full, login, WRITE_PERMISSIONS.has(p)),
          (e) => {
            setReadFailed(repo.full, login);
            log(`writers: ${login}'s permission on ${repo.full} could not be read (${e?.status || String(e?.message).slice(0, 60)}); their comments count as no writer's${permissionRefused(e) ? ": the token is refused that read" : " for now"}`);
          },
        ).finally(() => authorReads.delete(key)),
      );
    }
    await authorReads.get(key);
  }
  return items;
}

export async function collaboratorPermission(repo, login, opts) {
  try {
    const d = await rest(`repos/${repo.full}/collaborators/${encodeURIComponent(login)}/permission`, opts);
    return d?.permission ?? null;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}
