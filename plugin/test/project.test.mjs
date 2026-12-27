import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blobsAt, childProject, deletedBetween, deletionsHeld, listSha, relistDue, relistFindings, renamedSince, secondCompare } from "../scripts/lib/project-review.mjs";
import { reviewPost } from "../scripts/lib/handoff.mjs";
import { draftOf, groupHolds, groupIn, groupMark, groupNote, groupSha, linkedSets, parentBody as groupParentBody } from "../scripts/lib/project-group.mjs";
import { acceptanceEntries, removalFinding } from "../scripts/lib/logic.mjs";
import { marker, outsideAcceptance, reviewSchema, selectReady } from "../scripts/lib/logic.mjs";
import { compare, compareAsks, compareDue, compareIn, compareMark, compareNote, compareOutcome, compareQuestion, compareSha, heldDeletions, lineStates, linesIn, linesJudged, linesMark, linesNote, listOf, projectCardNote, projectHolds } from "../scripts/lib/project.mjs";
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

const entries = [{ id: "1", text: "a player can start again" }, { id: "2", text: "an author can list choices" }, { id: "3", text: "saved wins replay" }, { id: "4", text: "old limits are gone" }];
const children = [{ number: 11, title: "Start again", state: "open", entries: [{ id: "1", text: "restart" }] }];
const decisions = [{ key: "comment:9", body: "leave the limits out" }];
const linesInOf = (comments, own) => linesIn(comments, 11, own);
const compareShaOf = ({ entries: e, children: c }) => compareSha(e, c.map((number) => ({ number })));

test("#1738: a line of the list has a home only where the comparison names a sub-issue, the repository or a decision", () => {
  const lines = listOf({ lines: [{ text: "restart", source: "goal", paths: ["src/old.mjs", "../no"] }, { text: "hints never spoil", source: "docs/design.md", paths: [] }] });
  const answer = {
    mine: [{ line: 1, entry: "1", decision: null }, { line: 2, entry: null, decision: null }],
    entries: [{ entry: "1", issue: 11, holds: false, decision: null }, { entry: "2", issue: 99, holds: false, decision: null }, { entry: "4", issue: null, holds: false, decision: "comment:9" }],
  };
  const o = compareOutcome({ entries, lines, children, decisions, answer });
  assert.deepEqual([o.homes, o.left, o.holds], [{ 1: 11 }, { 4: "comment:9" }, []]);
  // A sub-issue the parent does not have, and an entry the answer left unjudged, are no home.
  assert.deepEqual(o.uncovered.map((u) => u.entry), ["2", "3"]);
  assert.deepEqual(o.missing.map((m) => m.text), ["hints never spoil"]);
  assert.deepEqual(o.paths, { 1: ["src/old.mjs"] });
  assert.ok(compareQuestion(o));
  assert.equal(compareQuestion({ ...o, uncovered: [], missing: [] }), "");
});

test("#1738: the reader lists what the goal asks before it is shown the project's list or its sub-issues", async () => {
  const seen = [];
  const call = async (prompt, schema, label, { same = false } = {}) => {
    seen.push({ label, schema, same });
    // The follow-up, in the list's own session, adds what one pass dropped.
    if (label === "compare-list-more") return { lines: [{ text: "a small thing a test shows", source: "test", paths: [] }] };
    return label === "compare-list" ? { lines: [{ text: "restart", source: "goal", paths: [] }] } : { mine: [], entries: [] };
  };
  const body = "## Goal\nOne way to play.\n\n## Acceptance\n1. a player can start again\n\n## Context\n- no two engines\n";
  // What the first read is given of the issue: everything but its list.
  assert.equal(outsideAcceptance(body), "## Goal\nOne way to play.\n\n## Context\n- no two engines\n");
  const end = await compare({ issue: 7, title: "One way", outside: outsideAcceptance(body), entries: entries.slice(0, 1), children, decisions: [], call, tag: "t" });
  assert.deepEqual(seen.map((c) => [c.label, c.same]), [["compare-list", false], ["compare-list-more", true], ["compare", false]]);
  // The comparison is held to the list as it was answered, the added line too: its lines by number, the parent's entries, its sub-issues.
  const { mine, entries: judged } = seen[2].schema.properties;
  assert.deepEqual([mine.items.properties.line.enum, judged.items.properties.entry.enum, judged.items.properties.issue.enum], [[1, 2], ["1"], [11, null]]);
  assert.deepEqual(end.outcome.uncovered.map((u) => u.entry), ["1"]);
  // No list, no comparison: the second read is never made on a guess.
  seen.length = 0;
  assert.ok((await compare({ issue: 7, title: "t", outside: "", entries, children, call: async (p) => (seen.push(p), null), tag: "t" })).failed);
  assert.equal(seen.length, 1);
});

