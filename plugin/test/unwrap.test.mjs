import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { unwrapMarkdown } from "../scripts/lib/unwrap.mjs";
import { acceptanceEntries } from "../scripts/lib/logic.mjs";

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

test("unwrap: nested lists and fences, indented code, tables, definitions, raw HTML and math keep their lines; hard breaks and CRLF hold", () => {
  const same = [
    "- a\n  - b\n    - c",
    "    const a = 1;\n    const b = 2;",
    "Intro\n\n    const a = 1;\n    const b = 2;",
    "- a\n  - sub\n\n    ```sh\n    npm test\n    ```\n- b",
    "- item\n\n      code one\n      code two",
    "a | b\n--- | ---\nc | d",
    "Prose line\nwith a | pipe",
    "[ref]: https://example.com\n[^1]: A note\n  more",
    "<pre>\nline one\nline two\n</pre>",
    "<script>\na()\nb()\n</script>",
    "<style>\na {}\nb {}\n</style>",
    "<TEXTAREA>\none\ntwo\n</TEXTAREA>",
    "$$\na + b\nc + d\n$$",
  ];
  for (const text of same) assert.equal(unwrapMarkdown(text), text, text);
  const joined = [
    ["x\ny  \nz", "x y  \nz"],
    ["foo  \r\nbar\r\nbaz", "foo  \nbar baz"],
    ["See [a][ref]\nfor more\n[ref]: https://example.com", "See [a][ref] for more\n[ref]: https://example.com"],
    ["</pre> after\n<pre>x</pre>\nthen\nmore", "</pre> after\n<pre>x</pre>\nthen more"],
    ["$$\na\n$$\nafter\nwrap", "$$\na\n$$\nafter wrap"],
  ];
  for (const [text, want] of joined) assert.equal(unwrapMarkdown(text), want, text);
});

// An Acceptance list item with a fence nested under a sub-item: joining the fence's lines left it unclosed downstream.
test("unwrap: a fence nested in an Acceptance list item keeps every acceptance entry", () => {
  const body = ["## Acceptance", "", "- **A1:** First entry", "  - sub", "", "    ```sh", "    npm test", "    ```", "- **A2:** Second", "  entry wrapped"].join("\n");
  const entries = acceptanceEntries(unwrapMarkdown(body));
  assert.deepEqual(entries, acceptanceEntries(body));
  assert.equal(entries.length, 2);
});
