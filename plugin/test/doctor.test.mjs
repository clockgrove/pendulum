import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setupFilesCheck, commandCheck, jobRepositoryChecks, stageScripts, actionsReadCheck, ciSplitCheck, sameOnPrAndQueue, credentialChecks, issuesWriteCheck, localTokenRow, loggedJob, dependenciesVerdict, doctorArgs, expressionShape, githubChecks, jobTokenCheck, linuxRunner, mergeTickCheck, namedTestChecks, nodeCheck, ownedTickCheck, reviewGuardCheck, boardRow, srtCheck, srtVersion, waitingLabelRow, workflowJobDiffs, workflowText, LFS_FETCH_WARN_BYTES, lfsFetchCheck } from "../scripts/doctor.mjs";
import { workflowReader } from "../scripts/lib/workflows.mjs";
import { parseYaml } from "../scripts/lib/yaml.mjs";
import { POINTER_HEAD, defaultFetch, lfsVersion } from "../scripts/lib/lfs.mjs";
import { log, logTo, resolveInputs } from "../scripts/lib/inputs.mjs";
import { COLUMNS, GitHubError } from "../scripts/lib/github.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

const repo = { full: "o/r", owner: "o", name: "r" };
const wf = (pin) => `on: issues\njobs:\n  work:\n    steps:\n      - uses: clockgrove/pendulum@${pin}\n`;
function clone(text) {
  const root = mkdtempSync(join(tmpdir(), "doctor-"));
  if (text !== null) {
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(join(root, ".github", "workflows", "pendulum.yml"), text);
  }
  return root;
}

test("#1933 the job defers script and attribute checks on a stale clone to the fetch", async () => {
  const checkout = clone(null);
  const git = (...args) => execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(checkout, "package.json"), "{}");
  writeFileSync(join(checkout, ".gitattributes"), "package.json pendulum-check=old pendulum-generated\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const inputs = { ...resolveInputs({ env: {} }), validation: ["npm run verify"], setup: "npm run prepare", regenerate: "npm run generate", pathChecks: "new: npm run unit" };
  const rows = await jobRepositoryChecks({ inputs, checkout });
  assert.deepEqual(rows.filter((r) => r.status === "FAIL").map((r) => r.name), []);
  assert.equal((await commandCheck("validation", inputs.validation[0], { checkout })).status, "FAIL");
});

test("#1933 doctor leaves a selector it cannot resolve to the package manager", async () => {
  const checkout = clone(null);
  mkdirSync(join(checkout, "modules", "core"), { recursive: true });
  writeFileSync(join(checkout, "pnpm-workspace.yaml"), "packages: ['modules/*']");
  writeFileSync(join(checkout, "modules", "core", "package.json"), JSON.stringify({ name: "@scope/core", scripts: { unit: "true" } }));
  const row = await commandCheck("validation", "pnpm --filter core run unit", { checkout });
  assert.notEqual(row.status, "FAIL");
});

function scriptTrees() {
  return {
    base: "base", trunk: "base", expected: () => "branch", updateOwed: () => true,
    git: ([cmd]) => ({ code: 0, stdout: cmd === "ls-tree" ? ".gitattributes\0output\0" : "output\0pendulum-generated\0set\0output\0pendulum-check\0unit\0" }),
    treeIo: (rev) => ({
      isFile: (path) => path === "package.json",
      read: (path) => path === "package.json" ? JSON.stringify({ scripts: rev === "base" ? { verify: "true" } : {} }) : null,
    }),
  };
}

const checkedScripts = (inputs) => stageScripts({ pathChecks: "unit: true", ...inputs }, scriptTrees(), { block: () => {}, finish: () => {} }, tmpdir());

test("#1933 a directory created during install needs no script verdict or merge", async () => {
  const scripts = await checkedScripts({ validation: ["pnpm --dir generated run x"] });
  assert.equal(scripts?.behind, false);
});

test("#1933 a setup that names a folder needs no protected path for it", async () => {
  const io = { read: () => null, link: () => null, list: () => [], exists: () => true, isFile: () => false };
  const rows = await setupFilesCheck({ inputs: { setup: "pip install -e ./backend" }, checkout: tmpdir(), list: [], io });
  assert.deepEqual(rows.filter((r) => r.status === "FAIL"), []);
});

test("#1933 a branch that holds the whole base and took the script out owes no update", async () => {
  const scripts = await stageScripts({ pathChecks: "unit: true", validation: ["npm run verify"] }, { ...scriptTrees(), updateOwed: () => false }, {}, tmpdir());
  assert.equal(scripts?.behind, false);
});

