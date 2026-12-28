// A stopped stage makes no change after its stop (#222 review): its flow parks after a pass the stop ended, starts no
// command, push or PR change, never merges a stopped Objective, never overrides an exit of its own already under way,
// writes its spend before its GitHub tidy, and writes what it knows at once when its end runs out of time.
import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { confirmRunning, resetStageStop } from "../scripts/lib/stop.mjs";
import { mergeGate, progressReporter } from "../scripts/lib/session.mjs";
import { refusingOrigin } from "./ports.mjs";
import { SELF, mergeOf } from "./fixtures/merge-steps.mjs";
import { refusal } from "./fixtures/steps.mjs";
import { setSelf } from "../scripts/lib/logic.mjs";

const SCRIPTS = join(import.meta.dirname, "..", "scripts");
const LIB = (f) => pathToFileURL(join(SCRIPTS, "lib", f)).href;
// Where a stage process's GitHub calls go: nowhere that answers, so a call made is a call that fails.
const dead = await refusingOrigin();
after(() => dead.close());

/** A fake Codex that reports one turn and runs on for a minute unless it is ended. */
function fakeCodex(root) {
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    join(root, "bin", "codex"),
    `#!${process.execPath}
// Stubborn: the handler is in place before anything is printed, and FAKE_STUBBORN names the file that says so (#1035).
if (process.env.FAKE_STUBBORN) {
  process.on("SIGTERM", () => {});
  require("node:fs").writeFileSync(process.env.FAKE_STUBBORN, "");
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "01a1c6ba-16b2-7a13-b2da-47bf51b4e724" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200000, cached_input_tokens: 100000, cache_write_input_tokens: 0, output_tokens: 5000, reasoning_output_tokens: 0 } }));
setTimeout(() => {}, 60000);
`,
    { mode: 0o755 },
  );
}

/** Run `script` (an ES module body) in its own process; resolves with its last stdout line as JSON. */
async function stage(script, root, timeoutMs = 90_000) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { HOME: process.env.HOME, PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: process.env.TMPDIR, FAKE_STATE: root, CODEX_HOME: join(root, "codex"), GITHUB_API_URL: dead.origin }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const code = await new Promise((r) => child.on("exit", r));
  clearTimeout(timer);
  const last = out.trim().split("\n").at(-1);
  let json;
  try {
    json = JSON.parse(last);
  } catch {
    json = null;
  }
  return { code, json, out, err };
}

test("#318: a stage process the tests start runs on the test's fake home, never the real one", async () => {
  const root = mkdtempSync(join(tmpdir(), "stop-race-home-"));
  const r = await stage(`process.stdout.write(JSON.stringify({ home: (await import("node:os")).homedir() }) + "\\n");`, root);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.home, homedir());
});

test("after the stop no repository command starts, no PR is opened or rewritten and no answer is posted", async () => {
  const root = mkdtempSync(join(tmpdir(), "stop-guards-"));
  const script = `
    import { sh } from ${JSON.stringify(pathToFileURL(join(SCRIPTS, "lib", "checkout.mjs")).href)};
    import { publishPr } from ${JSON.stringify(LIB("handoff.mjs"))};
    import { postAnswers } from ${JSON.stringify(LIB("answers.mjs"))};
    import { requestStageStop } from ${JSON.stringify(LIB("stop.mjs"))};
    const root = process.env.FAKE_STATE;
    const repo = { owner: "acme", name: "app", full: "acme/app" };
    requestStageStop("unlabeled");
    // A command or a GitHub call that started settles, either way (GitHub's address refuses every connection).
    const settled = [];
    const done = (what) => () => settled.push(what);
    sh(root, "echo ran >> " + root + "/ran").then(done("sh"), done("sh"));
    publishPr(repo, { branch: "pendulum/7", base: "main", issue: 7, issueTitle: "t", prText: "Title\\n\\nBody" }, { token: "t" }).then(done("publish"), done("publish"));
    postAnswers(repo, { prNumber: 70, issue: 7, head: "abc", text: JSON.stringify([{ id: 1, body: "done" }]), findings: [{ id: 1 }] }, { token: "t" }).then(done("replies"), done("replies"));
    // Nothing left to do is the event loop running dry: a command or a request that had started would hold it open.
    process.on("beforeExit", () => {
      process.stdout.write(JSON.stringify({ settled }) + "\\n");
      process.exit(0);
    });
  `;
  const r = await stage(script, root, 30_000);
  assert.ok(r.json, r.err);
  assert.deepEqual(r.json.settled, []);
  assert.equal(existsSync(join(root, "ran")), false, "no command ran");
});

