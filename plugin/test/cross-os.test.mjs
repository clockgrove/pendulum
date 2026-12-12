import "./temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import net from "node:net";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launchDecision, launchEvent } from "../scripts/lib/logic.mjs";
import { readHandOver, stageDispatchBody } from "../scripts/stage.mjs";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { askRefusal, crossOs, crossOsAsk, dispatchedSince, launcherRelay, legRuns, legsLine, legsUnmade, legsVerdict, reusableRun, workflowProblem } from "../scripts/lib/cross-os.mjs";
import { parseYaml } from "../scripts/lib/yaml.mjs";
import { crossOsRow } from "../scripts/doctor.mjs";
import { PASS_KINDS, passKind } from "../scripts/lib/usage.mjs";
import { passLabel } from "../scripts/lib/report.mjs";

// #518: opt-in cross-OS CI in the work stage. The repository names a CI workflow and the check names of its macOS and
// Windows legs; the stage dispatches the workflow on the branch for each head it validates, waits for those legs in that
// one run within a bound per head, and a red leg goes to the fix pass like any validation red. What GitHub does with the
// dispatch on the cloud sandbox route is proven on the scratch repository (bench drill cross-os-sandbox).

const MAC = "test (macos-26, 1/1)";
const WIN = "test (windows-2025, 1/1)";
const LEGS = `${MAC}\n${WIN}`;
const ON = { PENDULUM_CROSS_OS_WORKFLOW: "ci.yml", PENDULUM_CROSS_OS_CHECKS: LEGS };
const CI = "name: CI\non:\n  pull_request:\n  workflow_dispatch:\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ${{ matrix.os }}\n";
const SETTING = crossOs(resolveInputs({ env: ON })).setting;
const SHA = "a".repeat(40);

const green = { status: "completed", conclusion: "success" };
const red = { status: "completed", conclusion: "failure" };
/** A check run of `name` in check suite `suite`, as GitHub lists it. */
const check = (name, s, suite = 70, at = "2031-03-02T01:00:00Z") => ({ id: suite * 10 + name.length, name, ...s, check_suite: { id: suite }, started_at: at });
/** A workflow run of ci.yml on `sha`, as GitHub lists it. */
const run = (id, more = {}) => ({ id, event: "workflow_dispatch", path: ".github/workflows/ci.yml", head_sha: SHA, status: "in_progress", conclusion: null, check_suite_id: id * 10, created_at: "2031-03-02T01:00:00Z", ...more });

test("#518: cross-OS CI is off by default, and doctor has no row for it", () => {
  const inputs = resolveInputs({ env: {} });
  assert.deepEqual([inputs.crossOsWorkflow, inputs.crossOsChecks, inputs.crossOsWaitMs], ["", [], 60 * 60_000]);
  assert.deepEqual(crossOs(inputs), { setting: null, problem: null });
  assert.equal(crossOsRow(inputs), null);
  assert.deepEqual(SETTING, { workflow: "ci.yml", checks: [MAC, WIN], waitMs: 60 * 60_000 });
});

test("#518: on, with macOS and Windows green, the legs pass and the progress names each leg's result", () => {
  const runs = [check(MAC, green), check(WIN, green)];
  assert.equal(legsVerdict(SETTING, SHA, runs), null);
  assert.equal(legsUnmade(SETTING, run(7, green), SHA, runs), null);
  assert.equal(legsLine({ workflow: "ci.yml", names: SETTING.checks, sha: SHA, runs }), `cross-OS CI (ci.yml) on aaaaaaa: ${MAC}: success; ${WIN}: success`);
  assert.equal(legsLine({ workflow: "ci.yml", names: SETTING.checks, sha: SHA, runs: [check(WIN, { status: "in_progress" })] }), `cross-OS CI (ci.yml) on aaaaaaa: ${MAC}: not reported; ${WIN}: in_progress`);
});

test("#518 B1: a same-name pull_request check that was skipped never stands for the dispatched Windows leg that failed; a run GitHub lists late is the one made since the dispatch", () => {
  const pr = [check(WIN, { status: "completed", conclusion: "skipped" }, 1), check(MAC, green, 1)];
  const ours = [check(MAC, green, 70), check(WIN, red, 70)];
  assert.deepEqual(legRuns(new Set([70]), [...pr, ...ours]), ours, "only the dispatched run's suite counts");
  assert.deepEqual(legRuns(new Set(), [...pr, ...ours]), [], "no run located yet: no leg");
  const since = Date.parse("2031-03-02T01:00:00Z");
  const earlier = run(6, { created_at: "2031-03-02T00:59:00Z" });
  assert.equal(dispatchedSince([earlier], "ci.yml", SHA, since), null, "not listed yet");
  assert.equal(dispatchedSince([earlier, run(8)], "ci.yml", SHA, since).id, 8);
  assert.equal(dispatchedSince([run(9, { event: "pull_request" }), run(10, { head_sha: "b".repeat(40) })], "ci.yml", SHA, since), null, "another event's or another head's run is not it");
});

