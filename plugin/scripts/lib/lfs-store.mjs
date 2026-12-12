// The machine's Git LFS store (#1071): one per repository, in ~/.cache/pendulum/lfs/<host>/<owner>/<repo>, where a
// machine keeps state between stages (local mode). Every stage's download lands there (outbox.mjs handOver), so a stage
// downloads only the objects no earlier stage did, and stages that start together download each object once: one
// holds the store's lock while it downloads, the others wait and then read the store.
//
// What is in it: only objects git-lfs downloaded from the repository's own endpoint with Pendulum's token, in
// git-lfs's own layout (`objects/<2>/<2>/<oid>`, each written under the store's `incomplete/` and renamed into place
// whole: probed on git-lfs 3.7.1 with `lfs.storage`). Nothing an
// agent produced is written here: the media a branch adds stays in its stage's mirror (outbox.mjs copyObject). No
// sandbox may write ~/.cache/pendulum, and an object leaves the store for a checkout only once its SHA-256 is its name
// (verified), so a damaged file is dropped and downloaded again. Deleting the store, whole or in part, is safe: the
// next stage downloads what it needs.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, createReadStream, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { processRecord, sameProcess } from "./proc.mjs";

/** Every repository's store on this machine. */
export const lfsStoreRoot = (home = homedir()) => join(home, ".cache", "pendulum", "lfs");

/** Whether `s` names one directory of its own: joined under a root it is still itself (never ".", ".." or a path). */
const named = (s) => join("/", s) === `/${s}`;

/**
 * The store of the repository at `remoteUrl` (its https URL): `<root>/<host>/<owner>/<repo>`, lower-cased as GitHub
 * reads the names. Null for any other remote (a path, another scheme, a URL that names no owner and repository).
 */
export function lfsStoreDir(remoteUrl, home = homedir()) {
  let u;
  try {
    u = new URL(String(remoteUrl));
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port) return null;
  const parts = u.pathname.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter(Boolean).map((p) => p.toLowerCase());
  const host = u.hostname.toLowerCase();
  if (parts.length !== 2 || ![host, ...parts].every(named)) return null;
  return join(lfsStoreRoot(home), host, ...parts);
}

/** A download git-lfs left unfinished in the store (a killed stage's) goes once it is this old (sweep). */
const UNFINISHED_MS = 3600_000;

/** The lock a dead or silent holder left may be taken once its file is this old and still names no holder. */
const UNNAMED_LOCK_MS = 30_000;

/** The locks this process holds, file to holder id: released on its exit, so a stage that ends never keeps one. */
const HELD = new Map();
let hooked = false;
const releaseLock = (file, id) => {
  if (HELD.get(file) !== id) return;
  HELD.delete(file);
  try {
    if (JSON.parse(readFileSync(file, "utf8")).id === id) rmSync(file, { force: true });
  } catch {
    // gone, or another holder's by now
  }
};

/**
 * One try at the lock: true when this process holds it now as `id`. A lock whose holder is known gone (proc.mjs
 * sameProcess: another boot, no such pid, another start time) is moved out of the way under a name of this try's own
 * and removed; what was moved is read again first, and a live holder's lock taken in between is put back. Two waiters
 * that both find a dead holder cannot both end holding it by that route; should the put-back lose a race, the worst
 * is two downloads at once, as before the store, never a damaged object (git-lfs renames each into place whole).
 */
function tryLock(file, id) {
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify({ ...processRecord(), id }));
    } finally {
      closeSync(fd);
    }
    HELD.set(file, id);
    if (!hooked) {
      hooked = true;
      process.once("exit", () => {
        for (const [f, held] of [...HELD]) releaseLock(f, held);
      });
    }
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  let text;
  let age;
  try {
    text = readFileSync(file, "utf8");
    age = Date.now() - lstatSync(file).mtimeMs;
  } catch {
    return false;
  }
  let holder = null;
  try {
    holder = JSON.parse(text);
  } catch {
    // being written, or not a lock of Pendulum's
  }
  const gone = holder && typeof holder === "object" ? sameProcess(holder) === false : age > UNNAMED_LOCK_MS;
  if (!gone) return false;
  const aside = `${file}.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    renameSync(file, aside);
  } catch {
    return false;
  }
  let moved = null;
  try {
    moved = readFileSync(aside, "utf8");
  } catch {
    // unreadable: not put back
  }
  if (moved !== null && moved !== text) {
    try {
      linkSync(aside, file);
    } catch {
      // another holder took it meanwhile
    }
  }
  rmSync(aside, { force: true });
  return false;
}

/**
 * The store in `dir`, made if it is not there (directories only its user enters). `file(oid)`: where an object is;
 * `size(oid)`: its size in bytes there, or -1; `verified({oid, size})`: whether the object is there whole, its size the
 * pointer's and its SHA-256 its name, read without holding the event loop: a file that fails either check is removed,
 * so the next download fetches it; `locked(fn, {until, pollMs, onWait})`: `fn()` under the store's lock, as
 * {held: true, value}, or {held: false} when the lock was not free by `until` (epoch ms), `onWait()` called between
 * tries; `sweep()`: the unfinished downloads a killed stage left (git-lfs's `incomplete/` and `tmp/`), over an hour
 * untouched, and git-lfs's error logs (`logs/`: Pendulum never reads its words, and they name this machine's paths)
 * removed; for the lock's holder, around its download.
 */
export function openLfsStore(dir) {
  const objects = join(dir, "objects");
  mkdirSync(objects, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const lock = join(dir, "lock");
  const file = (oid) => join(objects, oid.slice(0, 2), oid.slice(2, 4), oid);
  const size = (oid) => {
    try {
      const s = lstatSync(file(oid));
      return s.isFile() ? s.size : -1;
    } catch {
      return -1;
    }
  };
  const verified = async ({ oid, size: want }) => {
    const f = file(oid);
    let ok = false;
    if (size(oid) === want) {
      try {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(f)) hash.update(chunk);
        ok = hash.digest("hex") === oid;
      } catch {
        ok = false;
      }
    }
    if (!ok) rmSync(f, { force: true });
    return ok;
  };
  const locked = async (fn, { until = Infinity, pollMs = 500, onWait = null } = {}) => {
    const id = randomBytes(12).toString("hex");
    while (!tryLock(lock, id)) {
      const left = until - Date.now();
      if (left <= 0) return { held: false };
      await onWait?.();
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, left))));
    }
    try {
      return { held: true, value: await fn() };
    } finally {
      releaseLock(lock, id);
    }
  };
  const sweep = (now = Date.now()) => {
    rmSync(join(dir, "logs"), { recursive: true, force: true });
    for (const d of ["incomplete", "tmp"]) {
      let names = [];
      try {
        names = readdirSync(join(dir, d));
      } catch {
        continue;
      }
      for (const n of names) {
        try {
          const f = join(dir, d, n);
          if (now - lstatSync(f).mtimeMs > UNFINISHED_MS) rmSync(f, { recursive: true, force: true });
        } catch {
          // gone meanwhile
        }
      }
    }
  };
  return { dir, objects, file, size, verified, locked, sweep };
}
