// Where each acceptance entry is proved (lib/proofs.mjs, #1107): the plan's structured proofs against what a stage of
// the repository runs, as plain values. The cases are the two Blocks after the work that this check moves to the plan.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PENDULUM_PROTECTED, protectedPaths } from "../scripts/lib/logic.mjs";
import { proofsIn } from "../scripts/lib/ledger.mjs";
import { planQuestion, proofFacts, unprovable } from "../scripts/lib/proofs.mjs";

const ENTRIES = [{ id: "1", text: "Each main run of the tier workflows uploads a JSON artifact of each test file's seconds." }, { id: "2", text: "A script compares two such artifacts." }, { id: "3", text: "The existing tests pass with the new name." }];
// The Action route with a required check: Pendulum runs no validation command itself, whatever the list holds.
const CHECKS_ROUTE = proofFacts({ validation: ["serial: pnpm check", "pnpm test", "pnpm run test:runtime"], ciChecks: ["quality"], withChecks: false, protectedList: PENDULUM_PROTECTED });
// The local route: its sandbox's validation commands run beside the required check.
const LOCAL_ROUTE = proofFacts({ validation: ["serial: pnpm check", "pnpm test"], ciChecks: ["quality"], withChecks: true, decisions: [{ key: "comment:11" }], protectedList: protectedPaths(["scripts/test-budget.json"]) });
const plan = (proofs) => JSON.stringify({ items: [{ id: "i1", text: "do it", acceptance: ["1", "2", "3"] }], proofs });
const asked = (proofs, facts) => unprovable(proofsIn(plan(proofs)), ENTRIES, facts).map((u) => [u.entry, u.why, ...(u.paths ? [u.paths] : [])]);

test("a proof by a command Pendulum does not run on this route, with no required check that runs it, is a plan-time Question", () => {
  const proofs = [{ entry: "3", by: "command", command: "pnpm run test:runtime", args: ["apps/runtime/test/moderation-shadow.postgres.test.ts"] }];
  // A validation command on the list, but the required checks are this route's validation and none is named for it.
  assert.deepEqual(asked(proofs, CHECKS_ROUTE), [["3", "command"]]);
  assert.deepEqual(asked(proofs, LOCAL_ROUTE), [["3", "command"]]);
  assert.ok(planQuestion(proofsIn(plan(proofs)), ENTRIES, CHECKS_ROUTE));
});

test("a proof that runs only after the merge, or needs a change on a protected path, is a plan-time Question; a hand-over of no protected path is none", () => {
  assert.deepEqual(asked([{ entry: "1", by: "after-merge" }], LOCAL_ROUTE), [["1", "after-merge"]]);
  assert.deepEqual(asked([{ entry: "1", by: "handover", paths: [".github/workflows/tier1.yml", "scripts/timings.mjs"] }], LOCAL_ROUTE), [["1", "handover", [".github/workflows/tier1.yml"]]]);
  assert.deepEqual(asked([{ entry: "1", by: "handover", paths: ["scripts/timings.mjs"] }], LOCAL_ROUTE), []);
});

test("an entry a command Pendulum runs here, a required check, the diff or a recorded decision proves asks nothing; a check or decision the repository lacks asks", () => {
  const proofs = [{ entry: "1", by: "decision", decision: "comment:11" }, { entry: "2", by: "command", command: "pnpm test", args: ["scripts/test-timings.test.mjs"] }, { entry: "3", by: "check", check: "quality" }];
  assert.deepEqual(asked(proofs, LOCAL_ROUTE), []);
  assert.equal(planQuestion(proofsIn(plan(proofs)), ENTRIES, LOCAL_ROUTE), "");
  assert.deepEqual(asked([{ entry: "1", by: "diff" }, { entry: "2", by: "command", command: "pnpm check" }, { entry: "3", by: "check", check: "quality" }], LOCAL_ROUTE), []);
  assert.deepEqual(asked([{ entry: "1", by: "decision", decision: "comment:12" }, { entry: "3", by: "check", check: "tier2" }], LOCAL_ROUTE), [["1", "decision"], ["3", "check"]]);
});
