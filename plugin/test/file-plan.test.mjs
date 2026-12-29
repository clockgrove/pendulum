import "./temp.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { bodyLengthProblems, bodyTextProblems, filedOf, filedPlanSteps, filePlanProblems, filePlanRecord, filePlanSteps, ISSUE_BODY_MAX, numbersText, planBody, planBodyFiles, planLines, planProblems, planShapeLines, planStated, planSummary, problemLine, relationsOf, releasePlanSteps } from "../scripts/lib/file-plan.mjs";
import { drive } from "../scripts/lib/steps.mjs";
import { draftNote, filedLabels, labelsGiven, fileIssueSteps, parentCommand, parentGiven, parentNote, parentWarning, unlinkedNote, unexplained, untrackedClash, waitingClash, waitingLabel, waitingProblem } from "../scripts/lib/issue-meta.mjs";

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

test("#1852: plan and entry identifiers must round-trip through the marker as strings", () => {
  const entry = { title: "Entry", priority: "P1", bodyFile: "body.md" };
  assert.deepEqual(planProblems({ plan: 7, objectives: [{ ...entry, key: 1 }] }).map((p) => p.kind), ["plan", "key"]);
  assert.deepEqual(planProblems({ plan: "7", objectives: [{ ...entry, key: "1" }] }), []);
});

