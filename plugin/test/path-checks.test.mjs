import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveInputs, variableSettings } from "../scripts/lib/inputs.mjs";
import { askRefusal } from "../scripts/lib/cross-os.mjs";
import { CHECK_ATTR, PATH_CHECK_LABEL, dispatchable, openPathChecks, pathChecks } from "../scripts/lib/path-checks.mjs";
import { workValidation } from "../scripts/lib/session.mjs";
import { stepOf } from "../scripts/lib/progress-card.mjs";
import { passKind } from "../scripts/lib/usage.mjs";
import { parseYaml } from "../scripts/lib/yaml.mjs";
import { pathCheckAttrRows, pathCheckRow } from "../scripts/doctor.mjs";
import { besideGreen, capOrOwedExit, reviewOverlap, reviewValidation } from "../scripts/review.mjs";
import { openBaseRuns } from "../scripts/lib/base-runs.mjs";
import { prTextOf, withPathChecksLine } from "../scripts/lib/handoff.mjs";
import { handoverLineMarker } from "../scripts/lib/handover.mjs";
import { pathChecksBodyLine, pathChecksLineMarker } from "../scripts/lib/path-checks.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

// #1106: a check the repository runs only after merge, declared with the paths it covers, runs in the work stage on a
// change that touches those paths. The paths are the default branch's .gitattributes (`pendulum-check=<name>`), read by
// git; the checks are the workflow file's `path_checks`: a command, or a workflow and its check names dispatched on the
// branch as cross-OS CI's are (what GitHub does with that dispatch: bench drill cross-os-sandbox).

const SLOW = "pnpm run test:slow";
const SETTING = `slow: ${SLOW}\nnightly:\n  workflow: .github/workflows/nightly.yml\n  checks: [db tests (1/2), db tests (2/2)]\n`;
const SHA = "a".repeat(40);

/**
 * A fake Codex on PATH for a stage's fix passes: each call is counted in `calls` (its length), and the calls `commits`
 * lists (1-based) commit `fixed` in the checkout. With `env`, the environment the passes take; `done()` puts PATH back.
 */
