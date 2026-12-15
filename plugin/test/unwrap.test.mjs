import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { unwrapMarkdown } from "../scripts/lib/unwrap.mjs";

// The plan comment of pendulum-demo-beach#13 rendered each 120-column line break as a break on GitHub.
test("unwrap: a paragraph's and a list item's wrapped lines join; fences, tables, headings and hard breaks keep theirs", () => {
  const plan = [
    "## Goal",
    "",
    "A CPU reference solver in `src/sim/`, over a bed the caller",
    "gives, with wetting and drying.",
    "",
    "- [x] **i1** Solver `src/sim/shallow-water.js`, one test per acceptance",
    "  entry (1–9), run by `npm test`.",
    "- [ ] **i2** Second item",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "```js",
    "const x = 1;",
    "const y = 2;",
    "```",
    "Line one  ",
    "line two",
  ].join("\n");
  const lines = unwrapMarkdown(plan).split("\n");
  assert.equal(lines[2], "A CPU reference solver in `src/sim/`, over a bed the caller gives, with wetting and drying.");
  assert.equal(lines[4], "- [x] **i1** Solver `src/sim/shallow-water.js`, one test per acceptance entry (1–9), run by `npm test`.");
  assert.equal(lines[5], "- [ ] **i2** Second item");
  assert.deepEqual(lines.slice(7, 10), ["| a | b |", "|---|---|", "| 1 | 2 |"]);
  assert.deepEqual(lines.slice(10, 14), ["```js", "const x = 1;", "const y = 2;", "```"]);
  assert.deepEqual(lines.slice(14), ["Line one  ", "line two"]);
  assert.equal(lines.length, 16);
});
