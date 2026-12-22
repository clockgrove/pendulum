// GitHub's secondary limit on creating content (#1585): a 403 to a new comment, review, reply, issue or PR, for the
// account, whatever token of its asks. GitHub's rules for it, from "Rate limits for the REST API", Exceeding the rate
// limit (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit): no
// retry before the time it gives; with none, at least a minute, then exponentially longer while it goes on refusing;
// asking on meanwhile may get an integration banned. "Best practices for using the REST API" asks for such requests one
// after another, a second apart. So the first refusal is one record every Pendulum process of the account on this machine
// reads before it creates anything: a file beside the usage-limit holds (holds.mjs holdsDir), or this process's memory
// where no file can be written. Past the hold's end one process at a time creates (a turn file, held by its pid) until
// GitHub takes one, which removes the record. With no record, a create costs one look at a file and never waits. The
// wait itself is network.mjs's for a spent quota (networkBack), under a key of its own; reads and edits have other keys.
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { holdsDir, ownFile, replaceFile } from "./holds.mjs";

/** The least a limit that names no wait holds: GitHub's documented minute. */
export const LIMIT_WAIT_MS = 60_000;
/** The longest one that names no wait holds: the hour GitHub counts created content over (500 an hour). */
export const LIMIT_WAIT_MAX_MS = 60 * 60_000;
/** GitHub's documented least time between two requests that create or change something. */
export const WRITE_GAP_MS = 1_000;

/**
 * The hold after a refusal that came at `now` to a request sent at `sentAt`, given the one that stood (`prev`:
 * {until, n, at}, or null): until the time GitHub gave (`askedMs` ahead), else a minute, doubling with each refusal in a
 * row up to an hour. A request already under way when the hold was made is the same refusal, met twice: it never makes
 * the hold longer than GitHub asks.
 */
export function nextHold(prev, { askedMs = null, sentAt, now }) {
  const asked = askedMs > 0 ? now + askedMs : 0;
  if (prev && sentAt < prev.at) return { ...prev, until: Math.max(prev.until, asked) };
  const n = (prev?.n ?? 0) + 1;
  return { until: asked || now + Math.min(LIMIT_WAIT_MS * 2 ** (n - 1), LIMIT_WAIT_MAX_MS), n, at: now };
}

const CREATES = new Set(["issues", "pulls", "comments", "replies", "reviews"]);
/** Whether a REST call creates content GitHub counts so: a POST to a list of issues, PRs, comments, replies or reviews, or a review's submission. */
export const createsContent = (method, path) => {
  const segs = String(path).split("?")[0].split("/");
  return String(method).toUpperCase() === "POST" && (CREATES.has(segs.at(-1)) || (segs.at(-1) === "events" && segs.at(-3) === "reviews"));
};

// The account behind each token this process asked GitHub about (GET /user), so two tokens of one account share a hold.
const ACCOUNTS = new Map();
const tag = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
/** `token` is account `id`'s (GitHub's answer to GET /user). */
export const noteAccount = (token, id) => void (token && Number.isInteger(id) && ACCOUNTS.set(String(token), id));

// The holds of this process that no file could take, by name.
const MINE = new Map();
const fileOf = (name) => `github-content.${name}.json`;
const uid = process.getuid?.();
const holdOf = (v) => (v && [v.until, v.n, v.at].every(Number.isSafeInteger) && v.n > 0 ? { until: v.until, n: v.n, at: v.at } : null);

/** Whether process `pid` runs: a turn held by one that ended is free. */
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/**
 * The hold on what the account of `token` may create on `origin`: `key`, network.mjs's name for its wait; `read()`, the
 * hold that stands or null; `refused(sentAt, askedMs, now)` records a refusal and returns the hold; `take(hold)`, whether
 * this caller has the turn to create once `hold` has passed; `busy(hold)`, whether another has it; `leave(hold)` ends the
 * turn; `landed(hold)`: GitHub took a create, so the hold is over.
 */
export function contentHold(origin, token, dir = holdsDir(homedir())) {
  const id = ACCOUNTS.get(String(token));
  // By token, and by account once known: a process that knows only its token finds what the same token met elsewhere.
  const names = [tag(`${origin} token ${token}`), ...(id === undefined ? [] : [tag(`${origin} account ${id}`)])];
  const turn = (hold) => join(dir, `github-content.${names.at(-1)}.${hold.at}.turn`);
  const read = () => names.map((n) => MINE.get(n) ?? holdOf(ownFile(dir, fileOf(n), uid))).reduce((a, b) => (!a || (b && b.until > a.until) ? b : a), null);
  const holder = (hold) => {
    try {
      const pid = Number(readFileSync(turn(hold), "utf8"));
      // An empty file is one being written now.
      return pid === 0 || running(pid);
    } catch {
      return false;
    }
  };
  const drop = (hold) => rmSync(turn(hold), { force: true });
  return {
    key: `${origin} content ${names.at(-1)}`,
    read,
    refused(sentAt, askedMs, now) {
      const hold = nextHold(read(), { askedMs, sentAt, now });
      for (const n of names) {
        try {
          replaceFile(dir, "github-content", fileOf(n), hold, uid);
          MINE.delete(n);
        } catch {
          MINE.set(n, hold);
        }
      }
      return hold;
    },
    take(hold) {
      const write = () => {
        try {
          writeFileSync(turn(hold), String(process.pid), { flag: "wx", mode: 0o600 });
          return true;
        } catch (e) {
          // Another has it; any other failure leaves this process on its own.
          return e?.code !== "EEXIST";
        }
      };
      if (write()) return true;
      if (holder(hold)) return false;
      drop(hold);
      return write();
    },
    busy: holder,
    leave: drop,
    landed(hold) {
      // A hold made since by another process's refusal stands.
      if (read()?.at === hold.at) for (const n of names) {
        MINE.delete(n);
        rmSync(join(dir, fileOf(n)), { force: true });
      }
      drop(hold);
    },
  };
}
