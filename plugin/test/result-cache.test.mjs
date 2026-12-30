import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Local } from "../scripts/local.mjs";
import { readBaseRuns } from "../scripts/lib/base-runs.mjs";
import { settingLayers } from "../scripts/lib/inputs.mjs";
import { gitPinFile, pinGitDir, serveRef } from "../scripts/lib/local.mjs";
import { finishedValidation, layResults, refreshResults, resultCache } from "../scripts/lib/result-cache.mjs";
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

test("#1927 an unset cache never asks for a refresh", () => {
  let looks = 0;
  local({ wf: { PENDULUM_LOCAL_VALIDATION: "check" } }).refreshCache(() => (looks++, { room: 0 }));
  assert.equal(looks, 0);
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
function fixture() {
  const { root, work: dev, run, put: add } = repos();
  mkdirSync(join(dev, ".pendulum"));
  const cache = resultCache(repo, path, [], root);
  const ref = serveRef("main");
  const head = (clone) => run(clone, "rev-parse", "HEAD");
  const advance = () => {
    add(dev, "app.txt", "next");
    run(dev, "commit", "-qm", "next");
    run(dev, "update-ref", ref, "HEAD");
    run(dev, "checkout", "-q", "--detach", "HEAD^");
  };
  run(dev, "update-ref", ref, "HEAD");
  const refresh = (write = () => {}, code = 0) => refreshResults(cache, { dev, branch: "main", validate: async (_, clone) => {
    await write(clone);
    return ended(head(clone), code);
  } });
  const seed = () => refresh((clone) => put(clone, "base"));
  const kept = () => join(cache.dir, JSON.parse(readFileSync(join(cache.dir, "current"))).id);
  return { dev, cache, advance, refresh, seed, kept, sha: head(dev) };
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

test("#1927 an Objective writing its own copy cannot change what the next clone receives", async () => {
  const { cache, seed } = fixture();
  await seed();
  const first = empty();
  await layResults(cache, first);
  put(first, "stage");
  const next = empty();
  await layResults(cache, next);
  assert.equal(existsSync(entry(next)) && readFileSync(entry(next), "utf8"), "base");
});

test("#1927 the copy survives the fresh stage's clean before setup", async () => {
  const { cache, seed } = fixture();
  await seed();
  const clone = empty();
  await local({ results: () => cache }).copyResults(clone);
  execFileSync("git", ["-C", clone, "clean", "-qfd"]);
  assert.equal(existsSync(entry(clone)), true);
});

test("#1927 damage to a kept file makes the entire restore a miss", async () => {
  const { cache, kept, seed } = fixture();
  await seed();
  writeFileSync(entry(kept()), "torn");
  const clone = empty();
  await layResults(cache, clone);
  assert.equal(existsSync(join(clone, path)), false);
});

test("#1927 a half-written generation cannot displace the previous copy", async () => {
  const { cache, seed, advance, refresh } = fixture();
  await seed();
  advance();
  const reader = empty();
  await refresh(async (writing) => {
    put(writing, "new");
    await layResults(cache, reader);
  });
  assert.equal(existsSync(entry(reader)) && readFileSync(entry(reader), "utf8"), "base");
});

test("#1927 after a move the refresh starts with the previous results and replaces the set", async () => {
  const { advance, refresh, seed, kept } = fixture();
  await seed();
  advance();
  await refresh((clone) => {
    assert.equal(existsSync(entry(clone)), true);
    const previous = readFileSync(entry(clone), "utf8");
    rmSync(entry(clone));
    writeFileSync(join(clone, path, previous), "");
  });
  assert.deepEqual(readdirSync(join(kept(), path)), ["base"]);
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

test("#1927 a completed red supplies results and its base run", async () => {
  const { refresh, kept, dev, sha } = fixture();
  await refresh((clone) => put(clone, "finished"), 1);
  assert.equal(readBaseRuns(join(dev, ".pendulum", "base-runs.json"), sha).get("check")?.code, 1);
  assert.equal(readFileSync(entry(kept()), "utf8"), "finished");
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

test("#1927 another refresh has no turn while one is running", async () => {
  const { refresh } = fixture();
  let concurrent = 0;
  await refresh(() => refresh(() => concurrent++));
  assert.equal(concurrent, 0);
});

test("#1927 a place forced open for a stage is not spare capacity", () => {
  const loop = local({});
  loop.refreshCache(() => ({ room: 1, force: true, waiting: [] }));
  assert.equal(!!loop.cacheRun, false);
});

test("#1927 a waiting peer has priority over a refresh", () => {
  const loop = local({});
  loop.refreshCache(() => ({ room: 1, waiting: [{ now: true }] }));
  assert.equal(!!loop.cacheRun, false);
});

test("#1927 a tick with spare room starts validation without waiting for it", async () => {
  const { cache, dev, sha } = fixture();
  const done = Promise.withResolvers();
  const loop = local({ dev, settingsBranch: "main", results: () => cache, validateResults: () => done.promise });
  const returned = loop.refreshCache(() => ({ room: 1, waiting: [] }));
  done.resolve(ended(sha));
  await loop.cacheRun;
  assert.equal(returned === undefined, true);
  assert.equal(loop.cacheRead, loop.settingsRead);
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

test("#1927 a running refresh yields when the last spare place is gone", () => {
  const loop = local({ cacheRun: Promise.resolve(), cacheStop: new AbortController() });
  loop.refreshCache(() => ({ room: 0, waiting: [] }));
  assert.equal(loop.cacheStop.signal.aborted, true);
});

test("#1927 a setup failure waits for a new default head even after settings are fetched again", async () => {
  const { cache, dev } = fixture();
  let attempts = 0;
  const loop = local({ dev, settingsBranch: "main", results: () => cache, validateResults() {
    attempts++;
    throw new Error();
  } });
  const spare = () => ({ room: 1, waiting: [] });
  loop.refreshCache(spare);
  await loop.cacheRun;
  loop.settingsRead = {};
  loop.refreshCache(spare);
  await loop.cacheRun;
  assert.equal(attempts, 1);
});