test("#518 S5: a dispatched run already on the head is waited for, not dispatched again; a cancelled one is not reused", () => {
  assert.equal(reusableRun([run(7, { created_at: "2031-03-02T00:00:00Z" }), run(8)], "ci.yml", SHA).id, 8, "the newest");
  assert.equal(reusableRun([run(7, { status: "completed", conclusion: "cancelled" })], "ci.yml", SHA), null);
  assert.equal(reusableRun([run(7, { path: ".github/workflows/other.yml" })], "ci.yml", SHA), null);
  assert.equal(reusableRun([run(7, { path: ".github/workflows/ci.yml@refs/heads/pendulum/4" })], "ci.yml", SHA).id, 7);
});

test("#556: any scope at write or write-all, at the top or on a job, Blocks the dispatch and FAILs doctor's row naming the grant; read, none, read-all and {} pass", () => {
  const inputs = resolveInputs({ env: ON });
  const scopes = ["id-token", "packages", "checks", "statuses", "deployments", "security-events", "pages", "attestations", "discussions", "repository-projects", "a-scope-github-adds-later"];
  const top = (perms) => `name: CI\non:\n  workflow_dispatch:\npermissions:\n${perms}jobs:\n  test:\n    runs-on: \${{ matrix.os }}\n`;
  for (const scope of scopes) {
    const atTop = workflowProblem(parseYaml(top(`  contents: read\n  ${scope}: write\n`)), "ci.yml");
    assert.equal(atTop, `.github/workflows/ci.yml grants write (its top-level permissions: ${scope}: write), and a dispatched run would run the branch's code with that token`, scope);
    const onJob = crossOsRow(inputs, { doc: parseYaml(`${CI}    permissions:\n      contents: read\n      ${scope}: write\n`) });
    assert.equal(onJob.status, "FAIL", scope);
    assert.match(onJob.detail, new RegExp(`grants write \\(job test: ${scope}: write\\)`), scope);
  }
  assert.match(workflowProblem(parseYaml("on: workflow_dispatch\npermissions: write-all\njobs:\n  a:\n    permissions: write-all\n  b:\n    permissions: {id-token: write, packages: write}\n"), "ci.yml"), /grants write \(its top-level permissions: write-all; job a: write-all; job b: id-token: write, packages: write\)/);
  for (const ok of ["{}", "read-all", "{contents: read, id-token: none, packages: read}"]) {
    assert.equal(workflowProblem(parseYaml(`on: workflow_dispatch\npermissions: ${ok}\njobs:\n  t:\n    permissions: ${ok}\n`), "ci.yml"), null, ok);
  }
});

test("#518 with #517: the cross-OS loop's fix and fresh passes are fix passes on the card and in the report; its scope holds have no kind", () => {
  for (const l of ["cross-os-validation-fix-1", "cross-os-validation-fresh-2"]) {
    assert.equal(passKind(l), "fix", l);
    assert.ok(PASS_KINDS.includes(passKind(l)));
    assert.match(passLabel(l), /^cross-os-validation-(?:fix|fresh)$/, "the report's pass label, read as a fix pass (report.mjs isFix)");
  }
  for (const l of ["cross-os-validation-scope-1", "cross-os-validation-fresh-scope-1"]) {
    assert.equal(passKind(l), null, l);
    assert.doesNotMatch(passLabel(l), /-(?:fix|fresh)$/, "no fix pass in the report either");
  }
});

// #538: the cloud sandbox route. The stage holds only the App's token, which has no Actions write: it asks its launcher
// job, as it asks for fresh tokens, and the launcher dispatches exactly the configured workflow on the stage's own branch
// and head with its job token, then hands the run's id back over the stage's socket.

const STAGE = join(import.meta.dirname, "..", "scripts", "stage.mjs");
const CLAIM = "0123456789ab";

