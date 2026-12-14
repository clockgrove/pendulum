import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { baseChecks, baseWaitBody, baseWaitRecord } from "../scripts/lib/base-wait.mjs";
import { setSelf } from "../scripts/lib/logic.mjs";
import { validationLoop } from "../scripts/lib/session.mjs";
import { noticeAt, noticeBody, noticeRecord, sharedWith, sightingBody, sightingRecord, takenDown } from "../scripts/lib/shared-reds.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

// #1223: one test file over its runner's per-file budget fails `npm test` in two Objectives' stages, in files neither
// change touches, and passes on main's head. Each Objective's PR holds what GitHub would: comments, as plain values.
const MAIN = "a".repeat(40);
const said = (id, body, at = "2026-12-13T10:00:00Z") => ({ id, body, user: { login: "pendulum[bot]" }, created_at: at });
const red = "printf 'FAIL test/scaffold.journey.test.ts > scaffolds a world\\nError: Test timed out in 30000ms.\\n'; exit 1";
// Triage as the stage asks it: the failure is in no file the PR changes and no part of the Objective (commandBase
// `outside`), and the same-failure check judges one command's failures alike. Main's head passes the command.
const triage = { same: async (a, b) => ({ same: a.name === b.name, said: "same_failure 0.92", exact: false }), commandBase: async () => ({ ok: true, why: "", outside: true }), commandOwn: async () => [] };
const baseRuns = { branch: "main", of: async ({ commands }) => ({ sha: MAIN, runs: new Map(commands.map((c) => [c, { ok: true, code: 0, timedOut: false }])), ran: commands, skipped: null }) };

/** Objective `n`'s stage: its validation loop, its sighting written on its PR (`prs`: issue to comments) and read on the others'. */
async function stage(n, prs) {
  const r = repos();
  const sharedReds = {
    share: async ({ failures, branch, sha, same }) => {
      prs.set(n, [said(n, sightingBody(n, { branch, sha, failures }), `2026-12-13T1${n}:00:00Z`)]);
      const sightings = [...prs].filter(([k]) => k !== n).flatMap(([k, c]) => [{ ...sightingRecord(c, k), issue: k, pr: 100 + k }]);
      return sharedWith({ failures, sightings, same });
    },
    clear: async () => prs.delete(n),
  };
  // Thirty seconds left: a fix pass is reached but never started (the loop returns the time cap instead).
  return validationLoop({ checkout: r.work, commands: [red], harness: "codex", maxUsd: 0, session: {}, taskCard: "", env: { ...process.env, ...quiet }, deadlineAt: Date.now() + 30_000, triage, baseRuns, sharedReds });
}

test("#1223: a red outside the change that a sibling's stage met the same way starts no fix pass on either; one notice names the command, its failure lines and both Objectives", async () => {
  setSelf("pendulum[bot]");
  const prs = new Map();
  // #1 meets it first: no sibling has, so its fix pass goes on (fenced to its own files: outbox's test).
  const first = await stage(1, prs);
  assert.deepEqual([first.harness?.timedOut, first.baseWait], [true, undefined]);
  // #2 meets it: #1's sighting is the same failure, so no fix pass; #2 waits for main's head to move.
  const second = await stage(2, prs);
  assert.equal(second.harness, undefined, "no fix pass");
  assert.deepEqual(second.baseWait, { branch: "main", sha: MAIN, jobs: [red], codes: { [red]: 1 }, commands: true, outside: true, shared: [1] });
  // #1's next red reads #2's sighting the same way: no fix pass there either.
  const again = await stage(1, prs);
  assert.equal(again.harness, undefined, "no fix pass");
  assert.deepEqual(again.baseWait.shared, [2]);

  // The one notice: #2 writes it on #1's PR (the first to see it); #1's next stage, and a third Objective, edit it.
  const sightings = [{ ...sightingRecord(prs.get(1), 1), issue: 1, pr: 101 }];
  const at = noticeAt({ issue: 2, jobs: [red], found: [1], read: [{ issue: 2, pr: 102, comments: prs.get(2) }, { issue: 1, pr: 101, comments: prs.get(1) }], sightings });
  assert.deepEqual([at.issue, at.pr, at.existing, at.objectives], [1, 101, null, [1, 2]]);
  const notice = said(50, noticeBody(at.issue, { branch: "main", sha: MAIN, jobs: [red], objectives: at.objectives, lines: ["FAIL test/scaffold.journey.test.ts > scaffolds a world"], notify: "owner" }));
  const onFirst = [...prs.get(1), notice];
  const later = noticeAt({ issue: 3, jobs: [red], found: [1, 2], read: [{ issue: 1, pr: 101, comments: onFirst }], sightings });
  assert.deepEqual([later.issue, later.existing?.id, later.objectives], [1, 50, [1, 2, 3]], "the same notice, edited");
  assert.deepEqual(noticeRecord(onFirst, 1).jobs, [red]);
});

