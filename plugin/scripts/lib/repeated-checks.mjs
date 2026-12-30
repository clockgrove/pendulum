// Evidence of repeated work in one validation pass or in CI. No subprocess, repository code or run history needed.
import { posix as path } from "node:path";
import canonicalize from "../../vendor/canonicalize/lib/canonicalize.js";
import { checkCommands, checkFiles, relativeTo } from "./check-commands.mjs";
import { commandText, localRoute, settingList, validationRun } from "./inputs.mjs";
import { TEST_TOOLS } from "./shell.mjs";
import { parseYaml, workflowEvents } from "./yaml.mjs";
import { configuredChecks } from "./shared-source.mjs";

function testRun({ words }) {
  const [bin, ...args] = words;
  if (args.some((w) => ["--help", "-h", "--version", "--listTests", "--list", "--collect-only"].includes(w))) return false;
  if (["playwright", "go", "cargo", "bun", "deno", "dotnet"].includes(bin)) return args[0] === "test";
  if (bin === "node") return args[0] === "--test";
  if (bin === "vitest" && ["list", "init"].includes(args[0])) return false;
  if (bin === "npx" || (bin === "pnpm" && args[0] === "exec")) return testRun({ words: bin === "npx" ? args : args.slice(1) });
  return TEST_TOOLS.has(bin);
}

// Compare the literal selection only. A flag can take a file as its value or change which tests run.
function selection({ words: [bin, ...args] }) {
  if (!["node", "pytest", "mocha", "vitest", "playwright"].includes(bin)) return null;
  if (bin === "node" || bin === "playwright" || (bin === "vitest" && args[0] === "run")) args.shift();
  return args.length && args.every((a) => a[0] !== "-" && path.extname(a)) ? args : null;
}

function suiteRun(call) {
  if (!testRun(call)) return false;
  const { words } = call;
  const [bin, ...args] = words.slice(words[0] === "npx" ? 1 : words[0] === "pnpm" ? 2 : 0);
  if (args[0] === "test" || (bin === "vitest" && args[0] === "run")) args.shift();
  const files = args.filter((arg) => arg[0] !== "-");
  return !files.length || !files.every((file) => path.extname(file) && !["*", "?", "[", "{"].some((c) => file.includes(c)));
}

function covers(all, part) {
  return all && part && part.every((file) => all.some((pattern) => pattern === file ||
    (!file.includes("*") && !file.includes("?") && pattern.includes("*") && path.matchesGlob(file, pattern))));
}

async function repeatedTests(files, commands) {
  const groups = Map.groupBy(commands.filter(testRun), (c) => JSON.stringify([c.cwd, c.env, c.words[0]]));
  const warnings = [];
  for (const calls of groups.values()) {
    const runs = calls.map((c) => ({ ...c, key: JSON.stringify(c.words), files: selection(c) }));
    const repeated = new Set();
    for (const run of runs) {
      if (repeated.has(run.key)) continue;
      const other = runs.find((c) => c !== run && (c.key === run.key || covers(c.files, run.files)));
      if (!other) continue;
      repeated.add(run.key);
      if (covers(run.files, other.files)) repeated.add(other.key);
      warnings.push(duplicate(files, run, other));
    }
  }
  return Promise.all(warnings);
}

async function duplicate(files, run, other) {
  const sources = await Promise.all([run, other].map(async (c) => {
    const where = await files.scriptLocation(c);
    return where ? `${c.command} (${where.file}:${where.line})` : c.command;
  }));
  const via = sources[0] === sources[1] ? sources[0] : sources.join(" and ");
  const detail = `validation runs the tests selected by \`${run.text}\` twice${run.cwd === "." ? "" : ` in ${run.cwd}`} through ${via}`;
  // Only the covered selection can go. Never turn a compound command or the last whole command into a named runner.
  const same = run.key === other.key || covers(run.files, other.files);
  const named = run.canName ? run.command : same && other.canName ? other.command : null;
  const edit = named ? null : run.command;
  const fix = named
    ? `remove one \`${named}\` entry or prefix it with \`named:\` in validation to run it only for individual tests`
    : `remove only the repeated test call from \`${edit}\` and keep the other checks`;
  return { repeat: "duplicate", name: "repeated tests", commands: [run.command, other.command], test: run.text, named, edit, detail, fix };
}

