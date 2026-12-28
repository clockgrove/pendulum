// The machine's git store (#1799): one bare repository per GitHub repository, in ~/.cache/pendulum/git/<host>/<owner>/<repo>,
// where a machine keeps state between stages (local mode). It holds the default branch's history as fetched from GitHub
// with Pendulum's token, and nothing an agent produced. A stage's mirror and the loop's trial merges borrow its objects
// (git alternates) and fetch only what it lacks. No sandbox may write ~/.cache/pendulum, nor read this store
// (local.mjs CREDENTIAL_PATHS).
//
// Mirrors borrow from it while they live, so nothing in it is ever pruned. Deleting it while no stage runs is safe: the
// next stage makes it again.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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

/**
 * The store at `dir` with `remote`'s default branch as it is now, made when absent; null when there is none to borrow
 * from. `env(home)` is the environment of its git commands, `opts` proc.mjs exec's. A fetch that fails (GitHub does not
 * answer, another stage is fetching the same head) leaves the store as it was: whoever borrows from it fetches the rest.
 */
export async function freshGitStore(dir, { remote, env, opts = {} }) {
  const fetch = (at) => exec("git", ["-C", at, "fetch", "-q", "--no-tags", "--no-write-fetch-head", "origin", `+HEAD:${HEAD_REF}`], { env: env(at), ...opts });
  const whole = async (at) => (await exec("git", ["-C", at, "cat-file", "-e", `${HEAD_REF}^{tree}`], { env: env(at) })).code === 0;
  if (existsSync(join(dir, "HEAD"))) {
    await fetch(dir);
    if (await whole(dir)) return dir;
    // Damaged on disk: made again below.
    rmSync(dir, { recursive: true, force: true });
  }
  // Made aside and renamed into place whole, so a stage never borrows from one half made. Of several made at once, one stays.
  const made = `${dir}.${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    for (const args of [["init", "-q", "--bare", made], ...Object.entries({ "remote.origin.url": remote, "gc.pruneExpire": "never", "core.fsync": "committed" }).map(([k, v]) => ["-C", made, "config", k, v])]) {
      if ((await exec("git", args, { env: env(dirname(dir)) })).code !== 0) return null;
    }
    if ((await fetch(made)).code !== 0 || !(await whole(made))) return null;
    try {
      renameSync(made, dir);
    } catch {
      // Another stage's is in place.
    }
    return existsSync(join(dir, "HEAD")) ? dir : null;
  } catch {
    return null;
  } finally {
    rmSync(made, { recursive: true, force: true });
  }
}
