import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { marker, outsideAcceptance, selectReady } from "../scripts/lib/logic.mjs";
import { compare, compareIn, compareMark, compareNote, compareOutcome, compareQuestion, listOf, projectCardNote, projectHolds } from "../scripts/lib/project.mjs";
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
  const call = async (prompt, schema, label) => {
    seen.push({ label, schema });
    return label === "compare-list" ? { lines: [{ text: "restart", source: "goal", paths: [] }] } : { mine: [], entries: [] };
  };
  const body = "## Goal\nOne way to play.\n\n## Acceptance\n1. a player can start again\n\n## Context\n- no two engines\n";
  // What the first read is given of the issue: everything but its list.
  assert.equal(outsideAcceptance(body), "## Goal\nOne way to play.\n\n## Context\n- no two engines\n");
  const end = await compare({ issue: 7, title: "One way", outside: outsideAcceptance(body), entries: entries.slice(0, 1), children, decisions: [], call, tag: "t" });
  assert.deepEqual(seen.map((c) => c.label), ["compare-list", "compare"]);
  // The comparison is held to the list as it was answered: its lines by number, the parent's entries, its sub-issues.
  const { mine, entries: judged } = seen[1].schema.properties;
  assert.deepEqual([mine.items.properties.line.enum, judged.items.properties.entry.enum, judged.items.properties.issue.enum], [[1], ["1"], [11, null]]);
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
});

test("#1738: only a project's parent is told to prove the whole", () => {
  assert.deepEqual([projectCardNote(0), projectCardNote(3).length > 0], ["", true]);
});
