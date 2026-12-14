// #1110: each stage records its faults at its end (faults.mjs), and `pendulum report` names what repeats across stages
// and Objectives from those records and the exit records: a sandbox that failed to start commands, a validation red in
// several Objectives, Blocks whose recorded cause is Pendulum's, and (#1127) PRs Pendulum moved onto the default branch
// again with no merge between.
import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FINDINGS_MAX, harnessMarker, spendMarker } from "../scripts/lib/logic.mjs";
import { exitsBody, exitsRetire } from "../scripts/lib/reconcile.mjs";
import { checkReds, failedCommands, faultsMarker, faultsOf, openSandboxCheck, stageFaultKinds, stageFaults, stageStreams } from "../scripts/lib/faults.mjs";
import { runValidation, sandboxStartStuck } from "../scripts/lib/checkout.mjs";
import { progressTail, writeUsage } from "../scripts/lib/session.mjs";
import { updateLineBody } from "../scripts/lib/updates.mjs";
import { MIN_CONFIDENCE } from "../scripts/lib/triage.mjs";
import { reportOf } from "./fixtures/report-read.mjs";

const REPO = { owner: "acme", name: "app", full: "acme/app" };
const APP = { id: 2271, slug: "acme-pendulum" };
const BOT = { login: `${APP.slug}[bot]`, type: "Bot" };
const NOW = Date.parse("2026-12-13T00:00:00Z");
let nextId = 100;
const comment = (n, body, at) => ({ id: (nextId += 1), issue_url: `https://api.github.com/repos/${REPO.full}/issues/${n}`, user: BOT, author_association: "CONTRIBUTOR", performed_via_github_app: { id: APP.id, slug: APP.slug }, created_at: at, updated_at: at, body });
/** A stage's progress comment as the stage leaves it: its head, harness line, final spend line and faults line. */
const stage = (n, kind, key, at, { faults = null } = {}) =>
  comment(n, [`<!-- pendulum:${n}:progress:${kind}:${key} -->`, `Pendulum ${kind}: started.`, harnessMarker("codex", "gpt-6.1-sol", { worker: "gpt-6.1-sol", subagent: null, reviewer: null, labels: [] }), progressTail({ spend: 0.5, spendParts: { usdByBilling: { subscription: 0.5 }, billing: "subscription", exit: "delivered" }, faults: faults ? faultsMarker(faults) : null }).trim()].join("\n"), at);
const issue = (number) => ({ number, title: `Objective ${number}`, state: "open", labels: [{ name: "pendulum:objective" }], created_at: "2026-12-09T00:00:00Z", user: { login: "owner" } });
const world = (comments, numbers) => ({ comments, issues: numbers.map(issue), pulls: [], artifacts: {} });
const report = (w, since, until) => reportOf(w, ["--app", String(APP.id), "--since", since, "--until", until], { repo: REPO, login: "owner", now: NOW });

/** A decider standing in for the decision model: one verdict at one confidence (or an error), counting its questions. */
const decider = (verdict, confidence = 0.95, error = null) => {
  const asked = [];
  return { asked, check: openSandboxCheck({ decider: { name: "fake", decide: async (input) => (asked.push(input), error ? { verdict: null, confidence: null, error } : { verdict, confidence }) } }) };
};

// The shapes of a Codex stage's records: its exec stream's command items, and a sub-agent's rollout in its saved sessions.
const SANDBOX_OUT = "error building bubblewrap command: No such file or directory (os error 2)\n";
const execItem = (command, output, exit) => JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: `/bin/bash -lc '${command}'`, aggregated_output: output, exit_code: exit, status: exit === 0 ? "completed" : "failed" } });
const rolloutItem = (command, output, exit, { id = undefined, thread = undefined } = {}) => JSON.stringify({ timestamp: "2026-12-10T22:35:22.722Z", type: "event_msg", payload: { type: "item_completed", thread_id: thread, item: { type: "CommandExecution", id, command: ["/bin/bash", "-lc", command], source: "unified_exec_startup", status: exit === 0 ? "completed" : "failed", aggregated_output: output, exit_code: exit } } });