test("#898: a rerun of a plan cut short files only what is missing and links only what GitHub counts short; release waits for all of it", () => {
  const plan = {
    plan: "app",
    objectives: [
      { key: "mod", title: "Customers module", objective: false, priority: "P1", type: "Feature", body: "The customers module." },
      { key: "db", title: "Database", goal: "Data persists.", acceptance: ["A row written is read back."], parent: "mod", priority: "P1", type: "Feature" },
      { key: "api", title: "API", goal: "Callers list customers.", acceptance: ["GET /customers lists them."], blockedBy: ["db"], parent: "mod", files: ["src/customers/api.ts"], priority: "P2", type: "Feature" },
    ],
  };
  const problems = (p, o) => planProblems(p, o).map((x) => x.problem);
  assert.deepEqual(planProblems(plan), []);
  // #918: every entry carries one priority, and the owner's issue type when it has types.
  assert.deepEqual(planProblems(plan, { types: ["Task", "Bug", "Feature"] }), []);
  const bare = { ...plan, objectives: [{ ...plan.objectives[0], priority: undefined, type: "Epic" }, ...plan.objectives.slice(1)] };
  assert.deepEqual(planProblems(bare, { types: ["Task", "Bug", "Feature"] }).map((p) => p.key), ["mod", "mod"]);
  assert.match(problems(bare, { types: ["Task", "Bug", "Feature"] }).join("\n"), /mod.*priority[\s\S]*"Epic" is not one of/);
  // A user account has no types, so none may be set; an unreadable list still requires one.
  assert.match(problems(plan, { types: [] }).join("\n"), /owner has none/);
  assert.match(problems({ ...plan, objectives: [{ ...plan.objectives[0], type: undefined }, ...plan.objectives.slice(1)] }, { types: null }).join("\n"), /mod.*an issue type/);
  assert.match(problems({ ...plan, objectives: [...plan.objectives, { ...plan.objectives[1], key: "x", blockedBy: ["y"] }, { ...plan.objectives[1], key: "y", blockedBy: ["x"] }] }).join("\n"), /cycle: x → y → x/);
  // The first run filed the module and db, linked db under it, then stopped before api.
  const issues = [
    { number: 10, id: 110, body: planBody("app", plan.objectives[0]), labels: [], sub_issues_summary: { total: 1 } },
    { number: 11, id: 111, body: planBody("app", plan.objectives[1]), labels: [{ name: "pendulum:draft" }] },
    { number: 12, id: 112, body: planBody("other", plan.objectives[2]), labels: [] }, // another plan's: not this one's
  ];
  // GitHub's listing trails the newest issues: #11 and #12 are read by number.
  const answer = (s) => (s.read === "issues" ? issues.slice(0, 1) : s.read === "issue" ? (issues.find((i) => i.number === s.number) ?? null) : s.read === "sub-issues" ? [11] : s.write === "issue" ? { number: 13, id: 113, url: "https://github.com/o/r/issues/13" } : undefined);
  assert.deepEqual(run(releasePlanSteps(plan), answer).value.missing, ["mod", "api"]);
  // --check reads the same and writes nothing: GitHub counts mod's one sub-issue and none of api's blocker.
  const checked = run(filedPlanSteps(plan), answer);
  assert.ok(checked.seen.every((s) => s.read));
  assert.deepEqual(relationsOf(plan, checked.value.filed), { planned: 3, missing: 2 });
  const { seen, value } = run(filePlanSteps(plan), answer);
  assert.deepEqual(
    seen.map((s) => [s.read ?? s.write, s.key ?? s.number ?? null, s.blocker ?? s.child ?? null]),
    [["issues", null, null], ["issue", 11, null], ["issue", 12, null], ["issue", 13, null], ["issue", 10, null], ["issue", "api", null], ["blocked-by", 13, 111], ["sub-issues", 10, null], ["sub-issue", 10, 113]],
  );
  assert.deepEqual([...value.filed].map(([k, f]) => [k, f.number]), [["mod", 10], ["db", 11], ["api", 13]]);
  // #1746: right after the filing the listing still has the counts from before the links; each issue by its number has them.
  const drafts = { labels: [{ name: "pendulum:draft" }] };
  const stale = [issues[0], issues[1], { number: 13, id: 113, body: planBody("app", plan.objectives[2]), ...drafts }].map((i) => ({ ...i, sub_issues_summary: { total: 0 } }));
  const now = [{ ...stale[0], sub_issues_summary: { total: 2 } }, stale[1], { ...stale[2], issue_dependencies_summary: { total_blocked_by: 1 } }];
  const after = (s) => (s.read === "issues" ? stale : s.read === "issue" ? (now.find((i) => i.number === s.number) ?? null) : undefined);
  assert.deepEqual(run(releasePlanSteps(plan), after).value.released, [11, 13]);
  assert.deepEqual(run(filePlanSteps(plan), after).seen.filter((s) => s.write), []);
  // --json prints the result as pendulum-file-plan/1: each entry's issue, whether this run filed it, and the next command.
  const rec = filePlanRecord(plan, "plan.json", { filed: value.filed, created: value.created, relations: { planned: 3, added: value.relations, missing: 0 } });
  assert.deepEqual(
    rec.objectives.map((o) => [o.key, o.number, o.created, o.draft, o.body.source]),
    [["mod", 10, false, false, "body"], ["db", 11, false, true, "fields"], ["api", 13, true, true, "fields"]],
  );
  assert.equal(rec.objectives[2].url, "https://github.com/o/r/issues/13");
  assert.deepEqual(rec.objectives[2].blockedBy, [{ key: "db", number: 11 }]);
  assert.deepEqual(rec.objectives[2].parent, { key: "mod", number: 10 });
  assert.equal(rec.objectives[1].body.sha256, createHash("sha256").update(planBody("app", plan.objectives[1])).digest("hex"));
  assert.deepEqual(rec.next, [{ why: "start the plan: take Draft off its 2 Objective(s) at once", command: "pendulum file-plan plan.json --release" }]);
  assert.equal(planSummary(rec), "plan app: 3 issue(s), 1 filed now (#13), 2 relation(s) added; Drafts. Start: pendulum file-plan plan.json --release");
});