test("confirmRunning and the merge pass: a stopped Objective asks for the stop and never merges; a running one goes on; an unread issue merges nothing", async () => {
  const OBJ = "pendulum:objective";
  const issue = (labels, state = "open") => ({ number: 7, state, labels: labels.map((name) => ({ name })) });
  const asked = [];
  const confirm = (labels) => Promise.race([confirmRunning({ read: async () => issue(labels), label: OBJ, onStop: (c) => asked.push(c) }), new Promise((r) => setTimeout(() => r("parked"), 50))]);
  assert.equal(await confirm([]), "parked", "the caller parks");
  assert.deepEqual(asked, ["unlabeled"]);
  assert.equal(await confirm([OBJ]), true);
  assert.deepEqual(asked, ["unlabeled"]);
  assert.equal(mergeGate(issue([]), OBJ), "stopped");
  assert.equal(mergeGate(issue([OBJ], "closed"), OBJ), "stopped");
  assert.equal(mergeGate(issue([OBJ]), OBJ), null);
  assert.equal(mergeGate(null, OBJ), "pending", "an issue that cannot be read merges nothing now");
  // The merge pass: the dispatcher's listed issue costs no read, and the gate decides before anything else of the pass.
  setSelf(SELF);
  try {
    const listed = await mergeOf({ issueData: issue([]) });
    assert.deepEqual([listed.value, listed.names], ["stopped", ["pr"]]);
    const read = await mergeOf({}, { issue: issue([OBJ], "closed") });
    assert.deepEqual([read.value, read.names], ["stopped", ["pr", "issue"]]);
    const unread = await mergeOf({}, { issue: refusal(502) });
    assert.deepEqual([unread.value, unread.names], ["pending", ["pr", "issue"]]);
  } finally {
    setSelf(null);
  }
});

test("#1810: a stage committed to its exit reads its issue no more", async () => {
  resetStageStop();
  let reads = 0;
  const confirm = (commit) => confirmRunning({ read: async () => ((reads += 1), { number: 7, state: "open", labels: [{ name: "pendulum:objective" }] }), label: "pendulum:objective", onStop: () => {}, commit });
  try {
    assert.deepEqual([await confirm(true), await confirm(false), reads], [true, true, 1]);
  } finally {
    resetStageStop();
  }
});

test("stopStage: a stop racing the stage's own exit (being applied, or its merge) ends nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "stop-commit-"));
  const script = `
    import { stopStage } from ${JSON.stringify(LIB("session.mjs"))};
    import { commitExit } from ${JSON.stringify(LIB("stop.mjs"))};
    const repo = { owner: "acme", name: "app", full: "acme/app" };
    commitExit();
    const ends = [];
    const tidied = [];
    const took = await stopStage({ cause: "closed", label: "pendulum:objective", repo, issue: 7, pr: { number: 70 }, records: [], finish: async (e) => ends.push(e), opts: { token: "t" }, tidy: async () => tidied.push(1) });
    process.stdout.write(JSON.stringify({ took, ends, tidied, again: commitExit() }) + "\\n");
    process.exit(0);
  `;
  const r = await stage(script, root, 30_000);
  assert.ok(r.json, r.err);
  assert.deepEqual(r.json, { took: false, ends: [], tidied: [], again: true });
});

