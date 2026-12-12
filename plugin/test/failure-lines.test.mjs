import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FAILURE_LINES, failureLines, withFailureLines } from "../scripts/lib/failure-lines.mjs";
import { KEPT_OUTPUT_CHARS, keepOutput, runValidation } from "../scripts/lib/checkout.mjs";
import { decideExit } from "../scripts/lib/logic.mjs";
import { leadDetail } from "../scripts/lib/session.mjs";

// The last 15 KB of clockgrove#1006's `pnpm test` red (2026-12-12, head 89b588e5, paths neutralised): turbo's
// interleaved, coloured task output, the failing vitest file's lines well before other tasks' output and the summary.
const TURBO_RED = readFileSync(fileURLToPath(new URL("./fixtures/turbo-vitest-red.txt", import.meta.url)), "utf8");

test("failure lines: a turbo + vitest red gives its own marked lines, colour stripped, in order", () => {
  const strip = (l) => l.replace(/^@\S+: /, "").trim();
  const picked = failureLines(TURBO_RED).map(strip);
  // The vitest lines, the error with its location and code frame (7 lines), then turbo's.
  assert.equal(picked.length, 13);
  assert.deepEqual([...picked.slice(0, 4), ...picked.slice(-3)], [
    "× prints only this failed borrower's server timeout and function context 7687ms",
    "FAIL  ../../tests/ci/postgres-failure-log.postgres.test.mjs > prints only this failed borrower's server timeout and function context",
    'AssertionError: expected "error" to be called 4 times, but got 3 times',
    "❯ ../../tests/ci/postgres-failure-log.postgres.test.mjs:85:22",
    "ERROR  command (/work/clockgrove/packages/testkit) /usr/local/bin/pnpm run test exited (1)",
    "Failed:    @clockgrove/testkit#test",
    "ERROR  run failed: command  exited (1)",
  ]);
});

test("failure lines: node:test, jest and npm markers; a line printed twice is kept once; the pick is bounded", () => {
  const out = ["ok 1 - fine", "not ok 2 - tiers stay under their totals", "  ---", " ✗ renders", "npm ERR! code 1", "not ok 2 - tiers stay under their totals"].join("\n");
  assert.deepEqual(failureLines(out), ["not ok 2 - tiers stay under their totals", " ✗ renders", "npm ERR! code 1"]);
  const many = failureLines(Array.from({ length: 100 }, (_, i) => `FAIL test/${i}.test.mjs`).join("\n"));
  assert.equal(many.length, FAILURE_LINES.lines + 1, "the first and last lines and one count of the dropped");
  assert.equal(many.at(-1), "FAIL test/99.test.mjs", "the last kept");
  assert.equal(failureLines("passed\nall good").length, 0);
});

test("a tail too short to hold the failure gets its lines first and keeps its end; one that holds them is unchanged", () => {
  const lines = failureLines(TURBO_RED);
  // The Block's 6000-character quote of the real red: its tail alone drops the vitest `×` line.
  const quoted = leadDetail("", TURBO_RED, lines);
  assert.equal(quoted.length <= 6000, true);
  assert.equal(quoted.slice(-1000), TURBO_RED.slice(-1000), "the tail is kept");
  assert.equal(quoted.indexOf(lines[0]) < quoted.indexOf(TURBO_RED.slice(-1000)), true, "the lines come before it");
  assert.equal(withFailureLines(lines, TURBO_RED, TURBO_RED.length), TURBO_RED, "nothing added to a tail that holds them all");
  assert.equal(withFailureLines([], TURBO_RED, 6000), TURBO_RED.slice(-6000));
});

test("validation: a failed command run beside another keeps its whole output in the usage directory, and its lines lead `full`", async () => {
  const dir = mkdtempSync(join(tmpdir(), "validation-kept-"));
  const usage = join(dir, "usage");
  // The failure comes first, then 300 KB of other output: past both the prompt's and the fix pass's tails.
  const red = `node -e 'console.log("FAIL test/a.test.mjs > adds"); console.log("AssertionError: expected 1 to be 2"); for (let i = 0; i < 3000; i++) console.log("other task " + i + " " + "x".repeat(90)); process.exitCode = 1'`;
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  const printed = [];
  const write = process.stdout.write;
  process.stdout.write = (s, ...rest) => (printed.push(String(s)), write.call(process.stdout, s, ...rest));
  let v;
  try {
    v = await runValidation(dir, [red, "true"], { env, keepDir: usage, timeoutMs: 60_000 });
  } finally {
    process.stdout.write = write;
  }
  assert.equal(v.green, false);
  const f = v.failed;
  // An error's next seven lines go with it.
  assert.deepEqual(f.lines, ["FAIL test/a.test.mjs > adds", "AssertionError: expected 1 to be 2", ...Array.from({ length: 7 }, (_, i) => `other task ${i} ${"x".repeat(90)}`)]);
  assert.equal(f.kept, join(usage, `validation-${red.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80)}.log`));
  assert.equal(readFileSync(f.kept, "utf8").split("\n").filter((l) => l.slice(0, 10) === "other task").length, 3000, "the whole output");
  assert.equal(f.full.length, 256 * 1024);
  assert.deepEqual(f.full.split("\n").slice(1, 1 + f.lines.length), f.lines, "the lines lead the fix pass's file");
  assert.equal(f.output.length, 20_000, "the prompt's tail as before");
  const log = printed.join("").split("\n");
  const failedAt = log.findIndex((l) => l.endsWith(f.kept));
  assert.equal(failedAt >= 0, true, "the log names the kept file");
  assert.deepEqual(log.slice(failedAt + 2, failedAt + 2 + f.lines.length).map((l) => l.trim()), f.lines, "and prints the lines after it");
  // The Block names the file.
  const exit = decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: { green: false, passes: 2, command: red, kept: [f.kept] } });
  assert.equal(exit.reason.slice(-f.kept.length), f.kept);
});

test("keepOutput: output past KEPT_OUTPUT_CHARS keeps its end under one line", () => {
  const dir = mkdtempSync(join(tmpdir(), "validation-cap-"));
  const big = `${"a".repeat(KEPT_OUTPUT_CHARS)}${"b".repeat(10)}`;
  const file = keepOutput(dir, "pnpm test", big);
  const kept = readFileSync(file, "utf8");
  const [first, ...rest] = kept.split("\n");
  assert.equal(rest.join("\n"), big.slice(-KEPT_OUTPUT_CHARS));
  assert.equal(first.length > 0, true);
  assert.equal(keepOutput(join(file, "under-a-file"), "c", "out"), null, "an unwritable directory keeps nothing and throws nothing");
});
