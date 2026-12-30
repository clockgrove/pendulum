import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { Local } from "../scripts/local.mjs";
import { readBaseRuns, recordBaseRuns } from "../scripts/lib/base-runs.mjs";
import { logTo, settingLayers, valueProblem } from "../scripts/lib/inputs.mjs";
import { gitPinFile, pinGitDir, serveRef } from "../scripts/lib/local.mjs";
import { finishedValidation, layResults, refreshResults, resultCache, resultHead } from "../scripts/lib/result-cache.mjs";
import { CPU_WINDOW_MS, addUse, machineFile, noteUrgent, slotHolders, slotsDir, stageUse, takeSlot, tally } from "../scripts/lib/machine.mjs";
import { PROBE_OWNER } from "../scripts/lib/probe.mjs";
import { fakeProc } from "./fixtures/machine.mjs";
import { repos } from "./fixtures/outbox.mjs";

const repo = "o/r";
const path = "build/results";
const wf = { PENDULUM_LOCAL_CACHE_PATHS: path, PENDULUM_LOCAL_VALIDATION: "check" };
const dir = () => mkdtempSync(join(tmpdir(), "results-"));
const empty = () => {
  const clone = dir();
  execFileSync("git", ["init", "-q", clone]);
  return clone;
};
const local = (fields) => Object.assign(Object.create(Local.prototype), { wf, harness: "claude", repoFull: repo, settingsRead: {}, ...fields });

test("#1927 the workflow chooses cache paths and a repository variable cannot redirect them", () => {
  const layers = settingLayers({ workflow: wf, variables: { PENDULUM_LOCAL_CACHE_PATHS: "elsewhere" } });
  assert.deepEqual(local({ wf: layers.values }).results().paths, [path]);
});

test("#1927 an unset cache never asks for a refresh", async () => {
  const loop = local({ wf: { PENDULUM_LOCAL_VALIDATION: "check" } });
  await loop.planCache();
  let looks = 0;
  loop.refreshCache(() => (looks++, { room: 0 }));
  assert.equal(looks, 0);
});

test("#1927 the settings check refuses glob patterns", () => {
  const glob = "build/**/results";
  assert.notEqual(valueProblem("PENDULUM_LOCAL_CACHE_PATHS", glob), null);
  assert.throws(() => resultCache(repo, glob), { path: glob });
});

test("#1927 a path traversing out of the repository is refused by name", () => {
  const bad = "out/../../other";
  assert.throws(() => resultCache(repo, bad), { path: bad });
});

test("#1927 an absolute path is refused", () => {
  assert.throws(() => resultCache(repo, "/outside"), { path: "/outside" });
});

test("#1927 a custom protected directory covers the cache below it", () => {
  assert.throws(() => local({ wf: { ...wf, PENDULUM_PROTECTED_PATHS: "build/" } }).results(), { path });
});

test("#1927 git metadata cannot be a cache", () => {
  assert.throws(() => resultCache(repo, ".git/objects"), { path: ".git/objects" });
});

test("#1927 a tracked descendant disqualifies the whole path even if missing from disk", async () => {
  const clone = empty();
  mkdirSync(join(clone, path), { recursive: true });
  writeFileSync(join(clone, path, "source"), "");
  execFileSync("git", ["-C", clone, "add", path]);
  rmSync(join(clone, path), { recursive: true });
  await assert.rejects(layResults(resultCache(repo, path), clone), { path });
});

test("#1927 a link in a parent of the destination is refused before any copy", async () => {
  const clone = empty();
  symlinkSync(dir(), join(clone, "build"));
  await assert.rejects(layResults(resultCache(repo, path), clone), { path });
});

test("#1927 the repository store stays out of the stage environment and all its writable roots", () => {
  const loop = local({ dev: dir() });
  const ws = loop.ws(1);
  const clone = join(ws, "repo");
  const tmp = dir();
  const usage = join(ws, "usage");
  mkdirSync(join(clone, ".git"), { recursive: true });
  mkdirSync(usage);
  pinGitDir(clone, gitPinFile(ws));
  const env = loop.stageEnv(1, usage, clone, tmp);
  const cache = loop.results();
  const settings = JSON.parse(readFileSync(env.PENDULUM_LOCAL_SRT)).filesystem;
  assert.equal(JSON.stringify(env).includes(cache.dir), false);
  assert.equal(JSON.parse(env.PENDULUM_LOCAL_SANDBOX).credentials.includes(cache.root), true);
  assert.equal(settings.denyRead.includes(cache.root), true);
  assert.equal(settings.allowWrite.some((p) => cache.dir.startsWith(p + "/")), false);
});

