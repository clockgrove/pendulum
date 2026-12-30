// Mint a short-lived installation token from the adopter's Pendulum GitHub App.
// Node's crypto signs the RS256 JWT, so no dependency and no extra action is
// needed; the same code serves the Action and `/pendulum doctor` on a laptop.
// Only setup's app step creates an App (lib/app-manifest.mjs); everything here verifies and uses the one it is given.
import { sameRepo } from "./logic.mjs";
import { hosted } from "./hosted-calls.mjs";
import { holdSecrets } from "./inputs.mjs";
import { drive } from "./steps.mjs";
import { createSign } from "node:crypto";
import { NetworkDown, OUTAGE, RATE_LIMIT_SPENT, downFor, fetchFailureCode, networkBack, quotaNow, spentCandidate, spentResetOf, stoppedWaiting, unreachableCode, waitingOutages } from "./network.mjs";

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** The App JWT (RFC 7519, RS256), valid for 9 minutes, issued 30 s in the past for clock skew. */
export function appJwt(appId, privateKeyPem, now = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 30, exp: now + 9 * 60, iss: String(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  const sig = signer.sign(normalizePem(privateKeyPem));
  return `${header}.${payload}.${b64url(sig)}`;
}

/** Secrets pasted into GitHub sometimes lose their newlines; restore the PEM body to 64-column lines. */
export function normalizePem(pem) {
  const s = String(pem || "").trim();
  if (s.includes("\n")) return s;
  const m = /^(-----BEGIN [A-Z ]+-----)\s*(.*?)\s*(-----END [A-Z ]+-----)$/.exec(s);
  if (!m) return s;
  return `${m[1]}\n${m[2].replace(/\s+/g, "").replace(/(.{64})/g, "$1\n").trim()}\n${m[3]}\n`;
}

const API = process.env.GITHUB_API_URL || "https://api.github.com";

async function api(path, { token, method = "GET", body } = {}) {
  const r = await fetchOrNoAnswer(`${API}/${path.replace(/^\//, "")}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "clockgrove-pendulum",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!r.ok) {
    const e = new Error(`${method} ${path}: HTTP ${r.status} ${json?.message || text.slice(0, 200)}`);
    e.status = r.status;
    // GitHub throttling (its headers say so), not a refusal of the mint itself: transient, as github.mjs's GitHubError says it.
    e.rateLimited = r.status === 429 || (r.status === 403 && (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.has("retry-after")));
    // GitHub's primary rate limit spent, by GitHub's count of the quota (network.mjs spentResetOf): the code and reset
    // every GitHub call's error carries (github.mjs markSpent). The mint's calls carry the App's JWT, and GitHub may
    // answer GET /rate_limit for no JWT, so here only a count that says none remaining marks it spent: with no count
    // the answer is a rate limit with no stated end, as a refusal on the last quota point (a suspended installation)
    // must stay.
    const count = e.rateLimited && spentCandidate(r.headers) ? await rateLimitCount(token, r.headers.get("x-ratelimit-resource") || "core") : null;
    const resetAt = count ? spentResetOf(r.headers, count) : null;
    if (resetAt !== null) Object.assign(e, { code: RATE_LIMIT_SPENT, resetAt });
    throw e;
  }
  return json;
}

/**
 * GitHub's count of quota `resource` for `token` (GET /rate_limit: network.mjs quotaNow), or null when it cannot be read.
 * The read is not counted against the primary rate limit (it can count toward the secondary one).
 */
async function rateLimitCount(token, resource) {
  try {
    const r = await fetch(`${API}/rate_limit`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "clockgrove-pendulum" } });
    return r.ok ? quotaNow(await r.json(), resource, r.headers.get("date")) : null;
  } catch {
    return null;
  }
}

/**
 * fetch, its own failure (the network, DNS, a timeout) tagged `transport`: no answer, as github.mjs's GitHubError says it,
 * with fetch's error as its cause and its connect-level code. In a process that waits outages out (network.mjs), a mint
 * that never left this machine waits for GitHub to answer and goes again; past the stage's limit it throws NetworkDown,
 * which the stage ends on (paused locally, an `outage` Block elsewhere).
 */
async function fetchOrNoAnswer(url, init) {
  for (;;) {
    try {
      return await fetch(url, init);
    } catch (e) {
      const code = await fetchFailureCode(e, url);
      const origin = new URL(url).origin;
      if (unreachableCode(code) && waitingOutages()) {
        await networkBack(origin, code);
        continue;
      }
      if (unreachableCode(code) && stoppedWaiting()) throw downFor(origin) ?? new NetworkDown({ origin, code, since: OUTAGE.now() });
      throw Object.assign(new Error(`${init.method} ${url}: ${e.message}`, { cause: e }), { status: 0, transport: true, code, unsent: unreachableCode(code) });
    }
  }
}

/**
 * The Pendulum App's repository permissions: the one list setup, doctor and the docs name (APP_PERMISSIONS_TEXT). Every
 * route fails without one of these: the writes Pendulum makes, and the reads of required checks (check runs and commit
 * statuses); metadata read comes with every App. Projects is checked apart (PROJECT_PERMISSION_KEYS).
 */
export const APP_PERMISSIONS = Object.freeze({ contents: "write", pull_requests: "write", issues: "write", checks: "read", statuses: "read", metadata: "read" });
/**
 * Granted or not, never extra: actions read lets a cloud-sandbox stage, which has no job token, read a red required
 * check's job and log (reds.mjs, triage.mjs notStartedJobs) with the App's token.
 */
export const APP_OPTIONAL_PERMISSIONS = Object.freeze({ actions: "read" });
/** Projects v2 is granted by the App's org/user "projects" permission; the installation reports it as `organization_projects`. */
export const PROJECT_PERMISSION_KEYS = ["organization_projects", "projects"];
/** The list as the docs and doctor say it (docs/INSTALL.md, the pendulum-setup skill and doctor's lines carry this exact text). */
export const APP_PERMISSIONS_TEXT = "contents, pull requests, issues, projects: write; checks, commit statuses: read; actions: read, optional (cloud-sandbox logs and session restore); nothing else, never workflows";
/** The list for a personal account's App, which needs no projects (permissionGaps `userAccount`, #199). */
export const APP_PERMISSIONS_TEXT_USER = "contents, pull requests, issues: write; checks, commit statuses: read; actions: read, optional (cloud-sandbox logs and session restore); projects: not needed on a personal account (labels carry the state); nothing else, never workflows";
/** The list this installation needs: APP_PERMISSIONS_TEXT, or APP_PERMISSIONS_TEXT_USER on a personal account. */
export function appPermissionsText({ userAccount = false } = {}) {
  return userAccount ? APP_PERMISSIONS_TEXT_USER : APP_PERMISSIONS_TEXT;
}

/**
 * What a granted permission set lacks of APP_PERMISSIONS (a write counts for a read), and what it has beyond the list
 * and APP_OPTIONAL_PERMISSIONS, or above its level (checks:write where Pendulum reads): ["name:level", ...] each.
 * `userAccount`: the App is installed on a personal account, whose Projects board no GitHub App can reach (Projects is an
 * organization permission), so projects is not required there: the board is skipped and labels carry the state (#199).
 */
export function permissionGaps(perms = {}, { userAccount = false } = {}) {
  const rank = { none: 0, read: 1, write: 2, admin: 3 };
  const allowed = { ...APP_PERMISSIONS, ...APP_OPTIONAL_PERMISSIONS, ...Object.fromEntries(PROJECT_PERMISSION_KEYS.map((k) => [k, "write"])) };
  const extra = Object.entries(perms)
    .filter(([k, v]) => v && v !== "none" && (rank[v] ?? 3) > (rank[allowed[k]] ?? 0))
    .map(([k, v]) => `${k}:${v}`);
  const missing = Object.entries(APP_PERMISSIONS)
    .filter(([k, v]) => (rank[perms[k]] ?? 0) < rank[v])
    .map(([k, v]) => `${k}:${v}`);
  if (!userAccount && !PROJECT_PERMISSION_KEYS.some((k) => perms[k] === "write" || perms[k] === "admin")) missing.push("projects:write");
  return { missing, extra };
}

/**
 * The permissions a token narrowed to `narrowTo` holds, given the installation's `granted`: each wanted one no higher than
 * its grant, and none it lacks. Throws when none is granted: GitHub reads an empty set as "all the installation's", so
 * no token is asked for.
 */
export function narrowPermissions(narrowTo, granted) {
  const rank = { read: 1, write: 2, admin: 3 };
  const permissions = Object.fromEntries(
    Object.entries(narrowTo)
      .filter(([k]) => granted[k] && granted[k] !== "none")
      .map(([k, v]) => [k, (rank[v] ?? 0) > (rank[granted[k]] ?? 0) ? granted[k] : v]),
  );
  if (!Object.keys(permissions).length) throw new Error(`the App's installation grants none of ${Object.keys(narrowTo).join(", ")}, so no narrowed token is minted`);
  return permissions;
}

/**
 * Mint an installation token scoped to one repository (`everyRepository`: to every repository the installation covers,
 * for a read that crosses repositories, such as an issue's dependents). Returns
 * {token, expiresAt, permissions, installationId, appSlug, extra}, where `extra`
 * lists granted permissions beyond APP_PERMISSIONS (permissionGaps), which doctor warns on, and `missing` what it lacks
 * of them, which doctor and setup fail on.
 */
export async function mintInstallationToken({ appId, privateKey, owner, repo, permissions = null, narrowTo = null, everyRepository = false }) {
  if (!appId || !privateKey) throw new Error("app_id and app_private_key are required");
  const jwt = appJwt(appId, privateKey);
  const [app, inst] = await Promise.all([api("app", { token: jwt }), api(`repos/${owner}/${repo}/installation`, { token: jwt })]);
  const granted = inst.permissions || {};
  if (narrowTo) permissions = narrowPermissions(narrowTo, granted);
  // `permissions`: a subset of the installation's, for a narrower token (the agent's read-only one, token-keeper.mjs).
  const tok = await api(`app/installations/${inst.id}/access_tokens`, { token: jwt, method: "POST", body: { ...(everyRepository ? {} : { repositories: [repo] }), ...(permissions ? { permissions } : {}) } });
  hosted?.minted(tok.token);
  // Every minted token joins this process's redaction set (inputs.mjs holdSecrets), on every route.
  holdSecrets([tok.token]);
  if (permissions) return { token: tok.token, expiresAt: tok.expires_at, permissions: tok.permissions || {}, repositories: (tok.repositories || []).map((r) => r.full_name), installationPermissions: granted, installationId: inst.id, appSlug: app.slug, appName: app.name, extra: [], missing: [] };
  const perms = tok.permissions || granted;
  const userAccount = inst.account?.type === "User";
  const { missing, extra } = permissionGaps(perms, { userAccount });
  return { token: tok.token, expiresAt: tok.expires_at, permissions: perms, installationId: inst.id, appSlug: app.slug, appName: app.name, extra, missing, userAccount };
}

/** All a notice needs: a comment on the issue, by the App, so GitHub notifies the person it mentions. */
export const NOTICE_PERMISSIONS = { issues: "write" };

/** Keep the account on the App handed to each stage host. Without it the hold covers this token alone. */
export function* noticeSteps(app, minted) {
  const wider = Object.entries(minted.permissions || {}).filter(([k, v]) => k !== "metadata" && !(k === "issues" && v === "write"));
  if (wider.length) throw new Error(`the notice token came back with ${wider.map(([k, v]) => `${k}:${v}`).join(", ")}; refusing it`);
  if (!app.botId) {
    try {
      const bot = yield { path: `users/${encodeURIComponent(`${minted.appSlug}[bot]`)}` };
      if (bot?.type === "Bot" && Number.isSafeInteger(bot.id) && bot.id > 0) app.botId = bot.id;
    } catch {
      // Ask again at the next mint.
    }
  }
  return app.botId ? { ...minted, botId: app.botId } : minted;
}

export function noticeMinter(app) {
  return keptMinter(app, async () => {
    const minted = await mintInstallationToken({ ...app, permissions: NOTICE_PERMISSIONS });
    return drive(noticeSteps(app, minted), ({ path }) => api(path, { token: minted.token }));
  });
}

/** How long before its expiry a kept installation token is replaced, and how long after a mint that failed one is asked for again. */
export const RENEW_BEFORE_MS = 5 * 60_000;

/**
 * `mint`'s token for the App `app` ({owner, repo, ...}), kept in memory: `({stale}) => minted`, minted on first use, near
 * expiry, and in place of the one GitHub refused (`stale`). `held`: a token minted before, kept while it lasts. One for
 * any repository but the App's one here is refused.
 */
function keptMinter({ owner, repo }, mint, held = null) {
  let cur = held;
  let pending = null;
  const checked = async () => {
    const minted = await mint();
    const repos = minted.repositories || [];
    if (repos.length !== 1 || !sameRepo(repos[0], `${owner}/${repo}`)) throw new Error(`the App's token came back for ${repos.join(", ") || "no listed repository"}, not ${owner}/${repo}; refusing it`);
    return minted;
  };
  return async ({ stale = null } = {}) => {
    if (cur && cur.token !== stale && Date.parse(cur.expiresAt) - Date.now() > RENEW_BEFORE_MS) return cur;
    // One mint in flight, shared by every stage asking at once.
    pending ??= checked()
      .then((m) => (cur = { ...m, mintedAt: Date.now() }))
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

/** What local mode's reads of the repository need of the App (app-reads.mjs), each at read. */
export const READER_PERMISSIONS = Object.freeze({ contents: "read", issues: "read", pull_requests: "read", checks: "read", statuses: "read", actions: "read", metadata: "read" });

/**
 * Local mode's reader token (app-reads.mjs): an installation token for the one repository, narrowed to those of
 * READER_PERMISSIONS the installation has, kept as the notice token is, by the same holders of the App's key: the loop,
 * and each stage's host (`held`: the loop's current one, so every stage reads with the same). One that came back with a
 * write is refused.
 */
export const readerMinter = (app, held = null) =>
  keptMinter(
    app,
    async () => {
      const minted = await mintInstallationToken({ ...app, narrowTo: READER_PERMISSIONS });
      const wrote = Object.entries(minted.permissions).filter(([, v]) => v !== "read");
      if (wrote.length) throw new Error(`the reader token came back with ${wrote.map(([k, v]) => `${k}:${v}`).join(", ")}; refusing it`);
      return minted;
    },
    held,
  );

/** The READER_PERMISSIONS a reader token (`permissions`) lacks: what the App's installation does not grant. */
export const readerLacks = (permissions = {}) => Object.keys(READER_PERMISSIONS).filter((k) => !permissions[k]);

/**
 * What the App's key on this box can do beyond notices: its installation's grants other than issues write and metadata
 * read. Narrowing at mint time limits Pendulum, not the key, which mints whatever the installation has, for every
 * installation of the App. Empty for a notice-only App.
 */
export const noticeAppExtra = (installationPermissions = {}) =>
  Object.entries(installationPermissions)
    .filter(([k, v]) => v && v !== "none" && !(k === "metadata" && v === "read") && !(k === "issues" && (v === "write" || v === "read")))
    .map(([k, v]) => `${k}:${v}`);

// A stage asks its parent for the notice token over Node's IPC channel (spawn stdio "ipc"), so the App's key never leaves the parent. Node opens that channel close-on-exec in the
// stage and drops NODE_CHANNEL_FD from its env, so nothing the stage starts (the harness, the repository's commands)
// inherits it (plugin/test/backend.test.mjs).
const NOTICE_MESSAGE = "pendulum-notice-token";
const READER_MESSAGE = "pendulum-reader-token";

/**
 * Parent side: answer `type` requests from `child` with `answer(message)`'s fields, or {error, status, reason,
 * transport, rateLimited}: the last two say GitHub or the network failed for now (github.mjs transientError).
 */
function serve(child, type, answer) {
  child.on("message", (m) => {
    if (m?.type !== type) return;
    const reply = (body) => {
      try {
        child.send({ type, id: m.id, ...body }, () => {});
      } catch {
        // the stage is gone
      }
    };
    Promise.resolve()
      .then(() => answer(m))
      .then(reply, (e) => reply({ error: String(e?.message || e).slice(0, 200), status: Number.isInteger(e?.status) ? e.status : null, reason: typeof e?.reason === "string" ? e.reason.slice(0, 300) : null, transport: e?.transport === true, rateLimited: e?.rateLimited === true }));
  });
}

/** The fields shared by the host and stage. Only an issues token has a bot account. */
export const stageToken = ({ token, botId, mintedAt, expiresAt }) => ({
  token,
  ...(Number.isSafeInteger(botId) ? { botId } : {}),
  mintedAt: Number.isFinite(mintedAt) ? mintedAt : null,
  expiresAt: typeof expiresAt === "string" ? expiresAt : null,
});

/**
 * Parent side: answer a stage's notice-token requests with `mint` (noticeMinter), passing on the token GitHub refused
 * the stage (`stale`), which it had from here. The token goes back, and when it was minted (this machine's clock).
 */
export const serveNotices = (child, mint) => serveTokens(child, NOTICE_MESSAGE, mint);
/** Parent side: answer a stage's reader-token requests with `mint` (readerMinter), as serveNotices does its notice token's. */
export const serveReader = (child, mint) => serveTokens(child, READER_MESSAGE, mint);
const serveTokens = (child, type, mint) => serve(child, type, (m) => mint(typeof m.stale === "string" && m.stale ? { stale: m.stale } : {}).then(stageToken));

/** Stage side: `(payload) => reply` from the parent for `type`, or null without an IPC channel. Every token received is pushed onto `issued`. */
function askParent(type, { proc = process, issued = [], timeoutMs = 60_000, what }) {
  if (typeof proc.send !== "function" || !proc.channel) return null;
  proc.channel.unref();
  let n = 0;
  return (payload = {}) =>
    new Promise((resolve, reject) => {
      const id = ++n;
      const done = (fn, v) => {
        clearTimeout(timer);
        proc.off("message", on);
        proc.channel?.unref();
        fn(v);
      };
      const on = (m) => {
        if (m?.type !== type || m.id !== id) return;
        if (typeof m.token === "string" && m.token) {
          issued.push(m.token);
          holdSecrets([m.token]);
          done(resolve, m);
        } else done(reject, Object.assign(new Error(`the parent gave no ${what}: ${m.error || "no reason"}`), { status: m.status ?? undefined, reason: m.reason || undefined, transport: m.transport === true, rateLimited: m.rateLimited === true }));
      };
      // No answer in time: the parent's own call to GitHub is hanging, transient as any other call with no answer.
      const timer = setTimeout(() => done(reject, Object.assign(new Error(`the parent gave no ${what} in time`), { status: 0, transport: true })), timeoutMs);
      proc.on("message", on);
      try {
        proc.send({ ...payload, type, id }, (e) => e && done(reject, new Error(`the parent channel is closed: ${e.message}`)));
      } catch (e) {
        done(reject, new Error(`the parent channel is closed: ${e.message}`));
      }
    });
}

/**
 * Stage side: an async function giving {token} from the parent, or null when this process has no IPC channel (Actions,
 * or a stage started without one), with when it was minted (`mintedAt`); `{stale}` asks for a new one in place of the
 * token GitHub refused. The channel does not keep the stage alive between requests. Every token received is pushed onto
 * `issued` (masking).
 */
export const noticeFromParent = (o = {}) => tokenFromParent(NOTICE_MESSAGE, "notice token", o);
/** Stage side: the reader token (app-reads.mjs) from the parent, as noticeFromParent gives the notice token. */
export const readerFromParent = (o = {}) => tokenFromParent(READER_MESSAGE, "reader token", o);
function tokenFromParent(type, what, { proc = process, issued = [], timeoutMs = 60_000 }) {
  const ask = askParent(type, { proc, issued, timeoutMs, what });
  return ask && (({ stale = null } = {}) => ask(typeof stale === "string" && stale ? { stale } : {}).then(stageToken));
}
