// What the reviewer's prompt carries of a PR's diff (logic.mjs promptDiff): declared generated files listed, not shown.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffPaths, promptDiff, ruleFileCandidates } from "../scripts/lib/logic.mjs";
import { exec } from "../scripts/lib/proc.mjs";
import { ruleFilesAt } from "../scripts/review.mjs";

const file = (path, added, body = "x") => [`diff --git a/${path} b/${path}`, "index 1..2 100644", `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", "-old", ...Array.from({ length: added }, () => `+${body}`), ""].join("\n");
const DIFF = [file("src/a.ts", 2), file("worlds/goldens/big.json", 50, "y".repeat(100)), file("src/b.ts", 1)].join("");

test("promptDiff: generated files listed with their line counts, the rest shown whole", () => {
  const out = promptDiff(DIFF, { generated: new Set(["worlds/goldens/big.json"]) });
  assert.deepEqual(diffPaths(out), ["src/a.ts", "src/b.ts"]);
  assert.ok(out.length < DIFF.length / 2, "the generated file's content is not in the prompt");
  assert.equal(promptDiff(DIFF), DIFF, "nothing declared: the diff as it is");
});

test("promptDiff: over the cap, the smallest files shown whole and the largest listed", () => {
  const out = promptDiff(DIFF, { cap: 900 });
  assert.ok(out.length <= 900);
  assert.deepEqual(diffPaths(out), ["src/a.ts", "src/b.ts"]);
  assert.ok(out.length < DIFF.length / 2, "the generated file's content is not in the prompt");
});

test("diffPaths: each file's new-side path", () => {
  assert.deepEqual(diffPaths(DIFF), ["src/a.ts", "worlds/goldens/big.json", "src/b.ts"]);
});

test("ruleFileCandidates: the instruction files at the root and in each directory above a changed file, never a sibling's (#1378)", () => {
  assert.deepEqual(ruleFileCandidates(["src/api/a.ts", "README.md"]), ["AGENTS.md", "CLAUDE.md", "src/AGENTS.md", "src/CLAUDE.md", "src/api/AGENTS.md", "src/api/CLAUDE.md", ".github/copilot-instructions.md", "REVIEW.md"]);
});

test("ruleFilesAt: the rule files are the default branch's, so one the PR adds is not named and one it deletes still is (#1378)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rules-"));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  for (const d of ["src", "lib"]) mkdirSync(join(dir, d));
  writeFileSync(join(dir, "src", "AGENTS.md"), "base rule\n");
  writeFileSync(join(dir, "src", "a.ts"), "1\n");
  writeFileSync(join(dir, "lib", "b.ts"), "1\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  // The PR's head deletes src/AGENTS.md and adds lib/AGENTS.md.
  rmSync(join(dir, "src", "AGENTS.md"));
  writeFileSync(join(dir, "lib", "AGENTS.md"), "head rule\n");
  git("add", "-A");
  git("commit", "-qm", "head");
  const files = await ruleFilesAt((args) => exec("git", ["-C", dir, ...args]), base, ["src/a.ts", "lib/b.ts"]);
  assert.deepEqual(files, [{ path: "src/AGENTS.md", text: "base rule\n" }]);
});
