import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blobsAt, childProject, childState, closedParentLines, compareChildren, deletedBetween, deletionsHeld, lineFacts, listSha, relistDue, relistFindings, renamedSince, secondCompare, waitsOf, wholeStands } from "../scripts/lib/project-review.mjs";
import { reviewPost } from "../scripts/lib/handoff.mjs";
import { dropHeldSecrets, holdSecrets } from "../scripts/lib/inputs.mjs";
import { findingInput, recheckSchema } from "../scripts/lib/finding-check.mjs";
import { readerPick } from "../scripts/lib/choice.mjs";
import { draftOf, groupJudges, groupIn, groupMark, groupNote, linkedSets, parentBody as groupParentBody } from "../scripts/lib/project-group.mjs";
import { toldOf } from "../scripts/lib/status.mjs";
import { Local } from "../scripts/local.mjs";
import { acceptanceEntries, bodyFindings, decideExit, findingLine, personAnswer, removalFinding, reviewBody, setSelf, marker, outsideAcceptance, recordLine, reviewSchema, selectReady } from "../scripts/lib/logic.mjs";
import { closedIn, closedMark, closedNote, otherProjects, compare, homesStand, compareAsks, compareSchema, deletedOfFinding, deletionAtMerge, heldFinding, projectRule, stagePaused, compareDue, compareIn, compareMark, compareNote, compareOutcome, compareQuestion, compareSha, deletionWay, dropBlocker, ownBlockers, saidAtOf, heldDeletions, lineFindings, lineKey, lineOfFinding, lineStates, linesFixed, linesFor, linesIn, linesJudged, linesLeft, linesMark, linesNote, listOf, projectCardNote, projectHolds } from "../scripts/lib/project.mjs";
import { planProblems } from "../scripts/lib/file-plan.mjs";
import { phaseOf, waitingNoteBody, waitingWrites } from "../scripts/lib/waiting-note.mjs";
import { factsOf, prStatus, reconcile } from "../scripts/lib/reconcile.mjs";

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

test("#1962: a parent's comparison carries no build status", () => {
  const issue = objective(7, { sub_issues_summary: { total: 2, completed: 1 } });
  const facts = factsOf({ issue, comments: [], maxParts: 1, lease: { live: true, action: "work", compares: true } });
  assert.equal(prStatus(facts, reconcile(facts)), "");
});

const build = { live: true, action: "work", compares: false };
const pull = { number: 8, state: "open" };

function parentShows({ total, completed, lease, pr, compares, phase = "started", exits = [] }) {
  const issue = objective(7, { sub_issues_summary: { total, completed } });
  const facts = factsOf({ issue, comments: [], maxParts: 1, lease, pr, exits });
  const decision = reconcile(facts);
  const body = waitingNoteBody(7, { phase, blockers: [] });
  const w = waitingWrites({ number: 7, state: decision.state, blockedBy: [], children: facts.issue.children, compares, lease, openPr: pr?.number, comments: [{ id: 1, body }], own: () => true });
  return { phase: phaseOf(w.note?.body ?? body), status: prStatus(facts, decision) };
}

test("#1962: adding a sub-issue during the final build leaves the build running", () => {
  const shown = parentShows({ total: 2, completed: 1, lease: build, pr: pull, compares: true });
  assert.deepEqual(shown, { phase: "started", status: "pendulum:building" });
});

test("#1962: reopening a sub-issue during the final build leaves the build running", () => {
  const shown = parentShows({ total: 1, completed: 0, lease: build, compares: false });
  assert.deepEqual(shown, { phase: "started", status: "pendulum:building" });
});

test("#1962: adding a sub-issue during a send-back keeps the parent started", () => {
  const exits = [{ kind: "delivered", stage: "work", pr: pull.number }];
  const shown = parentShows({ total: 2, completed: 1, lease: build, pr: { ...pull, mergeable_state: "dirty" }, exits, compares: true });
  assert.deepEqual(shown, { phase: "started", status: "pendulum:fixing" });
});

test("#1962: closing the last sub-issue during a comparison starts no build", () => {
  const shown = parentShows({ total: 1, completed: 1, lease: { ...build, compares: true }, phase: "comparing" });
  assert.deepEqual(shown, { phase: "comparing", status: "" });
});

test("#1962: a parent with an open PR waits again for a sub-issue filed for its Question", () => {
  const phaseIn = (state, was, over = {}) => phaseOf(waitingWrites({ number: 7, state, blockedBy: [], children: { open: 1, total: 2 }, openPr: pull.number, comments: [{ id: 1, body: waitingNoteBody(7, { phase: was, blockers: [] }) }], own: () => true, ...over }).note.body);
  assert.equal(phaseIn("Waiting", "started"), "waiting");
  assert.equal(phaseIn("Waiting", "waiting"), "waiting");
  assert.equal(phaseIn("Running", "waiting", { lease: null, compares: true }), "comparing");
});

test("#1962: adding a sub-issue while the parent's PR is open leaves it started between stages", () => {
  const shown = parentShows({ total: 2, completed: 1, pr: { ...pull, draft: true }, exits: [{ kind: "delivered", stage: "work", pr: pull.number }] });
  assert.equal(shown.phase, "started");
});

test("#1962: an unclassified worker leaves the notice and status alone", () => {
  const shown = parentShows({ total: 2, completed: 1, lease: { live: true, action: "work" }, phase: "waiting", compares: true });
  assert.deepEqual(shown, { phase: "waiting", status: null });
});

test("#1962: a Waiting issue without a sub-issue summary gets its Blocked-by notice", () => {
  const facts = factsOf({ issue: objective(7), comments: [], maxParts: 1 });
  const w = waitingWrites({ number: 7, here: HERE, state: "Waiting", blockedBy: [{ number: 8, repo: HERE, state: "open" }], children: facts.issue.children });
  assert.equal(phaseOf(w.note?.body), "waiting");
});

test("#1738: file-plan takes an Objective as the parent of others", () => {
  const entry = (key, more = {}) => ({ key, title: key, goal: "g", acceptance: ["a"], priority: "P1", ...more });
  assert.deepEqual(planProblems({ plan: "p", objectives: [entry("whole"), entry("part", { parent: "whole" })] }), []);
});

const entries = [{ id: "1", text: "a player can start again" }, { id: "2", text: "an author can list choices" }, { id: "3", text: "saved wins replay" }, { id: "4", text: "old limits are gone" }];
const children = [{ number: 11, title: "Start again", state: "open", entries: [{ id: "1", text: "restart" }] }];
const decisions = [{ key: "comment:9", body: "leave the limits out" }];
const [E1, E2, E3, E4] = entries.map((e) => lineKey(e.text));
const linesInOf = (comments, own) => linesIn(comments, 11, own);
const compareShaOf = ({ entries: e, children: c }) => compareSha(e, c.map((number) => ({ number })));

