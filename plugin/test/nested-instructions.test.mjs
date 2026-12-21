import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NESTED_RULE, nestedInstructions } from "../scripts/lib/checkout.mjs";

// #1536: a Claude Code stage's rule names each nested CLAUDE.md the repository tracks as a regular file, and nothing else.
test("#1536 the nested-instructions rule lists tracked regular CLAUDE.md files below the root, by folder", () => {
  const row = (mode, path, stage = 0) => `${mode} 0123456789abcdef0123456789abcdef01234567 ${stage}\t${path}`;
  const listing = [row("100644", "CLAUDE.md"), row("100644", "packages/api/CLAUDE.md"), row("100755", "apps/web/.claude/CLAUDE.md"), row("120000", "linked/CLAUDE.md"), row("100644", "docs/CLAUDE.local.md"), row("100644", "odd`name/CLAUDE.md"), row("100644", "merge/CLAUDE.md", 2), ""].join("\0");
  const dir = mkdtempSync(join(tmpdir(), "n-"));
  const file = nestedInstructions(dir, listing);
  assert.equal(file, join(dir, NESTED_RULE));
  assert.deepEqual(readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("- ")), ["- `apps/web/`: `apps/web/.claude/CLAUDE.md`", "- `packages/api/`: `packages/api/CLAUDE.md`"]);
  // A repository with none leaves no rule, and an earlier one goes.
  assert.equal(nestedInstructions(dir, [row("100644", "CLAUDE.md"), ""].join("\0")), null);
  assert.throws(() => readFileSync(file), { code: "ENOENT" });
});
