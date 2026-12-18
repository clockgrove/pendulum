// The context report (#1061): what the model calls of saved sessions were, one call at a time.
//
// Every model call re-reads its whole context, so a session costs about its calls times their context, and a usage
// record's totals do not say which of the two grew. `pendulum report --context` reads the sessions Pendulum saved
// beside its usage records (session.mjs: a usage directory's `transcript/`) and counts, per harness and model: the calls
// and their context, the bill by component (the context read again from the cache, content read for the first time, a
// session's first call, a context read again uncached, output, the long-context premium), the bill by what each call
// was for, and the size of tool outputs.
//
// The structure read, from real sessions:
// - Codex (a rollout, one thread per file): its first line is `session_meta`; each `token_count` event carries the
//   request just answered (`last_token_usage`) and the thread's running total, and an event that repeats the total
//   before it is no request; the tool calls a request made are the `response_item` lines before its event
//   (`function_call`, `custom_tool_call`: Code Mode's `exec`, whose input is the script), their results the
//   `*_output` lines after it. A forked sub-agent's copy of its parent's history is skipped (codex-threads.mjs).
// - Claude Code (one session per file, a sub-agent's in a file of its own): each `assistant` line carries one content
//   block of a message and the message's `usage`, so a message's lines share its id and are one call; its context is
//   its input, cache reads and cache writes together; a tool's result is a `tool_result` block of a `user` line.
// - Copilot has no reader here yet (no saved Copilot session was at hand to learn its per-call shape from): its
//   records are counted and named, not read.
//
// Every figure is counted in tokens. Dollars are beside them for Codex alone: each call's tokens at its own model's
// rates in codex-prices.json, as the worker prices Codex. Claude Code reports its dollars per run, not per call, and
// Pendulum holds no Claude price table, so a Claude call has no dollars here; the report says beside its tokens what
// Claude Code itself reported for the records read. What a call was for is read from its tool calls: a tool by its name, a shell command by the first row of COMMAND_KINDS a
// pattern of matches. That table is the one place a command's text is read, and it sorts calls for a count; it decides
// nothing Pendulum does.
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { loadPrices } from "./cost-join.mjs";
import { MAX_ROLLOUT_BYTES } from "./codex-threads.mjs";
import { GitHubError, downloadArtifact, ownRunArtifact } from "./github.mjs";
import { pendulumBuild } from "./release.mjs";
import { Budget, BudgetStop, DEFAULT_MAX_CALLS, githubReads, pagedReads, reportCacheDir } from "./report.mjs";
import { drive } from "./steps.mjs";
import { SEALED_FILE } from "./seal.mjs";
import { codexRow, modelName } from "./usage.mjs";

export const CONTEXT_SCHEMA = "pendulum-context/1";

/** What a model call was for, in the order the report lists them, with the words for each. */
export const CALL_KINDS = Object.freeze({
  read: "reading (files, search, git history)",
  wait: "waiting (polls, sleeps)",
  edit: "edits (patches, file writes)",
  run: "runs (tests, builds, lint)",
  subagent: "sub-agent messages",
  git: "git writes",
  none: "no tool (thinking, the final answer)",
  other: "other",
});

/** A tool call's kind by the tool's name: Codex's tools, then Claude Code's. A tool listed nowhere is `other`. */
const TOOL_KINDS = Object.freeze({
  sleep: "wait",
  wait: "wait",
  wait_agent: "wait",
  spawn_agent: "subagent",
  send_message: "subagent",
  followup_task: "subagent",
  send_input: "subagent",
  close_agent: "subagent",
  resume_agent: "subagent",
  interrupt_agent: "subagent",
  list_agents: "subagent",
  apply_patch: "edit",
  Read: "read",
  Grep: "read",
  Glob: "read",
  Skill: "read",
  WebFetch: "read",
  WebSearch: "read",
  Edit: "edit",
  Write: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Agent: "subagent",
  Task: "subagent",
  SendMessage: "subagent",
  BashOutput: "wait",
  TaskOutput: "wait",
});

/** The tools that start a sub-agent: Codex's, then Claude Code's. */
const SPAWN_TOOLS = new Set(["spawn_agent", "Agent", "Task"]);

/** The tools whose input is a command line or a script (Code Mode's `exec`): sorted by COMMAND_KINDS. */
const COMMAND_TOOLS = new Set(["exec", "exec_command", "write_stdin", "shell", "local_shell_call", "Bash"]);

/**
 * A command's kind: the first row with a pattern its text matches, so a command that waits and then reads is waiting,
 * and one that edits and then runs the tests is an edit. `wait`: an empty poll of a running command (`write_stdin` with
 * no characters), a timer, or a command that starts with a sleep.
 */
