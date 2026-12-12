// Pendulum's agent roles as Codex sees them (#1061).
//
// Codex spawns a sub-agent of a named type only when that role is declared in its configuration
// (`agents.<name>.description`, `agents.<name>.config_file`). It never finds a role by the file in the checkout's
// `.codex/agents/`: the checkout is untrusted (local.mjs codexLocalConfig) and the user's config is ignored. Undeclared,
// every spawn was untyped (153 of 153 in the sessions measured), so the role's pinned model, effort and instructions
// never applied and a child ran on its parent's model.
//
// A role's `config_file` is a whole Codex config layer for the child, read by Codex outside its sandbox. So it is never
// the checkout's file, which the repository's own code can write where it runs outside Codex's sandbox (a runner's
// validation, install and setup; codex-runner.mjs). It is a copy Pendulum writes where no agent can (the stage's usage
// directory locally, Pendulum's HOME for Codex on a runner), rendered afresh from the only five fields a role may set:
// its name, description, instructions, model and reasoning effort. A file that holds anything else declares no role.
// The same bar as Claude Code's agents (checkout.mjs claudePlugin).
import { readFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

/** Where the roles live under a directory Pendulum holds: the role files, and the list harnessCommand declares. */
export const CODEX_ROLE_FILES = "agents";
export const CODEX_ROLE_LIST = "roles.json";

/** The checkout's directory the roles are read from (checkout.mjs AGENT_DIRS.codex). */
export const CODEX_ROLE_SOURCE = ".codex/agents";

/** Names Codex keeps for its own `agents.*` settings (its config reference): never a role's. */
export const CODEX_RESERVED_ROLES = ["enabled", "max_threads", "max_depth", "max_concurrent_threads_per_session", "default_subagent_model", "default_subagent_reasoning_effort", "interrupt_message", "job_max_runtime_seconds"];

/** A role's name: a letter, then letters, digits, `_` or `-` (a bare TOML key, so `agents.<name>` needs no quoting), and none of Codex's own. */
const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const roleName = (n) => typeof n === "string" && n.length > 0 && LETTERS.includes(n[0]) && [...n].every((c) => `${LETTERS}0123456789_-`.includes(c)) && !CODEX_RESERVED_ROLES.includes(n);
const QUOTES = '"""';
const KEYS = ["name", "description", "developer_instructions", "model", "model_reasoning_effort"];

/** A field is refused when it holds a control character TOML takes only escaped (all but tab and newline), or is not well-formed Unicode. */
const control = (code) => (code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f;
const safe = (v) => typeof v === "string" && v.isWellFormed() && ![...v].some((c) => control(c.codePointAt(0)));

/** A TOML basic string that JSON reads the same way; undefined for any other value. */
function basic(value) {
  try {
    const v = JSON.parse(value);
    return safe(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A TOML multi-line basic string read from `text` at `from` (just past its opening quotes): {value, end}, `end` just past
 * its closing quotes. Its escapes are the two agents/render.mjs writes (`\\`, `\"`); null on any other, which this reader does
 * not interpret, and on a string that never closes.
 */
function multiline(text, from) {
  let out = "";
  let i = text[from] === "\n" ? from + 1 : from;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      if (text[i + 1] !== "\\" && text[i + 1] !== '"') return null;
      out += text[++i];
    } else if (text.slice(i, i + 3) === QUOTES) {
      // One or two quotes may sit against the closing ones: they are content.
      let end = i + 3;
      while (text[end] === '"' && end < i + 5) end++;
      return { value: out + '"'.repeat(end - i - 3), end };
    } else out += c;
  }
  return null;
}

/**
 * A role file's five fields, or null when the file is anything but those: top-level `key = "string"` lines and
 * `"""..."""` blocks, blank lines and `#` comments between them. A table, an unknown key, a repeated key or another
 * value type is refused whole: the file could then be a config layer that changes the child's sandbox, approvals,
 * hooks or tools.
 */
export function codexRoleFields(source) {
  const text = String(source).replace(/\r\n/g, "\n");
  const fields = {};
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(pos, lineEnd);
    pos = lineEnd + 1;
    if (!line.trim() || line.trimStart()[0] === "#") continue;
    const eq = line.indexOf("=");
    const key = eq > 0 ? line.slice(0, eq).trim() : "";
    if (!KEYS.includes(key) || Object.hasOwn(fields, key)) return null;
    const rest = line.slice(eq + 1).trim();
    if (rest.slice(0, 3) === QUOTES) {
      const block = multiline(text, lineEnd - line.length + line.indexOf(QUOTES, eq) + 3);
      if (!block || !safe(block.value)) return null;
      const after = text.indexOf("\n", block.end);
      // Nothing may follow the closing quotes on their line.
      if (text.slice(block.end, after < 0 ? text.length : after).trim()) return null;
      fields[key] = block.value;
      pos = after < 0 ? text.length : after + 1;
    } else {
      const value = basic(rest);
      if (value === undefined) return null;
      fields[key] = value;
    }
  }
  return typeof fields.description === "string" && typeof fields.developer_instructions === "string" ? fields : null;
}

/**
 * The role file Pendulum writes: the five fields, each rendered afresh. Every quote and backslash of the instructions
 * is escaped, so no content can close the string and add a key of its own.
 */
export function codexRoleText(name, f) {
  const block = `"""\n${f.developer_instructions.trim().replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"""`;
  return [
    `name = ${JSON.stringify(name)}`,
    `description = ${JSON.stringify(f.description)}`,
    `developer_instructions = ${block}`,
    ...(f.model ? [`model = ${JSON.stringify(f.model)}`] : []),
    ...(f.model_reasoning_effort ? [`model_reasoning_effort = ${JSON.stringify(f.model_reasoning_effort)}`] : []),
    "",
  ].join("\n");
}

/**
 * The files of Pendulum's role directory from the checkout's `.codex/agents` (`tree`: path to text, as readAgentTree
 * gives it): `agents/<name>.toml` for every file that is a role and nothing more, and `roles.json`, each role's
 * description. The role's name is its file's: Codex's spawn tool names it, and Pendulum's skills do. `refused` lists the
 * files that declare no role.
 */
export function codexRoleFiles(tree) {
  const files = {};
  const roles = {};
  const refused = [];
  for (const [rel, text] of Object.entries(tree).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof text !== "string" || dirname(rel) !== CODEX_ROLE_SOURCE || extname(rel) !== ".toml") continue;
    const name = basename(rel, ".toml");
    const fields = roleName(name) ? codexRoleFields(text) : null;
    if (!fields) {
      refused.push(rel);
      continue;
    }
    files[join(CODEX_ROLE_FILES, `${name}.toml`)] = codexRoleText(name, fields);
    roles[name] = { description: fields.description };
  }
  files[CODEX_ROLE_LIST] = `${JSON.stringify(roles)}\n`;
  return { files, refused };
}

/**
 * Codex's `-c` flags that declare the roles in `dir` (Pendulum's role directory for this launch; null where the route
 * has none: a developer's unsandboxed `--here` run declares no role, since nothing there keeps the model off the
 * files). A missing or unreadable list declares none.
 */
export function codexRoleArgs(dir, { read = readFileSync } = {}) {
  if (!dir) return [];
  let roles;
  try {
    roles = JSON.parse(read(join(dir, CODEX_ROLE_LIST), "utf8"));
  } catch {
    return [];
  }
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return [];
  return Object.entries(roles)
    .filter(([name, r]) => roleName(name) && typeof r?.description === "string")
    .flatMap(([name, r]) => ["-c", `agents.${name}.description=${JSON.stringify(r.description)}`, "-c", `agents.${name}.config_file=${JSON.stringify(join(dir, CODEX_ROLE_FILES, `${name}.toml`))}`]);
}
