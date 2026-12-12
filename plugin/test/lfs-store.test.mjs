import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LFS_FILTER_MAX_CHARS, POINTER_HEAD, lfsVersion } from "../scripts/lib/lfs.mjs";
import { lfsStoreDir, lfsStoreRoot, openLfsStore } from "../scripts/lib/lfs-store.mjs";
import { credentialPaths } from "../scripts/lib/local.mjs";
import { processRecord, statFields } from "../scripts/lib/proc.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

const oidOf = (bytes) => createHash("sha256").update(bytes).digest("hex");
const at = (root, oid) => join(root, oid.slice(0, 2), oid.slice(2, 4), oid);

/** Origin routes assets/** and bench/** through Git LFS; `media(file)` commits a pointer on main, its object in origin's store. */
function lfsRepo() {
  const r = repos();
  r.put(r.other, ".gitattributes", "assets/** filter=lfs diff=lfs merge=lfs -text\nbench/** filter=lfs diff=lfs merge=lfs -text\n");
  r.run(r.other, "commit", "-q", "-m", "lfs");
  const media = (file, size = 3000) => {
    const bytes = randomBytes(size);
    const oid = oidOf(bytes);
    mkdirSync(join(at(join(r.origin, "lfs", "objects"), oid), ".."), { recursive: true });
    writeFileSync(at(join(r.origin, "lfs", "objects"), oid), bytes);
    r.put(r.other, file, `${POINTER_HEAD}\noid sha256:${oid}\nsize ${size}\n`);
    r.run(r.other, "commit", "-q", "--no-verify", "-m", `media ${file}`);
    return { bytes, oid, file };
  };
  const publish = () => r.run(r.other, "push", "-q", "origin", "HEAD:main");
  /** A stage of its own: a fresh clone the agent works in, its outbox, the default branch put on it. */
  const stage = async (name, extra = {}) => {
    const work = join(r.root, name);
    execFileSync("git", ["clone", "-q", r.origin, work], { env: { ...process.env, ...quiet, GIT_LFS_SKIP_SMUDGE: "1" } });
    r.run(work, "checkout", "-q", "-b", "pendulum/1");
    const box = await open(r, { checkout: work, ...extra });
    await box.feed();
    assert.deepEqual(await box.putOn("refs/remotes/origin/main"), { code: 0, error: "" });
    return { work, box };
  };
  return { ...r, media, publish, stage, store: join(r.root, "machine-store") };
}

test("#1071 a second stage reads the machine's Git LFS store and downloads nothing; a file that is not its name is dropped and downloaded again", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = lfsRepo();
  const a = r.media("assets/a.bin");
  const b = r.media("assets/b.bin", 5000);
  r.publish();
  const told = [];
  // The first stage borrows a seed clone's git objects, as a real one does: the pointers are in the seed alone.
  const one = await r.stage("one", { lfsStore: r.store, seed: join(r.other, ".git") });
  assert.equal((await one.box.lfsSetup(one.box.base, { onProgress: (p) => told.push(p) })).warning, "");
  assert.deepEqual(readFileSync(join(one.work, "assets/a.bin")), a.bytes);
  assert.deepEqual([told[0], told.at(-1)], [{ doneBytes: 0, totalBytes: 8000 }, { doneBytes: 8000, totalBytes: 8000 }]);
  // The download went to the machine's store, not to the stage's mirror.
  assert.deepEqual(readFileSync(at(join(r.store, "objects"), b.oid)), b.bytes);
  assert.equal(existsSync(join(one.box.mirror, "lfs", "objects")), false);
  // Origin's storage is gone: a stage that still gets the files asked it for nothing.
  rmSync(join(r.origin, "lfs"), { recursive: true });
  const again = [];
  const two = await r.stage("two", { lfsStore: r.store });
  assert.equal((await two.box.lfsSetup(two.box.base, { onProgress: (p) => again.push(p) })).warning, "");
  assert.deepEqual(readFileSync(join(two.work, "assets/b.bin")), b.bytes);
  assert.deepEqual(again, [{ doneBytes: 0, totalBytes: 0 }]);
  // The store's copy of a.bin damaged, its size kept: never handed over; removed, then downloaded once origin has it.
  rmSync(at(join(r.store, "objects"), a.oid));
  writeFileSync(at(join(r.store, "objects"), a.oid), randomBytes(3000));
  const three = await r.stage("three", { lfsStore: r.store });
  assert.notEqual((await three.box.lfsSetup(three.box.base)).warning, "");
  assert.equal(readFileSync(join(three.work, "assets/a.bin"), "utf8").startsWith(POINTER_HEAD), true);
  assert.equal(existsSync(at(join(r.store, "objects"), a.oid)), false);
  mkdirSync(join(at(join(r.origin, "lfs", "objects"), a.oid), ".."), { recursive: true });
  writeFileSync(at(join(r.origin, "lfs", "objects"), a.oid), a.bytes);
  assert.deepEqual(await three.box.lfsHandOver(three.box.base), { used: true, warning: "" });
  assert.deepEqual(readFileSync(join(three.work, "assets/a.bin")), a.bytes);
  // No store: the stage's own mirror takes the download, as on a runner.
  mkdirSync(join(at(join(r.origin, "lfs", "objects"), b.oid), ".."), { recursive: true });
  writeFileSync(at(join(r.origin, "lfs", "objects"), b.oid), b.bytes);
  const four = await r.stage("four");
  assert.equal((await four.box.lfsSetup(four.box.base)).warning, "");
  assert.deepEqual(readFileSync(at(join(four.box.mirror, "lfs", "objects"), a.oid)), a.bytes);
});

