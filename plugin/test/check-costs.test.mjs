import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkHistory, checkRows, checkTrends } from "../scripts/lib/check-costs.mjs";
import { measureCheck } from "../scripts/lib/check-use.mjs";
import { finishCardBody, finishData, readSummary } from "../scripts/lib/finish-card.mjs";
import { noteCommandRun, objectiveTime, stageCommandRuns, stepsMarker, stepsOf, stepsRecord, timeRollupRead } from "../scripts/lib/objective-time.mjs";
import { SANDBOX_START, exec, launchMarked } from "../scripts/lib/proc.mjs";

test("a local check counts the reaped child's user and system seconds alone", () => {
  const measure = measureCheck();
  measure.ended("0m0.01s 0m0.02s\n1m2.25s 0m1.5s\n");
  assert.equal(measure.reading().cpuSeconds, 63.75);
});

test("each command keeps its own highest tree sample", () => {
  const first = measureCheck();
  const second = measureCheck();
  first.sample(4096);
  second.sample(8192);
  first.sample(1024);
  assert.deepEqual(first.reading(), { peakBytes: 4096, peak: "sampled" });
});

test("a failed check returns its CPU reading separately from its exit and output", { skip: process.platform !== "linux" }, async () => {
  const args = ["sh", "-c", "printf 5; exit 7"];
  args[SANDBOX_START] = { at: 0, dir: tmpdir() };
  const measure = measureCheck();
  const r = await launchMarked(args, ([cmd, ...argv]) => exec(cmd, argv), { measure });
  assert.deepEqual([r.started, r.code, Number(r.stdout), r.stderr.length, Number.isFinite(measure.reading().cpuSeconds)], [true, 7, 5, 0, true]);
});

const iso = (t) => new Date(t).toISOString();
const full = { command: "check", kind: "full", ok: true, at: 4000, wallMs: 3000, cpuSeconds: 2, peakBytes: 4096, peak: "sampled" };

test("the Objective clock keeps a fix separate from the same command's full run", () => {
  const commands = [{ ...full, ms: [0, 3000] }, { ...full, kind: "fix", ms: [3000, 4000] }];
  const time = objectiveTime({ started: 0, ended: 4000, stages: [{ steps: { commands } }] });
  assert.deepEqual(timeRollupRead(time).commands.map((r) => [r.kind, r.ms]), [["full", 3000], ["fix", 1000]]);
});

test("the summary keeps a stage's individual check measurements even when the Objective clock clips the span", () => {
  const { command, kind, cpuSeconds, peakBytes, peak } = full;
  noteCommandRun(command, 1000, 4000, true, { kind, cpuSeconds, peakBytes, peak });
  const steps = stepsMarker(stepsRecord([], stageCommandRuns()));
  const comments = [{ created_at: iso(2000), updated_at: iso(4000), body: `<!-- pendulum:1:progress:work:1 -->\n${steps}` }];
  const d = finishData({ issue: { number: 1 }, mine: () => true, comments, pulls: [{ pr: { number: 2, created_at: iso(2000), merged_at: iso(5000) } }] });
  const [s] = readSummary(finishCardBody(d), 1).stages;
  assert.deepEqual(s.checks, [full]);
});

test("a comparison uses the identical command in a different change of this repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "checks-"));
  const history = checkHistory(dir, "o/r");
  history.keep({ issue: 1, merged: iso(9000), stages: [{ checks: [full] }] });
  const now = { ...full, cpuSeconds: 1, peakBytes: 8192, ms: [10000, 15000] };
  const d = { issue: 2, ended: iso(16000), stages: [{ steps: { commands: [now, { ...now, command: "check --all" }] } }] };
  assert.deepEqual(checkRows(d, history.previous).map((r) => r.delta), [{ wallMs: 2000, cpuSeconds: -1, peakBytes: 4096 }, undefined]);
  assert.equal(checkHistory(dir, "o/s").previous.size, 0);
});

test("a later failed, named, base or fix run cannot replace a passing full run", () => {
  const other = { ...full, at: 5000, wallMs: 100 };
  const runs = [full, { ...other, ok: false }, { ...other, kind: "named" }, { ...other, kind: "base" }, { ...other, kind: "fix" }];
  const [trend] = checkTrends([{ issue: 1, runs }]);
  assert.deepEqual(trend.runs.map((r) => r.wallMs), [3000]);
});

test("a trend ranks commands by latest wall time and keeps missing counters unknown on that change", () => {
  const quick = { ...full, command: "quick", at: 10000, wallMs: 1000 };
  const later = { ...full, at: 11000, wallMs: 2000, cpuSeconds: undefined, peakBytes: undefined, peak: undefined };
  const [first] = checkTrends([{ issue: 1, runs: [quick, later] }, { issue: 2, runs: [full] }]);
  assert.deepEqual(first.runs.map((r) => [r.issue, r.wallMs, r.cpuSeconds, r.peakBytes]), [[2, 3000, 2, 4096], [1, 2000, null, null]]);
});

test("unreadable counters leave a recorded zero CPU time intact and the peak unknown", () => {
  const steps = stepsOf(stepsMarker({ commands: [{ ...full, ms: [0, 1], cpuSeconds: 0, peakBytes: -1 }], waits: [], fixes: [] }));
  const [r] = checkRows({ stages: [{ steps }] });
  assert.deepEqual([r.cpuSeconds, r.peakBytes, r.peak], [0, null, null]);
});
