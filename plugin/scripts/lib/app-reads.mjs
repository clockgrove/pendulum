// Local mode's reads of the repository through the Pendulum App (docs/LOCAL.md, PENDULUM_LOCAL_APP_ID): GitHub gives the
// App's installation a rate limit apart from the login's, so the loop and its stages read with a read-only installation
// token for the one repository (app-token.mjs readerMinter) where the answer is the same whoever asks (READS), and with
// the login everywhere else, for every write, and whenever the App gives no answer. Off without an App: no process sets
// a reader (setAppReader), and every call goes with its caller's token.
import { log } from "./inputs.mjs";
import { writersListed, writersRepo } from "./logic.mjs";
import { quotaResource } from "./network.mjs";
import { RENEW_BEFORE_MS } from "./app-token.mjs";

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

/** GitHub's answers that say nothing of the thing asked for: this token is not taken, or may not see it. */
const REFUSED = new Set([401, 403, 404]);

/**
 * The reader: `repo` (`owner/name`), `login()` the login's token as it is now (the only one the App stands in for: a call
 * made with any other token is about that token) and `mint({stale})`, a reader token {token, mintedAt, expiresAt}
 * (app-token.mjs readerMinter, or readerFromParent in a stage).
 */
export class AppReader {
  constructor({ repo, login, mint, now = Date.now, note = log }) {
    Object.assign(this, { repo: repo.toLowerCase(), login, mint, now, note });
    this.cur = null;
    this.renewing = null;
    this.askAt = -Infinity; // no token is asked for before this
    this.tokens = new Set(); // every one it had, for `mine`
    this.refused = new Set(); // what the current token was refused: a new one may have been given it since
    this.held = new Map(); // each quota of the installation's that refused a read: until when (ms)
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

  /** Whether the App may answer a REST read of `url`, `purpose` its callPurpose. */
  answers(url, purpose) {
    const [repos, owner, name] = new URL(url).pathname.replace(/^\/(api\/v3\/)?/, "").split("/");
    if (repos !== "repos" || `${owner}/${name}`.toLowerCase() !== this.repo) return false;
    const how = Object.hasOwn(READS, purpose) ? READS[purpose] : null;
    if (!how || typeof how === "string") return false;
    return !how.writers || (writersListed() && String(writersRepo()).toLowerCase() === this.repo);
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
    if (!mine || this.refused.has(kind) || this.refused.has(path) || (this.held.get(quota) ?? -Infinity) > this.now()) return null;
    try {
      return { value: await send(mine) };
    } catch (e) {
      if (e?.rateLimited) {
        // Said once by the reads that met it together.
        if (!((this.held.get(quota) ?? -Infinity) > this.now())) this.note(`the App's ${quota} API rate limit is used up: the login reads until it resets`);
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

let READER = null;
/** Read the repository through `reader` (AppReader) in this process; null for the login alone. */
export const setAppReader = (reader) => {
  READER = reader;
};
export const appReader = () => READER;
