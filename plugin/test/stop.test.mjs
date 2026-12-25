// Stopping one Objective (#207): removing its pendulum:objective label, or closing its issue. The running stage sees it
// on its watch, ends its harness passes (spend recorded), leaves its PR a draft and exits; no tick, loop or relaunch
// picks it up again; the dispatcher tidies a stopped one no stage holds. applyStop's reads and writes are stopSteps',
// driven with GitHub's answers as plain values; the stopped pass's timing is stopDue's.
import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { STOP_GRACE_MS, claimExit, holdIfStopped, reopenExit, requestStageStop, resetStageStop, reviewCueTrusted, stageStopped, stopCause, stopSteps, stoppedRecords } from "../scripts/lib/stop.mjs";
import { REVIEW_LABEL, setPendulumApp, setSelf, sumSpend } from "../scripts/lib/logic.mjs";
import { stopDue } from "../scripts/dispatch.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

const issue = (labels, state = "open", number = 7) => ({ number, state, labels: labels.map((name) => ({ name })), body: "", updated_at: new Date().toISOString(), user: { login: "maintainer" } });

test("the stage's stop: asked once, its exit claimed once, and the main flow parked after it", async () => {
  resetStageStop();
  try {
    let passed = false;
    await holdIfStopped().then(() => (passed = true));
    assert.equal(passed, true, "a running stage goes on");
    assert.equal(requestStageStop("unlabeled"), true);
    assert.equal(requestStageStop("closed"), false, "the first cause stands");
    assert.equal(stageStopped(), "unlabeled");
    let after = false;
    holdIfStopped().then(() => (after = true));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(after, false, "after the stop the stage's flow makes no more changes");
    assert.equal(claimExit(), true);
    assert.equal(claimExit(), false, "the stage's end is written once");
  } finally {
    resetStageStop();
  }
});

test("stoppedRecords: a pass the stop ended before it reported dollars, and one still running, are runs of unknown cost, never a reading", () => {
  const passes = [
    { label: "work-1", usd: 1.5, ok: true },
    { label: "work-2", usd: null, stopped: true, usdUnknown: 1, usdUnknownWhy: ["unreported"], basis: "unknown" },
    { label: "fix", usd: 0, stopped: true, noRun: true },
    { label: "codex", usd: 0.2, stopped: true },
  ];
  const open = [{ label: "work-3", usd: null, usdUnknown: 1, usdUnknownWhy: ["unreported"], stopped: true }];
  const out = stoppedRecords(passes, open);
  assert.deepEqual(out, [...passes, ...open], "every record as it was: nothing priced from a stream");
  assert.deepEqual(sumSpend(out), { usd: 1.7, unknown: 2 }, "the stopped and the running pass count as unknown, never $0");
});

const kind = (s) => s.read ?? s.write;
const show = (s) => [kind(s), s.number ?? s.issue ?? s.pr ?? s.id, s.label].filter((x) => x != null).join(" ");
/** stopSteps on `issue` with no board, answered by kind (`more` replaces any): #7's PR #70, in the merge queue. */
const stop = (issue, opt, more = {}) => stepsOf(stopSteps(issue, { project: null, ...opt }), inOrder({ pr: (s) => (s.issue === 7 ? { number: 70, node_id: "PR_70" } : null), queue: { state: "QUEUED" }, dequeue: {}, draft: {}, unlabel: {}, "drop-kept": {}, state: {}, card: {}, ...more }, kind));

