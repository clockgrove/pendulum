// Each fixed hidden marker (`<!-- pendulum:NAME ` or `<!-- pendulum:NAME-->`) has its owners: the modules under
// plugin/scripts that write or read it, on any line but a comment.
// A new marker, or an old name written from a new module, fails here until it is added on purpose: reusing a name
// another record already carries (the plan ledger on the cost ledger's `pendulum:ledger`) is caught before release.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const OWNERS = {
  ahead: ["lib/ahead.mjs"],
  answer: ["lib/answers.mjs"],
  "asked-again": ["lib/answer-check.mjs"],
  block: ["lib/logic.mjs"],
  "bug-miss": ["lib/finish-card.mjs", "lib/handoff.mjs"],
  "decision-spend": ["lib/logic.mjs"],
  "decisions-read": ["lib/logic.mjs"],
  exits: ["lib/reconcile.mjs"],
  faults: ["lib/faults.mjs"],
  finding: ["lib/logic.mjs"],
  findings: ["lib/logic.mjs"],
  harness: ["lib/cost-join.mjs", "lib/finish-card.mjs", "lib/logic.mjs", "lib/route-holds.mjs"],
  held: ["lib/cap-hold.mjs"],
  "account-hold": ["lib/route-holds.mjs"],
  compare: ["lib/project.mjs"],
  group: ["lib/project-group.mjs"],
  lines: ["lib/project.mjs"],
  "red-fix": ["lib/red-fix.mjs"],
  relist: ["lib/project-review.mjs"],
  unproved: ["lib/project.mjs"],
  image: ["lib/image.mjs"],
  lease: ["lib/reconcile.mjs"],
  moved: ["lib/logic.mjs", "lib/overlap.mjs"],
  ledger: ["lib/logic.mjs"],
  now: ["lib/progress-card.mjs", "lib/status.mjs"],
  posted: ["lib/logic.mjs", "lib/session.mjs"],
  placeholder: ["lib/logic.mjs"],
  "plan-asked": ["lib/logic.mjs"],
  "plan-decided": ["lib/logic.mjs"],
  "plan-files": ["lib/ledger.mjs"],
  "plan-ledger": ["lib/ledger.mjs"],
  "plan-text": ["lib/handoff.mjs"],
  question: ["lib/answer-check.mjs", "lib/session.mjs", "lib/status.mjs"],
  "queue-conflict": ["lib/session.mjs"],
  quota: ["lib/route-holds.mjs"],
  "rebase-cost": ["lib/logic.mjs"],
  relaunch: ["lib/relaunch.mjs"],
  release: ["lib/route-holds.mjs"],
  restart: ["lib/logic.mjs", "lib/stop.mjs"],
  "review-finding": ["lib/logic.mjs"],
  sandbox: ["lib/logic.mjs"],
  sendback: ["lib/logic.mjs"],
  finished: ["lib/overlap.mjs"],
  spend: ["lib/cost-join.mjs", "lib/logic.mjs"],
  stage: ["lib/progress-card.mjs", "lib/status.mjs"],
  steps: ["lib/objective-time.mjs"],
  triage: ["lib/triage.mjs"],
  tz: ["lib/clock.mjs", "local.mjs"],
  updated: ["lib/updates.mjs"],
  waited: ["lib/overlap.mjs"],
  waiting: ["lib/waiting-note.mjs"],
};

test("every fixed hidden marker is used only by its owners", () => {
  const root = join(import.meta.dirname, "..", "scripts");
  const files = readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".mjs"));
  const writers = {};
  for (const f of files) {
    for (const line of readFileSync(join(root, f), "utf8").split("\n")) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      for (const m of line.matchAll(/<!-- pendulum:([a-z][a-z-]*)(?= |-->)/g)) (writers[m[1]] ??= new Set()).add(f.replaceAll("\\", "/"));
      // A record line (logic.mjs recordLine) is named in the call that writes or reads it.
      for (const m of line.matchAll(/\b(?:recordLine\(|(?:markerRecord|lastRecord)\([^,()]*(?:\([^()]*\))?[^,()]*, )"([a-z][a-z-]*)"/g)) (writers[m[1]] ??= new Set()).add(f.replaceAll("\\", "/"));
    }
  }
  assert.deepEqual(Object.fromEntries(Object.entries(writers).map(([k, v]) => [k, [...v].sort()]).sort()), OWNERS);
});
