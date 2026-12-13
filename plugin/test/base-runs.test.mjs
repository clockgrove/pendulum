import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baseRunsOf, openBaseRuns } from "../scripts/lib/base-runs.mjs";
import { baseCheckBody, baseCheckEnds, baseCheckRecord, baseCheckRun, baseCheckTick, baseChecks, baseWaitBody, baseWaitRecord } from "../scripts/lib/base-wait.mjs";
import { openScratchMedia, scratchRun } from "../scripts/lib/checkout.mjs";
import { POINTER_HEAD, lfsVersion } from "../scripts/lib/lfs.mjs";
import { setSelf } from "../scripts/lib/logic.mjs";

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
  // The wait a stage recorded on the old head is over as soon as the default branch's head is another commit: with
  // nothing known of it, its stage checks it.
  const wait = { branch: "main", sha: A, jobs: ["npm test"], codes: { "npm test": 1 }, commands: true };
  assert.equal(baseChecks().state(wait, A).waiting, true);
  assert.deepEqual(baseChecks().state(wait, B), { resume: "moved", tip: B, check: { jobs: ["npm test"], codes: { "npm test": [1] } } });
});

test("#1124: three Objectives waiting on one red of main: a move that stays red is one base run and no other stage; a move that turns green wakes all three", async () => {
  setSelf("pendulum[bot]");
  const C = "c".repeat(40);
  const said = (id, body) => [{ id, body, user: { login: "pendulum[bot]" }, created_at: "2026-12-12T00:00:00Z" }];
  const waitOn = (n, sha) => baseWaitRecord(said(n, baseWaitBody(n, { head: `${n}`.repeat(40), branch: "main", sha, jobs: ["npm test"], codes: { "npm test": 1 }, commands: true })), n);
  const ran = [];
  const ends = new Map([[B, { ok: false, code: 1 }], [C, { ok: true, code: 0 }]]);
  // One dispatcher tick over the three PRs as GitHub has them: their base-wait and base-check records and review
  // labels. A resume is a stage; a check it starts writes the PR's base-check record, which its stage then fills in
  // with the one run on main's head (baseCheckRun through openBaseRuns, as review.mjs runs it).
  const prs = new Map([1, 2, 3].map((n) => [n, { wait: waitOn(n, A), check: null, reviewing: false }]));
  const tick = async (tip) => {
    const checks = baseChecks();
    for (const [n, p] of prs) checks.note({ issue: n, ...p });
    const stages = [];
    for (const [n, p] of prs) {
      if (p.reviewing || !p.wait) continue;
      const st = checks.state(p.wait, tip);
      if (st.adopt) p.wait = baseWaitRecord(said(n, baseWaitBody(n, { ...p.wait, sha: st.adopt, commands: true, adopted: true })), n);
      if (!st.resume) continue;
      stages.push(n);
      Object.assign(p, { wait: null, reviewing: true });
      if (!st.check) continue;
      checks.started({ issue: n, branch: "main", sha: tip, jobs: st.check.jobs });
      p.check = baseCheckRecord(said(10 + n, baseCheckBody(n, { branch: "main", sha: tip, ...st.check })), n);
    }
    return stages;
  };
  const stage = async (n, tip) => {
    const p = prs.get(n);
    const baseRuns = openBaseRuns({ checkout: null, branch: "main", head: () => tip, run: async (checkout, { sha, commands }) => (ran.push(sha), { results: commands.map((command) => ({ command, ...ends.get(sha), timedOut: false, output: "" })) }) });
    const put = async ({ body }) => (p.check = baseCheckRecord(said(10 + n, body), n));
    return baseCheckRun({ repo: null, issue: n, pr: { number: 100 + n }, comments: said(10 + n, baseCheckBody(n, p.check)), baseRuns, commands: ["npm test"], env: {}, timeoutMs: 60_000, put });
  };

  // main moves to B: the first waiter's stage checks B for all three; the others wait on it.
  assert.deepEqual(await tick(B), [1]);
  assert.deepEqual(await tick(B), [], "the check still goes: no other stage");
  // B fails npm test with the exit every waiter had: no wait ends, so the stage ticks nothing.
  assert.equal((await stage(1, B)).ends, false);
  // B fails npm test with the same exit: #2 and #3 move their wait to B with no stage, and stay there.
  assert.deepEqual(await tick(B), []);
  assert.deepEqual([prs.get(2).wait.sha, prs.get(3).wait.sha], [B, B]);
  assert.deepEqual(await tick(B), []);
  assert.deepEqual(ran, [B], "one base run on B");
  // #1's stage reads B as its own red's base too, and ends waiting on it.
  Object.assign(prs.get(1), { wait: waitOn(1, B), reviewing: false });
  // main moves to C, green: one check, and then all three go on.
  assert.deepEqual(await tick(C), [1]);
  // C passes: the result ends #2's and #3's waits, so the stage ticks the dispatcher, and that tick starts both.
  assert.equal((await stage(1, C)).ends, true);
  assert.deepEqual(await tick(C), [2, 3]);
  assert.deepEqual(ran, [B, C]);
  // A head that fails it with another exit is not the red they wait on.
  const other = baseChecks();
  other.note({ issue: 4, check: { branch: "main", sha: C, jobs: ["npm test"], runs: new Map([["npm test", { ok: false, code: 2, timedOut: false }]]) } });
  assert.equal(other.state(waitOn(5, B), C).resume, "moved");
});

