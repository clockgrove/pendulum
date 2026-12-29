// Local mode's App has one installation quota for both its read-only token (READS) and its issues token (WRITES).
import { ACTIVE_LABEL } from "./active.mjs";
import { noteAccount } from "./content-hold.mjs";
import { permissionRefused } from "./github.mjs";
import { log } from "./inputs.mjs";
import { prNumberOf } from "./land.mjs";
import { sameRepo, writersListed, writersRepo } from "./logic.mjs";
import { githubOrigin, quotaResource } from "./network.mjs";
import { RENEW_BEFORE_MS } from "./app-token.mjs";
import { PR_STATUS, STATE_LABELS } from "./reconcile.mjs";
import { AFTER_PREFIX } from "./waiting-note.mjs";

export { setAppReader } from "./github.mjs";

const SAME = Object.freeze({});
// Its items carry `author_association`, which GitHub works out for whoever asks: a member whose membership is private is
// no MEMBER to the App. Who can push is then the writer list's to say (logic.mjs pushAuthor), so only once it is read.
const BY_WRITERS = Object.freeze({ writers: true });
const OTHER_REPOSITORIES = "names or counts issues of other repositories, private ones among them, which the App's token for this one may not see, and what blocks or belongs to an Objective decides its start";
const OWN_REVIEW = "a review the login has begun and not submitted is shown to it alone";
const ADMIN = "GitHub shows it, or parts of it, only to those with rights on the repository the App does not have";

/**
 * The repository's REST reads by purpose (github.mjs callPurpose): the ones the App may answer (SAME, BY_WRITERS), and
 * the ones that stay with the login, each with why. A read not listed stays with the login too, so a new one moves only
 * once its answer is known to be the same.
 */
export const READS = Object.freeze({
  "issues/#/comments": BY_WRITERS,
  "issues/comments": BY_WRITERS,
  pulls: BY_WRITERS,
  "pulls/#/files": SAME,
  labels: SAME,
  "labels/*": SAME,
  "contents/*": SAME,
  "git/ref/*": SAME,
  commits: SAME,
  "commits/@": SAME,
  "commits/*": SAME,
  "compare/*": SAME,
  "commits/@/status": SAME,
  "commits/@/check-runs": SAME,
  "commits/@/check-suites": SAME,
  "check-runs/#/annotations": SAME,
  "actions/runs": SAME,
  "actions/runs/#": SAME,
  "actions/runs/#/jobs": SAME,
  "actions/jobs/#": SAME,
  "actions/workflows": SAME,
  "actions/workflows/*/runs": SAME,

  issues: OTHER_REPOSITORIES,
  "issues/#": OTHER_REPOSITORIES,
  "issues/#/timeline": OTHER_REPOSITORIES,
  "issues/#/dependencies/blocked_by": OTHER_REPOSITORIES,
  "issues/#/dependencies/blocking": OTHER_REPOSITORIES,
  "issues/#/sub_issues": OTHER_REPOSITORIES,
  "issues/#/parent": OTHER_REPOSITORIES,
  "pulls/#": "its mergeable_state says whether it merges, which rules can let one account do and not another: the login merges it",
  "pulls/#/reviews": OWN_REVIEW,
  "pulls/#/comments": OWN_REVIEW,
  repo: "its permissions and merge settings are the asker's",
  collaborators: ADMIN,
  "collaborators/*/permission": ADMIN,
  rulesets: ADMIN,
  "rulesets/#": ADMIN,
  "rules/branches/*": ADMIN,
  "branches/*": ADMIN,
  "actions/variables": ADMIN,
  "actions/jobs/#/logs": "GitHub sends the reader on to a file, and whether a log can be read is itself an answer (github.mjs jobLogRead)",
});

// Only these writes of the login's may go through the App. A PR comment carries the Objective's number, never the PR's.
const WRITES = Object.freeze({
  "POST issues/#/comments": ({ body, number }) => typeof body?.body === "string" && body.body.startsWith(`<!-- pendulum:${number}:`),
  "PATCH issues/comments/#": () => true,
  "DELETE issues/comments/#": () => true,
  "POST issues/#/labels": ({ body, display }) => Array.isArray(body?.labels) && body.labels.length > 0 && body.labels.every(display),
  "DELETE issues/#/labels/*": ({ url, display }) => display(decodeURIComponent(new URL(url).pathname.split("/").at(-1))),
});

