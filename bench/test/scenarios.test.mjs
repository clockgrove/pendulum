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
