// lib/phases.mjs: a run's minutes by phase, and which runs did work, from the records Pendulum writes on its progress
// comment (the ledger, steps and spend lines), never from its display lines. Invented comments; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ledgerCut, ledgerMarker, spendMarker } from "../../plugin/scripts/lib/logic.mjs";
import { stepsMarker, stepsRecord } from "../../plugin/scripts/lib/objective-time.mjs";
import { pendulumActivity } from "../lib/objective.mjs";
import { dispatchLatency, lastWrite, phaseMinutes, setupSeconds } from "../lib/phases.mjs";

const N = 42;
const T0 = Date.parse("2031-03-02T01:00:00Z");
const t = (min) => T0 + min * 60_000;
const iso = (min) => new Date(t(min)).toISOString();
const pass = (label, from, to) => ({ label, started: iso(from), ended: iso(to), usd: 0.1, usdUnknown: 0, usdUnknownWhy: [], billing: "api", usdByBilling: { api: 0.1 }, tokens: { input: 1, output: 1, cached: 0, written: 0 } });
const progress = (key, from, to, lines, tail) => ({ id: key, user: { login: "app[bot]", type: "Bot" }, created_at: iso(from), updated_at: iso(to), body: [`<!-- pendulum:${N}:progress:work:${key} -->`, ...lines, ...tail].join("\n") });

test("phase minutes come from a run's ledger and steps lines: its clone, setup, passes, waits on checks and their overlap; its display lines decide nothing", () => {
  // Display lines that say the opposite of the records: a reworded line moves no minute.
  const lines = ["- 01:00Z harness reviewer rebase", "- 01:30Z waiting for required checks", "- 01:50Z exit: skipped"];
  const steps = stepsRecord([[t(0), "a line", { step: "setup", first: true, start: t(-2), end: t(0) }], [t(20), "a line", { step: "ci", wait: true, end: t(35) }]], [{ command: "npm test", start: t(12), end: t(20), ok: true }], t(0));
  const c = progress(1, 0, 50, lines, [ledgerMarker([pass("work-1", 5, 12), pass("validation-fix-1", 30, 40)], { model: "claude-opus-5-5", published: ["claude-opus-5-5"] }), stepsMarker(steps)]);
  const p = phaseMinutes([c], N);
  assert.deepEqual([p.firstSetupMinutes, p.setupMinutes, p.modelMinutes, p.ciWaitMinutes, p.overlapMinutes, p.otherMinutes], [2, 5, 12, 10, 5, 10]);
  assert.deepEqual(phaseMinutes([progress(2, 0, 50, lines, [])], N).modelMinutes, null);
});

test("a run whose ledger line was cut for size counts no model minutes and is counted in cutRuns, which a whole ledger is not", () => {
  const steps = stepsMarker(stepsRecord([[t(20), "a line", { step: "ci", wait: true, end: t(35) }]], [], t(0)));
  const cut = phaseMinutes([progress(6, 0, 50, [], [ledgerCut(40, "over the bound"), steps])], N);
  const whole = phaseMinutes([progress(7, 0, 50, [], [ledgerMarker([pass("work-1", 5, 12)], { model: "claude-opus-5-5", published: ["claude-opus-5-5"] }), steps])], N);
  assert.deepEqual([cut.modelMinutes, cut.cutRuns, whole.modelMinutes, whole.cutRuns], [0, 1, 7, 0]);
});

test("a run whose spend line records it skipped with no harness pass did no work; one that only says so in a display line did", () => {
  const skipped = progress(3, 0, 1, ["- 01:00Z install"], [spendMarker(0, { exit: "skipped", noPass: true })]);
  const worked = progress(4, 2, 9, ["- 01:02Z exit: skipped"], [spendMarker(0.2, { exit: "delivered" })]);
  assert.deepEqual([skipped, worked].map((c) => setupSeconds({ issueComments: [c], usage: [] }, N).runs.length), [0, 1]);
  // A pick a person's stop met before its stage began ends `stopped` with no pass (#1326): no work either.
  const stopped = progress(5, 0, 1, [], [spendMarker(0, { exit: "stopped", noPass: true })]);
  const stoppedLate = progress(6, 2, 9, [], [spendMarker(0.3, { exit: "stopped" })]);
  assert.deepEqual([stopped, stoppedLate].map((c) => setupSeconds({ issueComments: [c], usage: [] }, N).runs.length), [0, 1]);
});

test("Pendulum's activity spans a run from its first post to its last write (updated_at), whatever its header's words say", () => {
  const c = progress(5, 0, 30, ["Pendulum work: started 01:00Z, 5 min at the last line."], []);
  assert.equal(lastWrite(c), t(30));
  const running = { event: "labeled", label: { name: "pendulum:running" }, actor: c.user, created_at: iso(0) };
  assert.deepEqual(pendulumActivity({ issue: { number: N }, issueTimeline: [running], issueComments: [c], pulls: [] }), [[t(0), t(0)], [t(0), t(30)]]);
});

test("#1709: pendulum:active and an issue's or a PR's status, which a stage puts on as it begins, are no trigger of its run: the wait counts from the Objective's own label", () => {
  const on = (min, name) => ({ event: "labeled", label: { name }, actor: { login: "app[bot]", type: "Bot" }, created_at: iso(min) });
  const issueTimeline = [on(0, "pendulum:objective"), on(1, "pendulum:running"), on(2, "pendulum:active"), on(2, "pendulum:queued")];
  assert.equal(dispatchLatency({ issue: { number: N, created_at: iso(-5) }, issueTimeline, issueComments: [progress(8, 3, 9, [], [])], pullDetails: { 40: { timeline: [on(2, "pendulum:building")] } } }, N).maxSeconds, 180);
});
