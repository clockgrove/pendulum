// The worker's checkout: the branch, the plugin's skills and agent definitions
// written in (git-excluded, never committed), the repository's validation and
// setup commands, and the commit guard for protected paths.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, constants as FS, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { FILE_CAP, PUT_FILE } from "./handoff.mjs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentUser, exec, handed, runTag } from "./proc.mjs";
import { HARNESS_IDLE_MS, scrubbedEnv } from "./harness.mjs";
import { backend } from "./backend.mjs";
import { holdIfStopped, stageStopSignal } from "./stop.mjs";
import { orChain } from "./shell.mjs";
import { AGENT_MODELS, setupPaths, validationGroups } from "./logic.mjs";
import { agentGitCommand, includedOids, lfsRoutedGrep, noReplace, noSmudge, serverBase } from "./lfs.mjs";
import { parseYaml } from "./yaml.mjs";
import { CLAUDE_EFFORTS, commandFailed, input as settingInput, log, regenerateAfter, settingList, validationRun } from "./inputs.mjs";
import { failureLines, withFailureLines } from "./failure-lines.mjs";
import { noteFault } from "./faults.mjs";
import { measureCheck } from "./check-use.mjs";
import { noteCommandRun } from "./objective-time.mjs";
import { NetworkDown, OUTAGE, downFor, githubOrigin, machineDown, machineKey, minutesText, networkBack, pastKeys, stepCutOff, stoppedWaiting, waitingOutages } from "./network.mjs";
import { LINUX_ARG_BYTES, WORKFLOW_FILE, isSandboxHost, restoreCwd, workflowEnv, workflowSetsElsewhere } from "./local.mjs";
import { NESTED_RULE, noteSetupStart, prepareClaudeHome, preparePendulumHome, runnerLayout } from "./claude-runner.mjs";
import { CODEX_RUNNER_HOME, codexRunnerRoles } from "./codex-runner.mjs";
import { CODEX_INSTRUCTIONS_FILE, CODEX_PROJECT_DOC_BYTES, agentsFiles, codexInstructionsArg, keepCopilotNested } from "./context.mjs";
import { CODEX_ROLES, CODEX_ROLE_SOURCE, codexRoleFields, codexRoleFiles, codexRoleText } from "./codex-roles.mjs";
import { copilotRunnerLayout, prepareCopilotHome } from "./copilot-runner.mjs";

/** The plugin root: these scripts live in it (plugin/scripts/lib), beside skills/, agents/ and templates/; PENDULUM_PLUGIN_ROOT overrides. */
export const PLUGIN_ROOT = process.env.PENDULUM_PLUGIN_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * A digest of the plugin's files under `root` (paths and contents, not times; node_modules, test and evals left out): which
 * Pendulum this is. The stage upload's (launch.mjs pluginPackage) and the image's (lib/image.mjs imageMade).
 */
export function pluginDigest(root = PLUGIN_ROOT) {
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (name === "node_modules" || name === "test" || name === "evals") continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) hash.update(`${p.slice(root.length)}\0`).update(readFileSync(p)).update("\0");
    }
  };
  walk(root);
  return hash.digest("hex");
}

// Shared by the checkout's settings and plugin install. Only the requested values leave the sandbox.
const CHECKOUT_IO = String.raw`
const fs = require("fs"), path = require("path"), cp = require("child_process");
const [dir] = process.argv.slice(1);
const data = JSON.parse(fs.readFileSync(0, "utf8"));
const git = (what, args, { optional, cwd = dir, env } = {}) => {
  const r = cp.spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", maxBuffer: Infinity });
  if (r.status === 0) return r.stdout;
  if (optional && r.status === 1 && !r.stderr.trim()) return "";
  const stderr = String(r.stderr || r.error || "");
  throw Object.assign(new Error("git " + what + " failed\n" + stderr), { code: r.status, stderr });
};
const commit = (ref) => git("rev-parse " + ref, ["rev-parse", "--verify", "-q", ref + "^{commit}"], { optional: true }).trim();
${PUT_FILE}
`;

async function checkoutIo(checkout, env, script, data, what, cwd) {
  const inner = agentGitCommand([process.execPath, "-e", CHECKOUT_IO + script, checkout]);
  const r = await exec(...backend(env).sandbox.git(inner, env), { cwd, env, input: JSON.stringify(data) });
  if (r.code !== 0 || r.truncated) throw commandFailed(`${what} in the checkout failed`, r);
  return JSON.parse(r.stdout);
}

/** Optional commit refs in the checkout, in order. Only a missing ref gives an empty string. */
export const checkoutRefs = (checkout, env, refs) => checkoutIo(checkout, env, "process.stdout.write(JSON.stringify(data.map(commit)));", refs, "git rev-parse");

// A failed read stops the batch. The status of a checkout with no readable HEAD is never used.
const READS = 'process.stdout.write(JSON.stringify(data.map(args => git(args.join(" "), args))));';

/** One snapshot on each side of a plan fix or finding re-check. */
export async function checkoutState(checkout, env, { all = false } = {}) {
  const reads = [["rev-parse", "--verify", "HEAD^{commit}"], ["status", "--porcelain", "-z", ...(all ? ["--untracked-files=all"] : [])]];
  const [head, status] = await checkoutIo(checkout, env, READS, reads, "git HEAD and status").catch(() => []);
  return status === undefined ? null : { head: head.trim(), status };
}

// Keep local multi-values in order. In particular, an empty credential helper resets the inherited helpers.
const SETTINGS = String.raw`
const { op, settings, files, lfs, ref } = data;
function config(options) {
  const result = new Map();
  for (const row of git("config", ["config", "--local", "-z", "--list"], options).split("\0")) {
    const at = row.indexOf("\n"), key = at < 0 ? row : row.slice(0, at);
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(at < 0 ? null : row.slice(at + 1));
  }
  return result;
}
// Ask the installed Git LFS for its exact filters and hooks without touching the checkout.
function lfsDefaults() {
  const cwd = fs.mkdtempSync(path.join(require("os").tmpdir(), "lfs-"));
  const opts = { cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } };
  try {
    git("init", ["init", "-q", "--bare", "--template="], opts);
    git("lfs install", ["lfs", "install", "--local", "--force"], opts);
    for (const [k, values] of config(opts)) if (k.startsWith("filter.lfs.") || k === "lfs.repositoryformatversion") settings[k] = values;
    for (const name of fs.readdirSync(path.join(cwd, "hooks"))) {
      const p = path.join(cwd, "hooks", name);
      files[".git/hooks/" + name] = { text: fs.readFileSync(p, "utf8"), mode: fs.statSync(p).mode & 0o777, replace: true };
    }
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}
if (op === "read") {
  let lfsFailed;
  try {
    if (lfs) lfsDefaults();
  } catch (e) { lfsFailed = { code: e.code, stderr: e.stderr ?? e.message }; }
  const current = config();
  for (const [k, values] of Object.entries(settings)) {
    if (require("util").isDeepStrictEqual(values, current.get(k) || [])) delete settings[k];
  }
  for (const [key, f] of Object.entries(files)) {
    const file = path.join(dir, key);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isFile() && (st.mode & 0o7777) === f.mode && st.size === Buffer.byteLength(f.text) && fs.readFileSync(file, "utf8") === f.text) delete files[key];
  }
  const gitDir = git("rev-parse --absolute-git-dir", ["rev-parse", "--absolute-git-dir"]).trimEnd();
  const known = ref && commit(ref);
  process.stdout.write(JSON.stringify({ settings, files, gitDir, known, lfsFailed }));
} else {
  for (const [key, values] of Object.entries(settings)) {
    const set = (...args) => git("config " + key, ["config", "--local", ...args]);
    if (!values.length) set("--unset-all", key);
    else values.forEach((value, i) => set(i ? "--add" : "--replace-all", key, value));
  }
  for (const [key, f] of Object.entries(files)) {
    if (!putFile(path.join(dir, key), f)) throw new Error("cannot replace " + key);
  }
  process.stdout.write("{}");
}
`;

export async function checkoutSettings(checkout, env, { settings, files, lfs = false, ref = null }) {
  const run = (op, data) => checkoutIo(checkout, env, SETTINGS, { op, ...data }, `git config ${op}`);
  const { gitDir, known, lfsFailed, ...changes } = await run("read", { settings, files, lfs, ref });
  if (Object.keys(changes.settings).length || Object.keys(changes.files).length) await run("write", changes);
  return { gitDir, known, lfsFailed };
}

/** Where each harness reads skills and agents from, relative to the checkout. */
export const SKILL_DIRS = [".agents/skills", ".claude/skills"];
/** The efforts Claude Code takes for an agent (inputs.mjs CLAUDE_EFFORTS), here for the agent files' callers. */
export { CLAUDE_EFFORTS };
export const AGENT_DIRS = { claude: ".claude/agents", codex: ".codex/agents", copilot: ".github/agents" };
const AGENT_SOURCE = { claude: "agents/claude", codex: "agents/codex", copilot: "agents/copilot" };

/**
 * The model an agent definition is pinned to from the job's inputs (`models`: subagent, reviewer), or null to keep its
 * file's own: the implementer on the sub-agent model; the reviewer and the foundation pass's agent (review.mjs
 * FOUNDATION_AGENT) on the reviewer model, so both passes of a review run on the one the labels or workflow choose.
 */
export const agentModel = (role, models = {}) => (Object.hasOwn(AGENT_MODELS, role) ? models[AGENT_MODELS[role].model] : null) || null;
/** The reasoning effort an agent definition is pinned to (`models.subagentEffort` for the implementer), or null to keep its file's own. */
export const agentEffort = (role, models = {}) => (Object.hasOwn(AGENT_MODELS, role) && AGENT_MODELS[role].effort ? models[AGENT_MODELS[role].effort] : null) || null;

function readAgentTree({ fs, path, dir, names, cap }) {
  const isDir = (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory();
  const out = {};
  if (!isDir(dir)) return out;
  // Every regular file under the named subdirectories, by relative path: no symlink is followed (a linked directory
  // or file is skipped), each file under the cap, at most 1000 files and 8 MB in all.
  let total = 0, count = 0;
  const walk = (rel, depth) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory() && depth < 8) walk(r, depth + 1);
      else if (e.isFile() && count < 1000) {
        let fd;
        try { fd = fs.openSync(path.join(dir, r), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch { continue; }
        try {
          const st = fs.fstatSync(fd);
          if (!st.isFile() || st.size > cap || total + st.size > 8 * 1024 * 1024) continue;
          out[r] = fs.readFileSync(fd, "utf8");
          total += st.size;
          count += 1;
        } finally { fs.closeSync(fd); }
      }
    }
  };
  for (const n of names) {
    const parts = n.split("/");
    if (parts.every((_, i) => isDir(path.join(dir, ...parts.slice(0, i + 1))))) walk(n, 0);
  }
  return out;
}

// Runs in the git sandbox. Only a regular tracked file at stage zero can supply Codex's instructions.
function writePlugin({ dir, fs, path, git, putFile, cp, agentsFiles: instructionsIn }, { files, dirs, instructions, rootBytes }) {
  const top = (f) => f.split("/").slice(0, 3).join("/");
  const [shared, claudeSkills] = dirs;
  const roots = [...new Set(dirs.map((d) => d.split("/")[0]))];
  const index = git("ls-files", ["ls-files", "-s", "-z", "--", ...roots, ...(instructions ? [`:(glob)**/${instructions}`] : [])]);
  const rows = index.split("\0").filter(Boolean);
  const file = (line) => line.slice(line.indexOf("\t") + 1);
  const tracked = rows.map(file);
  const listing = instructions ? rows.filter((l) => path.basename(file(l)) === instructions).join("\0") : "";
  const root = rootBytes && instructionsIn(listing).find((f) => f.path === "AGENTS.md");
  // Drain the rest of the blob, keeping git's exit.
  let blob = "";
  if (root) {
    try {
      blob = cp.execFileSync("bash", ["-o", "pipefail", "-c", 'git cat-file blob "$1" | { head -c "$2"; cat > /dev/null; }', "bash", root.oid, String(rootBytes)], { cwd: dir, encoding: "utf8" });
    } catch (e) { throw new Error(`${root.path} could not be read from the index: ${e.message}`, { cause: e }); }
  }
  const theirs = (t) => tracked.some((p) => p === t || p.startsWith(`${t}/`) || t.startsWith(`${p}/`));
  const mirror = [...new Set(tracked.map((p) => p.split("/")).filter((p) => p.length === 4 && `${p[0]}/${p[1]}` === shared && p[3] === "SKILL.md").map((p) => p[2]))].filter((n) => !theirs(`${claudeSkills}/${n}`));
  const mirrored = mirror.map((n) => `${claudeSkills}/${n}`);
  for (const f of Object.keys(files)) if (theirs(top(f)) || mirrored.includes(top(f))) delete files[f];
  const record = git("rev-parse info/exclude", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]).trimEnd();
  const stat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
  const exclude = stat(record) ? fs.readFileSync(record, "utf8").split("\n").filter(Boolean) : [];
  const ours = (line) => {
    const [lead, ...parts] = line.split("/");
    return lead === "" && parts.length === 3 && dirs.includes(`${parts[0]}/${parts[1]}`) && ![".", "..", ""].includes(parts[2]);
  };
  const recorded = exclude.filter(ours).map((l) => l.slice(1));
  const linked = (d) => [d, path.dirname(d)].some((p) => stat(path.join(dir, p))?.isSymbolicLink());
  const clear = new Set([...Object.keys(files).map(top), ...mirrored, ...recorded].filter((t) => !theirs(t) && !linked(path.dirname(t))));
  for (const rel of clear) fs.rmSync(path.join(dir, rel), { recursive: true, force: true });
  const written = new Set();
  for (const [rel, f] of Object.entries(files)) {
    if (!clear.has(top(rel))) continue;
    if (!putFile(path.join(dir, rel), f)) throw new Error(`cannot write ${rel}`);
    written.add(top(rel));
  }
  for (const name of mirror) {
    const src = path.join(dir, shared, name), target = `${claudeSkills}/${name}`;
    if (!clear.has(target) || linked(shared) || !stat(src)?.isDirectory()) continue;
    const dest = path.join(dir, target);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = fs.mkdtempSync(dest + ".");
    try {
      fs.cpSync(src, tmp, { recursive: true, verbatimSymlinks: true });
      fs.renameSync(tmp, dest);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    written.add(target);
  }
  const kept = exclude.filter((l) => !clear.has(l.slice(1)) || !ours(l) || written.has(l.slice(1)));
  const lines = [...kept, ...[...written].map((t) => `/${t}`).filter((l) => !kept.includes(l))];
  if (lines.length !== exclude.length || lines.some((l, i) => l !== exclude[i])) {
    if (!putFile(record, { text: lines.map((l) => `${l}\n`).join(""), replace: true })) throw new Error("cannot write info/exclude");
  }
  return { written: [...written], listing, blob };
}

/**
 * Copy the plugin's skills to .agents/skills and .claude/skills, mirror the
 * repository's own .agents/skills into .claude/skills (Claude Code reads only the
 * latter; Codex and Copilot read .agents/skills), and write the active harness's
 * agent definitions. A skill directory or agent file the repository tracks is its
 * override, whole, and is left as it is. Every other one there is Pendulum's own,
 * from this install or an earlier one (named in .git/info/exclude), and is replaced
 * whole, so a checkout an older Pendulum made runs this release's skills and keeps
 * none it dropped. `models` rewrites the pinned model lines from the job's
 * subagent_model / reviewer_model inputs, and the implementer's effort from
 * subagent_effort, when given. Everything written is listed
 * in .git/info/exclude so the worker cannot commit it. All of it is done in the
 * agent's sandbox (backend.mjs sandbox.git, handoff.mjs PUT_FILE), never by Pendulum
 * on the host. Returns the paths written.
 */