test("file-plan bodyFile: each body file is checked by file, line and section before any write, and filed as written", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  mkdirSync(join(dir, "bodies"));
  const good = "## Goal\n\nThe sand is lit.\n\n## Acceptance\n\n- `npm test` proves it.\n- **B:** a render shows it.\n\n## Sources\n\n- a link\n";
  writeFileSync(join(dir, "bodies", "sand.md"), good);
  writeFileSync(join(dir, "epic.md"), "The shore, in parts.\n");
  const outside = mkdtempSync(join(tmpdir(), "elsewhere-"));
  writeFileSync(join(outside, "x.md"), good);
  symlinkSync(join(outside, "x.md"), join(dir, "linked.md"));
  const files = {
    "zone.md": `<!-- pendulum:tz America/Los_Angeles -->\n\n${good}`,
    "marker.md": `${good}\n<!-- pendulum-plan:shore:sky -->\n`,
    "nogoal.md": "## Acceptance\n\n- it works\n",
    "emptygoal.md": "## Goal\n\n## Acceptance\n\n- it works\n",
    "indented.md": "## Goal\n\nSky.\n\n## Acceptance\n\n  - indented, so a continuation, not an entry\n```\n- fenced\n```\n",
    "noacc.md": "## Goal\n\nSky.\n",
  };
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
  writeFileSync(join(dir, "latin1.md"), Buffer.concat([Buffer.from("## Goal\n\nok\n"), Buffer.from([0xe9, 0x0a])]));
  const entry = (key, bodyFile, more = {}) => ({ key, title: key, priority: "P1", bodyFile, ...more });
  const plan = {
    plan: "shore",
    objectives: [
      { key: "epic", title: "Shore", objective: false, priority: "P1", bodyFile: "epic.md" },
      entry("sand", "bodies/sand.md", { parent: "epic" }),
      ...Object.keys(files).map((f) => entry(f.replace(".md", ""), f)),
      entry("latin1", "latin1.md"),
      entry("linked", "linked.md"),
      entry("gone", "gone.md"),
      entry("escape", `../${basename(outside)}/x.md`),
    ],
  };
  const planFile = join(dir, "plan.json");
  // The plan's own JSON: a bodyFile replaces goal, acceptance, context and files; a tracking issue takes one text.
  assert.deepEqual(planProblems(plan), []);
  const mixed = planProblems({ ...plan, objectives: [{ ...plan.objectives[0], body: "x" }, { ...plan.objectives[1], goal: "g", files: ["a"] }] });
  assert.deepEqual(mixed.map((p) => [p.key, p.kind]), [["epic", "body-and-file"], ["sand", "fields-and-file"]]);

  const { bodies, problems } = planBodyFiles(plan, planFile);
  const by = Object.groupBy(problems, (p) => p.key);
  assert.deepEqual(Object.keys(by).sort(), ["emptygoal", "escape", "gone", "indented", "latin1", "linked", "marker", "noacc", "nogoal", "zone"]);
  const where = (p) => [p.kind, p.file, p.line, p.section];
  assert.deepEqual(by.zone.map(where), [["zone-line", "zone.md", 1, null]]);
  assert.deepEqual(by.marker.map(where), [["plan-marker", "marker.md", 14, null]]);
  assert.deepEqual(by.nogoal.map(where), [["no-goal", "nogoal.md", null, "Goal"]]);
  assert.deepEqual(by.emptygoal.map(where), [["empty-goal", "emptygoal.md", 1, "Goal"]]);
  assert.deepEqual(by.indented.map(where), [["no-entries", "indented.md", 5, "Acceptance"]]);
  assert.deepEqual(by.noacc.map(where), [["no-acceptance", "noacc.md", null, "Acceptance"]]);
  assert.deepEqual(by.latin1.map(where), [["not-utf8", "latin1.md", 4, null]]);
  assert.deepEqual([...by.linked, ...by.escape, ...by.gone].map((p) => p.kind), ["outside", "outside", "no-file"]);
  assert.ok(problems.every((p) => p.fix));
  assert.equal(problemLine(by.zone[0]), "zone.md:1: a zone line; file-plan writes this machine's zone line above the body itself; fix: delete line 1");
  assert.equal(problemLine(by.indented[0]).split(":").slice(0, 2).join(":"), "indented.md:5 (## Acceptance)");

  // A good file: read as written, its sha256 the file's own, filed under file-plan's zone line with the plan's marker.
  const sand = bodies.get("sand");
  assert.equal(sand.sha256, createHash("sha256").update(good).digest("hex"));
  const zone = "<!-- pendulum:tz UTC -->";
  const clean = { plan: "shore", objectives: plan.objectives.slice(0, 2) };
  const { seen } = run(filePlanSteps(clean, { zone, bodies }), (s) => (s.read === "issues" ? [] : s.read === "issue" ? null : s.write === "issue" ? { number: s.key === "epic" ? 1 : 2, id: 9 } : undefined));
  const filedSand = seen.find((s) => s.key === "sand");
  assert.equal(filedSand.body, `${zone}\n\n${good.trim()}\n\n<!-- pendulum-plan:shore:sand -->\n`);
  assert.deepEqual(bodyTextProblems(filedSand.body.split("\n").slice(2).join("\n")).map((p) => p.kind), ["plan-marker"]);
  assert.equal(seen.find((s) => s.key === "epic").body, `${zone}\n\nThe shore, in parts.\n\n<!-- pendulum-plan:shore:epic -->\n`);
  const rec = filePlanRecord(clean, "plans/shore.json", { checked: true, bodies });
  assert.deepEqual(rec.objectives.map((o) => o.body), [
    { source: "file", path: "epic.md", sha256: bodies.get("epic").sha256 },
    { source: "file", path: "bodies/sand.md", sha256: sand.sha256 },
  ]);

  // GitHub's body limit counts the zone line and marker file-plan adds.
  const long = new Map([["sand", { ...sand, text: "x".repeat(ISSUE_BODY_MAX) }]]);
  const [tooLong] = bodyLengthProblems(clean, long, zone);
  assert.deepEqual([tooLong.key, tooLong.kind, tooLong.file], ["sand", "too-long", "bodies/sand.md"]);
  assert.equal(tooLong.fix, `cut ${planBody("shore", clean.objectives[1], zone, "x".repeat(ISSUE_BODY_MAX)).length - ISSUE_BODY_MAX} characters from bodies/sand.md`);
  assert.deepEqual(bodyLengthProblems(clean, bodies, zone), []);
});

