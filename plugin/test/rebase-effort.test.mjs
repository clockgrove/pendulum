// The rebase passes' reasoning effort (rebase_effort): every pass that brings a PR up to date with its base runs at
// PENDULUM_REBASE_EFFORT, else at the worker's effort; the card, its harness line and the ledger name the effort that ran;
// and a rebase stage's card says what its conflict pass did, from the stage's recorded facts.
import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chosenInputs, ranWith, rebaseEffortOf, stageEfforts } from "../scripts/lib/choice.mjs";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { harnessMarker, ledgerOfComment, stageSpendLine } from "../scripts/lib/logic.mjs";
import { stageHarnessOf } from "../scripts/lib/cost-join.mjs";
import { progressCard } from "../scripts/lib/progress-card.mjs";
import { writeUsage } from "../scripts/lib/session.mjs";
import { rebaseRun, workerRun } from "../scripts/review.mjs";

const ENV = { GITHUB_REPOSITORY: "acme/app" };
const inputsOf = (env, args = {}) => resolveInputs({ args, env: { ...ENV, ...env } });
const iso = (t) => new Date(t).toISOString();
const ZONE = "America/Los_Angeles";
/** The card's line whose Step cell begins with `step` (the row's words), or undefined. */
const rowOf = (card, step) => card.split("\n").find((l) => l.split(" | ")[1]?.startsWith(step));

test("rebase_effort: set, the rebase passes run at it; unset, at the worker's effort, on every harness", () => {
  for (const harness of ["codex", "claude"]) {
    const set = inputsOf({ PENDULUM_HARNESS: harness, PENDULUM_EFFORT: "xhigh", PENDULUM_REBASE_EFFORT: "high" });
    assert.deepEqual([set.effort, set.rebaseEffort, rebaseEffortOf(set)], ["xhigh", "high", "high"], harness);
    const unset = inputsOf({ PENDULUM_HARNESS: harness, PENDULUM_EFFORT: "xhigh" });
    assert.deepEqual([unset.rebaseEffort, rebaseEffortOf(unset)], ["", "xhigh"], `${harness}: no behaviour change`);
    // A `with:` input is the stronger, as for every other effort.
    assert.equal(rebaseEffortOf(inputsOf({ PENDULUM_HARNESS: harness, PENDULUM_REBASE_EFFORT: "high", PENDULUM_INPUT_REBASE_EFFORT: "low" })), "low");
  }
  // Unset with no worker effort set: the harness's default worker effort.
  assert.equal(rebaseEffortOf(inputsOf({ PENDULUM_HARNESS: "codex" })), "medium");
});

test("a work stage's passes: a send-back's conflict pass, its reruns, the catch-up's and the rebase stage's fixes at rebase_effort; the work's at the worker's", () => {
  const set = inputsOf({ PENDULUM_HARNESS: "codex", PENDULUM_EFFORT: "xhigh", PENDULUM_REBASE_EFFORT: "high" });
  // A work stage that is no send-back: its work and fix passes at the worker's; a catch-up conflict and its regeneration fixes are rebase work.
  assert.deepEqual(stageEfforts(set), { work: "xhigh", conflict: "high", regeneration: "high", fix: "xhigh" });
  // A send-back that conflicted: its conflict pass, its reruns, its regeneration fixes and its fix passes.
  assert.deepEqual(stageEfforts(set, { rebaseMode: true, rebaseConflict: true }), { work: "high", conflict: "high", regeneration: "high", fix: "high" });
  // A clean send-back runs no conflict pass; a red after it is fixed at the rebase effort, since the head was green before.
  assert.deepEqual(stageEfforts(set, { rebaseMode: true }), { work: "xhigh", conflict: "high", regeneration: "high", fix: "high" });
  // Unset: every pass at the worker's, as before.
  const unset = inputsOf({ PENDULUM_HARNESS: "codex", PENDULUM_EFFORT: "xhigh" });
  assert.deepEqual(stageEfforts(unset, { rebaseMode: true, rebaseConflict: true }), { work: "xhigh", conflict: "xhigh", regeneration: "xhigh", fix: "xhigh" });
});