test("#1738: a line of the list has a home only where the comparison names a sub-issue or the repository; no decision drops one", () => {
  const lines = listOf({ lines: [{ text: "restart", source: "goal", paths: ["src/old.mjs", "../no"] }, { text: "hints never spoil", source: "docs/design.md", paths: [] }] });
  const answer = {
    mine: [{ line: 1, entry: "1", decision: null }, { line: 2, entry: null, decision: null }],
    entries: [{ entry: "1", issue: 11, holds: false }, { entry: "2", issue: 99, holds: false }, { entry: "4", issue: null, holds: false, decision: "comment:9" }],
  };
  // The answer has no place to say a decision leaves a line of the list out: a line is dropped by taking it out of the list.
  assert.equal("decision" in compareSchema({ entries, children, decisions, lines }).properties.entries.items.properties, false);
  const o = compareOutcome({ entries, lines, children, decisions, answer });
  // Each line is recorded under its text's key, never its place in the list.
  assert.deepEqual([o.homes, "left" in o, o.holds], [{ [E1]: 11 }, false, []]);
  // A sub-issue the parent does not have, an entry the answer left unjudged and one a decision speaks of are no home.
  assert.deepEqual(o.uncovered.map((u) => u.entry), ["2", "3", "4"]);
  assert.deepEqual(o.missing.map((m) => m.text), ["hints never spoil"]);
  assert.deepEqual(o.paths, { [E1]: ["src/old.mjs"] });
  assert.ok(compareQuestion(o));
  assert.equal(compareQuestion({ ...o, uncovered: [], missing: [] }), "");
});

test("a compare asks about no line that is another open project's or has nothing to build, says so, and cuts no line's text", () => {
  const long = `${"a long thing ".repeat(40)}end`;
  const lines = listOf({ lines: [{ text: "make a world", source: "docs/a.md", paths: [] }, { text: "chance is seeded", source: "goal", paths: [] }, { text: long, source: long, paths: [] }, { text: "unjudged", source: "goal", paths: [] }, { text: "a game runs in a test", source: "docs/a.md", paths: [] }] });
  const others = [{ number: 20, title: "Making", entries: [{ id: "1", text: "worlds can be made" }] }];
  const none = { entry: null, issue: null, decision: null };
  const answer = { mine: [{ line: 1, ...none, project: "20/1", build: true }, { line: 2, ...none, project: null, build: false }, { line: 3, ...none, project: "20/9", build: true, works: "" }, { line: 4, ...none, project: null, build: true, works: "none" }, { line: 5, ...none, project: null, build: true, works: "src/play.mjs" }], entries: [] };
  assert.deepEqual(compareSchema({ entries, children, others, lines }).properties.mine.items.properties.project.enum, ["20/1", null]);
  const o = { ...compareOutcome({ entries, lines, children, others, answer, has: (p) => p === "src/play.mjs" }), uncovered: [] };
  assert.deepEqual(o.works.map((l) => [l.text, l.path]), [["a game runs in a test", "src/play.mjs"]]);
  assert.deepEqual([o.elsewhere.map((l) => l.project), o.rules.map((l) => l.text), o.missing.map((l) => l.text)], [[20], ["chance is seeded"], [long.trim(), "unjudged"]]);
  const [question, note] = [compareQuestion(o), compareNote(o, { sha: "s", at: "t", total: 4 })];
  assert.deepEqual([question, note].map((t) => [t.includes(long), t.includes("make a world"), t.includes("chance is seeded"), t.includes("a game runs in a test")]), [[true, false, false, false], [true, true, true, true]]);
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
  const parents = [{ number: 7, open: 2, compared: false, state: "Queued", children: [11, 12] }, { number: 8, open: 1, compared: true, state: "Queued", children: null }];
  const holds = projectHolds({ parents, fresh: (n) => n !== 12 });
  assert.deepEqual([holds.compares, Object.keys(holds.held)], [[7], ["11"]]);
  // Its own start does not wait for the sub-issues it is about to compare.
  const pick = (more) => selectReady({ issues: [objective(7, { sub_issues_summary: { total: 2, completed: 0 }, ...more })], maxConcurrent: 10, dailyUsd: 100 }).ready;
  assert.deepEqual([pick({ compares: true }), pick({})], [[7], []]);
  // A parent under a parent that has not compared waits like any sub-issue.
  const nested = projectHolds({ parents: [{ number: 1, open: 1, compared: false, state: "Queued", children: [2] }, { number: 2, open: 1, compared: false, state: "Queued", children: [3] }] });
  assert.deepEqual(nested.compares, [1]);
});

test("#1738: the compare record is read back from Pendulum's own comment only", () => {
  const o = compareOutcome({ entries, lines: [], children, decisions, answer: { mine: [], entries: [{ entry: "1", issue: 11, holds: false, decision: null }] } });
  const body = `${compareMark(7)}\n${compareNote(o, { sha: "abc", at: "2026-12-27T00:00:00Z", total: 4 })}`;
  const comments = [{ id: 5, user: { login: "someone" }, body }];
  assert.equal(compareIn(comments, 7, () => false), null);
  const read = compareIn(comments, 7, () => true);
  assert.deepEqual([read.id, read.sha, read.homes, read.uncovered], [5, "abc", { [E1]: 11 }, [E2, E3, E4]]);
  assert.equal(marker(7, "compare"), compareMark(7));
  // It stands until the list or the sub-issues change; a comment on the parent starts none.
  const made = { entries, children: [11] };
  const record = { ...read, sha: compareShaOf(made) };
  assert.deepEqual([compareDue(null, made), compareDue(record, made), compareDue(record, { ...made, children: [11, 12] }), compareDue(record, { ...made, entries: entries.slice(1) })], [true, false, true, true]);
});

test("#1738: only a project's parent is told to prove the whole", () => {
  assert.deepEqual([projectCardNote(0), projectCardNote(3).length > 0], ["", true]);
});

const returned = { parent: 7, met: [], unmet: [E1], why: { [E1]: "restart" } };
const lineComments = (n, lines = returned) => [{ body: `${linesMark(n)}\n${linesNote(7, lines)}` }];

test("#1964: a comparison refuses the closed home and reports what it left", async () => {
  const kids = await compareChildren([{ number: 11, state: "closed" }], { parent: 7, vouched: async () => null, comments: lineComments, own: ownAll });
  const out = compareOutcome({ entries: entries.slice(0, 1), children: kids, answer: { entries: [{ entry: "1", issue: 11 }] } });
  const body = `${compareMark(7)}\n${compareNote(out, { total: 1 })}`;
  const next = compareIn([{ body }], 7, ownAll);
  assert.deepEqual([next.homes, next.uncovered], [{}, [E1]]);
  const question = compareQuestion(compareAsks(out));
  const left = [`#${kids[0].number}`, returned.why[E1]];
  assert.deepEqual(left.filter((value) => !body.includes(value) || !question.includes(value)), []);
});

