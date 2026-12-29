// #257: a local work stage paused on its harness's usage limit continues where it stopped, on its kept checkout and in
// its own session, only while the branch on GitHub, the newest restart record, the run of stages and the Objective's
// text are as the pause recorded them; one decider (the worker's enterStage), which cleans when it starts fresh.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CONTINUE_GUARDS, checkoutHolds, continueDecision, continuePrompt, enterStage, furtherOf, inheritSourceAttempt, keptPassStart, interruptedSource, keptPrompt, lastStage, loginOf, pauseRecord, recordSourceAttempt, restoreWorkSource } from "../scripts/lib/continue.mjs";
import { UsageLimitReached, runHarness } from "../scripts/lib/harness.mjs";
import { causelessBlock, unfinishedBlock } from "../scripts/lib/logic.mjs";
import { claudeProject, gitPinFile, pinGitDir, prepareClone } from "../scripts/lib/local.mjs";
import { exec } from "../scripts/lib/proc.mjs";
import { restoreTranscript, saveTranscript, usageLimitExit, writeUsage } from "../scripts/lib/session.mjs";
import { Local } from "../scripts/local.mjs";
import { open, repos } from "./fixtures/outbox.mjs";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const STAMP = (n) => `2026-11-14T0${n}-00-00-000Z`;
const RESET = "2026-11-14T23:00:00.000Z";

/** A clone on pendulum/7 as a paused work pass left it: a pushed head, a commit on it, a change, untracked and ignored files. */
function pausedClone(root) {
  const clone = join(root, "repo");
  const git = (...a) => execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", env: GIT_ENV });
  execFileSync("git", ["init", "-q", "-b", "main", clone], { env: GIT_ENV });
  writeFileSync(join(clone, ".gitignore"), "node_modules/\n*.gen\n");
  writeFileSync(join(clone, "app.txt"), "v1\n");
  // Tracked although .gitignore matches it (added with -f): a snapshot built with `git add -A` lost this one.
  writeFileSync(join(clone, "schema.gen"), "tracked\n");
  git("add", ".");
  git("add", "-f", "schema.gen");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "pendulum/7");
  const pushed = git("rev-parse", "HEAD").trim();
  writeFileSync(join(clone, "app.txt"), "v2\n");
  git("commit", "-q", "-am", "unpushed work");
  writeFileSync(join(clone, "app.txt"), "v3 half-done\n");
  writeFileSync(join(clone, "schema.gen"), "tracked, changed\n");
  writeFileSync(join(clone, "notes.txt"), "untracked work\n");
  mkdirSync(join(clone, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(clone, "node_modules", "dep", "index.js"), "x\n");
  return { clone, git, pushed };
}

/** outbox.mjs putOn's own command: the checkout forced onto the branch at `ref`. */
const putOn = (clone, ref) => execFileSync("sh", ["-c", 'git -C "$1" rebase --quit >/dev/null 2>&1; exec git -C "$1" checkout -q -f -B "$2" "$3"', "sh", clone, "pendulum/7", ref], { env: GIT_ENV });

/** The four guards as they stand, and the harness and login, as worker.mjs reads them now. */
const guardsNow = (over = {}) => ({ branch: "a".repeat(40), restart: "2026-11-14T01:00:00.000Z", running: "2026-11-14T01:05:00Z", text: "f".repeat(64), harness: "claude", login: loginOf("claude"), ...over });

/** A paused work stage's directory, its result.json written by the real usageLimitExit and writeUsage. */
async function pausedStage(ws, n, { pause, session = null, local = true } = {}) {
  const dir = join(ws, `usage-work-${STAMP(n)}`);
  mkdirSync(dir, { recursive: true });
  const e = new UsageLimitReached({ harness: "claude", status: 429, type: "rate_limit", code: "usage_limit_reached", message: "m", resetAt: Date.parse(RESET) }, { since: Date.parse(RESET) - 3600_000, label: "work-1" });
  await usageLimitExit(e, { local, records: [], pause, block: async () => {}, finish: async (exit, reason, outage, usageLimit) => writeUsage(dir, { harness: "claude", model: null, records: [], passes: 0, exit, reason, credentialBasis: "login", usageLimit, session }) });
  return dir;
}