const COMMAND_KINDS = Object.freeze([
  { kind: "wait", patterns: [/write_stdin\(\{[^}]*chars:\s*""/, /"chars":\s*""/, /setTimeout\(/, /(?:^|[`"'(]|"cmd":")\s*sleep\s+[\d.]/] },
  { kind: "edit", patterns: [/apply_patch/, /\*\*\* Begin Patch/, /cat\s*>/, /cat\s*<</, /\btee\s/, /\bsed\s+-i/, /\bperl\s+-pi/, /python3?\s+-\s*<</] },
  { kind: "run", patterns: [/\b(?:pnpm|npm|npx|yarn|vitest|jest|tsc|eslint|playwright|pytest|cargo|make|dotnet)\b/, /\bgo\s+(?:test|build|vet)\b/, /\bnode\s+--test\b/] },
  { kind: "git", patterns: [/\bgit\s+(?:add|commit|push|rebase|merge|checkout|switch|stash|restore|reset|cherry-pick|rm|mv|apply|am|tag)\b/] },
  { kind: "read", patterns: [/\b(?:rg|grep|cat|head|tail|ls|find|wc|nl|jq)\b/, /\bsed\s+-n\b/, /\bgit\s+(?:diff|show|log|status|ls-files|grep|blame|rev-parse)\b/] },
]);

/** The kind of one tool call: `name` the tool's, `text` its command line or script (read for a command tool only). */
export function toolKind(name, text = "") {
  if (Object.hasOwn(TOOL_KINDS, name)) return TOOL_KINDS[name];
  if (!COMMAND_TOOLS.has(name)) return "other";
  return COMMAND_KINDS.find((row) => row.patterns.some((p) => p.test(text)))?.kind ?? "other";
}

/**
 * How far a call's uncached input may run past what its context grew by before the rest counts as a context read again
 * uncached: the harness puts its cache mark before the newest blocks, so a call always reads a little more than is new.
 */
const MISS_SLACK = 2000;
/** The smallest part of a context read again uncached that the report calls a cache miss; less is not told from that slack. */
const MISS_MIN = 10_000;
/** A tool output's size in tokens is an estimate: its characters over this (no harness reports a result's tokens). */
const CHARS_PER_TOKEN = 4;
/** The sizes (tokens) the report gives the share of tool output above. */
export const OUTPUT_LINES = Object.freeze([1000, 2000, 4000]);

const count = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const when = (v) => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};
/** The characters of a tool's input or result: a string, or its text parts, or its JSON. */
function textOf(v) {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x : typeof x?.text === "string" ? x.text : "")).join("");
  return v === undefined || v === null ? "" : JSON.stringify(v);
}
const parsed = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

const CODEX_CALLS = new Set(["function_call", "custom_tool_call", "local_shell_call"]);
const CODEX_RESULTS = new Set(["function_call_output", "custom_tool_call_output"]);

/**
 * One Codex rollout as a session: `{harness, id, sub, role, forked, spawns, calls, outputs}`, or null when its first
 * line is no `session_meta`. `sub`: a sub-agent's thread, with the `role` it was spawned under (its
 * `thread_spawn.agent_role`, null for none) and whether it copied its parent's context (`forked`: it names the thread
 * it was forked from; null for a thread that is no sub-agent). `spawns`: the time of each sub-agent this thread
 * started, counted in a thread that is no sub-agent only (a forked child's rollout repeats its parent's history). Each call: `{key, at, model, ctx, cached, written, out, reasoning, tools}`: `ctx` its whole
 * input (cached and written parts included), `out` its output (reasoning included), `tools` the kind of each tool call
 * it made. `outputs`: each tool result as `{at, tokens}`. `sub`: a sub-agent's thread.
 */
export function codexSession(text) {
  let meta = null;
  let start = null;
  let settings = null;
  let turn = null;
  let last = null;
  let pending = [];
  const calls = [];
  const outputs = [];
  const spawns = [];
  for (const line of String(text || "").split("\n")) {
    if (!line) continue;
    const o = parsed(line);
    if (!o) continue;
    const p = o.payload && typeof o.payload === "object" ? o.payload : {};
    if (!meta) {
      if (o.type !== "session_meta" || typeof p.id !== "string") return null;
      meta = p;
      start = typeof p.subagent_history_start_ordinal === "number" ? p.subagent_history_start_ordinal : null;
      continue;
    }
    // A forked child's copy of its parent's history.
    if (start !== null && typeof o.ordinal === "number" && o.ordinal < start) continue;
    if (o.type === "turn_context" && typeof p.model === "string") turn = p.model;
    else if (p.type === "thread_settings_applied" && p.thread_id === meta.id && typeof p.thread_settings?.model === "string") settings = p.thread_settings.model;
    else if (o.type === "response_item" && CODEX_CALLS.has(p.type)) {
      pending.push(toolKind(String(p.name ?? p.type), textOf(p.arguments ?? p.input ?? p.action)));
      if (SPAWN_TOOLS.has(p.name) && !meta.source?.subagent) spawns.push(when(o.timestamp));
    }
    else if (o.type === "response_item" && CODEX_RESULTS.has(p.type)) outputs.push({ at: when(o.timestamp), tokens: Math.round(textOf(p.output).length / CHARS_PER_TOKEN) });
    else if (p.type === "token_count" && p.info?.total_token_usage) {
      const total = `${count(p.info.total_token_usage.input_tokens)}:${count(p.info.total_token_usage.output_tokens)}`;
      // The total before it again: a rate-limit update, no request.
      if (total === last) continue;
      last = total;
      const u = p.info.last_token_usage;
      if (!count(u?.input_tokens)) continue;
      calls.push({ key: `codex:${meta.id}:${total}`, at: when(o.timestamp), model: settings ?? turn, ctx: count(u.input_tokens), cached: count(u.cached_input_tokens), written: count(u.cache_write_input_tokens), out: count(u.output_tokens), reasoning: typeof u.reasoning_output_tokens === "number" ? count(u.reasoning_output_tokens) : null, tools: pending });
      pending = [];
    }
  }
  if (!meta) return null;
  const sub = !!meta.source?.subagent;
  const role = meta.source?.subagent?.thread_spawn?.agent_role;
  return { harness: "codex", id: meta.id, sub, role: typeof role === "string" && role ? role : null, forked: sub ? !!meta.forked_from_id : null, spawns, calls, outputs };
}

/**
 * One Claude Code session file as sessions (codexSession's shape): its own thread, and each sub-agent thread it holds
 * (`isSidechain` lines, by `agentId`). A message's lines are one call, its usage the last line's; a message with no
 * input (Claude Code's own synthetic replies) is no call. A sub-agent's `role` is its agent type, which the file beside
 * its transcript names (readUsageDir); Claude Code records no copy of a parent's context (`forked` null).
 */
export function claudeSessions(text) {
  const threads = new Map();
  for (const line of String(text || "").split("\n")) {
    if (!line.includes('"usage"') && !line.includes('"tool_result"')) continue;
    const o = parsed(line);
    const m = o?.message;
    if (!m || typeof m !== "object") continue;
    const id = `${o.sessionId ?? ""}${o.isSidechain ? `:${o.agentId ?? "sub-agent"}` : ""}`;
    if (!threads.has(id)) threads.set(id, { harness: "claude", id, sub: !!o.isSidechain, role: null, forked: null, spawns: [], byMessage: new Map(), outputs: [] });
    const t = threads.get(id);
    if (o.type === "assistant" && m.usage && typeof m.usage === "object") {
      const key = m.id ?? o.requestId ?? o.uuid;
      if (!t.byMessage.has(key)) t.byMessage.set(key, { key: `claude:${key}`, at: when(o.timestamp), model: typeof m.model === "string" ? m.model : null, tools: [], blocks: new Set() });
      const c = t.byMessage.get(key);
      const u = m.usage;
      const written = count(u.cache_creation_input_tokens);
      Object.assign(c, { cached: count(u.cache_read_input_tokens), written, out: count(u.output_tokens), reasoning: typeof u.output_tokens_details?.thinking_tokens === "number" ? count(u.output_tokens_details.thinking_tokens) : null });
      c.ctx = count(u.input_tokens) + c.cached + written;
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type !== "tool_use" || c.blocks.has(b.id)) continue;
        c.blocks.add(b.id);
        c.tools.push(toolKind(String(b.name), textOf(b.input?.command)));
        if (SPAWN_TOOLS.has(b.name) && !t.sub) t.spawns.push(when(o.timestamp));
      }
    } else if (o.type === "user" && Array.isArray(m.content)) {
      for (const b of m.content) if (b?.type === "tool_result") t.outputs.push({ at: when(o.timestamp), tokens: Math.round(textOf(b.content).length / CHARS_PER_TOKEN) });
    }
  }
  return [...threads.values()].map(({ byMessage, ...t }) => ({ ...t, calls: [...byMessage.values()].filter((c) => c.ctx > 0).map(({ blocks, ...c }) => c) }));
}

// ------------------------------------------------------------------ rates

/**
 * The rates a call on `model` is priced at: `{base, long, above}` (`long` and `above` null for a model with no
 * long-context rate), or null when Pendulum holds no rate for it: a Codex model codex-prices.json does not list, and
 * every Claude Code call (Claude Code reports its dollars per run; Pendulum holds no Claude price table). `at` (ms)
 * dates a promotional rate.
 */
export function callRates(prices, harness, model, at = null) {
  if (harness !== "codex") return null;
  const { rate } = codexRow(prices, model, at === null ? {} : { at });
  return rate ? { base: rate, long: rate.long ?? null, above: rate.long ? prices.longContextAbove : null } : null;
}

/** A call's dollars at rates `r`: its cache reads, the rest of its input (plain and written), and its output. */
function dollars(c, r) {
  const plain = Math.max(0, c.ctx - c.cached - c.written);
  return { cached: (c.cached * r.cached) / 1e6, uncached: (plain * r.input + c.written * (r.write ?? r.input)) / 1e6, output: (c.out * r.output) / 1e6 };
}

// ------------------------------------------------------------------ the figures

/** The bill's components, in the order the report lists them, with the words for each. */
export const BILL_PARTS = Object.freeze({
  cached: "the context read again from the cache",
  fresh: "content read for the first time (tool results, replies)",
  first: "the first call of each session",
  miss: "a context read again uncached mid-session (a cache miss, or the context rewritten by a compaction)",
  output: "output the harness shows",
  reasoning: "reasoning output",
  long: "the long-context premium (tokens: the input of the calls over the line, counted above too)",
});

const sorted = (list) => [...list].sort((a, b) => a - b);
/** The value at share `p` of a sorted list (its median at 0.5); null for an empty one. */
const at = (list, p) => (list.length ? list[Math.min(list.length - 1, Math.floor(list.length * p))] : null);
const round = (n, places = 4) => (n === null ? null : Math.round(n * 10 ** places) / 10 ** places);
const share = (part, whole) => (whole > 0 ? round(part / whole, 3) : null);
const parts = () => Object.fromEntries(Object.keys(BILL_PARTS).map((k) => [k, 0]));

/**
 * The report's figures from `sessions` (codexSession's shape, in the order read): pure. A call counts once, the first
 * time its key is seen, and only when its time is in the scope's period (a call with no time counts when the scope
 * names no period). Every figure is counted in tokens; dollars are beside them for the calls `prices` (the Codex price
 * table) gives a rate for. `scope`: `{since, until, issues}`; `source`: what was read, as the readers report it.
 */
export function contextReport(sessions, { prices = loadPrices(), scope = { since: null, until: null, issues: [] }, source = emptySource(), repository = null, now = new Date().toISOString() } = {}) {
  const since = scope.since ? Date.parse(scope.since) : null;
  const until = scope.until ? Date.parse(scope.until) : null;
  const inPeriod = (t) => (since === null && until === null ? true : t !== null && (since === null || t >= since) && (until === null || t < until));
  const seen = new Set();
  const harnesses = new Map();
  const models = new Map();
  const harnessOf = (h) => {
    if (!harnesses.has(h)) harnesses.set(h, { harness: h, sessions: 0, subAgentSessions: 0, calls: 0, inputTokens: 0, outputTokens: 0, usd: 0, unpricedCalls: 0, tokens: parts(), bill: parts(), misses: { count: 0, tokens: 0, afterShrink: 0, gaps: [] }, kinds: Object.fromEntries(Object.keys(CALL_KINDS).map((k) => [k, { calls: 0, usd: 0, ctx: 0, toolCalls: 0 }])), outputs: [] });
    return harnesses.get(h);
  };
  const modelOf = (harness, id) => {
    const name = modelName(id, harness === "codex" ? prices : null) ?? "not recorded";
    const key = `${harness} ${name}`;
    if (!models.has(key)) models.set(key, { harness, model: name, sessions: 0, subAgentSessions: 0, calls: 0, inputTokens: 0, maxContext: 0, firsts: [], perSession: [], above: null, longSessions: 0, longCalls: 0, usd: 0, unpricedCalls: 0 });
    return models.get(key);
  };
  // By stage, thread (the stage's own session, or a sub-agent's) and model: the same counts, and each row's kinds.
  const threads = new Map();
  const threadOf = (s, model) => {
    const row = { stage: s.stage ?? "not recorded", thread: s.sub ? "sub-agent" : "main", harness: s.harness, model: model.model };
    const key = Object.values(row).join(" ");
    if (!threads.has(key)) threads.set(key, { ...row, sessions: 0, calls: 0, inputTokens: 0, firsts: [], perSession: [], usd: 0, unpricedCalls: 0, kinds: Object.fromEntries(Object.keys(CALL_KINDS).map((k) => [k, { calls: 0, usd: 0 }])) });
    return threads.get(key);
  };
  // Sub-agents per harness: the spawns their parents made, and the children by role, by copied context and by model.
  const subs = new Map();
  const subsOf = (h) => {
    if (!subs.has(h)) subs.set(h, { harness: h, spawns: 0, children: 0, named: 0, roles: new Map(), models: new Map(), copied: { children: 0, firsts: [], ctx: 0, cached: 0 }, fresh: { children: 0, firsts: [], ctx: 0, cached: 0 } });
    return subs.get(h);
  };
  // Each stage (a usage record) and harness: its sessions and their dollars and input tokens, its sub-agents' apart.
  const stages = new Map();
  for (const s of sessions) {
    const h = harnessOf(s.harness);
    let prev = null;
    let counted = false;
    let first = null;
    const spent = { usd: 0, tokens: 0, priced: false };
    const ownThreads = new Map();
    // The session's calls on each model (a thread's model can change between passes), and the models it went long on.
    const own = new Map();
    const longSeen = new Set();
    for (const [i, c] of s.calls.entries()) {
      const before = prev;
      prev = c;
      if (seen.has(c.key) || !inPeriod(c.at)) continue;
      seen.add(c.key);
      const model = modelOf(s.harness, c.model);
      const thread = threadOf(s, model);
      if (!counted) {
        counted = true;
        h.sessions += 1;
        h.subAgentSessions += s.sub ? 1 : 0;
        if (i === 0) {
          model.firsts.push(c.ctx);
          thread.firsts.push(c.ctx);
          first = c;
        }
      }
      if (!ownThreads.has(thread)) thread.sessions += 1;
      ownThreads.set(thread, (ownThreads.get(thread) ?? 0) + 1);
      thread.calls += 1;
      thread.inputTokens += c.ctx;
      spent.tokens += c.ctx;
      if (!own.has(model)) {
        model.sessions += 1;
        model.subAgentSessions += s.sub ? 1 : 0;
      }
      own.set(model, (own.get(model) ?? 0) + 1);
      for (const g of [h, model]) {
        g.calls += 1;
        g.inputTokens += c.ctx;
      }
      h.outputTokens += c.out;
      model.maxContext = Math.max(model.maxContext, c.ctx);
      const r = callRates(prices, s.harness, c.model, c.at);
      if (r && r.above !== null) model.above = r.above;
      const long = !!r?.long && c.ctx > r.above;
      if (long) {
        model.longCalls += 1;
        model.longSessions += longSeen.has(model) ? 0 : 1;
        longSeen.add(model);
      }
      // The part of its input read uncached that is not new since the call before: the context read again.
      const uncached = c.ctx - c.cached;
      const again = before ? Math.max(0, uncached - Math.max(0, c.ctx - before.ctx) - MISS_SLACK) : 0;
      const missed = again > MISS_MIN ? again : 0;
      if (missed) {
        h.misses.count += 1;
        h.misses.tokens += missed;
        h.misses.afterShrink += c.ctx < before.ctx ? 1 : 0;
        if (c.at !== null && before.at !== null) h.misses.gaps.push(Math.round((c.at - before.at) / 1000));
      }
      const reasoned = Math.min(c.reasoning ?? 0, c.out);
      const tokens = { cached: c.cached, [before ? "fresh" : "first"]: uncached - missed, miss: missed, output: c.out - reasoned, reasoning: reasoned, long: long ? c.ctx : 0 };
      for (const [k, n] of Object.entries(tokens)) h.tokens[k] += n;
      let usd = null;
      if (!r) {
        h.unpricedCalls += 1;
        model.unpricedCalls += 1;
        thread.unpricedCalls += 1;
      } else {
        const d = dollars(c, r.base);
        const full = long ? dollars(c, r.long) : d;
        const premium = full.cached + full.uncached + full.output - (d.cached + d.uncached + d.output);
        const missUsd = missed ? (d.uncached * missed) / uncached : 0;
        const reasoning = c.out ? (d.output * reasoned) / c.out : 0;
        h.bill.cached += d.cached;
        h.bill[before ? "fresh" : "first"] += d.uncached - missUsd;
        h.bill.miss += missUsd;
        h.bill.output += d.output - reasoning;
        h.bill.reasoning += reasoning;
        h.bill.long += premium;
        usd = d.cached + d.uncached + d.output + premium;
        for (const g of [h, model, thread, spent]) g.usd += usd;
        spent.priced = true;
      }
      // What the call was for: each of its tool calls an equal part of it.
      const kinds = c.tools.length ? c.tools : ["none"];
      for (const k of kinds) {
        const row = h.kinds[k];
        row.calls += 1 / kinds.length;
        row.ctx += c.ctx / kinds.length;
        row.toolCalls += c.tools.length ? 1 : 0;
        thread.kinds[k].calls += 1 / kinds.length;
        for (const g of usd === null ? [] : [row, thread.kinds[k]]) g.usd += usd / kinds.length;
      }
    }
    for (const [model, n] of own) model.perSession.push(n);
    for (const [thread, n] of ownThreads) thread.perSession.push(n);
    const sub = subsOf(s.harness);
    sub.spawns += s.sub ? 0 : (s.spawns ?? []).filter(inPeriod).length;
    if (!counted) continue;
    if (s.sub) {
      sub.children += 1;
      sub.named += s.role ? 1 : 0;
      sub.roles.set(s.role ?? null, (sub.roles.get(s.role ?? null) ?? 0) + 1);
      const name = [...own.keys()][0].model;
      sub.models.set(name, (sub.models.get(name) ?? 0) + 1);
      // A child that copied its parent's context against one that started fresh: its first call, and how much of it the cache served.
      const group = s.forked === true ? sub.copied : s.forked === false ? sub.fresh : null;
      if (group) {
        group.children += 1;
        if (first) {
          group.firsts.push(first.ctx);
          group.ctx += first.ctx;
          group.cached += first.cached;
        }
      }
    }
    const key = `${s.record ?? s.id} ${s.harness}`;
    if (!stages.has(key)) stages.set(key, { stage: s.stage ?? "not recorded", harness: s.harness, subAgents: 0, usd: 0, subUsd: 0, tokens: 0, subTokens: 0, priced: false });
    const st = stages.get(key);
    st.subAgents += s.sub ? 1 : 0;
    st.usd += spent.usd;
    st.tokens += spent.tokens;
    st.subUsd += s.sub ? spent.usd : 0;
    st.subTokens += s.sub ? spent.tokens : 0;
    st.priced ||= spent.priced;
    for (const o of s.outputs) if (inPeriod(o.at)) h.outputs.push(o.tokens);
  }
  const usdOf = (g) => (g.calls > g.unpricedCalls ? round(g.usd) : null);
  const allUsd = [...harnesses.values()].reduce((n, h) => n + h.usd, 0);
  const firstOf = (g) => ({ children: g.children, firstCall: { n: g.firsts.length, median: at(sorted(g.firsts), 0.5) }, cachedShare: share(g.cached, g.ctx) });
  const tally = (map, name) => [...map].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ [name]: k, children: n }));
  // The stages of one kind on one harness, together.
  const stageKinds = new Map();
  for (const st of stages.values()) {
    const key = `${st.stage} ${st.harness}`;
    if (!stageKinds.has(key)) stageKinds.set(key, { stage: st.stage, harness: st.harness, stages: 0, withSubAgents: 0, per: [], usd: 0, subUsd: 0, tokens: 0, subTokens: 0, priced: false });
    const g = stageKinds.get(key);
    g.stages += 1;
    g.withSubAgents += st.subAgents ? 1 : 0;
    if (st.subAgents) g.per.push(st.subAgents);
    for (const k of ["usd", "subUsd", "tokens", "subTokens"]) g[k] += st[k];
    g.priced ||= st.priced;
  }
  return {
    schema: CONTEXT_SCHEMA,
    repository,
    generatedAt: now,
    pendulum: pendulumBuild(),
    scope: { since: scope.since ?? null, until: scope.until ?? null, issues: scope.issues ?? [] },
    words: {
      parts: BILL_PARTS,
      kinds: CALL_KINDS,
      usd: "each Codex call's tokens at its own model's rates in codex-prices.json (API-equivalent dollars; a subscription pays none of them per call); Claude Code reports its dollars per run, not per call, and Pendulum holds no Claude price table, so its calls are counted in tokens alone",
      toolOutputs: `a tool output's tokens are its characters over ${CHARS_PER_TOKEN}`,
      kindsBasis: "a tool by its name, a command by the first pattern row it matches (context-report.mjs COMMAND_KINDS); a call that made several tool calls counts in equal parts under each",
    },
    prices: { file: "codex-prices.json", date: prices?.date ?? null },
    models: [...models.values()].sort((a, b) => b.inputTokens - a.inputTokens).map((m) => {
      const per = sorted(m.perSession);
      const firsts = sorted(m.firsts);
      return { harness: m.harness, model: m.model, sessions: m.sessions, subAgentSessions: m.subAgentSessions, calls: m.calls, inputTokens: m.inputTokens, avgContext: Math.round(m.inputTokens / m.calls), maxContext: m.maxContext, firstCall: { n: firsts.length, median: at(firsts, 0.5), p90: at(firsts, 0.9) }, callsPerSession: { median: at(per, 0.5), p90: at(per, 0.9), max: per.at(-1) ?? null }, longContext: { above: m.above, sessions: m.longSessions, calls: m.longCalls }, usd: usdOf(m), unpricedCalls: m.unpricedCalls };
    }),
    threads: [...threads.values()].sort((a, b) => b.usd - a.usd || b.inputTokens - a.inputTokens).map((t) => {
      const usd = usdOf(t);
      return { stage: t.stage, thread: t.thread, harness: t.harness, model: t.model, sessions: t.sessions, calls: t.calls, inputTokens: t.inputTokens, avgContext: Math.round(t.inputTokens / t.calls), firstCall: { n: t.firsts.length, median: at(sorted(t.firsts), 0.5) }, callsPerSession: { median: at(sorted(t.perSession), 0.5) }, usd, usdShare: usd === null ? null : share(t.usd, allUsd), unpricedCalls: t.unpricedCalls, kinds: Object.entries(t.kinds).filter(([, x]) => x.calls > 0).sort((a, b) => b[1].calls - a[1].calls).map(([kind, x]) => ({ kind, calls: round(x.calls, 1), callShare: share(x.calls, t.calls), usd: usd === null ? null : round(x.usd) })) };
    }),
    subAgents: [...subs.values()].filter((x) => x.spawns || x.children).map((x) => ({ harness: x.harness, spawns: x.spawns, children: x.children, named: x.named, roles: tally(x.roles, "role"), copied: firstOf(x.copied), fresh: firstOf(x.fresh), models: tally(x.models, "model") })),
    stages: [...stageKinds.values()].sort((a, b) => b.tokens - a.tokens).map((g) => ({ stage: g.stage, harness: g.harness, stages: g.stages, withSubAgents: g.withSubAgents, subAgentsPerStage: { median: at(sorted(g.per), 0.5) }, usd: g.priced ? round(g.usd) : null, subAgentUsd: g.priced ? round(g.subUsd) : null, subAgentShare: g.priced ? share(g.subUsd, g.usd) : null, inputTokens: g.tokens, subAgentInputTokens: g.subTokens, subAgentTokenShare: share(g.subTokens, g.tokens) })),
    harnesses: [...harnesses.values()].filter((h) => h.calls > 0).sort((a, b) => b.inputTokens - a.inputTokens).map((h) => {
      const outs = sorted(h.outputs);
      const tokens = outs.reduce((n, x) => n + x, 0);
      const gaps = sorted(h.misses.gaps);
      const usd = usdOf(h);
      const all = h.inputTokens + h.outputTokens;
      return {
        harness: h.harness,
        sessions: h.sessions,
        subAgentSessions: h.subAgentSessions,
        calls: h.calls,
        inputTokens: h.inputTokens,
        outputTokens: h.outputTokens,
        avgContext: Math.round(h.inputTokens / h.calls),
        usd,
        unpricedCalls: h.unpricedCalls,
        bill: Object.keys(BILL_PARTS).map((part) => ({ part, tokens: h.tokens[part], tokenShare: share(h.tokens[part], all), usd: usd === null ? null : round(h.bill[part]), share: usd === null ? null : share(h.bill[part], h.usd) })),
        misses: { count: h.misses.count, tokens: h.misses.tokens, afterShrink: h.misses.afterShrink, gapSeconds: { p10: at(gaps, 0.1), median: at(gaps, 0.5), p90: at(gaps, 0.9) } },
        kinds: Object.keys(CALL_KINDS).map((kind) => {
          const x = h.kinds[kind];
          return { kind, calls: round(x.calls, 1), callShare: share(x.calls, h.calls), inputTokens: Math.round(x.ctx), tokenShare: share(x.ctx, h.inputTokens), usd: usd === null ? null : round(x.usd), usdShare: usd === null ? null : share(x.usd, h.usd), avgContext: x.calls ? Math.round(x.ctx / x.calls) : null, toolCalls: x.toolCalls };
        }),
        toolOutputs: { count: outs.length, tokens, median: at(outs, 0.5), p90: at(outs, 0.9), p99: at(outs, 0.99), max: outs.at(-1) ?? null, shareOver: Object.fromEntries(OUTPUT_LINES.map((n) => [n, share(outs.filter((x) => x > n).reduce((a, x) => a + x, 0), tokens)])) },
      };
    }),
    source,
  };
}

// ------------------------------------------------------------------ reading

/** What a usage directory's name starts with (`usage-<stage>-<time>`, session.mjs). */
const USAGE_PREFIX = "usage-";
/** The deepest a saved session sits under `transcript/` (Codex: year/month/day; Claude Code: project/session/subagents). */
const MAX_DEPTH = 6;

/** The `.jsonl` files under `dir`, relative to it: regular files only, no link followed. */
function sessionFiles(dir) {
  const out = [];
  const walk = (rel, depth) => {
    let entries = [];
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = join(rel, e.name);
      if (e.isDirectory() && depth < MAX_DEPTH) walk(r, depth + 1);
      else if (e.isFile() && extname(e.name) === ".jsonl") out.push(r);
    }
  };
  walk("", 0);
  return out;
}

const isFile = (path) => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};
const isDir = (path) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** The agent type a Claude Code sub-agent's meta file names (`agentType`), or null. */
function agentType(file) {
  try {
    const type = JSON.parse(readFileSync(file, "utf8"))?.agentType;
    return typeof type === "string" && type ? type : null;
  } catch {
    return null;
  }
}

/**
 * Which of a record's harnesses (`harnesses`: the stage's, and a reviewer's on its own, #1077) wrote a saved `.jsonl`:
 * Codex where its first line is a rollout's `session_meta`, else Claude Code where the record ran it; null for neither.
 */
function fileHarness(text, harnesses) {
  if (harnesses.includes("codex")) {
    const nl = text.indexOf("\n");
    try {
      if (JSON.parse(nl < 0 ? text : text.slice(0, nl))?.type === "session_meta") return "codex";
    } catch {
      // not a rollout's first line
    }
  }
  return harnesses.includes("claude") ? "claude" : null;
}

/** An empty `source`: the usage records in scope, and what became of each one's saved session. */
export const emptySource = () => ({ records: 0, noRun: 0, read: 0, files: 0, sessions: 0, noTranscript: [], sealed: [], notRead: [], unreadable: [], reported: { claudeUsd: null, claudeRecords: 0 }, actions: null });

/**
 * One usage directory `dir` (a local one, or a downloaded artifact), named `name` in the report, read into `into`
 * (`{sessions, source}`): its record (result.json, or usage/result.json), then its saved session. A record of a stage
 * that ran no harness (`runs` 0: a skipped stage, a rebase, a stage refused before its first pass) has no session and
 * is counted apart (`noRun`). A directory with a sealed session (seal.mjs) and no readable session in `transcript/`
 * beside it is counted and named, never opened; one with neither is named too; a Copilot record is counted under
 * `notRead`. Each session read carries the record's `stage` and its `name` (`record`). `scope`: a record that ended
 * before the period, or started at or after its end, is left out.
 */
export function readUsageDir(dir, name, scope, into, { stage = null } = {}) {
  const file = [join(dir, "result.json"), join(dir, "usage", "result.json")].find(isFile);
  let rec = null;
  try {
    rec = file ? JSON.parse(readFileSync(file, "utf8")) : null;
  } catch {
    rec = null;
  }
  const ended = when(rec?.ended);
  const started = when(rec?.started);
  if ((scope.since && ended !== null && ended < Date.parse(scope.since)) || (scope.until && started !== null && started >= Date.parse(scope.until))) return;
  const src = into.source;
  if (rec?.runs === 0) return void (src.noRun += 1);
  src.records += 1;
  const root = [join(dir, "transcript"), join(dir, "usage", "transcript")].find(isDir);
  const files = root ? sessionFiles(root) : [];
  // Sealed only: a private or published repository's artifact carries its readable session beside the seal (#1373).
  if (!files.length && [join(dir, SEALED_FILE), join(dir, "usage", SEALED_FILE)].some(isFile)) return void src.sealed.push(name);
  // A review's reviewer on its own harness (#1077, the record's `reviewer`): its sessions are saved beside the stage's.
  const harnesses = [rec?.harness, rec?.reviewer?.harness].filter((h) => h === "claude" || h === "codex");
  if (rec?.harness === "copilot") src.notRead.push({ record: name, why: "copilot" });
  if (!harnesses.length && rec?.harness === "copilot") return;
  if (!files.length) return void src.noTranscript.push(name);
  let found = 0;
  for (const rel of files) {
    let text = null;
    try {
      text = lstatSync(join(root, rel)).size <= MAX_ROLLOUT_BYTES ? readFileSync(join(root, rel), "utf8") : null;
    } catch {
      text = null;
    }
    const h = text === null ? null : fileHarness(text, harnesses);
    const sessions = h === "claude" ? claudeSessions(text) : h === "codex" ? [codexSession(text)].filter(Boolean) : [];
    // A Claude Code sub-agent's agent type: in the `.meta.json` beside its transcript.
    const type = h === "claude" ? agentType(join(root, `${rel.slice(0, -extname(rel).length)}.meta.json`)) : null;
    for (const x of sessions) Object.assign(x, { stage, record: name }, type && x.sub ? { role: type } : {});
    if (text === null) src.unreadable.push(`${name}/${rel}`);
    src.files += text === null ? 0 : 1;
    found += sessions.length;
    into.sessions.push(...sessions);
  }
  src.sessions += found;
  src.read += found ? 1 : 0;
  // What Claude Code itself reported for the records read, beside the report's dollars at the table's rates: a review's
  // reviewer on another harness is in the stage's `usd` and priced from its own sessions, so it is the reviewer's
  // record's alone (#1077).
  const reviewer = rec?.reviewer;
  const claudeUsd = rec?.harness === "claude" ? (typeof rec.usd === "number" && (!reviewer || typeof reviewer.usd === "number") ? rec.usd - (Number(reviewer?.usd) || 0) : null) : reviewer?.harness === "claude" && typeof reviewer.usd === "number" ? reviewer.usd : null;
  if (found && claudeUsd !== null) {
    src.reported.claudeUsd = round((src.reported.claudeUsd ?? 0) + claudeUsd);
    src.reported.claudeRecords += 1;
  }
}

/**
 * Local mode's own usage records in the clone `checkout` (`<checkout>/.pendulum/<n>/usage-*`, oldest first), read into
 * `into` (readUsageDir): every Objective's, or only those `scope.issues` names. No GitHub call.
 */
export function readLocalContext(checkout, scope, into) {
  if (!checkout) return into;
  const base = join(checkout, ".pendulum");
  let issues = [];
  try {
    issues = readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory() && Number.isSafeInteger(Number(e.name)) && Number(e.name) > 0).map((e) => Number(e.name));
  } catch {
    return into;
  }
  const dirs = [];
  for (const n of issues.filter((x) => !scope.issues?.length || scope.issues.includes(x))) {
    let names = [];
    try {
      names = readdirSync(join(base, String(n)), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.slice(0, USAGE_PREFIX.length) === USAGE_PREFIX).map((e) => e.name);
    } catch {
      continue;
    }
    for (const d of names) dirs.push({ n, d, stage: d.slice(USAGE_PREFIX.length, d.indexOf("-", USAGE_PREFIX.length)), stamp: d.slice(d.indexOf("-", USAGE_PREFIX.length) + 1) });
  }
  // Oldest first, so a session saved again by a later stage counts under the stage that made each call first.
  for (const { n, d, stage } of dirs.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.n - b.n))) readUsageDir(join(base, String(n), d), `#${n} ${d}`, scope, into, { stage });
  return into;
}

