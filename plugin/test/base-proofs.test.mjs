import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { openBaseProofs, openBaseTestCheck, raisedTests, reviewProofs } from "../scripts/lib/base-proofs.mjs";
import { reviewPost } from "../scripts/lib/handoff.mjs";
import { planProofsIn } from "../scripts/lib/ledger.mjs";
import { exec } from "../scripts/lib/proc.mjs";

test("a kept review waits for a new test's passing result on the starting commit", async () => {
  const check = { command: "check", files: ["test"], behaviour: "new" };
  const proofs = openBaseProofs({
    apart: true, entries: [{ id: "1", text: "new" }], changed: check.files,
    plan: { items: [{ acceptance: ["1"] }], proofs: [{ entry: "1", by: "check", test: check }] },
    git: async () => ({ code: 0, stdout: "base" }),
    run: async (_, { onCommand }) => {
      onCommand(check.command)({ code: 0 });
      return {};
    },
    judge: async () => "passed",
  });
  await proofs.ready({ ok: true });
  assert.equal(reviewProofs(proofs.take()).findings.length, 1);
});

// #1556: each acceptance entry's test, run on the starting commit with only its own files from the PR, beside the review.
test("#1556: an exit 0 on the starting commit is a finding only where the test ran and passed there, for new behaviour; one that ran nothing, one still running when the review is ready, one this PR does not change and one an earlier review raised for the same content are none; where runs are not apart nothing runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "base-proofs-"));
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();
  const put = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = () => (git("add", "-A"), git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"), git("rev-parse", "HEAD"));
  git("init", "-q", "-b", "main");
  put("value", "old\n");
  put("suites", "");
  put("checks/earlier", "true\n");
  const before = commit();
  put("value", "new\n");
  put("suites", "checks/listed\n");
  put("checks/new", "grep -qx new value && echo ran 1\n");
  put("checks/[same]", "test -s value && echo ran 1\n");
  put("checks/listed", "true\n");
  put("checks/slow", "sleep 600\n");
  const head = commit();
  const entries = ["1", "2", "3", "4", "5", "6"].map((id) => ({ id, text: `entry ${id}` }));
  const proof = (entry, file, behaviour, command = `sh 'checks/${file}'`) => ({ entry, by: "check", check: "ci", test: { command, files: [`checks/${file}`], behaviour } });
  const plan = planProofsIn(
    JSON.stringify({
      items: [{ id: "i1", text: "do it", acceptance: entries.map((e) => e.id), files: ["value"] }],
      // Entry 4's runner takes its suites from a list the change itself extends: on the starting commit it runs none.
      proofs: [proof("1", "new", "new"), proof("2", "[same]", "new"), proof("3", "[same]", "kept"), proof("4", "listed", "new", "n=0; for s in $(cat suites); do sh $s; n=1; done; echo ran $n"), proof("5", "slow", "new"), proof("6", "earlier", "new")],
    }),
  );
  let judged = 0;
  let enough;
  const three = new Promise((r) => (enough = r));
  const decider = {
    decide: async (input) => {
      if (++judged === 3) setImmediate(enough);
      return { verdict: input.includes("ran 1") ? "passed" : input.includes("ran 0") ? "did_not_run" : "check_failed", confidence: 0.9 };
    },
  };
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir() };
  const changed = git("diff", "--name-only", before, head).split("\n");
  const open = (o = {}) => openBaseProofs({ checkout: dir, git: (args) => exec("git", ["-C", dir, ...args], { env }), base: before, head, plan, entries, claim: ["i1"], changed, scratch: { env, timeoutMs: 600_000 }, judge: openBaseTestCheck({ decider }), apart: true, ...o });
  const proofs = open();
  await three;
  const taken = proofs.take();
  await proofs.end();
  assert.deepEqual([taken.before, taken.results.map((r) => [r.entry, r.outcome])], [before, [["1", "fails"], ["2", "passes"], ["3", "passes"], ["4", "unrun"], ["5", "unsettled"]]]);
  assert.deepEqual(reviewProofs(taken).findings.map((f) => f.path), ["checks/[same]"]);
  // The finding as the review posts it, read back by a later review: the same test is not raised again.
  const posted = reviewPost({ issue: 7, review: null, foundation: { comments: [] }, diff: git("diff", before, head), proofs: reviewProofs(taken) });
  const earlier = raisedTests([{ id: 1, body: posted.body }], posted.comments.map((c) => ({ ...c, pull_request_review_id: 1 })));
  let ran;
  const running = new Promise((r) => (ran = r));
  const again = open({ raised: async () => earlier, run: async () => (ran(), { skipped: "not run here" }) });
  await running;
  await again.end();
  assert.deepEqual(again.take().results.filter((r) => r.outcome === "raised").map((r) => r.entry), ["2"]);
  assert.deepEqual(open({ apart: false, run: () => assert.fail("nothing runs") }).take(), { apart: false });
  assert.deepEqual([git("rev-parse", "HEAD"), git("status", "--porcelain")], [head, ""]);
});