test("file-plan's record names the next command, ready to run, at each step", () => {
  const plan = { plan: "shore", objectives: [{ key: "sky", title: "Sky", priority: "P1", goal: "g", acceptance: ["a"] }, { key: "sea", title: "Sea", priority: "P1", goal: "g", acceptance: ["a"], blockedBy: ["sky"] }] };
  const commands = { file: (extra) => `pendulum file-plan plan.json --repo o/r${extra}`, status: "pendulum status --repo o/r" };
  const draft = (number, blockedBy = 0) => ({ number, url: `https://github.com/o/r/issues/${number}`, labels: ["pendulum:objective", "pendulum:draft"], blockedBy, subIssues: 0 });
  // A plan with a problem: fix it and check again.
  const bad = filePlanRecord(plan, "plan.json", { checked: true, problems: [{ key: "sky", kind: "zone-line", file: "sky.md", line: 1, section: null, problem: "a zone line", fix: "delete line 1" }] }, commands);
  assert.deepEqual(bad.next.map((n) => n.command), ["pendulum file-plan plan.json --repo o/r --check"]);
  assert.equal(bad.schema, "pendulum-file-plan/1");
  // Checked, nothing filed: file it.
  const none = filePlanRecord(plan, "plan.json", { checked: true, relations: { ...relationsOf(plan, new Map()), added: 0 } }, commands);
  assert.deepEqual(none.next.map((n) => n.command), ["pendulum file-plan plan.json --repo o/r"]);
  assert.equal(planSummary(none), "plan shore: 2 issue(s), valid; 0 filed, 0 of 1 relation(s) linked; nothing written. File: pendulum file-plan plan.json --repo o/r");
  // Filed but a relation GitHub does not count: file again, which links it; a release is refused and says the same.
  const short = new Map([["sky", draft(41)], ["sea", draft(42)]]);
  assert.deepEqual(filePlanRecord(plan, "plan.json", { checked: true, filed: short, relations: { ...relationsOf(plan, short), added: 0 } }, commands).next.map((n) => n.command), ["pendulum file-plan plan.json --repo o/r"]);
  const refused = filePlanRecord(plan, "plan.json", { filed: short, relations: { ...relationsOf(plan, short), added: 0 }, problems: [{ key: "sea", kind: "not-filed", file: null, line: null, section: null, problem: "sea: not filed and linked yet", fix: null }], invalid: false }, commands);
  assert.deepEqual(refused.next.map((n) => n.command), ["pendulum file-plan plan.json --repo o/r"]);
  // All filed and linked, still Drafts: release.
  const all = new Map([["sky", draft(41)], ["sea", draft(42, 1)]]);
  const ready = filePlanRecord(plan, "plan.json", { checked: true, filed: all, relations: { ...relationsOf(plan, all), added: 0 } }, commands);
  assert.deepEqual(ready.next.map((n) => n.command), ["pendulum file-plan plan.json --repo o/r --release"]);
  assert.equal(planSummary(ready), "plan shore: 2 issue(s), valid; 2 filed (#41-#42), 1 of 1 relation(s) linked; 2 Draft(s); nothing written. Start: pendulum file-plan plan.json --repo o/r --release");
  // Released: the queue's state.
  const out = filePlanRecord(plan, "plan.json", { filed: all, relations: { ...relationsOf(plan, all), added: 0 }, released: [41, 42] }, commands);
  assert.deepEqual(out.objectives.map((o) => o.draft), [false, false]);
  assert.deepEqual(out.next.map((n) => n.command), ["pendulum status --repo o/r"]);
  assert.equal(planSummary(out), "plan shore: released 2 Objective(s) (#41-#42). Follow: pendulum status --repo o/r");
  assert.equal(numbersText([45, 41, 42, 43, 48]), "#41-#43, #45, #48");
});

