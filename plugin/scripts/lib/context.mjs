// What each harness is told (agents/source.json contextRules: the text, and the wait each names) and set so a stage's sessions make fewer and smaller model calls (#1061).
//
// Every model call re-reads the whole conversation, so a session costs about calls x context. The harness owns the
// message list (caching, compaction); Pendulum's levers are how many calls the model makes and what each one adds.
// Measured on 115 Codex sessions (Clockgrove, 2026-12-10 to 12-12, 9,319 calls): 26% of calls were one-second polls
// of a running command or sleeps, 34% single reads; a call whose previous call was under a minute ago missed the
// prompt cache 0% of the time, one to three minutes 6%, three to five 36%, ten to thirty 70%.
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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
export function contextSettings(harness, { model = null, compaction = null, cacheMs = null, agent = null, repository = false } = {}) {
  if (harness === "codex") {
    const limit = compaction ? null : codexCompactionDefault(model);
    return {
      // `repository`: the launch puts the stage's file in this argument's place (CODEX_INSTRUCTIONS_SH): the rules, then
      // the repository's own instructions.
      args: ["-c", repository ? CODEX_INSTRUCTIONS_ARG : codexInstructionsValue(contextRules("codex")), ...(limit ? ["-c", `model_auto_compact_token_limit=${limit}`] : [])],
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
/** The file of a Codex stage's role directory that holds codexInstructionsArg's argument (checkout.mjs codexInstructions). */
export const CODEX_INSTRUCTIONS_FILE = "developer-instructions.arg";
/** The argument a Codex launch carries in that file's place until CODEX_INSTRUCTIONS_SH puts its text there. */
export const CODEX_INSTRUCTIONS_ARG = "@pendulum-developer-instructions";

/**
 * Codex's `-c` value for its developer instructions `text`: a TOML string. JSON's escapes are TOML's; DEL, which JSON
 * leaves and TOML refuses in a string, is escaped too.
 */
export const codexInstructionsValue = (text) => `developer_instructions=${JSON.stringify(text).replace(/\x7f/g, "\\u007f")}`;

/**
 * A Codex launch whose developer instructions are in a file: `sh -c CODEX_INSTRUCTIONS_SH name <file> <command...>` runs
 * the command with the file's text in place of CODEX_INSTRUCTIONS_ARG, inside the stage's sandbox. The text never rides
 * the sandbox's own command line, where srt quotes the whole launch into one argument and every apostrophe grows
 * fivefold (20 KB of plain English passed Linux's bound on one argument). Exit 72 when the file cannot be read.
 */
export const CODEX_INSTRUCTIONS_SH = ['f="$1"; shift', 'v=$(cat "$f") || { echo "pendulum: Codex\'s developer instructions could not be read from $f" >&2; exit 72; }', `for a do shift; if [ "$a" = "${CODEX_INSTRUCTIONS_ARG}" ]; then set -- "$@" "$v"; else set -- "$@" "$a"; fi; done`, 'exec "$@"'].join("\n");

/**
 * The repository's AGENTS.md instructions for a Codex stage, as text for its developer instructions, or null when it
 * tracks none (#1542). Codex 0.177.3 loads no AGENTS.md of a project marked untrusted (agents_md.rs), and a stage's
 * clone is marked so, locally and on a runner (local.mjs codexLocalConfig), since trust also loads the clone's
 * `.codex/config.toml`, hooks and rules, which the model can write. No config key loads them without trust, so
 * Pendulum carries them: the root file's text as Codex frames it (`root`: the blob the index tracks, to Codex's own
 * bound), and each nested file by name for its folder, which the worker reads with its own tools. `listing`:
 * `git ls-files -s -z` of the AGENTS.md paths. Counted: a regular file the index tracks (never a link, mode 120000, nor
 * an untracked file); a nested path with a backquote or a control character is left out, since the text quotes it.
 * `nested`: how many of the nested files to name (all by default).
 */
export function codexRepositoryInstructions(clone, listing, root = "", { nested: count = Infinity } = {}) {
  const rows = agentsFiles(listing);
  const nested = nestedAgents(rows).slice(0, count);
  const text = rows.some((r) => r.path === "AGENTS.md") ? Buffer.from(root).subarray(0, CODEX_PROJECT_DOC_BYTES).toString("utf8").trim() : "";
  const parts = [];
  if (text) parts.push(`# AGENTS.md instructions for ${clone}\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`);
  if (nested.length) parts.push(nestedAgentsText(nested));
  return parts.length ? parts.join("\n\n") : null;
}

/**
 * The argument that carries a Codex stage's rules and its repository's instructions (codexRepositoryInstructions), for
 * the stage's file: `{ arg, cut }`, or null for a repository with none. `limit`: the longest argument the system passes
 * (bytes, with its end). Past it the text is cut to fit, and `cut` says what went: nested files named from the end of
 * the list first (`nested`: how many are left out), then the root file's end (`rootBytes`: how much of it is kept).
 */
export function codexInstructionsArg(clone, listing, root, limit) {
  const all = nestedAgents(agentsFiles(listing)).length;
  const build = (rootBytes, nested) => {
    const text = codexRepositoryInstructions(clone, listing, Buffer.from(String(root)).subarray(0, rootBytes), { nested });
    return text ? codexInstructionsValue(`${contextRules("codex")}\n\n${text}`) : null;
  };
  const fits = (arg) => Buffer.byteLength(arg) < limit;
  const whole = Buffer.byteLength(String(root));
  const full = build(whole, Infinity);
  if (!full) return null;
  if (fits(full)) return { arg: full, cut: null };
  // The longest list that fits, then the longest root text: each by halving the range, since an entry's or a byte's
  // encoded size varies.
  const most = (hi, ok) => {
    let lo = 0;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (ok(mid)) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const arg = (rootBytes, nested) => build(rootBytes, nested) ?? codexInstructionsValue(contextRules("codex"));
  const nested = most(all, (n) => fits(arg(whole, n)));
  const rootBytes = fits(arg(whole, nested)) ? whole : most(whole, (b) => fits(arg(b, 0)));
  return { arg: arg(rootBytes, nested), cut: { nested: all - nested, rootBytes } };
}

/** Of agentsFiles' rows, the nested files the text can name, in path order. */
const nestedAgents = (rows) => rows.filter((r) => r.path !== "AGENTS.md" && ![...r.path].some((c) => c === "`" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)).sort((a, b) => (a.path < b.path ? -1 : 1));

/** The list of a repository's nested AGENTS.md files (`nested`, nestedAgents' rows), each for its folder, as an agent is told of them. */
const nestedAgentsText = (nested) => ["# AGENTS.md files for parts of this repository", "", "These folders have an AGENTS.md of their own. Before you read or change a file under one of them, read that folder's AGENTS.md and follow it there. A deeper folder's file adds to those above it.", "", ...nested.map(({ path }) => `- \`${dirname(path)}/\`: \`${path}\``)].join("\n");

// Each checkout's nestedAgentsText for Copilot, in this process, where its prompt is made: nothing the agent can write holds it.
const COPILOT_NESTED = new Map();
/**
 * Keep the list of `clone`'s nested AGENTS.md files for its Copilot runs (#1609), from `listing` (`git ls-files -s -z` of
 * the AGENTS.md paths). Copilot 1.0.129 loads the root file at its start and a folder's own once its view tool opens a
 * file there, but not when a shell command, a search or a new file touches the folder (checked against a local model
 * endpoint), so it is told of each, as Codex is.
 */
export function keepCopilotNested(clone, listing) {
  const nested = nestedAgents(agentsFiles(listing));
  if (nested.length) COPILOT_NESTED.set(clone, nestedAgentsText(nested));
  else COPILOT_NESTED.delete(clone);
}

/** The AGENTS.md files a `git ls-files -s -z` listing tracks as regular files, merged (stage 0): [{path, oid}]. */
export function agentsFiles(listing) {
  return String(listing || "")
    .split("\0")
    .map((l) => l.split("\t"))
    // A path with a tab in it splits further and is left out whole.
    .filter((cols) => cols.length === 2)
    .map(([meta, path]) => ({ meta: meta.split(" "), path }))
    .filter(({ meta, path }) => (meta[0] === "100644" || meta[0] === "100755") && meta[2] === "0" && basename(path) === "AGENTS.md")
    .map(({ meta, path }) => ({ path, oid: meta[1] }));
}

/**
 * A prompt with what a harness with no instruction channel (Copilot) is told ahead of it: its rules, unless it runs as an
 * `agent`, whose file has them, and the nested instruction files of the checkout `clone` (keepCopilotNested; null for a
 * reviewer call, whose rules come from the default branch).
 */
export function promptWithRules(harness, prompt, { agent = null, clone = null } = {}) {
  if (harness !== "copilot") return prompt;
  const told = [agent ? "" : contextRules("copilot"), COPILOT_NESTED.get(clone)].filter(Boolean);
  return told.length ? `${told.join("\n\n")}\n\n---\n\n${prompt}` : prompt;
}
