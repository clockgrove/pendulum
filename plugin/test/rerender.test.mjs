import "./temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { parseYaml } from "../scripts/lib/yaml.mjs";
import { keptArgs, keptNotify, pickRunner, sandboxOnlyFlags, settingsReport, tagCommit, unknownFlags, usesOf, workflowSettings, workflowText } from "../scripts/setup.mjs";
import { inOrder, noAnswer, refusal, stepsOf } from "./fixtures/steps.mjs";

const PLUGIN = join(import.meta.dirname, "..");
const template = readFileSync(join(PLUGIN, "workflow-template.yml"), "utf8");
const LATEST = "v0.7.121";

/** setup --apply workflow's render with the network answers given: `explicit` the command line, `text` the existing file. */
function render(explicit, { text = null, notify = null, defaultBranch = "main", actionPin = null } = {}) {
  const before = text ? workflowSettings(text) : null;
  const args = { ...keptArgs(before, explicit, template), ...explicit };
  const inputs = resolveInputs({ args, env: {} });
  const sandbox = String(args.sandbox || "");
  const runsOn = sandbox ? null : pickRunner(args.runs_on, {}, {}).runsOn;
  const out = workflowText({ template, inputs, args, explicit, before, latest: LATEST, notify: keptNotify(before, explicit) || notify || "", runsOn, ciWorkflow: args.ci_workflow || "CI", defaultBranch, actionPin });
  return { text: out, before, after: workflowSettings(out), report: settingsReport(before, workflowSettings(out), explicit) };
}

test("setup and re-render keep the single-test runner out of the validation pass", () => {
  const validation = "pnpm check, named: pnpm test";
  const { text } = render({ validation });
  const inputs = resolveInputs({ env: render({}, { text }).after.env });
  assert.deepEqual(inputs.validation, ["pnpm check", "named: pnpm test"]);
  assert.deepEqual(inputs.validationRun, ["pnpm check"]);
});

const CUSTOM = {
  harness: "codex",
  credential: "plan",
  max_concurrent: "2",
  daily_usd: "50",
  max_usd: "20",
  timeout_minutes: "90",
  auto_merge: "false",
  setup: "scripts/ci/setup.sh",
  install: "none",
  validation: "npm run check, npm test, npm run test:db",
  budget_command: "node scripts/budget.mjs",
  protected_paths: "scripts/ci/setup.sh, .github/",
  ci_checks: "quality, tests",
  maintainers: "alice#77,bob#88",
  runs_on: "[self-hosted, linux]",
  ci_workflow: "Quality",
  node_version: "26.15.0",
};

test("the real case: the scratch repository's workflow at 96ce800 keeps its validation, setup, checks, notify, plan credential, caps and timeout", () => {
  const text = readFileSync(join(PLUGIN, "test/fixtures/scratch-96ce800.yml"), "utf8");
  const r = render({}, { text });
  // Every setting the file states stays; one the template gained since the file was written comes in at its default.
  assert.deepEqual(r.after.env, { ...r.before.env, PENDULUM_IMAGE_MAX_AGE_DAYS: "7", PENDULUM_PUBLISH_TRANSCRIPTS: "false", PENDULUM_MAX_OBJECTIVE_USD: "", PENDULUM_TIME_ZONE: "", PENDULUM_REGENERATE: "", PENDULUM_REVIEWER_HARNESS: "" });
  for (const [k, v] of Object.entries({
    PENDULUM_VALIDATION: "npm run check, npm test, npm run test:db",
    PENDULUM_SETUP: "scripts/ci/setup.sh",
    PENDULUM_CI_CHECKS: "quality",
    PENDULUM_PROTECTED_PATHS: "scripts/ci/setup.sh",
    PENDULUM_NOTIFY: "kirkmarple-clockgrove#318831919",
    PENDULUM_CREDENTIAL: "plan",
    PENDULUM_MAX_CONCURRENT: "2",
    PENDULUM_DAILY_USD: "50",
    PENDULUM_MAX_USD: "20",
    PENDULUM_TIMEOUT_MINUTES: "90",
    PENDULUM_SANDBOX: "vercel",
  }))
    assert.equal(r.after.env[k], v, k);
  assert.deepEqual(r.after.ids, [318831919]);
  assert.equal(r.after.ciWorkflow, "Quality");
  // The new template's jobs (the launch gate's tick output, the dequeued trigger) need this release's Action.
  assert.equal(r.after.action, `clockgrove/pendulum@${LATEST}`);
  assert.match(r.text, /types: \[labeled, ready_for_review, closed, dequeued\]/);
  assert.deepEqual(r.report, [
    `kept ${Object.keys(r.before.env).join(", ")}, launch gate maintainer ids, CI workflow`,
    `changed action "clockgrove/pendulum@v0.7.106" -> "clockgrove/pendulum@${LATEST}" (the newest release: the template is that release's); third-party actions actions/checkout v7 -> 3d3c42e5aac5 (v7.0.1), actions/upload-artifact v7 -> cf430e030ddb (v7.0.2) (the release's pins: the template is that release's)`,
    // A setting the template gained shows on a re-render at its default: the transcripts' choice (#490) among them.
    'new in this template PENDULUM_REVIEWER_HARNESS="", PENDULUM_MAX_OBJECTIVE_USD="", PENDULUM_PUBLISH_TRANSCRIPTS="false", PENDULUM_REGENERATE="", PENDULUM_TIME_ZONE="", PENDULUM_IMAGE_MAX_AGE_DAYS="7"',
  ]);
});