test("#1223: a stage whose validation passes takes its sighting and notice down, so a later red it shares gets a new notice, which pings, not an edit of the old", () => {
  setSelf("pendulum[bot]");
  const failed = (line) => [{ command: "npm test", code: 1, ok: false, output: `${line}\n`, lines: [line] }];
  const notice = said(11, noticeBody(1, { branch: "main", sha: MAIN, jobs: ["npm test"], objectives: [1, 2], lines: ["not ok 1 - x"], notify: "owner" }));
  const person = { id: 12, body: "looking at it", user: { login: "someone" }, created_at: "2026-12-13T10:00:00Z" };
  const onFirst = [said(10, sightingBody(1, { branch: "main", sha: MAIN, failures: failed("not ok 1 - x") })), notice, person];
  // #1 goes green: both of its records come down, a person's comment stays.
  const kept = onFirst.filter((c) => !takenDown(onFirst, 1).includes(c.id));
  assert.deepEqual(kept, [person]);
  // Later, another red of the same command hits #1 and #3: the notice is a new comment.
  const again = said(20, sightingBody(1, { branch: "main", sha: MAIN, failures: failed("not ok 2 - y") }));
  const sightings = [{ ...sightingRecord([again], 1), issue: 1, pr: 101 }];
  const at = noticeAt({ issue: 3, jobs: ["npm test"], found: [1], read: [{ issue: 3, pr: 103, comments: [] }, { issue: 1, pr: 101, comments: [...kept, again] }], sightings });
  assert.deepEqual([at.pr, at.existing, at.objectives], [101, null, [1, 3]]);
});

test("#1223: the stages waiting on a shared red go on when the default branch's head moves, with no check of the new head and no person", () => {
  setSelf("pendulum[bot]");
  const wait = (n) => baseWaitRecord([said(n, baseWaitBody(n, { head: `${n}`.repeat(40), branch: "main", sha: MAIN, jobs: ["npm test"], codes: { "npm test": 1 }, commands: true, outside: true, shared: [3 - n] }))], n);
  const checks = baseChecks();
  for (const n of [1, 2]) checks.note({ issue: n, wait: wait(n) });
  const B = "b".repeat(40);
  assert.deepEqual([1, 2].map((n) => checks.state(wait(n), MAIN).waiting), [true, true]);
  // Main's exits are no run of main: both go on, each running its own validation on its PR updated with main.
  assert.deepEqual([1, 2].map((n) => checks.state(wait(n), B)).map((s) => [s.resume, s.tip, s.check]), [["moved", B, undefined], ["moved", B, undefined]]);
});

test("#1223: a fix pass on a red outside the change may change only the Objective's own files; any other is refused before push", async () => {
  const r = repos();
  r.put(r.work, "src/feature.mjs", "export const f = 1;\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  const box = await open(r);
  assert.equal(await box.push(), true, box.error);
  await box.fence({ plan: "1. Files: src/feature.mjs", planFiles: ["src/feature.mjs"], ownOnly: true });
  // The shared test's file, outside the change: refused, and nothing reaches GitHub.
  r.put(r.work, "packages/create/src/cli.mjs", "faster\n");
  r.put(r.work, "src/feature.mjs", "export const f = 2;\n");
  r.run(r.work, "commit", "-q", "-m", "shave the test");
  const before = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.deepEqual(await box.outside(), ["packages/create/src/cli.mjs"]);
  assert.equal(await box.push(), false);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), before);
  // The same edit on a red the change caused is the fix pass's to make.
  const r2 = repos();
  r2.put(r2.work, "src/feature.mjs", "export const f = 1;\n");
  r2.run(r2.work, "commit", "-q", "-m", "work");
  const box2 = await open(r2);
  await box2.fence({ plan: "1. Files: src/feature.mjs", planFiles: ["src/feature.mjs"] });
  r2.put(r2.work, "packages/create/src/cli.mjs", "faster\n");
  r2.run(r2.work, "commit", "-q", "-m", "fix");
  assert.equal(await box2.push(), true, box2.error);
});