test("#1933 a regeneration script supplied by the fetched base needs an update", async () => {
  const scripts = await checkedScripts({ regenerate: "npm run verify" });
  assert.equal(scripts?.behind, true);
});

test("#1933 a path check script supplied by the fetched base needs an update", async () => {
  const scripts = await checkedScripts({ pathChecks: "unit: npm run verify" });
  assert.equal(scripts?.behind, true);
});

test("#1933 the fetched attributes still reject an undeclared check", async () => {
  assert.equal(await checkedScripts({ pathChecks: "other: npm run verify" }), null);
});

test("#1933 an update supplies the local setup script before setup runs", async () => {
  const scripts = await checkedScripts({ setup: "npm run verify" });
  assert.equal(scripts?.setup, true);
});

test("#1871: doctor warns with a fix for fixed globs and recursive scripts and accepts a plain runner", async () => {
  const scripts = { files: "node --test test/*.test.mjs", all: "pnpm -r run test", plain: "vitest run", test: "pnpm -r run check" };
  const read = () => JSON.stringify({ scripts });
  const warnings = await namedTestChecks(["npm run files", "npm run all", "corepack pnpm test"], read);
  assert.deepEqual(warnings.map((row) => row.status), ["WARN", "WARN", "WARN"]);
  assert.ok(warnings.every((row) => row.fix));
  assert.deepEqual(await namedTestChecks(["npm run plain", "pnpm -r run build"], read), []);
});

test("doctor: the workflow is read from the default branch on GitHub; a clone's copy behind it is no check, so no stage tells a person to pull serve's checkout (#1487)", async () => {
  const entries = [{ name: "pendulum.yml", object: { text: wf("v0.7.98") } }];
  const workflows = workflowReader(() => ({ repository: { object: { entries } } }));
  const r = await workflowText({ env: {}, root: clone(wf("v0.7.83")), read: workflows.text });
  assert.deepEqual(r, { text: wf("v0.7.98"), checks: [] });
});

test("#1914: the independent checks start before any answer and keep row order when the board read fails", async () => {
  const gate = Promise.withResolvers();
  const started = new Set();
  const hold = (value) => () => {
    started.add(value);
    return gate.promise.then(() => value);
  };
  const data = { default_branch: "main" };
  const tree = { repository: { object: { entries: [] } } };
  const tokens = [{ status: "PASS" }];
  const merge = [{ status: "WARN" }];
  const labels = [waitingLabelRow(null)];
  const dependencies = dependenciesVerdict({});
  const board = Promise.withResolvers();
  const read = {
    getRepo: hold(data),
    workflowTokenChecks: hold(tokens),
    mergeChecks: hold(merge),
    labelChecks: hold(labels),
    dependenciesCheck: hold(dependencies),
    findProject: () => {
      started.add(board);
      return board.promise;
    },
  };
  const inputs = resolveInputs({ env: {} });
  const result = githubChecks({ inputs, repo, token: "token", env: { GITHUB_WORKSPACE: clone(null) }, workflows: workflowReader(hold(tree)), job: true }, read);
  assert.deepEqual(started, new Set([data, tree, tokens, merge, labels, dependencies, board]));
  board.reject(new Error());
  gate.resolve();
  const rows = await result;
  const expected = [...tokens, ...merge, ...labels, dependencies];
  assert.deepEqual(rows.filter((r) => expected.includes(r)), expected);
  assert.equal(rows[rows.indexOf(dependencies) + 1].status, "FAIL");
});

test("#1980: a board the loop's own token can't see is told from none at all, whatever doctor's login sees", async () => {
  const none = async () => [];
  const status = async (sees, given) => {
    const read = {
      getRepo: async () => ({ default_branch: "main", owner: { type: "Organization" } }),
      workflowTokenChecks: none,
      mergeChecks: none,
      labelChecks: none,
      dependenciesCheck: async () => dependenciesVerdict({}),
      findProject: async (r, { token }) => {
        if (sees.includes(token)) return { title: "board", field: { options: COLUMNS.map((name) => ({ name })) } };
        if (token === "refused") throw new GitHubError("m", 0, { errors: [{ type: "FORBIDDEN" }] });
        return null;
      },
    };
    const tree = { repository: { object: { entries: [] } } };
    const rows = await githubChecks({ inputs: resolveInputs({ env: {} }), repo, token: "login", env: { GITHUB_WORKSPACE: clone(null) }, workflows: workflowReader(async () => tree), probeRerun: async () => null, ...given }, read);
    return rows.find((r) => r.name === "project board").status;
  };
  const loop = { local: true, job: false, ownToken: "own" };
  assert.deepEqual(await Promise.all([status(["own", "login"], loop), status(["login"], loop), status([], loop), status(["login"], { ...loop, ownToken: "" })]), ["PASS", "WARN", "FAIL", "PASS"]);
  assert.equal(await status([], { ...loop, ownToken: "refused" }), "WARN");
  // A stage's own check, where a FAIL Blocks: the loop's token is the only one there. On Actions no board is a FAIL.
  assert.deepEqual(await Promise.all([status([], { local: true, job: true }), status([], { local: false, job: true })]), ["WARN", "FAIL"]);
});

