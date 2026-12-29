// The context report (#1061): saved sessions read call by call, priced at each call's own model's rates.
import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { claudeSessions, codexSession, contextArtifactReads, contextReport, emptySource, hasLocalRecords, readUsageDir, renderContext, toolKind } from "../scripts/lib/context-report.mjs";
import { repoCheckout } from "../scripts/lib/local.mjs";
import { reportCommand } from "../scripts/local.mjs";
import { reportCheck } from "../scripts/lib/report.mjs";

const line = (o) => JSON.stringify(o);
const THREAD = "01a26847-6bf7-72d1-a4a3-f0ed8cd824a9";
/** A rollout's `token_count` event: the request just answered, and the thread's running total. */
const counted = (timestamp, last, total) => line({ timestamp, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: total[0], output_tokens: total[1] }, last_token_usage: { input_tokens: last.input, cached_input_tokens: last.cached, output_tokens: last.output, reasoning_output_tokens: last.reasoning ?? 0 } } } });
const item = (timestamp, payload) => line({ timestamp, type: "response_item", payload });
/** A Codex thread on gpt-6.1-sol: a search, an empty poll of a running command, then a call that reads its whole context uncached, over the long-context line. */
const rollout = () =>
  [
    line({ timestamp: "2026-12-11T10:00:00Z", type: "session_meta", payload: { id: THREAD, source: "exec" } }),
    line({ timestamp: "2026-12-11T10:00:00Z", type: "turn_context", payload: { model: "gpt-6.1-sol" } }),
    item("2026-12-11T10:00:01Z", { type: "custom_tool_call", name: "exec", input: "text(await tools.exec_command({cmd:`rg -n needle src`,max_output_tokens:3000}))" }),
    counted("2026-12-11T10:00:02Z", { input: 30_000, cached: 10_000, output: 100, reasoning: 40 }, [30_000, 100]),
    item("2026-12-11T10:00:03Z", { type: "custom_tool_call_output", output: [{ type: "input_text", text: "x".repeat(8000) }] }),
    item("2026-12-11T10:00:04Z", { type: "custom_tool_call", name: "exec", input: 'text(await tools.write_stdin({session_id:7,chars:"",yield_time_ms:1000}))' }),
    counted("2026-12-11T10:00:05Z", { input: 33_000, cached: 30_000, output: 50 }, [63_000, 150]),
    // A rate-limit update repeats the total: no request.
    counted("2026-12-11T10:00:06Z", { input: 33_000, cached: 30_000, output: 50 }, [63_000, 150]),
    counted("2026-12-11T10:09:05Z", { input: 300_000, cached: 0, output: 0 }, [363_000, 150]),
  ].join("\n");