/** The scratch repository's workflow at 96ce800, with `edit` applied to its text. */
const scratch = (edit = (t) => t) => edit(readFileSync(join(PLUGIN, "test/fixtures/scratch-96ce800.yml"), "utf8"));
/** The env block's lines of a workflow's text. */
const envBlock = (text) => {
  const lines = text.split("\n");
  const start = lines.indexOf("env:") + 1;
  return lines.slice(start, start + lines.slice(start).findIndex((l) => /^\S/.test(l)));
};

test("#821: a re-render keeps each env line the file states, its inline comment and its place; a key the template gained comes in beside its neighbour", () => {
  const text = scratch((t) =>
    t
      .replace("  PENDULUM_MAX_CONCURRENT: 2\n", "  PENDULUM_MAX_CONCURRENT: 2 # two at a time: the runner's memory\n")
      .replace('  PENDULUM_AUTO_MERGE: "true"\n', '  PENDULUM_AUTO_MERGE: "true"\n  PENDULUM_REVIEW_POLICY: safety-only # the owner\'s call\n'),
  );
  const was = envBlock(text);
  const now = envBlock(render({}, { text }).text);
  const key = (l) => /^ {2}(\w+):/.exec(l)?.[1];
  const had = new Set(was.map(key));
  assert.deepEqual(now.filter((l) => had.has(key(l))), was);
  assert.equal(now[now.indexOf('  PENDULUM_AUTO_MERGE: "true"') + 1], "  PENDULUM_PUBLISH_TRANSCRIPTS: \"false\" # true: on a public repository the usage artifacts carry the agent's event stream and sessions readable by anyone signed in to GitHub; false seals them (docs/PRIVACY.md)");
});

test("#1227: --route local over an existing file leaves workflow_dispatch and issues its only triggers, and a re-render that moves the pin keeps the route", () => {
  const triggers = (text) => [Object.keys(parseYaml(text).on), parseYaml(text).env.PENDULUM_ROUTE];
  const local = render({ route: "local" }, { text: render({}).text }).text;
  assert.deepEqual(triggers(local), [["issues", "workflow_dispatch"], "local"]);
  assert.deepEqual(triggers(render({ action: "clockgrove/pendulum@v0.7.122" }, { text: local, actionPin: { sha: "a".repeat(40), tag: "v0.7.122" } }).text), [["issues", "workflow_dispatch"], "local"]);
});

test("#821: a file pinned to a commit stays pinned: --action's tag is written as its commit with the tag beside it on every uses: line, and the file's other workflow_run entries stay", () => {
  const sha = "a".repeat(40);
  const text = scratch((t) => t.replaceAll("clockgrove/pendulum@v0.7.106", `clockgrove/pendulum@${"b".repeat(40)} # v0.7.106`).replace("      - Quality\n", "      - Quality\n      - Browser\n      - Live\n"));
  // git ls-remote's answer for an annotated tag, a plain value: the peeled commit is the pin.
  assert.equal(tagCommit(`${"c".repeat(40)}\trefs/tags/v0.7.121\n${sha}\trefs/tags/v0.7.121^{}\n`, "v0.7.121"), sha);
  assert.equal(tagCommit("", "v0.7.121"), null);
  assert.throws(() => render({ action: "clockgrove/pendulum@v0.7.121" }, { text }), /has not been resolved/);
  const out = render({ action: "clockgrove/pendulum@v0.7.121" }, { text, actionPin: { sha, tag: "v0.7.121" } }).text;
  const pins = out.split("\n").filter((l) => /uses: clockgrove\/pendulum@/.test(l));
  assert.ok(pins.length > 5 && pins.every((l) => l.endsWith(`uses: clockgrove/pendulum@${sha} # v0.7.121`)), pins.join("\n"));
  assert.match(out, /\n {4}workflows:\n {6}- Quality\n {6}- Browser\n {6}- Live\n/);
});

test("#821: the issue_comment trigger admits owners, members and collaborators (and the pinned ids), never a past contributor", () => {
  for (const [job, route] of [["dispatch", {}], ["launch-gate", { sandbox: "vercel" }]]) {
    const lists = [...String(parseYaml(render({ maintainers: "dave#55", ...route }).text).jobs[job].if).matchAll(/fromJSON\('(\[[^']*\])'\)/g)].map((m) => JSON.parse(m[1])).filter((l) => l.some((x) => typeof x === "string"));
    assert.deepEqual(lists, [["OWNER", "MEMBER", "COLLABORATOR"]], job);
  }
});