test("file-plan: a plan marker quoted in a body never ties an issue to another entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  const fenced = "## Goal\n\nA.\n\n## Acceptance\n\n- it works\n\n```\n<!-- pendulum-plan:shore:other -->\n```\n";
  writeFileSync(join(dir, "a.md"), fenced);
  const plan = { plan: "shore", objectives: [{ key: "a", title: "A", priority: "P1", bodyFile: "a.md" }, { key: "other", title: "Other", priority: "P1", goal: "<!-- pendulum-plan:shore:a --> in the goal", acceptance: ["x"], blockedBy: ["a"] }] };
  // Refused in a body file, a code fence included.
  const { problems } = planBodyFiles(plan, join(dir, "plan.json"));
  assert.deepEqual(problems.map((p) => [p.key, p.kind, p.line]), [["a", "plan-marker", 10]]);
  // An issue's last marker keys it, the one planBody appends below everything it quotes: inline text quoting one names
  // nothing, and notes a person adds below the marker keep it.
  const issues = [
    { number: 1, id: 11, body: planBody("shore", plan.objectives[0], "", fenced), labels: [] },
    { number: 2, id: 12, body: planBody("shore", plan.objectives[1]), labels: [] },
    { number: 3, id: 13, body: `${planBody("shore", plan.objectives[1])}\nA note a person added.\n`, labels: [] },
    { number: 4, id: 14, body: "<!-- pendulum-plan:shore:other -->\r\n", labels: [] },
  ];
  assert.deepEqual([...filedOf("shore", issues.slice(0, 2))].map(([k, f]) => [k, f.number]), [["a", 1], ["other", 2]]);
  assert.deepEqual([...filedOf("shore", issues.slice(2, 3))].map(([k, f]) => [k, f.number]), [["other", 3]]);
  assert.deepEqual([...filedOf("shore", issues.slice(3))].map(([k, f]) => [k, f.number]), [["other", 4]]);
});

test("file-plan: an unreadable body file is a problem with its fix, and --release reads no body file", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  writeFileSync(join(dir, "a.md"), "## Goal\n\nA.\n\n## Acceptance\n\n- it works\n");
  chmodSync(join(dir, "a.md"), 0o000);
  const plan = { plan: "shore", objectives: [{ key: "a", title: "A", priority: "P1", bodyFile: "a.md" }, { key: "b", title: "B", priority: "P1", bodyFile: "moved.md" }] };
  const planFile = join(dir, "plan.json");
  const unreadable = filePlanProblems(plan, planFile).problems.find((p) => p.key === "a");
  if (process.getuid?.() !== 0) assert.deepEqual([unreadable.kind, unreadable.file, Boolean(unreadable.fix)], ["unreadable", "a.md", true]);
  assert.deepEqual(filePlanProblems(plan, planFile).problems.find((p) => p.key === "b").kind, "no-file");
  // A release reads only what is filed: body files moved or unreadable after the filing do not hold it back.
  assert.deepEqual(filePlanProblems(plan, planFile, { release: true }), { bodies: new Map(), problems: [] });
  // The plan's own problems still refuse it.
  assert.deepEqual(filePlanProblems({ ...plan, objectives: [{ ...plan.objectives[0], priority: "P9" }] }, planFile, { release: true }).problems.map((p) => p.kind), ["priority"]);
});

