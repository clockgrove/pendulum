import "./temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

test("#980: a test file that exits before reporting fails the run, where node --test alone counts it passed", () => {
  const reporter = join(import.meta.dirname, "../../tools/test-files-reported.mjs");
  // The suite's own runner context left out, so this is a run of its own and not a file of the suite's.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const run = (...reporters) => spawnSync(process.execPath, ["--test", "--test-force-exit", ...reporters, join(import.meta.dirname, "fixtures/exits-early.mjs")], { env, encoding: "utf8" });
  const alone = run();
  assert.equal(alone.status, 0, alone.stdout + alone.stderr);
  const guarded = run("--test-reporter=spec", "--test-reporter-destination=stdout", `--test-reporter=${reporter}`, "--test-reporter-destination=stderr");
  assert.equal(guarded.status, 1, guarded.stdout + guarded.stderr);
});
