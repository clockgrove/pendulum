// #529: a work or review job cancelled on GitHub Actions while its harness runs. The runner sends the step's process
// SIGINT, then SIGTERM, then kills what is left; the stage writes its own usage record (`exit: cancelled`) on the first,
// before it exits and before the seal step uploads the directory, and that record counts its stage once.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { priceCodex } from "../scripts/lib/usage.mjs";
import { prepareUpload } from "../scripts/lib/seal.mjs";
import { laneReap, reapSteps, setAgent } from "../scripts/lib/proc.mjs";
import { dropSessions, keepSession } from "../scripts/lib/claude-runner.mjs";
import { cancelledEnd, savedSessionNow } from "../scripts/lib/session.mjs";
import { cancelFields } from "../scripts/worker.mjs";
import { scoreObjective } from "../../bench/lib/objective.mjs";
import { loadPrices } from "../../bench/lib/cost.mjs";
import { cleanMerge } from "../../bench/test/fixtures/github.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const SCRIPTS = join(ROOT, "plugin", "scripts");
const LIB = (f) => pathToFileURL(join(SCRIPTS, "lib", f)).href;

const until = async (check, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return check();
};
const kill = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone
  }
};

test("a work stage cancelled on Actions writes its own record, keyed by its progress comment's run and naming its account", () => {
  const env = { GITHUB_RUN_ID: "4242", PENDULUM_STAGE_ACCOUNT: "alpha" };
  const stage = { progress: null, inputs: { harness: "claude", model: "claude-opus-5-5" }, ran: { worker: "claude-opus-5-5" }, passes: 0, credentialBasis: "api", billing: "api", relay: null };
  // The progress comment's run once the stage has one (#506), its job's run before.
  assert.equal(cancelFields(stage, env).progressRun, "4242");
  assert.equal(cancelFields({ ...stage, progress: { runId: "4242-2" } }, env).progressRun, "4242-2");
  const usageDir = join(mkdtempSync(join(tmpdir(), "cancel-")), "u");
  mkdirSync(usageDir);
  const record = cancelledEnd("SIGTERM", { usageDir, fields: () => cancelFields(stage, env) });
  assert.deepEqual(JSON.parse(readFileSync(join(usageDir, "result.json"), "utf8")), record);
  const pick = (r, keys) => Object.fromEntries(keys.map((k) => [k, r[k]]));
  assert.deepEqual(pick(record, ["exit", "reason", "harness", "model", "progressRun", "account", "spendInProgress", "standIn", "session"]), {
    exit: "cancelled",
    reason: "the job was cancelled (SIGTERM)",
    harness: "claude",
    model: "claude-opus-5-5",
    progressRun: "4242",
    account: "alpha",
    // Every route's stage writes a spend line (#527): daily_usd counts the stage from that line, never this record too.
    spendInProgress: true,
    // Written by the stage itself: no stand-in, which a scorer would set aside for the comment.
    standIn: undefined,
    session: null,
  });
  assert.equal(cancelledEnd("SIGINT", { usageDir, fields: () => cancelFields(stage, env) }), null, "a record the stage wrote already stands");
});

// The record a work stage cancelled while its one pass ran leaves (cancelledEnd): that pass a run of unknown cost.
const CANCELLED = { exit: "cancelled", reason: "the job was cancelled (SIGTERM)", harness: "claude", model: "claude-opus-5-5", progressRun: "4242", account: "alpha", spendInProgress: true, usd: null, usdUnknown: 1, usdUnknownWhy: ["unreported"], runs: 0, passes: 1, billing: "api", usdByBilling: { api: 0 }, session: null };