test("#1071 a stage that starts beside another's download waits for the store's lock, then reads what the other brought", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = lfsRepo();
  const a = r.media("assets/a.bin");
  r.publish();
  const store = openLfsStore(r.store);
  const stage = await r.stage("waits", { lfsStore: r.store });
  // Another stage holds the lock, as one downloading does; origin cannot serve the object, so only the store can.
  rmSync(join(r.origin, "lfs"), { recursive: true });
  // The object reaches the store only after the stage has counted it missing: a stage that did not wait for the lock
  // would have asked origin by then, and failed.
  let setup;
  const held = await store.locked(async () => {
    await new Promise((counted) => (setup = stage.box.lfsSetup(stage.box.base, { onProgress: counted })));
    mkdirSync(join(store.file(a.oid), ".."), { recursive: true });
    writeFileSync(store.file(a.oid), a.bytes);
  });
  assert.equal(held.held, true);
  assert.equal((await setup).warning, "");
  assert.deepEqual(readFileSync(join(stage.work, "assets/a.bin")), a.bytes);
  // A wait that outlasts the stage's time ends with the files as pointers, the lock still the other's.
  const b = r.media("assets/b.bin");
  r.publish();
  const late = await r.stage("late", { lfsStore: r.store });
  const out = await store.locked(() => late.box.lfsSetup(late.box.base, { timeoutMs: 1200 }));
  assert.equal(out.value.ok, true);
  assert.notEqual(out.value.warning, "");
  assert.equal(readFileSync(join(late.work, "assets/b.bin"), "utf8").includes(b.oid), true);
});

test("#1071 the store is named by host, owner and repository; a lock whose holder is gone is taken, a live holder's is not", async () => {
  const home = mkdtempSync(join(tmpdir(), "pendulum-lfs-home-"));
  assert.equal(lfsStoreDir("https://github.com/Acme/App.git", home), join(home, ".cache", "pendulum", "lfs", "github.com", "acme", "app"));
  for (const remote of ["/srv/origin.git", "http://github.com/acme/app.git", "https://github.com/acme/../app.git", "https://github.com/acme", "https://github.com:8443/acme/app.git"]) assert.equal(lfsStoreDir(remote, home), null, remote);
  const store = openLfsStore(join(home, "store"));
  const lock = join(store.dir, "lock");
  // A holder that never was: this boot, a pid no process has.
  writeFileSync(lock, JSON.stringify({ ...processRecord(), pid: 2 ** 22 - 3, id: "gone" }));
  assert.deepEqual(await store.locked(() => "mine", { until: Date.now() + 5000 }), { held: true, value: "mine" });
  assert.equal(existsSync(lock), false, "released");
  // This process holds it: a second taker waits its time out, and the holder's lock is still there after.
  const second = await store.locked(async () => store.locked(() => "never", { until: Date.now() + 700, pollMs: 100 }));
  assert.deepEqual(second, { held: true, value: { held: false, why: "deadline" } });
  assert.deepEqual(readdirSync(store.dir).sort(), ["objects"]);
  // No sandbox reads it: it is with the paths every sandbox denies.
  assert.equal(credentialPaths(home, {}).includes(lfsStoreRoot(home)), true);
});