test("#1964: the parent builds what was left even after a comparison removed the home", async () => {
  const reports = { 11: { ...returned, unmet: [E1, E2, E3] }, 12: { met: [E2], unmet: [] } };
  const kids = await compareChildren([{ number: 11, state: "closed" }, { number: 12, state: "closed" }], { parent: 7, comments: (n) => lineComments(n, reports[n]), own: ownAll });
  const record = { homes: { [E2]: 12, [E3]: 11 } };
  const left = linesLeft({ entries, record, children: kids });
  assert.deepEqual(left, [{ ...entries[0], issue: 11, why: returned.why[E1] }, { ...entries[2], issue: 11, why: "" }]);
  assert.ok(projectCardNote(kids.length, left).includes(JSON.stringify(left)));
  assert.deepEqual(linesLeft({ entries, record: { ...record, holds: [E1] }, children: kids }), left, "a reader who finds the line true already settles nothing");
});

test("#1964: a parent with no commit names the line and its sub-issue in the whole Question", () => {
  const line = { ...entries[0], issue: 11, why: returned.why[E1] };
  const decision = decideExit({ harness: { ok: true }, pr: null, commits: 0, record: { exit: "delivered" }, parent: true, projectLines: [line] });
  assert.deepEqual([decision.whole, ...[line.text, `#${line.issue}`, line.why].map((v) => decision.reason.includes(v))], [true, true, true, true]);
});

test("#1964: the lines record keeps the review's evidence for an unmet line without held secrets", () => {
  const secret = "private-value";
  holdSecrets([secret]);
  try {
    const judged = { met: [], unmet: [E1], why: { [E1]: secret } };
    const body = `${linesMark(11)}\n${linesNote(7, judged)}`;
    assert.deepEqual(linesInOf([{ body }], ownAll).why, { [E1]: "***" });
  } finally {
    dropHeldSecrets();
  }
});

// A parent as GitHub holds it once compared: line 1's home is #11, line 2 has none, line 3 holds already.
const parentBody = "## Goal\nOne engine.\n\n## Acceptance\n- [ ] a player can start again\n- [ ] an author can list choices\n- [ ] saved wins replay\n";
const entries3 = acceptanceEntries(parentBody);
const [K1, K2, K3] = entries3.map((e) => lineKey(e.text));
const compared = { sha: "x", at: "2026-12-26T00:00:00Z", commit: "c0", homes: { [K1]: 11 }, holds: [K3], paths: { [K1]: ["old/restart.mjs"], [K2]: ["old/choices.mjs"] }, uncovered: [K2], missing: 0 };
const HERE = "o/r";
const asParent = (more = {}) => ({ number: 7, title: "One engine", body: parentBody, repository_url: `https://api.github.com/repos/${HERE}`, labels: [{ name: "pendulum:objective" }], ...more });
const projectOf = (read, issue = 11, more = {}) => childProject({ ...more, issue, read: { trusted: async () => true, ...read }, own: ownAll, here: HERE, objectiveLabel: "pendulum:objective" });
const ownAll = () => true;
const parentComments = [{ body: `${compareMark(7)}\n<!-- pendulum:compare ${JSON.stringify(compared)} -->` }];

test("#1738: a sub-issue's review judges the parent's lines it is the home of", async () => {
  const read = { parent: async (n) => (n === 11 ? asParent() : null), comments: async () => parentComments };
  const project = await projectOf(read);
  assert.deepEqual([project.parent, project.compared, project.lines], [7, true, [{ id: "1", key: K1, text: "a player can start again" }]]);
  // A parent whose list was never compared: said, never read as "no lines to judge".
  assert.equal((await projectOf({ ...read, comments: async () => [] })).compared, false);
  assert.equal(await projectOf(read, 12), null);
  // An early part of a split Objective is judged on none: the last one is, with every part in the code (#1777).
  const early = await projectOf(read, 11, { later: true });
  assert.deepEqual([early.compared, early.lines], [true, []]);
  // The reviewer's answer has a `lines` field only then, each line named by its id.
  assert.deepEqual(reviewSchema({ entries: [], lines: project.lines }).properties.lines.items.properties.line.enum, ["1"]);
  assert.equal("lines" in reviewSchema({ entries: [] }).properties, false);
  // A line it did not judge is not delivered.
  const judged = linesJudged({ lines: [{ line: "1", met: true, evidence: "" }] }, [{ id: "1", key: K1 }, { id: "2", key: K2 }]);
  assert.deepEqual([judged.met, judged.unmet], [[K1], [K2]]);
});

test("#1738: a line's state is computed from its sub-issue's record", () => {
  const state = (children, record = compared) => lineStates({ entries: entries3, record, children }).map((l) => l.state);
  assert.deepEqual(state([{ number: 11, open: true, lines: null }]), ["asked", "none", "true"]);
  assert.deepEqual(state([{ number: 11, open: false, lines: { met: [K1], unmet: [] } }]), ["proved", "none", "true"]);
  // Closed as not planned: its record proves nothing.
  assert.deepEqual(state([childState({ number: 11, state: "closed", state_reason: "not_planned" }, { met: [K1], unmet: [] })]), ["none", "none", "true"]);
  // Closed without the line judged delivered: the line has no home again.
  assert.deepEqual(state([{ number: 11, open: false, lines: { met: [], unmet: [K1] } }]), ["none", "none", "true"]);
  assert.deepEqual(state([{ number: 11, open: false, lines: null }]), ["none", "none", "true"]);
  // A record that says a decision left a line out drops nothing: while the line is in the list, it is open.
  assert.deepEqual(state([], { ...compared, left: { [K2]: "comment:9" } })[1], "none");
  assert.deepEqual(state([], null), ["none", "none", "none"]);
});

test("#1738: only the deletion of a file an open line names is held, under its name now", () => {
  const states = [{ id: "1", key: K1, text: "a", state: "proved" }, { id: "2", key: K2, text: "b", state: "asked" }];
  const project = { number: 7, record: compared, states };
  // Line 2 is open and names old/choices.mjs; line 1 is proved, so its file may go.
  assert.deepEqual(heldDeletions({ deleted: ["old/choices.mjs", "old/restart.mjs", "other.mjs"], project }), [{ path: "old/choices.mjs", project: 7, line: "2", key: K2, text: "b", carrier: null }]);
  // The line counts on the very Objective whose pull request deletes the file: that is its delivery, and holds nothing.
  const own2 = { number: 7, record: compared, states: [{ ...states[1], issue: 12 }] };
  assert.deepEqual([heldDeletions({ deleted: ["old/choices.mjs"], project: own2, by: 12 }), heldDeletions({ deleted: ["old/choices.mjs"], project: own2, by: 13 }).length, heldDeletions({ deleted: ["old/choices.mjs"] })], [[], 1, []]);
  // Moved since the list was compared: the deletion of its new name is held.
  assert.deepEqual(heldDeletions({ deleted: ["kept/choices.mjs"], project, renamed: { "old/choices.mjs": "kept/choices.mjs" } }).map((h) => h.path), ["kept/choices.mjs"]);
});