const ended = (head, code = 0) => ({ head, green: code === 0, results: [{ command: "check", ok: !code, code }] });
const entry = (clone) => join(clone, path, "value");
const put = (clone, text) => {
  mkdirSync(join(clone, path), { recursive: true });
  writeFileSync(entry(clone), text);
};

// Local git only. The ref serve fetched can be ahead of both HEAD and origin's tracking ref.
function fixture(setting = path) {
  const { root, origin, work: dev, run, put: add } = repos();
  mkdirSync(join(dev, ".pendulum"));
  const cache = resultCache(repo, setting, [], root);
  const ref = serveRef("main");
  const head = (clone) => run(clone, "rev-parse", "HEAD");
  const advance = (file = "app.txt", contents = "next") => {
    add(dev, file, contents);
    run(dev, "commit", "-qm", "next");
    run(dev, "update-ref", ref, "HEAD");
    run(dev, "checkout", "-q", "--detach", "HEAD^");
  };
  run(dev, "update-ref", ref, "HEAD");
  const refresh = async (write = () => {}) => refreshResults(cache, { dev, sha: await resultHead(dev, "main"), validate: async (_, clone) => {
    await write(clone);
    return ended(head(clone));
  } });
  const seed = () => refresh((clone) => put(clone, "base"));
  const kept = () => join(cache.dir, JSON.parse(readFileSync(join(cache.dir, "current"))).id);
  return { root, origin, dev, cache, advance, refresh, seed, kept, sha: head(dev) };
}

test("#1927 only the fetched default head supplies the validation tree", async () => {
  const { dev, advance, refresh } = fixture();
  advance();
  put(dev, "untracked");
  let found;
  await refresh((clone) => {
    found = [readFileSync(join(clone, "app.txt"), "utf8"), existsSync(entry(clone))];
  });
  assert.deepEqual(found, ["next", false]);
});

test("#1927 ensureClone gives each fresh Objective a private copy that survives git clean", async (t) => {
  const { dev, cache, seed, origin } = fixture();
  await seed();
  const home = process.env.HOME;
  t.after(() => { process.env.HOME = home; });
  process.env.HOME = dir();
  writeFileSync(join(process.env.HOME, ".gitconfig"), `[url "${origin}"]\n insteadOf = https://github.com/${repo}.git\n[protocol "https"]\n allow = never\n`);
  const loop = local({ dev, firstSetup: new Map(), results: () => cache });
  const first = await loop.ensureClone(1);
  execFileSync("git", ["-C", first, "clean", "-qfd"]);
  assert.equal(existsSync(entry(first)), true);
  put(first, "stage");
  const again = await loop.ensureClone(1);
  const next = await loop.ensureClone(2);
  assert.deepEqual([readFileSync(entry(again), "utf8"), readFileSync(entry(next), "utf8"), loop.cacheUses.count], ["stage", "base", 2]);
});

test("#1927 damage to a kept file makes the entire restore a miss", async () => {
  const { cache, kept, seed } = fixture();
  await seed();
  writeFileSync(entry(kept()), "torn");
  const clone = empty();
  await layResults(cache, clone);
  assert.equal(existsSync(join(clone, path)), false);
});

test("#1927 a cold clone counts toward repairing the damaged generation", async () => {
  const { cache, kept, seed } = fixture();
  await seed();
  writeFileSync(entry(kept()), "torn");
  const loop = local({ results: () => cache });
  await loop.copyResults(empty());
  assert.equal(loop.cacheUses.id, basename(kept()));
});

test("#1927 a refresh reads the previous generation and replaces it only when complete", async () => {
  const { advance, refresh, seed, kept, cache } = fixture();
  await seed();
  advance();
  const reader = empty();
  await refresh(async (clone) => {
    assert.equal(existsSync(entry(clone)), true);
    const previous = readFileSync(entry(clone), "utf8");
    rmSync(entry(clone));
    writeFileSync(join(clone, path, previous), "");
    await layResults(cache, reader);
  });
  assert.deepEqual([readFileSync(entry(reader), "utf8"), readdirSync(join(kept(), path))], ["base", ["base"]]);
});