test("the review stage's conflict pass before its answer runs at the rebase effort; its answer pass at the worker's", () => {
  const inputs = inputsOf({ PENDULUM_HARNESS: "codex", PENDULUM_EFFORT: "xhigh", PENDULUM_REBASE_EFFORT: "high", PENDULUM_MODEL: "gpt-6.3-astra" });
  assert.deepEqual(rebaseRun(inputs), { harness: "codex", model: "gpt-6.3-astra", effort: "high" });
  assert.deepEqual(workerRun(inputs), { harness: "codex", model: "gpt-6.3-astra", effort: "xhigh" });
  assert.equal(rebaseRun(inputsOf({ PENDULUM_HARNESS: "codex", PENDULUM_EFFORT: "xhigh" })).effort, "xhigh");
});

test("rebase_effort belongs to its harness: another harness's label or a run's override drops it for that harness's worker effort", () => {
  const env = { ...ENV, PENDULUM_HARNESS: "claude", PENDULUM_REBASE_EFFORT: "low" };
  const effort = (choice) => rebaseEffortOf(chosenInputs({ env, choice, ready: () => false }).inputs);
  assert.deepEqual([effort({}), effort({ harness: "claude" }), effort({ harness: "codex" })], ["low", "low", "medium"]);
  assert.equal(rebaseEffortOf(resolveInputs({ args: { harness: "codex" }, env })), "medium", "a run that overrides the harness");
});

test("rebase_effort on Claude: an effort Claude Code does not take runs the passes at the worker's, and doctor warns", async () => {
  const { defaultsCheck } = await import("../scripts/doctor.mjs");
  const claude = (e) => inputsOf({ PENDULUM_HARNESS: "claude", PENDULUM_EFFORT: "medium", PENDULUM_REBASE_EFFORT: e });
  assert.equal(rebaseEffortOf(claude("minimal")), "medium");
  assert.equal(ranWith(claude("minimal")).rebaseEffort, undefined, "no rebase effort recorded that never runs");
  assert.deepEqual(["minimal", "High", "high", ""].map((e) => defaultsCheck(claude(e)).status), ["WARN", "WARN", "PASS", "PASS"]);
  assert.deepEqual(defaultsCheck(claude("minimal")), {
    name: "defaults",
    status: "WARN",
    detail: "rebase_effort `minimal` is not one Claude Code takes (low, medium, high, xhigh, max), so the rebase and conflict passes run at the worker's effort (medium)",
    fix: "set rebase_effort to one of low, medium, high, xhigh, max, or leave it empty for the worker's effort",
  });
  // Codex takes the levels each model supports (action.yml `effort`): Pendulum passes them on as it does the worker's.
  assert.equal(defaultsCheck(inputsOf({ PENDULUM_HARNESS: "codex", PENDULUM_REBASE_EFFORT: "high" })).status, "PASS");
});

test("the launcher hands a stage rebase_effort only as set, so a stage on another harness takes its worker effort", async () => {
  const { stageEnvironment } = await import("../scripts/launch.mjs");
  const env = { ...ENV, PENDULUM_HARNESS: "codex", GITHUB_RUN_ID: "1" };
  const out = (inputs) => stageEnvironment({ inputs, env, stage: "work", issue: 9, claim: "abc", tokens: { write: "w", read: "r" }, appSlug: "app" });
  assert.equal(out(inputsOf({ PENDULUM_HARNESS: "codex", PENDULUM_REBASE_EFFORT: "high" })).PENDULUM_REBASE_EFFORT, "high");
  assert.equal(Object.hasOwn(out(inputsOf({ PENDULUM_HARNESS: "codex" })), "PENDULUM_REBASE_EFFORT"), false);
});