test("the pause's record goes through the real usageLimitExit into result.json, locally only, and the next stage reads it", async () => {
  const ws = mkdtempSync(join(tmpdir(), "cont-rec-"));
  const now = guardsNow();
  const pause = pauseRecord({ ...now });
  assert.deepEqual(Object.keys(CONTINUE_GUARDS), ["branch", "restart", "running", "text", "stack"]);
  assert.deepEqual(pause, { stage: "work", branch: now.branch, restart: now.restart, running: now.running, text: now.text, harness: "claude", login: now.login });
  assert.match(pause.login, /^[0-9a-f]{16}$/, "a hash of the login folder, never its path");
  await pausedStage(ws, 1, { pause });
  const last = lastStage(ws, join(ws, `usage-work-${STAMP(2)}`));
  assert.equal(last.name, `usage-work-${STAMP(1)}`);
  assert.deepEqual(last.result.usageLimit.continue, pause);
  assert.equal(continueDecision({ last, now }).continue, true);
  // Off the local route nothing resumes a stage: no record, and the stage Blocks.
  const off = mkdtempSync(join(tmpdir(), "cont-off-"));
  const dir = join(off, `usage-work-${STAMP(1)}`);
  mkdirSync(dir);
  const e = new UsageLimitReached({ harness: "claude", status: 429, type: "rate_limit", code: "usage_limit_reached", resetAt: Date.parse(RESET) }, { since: 0, label: "work-1" });
  let ended;
  await usageLimitExit(e, { local: false, records: [], pause, block: async () => {}, finish: async (...a) => (ended = a) });
  assert.equal(ended[0], "blocked");
  assert.equal(ended[3].continue, undefined);
});

test("a work stage's start leaves the clone as it is for the worker to decide; a review stage's start still cleans it", async () => {
  const dev = mkdtempSync(join(tmpdir(), "cont-st-"));
  const local = Object.assign(Object.create(Local.prototype), { dev, harness: "claude", stopping: false, firstSetup: new Map(), children: new Set() });
  const clone = join(local.ws(7), "repo");
  mkdirSync(clone, { recursive: true });
  execFileSync("git", ["init", "-q", clone], { env: GIT_ENV });
  pinGitDir(clone, gitPinFile(local.ws(7)));
  local.harnessFor = async () => ({ ok: true, harness: "claude" });
  // srt here runs the clone's git as it is.
  const bin = join(dev, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "srt"), '#!/bin/sh\nshift 3\nexec "$@"\n');
  chmodSync(join(bin, "srt"), 0o755);
  const caches = [join(dev, "pnpm"), join(dev, "bun")];
  for (const d of caches) mkdirSync(d);
  local.stageEnv = (issue, usageDir, c, stageTmp) => ({ PATH: `${bin}:${process.env.PATH}`, GITHUB_API_URL: "http://127.0.0.1:9", PENDULUM_LOCAL_SRT_GIT: join(dev, "none.json"), TMPDIR: stageTmp, pnpm_config_store_dir: caches[0], BUN_INSTALL_CACHE_DIR: caches[1] });
  // The stage's process is stopped as it starts: what matters is what its start did to the clone.
  local.children = {
    add(child) {
      child.kill("SIGKILL");
      throw new Error("stopped at its start");
    },
  };
  writeFileSync(join(clone, "notes.txt"), "the paused pass's untracked work\n");
  await assert.rejects(local.stage(7, "work", "worker.mjs", []), /stopped at its start/);
  assert.ok(existsSync(join(clone, "notes.txt")), "the work stage's own decision cleans or keeps it (lib/continue.mjs enterStage)");
  await assert.rejects(local.stage(7, "review", "review.mjs", []), /stopped at its start/);
  assert.equal(existsSync(join(clone, "notes.txt")), false, "a review stage never continues: its start cleans as before");
});