test("#1927 a link created inside a result directory prevents publication", async () => {
  const { refresh } = fixture();
  const file = join(path, "link");
  await assert.rejects(refresh((clone) => {
    put(clone, "ok");
    symlinkSync(entry(clone), join(clone, file));
  }), { path: file });
});

test("#1927 a hard link is not a private result", async () => {
  const { refresh } = fixture();
  await assert.rejects(refresh((clone) => {
    put(clone, "ok");
    linkSync(entry(clone), join(clone, "alias"));
  }), { path: join(path, "value") });
});

test("#1927 validateResults returns the command's exit and the head it checked", async () => {
  const { dev, sha } = fixture();
  const loop = local({ baseSandbox: () => ({ HOME: process.env.HOME, PATH: process.env.PATH, PENDULUM_INSTALL: "none", PENDULUM_VALIDATION: "exit 1" }) });
  const run = await loop.validateResults(dir(), dev, new AbortController().signal);
  assert.deepEqual([run?.head, run?.results[0].code], [sha, 1]);
});

test("#1927 a completed red supplies results but only new passes enter the base record", async () => {
  const { cache, kept, dev, sha } = fixture();
  const file = join(dev, ".pendulum", "base-runs.json");
  recordBaseRuns(file, sha, ended(sha, 1).results);
  const results = [...ended(sha).results, { command: "pass", ok: true, code: 0 }, { command: "fail", ok: false, code: 1 }];
  await refreshResults(cache, { dev, sha, validate: (_, clone) => {
    put(clone, "finished");
    return { head: sha, results, green: false };
  } });
  assert.deepEqual([...readBaseRuns(file, sha)].map(([command, run]) => [command, run.code]), [["check", 1], ["pass", 0]]);
  assert.equal(readFileSync(entry(kept()), "utf8"), "finished");
});

test("#1927 a shell reporting a killed command cannot supply results", () => {
  assert.equal(finishedValidation("a", ended("a", 137)), false);
});

test("#1927 an interrupted validation cannot publish even with an exit code", () => {
  assert.equal(finishedValidation("a", { head: "a", results: [{ timedOut: true, code: 1 }] }), false);
});

test("#1927 a failed sandbox start produces no results", () => {
  assert.equal(finishedValidation("a", { head: "a", results: [{ sandboxStart: true, code: 1 }] }), false);
});

test("#1927 an unchanged default head runs no commands", async () => {
  const { seed, refresh } = fixture();
  await seed();
  let runs = 0;
  await refresh(() => runs++);
  assert.equal(runs, 0);
});

test("#1927 a failed setup waits for a new head", async () => {
  const { refresh } = fixture();
  let attempts = 0;
  const fail = () => {
    attempts++;
    throw new Error();
  };
  await assert.rejects(refresh(fail));
  await refresh(() => attempts++);
  assert.equal(attempts, 1);
});

test("#1927 another refresh has no turn while one is running", async () => {
  const { root, dev, sha, refresh } = fixture();
  const other = resultCache("o/s", path, [], root);
  let admitted;
  await refresh(async () => {
    admitted = await refreshResults(other, { dev, sha, validate: () => ended(sha) });
  });
  assert.equal(admitted, false);
});

test("#1927 a malformed publication record is a cold start", async () => {
  const cache = resultCache(repo, path, [], dir());
  mkdirSync(cache.dir, { recursive: true });
  writeFileSync(join(cache.dir, "current"), "{");
  assert.equal(await layResults(cache, empty()).catch(() => null), false);
});

test("#1927 each repository gets its own store", () => {
  assert.notEqual(resultCache(repo, path).dir, resultCache("o/s", path).dir);
});

function logged(t) {
  const lines = [];
  logTo({ write: (line) => lines.push(line) });
  t.after(() => logTo(null));
  return lines;
}

test("#1927 a fetched head routing files to LFS is skipped and logged once", async (t) => {
  const { advance, refresh } = fixture();
  advance("media/.gitattributes", "*.dat filter=lfs\n");
  const lines = logged(t);
  let runs = 0;
  const check = () => runs++;
  await refresh(check);
  await refresh(check);
  assert.deepEqual([runs, lines.length], [0, 1]);
});

test("#1927 a refresh collects a dead writer's workspace before validating", async () => {
  const { dev, refresh } = fixture();
  const stale = join(dev, ".pendulum", "probe-abcdef");
  mkdirSync(join(stale, "repo", "node_modules"), { recursive: true });
  writeFileSync(join(stale, PROBE_OWNER), JSON.stringify({ pid: 0, startedAt: Date.now() }));
  let found;
  await refresh(() => { found = existsSync(stale); });
  assert.equal(found, false);
});

