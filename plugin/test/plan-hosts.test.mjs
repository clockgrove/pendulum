import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { hostQuestion, plannedHosts } from "../scripts/lib/plan-hosts.mjs";

test("#1500: a host the plan's Needs-Host line names that the stage's sandboxes do not allow is a plan-time Question; a label's host or an unknown allow list asks nothing", () => {
  const plan = "## Assumptions\n- Needs-Host: `huggingface.co` the model weights download from there\nNeeds-Host: none\n```\nNeeds-Host: inside.example.com\n```\nThe tests fetch from huggingface.co.";
  assert.deepEqual(plannedHosts(plan), { hosts: ["huggingface.co"], ignored: 1 });
  const base = ["github.com", "registry.npmjs.org"];
  assert.deepEqual(hostQuestion(plan, { hosts: base, route: "runner" }).hosts, ["huggingface.co"]);
  assert.notEqual(hostQuestion(plan, { hosts: base, route: "runner" }).reason, hostQuestion(plan, { hosts: base, route: "local" }).reason, "the setting named is the route's");
  assert.deepEqual(hostQuestion(plan, { hosts: [...base, "huggingface.co"], route: "runner" }), {}, "opened by a pendulum:host: label or the setting");
  assert.deepEqual(hostQuestion(plan, { hosts: null, route: "local" }), {}, "no allow list known: no Question");
  assert.deepEqual(hostQuestion("The tests fetch from huggingface.co.", { hosts: base, route: "runner" }), {}, "only the plan's line names a host");
  assert.deepEqual(plannedHosts("Needs-Host: huggingface.co/models\nNeeds-Host: Example.com:8443 why").hosts, ["huggingface.co", "example.com"], "a path or port after the host");
  assert.deepEqual(hostQuestion("Needs-Host: HuggingFace.co", { hosts: [...base, "HuggingFace.CO"], route: "local" }), {}, "an allow-list entry in any case");
});