/** GitHub's answers that say nothing of the thing asked for: this token is not taken, or may not see it. */
const REFUSED = new Set([401, 403, 404]);
const repoPath = (url) => new URL(url).pathname.replace(/^\/(api\/v3\/)?/, "").split("/");

/**
 * The reader: `repo` (`owner/name`), `login()` the login's token as it is now (the only one the App stands in for: a call
 * made with any other token is about that token) and `mint({stale})`, a reader token {token, mintedAt, expiresAt}
 * (app-token.mjs readerMinter, or readerFromParent in a stage).
 */
export class AppReader {
  constructor({ repo, login, mint, notice = null, appId = null, variable = () => null, compatible = () => true, cues = () => [], now = Date.now, note = log }) {
    Object.assign(this, { repo, login, mint, appId, variable, compatible, cues, now, note });
    this.cur = null;
    this.renewing = null;
    this.askAt = -Infinity; // no reader token is asked for before this
    this.tokens = new Set(); // every one it had, for `mine`
    this.refused = new Set(); // what the current token was refused: a new one may have been given it since
    this.held = new Map(); // each quota of the installation's: until when (ms)
    this.denied = new Set(); // known PRs and numbers refused to the issues token, across mints
    this.writers = new Set();
    this.writerAskAt = -Infinity; // no silent write asks for a token before this; a notice, which must ping, always asks
    let pending;
    this.notice = notice && (async (opts) => {
      if (opts?.stale !== this.writer?.token && Date.parse(this.writer?.expiresAt) - this.now() > RENEW_BEFORE_MS) return this.writer;
      try {
        const m = await (pending ??= notice(opts));
        if (!m?.token) throw new Error("The App issued no issues token.");
        noteAccount(githubOrigin(), m.token, m.botId ?? null);
        this.writers.add(m.token);
        this.writer = m;
        this.writerAskAt = -Infinity;
        return m;
      } catch (e) {
        this.writer = null;
        this.writerAskAt = this.now() + RENEW_BEFORE_MS;
        throw e;
      } finally {
        pending = null;
      }
    });
  }

  /** Whether `token` is one of the App's reader tokens (github.mjs counts all of them as one limit, and keeps their pages as one reader's). */
  mine(token) {
    return this.tokens.has(token);
  }

  /** Ask for a token now (`stale`: in place of that one), one request at a time. Null when none came; a failure is noted. */
  renew(stale = null) {
    this.renewing ??= Promise.resolve()
      .then(() => this.mint({ stale }))
      .then(
        (m) => {
          if (m.token !== this.cur?.token) this.refused.clear();
          this.tokens.add(m.token);
          this.cur = m;
          return m;
        },
        (e) => {
          this.askAt = this.now() + RENEW_BEFORE_MS;
          this.note(`GitHub is read with the login alone for now: the App gave no reader token (${String(e?.message || e).slice(0, 160)})`);
          return null;
        },
      )
      .finally(() => {
        this.renewing = null;
      });
    return this.renewing;
  }

  /** The token to read with, or null for none now. A new one is asked for beside the reads, which never wait for it. */
  token() {
    const left = this.cur ? Date.parse(this.cur.expiresAt) - this.now() : 0;
    if (left <= RENEW_BEFORE_MS && this.now() >= this.askAt) void this.renew();
    return left > 0 ? this.cur.token : null;
  }

  here(url) {
    const [repos, owner, name] = repoPath(url);
    return repos === "repos" && sameRepo(`${owner}/${name}`, this.repo);
  }

  /** Whether the App may answer a REST read of `url`, `purpose` its callPurpose. */
  answers(url, purpose) {
    if (!this.here(url)) return false;
    const how = Object.hasOwn(READS, purpose) ? READS[purpose] : null;
    if (!how || typeof how === "string") return false;
    return !how.writers || (writersListed() && sameRepo(writersRepo(), this.repo));
  }

  /** A PR, an issue listing's PR or a comment on one all identify the same number. */
  notePull(item) {
    const n = item.pull_request ? item.number : prNumberOf(item.html_url);
    const url = item.issue_url ?? item.url;
    if (n && url && this.here(url)) this.denied.add(n);
  }

  /** Notices can ping from any bot. Only the repository variable can authorize new records. */
  posts(number = null, ping = false) {
    if (!this.notice || this.denied.has(number) || this.heldNow("core")) return false;
    return !!ping || (this.now() >= this.writerAskAt && !!this.appId && this.variable() === this.appId && (number === null || this.compatible(number)));
  }