test("--maintainers replaces or clears the file's PENDULUM_MAINTAINERS, and the gate and the env agree", () => {
  const first = render({ ...CUSTOM, sandbox: "vercel", maintainers: "dave#55" }, { notify: "kirk#1" });
  assert.equal(first.after.env.PENDULUM_MAINTAINERS, "dave#55");
  const r = render({ maintainers: "bob#66" }, { text: first.text });
  assert.equal(r.after.env.PENDULUM_MAINTAINERS, "bob#66");
  assert.deepEqual(r.after.ids, [1, 66]);
  assert.match(r.report.find((l) => l.startsWith("changed ")), /PENDULUM_MAINTAINERS "dave#55" -> "bob#66" \(--maintainers\)/);
  assert.ok(!r.report.find((l) => l.startsWith("kept ")).includes("PENDULUM_MAINTAINERS"));
  const cleared = render({ maintainers: "" }, { text: first.text });
  assert.equal(cleared.after.env.PENDULUM_MAINTAINERS, undefined);
  assert.deepEqual(cleared.after.ids, [1]);
  assert.ok(cleared.report.includes("dropped PENDULUM_MAINTAINERS (--maintainers)"));
  // A file without the line gets it from the flag, so the runtime trusts whom the gate lets through.
  const none = render({ maintainers: "erin#9" }, { text: first.text.replace("  PENDULUM_MAINTAINERS: dave#55\n", "") });
  assert.equal(none.after.env.PENDULUM_MAINTAINERS, "erin#9");
  assert.match(none.report.find((l) => l.startsWith("changed ")), /PENDULUM_MAINTAINERS \(none\) -> "erin#9" \(--maintainers\)/);
});

test("a credential or setup-only flag never lands in the workflow env; the file's own line stays", () => {
  const first = render({ ...CUSTOM });
  const edited = first.text.replace(/^env:\n/m, "env:\n  PENDULUM_APP_ID: ${{ secrets.PENDULUM_APP_ID }}\n  PENDULUM_APP_PRIVATE_KEY: ${{ secrets.PENDULUM_APP_PRIVATE_KEY }}\n");
  const r = render({ app_id: "123456", app_private_key: "-----BEGIN KEY-----x", repo: "o/n" }, { text: edited });
  assert.equal(r.after.env.PENDULUM_APP_ID, "${{ secrets.PENDULUM_APP_ID }}");
  assert.equal(r.after.env.PENDULUM_APP_PRIVATE_KEY, "${{ secrets.PENDULUM_APP_PRIVATE_KEY }}");
  assert.doesNotMatch(r.text, /123456|BEGIN KEY/);
});

test("#1432: a setting the template has no line for is written from its flag, on a first render and over a file", () => {
  const given = { effort: "high", reviewer_effort: "low", local_env: "GPU_CAPTURE", local_domains: "a.example b.example", local_max_concurrent: "16" };
  const want = { PENDULUM_EFFORT: "high", PENDULUM_REVIEWER_EFFORT: "low", PENDULUM_LOCAL_ENV: "GPU_CAPTURE", PENDULUM_LOCAL_DOMAINS: "a.example b.example", PENDULUM_LOCAL_MAX_CONCURRENT: "16" };
  const plain = render({ route: "local" });
  assert.deepEqual(render({ route: "local", ...given }).after.env, { ...plain.after.env, ...want });
  assert.deepEqual(render(given, { text: plain.text }).after.env, { ...plain.after.env, ...want });
});

test("#1432: a re-render keeps every setting the file states that the template does not write; a flag changes one and --name= clears one", () => {
  const text = render({ route: "local", effort: "high", local_domains: "a.example", local_env: "GPU_CAPTURE" }).text;
  const kept = render({ max_usd: "7" }, { text });
  assert.deepEqual(kept.after.env, { ...kept.before.env, PENDULUM_MAX_USD: "7" });
  const env = render({ local_domains: "b.example", local_env: "" }, { text }).after.env;
  assert.deepEqual([env.PENDULUM_EFFORT, env.PENDULUM_LOCAL_DOMAINS, env.PENDULUM_LOCAL_ENV], ["high", "b.example", undefined]);
});

