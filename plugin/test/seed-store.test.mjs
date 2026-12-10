import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepSeed, laySeed, seedCaches, seedable } from "../scripts/lib/seed.mjs";

test("#909 local: an Objective's first install adds to the seed, the next Objective's layer starts from it, and writing that layer leaves the seed as it was", () => {
  const root = mkdtempSync(join(tmpdir(), "seed-"));
  try {
    const seed = join(root, "seed");
    const a = seedCaches(join(root, "1"), join(root, "1", "repo"));
    mkdirSync(join(a.npm, "content-v2"), { recursive: true });
    writeFileSync(join(a.npm, "content-v2", "abc"), "tarball");
    keepSeed(seed, a);
    const b = seedCaches(join(root, "2"), join(root, "2", "repo"));
    laySeed(seed, b);
    writeFileSync(join(b.npm, "content-v2", "abc"), "planted");
    assert.deepEqual([readFileSync(join(seed, "npm", "content-v2", "abc"), "utf8"), readFileSync(join(b.npm, "content-v2", "abc"), "utf8")], ["tarball", "planted"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#909 local: a first install the repository gives (PENDULUM_INSTALL) adds nothing to the seed; Pendulum's fetch-only one does", () => {
  const first = { first: true, resumed: false, ok: true };
  const npm = { source: "auto", installs: [{ manager: "npm", fetchOnly: true }] };
  assert.deepEqual([seedable({ ...first, choice: npm }), seedable({ ...first, choice: { source: "given", installs: [] } })], [true, false]);
});
