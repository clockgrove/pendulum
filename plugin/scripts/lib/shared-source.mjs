// Read only the parts of a project that can establish shared inputs. Nothing from the checkout is loaded as code.
import { posix as path } from "node:path";
import { checkCommands, relativeTo } from "./check-commands.mjs";
import { jsonObject } from "./logic.mjs";
import { parseYaml } from "./yaml.mjs";

const inside = (dir, file) => dir === "." || file === dir || file.startsWith(dir + "/");
const at = ({ file, line }) => `${file}:${line}`;
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const relative = (name) => typeof name === "string" && [".", ".."].includes(name.split("/")[0]);
const wildcard = (s) => s.includes("*") || s.includes("?");
const sourceFile = (file) => [".ts", ".tsx", ".cts", ".mts"].includes(path.extname(file)) && path.extname(path.parse(file).name) !== ".d";

// YAML supplies duplicate-key checks and locations, but accepts more than JSON and treats // as data.
// Blank comments and trailing commas outside quoted strings, keeping every line and offset.
function document(file, raw) {
  if (raw == null) throw new Error("missing config");
  const text = raw.replace(/^\uFEFF/, " ").replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[^]*?\*\//g,
    (token) => token[0] === "/" ? token.replace(/[^\r\n]/g, " ") : token)
    .replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token) => token === "," ? " " : token);
  if (!jsonObject(text)) throw new Error("invalid config");
  const locations = new WeakMap();
  const config = parseYaml(text, { locations, aliases: false, typed: true });
  const location = (owner, key) => {
    const field = locations.get(owner).items.find((p) => p.key.value === key);
    return { file, line: text.slice(0, field.key.range[0]).split("\n").length };
  };
  return { config, location };
}

function target(dir, name) {
  const file = relativeTo(dir, name);
  if (!file || wildcard(file) || file.includes(":")) throw new Error("expected a relative file");
  return file;
}

const exists = async (files, file) => (await files.entries(path.dirname(file))).files.includes(path.basename(file));

// Each inherited field keeps the directory and line of its declaration. Later bases replace earlier fields.
// References belong only to the leaf. A missing or unsupported base invalidates this project alone.
async function project(files, file, seen = new Map()) {
  if (seen.has(file)) {
    if (!seen.get(file)) throw new Error("circular extends");
    return seen.get(file);
  }
  seen.set(file, null);
  const { config, location } = document(file, await files.read(file));
  const dir = path.dirname(file);
  const bases = config.extends === undefined ? [] : [config.extends].flat();
  const result = {};
  for (const name of bases) {
    if (!relative(name)) throw new Error("non-relative extends");
    const base = target(dir, name);
    const full = path.extname(base) === ".json" || await exists(files, base) ? base : base + ".json";
    Object.assign(result, await project(files, full, seen));
  }
  const options = config.compilerOptions === undefined ? {} : config.compilerOptions;
  if (!object(options)) throw new Error("invalid compiler options");
  for (const key of ["composite", "noEmit", "noCheck", "incremental", "noResolve"]) {
    if (!Object.hasOwn(options, key)) continue;
    if (typeof options[key] !== "boolean") throw new Error("invalid compiler switch");
    result[key] = options[key];
  }
  for (const [owner, keys] of [[config, ["files", "include", "exclude"]], [options, ["paths", "outDir", "baseUrl", "tsBuildInfoFile"]]]) {
    for (const key of keys) if (Object.hasOwn(owner, key)) result[key] = { value: owner[key], dir, location: location(owner, key) };
  }
  if (config.references !== undefined && !Array.isArray(config.references)) throw new Error("invalid references");
  result.dir = dir;
  result.references = config.references;
  seen.set(file, result);
  return result;
}

function compilerCall({ words, cwd, script }) {
  const [tool, ...args] = words.slice(words[0] === "npx" ? 1 : words[0] === "pnpm" && words[1] === "exec" ? 2 : 0);
  if (!script || tool !== "tsc") return null;
  let name = "tsconfig.json";
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "-p" || flag === "--project") name = args[++i];
    else if (["--noEmit", "--pretty", "--incremental", "--skipLibCheck"].includes(flag)) {
      if (["true", "false"].includes(args[i + 1])) i++;
    } else return null;
  }
  const file = relativeTo(cwd, name);
  return file && !wildcard(file) ? { dir: path.dirname(script), file } : null;
}

