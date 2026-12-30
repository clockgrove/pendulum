// A newcomer's first setup (#470): the first-run preset's settings in the rendered workflow, the required checks setup
// takes when none are given, and the default-token step, which makes the repository's default GITHUB_TOKEN read-only
// on consent. Each decision is given GitHub's answers as plain values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ciRunner, ciTokenRow, defaultTokenRow, doctorFooter, jobsOf } from "../scripts/doctor.mjs";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { workflowReader } from "../scripts/lib/workflows.mjs";
import { parseYaml } from "../scripts/lib/yaml.mjs";
import { DEFAULT_TOKEN_STEP, asksWrite, defaultTokenBody, defaultTokenJobs, defaultTokenReach, defaultTokenStateOf, keptArgs, pickRunner, protectionChecksOf, setupSteps, tokenSettingError, withPreset, workflowSettings, workflowText } from "../scripts/setup.mjs";

const REPO = { owner: "acme", name: "widgets", full: "acme/widgets" };
const template = readFileSync(join(import.meta.dirname, "..", "workflow-template.yml"), "utf8");

const CI = "on: [pull_request, merge_group]\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        node: [20, 22]\n    steps:\n      - run: npm test\n  lint:\n    name: Lint\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint\n  shared:\n    uses: ./.github/workflows/checks.yml\n";
const RELEASE =
  "on:\n  push:\n    tags: ['v*']\njobs:\n  build:\n    runs-on: ubuntu-latest\n    permissions: { contents: read }\n    steps:\n      - run: npm pack\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n      - run: gh release create\n  deploy:\n    uses: ./.github/workflows/deploy.yml\n";
const DEPLOY = "on:\n  workflow_call:\npermissions:\n  contents: write\njobs:\n  ship:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./ship.sh\n";

/** setup --apply workflow's first render (no file yet) of the command line `explicit`: the rendered env block. */
function rendered(explicit, env = {}) {
  const args = { ...keptArgs(null, explicit, template), ...explicit };
  return workflowSettings(workflowText({ template, inputs: resolveInputs({ args, env }), args, explicit, before: null, latest: "v0.10.1", notify: "", runsOn: pickRunner(args.runs_on, {}, {}).runsOn, ciWorkflow: "CI", defaultBranch: "main" })).env;
}

/** Workflow files as read: each path to its parsed text, or to the HTTP status its read failed with. */
const files = (entries) => new Map(Object.entries(entries).map(([path, v]) => [path, typeof v === "number" ? { error: { status: v } } : { doc: parseYaml(v) }]));

test("--preset first-run renders max_usd 5, max_concurrent 1 and auto-merge off; a flag beside it wins", () => {
  const env = rendered(withPreset({ preset: "first-run" }));
  assert.deepEqual([env.PENDULUM_MAX_USD, env.PENDULUM_MAX_CONCURRENT, env.PENDULUM_AUTO_MERGE], ["5", "1", "false"]);
  assert.equal(rendered(withPreset({ preset: "first-run", max_usd: "8" })).PENDULUM_MAX_USD, "8");
});

test("#1646: setup writes a worker or sub-agent model only as the owner gave it, so an unset one follows Pendulum's default", () => {
  const models = (explicit, env) => (({ PENDULUM_MODEL, PENDULUM_SUBAGENT_MODEL }) => [PENDULUM_MODEL, PENDULUM_SUBAGENT_MODEL])(rendered(explicit, env));
  assert.deepEqual(models({}), ["", ""]);
  assert.deepEqual(models({ harness: "codex" }), ["", ""]);
  assert.deepEqual(models({}, { PENDULUM_MODEL: "claude-shell", PENDULUM_SUBAGENT_MODEL: "claude-shell" }), ["", ""], "a local loop's own models are this machine's, not the repository's");
  assert.deepEqual(models({ model: "claude-x", subagent_model: "claude-y" }), ["claude-x", "claude-y"]);
});

