import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { filedRecord, filePlanSteps, planBody, planProblems, releasePlanSteps } from "../scripts/lib/file-plan.mjs";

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
      { key: "mod", title: "Customers module", objective: false, priority: "P1", type: "Feature", body: "The customers module." },
      { key: "db", title: "Database", goal: "Data persists.", acceptance: ["A row written is read back."], parent: "mod", priority: "P1", type: "Feature" },
      { key: "api", title: "API", goal: "Callers list customers.", acceptance: ["GET /customers lists them."], blockedBy: ["db"], parent: "mod", files: ["src/customers/api.ts"], priority: "P2", type: "Feature" },
    ],
  };
  assert.deepEqual(planProblems(plan), []);
  // #918: every entry carries one priority, and the owner's issue type when it has types.
  assert.deepEqual(planProblems(plan, { types: ["Task", "Bug", "Feature"] }), []);
  const bare = { ...plan, objectives: [{ ...plan.objectives[0], priority: undefined, type: "Epic" }, ...plan.objectives.slice(1)] };
  assert.deepEqual(planProblems(bare, { types: ["Task", "Bug", "Feature"] }).length, 2);
  assert.match(planProblems(bare, { types: ["Task", "Bug", "Feature"] }).join("\n"), /mod.*priority[\s\S]*"Epic" is not one of/);
  // A user account has no types, so none may be set; an unreadable list still requires one.
  assert.match(planProblems(plan, { types: [] }).join("\n"), /owner has none/);
  assert.match(planProblems({ ...plan, objectives: [{ ...plan.objectives[0], type: undefined }, ...plan.objectives.slice(1)] }, { types: null }).join("\n"), /mod.*an issue type/);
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
  // --json prints the same result as data: what this run filed and linked, which a rerun reads as none and 0.
  assert.deepEqual(filedRecord(plan, value), { plan: "app", filed: { mod: 10, db: 11, api: 13 }, created: ["api"], relations: 2 });
});
