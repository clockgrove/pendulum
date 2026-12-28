// The machine's git store (#1799): one bare repository per GitHub repository, in ~/.cache/pendulum/git/<host>/<owner>/<repo>,
// where a machine keeps state between stages (local mode). It holds the default branch's history as fetched from GitHub
// with Pendulum's token, and nothing an agent produced. A stage's mirror and the loop's trial merges borrow its objects
// (git alternates) and fetch only what it lacks. No sandbox may write ~/.cache/pendulum, nor read this store
// (local.mjs CREDENTIAL_PATHS).
//
// Mirrors borrow from it while they live, so nothing in it is ever pruned. Deleting it while no stage runs is safe: the
// next stage makes it again.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { repoPath } from "./lfs-store.mjs";
import { exec } from "./proc.mjs";

/** Every repository's store on this machine. */
export const gitStoreRoot = (home = homedir()) => join(home, ".cache", "pendulum", "git");

/** The store of the repository at `remoteUrl`, or null for a remote that is no https repository URL (lfs-store.mjs repoPath). */
export function gitStoreDir(remoteUrl, home = homedir()) {
  const at = repoPath(remoteUrl);
  return at && join(gitStoreRoot(home), at);
}

const HEAD_REF = "refs/pendulum/default";

/** Makes the bare repository `mirror` borrow the objects of the git directory `from`; false where that has none to lend. */
export function borrow(mirror, from) {
  if (!from || !existsSync(join(from, "objects")) || existsSync(join(from, "shallow"))) return false;
  writeFileSync(join(mirror, "objects", "info", "alternates"), `${join(from, "objects")}\n`);
  return true;
}

/** What a stopped or killed stage left half written is no one's a day later. */
const LEFT_MS = 24 * 3600_000;

/** Removes such leftovers of the store at `dir`: copies made aside, a fetch's or gc's partial packs, a lock on its ref. */
function sweep(dir) {
  const aside = new RegExp(`^${RegExp.escape(basename(dir))}\\.\\d+-[0-9a-f]+$`);
  const list = (at, name) => {
    try {
      return readdirSync(at).filter((n) => name.test(n)).map((n) => join(at, n));
    } catch {
      return [];
    }
  };
  for (const file of [...list(dirname(dir), aside), ...list(join(dir, "objects", "pack"), /^\.?tmp[-_]/), ...list(dirname(join(dir, HEAD_REF)), /\.lock$/)]) {
    try {
      if (Date.now() - statSync(file).mtimeMs > LEFT_MS) rmSync(file, { recursive: true, force: true });
    } catch {
      // gone already, or not this process's to remove
    }
  }
}

/**
 * The store at `dir` with `remote`'s default branch as it is now, made when absent; null when there is none to borrow
 * from. `env(home)` is the environment of its git commands, `opts` proc.mjs exec's for those that reach GitHub. A fetch
 * that fails (GitHub does not answer, another stage is fetching the same head) leaves the store as it was: whoever
 * borrows from it fetches the rest. One damaged on disk is replaced, once its replacement is there.
 */
export async function freshGitStore(dir, { remote, env, opts = {} }) {
  // The fetch starts no maintenance: `opts` may end every process the fetch leaves behind, and a gc ended half way
  // leaves its copy of the packs. gc runs on its own below, and goes on in the background when it has work.
  const fetch = (at) => exec("git", ["-C", at, "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "origin", `+HEAD:${HEAD_REF}`], { env: env(at), ...opts });
  // Every object of the branch's history, not its tip alone: a mirror takes what the store's ref reaches as there.
  const whole = async (at) => existsSync(join(at, "HEAD")) && (await exec("git", ["-C", at, "rev-list", "--objects", "--quiet", HEAD_REF], { env: env(at) })).code === 0;
  sweep(dir);
  if (existsSync(join(dir, "HEAD"))) await fetch(dir);
  if (await whole(dir)) {
    await exec("git", ["-C", dir, "gc", "--auto", "-q"], { env: env(dir) });
    return dir;
  }
  // Made aside and renamed into place whole, so a stage never borrows from one half made. Of several made at once, one stays.
  const aside = () => `${dir}.${process.pid}-${randomBytes(4).toString("hex")}`;
  const made = aside();
  const old = aside();
  try {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    for (const args of [["init", "-q", "--bare", made], ...Object.entries({ "remote.origin.url": remote, "gc.pruneExpire": "never", "core.fsync": "committed" }).map(([k, v]) => ["-C", made, "config", k, v])]) {
      if ((await exec("git", args, { env: env(dirname(dir)) })).code !== 0) return null;
    }
    if ((await fetch(made)).code !== 0 || !(await whole(made))) return null;
    // Read again: another stage may have replaced it meanwhile, or the reading above failed for want of memory.
    if (await whole(dir)) return dir;
    if (existsSync(dir)) renameSync(dir, old);
    renameSync(made, dir);
    return dir;
  } catch {
    // Another stage's is in place, or there is no writing here.
    return (await whole(dir)) ? dir : null;
  } finally {
    for (const at of [made, old]) {
      try {
        rmSync(at, { recursive: true, force: true });
      } catch {
        // not this process's to remove
      }
    }
  }
}
