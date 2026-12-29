import "./temp.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stageRegeneration } from "../scripts/lib/checkout.mjs";
import { openRegenerated, stageRegenerated } from "../scripts/lib/regenerated.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

// #1222: the default branch declares golden.txt generated (gen.sh writes it from src.txt); the branch changes both, so
// every stage is due a regeneration check. The command appends a line to runs.log (ignored, so no part of the tree) on
// each run. Each stage opens its own check, as each stage process does; they share the machine's record.
async function branch({ golden = "v2\n" } = {}) {
  const r = repos();
  r.put(r.work, ".gitattributes", "golden.txt pendulum-generated\n");
  r.put(r.work, ".gitignore", "runs.log\n");
  r.put(r.work, "gen.sh", "cat src.txt > golden.txt\n");
  r.put(r.work, "src.txt", "v1\n");
  r.put(r.work, "golden.txt", "v1\n");
  r.run(r.work, "commit", "-q", "-m", "declare golden.txt");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  const regenerate = "echo run >> runs.log && sh gen.sh";
  const box = await open(r, { regenerate });
  r.put(r.work, "src.txt", "v2\n");
  r.put(r.work, "golden.txt", golden);
  r.run(r.work, "commit", "-q", "-m", "work");
  const record = (setup) => openRegenerated(join(r.root, "regenerated"), "o/r", { setup });
  const runs = () => (existsSync(join(r.work, "runs.log")) ? readFileSync(join(r.work, "runs.log"), "utf8").split("\n").filter(Boolean).length : 0);
  const check = (command = regenerate, setup = { command: "npm ci" }) => stageRegeneration({ command, outbox: box, record: record(setup) }).check(r.work, { env: { ...process.env, ...quiet }, echo: false });
  const stage = async (command, setup) => {
    const g = await check(command, setup);
    assert.notEqual(g?.green, false, g?.failed?.output);
    return runs();
  };
  return { r, check, runs, stage };
}

test("#1222: a later stage on a tree with a recorded green runs no regeneration, whatever commit carries the tree", async () => {
  const { r, stage } = await branch();
  assert.equal(await stage(), 1);
  assert.equal(await stage(), 1);
  r.run(r.work, "commit", "-q", "--amend", "-m", "the same tree in another commit");
  assert.equal(await stage(), 1);
});

test("#1222: a head with another tree runs the regeneration command", async () => {
  const { r, stage } = await branch();
  assert.equal(await stage(), 1);
  r.put(r.work, "src.txt", "v3\n");
  r.put(r.work, "golden.txt", "v3\n");
  r.run(r.work, "commit", "-q", "-am", "more work");
  assert.equal(await stage(), 2);
});

test("#1222: a changed regeneration command runs on a tree another command's green was recorded on", async () => {
  const { stage } = await branch();
  assert.equal(await stage(), 1);
  assert.equal(await stage("echo changed >> runs.log && sh gen.sh"), 2);
});

test("#1222: two stages with their own usage folders and harnesses share one record through the stage's setup", () => {
  const dir = join(repos().root, "shared");
  const env = (usage, harness) => ({ PENDULUM_LOCAL_REGENERATED: dir, PENDULUM_LOCAL_SANDBOX: JSON.stringify({ toolchain: harness === "codex" ? null : { tools: { uv: `${usage}/toolbin/uv` } } }) });
  const key = { tree: "a".repeat(40), command: "sh gen.sh", paths: ["golden.txt"] };
  stageRegenerated({ env: env("/u/usage-work-1", "claude"), repo: "o/r", inputs: { setup: "npm ci" } }).keep(key);
  assert.equal(stageRegenerated({ env: env("/u/usage-review-2", "codex"), repo: "o/r", inputs: { setup: "npm ci" } }).has(key), true);
});

test("#1222: a changed setup runs the regeneration command on a tree another setup's green was recorded on", async () => {
  const { stage } = await branch();
  assert.equal(await stage(undefined, { command: "npm ci" }), 1);
  assert.equal(await stage(undefined, { command: "npm ci && make tools" }), 2);
});

test("#1222: a green on a checkout whose index hides a changed file is not recorded, so the next stage runs the command", async () => {
  // The head commits golden.txt stale (old, for src.txt v2); the index marks src.txt skip-worktree and the file on disk
  // holds old, so the command writes the committed golden.txt and the check comes out green on a tree the head is not.
  const { r, check, runs } = await branch({ golden: "old\n" });
  r.run(r.work, "update-index", "--skip-worktree", "src.txt");
  writeFileSync(join(r.work, "src.txt"), "old\n");
  assert.equal((await check())?.green, true);
  r.run(r.work, "update-index", "--no-skip-worktree", "src.txt");
  r.run(r.work, "checkout", "--", "src.txt");
  assert.equal((await check())?.green, false);
  assert.equal(runs(), 2);
});