test("all four guards unchanged: the stage continues on the kept tree, nothing cleaned, and Claude's session resumes under another config folder, its spend counted once", async () => {
  const root = mkdtempSync(join(tmpdir(), "cont-go-"));
  const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PENDULUM_LOCAL: process.env.PENDULUM_LOCAL, PATH: process.env.PATH };
  try {
    const { clone, git, pushed } = pausedClone(root);
    const ws = root;
    const id = "00000000-0000-0000-0000-000000000257";
    // The paused session, on account A, with Claude Code's running total at the pause.
    process.env.PENDULUM_LOCAL = "1";
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude-a");
    const project = join(root, "claude-a", "projects", claudeProject(clone));
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, `${id}.jsonl`), `${JSON.stringify({ type: "user", message: { content: "the task" } })}\n${JSON.stringify({ type: "cost-state", sessionId: id, totalCostUSD: 1, modelUsage: {} })}\n`);
    const pausedDir = join(ws, `usage-work-${STAMP(1)}`);
    mkdirSync(pausedDir);
    const session = saveTranscript({ harness: "claude", sessionId: id, usageDir: pausedDir, checkout: clone });
    const now = guardsNow({ branch: pushed });
    await pausedStage(ws, 1, { pause: pauseRecord({ ...now }), session });
    // The next work stage runs on account B: another config folder, which holds no copy of the session.
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude-b");
    const own = join(ws, `usage-work-${STAMP(2)}`);
    mkdirSync(own);
    let cleaned = 0;
    const entry = await enterStage({
      ws,
      own,
      now: async () => ({ ...now, login: loginOf("claude") }),
      holds: (pause) => checkoutHolds((args) => exec("git", ["-C", clone, ...args], { env: GIT_ENV }), "pendulum/7", pause),
      putOn: async () => assert.fail("the kept tree is not put on the branch"),
      clean: async () => (cleaned += 1),
      restore: (from) => restoreTranscript({ checkout: clone, workDir: ws, harness: "claude", only: from }),
    });
    assert.equal(entry.continue, true);
    assert.equal(entry.from, `usage-work-${STAMP(1)}`);
    assert.equal(entry.carry, "", "Claude carries its session to another config folder");
    assert.deepEqual(entry.session, { id, from: `usage-work-${STAMP(1)}`, reason: "" });
    assert.ok(existsSync(join(root, "claude-b", "projects", claudeProject(clone), `${id}.jsonl`)), "the session put back where account B's Claude Code looks");
    assert.equal(cleaned, 0, "nothing of the paused pass is cleaned");
    // The tree stays in place: the unpushed commit, the uncommitted changes (a tracked-but-ignored file's too), untracked and ignored files.
    assert.equal(git("log", "-1", "--format=%s").trim(), "unpushed work");
    assert.equal(readFileSync(join(clone, "app.txt"), "utf8"), "v3 half-done\n");
    assert.equal(readFileSync(join(clone, "schema.gen"), "utf8"), "tracked, changed\n");
    assert.ok(existsSync(join(clone, "notes.txt")) && existsSync(join(clone, "node_modules", "dep", "index.js")));
    // The resumed pass, real runHarness on a fake Claude Code: --resume with the continue prompt, its own share counted.
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(join(root, "call.json"))}, JSON.stringify({ args, prompt: fs.readFileSync(0, "utf8") }));
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: args[args.indexOf("--resume") + 1], claude_code_version: "2.1.325" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 3, session_id: args[args.indexOf("--resume") + 1], total_cost_usd: 1.25, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {} }));
`, { mode: 0o755 });
    delete process.env.PENDULUM_LOCAL;
    process.env.PATH = `${bin}:${saved.PATH}`;
    const dirs = { in: join(root, "h", "in"), out: join(root, "h", "out") };
    const rec = await runHarness({ harness: "claude", model: "claude-fable-5-2", prompt: continuePrompt(dirs), freshPrompt: keptPrompt("the task card"), resume: entry.session.id, maxUsd: 0, cwd: clone, env: { HOME: process.env.HOME, PATH: process.env.PATH }, timeoutMs: 60_000, label: "work-1" });
    const call = JSON.parse(readFileSync(join(root, "call.json"), "utf8"));
    assert.equal(call.args[call.args.indexOf("--resume") + 1], id);
    assert.ok(call.prompt.includes(`PENDULUM_IN is now ${dirs.in}`) && call.prompt.includes(`PENDULUM_OUT is now ${dirs.out}`), "the new hand-off folders restated");
    assert.match(call.prompt, /plan\.md.*exit\.json/s, "it ends with a current plan and exit record of its own");
    assert.match(call.prompt, /Read \$PENDULUM_IN\/decisions\.md again: it holds every maintainer decision, those made since you stopped included/);
    assert.ok(Math.abs(rec.usd - 0.25) < 1e-9, `the resumed pass counts its own share, not the session's total: ${rec.usd}`);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("an interrupted local qualification restarts on precisely its clean source commit, with no passing result", async () => {
  const r = repos();
  r.put(r.work, ".gitattributes", "golden.json pendulum-generated\n");
  r.run(r.work, "commit", "-qm", "mark generated output");
  r.run(r.work, "push", "-q", "origin", "HEAD:main", "HEAD:pendulum/1");
  const box = await open(r, { regenerate: "sh gen.sh" });
  const stage = join(r.root, `usage-work-${STAMP(1)}`);
  const own = join(r.root, `usage-work-${STAMP(2)}`);
  mkdirSync(stage);
  writeFileSync(join(stage, "stage.log"), "interrupted before the command reported an exit");
  const guards = { ...guardsNow({ branch: box.expected() }), base: box.base };
  recordSourceAttempt(r.root, stage, guards);
  r.put(r.work, "app.txt", "committed feature\n");
  r.run(r.work, "commit", "-qm", "candidate source");
  const head = r.run(r.work, "rev-parse", "HEAD");
  const tree = r.run(r.work, "rev-parse", "HEAD^{tree}");
  writeFileSync(join(r.work, "golden.json"), "incomplete generator output");
  const { name, result } = lastStage(r.root, own);
  assert.equal(result, null);
  assert.equal(await interruptedSource(r.root, { name, result }, async () => ({ ...guards, branch: head }), box.keepInterruptedSource), null);
  assert.equal(await interruptedSource(r.root, { name, result }, async () => ({ ...guards, text: "edited" }), box.keepInterruptedSource), null);
  writeFileSync(join(r.work, "incomplete.txt"), "unfinished source");
  assert.equal(await interruptedSource(r.root, { name, result }, async () => guards, box.keepInterruptedSource), null);
  unlinkSync(join(r.work, "incomplete.txt"));
  const restart = async (directory) => {
    mkdirSync(directory);
    inheritSourceAttempt(r.root, directory);
    writeFileSync(join(directory, "stage.log"), "new stage started");
    return enterStage({
      ws: r.root, own: directory,
      recover: (last) => interruptedSource(r.root, last, async () => guards, box.keepInterruptedSource),
      putOn: async () => assert.equal((await box.putOn("origin/pendulum/1")).code, 0),
      clean: () => prepareClone(r.work, [], (inner) => exec(inner[0], inner.slice(1), { env: GIT_ENV }), { fresh: true, strict: true }),
    });
  };
  const first = await restart(own);
  assert.deepEqual(first.source, { head, tree });
  assert.equal(first.continue, false);
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), guards.branch);
  assert.equal(await restoreWorkSource(first.source, true, () => assert.fail("native rebase owns this checkout")), null);
  // A second abrupt stop, after the reset but before work began. Its fresh checkout no longer has the source at HEAD.
  const again = await restart(join(r.root, `usage-work-${STAMP(3)}`));
  assert.deepEqual(again.source, { head, tree });
  const moved = await restoreWorkSource(again.source, false, async (sha) => assert.equal((await box.putOnFromMirror("qualification-source", sha)).code, 0));
  assert.deepEqual(moved, { head, tree });
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), head);
  assert.equal(r.run(r.work, "status", "--porcelain"), "");
  assert.equal(r.run(r.origin, "rev-parse", "refs/heads/pendulum/1"), guards.branch);
  const bundle = join(r.root, ".private", "qualification-source", name + ".bundle");
  assert.equal(r.run(r.work, "bundle", "list-heads", bundle), head + " refs/heads/incoming");
  assert.equal(existsSync(join(stage, "result.json")), false);
  r.put(r.work, "golden.json", "committed partial output\n");
  r.run(r.work, "commit", "-qm", "mixed source and output");
  assert.equal(await box.keepInterruptedSource(guards.branch, join(r.root, "mixed.bundle")), null);
});