test("faults: a sandbox that fails to start commands is named from the stages' records on the day it begins, before any Objective Blocks on it", async () => {
  // Four stages of two Objectives on the first day: three whose sandbox failed (two seen in the exec stream, one only in a
  // sub-agent's saved session), one whose only failed command is a failing test. Each stage's record is what its end writes.
  const sandbox = decider("sandbox_failed");
  const ran = decider("commands_ran");
  const day1 = [
    [40, "work", "a1", "2026-12-10T20:18:01Z", [execItem("git status", "", 0), execItem("git worktree add x", SANDBOX_OUT, 1), execItem("ls", SANDBOX_OUT, 1)], sandbox],
    [40, "review", "a2", "2026-12-10T22:39:56Z", [execItem("npm test", "bwrap: Can't get type of source /w/.git/config: No such file or directory\n", 1)], sandbox],
    [41, "work", "b1", "2026-12-10T22:31:59Z", ["", rolloutItem("git worktree add y", SANDBOX_OUT, 1)], sandbox],
    [41, "work", "b2", "2026-12-10T23:06:52Z", [execItem("npm test", "1 failing\n  sums: expected 3, got 4\n", 1)], ran],
  ];
  const comments = [];
  for (const [n, kind, key, at, streams, d] of day1) comments.push(stage(n, kind, key, at, { faults: await stageFaults({ streams, check: d.check }) }));
  // Two days later one of them Blocks: its exit record names the worker's own cause, as that Block's did.
  comments.push(comment(41, exitsBody(41, [{ kind: "blocked", stage: "work", at: "2026-12-12T19:04:33Z", cause: "work" }]), "2026-12-12T19:04:33Z"));
  const { json: r } = await report(world(comments, [40, 41]), "2026-12-10", "2026-12-11");
  assert.deepEqual(r.faults.repeated, { rankBy: "stages", items: [{ kind: "sandbox-start", stages: 3, objectives: [40, 41], first: "2026-12-10T20:18:01Z", last: "2026-12-10T22:39:56Z", unjudged: 0 }], unrecorded: 0 });
  // One question per stage with a failed command; the stage whose test failed records no sandbox fault.
  assert.equal(sandbox.asked.length, 3);
  assert.equal(ran.asked.length, 1);
  // The Block is after the period: none is counted in it.
  assert.deepEqual(r.faults.pendulumBlocks.items, []);
});

test("faults: each harness's failed commands are read from its own fields, never from their text", () => {
  const lines = [
    // Claude Code: a Bash call whose result is an error; a Read that failed and a Bash call that passed are not commands that failed.
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make" } }, { type: "tool_use", id: "t2", name: "Read", input: { file_path: "x" } }, { type: "tool_use", id: "t3", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "claude out" }] }, { type: "tool_result", tool_use_id: "t2", is_error: true, content: "no file" }, { type: "tool_result", tool_use_id: "t3", content: "ok" }] } },
    // Copilot: a shell call that did not succeed, and one that exited non-zero; a passing one.
    { type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "make" } } },
    { type: "tool.execution_complete", data: { toolCallId: "c1", success: false, error: { message: "copilot out" } } },
    { type: "tool.execution_start", data: { toolCallId: "c2", toolName: "bash", arguments: { command: "test" } } },
    { type: "tool.execution_complete", data: { toolCallId: "c2", success: true, shellExecution: { exitCode: 2 }, result: { content: "exit two" } } },
    { type: "tool.execution_start", data: { toolCallId: "c3", toolName: "bash", arguments: { command: "ok" } } },
    { type: "tool.execution_complete", data: { toolCallId: "c3", success: true, shellExecution: { exitCode: 0 } } },
  ].map((e) => JSON.stringify(e));
  const codex = [execItem("make", "codex out", 1), execItem("ok", "", 0), rolloutItem("make", "rollout out", 1), "not json"];
  assert.deepEqual(failedCommands([lines.join("\n"), codex.join("\n")]), [
    { command: "make", output: "claude out" },
    { command: "make", output: "copilot out" },
    { command: "test", output: "exit two" },
    { command: "/bin/bash -lc 'make'", output: "codex out" },
    { command: "make", output: "rollout out" },
  ]);
});