  /** The issue number the App may write on. Unplaced comments and start labels stay with the login. */
  writeTarget(url, purpose, body, comments, { person = false, ping = false } = {}) {
    if (person || !this.notice || (!ping && this.now() < this.writerAskAt) || !Object.hasOwn(WRITES, purpose) || !this.here(url)) return null;
    const [, , , , place, id] = repoPath(url);
    const number = Number(place === "comments" ? comments.get(Number(id))?.issue_url?.split("/").at(-1) : place);
    if (!Number.isSafeInteger(number) || number <= 0 || this.denied.has(number)) return null;
    if (purpose === "POST issues/#/comments" && !this.posts(number, ping)) return null;
    const display = (l) => typeof l === "string" && (l === ACTIVE_LABEL || STATE_LABELS.includes(l) || Object.hasOwn(PR_STATUS, l) || l.startsWith(AFTER_PREFIX)) && !this.cues().includes(l);
    return WRITES[purpose]({ url, body, number, display }) ? number : null;
  }

  heldNow(resource) {
    return (this.held.get(resource) ?? -Infinity) > this.now();
  }

  /** Only a refusal can hand a write to the login. A 404 can hide a resource or mean it really is gone. */
  refusedWrite(number, e) {
    const errors = e?.status === 0 && Array.isArray(e.body?.errors) ? e.body.errors : [];
    if (permissionRefused(e) || errors.some((x) => x?.type === "FORBIDDEN")) {
      this.denied.add(number);
      this.note(`GitHub refused the App a write on #${number}. The login writes there.`);
      return true;
    }
    return e?.status === 401 || e?.status === 404 || errors.some((x) => x?.type === "NOT_FOUND");
  }

  /**
   * Whether the App makes the read of `url` (`kind` as in `ask`) and only gave no answer to the last one (its limit used
   * up, its token being replaced): a refusal of the login's then says nothing, since the App's next answer will.
   */
  makes(url, kind) {
    const live = !!this.renewing || (!!this.cur && Date.parse(this.cur.expiresAt) > this.now());
    return live && !this.refused.has(kind) && !this.refused.has(new URL(url).pathname);
  }

  /**
   * `{value}`, the App's answer to a read of `url` that its caller makes with `token`, or null when the login is to be
   * asked: no reader token now, the App's limit used up, or a refusal. `kind` is what a 403 refuses: the read's purpose,
   * or a GraphQL query; a 404 refuses the one path. Neither is asked of the App again with the same token. `send(token)`
   * makes the call and throws at once on a rate limit, which holds the App's reads of that quota until `limitedUntil(e)`
   * (ms). A 401 to a token less than `settlingMs` old is GitHub still handing it round. Any other failure (no network, a
   * 5xx) is GitHub's own and is thrown: the login would meet it too.
   */
  async ask({ url, kind, token, limitedUntil, settlingMs }, send) {
    if (!token || token !== this.login()) return null;
    const quota = quotaResource(url);
    const path = new URL(url).pathname;
    const mine = this.token();
    if (!mine || this.refused.has(kind) || this.refused.has(path) || this.heldNow(quota)) return null;
    try {
      return { value: await send(mine) };
    } catch (e) {
      if (e?.rateLimited) {
        // Said once by the reads that met it together.
        if (!this.heldNow(quota)) this.note(`the App's ${quota} API rate limit is used up: the login reads until it resets`);
        this.held.set(quota, limitedUntil(e));
        return null;
      }
      // GraphQL's own errors come in a 200 (github.mjs graphqlError: status 0, and an answer all the same).
      const errors = e?.status === 0 && Array.isArray(e.body?.errors);
      if (!errors && !REFUSED.has(e?.status)) throw e;
      // Another read had the token replaced meanwhile: what it was refused is not the new one's.
      if (mine !== this.cur?.token) return null;
      if (e.status === 401) {
        if (this.now() - this.cur.mintedAt >= settlingMs) {
          this.cur = null;
          if (this.now() >= this.askAt) void this.renew(mine);
        }
      } else if (e.status === 404) this.refused.add(path);
      else if (!this.refused.has(kind)) {
        this.refused.add(kind);
        this.note(`GitHub refused the App's token ${errors ? "a GraphQL query" : kind} (${e.status || "an error in its answer"}): the login makes that read`);
      }
      return null;
    }
  }
}
