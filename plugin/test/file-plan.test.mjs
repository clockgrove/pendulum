import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { filePlanSteps, planBody, planProblems, releasePlanSteps } from "../scripts/lib/file-plan.mjs";

/** Drive steps with plain answers: `answer(step)`, recording every step. */
function run(steps, answer) {
  const seen = [];
  let r = steps.next();
  while (!r.done) {
    seen.push(r.value);
    r = steps.next(answer(r.value));
  }
  return { seen, value: r.value };
}

test("#898: a rerun of a plan cut short files only what is missing and links only what GitHub counts short; release waits for all of it", () => {
  const plan = {
    plan: "app",
    objectives: [
      { key: "mod", title: "Customers module", objective: false, body: "The customers module." },
      { key: "db", title: "Database", goal: "Data persists.", acceptance: ["A row written is read back."], parent: "mod" },
      { key: "api", title: "API", goal: "Callers list customers.", acceptance: ["GET /customers lists them."], blockedBy: ["db"], parent: "mod", files: ["src/customers/api.ts"] },
    ],
  };
  assert.deepEqual(planProblems(plan), []);
  assert.match(planProblems({ ...plan, objectives: [...plan.objectives, { ...plan.objectives[1], key: "x", blockedBy: ["y"] }, { ...plan.objectives[1], key: "y", blockedBy: ["x"] }] }).join("\n"), /cycle: x → y → x/);
  // The first run filed the module and db, linked db under it, then stopped before api.
  const issues = [
    { number: 10, id: 110, body: planBody("app", plan.objectives[0]), labels: [], sub_issues_summary: { total: 1 } },
    { number: 11, id: 111, body: planBody("app", plan.objectives[1]), labels: [{ name: "pendulum:draft" }] },
    { number: 12, id: 112, body: planBody("other", plan.objectives[2]), labels: [] }, // another plan's: not this one's
  ];
  // GitHub's listing trails the newest issues: #11 and #12 are read by number.
  const answer = (s) => (s.read === "issues" ? issues.slice(0, 1) : s.read === "issue" ? (issues.find((i) => i.number === s.number) ?? null) : s.read === "sub-issues" ? [11] : s.write === "issue" ? { number: 13, id: 113 } : undefined);
  assert.deepEqual(run(releasePlanSteps(plan), answer).value, { missing: ["mod", "api"] });
  const { seen, value } = run(filePlanSteps(plan), answer);
  assert.deepEqual(
    seen.map((s) => [s.read ?? s.write, s.key ?? s.number ?? null, s.blocker ?? s.child ?? null]),
    [["issues", null, null], ["issue", 11, null], ["issue", 12, null], ["issue", 13, null], ["issue", "api", null], ["blocked-by", 13, 111], ["sub-issues", 10, null], ["sub-issue", 10, 113]],
  );
  assert.deepEqual([...value.filed], [["mod", 10], ["db", 11], ["api", 13]]);
});