test("the card, its harness line and the ledger name the effort a conflict pass ran at", () => {
  const inputs = inputsOf({ PENDULUM_HARNESS: "codex", PENDULUM_MODEL: "gpt-6.3-astra", PENDULUM_EFFORT: "xhigh", PENDULUM_REBASE_EFFORT: "high" });
  const ran = ranWith(inputs, [], null, "work");
  assert.deepEqual([ran.effort, ran.rebaseEffort], ["xhigh", "high"]);
  assert.equal(ranWith(inputsOf({ PENDULUM_HARNESS: "codex", PENDULUM_EFFORT: "xhigh" }), [], null, "work").rebaseEffort, undefined, "unset: no rebase effort apart from the worker's");
  // The harness line's `efforts`, and cost-join's read of it.
  const line = harnessMarker("codex", "gpt-6.3-astra", ran);
  assert.deepEqual(JSON.parse(line.slice(line.indexOf("{"), line.lastIndexOf("}") + 1)).efforts, { worker: "xhigh", subagent: "medium", reviewer: null, rebase: "high" });
  assert.equal(stageHarnessOf(line).ran.rebaseEffort, "high");
  const without = harnessMarker("codex", "", { ...ran, rebaseEffort: undefined });
  assert.equal(Object.hasOwn(JSON.parse(without.slice(without.indexOf("{"), without.lastIndexOf("}") + 1)).efforts, "rebase"), false);

  // The stage's usage record and ledger: the conflict pass at the effort it ran (harness.mjs runPass `rec.effort`).
  const t0 = Date.parse("2026-12-16T22:47:39Z");
  const efforts = stageEfforts(inputs, { rebaseMode: true, rebaseConflict: true });
  const pass = { harness: "codex", label: "work-1", model: "gpt-6.3-astra", effort: efforts.work, usd: 1, tokens: { input: 10, output: 1, cached: 0 }, ok: true, started: iso(t0), ended: iso(t0 + 654_000) };
  const usage = writeUsage(mkdtempSync(join(tmpdir(), "rebase-effort-")), { harness: "codex", model: "gpt-6.3-astra", records: [pass], passes: 1, exit: "delivered", reason: "", credentialBasis: null, ran });
  assert.equal(usage.ran.rebaseEffort, "high");
  const ledger = ledgerOfComment(stageSpendLine(usage).ledger).ledger;
  assert.equal(ledger.find((e) => e.label === "work-1").effort, "high");

  // Its row on the card names the effort the pass ran at, and Run details the rebase passes' beside the worker's.
  const lines = [[t0, "harness codex (gpt-6.3-astra) attempt 1", { step: "work", model: "gpt-6.3-astra", attempt: 1, rebase: true, base: "main", files: ["src/frame/draw.wgsl"], effort: "high" }]];
  const { card, details } = progressCard({ zone: ZONE, harness: "codex", stage: "work", issue: 18, started: t0 - 20_000, now: t0 + 700_000, lines, passes: ledger, exit: "delivered", spend: 1, ran: usage.ran });
  assert.equal(rowOf(card, "Resolved"), "| 2:47:39 PM | Resolved conflicts with `main` in `src/frame/draw.wgsl` · gpt-6.3-astra at high | 10 min 54 s | $1.00 |");
  assert.equal(details.split("\n").find((l) => l.startsWith("- **Models:**")), "- **Models:** worker gpt-6.3-astra at xhigh · rebase passes gpt-6.3-astra at high · sub-agents gpt-6.3-astra at medium");
});