test("the cancelled stage's record joins its stage once in the scorecard, beside its progress comment", () => {
  // The stage's progress comment as the stopped stage leaves it: keyed by its run, with the spend line its stop's write
  // set (session.mjs progressReporter), the pass it stopped as a run of unknown cost.
  const c = cleanMerge(7);
  const app = c.issueComments[0].user;
  c.issueComments.push({ user: app, created_at: "2031-03-02T01:02:00Z", body: '<!-- pendulum:7:progress:work:4242 -->\nPendulum work run 4242: started 01:02Z, 3 min at the last line.\n- 01:02Z harness claude (claude-opus-5-5) attempt 1\n<!-- pendulum:spend {"usd":0,"usdUnknown":1,"usdUnknownWhy":["unreported"]} -->' });
  c.usage = [{ ...CANCELLED, artifact: "pendulum-usage-7/result.json", workflowRun: 4242 }];
  c.harness = "claude";
  const row = scoreObjective(c, { prices: loadPrices(), now: Date.parse("2031-04-01T00:00:00Z") });
  assert.equal(row.cost.parts.length, 1, JSON.stringify(row.cost.parts));
  assert.equal(row.cost.parts[0].artifact, "pendulum-usage-7/result.json", "the stage's own record, which names its comment, not the comment's line beside it");
  assert.deepEqual([row.cost.usd, row.cost.usdUnknown, row.cost.usdUnknownWhy], [null, 1, ["unreported"]]);
});

test("the cancelled stage's record is uploaded readable, outside the seal, and binds the sealed stream", async () => {
  const usage = join(mkdtempSync(join(tmpdir(), "cancel-up-")), "u");
  mkdirSync(usage);
  writeFileSync(join(usage, "result.json"), JSON.stringify(CANCELLED));
  writeFileSync(join(usage, "events.jsonl"), '{"type":"system"}\n');
  const to = join(mkdtempSync(join(tmpdir(), "upload-")), "up");
  const r = await prepareUpload({ from: usage, to, policy: "sealed", key: Buffer.alloc(32, 7), bind: { issue: 7, stage: "work" } });
  assert.deepEqual(r.sealed, ["events.jsonl"]);
  assert.equal(JSON.parse(readFileSync(join(to, "result.json"), "utf8")).exit, "cancelled");
  assert.ok(existsSync(join(to, "transcript.sealed")) && !existsSync(join(to, "events.jsonl")));
});