/**
 * Whether the clone `checkout` holds any of local mode's usage records (`<checkout>/.pendulum/<n>/usage-*`), whatever
 * the scope: a clone that holds none is not the one a serve runs in (#1082).
 */
export function hasLocalRecords(checkout) {
  if (!checkout) return false;
  const base = join(checkout, ".pendulum");
  try {
    for (const e of readdirSync(base, { withFileTypes: true })) {
      if (!e.isDirectory() || !(Number(e.name) > 0)) continue;
      try {
        if (readdirSync(join(base, e.name), { withFileTypes: true }).some((d) => d.isDirectory() && d.name.startsWith(USAGE_PREFIX))) return true;
      } catch {}
    }
  } catch {}
  return false;
}

/** A usage artifact's name: the work stage's (`pendulum-usage-<n>`) or the review stage's (`-review`), as `{issue, stage}`. */
export function usageArtifact(name) {
  const [a, b, n, stage, ...rest] = String(name ?? "").split("-");
  const issue = Number(n);
  return a === "pendulum" && b === "usage" && Number.isSafeInteger(issue) && issue > 0 && String(issue) === n && rest.length === 0 && (stage === undefined || stage === "review") ? { issue, stage: stage ?? "work" } : null;
}

/**
 * Whether the context report downloads the listed artifact `a`: a usage artifact of this repository's own run
 * (ownRunArtifact; a fork's is never read), not expired, of an issue in `scope.issues` when it names any, and uploaded
 * in the scope's period.
 */