test("#1927 absent paths are named once each, leave no copy and can be corrected on the same head", async (t) => {
  const bad = ["build/missing", "build/missing/value"];
  const { dev, root, cache, sha, refresh } = fixture(bad.join(","));
  const lines = logged(t);
  let runs = 0;
  const write = (clone) => {
    runs++;
    put(clone, "value");
  };
  await refresh(write);
  await refresh(write);
  assert.deepEqual([runs, existsSync(join(cache.dir, "current")), lines.length], [1, false, 2]);
  assert.deepEqual(bad.filter((name) => lines.some((line) => line.includes(JSON.stringify(name)))), bad);
  await refreshResults(resultCache(repo, path, [], root), { dev, sha, validate: (_, clone) => {
    write(clone);
    return ended(sha);
  } });
  assert.equal(runs, 2);
});

// A loop sharing a machine with the other slot holders in this fixture. No wall clock or host load.
async function scheduled(budget = 1) {
  const { dev, root, cache, advance } = fixture();
  const machine = { home: root, proc: fakeProc(dir()) };
  mkdirSync(dirname(machineFile(root)), { recursive: true });
  writeFileSync(machineFile(root), JSON.stringify({ stages: budget }));
  const loop = local({ dev, machine, settingsBranch: "main", validateResults: async (_, clone) => {
    put(clone, "ok");
    return ended(await resultHead(dev, "main"));
  } });
  const slots = await loop.tickSlots(new Map(), true);
  const fresh = () => loop.copyResults(empty());
  return { loop, slots, cache, advance, fresh, held: () => slotHolders(slotsDir(root)).length };
}

test("#1927 a place forced open for a stage is not spare capacity", async () => {
  const { loop, slots } = await scheduled();
  const slot = takeSlot({ dir: loop.machinePlaces().dir, budget: 1 });
  loop.refreshCache(slots.look);
  slot.release();
  assert.equal(!!loop.cacheRun, false);
});

test("#1927 a waiting peer goes before an unearned refresh", async () => {
  const { loop } = await scheduled();
  loop.refreshCache(() => ({ room: 1, waiting: [{ issue: null, now: true }] }));
  assert.equal(!!loop.cacheRun, false);
});

test("#1927 a spare machine slot admits a refresh at the Objective cap and counts it until it ends", async () => {
  const { loop, slots, held } = await scheduled(2);
  loop.wf = { ...wf, PENDULUM_LOCAL_MAX_CONCURRENT: "1" };
  slots.take(1);
  loop.refreshCache(slots.look);
  const during = held();
  await loop.cacheRun;
  assert.deepEqual([during, held()], [2, 1]);
  slots.spare();
});

test("#1927 filling the last place does not displace the refresh itself", async () => {
  const { loop, slots, cache } = await scheduled();
  loop.refreshCache(slots.look);
  loop.refreshCache(slots.look);
  await loop.cacheRun;
  assert.equal(existsSync(join(cache.dir, "current")), true);
});

test("#1927 only a blocked local start displaces a spare refresh and the yielded head stays tried", async () => {
  const { loop, slots } = await scheduled(2);
  loop.refreshCache(slots.look);
  const { signal } = loop.cacheStop;
  loop.refreshCache(slots.look, 1);
  assert.equal(signal.aborted, false);
  loop.refreshCache(slots.look, 2);
  await loop.cacheRun;
  loop.settingsRead = {};
  await loop.planCache();
  loop.refreshCache(slots.look);
  const retried = !!loop.cacheSlot;
  await loop.cacheRun;
  assert.deepEqual([signal.aborted, retried], [true, false]);
});

test("#1927 two cold clones earn one ordinary place ahead of queued work", async () => {
  const { loop, slots, fresh, held } = await scheduled();
  await fresh();
  assert.equal(slots.take(1), 1);
  slots.spare();
  await fresh();
  const got = slots.take(1);
  loop.refreshCache(slots.look, 1);
  assert.deepEqual([got, held(), loop.cacheStop?.signal.aborted], [0, 1, false]);
  await loop.cacheRun;
  assert.equal(held(), 0);
});

