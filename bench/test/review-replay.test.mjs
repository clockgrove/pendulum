// bench/review-replay.mjs refuses a --plugin from before the reviewer's answer schema, rather than score its every
// record as no review. Runs the real script on an invented plugin tree; nothing is reviewed.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("a --plugin whose harness predates the answer schema is refused before any review", () => {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-bench-replay-"));
  const lib = join(dir, "plugin", "scripts", "lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "checkout.mjs"), "export const installPlugin = null;\n");
  writeFileSync(join(lib, "harness.mjs"), "export const runHarness = null;\nexport const scrubbedEnv = null;\n");
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "review-replay.mjs"), "--set", dir, "--repo", dir, "--plugin", join(dir, "plugin")], { encoding: "utf8" });
  // The set has no records/: past the plugin check the script would throw reading it (exit 1), so 64 is the refusal.
  assert.equal(r.status, 64, r.stderr);
});