test("applyStop: the open PR leaves the merge queue and goes back to a draft without the review label; the state label comes off; a closed issue's labels are the Done pass's, and its dropped heads go", async () => {
  const open = await stop(7, {});
  assert.deepEqual(open.value, []);
  assert.deepEqual(open.asked.map(show), ["pr 7", "queue 70", "dequeue PR_70", "draft 70", "unlabel 70 pendulum:review-trigger", "state 7", "card 7"]);
  const closed = await stop(7, { closed: true });
  assert.deepEqual(closed.asked.map(show), ["pr 7", "queue 70", "dequeue PR_70", "draft 70", "unlabel 70 pendulum:review-trigger", "drop-kept 7"], "a closed issue: only its PR and its dropped heads");
  const none = await stop(8, { closed: true });
  assert.deepEqual(none.asked.map(show), ["pr 8", "drop-kept 8"], "no PR: only dropped heads to delete");
  // Each step is tried whatever the one before did; a PR given is not looked up, one not queued is not dequeued, and
  // its node id is read only when not given.
  const failed = await stop(7, { pr: { number: 70 } }, { queue: [{ state: "QUEUED" }], pull: { node_id: "PR_70" }, draft: refusal(502) });
  assert.deepEqual(failed.asked.map(show), ["queue 70", "pull 70", "dequeue PR_70", "draft 70", "unlabel 70 pendulum:review-trigger", "state 7", "card 7"]);
  assert.deepEqual(failed.value, ["PR #70 to draft: HTTP 502"]);
  const idle = await stop(7, { pr: { number: 70, node_id: "PR_70" }, closed: true }, { queue: null });
  assert.deepEqual(idle.asked.map(show), ["queue 70", "draft 70", "unlabel 70 pendulum:review-trigger", "drop-kept 7"]);
});

test("the stopped pass: an Objective In review is tidied at once; a Running one only once its stage had time to stop itself", () => {
  const now = Date.parse("2031-03-02T02:00:00Z");
  const ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(stopDue("pendulum:in-review", null, now), "tidy");
  assert.equal(stopDue("pendulum:running", ago(60_000), now), "wait", "a stage may still be stopping itself");
  assert.equal(stopDue("pendulum:running", ago(STOP_GRACE_MS + 60_000), now), "tidy", "its stage died, or never saw the stop");
  assert.equal(stopDue("pendulum:running", null, now), "tidy", "no stop time on the timeline");
  assert.equal(stopDue("pendulum:running", undefined, now), "retry", "a stop time that cannot be read waits for the next tick");
  // What the pass takes: a stopped one (its label off, or made a draft), never one that may run.
  const issue = (labels, state = "open") => ({ number: 7, state, labels: labels.map((name) => ({ name })) });
  assert.equal(stopCause(issue(["pendulum:running"]), "pendulum:objective"), "unlabeled");
  assert.equal(stopCause(issue(["pendulum:objective", "pendulum:draft", "pendulum:in-review"]), "pendulum:objective"), "draft");
  assert.equal(stopCause(issue(["pendulum:objective", "pendulum:running"]), "pendulum:objective"), null);
});

const SCRIPTS = join(import.meta.dirname, "..", "scripts");
const LIB = (f) => pathToFileURL(join(SCRIPTS, "lib", f)).href;