export async function installPlugin(checkout, pluginRoot = PLUGIN_ROOT, { harness = null, models = {}, env = process.env } = {}) {
  const files = {};
  const skillsSrc = join(pluginRoot, "skills");
  if (!existsSync(skillsSrc)) throw new Error(`plugin skills not found at ${skillsSrc}`);
  const walk = (src, rel) => {
    for (const e of readdirSync(src, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(src, e.name), join(rel, e.name));
      else if (e.isFile()) files[join(rel, e.name)] = { text: readFileSync(join(src, e.name), "utf8") };
    }
  };
  for (const dir of SKILL_DIRS) for (const name of readdirSync(skillsSrc)) walk(join(skillsSrc, name), join(dir, name));
  for (const [h, dir] of Object.entries(AGENT_DIRS)) {
    if (harness && h !== harness) continue;
    const src = join(pluginRoot, AGENT_SOURCE[h]);
    if (!existsSync(src)) continue;
    for (const file of readdirSync(src)) {
      const role = file.replace(/\..*$/, "");
      const model = agentModel(role, models);
      const text = readFileSync(join(src, file), "utf8");
      files[join(dir, file)] = { text: pinEffort(model ? pinModel(text, h, model) : text, h, agentEffort(role, models)) };
    }
  }
  const local = backend(env).sandbox.harness(env);
  const dirs = [...SKILL_DIRS, ...Object.entries(AGENT_DIRS).flatMap(([h, d]) => (!harness || h === harness ? [d] : []))];
  const instructions = harness === "claude" ? "CLAUDE.md" : harness ? "AGENTS.md" : null;
  const copy = agentUser() || (harness === "codex" ? local?.codexDir : local?.claudeDir);
  const names = !copy ? [] : harness === "codex" ? [CODEX_ROLE_SOURCE] : harness === "claude" ? [".claude/skills", ".claude/agents"] : [];
  const rootBytes = harness === "codex" && copy ? CODEX_PROJECT_DOC_BYTES : null;
  // Start outside the clone: srt write-protects .claude/agents below its start directory.
  const script = `
const { basename } = path;
${agentsFiles.toString()}
${writePlugin.toString()}
${readAgentTree.toString()}
const result = writePlugin({ dir, fs, path, git, putFile, cp, agentsFiles }, data);
result.tree = readAgentTree({ fs, path, dir, names: data.names, cap: ${FILE_CAP} });
process.stdout.write(JSON.stringify(result));
`;
  const { written, listing, blob, tree } = await checkoutIo(checkout, env, script, { files, dirs, instructions, rootBytes, names }, "plugin install", restoreCwd(checkout, env));
  const agentsInstructions = (dir, options) => {
    const made = codexInstructionsArg(checkout, listing, blob, LINUX_ARG_BYTES);
    if (made?.cut) log(`the repository's AGENTS.md instructions are cut to fit one argument (${LINUX_ARG_BYTES} bytes): ${made.cut.nested} nested file(s) not named, ${made.cut.rootBytes} bytes of the root file kept`);
    codexInstructions(dir, made?.arg ?? null, options);
  };
  if (harness === "claude" && local?.claudeDir) {
    claudePlugin(tree, local.claudeDir);
    if (local.readDirs?.[0]) nestedInstructions(local.readDirs[0], listing);
  }
  // Codex's roles for this stage, in the usage directory as well (codexRoles).
  else if (harness === "codex" && local?.codexDir) {
    codexRoles(tree, local.codexDir);
    agentsInstructions(local.codexDir);
  }
  // On a runner and in a cloud sandbox VM the same copy, in Pendulum's own HOME for Claude Code, made afresh first
  // (lib/claude-runner.mjs): the agent reads it and never writes it.
  else if (harness === "claude" && agentUser() && backend(env).name !== "local") {
    const layout = runnerLayout(agentUser());
    await prepareClaudeHome(layout);
    claudePlugin(tree, layout.pluginDir, { shared: true });
    nestedInstructions(layout.rulesDir, listing, { shared: true });
  }
  // Codex's HOME on a runner: Pendulum's own, empty, made afresh (lib/codex-runner.mjs).
  // Its roles go in beside nothing else: no start-up file, so its shell snapshot still sources none.
  else if (harness === "codex" && agentUser() && backend(env).name !== "local") {
    await preparePendulumHome(CODEX_RUNNER_HOME, "Codex");
    codexRoles(tree, codexRunnerRoles(), { shared: true });
    agentsInstructions(codexRunnerRoles(), { shared: true });
  }
  // Copilot's: Pendulum's own, with its bwrap and the release its binary runs, unpacked by Pendulum (lib/copilot-runner.mjs).
  else if (harness === "copilot" && agentUser() && backend(env).name !== "local") await prepareCopilotHome(copilotRunnerLayout(agentUser()), { env });
  // Copilot's list of nested AGENTS.md files goes in its prompt, on every route.
  if (harness === "copilot") keepCopilotNested(checkout, listing);
  return written;
}

export { NESTED_RULE };

/**
 * The rule that names a repository's nested CLAUDE.md files (#1536), from `listing` (`git ls-files -s -z`), or null when
 * it tracks none. A sandboxed Claude Code run starts with project memory off (harness.mjs: `--setting-sources ""`), so of
 * the repository's instructions only the root CLAUDE.md loads (the clone as an added directory), locally and on a runner alike, and never one in a
 * subfolder as it reads a file there. The rule lists each one for its folder, and Claude Code reads it with its own Read
 * tool, which refuses a link that leads out of the working directories: Pendulum copies no file's text. Listed: a
 * regular file the index tracks (never a link, mode 120000, nor an untracked file such as CLAUDE.local.md), named
 * CLAUDE.md below the root, a folder's `.claude/CLAUDE.md` counting for that folder; a path with a backquote or a control
 * character is left out, since the rule quotes each path.
 */
export function nestedInstructionsRule(listing) {
  const rows = String(listing || "")
    .split("\0")
    // At the first tab only: a path may hold one, and the filter below then leaves it out whole.
    .map((l) => (l.includes("\t") ? [l.slice(0, l.indexOf("\t")), l.slice(l.indexOf("\t") + 1)] : [l]))
    .filter(([meta, path]) => path && ["100644", "100755"].includes(meta.split(" ")[0]) && meta.split(" ")[2] === "0" && basename(path) === "CLAUDE.md")
    .map(([, path]) => ({ path, folder: basename(dirname(path)) === ".claude" ? dirname(dirname(path)) : dirname(path) }))
    .filter(({ path, folder }) => folder !== "." && ![...path].some((c) => c === "`" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  if (!rows.length) return null;
  return ["# Instruction files for parts of this repository", "", "These folders have an instruction file of their own. Before you read or change a file under one of them, read that folder's file and follow it there. A deeper folder's file adds to those above it.", "", ...rows.map(({ path, folder }) => `- \`${folder}/\`: \`${path}\``), ""].join("\n");
}

/**
 * Write nestedInstructionsRule's rule into `dir`, an added directory no agent may write (the stage's usage directory
 * locally, `rulesDir` of Pendulum's HOME for Claude Code on a runner), or remove an earlier one. `shared`: a runner's
 * agent uid reads it, whatever this process's umask.
 */
export function nestedInstructions(dir, listing, { shared = false } = {}) {
  const file = join(dir, NESTED_RULE);
  const text = nestedInstructionsRule(listing);
  rmSync(file, { force: true });
  if (!text) return null;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (shared) {
    for (const d of [dir, dirname(dirname(file)), dirname(file)]) chmodSync(d, 0o755);
    chmodSync(file, 0o644);
  }
  return file;
}

/**
 * A sandboxed Claude Code run's skills and agent definitions (local mode, and a runner's in Pendulum's HOME for it): the clone's .claude/skills and .claude/agents as installPlugin
 * left them (Pendulum's, the repository's own and its mirrored .agents/skills), copied out in the git sandbox into `dir`,
 * a directory of the stage's usage directory that no sandbox may write. Claude Code loads them from there (harness.mjs)
 * and never reads the clone's .claude, which sandboxed code can write. The skills become a plugin named pendulum (a skill
 * is then pendulum:<name>); the agents keep their names in an --agents file holding only their description, prompt, tools
 * and model, so no hook, MCP server or permission mode an agent file declares applies.
 */
function claudePlugin(tree, dir, { shared = false } = {}) {
  const files = claudePluginFiles(tree);
  rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  // `shared`: a runner's agent uid reads it, whatever this process's umask (a sandbox stage's is 077).
  if (shared) {
    const open = (p) => {
      chmodSync(p, 0o755);
      for (const e of readdirSync(p, { withFileTypes: true })) e.isDirectory() ? open(join(p, e.name)) : chmodSync(join(p, e.name), 0o644);
    };
    open(dir);
  }
}

/**
 * A sandboxed Codex run's agent roles (lib/codex-roles.mjs): the clone's .codex/agents as installPlugin left them
 * (Pendulum's three, with the job's models, or the repository's own file for one of them), read in the git sandbox and
 * written into `dir` as role files that hold a role's five fields and nothing else. `dir` is a place no agent can write: the stage's usage
 * directory locally, Pendulum's HOME for Codex on a runner. Codex is told of them from there (harness.mjs) and never
 * reads the clone's. A file that is more than a role, or of any other name, is left out and logged.
 */
function codexRoles(tree, dir, { shared = false } = {}) {
  const { files, refused } = codexRoleFiles(tree);
  for (const f of refused) log(`${f} declares no Codex agent role: only Pendulum's roles (${CODEX_ROLES.join(", ")}) are declared, each from a file that holds only name, description, developer_instructions, model and model_reasoning_effort`);
  rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  // `shared`: a runner's agent uid reads them, whatever this process's umask.
  if (shared) {
    const open = (p) => {
      chmodSync(p, 0o755);
      for (const e of readdirSync(p, { withFileTypes: true })) e.isDirectory() ? open(join(p, e.name)) : chmodSync(join(p, e.name), 0o644);
    };
    open(dir);
  }
}

/**
 * Write a Codex stage's developer-instructions argument (context.mjs codexInstructionsArg) beside its roles in `dir`, a
 * place no agent can write (the stage's usage directory locally, Pendulum's HOME for Codex on a runner), or leave
 * none: the launch reads it from there (harness.mjs CODEX_INSTRUCTIONS_SH). `shared`: a runner's agent uid reads it.
 */
export function codexInstructions(dir, arg, { shared = false } = {}) {
  const file = join(dir, CODEX_INSTRUCTIONS_FILE);
  rmSync(file, { force: true });
  if (!arg) return null;
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, arg);
  if (shared) chmodSync(file, 0o644);
  return file;
}

/** claudePlugin's files, by path under its directory: the plugin's manifest and skills, and agents.json. */
export function claudePluginFiles(tree) {
  const files = { "plugin/.claude-plugin/plugin.json": `${JSON.stringify({ name: "pendulum" })}\n` };
  const agents = {};
  for (const [rel, text] of Object.entries(tree)) {
    if (typeof text !== "string" || rel.split("/").some((p) => p === "" || p === "." || p === "..")) continue;
    if (rel.startsWith(".claude/skills/")) files[join("plugin", "skills", rel.slice(".claude/skills/".length))] = text;
    else if (/^\.claude\/agents\/[^/]+\.md$/.test(rel)) {
      const a = agentDefinition(text, basename(rel, ".md"));
      if (a) agents[a.name] = a.definition;
    }
  }
  files["agents.json"] = `${JSON.stringify(agents)}\n`;
  return files;
}

/** A Claude Code agent file (front matter, then the prompt) as an --agents entry with only the safe fields (a tools list with StructuredOutput); null when unreadable. */
export function agentDefinition(text, fallbackName) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  let fm;
  try {
    fm = parseYaml(m[1]);
  } catch {
    // Claude Code's own agent generator writes plain values strict YAML refuses (`description: Use when: ...`); like Claude
    // Code, read each top-level `key: value` line whose value is plain text as a quoted string, then parse again.
    try {
      fm = parseYaml(quotedFrontmatter(m[1]));
    } catch {
      return null;
    }
  }
  if (!fm || typeof fm !== "object" || typeof fm.description !== "string") return null;
  const name = typeof fm.name === "string" && /^[A-Za-z0-9_-]+$/.test(fm.name) ? fm.name : fallbackName;
  const list = (v) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",").map((t) => t.trim()).filter(Boolean) : undefined);
  const definition = { description: fm.description, prompt: m[2].trim() };
  // A tools list keeps StructuredOutput, the tool a run with an answer schema answers through (harness.mjs runHarness
  // `schema`, Claude Code's --json-schema): Claude Code offers it only on such a run, and a list without it leaves the run
  // no way to answer (2.1.347, checked live).
  if (list(fm.tools)) definition.tools = [...new Set([...list(fm.tools), "StructuredOutput"])];
  if (list(fm.disallowedTools)) definition.disallowedTools = list(fm.disallowedTools);
  if (typeof fm.model === "string") definition.model = fm.model;
  // Claude Code refuses an --agents file with any other effort, and the whole stage with it (#1238): one outside the list is left out.
  if (CLAUDE_EFFORTS.includes(fm.effort)) definition.effort = fm.effort;
  return { name, definition };
}

/** Frontmatter with each top-level `key: value` line's plain value quoted, less a trailing ` #` comment (a quoted, flow, block, anchored or tagged value left as it is). */
export function quotedFrontmatter(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => {
      const kv = /^([A-Za-z0-9_-]+):[ \t]+(\S.*)$/.exec(line);
      return kv && !/^["'[{|>&*!#]/.test(kv[2]) ? `${kv[1]}: ${JSON.stringify(kv[2].replace(/[ \t]#.*$/, "").trim())}` : line;
    })
    .join("\n");
}

/** Rewrite the pinned model line of an agent definition in its harness's format. */
export function pinModel(text, harness, model) {
  if (harness === "codex") return /^model\s*=/m.test(text) ? text.replace(/^model\s*=.*$/m, `model = ${JSON.stringify(model)}`) : `${text.trimEnd()}\nmodel = ${JSON.stringify(model)}\n`;
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!fm) return text;
  let front = fm[1];
  front = /^model:/m.test(front) ? front.replace(/^model:.*$/m, `model: ${JSON.stringify(model)}`) : `${front}\nmodel: ${JSON.stringify(model)}`;
  if (harness === "copilot" && !/^model-policy:/m.test(front)) front += "\nmodel-policy: required";
  return text.replace(fm[0], `---\n${front}\n---`);
}

/**
 * Pin an agent definition's reasoning effort in its harness's own field: Codex's `model_reasoning_effort` (the role file
 * written again from its fields, codex-roles.mjs), Claude Code's `effort` and Copilot's `reasoning-effort` front matter.
 * No effort leaves the file as it is.
 */
export function pinEffort(text, harness, effort) {
  if (!effort) return text;
  if (harness === "codex") {
    const f = codexRoleFields(text);
    return f?.name ? codexRoleText(f.name, { ...f, model_reasoning_effort: effort }) : text;
  }
  const lines = String(text).split("\n");
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (end < 0) return text;
  const key = harness === "copilot" ? "reasoning-effort" : "effort";
  const keyOf = (line) => (line.indexOf(":") > 0 ? line.slice(0, line.indexOf(":")) : null);
  const pinned = `${key}: ${JSON.stringify(effort)}`;
  const at = lines.findIndex((line, i) => i > 0 && i < end && keyOf(line) === key);
  if (at > 0) lines[at] = pinned;
  else lines.splice(end, 0, pinned);
  return lines.join("\n");
}

/**
 * Paths changed since the stage's start. Only a newly incorporated default-branch commit can excuse
 * an exact match to its version or to git's clean merge of the same path.
 */
export async function stageChanges(checkout, start, env = process.env) {
  const git = (args) => exec("git", args, { cwd: checkout, env: noReplace(env) });
  const names = async (from) => {
    const r = await git(["diff", "--no-renames", "--no-relative", "--ignore-submodules=none", "--name-only", "-z", from, "HEAD", "--"]);
    if (r.code !== 0 || r.truncated) throw new Error(`git diff ${from} HEAD failed: ${String(r.stderr).trim().slice(0, 200)}`);
    return r.stdout.split("\0").filter(Boolean);
  };
  const changed = await names(start);
  if (!changed.length) return [];
  try {
    const taken = await serverBase(checkout, env);
    if (!taken || (await git(["merge-base", "--is-ancestor", taken, start])).code !== 1) return changed;
    // A rename must not carry an earlier edit into a protected path.
    // Exit 1 still gives a tree. Only the named conflicts make its entries unreliable.
    const merged = await git(["-c", "merge.renames=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", start, taken]);
    const [tree, ...conflicts] = merged.stdout.split("\0");
    if ((merged.code !== 0 && merged.code !== 1) || !tree || merged.truncated) return changed;
    const differsFromMain = new Set(await names(taken));
    const beyondMerge = new Set([...conflicts, ...(await names(tree))]);
    return changed.filter((f) => differsFromMain.has(f) && beyondMerge.has(f));
  } catch {
    return changed;
  }
}

/**
 * Run one shell command in the checkout with the model secrets scrubbed from its env, in the backend's sandbox (on
 * Actions, as the agent uid). `asRunner`: the repository's `setup`, which may need sudo, runs as the runner uid on a
 * clean default-branch tree Pendulum made, never on branch code; Pendulum's credentials are in its memory alone by then
 * (lib/sealed-env.mjs), in no environment /proc shows that uid. `started`: whether the command started in its sandbox
 * (proc.mjs SANDBOX_START), so a sandbox that failed to start, twice, is told from a command that failed; null where
 * nothing marks it. A name in `extraEnv` that the agent's environment would leave out is an error (proc.mjs handed).
 */