test("#1738: a parent with no compare record compares before its sub-issues start, and one already started is never held", () => {
  const parents = [{ number: 7, open: 2, compared: false, children: [11, 12] }, { number: 8, open: 1, compared: true, children: null }];
  const holds = projectHolds({ parents, fresh: (n) => n !== 12 });
  assert.deepEqual([holds.compares, Object.keys(holds.held)], [[7], ["11"]]);
  // Its own start does not wait for the sub-issues it is about to compare.
  const pick = (more) => selectReady({ issues: [objective(7, { sub_issues_summary: { total: 2, completed: 0 }, ...more })], maxConcurrent: 10, dailyUsd: 100 }).ready;
  assert.deepEqual([pick({ compares: true }), pick({})], [[7], []]);
  // One that waits for a person cannot compare by itself: nothing sits still behind it.
  assert.deepEqual(projectHolds({ parents: [{ ...parents[0], stopped: true }] }), { compares: [], held: {} });
  // A parent under a parent that has not compared waits like any sub-issue.
  const nested = projectHolds({ parents: [{ number: 1, open: 1, compared: false, children: [2] }, { number: 2, open: 1, compared: false, children: [3] }] });
  assert.deepEqual(nested.compares, [1]);
});

test("#1738: the compare record is read back from Pendulum's own comment only", () => {
  const o = compareOutcome({ entries, lines: [], children, decisions, answer: { mine: [], entries: [{ entry: "1", issue: 11, holds: false, decision: null }] } });
  const body = `${compareMark(7)}\n${compareNote(o, { sha: "abc", at: "2026-12-27T00:00:00Z", total: 4 })}`;
  const comments = [{ id: 5, user: { login: "someone" }, body }];
  assert.equal(compareIn(comments, 7, () => false), null);
  const read = compareIn(comments, 7, () => true);
  assert.deepEqual([read.id, read.sha, read.homes, read.uncovered], [5, "abc", { 1: 11 }, ["2", "3", "4"]]);
  assert.equal(marker(7, "compare"), compareMark(7));
  // It stands until the list or the sub-issues change; a comment on the parent starts none.
  const made = { entries, children: [11] };
  const record = { ...read, sha: compareShaOf(made) };
  assert.deepEqual([compareDue(null, made), compareDue(record, made), compareDue(record, { ...made, children: [11, 12] }), compareDue(record, { ...made, entries: entries.slice(1) })], [true, false, true, true]);
});

test("#1738: only a project's parent is told to prove the whole", () => {
  assert.deepEqual([projectCardNote(0), projectCardNote(3).length > 0], ["", true]);
});

// A parent as GitHub holds it once compared: line 1's home is #11, line 2 has none, line 3 holds already.
const parentBody = "## Goal\nOne engine.\n\n## Acceptance\n- [ ] a player can start again\n- [ ] an author can list choices\n- [ ] saved wins replay\n";
const compared = { sha: "x", at: "2026-12-26T00:00:00Z", commit: "c0", homes: { 1: 11 }, holds: ["3"], left: {}, paths: { 1: ["old/restart.mjs"], 2: ["old/choices.mjs"] }, uncovered: ["2"], missing: 0 };
const ownAll = () => true;
const parentComments = [{ body: `${compareMark(7)}\n<!-- pendulum:compare ${JSON.stringify(compared)} -->` }];

test("#1738: a sub-issue's review judges the parent's lines it is the home of", async () => {
  const read = { parent: async (n) => (n === 11 ? { number: 7, body: parentBody } : null), comments: async () => parentComments };
  const project = await childProject({ issue: 11, read, own: ownAll });
  assert.deepEqual([project.parent, project.compared, project.lines], [7, true, [{ id: "1", text: "a player can start again" }]]);
  // A parent whose list was never compared: said, never read as "no lines to judge".
  assert.equal((await childProject({ issue: 11, read: { ...read, comments: async () => [] }, own: ownAll })).compared, false);
  assert.equal(await childProject({ issue: 12, read, own: ownAll }), null);
  // The reviewer's answer has a `lines` field only then, each line named by its id.
  assert.deepEqual(reviewSchema({ entries: [], lines: project.lines }).properties.lines.items.properties.line.enum, ["1"]);
  assert.equal("lines" in reviewSchema({ entries: [] }).properties, false);
  // A line it did not judge is not delivered.
  assert.deepEqual(linesJudged({ lines: [{ line: "1", met: true, evidence: "" }] }, ["1", "2"]), { met: ["1"], unmet: ["2"] });
});

