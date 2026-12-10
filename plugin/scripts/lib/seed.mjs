// Local mode's seed store (#909): the package caches local Objectives on one machine start from. Pendulum alone writes
// it, under `<dev>/.pendulum/seed`, where no sandbox may write; each Objective's caches are its own layer, a
// copy-on-write copy of the seed made with its fresh clone (laySeed), which its sandboxes write and no other Objective
// reads. Only an Objective's first install on the machine adds to the seed (keepSeed), before any harness has run on
// its caches. Those installs run with --ignore-scripts (checkout.mjs INSTALLS), so they only fetch; npm's, pnpm's and
// Yarn's caches are content-addressed and checked against the lockfile's integrity hashes.
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/** An Objective's package caches by seed name (local.mjs stageEnv): npm's and Yarn's in its directory `ws`, pnpm's and Bun's in its clone's node_modules. */
export const seedCaches = (ws, clone) => ({ npm: join(ws, "npm-cache"), yarn: join(ws, "yarn-cache"), pnpm: join(clone, "node_modules", ".pnpm-store"), bun: join(clone, "node_modules", ".bun-cache") });

// A clone of each file where the filesystem can (reflink), else a copy: an Objective writing its layer never writes the seed.
const COPY = { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true };

/**
 * Whether a first stage's install may add to the seed: the Objective's first stage on this machine (`first`), on a
 * branch made from the default branch rather than an existing one (`resumed`) an agent may have written, whose
 * install succeeded (`ok`) and was Pendulum's own choice (checkout.mjs installChoice `auto`) of installs that only fetch
 * (INSTALLS `fetchOnly`). A command the repository gives, or a build of a source package, could write the caches.
 */
export const seedable = ({ first, resumed, ok, choice }) => !!first && !resumed && !!ok && choice?.source === "auto" && choice.installs.length > 0 && choice.installs.every((i) => i.fetchOnly);

/** The seed serve hands an Objective's first stage (PENDULUM_LOCAL_SEED: `{seed, caches}`), or null. */
export const seedOf = (text) => {
  try {
    const v = JSON.parse(text || "null");
    return typeof v?.seed === "string" && v.caches && typeof v.caches === "object" ? v : null;
  } catch {
    return null;
  }
};

/** Make an Objective's `caches` its own copy of the seed's (`seed`/<name>), or empty where the seed has none. */
export function laySeed(seed, caches) {
  for (const [name, dir] of Object.entries(caches)) {
    rmSync(dir, { recursive: true, force: true });
    if (existsSync(join(seed, name))) cpSync(join(seed, name), dir, COPY);
  }
}

/**
 * Add to the seed what an Objective's `caches` hold and it lacks. Each new entry (a file, or a directory the seed has
 * no part of) is copied whole into `seed`/.incoming, on the seed's own filesystem, and renamed into place, so a stage
 * laying the seed meanwhile copies all of an entry or none of it. Entries the seed has are kept: their content is
 * what their name addresses. A second writer of the same entry is no error.
 */
export function keepSeed(seed, caches) {
  const incoming = join(seed, ".incoming");
  mkdirSync(incoming, { recursive: true });
  const add = (from, to) => {
    for (const e of readdirSync(from, { withFileTypes: true })) {
      const src = join(from, e.name);
      const dst = join(to, e.name);
      if (existsSync(dst)) {
        if (e.isDirectory()) add(src, dst);
        continue;
      }
      const stage = mkdtempSync(join(incoming, "e-"));
      try {
        cpSync(src, join(stage, e.name), COPY);
        renameSync(join(stage, e.name), dst);
      } catch (err) {
        if (!existsSync(dst)) throw err;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  };
  for (const [name, dir] of Object.entries(caches)) {
    if (!existsSync(dir)) continue;
    mkdirSync(join(seed, name), { recursive: true });
    add(dir, join(seed, name));
  }
}