export async function sh(checkout, command, { timeoutMs, env = process.env, extraEnv = {}, echo = true, asRunner = false, reap = true, probe = null, signal = null, group = false, background = false, measure = null } = {}) {
  // A stopped stage starts no command (stop.mjs holdIfStopped): one left running would outlive the stage on a local box.
  await holdIfStopped();
  const childEnv = scrubbedEnv(env, asRunner ? extraEnv : handed(extraEnv));
  // Tag the command inside srt, past the launchers and any database they started.
  const tag = !asRunner && childEnv.PENDULUM_LOCAL_SRT ? runTag() : null;
  // A background refresh yields CPU to stages. The machine's CPU reading discounts niced work.
  const inner = [...(background ? ["nice"] : []), ...(tag ? ["sh", "-c", 'export PENDULUM_RUN_TAG="$0"; exec "$@"', tag] : []), "bash", "-eo", "pipefail", "-c", command];
  const [cmd, args] = asRunner ? [inner[0], inner.slice(1)] : backend(childEnv).sandbox.command(inner, childEnv, { probe });
  // In local mode's sandbox a stop ends the command with all it started, as it ends a harness pass: its memory goes back
  // at once, and nothing of it outlives the stage. Linux only, where srt's process namespace ends with the command anyway.
  const local = !asRunner && process.platform === "linux" && backend(childEnv).name === "local";
  const ends = local ? AbortSignal.any([stageStopSignal(), ...(signal ? [signal] : [])]) : signal;
  const r = await exec(cmd, args, { cwd: checkout, env: childEnv, timeoutMs, idleMs: HARNESS_IDLE_MS, echo, signal: ends, measure, group: tag ? { tag, reap: group || local } : group || local });
  if (r.stopped) await holdIfStopped();
  if (!asRunner && reap) await backend(childEnv).sandbox.reap();
  return commandResult(r);
}

/** A stopped command has no exit code of its own, even if its sandbox exits zero. */
export function commandResult(r) {
  const code = r.idle || r.timedOut ? null : r.code;
  return { ok: code === 0, code, timedOut: r.timedOut, ...(r.idle ? { hungMs: HARNESS_IDLE_MS } : {}), output: `${r.stdout}\n${r.stderr}`.trim(), started: r.started ?? null };
}

/** A command Pendulum ended cannot prove anything about the commit. */
export const commandInterrupted = (r) => !!(r?.hungMs || r?.timedOut);

/** How a failed shell command ended, for the stage and the fix pass. */
export const commandEnd = (r) => (r.hungMs ? `hung for ${minutesText(r.hungMs)} without output or progress` : r.timedOut ? "timed out" : `exited ${r.code ?? "on a signal"}`);

/**
 * A validation command's run (sh), noted with its start and end for the stage's steps line (objective-time.mjs
 * noteCommandRun). Leave out commands the sandbox never started or the caller stopped.
 */
async function timedSh(checkout, command, opts) {
  const local = backend(opts.env).name === "local";
  const measure = local && process.platform === "linux" ? measureCheck(opts.sampling) : null;
  const now = opts.now ?? Date.now;
  const start = now();
  const r = await sh(checkout, command, { ...opts, measure });
  if (opts.signal?.aborted) r.stopped = true;
  const machine = local && { system: process.platform, arch: process.arch, threads: availableParallelism() };
  noteCommandRun(command, start, now(), r, local ? { kind: opts.checkKind ?? "full", machine, ...measure?.reading() } : null);
  return r;
}

/**
 * The commit identity a child of the job sees. The job runs on the dispatching event (an issue
 * on main, a pull_request merge ref), so its GITHUB_SHA and GITHUB_REF name a commit the checkout
 * is not on; a repository's own CI scripts that assert HEAD equals GITHUB_SHA would fail for
 * every branch with commits. Children get the Pendulum branch as the ref and no GITHUB_SHA;
 * each validation pass sets GITHUB_SHA to the HEAD it tests (runValidation).
 */
export function branchIdentity(branch) {
  return { GITHUB_REF: `refs/heads/${branch}`, GITHUB_REF_NAME: branch, GITHUB_SHA: undefined };
}

/**
 * What a setup command wrote to the runner's GITHUB_PATH and GITHUB_ENV files (a repository's
 * toolchain script does that as a CI step would), as env additions for the job's later children:
 * PATH with the new directories first, and each KEY=value or KEY<<DELIM block. Empty off a runner.
 */
export function runnerFileEnv(env = process.env) {
  const out = {};
  const read = (file) => (file && existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : []);
  const dirs = read(env.GITHUB_PATH).map((l) => l.trim()).filter(Boolean);
  if (dirs.length) {
    const have = String(env.PATH || "").split(":");
    const fresh = [...new Set(dirs)].filter((d) => !have.includes(d));
    if (fresh.length) out.PATH = [...fresh, ...have].join(":");
  }
  const lines = read(env.GITHUB_ENV);
  for (let i = 0; i < lines.length; i += 1) {
    const block = /^([A-Za-z_][A-Za-z0-9_]*)<<(.+)$/.exec(lines[i]);
    if (block) {
      const body = [];
      for (i += 1; i < lines.length && lines[i] !== block[2]; i += 1) body.push(lines[i]);
      out[block[1]] = body.join("\n");
      continue;
    }
    const pair = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(lines[i]);
    if (pair) out[pair[1]] = pair[2];
  }
  return out;
}

/**
 * The cap on a failed validation command's kept output (keepOutput): a whole turbo test run of a large monorepo is a few
 * hundred KB (clockgrove's `pnpm test`, 2026-12-12: 154 KB), so 4 MiB keeps any real run whole, while a command that
 * loops printing cannot fill the disk or the usage directory a stage uploads.
 */
export const KEPT_OUTPUT_CHARS = 4 * 1024 * 1024;

/**
 * Keep a failed validation command's whole output in `dir`, as validation-<command>.log; returns its path, or null when
 * it cannot be written. Output past KEPT_OUTPUT_CHARS keeps its end, under a line that says how much was cut.
 */
export function keepOutput(dir, command, output) {
  const file = join(dir, `validation-${String(command).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80) || "command"}.log`);
  const cut = output.length - KEPT_OUTPUT_CHARS;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, cut > 0 ? `[pendulum] the first ${cut} characters are cut (KEPT_OUTPUT_CHARS)\n${output.slice(-KEPT_OUTPUT_CHARS)}` : output);
    return file;
  } catch (e) {
    log(`validation output of ${command} not kept: ${String(e?.message || e).slice(0, 160)}`);
    return null;
  }
}

/**
 * Run the validation commands in order, each group of unmarked ones at once (validationGroups: a `serial:` one alone); stop after the
 * first group with a failure. Every failure of that group is reported (`failures`, `failed` the first), each with the
 * tail of its output for the prompt (`output`), up to 256 KB of it (`full`, which the fix run reads in
 * $PENDULUM_IN/checks/) and the failure's own lines picked from the whole output (`lines`, failure-lines.mjs), which
 * `full` and the log carry before the tail. With `keepDir` (the stage's usage directory) a failure's whole output, up to
 * KEPT_OUTPUT_CHARS, is kept there in a file named for the command (`kept`, its path); the log names it. GITHUB_SHA is the
 * HEAD under test. `quiet`: no command's output is echoed as it runs (scratchRun: a scratch tree's run is not the stage's red).
 */
export async function runValidation(checkout, commands, opts = {}) {
  const results = [];
  // The HEAD under test, read in the agent's sandbox: Pendulum runs no git on the host in the agent's checkout.
  const env = opts.env || process.env;
  // Pendulum's git there gets no secret: neither the harness's credential nor the worker secrets' carrier (scrubbedEnv).
  const gitEnv = scrubbedEnv(env);
  const head = (await exec(...backend(gitEnv).sandbox.git(["git", "-C", checkout, "rev-parse", "HEAD"], gitEnv), { env: gitEnv }).catch(() => ({ stdout: "" }))).stdout.trim();
  // PENDULUM_DB_WRAP: only validation commands get a throwaway database (sh), not setup or install.
  const extraEnv = { ...(opts.extraEnv || {}), ...(head ? { GITHUB_SHA: head } : {}), PENDULUM_DB_WRAP: "1" };
  const shOpts = opts;
  for (const group of validationGroups(commands)) {
    // Commands of one group start side by side, so the paths their sandboxes protect are made first (#1133); where they
    // cannot be, the group runs all the same, and a sandbox that then fails to start is no command's red (below).
    if (group.length > 1) await backend(gitEnv).sandbox.beforeGroup(checkout, gitEnv).catch((e) => log(`validation: the sandboxes' protected paths were not made before the group: ${String(e?.message || e).slice(0, 200)}`));
    // Interleaved live output from several commands helps no one; a group's commands report as each ends.
    // Commands of one group run side by side: the agent's leftovers are reaped once the whole group is done.
    // `onCommand(command)` (optional): called as each command starts; what it returns is called with its result. Each
    // command's own start and end (objective-time.mjs noteCommandRun): the Objective's time roll-up reads them.
    const runs = await Promise.all(
      group.map(async (command) => {
        const ended = await opts.onCommand?.(command);
        const r = await timedSh(checkout, command, { ...shOpts, onCommand: undefined, extraEnv, echo: group.length === 1 && !opts.quiet, reap: false });
        ended?.(r);
        return r;
      }),
    );
    await backend(shOpts.env || process.env).sandbox.reap();
    // Stopped by its caller (`signal`): what had not ended is no red, and its sandbox no fault.
    if (opts.signal?.aborted) return { green: false, results, failed: null, failures: [], head, sandboxStart: [] };
    const done = runs.map((r, i) => {
      if (r.ok) return { command: group[i], ...r, output: r.output.slice(-20_000), full: "" };
      // Its sandbox failed before the command started (sh `started`): the stage's sandbox-start fault, never a red.
      if (r.started === false) return { command: group[i], ...r, output: r.output.slice(-20_000), full: "", sandboxStart: true };
      const lines = failureLines(r.output);
      return { command: group[i], ...r, output: r.output.slice(-20_000), full: withFailureLines(lines, r.output, 256 * 1024), lines, kept: opts.keepDir ? keepOutput(opts.keepDir, group[i], r.output) : null };
    });
    for (const r of done) {
      if (group.length > 1 || !r.ok) process.stdout.write(`[pendulum] ${r.ok ? "passed" : r.sandboxStart ? "its sandbox did not start" : commandEnd(r)}: ${r.command}${r.kept ? `; whole output: ${r.kept}` : ""}\n`);
      if (r.sandboxStart && r.output) process.stdout.write(`[pendulum] the sandbox's own output:\n${r.output.split("\n").slice(-5).map((l) => `  ${l}`).join("\n")}\n`);
      if (r.lines?.length) process.stdout.write(`[pendulum] its failure lines:\n${r.lines.map((l) => `  ${l}`).join("\n")}\n`);
    }
    results.push(...done);
    const unstarted = done.filter((r) => r.sandboxStart).map((r) => r.command);
    if (unstarted.length) noteFault("sandbox-start");
    const failures = done.filter((r) => !r.ok && !r.sandboxStart);
    if (failures.length || unstarted.length) return { green: false, results, failed: failures[0] ?? null, failures, head, sandboxStart: unstarted };
  }
  return { green: true, results, failed: null, failures: [], head, sandboxStart: [] };
}

/**
 * A validation run whose only failures are sandboxes that did not start (runValidation `sandboxStart`, and no command's
 * own red) as the stuck end it is: no red of the work's, so no fix pass, and the stage Blocks on Pendulum's cause. Any
 * other run as it is.
 */
export function sandboxStartStuck(v) {
  if (!v || v.green || !v.sandboxStart?.length || v.failures?.length) return v;
  const named = v.sandboxStart.map((c) => `\`${c}\``).join(", ");
  return { ...v, stuck: { reason: `the sandbox did not start ${named}, so ${v.sandboxStart.length > 1 ? "they" : "it"} never ran: Pendulum's sandbox, not the work`, cause: "pendulum", step: "commands" }, command: v.sandboxStart[0], sha: v.head || null };
}

/** What a command of the hand-over's validation is called (scratchRun `handover`): the command, with the hand-over applied. */
export const withHandover = (command) => `${command} (with the hand-over applied)`;

/**
 * What a stage's hand-over validation needs of its settings to follow a hand-over that changes Pendulum's own workflow
 * file (#1369, scratchRun `follow`): where the stage's setup, install and validation came from (`inputs.commandSources`,
 * inputs.mjs commandSources), its budget and regeneration commands, which stay its own, the tree it resolves
 * `install: auto` in (`installTree`), whether it runs in local mode (`local`), whose setup runs in the commands' sandbox
 * and is PENDULUM_LOCAL_SETUP, its validation PENDULUM_LOCAL_VALIDATION where set (local.mjs stageEnv), and whether its
 * commands run in a sandbox: `pendulum deliver` runs them without one (`sandboxed` false), so there a hand-over's own
 * commands never run.
 */
export const handoverFollow = (inputs, { installTree, local = false, sandboxed = true }) => ({ sources: inputs.commandSources ?? {}, budgetCommand: inputs.budgetCommand, regenerate: inputs.regenerate, installTree, local: !!local, sandboxed });

/** Whether hand-over `h` (handoff.mjs handoverChecker `toValidate`) carries Pendulum's workflow file, changed. */
export const carriesWorkflow = (h) => !!h?.kept?.[WORKFLOW_FILE];

/**
 * The setup, install and validation a hand-over's validation runs with when it changes the workflow file (#1369):
 * `before` and `after`, that file's text on the head and with the hand-over applied; `follow`, handoverFollow's. A
 * setting is taken from `after` when the hand-over changes it in the file's env block (local.mjs workflowEnv) and the
 * stage's value came from that block (`follow.sources`, inputs.mjs commandSources: no flag, Action input, repository
 * variable or machine setting over it) and, off local mode, which reads that block alone, neither version sets it in a
 * job's or step's `env:` or the Action's `with:` (local.mjs workflowSetsElsewhere), which win over it: so the run is what
 * the repository runs once the hand-over lands. A setup is taken only in local mode, whose stage runs its setup in the
 * commands' sandbox; elsewhere a stage's setup runs as the runner, which a hand-over's never does, so a changed one is
 * named in `unrun`. Only these three: trust, network, secrets, the sandbox and the budget command stay the stage's own
 * (on Actions, its job's: a `pull_request` or `pull_request_review` job's are the PR's workflow file's, which GitHub runs
 * as the branch has it). {setup, install, validation, taken, unrun}: null where the stage's stands, else `setup` and `install` the
 * setting's text (empty: its default), `validation` its list; `taken` and `unrun` the settings' names. A version that
 * does not parse takes nothing.
 */
export function handoverSettings(follow, before, after) {
  const local = !!follow?.local;
  const out = { setup: null, install: null, validation: null, taken: [], unrun: [] };
  const parse = (text) => {
    try {
      return { env: workflowEnv(String(text ?? ""), { warn: () => {} }), doc: parseYaml(String(text ?? "")) };
    } catch {
      return null;
    }
  };
  const was = parse(before);
  const now = parse(after);
  if (!was || !now) return out;
  const localValidation = local && (was.env.PENDULUM_LOCAL_VALIDATION || now.env.PENDULUM_LOCAL_VALIDATION);
  const names = { setup: local ? "PENDULUM_LOCAL_SETUP" : "PENDULUM_SETUP", install: "PENDULUM_INSTALL", validation: localValidation ? "PENDULUM_LOCAL_VALIDATION" : "PENDULUM_VALIDATION" };
  const read = (wf) => ({
    setup: String(wf[names.setup] ?? "").trim(),
    install: String(wf.PENDULUM_INSTALL ?? "").trim() || "auto",
    validation: settingList(local && wf.PENDULUM_LOCAL_VALIDATION ? wf.PENDULUM_LOCAL_VALIDATION : wf.PENDULUM_VALIDATION),
  });
  const [a, b] = [read(was.env), read(now.env)];
  for (const k of ["setup", "install", "validation"]) {
    if (JSON.stringify(a[k]) === JSON.stringify(b[k]) || (follow?.sources?.[k] ?? "workflow") !== "workflow") continue;
    if (!local && [was.doc, now.doc].some((doc) => workflowSetsElsewhere(doc, names[k], k))) continue;
    if (k === "setup" && !local) {
      out.unrun.push(names[k]);
      continue;
    }
    out[k] = b[k];
    out.taken.push(names[k]);
  }
  return out;
}

