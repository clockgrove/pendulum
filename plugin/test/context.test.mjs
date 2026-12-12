import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLAUDE_SUBAGENT_WAIT_MS, CLAUDE_WAIT_MS, CODEX_WAIT_MS, CODEX_WIDE_MODELS, codexCompactionDefault, contextRules, contextSettings, promptWithRules } from "../scripts/lib/context.mjs";
import { HARNESS_IDLE_MS, harnessCommand } from "../scripts/lib/harness.mjs";

const agents = join(dirname(fileURLToPath(import.meta.url)), "..", "agents");
const PRICES = JSON.parse(readFileSync(join(agents, "..", "scripts", "lib", "codex-prices.json"), "utf8"));
const HOUR = 60 * 60_000;
const flag = (args, name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const codexConfig = (args, key) => flag(args, "-c").filter((v) => v.startsWith(`${key}=`)).map((v) => v.slice(key.length + 1));

test("#1061 Codex: the rules are its developer instructions, with the wait they name under its cache's three minutes", () => {
  const { args } = harnessCommand({ harness: "codex", model: "gpt-6.3-astra", prompt: "P", maxUsd: 1 });
  const [rules] = codexConfig(args, "developer_instructions");
  assert.equal(JSON.parse(rules), contextRules("codex"));
  assert.ok(contextRules("codex").includes(`yield_time_ms: ${CODEX_WAIT_MS}`));
  assert.ok(CODEX_WAIT_MS >= 60_000 && CODEX_WAIT_MS < 180_000);
  assert.equal(args.at(-1), "-", "the prompt still comes on stdin, last");
});

test("#1061 Codex: a model with a window wider than the long-context line compacts below it, unless the repository set a window", () => {
  for (const model of CODEX_WIDE_MODELS) {
    assert.ok(codexCompactionDefault(model) < PRICES.longContextAbove);
    assert.deepEqual(codexConfig(harnessCommand({ harness: "codex", model, prompt: "P", maxUsd: 1 }).args, "model_auto_compact_token_limit"), [String(codexCompactionDefault(model))]);
    assert.equal(codexCompactionDefault(`openai/${model}`), codexCompactionDefault(model), "the gateway's model id");
    assert.equal(codexCompactionDefault(`${model}-2026-11-05`), codexCompactionDefault(model), "a dated snapshot");
    assert.deepEqual(codexConfig(harnessCommand({ harness: "codex", model, prompt: "P", maxUsd: 1, compaction: "150000" }).args, "model_auto_compact_token_limit"), ["150000"]);
  }
  assert.equal(codexCompactionDefault("gpt-6.3-astra"), null);
  assert.equal(codexCompactionDefault("gpt-6.1-solar"), null, "another model whose id starts the same");
  assert.deepEqual(codexConfig(harnessCommand({ harness: "codex", model: "gpt-6.3-astra", prompt: "P", maxUsd: 1 }).args, "model_auto_compact_token_limit"), []);
});

test("#1061 Claude Code: the rules are appended to its system prompt; one Bash call may block for half an hour only where the cache lasts the hour", () => {
  const hour = harnessCommand({ harness: "claude", model: "claude-opus-5-5", prompt: "P", maxUsd: 1, cacheMs: HOUR });
  assert.deepEqual(flag(hour.args, "--append-system-prompt"), [contextRules("claude", { cacheMs: HOUR })]);
  assert.equal(hour.env.BASH_MAX_TIMEOUT_MS, String(CLAUDE_WAIT_MS.hour));
  assert.ok(contextRules("claude", { cacheMs: HOUR }).includes(`${CLAUDE_WAIT_MS.hour} ms`));
  // Under the cache's hour, and under the window after which Pendulum judges an idle command hung.
  assert.ok(CLAUDE_WAIT_MS.hour < HOUR && CLAUDE_WAIT_MS.hour < HARNESS_IDLE_MS);
  const short = harnessCommand({ harness: "claude", model: "claude-opus-5-5", prompt: "P", maxUsd: 1, cacheMs: 5 * 60_000 });
  assert.equal("BASH_MAX_TIMEOUT_MS" in short.env, false);
  assert.ok(flag(short.args, "--append-system-prompt")[0].includes(`${CLAUDE_WAIT_MS.cli} ms`));
  // The same text on every run of a kind, so the cached system prompt stays one.
  assert.equal(contextRules("claude", { cacheMs: HOUR }), flag(harnessCommand({ harness: "claude", prompt: "Q", maxUsd: 9, cacheMs: HOUR, resume: "s" }).args, "--append-system-prompt")[0]);
});

test("#1061 a run launched as an agent reads the rules once, in its agent file", () => {
  const claude = harnessCommand({ harness: "claude", model: "claude-fable-5-2", prompt: "P", maxUsd: 1, cacheMs: HOUR, agent: "reviewer" });
  assert.deepEqual(flag(claude.args, "--append-system-prompt"), []);
  assert.equal("BASH_MAX_TIMEOUT_MS" in claude.env, false);
  assert.equal(promptWithRules("copilot", "P", { agent: "reviewer" }), "P");
});

test("#1061 Copilot has no instruction channel: its rules lead the prompt; the others' prompts are untouched", () => {
  assert.equal(promptWithRules("copilot", "P"), `${contextRules("copilot")}\n\n---\n\nP`);
  for (const h of ["claude", "codex"]) assert.equal(promptWithRules(h, "P"), "P");
  assert.deepEqual(contextSettings("copilot"), { args: [], env: {} });
});

test("#1061 no rule leaves a placeholder, and every sub-agent file carries its harness's rules with its own wait", () => {
  for (const h of ["claude", "codex", "copilot"]) assert.equal(contextRules(h, { cacheMs: HOUR }).match(/\{\{\w+\}\}/g), null, h);
  const tail = (text) => text.split("\n").slice(1).join("\n");
  for (const [dir, harness, wait] of [["codex", "codex", CODEX_WAIT_MS], ["claude", "claude", CLAUDE_SUBAGENT_WAIT_MS], ["copilot", "copilot", null]]) {
    for (const f of readdirSync(join(agents, dir))) {
      const text = readFileSync(join(agents, dir, f), "utf8");
      // The lines after the first are the same for the main conversation and a sub-agent, but for the wait they name.
      const rules = tail(contextRules(harness, { cacheMs: HOUR })).split("\n").filter((l) => !l.includes("ms"));
      for (const line of rules) assert.ok(text.includes(line), `${dir}/${f}`);
      if (wait) assert.ok(text.includes(String(wait)), `${dir}/${f}`);
    }
  }
  assert.ok(CLAUDE_SUBAGENT_WAIT_MS < 5 * 60_000);
});
