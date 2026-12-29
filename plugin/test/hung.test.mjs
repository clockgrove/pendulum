import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baseOutcome } from "../scripts/lib/base-proofs.mjs";
import { commandInterrupted, commandResult, repairEnd } from "../scripts/lib/checkout.mjs";
import { namedTestResult } from "../scripts/lib/finding-check.mjs";
import { HARNESS_IDLE_MS } from "../scripts/lib/harness.mjs";
import { reviewUnread } from "../scripts/lib/handoff.mjs";
import { harnessActivity } from "../scripts/lib/logic.mjs";
import { agentRoute, cpuTimeMs, hangVerdict, harnessHome, processReading, runMembers, runReading } from "../scripts/lib/proc.mjs";
import { commandRun } from "../scripts/lib/reds.mjs";

// A silent run is judged from its own state, never the silence (#388): the verdict from two readings of the run's
// processes, and the count of command items the harness's stream has open.
const line = (o) => JSON.stringify(o);
const started = line({ type: "item.started", item: { id: "i1", type: "command_execution", command: "pnpm test" } });
const completed = line({ type: "item.completed", item: { id: "i1", type: "command_execution", exit_code: 0 } });

test("harnessHome: a CLI's install directory, symlinks resolved: its npm package, else its own directory; never one of the system's command directories", () => {
  const root = mkdtempSync(join(tmpdir(), "pendulum-home-"));
  try {
    const pkg = join(root, "lib", "node_modules", "@openai", "codex");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    writeFileSync(join(pkg, "bin", "codex.js"), "");
    mkdirSync(join(root, "bin"));
    symlinkSync(join(pkg, "bin", "codex.js"), join(root, "bin", "codex"));
    const plain = join(root, "releases", "1.0", "bin");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, "codex"), "");
    symlinkSync(join(plain, "codex"), join(root, "bin", "codex2"));
    const env = { PATH: join(root, "bin") };
    assert.deepEqual([harnessHome(join(root, "bin", "codex"), env), harnessHome(join(root, "bin", "codex2"), env), harnessHome(join(root, "none"), env)], [pkg, plain, null].map((p) => (p ? realpathSync(p) : null)));
    // A CLI in a directory of the system's own commands, or on PATH, or above one: no harness home.
    const sh = realpathSync("/bin/sh");
    assert.equal(harnessHome(sh, env), null, "a SAFE_PATH directory");
    assert.equal(harnessHome(join(root, "bin", "codex"), { PATH: `${join(pkg, "bin")}:${join(root, "bin")}` }), null, "a PATH directory inside it");
    writeFileSync(join(root, "bin", "tool"), "");
    assert.equal(harnessHome(join(root, "bin", "tool"), env), null, "a PATH directory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runReading and hangVerdict: what cannot be read decides nothing", async () => {
  const gone = spawn("true");
  await new Promise((r) => gone.on("exit", r));
  for (const procfs of [true, false]) assert.equal(await runReading(gone.pid, { procfs }), null, `procfs ${procfs}: a run not found is unknown, not idle`);
  assert.equal(await runReading(process.pid, { agent: { cgroup: "/sys/fs/cgroup/pendulum-no-such-cgroup" } }), null, "an agent's cgroup unread is unknown");
  const reading = (procs, ioRead = true) => ({ procs: new Map(procs.map((p, i) => [`${i}:1`, p])), ioRead });
  const harness = { pid: 1, ppid: 0, cpu: 5, io: { rchar: 10, wchar: 0 }, role: "harness" };
  const command = { pid: 2, ppid: 1, cpu: 5, io: { rchar: 10, wchar: 0 }, role: "command" };
  const r = reading([harness, command]);
  assert.deepEqual([hangVerdict(null, r, { open: 1 }), hangVerdict(r, null, { open: 1 }), hangVerdict(r, r, { heard: true, open: 1 })], [null, null, false]);
  assert.equal(hangVerdict(r, r, { open: 1 }), true, "an open command with no progress is hung");
  // Progress by the open command, CPU or I/O, keeps the run (#388).
  assert.equal(hangVerdict(r, reading([harness, { ...command, cpu: 6 }]), { open: 1 }), false);
  assert.equal(hangVerdict(r, reading([harness, { ...command, io: { rchar: 11, wchar: 0 } }]), { open: 1 }), false);
  assert.deepEqual([hangVerdict(null, null, { streams: true }), hangVerdict(r, r)], [true, null], "no command open: a streaming harness's silence decides, readings or not; another's cannot");
  const unreadCommand = reading([harness, { ...command, io: null }]);
  assert.equal(hangVerdict(unreadCommand, unreadCommand, { open: 1 }), null, "a command whose I/O cannot be read");
  const unclassified = reading([harness, { ...command, role: null }]);
  assert.equal(hangVerdict(unclassified, unclassified, { open: 1 }), null, "a process that cannot be classified");
  assert.equal(hangVerdict(reading([harness]), reading([harness]), { open: 1 }), null, "an item open with no command process (a sub-agent)");
  const macos = reading([{ ...harness, io: null }, { ...command, io: null }], false);
  assert.equal(hangVerdict(macos, macos, { open: 1 }), true, "without I/O counts the command's CPU decides");
  assert.equal(agentRoute(["-n", "/usr/bin/env", "codex", "--", "--unit=pendulum-agent-x"]), null, "only systemd-run's own options name a unit");
  assert.deepEqual(agentRoute(["-n", "/usr/bin/unshare", "/bin/bash", "-c", "…", "pendulum-agent-wrap", "/home/a", "/home/a/tmp", "/home/a", "a", "/usr/bin", "/sys/fs/cgroup/pendulum-agent/main", "codex"]), { cgroup: "/sys/fs/cgroup/pendulum-agent/main" });
  assert.deepEqual(["00:01:02", "1:02.03", "1-00:00:00", "0:00.5", "x"].map(cpuTimeMs), [62_000, 62_030, 86_400_000, 500, null]);
});

test("a silent shell alone can be hung", () => {
  const rows = new Map([[1, { ppid: 0, start: 1, cpu: 5 }]]);
  const r = processReading(1, rows, new Set([1]), {});
  assert.equal(hangVerdict(r, r, { open: 1 }), true);
});

test("the local command starts at its tag inside the sandbox and includes untagged children", () => {
  const rows = new Map([[1, { ppid: 0 }], [2, { ppid: 1 }], [3, { ppid: 2 }]]);
  assert.deepEqual(runMembers(1, rows, { tagged: [2] }), new Set([2, 3]));
});

test("parallel namespace commands share a cgroup but only their own work counts", () => {
  const rows = new Map([[1, { ppid: 0 }], [2, { ppid: 1 }], [3, { ppid: 0 }]]);
  assert.deepEqual(runMembers(1, rows, { agent: { cgroup: "/lane" }, cgroup: [2, 3] }), new Set([2]));
});

test("a hung command whose sandbox exits zero proves nothing on the starting commit", () => {
  const r = commandResult({ code: 0, idle: true, timedOut: false, stdout: "", stderr: "" });
  assert.equal(baseOutcome(r, "passed"), "unrun");
  assert.deepEqual([r.ok, r.code, r.timedOut, r.hungMs], [false, null, false, HARNESS_IDLE_MS]);
});

test("a hung named test leaves the finding unchecked with or without the fix", () => {
  const failed = { code: null, hungMs: HARNESS_IDLE_MS };
  assert.ok(namedTestResult("npm test", { green: false, failed }).unchecked);
});

test("a hung command stays interrupted for base comparisons", () => {
  const run = commandRun({ command: "npm test", ok: false, code: null, hungMs: HARNESS_IDLE_MS });
  assert.equal(commandInterrupted(run), true);
});

test("a hung repair on a continued checkout proceeds like a failed install", () => {
  assert.equal(repairEnd({ ok: false, code: null, hungMs: HARNESS_IDLE_MS }, { continued: true }).proceed, true);
});

test("#1595: a resolution's review whose pass ended no tool call ran no command in the checkout and is not accepted as one; any other review is", () => {
  const a = harnessActivity();
  assert.equal(a.snapshot().toolsEnded, 0);
  assert.equal(reviewUnread({ ok: true, toolsEnded: a.snapshot().toolsEnded }, { resolution: true }), true);
  a.feed(line({ type: "tool.execution_start", data: { toolCallId: "call_0", toolName: "bash", toolTitle: "Running command", arguments: { command: "git diff a b", description: "read" }, turnId: "0" } }));
  a.feed(line({ type: "tool.execution_complete", data: { toolCallId: "call_0", success: true, result: { content: "diff" } } }));
  assert.equal(a.snapshot().toolsEnded, 1);
  assert.equal(reviewUnread({ ok: true, toolsEnded: a.snapshot().toolsEnded }, { resolution: true }), false);
  assert.deepEqual([reviewUnread({ ok: true, toolsEnded: 0 }), reviewUnread({ ok: false, toolsEnded: 0 }, { resolution: true }), reviewUnread({ ok: true }, { resolution: true })], [false, false, false], "a review of no resolution, a pass that failed, a record with no count");
});

test("#1609 harnessActivity counts Copilot's tool calls, from the events its CLI prints for a view and a command", () => {
  const a = harnessActivity();
  a.feed(line({ type: "tool.execution_start", data: { toolCallId: "call_0", toolName: "view", toolTitle: "Viewing file", arguments: { path: "/c/part/a.txt" }, turnId: "0" } }));
  a.feed(line({ type: "tool.execution_complete", data: { toolCallId: "call_0", success: true, result: { content: "hello" } } }));
  assert.deepEqual([a.snapshot().toolCalls, a.snapshot().lastTool], [1, "view"]);
  a.feed(line({ type: "tool.execution_start", data: { toolCallId: "call_1", toolName: "bash", toolTitle: "Running command", arguments: { command: "cat part/a.txt", description: "read" }, turnId: "1" } }));
  a.feed(line({ type: "tool.shell_output", data: { toolCallId: "call_1", stream: "stdout", text: "hello", sequence: 0 } }));
  assert.equal(a.snapshot().toolCalls, 2);
});

test("harnessActivity: open() counts each open command item once, a Claude sub-agent's task included", () => {
  const a = harnessActivity();
  a.feed(line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Task", input: { description: "look" } }] } }));
  a.feed(line({ type: "system", subtype: "task_started", task_id: "k1", task_type: "local_agent", description: "look" }));
  assert.equal(a.open(), 1);
  a.feed(line({ type: "system", subtype: "task_started", task_id: "k2", task_type: "local_bash", description: "server" }));
  a.feed(line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } }));
  assert.equal(a.open(), 1, "the background shell");
  a.feed(line({ type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash" } }));
  a.feed(started);
  assert.equal(a.open(), 3);
  a.feed(completed);
  a.feed(line({ type: "tool.execution_complete", data: { toolCallId: "c1", success: true } }));
  assert.equal(a.open(), 1);
});
