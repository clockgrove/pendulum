#!/usr/bin/env node
// Render agents/source.json into the three harness formats. Node 24, no dependencies.
//   node agents/render.mjs            writes claude/, codex/, copilot/ beside this file
//   node agents/render.mjs --check    writes nothing; exits 1 naming each file that differs from its render
// The model is pinned in every file and never passed at spawn time (Codex drops a
// spawn-time model for role agents). A null copilot model means Copilot's default:
// the file then carries no model line and no model-policy, since there is nothing to require.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { agents, contextRules } = JSON.parse(readFileSync(join(here, "source.json"), "utf8"));
// The context rules a sub-agent gets with its instructions (scripts/lib/context.mjs gives the main conversation its own):
// an agent file's instructions stand in for the session's, so each carries them. A Claude Code sub-agent's prompt cache
// lasts five minutes, so its waits stay under that.
const rules = (harness) => contextRules.text[harness].replaceAll("{{wait_ms}}", String(harness === "claude" ? contextRules.waitMs.claudeSubagent : contextRules.waitMs[harness] ?? ""));
const withRules = (a, harness) => `${a.instructions}\n\n${rules(harness)}`;
for (const a of agents) {
  if (!a.models?.claude || !a.models?.codex?.model || !a.models?.codex?.reasoning_effort) throw new Error(`${a.name}: models.claude and models.codex.{model,reasoning_effort} are required (copilot may be null for the Copilot default)`);
}

const yamlString = (s) => JSON.stringify(s);
const tomlString = (s) => JSON.stringify(s);
const tomlMultiline = (s) => `"""\n${s.trim().replace(/\\/g, "\\\\").replace(/"""/g, '\\"""')}"""`;

// Claude Code offers StructuredOutput only on a run with an answer schema (--json-schema), and an agent whose tools list
// leaves it out cannot answer such a run (2.1.347, checked live): every Claude agent lists it.
function claude(a) {
  return [
    "---",
    `name: ${a.name}`,
    `description: ${yamlString(a.description)}`,
    `tools: ${[...new Set([...a.tools, "StructuredOutput"])].join(", ")}`,
    `model: ${a.models.claude}`,
    ...(a.models.claude_effort ? [`effort: ${a.models.claude_effort}`] : []),
    "---",
    "",
    withRules(a, "claude"),
    "",
  ].join("\n");
}

function codex(a) {
  const m = a.models.codex;
  return [
    `name = ${tomlString(a.name)}`,
    `description = ${tomlString(a.description)}`,
    `developer_instructions = ${tomlMultiline(withRules(a, "codex"))}`,
    `model = ${tomlString(m.model)}`,
    `model_reasoning_effort = ${tomlString(m.reasoning_effort)}`,
    "",
  ].join("\n");
}

// Copilot CLI tool names differ from Claude Code's; map and dedupe; adjust the map if `copilot --help` names them otherwise.
const copilotTool = { Read: "read", Edit: "edit", Write: "edit", Grep: "search", Glob: "search", Bash: "shell" };

function copilot(a) {
  const tools = [...new Set(a.tools.map((t) => copilotTool[t] ?? t.toLowerCase()))];
  const lines = [
    "---",
    `name: ${a.name}`,
    `description: ${yamlString(a.description)}`,
    `tools: [${tools.map(yamlString).join(", ")}]`,
  ];
  if (a.models.copilot) {
    lines.push(`model: ${a.models.copilot}`, "model-policy: required");
  }
  lines.push("---", "", withRules(a, "copilot"), "");
  return lines.join("\n");
}

const targets = [
  ["claude", (a) => `${a.name}.md`, claude],
  ["codex", (a) => `${a.name}.toml`, codex],
  ["copilot", (a) => `${a.name}.agent.md`, copilot],
];

const check = process.argv.includes("--check");
const stale = [];
for (const [dir, fileName, render] of targets) {
  if (!check) mkdirSync(join(here, dir), { recursive: true });
  for (const a of agents) {
    const file = join(here, dir, fileName(a));
    if (check) {
      if (!existsSync(file) || readFileSync(file, "utf8") !== render(a)) stale.push(file);
      continue;
    }
    writeFileSync(file, render(a));
    console.log(`wrote ${file}`);
  }
}
if (stale.length) {
  console.error(`not as source.json renders them (run node plugin/agents/render.mjs):\n${stale.join("\n")}`);
  process.exit(1);
}
