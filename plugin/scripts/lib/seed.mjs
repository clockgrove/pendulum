// Local mode's seed store (#909): the package caches local Objectives on one machine start from. Pendulum alone writes
// it, under `<dev>/.pendulum/seed`, where no sandbox may write; each Objective's caches are its own layer, a
// copy-on-write copy of the seed made with its fresh clone (laySeed), which its sandboxes write and no other Objective
// reads. Only an Objective's first install on the machine replaces the seed (keepSeed), before any harness has run on
// its caches. Those installs run with --ignore-scripts (checkout.mjs INSTALLS), so they only fetch; npm's, pnpm's and
// Yarn's caches are content-addressed and checked against the lockfile's integrity hashes.
// The seed is the highest numbered generation (a directory `<n>`) of those caches, with a digest of the lockfiles its
// install fetched: a first install whose lockfiles are the same and that fetched nothing the seed lacks makes none. It
// holds what that install found in the seed and what it fetched. The generation before it is kept until the next, for a
// stage that is copying it still. A generation is copied in `copies`, under a name its process holds, and takes its number
// whole, in one rename, so several stages may keep theirs at once and none is ever there in part.
import { constants, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { dropOwned, ownedTemp, sweepOwned } from "./fsafe.mjs";
import { exec } from "./proc.mjs";

/**
 * An Objective's package caches by seed name (local.mjs stageEnv), each `{root, parts}`: npm's (its `_cacache`: beside
 * it npm writes a log of every run), Yarn's and pnpm's metadata in its directory `ws`, pnpm's store and Bun's in its
 * clone's node_modules. The parts are walked one by one (plainDir), never as a path a link could redirect.
 */
export const seedCaches = (ws, clone) => ({
  npm: { root: ws, parts: ["npm-cache", "_cacache"] },
  yarn: { root: ws, parts: ["yarn-cache"] },
  "pnpm-cache": { root: ws, parts: ["pnpm-cache"] },
  pnpm: { root: clone, parts: ["node_modules", ".pnpm-store"] },
  bun: { root: clone, parts: ["node_modules", ".bun-cache"] },
});

/**
 * A cache's directory, or null when one of its parts is a link (lstat): a node_modules the repository committed as a
 * link, say, would carry the removal and the copy out of the clone.
 */
export function plainDir({ root, parts }) {
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  }
  return dir;
}

/**
 * Every entry under `dir`, `{path, file, plain}`: `plain` a file or a directory, `file` a file. None when `dir` is absent.
 * Walked here, since readdir's own `recursive` reads through a link to a directory.
 */
async function entries(dir) {
  const out = [];
  const dirs = lstatSync(dir, { throwIfNoEntry: false }) ? [dir] : [];
  while (dirs.length) {
    const at = dirs.pop();
    for (const e of await fsp.readdir(at, { withFileTypes: true })) {
      const path = join(at, e.name);
      out.push({ path, file: e.isFile(), plain: e.isFile() || e.isDirectory() });
      if (e.isDirectory()) dirs.push(path);
    }
  }
  return out;
}

// The system's own copy, which shares a file's blocks where the filesystem can (so an Objective writing its layer never
// writes the seed) and follows no link (-P).
const CP = process.platform === "darwin" ? ["/bin/cp", "-cRP"] : ["cp", "-RP", "--reflink=auto"];

/**
 * Copy the directory `from` to `to`, which is not there, in a process of its own, or in this one's thread pool where
 * that one cannot do it: the loop's own process lays a seed between its ticks. Then whatever is no file and no directory
 * is removed from the copy: no cache needs a link, and one could point anywhere. The one way into the seed and out of it.
 */
async function copyTree(from, to) {
  await fsp.mkdir(dirname(to), { recursive: true });
  const [cmd, ...options] = CP;
  const r = await exec(cmd, [...options, "--", from, to]).catch(() => null);
  if (r?.signal) throw new Error(`the copy was stopped (${r.signal})`);
  if (r?.code !== 0) {
    await fsp.rm(to, { recursive: true, force: true });
    await fsp.cp(from, to, { recursive: true, mode: constants.COPYFILE_FICLONE });
  }
  for (const e of await entries(to)) if (!e.plain) await fsp.rm(e.path, { force: true });
}

/**
 * Whether a stage's install fetched only what the default branch's lockfiles name, with no code an agent wrote run: on
 * a branch made from the default branch rather than an existing one (`resumed`), a paused pass's kept checkout
 * (`continued`) or an interrupted pass's restored source (`restored`), each of which may hold an agent's commits (a
 * .pnpmfile.cjs, a yarnPath, a build backend), whose install succeeded (`ok`) and was only installs that fetch
 * (checkout.mjs installChoice `fetchOnly`), Pendulum's choice or given by the repository. Any other command the
 * repository gives, or a build of a source package, could write the caches. What such an install wrote may be shared: local
 * mode's seed (seedable) and, on Actions, the work job's store cache (agent.mjs keepStore).
 */
