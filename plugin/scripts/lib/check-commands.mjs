// Doctor follows only literal calls, keeping the multiplicity and working directory that a protection set discards.
import { readFile, readdir } from "node:fs/promises";
import { posix as path } from "node:path";
import { parse } from "../../vendor/unbash/dist/parser.js";
import { commandRefs, jsonObject, workspaceDeclarations, workspaceMember } from "./logic.mjs";
import { literalText, PM_RECURSIVE } from "./shell.mjs";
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
  const workspaces = memo(async (manager) => {
    const file = manager === "pnpm" ? "pnpm-workspace.yaml" : "package.json";
    const [workspace] = workspaceDeclarations("", { [file]: await read(file) });
    if (!workspace) return [];
    const dirs = new Set((await Promise.all(workspace.members.map(directories))).flat());
    const members = [...dirs].filter((d) => workspaceMember(workspace, path.join(d, "package.json")));
    return (await Promise.all(members.map(async (dir) => ({ dir, pkg: await manifest(dir) })))).filter((m) => m.pkg);
  });
  return { entries, read, manifest, scriptLines, workspaces, directories };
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

// A successful pass visits each && arm. Alternatives, assignments and computed words prove no duplicate.
function calls(text, cwd, extra) {
  const tree = parse(text);
  if (tree.errors?.length || tree.shebang) return [];
  const out = [];
  for (const { command, background } of tree.commands) {
    if (background || (command.type === "AndOr" && command.operators.some((op) => op !== "&&"))) return [];
    for (const c of command.type === "AndOr" ? command.commands : [command]) {
      if (c.type !== "Command" || !c.name || c.prefix.length || c.suffix.some((w) => w.type !== "Word")) return [];
      const words = [c.name, ...c.suffix].map(operand);
      if (words.includes(null) || words.some((w) => w.includes("${{"))) return [];
      if (words[0] === "cd") {
        cwd = words.length === 2 && words[1][0] !== "-" && relativeTo(cwd, literalText(c.args[0]));
        if (!cwd) return [];
      } else {
        if (["exit", "exec", "return", "source", ".", "eval", "pushd", "popd", "export", "unset"].includes(words[0])) return [];
        out.push({ cwd, words, text: text.slice(c.pos, c.end), line: text.slice(0, c.pos).split("\n").length });
      }
    }
  }
  if (extra.length) {
    if (out.length !== 1 || text.slice(tree.commands[0].end).trim()) return [];
    out[0].words.push(...extra);
    out[0].text += ` ${extra.join(" ")}`;
  }
  return out;
}

// commandRefs protects every possible ancestor and pre/post hook. Only the first manifest and the actual script
// are certain here. A filter is one exact package name or directory, never all packages.
function scriptCall({ words, text, cwd }) {
  const [manager, ...args] = words[0] === "corepack" ? words.slice(1) : words;
  if (!["npm", "pnpm"].includes(manager)) return null;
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
      if ((manager === "pnpm") !== ["-r", "--recursive"].includes(word)) return null;
      recursive = true;
    } else if ((manager === "pnpm" ? ["--filter", "-F"] : ["-w", "--workspace"]).includes(flag)) selectors.push(value ?? args[++i]);
    else if ((manager === "pnpm" ? ["--dir", "-C"] : ["--prefix"]).includes(flag)) {
      if (value === undefined) i++;
    } else if (!["--if-present", "--silent", "-s"].includes(word)) {
      if (word[0] === "-") return null;
      operands.push(word);
    }
  }
  if (["run", "run-script"].includes(operands[0])) operands.shift();
  else if (operands[0] === "exec") return null;
  else if (manager === "npm" && operands[0] !== "test") return null;
  const [name, ...forwarded] = operands;
  if (!name || (recursive && selectors.length)) return null;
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

export async function checkCommands(files, command, cwd = ".", seen = new Set(), extra = []) {
  try {
    const commands = calls(command, cwd, extra);
    return (await Promise.all(commands.map(async (call) => {
      const script = scriptCall(call);
      if (!script) return [call];
      const selected = await targets(files, script);
      const nested = await Promise.all(selected.map(async ({ dir, pkg }) => {
        const key = JSON.stringify([dir, script.name]);
        const body = pkg?.scripts?.[script.name];
        if (seen.has(key) || typeof body !== "string") return [];
        const next = await checkCommands(files, body, dir, new Set(seen).add(key), script.extra);
        return next.map((c) => ({ ...c, line: call.line, script: c.script ?? path.join(dir, "package.json"), entry: c.entry ?? script.name }));
      }));
      return nested.flat();
    }))).flat();
  } catch {
    return [];
  }
}
