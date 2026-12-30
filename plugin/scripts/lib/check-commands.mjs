// Doctor follows only literal calls, keeping the multiplicity and working directory that a protection set discards.
import { readFile, readdir } from "node:fs/promises";
import { posix as path } from "node:path";
import { parse } from "../../vendor/unbash/dist/parser.js";
import { commandRefs, jsonObject, workspaceDeclarations, workspaceMember } from "./logic.mjs";
import { literalText, PM_RECURSIVE, TEST_TOOLS } from "./shell.mjs";
import { parseYaml } from "./yaml.mjs";

function memo(read) {
  const answers = new Map();
  return (key) => {
    if (!answers.has(key)) answers.set(key, read(key));
    return answers.get(key);
  };
}

export function relativeTo(cwd, name) {
  if (typeof name !== "string" || !name || path.isAbsolute(name) || name.includes("\\") || name.includes("$") || name[0] === "~") return null;
  const file = path.join(cwd, name).replace(/\/$/, "");
  return file.split("/")[0] === ".." ? null : file;
}

// Share pending reads across all four checks. Descend only through real directories, including for config extends.
export function checkFiles(root) {
  const entries = memo(async (dir) => {
    if (dir !== "." && !(await entries(path.dirname(dir))).directories.includes(path.basename(dir))) return { files: [], directories: [] };
    const list = await readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
    return {
      files: list.filter((e) => e.isFile()).map((e) => e.name).sort(),
      directories: list.filter((e) => e.isDirectory() && ![".git", "node_modules", ".pendulum"].includes(e.name)).map((e) => e.name).sort(),
    };
  });
  const read = memo(async (file) => {
    if (!(await entries(path.dirname(file))).files.includes(path.basename(file))) return null;
    return readFile(path.join(root, file), "utf8").catch(() => null);
  });
  const manifest = memo(async (dir) => jsonObject(await read(path.join(dir, "package.json"))));
  const directories = memo((pattern) => pattern === "." ? ["."] : matchingDirs(entries, ".", path.normalize(pattern).split("/").filter(Boolean), new Set()));
  const scriptLines = memo(async (file) => {
    const text = await read(file);
    const locations = new WeakMap();
    const { scripts } = parseYaml(text, { locations });
    return new Map(locations.get(scripts)?.items.map(({ key }) => [key.value, text.slice(0, key.range[0]).split("\n").length]));
  });
  const scriptLocation = async ({ script, entry }) => {
    const line = script && await scriptLines(script).then((lines) => lines.get(entry)).catch(() => null);
    return line ? { file: script, line } : null;
  };
  const workspaces = memo(async (manager) => {
    const file = manager === "pnpm" ? "pnpm-workspace.yaml" : "package.json";
    const [workspace] = workspaceDeclarations("", { [file]: await read(file) });
    if (!workspace) return [];
    const dirs = new Set((await Promise.all(workspace.members.map(directories))).flat());
    const members = [...dirs].filter((d) => workspaceMember(workspace, path.join(d, "package.json")));
    return (await Promise.all(members.map(async (dir) => ({ dir, pkg: await manifest(dir) })))).filter((m) => m.pkg);
  });
  return { entries, read, manifest, scriptLocation, workspaces, directories };
}

async function matchingDirs(entries, dir, [part, ...rest], seen) {
  if (!part) return [dir];
  const state = JSON.stringify([dir, rest.length]);
  if (seen.has(state)) return [];
  seen.add(state);
  const names = (await entries(dir)).directories;
  const tasks = names.filter((name) => path.matchesGlob(name, part)).map((name) => matchingDirs(entries, path.join(dir, name), part === "**" ? [part, ...rest] : rest, seen));
  if (part === "**") tasks.push(matchingDirs(entries, dir, rest, seen));
  return (await Promise.all(tasks)).flat();
}

const operand = (w) => literalText(w) ?? (w.type === "Word" && w.parts?.every((p) => p.type === "Literal" || p.type === "Glob") ? w.value : null);

function checkKind([bin, ...args]) {
  if (bin === "npx" || (bin === "pnpm" && args[0] === "exec")) return checkKind(bin === "npx" ? args : args.slice(1));
  if (args.some((w) => ["--help", "-h", "--version", "--listTests", "--list", "--collect-only"].includes(w))) return null;
  if (bin === "eslint" && !args.some((w) => ["--fix", "--output-file", "-o"].includes(w.split("=")[0]))) return "lint";
  if (bin === "biome" && ["check", "ci", "lint"].includes(args[0]) && !args.some((w) => ["--write", "--fix", "--apply", "--apply-unsafe"].includes(w.split("=")[0]))) return "lint";
  if (bin === "tsc" && (!args.length || args.some((w, i) => w === "--noEmit" && args[i + 1] !== "false"))) return "type";
  if (["playwright", "go", "cargo", "bun", "deno", "dotnet"].includes(bin)) return args[0] === "test" ? "test" : null;
  if (bin === "node") return args[0] === "--test" ? "test" : null;
  if (bin === "vitest" && ["list", "init"].includes(args[0])) return null;
  return TEST_TOOLS.has(bin) ? "test" : null;
}