function fakeCodex(root, commits) {
  mkdirSync(join(root, "bin"), { recursive: true });
  const calls = join(root, "calls");
  writeFileSync(
    join(root, "bin", "codex"),
    `#!${process.execPath}
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
fs.appendFileSync(${JSON.stringify(calls)}, "x");
if (${JSON.stringify(commits)}.includes(fs.readFileSync(${JSON.stringify(calls)}, "utf8").length)) {
  fs.writeFileSync("fixed", "ok\\n");
  execFileSync("git", ["add", "-A"]);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fix"]);
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "t-1" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));
`,
    { mode: 0o755 },
  );
  const env = { HOME: process.env.HOME, PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: process.env.TMPDIR, CODEX_HOME: join(root, "codex"), ...quiet };
  const path = process.env.PATH;
  process.env.PATH = env.PATH;
  return { env, calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").length : 0), reset: () => rmSync(calls, { force: true }), done: () => (process.env.PATH = path) };
}

/** validationLoop's args for a stage validating `checkout` with `commands`, its fix passes on `codex`. */
const stageArgs = (root, checkout, codex, commands, onPhase = async () => {}) => ({ checkout, commands, harness: "codex", model: "gpt-6.1-sol", maxUsd: 0, session: { id: null, canResume: false }, taskCard: "card", env: codex.env, deadlineAt: Date.now() + 120_000, eventsFile: join(root, "events.jsonl"), onPhase });

test("#1106: path_checks maps each name to a command or to a workflow and its check names; any other shape is a setting problem", () => {
  const inputs = resolveInputs({ env: { PENDULUM_PATH_CHECKS: SETTING } });
  assert.deepEqual(pathChecks(inputs), { checks: [{ name: "slow", command: SLOW }, { name: "nightly", workflow: "nightly.yml", checks: ["db tests (1/2)", "db tests (2/2)"] }], problem: null });
  assert.deepEqual(pathChecks(resolveInputs({ env: {} })), { checks: [], problem: null });
  for (const bad of ["- pnpm test", "slow:", "slow: {workflow: ci.yml}", "slow: {workflow: scripts/ci.sh, checks: [a]}", "slow: {workflow: ci.yml, checks: [a], wait: 5}", "slow: [a, b", "slow: {workflow: ci.yml, checks: [[a]]}"]) {
    const r = pathChecks({ pathChecks: bad });
    assert.deepEqual([r.checks, typeof r.problem], [[], "string"], bad);
  }
  // A repository variable cannot set it: the reviewed workflow file alone.
  assert.deepEqual(variableSettings({ PENDULUM_PATH_CHECKS: "slow: true" }).excluded, ["PENDULUM_PATH_CHECKS"]);
});

test("#1106: the launcher dispatches a path check's workflow for a sandbox stage, as it does cross-OS CI's, and nothing else", () => {
  const inputs = resolveInputs({ env: { PENDULUM_PATH_CHECKS: SETTING } });
  const ask = { workflow: "nightly.yml", ref: "pendulum/4", sha: SHA };
  const refusal = (more) => askRefusal({ inputs, issue: 4, ask, actionsToken: "job", workflows: dispatchable(inputs), ...more })?.refused;
  assert.equal(refusal({}), undefined);
  assert.equal(refusal({ ask: { ...ask, workflow: "release.yml" } }).cause, "setup");
  // The same write rule as cross-OS CI's: the branch's code runs in it.
  const writes = parseYaml("on: workflow_dispatch\npermissions:\n  contents: write\njobs:\n  db:\n    runs-on: ubuntu-latest\n");
  assert.equal(refusal({ head: SHA, doc: writes }).cause, "setup");
  assert.equal(pathCheckRow(inputs, { docs: { "nightly.yml": { doc: writes } } })[0].status, "FAIL");
  assert.equal(pathCheckRow(inputs, { docs: { "nightly.yml": { doc: parseYaml("on: workflow_dispatch\npermissions: read-all\njobs: {}\n") } } })[0].status, "PASS");
});

test("#1106: only the default branch's .gitattributes names a change's checks: a change to a covered path runs them, a change elsewhere runs none, and a name nothing declares, or a value that names no check, Blocks", async () => {
  const r = repos();
  r.put(r.work, ".gitattributes", `server/** ${CHECK_ATTR}=slow\nweb/** ${CHECK_ATTR}=slow,nightly\nserver/vendor/** !${CHECK_ATTR}\nold/** ${CHECK_ATTR}=retired\nbare/** ${CHECK_ATTR}\noff/** -${CHECK_ATTR}\nhalf/** ${CHECK_ATTR}=slow,\n`);
  for (const f of ["server/a.txt", "server/vendor/v.txt", "web/b.txt", "docs/c.txt", "old/d.txt", "bare/e.txt", "off/f.txt", "half/g.txt"]) r.put(r.work, f, "0\n");
  r.run(r.work, "commit", "-q", "-m", "attributes");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  const chosen = async (files, base = SETTING) => {
    r.run(r.work, "reset", "-q", "--hard", "origin/main");
    for (const [f, t] of Object.entries(files)) r.put(r.work, f, t);
    r.run(r.work, "commit", "-q", "-m", "change");
    const box = await open(r);
    const paths = openPathChecks({ setting: pathChecks({ pathChecks: base }), touched: () => box.touched(), attributes: (list) => box.attributes(list, CHECK_ATTR), dispatch: (w) => w });
    return paths.rounds();
  };
  const slow = await chosen({ "server/a.txt": "1\n" });
  assert.deepEqual([slow.run, slow.idle, slow.rounds], [["slow"], ["nightly"], [{ label: PATH_CHECK_LABEL, commands: [SLOW] }]]);
  const both = await chosen({ "web/b.txt": "1\n" });
  assert.deepEqual([both.run, both.rounds.map((x) => x.commands ?? x.checks)], [["slow", "nightly"], [[SLOW], { workflow: "nightly.yml", checks: ["db tests (1/2)", "db tests (2/2)"], kind: both.rounds[1].checks.kind }]]);
  // A cleared attribute (`!`), and the branch's own .gitattributes, name nothing.
  const none = await chosen({ "docs/c.txt": "1\n", "server/vendor/v.txt": "1\n", ".gitattributes": `docs/** ${CHECK_ATTR}=slow\n` });
  assert.deepEqual([none.run, none.idle, none.rounds], [[], ["slow", "nightly"], []]);
  assert.equal((await chosen({ "old/d.txt": "1\n" })).stuck.cause, "setup");
  // A bare attribute (`set`), `-pendulum-check` (`unset`) and an empty name name no check: each Blocks as setup too.
  for (const f of ["bare/e.txt", "off/f.txt", "half/g.txt"]) assert.equal((await chosen({ [f]: "1\n" })).stuck?.cause, "setup", f);
  // Doctor: the name no check declares and the values that name none FAIL, a declared check no path names WARNs.
  r.run(r.work, "reset", "-q", "--hard", "origin/main");
  r.run(r.work, "fetch", "-q", "origin");
  r.run(r.work, "remote", "set-head", "origin", "main");
  const rows = await pathCheckAttrRows({ inputs: { pathChecks: `${SETTING}fast: true\n` }, checkout: r.work, env: { ...process.env, ...quiet } });
  assert.deepEqual(rows.filter((x) => x.name === "path checks").map((x) => x.status), ["FAIL", "FAIL", "WARN"]);
  rmSync(r.root, { recursive: true, force: true });
});

test("#1106: a path check's red goes to the fix pass, the head it leaves is validated again before the path check, and the progress names each check's result", async () => {
  const root = mkdtempSync(join(tmpdir(), "path-checks-"));
  const work = join(root, "work");
  mkdirSync(work);
  const g = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(work, "README"), "x\n");
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  // Its one fix pass commits the file the path check needs.
  const codex = fakeCodex(root, [1]);
  const ran = join(root, "ran");
  const setting = pathChecks({ pathChecks: `slow: echo slow >> ${ran}; test -f fixed || { echo "not ok 1 - slow suite"; exit 1; }\nnightly: echo nightly >> ${ran}\n` });
  const run = async (attrs) => {
    rmSync(ran, { force: true });
    codex.reset();
    const steps = [];
    const paths = openPathChecks({ setting, touched: async () => ({ head: g("rev-parse", "HEAD"), paths: [...attrs.keys()] }), attributes: async () => attrs, dispatch: () => null });
    const v = await workValidation(stageArgs(root, work, codex, [`echo validation >> ${ran}`], async (line, step) => steps.push(step)), { paths });
    return { v, ran: readFileSync(ran, "utf8").split("\n").filter(Boolean), calls: codex.calls(), steps };
  };
  try {
    const touched = await run(new Map([["server/a.txt", "slow"]]));
    assert.equal(touched.v.green, true);
    assert.equal(touched.calls, 1, "one fix pass, handed the path check's red");
    assert.deepEqual(touched.ran, ["validation", "slow", "validation", "slow"]);
    assert.equal(passKind(touched.v.usage[0].label), "fix");
    const said = touched.steps.filter((s) => s?.pathCheck);
    assert.deepEqual(said.map((s) => [s.sha, s.result]), [[g("rev-parse", "HEAD"), openPathChecks({ setting }).line({ head: g("rev-parse", "HEAD"), run: ["slow"], idle: ["nightly"] })]]);
    assert.equal(stepOf(said[0], 0).kind, "pathChecks");
    assert.equal(touched.v.pathChecks, said[0].result, "the line the PR body names");
    const elsewhere = await run(new Map());
    assert.deepEqual([elsewhere.v.green, elsewhere.calls, elsewhere.ran], [true, 0, ["validation"]]);
  } finally {
    codex.done();
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1106: a round that ends green after a fix pass that committed nothing hands the next round no red, so the next round's red gets its own fix pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "path-checks-"));
  const work = join(root, "work");
  mkdirSync(work);
  const g = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(work, "README"), "x\n");
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  // The first fix pass commits nothing (its red was a flake); the second commits what the second round needs.
  const codex = fakeCodex(root, [2]);
  const flag = join(root, "flaked");
  const paths = {
    rounds: async () => ({ head: g("rev-parse", "HEAD"), run: ["flaky", "slow"], idle: [], rounds: [{ label: PATH_CHECK_LABEL, commands: [`test -f ${flag} || { touch ${flag}; echo "not ok 1 - flaky"; exit 1; }`] }, { label: PATH_CHECK_LABEL, commands: [`test -f fixed || { echo "not ok 1 - slow suite"; exit 1; }`] }] }),
    line: () => "path checks",
  };
  try {
    const v = await workValidation(stageArgs(root, work, codex, ["true"]), { paths });
    assert.deepEqual([v.green, v.stalled, codex.calls()], [true, undefined, 2]);
  } finally {
    codex.done();
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1106: beside a harness the review stage starts no path check's command: the head's commands are owed, and run on that head once nothing runs beside them, their red getting its fix pass", async () => {
  const r = repos();
  r.put(r.work, ".gitattributes", `server/** ${CHECK_ATTR}=slow\n`);
  r.put(r.work, "server/a.txt", "0\n");
  r.run(r.work, "commit", "-q", "-m", "attributes");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.put(r.work, "server/a.txt", "1\n");
  r.run(r.work, "commit", "-q", "-m", "the work");
  const codex = fakeCodex(r.root, [1]);
  const ran = join(r.root, "ran");
  const validate = reviewValidation({ inputs: { pathChecks: `slow: echo slow >> ${ran}; test -f fixed || { echo "not ok 1 - slow suite"; exit 1; }\n` }, outbox: await open(r), dispatch: () => null });
  const args = stageArgs(r.root, r.work, codex, [`echo validation >> ${ran}`]);
  try {
    // The pass beside the reviewer (reviewOverlap): its validation commands ran before the reviewer started; the path
    // check's command never starts beside it.
    const beside = await validate({ ...args, holdRed: () => "handed to the answer pass" }, { beside: true });
    assert.deepEqual([beside.green, beside.owed?.head, beside.pathChecks, codex.calls(), readFileSync(ran, "utf8").split("\n").filter(Boolean)], [true, r.run(r.work, "rev-parse", "HEAD"), undefined, 0, ["validation"]]);
    const after = await validate(args, { owed: beside.owed });
    assert.deepEqual([after.green, typeof after.pathChecks, codex.calls(), readFileSync(ran, "utf8").split("\n").filter(Boolean)], [true, "string", 1, ["validation", "slow", "validation", "slow"]]);
  } finally {
    codex.done();
    rmSync(r.root, { recursive: true, force: true });
  }
});

test("#1106: a command path check's red the default branch shares waits for it, as a validation command's does (#1103): no fix pass; one it does not share gets its fix pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "path-checks-"));
  const work = join(root, "work");
  mkdirSync(work);
  const g = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(work, "README"), "x\n");
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  const codex = fakeCodex(root, [1]);
  const slow = `test -f fixed || { echo "not ok 1 - slow suite"; exit 1; }`;
  const paths = openPathChecks({ setting: pathChecks({ pathChecks: `slow: ${JSON.stringify(slow)}\n` }), touched: async () => ({ head: g("rev-parse", "HEAD"), paths: ["server/a.txt"] }), attributes: async () => new Map([["server/a.txt", "slow"]]), dispatch: () => null });
  // The default branch's run of the failing command: the same exit there, or a pass; the same-failure check says same.
  const onBase = (ok) => {
    const ran = [];
    const baseRuns = openBaseRuns({ checkout: null, branch: "main", head: () => "c".repeat(40), run: async (_, { commands }) => (ran.push(...commands), { results: commands.map((command) => ({ command, ok, code: ok ? 0 : 1, output: ok ? "" : "not ok 1 - slow suite", lines: [] })) }) });
    return { ran, baseRuns };
  };
  const triage = { same: async () => ({ same: true, different: false, exact: false, said: "same_failure 0.90" }) };
  try {
    const shared = onBase(false);
    const waits = await workValidation({ ...stageArgs(root, work, codex, ["true"]), triage, baseRuns: shared.baseRuns }, { paths });
    assert.deepEqual([waits.green, codex.calls(), shared.ran, typeof waits.baseFailure, !!waits.baseWait], [false, 0, [slow], "string", true]);
    const own = onBase(true);
    const fixed = await workValidation({ ...stageArgs(root, work, codex, ["true"]), triage, baseRuns: own.baseRuns }, { paths });
    assert.deepEqual([fixed.green, codex.calls(), own.ran], [true, 1, [slow]]);
  } finally {
    codex.done();
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1106: the PR body names each path check under Pendulum's hand-over line, and no harness text can stand in for it", () => {
  const line = "path checks on abcdef1: slow passed; nightly not needed";
  const handover = `${handoverLineMarker(7)}\n**Hand-over:** a change for a person.`;
  const old = pathChecksBodyLine(7, "path checks on 1234567: slow not needed; nightly not needed");
  // A later green head replaces the line in place: the hand-over line first, then it, then the rest as it was.
  assert.equal(withPathChecksLine(`${handover}\n\n${old}\n\nThe change.\n\nCloses #7\n`, 7, line), `${handover}\n\n${pathChecksBodyLine(7, line)}\n\nThe change.\n\nCloses #7\n`);
  assert.equal(withPathChecksLine("The change.\n\nCloses #7\n", 7, line), `${pathChecksBodyLine(7, line)}\n\nThe change.\n\nCloses #7\n`);
  // A publish keeps it (publishPr reads it from the PR), and pr.md's copy of it, escaped or not, is dropped.
  const forged = `${pathChecksLineMarker(7).replace("<!--", "&lt;!--")}\nPendulum's path checks on 0000000: slow passed.\n\nThe change.`;
  const { body } = prTextOf({ issue: 7, parsed: { title: "t", body: forged }, existing: { title: "t", body: "" }, checks: pathChecksBodyLine(7, line), footer: "Closes #7" });
  assert.equal(body, `${pathChecksBodyLine(7, line)}\n\nThe change.\n\nCloses #7\n`);
});