test("any guard changed since the pause: the stage starts fresh, says which, and cleans the abandoned pass's untracked files; ignored files stay", async () => {
  const run = (inner) => exec(inner[0], inner.slice(1), { env: GIT_ENV });
  for (const [key, value] of [["branch", "b".repeat(40)], ["branch", ""], ["restart", "2026-11-14T02:00:00.000Z"], ["running", "2026-11-14T02:05:00Z"], ["text", "e".repeat(64)]]) {
    const root = mkdtempSync(join(tmpdir(), "cont-fresh-"));
    const { clone, pushed } = pausedClone(root);
    const now = guardsNow({ branch: pushed });
    await pausedStage(root, 1, { pause: pauseRecord({ ...now }) });
    let restored = 0;
    const entry = await enterStage({
      ws: root,
      own: join(root, `usage-work-${STAMP(2)}`),
      now: async () => ({ ...now, [key]: value }),
      holds: async () => "",
      putOn: async () => putOn(clone, pushed),
      clean: () => prepareClone(clone, [], run, { fresh: true }),
      restore: async () => (restored += 1),
    });
    assert.equal(entry.continue, false, key);
    assert.deepEqual(entry.changed, [key]);
    assert.equal(entry.reason, `${CONTINUE_GUARDS[key]} changed since the pause`);
    assert.equal(restored, 0, "no session restored");
    assert.equal(existsSync(join(clone, "notes.txt")), false, "the abandoned pass's untracked file is cleaned");
    assert.ok(existsSync(join(clone, "node_modules", "dep", "index.js")), "ignored files (the dependencies) stay");
    assert.ok(existsSync(join(clone, "schema.gen")), "a tracked file is the checkout's to reset (outbox.mjs putOn), never removed here");
  }
  // Two at once: both named.
  const last = { name: "usage-work-x", result: { exit: "paused", usageLimit: { continue: pauseRecord(guardsNow()) } } };
  const d = continueDecision({ last, now: guardsNow({ restart: null, text: "0".repeat(64) }) });
  assert.deepEqual(d.changed, ["restart", "text"]);
  assert.equal(d.reason, "the newest restart record and the Objective's text changed since the pause");
});


