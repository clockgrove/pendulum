import "./temp.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stageRegeneration } from "../scripts/lib/checkout.mjs";
import { openRegenerated } from "../scripts/lib/regenerated.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

// #1222: the default branch declares golden.txt generated (gen.sh writes it from src.txt); the branch changes both, so
// every stage is due a regeneration check. The command appends a line to runs.log (ignored, so no part of the tree) on
// each run. Each stage opens its own check, as each stage process does; they share the machine's record.
async function branch() {
  const r = repos();
  r.put(r.work, ".gitattributes", "golden.txt pendulum-generated\n");
  r.put(r.work, ".gitignore", "runs.log\n");
  r.put(r.work, "gen.sh", "cat src.txt > golden.txt\n");
  r.put(r.work, "src.txt", "v1\n");
  r.put(r.work, "golden.txt", "v1\n");
  r.run(r.work, "commit", "-q", "-m", "declare golden.txt");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  r.put(r.work, "src.txt", "v2\n");
  r.put(r.work, "golden.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  const record = openRegenerated(join(r.root, "regenerated"), "o/r");
  const runs = () => (existsSync(join(r.work, "runs.log")) ? readFileSync(join(r.work, "runs.log"), "utf8").split("\n").filter(Boolean).length : 0);
  const stage = async (command = "echo run >> runs.log && sh gen.sh") => {
    const g = await stageRegeneration({ command, outbox: box, record }).check(r.work, { env: { ...process.env, ...quiet }, echo: false });
    assert.notEqual(g?.green, false, g?.failed?.output);
    return runs();
  };
  return { r, stage };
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
