// Each fixed hidden marker (`<!-- pendulum:NAME `) has its owners: the modules under plugin/scripts that write it.
// A new marker, or an old name written from a new module, fails here until it is added on purpose: reusing a name
// another record already carries (the plan ledger on the cost ledger's `pendulum:ledger`) is caught before release.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const OWNERS = {
  block: ["lib/logic.mjs"],
  "decision-spend": ["lib/logic.mjs"],
  "decisions-read": ["lib/logic.mjs"],
  findings: ["lib/logic.mjs"],
  harness: ["lib/cost-join.mjs", "lib/logic.mjs"],
  hold: ["lib/route-holds.mjs"],
  image: ["lib/image.mjs"],
  ledger: ["lib/logic.mjs"],
  "plan-asked": ["lib/logic.mjs"],
  "plan-ledger": ["lib/ledger.mjs"],
  "plan-text": ["lib/handoff.mjs"],
  "queue-conflict": ["lib/session.mjs"],
  quota: ["lib/route-holds.mjs"],
  "rebase-cost": ["lib/logic.mjs"],
  release: ["lib/route-holds.mjs"],
  restart: ["lib/logic.mjs", "lib/stop.mjs"],
  sandbox: ["lib/logic.mjs"],
  spend: ["lib/cost-join.mjs", "lib/logic.mjs"],
  triage: ["lib/triage.mjs"],
  tz: ["lib/clock.mjs"],
};

test("every fixed hidden marker is written only by its owners", () => {
  const root = join(import.meta.dirname, "..", "scripts");
  const files = readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".mjs"));
  const writers = {};
  for (const f of files) for (const m of readFileSync(join(root, f), "utf8").matchAll(/`<!-- pendulum:([a-z][a-z-]*) /g)) (writers[m[1]] ??= new Set()).add(f.replaceAll("\\", "/"));
  assert.deepEqual(Object.fromEntries(Object.entries(writers).map(([k, v]) => [k, [...v].sort()]).sort()), OWNERS);
});