test("#1078: a pause that met a further pass keeps the earlier passes' claims in the stage's own record, through a second pause too; a fresh start carries none", async () => {
  const root = mkdtempSync(join(tmpdir(), "cont-claims-"));
  const { clone, pushed } = pausedClone(root);
  const now = guardsNow({ branch: pushed });
  const enter = (n, over = {}) =>
    enterStage({
      ws: root,
      own: join(root, `usage-work-${STAMP(n)}`),
      now: async () => ({ ...now, ...over }),
      holds: (pause) => checkoutHolds((args) => exec("git", ["-C", clone, ...args], { env: GIT_ENV }), "pendulum/7", pause),
      putOn: async () => putOn(clone, pushed),
      clean: async () => {},
      restore: async () => ({ id: null, reason: "no session was saved" }),
    });
  const kept = (entry) => (entry.continue ? furtherOf(entry.pause?.further) : null);
  // The worker's own state when the limit met its third pass: two passes claimed i1 and i2 over three commits. An id no
  // plan could hold and a repeat are not carried.
  const left = { carried: ["i1", "i2", "i1", "not an id"], commits: 3, why: "i3 is not proven yet" };
  await pausedStage(root, 1, { pause: pauseRecord({ ...now, further: left }) });
  const second = await enter(2);
  assert.equal(second.continue, true);
  assert.deepEqual(kept(second), { carried: ["i1", "i2"], dropped: [], commits: 3, why: "i3 is not proven yet", passStart: null });
  // The continued stage pauses again after one more pass claimed i3: the record it writes holds all three.
  const more = { carried: [...kept(second).carried, "i3"], commits: kept(second).commits + 1, why: "i4 is left" };
  await pausedStage(root, 2, { pause: pauseRecord({ ...now, further: more }) });
  const third = await enter(3);
  assert.deepEqual(kept(third), { carried: ["i1", "i2", "i3"], dropped: [], commits: 4, why: "i4 is left", passStart: null });
  // A guard that changed starts the stage fresh from the branch on GitHub, which holds none of those passes' commits.
  await pausedStage(root, 3, { pause: pauseRecord({ ...now, further: more }) });
  const fresh = await enter(4, { text: "e".repeat(64) });
  assert.equal(fresh.continue, false);
  assert.equal(kept(fresh), null);
  // A record with nothing in it names nothing to carry, and neither does a record of another shape.
  assert.equal("further" in pauseRecord({ ...now }), false);
  assert.equal("further" in pauseRecord({ ...now, further: { carried: [], commits: 0, why: "nothing yet", passStart: null } }), false);
  for (const junk of [undefined, null, "i1", ["i1"], { carried: "i1" }, { carried: [7, {}], commits: -2 }, { commits: 1.5 }, { passStart: "--upload-pack=x" }, { passStart: "A".repeat(40) }]) assert.equal(furtherOf(junk), null);
  assert.deepEqual(furtherOf({ commits: 2, dropped: ["i9", "i9"] }), { carried: [], dropped: ["i9"], commits: 2, why: "", passStart: null });
});