test("#1927 clones from a previous copy cannot earn another turn", async () => {
  const { loop, slots, fresh, advance } = await scheduled();
  await fresh();
  await fresh();
  loop.refreshCache(slots.look);
  await loop.cacheRun;
  advance();
  loop.settingsRead = {};
  await loop.planCache();
  const before = slots.take(1);
  slots.spare();
  await fresh();
  await fresh();
  const after = slots.take(1);
  await loop.cacheRun;
  assert.deepEqual([before, after], [1, 0]);
});

test("#1927 an ordinary start takes a spare place beside a running earned refresh", async () => {
  const { loop, slots, fresh, held } = await scheduled(2);
  await fresh();
  await fresh();
  const during = slots.take(1);
  const together = held();
  await loop.cacheRun;
  assert.deepEqual([during, together], [1, 2]);
  slots.spare();
});

test("#1927 an earned refresh leaves the next place to a local P0", async () => {
  const { slots, fresh } = await scheduled();
  await fresh();
  await fresh();
  assert.equal(slots.take(1, { urgent: [{ issue: 2 }] }), 1);
  slots.spare();
});

test("#1927 a P0 takes its place before an earned refresh and ordinary work of the same kind", async () => {
  const { loop, slots, fresh } = await scheduled(2);
  await fresh();
  await fresh();
  const first = { kind: "work", issue: 1, priority: 0 };
  const starts = slots.reserve([first, { kind: "work", issue: 2, priority: 1 }]);
  const stages = slotHolders(loop.machinePlaces().dir).map((s) => s.stage);
  slots.spare();
  await loop.cacheRun;
  assert.deepEqual([starts, stages], [[first], ["work", "refresh"]]);
});

test("#1927 an earned refresh yields only for a peer P0 without a free machine place", async () => {
  const { loop, slots, fresh } = await scheduled();
  await fresh();
  await fresh();
  loop.refreshCache(slots.look);
  const { signal } = loop.cacheStop;
  const peer = (places, issue) => {
    const waiting = [{ now: true, issue }];
    const room = (free) => ({ budget: 2, held: 2 - free, room: 0, places: free, waiting });
    loop.refreshCache(() => ({ ...room(places), withoutCache: () => room(places + 1) }));
  };
  peer(0, null);
  peer(1, 7);
  assert.equal(signal.aborted, false);
  peer(0, 7);
  await loop.cacheRun;
  assert.equal(signal.aborted, true);
});