test("#1738: a held deletion waits for the open sibling that carries its line, and is an ordinary finding otherwise", async () => {
  // #12's pull request deletes the file line 1 names; line 1 counts on #11.
  const states = (state) => [{ id: "1", key: K1, text: "a", state, issue: 11 }];
  const held = (state) => heldDeletions({ deleted: ["old/restart.mjs"], project: { number: 7, record: compared, states: states(state) }, by: 12 });
  const way = (state, more = {}) => deletionWay({ held: held(state), issue: 12, ...more });
  const shape = (w) => [w.wait, w.found.length];
  // Its sibling is open: #12 is made to wait for #11, and there is no finding.
  assert.deepEqual(shape(way("asked")), [[11], 0]);
  assert.deepEqual([way("asked", { waits: { 12: [11] } }).already, way("asked").already], [[11], []]);
  // #11 itself waits for #12, directly or through #13: no relation is written, and it is a finding.
  assert.deepEqual([shape(way("asked", { waits: { 11: [12] } })), shape(way("asked", { waits: { 11: [13], 13: [12] } }))], [[[], 1], [[], 1]]);
  // The read of who waits for whom follows a sibling's open blockers and its open sub-issues, of this repository only:
  // #11 is itself a parent, and its sub-issue #13 is blocked by #12.
  const sub = (number, state = "open", repo = HERE) => ({ number, state, repository_url: `https://api.github.com/repos/${repo}` });
  const relations = { 12: [], 11: [{ number: 14, state: "closed" }, { number: 15, state: "open", repo: "o/other" }], 13: [{ number: 12, state: "open", repo: HERE }] };
  const kids = { 11: [sub(13), sub(16, "closed"), sub(17, "open", "o/other")], 13: [] };
  const waits = await waitsOf({ issue: 12, carriers: [11], blockers: async (n) => relations[n], children: async (n) => kids[n], here: HERE });
  assert.deepEqual([waits, shape(way("asked", { waits }))], [{ 12: [], 11: [13], 13: [12] }, [[], 1]]);
  // Nobody open carries it (its sibling closed without delivering it): a finding, with its record for the finding check.
  const [f] = way("none").found.map((h) => heldFinding(h));
  assert.deepEqual([shape(way("none")), f.path, deletedOfFinding(`${findingLine(f.record)}\n${f.body}`)], [[[], 1], "old/restart.mjs", { project: 7, key: K1, path: "old/restart.mjs" }]);
  // Delivered: nothing is held, and the pull request goes on by itself.
  assert.deepEqual(shape(way("proved")), [[], 0]);
  // Before the merge: a sibling that carries the line makes it wait; a held deletion this pass raised no finding for
  // (its own answer commit first made it, or the pass could not read the list) is not merged; one it raised, or none, merges.
  const raised = way("none").found.map((h) => heldFinding(h).record.deleted);
  assert.deepEqual([deletionAtMerge({ way: way("asked") }), deletionAtMerge({ way: way("none") }), deletionAtMerge({ way: way("none"), raised: [{ ...raised[0], path: "other.mjs" }] }), deletionAtMerge({ way: way("none"), raised }), deletionAtMerge({ way: way("proved") })], ["wait", "rerun", "rerun", "merge", "merge"]);
});

test("#1964: an Objective cannot return a line whose file it deletes, even after a rename", async () => {
  const read = {
    parent: async () => asParent(),
    trusted: async () => true,
    comments: async () => parentComments,
    renamed: async () => ({ "old/restart.mjs": "kept/restart.mjs" }),
    deleted: async () => ["kept/restart.mjs"],
  };
  const finding = { id: 1, body: findingLine({ project: K1 }) };
  const items = await lineFacts([finding], { read, own: ownAll, issue: 11, here: HERE, objectiveLabel: "pendulum:objective" });
  assert.deepEqual([items[0].listed, items[0].deletes, recheckSchema(items).properties.findings.items.properties.verdict.enum.includes("returned")], [true, true, false]);
});

test("#1738: the deletion hold reads the deleting Objective's own parent, and no other project", async () => {
  // #7 is the top parent, whose list names old/choices.mjs; #20 is an area under it, with its own list; #21 is #20's sub-issue.
  const area = asParent({ number: 20, body: "## Goal\n\ng\n\n## Acceptance\n\n- [ ] the area's own line\n" });
  const areaRecord = [{ body: `${compareMark(20)}\n<!-- pendulum:compare ${JSON.stringify({ ...compared, homes: {}, paths: {} })} -->` }];
  const reads = (parents, more = {}) => ({
    deleted: async () => ["old/choices.mjs"],
    parent: async (n) => parents[n] ?? null,
    trusted: async () => true,
    comments: async (n) => (n === 7 ? parentComments : n === 20 ? areaRecord : []),
    children: async () => [{ number: 11, state: "open", repository_url: `https://api.github.com/repos/${HERE}` }, { number: 31, state: "open", repository_url: "https://api.github.com/repos/o/other" }],
    renamed: async () => ({}),
    ...more,
  });
  const held = (issue, read) => deletionsHeld({ read, own: ownAll, issue, here: HERE, objectiveLabel: "pendulum:objective" }).then((h) => h.map((x) => [x.path, x.project, x.line, x.carrier]));
  const nested = { 21: area, 20: asParent(), 12: asParent() };
  // A sub-issue of the top parent: the top's line holds its deletion.
  assert.deepEqual(await held(12, reads(nested)), [["old/choices.mjs", 7, "2", null]]);
  // A sub-issue of the area: only the area's list is read, and it names no such file. The top's list holds nothing of it.
  assert.deepEqual(await held(21, reads(nested)), []);
  // The parent's own pull request: it has no parent, so its own list holds nothing of it, and nothing more is read.
  assert.deepEqual(await held(7, reads(nested, { comments: async () => assert.fail("read a list for an Objective with no parent") })), []);
  // A pull request that deletes nothing reads no parent at all.
  assert.deepEqual(await held(12, reads(nested, { deleted: async () => [], parent: async () => assert.fail("read the parent for a PR that deletes nothing") })), []);
  // A held deletion goes up as Pendulum's own finding, its record kept.
  const diff = "diff --git a/old/choices.mjs b/old/choices.mjs\ndeleted file mode 100644\n--- a/old/choices.mjs\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
  const [h] = await deletionsHeld({ read: reads(nested), own: ownAll, issue: 12, here: HERE, objectiveLabel: "pendulum:objective" });
  const post = reviewPost({ issue: 12, review: { parsed: true, acceptance: [], comments: [] }, diff, held: [heldFinding(h)] });
  assert.deepEqual(post.comments.map((c) => [c.path, deletedOfFinding(c.body)?.path ?? c.record?.deleted?.path]), [["old/choices.mjs", "old/choices.mjs"]]);
});

