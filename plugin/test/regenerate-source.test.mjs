import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { stageRegeneration } from "../scripts/lib/checkout.mjs";
import { commandSignature } from "../scripts/lib/session.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

// clockgrove#1433: the stage starts with main declaring golden.txt generated and its workflow's command `sh gen.sh`,
// which writes golden.txt from src.txt and wire.txt. Mid-stage, main also declares wire.txt and sets the command to
// `sh gen-wire.sh && sh gen.sh`, which writes wire.txt first. The branch changes all three, consistent with the new command.
const OLD = "sh gen.sh";
const NEW = "sh gen-wire.sh && sh gen.sh";
const workflow = (command) => (command ? `on: workflow_dispatch\nenv:\n  PENDULUM_REGENERATE: ${command}\n` : "on: workflow_dispatch\nenv:\n  PENDULUM_MODEL: x\n");

async function midStage({ next }) {
  const r = repos();
  r.put(r.work, ".gitattributes", "golden.txt pendulum-generated\n");
  r.put(r.work, ".github/workflows/pendulum.yml", workflow(OLD));
  r.put(r.work, "gen.sh", "cat src.txt wire.txt > golden.txt\n");
  r.put(r.work, "gen-wire.sh", "printf 'w-%s' \"$(cat src.txt)\" > wire.txt\n");
  r.put(r.work, "src.txt", "v1");
  r.put(r.work, "wire.txt", "w-v1");
  r.put(r.work, "golden.txt", "v1w-v1");
  r.run(r.work, "commit", "-q", "-m", "declare golden.txt");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  r.put(r.work, "src.txt", "v2");
  r.put(r.work, "wire.txt", "w-v2");
  r.put(r.work, "golden.txt", "v2w-v2");
  r.run(r.work, "commit", "-q", "-m", "work");
  // Someone else lands the declaration of wire.txt, with `next` as the workflow's command, while the stage runs.
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.other, ".gitattributes", "golden.txt pendulum-generated\nwire.txt pendulum-generated\n");
  r.put(r.other, ".github/workflows/pendulum.yml", workflow(next));
  r.run(r.other, "commit", "-q", "-m", "declare wire.txt");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const base = await box.refresh();
  // The stage keeps the command it started with, as a stage in flight keeps every setting.
  const g = await stageRegeneration({ command: OLD, outbox: box }).check(r.work, { env: { ...process.env, ...quiet }, echo: false });
  return { g, base };
}

test("clockgrove#1433: a regeneration check runs the command the default branch's workflow sets on the commit whose declarations it reads, not the stage's older one", async () => {
  const { g } = await midStage({ next: NEW });
  assert.equal(g?.green, true, g?.failed?.output);
});

test("clockgrove#1433: a red names the declared files removed and unwritten, and the commit both the declarations and the stage's command fallback came from", async () => {
  const { g, base } = await midStage({ next: null });
  assert.equal(g?.green, false);
  const { removed, unwritten, from } = g.failed.regeneration;
  assert.deepEqual({ removed, unwritten, from: { ...from, why: !!from.why } }, { removed: ["golden.txt", "wire.txt"], unwritten: ["wire.txt"], from: { branch: "main", sha: base, stage: true, why: true } });
  assert.equal(g.failed.command, OLD);
  // The Block's lead line is that reason, not the tool's own error; the progress check's class stays the output's.
  const sig = commandSignature(g.failed);
  assert.equal(sig.line, g.failed.reason);
  assert.equal(sig.id, commandSignature({ ...g.failed, reason: "" }).id);
});