test("stopStage: the stage's end on a stop: its passes settled into its records with their spend, its PR a draft, finish('stopped'); once only", async () => {
  const root = mkdtempSync(join(tmpdir(), "stop-stage-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(
    join(root, "bin", "codex"),
    `#!${process.execPath}
console.log(JSON.stringify({ type: "thread.started", thread_id: "01a1c6ba-16b2-7a13-b2da-47bf51b4e724" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200000, cached_input_tokens: 100000, cache_write_input_tokens: 0, output_tokens: 5000, reasoning_output_tokens: 0 } }));
require("node:fs").writeFileSync(process.env.FAKE_STATE + "/printed", "");
setTimeout(() => {}, 60000);
`,
    { mode: 0o755 },
  );
  const script = `
    import { existsSync } from "node:fs";
    import { runHarness } from ${JSON.stringify(LIB("harness.mjs"))};
    import { stopStage } from ${JSON.stringify(LIB("session.mjs"))};
    // The tidy (stop.mjs applyStop, stopSteps') recorded: what it is given.
    const tidies = [];
    const tidy = async (repo, issue, how) => tidies.push({ issue, ...how });
    const root = process.env.FAKE_STATE;
    const records = [];
    const run = runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "p", maxUsd: 0, cwd: root, env: { HOME: process.env.HOME, PATH: process.env.PATH, FAKE_STATE: root }, timeoutMs: 120_000, label: "work-1" });
    const started = Date.now();
    while (!existsSync(root + "/printed") && Date.now() - started < 20_000) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));
    const ends = [];
    const finish = async (exit, reason) => ends.push({ exit, reason, records: records.map((r) => ({ label: r.label, stopped: r.stopped, usd: r.usd })) });
    const repo = { owner: "acme", name: "app", full: "acme/app" };
    const took = await stopStage({ cause: "unlabeled", label: "pendulum:objective", repo, issue: 7, pr: { number: 70 }, records, finish, opts: { token: "t" }, tidy });
    const again = await stopStage({ cause: "closed", label: "pendulum:objective", repo, issue: 7, pr: { number: 70 }, records, finish, opts: { token: "t" }, tidy });
    process.stdout.write(JSON.stringify({ took, again, ms: Date.now() - started, ends, tidies, home: (await import("node:os")).homedir() }) + "\\n");
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { HOME: process.env.HOME, PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: process.env.TMPDIR, FAKE_STATE: root, CODEX_HOME: join(root, "codex"), GITHUB_API_URL: "http://127.0.0.1:9" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  assert.equal(await new Promise((r) => child.on("exit", r)), 0, err);
  const r = JSON.parse(out.trim().split("\n").at(-1));
  assert.equal(r.home, homedir(), "#318: the stage process runs on the test's fake home");
  assert.equal(r.took, true);
  assert.equal(r.again, false, "a second stop writes nothing");
  assert.ok(r.ms < 40_000, `the stop waited on the pass (${r.ms} ms)`);
  assert.equal(r.ends.length, 1);
  assert.equal(r.ends[0].exit, "stopped");
  assert.equal(r.ends[0].reason, "`pendulum:objective` was removed");
  assert.equal(r.ends[0].records.length, 1, "the pass still running at the stop is in the records");
  assert.equal(r.ends[0].records[0].stopped, true);
  assert.ok(r.ends[0].records[0].usd > 0, "with the turn it reported");
  assert.deepEqual(r.tidies, [{ issue: 7, pr: { number: 70 }, closed: false }], "its PR a draft, its state label off: once");
});

test("#911: a stop that came while a review round's exit was committed stops the stage once it goes on to its next round", async () => {
  resetStageStop();
  const { commitExit, stopping } = await import("../scripts/lib/stop.mjs");
  commitExit();
  requestStageStop("unlabeled");
  assert.deepEqual([reopenExit(), stopping()], ["unlabeled", true]);
  resetStageStop();
});

test("#1376: the review label starts a review only when Pendulum or a writer applied it last", async () => {
  setSelf("pendulum-app[bot]");
  try {
    const by = (login, type = "User") => [{ event: "labeled", label: { name: REVIEW_LABEL }, actor: { login, type }, created_at: "2026-12-14T09:00:00Z" }];
    const writer = async (a) => a.login === "kirk";
    assert.deepEqual(await Promise.all([by("pendulum-app[bot]", "Bot"), by("kirk"), by("triager")].map((e) => reviewCueTrusted(e, writer))), [true, true, false]);
    // A person's local route: Pendulum's App applied the label, known by the App id GitHub's event carries.
    setSelf("kirk");
    setPendulumApp(7);
    const viaApp = (id, slug) => [{ ...by(`${slug}[bot]`, "Bot")[0], performed_via_github_app: { id, slug } }];
    assert.deepEqual([await reviewCueTrusted(viaApp(8, "other-app"), writer), await reviewCueTrusted(viaApp(7, "pendulum-app"), writer)], [false, true]);
    // GitHub names no App on the event itself (#1683): the App's comment on the Objective shows its bot, and no other's.
    const said = (id, slug) => async () => [{ user: { login: `${slug}[bot]`, type: "Bot" }, performed_via_github_app: { id, slug }, body: "" }];
    const cue = (login, comments) => (setPendulumApp(7), reviewCueTrusted(by(login, "Bot"), writer, comments));
    assert.deepEqual(
      [
        await cue("pendulum-app[bot]", said(7, "pendulum-app")),
        await cue("other-app[bot]", said(7, "pendulum-app")),
        await cue("other-app[bot]", said(8, "other-app")),
        await cue("pendulum-app[bot]", async () => Promise.reject(new Error("HTTP 502"))),
      ],
      [true, false, false, "unread"],
    );
  } finally {
    setSelf(null);
    setPendulumApp(null);
  }
});