async function inputs(files, field, name, literal) {
  const pattern = relativeTo(field.dir, name);
  if (!pattern || [...name].some((c) => "[]{}()!:".includes(c))) throw new Error("unsupported include");
  if (!wildcard(pattern)) {
    if (await exists(files, pattern)) return [pattern];
    if (literal || path.extname(pattern) || !(await files.entries(path.dirname(pattern))).directories.includes(path.basename(pattern))) throw new Error("missing file");
    return inputs(files, field, path.join(name, "**/*"), false);
  }
  const parts = name.split("/");
  if (literal || parts.slice(parts.findIndex(wildcard)).includes("..") || parts.at(-1) === "**" ||
      parts.some((p) => p.includes("**") && p !== "**")) throw new Error("unsupported wildcard");
  const dirs = (await files.directories(path.dirname(pattern))).filter((d) => !d.split("/").some((p) => ["bower_components", "jspm_packages"].includes(p)));
  const matches = await Promise.all(dirs.map(async (dir) => (await files.entries(dir)).files
    .filter((base) => path.matchesGlob(base, path.basename(pattern))).map((base) => path.join(dir, base))));
  return matches.flat();
}

async function roots(files, config) {
  const found = new Map();
  const include = config.include ?? (config.files ? null : { dir: config.dir, value: ["**/*"] });
  const excluded = config.exclude ? config.exclude.value.map((name) => target(config.exclude.dir, name))
    : config.outDir ? [target(config.outDir.dir, config.outDir.value)] : [];
  for (const field of [include, config.files]) {
    if (!field) continue;
    const literal = field === config.files;
    const lists = await Promise.all(field.value.map((name) => inputs(files, field, name, literal)));
    for (const file of lists.flat()) {
      if (!sourceFile(file) || (!literal && excluded.some((dir) => inside(dir, file)))) continue;
      found.set(file, { location: field.location });
    }
  }
  return found;
}

async function loadProject(files, file) {
  return project(files, await exists(files, file) ? file : path.join(file, "tsconfig.json"));
}

// A single star can be filled by a declared dependency. Never guess which of several patterns or
// fallback directories the compiler will pick, or which subpaths the program imports.
function aliases({ paths, baseUrl }, dependencies) {
  const base = baseUrl ? target(baseUrl.dir, baseUrl.value) : paths.dir;
  if (!object(paths.value) || Object.keys(paths.value).filter(wildcard).length > 1) throw new Error("ambiguous paths");
  const mapped = [];
  for (const [key, values] of Object.entries(paths.value)) {
    if (!Array.isArray(values) || values.length !== 1 || (!baseUrl && !relative(values[0]))) throw new Error("unsupported target");
    const [value] = values;
    if (!wildcard(key)) {
      mapped.push([key, target(base, value)]);
      continue;
    }
    const [prefix, suffix, extra] = key.split("*");
    if (extra !== undefined || suffix === undefined || key.includes("?")) throw new Error("unsupported alias");
    const names = Object.keys(dependencies).filter((n) => !Object.hasOwn(paths.value, n) && n.startsWith(prefix) && n.endsWith(suffix) && n.length > prefix.length + suffix.length);
    if (!names.length) throw new Error("unresolved alias");
    for (const name of names) mapped.push([name, target(base, value.replace("*", () => name.slice(prefix.length, name.length - suffix.length)))]);
  }
  return mapped;
}

// A root export can be a string or conditional. If different conditions select different
// files, or a separate types entry exists, the manifest alone cannot identify the source.
function rootExport(value) {
  if (typeof value === "string") return value;
  if (!object(value) || Object.keys(value).some((name) => name[0] === ".")) return null;
  const choices = new Set(Object.values(value).map(rootExport));
  return choices.size === 1 ? [...choices][0] : null;
}

async function packageSource(files, dir, pkg) {
  const key = Object.hasOwn(pkg, "exports") ? "exports" : "main";
  const entry = key === "exports" ? rootExport(pkg.exports?.["."] ?? pkg.exports) : pkg.main;
  if (!entry || !pkg.name) return null;
  const source = relativeTo(dir, entry);
  if ([pkg.types, pkg.typings].some((name) => name && relativeTo(dir, name) !== source)) return null;
  if (!source || !inside(path.join(dir, "src"), source) || !sourceFile(source) || !await exists(files, source)) return null;
  const file = path.join(dir, "package.json");
  const { config, location } = document(file, await files.read(file));
  return { source, dependency: pkg.name, field: key, location: location(config, key) };
}

