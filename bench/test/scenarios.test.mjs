// The scratch scenarios' ruleset round trip (bench/lib/scenarios.mjs rulesetBody): the run's PUT drops only the merge
// queue rule, and the restore PUT carries every rule back as it was read. Plain values; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { rulesetBody } from "../lib/scenarios.mjs";

test("the ruleset body drops only merge_queue, keeps the rest as read, and never empties a field the read left out", () => {
  const queue = { type: "merge_queue", parameters: { merge_method: "SQUASH", min_entries_to_merge_wait_minutes: 5 } };
  const checks = { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "test" }] } };
  const read = { id: 27425147, name: "pendulum", target: "branch", enforcement: "active", conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } }, rules: [{ type: "deletion", parameters: null }, queue, checks], _links: {} };
  const without = rulesetBody(read, { dropQueue: true });
  assert.deepEqual(without.rules, [{ type: "deletion" }, checks]);
  assert.equal("bypass_actors" in without, false);
  const restore = rulesetBody({ ...read, bypass_actors: [] });
  assert.deepEqual(restore, { name: "pendulum", target: "branch", enforcement: "active", conditions: read.conditions, bypass_actors: [], rules: [{ type: "deletion" }, queue, checks] });
});

test("a release check selects the happy path always, and each scenario whose covered paths the diff changed, with the files that matched", async () => {
  const { selectScenarios } = await import("../lib/scenarios.mjs");
  const scenarios = [
    { name: "happy", always: true, covers: [] },
    { name: "one-file", covers: ["plugin/scripts/lib/reds.mjs"] },
    { name: "a-dir", covers: ["plugin/skills/pendulum-handover/", "plugin/scripts/lib/handover.mjs"] },
    { name: "never", selectable: false, covers: ["plugin/scripts/lib/reds.mjs"] },
  ];
  assert.deepEqual(selectScenarios(["README.md"], scenarios), [{ name: "happy", files: [], always: true }]);
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/reds.mjs", "./plugin/skills/pendulum-handover/SKILL.md", "plugin/scripts/lib/reds.mjs.bak", "plugin/skills/pendulum-handover-x/SKILL.md", ""], scenarios), [
    { name: "happy", files: [], always: true },
    { name: "one-file", files: ["plugin/scripts/lib/reds.mjs"], always: false },
    { name: "a-dir", files: ["plugin/skills/pendulum-handover/SKILL.md"], always: false },
  ]);
  assert.deepEqual(selectScenarios([], scenarios).map((s) => s.name), ["happy"]);
});

test("the drill's own scenarios: the happy path is selected for any diff, cross-os-sandbox never, and every covered path exists", async () => {
  const { existsSync } = await import("node:fs");
  const { PLANNED_PATHS, SCENARIOS, selectScenarios } = await import("../lib/scenarios.mjs");
  const root = new URL("../../", import.meta.url).pathname;
  for (const s of SCENARIOS) for (const p of s.covers ?? []) assert.ok(PLANNED_PATHS.has(p) || existsSync(`${root}${p}`), `${s.name} covers ${p}, which does not exist`);
  const every = SCENARIOS.flatMap((s) => s.covers ?? []);
  const names = selectScenarios(every).map((s) => s.name);
  assert.equal(names[0], "happy-path");
  assert.ok(!names.includes("cross-os-sandbox"));
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/base-wait.mjs"]).map((s) => s.name), ["happy-path", "base-red"]);
  // #803's reconcile module, before it exists: every scenario that proves an Objective's state moves selects on it.
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/reconcile.mjs"]).map((s) => s.name), ["happy-path", "behind-no-queue", "merge-race", "person-thread", "conflict-pass", "split-question"]);
});