/**
 * #1481: the default branch's own setup, install and validation for a stage off local mode, as resolveInputs reads each
 * of `keys` from the top-level env block of Pendulum's workflow file `text` (`PENDULUM_SETUP`, `PENDULUM_INSTALL`,
 * `PENDULUM_VALIDATION`; unset: Pendulum's default): such a stage's job env may be a branch's (a `pull_request` job runs
 * the PR's own workflow file). Null for one the block sets as an Actions expression, which only a runner resolves, or a
 * job's or step's `env:` or the Action's `with:` sets (local.mjs workflowSetsElsewhere), which wins over the block on a
 * runner; null for each when the file does not parse.
 */
export function runnerDefaults(text, keys) {
  let env;
  let doc;
  try {
    env = workflowEnv(String(text ?? ""), { warn: () => {} });
    doc = parseYaml(String(text ?? ""));
  } catch {
    return Object.fromEntries(keys.map((k) => [k, null]));
  }
  const block = doc?.env !== null && typeof doc?.env === "object" ? doc.env : {};
  const read = (k) => {
    const name = `PENDULUM_${k.toUpperCase()}`;
    if ((Object.hasOwn(block, name) && !Object.hasOwn(env, name)) || workflowSetsElsewhere(doc, name, k)) return null;
    const value = settingInput(k, { env: Object.hasOwn(env, name) ? { [name]: env[name] } : {} });
    return k === "validation" ? settingList(value) : value;
  };
  return Object.fromEntries(keys.map((k) => [k, read(k)]));
}

/** The events whose job runs the PR's own workflow file, so its env is the branch's (GitHub runs the PR's merge ref). */
const PR_WORKFLOW_EVENTS = new Set(["pull_request", "pull_request_review"]);

/**
 * #1481: the setup a stage off local mode runs as the runner, decided by the workflow file its job ran from, never by
 * the stage's own branch: a `pull_request` or `pull_request_review` event of any PR runs that PR's workflow file, and
 * its dispatcher may start the work job of another Objective, so a job's env may carry any branch's setup. Only one from
 * the job's env block or the Action's `setup` input (inputs.mjs commandSources `workflow` or `input`) is decided here;
 * a flag or a repository variable no branch sets. `workflowSha` is Actions' GITHUB_WORKFLOW_SHA (the commit the
 * running workflow file came from), fetched into the mirror when it is not there (outbox.mjs box.fetchCommit); `at`
 * reads Pendulum's workflow file at a commit. The file there the same as on the default branch's head: the job's own
 * setup is the default branch's, {setup: null}. Different: the setup the default branch's head sets (runnerDefaults),
 * {setup}; where that one is set where only a runner reads it (an Actions expression, a job's or step's `env:`, the
 * Action's `with:`), the stage runs none: {block: {cause, code, reason}}, which it Blocks with. With no readable
 * `workflowSha`, a job on such an event is taken to differ, and any other job's env is the default branch's.
 */
async function runnerSetup(inputs, outbox, at, { event = "", workflowSha = "" } = {}) {
  if (!["workflow", "input"].includes(inputs.commandSources?.setup ?? "workflow")) return { setup: null };
  const base = (await at(outbox.trunk)) ?? "";
  const running = workflowSha && (await outbox.fetchCommit(workflowSha)) ? await at(workflowSha) : null;
  if (running !== null ? running === base : !PR_WORKFLOW_EVENTS.has(event)) return { setup: null };
  const setup = runnerDefaults(base, ["setup"]).setup;
  if (setup !== null) return { setup };
  const job = running !== null ? `this job's ${WORKFLOW_FILE} (at ${workflowSha.slice(0, 7)}) is not the default branch's head's` : `this ${event} job runs its PR's own ${WORKFLOW_FILE}`;
  return { block: { cause: "setup", code: "default-setup-unread", reason: `${job}, so the setup its env carries may be a branch's; the default branch's head sets PENDULUM_SETUP where only a runner reads it (an Actions expression, a job's or step's env:, or the Action's setup input), so Pendulum cannot run the default branch's and runs neither as the runner. Set PENDULUM_SETUP as plain text in the top-level env block of the default branch's ${WORKFLOW_FILE}, then resume` } };
}

/**
 * #1451: the setup, install and validation the Objective's own branch sets in Pendulum's workflow file, taken for this
 * stage's own runs. Pendulum never pushes that file (outbox.mjs box.push refuses a stage's change to a protected path,
 * and GitHub refuses a workflow file from its token), so a change the branch itself makes to it since it left the
 * default branch is one a person pushed there: a hand-over applied onto the Objective's PR's branch (`pendulum handover
 * --push`), or their own commit. No commit of Pendulum's chooses its own validation. Without it the stage would judge a
 * tree that person's commit made valid by the default branch's old commands. `outbox`: the stage's (its mirror holds the
 * branch as GitHub has it and the default branch); `local`: handoverFollow's. What is taken is handoverSettings's
 * decision between the file where the branch left the default branch and on the branch's head: only a setting whose
 * value the stage took from that file, a setup only in local mode (elsewhere it runs as the runner, never from a
 * branch). Off local mode, first and whatever the branch holds, the setup is runnerSetup's (`event` and `workflowSha`:
 * Actions' GITHUB_EVENT_NAME and GITHUB_WORKFLOW_SHA): its `block` is returned with nothing in `inputs` changed, and the
 * stage Blocks; and the default branch's install and validation kept in `inputs.defaultCommands` when the branch's are
 * taken (what a Block records, commands-resume.mjs commandsDigest) are read from the default branch's head
 * (runnerDefaults), since the job's env may be a branch's. `inputs` is changed in place; a setup the stage runs that is
 * not the one its outbox was opened with, and an install taken, are guarded and fenced beside it (outbox.mjs
 * box.guardAlso, `context`: setupPaths' own). Returns handoverSettings's answer, NONE_TAKEN with no branch or no change.
 */
export async function branchSettings(inputs, outbox, { local = false, context = {}, event = "", workflowSha = "" } = {}) {
  const at = async (rev) => {
    const r = await outbox.git(["cat-file", "blob", `${rev}:${WORKFLOW_FILE}`]);
    return r.code === 0 ? r.stdout : null;
  };
  const ran = inputs.setup ?? "";
  const job = local ? { setup: null } : await runnerSetup(inputs, outbox, at, { event, workflowSha });
  if (job.block) {
    log(job.block.reason);
    return { ...NONE_TAKEN, block: job.block };
  }
  if (job.setup !== null && job.setup !== ran) {
    inputs.setup = job.setup;
    log(`the setup this job's env carries is not the one the default branch's head sets in ${WORKFLOW_FILE}: that one runs, as the runner`);
  }
  const s = await branchChanges(inputs, outbox, at, local);
  const own = !local && s.taken.length ? runnerDefaults((await at(outbox.trunk)) ?? "", ["install", "validation"].filter((k) => s[k] !== null)) : {};
  if (s.taken.length) inputs.defaultCommands = { setup: inputs.setup, install: own.install ?? inputs.install, validation: own.validation ?? inputs.validation };
  if (s.setup !== null) inputs.setup = s.setup;
  if (s.install !== null) inputs.install = s.install;
  if (s.validation !== null) {
    inputs.validation = s.validation;
    inputs.validationRun = validationRun(s.validation, inputs.budgetCommand, inputs.regenerate);
    inputs.regenerateAfter = regenerateAfter(s.validation, inputs.regenerate);
  }
  const setupMoved = (inputs.setup ?? "") !== ran;
  if (setupMoved || s.install !== null) outbox.guardAlso({ setup: setupMoved ? inputs.setup : "", toolchain: setupPaths(inputs, context) });
  if (s.taken.length) log(`${WORKFLOW_FILE} on the branch, which only a person pushes, changes ${s.taken.join(", ")}: this stage runs with the branch's`);
  if (s.unrun.length) log(`${WORKFLOW_FILE} on the branch changes ${s.unrun.join(", ")}, which runs as the runner: the default branch's stands until it merges`);
  return s;
}

/** handoverSettings's answer for the stage's branch: its workflow file where it left the default branch against its head's; NONE_TAKEN with no branch or no change. */
async function branchChanges(inputs, outbox, at, local) {
  const head = outbox.expected();
  if (!head) return NONE_TAKEN;
  const fork = await outbox.git(["merge-base", outbox.trunk, head]);
  if (fork.code !== 0) return NONE_TAKEN;
  const [before, after] = [await at(fork.stdout.trim()), await at(head)];
  if (before === null || after === null || before === after) return NONE_TAKEN;
  return handoverSettings({ sources: inputs.commandSources ?? {}, local }, before, after);
}

/** Git's settings on each of scratchRun's calls: no hook, no fsmonitor, no signing, no background maintenance. */
const SCRATCH_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "advice.detachedHead=false"];
/** The identity of the commit scratchRun makes of a hand-over. */
const SCRATCH_WHO = ["GIT_AUTHOR_NAME=Pendulum", "GIT_AUTHOR_EMAIL=pendulum@users.noreply.github.com", "GIT_COMMITTER_NAME=Pendulum", "GIT_COMMITTER_EMAIL=pendulum@users.noreply.github.com"];

/**
 * The validation `commands` run on commit `sha` of the checkout (null: its HEAD) in a scratch tree, never in the
 * checkout: a `git clone --shared` of it (no object copied) under the commands' own temp directory, installed (`install`
 * with `tools`, as installDeps runs the stage's own), run in and removed. Pendulum's git on the checkout itself (its
 * HEAD and git directory read, the clone made from it) runs in the sandbox Pendulum's git work on the checkout runs in
 * (backend.mjs sandbox.git); everything in the scratch tree, whose content is the branch's or the default branch's, in
 * the commands' own (sandbox.command). Each git call runs with SCRATCH_GIT's settings. The checkout is neither written
 * nor moved (a reviewer may be reading it). The repository's `setup` is not run again there: it prepares the machine (its
 * toolchain), and on Actions never runs in the tree the commands run in, so the scratch tree, on the same machine in the
 * same stage, has what the checkout has of it. Only a `setup` given runs there, first, in the commands' sandbox: with
 * `follow` (handoverFollow), a hand-over that changes the setup, install or validation in the workflow file runs with
 * its own (followHandover, #1369), so one that replaces a script its install runs is not judged by the old command.
 * Its three uses:
 * - the default branch's head (#1103, base-runs.mjs openBaseRuns): whether a command's red is the default branch's;
 * - a hand-over on the checkout's head (#1105, `handover`: handoff.mjs handoverChecker toValidate, `kept`: {path: {mode,
 *   bytes} | null}): its files committed onto `sha` in the clone's own object store with git's plumbing (hash-object,
 *   update-index, write-tree, commit-tree), so nothing is written through a work tree and no link is followed, and
 *   git's path checks refuse a `..` or `.git` path; with a fixed identity and time (`sha`'s own), so one head and one
 *   hand-over always make one commit. Each command is named withHandover.
 * - the acceptance entries' tests on the commit the PR started from (#1556, `lay`: {from, files}, base-proofs.mjs): the
 *   files as commit `from` has them, whole tree entries copied into the commit the same way (layFrom); nothing else of
 *   `from` is there. `onCommand` is runValidation's, and `signal` (an AbortSignal) stops whatever runs, its
 *   process group with it, but not the removal.
 * The commit is checked out into the clone's empty work tree with its Git LFS files as pointers; when `sha` routes files
 * through Git LFS, each object they need is copied in from the checkout's own store (scratchMedia: verified, never
 * linked, the store only read), or, with `media` (openScratchMedia), taken from the stage's one verified copy, which
 * the clone's store links to and no sandbox may write; then laid by `git lfs checkout`, which reads only the clone's
 * store and never downloads. The commands run as runValidation
 * runs them (`quiet`: their output not echoed as they run; `keepDir`: where it is kept). `timeoutMs` bounds all of it
 * but the removal, which ends when rm does. Resolves runValidation's result with `base` (`sha`) and `head` (the commit
 * the commands ran on); or {skipped} with why none ran: no clone, a hand-over git refused, an install that failed, or
 * Git LFS media that could not be laid (`media`: the paths whose object the checkout's store lacks, if that is why; the
 * tree would hold pointers where the checkout holds the media; `base`: `sha`), or a sandbox that did not start a command (`sandboxStart`:
 * runValidation's, #1133), which says nothing of the commit; `step` ("setup" or "install") when that step failed. A
 * hand-over's run also carries `ran` ({setup, install, tools, commands}: what ran), `taken` and `unrun`
 * (handoverSettings's); a setup or install taken from it that fails is its own red (`own`, runValidation's shape, the
 * step's output its failure's); and it is {skipped, recorded} when it goes out unvalidated, said in its record: it
 * changes the commands on a route that runs them without a sandbox, or no command is left to run (`none`: why the stage
 * has none).
 */