test("#1080 a pointer that gives a stored object another size deletes nothing, and the push refuses one object at two sizes", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = lfsRepo();
  const a = r.media("assets/a.bin");
  r.publish();
  const one = await r.stage("one", { lfsStore: r.store });
  assert.equal((await one.box.lfsSetup(one.box.base)).warning, "");
  // A branch's pointer to a.bin's object with its size one more: no object satisfies it, and the store's copy stays.
  // Named to come first in the tree: the false pointer is met before the true one.
  const lie = `${POINTER_HEAD}\noid sha256:${a.oid}\nsize 3001\n`;
  r.put(r.other, "assets/0-lie.bin", lie);
  r.run(r.other, "commit", "-q", "--no-verify", "-m", "a pointer with another size");
  r.publish();
  const two = await r.stage("two", { lfsStore: r.store });
  assert.notEqual((await two.box.lfsSetup(two.box.base)).warning, "");
  assert.deepEqual(readFileSync(at(join(r.store, "objects"), a.oid)), a.bytes);
  assert.equal(readFileSync(join(two.work, "assets/0-lie.bin"), "utf8"), lie);
  // The false pointer gone again and origin's storage too: the next stage gets a.bin from the store.
  r.run(r.other, "rm", "-q", "assets/0-lie.bin");
  r.run(r.other, "commit", "-q", "-m", "the pointer goes");
  r.publish();
  rmSync(join(r.origin, "lfs"), { recursive: true });
  const three = await r.stage("three", { lfsStore: r.store });
  assert.equal((await three.box.lfsSetup(three.box.base)).warning, "");
  assert.deepEqual(readFileSync(join(three.work, "assets/a.bin")), a.bytes);
  // The agent commits the object at its size and a second pointer to it at another: the push refuses both.
  r.put(two.work, "assets/c.bin", `${POINTER_HEAD}\noid sha256:${a.oid}\nsize 3000\n`);
  r.put(two.work, "assets/d.bin", `${POINTER_HEAD}\noid sha256:${a.oid}\nsize 9\n`);
  r.run(two.work, "commit", "-q", "--no-verify", "-m", "two sizes");
  assert.equal(await two.box.push(), false);
  assert.equal(two.box.lfsRefused, true);
});

test("#1080 a stage whose objects stop arriving while another holds the store downloads its own into its mirror", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = lfsRepo();
  const a = r.media("assets/a.bin");
  r.publish();
  const store = openLfsStore(r.store);
  const s = await r.stage("starved", { lfsStore: r.store, lfsStallMs: 400 });
  // The holder never brings a.bin: the waiter stops waiting and fetches it itself, the lock still held.
  const out = await store.locked(() => s.box.lfsSetup(s.box.base));
  assert.equal(out.held, true);
  assert.equal(out.value.warning, "");
  assert.deepEqual(readFileSync(join(s.work, "assets/a.bin")), a.bytes);
  assert.deepEqual(readFileSync(at(join(s.box.mirror, "lfs", "objects"), a.oid)), a.bytes);
  assert.equal(existsSync(store.file(a.oid)), false, "the store is written only under its lock");
});

test("#1080 an .lfsconfig git cannot be given leaves the download whole; the checkout's own git leaves a pointer it cannot fill", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = lfsRepo();
  const a = r.media("assets/a.bin");
  const big = r.media("bench/big.bin");
  r.put(r.other, ".lfsconfig", `[lfs]\n\tfetchexclude = bench/**,${"x/".repeat(LFS_FILTER_MAX_CHARS)}\n`);
  r.run(r.other, "commit", "-q", "-m", "a declaration past the longest Pendulum passes on");
  r.publish();
  const s = await r.stage("huge", { lfsStore: r.store });
  assert.equal((await s.box.lfsSetup(s.box.base)).warning, "");
  assert.deepEqual(readFileSync(join(s.work, "bench/big.bin")), big.bytes);
  // A pointer to an object no one has: git checkout in the checkout writes the pointer and succeeds, at once.
  const ghost = createHash("sha256").update("ghost").digest("hex");
  const pointer = `${POINTER_HEAD}\noid sha256:${ghost}\nsize 5\n`;
  r.put(s.work, "assets/ghost.bin", pointer);
  r.run(s.work, "commit", "-q", "--no-verify", "-m", "ghost");
  rmSync(join(s.work, "assets/ghost.bin"));
  rmSync(join(s.work, "assets/a.bin"));
  r.run(s.work, "checkout", "--", "assets/ghost.bin", "assets/a.bin");
  assert.equal(readFileSync(join(s.work, "assets/ghost.bin"), "utf8"), pointer);
  assert.deepEqual(readFileSync(join(s.work, "assets/a.bin")), a.bytes);
});

