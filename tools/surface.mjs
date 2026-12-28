#!/usr/bin/env node
// Pendulum's surface, read from the code: every name an adopter or a user depends on, as docs/SURFACE.md lists it.
// `node tools/surface.mjs` prints the document; `--write` writes docs/SURFACE.md. plugin/test/surface.test.mjs fails
// while the file differs from what this prints, so a name changes only with the document, where review sees it.
//
// Each list comes from the value the code itself runs on (action.yml, the settings sets, COMMANDS, BLOCK_CAUSES, the
// App's permission list, the rendered workflow template). Labels, comment markers and schema ids have no one list in
// the code, so they are found by their written form in plugin/scripts, comment lines left out; a label or schema found
// there with no note below stops the run until it has one.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { APP_OPTIONAL_PERMISSIONS, APP_PERMISSIONS, PROJECT_PERMISSION_KEYS } from "../plugin/scripts/lib/app-token.mjs";
import { PENDULUM_CHILD_KEYS } from "../plugin/scripts/lib/harness.mjs";
import { APP_ID_VARIABLE, LOCAL_WORKFLOW_SETTINGS, MACHINE_SETTINGS, OTHER_ROUTE_SETTINGS, PER_RUN_INPUTS, SECRET_INPUTS, VARIABLE_SETTINGS, WORKFLOW_SETTINGS } from "../plugin/scripts/lib/inputs.mjs";
import { waitingLabel } from "../plugin/scripts/lib/issue-meta.mjs";
import { BLOCK_CAUSES, BLOCK_NEXT } from "../plugin/scripts/lib/logic.mjs";
import { parseYaml } from "../plugin/scripts/lib/yaml.mjs";
import { COMMANDS, HOST_ONLY, usage } from "../plugin/scripts/local.mjs";
import { LABELS, SETUP_USAGE, renderWorkflow } from "../plugin/scripts/setup.mjs";

const ROOT = join(import.meta.dirname, "..");
export const SURFACE_DOC = "docs/SURFACE.md";

/** What each label setup does not make is for: Pendulum or a person makes it when first used. */
const LABEL_NOTES = {
  "pendulum:local": "Routes the Objective to a local `serve`, not the Action",
  "pendulum:foundation": "The Objective's review gets a second, foundation pass",
  "pendulum:account-holds": "On Pendulum's own record issue of account usage-limit holds",
  "pendulum:image": "On Pendulum's own record issue of the sandbox image",
};
/** What each label family's value names. */
const FAMILY_NOTES = {
  "pendulum:harness:": ["name", "the Objective's harness"],
  "pendulum:model:": ["id", "its worker model"],
  "pendulum:subagent-model:": ["id", "its sub-agent model"],
  "pendulum:reviewer-model:": ["id", "its reviewer's model"],
  "pendulum:reviewer-harness:": ["name", "its reviewer's harness"],
  "pendulum:account:": ["name", "the account its stages run on"],
  "pendulum:host:": ["host", "one more network host its stages may reach"],
  "pendulum:experiment:": ["name", "its arm of an experiment, for `pendulum report --compare`"],
  "pendulum:after:": ["N", "an open Blocked-by issue a waiting Objective waits on (`<owner>-<repo>-<N>`, or a hash for `<owner>-<repo>` past 50 characters, in another repository); Pendulum sets it"],
};
/** The command that prints each JSON schema. */
const SCHEMA_NOTES = {
  "pendulum-report": "`pendulum report --json`",
  "pendulum-context": "`pendulum report --context --json`",
  "pendulum-status": "`pendulum status --json`",
  "pendulum-resume": "`pendulum resume --json`",
  "pendulum-start": "`pendulum start --json`",
  "pendulum-stop": "`pendulum stop --json`",
  "pendulum-restart": "`pendulum restart --json`",
  "pendulum-accept-merge": "`pendulum accept-merge --json`",
  "pendulum-file-plan": "`pendulum file-plan --json`",
};

/** The markers of an Objective that only older versions wrote, still known for its own on the pull requests that carry them. */
const OLD_KINDS = ["handled", "reply", "resolved"];

const tick = (s) => `\`${s}\``;
const ticks = (list) => list.map(tick).join(", ");
const noted = (what, name, notes) => {
  if (!Object.hasOwn(notes, name)) throw new Error(`tools/surface.mjs: the code has the ${what} ${name}, which has no note here; add one, or rename it if it is not a ${what}`);
  return notes[name];
};

