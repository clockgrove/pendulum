// The implementer sub-agents' reasoning effort (#1238): PENDULUM_SUBAGENT_EFFORT, else the harness's default
// (MODEL_DEFAULTS), pinned in the implementer's agent file in each harness's own field and read back as each harness
// reads it: Claude Code's --agents file, Codex's role file, Copilot's front matter. Empty pins nothing.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLAUDE_EFFORTS, agentDefinition, agentEffort, agentModel, claudePluginFiles, pinEffort, pinModel } from "../scripts/lib/checkout.mjs";
import { chosenInputs } from "../scripts/lib/choice.mjs";
import { CODEX_ROLE_FILES, codexRoleFields, codexRoleFiles } from "../scripts/lib/codex-roles.mjs";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { parseYaml } from "../scripts/lib/yaml.mjs";

const AGENTS = join(import.meta.dirname, "..", "agents");
const FILE = { claude: "claude/implementer.md", codex: "codex/implementer.toml", copilot: "copilot/implementer.agent.md" };

/** The implementer's agent file as installPlugin writes it for a stage whose environment is `env`. */
function implementer(harness, env = {}) {
  const inputs = resolveInputs({ env: { GITHUB_REPOSITORY: "acme/app", PENDULUM_HARNESS: harness, ...env } });
  const models = { subagent: inputs.subagentModel, subagentEffort: inputs.subagentEffort };
  const text = readFileSync(join(AGENTS, FILE[harness]), "utf8");
  const model = agentModel("implementer", models);
  return pinEffort(model ? pinModel(text, harness, model) : text, harness, agentEffort("implementer", models));
}
/** A Markdown agent file's front matter, parsed. */
const frontMatter = (text) => parseYaml(text.split("\n---\n")[0].slice("---\n".length));

test("#1238 Claude Code: the sub-agents' effort reaches the --agents file; none set passes none", () => {
  const agents = (env) => JSON.parse(claudePluginFiles({ ".claude/agents/implementer.md": implementer("claude", env) })["agents.json"]).implementer;
  assert.equal(agents({ PENDULUM_SUBAGENT_EFFORT: "high" }).effort, "high");
  assert.equal(Object.hasOwn(agents({}), "effort"), false, "the session's effort, as before");
});

test("#1238 Codex: the sub-agents' effort reaches the implementer role's config file; none set keeps the agent file's own", () => {
  const role = (env) => codexRoleFields(codexRoleFiles({ ".codex/agents/implementer.toml": implementer("codex", env) }).files[join(CODEX_ROLE_FILES, "implementer.toml")]);
  assert.equal(role({ PENDULUM_SUBAGENT_EFFORT: "xhigh" }).model_reasoning_effort, "xhigh");
  const own = readFileSync(join(AGENTS, FILE.codex), "utf8");
  assert.equal(role({}).model_reasoning_effort, codexRoleFields(own).model_reasoning_effort, "Codex's default is its agent file's");
  assert.equal(pinEffort(own, "codex", ""), own, "an empty effort changes nothing");
});

test("#1238 Copilot: the sub-agents' effort reaches the agent file's reasoning-effort; none set passes none", () => {
  assert.equal(frontMatter(implementer("copilot", { PENDULUM_SUBAGENT_EFFORT: "low" }))["reasoning-effort"], "low");
  assert.equal(Object.hasOwn(frontMatter(implementer("copilot")), "reasoning-effort"), false);
});

test("#1238 the sub-agents' effort belongs to its harness: another harness's label drops the workflow's for that harness's default", () => {
  const env = { GITHUB_REPOSITORY: "acme/app", PENDULUM_HARNESS: "claude", PENDULUM_SUBAGENT_EFFORT: "high" };
  const effort = (e, choice) => chosenInputs({ env: e, choice, ready: () => false }).inputs.subagentEffort;
  assert.deepEqual([effort(env, {}), effort(env, { harness: "claude" }), effort(env, { harness: "codex" })], ["high", "high", "medium"]);
  assert.equal(effort({ ...env, PENDULUM_INPUT_SUBAGENT_EFFORT: "max" }, { harness: "codex" }), "medium", "a `with:` value goes too");
  assert.equal(resolveInputs({ args: { harness: "codex" }, env }).subagentEffort, "medium", "a run that overrides the harness");
});

test("#1238 Claude: an effort Claude Code would refuse at start is left out of the agent, and doctor names it", async () => {
  const { defaultsCheck } = await import("../scripts/doctor.mjs");
  const text = readFileSync(join(AGENTS, FILE.claude), "utf8");
  const effortOf = (e) => agentDefinition(pinEffort(text, "claude", e), "implementer").definition.effort;
  assert.deepEqual(["High", "minimal", ...CLAUDE_EFFORTS].map(effortOf), [undefined, undefined, ...CLAUDE_EFFORTS]);
  const status = (e) => defaultsCheck({ harness: "claude", model: "", subagentModel: "", subagentEffort: e, reviewerModel: "", reviewerHarness: "claude" }).status;
  assert.deepEqual([status("High"), status("high"), status("")], ["WARN", "PASS", "PASS"]);
});