test("faults: a failed command in both the harness stream and a saved session counts once, by the harness's own id", () => {
  const lines = (list) => list.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n");
  const claude = [{ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make" } }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "claude out" }] } }];
  const copilot = [{ type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "make" } } }, { type: "tool.execution_complete", data: { toolCallId: "c1", success: false, error: { message: "copilot out" } } }];
  // Codex: the main thread's exec stream (its own item ids) and its rollout; a sub-agent's rollout that copied the
  // parent's item; and a thread whose rollout was not saved, read from the exec stream.
  const stream = [{ type: "thread.started", thread_id: "T1" }, execItem("make", "main out", 1), { type: "thread.started", thread_id: "T3" }, execItem("ls", "unsaved out", 1)];
  const main = [rolloutItem("make", "main out", 1, { id: "exec-a", thread: "T1" })];
  const child = [rolloutItem("make", "main out", 1, { id: "exec-a", thread: "T2" }), rolloutItem("npm test", "child out", 1, { id: "exec-b", thread: "T2" })];
  const got = failedCommands([lines([...claude, ...copilot, ...stream]), lines(claude), lines(copilot), lines(main), lines(child)]);
  assert.deepEqual(got.map((f) => f.output), ["claude out", "copilot out", "unsaved out", "main out", "child out"]);
});

test("faults: only the sessions the stage saved are read, each a regular file within the bound", () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-streams-"));
  const t = join(dir, "transcript");
  mkdirSync(join(t, "s", "sub"), { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), "stream");
  writeFileSync(join(t, "main.jsonl"), "main");
  writeFileSync(join(t, "s", "sub", "agent.jsonl"), "sub-agent");
  writeFileSync(join(t, "s", "notes.txt"), "not a session");
  writeFileSync(join(t, "planted.jsonl"), "planted");
  symlinkSync(join(dir, "events.jsonl"), join(t, "link.jsonl"));
  const session = { harness: "claude", id: "x", files: ["main.jsonl", "s", "link.jsonl"], others: [{ id: "y", files: ["../events.jsonl"] }] };
  assert.deepEqual(stageStreams(join(dir, "events.jsonl"), dir, session).sort(), ["main", "stream", "sub-agent"]);
  // No session record: the stream alone.
  assert.deepEqual(stageStreams(join(dir, "events.jsonl"), dir, null), ["stream"]);
});

test("faults: a stopped stage asks nothing, and a stop during the question ends it; either records the fault unjudged", async () => {
  const failed = [execItem("make", SANDBOX_OUT, 1)];
  const asked = decider("sandbox_failed");
  const f = await stageFaults({ streams: failed, check: asked.check, stopped: true });
  assert.deepEqual([f.kinds, f.unjudged, asked.asked.length], [[], ["sandbox-start"], 0]);
  // The stop comes while the call is in flight: the call is given the stage's stop signal and ends without a verdict.
  const stop = new AbortController();
  let given = null;
  const check = openSandboxCheck({ decider: { name: "fake", decide: (input, question, opts) => ((given = opts.signal), new Promise((done) => opts.signal.addEventListener("abort", () => done({ verdict: null, confidence: null, error: "aborted" })))) } });
  const pending = stageFaults({ streams: failed, check, signal: stop.signal });
  stop.abort();
  const g = await pending;
  assert.equal(given, stop.signal);
  assert.deepEqual([g.kinds, g.unjudged], [[], ["sandbox-start"]]);
});

