import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { codexRunnerLayout } from "../scripts/lib/codex-runner.mjs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLAUDE_SUBAGENT_WAIT_MS, CLAUDE_WAIT_MS, CODEX_WAIT_MS, CODEX_WIDE_MODELS, CODEX_INSTRUCTIONS_SH, CODEX_PROJECT_DOC_BYTES, agentsFiles, codexCompactionDefault, codexInstructionsArg, codexRepositoryInstructions, contextRules, contextSettings, keepCopilotNested, promptWithRules } from "../scripts/lib/context.mjs";
import { HARNESS_IDLE_MS, harnessCommand } from "../scripts/lib/harness.mjs";
import { codexInstructions } from "../scripts/lib/checkout.mjs";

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

test("#1542 a Codex stage's developer instructions carry the repository's AGENTS.md from a file: the root's text, nested files by name, tracked regular files only, within one argument", () => {
  const row = (mode, path, stage = 0) => `${mode} 0123456789abcdef0123456789abcdef01234567 ${stage}\t${path}`;
  const listing = [row("100644", "AGENTS.md"), row("100755", "pkg/api/AGENTS.md"), row("120000", "linked/AGENTS.md"), row("100644", "merge/AGENTS.md", 2), row("100644", "odd`name/AGENTS.md"), row("100644", "docs/NOT-AGENTS.md"), ""].join("\0");
  assert.deepEqual(agentsFiles(listing).map((f) => f.path), ["AGENTS.md", "pkg/api/AGENTS.md", "odd`name/AGENTS.md"]);
  const text = codexRepositoryInstructions("/c", listing, "Don't use npm.\x7f\n");
  assert.deepEqual(text.split("\n").filter((l) => l.startsWith("- ")), ["- `pkg/api/`: `pkg/api/AGENTS.md`"], "a link, an unmerged entry and a path the text cannot quote are left out");
  assert.equal(text.split("\n")[3], "Don't use npm.\x7f");
  assert.equal(codexRepositoryInstructions("/c", row("120000", "AGENTS.md"), "x"), null, "a root AGENTS.md that is a link is not the repository's text");
  const { arg, cut } = codexInstructionsArg("/c", listing, "Don't use npm.\x7f\n", 128 * 1024);
  assert.equal(cut, null);
  assert.equal(arg, `developer_instructions=${JSON.stringify(`${contextRules("codex")}\n\n${text}`).replace("\x7f", "\\u007f")}`, "a TOML string: DEL escaped");
  // Every byte a control character, six bytes each once escaped: the list goes first, then the root file's end.
  const long = codexInstructionsArg("/c", listing, "\x01".repeat(CODEX_PROJECT_DOC_BYTES), 128 * 1024);
  assert.ok(Buffer.byteLength(long.arg) < 128 * 1024 && long.cut.nested === 1 && long.cut.rootBytes < CODEX_PROJECT_DOC_BYTES && long.cut.rootBytes > 0);
  // The launch: the file's text in the argument's place, whatever quotes it holds.
  const dir = mkdtempSync(join(tmpdir(), "ci-"));
  const file = codexInstructions(dir, arg);
  const built = (o) => harnessCommand({ harness: "codex", prompt: "P", maxUsd: 1, local: { codexDir: dir, addDirs: [], domains: [] }, ...o });
  assert.equal(built({}).instructionsFile, file);
  assert.deepEqual(codexConfig(built({}).args, "developer_instructions"), [], "not on the sandbox's command line");
  const ran = spawnSync("/bin/sh", ["-c", CODEX_INSTRUCTIONS_SH, "x", file, process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...built({}).args], { encoding: "utf8" });
  assert.deepEqual(codexConfig(JSON.parse(ran.stdout).slice(1), "developer_instructions"), [arg.slice("developer_instructions=".length)]);
  assert.equal(spawnSync("/bin/sh", ["-c", CODEX_INSTRUCTIONS_SH, "x", join(dir, "none"), "true"]).status, 72, "an unreadable file ends the launch");
  assert.equal(built({ instructions: false }).instructionsFile, null, "a reviewer call's rules come from the default branch (#1378)");
  assert.equal(JSON.parse(codexConfig(built({ instructions: false }).args, "developer_instructions")[0]), contextRules("codex"));
  assert.equal(harnessCommand({ harness: "codex", prompt: "P", maxUsd: 1, runner: { ...codexRunnerLayout({ user: "a", uid: 1, gid: 1, home: "/home/a" }), rolesDir: dir, clone: "/c", domains: [], present: new Set() } }).instructionsFile, file, "on a runner too, from its roles directory");
  codexInstructions(dir, null);
  assert.equal(built({}).instructionsFile, null, "a repository with none");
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

test("#1609 Copilot's prompt names each nested AGENTS.md of its checkout, and never a reviewer call's", () => {
  const row = (path) => `100644 0123456789abcdef0123456789abcdef01234567 0\t${path}`;
  keepCopilotNested("/c", [row("AGENTS.md"), row("pkg/api/AGENTS.md"), ""].join("\0"));
  const named = (o) => promptWithRules("copilot", "P", o).split("\n").filter((l) => l.startsWith("- `"));
  assert.deepEqual(named({ clone: "/c" }), ["- `pkg/api/`: `pkg/api/AGENTS.md`"]);
  assert.deepEqual(named({ clone: null }), []);
  keepCopilotNested("/c", row("AGENTS.md"));
  assert.deepEqual(named({ clone: "/c" }), []);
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
