import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { namedTestChecks } from "../scripts/doctor.mjs";
import { commandText, regenerateAfter, splitValidation } from "../scripts/lib/inputs.mjs";
import { taskCardValues, validationGroups } from "../scripts/lib/logic.mjs";
import { misnamedWhy, proofFacts } from "../scripts/lib/proofs.mjs";

const validation = ["pnpm check", "named: pnpm test"];

test("a finding names the bare command of a single-test runner", () => {
  assert.equal(commandText(validation[1]), "pnpm test");
});

test("a named runner keeps only its command with serial on either side", () => {
  const runners = splitValidation(["serial: named: pnpm test", "named: serial: npm run test:unit"]);
  assert.deepEqual(runners, { whole: [], named: ["pnpm test", "npm run test:unit"] });
});

test("a single-test runner neither runs nor splits a parallel group", () => {
  assert.deepEqual(validationGroups([...validation, "lint", "serial: build"]), [["pnpm check", "lint"], ["build"]]);
});

test("only whole commands count toward the position of regeneration", () => {
  assert.equal(regenerateAfter([...validation, "serial: generate"], "generate"), 1);
});

test("a plan gets a distinct refusal for a command used only for single tests", () => {
  const facts = proofFacts({ validation });
  assert.equal(misnamedWhy({ by: "command", command: "pnpm test" }, facts), "named");
});

test("a plan cannot run a bare named runner as a proof's test", () => {
  const proof = { by: "command", command: "pnpm check", test: { command: "pnpm test" } };
  assert.equal(misnamedWhy(proof, proofFacts({ validation })), "named");
});

test("the task card lists single-test runners separately from whole commands", () => {
  const card = taskCardValues({ validation, protectedPaths: [] });
  assert.deepEqual([card.validation, card.named_tests], ["pnpm check", "pnpm test"]);
});

test("doctor checks a marked runner for fixed test selection", async () => {
  const rows = await namedTestChecks(["lint", "named: node --test test/*.test.mjs"], () => null);
  assert.deepEqual(rows.map((row) => row.status), ["WARN"]);
});

test("doctor fails a local override with no whole command", async () => {
  const rows = await namedTestChecks(["pnpm check"], () => null, "named: pnpm test");
  assert.deepEqual(rows.map((row) => row.status), ["FAIL"]);
});