test("stopStage: the usage and spend line first, then a tidy bounded in time; a pass still running is a run of unknown cost; an end that runs out of time is written at once", async () => {
  const root = mkdtempSync(join(tmpdir(), "stop-money-"));
  fakeCodex(root);
  const script = (finishHangs) => `
    import { runHarness, stageSpendSoFar } from ${JSON.stringify(LIB("harness.mjs"))};
    import { stopStage } from ${JSON.stringify(LIB("session.mjs"))};
    import { existsSync, rmSync } from "node:fs";
    const root = process.env.FAKE_STATE;
    const repo = { owner: "acme", name: "app", full: "acme/app" };
    // A pass whose process ignores the stop's SIGTERM: still running when the short settle ends.
    const ready = root + "/stubborn-ready";
    rmSync(ready, { force: true });
    runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "p", maxUsd: 0, cwd: root, env: { HOME: process.env.HOME, PATH: process.env.PATH, FAKE_STUBBORN: ready }, timeoutMs: 120_000, label: "work-1" });
    const t0 = Date.now();
    while (!(existsSync(ready) && (await stageSpendSoFar()).unknown > 0) && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 20));
    const order = [];
    const records = [];
    const finish = async (exit) => {
      order.push("finish");
      if (${finishHangs}) return new Promise(() => {});
    };
    // The tidy (the PR to a draft, the labels) never answers.
    const tidy = () => (order.push("tidy"), new Promise(() => {}));
    let exited = null;
    let ended = null;
    // The stop's own exit, when its time runs out, is the moment to read it: the stop is still pending then.
    let exiting;
    const exitCalled = new Promise((r) => (exiting = r));
    const took = stopStage({ cause: "unlabeled", label: "pendulum:objective", repo, issue: 7, pr: { number: 70, node_id: "PR_70" }, records, finish, tidy, opts: { token: "t" }, settleMs: 1, tidyMs: 50, exitMs: ${finishHangs ? 300 : 60_000}, endNow: (recs) => (ended = recs.map((r) => ({ label: r.label, usd: r.usd, unknown: r.usdUnknown ?? 0 }))), exit: (code) => ((exited = code), exiting()) });
    const result = await Promise.race([took, exitCalled.then(() => "pending")]);
    process.stdout.write(JSON.stringify({ result, order, ms: Date.now() - t0, exited, ended, records: records.map((r) => ({ label: r.label, usd: r.usd, unknown: r.usdUnknown ?? 0 })) }) + "\\n");
    process.exit(0);
  `;
  const r = await stage(script(false), root, 60_000);
  assert.ok(r.json, r.err);
  assert.equal(r.json.result, true, "the hung tidy does not hold the stage");
  assert.deepEqual(r.json.order, ["finish", "tidy"], "the end is written before the tidy");
  assert.equal(r.json.exited, null);
  assert.equal(r.json.records.length, 1);
  assert.deepEqual(r.json.records, [{ label: "work-1", usd: null, unknown: 1 }], "the pass still running is a run of unknown cost, never $0 and never a reading");
  const late = await stage(script(true), root, 60_000);
  assert.ok(late.json, late.err);
  assert.equal(late.json.result, "pending");
  assert.equal(late.json.exited, 1, "past its time the stage exits");
  assert.deepEqual(late.json.ended, [{ label: "work-1", usd: null, unknown: 1 }], "having written what it knew at once");
});

test("the backstop's spend write: a final figure set but not landed is written at once", async () => {
  const now = [];
  const writer = { write: async () => 9, writeNow: (id, body) => (now.push({ id, body }), { ok: true }) };
  const progress = progressReporter({ owner: "acme", name: "app", full: "acme/app" }, 7, { token: "t" }, { stage: "work", runId: "1", soFar: null, writer });
  await progress("harness");
  await progress.settled();
  progress.spend(1.5);
  progress.flushNow();
  assert.equal(now.length, 1);
  assert.equal(now[0].id, 9);
  assert.match(now[0].body, /<!-- pendulum:spend \{"usd":1\.5\} -->/);
});