test("setup files: every repository file the setup command runs must be protected, on every route; doctor FAILs otherwise and setup adds it", async () => {
  const { protectSetup } = await import("../scripts/setup.mjs");
  const dir = mkdtempSync(join(tmpdir(), "pendulum-setup-files-"));
  mkdirSync(join(dir, "scripts", "ci"), { recursive: true });
  writeFileSync(join(dir, "scripts", "ci", "setup.sh"), "");
  writeFileSync(join(dir, "scripts", "ci", "toolchain.sh"), "");
  const setup = "bash scripts/ci/setup.sh && ./scripts/ci/toolchain.sh --pin 1 && corepack enable";
  const fail = await setupFilesCheck({ inputs: { setup, protectedAdditions: ["scripts/ci/setup.sh"] }, checkout: dir });
  assert.equal(fail.length, 1);
  assert.equal(fail[0].status, "FAIL");
  assert.match(fail[0].detail, /runs scripts\/ci\/toolchain\.sh as the runner/);
  assert.doesNotMatch(fail[0].detail, /setup\.sh/, "the protected one is not named");
  assert.match(fail[0].fix, /add \/scripts\/ci\/toolchain\.sh to protected_paths/, "the fix names the root-anchored entry");
  assert.equal((await setupFilesCheck({ inputs: { setup, protectedAdditions: ["scripts/ci/"] }, checkout: dir }))[0].status, "PASS", "a directory entry covers both");
  assert.equal((await setupFilesCheck({ inputs: { setup, protectedAdditions: ["setup.sh", "toolchain.sh"] }, checkout: dir }))[0].status, "PASS", "a file-name entry matches at any depth, as on push");
  const [nothing] = await setupFilesCheck({ inputs: { setup: "sudo apt-get install -y libpq-dev", protectedAdditions: [] }, checkout: dir });
  assert.equal(nothing.status, "PASS", "a setup naming no repository file has nothing to protect");
  assert.match(nothing.detail, /^the command names no repository file it runs\. Not followed/, "and says what is never followed");
  const [missing] = await setupFilesCheck({ inputs: { setup: "bash scripts/ci/missing.sh", protectedAdditions: [] }, checkout: dir });
  assert.equal(missing.status, "PASS", "a named path the checkout does not hold needs no protected entry");
  assert.match(missing.detail, /a push changing scripts\/ci\/missing\.sh is refused/, "but no push may create it (#387)");
  // Setup renders the missing ones into PENDULUM_PROTECTED_PATHS whatever the route (no sandbox here).
  const p = await protectSetup({ setup, protectedAdditions: ["scripts/ci/setup.sh"] }, dir);
  assert.deepEqual(p.scripts, ["scripts/ci/setup.sh", "scripts/ci/toolchain.sh"]);
  assert.deepEqual(p.adding, ["/scripts/ci/toolchain.sh"], "setup adds the file anchored at the root");
  assert.deepEqual(p.protectedList, ["scripts/ci/setup.sh", "/scripts/ci/toolchain.sh"]);
  assert.equal((await setupFilesCheck({ inputs: { setup, protectedAdditions: p.protectedList }, checkout: dir }))[0].status, "PASS", "what setup renders passes doctor");
});

test("doctor probes a Copilot token even on local login", async () => {
  // Without a repository the write probe fails before making a request.
  const rows = await credentialChecks({ inputs: { harness: "copilot", credential: "api" }, env: { COPILOT_GITHUB_TOKEN: "token" }, local: true });
  assert.deepEqual(rows.map((row) => row.status), ["WARN", "FAIL"]);
});

test("#1860: a local plan uses the stage login for the reviewer probe too", async () => {
  const { reviewerCredentialChecks } = await import("../scripts/doctor.mjs");
  const inputs = { harness: "codex", reviewerHarness: "claude", credential: "plan" };
  const calls = [];
  const checks = async ({ inputs, probe }) => {
    if (probe) calls.push([inputs.harness, inputs.credential]);
    return [];
  };
  await reviewerCredentialChecks({ inputs, env: {}, local: true, probe: true, checks });
  assert.deepEqual(calls, [["claude", "login"]]);
  const rows = await credentialChecks({ inputs: { ...inputs, harness: "claude" }, env: { GITHUB_ACTIONS: "true" } });
  assert.equal(rows[0].status, "FAIL");
});

