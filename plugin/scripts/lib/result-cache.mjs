// Local validation results (#1927). The loop alone opens the store. A new Objective's clone is only ever a
// destination. The only source is the loop's own detached checkout of the default head, after validation.
import { createHash } from "node:crypto";
import { constants, lstatSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, win32 } from "node:path";
import { recordBaseRuns } from "./base-runs.mjs";
import { commandInterrupted } from "./checkout.mjs";
import { appendOwn } from "./fsafe.mjs";
import { log, settingList, valueProblem } from "./inputs.mjs";
import { lfsRoutedGrep } from "./lfs.mjs";
import { repoPath, sha256Of } from "./lfs-store.mjs";
import { localBaseEnv, readOnlyRules, resultRoot, serveRef } from "./local.mjs";
import { protectedCovers, protectedPaths } from "./logic.mjs";
import { takeSlot } from "./machine.mjs";
import { PROBE_OWNER, staleProbeDirs } from "./probe.mjs";
import { exec, git } from "./proc.mjs";
import { plainDir } from "./seed.mjs";

const refuse = (path, why) => {
  throw Object.assign(new Error(`PENDULUM_LOCAL_CACHE_PATHS refuses ${JSON.stringify(path)} (${why})`), { path });
};

// A directory rule covers the directory itself too. Check every component, including those the tool wrote
// inside a listed directory. On a case-insensitive checkout another spelling must not open a protected path.
function checkName(path, rules) {
  const parts = path.toLowerCase().split("/");
  if (win32.isAbsolute(path) || ["\\", "\0", "\r", "\n"].some((c) => path.includes(c)) || parts.some((p) => !p || p === "." || p === "..")) refuse(path, "expected a repository-relative path");
  let name = "";
  for (const part of parts) {
    name = name ? `${name}/${part}` : part;
    if (part === ".git" || rules.some((r) => protectedCovers(r, name) || protectedCovers(r, `${name}/`))) refuse(path, "protected");
  }
}

