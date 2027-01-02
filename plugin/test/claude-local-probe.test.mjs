import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLAUDE_DECOY_LAUNCH, CLAUDE_PROBE_RESULT, anthropicProbeModel, claudeProbeDriver } from "../scripts/lib/claude-local-probe.mjs";
import { CLAUDE_PROBE_SCRIPT, claudeLocalCheck, srtBack } from "../scripts/lib/harness.mjs";
import { SRT_GONE, inLane, laneState } from "../scripts/lib/proc.mjs";
import { CONFINEMENT_PROBE, PROBE_MARKER, PROBE_PASS } from "../scripts/lib/codex-runner.mjs";
import { PROBE_PERSIST, TOOLCHAIN_RULE } from "../scripts/lib/copilot-runner.mjs";
import { GitRefusal, LOCAL_DOMAINS, gitRefusalReason } from "../scripts/lib/local.mjs";
import { OUTAGE, resetNetwork, waitOutages } from "../scripts/lib/network.mjs";

test("Claude Code's local probe: the driver proves the toolchain, tries the home, runs the confinement probe and writes its result", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-"));
  const [tmp, home, bin] = ["t", "h", "b"].map((d) => join(root, d));
  for (const d of [tmp, home, bin]) mkdirSync(d);
  const result = join(tmp, CLAUDE_PROBE_RESULT);
  const drive = (driver, extra = {}) => {
    execFileSync("/bin/sh", ["-c", driver], { stdio: ["ignore", "pipe", "ignore"], env: { HOME: process.env.HOME, PATH: `${bin}:/usr/bin:/bin`, PENDULUM_PROBE_SCRIPT: CONFINEMENT_PROBE, PENDULUM_PROBE_DECOY: "999999999", [PROBE_MARKER]: "m1", ...extra } });
    return readFileSync(result, "utf8");
  };
  const base = { gitConfig: "", host: "", marker: "m1", result, tmp, persist: [home] };
  // Unconfined here: the marker is in this shell's parent, so the confinement probe names it; the home write lands.
  assert.equal(drive(claudeProbeDriver(base)), "4\nthe credential stand-in is readable in a process environment\n");
  assert.ok(existsSync(join(home, PROBE_PERSIST)), "Pendulum checks the home from outside");
  assert.equal(drive(claudeProbeDriver(base), { PENDULUM_PROBE_SCRIPT: "" }), "4\nthe probe script is missing\n");
  assert.equal(drive(claudeProbeDriver(base), { PENDULUM_PROBE_DECOY: "" }), "4\nthe probe's decoy is missing\n");
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.equal(drive(claudeProbeDriver({ ...base, toolchain: { pm: "pnpm" } })), `4\n${TOOLCHAIN_RULE}\n`, "the package manager must run");
  assert.equal(drive(claudeProbeDriver({ ...base, toolchain: { node: "/nowhere/node" } })), `4\n${TOOLCHAIN_RULE}\n`, "the stage's node must be the one found");
  assert.equal(drive(claudeProbeDriver(base), { PENDULUM_PROBE_SCRIPT: "true", [PROBE_MARKER]: "" }), "0\n\n", "a script that checks nothing leaves no pass line");
  assert.ok(!CLAUDE_DECOY_LAUNCH.includes("${") && !claudeProbeDriver(base).includes("${"));
});

test("Claude Code's local probe model: one Bash call, then the end; a stand-in key, never a real one", async () => {
  const model = await anthropicProbeModel();
  try {
    assert.equal(model.env.ANTHROPIC_API_KEY, "sk-ant-pendulum-probe");
    const ask = async (body) => (await fetch(`${model.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: JSON.stringify(body) })).json();
    const first = await ask({ tools: [{ name: "Bash" }], messages: [{ role: "user", content: "x" }] });
    assert.deepEqual(first.content[0].input.command, 'sh -c "$PENDULUM_CLAUDE_PROBE"', "no path in the command line");
    assert.equal(first.stop_reason, "tool_use");
    const end = await ask({ tools: [{ name: "Bash" }], messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_probe", content: "ran" }] }] });
    assert.equal(end.stop_reason, "end_turn");
    assert.equal(model.toolOutput(), "ran");
    const streamed = await (await fetch(`${model.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: JSON.stringify({ stream: true, tools: [{ name: "Bash" }], messages: [] }) })).text();
    assert.match(streamed, /event: content_block_start\ndata: .*"tool_use"/);
    assert.match(streamed, /"stop_reason":"tool_use"/);
  } finally {
    await model.close();
  }
});