test("#1074 a stage downloads what the commit's .lfsconfig includes; a left-out file stays a pointer through a commit, Pendulum's rebase and the push", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = lfsRepo();
  const a = r.media("assets/a.bin");
  const big = r.media("bench/big.bin", 7000);
  r.put(r.other, ".lfsconfig", "[lfs]\n\tfetchexclude = bench/**\n\turl = https://elsewhere.example/lfs\n");
  r.run(r.other, "commit", "-q", "-m", "declare");
  r.publish();
  const told = [];
  const s = await r.stage("declared", { lfsStore: r.store });
  assert.equal((await s.box.lfsSetup(s.box.base, { onProgress: (p) => told.push(p) })).warning, "");
  assert.deepEqual(readFileSync(join(s.work, "assets/a.bin")), a.bytes);
  assert.equal(readFileSync(join(s.work, "bench/big.bin"), "utf8"), `${POINTER_HEAD}\noid sha256:${big.oid}\nsize 7000\n`);
  assert.equal(told[0].totalBytes, 3000, "only what the declaration includes is counted");
  assert.equal(existsSync(at(join(r.store, "objects"), big.oid)), false);
  assert.equal(r.run(s.work, "status", "--porcelain", "--untracked-files=no"), "");
  // The harness's own git writes a left-out file as its pointer too: git-lfs's smudge follows the same declaration.
  rmSync(join(s.work, "bench/big.bin"));
  r.run(s.work, "checkout", "--", "bench/big.bin");
  assert.equal(readFileSync(join(s.work, "bench/big.bin"), "utf8").includes(big.oid), true);
  // The branch moves the left-out pointer and changes a file: its push needs no object for the pointer.
  r.run(s.work, "mv", "bench/big.bin", "bench/moved.bin");
  r.put(s.work, "app.txt", "v2\n");
  r.run(s.work, "commit", "-q", "-m", "work beside a pointer");
  assert.equal(await s.box.push(), true, s.box.error);
  // main gains another left-out file; Pendulum's rebase carries both pointers, and the checkout is put on it.
  const more = r.media("bench/more.bin");
  r.publish();
  await s.box.refresh();
  const sha = await s.box.rebase({ name: "pendulum", email: "f@f" });
  assert.equal(await s.box.push({ sha }), true, s.box.error);
  assert.deepEqual(await s.box.putOnFromMirror("rebased", sha), { code: 0, error: "", warning: "" });
  assert.equal(readFileSync(join(s.work, "bench/more.bin"), "utf8").includes(more.oid), true);
  assert.deepEqual(readFileSync(join(s.work, "assets/a.bin")), a.bytes);
  assert.equal(r.run(s.work, "status", "--porcelain", "--untracked-files=no"), "");
  // A branch that widens the declaration is read at its own commit: the left-out files arrive.
  r.put(s.work, ".lfsconfig", "[lfs]\n\tfetchexclude = none/**\n");
  r.run(s.work, "commit", "-q", "-m", "include bench");
  assert.equal(await s.box.push(), true, s.box.error);
  assert.deepEqual(await s.box.lfsHandOver(r.run(s.work, "rev-parse", "HEAD")), { used: true, warning: "" });
  assert.deepEqual(readFileSync(join(s.work, "bench/moved.bin")), big.bytes);
});

test("#1073 a process that exits with a group run still going ends it first, so its private directory stays removed", { skip: process.platform !== "linux" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "pendulum-exit-"));
  const proc = fileURLToPath(new URL("../scripts/lib/proc.mjs", import.meta.url));
  const fsafe = fileURLToPath(new URL("../scripts/lib/fsafe.mjs", import.meta.url));
  // The stage: a private directory, a group run that keeps writing into it through a child of its own, then an exit.
  const script = `
    import { exec } from ${JSON.stringify(proc)};
    import { privateTmp } from ${JSON.stringify(fsafe)};
    const tmp = privateTmp({ PENDULUM_PRIVATE_DIR: ${JSON.stringify(root)} });
    void exec("bash", ["-c", '(echo $BASHPID > "$2/writer"; while :; do mkdir -p "$1/mirror/lfs"; echo x >> "$1/mirror/lfs/part"; done) & wait', "bash", tmp.pendulum, ${JSON.stringify(root)}], { group: true });
    setTimeout(() => { console.log(tmp.pendulum); process.exit(0); }, 600);
  `;
  const file = join(root, "stage.mjs");
  writeFileSync(file, script);
  const child = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const code = await new Promise((res) => child.on("close", res));
  assert.equal(code, 0);
  const dir = out.trim();
  assert.equal(dir.startsWith(root), true);
  // The writer had ended before the stage removed its directory: gone, or only waiting to be reaped.
  const writer = readFileSync(join(root, "writer"), "utf8").trim();
  let state;
  try {
    state = statFields(readFileSync(`/proc/${writer}/stat`, "utf8"))?.[0];
  } catch {
    state = undefined;
  }
  assert.equal(new Set([undefined, "Z"]).has(state), true, `the writer still runs (${state})`);
  assert.equal(existsSync(dir), false, "nothing wrote into it again");
  assert.equal(existsSync(`${dir}.pid`), false);
});