test("doctor without --checkout takes the settings from the default branch's workflow on GitHub: copilot there gets copilot's checks (#236)", async () => {
  const { defaultsCheck, doctorSettingsSteps } = await import("../scripts/doctor.mjs");
  const flow = "on: issues\nenv:\n  PENDULUM_HARNESS: copilot\n  PENDULUM_MODEL: gpt-x\n  PENDULUM_RUNNER_NAME: no-setting\njobs: {}\n";
  // GitHub's answers: the repository's variables, the organization's it shares, and the default branch's file.
  const github = { variables: { vars: { PENDULUM_DAILY_USD: "40" } }, "organization variables": [["PENDULUM_MAX_USD"]], workflow: flow };
  const settings = async (opts, answers = github) => {
    const r = await stepsOf(doctorSettingsSteps(opts), inOrder(answers, (s) => s.read));
    return { ...r.value, asked: r.asked.map((s) => s.path ?? s.read) };
  };
  const copy = clone("env:\n  PENDULUM_HARNESS: codex\n");
  const r = await settings({ args: {}, checkout: clone(null), env: {} });
  assert.deepEqual(r.asked, ["variables", "organization variables", ".github/workflows/pendulum.yml"]);
  assert.equal(r.inputs.harness, "copilot");
  assert.equal(r.inputs.dailyUsd, 40, "a repository variable over the workflow (#284)");
  assert.equal(r.inputs.maxUsd, 25, "an organization variable is not Pendulum's");
  assert.deepEqual(r.checks.map((c) => [c.status, c.name]), [["WARN", "organization variables"]]);
  assert.match(r.checks[0].detail, /^organization variable PENDULUM_MAX_USD is not supported: Pendulum's settings take the repository's own variables only/);
  assert.match(defaultsCheck(r.inputs).detail, /^harness copilot, worker gpt-x,/);
  assert.deepEqual((await credentialChecks({ inputs: r.inputs, env: {}, local: false })).map((c) => c.name), ["copilot credential"]);
  assert.equal(r.env.PENDULUM_RUNNER_NAME, undefined, "only the settings Pendulum takes");
  // #402: what a local stage reads, as serve's baseEnv: the repository's settings, and this shell's own settings only.
  const shell = await settings({ args: {}, checkout: clone(null), env: { PENDULUM_GUESS_HOURS: "3, 9", PENDULUM_SUBAGENT_MODEL: "mine" } });
  assert.deepEqual([shell.env.PENDULUM_GUESS_HOURS, shell.stage.PENDULUM_GUESS_HOURS], ["3, 9", undefined], "a shell-only repository setting reaches no stage");
  assert.deepEqual([shell.stage.PENDULUM_DAILY_USD, shell.stage.PENDULUM_SUBAGENT_MODEL], ["40", "mine"]);
  // GitHub's copy wins over a clone's here; this shell wins over both.
  assert.equal((await settings({ args: {}, checkout: copy, env: {} })).inputs.harness, "copilot");
  assert.equal((await settings({ args: {}, checkout: copy, env: { PENDULUM_HARNESS: "claude" } })).inputs.harness, "claude");
  // With --checkout, that checkout's copy, and GitHub's file is not read.
  const checkedOut = await settings({ args: { checkout: copy }, checkout: copy, env: {} });
  assert.equal(checkedOut.inputs.harness, "codex");
  assert.deepEqual(checkedOut.asked, ["variables", "organization variables"]);
  // Unreadable: one WARN naming the harness assumed, from the local copy when there is one.
  for (const status of [404, 403]) {
    const refused = { variables: { refused: status }, workflow: refusal(status) };
    const none = await settings({ args: {}, checkout: clone(null), env: {} }, refused);
    assert.equal(none.inputs.harness, "claude");
    assert.deepEqual(none.checks.map((c) => [c.status, c.name]), [["WARN", "workflow settings"], ["WARN", "repository variables"]]);
    assert.match(none.checks[0].detail, new RegExp(`\\(HTTP ${status}\\), so the checks take no workflow's settings and assume harness claude$`));
    const here = await settings({ args: {}, checkout: copy, env: {} }, refused);
    assert.equal(here.inputs.harness, "codex");
    assert.match(here.checks[0].detail, /'s copy and assume harness codex$/);
  }
});

test("doctor never starts a bash, or any program, the repository ships, whatever PATH holds (#386)", async () => {
  const { systemBash } = await import("../scripts/doctor.mjs");
  const { chmodSync, existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "doctor-repo-"));
  const marker = join(mkdtempSync(join(tmpdir(), "doctor-marker-")), "ran");
  const plant = (rel) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(dir, rel), 0o755);
  };
  for (const rel of ["bash", "node_modules/.bin/bash", "tool386"]) plant(rel);
  const env = { PATH: [".", "", "node_modules/.bin", join(dir, "node_modules", ".bin"), "/usr/bin", "/bin"].join(":") };
  const bash = systemBash(env, dir);
  assert.ok(bash && !bash.startsWith(dir), `the system's bash, not the repository's: ${bash}`);
  for (const cmd of ["tool386 --setup", "./tool386", "bash -c true"]) {
    const r = await commandCheck("setup", cmd, { checkout: dir, env, missing: "" });
    assert.equal(r.status, "PASS", `${cmd}: ${r.detail}`);
  }
  assert.equal(existsSync(marker), false, "nothing the repository ships ran");
});