test("#1463: file-plan --check shows the plan's waves by blockedBy alone, its widest wave and its longest chain", () => {
  const o = (key, blockedBy) => ({ key, title: key, goal: "g", acceptance: ["a"], priority: "P2", blockedBy });
  const plan = { plan: "p", objectives: [{ key: "t", title: "t", objective: false, priority: "P2", body: "b" }, o("e", ["d", "c"]), o("a"), o("c", ["a"]), o("b"), o("d", ["b", "a"])] };
  const { shape } = filePlanRecord(plan, "plan.json", { checked: true });
  assert.deepEqual(planProblems({ ...plan, objectives: [...plan.objectives, { ...o("f"), blockedBy: "a" }] }).map((p) => [p.key, p.kind]), [["f", "blocker"]]);
  assert.deepEqual(shape, { waves: [["a", "b"], ["c", "d"], ["e"]], depth: 3, widest: { wave: 1, size: 2 }, chain: ["b", "d", "e"] });
  assert.deepEqual(planShapeLines(shape), ["waves: 3, the widest wave 1 with 2 Objective(s)", "  wave 1: a, b", "  wave 2: c, d", "  wave 3: e", "longest chain: b → d → e"]);
});

test("#1597: an issue filed where Pendulum runs is a draft Objective unless the filer says otherwise", () => {
  const draft = ["P1", "pendulum:objective", "pendulum:draft"];
  assert.deepEqual(filedLabels(["P1"], { runsHere: true }), draft);
  assert.deepEqual(filedLabels(["P1", "pendulum:draft"], { runsHere: true }).toSorted(), draft.toSorted());
  for (const [labels, at] of [[["P1"], { runsHere: true, untracked: true }], [["P1"], { runsHere: false }], [["P1", "pendulum:objective"], { runsHere: true }]]) assert.equal(filedLabels(labels, at), labels);
  assert.ok(untrackedClash(true, labelsGiven(["bug, pendulum:objective"])));
  assert.equal(untrackedClash(true, labelsGiven(["bug"])), null);
  assert.equal(untrackedClash(false, ["pendulum:objective"]), null);
});

test("#1678: an issue filed with the draft label is told with the command that starts it; one filed without it is not", () => {
  const start = "pendulum start 7 --repo acme/app";
  assert.ok(draftNote(["P1", "pendulum:objective", "pendulum:draft"], { start, accepted: true }).includes(`\`${start}\``));
  assert.equal(draftNote(["P1", "pendulum:objective"], { start, accepted: true }), null);
});

test("#1712: a waiting reason is any text a label holds, on a draft or a plain issue and never a started Objective, and a draft without one is listed", () => {
  const fits = "x".repeat(42);
  assert.deepEqual([undefined, "art", fits, " ", `${fits}x`].map((r) => waitingProblem(r) === null), [true, true, true, false, false]);
  assert.equal(waitingLabel(fits).length, 50);
  assert.deepEqual([["pendulum:objective"], ["pendulum:objective", "pendulum:draft"], ["P1"]].map((l) => waitingClash("art", l) === null), [false, true, true]);
  const issue = (number, ...labels) => ({ number, labels: labels.map((name) => ({ name })) });
  assert.deepEqual(unexplained([issue(1, "pendulum:draft"), issue(2, "pendulum:draft", waitingLabel("art")), issue(3, "pendulum:objective"), issue(4, "pendulum:draft", "waiting: art")]).map((i) => i.number), [1]);
});