async function externalSources(files, { dir, file }, members, entries) {
  const config = await loadProject(files, file);
  if (config.noCheck) return [];
  const refs = await Promise.all((config.references ?? []).map(async (ref) => {
    const project = await loadProject(files, target(config.dir, ref.path));
    if (!project.composite || project.noEmit) throw new Error("reference without declarations");
    return project.dir;
  }));
  const found = await roots(files, config);
  const { paths } = config;
  if (!config.noResolve && found.size) {
    const pkg = members.get(dir);
    const dependencies = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    const mapped = paths ? aliases(config, dependencies) : [];
    for (const [name, source] of mapped) {
      if (!await exists(files, source)) return [];
      if (!sourceFile(source) || found.has(source) || !Object.hasOwn(dependencies, name)) continue;
      if ([...members].some(([owner, m]) => m.name === name && inside(owner, source))) found.set(source, { location: paths.location, dependency: name });
    }
    for (const entry of entries) {
      if (!Object.hasOwn(dependencies, entry.dependency) || mapped.some(([name]) => name === entry.dependency)) continue;
      if (!found.has(entry.source)) found.set(entry.source, entry);
    }
  }
  return [...found].filter(([source, evidence]) => evidence.location && !inside(dir, source) && !refs.some((d) => inside(d, source)));
}

// Both cache placement and compiler selection depend on the same literal Turbo invocation.
function turboCall(call) {
  if (call.cwd !== ".") return null;
  const args = call.words.slice(1);
  if (args[0] === "run") args.shift();
  const tasks = [];
  let cacheDir;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const flag = word.split("=")[0];
    if (flag === "--cache-dir" || flag === "--concurrency") {
      const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : args[++i];
      if (!value || value[0] === "-") return null;
      if (flag === "--concurrency") continue;
      if (cacheDir !== undefined) return null;
      cacheDir = value;
    } else if (word[0] === "-") return null;
    else tasks.push(word);
  }
  return tasks.length ? { ...call, tasks, cacheDir } : null;
}

// An unfiltered root Turbo task selects the matching workspace scripts. Do not infer runs from a task graph,
// a filter or a cache hit. Only the script's compiler settings are evidence here.
async function compilers(files, commands, members, turbo) {
  const calls = commands.map(compilerCall).filter(Boolean);
  const text = turbo.length && (await files.read("turbo.json") ?? await files.read("turbo.jsonc"));
  const tasks = text && document("turbo.json", text).config.tasks;
  for (const task of new Set(turbo.flatMap((call) => call.tasks))) {
    if (!object(tasks?.[task])) continue;
    const scripts = await Promise.all([...members].map(async ([dir, pkg]) => {
      if (typeof pkg.scripts?.[task] !== "string") return [];
      const nested = await checkCommands(files, pkg.scripts[task], dir);
      return nested.map((c) => compilerCall({ script: path.join(dir, "package.json"), ...c })).filter(Boolean);
    }));
    calls.push(...scripts.flat());
  }
  return calls.filter((c) => members.has(c.dir));
}

async function sharedSources(files, commands, turbo) {
  const groups = await Promise.all(["npm", "pnpm"].map(files.workspaces));
  const members = new Map(groups.flat().map(({ dir, pkg }) => [dir, pkg]));
  if (members.size < 2) return [];
  const calls = await compilers(files, commands, members, turbo);
  if (new Set(calls.map((c) => c.dir)).size < 2) return [];
  const packagesByName = Map.groupBy(members, ([, pkg]) => pkg.name);
  const unique = [...packagesByName.values()].filter((group) => group.length === 1);
  const exposed = (await Promise.all(unique.map(([member]) => packageSource(files, ...member).catch(() => null)))).filter(Boolean);
  const sources = await Promise.all(calls.map((c) => externalSources(files, c, members, exposed).catch(() => [])));
  const owners = new Map();
  for (const [i, entries] of sources.entries()) {
    for (const [source, evidence] of entries) {
      if (!owners.has(source)) owners.set(source, new Map());
      owners.get(source).set(calls[i].dir, evidence);
    }
  }
  const warnings = new Map();
  for (const [source, packages] of owners) {
    if (packages.size < 2) continue;
    const dirs = [...packages.keys()].sort();
    const locations = dirs.map((dir) => packages.get(dir).location);
    // Give one example per set of declarations, the one shared by the most checks.
    const sites = [...new Set(locations.map(at))];
    const key = JSON.stringify(sites);
    if (warnings.get(key)?.packages.length >= dirs.length) continue;
    const { dependency, field } = packages.get(dirs[0]);
    if (!dirs.every((d) => packages.get(d).dependency === dependency && packages.get(d).field === field)) continue;
    const group = dirs.length === 2 ? dirs.join(" and ") : `${dirs.length} packages including ${dirs[0]} and ${dirs[1]}`;
    const relation = field ? `depend on ${dependency}, whose ${field} points to` : dependency ? `map their dependency ${dependency} to` : "include";
    const detail = `${group} ${relation} ${source} (${sites.join(", ")})`;
    const fix = "build the shared project once and use its declarations through TypeScript project references";
    warnings.set(key, { repeat: "shared", name: "shared TypeScript source", source, packages: dirs, locations, detail,
      fix: dependency ? `if checks are slow, confirm the overlap with \`tsc --listFilesOnly\` in each package, then ${fix}` : `if checks are slow, ${fix}` });
  }
  return [...warnings.values()];
}