test("#538: a sandbox stage's ask goes to its launcher naming the head; the launcher's answer comes back over the stage's own socket, and only its claim's", async () => {
  const home = mkdtempSync(join(tmpdir(), "vm-"));
  mkdirSync(join(home, "pendulum"), { mode: 0o700 });
  const on = new EventEmitter();
  const handed = [];
  // The stage's socket, as stage.mjs reads each hand-over (readHandOver) and passes its messages to the worker.
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => (buf += d));
    c.on("end", () => {
      const h = readHandOver(buf, CLAIM);
      handed.push(h);
      for (const m of h?.messages || []) on.emit("message", m);
    });
  });
  await new Promise((r) => server.listen(join(home, "pendulum", "stage.sock"), r));
  // The launcher's answer, handed over by the real `stage.mjs --deliver` as launch.mjs runs it.
  const deliver = (answer, claim = CLAIM) => promisify(execFile)(process.execPath, [STAGE, "--deliver"], { env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR, PENDULUM_STAGE_CLAIM: claim, PENDULUM_STAGE_CROSS_OS: JSON.stringify(answer) } });
  const asks = [];
  // Per ask, the claim and the answer the launcher hands over: another claim's, one that names no suite, then the run's.
  // An answer for another workflow on the head is another ask's (#1106: a path check's workflow beside cross-OS CI's).
  const answers = [["ffffffffffff", { sha: SHA, workflow: "ci.yml", run: 99, suite: 990 }], [CLAIM, { sha: SHA, workflow: "ci.yml", run: 41, suite: null }], [CLAIM, { sha: SHA, workflow: "nightly.yml", run: 52, suite: 520 }], [CLAIM, { sha: SHA, workflow: "ci.yml", run: 41, suite: 410, reused: true }]];
  // Each answer handed over in turn, as one launcher after another would.
  let delivered = Promise.resolve();
  const send = (m) => {
    const { ask, ...more } = crossOsAsk(m);
    asks.push(stageDispatchBody({ issue: 4, claim: CLAIM, want: "cross-os", ask, more }));
    const next = answers.shift();
    if (next) delivered = delivered.then(() => deliver(next[1], next[0]));
  };
  try {
    const relay = launcherRelay({ send, on, retryMs: 500, againMs: 1 });
    assert.deepEqual(await relay({ workflow: "ci.yml", ref: "pendulum/4", sha: SHA, boundMs: 20_000 }), { sha: SHA, workflow: "ci.yml", run: 41, suite: 410, reused: true });
    await delivered;
    assert.equal(handed[0], null, "another claim's hand-over gives the stage nothing");
    assert.ok(asks.length >= 3, "asked again with no answer, and after one that named no suite");
    for (const a of asks) assert.deepEqual({ ...a, client_payload: { ...a.client_payload, ask: 0 } }, stageDispatchBody({ issue: 4, claim: CLAIM, want: "cross-os", more: { ask: 0, sha: SHA, workflow: "ci.yml", ref: "pendulum/4" } }), "each ask names the workflow, the branch and the head");
    // A refusal's cause is one Pendulum knows, else its own.
    assert.deepEqual(readHandOver(JSON.stringify({ claim: CLAIM, crossOs: { sha: SHA, workflow: "ci.yml", refused: { reason: "cross-OS CI: no", cause: "anything" } } }), CLAIM).messages, [{ type: "pendulum-cross-os", sha: SHA, workflow: "ci.yml", refused: { reason: "cross-OS CI: no", cause: "pendulum" } }]);
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("#538: the launcher dispatches only the configured workflow, on the stage's own branch, at the head it asked for; anything else is refused", () => {
  const inputs = resolveInputs({ env: ON });
  const ask = { workflow: "ci.yml", ref: "pendulum/4", sha: SHA };
  const refusal = (more) => askRefusal({ inputs, issue: 4, ask, actionsToken: "job", ...more })?.refused;
  assert.equal(refusal({}), undefined);
  assert.equal(refusal({ head: SHA, doc: parseYaml(CI) }), undefined);
  // A workflow other than the launcher's setting is a setup gap (the setting changed while the stage ran); another ref or
  // a moved branch is Pendulum's, as no stage of its own asks for one.
  for (const [more, why, cause] of [
    [{ ask: { ...ask, workflow: "release.yml" } }, /^cross-OS CI: the stage asked the launcher for another workflow than ci\.yml, the one cross_os_workflow names in the launcher's settings and the only one it dispatches/, "setup"],
    [{ ask: { ...ask, ref: "main" } }, /^cross-OS CI: the stage asked the launcher for another ref than its branch pendulum\/4, the only one it dispatches on/, "pendulum"],
    [{ ask: { ...ask, ref: "pendulum/5" } }, /another ref than its branch pendulum\/4/, "pendulum"],
    [{ ask: { ...ask, sha: "main" } }, /with no head/, "pendulum"],
    [{ actionsToken: "" }, /the launch job has no token of its own/, "setup"],
    [{ head: "b".repeat(40) }, /^cross-OS CI: pendulum\/4 is at bbbbbbb, not at aaaaaaa, the head the stage asked for: the branch moved/, "pendulum"],
    [{ head: null }, /pendulum\/4 is gone/, "pendulum"],
    // A sandbox that skips the stage's own check of the workflow: the launcher checks it at the head too.
    [{ head: SHA, doc: parseYaml(`${CI}    permissions:\n      contents: write\n`) }, /^cross-OS CI: \.github\/workflows\/ci\.yml grants write \(job test: contents: write\), and a dispatched run would run the branch's code with that token; fix the workflow/, "setup"],
    [{ inputs: resolveInputs({ env: {} }) }, /cross-OS CI off/, "setup"],
  ]) {
    const r = refusal(more);
    assert.match(r?.reason || "", why);
    assert.equal(r.cause, cause);
  }
});

test("#538: the launcher's dispatch goes with the launch job's token, never the App's, after its refusals are checked again at the head read and at the workflow read", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "lib", "cross-os.mjs"), "utf8");
  const fn = src.slice(src.indexOf("export async function launcherDispatch("));
  assert.match(fn, /const actions = \{ token: actionsToken, noRateWait: true \};/);
  assert.match(fn, /\/dispatches`, \{ \.\.\.actions, method: "POST"/, "the dispatch with the job's token");
  const at = (re) => fn.search(re);
  const order = [/const first = refusal\(\);\n\s+if \(first\) return first;/, /git\/ref\/heads\//, /const moved = refusal\(\{ head \}\);\n\s+if \(moved\) return moved;/, /contents\/\.github\/workflows\//, /const granted = refusal\(\{ head, doc \}\);\n\s+if \(granted\) return granted;/, /\/dispatches`/].map(at);
  assert.ok(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), JSON.stringify(order));
});