test("#1738: the finding check is told what alone resolves Pendulum's project findings, and no verdict lifts a hold that stands", () => {
  const deletion = `${findingLine({ deleted: { project: 7, key: K1, path: "old/restart.mjs" } })}\nPendulum: this deletes a file`;
  const line = `${findingLine({ project: K1 })}\nPendulum: project #7 counts on this Objective`;
  const rule = (body, facts) => projectRule(body, facts);
  // Each kind has its rule, what Pendulum read changes what the check is told, and any other finding has none.
  assert.equal(new Set([rule(deletion), rule(deletion, { stands: true }), rule(deletion, { stands: false }), rule(line), rule(line, { listed: true }), rule(line, { listed: false }), rule("an ordinary finding"), rule(line, { listed: true, later: true })]).size, 8);
  // On a part before the last the line is not judged yet, whatever the list says (#1777); a deletion is held on any part.
  assert.deepEqual([rule(line, { listed: true, later: true }) === rule(line, { later: true }), rule(deletion, { later: true }) === rule(deletion)], [true, true]);
  assert.equal(rule("an ordinary finding"), "");
  const input = (finding) => findingInput({ repo: HERE, prNumber: 5, finding, reply: "kept", diff: "" }, "t");
  assert.deepEqual([input({ id: 1, body: deletion, stands: true }).includes(rule(deletion, { stands: true })), input({ id: 1, body: line, listed: false }).includes(rule(line, { listed: false })), input({ id: 1, body: line, later: true }).includes(rule(line, { later: true }))], [true, true, true]);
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
  const note = `${linesMark(11)}\n${linesNote(7, { met: [K1], unmet: [] })}`;
  const state = (own) => lineStates({ entries: entries3.slice(0, 1), record: compared, children: [{ number: 11, open: false, lines: linesInOf([{ body: note }], own) }] })[0].state;
  assert.deepEqual([state(() => true), state(() => false)], ["proved", "none"]);
});

// A compare as the worker makes and records it: line 1 asked for by #11, the rest uncovered; read back from its comment.
const asks = (outcome, prior) => compareQuestion(compareAsks(outcome, prior)) !== "";
const comparedNow = (list = entries, more = {}) => {
  const outcome = compareOutcome({ entries: list, lines: [], children, decisions, answer: { mine: [], entries: [{ entry: "1", issue: 11, holds: false, decision: null }] } });
  const record = compareIn([{ id: 5, created_at: "2026-12-27T00:00:00Z", body: `${compareMark(7)}\n${compareNote(outcome, { sha: compareShaOf({ entries: list, children: [11] }), at: "2026-12-27T00:00:00Z", total: list.length, asked: asks(outcome, null), ...more })}` }], 7, ownAll);
  return { outcome, record };
};

test("#1738: a project asks once about a line nothing builds, by the compare's own record", () => {
  const { outcome, record } = comparedNow();
  // The same compare again asks nothing. A line added since is asked about, unless the project asked its Question before:
  // the list then says what a person decided, and a line kept there with no sub-issue is built at the end (#1776).
  const grown = comparedNow([...entries, { id: "5", text: "a new line" }]).outcome;
  const later = { ...record, asked: false };
  assert.deepEqual([asks(outcome, null), asks(outcome, record), asks(grown, later), asks(grown, record), asks(grown, { ...later, settled: true })], [true, false, true, false, false]);
  assert.deepEqual(compareAsks(grown, later).uncovered.map((u) => u.text), ["a new line"], "only the new one is asked about");
  // What the list lacks is known by what it is, not by how many: one thing in place of another is asked about.
  const lacks = (text) => ({ homes: {}, holds: [], paths: {}, uncovered: [], missing: [{ text }] });
  const before = compareIn([{ body: `${compareMark(7)}\n${compareNote(lacks("hints never spoil"), { sha: "s", at: "2026-12-27T00:00:00Z", total: 0 })}` }], 7, ownAll);
  assert.deepEqual([asks(lacks("hints never spoil"), before), asks(lacks("a save can be exported"), before)], [false, true]);
  // The Question carries the lines themselves.
  assert.equal(compareQuestion(outcome).split("\n").filter((l) => /^\d+\. /.test(l)).length, outcome.uncovered.length);
});

test("#1738: a maintainer's answer to the compare's Question makes a compare due while sub-issues are open", () => {
  const { record } = comparedNow();
  const made = { entries, children: [11] };
  assert.equal(record.asked, true);
  assert.deepEqual([compareDue(record, made), compareDue(record, { ...made, saidAt: "2026-12-26T23:00:00Z" }), compareDue(record, { ...made, saidAt: "2026-12-27T00:05:00Z" })], [false, false, true]);
  // A compare that asked nothing reads no comment: none starts one.
  assert.equal(compareDue({ ...record, asked: false }, { ...made, saidAt: "2026-12-27T00:05:00Z" }), false);
});

test("#1738: a parent holds its sub-issues while its compare can start or runs, and the hold shows on the sub-issue", () => {
  const parent = { number: 7, open: 1, compared: false, children: [11] };
  const held = (more) => Object.keys(projectHolds({ parents: [{ ...parent, ...more }] }).held);
  // Queued and free to start, or its compare running: held until the compare's record is there.
  assert.deepEqual([held({ state: "Queued" }), held({ state: "Running" }), held({ state: "Running", compared: true })], [["11"], ["11"], []]);
  // Compared again after its Question was answered (#1776): lines added, or taken out where no sub-issue asked for them,
  // hold nothing. A line a sub-issue builds that was reworded does.
  const again = (list) => held({ state: "Queued", homes: homesStand({ homes: { [E1]: 11 } }, list) });
  assert.deepEqual([again([entries[0], { id: "9", text: "a new line" }]), again([{ ...entries[0], text: "reworded" }])], [[], ["11"]]);
  // A compare paused on a usage limit holds nobody meanwhile; one whose stage holds its lease is running.
  const tick = (decision) => held({ state: "Running", paused: stagePaused(decision) });
  assert.deepEqual([tick({ state: "Running", action: "wait", event: "usage-limit" }), tick({ state: "Running", action: "wait", event: "lease" }), tick({ state: "Running", action: "nothing" })], [[], ["11"], ["11"]]);
  // One that cannot start (Blocked, asking, waiting on a blocker of its own, refused a start) holds nobody.
  assert.deepEqual([held({ state: "Blocked" }), held({ state: "Question" }), held({ state: "Queued", blocked: 1 }), held({ state: "Queued", refused: true })], [[], [], [], []]);
  // The held sub-issue names its parent as what it waits on: a label and a comment, as any wait.
  const child = { number: 11, here: HERE, state: "Waiting", children: { open: 0, total: 0 }, own: ownAll };
  const w = waitingWrites({ ...child, blockedBy: [{ number: 7, repo: HERE, state: "open", title: "One engine", labels: [], compares: true }] });
  assert.deepEqual([w.want, w.note?.id], [["pendulum:after:7"], null]);
  assert.ok(w.note.body.length > 0);
  // The parent's own state is not in it: a change of that is no edit of every sub-issue (#1776).
  const next = waitingWrites({ ...child, blockedBy: [{ number: 7, repo: HERE, state: "open", title: "One engine", labels: ["pendulum:running"], compares: true }], comments: [{ id: 1, body: w.note.body }] });
  assert.deepEqual(next, { want: w.want, note: null });
});