test("#1124: a base check's result ticks the dispatcher exactly when the dispatcher's tick would end some wait on it", async () => {
  const run = (code, more = {}) => ({ ok: code === 0, code, timedOut: false, ...more });
  const C = "c".repeat(40);
  // Each result, beside what the tick that reads it does with each waiter (baseChecks `state`).
  const cases = [
    [{ runs: new Map([["npm test", run(1)]]) }, false],
    [{ runs: new Map([["npm test", run(0)]]) }, true],
    [{ runs: new Map([["npm test", run(null, { timedOut: true })]]) }, true],
    [{ runs: new Map([["npm test", run(2)]]) }, true],
    [{ runs: new Map([["npm test", run(null)]]) }, true],
    [{ skipped: "Pendulum's mirror names no commit of it" }, true],
  ];
  const wait = (code) => ({ branch: "main", sha: A, jobs: ["npm test"], codes: { "npm test": code }, commands: true });
  for (const [result, ends] of cases) {
    const checks = baseChecks();
    checks.note({ issue: 1, wait: wait(1) });
    const { check } = checks.state(wait(1), C);
    checks.note({ issue: 9, check: { branch: "main", sha: C, jobs: check.jobs, ...result } });
    assert.equal(baseCheckEnds({ ...check, ...result }), ends, JSON.stringify([...(result.runs ?? [])]));
    assert.equal(!!checks.state(wait(1), C).resume, ends, "the waiter goes on exactly when the stage ticks");
  }
  // Two waiters on one command with different exits: any exit there ends one of them.
  const checks = baseChecks();
  checks.note({ issue: 1, wait: wait(1) });
  checks.note({ issue: 2, wait: wait(2) });
  const { check } = checks.state(wait(1), C);
  assert.deepEqual(check.codes, { "npm test": [1, 2] });
  assert.equal(baseCheckEnds({ ...check, runs: new Map([["npm test", run(1)]]) }), true);
  // A command of the record the stage did not run, or a record with no exits, ends a wait.
  assert.equal(baseCheckEnds({ jobs: ["npm test", "npm run lint"], codes: { "npm test": [1], "npm run lint": [1] }, runs: new Map([["npm test", run(1)]]) }), true);
  assert.equal(baseCheckEnds({ jobs: ["npm test"], codes: null, runs: new Map([["npm test", run(1)]]) }), true);
  // The tick by route: local mode's serve reads the record at its next tick, so nothing is sent; a sandbox stage asks
  // its parent, which sends `want: tick` on its channel.
  const sent = [];
  assert.equal(await baseCheckTick({ repo: null, branch: "main", route: "local", actionsToken: "t", send: (m) => sent.push(m) }), null);
  assert.equal(await baseCheckTick({ repo: null, branch: "main", route: "sandbox", send: (m) => sent.push(m) }), "asked");
  assert.deepEqual(sent, [{ type: "pendulum-tick-ask" }]);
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