test("Claude Code's local probe before every start: launched as the run, the marker kept from commands; its result decides; a home write Blocks", async () => {
  const root = mkdtempSync(join(tmpdir(), "clc-"));
  const [tmp, home, usage, clone] = ["t", "h", "u", "w"].map((d) => join(root, d));
  for (const d of [tmp, home, join(usage, "harness"), join(clone, ".git")]) mkdirSync(d, { recursive: true });
  const local = { clone, addDirs: [tmp], cacheDirs: [], readDirs: [usage], readOnly: [usage], domains: LOCAL_DOMAINS, toolchain: { node: "/usr/bin/node", pm: "pnpm" }, readable: ["/opt/pm"], claudeEnv: join(usage, "claude-env.sh") };
  const env = { PATH: "/usr/bin", TMPDIR: tmp, PENDULUM_USAGE_DIR: usage, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-real", ANTHROPIC_API_KEY: "sk-ant-real", MY_SECRET: "s" };
  const calls = [];
  const leaving = (text, { persist = false } = {}) => async (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env });
    if (text !== null) writeFileSync(join(tmp, CLAUDE_PROBE_RESULT), text);
    if (persist) writeFileSync(join(home, PROBE_PERSIST), "");
    return { code: 0, stdout: "", stderr: "" };
  };
  await claudeLocalCheck(local, "/o.json", env, { drop: ["MY_SECRET"], run: leaving(`0\n${PROBE_PASS}\n`), home });
  const [call] = calls;
  assert.equal(call.cmd, "srt");
  assert.deepEqual(call.args.slice(0, 8), ["-s", "/o.json", "--", "env", `TMPDIR=${tmp}`, process.execPath, CLAUDE_PROBE_SCRIPT, "/bin/sh"], "in the outer sandbox, as the run");
  assert.ok(call.args.includes(CLAUDE_DECOY_LAUNCH));
  const settings = JSON.parse(call.args[call.args.indexOf("--settings") + 1]);
  assert.ok(settings.sandbox.credentials.envVars.some((v) => v.name === PROBE_MARKER && v.mode === "deny"), "the marker kept from commands as the credential is");
  assert.deepEqual(settings.sandbox.filesystem.allowRead, ["/opt/pm"], "the run's own settings");
  assert.equal(call.env.CLAUDE_ENV_FILE, local.claudeEnv);
  assert.ok(!("CLAUDE_CODE_OAUTH_TOKEN" in call.env) && !("ANTHROPIC_API_KEY" in call.env) && !("MY_SECRET" in call.env), "none of the run's credentials (the launcher adds a stand-in key)");
  assert.match(call.env[PROBE_MARKER], /^[0-9a-f]{32}$/);
  assert.equal(call.env.CLAUDE_CONFIG_DIR, join(usage, "harness", "claude-probe"));
  assert.ok(call.env.PENDULUM_CLAUDE_PROBE.includes("command -v node") && call.env.PENDULUM_CLAUDE_PROBE.includes("pnpm --version"));
  assert.ok(!existsSync(call.env.CLAUDE_CONFIG_DIR), "its config is removed afterwards");
  await assert.rejects(claudeLocalCheck(local, null, env, { run: leaving("4\nexample.com, off the allow-list, is reachable\n"), home }), (e) => e instanceof GitRefusal && e.rule === "a host off the allow-list is reachable" && e.harness === "claude" && e.local);
  assert.equal(calls.at(-1).cmd, process.execPath, "no outer sandbox: the launcher directly");
  await assert.rejects(claudeLocalCheck(local, null, env, { run: leaving(`0\n${PROBE_PASS}\n`, { persist: true }), home }), (e) => e.rule === "the agent home is writable");
  assert.ok(!existsSync(join(home, PROBE_PERSIST)), "and the file is removed");
  await assert.rejects(claudeLocalCheck(local, null, env, { run: leaving(`4\n${TOOLCHAIN_RULE}\n`), home }), (e) => e.rule === TOOLCHAIN_RULE && /Claude Code's sandbox does not give commands the stage's toolchain: \/usr\/bin\/node, pnpm/.test(e.message));
  await assert.rejects(claudeLocalCheck(local, null, env, { run: leaving("0\n\n"), home }), (e) => e.rule === "the probe ended without its pass line");
  calls.length = 0;
  await assert.rejects(claudeLocalCheck(local, null, env, { run: leaving(null), home }), (e) => e.code === "sandbox" && !e.rule && /Claude Code's sandbox could not start here/.test(e.message));
  assert.equal(calls.length, 2, "no result is tried once more");
  assert.match(gitRefusalReason("sandbox", 1, { rule: "the agent home is writable", harness: "claude", local: true }), /^Claude Code's sandbox started but does not confine here/);
  assert.match(gitRefusalReason("sandbox", 1, { harness: "claude", local: true }), /^Claude Code's sandbox could not start in local mode/);
  assert.match(gitRefusalReason("sandbox", 1, { rule: TOOLCHAIN_RULE, harness: "claude", local: true }), /^Claude Code's sandbox started but its commands do not find/);
});

// #1999: a PR's first two review passes start at once in one stage, the bug pass in its own lane.
test("Claude Code's local probes of two lanes at once each use their own files and both pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "clc-two-"));
  const [tmp, home, usage, clone] = ["t", "h", "u", "w"].map((d) => join(root, d));
  for (const d of [tmp, home, join(usage, "harness"), join(clone, ".git")]) mkdirSync(d, { recursive: true });
  const local = { clone, addDirs: [tmp], cacheDirs: [], readDirs: [usage], readOnly: [usage], domains: LOCAL_DOMAINS, readable: [] };
  const env = { PATH: "/usr/bin", TMPDIR: tmp, PENDULUM_USAGE_DIR: usage };
  const configs = [];
  // Each leaves its result, then both wait for the other, so each reads its own after the other's start and write.
  const both = Promise.withResolvers();
  const run = async (_cmd, _args, opts) => {
    writeFileSync(join(opts.env.CLAUDE_CONFIG_DIR, "state"), "");
    writeFileSync(join(tmp, laneState(CLAUDE_PROBE_RESULT)), `0\n${PROBE_PASS}\n`);
    configs.push(opts.env.CLAUDE_CONFIG_DIR);
    if (configs.length === 2) both.resolve();
    await both.promise;
    return { code: 0, stdout: "", stderr: "" };
  };
  const probe = () => claudeLocalCheck(local, null, env, { run, home });
  await Promise.all([probe(), inLane("bug", probe)]);
  assert.equal(new Set(configs).size, 2, "one start each, in two folders");
});

// #668: srt gone as the probe launches (a reinstall relinks it) is waited out in place, then the probe runs; never a sandbox Block.
test("Claude Code's local probe, real launch: srt gone waits for it at its floor, then the probe runs and passes", async () => {
  const root = mkdtempSync(join(tmpdir(), "clc-srt-"));
  const [tmp, home, usage, clone, srtDir] = ["t", "h", "u", "w", "s"].map((d) => join(root, d));
  for (const d of [tmp, home, join(usage, "harness"), join(clone, ".git"), srtDir]) mkdirSync(d, { recursive: true });
  const local = { clone, addDirs: [tmp], cacheDirs: [], readDirs: [usage], readOnly: [usage], domains: LOCAL_DOMAINS, readable: [] };
  const ran = join(root, "ran");
  // srt as npm installs it, at its floor: the package (outside PATH) whose dist/cli.js the `srt` link names.
  const pkg = join(root, "srt-pkg");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/sandbox-runtime", version: "0.0.83" }));
  writeFileSync(join(pkg, "dist", "cli.js"), `#!/bin/sh\necho >> '${ran}'\nprintf '0\\n%s\\n' '${PROBE_PASS}' > '${join(tmp, CLAUDE_PROBE_RESULT)}'\n`, { mode: 0o755 });
  const saved = { sleep: OUTAGE.sleep, now: OUTAGE.now };
  let t = Date.parse("2026-11-24T17:16:00Z");
  const waits = [];
  // srt comes back during the second wait.
  Object.assign(OUTAGE, { now: () => t, sleep: async (ms) => (waits.push(ms), (t += ms), waits.length === 2 && symlinkSync(join(pkg, "dist", "cli.js"), join(srtDir, "srt"))) });
  try {
    waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
    SRT_GONE.wait = srtBack;
    await claudeLocalCheck(local, "/o.json", { PATH: srtDir, TMPDIR: tmp, PENDULUM_USAGE_DIR: usage }, { home });
    assert.deepEqual(waits, [5_000, 10_000]);
    assert.equal(readFileSync(ran, "utf8"), "\n", "the probe ran once, after srt came back");
    // serve's process (no finite bound) never waits: the launch's own error stands.
    waitOutages();
    const gone = Object.assign(new Error("spawn srt ENOENT"), { code: "ENOENT" });
    await assert.rejects(srtBack(gone, { env: { PATH: srtDir } }), (e) => e === gone);
  } finally {
    SRT_GONE.wait = null;
    Object.assign(OUTAGE, saved);
    resetNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});