/** A Claude Code session's files as the agent's capture holds them (claude-runner.mjs keepSession): a tar and its names. */
function capture(dir, id, text) {
  mkdirSync(join(dir, "proj"), { recursive: true });
  writeFileSync(join(dir, "proj", `${id}.jsonl`), text);
  return { tar: execFileSync("tar", ["-cf", "-", "-C", dir, `proj/${id}.jsonl`], { env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" } }), files: [`proj/${id}.jsonl`] };
}

/** `fn` with an agent uid set and `PATH` led by a directory whose `tar` and `find` record that they ran. */
function asAgentWithPlantedTools(fn) {
  const planted = mkdtempSync(join(tmpdir(), "planted-"));
  const ran = join(planted, "ran");
  for (const t of ["tar", "find"]) writeFileSync(join(planted, t), `#!/bin/sh\necho ${t} >> ${ran}\nexit 0\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${planted}:${path}`;
  setAgent({ user: "pendulum-agent", home: join(planted, "agent-home") });
  try {
    return fn(() => (existsSync(ran) ? readFileSync(ran, "utf8") : ""));
  } finally {
    setAgent(null);
    dropSessions();
    process.env.PATH = path;
  }
}

test("on the agent uid, the cancelled stage's session is unpacked by the system's tar and find, never one on PATH, and masked", () => {
  asAgentWithPlantedTools((planted) => {
    const usageDir = join(mkdtempSync(join(tmpdir(), "agent-session-")), "u");
    mkdirSync(usageDir);
    const id = "5b0c3a1e-7d6f-4a40-9a51-0c1e2f3a4b5c";
    keepSession(id, capture(mkdtempSync(join(tmpdir(), "cap-")), id, '{"note":"s3cret-value"}\n'));
    const saved = savedSessionNow({ harness: "claude", sessionId: id, usageDir, checkout: "/c", secrets: ["s3cret-value"] });
    assert.equal(planted(), "", "no tar or find from PATH ran");
    assert.deepEqual([saved.id, saved.files], [id, [`proj/${id}.jsonl`]]);
    assert.equal(readFileSync(join(usageDir, "transcript", "proj", `${id}.jsonl`), "utf8"), '{"note":"***"}\n');
    assert.deepEqual(readdirSync(join(usageDir, "..")).sort(), ["u"], "nothing of the copy left beside the usage directory");
  });
});

/** A fake Codex: one turn per call; FAKE_HANG=1 writes `<FAKE_STATE>/running` and never reports its turn. */
function fakeCodex(bin) {
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
const fs = require("node:fs");
const id = "01a1c6ba-16b2-7a13-b2da-47bf51b4e724";
console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
if (process.env.FAKE_HANG === "1") { fs.writeFileSync(process.env.FAKE_STATE + "/running", String(process.pid)); setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000); }
else console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 60000, cached_input_tokens: 30000, cache_write_input_tokens: 0, output_tokens: 1500, reasoning_output_tokens: 0 } }));
`, { mode: 0o755 });
}

test("a stage cancelled after a finished pass keeps that pass's dollars and its session, the running pass unknown beside them", async () => {
  const root = mkdtempSync(join(tmpdir(), "cancel-pass-"));
  mkdirSync(join(root, "bin"));
  fakeCodex(join(root, "bin"));
  const usage = join(root, "u");
  // A stage as worker.mjs wires it on Actions: onCancel's end on cancelledEnd, a real finished pass, then one that hangs.
  const script = `
    import { join } from "node:path";
    import { mkdirSync, writeFileSync } from "node:fs";
    import { runHarness } from ${JSON.stringify(LIB("harness.mjs"))};
    import { cancelledEnd, onCancel } from ${JSON.stringify(LIB("session.mjs"))};
    const root = process.env.FAKE_STATE;
    const usageDir = ${JSON.stringify(usage)};
    mkdirSync(usageDir, { recursive: true });
    const env = { HOME: process.env.HOME, PATH: process.env.PATH, FAKE_STATE: root };
    onCancel((sig) => cancelledEnd(sig, { usageDir, mask: [join(usageDir, "events.jsonl")], secrets: ["s3cret-value"], fields: () => ({ harness: "codex", model: "gpt-6.1-sol", progressRun: "5150", account: null, passes: 2, credentialBasis: "none" }), sessionOf: (recs) => ({ harness: "codex", sessionId: recs.map((r) => r?.sessionId).filter(Boolean).at(-1) ?? null, also: [], checkout: "/c" }) }));
    const pass = (more = {}) => runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "p", maxUsd: 0, cwd: root, env: { ...env, ...more }, timeoutMs: 60_000, eventsFile: join(usageDir, "events.jsonl"), label: "work-1" });
    const first = await pass();
    // The session's rollout, as Codex keeps it, with a secret the stage holds in it.
    const dir = join(process.env.CODEX_HOME, "sessions", "2026", "11", "10");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "rollout-2026-11-10T10-30-46-" + first.sessionId + ".jsonl"), '{"note":"s3cret-value"}\\n');
    process.stdout.write("first " + first.usd + "\\n");
    await pass({ FAKE_HANG: "1" });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { HOME: root, PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: process.env.TMPDIR, FAKE_STATE: root, CODEX_HOME: join(root, "codex") }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  const running = join(root, "running");
  try {
    assert.ok(await until(() => existsSync(running) || child.exitCode !== null), out);
    assert.ok(existsSync(running), out);
    child.kill("SIGINT");
    assert.equal(await exited, 130, out);
  } finally {
    child.kill("SIGKILL");
    if (existsSync(running)) kill(Number(readFileSync(running, "utf8")));
  }
  const pass = priceCodex("gpt-6.1-sol", { input: 60000, output: 1500, cached: 30000, written: 0 });
  assert.ok(pass > 0);
  const rec = JSON.parse(readFileSync(join(usage, "result.json"), "utf8"));
  assert.equal(Number(/first (\S+)/.exec(out)?.[1]), pass, out);
  assert.deepEqual([rec.exit, rec.reason, rec.usd, rec.usdUnknown, rec.usdUnknownWhy, rec.runs], ["cancelled", "the job was cancelled (SIGINT)", pass, 1, ["unreported"], 2], "the finished pass's dollars kept, the running pass unknown beside them");
  assert.equal(rec.session?.id, "01a1c6ba-16b2-7a13-b2da-47bf51b4e724", "the finished pass's session, saved for the next stage");
  assert.deepEqual(rec.session.files, ["2026/11/10/rollout-2026-11-10T10-30-46-01a1c6ba-16b2-7a13-b2da-47bf51b4e724.jsonl"]);
  assert.equal(readFileSync(join(usage, "transcript", rec.session.files[0]), "utf8"), '{"note":"***"}\n', "masked like every saved session");
});