const workflows = ".github/workflows";
async function workflowRuns(files, file) {
  try {
    const text = await files.read(file);
    const locations = new WeakMap();
    const doc = parseYaml(text, { locations });
    const pr = (doc.on ?? doc.true)?.pull_request;
    const events = workflowEvents(doc).filter((e) => e === "schedule" || e === "merge_group" || (e === "pull_request" && !Object.keys(pr ?? {}).length));
    if (!events.length) return [];
    const steps = [];
    for (const job of Object.values(doc.jobs ?? {})) {
      if (!Array.isArray(job?.steps) || "if" in job || "needs" in job || job.strategy?.matrix) continue;
      const defaults = { ...doc.defaults?.run, ...job.defaults?.run };
      for (const [index, step] of job.steps.entries()) {
        if ("if" in step) break;
        if (step.uses) continue;
        if (typeof step.run !== "string") break;
        const options = { ...defaults, ...step };
        if (options.shell && !["sh", "bash"].includes(options.shell)) continue;
        // Compare all preceding steps verbatim. Expressions can differ by event even when the text matches.
        const context = canonicalize([doc.env, job.env, step.env, job["runs-on"], job.container, job.services,
          defaults, job.steps.slice(0, index), job.with, step.with, options.shell]);
        if (context.includes("${{")) continue;
        const cwd = relativeTo(".", options["working-directory"] ?? ".");
        const node = locations.get(step)?.get("run", true);
        if (!cwd || !node?.range || node.type === "ALIAS") continue;
        const line = text.slice(0, node.range[0]).split("\n").length;
        steps.push(checkCommands(files, step.run, cwd).then((calls) => calls.filter(suiteRun).map((c) => ({
          ...c, context, events, location: { file, line: line + (node.type === "BLOCK_LITERAL" ? c.line : 0) },
        }))));
      }
    }
    return (await Promise.all(steps)).flat();
  } catch {
    return [];
  }
}

async function scheduledTests(files) {
  const names = (await files.entries(workflows)).files.filter((name) => [".yml", ".yaml"].includes(path.extname(name)));
  const runs = (await Promise.all(names.map((name) => workflowRuns(files, path.join(workflows, name))))).flat();
  const warnings = [];
  for (const calls of Map.groupBy(runs, (c) => JSON.stringify([c.context, c.cwd, c.env, c.words])).values()) {
    const events = [...new Set(calls.flatMap((c) => c.events))];
    if (!events.includes("pull_request") || !events.includes("schedule")) continue;
    const locations = calls.map((c) => c.location);
    const sites = calls.map(({ events, location }) => `${events.join(", ")} (${location.file}:${location.line})`);
    const test = calls[0].text;
    const detail = `\`${test}\` runs on ${sites.join(" and ")}`;
    const fix = "compare coverage and consider running slow tests only on the schedule";
    warnings.push({ repeat: "scheduled", name: "scheduled tests", events, locations, test, detail, fix });
  }
  return warnings;
}

export async function repeatedChecks({ checkout, inputs, wf = {}, local = localRoute(inputs.route), override = wf.PENDULUM_LOCAL_VALIDATION, cacheKnown = true }) {
  const files = checkFiles(checkout);
  const validation = local && override ? settingList(override) : inputs.validation;
  const run = !local && inputs.ciChecks?.length ? [] : validationRun(validation, inputs.budgetCommand, inputs.regenerate).map(commandText);
  const listed = validationRun(validation, "", inputs.regenerate).length;
  const calls = Promise.all(run.map(async (command, index) => (await checkCommands(files, command)).map((c) => ({
    ...c, command, canName: c.single && listed > 1 && index < listed,
  })))).then((groups) => groups.flat());
  const cachePaths = process.env.PENDULUM_LOCAL_CACHE_PATHS ?? wf.PENDULUM_LOCAL_CACHE_PATHS;
  const rows = await Promise.all([
    calls.then((commands) => repeatedTests(files, commands)),
    scheduledTests(files),
    calls.then((commands) => configuredChecks(files, commands, local && cacheKnown ? settingList(cachePaths) : null)),
  ].map((check) => check.catch(() => [])));
  return rows.flat().map((row) => ({ status: "WARN", ...row }));
}

export const warningLine = (row) => `${row.status} ${row.name}: ${row.detail} — ${row.fix}.\n`;