test("doctor's job token row reads pendulum.yml's parsed permissions, each job's own replacing the top level's, never its text (#418)", async () => {
  const token = async (flow) => jobTokenCheck(flow);
  const job = (perms) => `on: issues\npermissions:\n  contents: read\njobs:\n  work:\n    runs-on: ubuntu-latest\n${perms}    steps:\n      - run: echo\n`;
  // The shipped template's shapes: the top level reads, one job asks for actions alone (contents none), one for contents read.
  assert.equal((await token(job("    permissions: { actions: write }\n"))).status, "PASS");
  assert.equal((await token(job("    permissions: { contents: read, issues: write }\n"))).status, "PASS");
  // A job that grants itself write-all, with contents: read at the top: the text has read and no `contents: write`.
  const all = await token(job("    permissions: write-all\n"));
  assert.equal(all.status, "FAIL");
  assert.equal(all.detail, "a job's token may write repository contents: work (contents: write, its own)");
  // read-all says no `contents: read`; a comment that names write grants nothing.
  assert.equal((await token("on: issues\npermissions: read-all\njobs:\n  work:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n")).status, "PASS");
  assert.equal((await token(job("    # contents: write is the App's, never this token's\n"))).status, "PASS");
  // No permissions anywhere: the repository's default token, which the file does not hold to read.
  const unset = await token("on: issues\njobs:\n  work:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n");
  assert.equal(unset.status, "FAIL");
  assert.match(unset.detail, /work \(no permissions here or at the top level, so the repository's default token\)/);
  assert.equal((await token(job("    permissions: { contents: admin }\n"))).status, "FAIL", "a value GitHub does not take is not read as read");
});

const REVIEW_GUARD = "github.event.label.name == 'pendulum:review-trigger'";
const shippedWorkflow = async (action = "clockgrove/pendulum@v1.2.3") => {
  const { renderWorkflow } = await import("../scripts/setup.mjs");
  return renderWorkflow(readFileSync(join(import.meta.dirname, "..", "workflow-template.yml"), "utf8"), { harness: "claude", runs_on: "ubuntu-latest", action: { raw: action }, ci_workflow: "Quality", maintainer_ids: { raw: "42" } });
};

test("doctor's workflow triggers row: a workflow on pull_request (not its first trigger) whose jobs lack the guard WARNs, though comments name the label (#488)", async () => {
  const unguarded = (await shippedWorkflow()).replaceAll(REVIEW_GUARD, "github.event.label.name != ''");
  assert.match(unguarded, /pendulum:review-trigger/);
  const row = reviewGuardCheck(unguarded);
  assert.deepEqual([row.status, row.detail], ["WARN", "pull_request trigger without the pendulum:review-trigger label guard"]);
});

test("doctor's dispatcher ticks row compares the workflow's parsed jobs with this release's render, not their text (#966)", async () => {
  const shipped = await shippedWorkflow();
  const respaced = shipped.replace("github.event.action == 'closed' ||", "github.event.action=='closed'||");
  assert.equal(ownedTickCheck(respaced, {}, { job: false, version: "1.2.3" }).status, "PASS", "the same if: written another way");
  const dropped = shipped.replace("github.event.action == 'closed' || ", "");
  assert.deepEqual(workflowJobDiffs(parseYaml(dropped), parseYaml(shipped)).ticks, ["the dispatch job's if condition"]);
});

test("#1227: doctor's dispatcher ticks and merge ticks rows pass the local route's render, which has workflow_dispatch and issues closed alone", async () => {
  const { renderWorkflow } = await import("../scripts/setup.mjs");
  const local = renderWorkflow(readFileSync(join(import.meta.dirname, "..", "workflow-template.yml"), "utf8"), { harness: "claude", runs_on: "ubuntu-latest", action: { raw: "clockgrove/pendulum@v1.2.3" }, ci_workflow: "Quality", maintainer_ids: { raw: "42" }, route: "local" });
  assert.deepEqual([Object.keys(parseYaml(local).on), ownedTickCheck(local, {}, { job: false, version: "1.2.3" }).status, mergeTickCheck(local, {}, { job: false }).status], [["issues", "workflow_dispatch"], "PASS", "PASS"]);
});

test("doctor's dispatcher ticks row reads a commit pin's release from setup's `# vX.Y.Z`, and never FAILs a pin with none (#966)", async () => {
  const sha = "a".repeat(40);
  const dropClosed = (t) => t.replace("github.event.action == 'closed' || ", "");
  assert.equal(ownedTickCheck(dropClosed(await shippedWorkflow(`clockgrove/pendulum@${sha} # v1.2.3`)), {}, { job: false, version: "1.2.2" }), null, "an older plugin's template is not v1.2.3's");
  assert.equal(ownedTickCheck(dropClosed(await shippedWorkflow(`clockgrove/pendulum@${sha}`)), {}, { job: false, version: "1.2.2" }).status, "WARN");
});

test("doctor's dispatcher ticks row WARNs, not FAILs, on a step no tick reads, and still names a tick step's difference past it (#966)", async () => {
  const shipped = parseYaml(await shippedWorkflow());
  const older = structuredClone(shipped);
  older.jobs.work.steps = older.jobs.work.steps.filter((s) => s.id !== "store" && !String(s.uses).startsWith("actions/cache/save@"));
  assert.deepEqual(workflowJobDiffs(older, shipped).ticks, []);
  older.jobs.work.steps.at(-1).if = "success()";
  assert.deepEqual(workflowJobDiffs(older, shipped).ticks, ["the work job's tick step 1 if condition"]);
});

test("doctor's Linux runner leaves a custom label a candidate and reads only GitHub's own OS labels (#966)", () => {
  assert.equal(linuxRunner("linux-x64-8core"), true);
  assert.equal(linuxRunner(JSON.stringify(["self-hosted", "linux-arm64"])), true);
  assert.equal(linuxRunner(JSON.stringify(["self-hosted", "macOS"])), false);
});

test("doctor reads an if: wrapped in ${{ }} as the bare condition (#966)", () => {
  assert.equal(expressionShape("${{ github.event.action == 'closed' }}"), expressionShape("github.event.action == 'closed'"));
});

test("doctor FAILs a Node.js below 24, the floor, naming node_version (#654)", () => {
  assert.equal(nodeCheck("24.0.0").status, "PASS");
  const old = nodeCheck("23.11.0");
  assert.deepEqual([old.status, old.detail], ["FAIL", "Node.js 23.11.0 is older than 24.0.0, the least Pendulum runs on"]);
  assert.match(old.fix, /node_version \(or PENDULUM_NODE_VERSION\) to 24\.0 or newer/);
});

test("#1886: doctor fails only a known Node mismatch with no installed match", async () => {
  const { localToolchainRows } = await import("../scripts/doctor.mjs");
  const { localNode } = await import("../scripts/lib/copilot-runner.mjs");
  const checkout = clone(null);
  const env = { PATH: clone(null) };
  const version = "v24.11.1";
  writeFileSync(join(env.PATH, "node"), "", { mode: 0o755 });
  const check = (range, found = version) => localToolchainRows({ checkout, env, selection: localNode({ checkout, env, range, run: () => found }) })[0];
  assert.equal(check().status, "PASS");
  assert.equal(check("?").status, "PASS");
  const range = "^22.14 || >=26";
  const row = check(range);
  assert.equal(row.status, "FAIL");
  assert.ok(row.detail.includes(range));
  assert.ok(row.detail.includes(version));
  assert.ok(row.fix.includes(range));
  assert.equal(check(range, "v26.0.0").status, "PASS");
  assert.equal(check(range, "v27.0.0-rc.1").status, "PASS");
});

test("doctor and serve FAIL an srt below 0.0.83, naming the update, from its package's version field (#657)", () => {
  // srt as npm installs it: the link on PATH to its package's dist/cli.js, which here prints another dotted number first.
  const installed = (version) => {
    const root = mkdtempSync(join(tmpdir(), "srt-version-"));
    mkdirSync(join(root, "pkg", "dist"), { recursive: true });
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "pkg", "package.json"), JSON.stringify({ name: "@anthropic-ai/sandbox-runtime", version }));
    writeFileSync(join(root, "pkg", "dist", "cli.js"), "#!/bin/sh\necho 'node 24.11.1, srt'\n", { mode: 0o755 });
    symlinkSync(join(root, "pkg", "dist", "cli.js"), join(root, "bin", "srt"));
    return srtVersion({ PATH: join(root, "bin") });
  };
  assert.equal(srtCheck(true, installed("0.0.83")).status, "PASS");
  const old = srtCheck(true, installed("0.0.81"));
  assert.deepEqual([old.status, old.detail, old.fix], ["FAIL", "srt 0.0.81 is older than 0.0.83, the least local mode runs on", "npm i -g @anthropic-ai/sandbox-runtime@~0.0.83"]);
});