const message = (id, usage, block, more = {}) => line({ type: "assistant", sessionId: "s1", timestamp: "2026-12-11T11:00:00Z", ...more, message: { id, model: "claude-opus-5-5", usage, content: [block] } });
const USAGE = { input_tokens: 10, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 5000, output_tokens: 200, output_tokens_details: { thinking_tokens: 50 } };
/** A Claude Code session on claude-opus-5-5: one message in two lines (a thinking block, a Read), its result, then a sub-agent's test run. */
const transcript = () =>
  [
    message("m1", USAGE, { type: "thinking" }),
    message("m1", USAGE, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.mjs" } }),
    line({ type: "user", sessionId: "s1", timestamp: "2026-12-11T11:00:01Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "y".repeat(4000) }] } }),
    message("m2", { input_tokens: 0, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0, output_tokens: 10 }, { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm test" } }, { isSidechain: true, agentId: "a1" }),
  ].join("\n");

const bill = (r, field) => Object.fromEntries(r.harnesses[0].bill.map((b) => [b.part, b[field]]));

test("context report: a Codex thread's calls, each priced at its model's rates and split by component and by what it was for", () => {
  const s = codexSession(rollout());
  assert.deepEqual([s.calls.length, s.sub, s.calls.map((c) => c.tools)], [3, false, [["read"], ["wait"], []]]);
  const r = contextReport([s], { repository: "o/r" });
  const h = r.harnesses[0];
  // gpt-6.1-sol: $2 input, $0.10 cached, $10 output per million; every token of a request over 272k at $4, $0.20, $15.
  // The third call reads 300k uncached where its context grew by 267k: 31k of it past the slack is the context read again.
  assert.deepEqual(bill(r, "tokens"), { cached: 40_000, fresh: 272_000, first: 20_000, miss: 31_000, output: 110, reasoning: 40, long: 300_000 });
  assert.deepEqual(bill(r, "usd"), { cached: 0.004, fresh: 0.544, first: 0.04, miss: 0.062, output: 0.0011, reasoning: 0.0004, long: 0.6 });
  assert.deepEqual([h.calls, h.usd, h.misses.count, h.misses.tokens, h.misses.gapSeconds.median], [3, 1.2515, 1, 31_000, 540]);
  assert.deepEqual(h.kinds.filter((k) => k.calls).map((k) => [k.kind, k.calls, k.inputTokens, k.usd]), [["read", 1, 30_000, 0.042], ["wait", 1, 33_000, 0.0095], ["none", 1, 300_000, 1.2]]);
  assert.deepEqual([h.toolOutputs.count, h.toolOutputs.median, h.toolOutputs.shareOver[1000], h.toolOutputs.shareOver[2000]], [1, 2000, 1, 0]);
  const m = r.models[0];
  assert.deepEqual([m.model, m.sessions, m.calls, m.avgContext, m.firstCall.median, m.callsPerSession.max, m.longContext], ["gpt-6.1-sol", 1, 3, 121_000, 30_000, 3, { above: 272_000, sessions: 1, calls: 1 }]);
  // The Markdown holds the model's row, and its row by stage and thread.
  assert.equal(renderContext(r).split("\n").filter((l) => l.includes("gpt-6.1-sol")).length, 2);
});

test("context report: a Claude Code message's lines are one call, a sub-agent's a session of its own, counted in tokens with no dollars", () => {
  const sessions = claudeSessions(transcript());
  assert.deepEqual(sessions.map((s) => [s.sub, s.calls.map((c) => [c.ctx, c.tools])]), [[false, [[25_010, ["read"]]]], [true, [[9000, ["run"]]]]]);
  const r = contextReport(sessions);
  // Claude Code reports its dollars per run and Pendulum holds no Claude price table: tokens, and no dollar figure.
  assert.deepEqual(bill(r, "tokens"), { cached: 29_000, fresh: 0, first: 5010, miss: 0, output: 160, reasoning: 50, long: 0 });
  const h = r.harnesses[0];
  assert.deepEqual([h.sessions, h.subAgentSessions, h.toolOutputs.median, h.usd, h.unpricedCalls, bill(r, "usd").cached, h.kinds.find((x) => x.kind === "run").usd, r.models[0].usd], [2, 1, 1000, null, 2, null, null, null]);
});

const CHILD = "01a26847-6bf7-72d1-a4a3-f0ed8cd824b0";
/** A work stage's two Codex threads: its own, which starts a sub-agent, and that sub-agent's, which copied its context. */
const family = () => {
  const parent = [
    line({ timestamp: "2026-12-11T10:00:00Z", type: "session_meta", payload: { id: THREAD, source: "exec" } }),
    line({ timestamp: "2026-12-11T10:00:00Z", type: "turn_context", payload: { model: "gpt-6.1-sol" } }),
    item("2026-12-11T10:00:01Z", { type: "function_call", name: "spawn_agent", arguments: '{"task_name":"implementer"}' }),
    counted("2026-12-11T10:00:02Z", { input: 20_000, cached: 0, output: 0 }, [20_000, 0]),
  ];
  const child = [
    line({ timestamp: "2026-12-11T10:00:03Z", type: "session_meta", payload: { id: CHILD, source: { subagent: { thread_spawn: { parent_thread_id: THREAD, agent_role: "implementer" } } }, forked_from_id: THREAD, subagent_history_start_ordinal: 5 } }),
    // Its parent's history, copied: the spawn and the request are the parent's, not its own.
    line({ ...JSON.parse(parent[2]), ordinal: 2 }),
    line({ ...JSON.parse(parent[3]), ordinal: 3 }),
    line({ timestamp: "2026-12-11T10:00:04Z", ordinal: 5, type: "turn_context", payload: { model: "gpt-6.1-sol" } }),
    line({ ...JSON.parse(counted("2026-12-11T10:00:05Z", { input: 40_000, cached: 30_000, output: 10 }, [60_000, 10])), ordinal: 6 }),
  ];
  return [parent, child].map((lines) => ({ ...codexSession(lines.join("\n")), stage: "work", record: "#7 usage-work-a" }));
};

test("context report: by stage, thread and model; a spawn counts in its parent alone, a child by its role and its copied context", () => {
  const [parent, child] = family();
  assert.deepEqual([parent.spawns.length, child.spawns.length, child.calls.length, child.role, child.forked, parent.forked], [1, 0, 1, "implementer", true, null]);
  const r = contextReport([parent, child]);
  // The parent's one call reads 20k uncached ($0.04); the child's reads 40k, 30k of it from the cache ($0.0231).
  assert.deepEqual(r.threads.map((t) => [t.stage, t.thread, t.model, t.sessions, t.calls, t.firstCall.median, t.usd, t.usdShare, t.kinds.map((x) => [x.kind, x.callShare, x.usd])]), [
    ["work", "main", "gpt-6.1-sol", 1, 1, 20_000, 0.04, 0.634, [["subagent", 1, 0.04]]],
    ["work", "sub-agent", "gpt-6.1-sol", 1, 1, 40_000, 0.0231, 0.366, [["none", 1, 0.0231]]],
  ]);
  assert.deepEqual(r.subAgents, [{ harness: "codex", spawns: 1, children: 1, named: 1, roles: [{ role: "implementer", children: 1 }], copied: { children: 1, firstCall: { n: 1, median: 40_000 }, cachedShare: 0.75 }, fresh: { children: 0, firstCall: { n: 0, median: null }, cachedShare: null }, models: [{ model: "gpt-6.1-sol", children: 1 }] }]);
  assert.deepEqual(r.stages, [{ stage: "work", harness: "codex", stages: 1, withSubAgents: 1, subAgentsPerStage: { median: 1 }, usd: 0.0631, subAgentUsd: 0.0231, subAgentShare: 0.366, inputTokens: 60_000, subAgentInputTokens: 40_000, subAgentTokenShare: 0.667 }]);
});

test("context report: a call counts once, in the period its own time falls in; a model no table lists is counted with no dollars", () => {
  const s = codexSession(rollout());
  const twice = contextReport([s, codexSession(rollout())]);
  assert.equal(twice.harnesses[0].calls, 3);
  const late = contextReport([s], { scope: { since: "2026-12-11T10:00:04Z", until: null, issues: [] } });
  // The poll and the uncached call; neither is its session's first call.
  assert.deepEqual([late.harnesses[0].calls, bill(late, "usd").first, late.models[0].firstCall.n], [2, 0, 0]);
  const unlisted = contextReport([{ ...s, calls: s.calls.map((c) => ({ ...c, model: "gpt-0-none" })) }]);
  assert.deepEqual([unlisted.harnesses[0].calls, unlisted.harnesses[0].unpricedCalls, unlisted.harnesses[0].usd, unlisted.models[0].usd], [3, 3, null, null]);
});

test("context report: a tool call's kind is its tool's, a command's the first row it matches", () => {
  assert.deepEqual(
    [toolKind("wait_agent"), toolKind("Edit"), toolKind("exec", "sleep 30; tail -5 run.log"), toolKind("Bash", "cat > a.txt <<'EOF'"), toolKind("Bash", "git commit -m x"), toolKind("Bash", "true"), toolKind("Read", "sleep 5")],
    ["wait", "edit", "wait", "edit", "git", "other", "read"],
  );
});

test("context report: a sealed session is counted and never opened; a record with no saved session and a Copilot record are named", () => {
  const root = mkdtempSync(join(tmpdir(), "context-"));
  const dir = (name, rec, files = {}) => {
    mkdirSync(join(root, name, "transcript", "2026"), { recursive: true });
    writeFileSync(join(root, name, "result.json"), JSON.stringify(rec));
    for (const [rel, text] of Object.entries(files)) writeFileSync(join(root, name, rel), text);
    return join(root, name);
  };
  const into = { sessions: [], source: emptySource() };
  const scope = { since: "2026-12-11T00:00:00Z", until: null, issues: [] };
  readUsageDir(dir("read", { harness: "codex", ended: "2026-12-11T10:10:00Z" }, { "transcript/2026/rollout-a.jsonl": rollout() }), "read", scope, into);
  readUsageDir(dir("sealed", { harness: "codex", ended: "2026-12-11T10:10:00Z" }, { "transcript.sealed": "not a session" }), "sealed", scope, into);
  readUsageDir(dir("none", { harness: "claude", ended: "2026-12-11T10:10:00Z" }), "none", scope, into);
  // A Claude Code sub-agent's agent type is in the meta file beside its transcript; each session carries its record's stage.
  const claude = { sessions: [], source: emptySource() };
  readUsageDir(dir("claude", { harness: "claude", ended: "2026-12-11T10:10:00Z" }, { "transcript/2026/agent-a1.jsonl": transcript(), "transcript/2026/agent-a1.meta.json": JSON.stringify({ agentType: "implementer" }) }), "claude", scope, claude, { stage: "review" });
  assert.deepEqual(claude.sessions.map((x) => [x.sub, x.role, x.stage, x.record]), [[false, null, "review", "claude"], [true, "implementer", "review", "claude"]]);
  readUsageDir(dir("copilot", { harness: "copilot", ended: "2026-12-11T10:10:00Z" }, { "transcript/2026/events.jsonl": "{}" }), "copilot", scope, into);
  // Ended before the period: not in scope at all.
  readUsageDir(dir("before", { harness: "codex", ended: "2026-12-10T10:10:00Z" }, { "transcript/2026/rollout-a.jsonl": rollout() }), "before", scope, into);
  const s = into.source;
  assert.deepEqual([s.records, s.read, s.sessions, s.sealed, s.noTranscript, s.notRead, into.sessions.length], [4, 1, 1, ["sealed"], ["none"], [{ record: "copilot", why: "copilot" }], 1]);
});

test("context report: a private or published repository's artifact, its readable session beside the seal, is read, not counted sealed (#1373)", () => {
  const dir = mkdtempSync(join(tmpdir(), "context-"));
  mkdirSync(join(dir, "transcript", "2026"), { recursive: true });
  writeFileSync(join(dir, "result.json"), JSON.stringify({ harness: "codex", ended: "2026-12-11T10:10:00Z" }));
  writeFileSync(join(dir, "transcript.sealed"), "not a session");
  writeFileSync(join(dir, "transcript", "2026", "rollout-a.jsonl"), rollout());
  const into = { sessions: [], source: emptySource() };
  readUsageDir(dir, "private", { since: null, until: null, issues: [] }, into);
  assert.deepEqual([into.source.read, into.source.sessions, into.source.sealed], [1, 1, []]);
});

test("context report: the Action's artifacts read are this repository's own usage artifacts in the period, within the call budget", () => {
  const artifact = (id, name, created_at, o = {}) => ({ id, name, created_at, expired: false, workflow_run: { id: 100 + id, repository_id: 1, head_repository_id: 1 }, ...o });
  const page = { data: { total_count: 5, artifacts: [
    artifact(1, "pendulum-usage-7-review", "2026-12-11T09:00:00Z"),
    artifact(2, "pendulum-usage-7", "2026-12-11T08:00:00Z"),
    // A fork's run, another artifact's name, and one from before the period: never downloaded.
    artifact(3, "pendulum-usage-8", "2026-12-11T07:00:00Z", { workflow_run: { id: 103, repository_id: 1, head_repository_id: 2 } }),
    artifact(4, "coverage-7", "2026-12-11T06:00:00Z"),
    artifact(5, "pendulum-usage-9", "2026-12-09T06:00:00Z"),
  ] }, link: null };
  const scope = { since: "2026-12-10T00:00:00Z", until: null, issues: [] };
  const kept = { sessions: [], source: emptySource() };
  const steps = contextArtifactReads({ full: "o/r" }, scope, { maxCalls: 3, cached: (id) => (id === 1 ? kept : null) });
  assert.equal(steps.next().value.read, "artifacts");
  const download = steps.next(page).value;
  assert.deepEqual([download.read, download.artifact.id], ["download", 2]);
  const done = steps.next({ sessions: [], source: emptySource() });
  assert.deepEqual([done.done, done.value.actions, done.value.parts.length], [true, { listed: 2, downloaded: 1, cached: 1, failed: 0, stopped: null, skipped: null }, 2]);
  // One call left after the list: the download is not started, and the report says where it stopped.
  const short = contextArtifactReads({ full: "o/r" }, scope, { maxCalls: 2 });
  short.next();
  const stopped = short.next(page);
  assert.deepEqual([stopped.done, stopped.value.actions.downloaded, typeof stopped.value.actions.stopped, stopped.value.parts.length], [true, 0, "string", 0]);
});

test("context report: --context takes a period or --issue, none of the cost report's other views; the skill's reference names its fields", () => {
  assert.deepEqual([reportCheck({ context: true, since: "2026-12-01" }), reportCheck({ context: true, issue: ["7"], artifacts: true }), typeof reportCheck({ context: true, label: "x" }), typeof reportCheck({ artifacts: true })], [null, null, "string", "string"]);
  const r = contextReport([codexSession(rollout()), ...family()], { source: emptySource() });
  const doc = readFileSync(join(import.meta.dirname, "..", "skills", "pendulum-report", "context.md"), "utf8");
  const h = r.harnesses[0];
  for (const k of [...Object.keys(r), ...Object.keys(r.models[0]), ...Object.keys(h), ...Object.keys(h.misses), ...Object.keys(h.kinds[0]), ...Object.keys(h.toolOutputs), ...Object.keys(r.source), ...h.bill.map((b) => b.part), ...h.kinds.map((x) => x.kind), ...Object.keys(r.threads[0]), ...Object.keys(r.threads[0].kinds[0]), ...Object.keys(r.subAgents[0]), ...Object.keys(r.subAgents[0].copied), ...Object.keys(r.stages[0])]) assert.ok(doc.includes(`\`${k}\``), `the skill's context.md names ${k}`);
});

test("#1857: only a different GitHub origin rules out the clone's local records", () => {
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), "context-clone-")));
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { stdio: "ignore" });
  git("init", "-q");
  const here = (repo) => repoCheckout({ checkout, repo }).checkout;
  assert.equal(here("o/a"), checkout);
  git("remote", "add", "origin", "file:///remote");
  assert.equal(here("o/a"), checkout);
  git("remote", "set-url", "origin", "https://github.com/o/a.git");
  assert.equal(here("o/b"), null);
  assert.equal(here("O/A"), checkout);
  assert.equal(here(), checkout);
});

test("context report: a clone holding no stage records is refused, not reported as empty; one that holds any is read (#1082)", async () => {
  const clone = mkdtempSync(join(tmpdir(), "context-clone-"));
  execFileSync("git", ["init", "-q", clone]);
  const run = () => reportCommand({ context: true, checkout: clone, repo: "o/r", _: ["report"] }, { out: () => {}, err: () => {}, token: "unused", now: Date.parse("2026-12-12T00:00:00Z") });
  await assert.rejects(run);
  mkdirSync(join(clone, ".pendulum", "7", "usage-work-2026-12-11T10-00-00-000Z"), { recursive: true });
  assert.equal(hasLocalRecords(clone), true);
  assert.equal(await run(), 0);
});
