// tools/deps/eslint.config.mjs's max-own-lines, run through ESLint on code of its own with a limit of 3 lines. Needs
// tools/deps installed (the Quality job installs it first).
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import config from "../../tools/deps/eslint.config.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const { Linter } = createRequire(join(REPO, "tools/deps/package.json"))("eslint");
const RULE = "pendulum/max-own-lines";
const FILE = "plugin/scripts/lint-fixture.mjs";

/** What the rule reports in `code`, as `[message id, line]`, with `records` the baseline's for its file. */
const hits = (code, records = {}, baseline = { [FILE]: records }, file = FILE) =>
  new Linter({ cwd: REPO })
    .verify(code, [...config, { files: ["**/*.mjs"], rules: { [RULE]: ["error", { limit: 3, baseline }] } }], { filename: join(REPO, file) })
    .filter((m) => m.ruleId === RULE)
    .map((m) => [m.messageId, m.line]);

/** A function `name` of `n` lines of its own. */
const long = (name, n) => [`export function ${name}() {`, ...Array.from({ length: n - 2 }, () => "  name();"), "}"].join("\n");

test("max-own-lines counts a function's own lines: not blank or comment-only ones, nor those of a function nested in it", () => {
  const code = ["export function outer(xs) {", "", "  // why", "  /* and", "     how */", "  return xs.map((x) => {", "    x.a();", "    x.b();", "  });", "}"].join("\n");
  // outer's own: lines 1, 6, 9 and 10; the callback's: 6 to 9.
  assert.deepEqual(hits(code), [["long", 1], ["long", 6]]);
  assert.deepEqual(hits(code, { outer: 4, "outer > map()": 4 }), []);
  assert.deepEqual(hits(long("short", 3)), []);
});

test("max-own-lines holds a recorded function to its size, wherever it stands in its file", () => {
  assert.deepEqual(hits(`${long("other", 2)}\n${long("f", 5)}`, { f: 5 }), []);
  assert.deepEqual(hits(long("f", 6), { f: 5 }), [["grew", 1]]);
  assert.deepEqual(hits(long("f", 4), { f: 5 }), [["shrank", 1]], "a record larger than its function");
  assert.deepEqual(hits(long("f", 3), { f: 5 }), [["gone", 1]], "within the limit");
  assert.deepEqual(hits(long("g", 2), { f: 5 }), [["gone", 1]]);
});

test("max-own-lines records functions that share a name by size, and names a record whose file is gone", () => {
  const both = (a, b) => `export const list = [{\n${long("run", a).replace("export function run()", "run()")}\n}, {\n${long("run", b).replace("export function run()", "run()")}\n}];`;
  assert.deepEqual(hits(both(4, 6), { run: [6, 4] }), []);
  assert.deepEqual(hits(both(6, 4), { run: [6, 4] }), []);
  assert.deepEqual(hits(both(4, 7), { run: [6, 4] }), [["grew", 7]]);
  assert.deepEqual(hits("export {};", {}, { "plugin/scripts/not-there.mjs": { f: 9 } }, "tools/deps/eslint.config.mjs"), [["goneFile", 1]]);
});
