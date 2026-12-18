import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { handoffDirs } from "../scripts/lib/handoff.mjs";
import { POINTER_HEAD, lfsVersion } from "../scripts/lib/lfs.mjs";
import { LFS_HELPER, LFS_HELPER_NAME, LFS_REQUEST, lfsCardNote, lfsRoute, parseLfsRequest } from "../scripts/lib/lfs-request.mjs";
import { openStageRequests } from "../scripts/lib/stage-requests.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

const oidOf = (bytes) => createHash("sha256").update(bytes).digest("hex");
const at = (root, oid) => join(root, oid.slice(0, 2), oid.slice(2, 4), oid);
const ID = "0123456789abcdef";

test("#1074 a Git LFS request is a list of patterns inside the repository, refused whole otherwise", () => {
  const req = (lines, large = "-") => `1 ${ID} ${large}\n${lines.join("\n")}\n`;
  assert.deepEqual(parseLfsRequest(req(["bench/a/**", "bench/a/**", "docs/*.png"], "large"), `req-${ID}`), { id: ID, large: true, patterns: ["bench/a/**", "docs/*.png"] });
  // A file whose name and id disagree, or whose first line is not a request's, has no id to answer.
  assert.equal(parseLfsRequest(req(["a/**"]), "req-ffffffffffffffff").id, null);
  assert.equal(parseLfsRequest("2 x -\na/**\n").id, null);
  for (const lines of [[], ["a,b"], ["-X"], ["/etc/**"], ["a/../../x"], [".."], ["a\tb"], ["x".repeat(LFS_REQUEST.length + 1)], ["*a*a*a*a*ab"], Array.from({ length: LFS_REQUEST.patterns + 1 }, (_, i) => `d${i}/**`)]) {
    const r = parseLfsRequest(req(lines));
    assert.equal(r.id, ID, JSON.stringify(lines));
    assert.equal(typeof r.refused, "string", JSON.stringify(lines));
    assert.equal(r.patterns, undefined);
  }
  assert.equal(lfsCardNote(null), "");
  assert.notEqual(lfsCardNote({ files: 3, bytes: 5e6 }), "");
});

/** Origin routes bench/** and assets/** through Git LFS and its .lfsconfig leaves bench/** out; a stage set up on it. */
async function declared({ store = null } = {}) {
  const r = repos();
  r.put(r.other, ".gitattributes", "assets/** filter=lfs diff=lfs merge=lfs -text\nbench/** filter=lfs diff=lfs merge=lfs -text\n");
  r.put(r.other, ".lfsconfig", "[lfs]\n\tfetchexclude = bench/**\n");
  const media = (file, size = 4000) => {
    const bytes = randomBytes(size);
    const oid = oidOf(bytes);
    mkdirSync(join(at(join(r.origin, "lfs", "objects"), oid), ".."), { recursive: true });
    writeFileSync(at(join(r.origin, "lfs", "objects"), oid), bytes);
    r.put(r.other, file, `${POINTER_HEAD}\noid sha256:${oid}\nsize ${size}\n`);
    return { bytes, oid, file };
  };
  const files = { a: media("assets/a.bin"), x: media("bench/one/x.bin", 6000), y: media("bench/one/y.bin", 2000), z: media("bench/two/z.bin") };
  r.run(r.other, "commit", "-q", "--no-verify", "-m", "media");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const stage = async (name) => {
    const work = join(r.root, name);
    execFileSync("git", ["clone", "-q", r.origin, work], { env: { ...process.env, ...quiet, GIT_LFS_SKIP_SMUDGE: "1" } });
    r.run(work, "checkout", "-q", "-b", "pendulum/1");
    const box = await open(r, { checkout: work, ...(store ? { lfsStore: store } : {}) });
    await box.feed();
    await box.putOn("refs/remotes/origin/main");
    assert.equal((await box.lfsSetup(box.base)).warning, "");
    return { work, box };
  };
  return { r, files, stage };
}