test("doctor --json: Pendulum's log lines go to stderr, so stdout is the report alone", () => {
  const out = [];
  const err = [];
  const [stdout, stderr] = [process.stdout.write, process.stderr.write];
  process.stdout.write = (s) => out.push(String(s));
  process.stderr.write = (s) => err.push(String(s));
  try {
    doctorArgs(["--repo", "o/r", "--json"]);
    log("GitHub answered 502; retrying in 2s");
    process.stdout.write(`${JSON.stringify({ ready: true, failures: 0, checks: [] })}\n`);
  } finally {
    [process.stdout.write, process.stderr.write] = [stdout, stderr];
    logTo(null);
  }
  assert.deepEqual(err, ["[pendulum] GitHub answered 502; retrying in 2s\n"]);
  assert.equal(JSON.parse(out.join("")).ready, true);
});

test("#970: the issue dependencies row FAILs on a refused blocked_by read, unavailable (404, 410) and a permission (403) each with its own fix", () => {
  const row = (read) => [dependenciesVerdict(read).status, dependenciesVerdict(read).fix ?? null];
  assert.equal(dependenciesVerdict({}).status, "PASS");
  assert.equal(row({ error: { status: 404 } })[0], "FAIL");
  assert.deepEqual(row({ error: { status: 410 } }), row({ error: { status: 404 } }));
  assert.equal(row({ error: { status: 403 } })[0], "FAIL");
  assert.notEqual(row({ error: { status: 403 } })[1], row({ error: { status: 404 } })[1]);
  assert.equal(dependenciesVerdict({ error: { status: 403, rateLimited: true } }).status, "WARN", "a rate limit is no refusal");
  assert.equal(dependenciesVerdict({ error: { status: 502 } }).status, "WARN");
  assert.equal(dependenciesVerdict({ none: true }).status, "WARN");
});