test("#538 review: another claim's ask is skipped; a second ask on a head reuses its run", () => {
  const cross = (claim) => launchEvent("repository_dispatch", { action: "pendulum-stage", client_payload: { issue: 4, claim, want: "cross-os", ask: 3, sha: SHA, workflow: "ci.yml", ref: "pendulum/4" } });
  const record = { claim: CLAIM, stage: "work", state: "running", leaseUntil: new Date(Date.now() + 60_000).toISOString() };
  assert.deepEqual(launchDecision({ ev: cross(CLAIM), state: "Running", record, fromSelf: true }), { crossOs: true });
  assert.match(launchDecision({ ev: cross("ffffffffffff"), state: "Running", record, fromSelf: true }).skip, /not the claim the sandbox record carries/);
  assert.equal(reusableRun([run(41)], "ci.yml", SHA).id, 41, "the run the first ask made");
});

test("#518 B1: a needs: failure that skips a leg is no green: the stage Blocks as the work's, with no fix pass; a leg that did not run otherwise is a setup gap", () => {
  const skipped = { status: "completed", conclusion: "skipped" };
  const work = legsVerdict(SETTING, SHA, [check("build", red), check(MAC, green), check(WIN, skipped)]);
  assert.equal(work.cause, "work");
  assert.match(work.reason, /^cross-OS CI: test \(windows-2025, 1\/1\) skipped on aaaaaaa, so it did not run: the run's job build ended failure first/);
  assert.equal(legsVerdict(SETTING, SHA, [check(MAC, green), check(WIN, { status: "completed", conclusion: "neutral" })]).cause, "setup");
});

test("#697: a dispatched run that completed without its legs ends the wait at once: a setup Block naming the run, the head and the legs", () => {
  const done = run(7, green);
  const r = legsUnmade(SETTING, done, SHA, [check("build", green)]);
  assert.equal(r.cause, "setup");
  assert.equal(r.reason, `cross-OS CI: workflow run 7 of ci.yml on aaaaaaa completed success without the legs ${MAC}; ${WIN}; fix cross_os_checks or the workflow, then resume through Draft; a change to cross-OS CI since this stage started applies to stages started after it is read (in local mode, once serve starts again)`);
  assert.equal(legsUnmade(SETTING, run(7), SHA, []), null, "still running");
  assert.equal(legsUnmade(SETTING, run(7, { status: "completed", conclusion: "cancelled" }), SHA, []), null, "a cancelled run may be replaced");
});
