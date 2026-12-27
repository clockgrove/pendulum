import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { selectReady } from "../scripts/lib/logic.mjs";
import { planProblems } from "../scripts/lib/file-plan.mjs";
import { waitingWrites } from "../scripts/lib/waiting-note.mjs";

const objective = (number, more = {}) => ({ number, labels: [{ name: "pendulum:objective" }, { name: "P1" }], ...more });

test("#1738: a parent Objective starts only once none of its sub-issues is open", () => {
  const pick = (summary) => selectReady({ issues: [objective(7, { sub_issues_summary: summary })], maxConcurrent: 10, dailyUsd: 100 });
  const waiting = pick({ total: 3, completed: 2 });
  assert.deepEqual([waiting.ready, waiting.skipped.map((s) => s.number)], [[], [7]]);
  assert.deepEqual(pick({ total: 3, completed: 3 }).ready, [7]);
});

test("#1738: a waiting parent's comment counts its open sub-issues", () => {
  const w = waitingWrites({ number: 7, here: "o/r", state: "Waiting", blockedBy: [], children: { open: 2, total: 5 }, own: () => false, objectiveLabel: "pendulum:objective", zone: "UTC" });
  const line = w.note.body.split("\n").find((l) => l.startsWith("- "));
  assert.deepEqual(line.match(/\d+/g), ["2", "5"]);
});

test("#1738: file-plan takes an Objective as the parent of others", () => {
  const entry = (key, more = {}) => ({ key, title: key, goal: "g", acceptance: ["a"], priority: "P1", ...more });
  assert.deepEqual(planProblems({ plan: "p", objectives: [entry("whole"), entry("part", { parent: "whole" })] }), []);
});
