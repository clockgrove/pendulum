import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepSeed, laySeed, plainDir, seedCaches, seedable } from "../scripts/lib/seed.mjs";

const withRoot = (fn) => {
  const root = mkdtempSync(join(tmpdir(), "seed-"));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const objective = (root, n) => seedCaches(join(root, n), join(root, n, "repo"));
const put = (cache, rel, text) => {
  const f = join(plainDir(cache), rel);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, text);
};

test("#909 local: an Objective's first install makes the seed, the next Objective's layer starts from it, and writing that layer leaves the seed as it was", () =>
  withRoot((root) => {
    const seed = join(root, "seed");
    const a = objective(root, "1");
    put(a.npm, "content-v2/abc", "tarball");
    keepSeed(seed, a);
    const b = objective(root, "2");
    laySeed(seed, b);
    writeFileSync(join(plainDir(b.npm), "content-v2", "abc"), "planted");
    const c = objective(root, "3");
    laySeed(seed, c);
    assert.deepEqual([readFileSync(join(plainDir(c.npm), "content-v2", "abc"), "utf8"), readFileSync(join(plainDir(b.npm), "content-v2", "abc"), "utf8")], ["tarball", "planted"]);
  }));

test("#909 local: the seed is the latest first install's caches, not every install's, and keeps no generation older than the one before", () =>
  withRoot((root) => {
    const seed = join(root, "seed");
    for (const [n, entry] of [["1", "old"], ["2", "mid"], ["3", "new"]]) {
      const o = objective(root, n);
      put(o.npm, entry, entry);
      keepSeed(seed, o);
    }
    const d = objective(root, "4");
    laySeed(seed, d);
    assert.deepEqual([readdirSync(plainDir(d.npm)), readdirSync(seed).filter((e) => e !== "current").length], [["new"], 2]);
  }));

test("#909 local: a seed that cannot be laid leaves that cache empty and names it, rather than failing the stage", () =>
  withRoot((root) => {
    const seed = join(root, "seed");
    const a = objective(root, "1");
    put(a.npm, "abc", "tarball");
    keepSeed(seed, a);
    // The Objective's directory is a file: the copy into it fails, as a full disk's would.
    writeFileSync(join(root, "2"), "");
    assert.deepEqual(laySeed(seed, objective(root, "2")).map((f) => f.name), ["npm", "yarn", "pnpm", "bun"]);
  }));

test("#909 local: a repository setup command run before the first install keeps that install out of the seed", () => {
  const npm = { source: "auto", installs: [{ manager: "npm", fetchOnly: true }] };
  const first = { first: true, resumed: false, ok: true, choice: npm };
  assert.deepEqual([seedable(first), seedable({ ...first, setup: true }), seedable({ ...first, choice: { source: "given", installs: [] } })], [true, false, false]);
});

test("#909 local: a node_modules that is a link is neither emptied nor seeded through", () =>
  withRoot((root) => {
    const seed = join(root, "seed");
    const outside = join(root, "outside");
    mkdirSync(join(outside, ".pnpm-store"), { recursive: true });
    writeFileSync(join(outside, ".pnpm-store", "keep"), "theirs");
    const a = objective(root, "1");
    mkdirSync(a.pnpm.root, { recursive: true });
    symlinkSync(outside, join(a.pnpm.root, "node_modules"));
    keepSeed(seed, a);
    laySeed(seed, a);
    assert.deepEqual([readFileSync(join(outside, ".pnpm-store", "keep"), "utf8"), existsSync(join(seed, readFileSync(join(seed, "current"), "utf8"), "pnpm"))], ["theirs", false]);
  }));