test("a rebase stage's card says what its conflict pass did, from the recorded branch and files; a clean rebase's stays short", () => {
  const t0 = Date.parse("2026-12-16T22:47:17Z");
  const files = ["src/frame/draw.wgsl", "src/frame/scene.js", "src/view/provider.js"];
  const work = { step: "work", model: "gpt-6.3-astra", attempt: 1, rebase: true, base: "main", files, effort: "xhigh" };
  const lines = [
    [t0, "setup", { step: "setup", span: true, end: t0 + 9_000 }],
    [t0 + 22_000, "harness codex (gpt-6.3-astra) attempt 1", work],
    [t0 + 700_000, "validation pass 1: running `npm test` on this machine", { step: "commands", command: "npm test", outcome: "passed", span: true, end: t0 + 702_000 }],
  ];
  const passes = [{ label: "work-1", model: "gpt-6.3-astra", effort: "xhigh", usd: 1, started: iso(t0 + 22_000), ended: iso(t0 + 676_000) }];
  const args = { zone: ZONE, harness: "codex", stage: "work", issue: 18, subject: { label: "PR #49" }, started: t0, now: t0 + 840_000, lines, passes, spend: 1.25 };
  const { card } = progressCard({ ...args, exit: "delivered" });
  assert.equal(card.split("\n")[0], "**✅ Merged `main`, resolved conflicts in 3 files** · PR #49 · 14 min · **$1.25**");
  assert.equal(rowOf(card, "Resolved"), "| 2:47:39 PM | Resolved conflicts with `main` in 3 files: `src/frame/draw.wgsl`, `src/frame/scene.js` and `src/view/provider.js` · gpt-6.3-astra at xhigh | 10 min 54 s | $1.00 |");
  // More files than the row lists: the first three and how many more.
  const more = progressCard({ ...args, exit: "delivered", lines: [lines[0], [lines[1][0], lines[1][1], { ...work, files: [...files, "a.js", "b.js"] }]] }).card;
  assert.equal(more.split("\n")[0], "**✅ Merged `main`, resolved conflicts in 5 files** · PR #49 · 14 min · **$1.25**");
  assert.equal(rowOf(more, "Resolved"), "| 2:47:39 PM | Resolved conflicts with `main` in 5 files: `src/frame/draw.wgsl`, `src/frame/scene.js`, `src/view/provider.js` and 2 more · gpt-6.3-astra at xhigh | 10 min 54 s | $1.00 |");
  // Blocked or still running, the headline names the stage as before; the Now row says what the pass is doing.
  assert.equal(progressCard({ ...args, exit: "blocked" }).card.split("\n")[0], "**⛔ Rebase Blocked** · PR #49 · 14 min · **$1.25**");
  const running = progressCard({ ...args, lines: lines.slice(0, 2), passes: [], now: t0 + 60_000 });
  assert.equal(running.now.step, "resolving conflicts with `main` in 3 files · gpt-6.3-astra at xhigh · 38 s");
  // A clean rebase runs no pass: its card keeps its short headline and names no conflict.
  const clean = progressCard({ ...args, lines: [lines[0], lines[2]], passes: [], spend: 0, exit: "delivered", rebase: true }).card;
  assert.equal(clean.split("\n")[0], "**✅ Rebase delivered** · PR #49 · 14 min · **$0.00**");
  assert.equal(rowOf(clean, "Resolved"), undefined);
  // A catch-up's or a review stage's conflict pass names its files the same way.
  const conflict = [[t0, "conflict with main: harness codex resolves it", { step: "conflict", base: "main", files: files.slice(0, 2), model: "gpt-6.3-astra", effort: "high" }]];
  const review = progressCard({ ...args, stage: "review", lines: conflict, passes: [{ label: "conflict", model: "gpt-6.3-astra", effort: "high", usd: 0.5, started: iso(t0 + 1_000), ended: iso(t0 + 60_000) }], exit: "delivered" }).card;
  assert.equal(rowOf(review, "Resolved"), "| 2:47:17 PM | Resolved conflicts with `main` in 2 files: `src/frame/draw.wgsl` and `src/frame/scene.js` · gpt-6.3-astra at high | 59 s | $0.50 |");
});

test("a conflict pass's row counts every conflicted file, though its step names at most 100", () => {
  const t0 = Date.parse("2026-12-16T22:47:17Z");
  const files = Array.from({ length: 150 }, (_, i) => `src/f${i}.js`);
  // As worker.mjs writes it: the names cut to 100, `count` the files that conflicted.
  const work = { step: "work", model: "gpt-6.3-astra", attempt: 1, rebase: true, base: "main", files: files.slice(0, 100), count: files.length, effort: "high" };
  const lines = [[t0, "harness codex (gpt-6.3-astra) attempt 1", work]];
  const passes = [{ label: "work-1", model: "gpt-6.3-astra", effort: "high", usd: 1, started: iso(t0), ended: iso(t0 + 60_000) }];
  const args = { zone: ZONE, harness: "codex", stage: "work", issue: 18, subject: { label: "PR #49" }, started: t0, now: t0 + 120_000, lines, passes, spend: 1 };
  const { card } = progressCard({ ...args, exit: "delivered" });
  assert.equal(card.split("\n")[0], "**✅ Merged `main`, resolved conflicts in 150 files** · PR #49 · 2 min · **$1.00**");
  assert.equal(rowOf(card, "Resolved"), "| 2:47:17 PM | Resolved conflicts with `main` in 150 files: `src/f0.js`, `src/f1.js`, `src/f2.js` and 147 more · gpt-6.3-astra at high | 1 min | $1.00 |");
  assert.equal(progressCard({ ...args, passes: [], now: t0 + 30_000 }).now.step, "resolving conflicts with `main` in 150 files · gpt-6.3-astra at high · 30 s");
});