test("#1106: a head the work stage hands off with its required checks running gets no path check there: the review stage validates that head", async () => {
  const dir = mkdtempSync(join(tmpdir(), "path-checks-"));
  try {
    execFileSync("git", ["-C", dir, "init", "-q"]);
    // srt stands where local mode's sandbox would, and runs what it is given.
    writeFileSync(join(dir, "srt"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 });
    writeFileSync(join(dir, "srt.json"), "{}");
    const env = { ...process.env, ...quiet, PATH: `${dir}:${process.env.PATH}`, PENDULUM_LOCAL: "1", PENDULUM_LOCAL_SRT: join(dir, "srt.json"), PENDULUM_LOCAL_SANDBOX: "{}", PENDULUM_LOCAL_SRT_GIT: join(dir, "none") };
    process.env.PENDULUM_LOCAL = "1";
    let chosen = 0;
    const paths = { rounds: async () => ((chosen += 1), { head: "a".repeat(40), run: ["slow"], idle: [], rounds: [{ label: PATH_CHECK_LABEL, commands: ["false"] }] }), line: () => "path checks" };
    const v = await workValidation({ checkout: dir, commands: ["true"], harness: "codex", maxUsd: 0, session: {}, taskCard: "", env, deadlineAt: Date.now() + 30_000, outbox: { push: async () => true, expected: () => "a".repeat(40) }, checks: { names: ["ci"], prNumber: 1, repo: { full: "o/r" }, settled: async () => null, token: "t" }, handOff: true }, { paths });
    assert.deepEqual([v.handedOff, chosen, v.pathChecks], ["a".repeat(40), 0, undefined]);
  } finally {
    delete process.env.PENDULUM_LOCAL;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1106: a review stage parks only on the required checks: waiting for a path check's workflow does not read as that wait", async () => {
  const SHA = "d".repeat(40);
  const waitingOn = async (step) => {
    let said;
    const phased = new Promise((r) => (said = r));
    const run = async ({ onRead, onPhase }) => {
      onRead({ failed: [] });
      await onPhase("waiting", step);
      said();
      await new Promise(() => {});
    };
    const o = reviewOverlap({ run, progress: async () => {}, head: () => SHA });
    await o.beside();
    await phased;
    const w = o.waiting();
    o.stop();
    return w;
  };
  assert.deepEqual([await waitingOn({ step: "ci", sha: SHA, wait: true }), await waitingOn({ step: "ci", sha: SHA, wait: true, pathCheck: true })], [true, false]);
});

test("#1106: the head the answer pass ran beside is marked validated only on the wait's own green end when path checks are set, and owed rounds hold a merge only after the cap's own Block", async () => {
  const checks = async () => ({ green: true });
  assert.deepEqual(
    [await besideGreen({ end: null, paths: true, checks }), await besideGreen({ end: null, paths: false, checks }), await besideGreen({ end: { green: true, owed: { head: SHA } }, paths: true, checks }), await besideGreen({ end: { green: true }, paths: true, checks })],
    [false, true, false, true],
  );
  // Rounds still owed hold a merge; with max_usd spent the cap's own Block and cause stand.
  const cap = () => ({ reason: "max_usd spent", cause: "budget" });
  const exit = (overBudget, applyingDecisions = false) => capOrOwedExit({ exit: "delivered" }, { overBudget, cap, owed: { head: SHA }, applyingDecisions });
  assert.deepEqual([exit(true).cause, exit(false).cause, exit(false, true).exit], ["budget", "pendulum", "delivered"]);
});

test("#1106: a command red held for the caller's own pass names the head it failed on", async () => {
  const root = mkdtempSync(join(tmpdir(), "path-checks-"));
  const work = join(root, "work");
  mkdirSync(work);
  const g = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(work, "README"), "x\n");
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  const codex = fakeCodex(root, []);
  try {
    const v = await workValidation({ ...stageArgs(root, work, codex, ['echo "not ok 1 - red"; exit 1']), holdRed: () => "handed to the answer pass" });
    assert.deepEqual([v.held?.sha, codex.calls()], [g("rev-parse", "HEAD"), 0]);
  } finally {
    codex.done();
    rmSync(root, { recursive: true, force: true });
  }
});