export const cleanFetch = ({ resumed, continued = false, restored = false, stacked = false, ok, choice }) =>
  !resumed && !continued && !restored && !stacked && !!ok && !!choice?.fetchOnly;

/**
 * Whether a first stage's install may make the seed: the Objective's first stage on this machine (`first`), with no
 * setup command run before it (`setup`: what one writes in the caches is the repository's), whose install was a clean
 * fetch (cleanFetch).
 */
export const seedable = ({ first, setup, ...install }) => !!first && !setup && cleanFetch(install);

/** The seed serve hands an Objective's first stage (PENDULUM_LOCAL_SEED: `{seed, caches}`), or null. */
export const seedOf = (text) => {
  try {
    const v = JSON.parse(text || "null");
    return typeof v?.seed === "string" && v.caches && typeof v.caches === "object" ? v : null;
  } catch {
    return null;
  }
};

/** Where in the seed the copies being made are, beside the generations. */
const COPIES = "copies";
/** The digest of the lockfiles a generation was made from (checkout.mjs lockfilesDigest), beside its caches. */
const LOCKFILES = "lockfiles";
/** The number of the seed's current generation, 0 when it has none. */
const currentOf = (seed) => {
  try {
    return readdirSync(seed).reduce((n, name) => Math.max(n, Number(name) || 0), 0);
  } catch {
    return 0;
  }
};

/**
 * Make an Objective's `caches` its own copy of the seed's current generation, or empty where it has none. A cache whose
 * copy fails (a full disk) is left empty, a cold start, and named in what it returns: `[{name, error}]`, empty when
 * every cache was laid. A seed never fails the stage that lays it.
 */
export async function laySeed(seed, caches) {
  const n = currentOf(seed);
  const gen = n ? join(seed, String(n)) : null;
  const failed = [];
  for (const [name, cache] of Object.entries(caches)) {
    let dir = null;
    try {
      dir = plainDir(cache);
      if (!dir) continue;
      await fsp.rm(dir, { recursive: true, force: true });
      if (gen && lstatSync(join(gen, name), { throwIfNoEntry: false })?.isDirectory()) await copyTree(join(gen, name), dir);
    } catch (error) {
      failed.push({ name, error });
      if (!dir) continue;
      // What cannot be removed stays: the install checks each entry against the lockfile's integrity hashes.
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  return failed;
}

/** The files under `dir`, by their paths in it. */
const filesIn = async (dir) => (await entries(dir)).filter((e) => e.file).map((e) => relative(dir, e.path));

/**
 * Whether the seed's current generation was made from the same lockfiles (`digest`) and holds every file `caches` do. An
 * install laid from a generation that lacks one (damaged since, or made by a package manager that keeps it elsewhere)
 * fetched it, so it is there to be seen.
 */
async function seedHolds(seed, caches, digest) {
  const n = currentOf(seed);
  if (!n) return false;
  const gen = join(seed, String(n));
  try {
    if (readFileSync(join(gen, LOCKFILES), "utf8") !== digest) return false;
  } catch {
    return false;
  }
  for (const [name, cache] of Object.entries(caches)) {
    const dir = plainDir(cache);
    if (!dir) continue;
    const held = new Set(await filesIn(join(gen, name)));
    if ((await filesIn(dir)).some((f) => !held.has(f))) return false;
  }
  return true;
}

/**
 * Make what an Objective's `caches` hold after its install of the lockfiles `digest` names the seed, unless the seed
 * holds it already (seedHolds): copied whole, then renamed to the number after the current
 * generation's, or the first free one after it when another stage took that. A generation older than the one before it
 * goes, and so does a killed process's copy (sweepOwned); another stage's copy and a newer generation stay.
 */
export async function keepSeed(seed, caches, digest) {
  if (await seedHolds(seed, caches, digest)) return;
  const copies = join(seed, COPIES);
  mkdirSync(copies, { recursive: true });
  sweepOwned(copies, /^copy-[A-Za-z0-9]{6}$/);
  const copy = ownedTemp(copies, "copy-");
  let n;
  try {
    for (const [name, cache] of Object.entries(caches)) {
      const dir = plainDir(cache);
      if (dir && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) await copyTree(dir, join(copy, name));
    }
    writeFileSync(join(copy, LOCKFILES), digest);
    for (n = currentOf(seed) + 1; ; n += 1) {
      try {
        renameSync(copy, join(seed, String(n)));
        break;
      } catch (e) {
        // What rename answers for a directory that is there and not empty: another stage's generation.
        if (e.code !== "ENOTEMPTY" && e.code !== "EEXIST") throw e;
      }
    }
  } finally {
    dropOwned(copy);
  }
  for (const name of readdirSync(seed)) {
    if (name === COPIES || Number(name) >= n - 1) continue;
    // Where another stage is removing it too, what is left goes with the next generation: this one is kept all the same.
    await fsp.rm(join(seed, name), { recursive: true, force: true }).catch(() => {});
  }
}
