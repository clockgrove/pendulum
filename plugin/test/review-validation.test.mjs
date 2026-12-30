import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBaseRuns } from "../scripts/lib/base-runs.mjs";
import { progressData } from "../scripts/lib/progress-card.mjs";
import { runValidation } from "../scripts/lib/checkout.mjs";
import { stageCommandRuns, stepsRecord } from "../scripts/lib/objective-time.mjs";
import { validationLoop, workValidation } from "../scripts/lib/session.mjs";
import { reviewValidationSetting } from "../scripts/lib/inputs.mjs";
import { reviewChecksProof } from "../scripts/review.mjs";
import { quiet } from "./fixtures/outbox.mjs";

// A review stage's validation of a head (session.mjs validationLoop): a head whose required checks are already green
// runs nothing on the machine (#1222); local validation is a step per command, apart from the CI wait, and a red triage
// reads as a flake that passes on the default branch is rerun before any fix pass (#1221). The deadline is under the
// minute a fix pass needs, so a fix pass would end the loop timed out instead of starting.

/** A git checkout with one commit, and local mode's sandbox (`srt`) standing in as a pass-through, as path-checks.test.mjs does. */
function checkout() {
  const dir = mkdtempSync(join(tmpdir(), "review-validation-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", env: { ...process.env, ...quiet } }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), "*.log\nonce\nsrt\nsrt.json\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  writeFileSync(join(dir, "srt"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 });
  writeFileSync(join(dir, "srt.json"), "{}");
  const local = { ...process.env, ...quiet, PATH: `${dir}:${process.env.PATH}`, PENDULUM_LOCAL: "1", PENDULUM_LOCAL_SRT: join(dir, "srt.json"), PENDULUM_LOCAL_SANDBOX: "{}", PENDULUM_LOCAL_SRT_GIT: join(dir, "none") };
  const lines = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean) : []);
  return { dir, head: git("rev-parse", "HEAD"), local, lines, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const loopArgs = (dir, env, more) => ({ checkout: dir, harness: "codex", maxUsd: 0, session: {}, taskCard: "", env, deadlineAt: Date.now() + 30_000, label: "pre-review-validation", ...more });
const required = { names: ["quality"], prNumber: 1, repo: { full: "o/r" }, token: "t" };

test("runValidation samples a local named command each second and records its own measurements", { skip: process.platform !== "linux" }, async () => {
  const c = checkout();
  const before = stageCommandRuns().length;
  let now = 0;
  const sampling = {
    read: (_, sample) => () => sample({ bytes: now ? 8192 : 1024, cpuSeconds: 2 }),
    every: (take, ms) => {
      now += ms;
      take();
    },
  };
  try {
    await runValidation(c.dir, ["true"], { env: c.local, checkKind: "named", now: () => now, sampling });
    const { commands } = stepsRecord([], stageCommandRuns().slice(before));
    const machine = { system: process.platform, arch: process.arch, threads: availableParallelism() };
    assert.deepEqual(commands, [{ command: "true", kind: "named", ok: true, ms: [0, 1000], machine, cpuSeconds: 2, peakBytes: 8192, peak: "sampled" }]);
  } finally {
    c.done();
  }
});

test("whole validation after a fix counts as full and the path check stays separate", async () => {
  const c = checkout();
  const before = stageCommandRuns().length;
  const paths = { rounds: async () => ({ run: [], idle: [], rounds: [{ commands: ["true"] }] }) };
  try {
    await workValidation(loopArgs(c.dir, c.local, { commands: ["true"], handed: {} }), { paths });
    assert.deepEqual(stageCommandRuns().slice(before).map((r) => r.kind), ["full", "path"]);
  } finally {
    c.done();
  }
});

test("#1222: a head whose required checks are already green runs no validation command and no regeneration on the machine", async () => {
  const c = checkout();
  process.env.PENDULUM_LOCAL = "1";
  let regenerated = 0;
  const regeneration = { after: 0, check: async () => ((regenerated += 1), null) };
  const steps = [];
  try {
    const v = await validationLoop(loopArgs(c.dir, c.local, { commands: ["echo ran >> ran.log; exit 1"], regeneration, checks: required, proven: { sha: c.head }, onPhase: async (_, step) => steps.push(step) }));
    assert.deepEqual([v.green, v.sha, c.lines("ran.log"), regenerated, steps.some((s) => s?.proven === true)], [true, c.head, [], 0, true]);
  } finally {
    delete process.env.PENDULUM_LOCAL;
    c.done();
  }
});

test("#1222: review_validation local runs the validation commands on a head whose checks are green; checks, the default, runs none", async () => {
  const outcomes = [];
  for (const value of ["", "local"]) {
    const c = checkout();
    process.env.PENDULUM_LOCAL = "1";
    try {
      const inputs = { reviewValidation: reviewValidationSetting(value), ciChecks: required.names };
      const proof = await reviewChecksProof({ inputs, sha: c.head, read: async () => ({ green: true }) });
      const v = await validationLoop(loopArgs(c.dir, c.local, { commands: ["echo ran >> ran.log; exit 1"], checks: required, ...proof }));
      outcomes.push([value, v.green, c.lines("ran.log")]);
    } finally {
      delete process.env.PENDULUM_LOCAL;
      c.done();
    }
  }
  assert.deepEqual(outcomes, [["", true, []], ["local", false, ["ran"]]]);
});

test("#1222: with review_validation checks, a head whose required checks have not reported goes to them and runs no command on the machine", async () => {
  const c = checkout();
  process.env.PENDULUM_LOCAL = "1";
  // A request refused ends the round once it reaches the checks, before any read of GitHub.
  const checks = { ...required, request: async () => ({ refused: { reason: "not dispatched", cause: "setup" } }) };
  try {
    const proof = await reviewChecksProof({ inputs: { reviewValidation: reviewValidationSetting(""), ciChecks: required.names }, sha: c.head, read: async () => ({ green: false }) });
    const v = await validationLoop(loopArgs(c.dir, c.local, { commands: ["echo ran >> ran.log"], checks, ...proof }));
    assert.deepEqual([v.green, c.lines("ran.log")], [false, []]);
  } finally {
    delete process.env.PENDULUM_LOCAL;
    c.done();
  }
});

test("#1221: local validation is a row per command with its own time, and the CI round's row begins only once they end", async () => {
  const c = checkout();
  process.env.PENDULUM_LOCAL = "1";
  const lines = [];
  const onPhase = async (text, step) => lines.push([Date.now(), text, step]);
  // A request refused ends the round right after its first line, before any read of GitHub.
  const checks = { ...required, request: async () => ({ refused: { reason: "not dispatched", cause: "setup" } }) };
  try {
    await validationLoop(loopArgs(c.dir, c.local, { commands: ["sleep 0.2", "serial: sleep 0.3"], checks, onPhase }));
    const rows = progressData({ stage: "review", issue: 1, started: lines[0][0], now: Date.now(), lines, live: false }).rows;
    const local = rows.filter((r) => r.kind === "commands");
    // The round's row: a refused request is a dispatched round's (cross-OS CI's row), as its first line says.
    const ci = rows.find((r) => r.kind !== "commands");
    assert.deepEqual([local.length, local.every((r) => r.events[0].command && r.took >= 200), ci.t >= Math.max(...local.map((r) => r.events[0].end))], [2, true, true]);
  } finally {
    delete process.env.PENDULUM_LOCAL;
    c.done();
  }
});

test("#1221: a red triage reads as a flake that passes on the default branch is rerun once, with no fix pass", async () => {
  const c = checkout();
  const steps = [];
  const flaky = 'if [ -f once ]; then echo pass >> runs.log; else touch once; echo fail >> runs.log; echo "not ok 1 - timing"; exit 1; fi';
  const triage = { same: async () => ({ same: false, different: true }), commandBase: async () => ({ ok: true, why: "", flaky: true }) };
  const baseRuns = openBaseRuns({ checkout: null, branch: "main", head: () => "c".repeat(40), run: async (_, { commands }) => ({ results: commands.map((command) => ({ command, ok: true, code: 0, output: "", lines: [] })) }) });
  try {
    const v = await validationLoop(loopArgs(c.dir, { ...process.env, ...quiet }, { commands: ["echo steady >> runs.log", `serial: ${flaky}`], triage, baseRuns, onPhase: async (_, step) => steps.push(step) }));
    assert.deepEqual([v.green, c.lines("runs.log"), steps.some((s) => s?.step === "fix")], [true, ["steady", "fail", "pass"], false]);
  } finally {
    c.done();
  }
});
