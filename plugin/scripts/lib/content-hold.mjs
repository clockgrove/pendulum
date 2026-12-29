// GitHub asks for creates one at a time, at least a second apart. Every token of the account shares the same
// last send and turn here, from before the send through its answer. A refusal holds all creates until GitHub's
// time or, with none, a minute, doubling on consecutive refusals. A success clears the streak, keeping the send.
// Without a writable holds folder the same rules apply in this process alone.
// https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
import { createHash, randomBytes } from "node:crypto";
import { linkSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HOLD_MAX_MS, holdsDir, ownFile, replaceFile } from "./holds.mjs";
import { holderGone } from "./machine.mjs";
import { processRecord, processStopped } from "./proc.mjs";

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
  if (prev?.n && sentAt <= prev.at) return { ...prev, until: Math.max(prev.until, asked) };
  const n = (prev?.n ?? 0) + 1;
  return { until: asked || now + Math.min(LIMIT_WAIT_MS * 2 ** (n - 1), LIMIT_WAIT_MAX_MS), n, at: now };
}

const CREATES = new Set(["issues", "pulls", "comments", "replies", "reviews"]);
/** Whether a REST call creates content GitHub counts so: a POST to a list of issues, PRs, comments, replies or reviews, or a review's submission. */
export const createsContent = (method, path) => {
  const segs = String(path).split("?")[0].split("/");
  return String(method).toUpperCase() === "POST" && (CREATES.has(segs.at(-1)) || (segs.at(-1) === "events" && segs.at(-3) === "reviews"));
};

const uid = process.getuid?.();
const tag = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const tokenName = (origin, token) => tag(`${origin} token ${token}`);
const ACCOUNTS = new Map();

/** The login from GET /user or an App's bot from GET /users/{username}. A token with no user is remembered only here. */
export function noteAccount(origin, token, id, dir = holdsDir()) {
  if (!token || !(id === null || Number.isSafeInteger(id))) return;
  const name = tokenName(origin, token);
  ACCOUNTS.set(name, id);
  if (id === null) return;
  try {
    replaceFile(dir, "github-account", `github-account.${name}.json`, { id }, uid);
  } catch {
    // Known only here.
  }
}

export function accountOf(origin, token, dir = holdsDir()) {
  const name = tokenName(origin, token);
  if (ACCOUNTS.has(name)) return ACCOUNTS.get(name);
  const id = ownFile(dir, `github-account.${name}.json`, uid)?.id;
  if (!Number.isSafeInteger(id)) return undefined;
  ACCOUNTS.set(name, id);
  return id;
}

// A record from a clock since set back holds nothing.
export const holdOf = (v, now) => (v && [v.until, v.n, v.at, v.sent].every(Number.isSafeInteger) && v.n >= 0 && v.at <= now && v.sent <= now ? { until: Math.min(v.until, now + HOLD_MAX_MS), n: v.n, at: v.at, sent: v.sent } : null);

const MINE = new Map();
const LOCAL = new Map();
// Release on exit when possible. Other processes reclaim a killed caller's files.
const active = new Set();
process.once("exit", () => {
  for (const leave of active) leave();
});
let self = null;
const remove = (file) => {
  try {
    rmSync(file, { force: true });
  } catch {
    // A later caller can reclaim a dead process's turn.
  }
};

/** A process that ended, or is stopped (Ctrl-Z), keeps no place in the line and no turn. */
const gone = (rec) => holderGone(rec) || processStopped(rec.pid);

/** The process whose turn it is, or null. */
function holderOf(file) {
  try {
    const rec = JSON.parse(readFileSync(file, "utf8"));
    return gone(rec) ? null : rec;
  } catch {
    return null;
  }
}

// A late wake can cost the next waiter one gap. The late waiter keeps its order when it returns.
const dueBack = (rec, now) => rec.wake == null || now < rec.wake + WRITE_GAP_MS;

function waiting(dir, name, now) {
  const rec = ownFile(dir, name, uid);
  if (!rec) return null;
  if (!gone(rec)) return dueBack(rec, now) ? rec : null;
  remove(join(dir, name));
  return null;
}