test("faults: the sandbox fault is recorded only on the decision model's answer at the floor; any other end of a stage with a failed command is unjudged", async () => {
  const failed = [execItem("make", SANDBOX_OUT, 1)];
  const passed = [execItem("make", "", 0)];
  const none = decider("sandbox_failed");
  assert.deepEqual(await stageFaults({ streams: passed, check: none.check }), { kinds: [], unjudged: [], failed: 0, reds: [] });
  assert.equal(none.asked.length, 0);
  const of = async (d, more = {}) => {
    const f = await stageFaults({ streams: failed, check: d.check, ...more });
    return [...f.kinds, ...f.unjudged.map((k) => `unjudged ${k}`)];
  };
  assert.deepEqual(await of(decider("sandbox_failed", MIN_CONFIDENCE)), ["sandbox-start"]);
  assert.deepEqual(await of(decider("sandbox_failed", MIN_CONFIDENCE - 0.01)), ["unjudged sandbox-start"]);
  assert.deepEqual(await of(decider("commands_ran", 0.2)), []);
  assert.deepEqual(await of(decider(null, null, "vendor")), ["unjudged sandbox-start"]);
  // A stage ending on an outage asks nothing.
  const outage = decider("sandbox_failed");
  assert.deepEqual(await of(outage, { outage: true }), ["unjudged sandbox-start"]);
  assert.equal(outage.asked.length, 0);
  // No decider (the route off): unjudged.
  assert.deepEqual(await of({ check: openSandboxCheck({ inputs: { decisionRoute: "off" } }) }), ["unjudged sandbox-start"]);
});

test("faults: a validation command whose sandbox fails to start is the stage's sandbox-start fault, never a red (#1133)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-start-"));
  // Two stand-ins for srt on PATH: one whose sandbox never starts (bubblewrap's exit 1 before the command), one that runs it.
  const srt = (name, body) => {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "srt"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return { PATH: `${join(dir, name)}:${process.env.PATH}`, HOME: process.env.HOME, TMPDIR: dir, PENDULUM_LOCAL_SRT: join(dir, "srt.json"), PENDULUM_LOCAL_SRT_GIT: join(dir, "srt-git.json") };
  };
  const broken = srt("broken", "exit 1");
  const working = srt("working", 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"');
  assert.deepEqual(stageFaultKinds(), []);
  const v = await runValidation(dir, ["true", "true"], { env: broken, timeoutMs: 60_000, quiet: true });
  assert.deepEqual([v.green, v.failures, v.failed, v.sandboxStart], [false, [], null, ["true", "true"]]);
  assert.deepEqual([sandboxStartStuck(v).stuck.cause, sandboxStartStuck(v).stuck.step], ["pendulum", "commands"], "no fix pass: the stage Blocks on Pendulum's cause");
  // The same exit from a command that started is its red.
  const red = await runValidation(dir, ["exit 1", "true"], { env: working, timeoutMs: 60_000, quiet: true });
  assert.deepEqual([red.failures.map((f) => f.command), red.sandboxStart], [["exit 1"], []]);
  assert.equal(sandboxStartStuck(red), red);
  // Recorded from structure as it happened: the stage's record has the kind, and the decision model is not asked.
  const asked = decider("commands_ran");
  const f = await stageFaults({ streams: [execItem("make", SANDBOX_OUT, 1)], check: asked.check, seen: stageFaultKinds() });
  assert.deepEqual([f.kinds, f.unjudged, asked.asked.length], [["sandbox-start"], [], 0]);
});