test("#1750: a plan of several Objectives says whether they are one project, by a parent Objective or its reason; said or not, it is filed", () => {
  const o = (key, more = {}) => ({ key, title: key, priority: "P1", goal: "g", acceptance: ["a"], ...more });
  const plan = (objectives, more = {}) => ({ plan: "p", objectives, ...more });
  const tracker = { key: "t", title: "t", objective: false, priority: "P2", body: "b" };
  const bare = plan([o("a"), o("b")]);
  assert.equal(planStated(bare), false);
  assert.deepEqual(planProblems(bare), []);
  assert.equal(planStated(plan([o("a"), o("b", { parent: "a" })])), true);
  assert.equal(planStated(plan([o("a"), o("b")], { separate: "two unrelated fixes" })), true);
  assert.equal(planStated(plan([o("a"), o("b")], { separate: " " })), false);
  // A tracking issue as parent is no project, and one Objective alone has nothing to say.
  assert.equal(planStated(plan([tracker, o("a", { parent: "t" }), o("b", { parent: "t" })])), false);
  assert.equal(planStated(plan([tracker, o("a", { parent: "t" })])), true);
  const record = filePlanRecord(bare, "plan.json", { checked: true });
  assert.deepEqual([record.project.stated, record.project.command, record.problems], [false, "pendulum file-plan plan.json", []]);
  assert.deepEqual(filePlanRecord(plan([o("a")]), "plan.json", { checked: true }).project, { stated: true, why: null, command: null });
  // What it prints: the summary, and for a plan that does not say it one more line that ends in the command.
  assert.deepEqual([planLines(record).length, planLines(record)[1].endsWith(`: ${record.project.command}`)], [2, true]);
  assert.equal(planLines(filePlanRecord(plan([o("a"), o("b")], { separate: "unrelated" }), "plan.json", { checked: true })).length, 1);
});

test("#1750: file-issue with --parent reads the parent before any write and links the filed issue under it; a refused link leaves it filed", async () => {
  const filed = { number: 9, id: 99 };
  const run = async (parent, answers = {}) => {
    const steps = [];
    const result = await drive(fileIssueSteps({ parent }), (s) => {
      steps.push(s);
      const a = s.read ? answers.parent : s.write === "issue" ? filed : answers.link;
      if (a instanceof Error) throw a;
      return a;
    });
    return { steps, result };
  };
  const objective = { number: 7, state: "open", labels: [{ name: "pendulum:objective" }] };
  const linked = await run(7, { parent: objective });
  assert.deepEqual(linked.steps, [{ read: "issue", number: 7 }, { write: "issue" }, { write: "sub-issue", number: 7, child: 99 }]);
  assert.deepEqual((await run(null)).steps, [{ write: "issue" }]);
  // No such issue, or a pull request: nothing is written.
  for (const parent of [null, { number: 7, pull_request: {} }]) assert.deepEqual(await run(7, { parent }), { steps: [{ read: "issue", number: 7 }], result: { refused: true } });
  const unlinked = (await run(7, { parent: objective, link: new Error("no") })).result;
  assert.deepEqual([unlinked.issue, unlinked.unlinked.message], [filed, "no"]);
  assert.ok(unlinkedNote({ repo: "acme/app", number: 9, parent: 7, id: 99, why: "no" }).includes(parentCommand({ repo: "acme/app", parent: 7, id: 99 })));
  // A parent that is closed, or no Objective, is filed under all the same, and said.
  assert.equal(parentWarning(objective), null);
  for (const p of [{ ...objective, state: "closed" }, { ...objective, labels: [] }]) assert.ok(parentWarning(p));
  assert.ok((await run(7, { parent: { ...objective, labels: ["bug"] } })).result.warning);
});

test("#1750: file-issue takes --parent as a number or none, and an Objective filed without it is told the command that links it", () => {
  assert.deepEqual([parentGiven("12"), parentGiven("none"), parentGiven(undefined)], [{ parent: 12 }, { parent: null }, { unsaid: true }]);
  for (const bad of ["", "0", "-3", "1.5", "#12", "None"]) assert.ok(parentGiven(bad).problem, bad);
  assert.ok(parentNote({ repo: "acme/app", id: 99 }).includes(parentCommand({ repo: "acme/app", id: 99 })));
  assert.equal(parentCommand({ repo: "acme/app", parent: 7, id: 99 }), "gh api -X POST repos/acme/app/issues/7/sub_issues -F sub_issue_id=99");
});
