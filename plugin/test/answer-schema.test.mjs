import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ANSWER_SCHEMA_ARG, ANSWER_SCHEMA_SH, SETTLE, runHarness, seedSessionTotal } from "../scripts/lib/harness.mjs";
import { reviewSchema } from "../scripts/lib/logic.mjs";

// A pass with an answer schema (runHarness `schema`): the reviewer's (logic.mjs reviewSchema) and the re-check's
// (finding-check.mjs recheckSchema). The CLI holds the answer to it, and the record's `structured` is what is read.

const SCHEMA = reviewSchema({ entries: [{ id: "A", text: "a" }] });
const ANSWER = { acceptance: [{ entry: "A", met: true, path: null, line: null, evidence: "e", deferred: false, decision: null }], comments: [], removal: { kind: "none", lost: "", path: null, asked: null } };

/**
 * A stand-in CLI `name` that logs its argv and the file its --output-schema names (read while it runs), then prints
 * `out`.
 */
function fakeCli(name, out, background = null) {
  const bin = mkdtempSync(join(tmpdir(), `pendulum-answer-${name}-`));
  const log = join(bin, "call.json");
  const code = `const fs = require("node:fs");
const args = process.argv.slice(2);
const at = args.indexOf("--output-schema");
fs.readFileSync(0);
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, schemaFile: at < 0 ? null : args[at + 1], schema: at < 0 ? null : fs.readFileSync(args[at + 1], "utf8") }));
${background ? `require("node:child_process").spawn(${JSON.stringify(background)});` : ""}
process.stdout.write(${JSON.stringify(out)});`;
  writeFileSync(join(bin, name), `#!${process.execPath}\n${code}\n`, { mode: 0o755 });
  return { bin, call: () => JSON.parse(readFileSync(log, "utf8")) };
}

const lines = (events) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
const run = (harness, bin, onLine, resume) => runHarness({ harness, model: "m", prompt: "p", maxUsd: 0, cwd: bin, env: { HOME: process.env.HOME, PATH: `${bin}:${process.env.PATH}` }, timeoutMs: 60_000, label: "review", reviewer: true, schema: SCHEMA, onLine, resume });

const usage = (output_tokens, calls = 1) => ({ input_tokens: 9 * calls, cache_read_input_tokens: 7 * calls, cache_creation_input_tokens: 3 * calls, output_tokens });
const init = (session_id) => ({ type: "system", subtype: "init", session_id, claude_code_version: "2.1.325" });
const project = join(process.env.HOME, ".claude", "projects", "checkout");
const message = (sessionId, id, out) => ({ type: "assistant", sessionId, message: { id, usage: usage(out) } });

// cat waits on its open stdin. Observe the stop count after the last event, then advance through the grace.
async function held(t, { resume, result, agents = [] }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const abort = t.mock.method(AbortController.prototype, "abort");
  const call = (id, input) => ({ type: "assistant", message: { id, content: [{ type: "tool_use", name: "StructuredOutput", id, input }], usage: usage(2) } });
  const reply = (id, is_error) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error }] } });
  const events = [
    init(resume ?? result.session_id),
    { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "job", task_type: "local_bash" }] },
    ...agents,
    call("first", {}), reply("other", false), reply("first", true),
    call("second", ANSWER), reply("second", false),
    ...(result ? [result] : []),
  ];
  const cli = fakeCli("claude", lines(events), "cat");
  t.after(() => rmSync(cli.bin, { recursive: true, force: true }));
  let read = 0;
  let before;
  const rec = await run("claude", cli.bin, () => {
    if (++read === events.length) queueMicrotask(() => {
      before = abort.mock.callCount();
      t.mock.timers.tick(SETTLE.graceMs);
    });
  }, resume);
  return { rec, before, after: abort.mock.callCount() };
}