test("#1078: the pass a pause stopped keeps its own commits as progress after the continue: re-naming earlier items with no new commit is no nothing-done Block", async () => {
  const root = mkdtempSync(join(tmpdir(), "cont-start-"));
  const { clone, git } = pausedClone(root);
  const run = (args) => exec("git", ["-C", clone, ...args], { env: GIT_ENV });
  // The stopped pass began at `start` and committed once before the limit; the earlier passes claimed i1.
  git("commit", "-q", "-am", "the stopped pass's half");
  const start = git("rev-parse", "HEAD~1").trim();
  const further = furtherOf({ carried: ["i1"], commits: 2, passStart: start });
  assert.deepEqual(further, { carried: ["i1"], dropped: [], commits: 2, why: "", passStart: start });
  assert.equal(await keptPassStart(run, further), start);
  // The continued pass commits nothing new and stops naming i1 again: counted from the pause's own start it made progress.
  const record = { exit: "blocked", reason: "i2 is not proven yet", questions: [], delivers: ["i1"] };
  const commits = Number(git("rev-list", "--count", `${(await keptPassStart(run, further)) || git("rev-parse", "HEAD").trim()}..HEAD`).trim());
  assert.equal(commits, 1);
  assert.equal(causelessBlock(record, { commits, carried: further.carried }), false);
  assert.equal(unfinishedBlock(record, { commits, carried: further.carried }), true);
  // A checkout that no longer builds on that head (or no record of it) counts from where it stands.
  git("checkout", "-q", "--orphan", "elsewhere");
  git("commit", "-q", "-m", "unrelated");
  assert.equal(await keptPassStart(run, further), null);
  assert.equal(await keptPassStart(run, furtherOf({ carried: ["i1"] })), null);
});
