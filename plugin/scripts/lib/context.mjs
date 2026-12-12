// What each harness is told (agents/source.json contextRules: the text, and the wait each names) and set so a stage's sessions make fewer and smaller model calls (#1061).
//
// Every model call re-reads the whole conversation, so a session costs about calls x context. The harness owns the
// message list (caching, compaction); Pendulum's levers are how many calls the model makes and what each one adds.
// Measured on 115 Codex sessions (Clockgrove, 2026-12-10 to 12-12, 9,319 calls): 26% of calls were one-second polls
// of a running command or sleeps, 34% single reads; a call whose previous call was under a minute ago missed the
// prompt cache 0% of the time, one to three minutes 6%, three to five 36%, ten to thirty 70%.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CODEX_PRICES = JSON.parse(readFileSync(join(here, "codex-prices.json"), "utf8"));
const { contextRules: { text: RULES, waitMs: WAIT } } = JSON.parse(readFileSync(join(here, "..", "..", "agents", "source.json"), "utf8"));

/** Codex: one wait blocks this long. Under the three minutes its prompt cache held in the sessions measured. */
export const CODEX_WAIT_MS = WAIT.codex;
/** Claude Code: the longest Bash timeout where the prompt cache lasts an hour; otherwise the CLI's own ten minutes. */
export const CLAUDE_WAIT_MS = { hour: WAIT.claudeHour, cli: WAIT.claudeCli };
/** A Claude Code sub-agent's cache lasts five minutes whatever the main conversation's does: its waits stay under it. */
export const CLAUDE_SUBAGENT_WAIT_MS = WAIT.claudeSubagent;
/**
 * Codex models whose context window (500,000 tokens in Codex's model list, CLI 0.177.3) is wider than the line above
 * which OpenAI doubles the rates (codex-prices.json longContextAbove). Left alone they compact near the window, so a
 * long session pays the long-context rates on every call past the line; these compact below it. The other listed
 * models' windows are at the line already; a model missing here keeps Codex's own limit, as before.
 */
export const CODEX_WIDE_MODELS = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra"];
const COMPACT_MARGIN = 22_000;

/** The compaction limit Pendulum gives a Codex model when the repository set none; null to leave Codex's own. */
export function codexCompactionDefault(model) {
  const id = String(model || "").split("/").pop();
  // A dated snapshot (`gpt-6.1-sol-2026-11-05`) is its model.
  return CODEX_WIDE_MODELS.some((m) => id === m || id.startsWith(`${m}-`)) ? CODEX_PRICES.longContextAbove - COMPACT_MARGIN : null;
}

const fill = (text, values) => Object.entries(values).reduce((t, [k, v]) => t.replaceAll(`{{${k}}}`, String(v)), text);

/** The rules a harness's main conversation gets as instructions of its own; "" for a harness with none. */
export function contextRules(harness, { cacheMs = null } = {}) {
  if (harness === "codex") return fill(RULES.codex, { wait_ms: CODEX_WAIT_MS });
  if (harness === "claude") return fill(RULES.claude, { wait_ms: cacheMs !== null && cacheMs >= 60 * 60_000 ? CLAUDE_WAIT_MS.hour : CLAUDE_WAIT_MS.cli });
  return RULES[harness] ? fill(RULES[harness], {}) : "";
}

/**
 * The flags and variables that carry the rules and the settings into one run: {args, env}.
 * Codex: the rules as developer instructions, and a compaction limit when the repository set none and the model needs
 * one. Not `tool_output_token_limit`: Code Mode's cells ignore it (0.177.3, probed at 2,000: a cell kept 11,600 tokens), so
 * the rules ask each command for the output it needs. Claude Code: the rules appended to its system prompt (static text, so the cached
 * prefix stays one), and the longer Bash timeout where the cache outlasts it. Copilot has no such channel: its rules
 * travel in the prompt (promptWithRules). A run launched as an agent reads them in its agent file, once.
 */
export function contextSettings(harness, { model = null, compaction = null, cacheMs = null, agent = null } = {}) {
  if (harness === "codex") {
    const limit = compaction ? null : codexCompactionDefault(model);
    return {
      args: ["-c", `developer_instructions=${JSON.stringify(contextRules("codex"))}`, ...(limit ? ["-c", `model_auto_compact_token_limit=${limit}`] : [])],
      env: {},
    };
  }
  if (harness === "claude") {
    const hour = cacheMs !== null && cacheMs >= 60 * 60_000;
    // Run as an agent (`--agent`: the reviewer as the main conversation), its file carries the rules already, with the
    // sub-agent's shorter wait: nothing is appended, so it reads one set.
    if (agent) return { args: [], env: {} };
    return { args: ["--append-system-prompt", contextRules("claude", { cacheMs })], env: hour ? { BASH_MAX_TIMEOUT_MS: String(CLAUDE_WAIT_MS.hour) } : {} };
  }
  return { args: [], env: {} };
}

/** A prompt with the harness's rules ahead of it, for a harness with no instruction channel (Copilot). */
export const promptWithRules = (harness, prompt, { agent = null } = {}) => (harness === "copilot" && RULES.copilot && !agent ? `${contextRules("copilot")}\n\n---\n\n${prompt}` : prompt);