test("#1074 lfsOnRequest brings the left-out files a pattern names, through the machine's store, and refuses what it must", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const store = join(mkdtempSync(join(tmpdir(), "pendulum-lfs-req-")), "store");
  const { r, files, stage } = await declared({ store });
  const s = await stage("one");
  assert.deepEqual(s.box.lfsLeftOut, { files: 3, bytes: 12000 });
  const objects = (work) => join(work, ".git", "lfs", "objects");
  assert.equal(existsSync(at(objects(s.work), files.x.oid)), false);
  // One folder: its two objects arrive in the checkout's store, the other folder's do not.
  const told = [];
  const got = await s.box.lfsOnRequest(["bench/one/**"], { onProgress: (p) => told.push(p) });
  assert.deepEqual({ outcome: got.outcome, files: got.files, bytes: got.bytes, downloadBytes: got.downloadBytes }, { outcome: "done", files: 2, bytes: 8000, downloadBytes: 8000 });
  assert.deepEqual(readFileSync(at(objects(s.work), files.x.oid)), files.x.bytes);
  assert.deepEqual(readFileSync(at(join(store, "objects"), files.y.oid)), files.y.bytes);
  assert.equal(existsSync(at(objects(s.work), files.z.oid)), false);
  assert.deepEqual(told.at(-1), { doneBytes: 8000, totalBytes: 8000 });
  // A pattern no file of the stage's commits matches, and a download past the bound without `large`: nothing moves.
  assert.equal((await s.box.lfsOnRequest(["nowhere/**"])).outcome, "refused");
  const big = await s.box.lfsOnRequest(["bench/two/**"], { limit: 1000 });
  assert.deepEqual({ outcome: big.outcome, downloadBytes: big.downloadBytes }, { outcome: "refused", downloadBytes: 4000 });
  assert.equal(existsSync(at(join(store, "objects"), files.z.oid)), false);
  // Past the ceiling --large does not lift, and once the stage's listener stops: refused, nothing moves.
  assert.equal((await s.box.lfsOnRequest(["bench/two/**"], { large: true, ceiling: { requestBytes: 1000, stageBytes: 1e9, requests: 64 } })).outcome, "refused");
  assert.equal((await s.box.lfsOnRequest(["bench/two/**"], { large: true, signal: AbortSignal.abort() })).outcome, "refused");
  assert.equal(existsSync(at(join(store, "objects"), files.z.oid)), false);
  assert.equal((await s.box.lfsOnRequest(["bench/two/**"], { limit: 1000, large: true })).outcome, "done");
  // A second stage asks for the same folder: the store has it, origin is not asked.
  const two = await stage("two");
  execFileSync("rm", ["-rf", join(r.origin, "lfs")]);
  const again = await two.box.lfsOnRequest(["bench/one/**"]);
  assert.deepEqual({ outcome: again.outcome, downloadBytes: again.downloadBytes }, { outcome: "done", downloadBytes: 0 });
  assert.deepEqual(readFileSync(at(objects(two.work), files.y.oid)), files.y.bytes);
});

/** Run the helper as the agent would, in `cwd`, with `env`; resolves {code, out, err}. `wrap`: a sandbox's argv prefix. */
function helper(dir, cwd, args, env, wrap = []) {
  return new Promise((res) => {
    const argv = [...wrap, "sh", join(dir, LFS_HELPER_NAME), ...args];
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => res({ code, out, err }));
  });
}

