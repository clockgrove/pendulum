import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { freshGitStore, gitStoreDir, gitStoreRoot } from "../scripts/lib/git-store.mjs";
import { credentialPaths } from "../scripts/lib/local.mjs";
import { open, repos } from "./fixtures/outbox.mjs";

/** The objects a git directory holds itself, borrowed ones left out. */
const own = (dir) => {
  const n = Object.fromEntries(execFileSync("git", ["-C", dir, "count-objects", "-v"], { encoding: "utf8" }).trim().split("\n").map((l) => l.split(": ")));
  return Number(n.count) + Number(n["in-pack"]);
};

test("#1799: a stage borrows the default branch's history from the machine's store, which follows GitHub", async () => {
  const r = repos();
  const gitStore = join(r.root, "store", "app");
  const first = await open(r, { gitStore });
  assert.equal(own(first.mirror), 0);
  assert.equal(readFileSync(join(first.mirror, "objects", "info", "alternates"), "utf8").trim(), join(gitStore, "objects"));
  r.put(r.other, "next.txt", "next\n");
  r.run(r.other, "commit", "-q", "-m", "next");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const second = await open(r, { gitStore });
  assert.equal(own(second.mirror), 0);
  assert.equal(second.base, r.run(r.other, "rev-parse", "HEAD").trim());
  assert.deepEqual(readdirSync(join(r.root, "store")), ["app"]);
  first.close();
  second.close();
});

test("#1799: a damaged store is made again, and with none a stage fetches its own", async () => {
  const r = repos();
  const gitStore = join(r.root, "store", "app");
  (await open(r, { gitStore })).close();
  for (const d of readdirSync(join(gitStore, "objects"))) if (d !== "info") rmSync(join(gitStore, "objects", d), { recursive: true });
  const box = await open(r, { gitStore });
  assert.deepEqual([own(box.mirror), box.base], [0, r.run(r.other, "rev-parse", "HEAD").trim()]);
  box.close();
  // Old history lost, the tip whole.
  const root = r.run(r.other, "rev-list", "--max-parents=0", "HEAD").trim();
  rmSync(join(gitStore, "objects", root.slice(0, 2), root.slice(2)));
  const healed = await open(r, { gitStore });
  assert.deepEqual([own(healed.mirror), execFileSync("git", ["-C", gitStore, "cat-file", "-t", root], { encoding: "utf8" }).trim()], [0, "commit"]);
  healed.close();
  assert.deepEqual(readdirSync(join(r.root, "store")), ["app"]);
  writeFileSync(join(r.root, "file"), "");
  const alone = await open(r, { gitStore: join(r.root, "file", "app") });
  assert.deepEqual([own(alone.mirror) > 0, existsSync(join(alone.mirror, "objects", "info", "alternates"))], [true, false]);
  alone.close();
});

test("#1799: a store GitHub cannot replace now stays for those that borrow from it, and what stopped stages left goes after a day", async () => {
  const r = repos();
  const dir = join(r.root, "store", "app");
  const store = (remote) => freshGitStore(dir, { remote, env: () => process.env });
  assert.equal(await store(r.origin), dir);
  const left = [`${dir}.12-ab`, join(dir, "objects", "pack", "tmp_pack_x"), join(dir, "refs", "pendulum", "default.lock")];
  const fresh = `${dir}.13-cd`;
  for (const f of [...left, fresh]) writeFileSync(f, "");
  for (const f of left) utimesSync(f, 0, 0);
  assert.equal(await store(r.origin), dir);
  assert.deepEqual([...left, fresh].map((f) => existsSync(f)), [false, false, false, true]);
  rmSync(join(dir, "HEAD"));
  assert.equal(await store(join(r.root, "nowhere")), null);
  assert.equal(existsSync(join(dir, "objects")), true);
  assert.equal(await store(r.origin), dir);
});

test("#1799: the store is one directory per repository, which no sandbox may read", () => {
  assert.equal(gitStoreDir("https://github.com/Acme/App.git", "/h"), "/h/.cache/pendulum/git/github.com/acme/app");
  assert.equal(gitStoreDir("/some/path", "/h"), null);
  assert.equal(credentialPaths("/h", {}).includes(gitStoreRoot("/h")), true);
});