test("#1432: a flag that names no setting is refused by name, and nothing is written", () => {
  assert.deepEqual(unknownFlags({ _: [], repo: "o/n", yes: "true", effort: "high", sandbox_vcpus: "4", local_env: "X", efort: "high", local_domain: "a" }, template), ["--efort", "--local-domain"]);
  const out = join(mkdtempSync(join(tmpdir(), "pendulum-setup-")), "pendulum.yml");
  const r = spawnSync(process.execPath, [join(PLUGIN, "scripts/setup.mjs"), "--repo", "o/n", "--apply", "workflow", "--efort", "high", "--out", out, "--yes"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(existsSync(out), false);
  // A sandbox's own setting without a sandbox would be left out of the render: refused too, unless the file or a flag has one.
  const sandboxFlags = { sandbox_idle_days: "3", sandbox_vcpus: "4", image_refresh: "nightly", image_daily_minutes: "30", image_max_age_days: "5", sweep_max_destroys: "2", max_usd: "7" };
  assert.deepEqual(sandboxOnlyFlags(sandboxFlags, sandboxFlags, template), ["--sandbox-idle-days", "--sandbox-vcpus", "--image-refresh", "--image-daily-minutes", "--image-max-age-days", "--sweep-max-destroys"]);
  assert.deepEqual(sandboxOnlyFlags(sandboxFlags, { ...sandboxFlags, sandbox: "vercel" }, template), []);
  const s = spawnSync(process.execPath, [join(PLUGIN, "scripts/setup.mjs"), "--repo", "o/n", "--apply", "workflow", "--sandbox-idle-days", "3", "--image-refresh", "nightly", "--out", out, "--yes"], { encoding: "utf8" });
  assert.equal(s.status, 1);
  assert.equal(existsSync(out), false);
});

test("setup's protection step: no merge queue on a user's repository, and a ruleset without one where GitHub refuses the rule", async () => {
  const { noQueueReason, protectionSteps } = await import("../scripts/setup.mjs");
  assert.equal(noQueueReason({ owner: { type: "User" } }), "GitHub offers no merge queue on a repository a user owns");
  assert.equal(noQueueReason({ owner: { type: "Organization" } }), null);
  const queueRefused = Object.assign(refusal(422), { message: "Validation Failed: merge_queue is not available" });
  /** The step with GitHub's answers: the repository, the `pendulum` ruleset's rules (`existing`), and a refused queue rule. */
  const run = async (ownerType, refuseQueue, queue = true, { priv = false, existing = null } = {}) => {
    const sent = [];
    const { value: note, error } = await stepsOf(protectionSteps({ owner: "o", name: "r", full: "o/r" }, { ciChecks: ["quality"], queue }), (step) => {
      if (step.read === "repo") return { default_branch: "main", private: priv, owner: { type: ownerType } };
      if (step.read === "rulesets") return existing ? [{ id: 7, name: "pendulum" }] : [];
      if (step.read === "ruleset" && step.id === 7) return { id: 7, rules: existing.map((type) => ({ type })) };
      if (step.write === "ruleset") {
        assert.deepEqual([step.branch, step.checks], ["main", ["quality"]]);
        sent.push(step.queue ? "queue" : "no-queue");
        if (refuseQueue && step.queue) throw queueRefused;
        return { id: 7 };
      }
      if (step.write === "squash") return sent.push("squash");
      throw noAnswer(step);
    });
    if (error) throw error;
    return { sent, note };
  };
  const user = await run("User", false);
  assert.deepEqual(user.sent, ["no-queue", "squash"], "a user's repository: one ruleset, no queue rule");
  assert.match(user.note, /no merge queue \(GitHub offers no merge queue on a repository a user owns; Pendulum runs on strict required checks\)/);
  const org = await run("Organization", false);
  assert.deepEqual(org.sent, ["queue", "squash"]);
  assert.match(org.note, /: merge queue, required checks quality/);
  const refused = await run("Organization", true, true, { priv: true });
  assert.deepEqual(refused.sent, ["queue", "no-queue", "squash"], "a private organization repository refused: tried with the queue, then made without it");
  assert.match(refused.note, /no merge queue \(GitHub refused a merge queue on this private repository: .*Validation Failed/);
  // GitHub offers a queue on every public organization repository: a 422 there is a real error, never a quiet fallback.
  await assert.rejects(run("Organization", true, true, { priv: false }), /Validation Failed/);
  // A queue stood before: a refusal now surfaces, and the working queue is not removed.
  await assert.rejects(run("Organization", true, true, { priv: true, existing: ["merge_queue", "required_status_checks"] }), /Validation Failed/);
  // A ruleset without a queue before: the private repository's refusal falls back as for a new one.
  assert.deepEqual((await run("Organization", true, true, { priv: true, existing: ["required_status_checks"] })).sent, ["queue", "no-queue", "squash"]);
  const kept = await run("Organization", false, true, { existing: ["merge_queue"] });
  assert.deepEqual(kept.sent, ["queue", "squash"], "an existing ruleset keeps its queue");
  const off = await run("Organization", false, false);
  assert.deepEqual(off.sent, ["no-queue", "squash"]);
  assert.match(off.note, /no merge queue \(--merge-queue false/);
});

test("setup's project step takes the board the workflow records only when it is this repository's, and names an id the workflow does not record yet", async () => {
  const { projectStepSteps } = await import("../scripts/setup.mjs");
  const { COLUMNS } = await import("../scripts/lib/github.mjs");
  const cols = { id: "F", options: COLUMNS.map((name) => ({ id: name, name })) };
  // This repository (R_1) has its own board, titled by setup; the workflow was copied from another repository and names
  // that one's board (linked to R_2), then a re-render keeps it.
  const boards = { PVT_theirs: { id: "PVT_theirs", title: "Pendulum: api", number: 1, field: cols, repositories: { nodes: [{ id: "R_2" }] } }, PVT_ours: { id: "PVT_ours", title: "Pendulum: app", number: 2, field: cols, repositories: { nodes: [{ id: "R_1" }] } } };
  const github = (step) => {
    if (step.read === "repo") return { default_branch: "main", owner: { type: "Organization" } };
    if (step.read === "board") return { node: boards[step.id] ?? null, repository: { id: "R_1" } };
    if (step.read === "projects") return { repository: { id: "R_1", projectsV2: { nodes: [boards.PVT_ours] } } };
    throw noAnswer(step);
  };
  const dir = mkdtempSync(join(tmpdir(), "proj-"));
  const outPath = join(dir, ".github", "workflows", "pendulum.yml");
  mkdirSync(dirname(outPath), { recursive: true });
  const repo = { owner: "o", name: "app", full: "o/app" };
  const step = async (opts) => (await stepsOf(projectStepSteps({ repo, explicit: {}, outPath, checkout: dir, ...opts }), github)).value;
  writeFileSync(outPath, "name: Pendulum\non: {}\nenv:\n  PENDULUM_PROJECT: PVT_theirs\njobs: {}\n");
  // With the workflow step: the id goes to the workflow through args, this repository's board, not the copied one.
  const args = { project: "PVT_theirs" };
  const withWorkflow = await step({ args, steps: ["project", "workflow"] });
  assert.match(withWorkflow, /project "Pendulum: app" already has/);
  assert.doesNotMatch(withWorkflow, /does not record/, "the workflow step records it");
  assert.equal(args.project, "PVT_ours");
  // Without it: the note says the workflow does not record the id yet, and how to record it.
  const alone = await step({ args: {}, steps: ["project"] });
  assert.match(alone, /the workflow does not record its id yet: run setup with --apply project,workflow, or set PENDULUM_PROJECT: PVT_ours in the env block of \.github\/workflows\/pendulum\.yml/);
  // Once recorded, nothing more to say.
  writeFileSync(outPath, "name: Pendulum\non: {}\nenv:\n  PENDULUM_PROJECT: PVT_ours\njobs: {}\n");
  assert.doesNotMatch(await step({ args: {}, steps: ["project"] }), /does not record/);
});

test("#1356: setup adds the Waiting column to a board made before it with every existing option's id, so no card loses its Status, and in COLUMNS order", async () => {
  const { projectSteps } = await import("../scripts/setup.mjs");
  const old = ["Queued", "Running", "In review", "Blocked", "Done", "Icebox"].map((name) => ({ id: `opt_${name}`, name, color: "GRAY", description: "" }));
  const board = { id: "PVT_ours", title: "Pendulum: app", number: 2, field: { id: "F", options: old }, repositories: { nodes: [{ id: "R_1" }] } };
  const github = (step) => {
    if (step.read === "repo") return { owner: { type: "Organization" } };
    if (step.read === "projects") return { repository: { id: "R_1", projectsV2: { nodes: [board] } } };
    if (step.write === "columns") return null;
    throw noAnswer(step);
  };
  const r = await stepsOf(projectSteps({ owner: "o", name: "app", full: "o/app" }), github);
  const write = r.asked.find((x) => x.write === "columns");
  assert.equal(write.field, "F");
  assert.equal(write.options, '{id: "opt_Queued", name: "Queued", color: GRAY, description: ""}, {name: "Waiting", color: PURPLE, description: ""}, {id: "opt_Running", name: "Running", color: GRAY, description: ""}, {id: "opt_In review", name: "In review", color: GRAY, description: ""}, {id: "opt_Blocked", name: "Blocked", color: GRAY, description: ""}, {id: "opt_Done", name: "Done", color: GRAY, description: ""}, {id: "opt_Icebox", name: "Icebox", color: GRAY, description: ""}');
  assert.equal(r.value.id, "PVT_ours");
});

test("findProject pages a recorded board's linked repositories until this one shows; a board not linked here is none", async () => {
  const { GitHubError, findProjectSteps } = await import("../scripts/lib/github.mjs");
  const repo = { owner: "o", name: "app" };
  const page = (ids, next) => ({ node: { id: "PVT_1", title: "Pendulum: app", repositories: { nodes: ids.map((id) => ({ id })), pageInfo: { hasNextPage: !!next, endCursor: next } } }, repository: { id: "R_1" } });
  const found = await stepsOf(findProjectSteps(repo, "PVT_1"), inOrder({ board: [page(["R_2"], "c1"), page(["R_1"], null)] }, (s) => s.read));
  assert.deepEqual([found.value?.repositoryId, found.asked.map((s) => s.after)], ["R_1", [null, "c1"]]);
  assert.equal((await stepsOf(findProjectSteps(repo, "PVT_1"), inOrder({ board: page(["R_2"], null) }, (s) => s.read))).value, null, "nothing else stands in");
  // No id recorded: the repository's board by title, else its owner's side; neither found is none.
  const listed = (nodes) => ({ repository: { id: "R_1", projectsV2: { nodes } } });
  assert.equal((await stepsOf(findProjectSteps(repo, ""), inOrder({ projects: listed([{ id: "P", title: "Pendulum: app" }]) }, (s) => s.read))).value.id, "P");
  const owner = await stepsOf(findProjectSteps(repo, ""), inOrder({ projects: listed([{ id: "X", title: "other" }]), "owner projects": { id: "Q" } }, (s) => s.read));
  assert.deepEqual(owner.value, { id: "Q", repositoryId: "R_1" });
  assert.equal((await stepsOf(findProjectSteps(repo, ""), inOrder({ projects: listed([]), "owner projects": refusal(502) }, (s) => s.read))).value, null, "an owner-side read that fails is no board");
  // #1980: GitHub shows a token that may not see the boards an empty list, and refuses only the owner's side.
  const refused = new GitHubError("graphql: m", 0, { errors: [{ type: "FORBIDDEN", message: "m" }] });
  assert.equal((await stepsOf(findProjectSteps(repo, ""), inOrder({ projects: listed([]), "owner projects": refused }, (s) => s.read))).error, refused);
});

test("the board read lists the closed cards not in Done in its first statuses query, and a refusal of that list leaves the statuses to a read of their own", async () => {
  const { boardSteps } = await import("../scripts/lib/github.mjs");
  const project = { id: "PVT_1" };
  const status = (n, name) => ({ number: n, projectItems: { nodes: [{ project: { id: "PVT_other" }, fieldValueByName: { name: "Done" } }, { project: { id: "PVT_1" }, fieldValueByName: name ? { name } : null }] } });
  const statuses = (step) => ({ repository: Object.fromEntries(step.numbers.map((n, j) => [`i${j}`, status(n, n === 3 ? null : "Queued")])) });
  const item = (n, more = {}) => ({ id: `PVTI_${n}`, fieldValueByName: { name: "Queued" }, content: { number: n, closedAt: "2026-12-04T07:40:23Z", repository: { nameWithOwner: "o/app" }, labels: { nodes: [{ name: "P1" }, { name: "pendulum:local" }] }, ...more } });
  const withBoard = (step) => ({ ...statuses(step), board: { items: { nodes: [item(793), { id: "PVTI_draft", fieldValueByName: null, content: {} }] } } });
  const numbers = Array.from({ length: 30 }, (_, i) => i + 1);

  // Thirty Objectives: two statuses reads; only the first carries the list, so the list costs no call of its own.
  const both = await stepsOf(boardSteps(project, numbers, { closed: true }), (step) => (step.closed ? withBoard(step) : statuses(step)));
  assert.deepEqual(both.asked.map((s) => [s.numbers.length, s.closed]), [[25, true], [5, false]]);
  assert.deepEqual([both.value.cards[1], both.value.cards[3], both.value.cards[30], Object.keys(both.value.cards).length], ["Queued", null, "Queued", 30]);
  assert.deepEqual(both.value.closed, [{ itemId: "PVTI_793", number: 793, repo: "o/app", status: "Queued", closedAt: "2026-12-04T07:40:23Z", labels: ["P1", "pendulum:local"] }], "a card with no issue behind it is left out");

  // No Objective open: the list alone, one read.
  const alone = await stepsOf(boardSteps(project, [], { closed: true }), (step) => ({ board: withBoard(step).board }));
  assert.deepEqual([alone.asked.map((s) => [s.numbers.length, s.closed]), alone.value.closed.map((c) => c.number)], [[[0, true]], [793]]);
  // Not asked for: the reads stay as they were, and none with no Objective.
  const plain = await stepsOf(boardSteps(project, numbers.slice(0, 2)), statuses);
  assert.deepEqual([plain.asked.map((s) => s.closed), plain.value.closed], [[false], null]);
  assert.deepEqual((await stepsOf(boardSteps(project, []), statuses)).asked, []);

  // A host whose Projects refuse the filter: the statuses are read alone and the list is none.
  const refused = await stepsOf(boardSteps(project, numbers.slice(0, 2), { closed: true }), inOrder({ true: refusal(400), false: statuses }, (s) => String(s.closed)));
  assert.deepEqual([refused.asked.map((s) => s.closed), refused.value.cards, refused.value.closed], [[true, false], { 1: "Queued", 2: "Queued" }, null]);
  assert.deepEqual((await stepsOf(boardSteps(project, [], { closed: true }), inOrder({ true: refusal(400) }, (s) => String(s.closed)))).value, { cards: {}, closed: null });
  // A passing failure fails the statuses as before: no second read.
  const passing = await stepsOf(boardSteps(project, numbers.slice(0, 2), { closed: true }), inOrder({ true: refusal(502) }, (s) => String(s.closed)));
  assert.deepEqual([passing.error?.status, passing.asked.length], [502, 1]);
});

test("setup's project step skips the board on a repository a user owns: no GitHub App can move its cards (#199)", async () => {
  const { projectSteps } = await import("../scripts/setup.mjs");
  const { value, asked } = await stepsOf(projectSteps({ owner: "me", name: "app", full: "me/app" }), inOrder({ repo: { default_branch: "main", owner: { type: "User" } } }, (s) => s.read));
  assert.equal(value.id, null);
  assert.match(value.note, /^skipped: a repository a user owns gets no board/);
  assert.deepEqual(asked, [{ read: "repo" }], "no project query or mutation");
});

test("setup pins the latest release, never one older than this plugin", async () => {
  const { releasePin } = await import("../scripts/setup.mjs");
  const { PENDULUM_VERSION } = await import("../scripts/lib/inputs.mjs");
  assert.equal(releasePin("v0.10.4", "0.10.4"), "v0.10.4");
  assert.equal(releasePin("v0.10.200", "0.10.123"), "v0.10.200", "a later release than this plugin");
  assert.equal(releasePin(null), `v${PENDULUM_VERSION}`, "offline: this plugin's own version");
  assert.equal(releasePin("v0.10.4-rc.1"), `v${PENDULUM_VERSION}`, "never one older than this plugin");
  // #1413: a pre-release plugin renders its own workflow, so it pins itself while the latest release is the one before.
  assert.equal(releasePin("v0.10.123", "1.0.0-rc.1"), "v1.0.0-rc.1");
  assert.equal(releasePin("v1.0.0-rc.2", "1.0.0-rc.1"), "v1.0.0-rc.2");
  assert.equal(releasePin("v1.0.0", "1.0.0-rc.1"), "v1.0.0");
});

test("#1413: a re-render moves a pin older than the newest release on, by semver; doctor reads a pre-release pin as a release", async () => {
  const { workflowAction } = await import("../scripts/setup.mjs");
  const { pinnedRelease, pluginVersionCheck } = await import("../scripts/doctor.mjs");
  const act = (had, latest, actionTag) => workflowAction({ explicit: {}, before: { action: `clockgrove/pendulum@${had}`, ...(actionTag ? { actionTag } : {}) }, latest });
  assert.equal(act("v0.10.123", "v1.0.0-rc.1"), "clockgrove/pendulum@v1.0.0-rc.1");
  assert.equal(act("v1.0.0-rc.1", "v1.0.0"), "clockgrove/pendulum@v1.0.0");
  assert.equal(act("v1.0.0-rc.2", "v1.0.0-rc.10"), "clockgrove/pendulum@v1.0.0-rc.10");
  assert.equal(act("v1.0.0", "v1.0.0-rc.1"), "clockgrove/pendulum@v1.0.0", "a newer pin stays");
  assert.equal(act("v0", "v1.0.0-rc.1"), "clockgrove/pendulum@v1.0.0-rc.1", "a floating tag of an older line moves on");
  assert.equal(act("a".repeat(40), "v1.0.0-rc.1", "v0.10.123"), "clockgrove/pendulum@v1.0.0-rc.1", "a commit pin by the tag beside it");
  const wf = (ref) => `jobs:\n  a:\n    steps:\n      - uses: clockgrove/pendulum@${ref}\n`;
  assert.equal(pinnedRelease(wf("v1.0.0-rc.1")), "1.0.0-rc.1");
  assert.equal(pluginVersionCheck(wf("v1.0.0-rc.1"), "0.10.123").status, "WARN", "a plugin older than an rc pin");
  assert.equal(pluginVersionCheck(wf("v1.0.0-rc.1"), "1.0.0-rc.1").status, "PASS");
  assert.equal(pluginVersionCheck(wf("v1.0.0"), "1.0.0-rc.1").status, "WARN", "an rc plugin is older than its release");
  // #1441: a commit pin whose comment names a later version than the commit's own, read by the plugin at that commit.
  const sha = "a".repeat(40);
  assert.equal(pluginVersionCheck(wf(`${sha} # v1.0.0-rc.2-rc.1`), "1.0.0-rc.2", () => sha).status, "PASS");
  assert.equal(pluginVersionCheck(wf(`${sha} # v1.0.0-rc.3`), "1.0.0-rc.2", () => "b".repeat(40)).status, "WARN");
});

test("every action the rendered workflow (both routes), the Action and this repository's workflows call is pinned: Pendulum to a release tag, any other to a full commit SHA with its version beside it, in a file Dependabot updates", () => {
  const ROOT = join(PLUGIN, "..");
  const workflows = readdirSync(join(ROOT, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).map((f) => [`.github/workflows/${f}`, readFileSync(join(ROOT, ".github", "workflows", f), "utf8")]);
  const files = [["rendered, runner route", render({}).text], ["rendered, sandbox route", render({ sandbox: "vercel" }).text], ["action.yml", readFileSync(join(ROOT, "action.yml"), "utf8")], ...workflows];
  let thirdParty = 0;
  for (const [name, text] of files) {
    for (const uses of usesOf(parseYaml(text))) {
      if (uses.startsWith("./")) continue;
      if (uses.startsWith("clockgrove/pendulum@")) {
        assert.equal(uses, `clockgrove/pendulum@${LATEST}`, name);
        continue;
      }
      thirdParty++;
      assert.match(uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name}: ${uses}`);
      assert.ok(text.split("\n").some((l) => /^\s*(-\s+)?uses:\s*(\S+)\s+#\s+v\d+\.\d+\.\d+\s*$/.exec(l)?.[2] === uses), `${name}: ${uses} has no "# vX.Y.Z" beside it`);
    }
  }
  assert.ok(thirdParty >= 10, `${thirdParty} third-party actions read`);
  // Dependabot reads action.yml and .github/workflows from "/", and every YAML file directly in any other directory.
  const actions = parseYaml(readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8")).updates.filter((u) => u["package-ecosystem"] === "github-actions");
  const dirs = new Set(actions.flatMap((u) => u.directories || [u.directory]));
  assert.ok(dirs.has("/") && dirs.has("/plugin"), JSON.stringify([...dirs]));
});

test("#1375: Dependabot's auto-merge leaves every runtime dependency's update for a person's review: the npm directories it updates under plugin/ are the workflow's RUNTIME_DEPS", () => {
  const ROOT = join(PLUGIN, "..");
  const step = parseYaml(readFileSync(join(ROOT, ".github", "workflows", "dependabot-automerge.yml"), "utf8")).jobs.automerge.steps.find((s) => s.env?.RUNTIME_DEPS);
  const runtime = parseYaml(readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8")).updates.filter((u) => u["package-ecosystem"] !== "github-actions").flatMap((u) => u.directories || [u.directory]).filter((d) => d.startsWith("/plugin/"));
  assert.deepEqual(runtime.map((d) => `${d.slice(1)}/`), [step.env.RUNTIME_DEPS]);
  assert.ok(Object.keys(JSON.parse(readFileSync(join(ROOT, step.env.RUNTIME_DEPS, "package.json"), "utf8")).dependencies).length > 0, "it holds runtime dependencies");
});

test("#1293: the reviewer's model and effort belong to the reviewer harness when one is set, else the work harness; a re-render drops them only when that harness moves", () => {
  const env = { PENDULUM_HARNESS: "claude", PENDULUM_MODEL: "claude-opus-5-5", PENDULUM_REVIEWER_MODEL: "claude-fable-5-2", PENDULUM_REVIEWER_EFFORT: "xhigh" };
  const before = { env };
  const kept = (b, explicit) => keptArgs(b, explicit, template);
  assert.equal(kept(before, {}).reviewer_model, "claude-fable-5-2");
  // --reviewer-harness codex moves the reviewer: setup's Claude reviewer model would Block every review on Codex.
  const toCodex = kept(before, { reviewer_harness: "codex" });
  assert.deepEqual([toCodex.reviewer_model, toCodex.model], [undefined, "claude-opus-5-5"]);
  // A reviewer harness set: --harness moves only the work's models; the reviewer's stay with their harness.
  const own = { env: { ...env, PENDULUM_REVIEWER_HARNESS: "codex", PENDULUM_REVIEWER_MODEL: "gpt-6.3-astra" } };
  const moved = kept(own, { harness: "copilot" });
  assert.deepEqual([moved.reviewer_model, moved.model], ["gpt-6.3-astra", undefined]);
  // An unset or empty harness is the default one: naming it moves nothing.
  const bare = { env: { PENDULUM_REVIEWER_MODEL: "claude-fable-5-2" } };
  assert.equal(kept(bare, { harness: "claude" }).reviewer_model, "claude-fable-5-2");
  assert.equal(kept(bare, { reviewer_harness: "claude" }).reviewer_model, "claude-fable-5-2");
  assert.equal(kept(before, { harness: "" }).reviewer_model, "claude-fable-5-2");
  // Clearing the reviewer harness hands the reviewer back to the work harness: its model goes.
  assert.equal(kept(own, { reviewer_harness: "" }).reviewer_model, undefined);
  // The full re-render: the file's reviewer model and its hand-written effort line go, and the report says why.
  const text = render({ reviewer_model: "claude-fable-5-2" }).text.replace("  PENDULUM_REVIEWER_HARNESS:", "  PENDULUM_REVIEWER_EFFORT: xhigh\n  PENDULUM_REVIEWER_HARNESS:");
  const out = render({ reviewer_harness: "codex" }, { text });
  assert.equal(out.after.env.PENDULUM_REVIEWER_HARNESS, "codex");
  assert.ok(!out.after.env.PENDULUM_REVIEWER_MODEL, "no Claude reviewer model beside the Codex reviewer");
  assert.ok(!Object.hasOwn(out.after.env, "PENDULUM_REVIEWER_EFFORT"));
  assert.ok(out.report.some((l) => /PENDULUM_REVIEWER_MODEL "claude-fable-5-2" -> "".*the reviewer's harness moved/.test(l)), out.report.join("\n"));
});