/** Every match of each of `patterns` (its first group) in plugin/scripts, comment lines left out, sorted and unique, with the names `also`. */
function written(patterns, also = []) {
  const dir = join(ROOT, "plugin", "scripts");
  const found = new Set(also);
  for (const f of readdirSync(dir, { recursive: true }).filter((n) => n.endsWith(".mjs"))) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      for (const p of patterns) for (const m of line.matchAll(p)) found.add(m[1]);
    }
  }
  return [...found].sort();
}

function inputs() {
  const action = parseYaml(readFileSync(join(ROOT, "action.yml"), "utf8"));
  const rows = Object.keys(action.inputs).map((name) => {
    const setting = `PENDULUM_${name.toUpperCase()}`;
    if (SECRET_INPUTS.has(name)) return `| ${tick(name)} | | a secret |`;
    if (PER_RUN_INPUTS.includes(name) || !WORKFLOW_SETTINGS.has(setting)) return `| ${tick(name)} | | each job |`;
    return `| ${tick(name)} | ${tick(setting)} | ${VARIABLE_SETTINGS.has(setting) ? "file or variable" : "file"} |`;
  });
  return { rows, outputs: Object.keys(action.outputs), settings: new Set(Object.keys(action.inputs).map((n) => `PENDULUM_${n.toUpperCase()}`)) };
}