test("#1953: a session stopped after the grace keeps its spend and resumes from zero without a cost-state", async (t) => {
  const sid = "22222222-2222-2222-2222-222222222222";
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${sid}.jsonl`), lines([message(sid, "first", 35), message(sid, "second", 65)]));
  const result = { type: "result", subtype: "success", session_id: sid, structured_output: ANSWER, total_cost_usd: 0.25, usage: usage(100, 2) };
  const { rec, before, after } = await held(t, { result });
  assert.deepEqual([before, after], [0, 1]);
  assert.deepEqual([rec.ok, rec.structured, rec.usd, rec.tokens], [true, ANSWER, 0.25, { input: 38, cached: 14, written: 6, output: 100 }]);
  const cli = fakeCli("claude", lines([init(sid), { ...result, total_cost_usd: 0.75, usage: usage(150, 3) }]));
  t.after(() => rmSync(cli.bin, { recursive: true, force: true }));
  const next = await run("claude", cli.bin, null, sid);
  assert.deepEqual([rec.sessionTotal, next.usd, next.tokens.output], [undefined, 0.75, 150]);
});

test("#1953: a stopped session whose transcript cannot be read keeps the total it reported", async (t) => {
  const result = { type: "result", subtype: "success", session_id: "44444444-4444-4444-4444-444444444444", structured_output: ANSWER, total_cost_usd: 0.25, usage: usage(100, 2) };
  assert.equal((await held(t, { result })).rec.sessionTotal.usd, 0.25);
});

test("#1953: without a result, an accepted answer counts this pass's main and sub-agent messages once", async (t) => {
  const sid = "33333333-3333-3333-3333-333333333333";
  const agents = join(project, sid, "subagents");
  mkdirSync(agents, { recursive: true });
  seedSessionTotal(sid, { usd: 1, tokens: { input: 19, output: 500, cached: 7, written: 3 } });
  // The stream has the output count from the start of a message. The transcript repeats a message per block.
  writeFileSync(join(project, `${sid}.jsonl`), lines([message(sid, "earlier", 500), { type: "cost-state", totalCostUSD: 1 }, message(sid, "first", 35), message(sid, "second", 65), message(sid, "second", 65)]));
  writeFileSync(join(agents, "agent-a.jsonl"), lines([{ ...message(sid, "child", 42), isSidechain: true, agentId: "a" }]));
  const { rec } = await held(t, { resume: sid, agents: [{ ...message(sid, "child", 2), parent_tool_use_id: "spawn" }] });
  assert.deepEqual([rec.ok, rec.timedOut, rec.stopped, rec.structured], [true, false, false, ANSWER]);
  assert.deepEqual([rec.usd, rec.usdUnknownWhy, rec.tokens], [null, ["unreported"], { input: 57, cached: 21, written: 9, output: 142 }]);
  assert.equal(rec.sessionTotal.usd, 1);
});

test("Claude Code gets the answer schema as --json-schema, and its result's structured_output is the answer, whatever its text says", async () => {
  const sid = "11111111-1111-1111-1111-111111111111";
  const cli = fakeCli("claude", lines([{ type: "system", subtype: "init", session_id: sid }, { type: "result", subtype: "success", is_error: false, num_turns: 2, result: `Checked.\n${JSON.stringify(ANSWER)}\nSee {notes}.`, structured_output: ANSWER, session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 9, output_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }]));
  try {
    const rec = await run("claude", cli.bin);
    const { args } = cli.call();
    assert.deepEqual([rec.ok, rec.structured], [true, ANSWER]);
    assert.deepEqual(JSON.parse(args[args.indexOf("--json-schema") + 1]), SCHEMA);
  } finally {
    rmSync(cli.bin, { recursive: true, force: true });
  }
});

test("Codex reads the answer schema from the file --output-schema names, removed when the pass ends, and its last message is the answer", async () => {
  const cli = fakeCli("codex", lines([{ type: "thread.started", thread_id: "t1" }, { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(ANSWER) } }, { type: "turn.completed", usage: { input_tokens: 9, cached_input_tokens: 0, output_tokens: 9 } }]));
  try {
    const rec = await run("codex", cli.bin);
    const call = cli.call();
    assert.deepEqual([rec.ok, rec.structured, JSON.parse(call.schema), existsSync(call.schemaFile)], [true, ANSWER, SCHEMA, false]);
  } finally {
    rmSync(cli.bin, { recursive: true, force: true });
  }
});

test("Copilot, with no structured output, is asked nothing more; its last message read whole as one JSON value is the answer, prose around it none", async () => {
  const says = (content) => lines([{ type: "assistant.message", data: { content } }, { type: "result", exitCode: 0, usage: { premiumRequests: 1 } }]);
  for (const [content, want] of [[`\`\`\`json\n${JSON.stringify(ANSWER)}\n\`\`\``, ANSWER], [`Here: ${JSON.stringify(ANSWER)}`, null]]) {
    const cli = fakeCli("copilot", says(content));
    try {
      const rec = await run("copilot", cli.bin);
      assert.deepEqual([rec.structured, cli.call().args.some((a) => a.includes("schema"))], [want, false]);
    } finally {
      rmSync(cli.bin, { recursive: true, force: true });
    }
  }
});

test("on a runner, ANSWER_SCHEMA_SH writes the schema into the unit's /tmp as the agent and puts that file in place of its argument, the variable unset", () => {
  const text = JSON.stringify(SCHEMA);
  const [file, schema, left] = execFileSync("/bin/sh", ["-c", ANSWER_SCHEMA_SH, "pendulum-answer", "/bin/sh", "-c", 'echo "$1"; cat "$1"; echo; echo "${PENDULUM_ANSWER_SCHEMA-unset}"; rm -f "$1"', "x", ANSWER_SCHEMA_ARG], { env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", PENDULUM_ANSWER_SCHEMA: text }, encoding: "utf8" }).trimEnd().split("\n");
  assert.deepEqual([file === ANSWER_SCHEMA_ARG, schema, left], [false, text, "unset"]);
});