test("#1074 the helper asks, waits for Pendulum's answer and checks the files out; a refusal and a bad pattern end it with their own codes", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const { files, stage } = await declared();
  const s = await stage("helper");
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...quiet };
  const dirs = await handoffDirs(env, mkdtempSync(join(tmpdir(), "pendulum-lfs-handoff-")));
  const route = lfsRoute({ dir: dirs.lfs, fetch: (p, o) => s.box.lfsOnRequest(p, o) });
  const listener = await openStageRequests({ env, routes: [route] });
  try {
    assert.equal(readFileSync(join(dirs.lfs, LFS_HELPER_NAME), "utf8"), LFS_HELPER);
    const agent = { ...env, ...dirs.env };
    // A directory and a stray file under request-like names fail no request; the stray file goes.
    mkdirSync(join(dirs.lfs, "req-0123456789abcdef"));
    writeFileSync(join(dirs.lfs, "req-stray"), "x");
    // Two sub-agents at once, one request each, while another git holds the checkout's index as the first files arrive
    // (#1095): git lfs checkout's own index update fails then, and the helper's waits for the index.
    const held = join(s.work, ".git", "index.lock");
    writeFileSync(held, "");
    const release = setTimeout(() => rmSync(held, { force: true }), 1500);
    const [one, two] = await Promise.all([helper(dirs.lfs, s.work, ["bench/one/**"], agent), helper(dirs.lfs, s.work, ["bench/two/**"], agent)]);
    clearTimeout(release);
    rmSync(held, { force: true });
    assert.equal(one.code, 0, one.err);
    assert.equal(two.code, 0, two.err);
    assert.deepEqual(readFileSync(join(s.work, "bench/one/x.bin")), files.x.bytes);
    assert.deepEqual(readFileSync(join(s.work, "bench/two/z.bin")), files.z.bytes);
    assert.equal(spawnSync("git", ["-C", s.work, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).stdout, "");
    assert.equal((await helper(dirs.lfs, s.work, ["nowhere/**"], agent)).code, 3);
    assert.equal((await helper(dirs.lfs, s.work, ["../x"], agent)).code, 2);
    assert.equal((await helper(dirs.lfs, s.work, ["a/**"], { ...env, PENDULUM_LFS: "" })).code, 2);
    assert.equal((await helper(dirs.lfs, s.work, ["a/**"], { ...env, PENDULUM_LFS: join(dirs.lfs, "gone"), PENDULUM_ISSUE: "1" })).code, 4);
    assert.deepEqual(route.records().map((x) => `${x.patterns.join(" ")} ${x.outcome}`).sort(), ["bench/one/** done", "bench/two/** done", "nowhere/** refused"]);
    assert.deepEqual(readdirSync(dirs.lfs).sort(), [LFS_HELPER_NAME, "req-0123456789abcdef"]);
  } finally {
    listener.stop();
  }
});

test("#1074 in srt with no network the helper still gets its files: the request crosses through the hand-off directory", { skip: process.platform !== "linux" || spawnSync("sh", ["-c", "command -v srt"]).status !== 0 }, async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const { files, stage } = await declared();
  const s = await stage("srt");
  const root = mkdtempSync(join(tmpdir(), "pendulum-lfs-srt-"));
  const settings = join(root, "srt.json");
  writeFileSync(settings, JSON.stringify({ network: { allowedDomains: [], deniedDomains: [] }, filesystem: { denyRead: [], allowWrite: [root, s.work], denyWrite: [] } }));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...quiet, TMPDIR: root, PENDULUM_LOCAL_SRT: settings };
  const dirs = await handoffDirs(env, root);
  const route = lfsRoute({ dir: dirs.lfs, fetch: (p, o) => s.box.lfsOnRequest(p, o) });
  const listener = await openStageRequests({ env, routes: [route] });
  try {
    const got = await helper(dirs.lfs, s.work, ["bench/one/**"], { ...env, ...dirs.env }, ["srt", "-s", settings, "--", "env", `TMPDIR=${root}`]);
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(readFileSync(join(s.work, "bench/one/y.bin")), files.y.bytes);
    assert.equal(readFileSync(join(s.work, "bench/two/z.bin"), "utf8").startsWith(POINTER_HEAD), true);
  } finally {
    listener.stop();
  }
});