test("#1927 a refresh records its concurrent commands together, excluding the loop's other children", () => {
  const home = dir();
  const proc = fakeProc(dir());
  const loop = local({ machine: { home, proc } });
  const slot = takeSlot({ dir: slotsDir(home), budget: 1 });
  const rec = { ...slot, stage: "refresh", pids: [] };
  writeFileSync(join(proc, "stat"), "cpu 0 0 0 0 0 0 0 0\n");
  loop.cacheSlot = rec;
  loop.trackUse(rec);
  rec.pids.push(10, 11);
  for (const pid of [10, 11, 12]) {
    mkdirSync(join(proc, String(pid)));
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (a) S 1 0 0 0 0 0 0 0 0 0 1 0 0 0 20 0\n`);
    writeFileSync(join(proc, String(pid), "status"), "RssAnon: 1 kB\n");
  }
  writeFileSync(join(proc, "stat"), "cpu 3 0 0 7 0 0 0 0\n");
  loop.measureStages();
  loop.cacheSlot = null;
  loop.endUse(rec);
  const [held] = slotHolders(slotsDir(home));
  assert.deepEqual([held.use?.bytes, stageUse(home, 1)?.byStage?.get(`${repo}:refresh`)?.bytes.mean], [2048, 2048]);
});

// A measured machine with room for light stages or one heavy start.
function measured(t, { refresh = 1, review = 1 } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const home = dir();
  const proc = fakeProc(dir(), { availGb: 7 });
  mkdirSync(dirname(machineFile(home)), { recursive: true });
  writeFileSync(machineFile(home), JSON.stringify({ stages: 2 }));
  const sample = (owner, stage, gb) => {
    for (let i = 0; i < 2; i++) addUse(home, { repo: owner, stage, ...tally(null, { threads: 0.1, bytes: gb * 2 ** 30 }) });
  };
  sample(repo, "refresh", refresh);
  sample(repo, "work", 1);
  sample(repo, "review", review);
  const loop = local({ machine: { home, proc } });
  const slots = loop.takeSlots(loop.machineBox(0, null), new Map());
  const read = (busy, idle) => writeFileSync(join(proc, "stat"), `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0\n`);
  read(0, 0);
  slots.look();
  t.mock.timers.tick(CPU_WINDOW_MS);
  read(0, 1);
  const machine = slotsDir(home);
  return { loop, slots, sample, machine };
}

function earned(t) {
  const { loop, slots, machine, sample } = measured(t, { refresh: 4 });
  sample("o/b", "work", 1);
  sample("o/b", "review", 1);
  const cache = loop.results();
  loop.cacheRead = loop.settingsRead;
  loop.cachePending = { cache, sha: "a" };
  loop.cacheUses = { key: cache.key, id: false, count: 2 };
  const peer = local({ machine: loop.machine, repoFull: "o/b" });
  const other = peer.takeSlots(peer.machineBox(0), new Map());
  return { loop, slots, machine, other };
}

test("#1927 an earned refresh too large for the empty machine holds no start here or elsewhere", (t) => {
  const { loop, slots, other } = earned(t);
  const lines = logged(t);
  const here = slots.take(1);
  slots.spare();
  loop.sayReady([], slots);
  assert.deepEqual([here, other.take(1), lines.length], [1, 1, 1]);
});

test("#1927 an earned refresh that fits after stages end keeps its turn until a refresh takes a slot", (t) => {
  const { loop, slots, machine, other } = earned(t);
  const work = takeSlot({ dir: machine, budget: 2, holder: { repo, stage: "work", use: { bytes: 2 ** 31 } } });
  loop.sayReady([], slots);
  assert.deepEqual([slots.take(1), other.take(1)], [0, 0]);
  work.release();
  fakeProc(loop.machine.proc, { availGb: 9 });
  assert.equal(other.take(1), 0);
  // Another writer wins the slot before the waiting loop can renew its notice.
  takeSlot({ dir: machine, budget: 2, holder: { repo, stage: "refresh" } });
  assert.equal(other.take(1), 1);
});

function refreshing(t, prices) {
  const { loop, slots, sample, machine } = measured(t, prices);
  loop.cacheRun = Promise.resolve();
  loop.cacheStop = new AbortController();
  loop.cacheSlot = takeSlot({ dir: machine, budget: 2, holder: { repo, stage: "refresh" } });
  loop.cacheSlot.assign({ since: new Date(Date.now() - CPU_WINDOW_MS).toISOString() });
  return { loop, slots, sample, machine };
}

test("#1927 a running refresh leaves the memory a peer P0 review needs even with a slot free", (t) => {
  const { loop, slots, sample, machine } = refreshing(t);
  sample("o/b", "review", 3);
  noteUrgent({ dir: machine, repo: "o/b", stages: ["review"], issues: [5], until: Date.now() + CPU_WINDOW_MS });
  loop.refreshCache(slots.look);
  assert.equal(loop.cacheStop.signal.aborted, true);
});

test("#1927 an earned refresh keeps its place when a local ordinary review needs its memory", (t) => {
  const { loop, slots } = refreshing(t, { review: 3 });
  loop.cacheOrdinary = true;
  slots.reserve([{ kind: "review", issue: 1, priority: 1 }]);
  assert.equal(loop.cacheStop.signal.aborted, false);
});

test("#1927 a local P0 can reclaim a refresh's memory before its first sample", (t) => {
  const { loop, slots, machine } = refreshing(t);
  const { proc } = loop.machine;
  fakeProc(proc, { availGb: 5 });
  loop.cacheOrdinary = true;
  loop.cacheSlot.pids = [10];
  mkdirSync(join(proc, "10"));
  writeFileSync(join(proc, "10/stat"), "10 (a) S 1 0 0 0 0 0 0 0 0 0 1 0 0 0 20 0\n");
  writeFileSync(join(proc, "10/status"), "RssAnon: 1048576 kB\n");
  takeSlot({ dir: machine, budget: 2, holder: { repo, stage: "work" } });
  slots.reserve([{ kind: "work", issue: 1, priority: 0 }]);
  assert.equal(loop.cacheStop.signal.aborted, true);
});

test("#1927 a spare refresh yields to an ordinary start waiting in another loop", (t) => {
  const { loop, slots, sample, machine } = refreshing(t);
  sample("o/b", "review", 3);
  noteUrgent({ dir: machine, repo: "o/b", stages: ["review"], issues: [], ready: 1, until: Date.now() + CPU_WINDOW_MS });
  loop.refreshCache(slots.look);
  assert.equal(loop.cacheStop.signal.aborted, true);
});