export function contextArtifact(a, scope) {
  const named = usageArtifact(a?.name);
  if (!named || !ownRunArtifact(a) || a.expired || !Number.isSafeInteger(a.workflow_run?.id)) return false;
  if (scope.issues?.length && !scope.issues.includes(named.issue)) return false;
  const t = when(a.created_at);
  return (!scope.since || (t !== null && t >= Date.parse(scope.since))) && (!scope.until || (t !== null && t < Date.parse(scope.until)));
}

/** Two sources added: counts summed, lists joined (`actions` is the caller's). */
function addSource(a, b) {
  for (const k of ["records", "noRun", "read", "files", "sessions"]) a[k] += b[k];
  for (const k of ["noTranscript", "sealed", "notRead", "unreadable"]) a[k].push(...b[k]);
  if (b.reported.claudeRecords) a.reported = { claudeUsd: round((a.reported.claudeUsd ?? 0) + b.reported.claudeUsd), claudeRecords: a.reported.claudeRecords + b.reported.claudeRecords };
  return a;
}

/** One artifact's usage directory as `{sessions, source}` (readUsageDir; its upload time already placed it in the period). */
export const downloadArtifactContext = (repo, artifact, token) =>
  downloadArtifact(repo, artifact, token, (dir) => {
    const part = { sessions: [], source: emptySource() };
    readUsageDir(dir, `${artifact.name} (run ${artifact.workflow_run.id})`, { since: null, until: null }, part, { stage: usageArtifact(artifact.name)?.stage ?? null });
    return part;
  }, { timeoutMs: 300_000 });