test("#1850: the matrix check selects its runner and an ordinary job cannot report a called job", () => {
  const jobs = jobsOf({ jobs: {
    test: { name: "Test", "runs-on": "ubuntu-22.04" },
    build: { name: "Build (node ${{ matrix.node }})", strategy: { matrix: { node: [22, 24] } }, "runs-on": "ubuntu-24.04" },
  } });
  assert.equal(ciRunner({ found: true, jobs }, { checks: ["Test / lint", "Build (node 22)"] }).runner, jobs[1].runner);
});

test("#1850: a job named only by an expression is no maker of an App's check", () => {
  const jobs = jobsOf({ jobs: {
    test: { name: "Test", "runs-on": "ubuntu-22.04" },
    release: { name: "${{ matrix.target }}", strategy: { matrix: { target: ["a", "b"] } }, "runs-on": "ubuntu-24.04" },
  } });
  assert.equal(ciRunner({ found: true, jobs }, { checks: ["Vercel"] }).runner, jobs[0].runner);
});

test("required checks: a candidate from a passed pull request is never applied on its own, and nothing inferred reaches the workflow file", () => {
  const none = { ciChecks: [] };
  assert.deepEqual(protectionChecksOf({ explicit: {}, inputs: none, required: [] }), { checks: [], from: "" }, "no checks named and none required: none applied");
  assert.deepEqual(protectionChecksOf({ explicit: {}, inputs: none, required: ["test"] }), { checks: ["test"], from: "the default branch's required checks, kept" });
  assert.deepEqual(protectionChecksOf({ explicit: {}, inputs: { ciChecks: ["lint"] }, required: ["test"] }).checks, ["lint"], "the workflow file's over the branch's");
  assert.deepEqual(protectionChecksOf({ explicit: { ci_checks: "" }, inputs: none, required: ["test"] }), { checks: [], from: "--ci-checks= clears them" });
  // A first render never writes inferred names: PENDULUM_CI_CHECKS stays empty, so the runtime reads the live ruleset.
  assert.equal(rendered({}).PENDULUM_CI_CHECKS, "");
});

test("#1914: the token checks read all listed workflow files with one tree request", async () => {
  const entries = [
    { name: "ci.yml", object: { text: CI } },
    { name: "deploy.yml", object: { text: DEPLOY } },
    { name: "release.yml", object: { text: RELEASE } },
    { name: "broken.yml", object: { text: "on: [" } },
    { name: "cut.yml", object: { text: CI, isTruncated: true } },
    { name: "binary.yml", object: { text: null } },
  ];
  let reads = 0;
  const workflows = workflowReader(() => {
    reads++;
    return { repository: { object: { entries } } };
  });
  const path = (name) => `.github/workflows/${name}`;
  assert.equal((await workflows.listed([])).size, 0);
  assert.equal((await workflows.listed([{ path: "dynamic/scan" }])).size, 0);
  assert.equal(reads, 0);
  const listed = entries.map((e) => ({ path: path(e.name) }));
  const [files, ci] = await Promise.all([workflows.listed([...listed, { path: path("gone.yml") }]), workflows.file(path("ci.yml"))]);
  assert.equal(files.get(path("ci.yml")), ci);
  assert.equal(reads, 1);
  const state = defaultTokenStateOf({}, files);
  assert.deepEqual(state.offBranch, [path("gone.yml")]);
  assert.deepEqual(state.unread, [path("broken.yml"), path("cut.yml"), path("binary.yml")]);
  assert.equal(state.relies[0].jobs.find((j) => j.calls)?.writes, true);
  assert.equal(ciTokenRow(files, true).status, "FAIL");
  const refused = workflowReader(() => Promise.reject(Object.assign(new Error(), { status: 404 })));
  const failed = await refused.listed(listed);
  assert.deepEqual(defaultTokenStateOf({}, failed).unread, listed.map((w) => w.path));
  assert.equal(ciTokenRow(failed, true).status, "FAIL");
  // A head GitHub does not show is no repository without workflows.
  const unseen = await workflowReader(() => ({ repository: { isEmpty: false, head: null, object: null } })).listed(listed);
  assert.equal(ciTokenRow(unseen, true).status, "FAIL");
});