test("#1356: the waiting label row WARNs while the label is missing or bare, as GitHub makes it on first use, and a board without the Waiting column only WARNs", () => {
  assert.deepEqual([waitingLabelRow(null).status, waitingLabelRow({ description: "" }).status, waitingLabelRow({ description: "Waiting on an open Blocked-by dependency; starts by itself when it closes" }).status], ["WARN", "WARN", "PASS"]);
  // Every worker job runs the board row: a board made before the Waiting column only WARNs, its cards drawn in Queued.
  const board = (...names) => ({ title: "Pendulum: app", field: { options: names.map((name) => ({ name })) } });
  assert.deepEqual([boardRow(board("Queued", "Running", "In review", "Blocked", "Done")).status, boardRow(board("Queued", "Waiting", "Running", "In review", "Done")).status, boardRow(board("Queued", "Waiting", "Running", "In review", "Blocked", "Done")).status], ["WARN", "FAIL", "PASS"]);
});

test("#1074 doctor: the default Git LFS fetch is sized from the tree, as the commit's .lfsconfig declares it", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const root = mkdtempSync(join(tmpdir(), "doctor-lfs-"));
  const git = (...a) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
  const pointer = (name, size) => `${POINTER_HEAD}\noid sha256:${createHash("sha256").update(name).digest("hex")}\nsize ${size}\n`;
  const put = (path, text) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q", "-b", "main");
  put("bench/a.bin", pointer("a", 3000));
  put("art/b.bin", pointer("b", 2000));
  // The same object at a second path: two files, downloaded once.
  put("art/copy.bin", pointer("b", 2000));
  put("notes.txt", "plain\n");
  git("add", "-A");
  git("commit", "-q", "-m", "media");
  const whole = { files: 3, bytes: 5000 };
  assert.deepEqual(await defaultFetch(root, "HEAD"), { ...whole, include: "", exclude: "", all: whole });
  // A declaration in the working tree alone is not the commit's.
  put(".lfsconfig", "[lfs]\n\tfetchexclude = bench/**\n");
  assert.deepEqual(await defaultFetch(root, "HEAD"), { ...whole, include: "", exclude: "", all: whole });
  git("add", "-A");
  git("commit", "-q", "-m", "declare");
  assert.deepEqual(await defaultFetch(root, "HEAD"), { files: 2, bytes: 2000, include: "", exclude: "bench/**", all: whole });
  assert.deepEqual(await defaultFetch(root, "HEAD~1"), { ...whole, include: "", exclude: "", all: whole }, "read at the commit asked for");
  put(".lfsconfig", "[lfs]\n\tfetchinclude = bench/**\n");
  git("commit", "-q", "-am", "include only");
  assert.deepEqual(await defaultFetch(root, "HEAD"), { files: 1, bytes: 3000, include: "bench/**", exclude: "", all: whole });
});

