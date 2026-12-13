import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baseRunsOf, openBaseRuns } from "../scripts/lib/base-runs.mjs";
import { commandsWaitState } from "../scripts/lib/base-wait.mjs";
import { openScratchMedia, scratchRun } from "../scripts/lib/checkout.mjs";
import { POINTER_HEAD, lfsVersion } from "../scripts/lib/lfs.mjs";

// #1103: a local validation command's run on the default branch's head is made once per head and kept where every
// stage on the machine reads it. Each stage is a memo of its own (a Map) over the one record file; `run` is the base
// run, counted.
const A = "a".repeat(40);
const B = "b".repeat(40);
const failed = (command) => ({ command, ok: false, code: 1, timedOut: false, output: "not ok 1 - totals add up", full: "not ok 1 - totals add up", lines: ["not ok 1 - totals add up"] });
const stage = (file, ran) => ({ memo: new Map(), file, run: async (commands) => (ran.push(commands), { results: commands.map(failed) }) });

test("#1103: a second stage on the same default-branch head reads the machine's record and runs nothing on the base", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "base-runs-")), "base-runs.json");
  const ran = [];
  const first = await baseRunsOf({ sha: A, commands: ["npm test"], ...stage(file, ran) });
  assert.deepEqual([first.ran, first.runs.get("npm test").code, first.runs.get("npm test").recorded], [["npm test"], 1, undefined]);
  const second = await baseRunsOf({ sha: A, commands: ["npm test"], ...stage(file, ran) });
  assert.deepEqual([second.ran, second.runs.get("npm test").code, second.runs.get("npm test").recorded], [[], 1, true]);
  assert.deepEqual(ran, [["npm test"]], "one run on the base for both stages");
  // What the second stage judges the same failure on is what the first one's run printed.
  assert.deepEqual(second.runs.get("npm test").lines, first.runs.get("npm test").lines);
});

test("#1103: a new default-branch head has no record, so the command runs there, and the old head's record is gone", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "base-runs-")), "base-runs.json");
  const ran = [];
  await baseRunsOf({ sha: A, commands: ["npm test"], ...stage(file, ran) });
  const moved = await baseRunsOf({ sha: B, commands: ["npm test"], ...stage(file, ran) });
  assert.deepEqual([moved.sha, moved.ran, ran.length], [B, ["npm test"], 2]);
  assert.deepEqual([JSON.parse(readFileSync(file, "utf8")).sha, Object.keys(JSON.parse(readFileSync(file, "utf8")).commands)], [B, ["npm test"]]);
  // The wait a stage recorded on the old head is over as soon as the default branch's head is another commit.
  const wait = { branch: "main", sha: A, jobs: ["npm test"], commands: true };
  assert.equal(commandsWaitState(wait, A).waiting, true);
  assert.deepEqual(commandsWaitState(wait, B), { resume: "moved", tip: B });
});


