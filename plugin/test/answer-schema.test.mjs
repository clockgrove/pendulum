import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ANSWER_SCHEMA_ARG, ANSWER_SCHEMA_SH, runHarness } from "../scripts/lib/harness.mjs";
import { reviewSchema } from "../scripts/lib/logic.mjs";

// A pass with an answer schema (runHarness `schema`): the reviewer's (logic.mjs reviewSchema) and the re-check's
// (finding-check.mjs recheckSchema). The CLI holds the answer to it, and the record's `structured` is what is read.

const SCHEMA = reviewSchema({ entries: [{ id: "A", text: "a" }] });
const ANSWER = { acceptance: [{ entry: "A", met: true, path: null, line: null, evidence: "e", deferred: false, decision: null }], comments: [] };

/**
 * A stand-in CLI `name` that logs its argv and the file its --output-schema names (read while it runs), then prints
 * `out`.
 */
function fakeCli(name, out) {
  const bin = mkdtempSync(join(tmpdir(), `pendulum-answer-${name}-`));
  const log = join(bin, "call.json");
  const code = `const fs = require("node:fs");
const args = process.argv.slice(2);
const at = args.indexOf("--output-schema");
fs.readFileSync(0);
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, schemaFile: at < 0 ? null : args[at + 1], schema: at < 0 ? null : fs.readFileSync(args[at + 1], "utf8") }));
process.stdout.write(${JSON.stringify(out)});`;
  writeFileSync(join(bin, name), `#!${process.execPath}\n${code}\n`, { mode: 0o755 });
  return { bin, call: () => JSON.parse(readFileSync(log, "utf8")) };
}

const lines = (events) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
const run = (harness, bin) => runHarness({ harness, model: "m", prompt: "p", maxUsd: 0, cwd: bin, env: { HOME: process.env.HOME, PATH: `${bin}:${process.env.PATH}` }, timeoutMs: 60_000, label: "review", reviewer: true, schema: SCHEMA });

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