test("#1738: a blocker between a parent and its own sub-issue is refused at filing, and starts no stage while it is on GitHub", () => {
  const plan = (kid, whole, more = []) => ({ plan: "p", objectives: [{ key: "whole", title: "W", goal: "g", acceptance: ["a"], priority: "P1", ...whole }, { key: "kid", title: "K", goal: "g", acceptance: ["a"], priority: "P1", parent: "whole", ...kid }, ...more] });
  const kinds = (p) => planProblems(p).map((x) => x.kind);
  // Directly, either way round, or through another Objective: each is a cycle, since a parent waits for its sub-issues.
  const other = { key: "other", title: "O", goal: "g", acceptance: ["a"], priority: "P1", blockedBy: ["whole"] };
  assert.deepEqual([kinds(plan({}, {})), kinds(plan({ blockedBy: ["whole"] }, {})), kinds(plan({}, { blockedBy: ["kid"] })), kinds(plan({ blockedBy: ["other"] }, {}, [other])), kinds(plan({}, {}, [other]))], [[], ["blocker"], ["blocker"], ["blocker"], []]);
  // Filed by hand all the same. As the loop lists them: the parent compares first, its sub-issue is Queued, each blocked by the other.
  const listed = () => [objective(7, { sub_issues_summary: { total: 1, completed: 0 }, compares: true, blockedBy: [{ number: 11, state: "open" }], issue_dependencies_summary: { total_blocked_by: 1 } }), objective(11, { blockedBy: [{ number: 7, state: "open" }, { number: 3, state: "closed" }], issue_dependencies_summary: { total_blocked_by: 2 } })];
  const by = (issues) => new Map(issues.map((i) => [i.number, i]));
  const pick = (issues, held = {}) => selectReady({ issues, held, maxConcurrent: 10, dailyUsd: 100 }).ready;
  const still = listed();
  assert.deepEqual(ownBlockers({ number: 7, children: [11] }, by(still), HERE), [{ issue: 7, blocker: 11 }, { issue: 11, blocker: 7 }]);
  // While the relation is still on GitHub, nothing starts: a stage would stop on it at once.
  assert.deepEqual(pick(still), []);
  // Removed there, then from the loop's copy: the parent's compare starts, and the sub-issue waits only for that.
  const freed = listed();
  for (const d of ownBlockers({ number: 7, children: [11] }, by(freed), HERE)) dropBlocker(by(freed).get(d.issue), d.blocker);
  assert.deepEqual([pick(freed, { 11: "its project #7 is compared with its goal first" }), pick(freed), ownBlockers({ number: 7, children: [11] }, by(freed), HERE)], [[7], [7, 11], []]);
});

test("#1738: a maintainer's answer brings the compare again, also where Pendulum writes as that maintainer", () => {
  const { record } = comparedNow();
  const made = { entries, children: [11] };
  // The local route: Pendulum's own login is the maintainer's. A comment with Pendulum's marker is Pendulum's, one without is the person's.
  setSelf("kirk");
  try {
    const by = (body, at = "2026-12-27T00:05:00Z") => ({ user: { login: "kirk" }, author_association: "OWNER", created_at: at, body });
    const due = (comments) => compareDue(record, { ...made, saidAt: saidAtOf(comments, personAnswer) });
    assert.deepEqual([due([by("<!-- pendulum:7:question -->\nQuestion (work): 3 things")]), due([by("Leave the limits out.")]), due([by("Leave the limits out.", "2026-12-26T23:00:00Z")])], [false, true, false]);
  } finally {
    setSelf(null);
  }
});

test("#1738: only a parent of this repository that is an Objective is a project", async () => {
  const unread = { comments: async () => assert.fail("read a plain parent's comments"), trusted: async () => assert.fail("checked a plain parent's author") };
  assert.equal(await projectOf({ ...unread, parent: async () => asParent({ labels: [{ name: "tracking" }] }) }), null);
  assert.equal(await projectOf({ ...unread, parent: async () => asParent({ repository_url: "https://api.github.com/repos/o/other" }) }), null);
  // An Objective Pendulum may not act on is none either: no line of it reaches a reviewer.
  assert.equal(await projectOf({ parent: async () => asParent(), comments: async () => parentComments, trusted: async () => false }), null);
});

test("#1738: a line fixed in the answer pass is delivered once its finding is settled as fixed", () => {
  const lines = linesFor(11, compared, entries3);
  const judged = linesJudged({ lines: [{ line: "1", met: false, evidence: "restart loses the save" }] }, lines);
  // Its finding goes up as Pendulum's own; GitHub takes no line for it, so it stands in the review's body, with the line's key.
  const post = reviewPost({ issue: 11, review: { parsed: true, acceptance: [], comments: [] }, diff: "", held: lineFindings(7, lines, judged) });
  const found = bodyFindings(reviewBody(post.body, post.comments));
  assert.deepEqual(found.map((f) => lineOfFinding(f.body)), [K1]);
  const state = (record) => lineStates({ entries: entries3, record: compared, children: [{ number: 11, open: false, lines: record }] })[0].state;
  const before = { parent: 7, met: judged.met, unmet: judged.unmet };
  const fixed = (id) => linesFixed(before, found, { resolved: [id], verdicts: [{ id, verdict: "fixed" }] });
  assert.deepEqual([state(before), state(fixed(found[0].id)), state(fixed("another"))], ["none", "proved", "none"]);
});

test("#1738: a record is the line's, not its place's: an edited list leaves no line proved by another's record", () => {
  const children11 = [{ number: 11, open: false, lines: { met: [K1], unmet: [] } }];
  // Line 1 is taken out: the undelivered line 2 now stands first, and is still open.
  const cut = lineStates({ entries: entries3.slice(1).map((e, i) => ({ ...e, id: String(i + 1) })), record: compared, children: children11 });
  assert.deepEqual(cut.map((l) => [l.id, l.state]), [["1", "none"], ["2", "true"]]);
  // A reworded line has no record.
  assert.equal(lineStates({ entries: [{ id: "1", text: "a player can start again, and keeps the save" }], record: compared, children: children11 })[0].state, "none");
  assert.deepEqual(heldDeletions({ deleted: ["old/choices.mjs"], project: { number: 7, record: compared, states: cut } }).map((h) => [h.path, h.line]), [["old/choices.mjs", "1"]]);
  // Taken out of the list, a line holds no file any more.
  assert.deepEqual(heldDeletions({ deleted: ["old/choices.mjs"], project: { number: 7, record: compared, states: lineStates({ entries: entries3.slice(0, 1), record: compared, children: children11 }) } }), []);
});

test("#1738: linked Objectives with no parent are read once, as a notice", () => {
  // #1 blocks #2 blocks #3; #4 stands alone; #5 and #6 are linked and #6 is a parent itself.
  const sets = linkedSets([{ number: 1, blockedBy: [] }, { number: 2, blockedBy: [1] }, { number: 3, blockedBy: [2] }, { number: 4, blockedBy: [] }, { number: 5, blockedBy: [6] }, { number: 6, blockedBy: [] }]);
  assert.deepEqual(sets, [[1, 2, 3], [5, 6]]);
  const facts = { 1: { fresh: false }, 2: { fresh: true, ready: true }, 3: { fresh: true, ready: false }, 5: { fresh: true, ready: true }, 6: { fresh: true, ready: true, project: true } };
  const judges = (more = {}) => groupJudges({ sets, of: (n) => ({ ...facts[n], ...more[n] }) });
  // #2 is the first that can start: it judges. A set with a parent among it is left alone.
  assert.deepEqual(judges(), [{ number: 2, members: [1, 2, 3] }]);
  // A record on any member, whatever it says and whoever closed or joined since: the set is never read again.
  for (const record of [{ members: [1, 2, 3], verdict: null }, { members: [1, 2], verdict: "none" }, { members: [1, 2, 3, 9], verdict: "project", judge: 9 }]) assert.deepEqual([judges({ 2: { record } }), judges({ 1: { record } })], [[], []]);
});