function workflow() {
  const template = readFileSync(join(ROOT, "plugin", "workflow-template.yml"), "utf8");
  const routes = { "GitHub Actions": {}, "cloud sandbox": { sandbox: "vercel" }, local: { route: "local" } };
  const dispatchTypes = [];
  const rows = Object.entries(routes).map(([name, values]) => {
    const doc = parseYaml(renderWorkflow(template, { maintainer_ids: { raw: "" }, ...values }));
    const types = doc.on.repository_dispatch?.types || [];
    if (types.length) dispatchTypes.push(`${name}: ${ticks(types)}`);
    return `| ${name} | ${ticks(Object.keys(doc.on))} | ${ticks(Object.keys(doc.jobs))} |`;
  });
  return { rows, dispatchTypes, secrets: [...new Set([...template.matchAll(/\bsecrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))].sort() };
}

function labels() {
  const names = written([/["`](pendulum:[a-z0-9-]+(?::[a-z0-9-]+)*:?)["`]/g]);
  const made = new Map(LABELS.map(([name, , about]) => [name, about]));
  const rows = [...LABELS.map(([name, , about]) => `| ${tick(name)} | ${about} |`), ...names.filter((n) => !n.endsWith(":") && !made.has(n)).map((n) => `| ${tick(n)} | ${noted("label", n, LABEL_NOTES)} |`)];
  const families = names.filter((n) => n.endsWith(":")).map((n) => {
    const [value, about] = noted("label family", n, FAMILY_NOTES);
    return `| ${tick(`${n}<${value}>`)} | ${about} |`;
  });
  families.push(`| ${tick(waitingLabel("<reason>"))} | why a draft waits, in free text (${tick("--waiting")}); shown only, and off once it starts |`);
  return { rows, families };
}

function schemas() {
  return written([/"(pendulum-[a-z-]+\/\d+)"/g]).map((id) => `| ${tick(id)} | ${noted("JSON schema", id.split("/")[0], SCHEMA_NOTES)} |`);
}

/** docs/SURFACE.md as the code has it. */
export function surface() {
  const { rows: inputRows, outputs, settings: inputSettings } = inputs();
  const { rows: jobRows, dispatchTypes, secrets } = workflow();
  const { rows: labelRows, families } = labels();
  const localOnly = [...WORKFLOW_SETTINGS].filter((s) => !inputSettings.has(s));
  const strays = localOnly.filter((s) => !LOCAL_WORKFLOW_SETTINGS.includes(s));
  if (strays.length) throw new Error(`tools/surface.mjs: ${strays.join(", ")} is a workflow setting that is neither an input of action.yml nor local mode's`);
  const shell = [...new Set([...MACHINE_SETTINGS, ...LOCAL_WORKFLOW_SETTINGS.filter((s) => s.startsWith("PENDULUM_LOCAL_"))])];
  const records = written([/<!-- pendulum:([a-z][a-z-]*)(?= |-->)/g, /\b(?:recordLine\(|(?:markerRecord|lastRecord)\([^,()]*(?:\([^()]*\))?[^,()]*, )"([a-z][a-z-]*)"/g]);
  const kinds = written([/\bmarker\([^,()]+, *"([a-z][a-z-]*)"/g, /pendulum:\$\{[^}]+\}:([a-z][a-z-]*)/g, /pendulum:<n>:([a-z][a-z-]*)/g], OLD_KINDS);
  const commands = usage().split("\n").filter((l) => l.startsWith("  pendulum "));
  const setupFlags = [...new Set([...SETUP_USAGE.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]))].sort();
  if (commands.length !== Object.keys(COMMANDS).length + 1) throw new Error("tools/surface.mjs: the usage text no longer has one line per command");
  const permissions = [...Object.entries(APP_PERMISSIONS).map(([k, v]) => `${tick(k)} ${v}`), `${tick(PROJECT_PERMISSION_KEYS[0])} write (an organization's App only)`, ...Object.entries(APP_OPTIONAL_PERMISSIONS).map(([k, v]) => `${tick(k)} ${v} (optional)`)];
  return `# Pendulum's surface

Every name an adopter or a user depends on, as the code has it.
\`node tools/surface.mjs --write\` writes this file, and \`plugin/test/surface.test.mjs\` fails while it differs from the code.
Within 1.x a name here is only added; a change that would break one waits for 2.0. Every addition is in its release's notes.

## Action inputs and settings

\`action.yml\` describes each input.
A setting is the input's name in the workflow's \`env:\` block; a repository variable of the same name sets it over the file where the last column says so ([INSTALL.md](INSTALL.md), Settings in layers).

| Input | Setting | Set in |
| --- | --- | --- |
${inputRows.join("\n")}

**Outputs:** ${ticks(outputs)}.

**Local mode's own settings** (file or variable unless marked; [LOCAL.md](LOCAL.md), Configuration): ${localOnly.map((s) => `${tick(s)}${VARIABLE_SETTINGS.has(s) ? "" : " (file)"}`).join(", ")}.

**GitHub Actions' and the cloud sandbox's own settings** (file): ${ticks([...OTHER_ROUTE_SETTINGS])}.

**Your shell sets these over the repository's in local mode:** ${ticks(shell)}.

**Only your shell sets these:** ${ticks(HOST_ONLY)}.

## Secrets and variables

The workflow reads these repository or organization secrets: ${ticks(secrets)}.
An account beyond a harness's first reads the same name with the account's name after it, upper-cased ([INSTALL.md](INSTALL.md), Several accounts).
Setup also records the App's id in the repository variable ${tick(APP_ID_VARIABLE)}.

## Stage environment

Pendulum sets these for a stage's harness and commands: ${ticks(PENDULUM_CHILD_KEYS)}.
Any other \`PENDULUM_*\` name is Pendulum's own and reaches no command.

## Labels

Setup makes the first ${LABELS.length}; Pendulum makes the others when it first uses them.

| Label | Meaning |
| --- | --- |
${labelRows.join("\n")}

A person applies a family label, its value after the prefix ([USAGE.md](USAGE.md)):

| Family | Names |
| --- | --- |
${families.join("\n")}

## Commands

\`pendulum --help\` describes each.

\`\`\`
${commands.map((l) => l.trim()).join("\n")}
\`\`\`

\`pendulum setup\` takes ${ticks(setupFlags)}.

## Comment markers

Pendulum writes hidden HTML comments into issue and PR comments and reads them back, older versions' too.

- **Record lines,** \`<!-- pendulum:NAME {…} -->\`: ${ticks(records)}.
- **An Objective's markers,** \`<!-- pendulum:<issue>:KIND[:<id>] -->\`: ${ticks(kinds)}.

## Block causes

Every Blocked notice carries one cause code ([bench/README.md](../bench/README.md), Block causes) and a way on, one of ${ticks(BLOCK_NEXT)}.

| Code | External | Meaning |
| --- | --- | --- |
${Object.entries(BLOCK_CAUSES).map(([code, c]) => `| ${tick(code)} | ${c.external ? "yes" : "no"} | ${c.what} |`).join("\n")}

## JSON schemas

Each \`--json\` output names its schema and major version in \`schema\`; within 1.x a schema's fields are only added, and a renamed, removed or retyped field (a new major version) waits for 2.0.

| Schema | Printed by |
| --- | --- |
${schemas().join("\n")}

## GitHub App permissions

${permissions.join("; ")}; nothing else.

## Workflow jobs

\`plugin/workflow-template.yml\`, as setup renders it for each route:

| Route | Triggers | Jobs |
| --- | --- | --- |
${jobRows.join("\n")}

\`repository_dispatch\` event types, by route: ${dispatchTypes.join("; ")}.
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--write")) writeFileSync(join(ROOT, SURFACE_DOC), surface());
  else process.stdout.write(surface());
}
