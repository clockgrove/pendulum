import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openRegeneration } from "../scripts/lib/checkout.mjs";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { validationLoop } from "../scripts/lib/session.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

// #1177: the repository places the regeneration check among its validation commands by listing its `regenerate`
// command there. The default branch declares golden.txt generated (gen.sh writes it from src.txt); the branch changes
// both, so every pass is due a regeneration check. Each command, and the regenerate command, appends its name to
// order.log (ignored, so no part of the trees the check compares).
async function pass(validation) {
  const r = repos();
  r.put(r.work, ".gitattributes", "golden.txt pendulum-generated\n");
  r.put(r.work, ".gitignore", "order.log\n");
  r.put(r.work, "gen.sh", "cat src.txt > golden.txt\n");
  r.put(r.work, "src.txt", "v1\n");
  r.put(r.work, "golden.txt", "v1\n");
  r.run(r.work, "commit", "-q", "-m", "declare golden.txt");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  r.put(r.work, "src.txt", "v2\n");
  r.put(r.work, "golden.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  const inputs = resolveInputs({ env: { PENDULUM_VALIDATION: validation, PENDULUM_REGENERATE: "echo regeneration >> order.log && sh gen.sh" } });
  const regeneration = openRegeneration({ command: inputs.regenerate, generated: (paths) => box.generated(paths), touched: () => box.touched(), after: inputs.regenerateAfter });
  const v = await validationLoop({ checkout: r.work, commands: inputs.validationRun, regeneration, harness: "codex", maxUsd: 0, session: {}, taskCard: "", env: { ...process.env, ...quiet }, deadlineAt: Date.now() + 60_000 });
  return { green: v.green, order: readFileSync(join(r.work, "order.log"), "utf8").split("\n").filter(Boolean) };
}

const regen = "echo regeneration >> order.log && sh gen.sh";

test("#1177: a red of a command listed before the regenerate command ends the pass without regeneration", async () => {
  assert.deepEqual(await pass(`echo cheap >> order.log && exit 1\n${regen}\nserial: echo rest >> order.log`), { green: false, order: ["cheap"] });
});

test("#1177: with the commands before it green, the regeneration check runs in its listed place and its command runs as no validation command", async () => {
  assert.deepEqual(await pass(`echo cheap >> order.log\n${regen}\nserial: echo rest >> order.log`), { green: true, order: ["cheap", "regeneration", "rest"] });
});

test("#1177: a regenerate command not listed among the validation commands is checked before all of them", async () => {
  assert.deepEqual(await pass("echo cheap >> order.log\nserial: echo rest >> order.log"), { green: true, order: ["regeneration", "cheap", "rest"] });
});