// A successful pass visits each && arm. Keep literal assignments on direct test calls for comparison.
function calls(text, cwd, extra) {
  const tree = parse(text);
  if (tree.errors?.length || tree.shebang || text.includes("${{")) return [];
  const out = [];
  for (const { command, background } of tree.commands) {
    if (background || (command.type === "AndOr" && command.operators.some((op) => op !== "&&"))) return [];
    for (const c of command.type === "AndOr" ? command.commands : [command]) {
      if (c.type !== "Command" || !c.name || c.suffix.some((w) => w.type !== "Word")) return [];
      const words = [c.name, ...c.suffix].map(operand);
      if (words.includes(null)) return [];
      if (c.prefix.length && (!TEST_TOOLS.has(words[0]) || c.prefix.some((a) => a.type !== "Assignment" || literalText(a.value) === null))) return [];
      if (words[0] === "cd") {
        cwd = words.length === 2 && words[1][0] !== "-" && relativeTo(cwd, literalText(c.args[0]));
        if (!cwd) return [];
        out.push({ cwd, words });
      } else {
        if (["exit", "exec", "return", "source", ".", "eval", "pushd", "popd", "export", "unset"].includes(words[0])) return [];
        out.push({ cwd, words, env: c.prefix.map((a) => a.text), text: text.slice(c.pos, c.end), line: text.slice(0, c.pos).split("\n").length });
      }
    }
  }
  if (extra.length) {
    const [target, other] = out.filter((c) => c.words[0] !== "cd");
    if (!target || other || text.slice(tree.commands[0].end).trim()) return [];
    target.words.push(...extra);
    target.text += ` ${extra.join(" ")}`;
  }
  return out;
}

// commandRefs protects every possible ancestor and pre/post hook. Only the first manifest and the actual script
// are certain here. A filter is one exact package name or directory, never all packages.
function scriptCall({ words, text, cwd }) {
  const [manager, ...args] = words[0] === "corepack" ? words.slice(1) : words;
  if (!["npm", "pnpm", "yarn", "bun"].includes(manager)) return null;
  const workspaceFlags = { npm: ["-w", "--workspace"], pnpm: ["--filter", "-F"] };
  const dirFlags = { npm: ["--prefix"], pnpm: ["--dir", "-C"], yarn: ["--cwd"], bun: ["--cwd"] };
  const operands = [], selectors = [];
  let extra = [];
  let recursive = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === "--") {
      extra = args.slice(i + 1);
      break;
    }
    const [flag, value] = word.split("=");
    if (PM_RECURSIVE.has(word)) {
      if (!workspaceFlags[manager] || (manager === "pnpm") !== ["-r", "--recursive"].includes(word)) return null;
      recursive = true;
    } else if (workspaceFlags[manager]?.includes(flag)) selectors.push(value ?? args[++i]);
    else if (dirFlags[manager].includes(flag)) {
      if (value === undefined) i++;
    } else if (!["--if-present", "--silent", "-s"].includes(word)) {
      if (word[0] === "-") return null;
      operands.push(word);
    }
  }
  if (operands[0] === "run" || (workspaceFlags[manager] && operands[0] === "run-script")) operands.shift();
  else if (operands[0] === "exec" || manager === "bun") return null; // bun test is the built-in runner.
  else if (manager === "npm" && operands[0] !== "test") return null;
  const [name, ...forwarded] = operands;
  if (!name || (recursive && selectors.length)) return null;
  if (manager === "yarn" && args.length === 1 && name === "check") text = "yarn run check";
  const refs = commandRefs(text, { cwd: cwd === "." ? "" : cwd });
  const [ref] = refs.scripts;
  if (!ref || ref.lifecycle || ref.name !== name || refs.unresolved.length) return null;
  return { manager, name, pkg: ref.pkg, selectors, recursive, extra: [...forwarded, ...extra] };
}

async function targets(files, { manager, pkg, selectors, recursive }) {
  if (pkg !== "*") {
    const dir = path.dirname(pkg);
    return [{ dir, pkg: await files.manifest(dir) }];
  }
  const members = await files.workspaces(manager);
  if (recursive) return members;
  return members.filter((m) => selectors.some((s) => s && (s === m.pkg.name || ((manager === "npm" || s[0] === ".") && relativeTo(".", s) === m.dir))));
}

// A script calling the next twice exhausted 4 GiB at depth 22. Walk one branch at a time
// and discard the entire expansion if the calls across all branches exceed the budget.
export async function checkCommands(files, command, cwd = ".") {
  const out = [], seen = new Set();
  let remaining = 1000;
  // A build, install or unreadable script can change the inputs of every later test in this command.
  let checksOnly = true;
  async function visit(text, dir, extra, parent, alone) {
    const commands = calls(text, dir, extra);
    if (!commands.length) checksOnly = false;
    for (const call of commands) {
      if (call.words[0] === "cd") {
        checksOnly = false;
        continue;
      }
      if (--remaining < 0) throw new Error("too many calls");
      const single = alone && commands.length === 1;
      let script = scriptCall(call);
      if (call.words[1] === "turbo" && ["pnpm", "yarn"].includes(call.words[0])) {
        if (!Object.hasOwn((await files.manifest(call.cwd))?.scripts ?? {}, "turbo")) script = null;
        else if (!script) {
          checksOnly = false;
          continue;
        }
      }
      if (!script) {
        const kind = checkKind(call.words);
        out.push({ ...call, ...parent, single, kind, checksOnly });
        if (!kind) checksOnly = false;
        continue;
      }
      const selected = await targets(files, script);
      if (!selected.length) checksOnly = false;
      for (const { dir, pkg } of selected) {
        const key = JSON.stringify([dir, script.name]);
        const body = pkg?.scripts?.[script.name];
        if (seen.has(key) || typeof body !== "string") {
          checksOnly = false;
          continue;
        }
        seen.add(key);
        const source = { line: parent?.line ?? call.line, script: path.join(dir, "package.json"), entry: script.name };
        const pre = pkg.scripts[`pre${script.name}`], post = pkg.scripts[`post${script.name}`];
        if (pre) checksOnly = false;
        await visit(body, dir, script.extra, source, single && selected.length === 1 && !pre && !post);
        if (post) checksOnly = false;
        seen.delete(key);
      }
    }
  }
  try {
    await visit(command, cwd, [], null, true);
    return out;
  } catch {
    return [];
  }
}
