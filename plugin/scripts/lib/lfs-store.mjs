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
// in a copy of the stage's own (take), so a damaged file is never handed over and a later change to the store cannot
// break a stage's hand-over. Only the lock's holder deletes, and only a file whose SHA-256 is not its name (drop): a
// pointer that names an object with another size is a pointer no object satisfies, never a reason to delete one.
// Deleting the store, whole or in part, is safe: the next stage downloads what it needs.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, createReadStream, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { processRecord, sameProcess } from "./proc.mjs";

/** Every repository's store on this machine. */
export const lfsStoreRoot = (home = homedir()) => join(home, ".cache", "pendulum", "lfs");

/** Whether `s` names one directory of its own: joined under a root it is still itself (never ".", ".." or a path). */
const named = (s) => join("/", s) === `/${s}`;

/**
 * The repository at `remoteUrl` (its https URL) as a relative path, `<host>/<owner>/<repo>`, lower-cased as GitHub reads
 * the names. Null for any other remote (a path, another scheme, a URL that names no owner and repository).
 */
export function repoPath(remoteUrl) {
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
  return join(host, ...parts);
}

/** The store of the repository at `remoteUrl`, or null for a remote that is no repository's URL (repoPath). */
export function lfsStoreDir(remoteUrl, home = homedir()) {
  const at = repoPath(remoteUrl);
  return at && join(lfsStoreRoot(home), at);
}

/** A download git-lfs left unfinished in the store (a killed stage's) goes once it is this old (sweep). */
const UNFINISHED_MS = 3600_000;

/**
 * How long a stage waits for the store's lock while none of the objects it needs grows there (locked `stalled`): then
 * it stops waiting and downloads its own into its mirror. Longer than git-lfs's own 30 s connection and activity
 * timeouts and a retry, so a holder that is fetching this stage's objects on a slow link is not taken for one that is
 * not; short beside a stage's set-up, so a holder downloading other objects (a branch that widened its `.lfsconfig`)
 * holds no other stage for long.
 */
export const LOCK_STALL_MS = 60_000;

/** The SHA-256 of a file, read without holding the event loop; null when it cannot be read. */
export async function sha256Of(f) {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(f)) hash.update(chunk);
    return hash.digest("hex");
  } catch {
    return null;
  }
}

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
 * The store in `dir`, made if it is not there (directories only its user enters).
 * - `file(oid)`: where an object is; `size(oid)`: its size in bytes there, or -1.
 * - `take({oid, size}, into)`: the object as a copy of the stage's own in `into` (a hard link, or a copy across file
 *   systems), checked there: "ok" when its size is the pointer's and its SHA-256 its name; "absent"; "size" when it is
 *   whole but the pointer names another size (no object satisfies that pointer); "damaged" when its SHA-256 is not its
 *   name. Only an "ok" copy is kept. The store is never changed.
 * - `drop(oid)`: for the lock's holder alone: the object removed when its SHA-256 is not its name, else kept.
 * - `pending(oids)`: the bytes of those objects there and arriving (git-lfs's `incomplete/<oid>…`), for a waiter to
 *   tell a holder fetching them from one that is not.
 * - `locked(fn, {until, stalled})`: `fn()` under the store's lock, as {held: true, value}; else {held: false, why}:
 *   "deadline" when the lock was not free by `until` (epoch ms), "stalled" when `stalled()` said so between tries.
 * - `sweep()`: see below.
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
  const take = async ({ oid, size: want }, into) => {
    if (size(oid) < 0) return "absent";
    const copy = join(into, oid.slice(0, 2), oid.slice(2, 4), oid);
    mkdirSync(join(copy, ".."), { recursive: true });
    rmSync(copy, { force: true });
    try {
      linkSync(file(oid), copy);
    } catch (e) {
      if (e.code === "ENOENT") return "absent";
      try {
        copyFileSync(file(oid), copy, constants.COPYFILE_FICLONE);
      } catch {
        rmSync(copy, { force: true });
        return "absent";
      }
    }
    // The copy is what is checked and what is handed over: nothing done to the store after this changes it.
    let got;
    try {
      got = lstatSync(copy).size;
    } catch {
      return "absent";
    }
    const whole = (await sha256Of(copy)) === oid;
    const verdict = !whole ? "damaged" : got !== want ? "size" : "ok";
    if (verdict !== "ok") rmSync(copy, { force: true });
    return verdict;
  };
  const drop = async (oid) => {
    if (size(oid) < 0) return false;
    // Moved aside first, so what is checked is what is removed.
    const aside = join(dir, `${oid}.${process.pid}.${randomBytes(6).toString("hex")}.drop`);
    try {
      renameSync(file(oid), aside);
    } catch {
      return false;
    }
    if ((await sha256Of(aside)) === oid) {
      try {
        linkSync(aside, file(oid));
      } catch {
        // another copy is in place by now
      }
      rmSync(aside, { force: true });
      return false;
    }
    rmSync(aside, { force: true });
    return true;
  };
  const pending = (oids) => {
    const want = new Set(oids);
    let n = 0;
    for (const oid of want) n += Math.max(0, size(oid));
    try {
      for (const name of readdirSync(join(dir, "incomplete"))) {
        if (!want.has(name.slice(0, 64))) continue;
        try {
          n += lstatSync(join(dir, "incomplete", name)).size;
        } catch {
          // renamed into place meanwhile: counted with the objects next time
        }
      }
    } catch {
      // nothing arriving
    }
    return n;
  };
  const locked = async (fn, { until = Infinity, pollMs = 500, stalled = null } = {}) => {
    const id = randomBytes(12).toString("hex");
    while (!tryLock(lock, id)) {
      const left = until - Date.now();
      if (left <= 0) return { held: false, why: "deadline" };
      if (stalled?.()) return { held: false, why: "stalled" };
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
      let names;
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
  return { dir, objects, file, size, take, drop, pending, locked, sweep };
}