test("#556: doctor's ci token row FAILs a pull_request or merge_group workflow that grants any scope write, or write-all, at the top or on a job, naming each grant; read, none, read-all and {} pass", () => {
  const scopes = ["id-token", "packages", "checks", "statuses", "deployments", "security-events", "pages", "attestations", "discussions", "repository-projects", "a-scope-github-adds-later"];
  const flow = (top, job) => `on: [pull_request, merge_group]\npermissions: ${top}\njobs:\n  test:\n    runs-on: ubuntu-latest\n    permissions: ${job}\n    steps:\n      - run: npm test\n`;
  const clean = {
    ".github/workflows/read.yml": flow("{contents: read, id-token: none, packages: read}", "{}"),
    ".github/workflows/none.yml": flow("{}", "{contents: none, checks: read}"),
  };
  const all = {
    ...Object.fromEntries(scopes.flatMap((s) => [[`.github/workflows/top-${s}.yml`, flow(`{contents: read, ${s}: write}`, "{}")], [`.github/workflows/job-${s}.yml`, flow("{}", `{contents: read, ${s}: write}`)]])),
    ".github/workflows/top-all.yml": flow("write-all", "read-all"),
    ".github/workflows/job-all.yml": flow("read-all", "write-all"),
    ...clean,
  };
  const row = ciTokenRow(files(all), true);
  assert.equal(row.status, "FAIL");
  const named = row.detail.replace(/^branch code would run with a token that can write: /, "").split("; ").sort();
  const expected = [...scopes.flatMap((s) => [`.github/workflows/top-${s}.yml (top-level permissions grant ${s}: write)`, `.github/workflows/job-${s}.yml job test (permissions grant ${s}: write)`]), ".github/workflows/top-all.yml (top-level permissions grant write-all)", ".github/workflows/job-all.yml job test (permissions grant write-all)"].sort();
  assert.deepEqual(named, expected, "every grant named, and neither read-only workflow");
  assert.match(row.fix, /no scope at `write` and no `write-all`/);
  assert.equal(ciTokenRow(files(clean), true).status, "PASS");
});