export async function scratchRun(checkout, { sha = null, commands, checkKind = "base", handover = null, lay = null, install = null, tools = [], setup = null, follow = null, none = null, media = null, env = process.env, timeoutMs, keepDir = null, quiet = true, onCommand = null, signal = null } = {}) {
  const started = Date.now();
  const left = () => (timeoutMs ? Math.max(1000, timeoutMs - (Date.now() - started)) : timeoutMs);
  const gitEnv = scrubbedEnv(env);
  const { sandbox } = backend(gitEnv);
  const run = (profile, inner, { input } = {}) => {
    let launch;
    try {
      launch = profile(inner, gitEnv);
    } catch (e) {
      return Promise.resolve({ code: null, stdout: "", stderr: String(e?.message || e) });
    }
    return exec(...launch, { env: gitEnv, input, timeoutMs: left(), signal }).catch((e) => ({ code: null, stdout: "", stderr: String(e?.message || e) }));
  };
  const onCheckout = (args) => run(sandbox.git, ["git", ...SCRATCH_GIT, ...args]);
  const said = (r) => (r.timedOut ? "timed out" : `${r.stderr || ""}\n${r.stdout || ""}`.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 160) || `exited ${r.code}`);
  await holdIfStopped();
  const read = await onCheckout(["-C", resolve(checkout), "rev-parse", "--absolute-git-dir", `${sha || "HEAD"}^{commit}`]);
  const [gitDir, commit] = read.code === 0 ? read.stdout.trim().split("\n") : [];
  if (!gitDir || !commit) return { skipped: `the checkout's ${sha ? sha.slice(0, 7) : "HEAD"} could not be read (git: ${said(read)})` };
  sha = commit;
  const at = sha.slice(0, 7);
  const tree = join(env.TMPDIR || tmpdir(), `pendulum-scratch-${at}-${randomBytes(6).toString("hex")}`);
  const inTree = (args, { vars = [], input } = {}) => run(sandbox.command, ["env", ...vars, "git", ...SCRATCH_GIT, "-C", tree, ...args], { input });
  try {
    const made = await onCheckout(["clone", "-q", "--shared", "--no-checkout", "--", resolve(checkout), tree]);
    if (made.code !== 0) return { skipped: `no scratch clone of the checkout at ${at} (git: ${said(made)})` };
    let head = sha;
    if (handover) {
      const laid = await layHandover(inTree, sha, handover.kept || {}, join(tree, ".git", "pendulum-handover.index"));
      if (laid.problem) return { skipped: `the hand-over could not be laid onto ${at}: ${laid.problem}` };
      head = laid.commit;
    }
    if (lay) {
      const laid = await layFrom(inTree, sha, lay, join(tree, ".git", "pendulum-lay.index"));
      if (laid.problem) return { skipped: `the files could not be laid onto ${at}: ${laid.problem}` };
      head = laid.commit;
    }
    const routed = (await inTree(lfsRoutedGrep(sha))).code === 0;
    const laidMedia = routed ? await scratchMedia(inTree, (inner, o) => run(sandbox.command, inner, o), { sha, head, gitDir, into: join(tree, ".git"), media }) : {};
    if (laidMedia.problem) return { skipped: laidMedia.problem, media: laidMedia.lacking ?? [], base: sha };
    const out = await inTree(["checkout", "-q", "--detach", head], { vars: ["GIT_LFS_SKIP_SMUDGE=1"] });
    if (out.code !== 0) return { skipped: `no checkout of ${head.slice(0, 7)} in the scratch clone (git: ${said(out)})` };
    if (laidMedia.files) {
      const laid = await inTree(["lfs", "checkout"]);
      if (laid.code !== 0) return { skipped: `the Git LFS files of ${head.slice(0, 7)} could not be laid in the scratch clone (git lfs: ${said(laid)})` };
    }
    // The paths the sandboxes protect, made in the new tree once its commit is out and before anything runs there (#1133);
    // runValidation's concurrent groups make them again.
    await sandbox.beforeGroup(tree, gitEnv).catch((e) => log(`scratch run: the sandboxes' protected paths were not made in the scratch tree: ${String(e?.message || e).slice(0, 200)}`));
    // What runs (#1369): the stage's setup (none: it prepared this machine already), install and commands, or, where
    // the hand-over changes them in the workflow file, its own (handoverSettings).
    const ran = { setup, install, tools, commands };
    const took = handover && follow ? await followHandover(inTree, sha, handover, follow, tree, ran) : NONE_TAKEN;
    const { taken, unrun } = took;
    // What the hand-over goes out with unvalidated, said in its record (`recorded`): commands it wrote, on a route that
    // runs commands without a sandbox; or no command to run with it applied.
    if (taken.length && follow.sandboxed === false) return { skipped: `it changes ${taken.join(", ")}, and this route runs commands without a sandbox`, recorded: true, base: sha };
    if (handover && !ran.commands.length) return { skipped: took.validation !== null ? `its ${WORKFLOW_FILE} sets no validation commands` : none || "the repository declares no validation commands", recorded: true, base: sha };
    // A setup or install of the hand-over's own that fails is its red (`own`), handed to a fix pass with its output.
    const own = (command, r) => {
      const lines = failureLines(r.output || "");
      const failed = { command: withHandover(command), plain: command, ok: false, code: r.code ?? null, timedOut: !!r.timedOut, hungMs: r.hungMs, output: String(r.output || "").slice(-20_000), full: withFailureLines(lines, String(r.output || ""), 256 * 1024), lines };
      return { green: false, results: [failed], failed, failures: [failed], head, base: sha, ran, taken, unrun, own: true };
    };
    // A setup to run here: in the commands' sandbox, as the install and the commands are, never as the runner.
    if (ran.setup) {
      const s = await sh(tree, ran.setup, { env, timeoutMs: left(), echo: !quiet });
      if (!s.ok && took.setup !== null) return own(ran.setup, s);
      if (!s.ok) return { skipped: `the setup \`${ran.setup}\` ${commandEnd(s)} on ${head.slice(0, 7)}`, step: "setup" };
    }
    if (ran.install) {
      const i = await installDeps(tree, ran.install, { env, timeoutMs: left(), tools: ran.tools, signal, group: !!signal });
      if (!i.ok && took.install !== null) return own(ran.install, { ...i, output: `${i.reason}\n${i.output || ""}` });
      if (!i.ok) return { skipped: i.hungMs ? i.reason : `the install failed on ${head.slice(0, 7)}`, step: "install" };
    }
    const r = await runValidation(tree, ran.commands, { env, timeoutMs: left(), quiet, keepDir, onCommand, signal, group: !!signal, checkKind: handover ? "handover" : lay ? "proof" : checkKind });
    // A command whose sandbox did not start says nothing of the commit, nor do the others of its run (#1133).
    if (r.sandboxStart.length) return { skipped: `the sandbox did not start ${r.sandboxStart.map((c) => `\`${c}\``).join(", ")} on ${head.slice(0, 7)}`, sandboxStart: r.sandboxStart };
    if (!handover) return { ...r, base: sha, head };
    const named = (x) => ({ ...x, command: withHandover(x.command), plain: x.command });
    return { ...r, results: r.results.map(named), failures: r.failures.map(named), failed: r.failed ? named(r.failed) : null, base: sha, head, ran, taken, unrun };
  } finally {
    // A directory a command left read-only is made writable first (chmod -R follows no link), so it goes too.
    const gone = await exec(...sandbox.command(["sh", "-c", 'rm -rf -- "$1" 2>/dev/null || { chmod -R u+w -- "$1"; rm -rf -- "$1"; }', "sh", tree], gitEnv), { env: gitEnv }).catch((e) => ({ code: null, stderr: String(e?.message || e) }));
    if (gone.code !== 0) log(`the scratch clone ${tree} was not removed: ${said(gone)}`);
  }
}

/**
 * scratchRun's settings for hand-over `handover` on commit `sha` (#1369): when it carries the workflow file, `ran`
 * ({setup, install, tools, commands}) takes what handoverSettings takes from it, read against the file at `sha` in the
 * scratch clone (`inTree`), the install resolved as the stage resolves its own (installChoice in `follow.installTree`),
 * the commands as resolveInputs makes them (validationRun, with the stage's budget and regeneration commands).
 * Returns handoverSettings's answer; NONE_TAKEN when the file is not carried or is removed.
 */
async function followHandover(inTree, sha, handover, follow, tree, ran) {
  if (!carriesWorkflow(handover)) return NONE_TAKEN;
  const pre = await inTree(["cat-file", "blob", `${sha}:${WORKFLOW_FILE}`]);
  const s = handoverSettings(follow, pre.code === 0 ? pre.stdout : "", String(handover.kept[WORKFLOW_FILE].bytes));
  if (s.setup !== null) ran.setup = s.setup || null;
  if (s.install !== null) {
    const c = installChoice(follow.installTree || tree, s.install);
    ran.install = c.command;
    ran.tools = c.installs;
  }
  if (s.validation !== null) ran.commands = validationRun(s.validation, follow.budgetCommand, follow.regenerate);
  if (s.taken.length) log(`hand-over validation: the hand-over's ${WORKFLOW_FILE} changes ${s.taken.join(", ")}; its run takes them from it`);
  if (s.unrun.length) log(`hand-over validation: the hand-over's ${WORKFLOW_FILE} changes ${s.unrun.join(", ")}, which runs as the runner: not run with it applied`);
  return s;
}

/** handoverSettings's answer when nothing is taken. */
const NONE_TAKEN = Object.freeze({ setup: null, install: null, validation: null, taken: [], unrun: [] });

const HEX = new Set("0123456789abcdef");

/**
 * The scratch clone (its git directory `into`) set up for commit `head`'s Git LFS files: git-lfs's filter in its own
 * config (`git lfs install --local --skip-repo`: no hook; `git lfs checkout` needs it, and the commands' git then reads
 * the files as a clone with Git LFS installed does), and the objects those files need copied from the checkout's store
 * (`gitDir`'s `lfs/objects`) into the scratch clone's own, in the commands' sandbox (`run`), or, with `media`, into the
 * stage's copy (openScratchMedia `ensure`), which the clone's store then links to: each a regular file there,
 * never a link, copied (never linked: git-lfs itself would hard-link an alternate's object, and a write to the scratch
 * tree's copy would then change the checkout's), and kept only when its SHA-256 is its name. The store is only read.
 * Only the files the `.lfsconfig` of `sha` (the checkout's commit, without the hand-over) fetches (lfs.mjs includedOids)
 * need theirs: another whose object the store lacks stays a pointer, as in the checkout. {files: how many, pointers: how
 * many stay pointers}, or {problem} naming the fetched files whose object the store lacks (or holds damaged: `lacking`,
 * their paths), or what git-lfs said.
 */
async function scratchMedia(inTree, run, { sha, head, gitDir, into, media = null }) {
  const said = (r) => `${r.stderr || ""}\n${r.stdout || ""}`.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 160) || `exited ${r.code}`;
  // git-lfs reads a repository's alternates, not those of its alternates (as outbox.mjs sharedGit says): the ones the
  // checkout itself borrows are named in the scratch clone's too.
  const borrow = await run(["sh", "-c", 'a="$1/objects/info/alternates"; if [ -f "$a" ] && [ ! -L "$a" ]; then cat -- "$a" >> "$2/objects/info/alternates"; fi', "sh", gitDir, into]);
  if (borrow.code !== 0) return { problem: `the scratch clone could not borrow the checkout's own alternates (${said(borrow)})` };
  const filter = await inTree(["lfs", "install", "--local", "--skip-repo"]);
  if (filter.code !== 0) return { problem: `Git LFS could not be set up in the scratch clone (git lfs: ${said(filter)})` };
  const listed = await inTree(["lfs", "ls-files", "--long", head]);
  if (listed.code !== 0) return { problem: `the Git LFS files of ${head.slice(0, 7)} could not be listed (git lfs: ${said(listed)})` };
  // `<oid> <*|-> <path>`, one per file.
  const files = listed.stdout.split("\n").filter(Boolean).map((l) => ({ oid: l.slice(0, 64), path: l.slice(67) }));
  if (files.some((f) => f.oid.length !== 64 || [...f.oid].some((c) => !HEX.has(c)))) return { problem: `git lfs listed what is no object id for ${head.slice(0, 7)}` };
  const oids = [...new Set(files.map((f) => f.oid))];
  if (!oids.length) return { files: 0 };
  // Only what the checkout's own `.lfsconfig` (at `sha`, never a hand-over's: #1138) fetches must be here (lfs.mjs
  // includedOids, as the checkout got it: outbox.mjs pointersOf); a file it leaves out stays a pointer, as in the checkout,
  // unless the checkout's store holds it anyway (fetched on request). Every object present is taken, so git-lfs never
  // reaches the checkout's store itself.
  const included = await includedOids((args) => inTree(args), head, sha);
  const needed = (lacking) => files.filter((f) => lacking.has(f.oid) && (!included || included.has(f.oid)));
  if (media) {
    // The stage's one verified copy (openScratchMedia), read-only to the sandbox: each object in the scratch clone's
    // store is a link to it, the store itself the clone's own (a command's `git add` writes a new object there).
    const lacking = new Set(await media.ensure(join(gitDir, "lfs", "objects"), oids));
    if (needed(lacking).length) return lackingOf(needed(lacking), head);
    const present = oids.filter((o) => !lacking.has(o));
    const link = 'while IFS= read -r r; do d="$1/lfs/objects/$r"; [ -d "${d%/*}" ] || mkdir -p -- "${d%/*}" || exit 1; ln -s -- "$2/$r" "$d" || exit 1; done';
    const linked = await run(["sh", "-c", link, "sh", into, media.objects], { input: present.map((o) => `${o.slice(0, 2)}/${o.slice(2, 4)}/${o}\n`).join("") });
    if (linked.code !== 0) return { problem: `the scratch clone could not take the stage's copy of the Git LFS objects (${said(linked)})` };
    return { files: files.length, pointers: files.filter((f) => lacking.has(f.oid)).length };
  }
  const copy = 'while IFS= read -r r; do o=${r##*/}; s="$1/$r"; d="$2/$r"; if [ -f "$s" ] && [ ! -L "$s" ]; then mkdir -p "${d%/*}" && cp -- "$s" "$d.part" && h=$( (sha256sum || shasum -a 256) < "$d.part" 2>/dev/null) && [ "${h%% *}" = "$o" ] && mv -- "$d.part" "$d" && continue; rm -f -- "$d.part"; fi; printf "%s\\n" "$o"; done';
  const r = await run(["sh", "-c", copy, "sh", join(gitDir, "lfs", "objects"), join(into, "lfs", "objects")], { input: oids.map((o) => `${o.slice(0, 2)}/${o.slice(2, 4)}/${o}\n`).join("") });
  if (r.code !== 0) return { problem: `the Git LFS objects of ${head.slice(0, 7)} could not be copied from the checkout's store (${said(r)})` };
  const lacking = new Set(r.stdout.split("\n").filter(Boolean));
  if (needed(lacking).length) return lackingOf(needed(lacking), head);
  return { files: files.length, pointers: files.filter((f) => lacking.has(f.oid)).length };
}

/** scratchMedia's {lacking, problem} for the files (`missed`) whose object the checkout's store lacks. */
function lackingOf(missed, head) {
  const named = missed.map((f) => `${f.path} (${f.oid.slice(0, 12)})`);
  return { lacking: missed.map((f) => f.path), problem: `the checkout's Git LFS store lacks the media of ${named.length} file(s) of ${head.slice(0, 7)}: ${named.slice(0, 5).join(", ")}${named.length > 5 ? `, and ${named.length - 5} more` : ""}` };
}

/**
 * A stage's one verified copy of the Git LFS objects its scratch runs need (scratchRun `media`), in `dir`, a directory
 * of Pendulum's own that no sandbox may write but the commands' sandbox may read (local mode: under the stage's private
 * temp directory, which srt opens to no write). `ensure(store, oids)` copies each object not yet here from the
 * checkout's store (`store`, its `lfs/objects`), read on the host without following a link and kept, read-only, only
 * when its SHA-256 is its name; it returns the oids the store lacks (or holds damaged). Each object is copied and hashed
 * once per stage: every scratch tree after the first links its store to `objects`.
 */
export function openScratchMedia(dir) {
  const objects = join(dir, "objects");
  // Each oid's copy, kept or in flight: two scratch runs at once share one copy, and a failed one is tried again later.
  const copies = new Map();
  const copyOne = async (src, oid) => {
    const at = join(objects, oid.slice(0, 2), oid.slice(2, 4));
    const part = join(at, `${oid}.${randomBytes(6).toString("hex")}.part`);
    let from;
    try {
      from = await fsp.open(join(src, oid.slice(0, 2), oid.slice(2, 4), oid), FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    } catch {
      return false;
    }
    try {
      if (!(await from.stat()).isFile()) return false;
      await fsp.mkdir(at, { recursive: true, mode: 0o755 });
      const hash = createHash("sha256");
      const to = await fsp.open(part, "w", 0o644);
      try {
        const buf = Buffer.alloc(1 << 20);
        for (let n; (n = (await from.read(buf, 0, buf.length, null)).bytesRead) > 0; ) {
          hash.update(buf.subarray(0, n));
          await to.write(buf, 0, n);
        }
      } finally {
        await to.close();
      }
      if (hash.digest("hex") !== oid) {
        await fsp.rm(part, { force: true });
        return false;
      }
      await fsp.chmod(part, 0o444);
      await fsp.rename(part, join(at, oid));
      return true;
    } finally {
      await from.close();
    }
  };
  return {
    objects,
    async ensure(store, oids) {
      await fsp.mkdir(objects, { recursive: true, mode: 0o755 });
      const lacking = [];
      for (const oid of oids) {
        if (!copies.has(oid)) {
          const copy = copyOne(store, oid).catch(() => false);
          copies.set(oid, copy);
          copy.then((ok) => ok || copies.delete(oid));
        }
        if (!(await copies.get(oid))) lacking.push(oid);
      }
      return lacking;
    },
  };
}

/**
 * scratchRun's commit of a hand-over: `kept`'s files on commit `sha` in the scratch clone (`inTree`: git there), built in
 * its own index file (`index`) so the clone's work tree and index stay empty for the checkout of it. {commit}, or
 * {problem}: a file that is no regular one, a path that is no plain relative one, or what git refused.
 */
async function layHandover(inTree, sha, kept, index) {
  const files = Object.entries(kept);
  if (files.some(([, e]) => e && e.mode !== "100644" && e.mode !== "100755")) return { problem: "it holds a file that is no regular one" };
  if (files.some(([f]) => f.split("/").some((p) => !p || p === "." || p === ".."))) return { problem: "it names a path that is no plain relative one" };
  const said = (r) => `${r.stderr || ""}\n${r.stdout || ""}`.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 160) || `exited ${r.code}`;
  const ix = { vars: [`GIT_INDEX_FILE=${index}`] };
  const ct = await inTree(["log", "-1", "--format=%ct", sha]);
  if (ct.code !== 0 || !ct.stdout.trim()) return { problem: `git log: ${said(ct)}` };
  const read = await inTree(["read-tree", sha], ix);
  if (read.code !== 0) return { problem: `git read-tree: ${said(read)}` };
  const removes = files.filter(([, e]) => !e).map(([f]) => f);
  const removed = removes.length ? await inTree(["update-index", "--force-remove", "--", ...removes], ix) : { code: 0 };
  if (removed.code !== 0) return { problem: `git update-index: ${said(removed)}` };
  const want = new Map();
  for (const [f, e] of files.filter(([, e]) => e)) {
    const blob = await inTree(["hash-object", "-w", "--no-filters", "--stdin"], { input: e.bytes });
    if (blob.code !== 0) return { problem: `git hash-object: ${said(blob)}` };
    want.set(f, `${e.mode} ${blob.stdout.trim()}`);
  }
  const added = want.size ? await inTree(["update-index", "--add", "-z", "--index-info"], { ...ix, input: [...want].map(([f, e]) => `${e}\t${f}\0`).join("") }) : { code: 0 };
  if (added.code !== 0) return { problem: `git update-index: ${said(added)}` };
  // What the index holds now at each path, read back: a path git would not take (it skips one its path checks refuse,
  // such as one under .git) is named, so no hand-over is validated without a file of its own.
  const listed = await inTree(["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...files.map(([f]) => f)], ix);
  if (listed.code !== 0) return { problem: `git ls-files: ${said(listed)}` };
  const held = new Map(listed.stdout.split("\0").filter(Boolean).map((l) => [l.slice(l.indexOf("\t") + 1), l.slice(0, l.indexOf("\t")).split(" ").slice(0, 2).join(" ")]));
  const missed = files.map(([f]) => f).filter((f) => (want.has(f) ? held.get(f) !== want.get(f) : held.has(f)));
  if (missed.length) return { problem: `git would not lay ${missed.join(", ")}` };
  return laidCommit(inTree, ix, sha, ct.stdout.trim(), "The hand-over, applied to validate it");
}

/** The commit on `sha` of what index `ix` holds, with a fixed identity and `sha`'s own time (`ct`): {commit} or {problem}. */
async function laidCommit(inTree, ix, sha, ct, message) {
  const said = (r) => `${r.stderr || ""}\n${r.stdout || ""}`.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 160) || `exited ${r.code}`;
  const tree = await inTree(["write-tree"], ix);
  if (tree.code !== 0) return { problem: `git write-tree: ${said(tree)}` };
  const when = `@${ct} +0000`;
  const commit = await inTree(["commit-tree", tree.stdout.trim(), "-p", sha, "-m", message], { vars: [...SCRATCH_WHO, `GIT_AUTHOR_DATE=${when}`, `GIT_COMMITTER_DATE=${when}`] });
  if (commit.code !== 0) return { problem: `git commit-tree: ${said(commit)}` };
  return { commit: commit.stdout.trim() };
}

/**
 * scratchRun's commit of `files` as commit `from` has them, on commit `sha` (`lay`), built in its own index file as
 * layHandover's is: each file's entry in `from` (the clone shares the checkout's objects) goes into `sha`'s tree, a file
 * `from` lacks out of it. {commit}, or {problem}.
 */
async function layFrom(inTree, sha, { from, files }, index) {
  const said = (r) => `${r.stderr || ""}\n${r.stdout || ""}`.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 160) || `exited ${r.code}`;
  const ix = { vars: [`GIT_INDEX_FILE=${index}`] };
  const ct = await inTree(["log", "-1", "--format=%ct", sha]);
  if (ct.code !== 0 || !ct.stdout.trim()) return { problem: `git log: ${said(ct)}` };
  const has = await inTree(["--literal-pathspecs", "ls-tree", "-z", from, "--", ...files]);
  if (has.code !== 0) return { problem: `git ls-tree: ${said(has)}` };
  const steps = [
    [["read-tree", sha], {}],
    [["update-index", "--force-remove", "--", ...files], {}],
    [["update-index", "--add", "-z", "--index-info"], { input: has.stdout }],
  ];
  for (const [args, o] of steps) {
    const r = await inTree(args, { ...ix, ...o });
    if (r.code !== 0) return { problem: `git ${args[0]}: ${said(r)}` };
  }
  return laidCommit(inTree, ix, sha, ct.stdout.trim(), "The acceptance entries' tests alone");
}

