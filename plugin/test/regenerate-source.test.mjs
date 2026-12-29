import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { stageRegeneration } from "../scripts/lib/checkout.mjs";
import { workflowRegenerate } from "../scripts/lib/local.mjs";
import { commandSignature } from "../scripts/lib/session.mjs";
import { baseBranchBlock } from "../scripts/review.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

// clockgrove#1433: the stage starts with main declaring golden.txt (and gone.txt, which the branch deletes) generated
// and its workflow's command `sh gen.sh`, which writes golden.txt from src.txt and wire.txt. Mid-stage, main also
// declares wire.txt and sets the command to `sh gen-wire.sh && sh gen.sh`, which writes wire.txt first. The branch
// changes all three, consistent with the new command.
const OLD = "sh gen.sh";
const NEW = "sh gen-wire.sh && sh gen.sh";
const workflow = (command) => (command ? `on: workflow_dispatch\nenv:\n  PENDULUM_REGENERATE: ${command}\n` : "on: workflow_dispatch\nenv:\n  PENDULUM_MODEL: x\n");

async function midStage({ first = OLD, next, stage = OLD, fromWorkflow = true, landsBeforeOpen = false }) {
  const r = repos();
  r.put(r.work, ".gitattributes", "golden.txt pendulum-generated\ngone.txt pendulum-generated\n");
  r.put(r.work, ".github/workflows/pendulum.yml", workflow(first));
  r.put(r.work, "gen.sh", "cat src.txt wire.txt > golden.txt\n");
  r.put(r.work, "gen-wire.sh", "printf 'w-%s' \"$(cat src.txt)\" > wire.txt\n");
  r.put(r.work, "src.txt", "v1");
  r.put(r.work, "wire.txt", "w-v1");
  r.put(r.work, "golden.txt", "v1w-v1");
  r.put(r.work, "gone.txt", "old");
  r.run(r.work, "commit", "-q", "-m", "declare golden.txt");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  // Landed before the stage opens (`landsBeforeOpen`): its command was read before that, as a runner's dispatch or
  // serve's last settings read is.
  const land = () => {
    r.run(r.other, "pull", "-q", "origin", "main");
    r.put(r.other, ".gitattributes", "golden.txt pendulum-generated\ngone.txt pendulum-generated\nwire.txt pendulum-generated\n");
    r.put(r.other, ".github/workflows/pendulum.yml", workflow(next));
    r.run(r.other, "commit", "-q", "-m", "declare wire.txt");
    r.run(r.other, "push", "-q", "origin", "HEAD:main");
  };
  if (landsBeforeOpen) land();
  const box = await open(r, { regenerate: stage });
  r.put(r.work, "src.txt", "v2");
  r.put(r.work, "wire.txt", "w-v2");
  r.put(r.work, "golden.txt", "v2w-v2");
  r.run(r.work, "rm", "-q", "gone.txt");
  r.run(r.work, "commit", "-q", "-m", "work");
  // Otherwise someone else lands the declaration of wire.txt, with `next` as the workflow's command, while the stage runs.
  if (!landsBeforeOpen) land();
  const base = await box.refresh();
  // The stage keeps the command it started with, as a stage in flight keeps every setting.
  const regeneration = stageRegeneration({ command: stage, fromWorkflow, outbox: box });
  const g = await regeneration.check(r.work, { env: { ...process.env, ...quiet }, echo: false });
  return { g, base, box, regeneration };
}

test("clockgrove#1433: a regeneration check runs the command the default branch's workflow sets on the commit whose declarations it reads, not the stage's older one", async () => {
  const { g, regeneration } = await midStage({ next: NEW });
  assert.equal(g?.green, true, g?.failed?.output);
  // What a red of the check would name (worker.mjs): the command it ran.
  assert.equal(regeneration.ran(), NEW);
});

test("clockgrove#1433: a red names the declared files removed (not one HEAD lacks) and unwritten, and the commit both the declarations and the stage's command fallback came from", async () => {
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

test("a stage whose command came from a flag or the Action's `with:` keeps it when the workflow's env block changes mid-stage", async () => {
  const { g } = await midStage({ next: NEW, fromWorkflow: false });
  assert.equal(g.failed?.command, OLD);
  assert.equal(g.failed.regeneration.from.stage, true);
});

test("clockgrove#1433: a change that lands after the stage's command was read and before the stage opens is followed too", async () => {
  const { g } = await midStage({ next: NEW, landsBeforeOpen: true });
  assert.equal(g?.green, true, g?.failed?.output);
});

test("a workflow whose job, step or Action input can set the command gives none from its env block", () => {
  const top = "env:\n  PENDULUM_REGENERATE: sh a.sh\n";
  assert.deepEqual(workflowRegenerate(top), { command: "sh a.sh" });
  for (const jobs of ["  w:\n    env: { PENDULUM_REGENERATE: sh b.sh }\n", "  w:\n    steps:\n      - uses: clockgrove/pendulum@v1\n        with: { regenerate: sh b.sh }\n", "  w:\n    steps:\n      - run: x\n        env: { PENDULUM_REGENERATE: sh b.sh }\n"]) {
    assert.equal(workflowRegenerate(`${top}jobs:\n${jobs}`).command, null, jobs);
  }
});

test("a review of a PR moved off the repository's default branch Blocks naming both branches; one whose base GitHub names as the default does not", () => {
  const pr = (ref, def) => ({ number: 7, base: { ref, repo: def === undefined ? {} : { default_branch: def } } });
  const { cause, base, defaultBranch } = baseBranchBlock(pr("release", "main"));
  assert.deepEqual({ cause, base, defaultBranch }, { cause: "setup", base: "release", defaultBranch: "main" });
  assert.equal(baseBranchBlock(pr("main", undefined))?.defaultBranch, null, "no default branch named: Blocked");
  assert.equal(baseBranchBlock(pr("main", "main")), null);
});