test("#1130: a scratch run of a commit that routes files through Git LFS has their media from the checkout's store, read once per stage; a file its .lfsconfig fetches whose object the store lacks is named and nothing runs; one it does not fetch stays a pointer", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const root = mkdtempSync(join(tmpdir(), "scratch-lfs-"));
  const work = join(root, "work");
  const git = (...a) => execFileSync("git", ["-C", work, ...a], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  // The checkout as Pendulum leaves it (outbox.mjs lfsSetup): pointers committed, their objects in its own store.
  const bytes = randomBytes(5000);
  const oid = createHash("sha256").update(bytes).digest("hex");
  const object = join(work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
  mkdirSync(join(object, ".."), { recursive: true });
  writeFileSync(object, bytes);
  mkdirSync(join(work, "assets"));
  writeFileSync(join(work, ".gitattributes"), "assets/** filter=lfs diff=lfs merge=lfs -text\n");
  writeFileSync(join(work, "assets", "a.png"), `${POINTER_HEAD}\noid sha256:${oid}\nsize ${bytes.length}\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "media");
  const sha = git("rev-parse", "HEAD");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", TMPDIR: mkdtempSync(join(root, "tmp-")) };
  const media = `test "$(sha256sum < assets/a.png | cut -d' ' -f1)" = ${oid}`;
  const ran = await scratchRun(work, { sha, commands: [media, "git diff --quiet"], env, timeoutMs: 60_000 });
  assert.deepEqual([ran.skipped, ran.results.map((r) => r.ok)], [undefined, [true, true]]);
  // With the stage's one copy (openScratchMedia), an object is read from the store once: a later tree takes it from
  // that copy, the store's own gone by then.
  const copy = openScratchMedia(join(root, "media"));
  const first = await scratchRun(work, { sha, commands: [media], env, timeoutMs: 60_000, media: copy });
  rmSync(object);
  const again = await scratchRun(work, { sha, commands: [media, "git diff --quiet"], env, timeoutMs: 60_000, media: copy });
  assert.deepEqual([first.green, again.green], [true, true]);
  const lacking = await scratchRun(work, { sha, commands: ["true"], env, timeoutMs: 60_000 });
  assert.deepEqual([lacking.media, lacking.results], [["assets/a.png"], undefined]);
  // The store only read; the scratch trees gone.
  assert.deepEqual([readdirSync(join(object, "..")), readdirSync(env.TMPDIR)], [[], []]);
  // A file the commit's .lfsconfig does not fetch, whose object the store lacks as the checkout's does, stays a
  // pointer there and the commands run; one it fetches is still named.
  writeFileSync(join(work, ".lfsconfig"), "[lfs]\n\tfetchinclude = docs/**\n");
  git("add", "-A");
  git("commit", "-q", "-m", "declare");
  const declared = git("rev-parse", "HEAD");
  const pointer = `head -1 assets/a.png | grep -qx '${POINTER_HEAD}' && git diff --quiet`;
  const left = await scratchRun(work, { sha: declared, commands: [pointer], env, timeoutMs: 60_000, media: openScratchMedia(join(root, "media-2")) });
  writeFileSync(join(work, ".lfsconfig"), "[lfs]\n\tfetchinclude = assets/**\n");
  git("add", "-A");
  git("commit", "-q", "-m", "fetch");
  const fetched = await scratchRun(work, { sha: git("rev-parse", "HEAD"), commands: ["true"], env, timeoutMs: 60_000 });
  assert.deepEqual([left.green, fetched.media], [true, ["assets/a.png"]]);
});

test("#1133: a base run whose sandbox did not start is not kept, so the stage's next red runs it again; another skip is kept", async () => {
  const memo = new Map();
  const ran = [];
  const of = (made) => baseRunsOf({ sha: A, commands: ["npm test"], memo, run: async (commands) => (ran.push(commands), made) });
  await of({ skipped: "the sandbox did not start `npm test`", sandboxStart: ["npm test"] });
  await of({ skipped: "the install failed" });
  await of({ skipped: "the install failed" });
  assert.equal(ran.length, 2);
});

test("#1138: a base run's Git LFS download and its run share one bound: the run gets what the download leaves, and none starts once it is spent", async () => {
  const runs = [];
  const run = async (_checkout, o) => (runs.push(o.timeoutMs), { results: o.commands.map(failed) });
  const slow = (ms) => () => new Promise((done) => setTimeout(() => done(""), ms));
  const open = (store) => openBaseRuns({ checkout: "/nowhere", branch: "main", head: () => A, store, run });
  await open(slow(30)).of({ commands: ["npm test"], env: {}, timeoutMs: 60_000 });
  assert.ok(runs[0] <= 60_000 - 25, `the run's bound ${runs[0]} is what the download left`);
  const spent = await open(slow(30)).of({ commands: ["npm test"], env: {}, timeoutMs: 20 });
  assert.deepEqual([runs.length, typeof spent.skipped], [1, "string"]);
});