/** Only the listed paths are ever taken from a copy, never names from a manifest. */
export function resultCache(repo, setting, additions = [], home = homedir()) {
  const names = settingList(setting);
  if (!names.length) return null;
  const rules = [...protectedPaths(additions), ...readOnlyRules({ srt: true }), ".pendulum/"].map((s) => s.toLowerCase());
  const paths = [...new Set(names.map((s) => s.replace(/^\.\//, "").replace(/(.+)\/$/, "$1")))].sort();
  for (const path of paths) {
    const problem = valueProblem("PENDULUM_LOCAL_CACHE_PATHS", path);
    if (problem) refuse(path, problem);
    checkName(path, rules);
  }
  const at = repoPath(`https://github.com/${repo}.git`);
  if (!at) throw new Error("no repository for local validation results");
  const root = resultRoot(home);
  const dir = plainDir({ root: home, parts: [...relative(home, root).split("/"), ...at.split("/")] });
  if (!dir) throw new Error("a link leads to the validation results");
  return { root, dir, rules, listed: paths, key: JSON.stringify(paths), paths: paths.filter((p) => !paths.some((other) => p.startsWith(`${other}/`))) };
}

const stat = (file) => lstat(file).catch((e) => {
  if (e.code !== "ENOENT") throw e;
  return null;
});
const regular = (s) => s?.isFile() && s.nlink === 1;

/** Check the pristine clone before any sandbox runs. Git sees literal names, including tracked descendants. */
async function checkClone(clone, paths) {
  for (const path of paths) {
    const file = plainDir({ root: clone, parts: path.split("/") });
    if (!file) refuse(path, "symbolic link");
    const r = await exec("git", ["-C", clone, "--literal-pathspecs", "ls-files", "-z", "--", path], { env: localBaseEnv() });
    if (r.code !== 0 || r.truncated) refuse(path, "cannot check Git's index");
    if (r.stdout) refuse(path, "tracked by Git");
    if (await stat(file)) refuse(path, "already present in the new clone");
  }
  // Fresh stages run git clean before setup. Keep exactly these untracked results, even without a .gitignore.
  appendOwn(join(clone, ".git", "info", "exclude"), `\n${paths.map((p) => "/" + p.replace(/[*?[]/g, "\\$&")).join("\n")}\n`);
}

// Both directions use the same walk. Never descend through a link, or open a pipe, device or shared inode.
// Hash the destination so an interrupted copy, a missing file or an altered byte invalidates the whole set.
async function copyResults({ paths, listed, key, rules }, from, to) {
  const hash = createHash("sha256").update(key);
  // Nested settings share a single walk but each listed name needs its own diagnosis.
  const missing = new Set(listed);
  const made = [];
  async function copy(path) {
    checkName(path, rules);
    missing.delete(path);
    const src = join(from, path);
    const dst = join(to, path);
    const s = await lstat(src);
    if (s.isDirectory()) {
      await mkdir(dst);
      hash.update(JSON.stringify([path]));
      for (const name of (await readdir(src)).sort()) await copy(join(path, name));
    } else {
      if (!regular(s)) refuse(path, "expected an unlinked regular file or directory");
      await copyFile(src, dst, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const digest = await sha256Of(dst);
      if (!digest) refuse(path, "unreadable copy");
      hash.update(JSON.stringify([path, digest]));
    }
  }
  for (const path of paths) {
    const src = plainDir({ root: from, parts: path.split("/") });
    if (!src) refuse(path, "symbolic link");
    if (!(await stat(src))) continue;
    await mkdir(dirname(join(to, path)), { recursive: true });
    await copy(path);
    made.push(path);
  }
  return { made, missing, digest: hash.digest("hex") };
}

const prefix = "copy-";
const generation = (name) => typeof name === "string" && basename(name) === name && name.startsWith(prefix);

// Only the loop writes these two small records. Read them together before claiming a machine slot.
function record(dir, name) {
  try {
    const file = join(dir, name);
    if (regular(lstatSync(file))) return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // An absent or damaged record is a miss.
  }
  return null;
}

/** One atomic pointer to a complete generation. No reader needs the writer's lock. */
function current({ dir, key }) {
  const rec = record(dir, "current");
  if (rec?.key !== key || !generation(rec.id) || !rec.sha || !rec.digest) return null;
  const tree = join(dir, rec.id);
  return lstatSync(tree, { throwIfNoEntry: false })?.isDirectory() ? { ...rec, tree } : null;
}

/** Count the generation the clone found, even if damage left it cold. False means there was no copy. */
export async function layResults(cache, clone) {
  await checkClone(clone, cache.paths);
  const rec = current(cache);
  if (!rec) return false;
  const placed = [];
  let tmp;
  try {
    tmp = await mkdtemp(join(dirname(clone), "restore-"));
    const { made, digest } = await copyResults(cache, rec.tree, tmp);
    if (digest !== rec.digest) return rec.id;
    for (const path of made) {
      const target = join(clone, path);
      await mkdir(dirname(target), { recursive: true });
      await rename(join(tmp, path), target);
      placed.push(target);
    }
  } catch (e) {
    for (const path of placed) await rm(path, { recursive: true, force: true });
    log(`validation cache: starting empty (${e.message})`);
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  return rec.id;
}

async function replace(dir, name, data) {
  const next = join(dir, "next");
  await rm(next, { force: true });
  await writeFile(next, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  await rename(next, join(dir, name));
}

async function publish(cache, sha, clone) {
  const { dir, key } = cache;
  const tree = await mkdtemp(join(dir, prefix));
  const id = basename(tree);
  let kept = false;
  try {
    const { digest, made, missing } = await copyResults(cache, clone, tree);
    for (const path of missing) log(`validation cache: path not found after validation: ${JSON.stringify(path)}`);
    if (made.length) {
      await replace(dir, "current", { id, sha, key, digest });
      kept = true;
    } else await rm(join(dir, "current"), { force: true });
  } finally {
    if (!kept) await rm(tree, { recursive: true, force: true });
  }
  // Also clears interrupted writers. A racing reader either verifies its entire private copy or starts empty.
  for (const name of await readdir(dir)) {
    if (generation(name) && name !== id) await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});
  }
  return kept;
}

/** Like the sandbox probe, use a separate, detached clone. No hard links or access to a stage's checkout. */
export async function defaultClone(dev, clone, sha) {
  const env = { ...localBaseEnv(), GIT_NO_REPLACE_OBJECTS: "1" };
  await git(dev, ["clone", "-q", "--no-hardlinks", "--no-checkout", "--", dev, clone], { env });
  await git(clone, ["-c", "core.hooksPath=/dev/null", "checkout", "-q", "--detach", sha], { env });
}

/** A completed red can supply results. Shell exits above 128 can be 128 plus a signal number. */
export function finishedValidation(sha, run) {
  return run?.head === sha && !!run.results?.length && run.results.every((r) => !r.sandboxStart && !r.stopped && !r.signal && !commandInterrupted(r) && Number.isInteger(r.code) && r.code >= 0 && r.code <= 128);
}

export async function resultHead(dev, branch) {
  const { stdout } = await git(dev, ["rev-parse", "--verify", `${serveRef(branch)}^{commit}`], { env: localBaseEnv() });
  return stdout.trim();
}

/** The generation a refresh would replace, false for none, or null when this head needs no turn. */
export function refreshSource(cache, sha) {
  const last = record(cache.dir, "attempt");
  if (last?.sha === sha && last.key === cache.key) return null;
  const copy = current(cache);
  return copy?.sha === sha ? null : copy?.id ?? false;
}

/** The writer lock spans admission, recovery of killed workspaces and publication across all loops. */
export async function refreshResults(cache, { dev, sha, validate, signal, admit = () => true }) {
  const lock = takeSlot({ dir: join(cache.root, "refresh"), budget: 1 });
  if (!lock) return false;
  let ws;
  try {
    const id = refreshSource(cache, sha);
    if (id === null || signal?.aborted) return true;
    if (!admit(id)) return false;
    const root = join(dev, ".pendulum");
    // A live sandbox probe uses the same parent. Only reclaim workspaces whose owner is gone.
    for (const n of staleProbeDirs(root, { maxAgeMs: Infinity })) await rm(join(root, n), { recursive: true, force: true });
    await mkdir(cache.dir, { recursive: true, mode: 0o700 });
    // A yield, a bad path and a failed setup all wait for another head or a changed setting.
    await replace(cache.dir, "attempt", { sha, key: cache.key });
    const routed = await exec("git", lfsRoutedGrep(sha), { cwd: dev, env: { ...localBaseEnv(), GIT_NO_REPLACE_OBJECTS: "1" } });
    if (routed.code === 0) {
      log(`validation cache: skipping ${sha} because it routes files to Git LFS`);
      return true;
    }
    if (routed.code !== 1) throw new Error("cannot check the default head for Git LFS");
    signal?.throwIfAborted();
    ws = await mkdtemp(join(root, "probe-"));
    await writeFile(join(ws, PROBE_OWNER), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    const clone = join(ws, "repo");
    await defaultClone(dev, clone, sha);
    signal?.throwIfAborted();
    await layResults(cache, clone);
    signal?.throwIfAborted();
    const run = await validate(ws, clone, signal);
    if (signal?.aborted || !finishedValidation(sha, run)) return true;
    recordBaseRuns(join(root, "base-runs.json"), sha, run.results, { refresh: true });
    if (await publish(cache, sha, clone)) log(`validation cache: kept results from ${sha} (${run.green ? "passed" : "validation failed but finished"})`);
    return true;
  } finally {
    if (ws) await rm(ws, { recursive: true, force: true }).catch(() => {});
    lock.release();
  }
}