test("the conflict check's note is a line of Run details, never a row, and never makes a stage a rebase", () => {
  const t0 = Date.parse("2026-12-16T22:47:17Z");
  const note = { step: "rebase", note: "both sides' changes to src/a.js kept" };
  const base = { zone: ZONE, harness: "codex", issue: 18, subject: { label: "PR #49" }, started: t0, now: t0 + 300_000, exit: "delivered", spend: 1 };
  // A review stage's conflict pass before its answer, then the check's note: one conflict row, the note in Run details.
  const review = progressCard({
    ...base,
    stage: "review",
    lines: [[t0, "conflict with main: harness codex resolves it", { step: "conflict", base: "main", files: ["src/a.js"], count: 1, model: "gpt-6.3-astra", effort: "high" }], [t0 + 61_000, "conflict check: both sides kept", note]],
    passes: [{ label: "conflict", model: "gpt-6.3-astra", effort: "high", usd: 0.5, started: iso(t0 + 1_000), ended: iso(t0 + 60_000) }],
  });
  assert.deepEqual(review.card.split("\n").filter((l) => l.split(" | ")[1]?.startsWith("Resolved")), ["| 2:47:17 PM | Resolved conflicts with `main` in `src/a.js` · gpt-6.3-astra at high | 59 s | $0.50 |"]);
  assert.equal(review.details.split("\n").find((l) => l.startsWith("- **Rebase:**")), "- **Rebase:** both sides' changes to src/a.js kept");
  // A work stage whose catch-up check left only a note: a Work stage, its own pass the change it built.
  const work = progressCard({
    ...base,
    stage: "work",
    lines: [[t0, "harness codex (gpt-6.3-astra) attempt 1", { step: "work", model: "gpt-6.3-astra", attempt: 1 }], [t0 + 200_000, "conflict check: both sides kept", note]],
    passes: [{ label: "work-1", model: "gpt-6.3-astra", effort: "xhigh", usd: 1, started: iso(t0), ended: iso(t0 + 180_000) }],
  });
  assert.equal(work.card.split("\n")[0], "**✅ Work delivered** · PR #49 · 5 min · **$1.00**");
  assert.equal(rowOf(work.card, "Built"), "| 2:47:17 PM | Built the change · gpt-6.3-astra | 3 min | $1.00 |");
  assert.equal(rowOf(work.card, "Resolved"), undefined);
  assert.equal(work.details.split("\n").find((l) => l.startsWith("- **Rebase:**")), "- **Rebase:** both sides' changes to src/a.js kept");
});

test("Run details name the rebase passes' effort only where the stage ran one", () => {
  const t0 = Date.parse("2026-12-16T22:47:17Z");
  const ran = { harness: "codex", worker: "gpt-6.3-astra", subagent: "gpt-6.3-astra", reviewer: null, labels: [], effort: "xhigh", subagentEffort: "medium", rebaseEffort: "high" };
  const models = (args) => progressCard({ zone: ZONE, harness: "codex", issue: 18, started: t0, now: t0 + 300_000, exit: "delivered", spend: 1, ran, ...args }).details.split("\n").find((l) => l.startsWith("- **Models:**"));
  const WITH = "- **Models:** worker gpt-6.3-astra at xhigh · rebase passes gpt-6.3-astra at high · sub-agents gpt-6.3-astra at medium";
  const WITHOUT = "- **Models:** worker gpt-6.3-astra at xhigh · sub-agents gpt-6.3-astra at medium";
  const pass = (label, effort) => ({ label, model: "gpt-6.3-astra", effort, usd: 1, started: iso(t0 + 1_000), ended: iso(t0 + 60_000) });
  // A work stage that only built the change ran none, though rebase_effort is set.
  assert.equal(models({ stage: "work", lines: [[t0, "harness codex attempt 1", { step: "work", model: "gpt-6.3-astra", attempt: 1 }]], passes: [pass("work-1", "xhigh")] }), WITHOUT);
  // A review stage with no conflict pass ran none; with one, it did.
  assert.equal(models({ stage: "review", lines: [], passes: [] }), WITHOUT);
  assert.equal(models({ stage: "review", lines: [[t0, "conflict with main", { step: "conflict", base: "main", files: ["a.js"], count: 1, model: "gpt-6.3-astra" }]], passes: [pass("conflict", "high")] }), WITH);
  // A clean rebase stage: none with no fix pass; its fix pass is at the rebase effort.
  const fix = [t0, "validation pass 1 red: test; fix run", { step: "fix", check: "test" }];
  assert.equal(models({ stage: "work", rebase: true, lines: [], passes: [] }), WITHOUT);
  assert.equal(models({ stage: "work", rebase: true, lines: [fix], passes: [pass("validation-fix-1", "high")] }), WITH);
});