function cacheWarning(listed, dir, where, detail) {
  if (dir === "." || listed.some((base) => inside(base, dir))) return [];
  const setting = "PENDULUM_LOCAL_CACHE_PATHS";
  detail ??= `${at(where)} puts the cache in \`${dir}\` inside each local clone`;
  const fix = `if the cache is untracked, unprotected and keyed by all inputs, add \`${dir}\` to \`${setting}\``;
  return [{ repeat: "cache", name: "local build cache", locations: where ? [where] : [], dir, setting, detail, fix }];
}

function configuredCache(listed, file, doc, owner, key, fallback) {
  if (owner[key] === undefined && fallback) {
    const tool = file === "nx.json" ? "Nx" : "Turbo";
    return cacheWarning(listed, fallback, null, `${tool} defaults to \`${fallback}\` inside each local clone (${file})`);
  }
  return cacheWarning(listed, target(".", owner[key]), doc.location(owner, key));
}

function cacheable(tasks) {
  return !tasks.length || tasks.some((task) => object(task) && (task.cache === undefined || task.cache === true));
}

async function turboCaches(files, file, listed, runs) {
  const doc = file && document(file, await files.read(file));
  const tasks = doc?.config.tasks ?? {};
  const active = runs.filter((run) => cacheable(run.tasks.map((name) => tasks[name] ?? {})));
  const byPath = new Map();
  for (const run of active) {
    if (run.cacheDir === undefined) continue;
    const dir = relativeTo(".", run.cacheDir);
    if (!dir || wildcard(dir) || dir.includes(":") || byPath.has(dir)) continue;
    const where = await files.scriptLocation(run);
    const detail = where ? null : `\`${run.text ?? run.words.join(" ")}\` uses \`${dir}\` inside each local clone`;
    byPath.set(dir, cacheWarning(listed, dir, where, detail));
  }
  if (doc && cacheable(Object.values(tasks)) && (!runs.length || active.some((run) => run.cacheDir === undefined))) {
    for (const row of configuredCache(listed, file, doc, doc.config, "cacheDir", ".turbo/cache")) byPath.set(row.dir, [row]);
  }
  return [...byPath.values()].flat();
}

async function cacheCheck(files, file, listed) {
  if (file === "tsconfig.json") {
    const { incremental, composite, tsBuildInfoFile: info } = await project(files, file);
    if (!(incremental ?? composite) || !info) return [];
    const output = target(info.dir, info.value);
    if (listed.includes(output)) return [];
    return cacheWarning(listed, path.dirname(output), info.location);
  }
  const doc = document(file, await files.read(file));
  const { config } = doc;
  if (file === "nx.json" && cacheable(Object.values(config.targetDefaults ?? {}))) {
    return configuredCache(listed, file, doc, config, "cacheDirectory", ".nx/cache");
  }
  if (file === "angular.json" && config.cli?.cache?.enabled === true) return configuredCache(listed, file, doc, config.cli.cache, "path");
  return [];
}

export async function configuredChecks(files, commands, cachePaths) {
  const invocations = commands.filter((c) => c.words[0] === "turbo");
  const turbo = invocations.map(turboCall).filter(Boolean);
  const checks = [];
  if (cachePaths) {
    const listed = cachePaths.map((dir) => relativeTo(".", dir)).filter((dir) => dir && dir !== ".");
    const names = (await files.entries(".")).files;
    const file = names.find((name) => ["turbo.json", "turbo.jsonc"].includes(name));
    // An unknown flag can change or disable the cache. Use the config alone only in the absence of a command.
    if (turbo.length || (file && !invocations.length)) checks.push(turboCaches(files, file, listed, turbo));
    for (const name of names) if (["nx.json", "angular.json", "tsconfig.json"].includes(name)) checks.push(cacheCheck(files, name, listed));
  }
  if (turbo.length || commands.some(compilerCall)) checks.push(sharedSources(files, commands, turbo));
  return (await Promise.all(checks.map((check) => check.catch(() => [])))).flat();
}