/**
 * The checkout's working tree as a tree object (ignored files no part of it; with `tracked`, only the files git
 * tracks, as they are now), written through a scratch index in the sandbox Pendulum's git work runs in; "" when it
 * could not be. The index is copied with its own mtime (cp -p): git then
 * re-reads, rather than trusts the stat of, an entry written in the same second as the index, so a same-size rewrite on
 * a reused inode is never taken for no change (#1035). With `fresh`, the scratch index is HEAD's tree read anew
 * (read-tree HEAD), carrying no flag or stat data of the checkout's own index, which the agent may write: an entry
 * marked skip-worktree or assume-unchanged there is not re-read from disk, so its tree would be HEAD's whatever the file
 * holds. Entries read from a tree have no stat data, so git hashes every tracked file from disk (#1222).
 */
export async function worktreeTree(checkout, env = process.env, { tracked = false, fresh = false } = {}) {
  const gitEnv = scrubbedEnv(env);
  const fill = fresh ? 'GIT_INDEX_FILE="$i" git -C "$1" read-tree HEAD' : 'if [ -f "$d/index" ]; then cp -p "$d/index" "$i"; fi';
  const r = await exec(...backend(gitEnv).sandbox.git(["sh", "-c", `set -e; d="$(git -C "$1" rev-parse --absolute-git-dir)"; i="$d/pendulum-regenerate.index"; trap 'rm -f "$i"' EXIT; rm -f "$i"; ${fill}; GIT_INDEX_FILE="$i" git -C "$1" add "$2"; GIT_INDEX_FILE="$i" git -C "$1" write-tree`, "sh", checkout, tracked ? "-u" : "-A"], gitEnv), { env: gitEnv, maxBytes: 64 * 1024 * 1024 }).catch(() => ({ code: null, stdout: "" }));
  return r.code === 0 ? r.stdout.trim() : "";
}


/**
 * Where the regeneration check's two inputs came from, as its red says it (runRegeneration `from`, stageRegeneration):
 * `branch` and `sha`, the default branch's commit whose .gitattributes declare the generated paths and whose workflow
 * set the command, read together; with `stage` (and `why`, what that workflow lacks), the command is the stage's own
 * setting as the stage started instead. {long, short}: the sentence a red's output carries and the clause its one-line
 * reason carries; both empty with no `from`.
 */
export function regenerationSources(from) {
  if (!from?.sha) return { long: "", short: "" };
  const at = `${from.branch}@${String(from.sha).slice(0, 7)}`;
  const declared = `The declarations are \`pendulum-generated\` in .gitattributes on ${at}`;
  if (!from.stage) return { long: `${declared}; the command is PENDULUM_REGENERATE in the workflow on the same commit.`, short: `declared and set on ${at}` };
  return { long: `${declared}; the command is this stage's PENDULUM_REGENERATE as the stage started, since the workflow on ${at} ${from.why}.`, short: `declared on ${at}, command from this stage's start` };
}

/**
 * The regeneration check's one run (openRegeneration): the repository's `regenerate` command run from the checkout's
 * root, as a validation command is, then read exactly, on git's own trees. `paths`: the declared generated paths the
 * branch's change touches; each is removed from the working tree first, so the command must write it again (one that
 * writes nothing, or skips a file it thinks fresh, cannot pass). Green when the command exits 0, changes no path but
 * declared ones (`generated(paths)`: outbox.mjs box.generated, as the default branch declares them), and leaves every
 * declared path as HEAD has it: the committed generated files are then what the command writes on this tree. Anything
 * else is a red with runValidation's shape, its output naming the paths: one of `paths` the command did not write
 * (put back as HEAD has it, a Git LFS file as its pointer), a path outside the declared ones, a declared file not committed as written (the command's
 * output stays in the checkout for the fix pass). The checkout's tree before and after is a tree object written through
 * a scratch index (ignored files are no part of it); a green carries the one after (`tree`).
 * A red's failure also carries `regeneration` ({removed: `paths`, unwritten, outside, stale, from}: the facts it was
 * decided on, `from` as given, regenerationSources) and `reason`: one line naming them, which a Block quotes before the
 * command's own output (session.mjs redShape), so a command that fails without a file Pendulum removed is told by the
 * files and where the command and the declarations came from, not by the tool's error alone.
 */
