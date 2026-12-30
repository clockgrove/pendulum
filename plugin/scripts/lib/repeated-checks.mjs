// Evidence of repeated work in one validation pass or in CI. No subprocess, repository code or run history needed.
import { posix as path } from "node:path";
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

function covers(all, part) {
  return all && part && part.every((file) => all.some((pattern) => pattern === file ||
    (!file.includes("*") && !file.includes("?") && pattern.includes("*") && path.matchesGlob(file, pattern))));
}

async function repeatedTests(files, commands) {
  const groups = Map.groupBy(commands.filter(testRun), (c) => JSON.stringify([c.cwd, c.words[0]]));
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
    if (!c.script) return c.command;
    const line = await files.scriptLines(c.script).then((lines) => lines.get(c.entry)).catch(() => null);
    return line ? `${c.command} (${c.script}:${line})` : c.command;
  }));
  const via = sources[0] === sources[1] ? sources[0] : sources.join(" and ");
  const detail = `validation runs the tests selected by \`${run.text}\` twice${run.cwd === "." ? "" : ` in ${run.cwd}`} through ${via}`;
  return { repeat: "duplicate", name: "repeated tests", commands: [run.command, other.command], test: run.text, detail, fix: "remove the extra call or prefix it with `named:` in validation to run it only for individual tests" };
}

const workflows = ".github/workflows";
async function workflowRuns(files, file) {
  try {
    const text = await files.read(file);
    const locations = new WeakMap();
    const doc = parseYaml(text, { locations });
    const events = workflowEvents(doc).filter((e) => ["pull_request", "merge_group", "schedule"].includes(e));
    if (!events.length) return [];
    const steps = [];
    for (const job of Object.values(doc.jobs ?? {})) {
      if (job?.if != null || job?.strategy?.matrix || !Array.isArray(job?.steps)) continue;
      for (const step of job.steps) {
        if (typeof step?.run !== "string" || step.if != null) continue;
        const options = { ...doc.defaults?.run, ...job.defaults?.run, ...step };
        if (options.shell && !["sh", "bash"].includes(options.shell)) continue;
        const cwd = relativeTo(".", options["working-directory"] ?? ".");
        const node = locations.get(step)?.get("run", true);
        if (!cwd || !node?.range || node.type === "ALIAS") continue;
        const line = text.slice(0, node.range[0]).split("\n").length;
        steps.push(checkCommands(files, step.run, cwd).then((calls) => calls.filter(testRun).map((c) => ({
          ...c, events, location: { file, line: line + (node.type === "BLOCK_LITERAL" ? c.line : 0) },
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
  for (const calls of Map.groupBy(runs, (c) => JSON.stringify([c.cwd, c.words])).values()) {
    const scheduled = calls.find((c) => c.events.some((event) => event === "schedule"));
    const pr = calls.find((c) => c.events.some((e) => e !== "schedule"));
    if (!pr || !scheduled) continue;
    const locations = pr === scheduled ? [pr.location] : [pr.location, scheduled.location];
    const events = [...new Set([...pr.events, ...scheduled.events])];
    const at = ({ file, line }) => `${file}:${line}`;
    const detail = `\`${pr.text}\` runs on ${events.join(", ")} (${locations.map(at).join(", ")})`;
    const keep = events.includes("merge_group") ? "merges and scheduled runs" : "scheduled runs";
    const fix = events.includes("pull_request")
      ? `if this step is slow, run affected tests on pull requests and keep this selection for ${keep}`
      : "if this step is slow, move tests that can wait until after merge to the schedule only";
    warnings.push({ repeat: "scheduled", name: "scheduled tests", events, locations, test: pr.text, detail, fix });
  }
  return warnings;
}

export async function repeatedChecks({ checkout, inputs, wf = {}, local = localRoute(inputs.route), override = wf.PENDULUM_LOCAL_VALIDATION, cacheKnown = true }) {
  const files = checkFiles(checkout);
  const validation = local && override ? settingList(override) : inputs.validation;
  const run = !local && inputs.ciChecks?.length ? [] : validationRun(validation, inputs.budgetCommand, inputs.regenerate).map(commandText);
  const calls = Promise.all(run.map(async (command) => (await checkCommands(files, command)).map((c) => ({ ...c, command })))).then((groups) => groups.flat());
  const rows = await Promise.all([
    calls.then((commands) => repeatedTests(files, commands)),
    scheduledTests(files),
    calls.then((commands) => configuredChecks(files, commands, local && cacheKnown ? settingList(wf.PENDULUM_LOCAL_CACHE_PATHS) : null)),
  ].map((check) => check.catch(() => [])));
  return rows.flat().map((row) => ({ status: "WARN", ...row }));
}

export const warningLine = (row) => `${row.status} ${row.name}: ${row.detail} — ${row.fix}.\n`;