test("#1738: a set read as one goal is told on its judge, with the parent's draft, and on every member by record", () => {
  const draft = { title: "One engine", goal: "Players keep what they have.", lines: ["a player can start again"] };
  const note = (on) => `${groupMark(on)}\n${groupNote({ members: [1, 2], verdict: "project", judge: 2, on, draft })}`;
  assert.deepEqual([groupIn([{ body: note(2) }], 2, () => true), groupIn([{ body: note(1) }], 1, () => true), groupIn([{ body: note(2) }], 2, () => false)], [{ members: [1, 2], verdict: "project", judge: 2 }, { members: [1, 2], verdict: "project", judge: 2 }, null]);
  // The draft is the judge's comment alone, as the parent's text: an Objective whose acceptance is the list.
  const text = groupParentBody(draft).trimEnd();
  assert.deepEqual([note(2).includes(text), note(1).includes(text), acceptanceEntries(text).map((e) => e.text)], [true, false, draft.lines]);
  assert.deepEqual([draftOf({ oneGoal: true, ...draft }), draftOf({ oneGoal: true, ...draft, lines: [] }), draftOf({ oneGoal: false, ...draft })], [draft, null, null]);
  // `pendulum status` names it from any member's record; a set read as none says nothing.
  assert.deepEqual([toldOf([{ body: note(1) }], 1, () => true), toldOf([{ body: `${groupMark(1)}\n${groupNote({ members: [1, 2], verdict: "none" })}` }], 1, () => true), toldOf({ unknown: "x" }, 1, () => true)], [{ members: [1, 2], judge: 2 }, null, null]);
});

test("#1738: a removal of behaviour nothing asks for is a finding, whatever the issue calls the change", () => {
  const removal = { kind: "behaviour", lost: "saved games can no longer be exported", path: "old/export.mjs", asked: null };
  assert.equal(removalFinding(removal).path, "old/export.mjs");
  assert.deepEqual([removalFinding({ ...removal, asked: "project" }), removalFinding({ ...removal, kind: "moved" }), removalFinding({ kind: "none", lost: "", path: null, asked: null }), removalFinding(undefined)], [null, null, null, null]);
  // Every review answers it: the field is required.
  assert.deepEqual(reviewSchema({ entries: [] }).required, ["acceptance", "comments", "removal"]);
});