export async function runRegeneration(checkout, command, { generated, paths = [], from = null, ...opts } = {}) {
  const env = opts.env || process.env;
  const gitEnv = scrubbedEnv(env);
  const inBox = (inner, input) => exec(...backend(gitEnv).sandbox.git(inner, gitEnv), { env: gitEnv, input, maxBytes: 64 * 1024 * 1024 }).catch((e) => ({ code: null, stdout: "", stderr: String(e?.message || e) }));
  const git = (args) => inBox(["git", "-C", checkout, ...args]);
  const snapshot = () => worktreeTree(checkout, env);
  const read = async (...calls) => {
    const r = await inBox([process.execPath, "-e", CHECKOUT_IO + READS, checkout], JSON.stringify(calls));
    if (r.code === 0 && !r.truncated) return JSON.parse(r.stdout);
    commandFailed("git could not read the regeneration inputs", r);
    return [];
  };
  const diff = (a, b, ...extra) => ["diff", "--name-only", "--no-renames", "-z", ...extra, a, b];
  const names = (text) => text?.split("\0").filter(Boolean);
  const headNow = async () => (await git(["rev-parse", "HEAD"])).stdout.trim();
  const sources = regenerationSources(from);
  // The declared paths HEAD has, which the removal below takes out of the working tree: what a red says was removed.
  let removed = [];
  const red = async (r, why, facts = {}) => {
    const regeneration = { removed, unwritten: [], outside: [], stale: [], ...facts, from };
    const output = `${why ? `${why}${sources.long ? `\n${sources.long}` : ""}\n` : ""}${r?.output ?? ""}`.trim().slice(-20_000);
    const failed = { command, ok: false, code: r ? r.code : 1, timedOut: !!r?.timedOut, hungMs: r?.hungMs, output, full: output, regeneration, reason: facts.reason || "" };
    return { green: false, results: [failed], failed, failures: [failed], head: await headNow() };
  };
  const listing = ["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...paths];
  const [head, atHead] = await read(["rev-parse", "HEAD"], ...(paths.length ? [listing] : []));
  if (!head) return red(null, "regeneration: Pendulum could not read HEAD and its generated files");
  const start = head.trim();
  const nul = (list) => list.map((p) => `${p}\0`).join("");
  const present = new Set(names(atHead));
  if (paths.length && (await inBox(["sh", "-c", 'cd "$1" && xargs -0 rm -f --', "sh", checkout], nul(paths))).code !== 0) return red(null, "regeneration: Pendulum could not remove the generated files before the command");
  removed = paths.filter((p) => present.has(p));
  const before = await snapshot();
  if (!before) return red(null, "regeneration: Pendulum could not read the checkout's tree before the command");
  // A validation command's environment (runValidation): the HEAD under test, and a throwaway database where one is set up.
  const r = await timedSh(checkout, command, { ...opts, checkKind: "regeneration", extraEnv: { ...(opts.extraEnv || {}), ...(start ? { GITHUB_SHA: start } : {}), PENDULUM_DB_WRAP: "1" } });
  const after = await snapshot();
  // A path of `paths` the command left unwritten goes back as HEAD has it, whatever the command's end.
  const unwritten = after ? names((await read(diff("HEAD", after, "--diff-filter=D")))[0]) : null;
  const missing = (unwritten || []).filter((p) => paths.includes(p));
  // No Git LFS smudge (lfs.mjs noSmudge): a media file comes back as its pointer, as Pendulum's other moves leave it.
  const restored = missing.length ? await inBox(noSmudge(["sh", "-c", 'cd "$1" && xargs -0 git checkout -q HEAD --', "sh", checkout]), nul(missing)) : { code: 0 };
  const putBack = restored.code === 0 ? "put back as HEAD has them" : "Pendulum could not put them back as HEAD has them (`git checkout HEAD -- <path>` does)";
  if (!r.ok && r.started === false) {
    noteFault("sandbox-start");
    return { green: false, results: [{ command, ...r, full: "" }], failed: null, failures: [], head: start, sandboxStart: [command] };
  }
  if (!r.ok) {
    const end = commandEnd(r);
    // The files it was to write and did not: the ones whose absence may be what it failed on.
    const told = removed.length ? ` Before it ran, Pendulum removed the ${removed.length} declared generated file(s) the branch's change touches, for it to write again: ${removed.join(", ")}${missing.length ? `; it did not write ${missing.length === removed.length ? "any of them" : missing.join(", ")} (${putBack}), and a command that reads one of those fails without it` : ""}.` : "";
    const where = sources.short || "declared on the default branch";
    const reason = !removed.length ? "" : missing.length ? `regeneration ${end} without writing ${missing.length} of the ${removed.length} declared generated file(s) Pendulum removed for it (${where}): ${missing.join(", ")}` : `regeneration ${end} with ${removed.length} declared generated file(s) removed for it to write (${where}): ${removed.join(", ")}`;
    return red(r, `regeneration: the command ${end}, so the generated files are not regenerated.${told}`, { unwritten: missing, reason });
  }
  const [wrote, uncommitted] = after ? (await read(diff(before, after), diff("HEAD", after))).map(names) : [];
  if (!wrote || !uncommitted || !unwritten) return red({ ...r, code: 1 }, "regeneration: Pendulum could not read the checkout's tree after the command");
  const declared = await generated([...wrote, ...uncommitted]);
  const outside = wrote.filter((p) => !declared.has(p));
  const stale = uncommitted.filter((p) => declared.has(p) && !missing.includes(p));
  const why = [
    missing.length ? `regeneration: the command did not write ${missing.length} generated file(s) the branch's change touches: ${missing.join(", ")}. Pendulum removes each before the command, which must write it again${restored.code === 0 ? "" : `; ${putBack}`}` : "",
    outside.length ? `regeneration: the command changed ${outside.length} path(s) outside the declared \`pendulum-generated\` paths: ${outside.join(", ")}. It may write only paths the default branch's .gitattributes declares; those changes are still in the checkout, uncommitted` : "",
    stale.length ? `regeneration: ${stale.length} generated file(s) are not committed as the command writes them on this tree: ${stale.join(", ")}. The command's output is in the checkout: commit those files as it left them` : "",
  ].filter(Boolean);
  const reason = missing.length ? `regeneration did not write ${missing.length} declared generated file(s) removed for it to write (${sources.short || "declared on the default branch"}): ${missing.join(", ")}` : "";
  if (why.length) return red({ ...r, code: 1 }, why.join("\n"), { unwritten: missing, outside, stale, reason });
  return { green: true, results: [{ command, ...r, full: "" }], failed: null, failures: [], head: await headNow(), tree: after };
}

/** The generated paths a change touches or the rebase met, using only the base's declarations. */
export async function regenerationPaths(changed, conflicts, generated) {
  const candidates = [...new Set([...changed, ...conflicts])];
  const declared = await generated(candidates);
  return candidates.filter((path) => declared.has(path));
}

/**
 * The regeneration check of a stage (validationLoop's `regeneration`), for a repository with a `regenerate` command.
 * Whether it runs is read from git alone, in every stage: `check(checkout, opts)` runs the command (runRegeneration)
 * when the branch's change (`touched()`: outbox.mjs box.touched, the agent's HEAD against the default branch, read in
 * Pendulum's mirror) touches a path the default branch declares generated (`generated(paths)`), and that head is not
 * the one it last passed on; null otherwise. `record` (regenerated.mjs openRegenerated, local mode; null on a runner):
 * the machine's record of greens by tree (#1222). A head whose tree (`touched()`'s `tree`, read in Pendulum's mirror)
 * has a recorded green with this command and these paths runs nothing; a green is recorded when the checkout the
 * command left is that head's tree whole, read through a fresh index (worktreeTree `fresh`).
 * So a head a conflict pass, a fix pass or an answer pass made is checked before its validation, whatever stage it is
 * and however the stage before it ended. `also()`: paths counted with the change's (the declared paths a merge Pendulum
 * made this stage took the default branch's side of, which the head no longer changes). A change that cannot be read is a
 * red, never a pass. `after` (inputs.mjs regenerateAfter): how many of the validation commands run before it on a pass
 * that runs them, the ones the repository lists before its `regenerate` command (#1177); 0: it runs first.
 * `opts.onCommand(command)` (optional), as runValidation's: called as the command starts, what it returns with its result.
 * `source()` (optional, stageRegeneration): the command to run and where it and the declarations come from
 * ({command, from}, regenerationSources), read once the check is due; its command, when it gives one, runs instead of
 * `command`, the stage's own setting.
 */
export function openRegeneration({ command, generated, touched, also = () => [], after = 0, record = null, source = null }) {
  let passed = "";
  // The command the check last ran ("" before it runs one): what a red of it names.
  let ran = "";
  const check = async (checkout, opts = {}) => {
    const change = await touched();
    if (!change) {
      const failed = { command, ok: false, code: 1, timedOut: false, output: "regeneration: Pendulum could not read the branch's change against the default branch, so the generated files are not checked" };
      failed.full = failed.output;
      return { green: false, results: [failed], failed, failures: [failed], head: "" };
    }
    if (change.head === passed) return null;
    const paths = await regenerationPaths(change.paths, also(), generated);
    if (!paths.length) return null;
    const src = source ? await source() : null;
    const run = src?.command || command;
    if (run !== command) log(`regeneration: the workflow on ${src.from.branch}@${src.from.sha.slice(0, 7)}, whose .gitattributes declare the generated paths, sets PENDULUM_REGENERATE to \`${run}\`, not this stage's \`${command}\`; running its own`);
    else if (src?.from?.stage) log(`regeneration: the workflow on ${src.from.branch}@${src.from.sha.slice(0, 7)} ${src.from.why}; running this stage's own PENDULUM_REGENERATE`);
    const key = change.tree ? { tree: change.tree, command: run, paths } : null;
    if (key && record?.has(key)) {
      log(`regeneration: tree ${change.tree.slice(0, 7)} has a recorded green of \`${run}\`; not running it again`);
      passed = change.head;
      return null;
    }
    log(`regeneration: the branch's change touches ${paths.length} declared generated path(s); running \`${run}\``);
    const { onCommand, ...rest } = opts;
    const ended = await onCommand?.(run);
    ran = run;
    const r = await runRegeneration(checkout, run, { ...rest, generated, paths, from: src?.from ?? null });
    ended?.(r);
    if (r.green) passed = r.head;
    // Recorded only when the checkout is the head's tree as git reads it afresh (worktreeTree `fresh`), never as its own index says.
    if (record && r.green && key && r.head === change.head && r.tree === change.tree && (await worktreeTree(checkout, opts.env, { fresh: true })) === change.tree) record.keep(key);
    return r;
  };
  return { command, check, after, ran: () => ran };
}

/**
 * #1206: the regeneration check a stage opens on its `outbox` (worker.mjs, review.mjs): the change read against `at()`
 * (the default branch as fetched, unless the stage says), counting every declared generated path a merge Pendulum made
 * this stage took the default branch's side of (outbox.mjs draft, `generatedMet`), whichever update made it: a
 * send-back's, a work pass's, an answer pass's or a catch-up's.
 * The command and the declarations come from the one commit `at()` (outbox.mjs box.regenerateAt beside box.generated):
 * the stage's `command` is the workflow's as the stage started, while `at()` moves as the stage merges the default
 * branch, so a change to both that lands mid-stage would otherwise have the old command meet the new declarations
 * (clockgrove#1433: a file newly declared was removed, and the old command, which does not write it, failed without
 * it). The stage's own `command` runs when that commit's workflow sets none Pendulum can read there (outbox.mjs
 * box.regenerateAt, local.mjs workflowRegenerate), and always when `fromWorkflow` is false: the command came from a
 * flag or the Action's `with:` (inputs.mjs `regenerateFromWorkflow`, by its input tier), which the workflow's env block
 * does not set.
 */
export function stageRegeneration({ command, outbox, at = () => outbox.base, after = 0, record = null, fromWorkflow = true }) {
  const source = async () => {
    const rev = at();
    const from = { branch: outbox.defaultBranch, sha: rev };
    const own = (why) => ({ command, from: { ...from, stage: true, why } });
    if (!fromWorkflow) return own("is not where this stage's command came from (a flag or the Action's `regenerate` input set it)");
    const set = await outbox.regenerateAt(rev);
    return set.command ? { command: set.command, from } : own(set.why);
  };
  return openRegeneration({ command, generated: (paths) => outbox.generated(paths, at()), touched: () => outbox.touched(at()), also: () => outbox.generatedMet, after, record, source });
}

// Run by `node` in the checkout's sandbox (installDeps), as Pendulum's other commands on the agent's tree are.
// `check`: every direct dependency of each package.json (not below node_modules) that the install linked is whole: the
// link resolves, its package.json is there, each bin it declares exists and its node_modules/.bin entry still reaches a
// file (shimGone: a run of the package manager in another tree that linked this node_modules rewrites the shims to name
// that tree, and once it is gone `install` on an up-to-date lockfile leaves them so). A dependency not linked at all is skipped
// (hoisted or filtered), and so are a package whose node_modules git tracks files in (`tracked`: a fixture, or an
// install committed whole; no package manager's to make), local packages (resolved outside node_modules: a workspace's bins may be build
// output) and packages with install scripts (their files may come from the scripts Pendulum skips). Exit 3 with the
// missing paths as JSON on the last line, 0 when nothing is missing. A bin missing from a package with a `prepare` script,
// which builds it when the package comes from git, is listed apart (`prepared`), with the record of what the package
// manager installed (`lock`) for installGaps to tell where it came from. `clear`: each node_modules directory git tracks nothing in emptied,
// the package caches Pendulum keeps in the clone (pnpm's store, Bun's cache) kept, nothing followed through a link.
const INSTALL_CHECK = String.raw`
const fs = require("fs"), path = require("path");
const { execFileSync } = require("child_process");
const mode = process.argv[1], root = process.cwd();
const keep = [process.env.pnpm_config_store_dir, process.env.npm_config_store_dir, process.env.BUN_INSTALL_CACHE_DIR].filter(Boolean).map((p) => path.resolve(root, p));
const dirs = [], mods = [];
// What git tracks, submodules' too. A git that cannot say ends the script: nothing is cleared.
const files = fs.existsSync(path.join(root, ".git")) ? execFileSync("git", ["ls-files", "-z", "--recurse-submodules"], { encoding: "utf8", maxBuffer: Infinity }).split("\0").filter(Boolean) : null;
// A directory below the root with a .git of its own is another checkout (a linked worktree, a clone), not this one's, unless it is a submodule.
const other = (d) => files && fs.existsSync(path.join(d, ".git")) && !files.some((f) => path.join(root, f).startsWith(d + path.sep));
const walk = (d) => {
  let es;
  try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
  if (es.some((e) => e.name === "package.json" && e.isFile())) dirs.push(d);
  for (const e of es) {
    if (!e.isDirectory() || e.name === ".git") continue;
    if (e.name === "node_modules") { mods.push(path.join(d, e.name)); continue; }
    if (!other(path.join(d, e.name))) walk(path.join(d, e.name));
  }
};
walk(root);
// The node_modules directories git tracks files in.
const tracked = new Set();
for (const f of files || []) {
  const at = f.split("/"), i = at.indexOf("node_modules");
  if (i >= 0) tracked.add(path.join(root, ...at.slice(0, i + 1)));
}
if (mode === "clear") {
  for (const m of mods.filter((m) => !tracked.has(m))) for (const e of fs.readdirSync(m)) {
    const p = path.join(m, e);
    if (keep.some((k) => k === p || k.startsWith(p + path.sep))) continue;
    fs.rmSync(p, { recursive: true, force: true });
  }
  process.exit(0);
}
const missing = [], prepared = [];
// What the package manager recorded of the install that made d's node_modules, in d or the workspace root above it (Bun
// leaves its record beside node_modules, not in it).
const lockOf = (d) => {
  for (let at = d; ; at = path.dirname(at)) {
    for (const file of [".package-lock.json", ".pnpm/lock.yaml", ".yarn-state.yml", "bun.lock"]) {
      try { return { file, text: fs.readFileSync(path.join(at, file.startsWith(".") ? "node_modules" : "", file), "utf8"), dir: path.relative(at, d).split(path.sep).join("/") }; } catch {}
    }
    if (at === root) return null;
  }
};
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
// A bin's entry in node_modules/.bin whose target is gone: a link, or a shim file's cmd-shim-target (the field pnpm's
// shims carry), naming no file. Excused only where the file lies in one of this checkout's own node_modules folders
// (mods) outside this dependency's (own): another dependency's file, skipped here, that its install scripts or build
// would make. A missing file anywhere else (a tree the package manager once ran in, since removed, inside the checkout
// or out of it) is gone; an entry not there is not judged.
const within = (p, d) => p === d || p.startsWith(d + path.sep);
const shimGone = (f, own) => {
  const st = fs.lstatSync(f, { throwIfNoEntry: false });
  let target = null;
  if (st?.isSymbolicLink()) target = fs.readlinkSync(f);
  else if (st?.isFile() && st.size <= 65536) target = /^# cmd-shim-target=(.+)$/m.exec(fs.readFileSync(f, "utf8"))?.[1].trim() ?? null;
  if (!target) return false;
  const t = path.resolve(path.dirname(f), target);
  return !fs.existsSync(t) && !(mods.some((m) => within(t, m)) && !own.some((d) => within(t, d)));
};
const LOCAL = /^(workspace|link|file|portal):/;
for (const d of dirs.filter((d) => !tracked.has(path.join(d, "node_modules")))) {
  const pkg = read(path.join(d, "package.json")) || {};
  const optional = pkg.optionalDependencies || {};
  const deps = { ...(pkg.devDependencies || {}), ...(pkg.dependencies || {}) };
  for (const [name, spec] of Object.entries(deps)) {
    if (name in optional || LOCAL.test(String(spec))) continue;
    const at = path.join(d, "node_modules", name);
    if (!fs.lstatSync(at, { throwIfNoEntry: false })) continue;
    let real;
    try { real = fs.realpathSync(at); } catch { missing.push(path.relative(root, at)); continue; }
    if (!real.split(path.sep).includes("node_modules")) continue;
    const dep = read(path.join(at, "package.json"));
    if (!dep) { missing.push(path.relative(root, path.join(at, "package.json"))); continue; }
    const s = dep.scripts || {};
    if (s.preinstall || s.install || s.postinstall) continue;
    const bins = typeof dep.bin === "string" ? [[String(dep.name || name).split("/").pop(), dep.bin]] : Object.entries(dep.bin || {});
    for (const [bin, b] of bins) {
      if (typeof b !== "string") continue;
      if (!fs.existsSync(path.join(at, b))) {
        const file = path.relative(root, path.join(at, b));
        if (s.prepare) prepared.push({ file, name, lock: lockOf(d) });
        else missing.push(file);
        continue;
      }
      const shim = path.join(d, "node_modules", ".bin", bin);
      if (shimGone(shim, [at, real])) missing.push(path.relative(root, shim));
    }
  }
}
process.stdout.write("\n" + JSON.stringify({ missing, prepared }) + "\n");
process.exit(missing.length || prepared.length ? 3 : 0);
`;

/** The protocols npm records a git dependency's source under (npm-package-arg's git URLs). */
const GIT_PROTOCOLS = new Set(["git:", "git+ssh:", "git+https:", "git+http:", "git+file:", "git+rsync:", "git+ftp:"]);

/**
 * Whether the install's own record (INSTALL_CHECK's `lock`, with the importing package's `dir`) shows dependency `name` came as a published
 * tarball, which ships what its `prepare` built. From git, `prepare` builds it at install, which --ignore-scripts skips.
 * npm's node_modules/.package-lock.json and pnpm's node_modules/.pnpm/lock.yaml: an integrity hash, and no git source.
 * Yarn's node_modules/.yarn-state.yml (Yarn 2 and later, node-modules linker): the package at that place is an `npm:`
 * one. Bun's bun.lock: its entry names a registry (its second field, "" for the default one; a git entry has none). No
 * such record (Yarn 1's names no source's kind), or none it can read, shows nothing: false.
 */
export function published(name, lock) {
  try {
    if (lock.file === ".package-lock.json") {
      const e = JSON.parse(lock.text).packages[[lock.dir, "node_modules", name].filter(Boolean).join("/")];
      return !!e.integrity && !GIT_PROTOCOLS.has(new URL(e.resolved).protocol);
    }
    if (lock.file === ".yarn-state.yml") {
      const at = [lock.dir, "node_modules", name].filter(Boolean).join("/");
      const [locator] = Object.entries(parseYaml(lock.text)).find(([, e]) => e.locations?.includes(at));
      return new URL(locator.slice(locator.indexOf("@", 1) + 1)).protocol === "npm:";
    }
    if (lock.file === "bun.lock") {
      // JSON with trailing commas, which YAML reads. A workspace's own version is under the workspace's name.
      const { workspaces, packages } = parseYaml(lock.text);
      return typeof (packages[`${workspaces[lock.dir].name}/${name}`] ?? packages[name])[1] === "string";
    }
    const { importers, packages } = parseYaml(lock.text, { typed: true });
    const from = importers[lock.dir || "."];
    const version = (from.dependencies?.[name] ?? from.devDependencies[name]).version.split("(")[0];
    const { resolution: r } = packages[`${name}@${version}`] ?? packages[version];
    return !!r.integrity && r.type !== "git" && r.gitHosted !== true;
  } catch {
    return false;
  }
}

/**
 * INSTALL_CHECK's command for `mode` (`check` or `clear`), and the variable that carries it there. The command itself asks
 * whether there is a node_modules: on a runner the checkout is in the agent's home, which Pendulum's own user cannot read.
 */
export const installCheck = (mode) => ({ command: `[ ! -d node_modules ] || node -e "$PENDULUM_INSTALL_CHECK" ${mode}`, extraEnv: { PENDULUM_INSTALL_CHECK: INSTALL_CHECK } });

/** installDeps's install check: exit 3 means the install left paths missing, any other failure means no check ran, which the log says. */
async function installGaps(checkout, opts) {
  const { command, extraEnv } = installCheck("check");
  const r = await sh(checkout, command, { ...opts, extraEnv, echo: false });
  if (!r.ok && r.code !== 3) log(`install: the check of what it left did not run (${commandEnd(r)})`);
  if (r.code !== 3) return [];
  try {
    const { missing, prepared } = JSON.parse(r.output.trim().split("\n").filter((l) => l.startsWith("{")).at(-1));
    return [...missing, ...prepared.filter((p) => published(p.name, p.lock)).map((p) => p.file)].map(String);
  } catch {
    return [];
  }
}

/**
 * The stage's install as its validation commands are about to meet it, whole or repaired first. A run in the stage since
 * the install can break it: a worker's item worktree that linked the checkout's node_modules and ran the package manager
 * there leaves pnpm's shims naming that worktree, which is gone by validation (#1411 on clockgrove), and an install on
 * an up-to-date lockfile does not rewrite them. installGaps reads it; anything missing gets installDeps (its clean
 * reinstall), so no command runs on a broken install and its red is never the work's. On a continued stage's kept
 * checkout (`continued`) the install runs once first, nothing cleared: one that exits non-zero there may be the work's
 * unfinished dependency change (repairEnd), so the install is left as it is and the result says `proceed`. `command`:
 * the stage's install (null: none, nothing read). Returns {ok: true} (with `repaired` when it was), {ok: false, proceed:
 * true, reason}, or installDeps' {ok: false, reason}.
 */
export async function installIntact(checkout, command, { env = process.env, tools = [], timeoutMs, continued = false } = {}) {
  if (!command) return { ok: true };
  const missing = await installGaps(checkout, { env, timeoutMs });
  if (!missing.length) return { ok: true };
  log(`install: ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more` : ""} missing from the checkout's install before validation; reinstalling`);
  if (continued) {
    const first = await installDeps(checkout, command, { env, tools, timeoutMs, once: true });
    if (first.ok) return { ok: true, repaired: true };
    if (repairEnd(first, { continued }).proceed) return { ...first, proceed: true };
    if (first.absent?.length) return first;
  }
  const i = await installDeps(checkout, command, { env, tools, timeoutMs });
  if (i.ok) log(`install: repaired before validation by ${!i.repaired ? "the install" : i.repairs === 1 ? "a clean reinstall" : `${i.repairs} clean reinstalls`}`);
  return i.ok ? { ...i, repaired: true } : i;
}

/**
 * What a repair before validation that failed (installDeps' {ok: false, code, absent}) means for the pass, by
 * continue.mjs installEnd's rule: an install that hung or exited non-zero on a continued stage's checkout may be the work's
 * unfinished dependency change, so validation runs and its red goes to the fix pass, told so (`proceed`). Anything else
 * (not a continued stage, a program the install needs missing, a timeout, an install that exited 0 and still left files
 * missing) Blocks as setup (`block`). {} when it succeeded.
 */
export function repairEnd(result, { continued = false } = {}) {
  if (result.ok) return {};
  const exited = Number.isInteger(result.code) && result.code !== 0;
  return continued && (exited || result.hungMs) && !result.absent?.length ? { proceed: true } : { block: result.reason };
}

/** What to do about INSTALLS entries whose program is not on PATH: each named, with its lockfile, and the fix. */
export const absentTools = (entries) =>
  `${entries.map((t) => `${t.tool} is not on PATH (for ${t.lockfile})`).join("; ")}; the setup command must install ${entries.length > 1 ? "them" : "it"}, or set install: to the command this repository needs (install: none skips)`;

/**
 * A set-up step that needs the network (`run()`, an sh result: the repository's install or setup) that failed while
 * this machine's network was down (network.mjs stepCutOff: an outage this stage recorded while it ran, the general
 * check failing on a fresh connection, or one of the stage's own allowed hosts failing its lookup with a temporary
 * resolver code) waits for this machine's network (networkBack on the general check, the stage's own bounded wait, which
 * throws NetworkDown past it, so the stage ends on the outage) and runs once more, judged again. Nothing the step
 * printed and nothing its checkout configures is ever probed. A second failure while the network is down ends the stage
 * on the outage. The result carries `met` ({code}) when a run met an outage, and `up` when the failure that stands came
 * with the network up, `proxied` when the step's connections went through the local sandbox's proxy. In a process that
 * does not wait outages out (no stage) the step runs once, as it is. `signal` (an AbortSignal): the caller's own stop,
 * which ends the wait with the failure as it stands.
 */
export async function throughOutages(what, run, { deadlineAt = Infinity, env = process.env, signal = null } = {}) {
  // `env`: the stage's own (its route, GitHub's origin, its sandbox's hosts), never the step's scrubbed one.
  const general = githubOrigin(env);
  const hosts = stageHosts(env);
  // The ended outages a run already went again for: each is answered once, never a loop on the same one.
  const seen = new Set();
  let met = null;
  for (;;) {
    const startedMs = OUTAGE.now();
    const r = await run();
    if (r.ok || r.timedOut || signal?.aborted || !(waitingOutages() || stoppedWaiting())) return { ...r, met };
    const cut = await stepCutOff(hosts, { startedMs, seen, general });
    if (!cut) return { ...r, met, up: true, proxied: backend(env).name === "local" };
    // Stopped waiting (the stage is ending on an outage), or a second failure while the network is down: the step's
    // failure is that outage's, never a Block of its own.
    if (stoppedWaiting() || met) throw downFor(cut.origin) ?? new NetworkDown(cut);
    log(`${what}: failed while this machine's network was down (${cut.code}); ${cut.ongoing ? "waiting for the network, then running it once more" : "the network is back, running it once more"}`);
    // The machine's network, read the same way whichever host the outage was met on: the general check first.
    if (cut.ongoing) {
      await networkBack(general, cut.code, { deadlineAt, key: machineKey(general), check: () => machineDown(general, hosts), signal }).catch((e) => {
        if (!signal?.aborted) throw e;
      });
    }
    if (signal?.aborted) return { ...r, met };
    met = { code: cut.code };
    for (const key of pastKeys()) seen.add(key);
  }
}

/**
 * The hosts a set-up step's judgement may look up: the stage's own allowed hosts as its route resolved them (backend
 * `hosts`: the built-in list, the operator's setting, the Objective's approved host labels), exact names only (a
 * `*.` entry names no one host).
 */
const stageHosts = (env) => backend(env).hosts(env).filter((h) => isSandboxHost(h) && !h.startsWith("*."));

/**
 * How a set-up step's failure reads in its Block (a throughOutages result): whether a run met an outage first, and that
 * the network was up when the failure that stands came, with the sandbox's proxy named when the step ran behind it. It
 * names no host.
 */
export const stepText = ({ met = null, up = false, proxied = false } = {}) =>
  `${met ? `; its first run met an outage of this machine's network (${met.code}), and it ran again once the network was back` : ""}${up ? `; the network was up (this machine's reachability check answered right after)${proxied ? ", and the step ran in the sandbox, whose proxy carries its connections and allows only the sandbox's hosts" : ""}` : ""}`;

