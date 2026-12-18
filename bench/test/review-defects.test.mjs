// bench/review-defects.mjs builds the public labelled review set from its patches over the notes CLI. Real git in a
// temp folder; no model, no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replayScore } from "../lib/replay-issue.mjs";
import { buildReviewDefects } from "../review-defects.mjs";

test("every case's patch applies to the notes CLI, and a comment on a file it changes and its label names scores as its hit", () => {
  const out = mkdtempSync(join(tmpdir(), "pendulum-review-defects-"));
  const scores = buildReviewDefects(out).map((r) => {
    const changed = execFileSync("git", ["-C", join(out, "repo"), "diff", "--name-only", r.candidate.base, r.candidate.commit], { encoding: "utf8" }).trim().split("\n");
    const s = replayScore(r, { comments: changed.map((path) => ({ path, line: 1, body: "a finding" })) });
    return [r.id, s.defects, s.hits];
  });
  assert.deepEqual(scores.filter(([, defects, hits]) => hits !== defects), []);
});