test("#1738: a line's state is computed from its sub-issue's record", () => {
  const entries3 = [{ id: "1", text: "a" }, { id: "2", text: "b" }, { id: "3", text: "c" }];
  const state = (children, record = compared) => lineStates({ entries: entries3, record, children }).map((l) => l.state);
  assert.deepEqual(state([{ number: 11, open: true, lines: null }]), ["asked", "none", "true"]);
  assert.deepEqual(state([{ number: 11, open: false, lines: { met: ["1"], unmet: [] } }]), ["proved", "none", "true"]);
  // Closed without the line judged delivered: the line has no home again.
  assert.deepEqual(state([{ number: 11, open: false, lines: { met: [], unmet: ["1"] } }]), ["none", "none", "true"]);
  assert.deepEqual(state([{ number: 11, open: false, lines: null }]), ["none", "none", "true"]);
  assert.deepEqual(state([], { ...compared, left: { 2: "comment:9" } })[1], "left");
  assert.deepEqual(state([], null), ["none", "none", "none"]);
});

test("#1738: only the deletion of a file an open line names is held, under its name now", () => {
  const states = [{ id: "1", text: "a", state: "proved" }, { id: "2", text: "b", state: "asked" }];
  const projects = [{ number: 7, record: compared, states }];
  // Line 2 is open and names old/choices.mjs; line 1 is proved, so its file may go.
  assert.deepEqual(heldDeletions({ deleted: ["old/choices.mjs", "old/restart.mjs", "other.mjs"], projects }), [{ path: "old/choices.mjs", project: 7, line: "2", text: "b" }]);
  // Moved since the list was compared: the deletion of its new name is held.
  assert.deepEqual(heldDeletions({ deleted: ["kept/choices.mjs"], projects, renamed: { "old/choices.mjs": "kept/choices.mjs" } }).map((h) => h.path), ["kept/choices.mjs"]);
  assert.deepEqual(heldDeletions({ deleted: ["old/choices.mjs"], projects: [{ number: 7, record: compared, states: [{ id: "2", text: "b", state: "left" }] }] }), []);
});

test("#1738: a pull request that deletes nothing reads no project, and a held deletion is Pendulum's own finding", async () => {
  const none = { deleted: async () => [], parents: async () => assert.fail("read the projects for a PR that deletes nothing") };
  assert.deepEqual(await deletionsHeld({ read: none, own: ownAll }), []);
  const read = {
    deleted: async () => ["kept/choices.mjs"],
    parents: async () => [{ number: 7, body: parentBody, sub_issues_summary: { total: 1, completed: 0 } }, { number: 8, body: parentBody }],
    comments: async (n) => (n === 7 ? parentComments : []),
    children: async () => [{ number: 11, state: "open" }],
    renamed: async (commit) => (commit === "c0" ? { "old/choices.mjs": "kept/choices.mjs" } : {}),
  };
  const held = await deletionsHeld({ read, own: ownAll });
  assert.deepEqual(held.map((h) => [h.path, h.project, h.line]), [["kept/choices.mjs", 7, "2"]]);
  const diff = "diff --git a/kept/choices.mjs b/kept/choices.mjs\ndeleted file mode 100644\n--- a/kept/choices.mjs\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
  const post = reviewPost({ issue: 12, review: { parsed: true, acceptance: [], comments: [] }, diff, held: held.map((h) => ({ path: h.path, body: "held" })) });
  assert.deepEqual(post.comments.map((c) => [c.path, c.body]), [["kept/choices.mjs", "held"]]);
});