/**
 * The repository's setup in the work and review stages: on the runner, as the runner on a clean tree of the default
 * branch (it may need sudo), else in the checkout's sandbox, through the outage wait (throughOutages). {ok} or {ok:
 * false, reason}, the reason naming the command, its end and stepText's facts. As the runner, on every harness, what
 * listens on loopback before it is noted (claude-runner.mjs noteSetupStart, `listeners` its reader): only what the setup
 * starts is a service of its, which Claude Code's commands reach, and the install and validation in a cloud sandbox
 * (egress.mjs confine).
 */
export async function runSetup({ tree, command, env, asRunner = false, deadlineAt, head = "setup failed:", listeners }) {
  if (asRunner) noteSetupStart(listeners);
  const s = await throughOutages("setup", () => sh(tree, command, { env, asRunner, timeoutMs: remainingUntil(deadlineAt) }), { deadlineAt });
  return s.ok ? { ok: true } : { ok: false, reason: `${head} ${command} ${commandEnd(s)}${stepText(s)}` };
}

const remainingUntil = (deadlineAt) => (Number.isFinite(deadlineAt) ? Math.max(1000, deadlineAt - Date.now()) : undefined);

/** The shortest pause before an install's first clean reinstall after a failure with the network up; the longest is twice it. */
const REPAIR_PAUSE_MS = 20_000;

/**
 * How long a failed install that only fetches (INSTALLS `fetchOnly`) keeps being retried, from its first failure with
 * the network up, before the stage Blocks: a registry or the sandbox's proxy failing a fetch (a 502 to its tunnel) for
 * a minute or two passes (#1034). A repair starts while less than this has passed since that failure, so the stage
 * Blocks no sooner than this after it (later by the last pause and try).
 */
export const FETCH_RETRY_MS = 2 * 60_000;

/**
 * The repository's install in the checkout, checked: its exit code, then (for a Node install) whether it left a
 * linked dependency or a declared binary missing. A failed or incomplete install is repaired: the node_modules
 * directories emptied (Pendulum's package caches kept) and the install run again. When the failure came with the
 * network up (OUTAGE's `sleep` and `random`), each repair waits first, jittered, 20 to 40 s and doubling. An install
 * whose every entry only fetches (`tools`, INSTALLS `fetchOnly`: what fails there is a fetch) is repaired until
 * FETCH_RETRY_MS has passed since its first failure; any other gets one repair. Returns {ok} or {ok: false, reason},
 * with its last try's `output` (scratchRun: a hand-over's own install's red carries it), the reason naming the install
 * as infrastructure, never as a validation result, and how its last try ended: what follows an install that did not
 * finish is no verdict on the branch. A timed-out install is not retried (the stage's deadline is spent), nor is a repair whose pause would leave it less time than the pause. An install that fails while
 * this machine's network is down is no try: it runs again once the network is back (throughOutages), and a failure
 * that stands says the network was up. `tools`: the INSTALLS entries the command runs (installTools); a failed install
 * whose program for one of them is not on PATH where the install runs names it (`absent`, the programs) and is not
 * reinstalled: only setup can bring the program.
 */
export async function installDeps(checkout, command, { timeoutMs, env = process.env, now = Date.now, tools = [], probe = null, signal = null, group = false, once = false, background = false } = {}) {
  const started = now();
  const left = () => (timeoutMs ? Math.max(1000, timeoutMs - (now() - started)) : timeoutMs);
  const deadlineAt = timeoutMs ? OUTAGE.now() + timeoutMs : Infinity;
  const attempt = async () => {
    // `probe`: the sandbox probe's violations file (lib/probe.mjs), which every try of the install appends to.
    const r = await throughOutages("install", () => sh(checkout, command, { env, timeoutMs: left(), ...(probe ? { probe } : {}), ...(signal ? { signal } : {}), group, background }), { deadlineAt, signal });
    if (!r.ok) return { ...r, missing: [] };
    const missing = await installGaps(checkout, { env, timeoutMs: left() });
    return { ok: !missing.length, code: 0, timedOut: false, missing, output: r.output };
  };
  const first = await attempt();
  if (first.ok) return { ok: true, repaired: false };
  // Stopped by its caller (`signal`: a review stage that ended without needing it): no repair.
  if (signal?.aborted) return { ok: false, reason: "install stopped: the stage ended without needing it", missing: [] };
  const what = (a) => (a.missing.length ? `exited 0 but left ${a.missing.slice(0, 3).join(", ")}${a.missing.length > 3 ? ` and ${a.missing.length - 3} more` : ""} missing` : commandEnd(a));
  const infra = (detail) => `install failed (infrastructure, not a validation result; validation did not run): ${command} ${detail}`;
  const hung = (a) => (a.hungMs ? { hungMs: a.hungMs } : {});
  const failure = (a) => ({ ok: false, output: a.output, missing: a.missing, ...hung(first), ...hung(a) });
  if (first.timedOut) return { ...failure(first), reason: infra(what(first)) };
  const absent = [];
  for (const t of tools) if (!(await sh(checkout, `command -v ${t.tool} >/dev/null 2>&1`, { env, timeoutMs: left(), echo: false })).ok) absent.push(t);
  if (absent.length) return { ...failure(first), reason: infra(`${what(first)}: ${absentTools(absent)}${stepText(first)}`), missing: [], absent: absent.map((t) => t.tool) };
  // `once`: no clean reinstall, so what the failed try left stays (installIntact on a continued stage's kept checkout).
  if (once) return { ...failure(first), reason: infra(`${what(first)}${stepText(first)}`), code: first.code ?? null };
  const since = OUTAGE.now();
  const windowMs = first.up && tools.length && tools.every((t) => t.fetchOnly) ? FETCH_RETRY_MS : 0;
  let last = first;
  const clear = installCheck("clear");
  let cleared = { ok: true };
  let repairs = 0;
  // The pauses keep Objectives that started together from retrying in lockstep (a registry fetch each made at once).
  // Nothing the install printed is read.
  while (repairs === 0 || (OUTAGE.now() - since < windowMs && last.up && !last.timedOut)) {
    if (first.up) {
      const pauseMs = Math.round(REPAIR_PAUSE_MS * 2 ** repairs * (1 + OUTAGE.random()));
      if (deadlineAt - OUTAGE.now() < 2 * pauseMs) {
        if (repairs) break;
      } else {
        log(`install: ${what(last)} with the network up; pausing ${Math.round(pauseMs / 1000)} s before clean reinstall ${repairs + 1}`);
        await OUTAGE.sleep(pauseMs, signal ?? undefined);
      }
    }
    if (signal?.aborted) return { ok: false, reason: "install stopped: the stage ended without needing it", missing: [] };
    cleared = await sh(checkout, clear.command, { env, extraEnv: clear.extraEnv, timeoutMs: left(), echo: false });
    last = await attempt();
    repairs += 1;
    if (last.ok) return { ok: true, repaired: true, first: what(first), repairs, ...hung(first) };
    if (signal?.aborted) return { ok: false, reason: "install stopped: the stage ended without needing it", missing: [] };
  }
  const again = repairs === 1 ? "a clean reinstall" : `${repairs} clean reinstalls over ${minutesText(OUTAGE.now() - since)}`;
  return { ...failure(last), reason: infra(`${what(first)}, and again after ${again}${cleared.ok ? "" : " (node_modules could not be cleared)"}: ${what(last)}${stepText({ ...last, met: last.met ?? first.met })}`), repairs, code: last.timedOut ? null : (last.code ?? null) };
}

/** End an install step. Its first failure belongs on the card even when the repair worked. */
export function endInstall(step, command, result, progress) {
  step.end = Date.now();
  if (result.hungMs) progress.note(`Install \`${command}\` ${commandEnd(result)}${result.ok ? ", then passed on retry" : ""}`, { step: "note", aside: true });
  if (result.repaired) log(`install: ${result.first} the first time; repaired by ${result.repairs === 1 ? "a clean reinstall" : `${result.repairs} clean reinstalls`}`);
}

/**
 * The installs `auto` knows, a closed list (security policy: no file in the repository picks its own command), each
 * from the versions its lockfile pins, over the network (pnpm tries its store offline first). npm, pnpm and yarn run no
 * install scripts (--ignore-scripts); poetry and uv run a source package's build. `tool`: the program each runs, which
 * must be on PATH where the install runs (setup installs it otherwise). Lockfiles of one ecosystem are
 * alternatives for the same manifest, so one install per ecosystem: for Node.js the one package.json's
 * `packageManager` names when its lockfile is there, else the first present in this order. `fetchOnly`: it runs no
 * code of the repository's or its packages', so local mode's seed store may take what it fetched (seed.mjs seedable).
 * `relock` (#1498): the manager's lockfile-only mode, which writes the lockfile from the manifests and the lockfile there
 * without installing; a conflict in the lockfile is regenerated with it (outbox.mjs box.draft). None for a manager
 * whose lockfile-only mode depends on its major version (Yarn's, Poetry's) or that also rewrites a manifest (Go's).
 */
export const INSTALLS = Object.freeze([
  { ecosystem: "node", manager: "pnpm", tool: "pnpm", lockfile: "pnpm-lock.yaml", command: "pnpm install --frozen-lockfile --offline --ignore-scripts || pnpm install --frozen-lockfile --ignore-scripts", fetchOnly: true, relock: "pnpm install --lockfile-only --ignore-scripts" },
  { ecosystem: "node", manager: "npm", tool: "npm", lockfile: "package-lock.json", command: "npm ci --ignore-scripts", fetchOnly: true, relock: "npm install --package-lock-only --ignore-scripts --no-audit --no-fund" },
  { ecosystem: "node", manager: "yarn", tool: "yarn", lockfile: "yarn.lock", command: "yarn install --frozen-lockfile --ignore-scripts", fetchOnly: true },
  { ecosystem: "rust", tool: "cargo", lockfile: "Cargo.lock", command: "cargo fetch --locked", fetchOnly: true, relock: "cargo update --workspace" },
  { ecosystem: "python", tool: "poetry", lockfile: "poetry.lock", command: "poetry install --no-root" },
  { ecosystem: "python", tool: "uv", lockfile: "uv.lock", command: "uv sync --frozen", relock: "uv lock" },
  { ecosystem: "go", tool: "go", lockfile: "go.sum", command: "go mod download", fetchOnly: true },
]);

/** The commands of the installs above that only fetch, each as its words (shell.mjs orChain). */
const FETCHES = new Set(INSTALLS.filter((i) => i.fetchOnly).flatMap((i) => orChain(i.command)).map((words) => JSON.stringify(words)));

/** Whether an install command the repository gives is one of those, word for word, or a `||` chain of them. */
const onlyFetches = (command) => !!orChain(command)?.every((words) => FETCHES.has(JSON.stringify(words)));

/** The manager a package.json's text `text` names in `packageManager` (`pnpm@9.1.0` gives pnpm), or "". */
export function managerNamed(text) {
  try {
    return /^(npm|pnpm|yarn)@/.exec(String(JSON.parse(text).packageManager || ""))?.[1] || "";
  } catch {
    return "";
  }
}

/**
 * The installs `auto` runs where the lockfiles `present` (INSTALLS entries) are in the root and package.json names
 * manager `named` (managerNamed): one for every ecosystem among them, in that table's order, so a repository with a
 * package-lock.json and a Cargo.lock gets both.
 */
export function chooseInstalls(present, named = "") {
  const picked = [];
  for (const i of present) {
    if (picked.some((p) => p.ecosystem === i.ecosystem)) continue;
    picked.push(present.find((x) => x.ecosystem === i.ecosystem && named && x.manager === named) ?? i);
  }
  return picked;
}

/** The installs `auto` runs in `checkout` (chooseInstalls on its files). */
export function autoInstalls(checkout) {
  let text = "";
  try {
    text = readFileSync(join(checkout, "package.json"), "utf8");
  } catch {}
  return chooseInstalls(INSTALLS.filter((i) => existsSync(join(checkout, i.lockfile))), managerNamed(text));
}

/** A digest of the lockfiles INSTALLS knows that are in the root of `checkout`: their names and contents. */
export function lockfilesDigest(checkout) {
  const digest = createHash("sha256");
  for (const name of new Set(INSTALLS.map((i) => i.lockfile))) {
    if (existsSync(join(checkout, name))) digest.update(`${name}\0`).update(createHash("sha256").update(readFileSync(join(checkout, name))).digest());
  }
  return digest.digest("hex");
}

/**
 * What the `install` setting resolves to in `checkout`, one `source` each: `off` for `install: none` (installation
 * turned off by choice), `given` for a command the setting names, `auto` for the lockfiles autoInstalls finds, and
 * `unrecognised` for `auto` with no lockfile it knows. `command`: what runs (autoInstalls' commands joined with `&&`
 * for `auto`), null for `off` and `unrecognised`; `installs`: the INSTALLS entries it runs (empty unless `auto`);
 * `fetchOnly`: every command it runs is one of the INSTALLS that only fetch, chosen by `auto` or given (onlyFetches).
 */
export function installChoice(checkout, setting = "auto") {
  if (setting === "none") return { source: "off", command: null, installs: [], fetchOnly: false };
  if (setting && setting !== "auto") return { source: "given", command: setting, installs: [], fetchOnly: onlyFetches(setting) };
  const installs = autoInstalls(checkout);
  return installs.length ? { source: "auto", command: installs.map((i) => i.command).join(" && "), installs, fetchOnly: installs.every((i) => !!i.fetchOnly) } : { source: "unrecognised", command: null, installs, fetchOnly: false };
}

/**
 * The install command (installChoice's `command`), or null when nothing is installed. It runs with the stage's scrubbed
 * env (sh), so no credential. `install: none` skips; a given command wins.
 */
export const installCommand = (checkout, setting = "auto") => installChoice(checkout, setting).command;

/** The INSTALLS entries installCommand's command runs for `setting` (autoInstalls for `auto`; none for a given command or `none`). */
export const installTools = (checkout, setting = "auto") => installChoice(checkout, setting).installs;
