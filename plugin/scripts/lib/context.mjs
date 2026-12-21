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
export function contextSettings(harness, { model = null, compaction = null, cacheMs = null, agent = null, repository = null } = {}) {
  if (harness === "codex") {
    const limit = compaction ? null : codexCompactionDefault(model);
    return {
      // `repository`: the repository's own instructions after the rules (codexRepositoryInstructions), where Codex loads none.
      args: ["-c", `developer_instructions=${JSON.stringify([contextRules("codex"), ...(repository ? [repository] : [])].join("\n\n"))}`, ...(limit ? ["-c", `model_auto_compact_token_limit=${limit}`] : [])],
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

/** Codex's own bound on the project instructions it loads: its `project_doc_max_bytes` default (0.177.3). */
export const CODEX_PROJECT_DOC_BYTES = 32 * 1024;
/** The file of a local Codex stage's role directory that holds codexRepositoryInstructions' text (checkout.mjs codexInstructions). */
export const CODEX_INSTRUCTIONS_FILE = "repository-instructions.md";

/**
 * The repository's AGENTS.md instructions for a local Codex stage, as developer instructions (contextSettings
 * `repository`), or null when it tracks none (#1542). Codex 0.177.3 loads no AGENTS.md of a project marked untrusted
 * (agents_md.rs), and a local stage's clone is marked so, since trust also loads the clone's `.codex/config.toml`, hooks
 * and rules, which the model can write (local.mjs codexLocalConfig). No config key loads them without trust, so
 * Pendulum carries them: the root file's text as Codex frames it (`root`: the blob the index tracks, to Codex's own
 * bound), and each nested file by name for its folder, which the worker reads with its own tools. `listing`:
 * `git ls-files -s -z` of the AGENTS.md paths. Counted: a regular file the index tracks (never a link, mode 120000, nor
 * an untracked file); a nested path with a backquote or a control character is left out, since the text quotes it.
 */
export function codexRepositoryInstructions(clone, listing, root = "") {
  const rows = agentsFiles(listing);
  const nested = rows.filter((r) => r.path !== "AGENTS.md" && ![...r.path].some((c) => c === "`" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)).sort((a, b) => (a.path < b.path ? -1 : 1));
  const text = rows.some((r) => r.path === "AGENTS.md") ? Buffer.from(String(root)).subarray(0, CODEX_PROJECT_DOC_BYTES).toString("utf8").trim() : "";
  const parts = [];
  if (text) parts.push(`# AGENTS.md instructions for ${clone}\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`);
  if (nested.length) parts.push(["# AGENTS.md files for parts of this repository", "", "These folders have an AGENTS.md of their own. Before you read or change a file under one of them, read that folder's AGENTS.md and follow it there. A deeper folder's file adds to those above it.", "", ...nested.map(({ path }) => `- \`${dirname(path)}/\`: \`${path}\``)].join("\n"));
  return parts.length ? parts.join("\n\n") : null;
}

/** The AGENTS.md files a `git ls-files -s -z` listing tracks as regular files, merged (stage 0): [{path, oid}]. */
export function agentsFiles(listing) {
  return String(listing || "")
    .split("\0")
    .map((l) => l.split("\t"))
    // A path with a tab in it splits further and is left out whole.
    .filter((cols) => cols.length === 2)
    .map(([meta, path]) => ({ meta: meta.split(" "), path }))
    .filter(({ meta, path }) => (meta[0] === "100644" || meta[0] === "100755") && meta[2] === "0" && (path === "AGENTS.md" || path.endsWith("/AGENTS.md")))
    .map(({ meta, path }) => ({ path, oid: meta[1] }));
}

/** A prompt with the harness's rules ahead of it, for a harness with no instruction channel (Copilot). */
export const promptWithRules = (harness, prompt, { agent = null } = {}) => (harness === "copilot" && RULES.copilot && !agent ? `${contextRules("copilot")}\n\n---\n\n${prompt}` : prompt);
