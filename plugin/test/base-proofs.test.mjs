import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { flaggedOf, openBaseTestCheck, proveOnBase } from "../scripts/lib/base-proofs.mjs";
import { planProofsIn } from "../scripts/lib/ledger.mjs";
import { exec } from "../scripts/lib/proc.mjs";

// #1556: each acceptance entry's test, run on the starting commit with only its own files from the PR.
test("#1556: a new entry's test that passes on the starting commit is flagged and a kept one's is not; a red there is a proven failure only on the decision model's word, a test that could not run never is; the checkout is back on the head", async () => {
  const dir = mkdtempSync(join(tmpdir(), "base-proofs-"));
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();
  const put = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = () => (git("add", "-A"), git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"), git("rev-parse", "HEAD"));
  git("init", "-q", "-b", "main");
  put("value", "old\n");
  const before = commit();
  put("value", "new\n");
  put("tool", "exit 0\n");
  put("checks/new", "grep -qx new value\n");
  put("checks/[same]", "test -s value\n");
  put("checks/needs-tool", "sh ./tool || exit 3\n");
  const head = commit();
  const entries = ["1", "2", "3", "4", "5", "6"].map((id) => ({ id, text: `entry ${id}` }));
  const proof = (entry, file, behaviour, command = `sh 'checks/${file}'`) => ({ entry, by: "check", check: "ci", test: { command, files: [`checks/${file}`], behaviour } });
  const plan = planProofsIn(
    JSON.stringify({
      items: [{ id: "i1", text: "do it", acceptance: entries.map((e) => e.id), files: ["value"] }],
      proofs: [proof("1", "new", "new"), proof("2", "[same]", "new"), proof("3", "[same]", "kept"), proof("4", "needs-tool", "new"), proof("5", "new", "new", "no-such-command-1556"), { entry: "6", by: "check", check: "ci", test: { command: "x", files: [], behaviour: "new" } }],
    }),
  );
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const found = (verdicts) => {
    const decider = { decide: async (input) => ({ verdict: verdicts.shift(), confidence: 0.9, input }) };
    return proveOnBase({ checkout: dir, env, git: (args) => exec("git", ["-C", dir, ...args], { env }), base: before, head, plan, entries, claim: ["i1"], judge: openBaseTestCheck({ decider }), timeLeft: () => 3_600_000 });
  };
  const outcomes = (f) => f.results.map((r) => [r.entry, r.outcome]);
  const first = await found(["check_failed", "could_not_run"]);
  assert.deepEqual(outcomes(first), [["1", "fails"], ["2", "passes"], ["3", "passes"], ["4", "unrun"], ["5", "unrun"], ["6", "unnamed"]]);
  assert.deepEqual([first.before, flaggedOf(first).map((r) => r.entry)], [before, ["2"]]);
  // No verdict: neither a proven failure nor a test that could not run.
  assert.deepEqual(outcomes(await found([])).filter(([id]) => id === "1" || id === "4"), [["1", "unsettled"], ["4", "unsettled"]]);
  assert.deepEqual([git("rev-parse", "HEAD"), git("status", "--porcelain")], [head, ""]);
});
