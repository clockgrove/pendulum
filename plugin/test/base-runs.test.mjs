import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baseRunsOf, openBaseRuns } from "../scripts/lib/base-runs.mjs";
import { commandsWaitState } from "../scripts/lib/base-wait.mjs";

// #1103: a local validation command's run on the default branch's head is made once per head and kept where every
// stage on the machine reads it. Each stage is a memo of its own (a Map) over the one record file; `run` is the base
// run, counted.
const A = "a".repeat(40);
const B = "b".repeat(40);
const failed = (command) => ({ command, ok: false, code: 1, timedOut: false, output: "not ok 1 - totals add up", full: "not ok 1 - totals add up", lines: ["not ok 1 - totals add up"] });
const stage = (file, ran) => ({ memo: new Map(), file, run: async (commands) => (ran.push(commands), { results: commands.map(failed) }) });

test("#1103: a second stage on the same default-branch head reads the machine's record and runs nothing on the base", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "base-runs-")), "base-runs.json");
  const ran = [];
  const first = await baseRunsOf({ sha: A, commands: ["npm test"], ...stage(file, ran) });
  assert.deepEqual([first.ran, first.runs.get("npm test").code, first.runs.get("npm test").recorded], [["npm test"], 1, undefined]);
  const second = await baseRunsOf({ sha: A, commands: ["npm test"], ...stage(file, ran) });
  assert.deepEqual([second.ran, second.runs.get("npm test").code, second.runs.get("npm test").recorded], [[], 1, true]);
  assert.deepEqual(ran, [["npm test"]], "one run on the base for both stages");
  // What the second stage judges the same failure on is what the first one's run printed.
  assert.deepEqual(second.runs.get("npm test").lines, first.runs.get("npm test").lines);
});

test("#1103: a new default-branch head has no record, so the command runs there, and the old head's record is gone", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "base-runs-")), "base-runs.json");
  const ran = [];
  await baseRunsOf({ sha: A, commands: ["npm test"], ...stage(file, ran) });
  const moved = await baseRunsOf({ sha: B, commands: ["npm test"], ...stage(file, ran) });
  assert.deepEqual([moved.sha, moved.ran, ran.length], [B, ["npm test"], 2]);
  assert.deepEqual([JSON.parse(readFileSync(file, "utf8")).sha, Object.keys(JSON.parse(readFileSync(file, "utf8")).commands)], [B, ["npm test"]]);
  // The wait a stage recorded on the old head is over as soon as the default branch's head is another commit.
  const wait = { branch: "main", sha: A, jobs: ["npm test"], commands: true };
  assert.equal(commandsWaitState(wait, A).waiting, true);
  assert.deepEqual(commandsWaitState(wait, B), { resume: "moved", tip: B });
});

test("#1103: a default-branch head that routes files through Git LFS is not run for a red: its scratch tree would hold pointers where the branch has media, so nothing is said of it", async () => {
  const ran = [];
  const reading = (routed) => openBaseRuns({ checkout: null, branch: "main", head: () => A, routed: async () => routed, run: async (_, { commands }) => (ran.push(commands), { results: commands.map(failed) }) });
  const lfs = await reading(true).of({ commands: ["npm test"], env: {}, timeoutMs: 1000 });
  assert.deepEqual([typeof lfs.skipped, lfs.runs.size, ran.length], ["string", 0, 0]);
  const plain = await reading(false).of({ commands: ["npm test"], env: {}, timeoutMs: 1000 });
  assert.deepEqual([plain.skipped, plain.ran, ran.length], [null, ["npm test"], 1]);
  // Known before the red is asked about: the validation loop then spends no decision call on it.
  assert.deepEqual([await reading(true).unread(), await reading(false).unread()], [lfs.skipped, null]);
});

test("#1133: a base run whose sandbox did not start is not kept, so the stage's next red runs it again; another skip is kept", async () => {
  const memo = new Map();
  const ran = [];
  const of = (made) => baseRunsOf({ sha: A, commands: ["npm test"], memo, run: async (commands) => (ran.push(commands), made) });
  await of({ skipped: "the sandbox did not start `npm test`", sandboxStart: ["npm test"] });
  await of({ skipped: "the install failed" });
  await of({ skipped: "the install failed" });
  assert.equal(ran.length, 2);
});
