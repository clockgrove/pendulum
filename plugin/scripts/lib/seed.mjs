// Local mode's seed store (#909): the package caches local Objectives on one machine start from. Pendulum alone writes
// it, under `<dev>/.pendulum/seed`, where no sandbox may write; each Objective's caches are its own layer, a
// copy-on-write copy of the seed made with its fresh clone (laySeed), which its sandboxes write and no other Objective
// reads. Only an Objective's first install on the machine replaces the seed (keepSeed), before any harness has run on
// its caches. Those installs run with --ignore-scripts (checkout.mjs INSTALLS), so they only fetch; npm's, pnpm's and
// Yarn's caches are content-addressed and checked against the lockfile's integrity hashes.
// The seed is the highest numbered generation (a directory `<n>`) of those caches: the latest first install's, so it holds what
// one Objective of the repository fetched and grows with nothing else. The generation before it is kept until the next,
// for a stage that is copying it still. A generation is copied in `copies`, under a name its process holds, and takes its
// number whole, in one rename, so several stages may keep theirs at once.
import { constants, cpSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dropOwned, ownedTemp, sweepOwned } from "./fsafe.mjs";

/**
 * An Objective's package caches by seed name (local.mjs stageEnv), each `{root, parts}`: npm's and Yarn's in its
 * directory `ws`, with pnpm's metadata, pnpm's store and Bun's in its clone's node_modules. The parts are walked one by one (plainDir), never as a
 * path a link could redirect.
 */
export const seedCaches = (ws, clone) => ({
  npm: { root: ws, parts: ["npm-cache"] },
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

// A clone of each file where the filesystem can (reflink), else a copy: an Objective writing its layer never writes the
// seed. A link is never copied, into the seed or out of it: no cache needs one, and one could point anywhere.
const COPY = { recursive: true, mode: constants.COPYFILE_FICLONE, filter: (src) => !lstatSync(src).isSymbolicLink() };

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
export function laySeed(seed, caches) {
  const n = currentOf(seed);
  const gen = n ? join(seed, String(n)) : null;
  const failed = [];
  for (const [name, cache] of Object.entries(caches)) {
    let dir = null;
    try {
      dir = plainDir(cache);
      if (!dir) continue;
      rmSync(dir, { recursive: true, force: true });
      if (gen && lstatSync(join(gen, name), { throwIfNoEntry: false })?.isDirectory()) cpSync(join(gen, name), dir, COPY);
    } catch (error) {
      failed.push({ name, error });
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // What the copy left stays: the install checks each entry against the lockfile's integrity hashes.
      }
    }
  }
  return failed;
}

/**
 * Make what an Objective's `caches` hold the seed: copied whole, then renamed to the number after the current
 * generation's, or the first free one after it when another stage took that. A generation older than the one before it
 * goes, and so does a killed process's copy (sweepOwned); another stage's copy and a newer generation stay.
 */
export function keepSeed(seed, caches) {
  const copies = join(seed, COPIES);
  mkdirSync(copies, { recursive: true });
  sweepOwned(copies, /^copy-[A-Za-z0-9]{6}$/);
  const copy = ownedTemp(copies, "copy-");
  let n;
  try {
    for (const [name, cache] of Object.entries(caches)) {
      const dir = plainDir(cache);
      if (dir && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) cpSync(dir, join(copy, name), COPY);
    }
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
    try {
      rmSync(join(seed, name), { recursive: true, force: true });
    } catch {
      // Another stage is removing it too; what is left goes with the next generation. This one is kept all the same.
    }
  }
}