// #532: on Actions the harness runs as the agent uid in systemd units (proc.mjs asAgent), outside the step's process
// tree: neither the stage's exit nor the runner's kill reaches it, and on a self-hosted runner it runs on. The cancelled
// stage reaps them itself, right after its record and before its masking and session copy, within the runner's grace.

/**
 * A stage as worker.mjs wires it on Actions with the agent set up (systemd), its reap's sudo, systemctl and pkill fakes in
 * a directory of their own (onCancel's `resolve`): sudo runs what it is given; `timeout` logs its arguments and runs the
 * system's (with `noTimeout`, it is not found); systemctl and pkill log their arguments
 * and how far the stage's end had got (its record written, its stream masked, its finished pass's session saved);
 * `systemctl kill` kills a process started outside the stage's tree, the agent's unit as far as this test goes; with
 * `hang`, every systemctl call never returns; with `written`, the stage wrote its own record before the signal. Signals
 * the stage with `signal` and returns its exit, the ms from the signal to it, its log, the tools' log, its record, its
 * stream, the `timeout` arguments and whether the unit is alive.
 */
async function cancelledOnRunner({ signal = "SIGINT", hang = false, written = false, noTimeout = false, env = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cancel-reap-"));
  const tools = join(root, "tools");
  mkdirSync(tools);
  const usage = join(root, "u");
  const calls = join(root, "calls");
  const unit = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000);"], { detached: true, stdio: "ignore" });
  unit.unref();
  const q = (f) => JSON.stringify(join(usage, f));
  const seen = `"$(test -e ${q("result.json")} && echo record || echo no-record) $(grep -q s3cret-value ${q("events.jsonl")} && echo unmasked || echo masked) $(test -e ${q("transcript")} && echo session || echo no-session)"`;
  writeFileSync(join(tools, "sudo"), `#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n`, { mode: 0o755 });
  writeFileSync(join(tools, "systemctl"), `#!/bin/sh\necho "systemctl $*" ${seen} >> ${JSON.stringify(calls)}\n${hang ? "exec sleep 30\n" : ""}[ "$1" = kill ] && kill -KILL ${unit.pid}\nexit 0\n`, { mode: 0o755 });
  const cuts = join(root, "cuts");
  const systemTimeout = ["/usr/bin/timeout", "/bin/timeout"].find((f) => existsSync(f));
  writeFileSync(join(tools, "timeout"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(cuts)}\nexec ${systemTimeout} "$@"\n`, { mode: 0o755 });
  writeFileSync(join(tools, "pkill"), `#!/bin/sh\necho "pkill $*" ${seen} >> ${JSON.stringify(calls)}\nexit 1\n`, { mode: 0o755 });
  const ready = join(root, "ready");
  const script = `
    import { execFileSync } from "node:child_process";
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { setAgent } from ${JSON.stringify(LIB("proc.mjs"))};
    import { keepSession } from ${JSON.stringify(LIB("claude-runner.mjs"))};
    import { cancelledEnd, onCancel } from ${JSON.stringify(LIB("session.mjs"))};
    const usageDir = ${JSON.stringify(usage)};
    mkdirSync(usageDir, { recursive: true });
    // The stream so far, a secret in it; a finished pass's session, as the agent's capture holds it.
    writeFileSync(join(usageDir, "events.jsonl"), '{"note":"s3cret-value"}\\n');
    ${written ? 'writeFileSync(join(usageDir, "result.json"), JSON.stringify({ exit: "blocked" }));' : ""}
    const id = "5b0c3a1e-7d6f-4a40-9a51-0c1e2f3a4b5c";
    const cap = ${JSON.stringify(join(root, "cap"))};
    mkdirSync(join(cap, "proj"), { recursive: true });
    writeFileSync(join(cap, "proj", id + ".jsonl"), '{"note":"s3cret-value"}\\n');
    keepSession(id, { tar: execFileSync("tar", ["-cf", "-", "-C", cap, "proj/" + id + ".jsonl"], { env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" } }), files: ["proj/" + id + ".jsonl"] });
    setAgent({ user: "pendulum-agent", home: ${JSON.stringify(join(root, "agent-home"))}, tmp: ${JSON.stringify(join(root, "agent-home", "tmp"))}, allow: new Set(), launcher: "systemd" });
    const resolve = (name, env) => {
      if (${noTimeout} && name === "timeout") throw new Error("timeout is not in the system directories");
      return [join(${JSON.stringify(tools)}, name), env];
    };
    onCancel((sig) => cancelledEnd(sig, { usageDir, mask: [join(usageDir, "events.jsonl")], secrets: ["s3cret-value"], fields: () => ({ harness: "claude", model: "claude-opus-5-5", progressRun: "4242", account: null, passes: 1, credentialBasis: "none" }), sessionOf: () => ({ harness: "claude", sessionId: id, also: [], checkout: "/c" }) }), process.env, { resolve });
    writeFileSync(${JSON.stringify(ready)}, "");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { HOME: root, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  const exited = new Promise((r) => child.on("exit", (code, sig) => r({ code, sig, at: Date.now() })));
  const alive = () => {
    try {
      process.kill(unit.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    assert.ok(await until(() => existsSync(ready) || child.exitCode !== null), out);
    assert.ok(existsSync(ready), out);
    const sent = Date.now();
    child.kill(signal);
    const end = await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 15_000).unref())]);
    assert.ok(end, `the stage did not exit on ${signal}:\n${out}`);
    // The unit is this process's child: a killed one is gone once the event loop has collected it.
    await until(() => !alive(), 1_000);
    const file = join(usage, "result.json");
    return { end: { code: end.code, sig: end.sig }, ms: end.at - sent, out, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [], record: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null, stream: readFileSync(join(usage, "events.jsonl"), "utf8"), cuts: existsSync(cuts) ? readFileSync(cuts, "utf8").trim().split("\n") : [], tools, unitAlive: alive() };
  } finally {
    child.kill("SIGKILL");
    kill(unit.pid);
  }
}

test("a stage cancelled on Actions writes its record, stops the agent's units and processes, then masks and saves, within the runner's grace", async () => {
  const { CANCEL_GRACE_MS } = await import("../scripts/lib/session.mjs");
  const r = await cancelledOnRunner({ signal: "SIGINT" });
  assert.deepEqual(r.end, { code: 130, sig: null }, r.out);
  assert.equal(r.record?.exit, "cancelled", r.out);
  // Each step after the record and before the masking and the session copy; the agent's units by their prefix and the
  // agent's uid, nothing else of the runner's.
  assert.deepEqual(r.calls, ["systemctl kill --signal=SIGKILL pendulum-agent-* record unmasked no-session", "systemctl stop pendulum-agent-* record unmasked no-session", "pkill -KILL -u pendulum-agent record unmasked no-session"]);
  assert.equal(r.unitAlive, false, "the agent's unit is stopped");
  assert.ok(r.ms < CANCEL_GRACE_MS.SIGINT, `the stage exited ${r.ms} ms after the signal`);
  assert.match(r.out, /agent reaped: units kill exit 0, units stop exit 0, uid kill exit 1/);
  // Each step's tool under the system's timeout inside sudo, so root makes the cut: KILL, then KILL again 0.1 s on.
  assert.deepEqual(r.cuts.map((c) => c.replace(/ \d+\.\d{3} /, " <secs> ")), [`-s KILL -k 0.1 <secs> ${join(r.tools, "systemctl")} kill --signal=SIGKILL pendulum-agent-*`, `-s KILL -k 0.1 <secs> ${join(r.tools, "systemctl")} stop pendulum-agent-*`, `-s KILL -k 0.1 <secs> ${join(r.tools, "pkill")} -KILL -u pendulum-agent`]);
  // The masking and the session copy still ran after the reap.
  assert.equal(r.stream, '{"note":"***"}\n');
  assert.equal(r.record.session?.id, "5b0c3a1e-7d6f-4a40-9a51-0c1e2f3a4b5c", r.out);
});

test("#906: while the foundation lane runs, a reap from either lane stops that lane's units alone and kills nothing by uid; the main lane's alone reaps every agent process", () => {
  const tool = (name) => `/usr/bin/${name}`;
  assert.deepEqual([laneReap("main", ["foundation"]), laneReap("foundation", []), laneReap("main", [])], ["main", "foundation", null]);
  assert.deepEqual(
    reapSteps("systemd", "pendulum-agent", tool, "foundation").map((s) => [s.step, s.args.at(-1)]),
    [
      ["units kill", "pendulum-agent-foundation-*"],
      ["units stop", "pendulum-agent-foundation-*"],
    ],
  );
});
