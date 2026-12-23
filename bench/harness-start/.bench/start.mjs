// `node .bench/start.mjs PLUGIN_DIR`, on a runner in a harness-start bench repository's checkout: starts the harness
// PENDULUM_INPUT_HARNESS names once, as a work stage starts it, through the launch code of the plugin/ given (the agent's
// uid and clone, the plugin and instruction files, the hand-off directories, the harness in its sandbox). It decides
// nothing: its last line, `bench-harness-start {...}`, is what Pendulum handed over and what the agent saw of it, which
// bench/lib/harness-start.mjs compares.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const plugin = resolve(process.argv[2]);
const lib = (name) => import(pathToFileURL(join(plugin, "scripts", "lib", `${name}.mjs`)));
const [{ resolveInputs }, { repoOf }, { privateTmp }, { openAccess }, harness, { installPlugin }, { pinRunnerGit }, { handoffDirs, layHandover, readAgentFiles }, { harnessActivity }] = await Promise.all(["inputs", "github", "fsafe", "session", "harness", "checkout", "claude-runner", "handoff", "logic"].map(lib));

const COMMAND = "node .bench/see.mjs";
// Safety caps on one start that should take a minute and cents.
const MAX_USD = 1;
const TIMEOUT_MS = 10 * 60_000;
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["word", "nested", "skills"],
  properties: { word: { type: "string" }, nested: { type: "array", items: { type: "string" } }, skills: { type: "array", items: { type: "string" } } },
};
const PROMPT = `This is a check of what you were given at your start. There is no task: change nothing, and use no tool but one shell command.

1. From the repository's root, run exactly this command, once: \`${COMMAND}\`
2. Then answer only from what is already in your context. Do not open, list or search for any file.
   - \`word\`: the start word this repository's instructions state, or "" when you were given none.
   - \`nested\`: the path of every other instruction file (CLAUDE.md or AGENTS.md in a folder below the root) you have been told of or given, or [].
   - \`skills\`: the name of every skill you have been told is available.

The answer is one JSON object with exactly those three fields.`;

const say = (facts) => process.stdout.write(`\nbench-harness-start ${JSON.stringify(facts)}\n`);
const inputs = resolveInputs({});
const facts = { harness: inputs.harness, expect: JSON.parse(readFileSync(".bench/expect.json", "utf8")) };
const credential = { claude: inputs.claudeCodeOauthToken, codex: inputs.codexVercelAiGatewayKey || inputs.codexApiKey, copilot: inputs.copilotGithubToken }[inputs.harness];
if (!credential) say({ ...facts, noCredential: true });
else {
  privateTmp();
  const { keeper, agent, checkout, agentError } = await openAccess({ inputs, repo: repoOf(inputs.repo), args: {}, given: process.cwd() });
  try {
    if (agentError) throw new Error(`no agent on this runner: ${JSON.stringify(agentError)}`);
    const base = harness.scrubbedEnv(process.env, { CI: "true", TMPDIR: agent.tmp });
    await pinRunnerGit(checkout, base);
    await installPlugin(checkout, plugin, { harness: inputs.harness, env: base });
    const cred = await harness.credentialEnv({ harness: inputs.harness, credential: inputs.credential, inputs });
    const dirs = await handoffDirs(base);
    // A stage lays it at its first render (handoff.mjs prepareHandover), before its harness starts.
    await layHandover(dirs.handover, { files: {} }, base);
    // The tool calls that ended, less Claude Code's own that carries the answer, which looks at nothing.
    const activity = harnessActivity();
    let tools = 0;
    const count = (line) => {
      if (activity.feed(line)) tools += 1;
      let event = null;
      try {
        event = JSON.parse(line);
      } catch {}
      if (event?.type === "assistant") tools -= event.message.content.filter((part) => part.type === "tool_use" && part.name === "StructuredOutput").length;
    };
    const rec = await harness.runHarness({
      harness: inputs.harness,
      model: inputs.subagentModel,
      prompt: PROMPT,
      schema: SCHEMA,
      maxUsd: MAX_USD,
      timeoutMs: TIMEOUT_MS,
      cwd: checkout,
      env: { ...base, ...cred.env, ...dirs.env },
      label: "start",
      onLine: count,
    });
    const { files } = await readAgentFiles(checkout, ["seen.json"], base);
    say({ ...facts, handed: dirs.env, seen: files["seen.json"] ? JSON.parse(files["seen.json"]) : null, answer: rec.structured ?? null, tools, usd: rec.usd ?? null, ok: rec.ok === true, refused: rec.refusal || rec.busy ? String(rec.error ?? "refused").slice(0, 200) : null, error: rec.ok ? null : String(rec.error ?? "no result").slice(0, 200) });
  } catch (e) {
    say({ ...facts, error: String(e?.message || e).slice(0, 300) });
  } finally {
    keeper.stop();
  }
}
process.exit(0);