/** Publish before looking for predecessors. Only simultaneous arrivals need the monotonic clock to order them. */
function lineUp(dir, prefix, wait, wake) {
  const name = (wait ? prefix : ".github-content.") + randomBytes(8).toString("hex");
  const file = join(dir, name);
  const me = (self ??= processRecord());
  const publish = (wake, order) => replaceFile(dir, "github-content", name, { ...me, order, wake }, uid);
  publish(wake);
  try {
    const order = Number(process.hrtime.bigint());
    const ahead = readdirSync(dir).filter((f) => f !== name && f.startsWith(prefix));
    if (wait && ahead.length) publish(wake, order);
    const first = (now) => !ahead.some((other) => {
      const rec = waiting(dir, other, now);
      return rec && (!wait || !rec.order || rec.order < order || (rec.order === order && other < name));
    });
    const renew = (next) => {
      if (next !== wake) publish(next, order);
      wake = next;
    };
    return { file, first, renew };
  } catch (e) {
    remove(file);
    throw e;
  }
}

/** A ticket stays in line through a refusal. Only the send owns the turn. */
function contentTurn(dir, name) {
  const file = join(dir, `github-content.${name}.turn`);
  const prefix = `github-content.${name}.wait.`;
  let ticket = null;
  let mine = false;
  const place = {};
  const local = (now, wait, wake) => {
    const line = LOCAL.get(file) ?? { waiters: new Set(), owner: null };
    LOCAL.set(file, line);
    if (wait) {
      place.wake = wake;
      line.waiters.add(place);
    }
    if (wake != null || line.owner) return false;
    for (const other of line.waiters) {
      if (other === place) break;
      if (dueBack(other, now)) return false;
    }
    line.owner = place;
    return true;
  };
  const release = () => {
    // Another process may have taken it while this one was stopped.
    if (mine && (holderOf(file)?.pid ?? process.pid) === process.pid) remove(file);
    mine = false;
    const line = LOCAL.get(file);
    if (line?.owner === place) line.owner = null;
  };
  const leave = () => {
    active.delete(leave);
    release();
    if (ticket) remove(ticket.file);
    ticket = null;
    const line = LOCAL.get(file);
    line?.waiters.delete(place);
    if (line && !line.waiters.size && !line.owner) LOCAL.delete(file);
  };
  const claim = (wait) => {
    try {
      linkSync(ticket.file, file);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (holderOf(file)) return false;
      remove(file);
      linkSync(ticket.file, file);
    }
    if (!wait) remove(ticket.file);
    mine = true;
    return true;
  };
  const enter = (now, wait, wake) => {
    active.add(leave);
    if (LOCAL.has(file)) return local(now, wait, wake);
    try {
      if (!ticket) ticket = lineUp(dir, prefix, wait, wake);
      else if (wake != null) ticket.renew(wake);
      return wake == null && ticket.first(now) && claim(wait);
    } catch (e) {
      if (!ticket) return local(now, wait, wake);
      // Passed over while it was stopped: back in line.
      if (e?.code === "ENOENT") ticket = null;
      else if (e?.code !== "EEXIST") return local(now, wait, wake);
      return false;
    }
  };
  return {
    busy(now = -Infinity) {
      if (holderOf(file)) return true;
      const line = LOCAL.get(file);
      if (line) return !!line.owner || [...line.waiters].some((p) => dueBack(p, now));
      try {
        return readdirSync(dir).some((f) => f.startsWith(prefix) && waiting(dir, f, now));
      } catch {
        return false;
      }
    },
    queue: (until) => enter(null, true, until),
    take: (now = Date.now(), wait = true) => enter(now, wait, null),
    release,
    leave,
  };
}

/** One account's creates on this origin, or the token's alone until GET /user identifies it. */
export function contentHold(origin, token, dir = holdsDir()) {
  const id = accountOf(origin, token, dir);
  const name = id == null ? tokenName(origin, token) : tag(`${origin} account ${id}`);
  const file = `github-content.${name}.json`;
  const turn = contentTurn(dir, name);
  const read = (now) => holdOf(MINE.get(name) ?? ownFile(dir, file, uid), now);
  const write = (record) => {
    try {
      replaceFile(dir, "github-content", file, record, uid);
      MINE.delete(name);
    } catch {
      MINE.set(name, record);
    }
    return record;
  };
  let sent = null;
  return {
    key: `${origin} content ${name}`,
    ...turn,
    read,
    sending(now, hold = read(now)) {
      sent = write({ ...(hold ?? { until: 0, n: 0, at: 0 }), sent: now });
    },
    refused(sentAt, askedMs, now) {
      const prev = read(now);
      return write({ ...nextHold(prev, { askedMs, sentAt, now }), sent: prev?.sent ?? sentAt });
    },
    landed(now) {
      try {
        if (!sent?.n) return;
        const hold = read(now);
        if (hold?.at === sent.at && hold.until === sent.until && hold.n === sent.n && hold.sent === sent.sent) write({ ...hold, until: 0, n: 0 });
      } finally {
        turn.leave();
      }
    },
  };
}
