import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { unwrapMarkdown } from "../scripts/lib/unwrap.mjs";
import { acceptanceEntries } from "../scripts/lib/logic.mjs";
import { keyedLines } from "../scripts/lib/one-repo.mjs";
import { bodyTextProblems } from "../scripts/lib/file-plan.mjs";

// A plan comment rendered each 120-column line break as a break on GitHub.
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

test("unwrap: nested lists, fences and blocks, indented code, tables, definitions, raw HTML and math keep their lines; hard breaks and CRLF hold", () => {
  const same = [
    "- a\n  - b\n    - c",
    "    const a = 1;\n    const b = 2;",
    "Intro\n\n    const a = 1;\n    const b = 2;",
    "- a\n  - sub\n\n    ```sh\n    npm test\n    ```\n- b",
    "- item\n\n      code one\n      code two",
    "a | b\n--- | ---\nc | d",
    "| a | b |\n| --- | --- |\n| c | d |\nrow one\nrow two",
    "```md\n- step\n\n    ```sh\n    npm test\n    ```\n  Then check the\n  output.\n```",
    "10. Step ten\n    > Note: keep this",
    "1. Step\n   - sub item\n     > quoted under sub",
    "- item\n    ## Heading inside",
    "- a\n  - b\n    ***",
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
    ["price is\n$$5 total\nok", "price is $$5 total ok"],
    ["$$\nnever\nclosed", "$$ never closed"],
    ["Prose line\nwith a | pipe", "Prose line with a | pipe"],
    ["Run `npm test | tee log` and\ncheck the output, then\nmove on.", "Run `npm test | tee log` and check the output, then move on."],
    ['[ref]: https://example.com\n  "Title"\nNext para one\nline two', '[ref]: https://example.com\n  "Title"\nNext para one line two'],
    ["[ref]:\n  https://example.com\nNext para one\nline two", "[ref]:\n  https://example.com\nNext para one line two"],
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

test("#1862: only the outer fence ends an example in a plan or Acceptance list", () => {
  const body = [
    "## Goal", "g", "````", "```", "````", "## Acceptance", "- A.",
    "```", "~~~", "```", "- B.", "```", "```js", "Needs-Host: a", "```",
    "    ````", "```", "- name: build", "Needs-Repository: o/r", "Needs-Handover: a", "```", "    `````",
    "- C.", "## Context", "Needs-Repository: o/s", "Needs-Handover: b", "Needs-Host: c", "~~~", "Needs-Host: d",
  ].join("\n");
  assert.deepEqual(keyedLines(body, "Needs-Repository", { loose: true }), ["o/s"]);
  assert.deepEqual(keyedLines(body, "Needs-Handover", { loose: true }), ["b"]);
  assert.deepEqual(keyedLines(body, "Needs-Host"), ["c"]);
  assert.deepEqual(acceptanceEntries(body).map((e) => e.text), ["A.", "B.", "C."]);
  assert.deepEqual(bodyTextProblems(body), []);
});