/** A downloaded artifact's sessions, kept by artifact id beside the cost report's records (an artifact never changes). */
function cachedPart(dir, id) {
  try {
    const v = JSON.parse(readFileSync(join(dir, `context-${id}.json`), "utf8"));
    return v?.schema === CONTEXT_SCHEMA && Array.isArray(v.part?.sessions) ? v.part : null;
  } catch {
    return null;
  }
}
function keepPart(dir, id, part) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.context-${id}.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify({ schema: CONTEXT_SCHEMA, part })}\n`, { mode: 0o600 });
    renameSync(tmp, join(dir, `context-${id}.json`));
  } catch {
    // a cache that cannot be written is read again next time
  }
}

/**
 * The Action's usage artifacts in scope, as steps (steps.mjs; report.mjs pagedReads and Budget): listed by name for the
 * issues `scope.issues` names, else the repository's whole list, which GitHub gives newest first: that read ends at
 * the page that ends before the period, as long as every artifact read so far was in that order. Each one wanted
 * (contextArtifact) is taken from `cached(id)` or downloaded (`{read: "download", artifact}`, answered with
 * downloadArtifactContext's value, then kept with `keep(id, part)`). Returns `{actions, parts}`: `actions` the counts
 * (`stopped`: the call budget's stop; `skipped`: why the list could not be read), `parts` each artifact's `{sessions, source}`.
 */
export function* contextArtifactReads(repo, scope, { maxCalls = DEFAULT_MAX_CALLS, log = () => {}, cached = () => null, keep = () => {} } = {}) {
  const budget = new Budget(maxCalls, log, "pendulum report --context");
  const actions = { listed: 0, downloaded: 0, cached: 0, failed: 0, stopped: null, skipped: null };
  const parts = [];
  const base = `repos/${repo.full}/actions/artifacts`;
  const found = [];
  try {
    if (scope.issues?.length) {
      budget.plan(scope.issues.length * 2, `the usage artifact lists of ${scope.issues.length} Objective(s)`);
      for (const n of scope.issues) for (const name of [`pendulum-usage-${n}`, `pendulum-usage-${n}-review`]) yield* pagedReads(`${base}?name=${encodeURIComponent(name)}`, budget, "artifact lists", { into: found, read: { read: "artifacts", name } });
    } else {
      budget.plan(1, "the repository's artifacts, newest first, back to the start of the period", { atLeast: true });
      const since = scope.since ? Date.parse(scope.since) : null;
      const stop = () => {
        const times = found.map((a) => when(a.created_at));
        return since !== null && times.every((t, i) => t !== null && (i === 0 || t <= times[i - 1])) && times.at(-1) < since;
      };
      yield* pagedReads(base, budget, "artifact lists", { into: found, stop, read: { read: "artifacts" } });
    }
    const wanted = found.filter((a) => contextArtifact(a, scope)).sort((a, b) => when(a.created_at) - when(b.created_at));
    actions.listed = wanted.length;
    const fresh = wanted.filter((a) => !cached(a.id)).length;
    if (fresh) budget.plan(fresh * 2, `downloading ${fresh} usage artifact(s) not yet cached`);
    for (const a of wanted) {
      let part = cached(a.id);
      if (part) actions.cached += 1;
      else {
        budget.take("artifact downloads");
        budget.take("artifact downloads");
        try {
          part = yield { read: "download", artifact: a };
        } catch {
          actions.failed += 1;
          continue;
        }
        actions.downloaded += 1;
        keep(a.id, part);
      }
      parts.push(part);
    }
  } catch (e) {
    if (e instanceof BudgetStop) actions.stopped = e.message;
    else if (e instanceof GitHubError) actions.skipped = e.status ? `GitHub answered ${e.status} to the artifact list` : "GitHub was not reached for the artifact list";
    else throw e;
  }
  return { actions, parts };
}

/**
 * Everything the context report reads, as `{sessions, source}`: this machine's own records in the clone `checkout`
 * (readLocalContext, no GitHub call), and with `artifacts` the Action's usage artifacts too, read with `token`
 * (contextArtifactReads) within `maxCalls` GitHub calls. Without `artifacts`, `source.actions` stays null: not asked for.
 */
export async function readContext(repo, scope, { checkout = null, artifacts = false, token = null, maxCalls = DEFAULT_MAX_CALLS, log = () => {}, cacheDir = reportCacheDir(repo.full), download = downloadArtifactContext } = {}) {
  const into = readLocalContext(checkout, scope, { sessions: [], source: emptySource() });
  if (!artifacts) return into;
  if (!token) {
    into.source.actions = { listed: 0, downloaded: 0, cached: 0, failed: 0, stopped: null, skipped: "no token to list the Action's artifacts with (pendulum token set, or a gh login)" };
    return into;
  }
  const steps = contextArtifactReads(repo, scope, { maxCalls, log, cached: (id) => cachedPart(cacheDir, id), keep: (id, part) => keepPart(cacheDir, id, part) });
  const { actions, parts } = await drive(steps, githubReads(repo, { token }, { download }));
  for (const part of parts) {
    into.sessions.push(...part.sessions);
    addSource(into.source, part.source);
  }
  into.source.actions = actions;
  return into;
}

// ------------------------------------------------------------------ Markdown

const cell = (s) => String(s ?? "").replaceAll("|", "\\|");
const table = (head, rows) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
const money = (n) => (n === null ? "no dollars" : `$${n.toFixed(2)}`);
const pct = (n) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const k = (n) => (n === null || n === undefined ? "—" : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
const millions = (n) => (n < 1e6 ? k(n) : `${(n / 1e6).toFixed(1)}M`);

/** The report as plain Markdown: the same figures as the JSON, none added. */
export function renderContext(r) {
  const s = r.scope;
  const what = s.issues.length ? `issues ${s.issues.map((n) => `#${n}`).join(", ")}` : "every Objective";
  const period = s.since || s.until ? `, calls from ${s.since ?? "the start"} to ${s.until ?? "now"}` : "";
  const src = r.source;
  const out = [`# Pendulum context report: ${r.repository ?? "this clone"}`, "", `${what}${period}. ${src.records} usage record(s), ${src.sessions} saved session(s) read from ${src.read} of them. Made ${r.generatedAt} by Pendulum ${r.pendulum} (schema ${r.schema}).`, "", `Dollars: ${r.words.usd}.`];
  const unpriced = (g) => (g.unpricedCalls && g.usd !== null ? ` (${g.unpricedCalls} call(s) not priced)` : "");
  if (r.models.length) {
    out.push("", "## Sessions and calls", "", table(["Harness", "Model", "Sessions (sub-agents)", "Calls", "Input tokens", "Avg context", "First call: median, p90", "Calls per session: median, p90, max", "Largest context", "Over the long-context line", "Dollars"], r.models.map((m) => [m.harness, m.model, `${m.sessions} (${m.subAgentSessions})`, m.calls, millions(m.inputTokens), k(m.avgContext), `${k(m.firstCall.median)}, ${k(m.firstCall.p90)}`, `${m.callsPerSession.median}, ${m.callsPerSession.p90}, ${m.callsPerSession.max}`, k(m.maxContext), m.longContext.above === null ? "no such rate" : `${m.longContext.sessions} session(s), ${m.longContext.calls} call(s) over ${k(m.longContext.above)}`, `${money(m.usd)}${unpriced(m)}`])));
  }
  if (r.threads.length) {
    const kinds = (t) => t.kinds.map((x) => `${r.words.kinds[x.kind].split(" (")[0]} ${pct(x.callShare)}${x.usd === null ? "" : ` ${money(x.usd)}`}`).join("; ");
    out.push("", "## By stage, thread and model", "", table(["Stage", "Thread", "Harness", "Model", "Sessions", "Calls", "Avg context", "First call (median)", "Calls per session (median)", "Dollars", "Share", "What its calls were for (share of calls, dollars)"], r.threads.map((t) => [t.stage, t.thread, t.harness, t.model, t.sessions, t.calls, k(t.avgContext), k(t.firstCall.median), t.callsPerSession.median, money(t.usd), pct(t.usdShare), kinds(t)])));
  }
  if (r.stages.length) {
    out.push("", "## Stages and their sub-agents", "", table(["Stage", "Harness", "Stages", "With sub-agents", "Sub-agents per stage that used them (median)", "Dollars", "Sub-agents' dollars", "Sub-agents' share of dollars", "Sub-agents' share of input tokens"], r.stages.map((g) => [g.stage, g.harness, g.stages, g.withSubAgents, g.subAgentsPerStage.median ?? "—", money(g.usd), money(g.subAgentUsd), pct(g.subAgentShare), pct(g.subAgentTokenShare)])));
    for (const x of r.subAgents) {
      const group = (name, g) => (g.children ? `; ${g.children} ${name}: first call median ${k(g.firstCall.median)}, ${pct(g.cachedShare)} of it from the cache` : "");
      out.push("", `- ${x.harness} sub-agents: ${x.spawns} spawned by sessions that are no sub-agent, ${x.children} read; ${x.named} under a named agent type${x.named ? ` (${x.roles.filter((y) => y.role).map((y) => `${y.role} ${y.children}`).join(", ")})` : ""}${group("copied their parent's context", x.copied)}${group("started fresh", x.fresh)}; by model: ${x.models.map((y) => `${y.model} ${y.children}`).join(", ") || "none"}.`);
    }
  }
  for (const h of r.harnesses) {
    // Dollars only where the harness has a priced call; tokens always.
    const priced = h.usd !== null;
    const cols = (tokens, tokenShare, usd, usdShare) => [millions(tokens), pct(tokenShare), ...(priced ? [money(usd), pct(usdShare)] : [])];
    const heads = ["Tokens", "Share of tokens", ...(priced ? ["Dollars", "Share of dollars"] : [])];
    out.push("", `## ${h.harness}: ${h.calls} calls, ${millions(h.inputTokens)} input tokens, ${money(h.usd)}${unpriced(h)}`, "", table(["The bill by component", ...heads], h.bill.map((b) => [r.words.parts[b.part], ...cols(b.tokens, b.tokenShare, b.usd, b.share)])));
    const g = h.misses.gapSeconds;
    out.push("", `- Contexts read again uncached: ${h.misses.count} call(s), ${millions(h.misses.tokens)} tokens; ${h.misses.afterShrink} of them after the context shrank (a compaction)${g.median === null ? "" : `; seconds since the call before: median ${g.median}, p10 ${g.p10}, p90 ${g.p90}`}.`);
    out.push("", table(["What the call was for", "Calls", "Share of calls", "Avg context", "Context read", "Share of input tokens", ...(priced ? ["Dollars", "Share of dollars"] : [])], h.kinds.filter((x) => x.calls > 0).sort((a, b) => b.inputTokens - a.inputTokens).map((x) => [r.words.kinds[x.kind], Math.round(x.calls), pct(x.callShare), k(x.avgContext), ...cols(x.inputTokens, x.tokenShare, x.usd, x.usdShare)])));
    const t = h.toolOutputs;
    if (t.count) out.push("", `- Tool outputs: ${t.count}, ${millions(t.tokens)} tokens; median ${t.median}, p90 ${t.p90}, p99 ${t.p99}, largest ${t.max}. Share of their tokens in outputs over ${Object.entries(t.shareOver).map(([n, v]) => `${k(Number(n))}: ${pct(v)}`).join(", ")} (${r.words.toolOutputs}).`);
  }
  out.push("", "## Source", "", `- Usage records in scope: ${src.records} of a stage that ran a harness (${src.noRun} more ran none); saved sessions read from ${src.read} (${src.files} file(s), ${src.sessions} session(s)).`);
  if (src.reported.claudeRecords) out.push(`- Claude Code itself reported $${src.reported.claudeUsd.toFixed(2)} for the ${src.reported.claudeRecords} Claude record(s) read, sub-agents included.`);
  const list = (names) => (names.length > 12 ? `${names.slice(0, 12).join(", ")} and ${names.length - 12} more` : names.join(", "));
  if (src.sealed.length) out.push(`- Sealed sessions, counted and not opened (a public repository's artifacts; \`publish_transcripts\` uploads them readable): ${src.sealed.length}: ${list(src.sealed)}.`);
  if (src.noTranscript.length) out.push(`- Records with no saved session (a stage that ended before it saved one, or a session swept since): ${src.noTranscript.length}: ${list(src.noTranscript)}.`);
  if (src.notRead.length) out.push(`- Copilot records, not read (this report has no reader for Copilot's saved sessions yet): ${src.notRead.length}: ${list(src.notRead.map((x) => x.record))}.`);
  if (src.unreadable.length) out.push(`- Session files not read (too large, or unreadable): ${list(src.unreadable)}.`);
  if (!src.actions) out.push("- The Action's usage artifacts were not read: `--artifacts` lists and downloads them.");
  else out.push(`- Actions artifacts: ${src.actions.listed} listed, ${src.actions.downloaded} downloaded, ${src.actions.cached} from the cache here, ${src.actions.failed} failed${src.actions.stopped ? `; ${src.actions.stopped}` : ""}${src.actions.skipped ? `; not read: ${src.actions.skipped}` : ""}.`);
  return `${out.join("\n")}\n`;
}