test("#1074 doctor: the git lfs fetch row warns past the threshold, by what the declaration keeps", () => {
  const all = { files: 9, bytes: 5 * LFS_FETCH_WARN_BYTES };
  const status = (f) => lfsFetchCheck(f).status;
  assert.equal(status({ ...all, include: "", exclude: "", all }), "WARN");
  assert.equal(status({ files: 2, bytes: LFS_FETCH_WARN_BYTES, include: "", exclude: "bench/**", all }), "PASS");
  assert.equal(status({ files: 3, bytes: LFS_FETCH_WARN_BYTES + 1, include: "", exclude: "bench/**", all }), "WARN");
  assert.equal(status(null), "WARN", "git-lfs could not list the files");
  assert.ok(lfsFetchCheck({ ...all, include: "", exclude: "", all }).fix, "a warning names its fix");
});

test("#1384 doctor: a token GitHub refuses Actions (403, or 404 to the listing) fails, naming Actions read; a log 404 after a listing, no run, or a rate limit is not verified", () => {
  assert.equal(actionsReadCheck({ ok: true }).status, "PASS");
  assert.equal(actionsReadCheck({ error: { status: 403 }, at: "log" }).status, "FAIL");
  assert.equal(actionsReadCheck({ error: { status: 404 }, at: "list" }).status, "FAIL");
  assert.equal(actionsReadCheck({ error: { status: 404 }, at: "log" }).status, "WARN");
  assert.equal(actionsReadCheck({ none: true }).status, "WARN");
  assert.equal(actionsReadCheck({ error: { status: 403, rateLimited: true }, at: "log" }).status, "WARN");
});

test("#1485 doctor: a local token GitHub forbids an issue with no title fails; one refused as invalid passes", () => {
  assert.equal(issuesWriteCheck({ status: 403 }, "o/r").status, "FAIL");
  assert.equal(issuesWriteCheck({ status: 422 }, "o/r").status, "PASS");
  assert.equal(localTokenRow("o/r", "github_pat_x", { status: 401 }).status, "FAIL", "an expired or revoked token");
  assert.equal(localTokenRow("o/r", "ghp_x", null).status, "FAIL", "a classic token, which serve refuses");
});

test("#1384 doctor reads the log of a job that ran steps, not a skipped one", () => {
  const ran = { id: 2, conclusion: "success", steps: [{ number: 1 }] };
  assert.equal(loggedJob([{ id: 1, conclusion: "skipped", steps: [] }, ran]), ran);
  assert.equal(loggedJob([{ id: 1, conclusion: "cancelled", steps: [] }]), null);
});

test("#1372 doctor: a name server on the loopback addresses the install and validation keep is named", async () => {
  const { loopbackResolvers } = await import("../scripts/doctor.mjs");
  assert.deepEqual(loopbackResolvers("# local\nnameserver 127.0.0.53\nnameserver 127.0.0.1\noptions edns0\nnameserver ::1\nnameserver 10.0.0.2\n"), ["127.0.0.1", "::1"]);
});

test("ci split warns on a workflow nothing splits by event, not on a fast job beside a gated heavy one (#1528)", () => {
  const split = parseYaml(`on: [pull_request, merge_group]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps: [{ run: npm run lint }]
  full:
    if: github.event_name == 'merge_group'
    runs-on: ubuntu-latest
    steps: [{ run: npm test }]
`);
  const unsplit = parseYaml(`on: [pull_request, merge_group]
jobs:
  suite:
    runs-on: ubuntu-latest
    steps: [{ run: npm test }]
`);
  assert.deepEqual(sameOnPrAndQueue(split), []);
  assert.deepEqual(sameOnPrAndQueue(unsplit), ["suite"]);
  const ci = { same: [{ path: ".github/workflows/ci.yml", jobs: ["suite"] }] };
  assert.equal(ciSplitCheck(ci, { queue: true }).status, "WARN");
  assert.equal(ciSplitCheck(ci, { queue: false }), null);
});