test("#1964: a second comparison cannot count a returned line as covered by the piece that returned it", async () => {
  const parent = { number: 7, body: parentBody };
  const line = { text: entries3[0].text, source: "old", paths: [] };
  const child = { ...children[0], state: "closed", lines: { parent: 7, unmet: [K1] } };
  const call = async (prompt, schema, label) => {
    if (label === "relist") return { lines: [line] };
    if (label === "relist-more") return null;
    return { mine: [{ line: 1, entry: "1", issue: child.number }], entries: [] };
  };
  const result = await secondCompare({ parent, children: [child], deleted: ["old"], call });
  assert.deepEqual(result.homeless, [line]);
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
  // A line that was only read as already true, while the files now deleted were there, has no home here.
  const onlyOld = await secondCompare({ parent: { number: 7, title: "One engine", body: parentBody }, base: "c0", deleted: ["old/replay.mjs"], states, call: async (p, sc, label) => (label === "relist-more" ? null : label === "relist" ? { lines: [{ text: "saved wins replay", source: "old/replay.mjs", paths: ["old/replay.mjs"] }] } : { mine: [{ line: 1, entry: "3", issue: null, decision: null }], entries: [] }), tag: "t" });
  assert.deepEqual(onlyOld.homeless.map((h) => h.text), ["saved wins replay"]);
  const found = await secondCompare({ parent: { number: 7, title: "One engine", body: parentBody }, base: "c0", deleted: ["old/export.mjs"], states, call, tag: "t" });
  // The reader lists before it is shown the list. Line 3 is in no line of the list; line 2 is in one with no home.
  // A follow-up that gives no list adds nothing: the first list stands.
  assert.deepEqual(seen, [{ label: "relist", ids: null }, { label: "relist-more", ids: null }, { label: "relist-compare", ids: ["1", "2", "3", null] }]);
  assert.deepEqual(found.homeless.map((h) => h.text), ["authors list choices", "a save can be exported"]);
  // A sub-issue that asks for the line itself is its home, though the project's list lacks it.
  const asked = await secondCompare({ parent: { number: 7, title: "One engine", body: parentBody }, base: "c0", deleted: ["old/export.mjs"], states, children: [{ number: 12, title: "Export", state: "open", entries: [] }], call: async (p, sc, label) => (label === "relist-more" ? { lines: [] } : label === "relist" ? { lines: [{ text: "a save can be exported", source: "", paths: [] }] } : { mine: [{ line: 1, entry: "2", issue: 12, decision: null }], entries: [] }), tag: "t" });
  assert.deepEqual(asked.homeless, []);
  // A limit is nothing to build, but it is there today: its removal is found too.
  const limit = await secondCompare({ parent: { number: 7, title: "One engine", body: parentBody }, base: "c0", deleted: ["old/lock.mjs"], states, call: async (p, sc, label) => (label === "relist-more" ? null : label === "relist" ? { lines: [{ text: "a second server on one save is refused", source: "", paths: [] }] } : { mine: [{ line: 1, entry: null, issue: null, decision: null, project: null, build: false }], entries: [] }), tag: "t" });
  assert.deepEqual(limit.homeless.map((h) => h.text), ["a second server on one save is refused"]);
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

test("#1738: the local loop prepares the reviewer for a parent's compare, as it does for a review", async () => {
  // A work stage of #8 on Claude Code, the reviewer on Codex (the default, ready here), over the issue as GitHub lists it.
  const prepared = async (issue) => {
    const loop = Object.assign(Object.create(Local.prototype), { repo: { full: HERE }, repoFull: HERE, opts: {}, auto: false, harness: "claude" });
    Object.assign(loop, { baseEnv: () => ({ PENDULUM_HARNESS: "claude" }), harnessReady: () => [], accountFor: (h) => ({ name: `${h}-main` }), pinFor: async () => ({}), pinClear: () => {}, reviewerAccount: (h) => ({ account: { name: `${h}-main` }, held: null, subscription: true }) });
    loop.trustRead = { prime: async () => {}, issue: async () => ({ labels: [{ name: "pendulum:objective" }], ...issue }) };
    const runs = await loop.harnessFor(8, { stage: "work" });
    return [runs.ok, runs.harness, runs.reviewer?.harness ?? null];
  };
  assert.deepEqual([await prepared({ sub_issues_summary: { total: 2, completed: 1 } }), await prepared({ sub_issues_summary: { total: 2, completed: 2 } }), await prepared({})], [[true, "claude", "codex"], [true, "claude", null], [true, "claude", null]]);
});

test("#1738: the compare reads on the reviewer's harness also where that harness signs in by its own login file", () => {
  const work = { harness: "codex", model: "the work harness's reviewer model", effort: "medium" };
  const chosen = { harness: "claude", model: "the reviewer's model", effort: "high" };
  const pick = (o) => (({ harness, model, cred }) => [harness, model, cred])(readerPick({ work, ...o }));
  // A login file: the credential read is an empty env, and the reviewer's harness reads all the same.
  assert.deepEqual([pick({ chosen, cred: { env: {} } }), pick({ chosen, cred: { env: { KEY: "k" } } })], [["claude", chosen.model, {}], ["claude", chosen.model, { KEY: "k" }]]);
  // Only a credential that could not be read, or a harness this stage was not prepared for, falls back: to the work harness's reviewer model.
  assert.deepEqual([pick({ chosen, cred: { failed: "no login" } }), pick({ chosen: null })], [["codex", work.model, null], ["codex", work.model, null]]);
  // The same harness: the reviewer's model, and no credential of its own.
  assert.deepEqual(pick({ chosen: { ...chosen, harness: "codex" } }), ["codex", chosen.model, null]);
});

test("#1750: a parent closed with lines not proved is told which, once a close; one its own merge closed, or never compared, is not", async () => {
  const body = "## Goal\ng\n\n## Acceptance\n- [ ] one works\n- [ ] two works for @someone\n- [ ] three works\n";
  const [k1, k2, k3] = acceptanceEntries(body).map((e) => lineKey(e.text));
  const own = () => true;
  const compared = { body: `${compareMark(7)}\n${recordLine("compare", { sha: "s", homes: { [k1]: 11, [k2]: 12, [k3]: 13 }, holds: [] })}` };
  const kid = (number, state) => ({ number, state, repository_url: "https://api.github.com/repos/o/r" });
  const merged = { pr: { number: 70, merged_at: "2026-12-27T01:00:00Z" } };
  const reads = [];
  const read = (closing) => ({
    children: async () => [kid(11, "closed"), kid(12, "open"), kid(13, "closed"), kid(14, "closed")],
    comments: async (n) => (reads.push(n), [{ body: `${linesMark(n)}\n${linesNote(7, { met: [k1], unmet: [k3] })}` }]),
    closing: async () => closing,
  });
  const ask = (comments, closing = { pr: null }, closed_at = "2026-12-27T02:00:00Z") => closedParentLines({ issue: { number: 7, body, closed_at }, comments, read: read(closing), own, here: "o/r" });
  const open = await ask([compared]);
  assert.deepEqual(open.map((l) => [l.key, l.state, l.issue]), [[k2, "asked", 12], [k3, "none", 13]]);
  // Only the closed sub-issues a line counts on are read.
  assert.deepEqual(reads.splice(0), [11, 13]);
  // Its own merge closed it: nothing is said, and no sub-issue is read. A merge that new work followed, or that the
  // issue was reopened after, closed nothing now.
  assert.equal(await ask([compared], merged), null);
  assert.deepEqual(reads.splice(0), []);
  assert.equal((await ask([compared], { ...merged, followed: [70] })).length, 2);
  assert.equal((await ask([compared], { ...merged, reopened: ["2026-12-27T01:30:00Z"] })).length, 2);
  assert.equal(await ask([compared], { ...merged, reopened: ["2026-12-27T00:30:00Z"] }), null);
  // Closed as its own Question asked (#1780): the person said the project is done.
  assert.equal(await ask([compared], { pr: null, whole: true }), null);
  assert.equal(await ask([]), null);
  // The comment names this close: said once for it, and anew for a later close. Its record holds no line's text, and
  // the text it shows went through the caller's `plain`.
  const note = closedNote(open, { closed: "2026-12-27T02:00:00Z", plain: (t) => t.replace("@", "") });
  const said = { body: `${closedMark(7)}\n${note}` };
  assert.equal(await ask([compared, said]), null);
  assert.equal((await ask([compared, said], { pr: null }, "2026-12-28T02:00:00Z")).length, 2);
  assert.deepEqual(closedIn([said], 7, own, "2026-12-27T02:00:00Z"), [{ id: "2", key: k2, state: "asked", issue: 12 }, { id: "3", key: k3, state: "none", issue: 13 }]);
  assert.equal(closedIn([said], 7, own, "2026-12-28T02:00:00Z"), null);
  assert.deepEqual([note.includes("@someone"), note.split("two works").length - 1, note.includes("#13")], [false, 1, true]);
});

test("#1773: a project it is part of is no other project, at any depth, and neither is its own sub-issue", () => {
  const up = (n) => (n ? `https://api.github.com/repos/o/r/issues/${n}` : null);
  const project = (number, parent = null) => ({ number, parent_issue_url: up(parent), sub_issues_summary: { total: 2 } });
  const open = [project(1), project(2, 1), project(3, 2), project(4, 3), project(9), { number: 10, sub_issues_summary: { total: 0 } }];
  assert.deepEqual(otherProjects({ issue: open[2], open, children: [{ number: 4 }] }).map((i) => i.number), [9]);
  assert.deepEqual(otherProjects({ issue: open[4], open }).map((i) => i.number), [1, 2, 3, 4]);
});

test("#1773: a comparison's comment keeps its record and GitHub's size limit, however much it lists", () => {
  const many = Array.from({ length: 400 }, (_, i) => ({ text: `${i} ${"é".repeat(300)}`, source: "" }));
  const outcome = { homes: {}, holds: [], paths: {}, uncovered: [], missing: many, unlisted: [], elsewhere: many.map((m) => ({ ...m, project: 5, line: 1 })), rules: [] };
  const note = `${compareMark(7)}\n${compareNote(outcome, { sha: "s", at: "2026-01-01T00:00:00Z", total: 3 })}`;
  assert.equal(Buffer.byteLength(note) <= 65_536, true);
  assert.equal(compareIn([{ body: note }], 7, () => true)?.missing.length, 400);
});

test("#1780: closing a project answers whether it is done, until it has more to build", () => {
  const after = (...since) => wholeStands([{ kind: "question", whole: true }, ...since]);
  const quiet = [[], [{ kind: "answered" }, { kind: "stopped" }], [{ kind: "paused" }], [{ kind: "waiting", event: "account" }], [{ kind: "question", whole: true }]];
  const more = [[{ kind: "waiting", event: "sub-issues" }], [{ kind: "delivered" }, { kind: "stopped" }], [{ kind: "blocked" }], [{ kind: "question" }]];
  assert.deepEqual([quiet.map((s) => after(...s)), more.map((s) => after(...s)), wholeStands(null)], [quiet.map(() => true), more.map(() => false), false]);
});