test("faults: a validation red in several Objectives is named by its check, failed step and annotated test, and a different test is another red", async () => {
  const annotation = (path, title, level = "failure") => ({ path, title, annotation_level: level, message: "any text" });
  const redOf = (notes) => checkReds([{ id: 1, name: "tests" }], { stepOf: () => "Run the tests", annotationsOf: () => notes });
  const slow = [annotation("scripts/file-limit.mjs", "test/slow.journey.test.ts"), annotation(".github", null), annotation("src/a.ts", "a warning", "warning")];
  // The same slow test fails three Objectives (with other messages each time); a fourth fails another test; a fifth's check has no annotation.
  const comments = [
    stage(50, "work", "c1", "2026-12-11T05:00:00Z", { faults: { kinds: [], unjudged: [], failed: 0, reds: await redOf(slow) } }),
    stage(50, "work", "c2", "2026-12-11T06:00:00Z", { faults: { kinds: [], unjudged: [], failed: 0, reds: await redOf(slow) } }),
    stage(51, "work", "d1", "2026-12-11T07:00:00Z", { faults: { kinds: [], unjudged: [], failed: 0, reds: await redOf(slow) } }),
    stage(52, "work", "e1", "2026-12-11T09:00:00Z", { faults: { kinds: [], unjudged: [], failed: 0, reds: await redOf(slow) } }),
    stage(53, "work", "f1", "2026-12-11T10:00:00Z", { faults: { kinds: [], unjudged: [], failed: 0, reds: await redOf([annotation("test/other.test.ts", "other")]) } }),
    stage(54, "work", "g1", "2026-12-11T11:00:00Z", { faults: { kinds: [], unjudged: [], failed: 0, reds: await redOf([]) } }),
    stage(55, "work", "h1", "2026-12-11T12:00:00Z", { faults: { kinds: [], unjudged: [], failed: 0, reds: await redOf(null) } }),
  ];
  const { json: r } = await report(world(comments, [50, 51, 52, 53, 54, 55]), "2026-12-11", "2026-12-12");
  assert.deepEqual(r.faults.reds.items, [
    { command: null, check: "tests", step: "Run the tests", path: "scripts/file-limit.mjs", title: "test/slow.journey.test.ts", objectives: [50, 51, 52], stages: 4, first: "2026-12-11T05:00:00Z", last: "2026-12-11T09:00:00Z" },
    { command: null, check: "tests", step: "Run the tests", path: null, title: null, objectives: [54, 55], stages: 2, first: "2026-12-11T11:00:00Z", last: "2026-12-11T12:00:00Z" },
  ]);
});

test("faults (#1224): a red seen in two or more stages of one UTC day is listed for that day with its failing file, its count and its Objectives", async () => {
  const test1 = { check: "tests", step: "Run the tests", path: "test/scaffold.journey.test.ts", title: "scaffolds a world" };
  const local = { command: "pnpm test" };
  const red = (...reds) => ({ faults: { kinds: [], unjudged: [], failed: 0, reds } });
  const comments = [
    // Day one: the check's red in three stages of two Objectives, the command's in two stages of one; another red once.
    stage(70, "work", "a1", "2026-12-12T01:00:00Z", red(test1, local)),
    stage(70, "review", "a2", "2026-12-12T03:00:00Z", red(test1, local)),
    stage(71, "work", "b1", "2026-12-12T23:59:00Z", red(test1, { ...test1, path: "test/other.test.ts" })),
    // Day two: each once, in a stage of a third Objective: on no list, though the same reds as the day before.
    stage(72, "work", "c1", "2026-12-13T00:01:00Z", red(test1, local)),
  ];
  const { json: r } = await report(world(comments, [70, 71, 72]), "2026-12-12", "2026-12-14");
  assert.deepEqual(r.faults.daily, {
    rankBy: "stages",
    items: [
      { day: "2026-12-12", command: null, ...test1, stages: 3, objectives: [70, 71] },
      { day: "2026-12-12", command: "pnpm test", check: null, step: null, path: null, title: null, stages: 2, objectives: [70] },
    ],
  });
});

