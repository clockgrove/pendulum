import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..", "..");

// Each doc's word budget: words split on whitespace, as `wc -w` counts them.
const BUDGETS = {
  "README.md": 800,
  "docs/INSTALL.md": 5000,
  "docs/PRIVACY.md": 800,
  "docs/USAGE.md": 5500,
  "docs/REPORT.md": 4500,
  "docs/LOCAL.md": 8000,
  "docs/PLAN.md": 19000,
  "docs/ADAPTERS.md": 6000,
  "bench/README.md": 3500,
};

test("each doc stays within its word budget", () => {
  const over = Object.entries(BUDGETS).flatMap(([file, budget]) => {
    const words = readFileSync(join(ROOT, file), "utf8").split(/\s+/).filter(Boolean).length;
    return words > budget ? [`${file}: ${words} words, budget ${budget}`] : [];
  });
  assert.deepEqual(over, []);
});