test("the default-token step: it names who gets a read-only token, a called workflow that asks for write, those left alone and those off the default branch; only when named; the change sets read and doctor's row passes", () => {
  assert.equal(defaultTokenRow({ default_workflow_permissions: "write" }).status, "FAIL");
  assert.match(defaultTokenRow({ default_workflow_permissions: "write" }).fix, /--apply default-token/);

  const state = defaultTokenStateOf({ default_workflow_permissions: "write", can_approve_pull_request_reviews: false }, files({ ".github/workflows/ci.yml": CI, ".github/workflows/release.yml": RELEASE, ".github/workflows/deploy.yml": DEPLOY, ".github/workflows/old.yml": 404, ".github/workflows/broken.yml": 403 }));
  const reach = defaultTokenReach(state);
  assert.match(reach, /get a read-only token: \.github\/workflows\/release\.yml \(jobs publish; deploy, which calls \.github\/workflows\/deploy\.yml, which asks for write: on a read-only default it cannot get it and the run fails\)/);
  assert.match(reach, /left alone \(they set their own permissions:\): \.github\/workflows\/ci\.yml(;|$)/);
  assert.match(reach, /reusable \(on: workflow_call\), which run with their caller's token: \.github\/workflows\/deploy\.yml/);
  assert.match(reach, /not on the default branch: \.github\/workflows\/old\.yml; they run from other branches, which also get the read-only default; check them by hand/);
  assert.match(reach, /could not read \.github\/workflows\/broken\.yml: check them by hand/);

  // A plain setup (every step `all` runs) never runs the step.
  assert.ok(!setupSteps([]).includes(DEFAULT_TOKEN_STEP) && !setupSteps(["--apply", "all"]).includes(DEFAULT_TOKEN_STEP));

  // Consent: read, keeping the approval setting as it was; doctor's row then passes. Already read-only: nothing is sent.
  assert.deepEqual(defaultTokenBody(state), { default_workflow_permissions: "read", can_approve_pull_request_reviews: false });
  assert.equal(defaultTokenRow({ default_workflow_permissions: "read" }).status, "PASS");
  assert.equal(defaultTokenBody({ current: "read" }), null);
});

test("the default-token step: a refusal of the setting names the fix and the step runs after the workflow step; a GET without can_approve sends only the default", () => {
  for (const [status, want] of [
    [403, /^the default workflow token was not changed: it needs a gh login that administers acme\/widgets \(classic `repo` scope or fine-grained Administration: write\) \(HTTP 403\)$/],
    [404, /needs a gh login that administers acme\/widgets .*\(HTTP 404\)$/],
    [409, /your organization or enterprise sets this; ask an owner \(HTTP 409\)$/],
  ]) {
    assert.match(tokenSettingError({ status }, REPO, "the default workflow token was not changed").message, want);
  }
  const other = { status: 500 };
  assert.equal(tokenSettingError(other, REPO, "x"), other, "any other failure as it was");
  assert.deepEqual(setupSteps(["--apply", "default-token,workflow"]), ["workflow", DEFAULT_TOKEN_STEP]);
  assert.deepEqual(defaultTokenBody({ current: "write", canApprove: undefined }), { default_workflow_permissions: "read" });
});

test("the default-token step lists a workflow on push and workflow_call with its own permissions in both roles", () => {
  const both = "on:\n  push:\n  workflow_call:\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n";
  const st = defaultTokenStateOf({ default_workflow_permissions: "write" }, files({ ".github/workflows/both.yml": both, ".github/workflows/deploy.yml": DEPLOY }));
  assert.deepEqual(st.own, [".github/workflows/both.yml"], "on push, its own permissions: left alone");
  assert.deepEqual(st.reusable.sort(), [".github/workflows/both.yml", ".github/workflows/deploy.yml"], "called, its caller's token");
});

test("defaultTokenJobs and asksWrite: an empty mapping and write-all are permissions of the file's own; defaultTokenStateOf sorts a 404 and an unreadable file apart", () => {
  assert.deepEqual(defaultTokenJobs({ permissions: {}, jobs: { a: {} } }), [], "permissions: {} is the file's own (none)");
  assert.deepEqual(defaultTokenJobs({ permissions: "write-all", jobs: { a: {} } }), [], "write-all is the file's own");
  assert.deepEqual(defaultTokenJobs({ jobs: { a: {}, b: { permissions: {} }, c: { permissions: "read-all" } } }), ["a"]);
  assert.deepEqual(defaultTokenJobs({}), []);
  assert.equal(asksWrite("write-all"), true);
  assert.equal(asksWrite("read-all"), false);
  assert.equal(asksWrite({}), false);
  assert.equal(asksWrite({ contents: "read", "id-token": "write" }), true);
  const st = defaultTokenStateOf({ default_workflow_permissions: "write" }, new Map([...files({ ".github/workflows/ci.yml": CI, ".github/workflows/gone.yml": 404 }), [".github/workflows/bad.yml", { error: new Error("not YAML") }]]));
  assert.equal(st.current, "write");
  assert.equal(st.canApprove, undefined);
  assert.deepEqual(st.offBranch, [".github/workflows/gone.yml"]);
  assert.deepEqual(st.unread, [".github/workflows/bad.yml"]);
  assert.deepEqual(st.own, [".github/workflows/ci.yml"]);
  assert.deepEqual(st.relies, []);
});

test("doctor's last line names --apply default-token when the default workflow token FAILs, since setup's all leaves it out", () => {
  const fail = (name) => ({ name, status: "FAIL" });
  assert.match(doctorFooter([fail("default workflow token")], REPO), /--apply default-token/);
  assert.doesNotMatch(doctorFooter([fail("merge queue")], REPO), /default-token/);
  assert.equal(doctorFooter([{ name: "x", status: "PASS" }], REPO), "\nready\n");
});