test("faults: Blocks whose exit record names Pendulum's cause are listed with their stage and PR", async () => {
  const comments = [
    stage(60, "work", "w1", "2026-12-11T01:00:00Z", { faults: { kinds: [], unjudged: [], failed: 0, reds: [] } }),
    stage(61, "work", "w2", "2026-12-11T06:00:00Z"),
    // A restart kept the earlier records under its renamed head: they still count.
    comment(60, exitsBody(60, [{ kind: "blocked", stage: "work", at: "2026-12-11T05:00:00Z", pr: 7, cause: "pendulum" }]).replace(...exitsRetire(60)), "2026-12-11T05:00:00Z"),
    comment(61, exitsBody(61, [{ kind: "blocked", stage: "review", at: "2026-12-10T05:00:00Z", cause: "pendulum" }, { kind: "blocked", stage: "work", at: "2026-12-11T07:00:00Z", cause: "work" }, { kind: "blocked", stage: "work", at: "2026-12-11T08:00:00Z" }, { kind: "blocked", stage: "review", at: "2026-12-11T09:00:00Z", cause: "pendulum" }]), "2026-12-11T09:00:00Z"),
  ];
  const { json: r } = await report(world(comments, [60, 61]), "2026-12-11", "2026-12-12");
  assert.deepEqual(r.faults.pendulumBlocks, { rankBy: "at", items: [{ issue: 60, stage: "work", at: "2026-12-11T05:00:00Z", pr: 7 }, { issue: 61, stage: "review", at: "2026-12-11T09:00:00Z", pr: null }], uncaused: 1 });
  // The stages that wrote no faults line are counted, never read as faultless.
  assert.equal(r.faults.repeated.unrecorded, 1);
});

test("faults: the stage's record is in its usage record and its progress comment's line, which keeps the reds that fit and counts the rest", () => {
  const reds = Array.from({ length: 400 }, (_, i) => ({ check: "tests", step: "Run the tests", path: `test/file-${i}.test.ts`, title: `case ${i} --> <b>` }));
  const rec = { kinds: ["sandbox-start"], unjudged: [], failed: 9, reds };
  const line = faultsMarker(rec);
  assert.ok(line.length <= FINDINGS_MAX);
  const back = faultsOf(`head\n${line}\nmore`);
  assert.deepEqual(back.kinds, ["sandbox-start"]);
  assert.equal(back.failed, 9);
  assert.ok(back.reds.length > 0 && back.reds.length < reds.length);
  assert.equal(back.reds.length + back.more, reds.length);
  assert.deepEqual(back.reds[0], { command: null, ...reds[0] });
  const dir = mkdtempSync(join(tmpdir(), "usage-faults-"));
  writeUsage(dir, { harness: "codex", model: "gpt-6.1-sol", records: [], passes: 0, exit: "delivered", reason: "", credentialBasis: "none", faults: rec });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).faults, rec);
});

test("faults: a PR Pendulum updated again with no merge between is listed from its line on the issue, with its count and its merge", async () => {
  const updates = [
    { at: "2026-12-11T15:02:00Z", how: "rebase", on: "conflict" },
    { at: "2026-12-11T18:10:00Z", how: "update", on: "behind" },
    { at: "2026-12-12T09:30:00Z", how: "rebase", on: "conflict" },
  ];
  const ready = Date.parse("2026-12-11T13:48:41Z");
  const comments = [
    stage(40, "work", "w1", "2026-12-11T01:00:00Z"),
    comment(40, updateLineBody(40, { pr: 41, ready, updates, merged: "2026-12-12T22:00:00Z" }), "2026-12-11T18:10:00Z"),
    stage(42, "work", "w2", "2026-12-11T02:00:00Z"),
    comment(42, updateLineBody(42, { pr: 43, ready, updates: updates.slice(0, 2) }), "2026-12-11T18:10:00Z"),
  ];
  const { json: r } = await report(world(comments, [40, 42]), "2026-12-11", "2026-12-13");
  assert.deepEqual(r.faults.updates, {
    rankBy: "updates",
    items: [
      { issue: 40, pr: 41, updates: 3, first: "2026-12-11T15:02:00Z", last: "2026-12-12T09:30:00Z", merged: "2026-12-12T22:00:00Z", closed: null },
      { issue: 42, pr: 43, updates: 2, first: "2026-12-11T15:02:00Z", last: "2026-12-11T18:10:00Z", merged: null, closed: null },
    ],
  });
});
