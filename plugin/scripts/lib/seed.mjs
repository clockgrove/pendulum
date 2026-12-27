// Local mode's seed store (#909): the package caches local Objectives on one machine start from. Pendulum alone writes
// it, under `<dev>/.pendulum/seed`, where no sandbox may write; each Objective's caches are its own layer, a
// copy-on-write copy of the seed made with its fresh clone (laySeed), which its sandboxes write and no other Objective
// reads. Only an Objective's first install on the machine replaces the seed (keepSeed), before any harness has run on
// its caches. Those installs run with --ignore-scripts (checkout.mjs INSTALLS), so they only fetch; npm's, pnpm's and
// Yarn's caches are content-addressed and checked against the lockfile's integrity hashes.
// The seed is one generation (`g-*`) of those caches, named by `current`: the latest first install's, so it holds what
// one Objective of the repository fetched and grows with nothing else. The generation before it is kept until the next,
// for a stage that read the name before it moved and is copying it still.
import { constants, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * An Objective's package caches by seed name (local.mjs stageEnv), each `{root, parts}`: npm's and Yarn's in its
 * directory `ws`, pnpm's and Bun's in its clone's node_modules. The parts are walked one by one (plainDir), never as a
 * path a link could redirect.
 */
export const seedCaches = (ws, clone) => ({
  npm: { root: ws, parts: ["npm-cache"] },
  yarn: { root: ws, parts: ["yarn-cache"] },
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
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return dir;
    if (st.isSymbolicLink()) return null;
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
 * .pnpmfile.cjs, a yarnPath, a build backend), whose install succeeded (`ok`) and was Pendulum's own choice
 * (checkout.mjs installChoice `auto`) of installs that only fetch (INSTALLS `fetchOnly`). A command the repository
 * gives, or a build of a source package, could write the caches. What such an install wrote may be shared: local
 * mode's seed (seedable) and, on Actions, the work job's store cache (agent.mjs keepStore).
 */
export const cleanFetch = ({ resumed, continued = false, restored = false, stacked = false, ok, choice }) =>
  !resumed && !continued && !restored && !stacked && !!ok && choice?.source === "auto" && choice.installs.length > 0 && choice.installs.every((i) => i.fetchOnly);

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

/** The seed's current generation directory, or null when it has none. */
const currentOf = (seed) => {
  let name;
  try {
    name = readFileSync(join(seed, "current"), "utf8").trim();
  } catch {
    return null;
  }
  return name && name === basename(name) ? join(seed, name) : null;
};

/**
 * Make an Objective's `caches` its own copy of the seed's current generation, or empty where it has none. A cache whose
 * copy fails (a full disk) is left empty, a cold start, and named in what it returns: `[{name, error}]`, empty when
 * every cache was laid. A seed never fails the stage that lays it.
 */
export function laySeed(seed, caches) {
  const gen = currentOf(seed);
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
 * Make what an Objective's `caches` hold the seed: copied whole into a new generation, which `current` then names (a
 * file written beside it and renamed over it), so a stage laying the seed meanwhile reads one generation or the other.
 * Every generation but the new one and the one before it is removed.
 */
export function keepSeed(seed, caches) {
  mkdirSync(seed, { recursive: true });
  const before = currentOf(seed);
  const gen = mkdtempSync(join(seed, "g-"));
  for (const [name, cache] of Object.entries(caches)) {
    const dir = plainDir(cache);
    if (dir && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) cpSync(dir, join(gen, name), COPY);
  }
  const next = join(seed, `current.${process.pid}`);
  writeFileSync(next, basename(gen));
  renameSync(next, join(seed, "current"));
  const keep = new Set([basename(gen), before && basename(before)]);
  for (const e of readdirSync(seed, { withFileTypes: true })) if (e.isDirectory() && !keep.has(e.name)) rmSync(join(seed, e.name), { recursive: true, force: true });
}
