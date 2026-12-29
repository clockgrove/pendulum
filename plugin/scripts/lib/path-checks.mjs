// Path checks (`path_checks`, docs/INSTALL.md): checks a repository runs only after merge (on push to the default
// branch, on a schedule), which the work stage runs before delivery on a change that touches the paths they cover. The
// paths are the default branch's own: `.gitattributes` there gives a path the CHECK_ATTR attribute naming the checks it
// needs (`src/server/** pendulum-check=slow`), read by git itself in Pendulum's mirror (outbox.mjs box.attributes), so a
// branch cannot add or drop one. The checks are the reviewed workflow file's: each name maps to a command, run in the
// stage as a validation command is, or to a workflow and the check names of its jobs, dispatched on the branch and
// waited for through cross-OS CI's machinery (cross-os.mjs crossOsChecks). Pendulum knows no check name: every name is
// the repository's. They run once the stage's other validation is green (session.mjs workValidation), and a red goes to
// the fix pass like any validation red.
import { CROSS_OS, crossOsWorkflows, workflowFile } from "./cross-os.mjs";
import { marker } from "./logic.mjs";
import { parseYaml } from "./yaml.mjs";

/** The gitattributes attribute that names the path checks a path needs, comma-separated (`pendulum-check=slow,nightly`). */
export const CHECK_ATTR = "pendulum-check";

/** What a path check's dispatched run is in its lines and Blocks, and its steps' flag on the progress card (cross-os.mjs CROSS_OS). */
export const PATH_CHECKS = Object.freeze({ ...CROSS_OS, title: "path checks", wait: "path checks", workflowSetting: "path_checks", checksSetting: "path_checks", what: "path checks", flag: "pathCheck" });

/** The marker line above Pendulum's path-checks line in Objective `issue`'s PR body (handoff.mjs prTextOf). */
export const pathChecksLineMarker = (issue) => marker(issue, "path-checks-line");

/**
 * Pendulum's path-checks line in the PR body (handoff.mjs pathChecksOnPr): its marker line, then the stage's
 * line (openPathChecks `line`) naming each declared check and whether it ran and passed or was not needed.
 */
export const pathChecksBodyLine = (issue, line) => `${pathChecksLineMarker(issue)}\nPendulum's ${line}.`;

/** The validation loop's label for the path checks (session.mjs workValidation), its fix passes' labels' stem (usage.mjs passKind). */
export const PATH_CHECK_LABEL = "path-check-validation";

/**
 * The setting (`inputs.pathChecks`: YAML, one check per key) as {checks, problem}: `checks` in the order declared, each
 * {name, command} or {name, workflow, checks} (the workflow file, cross-os.mjs workflowFile, and its jobs' check names);
 * `problem`, why a setting that is not empty cannot be read (the stage Blocks on it as a setup gap, and doctor FAILs).
 */