test("#1738: git says which files a branch deletes and which it only moved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pd-project-"));
  const mgit = (args) => new Promise((done) => execFile("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], (e, stdout) => done({ code: e ? 1 : 0, stdout })));
  const sha = async () => (await mgit(["rev-parse", "HEAD"])).stdout.trim();
  try {
    await mgit(["init", "-q"]);
    const text = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
    writeFileSync(join(dir, "moved.mjs"), text);
    writeFileSync(join(dir, "gone.mjs"), `${text}\nother`);
    await mgit(["add", "."]);
    await mgit(["commit", "-qm", "base"]);
    const base = await sha();
    await mgit(["mv", "moved.mjs", "here.mjs"]);
    await mgit(["rm", "-q", "gone.mjs"]);
    await mgit(["commit", "-qm", "move one, delete one"]);
    const head = await sha();
    assert.deepEqual(await deletedBetween(mgit, base, head), ["gone.mjs"]);
    assert.deepEqual(await renamedSince(mgit, base, head), { "moved.mjs": "here.mjs" });
    // What "the old code" is for the second comparison: the deleted file's content at the base.
    const blobs = await blobsAt(mgit, base, ["gone.mjs"]);
    assert.deepEqual([Object.keys(blobs), relistDue({ list: "l", files: blobs }, { list: "l", files: blobs }), relistDue({ list: "l", files: { "gone.mjs": "0" } }, { list: "l", files: blobs })], [["gone.mjs"], false, true]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1738: the lines record is read only from Pendulum's own comment on the sub-issue", () => {
  const note = `${linesMark(11)}\n${linesNote(7, { met: ["1"], unmet: [] })}`;
  const state = (own) => lineStates({ entries: [{ id: "1", text: "a" }], record: compared, children: [{ number: 11, open: false, lines: linesInOf([{ body: note }], own) }] })[0].state;
  assert.deepEqual([state(() => true), state(() => false)], ["proved", "none"]);
});

test("#1738: a project asks once about a line with no home", () => {
  const outcome = { uncovered: [{ id: "2" }], missing: [] };
  assert.deepEqual([compareAsks(outcome, null), compareAsks(outcome, { uncovered: ["2"], missing: 0 }), compareAsks({ uncovered: [{ id: "2" }, { id: "3" }], missing: [] }, { uncovered: ["2"], missing: 0 }), compareAsks({ uncovered: [], missing: ["x"] }, { uncovered: [], missing: 0 })], [true, false, true, true]);
});

test("#1738: linked Objectives with no parent are judged once, and one already started is never held", () => {
  // #1 blocks #2 blocks #3; #4 stands alone; #5 and #6 are linked and #6 is a parent itself.
  const sets = linkedSets([{ number: 1, blockedBy: [] }, { number: 2, blockedBy: [1] }, { number: 3, blockedBy: [2] }, { number: 4, blockedBy: [] }, { number: 5, blockedBy: [6] }, { number: 6, blockedBy: [] }]);
  assert.deepEqual(sets, [[1, 2, 3], [5, 6]]);
  const facts = { 1: { fresh: false }, 2: { fresh: true, ready: true }, 3: { fresh: true, ready: false }, 5: { fresh: true, ready: true }, 6: { fresh: true, ready: true, project: true } };
  const sha = groupSha([1, 2, 3]);
  const holds = (more = {}) => groupHolds({ sets, of: (n) => ({ ...facts[n], ...more[n] }) });
  // #2 is the first that can start: it judges. #3 waits for it; #1 runs already and is not held; a set with a parent is left alone.
  assert.deepEqual([holds().judges, Object.keys(holds().held)], [[{ number: 2, members: [1, 2, 3], sha }], ["3"]]);
  // Named, its stage not ended: not named again, and #3 still waits.
  assert.deepEqual([holds({ 2: { record: { sha, verdict: null } } }).judges, Object.keys(holds({ 2: { record: { sha, verdict: null } } }).held)], [[], ["3"]]);
  // Judged no project: nobody waits. Judged a project: those not started wait for the one answer, then no more.
  assert.deepEqual(holds({ 2: { record: { sha, members: [1, 2, 3, 9], verdict: "none" } } }), { judges: [], held: {} });
  // A member joined since that verdict: the set is judged again.
  assert.deepEqual(holds({ 2: { fresh: false, record: { sha, members: [1, 2], verdict: "none" } } }).judges, []);
  assert.deepEqual(holds({ 2: { record: { sha, members: [1, 2], verdict: "none" } } }).judges.map((j) => j.number), [2]);
  assert.deepEqual(Object.keys(holds({ 2: { fresh: false, record: { sha, verdict: "project" } } }).held), ["3"]);
  assert.deepEqual(holds({ 2: { fresh: false, record: { sha: "an older set", verdict: "project", settled: true } } }), { judges: [], held: {} });
});

test("#1738: a set's record is Pendulum's own, and a draft with no list is no project", () => {
  const draft = { title: "One engine", goal: "Players keep what they have.", lines: ["a player can start again"] };
  const body = `${groupMark(2)}\n${groupNote({ sha: "s", members: [1, 2], verdict: "project", draft })}`;
  assert.deepEqual([groupIn([{ body }], 2, () => true)?.draft, groupIn([{ body }], 2, () => false)], [draft, null]);
  assert.deepEqual([draftOf({ oneGoal: true, ...draft }), draftOf({ oneGoal: true, ...draft, lines: [] }), draftOf({ oneGoal: false, ...draft })], [draft, null, null]);
  // The parent filed from it is an Objective whose acceptance is the list.
  assert.deepEqual(acceptanceEntries(groupParentBody(draft)).map((e) => e.text), draft.lines);
});

test("#1738: a removal of behaviour nothing asks for is a finding, whatever the issue calls the change", () => {
  const removal = { kind: "behaviour", lost: "saved games can no longer be exported", path: "old/export.mjs", asked: null };
  assert.equal(removalFinding(removal).path, "old/export.mjs");
  assert.deepEqual([removalFinding({ ...removal, asked: "project" }), removalFinding({ ...removal, kind: "moved" }), removalFinding({ kind: "none", lost: "", path: null, asked: null }), removalFinding(undefined)], [null, null, null, null]);
  // Every review answers it: the field is required.
  assert.deepEqual(reviewSchema({ entries: [] }).required, ["acceptance", "comments", "removal"]);
});

test("#1738: the second comparison lists what is removed without the project's list, and holds what has no home", async () => {
  const seen = [];
  const call = async (prompt, schema, label) => {
    seen.push({ label, ids: schema.properties.mine?.items.properties.entry.enum ?? null });
    if (label === "relist-more") return null;
    if (label === "relist") return { lines: [{ text: "restart keeps the save", source: "old/restart.test.mjs", paths: [] }, { text: "authors list choices", source: "old/choices.mjs", paths: [] }, { text: "a save can be exported", source: "old/export.mjs", paths: [] }] };
    return { mine: [{ line: 1, entry: "1", issue: null, decision: null }, { line: 2, entry: "2", issue: null, decision: null }, { line: 3, entry: null, issue: null, decision: null }], entries: [] };
  };
  const states = [{ id: "1", state: "asked" }, { id: "2", state: "none" }, { id: "3", state: "true" }];
  const found = await secondCompare({ parent: { number: 7, title: "One engine", body: parentBody }, base: "c0", deleted: ["old/export.mjs"], states, call, tag: "t" });
  // The reader lists before it is shown the list. Line 3 is in no line of the list; line 2 is in one with no home.
  // A follow-up that gives no list adds nothing: the first list stands.
  assert.deepEqual(seen, [{ label: "relist", ids: null }, { label: "relist-more", ids: null }, { label: "relist-compare", ids: ["1", "2", "3", null] }]);
  assert.deepEqual(found.homeless.map((h) => h.text), ["authors list choices", "a save can be exported"]);
  // A sub-issue that asks for the line itself is its home, though the project's list lacks it.
  const asked = await secondCompare({ parent: { number: 7, title: "One engine", body: parentBody }, base: "c0", deleted: ["old/export.mjs"], states, children: [{ number: 12, title: "Export", state: "open", entries: [] }], call: async (p, sc, label) => (label === "relist-more" ? { lines: [] } : label === "relist" ? { lines: [{ text: "a save can be exported", source: "", paths: [] }] } : { mine: [{ line: 1, entry: "2", issue: 12, decision: null }], entries: [] }), tag: "t" });
  assert.deepEqual(asked.homeless, []);
  // One finding a line, each on the deleted file its line names, so each is answered and judged by itself.
  const each = relistFindings(7, [{ text: "a", source: "", paths: ["old/b.mjs", "old/kept.mjs"] }, { text: "b", source: "", paths: [] }], ["old/export.mjs", "old/b.mjs"]);
  assert.deepEqual([each.map((f) => f.path), relistFindings(7, [], ["old/export.mjs"])], [["old/b.mjs", "old/export.mjs"], []]);
  // Once for a project: due again only when its list changes (or the old code, above).
  const made = { list: listSha(parentBody), files: { "old/export.mjs": "b1" } };
  assert.deepEqual([relistDue(null, made), relistDue(made, made), relistDue({ ...made, list: "other" }, made)], [true, false, true]);
});

test("#1738: what the list lacks and a sub-issue asks for is counted, not asked about", () => {
  const lines = listOf({ lines: [{ text: "exports a save", source: "", paths: [] }, { text: "imports a save", source: "", paths: [] }] });
  const answer = { mine: [{ line: 1, entry: null, issue: 11, decision: null }, { line: 2, entry: null, issue: 99, decision: null }], entries: [] };
  const out = compareOutcome({ entries, lines, children, decisions, answer });
  assert.deepEqual([out.unlisted.map((u) => [u.text, u.issue]), out.missing.map((m) => m.text)], [[["exports a save", 11]], ["imports a save"]]);
});