export function pathChecks(inputs = {}) {
  const text = String(inputs.pathChecks ?? "").trim();
  if (!text) return { checks: [], problem: null };
  const no = (why) => ({ checks: [], problem: `path_checks ${why}` });
  let doc;
  try {
    doc = parseYaml(text);
  } catch (e) {
    return no(`is not YAML Pendulum reads (${String(e?.message || e).slice(0, 160)}); quote a command that holds ": "`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return no("names no check: write one `<name>: <command>` per line");
  const checks = [];
  for (const [name, v] of Object.entries(doc)) {
    if (typeof v === "string" && v.trim()) {
      checks.push({ name, command: v.trim() });
      continue;
    }
    const keys = v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : [];
    const workflow = workflowFile(v?.workflow);
    const names = Array.isArray(v?.checks) && v.checks.every((c) => typeof c === "string" && c.trim()) ? [...new Set(v.checks.map((c) => c.trim()))] : [];
    if (!workflow || !names.length || keys.some((k) => k !== "workflow" && k !== "checks")) return no(`${JSON.stringify(name)} names neither a command nor a workflow file in .github/workflows with its jobs' check names ({workflow: <file>, checks: [<name>, ...]})`);
    checks.push({ name, workflow, checks: names });
  }
  return { checks, problem: null };
}

/**
 * The workflows the launcher dispatches for a sandbox stage by its own settings (cross-os.mjs launcherDispatch
 * `workflows`): cross-OS CI's, then each path check's.
 */
export const dispatchable = (inputs) => [...crossOsWorkflows(inputs), ...pathChecks(inputs).checks.filter((c) => c.workflow).map((c) => ({ workflow: c.workflow, kind: PATH_CHECKS }))];

/**
 * The check names a value of CHECK_ATTR gives (git check-attr's value): its comma-separated names, or null when it names
 * none: a bare attribute (`set`), `-pendulum-check` (`unset`), an empty value or an empty name in the list. git reports
 * `=set` and `=unset` as those, and `=unspecified` as no attribute at all, so none of the three is a check name.
 */
export function namesOf(value) {
  if (value === "set" || value === "unset") return null;
  const names = String(value ?? "").split(",").map((n) => n.trim());
  return names.every(Boolean) ? names : null;
}

/**
 * The checks a change needs, from `attrs` (a Map of each path it touches to its CHECK_ATTR value as the default branch
 * gives it: box.attributes): `run`, the declared `checks` some path names; `idle`, the rest; `undeclared`, each name a
 * path gives that no check declares, with the first such path; `unnamed`, each path whose value names no check
 * (namesOf), with that value.
 */
export function checksFor(checks, attrs) {
  const named = new Map();
  const unnamed = [];
  for (const [path, value] of attrs) {
    const names = namesOf(value);
    if (!names) unnamed.push({ path, value });
    for (const n of names ?? []) if (!named.has(n)) named.set(n, path);
  }
  const declared = new Set(checks.map((c) => c.name));
  return {
    run: checks.filter((c) => named.has(c.name)),
    idle: checks.filter((c) => !named.has(c.name)),
    undeclared: [...named].filter(([n]) => !declared.has(n)).map(([name, path]) => ({ name, path })),
    unnamed,
  };
}

/**
 * The stage's path checks (session.mjs workValidation `paths`), with `setting` (pathChecks), `touched(pushed)` (outbox.mjs
 * box.touched: the branch's change against the default branch), `attributes(paths)` (box.attributes for CHECK_ATTR, as
 * the default branch gives them) and `dispatch({workflow, checks, kind})` (cross-os.mjs crossOsChecks for one workflow
 * and the check names it waits for). `rounds(pushed)`, on the head the stage's other validation left
 * (`pushed` pins it while a harness works in the checkout):
 * - {stuck: {reason, cause}} when the setting cannot be read (setup), the change or the attributes cannot be read
 *   (Pendulum's), or a path names a check no setting declares or gives a value that names none (setup): the stage
 *   Blocks, no fix pass.
 * - else {head, run, idle, rounds}: the names that run and those not needed, and the validation loops that run them,
 *   each {label, commands} (the command checks, run together as validation commands are) or {label, checks} (one per
 *   workflow, waiting for the check names of every check that names it).
 * `line(r)`: the progress line naming each declared check and whether it ran and passed or was not needed.
 */
export function openPathChecks({ setting, touched, attributes, dispatch }) {
  // One dispatched wait per workflow and check names, kept across heads (crossOsChecks keeps its runs per head).
  const waits = new Map();
  const stuck = (reason, cause) => ({ stuck: { reason: `path checks: ${reason}`, cause } });
  const rounds = async (pushed = null) => {
    if (setting.problem) return stuck(`${setting.problem}; fix it in the workflow's env block, then resume`, "setup");
    const change = await touched(pushed);
    if (!change) return stuck("Pendulum could not read the branch's change against the default branch, so it cannot tell which checks the change needs; resume", "pendulum");
    const attrs = await attributes(change.paths);
    if (!attrs) return stuck(`the default branch's \`${CHECK_ATTR}\` attributes could not be read (git check-attr --source, git 2.40 or later); resume`, "pendulum");
    const { run, idle, undeclared, unnamed } = checksFor(setting.checks, attrs);
    if (unnamed.length) return stuck(`the default branch's .gitattributes gives ${unnamed.slice(0, 3).map((u) => `${u.path} \`${CHECK_ATTR}\` the value ${JSON.stringify(u.value)}`).join(", ")}${unnamed.length > 3 ? ` and ${unnamed.length - 3} more path(s)` : ""}, which names no check; write \`${CHECK_ATTR}=<name>\` or clear it with \`!${CHECK_ATTR}\`, then resume`, "setup");
    if (undeclared.length) return stuck(`the default branch's .gitattributes gives ${undeclared.map((u) => `${u.path} the check ${u.name}`).join(", ")}, which path_checks does not declare; declare ${undeclared.length > 1 ? "each" : "it"} or fix the attribute, then resume`, "setup");
    const commands = run.filter((c) => c.command);
    const workflows = new Map();
    for (const c of run.filter((x) => x.workflow)) {
      const w = workflows.get(c.workflow) ?? { workflow: c.workflow, names: [], checks: [] };
      w.names.push(c.name);
      for (const n of c.checks) if (!w.checks.includes(n)) w.checks.push(n);
      workflows.set(c.workflow, w);
    }
    const waitFor = (w) => {
      const key = JSON.stringify([w.workflow, w.checks]);
      if (!waits.has(key)) waits.set(key, dispatch({ workflow: w.workflow, checks: w.checks, kind: { ...PATH_CHECKS, title: `path check${w.names.length > 1 ? "s" : ""} ${w.names.join(", ")}`, what: `path check${w.names.length > 1 ? "s" : ""} ${w.names.join(", ")}` } }));
      return waits.get(key);
    };
    return {
      head: change.head,
      run: run.map((c) => c.name),
      idle: idle.map((c) => c.name),
      rounds: [...(commands.length ? [{ label: PATH_CHECK_LABEL, commands: commands.map((c) => c.command) }] : []), ...[...workflows.values()].map((w) => ({ label: PATH_CHECK_LABEL, checks: waitFor(w) }))],
    };
  };
  const line = (r) => `path checks on ${String(r.head).slice(0, 7)}: ${[...r.run.map((n) => `${n} passed`), ...r.idle.map((n) => `${n} not needed`)].join("; ")}`;
  return { rounds, line };
}
