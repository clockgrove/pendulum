// A stage's wall time in parts (#686), from the harness stream Pendulum keeps for it (usage/events.jsonl) and the time
// its exit record was last written. Pure. The harness passes' wall time is Pendulum's own (its `pendulum.run` and
// `pendulum.run.end` lines around each pass); the parts inside it come from the harness's own event times, so a harness
// whose stream carries none (Codex's JSONL) has them not recorded, never zero. Each pass's time is split, with no
// second counted twice, by what the main session was doing:
//   model     the main session's model was producing its next event: from its last event to an assistant event, with no
//             tool call of its own open; from the pass's start to its first event (the harness starting is in it);
//   tool      a tool call of the main session was open (from its call to its result), or, between turns, a command it
//             started in the background still ran;
//   waiting   a sub-agent call of the main session was open, or, between turns, a sub-agent it started in the
//             background still ran;
//   idle      after the exit record's last write, to the pass's end;
//   other     between turns with nothing of the session's running (a turn's end with no background work), and the time
//             a woken session's reply took when no background end records when it woke.
// The sub-agents' own model time is apart (it runs beside the main session's): each sub-agent's, by the same rule within
// its own events, summed, with the part of it that ran at the same time as other model time (the main session's or
// another sub-agent's) as `overlapMs`. The three slowest commands are the main session's, foreground or background.
// Background work between turns is read from Claude Code's task events alone (a task started in the background, or moved
// there at its timeout); Copilot's stream records none, so its time between turns is other.

/** The harnesses whose stream gives each event its time: the parts are read from these; any other's are not recorded. */
export const TIMED_HARNESSES = Object.freeze(["claude", "copilot"]);
/** The longest command text the record keeps (its first characters). */
export const COMMAND_CHARS = 80;
/** How many of the slowest commands the record keeps. */
export const SLOWEST = 3;
/** The record's parts, in ms: each null when the stream has no times. */
export const TIME_PARTS = Object.freeze(["modelMs", "subagentModelMs", "overlapMs", "toolMs", "subagentWaitMs", "idleMs", "otherMs"]);

const at = (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);

/** The stream's lines as events, each in file order; a line that is no JSON object is skipped. */
function eventsOf(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const e = JSON.parse(t);
      if (e && typeof e === "object") out.push(e);
    } catch {
      // A line cut by a kill: skipped.
    }
  }
  return out;
}

/**
 * The passes in a stream: each `{start, end, events}` from a `pendulum.run` line to its `pendulum.run.end`; a pass with
 * no end line (a stage killed during it) ends at its last timed event.
 */
function passesOf(events) {
  const passes = [];
  let open = null;
  for (const e of events) {
    if (e.type === "pendulum.run") {
      const start = at(e.started);
      open = start === null ? null : { start, end: null, events: [] };
      if (open) passes.push(open);
    } else if (e.type === "pendulum.run.end") {
      if (open) open.end = at(e.ended);
      open = null;
    } else if (open) open.events.push(e);
  }
  for (const p of passes) {
    if (p.end === null) {
      // A loop, not a spread: a long pass has more events than a call takes arguments.
      p.end = p.start;
      for (const e of p.events) p.end = Math.max(p.end, at(e.timestamp) ?? p.start);
    }
    if (p.end < p.start) p.end = p.start;
  }
  return passes;
}

/**
 * A pass's events as one shape for both timed harnesses: `items` in file order, each `{t, agent, kind, id, command}`
 * (`t` the event's time or null; `agent` null for the main session, else the sub-agent's key: the call that started it;
 * `kind` `tick` (any timed event), `call` (a tool call), `result` (its result), `end` (the session's turn ended),
 * `notified` (a background task said it ended)); `agentCalls`, the calls that started a sub-agent; `background`, the main
 * session's background tasks by their call, `{agent, end, ms}` (`end` its recorded end, `ms` its recorded duration).
 */
function claudeItems(events) {
  const items = [];
  const agentCalls = new Set();
  const background = new Map();
  const byTask = new Map();
  for (const e of events) {
    const t = at(e.timestamp);
    const agent = typeof e.parent_tool_use_id === "string" && e.parent_tool_use_id ? e.parent_tool_use_id : null;
    const content = Array.isArray(e.message?.content) ? e.message.content : [];
    if ((e.type === "assistant" || e.type === "user") && t !== null) {
      // A sub-agent's own events name the call that started it (a command's progress events name their call too: no sub-agent).
      if (agent) agentCalls.add(agent);
      items.push({ t, agent, kind: "tick" });
      for (const c of content) {
        if (e.type === "assistant" && c?.type === "tool_use" && c.id) items.push({ t, agent, kind: "call", id: c.id, command: typeof c.input?.command === "string" ? c.input.command : null });
        if (e.type === "user" && c?.type === "tool_result" && c.tool_use_id) items.push({ t, agent, kind: "result", id: c.tool_use_id });
      }
    } else if (e.type === "result" && !agent) items.push({ t: null, agent: null, kind: "end" });
    else if (e.type === "system" && e.subtype === "task_started" && typeof e.tool_use_id === "string") {
      if (e.task_type === "local_agent") agentCalls.add(e.tool_use_id);
      const task = { call: e.tool_use_id, agent: e.task_type === "local_agent", own: e.owned_by_subagent !== true };
      if (typeof e.task_id === "string") byTask.set(e.task_id, task);
      // A sub-agent's own background command is the sub-agent's time, not the main session's.
      if (e.is_backgrounded === true && task.own) background.set(task.call, { agent: task.agent, end: null, ms: null });
    } else if (e.type === "system" && e.subtype === "task_updated" && e.patch && typeof e.patch === "object") {
      const task = byTask.get(e.task_id);
      // A foreground command Claude Code moves to the background (at its timeout, or on request): its call's result comes
      // back then, and the command runs on from its call to its task's end.
      if (task?.own && e.patch.is_backgrounded === true && !background.has(task.call)) background.set(task.call, { agent: task.agent, end: null, ms: null });
      const b = background.get(task?.call);
      if (b && Number.isFinite(e.patch.end_time)) b.end = Math.round(e.patch.end_time);
    } else if (e.type === "system" && e.subtype === "task_notification" && typeof e.tool_use_id === "string") {
      const b = background.get(e.tool_use_id);
      if (b && Number.isFinite(e.usage?.duration_ms)) b.ms = Math.round(e.usage.duration_ms);
      if (b) items.push({ t: null, agent: null, kind: "notified", id: e.tool_use_id });
    }
  }
  return { items, agentCalls, background };
}

/** The same for Copilot's session events (its `agentId` and `parentToolCallId` name a sub-agent's). */
function copilotItems(events) {
  const items = [];
  const agentCalls = new Set();
  for (const e of events) {
    const t = at(e.timestamp);
    const d = e.data && typeof e.data === "object" ? e.data : {};
    const agent = typeof d.parentToolCallId === "string" && d.parentToolCallId ? d.parentToolCallId : typeof e.agentId === "string" && e.agentId ? `agent:${e.agentId}` : null;
    if (e.type === "subagent.started" && typeof d.toolCallId === "string") agentCalls.add(d.toolCallId);
    if (t === null) continue;
    items.push({ t, agent, kind: "tick" });
    if (e.type === "tool.execution_start" && typeof d.toolCallId === "string") items.push({ t, agent, kind: "call", id: d.toolCallId, command: typeof d.arguments?.command === "string" ? d.arguments.command : null });
    else if (e.type === "tool.execution_complete" && typeof d.toolCallId === "string") items.push({ t, agent, kind: "result", id: d.toolCallId });
    else if ((e.type === "assistant.idle" || e.type === "session.idle") && !agent) items.push({ t, agent: null, kind: "end" });
  }
  return { items, agentCalls, background: new Map() };
}

const ITEMS = { claude: claudeItems, copilot: copilotItems };

const total = (list) => list.reduce((s, [a, b]) => s + (b - a), 0);
/** The intervals merged: sorted, none overlapping. */
function union(list) {
  const out = [];
  for (const [a, b] of [...list].filter(([x, y]) => y > x).sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
/** `list` within [a, b]. */
const within = (list, a, b) => list.map(([x, y]) => [Math.max(x, a), Math.min(y, b)]).filter(([x, y]) => y > x);
/** [a, b] less the merged intervals `cut`. */
function less(a, b, cut) {
  const out = [];
  let from = a;
  for (const [x, y] of union(within(cut, a, b))) {
    if (x > from) out.push([from, x]);
    from = Math.max(from, y);
  }
  if (b > from) out.push([from, b]);
  return out;
}

/** A command as the record keeps it: one line, the checkout's `cd` in front of it dropped, the home folder as `~`, its first COMMAND_CHARS characters. */
export function commandText(command, { checkout = null, home = null } = {}) {
  let s = String(command || "").replace(/\s+/g, " ").trim();
  if (checkout) {
    const dir = String(checkout).replace(/\/+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lead = new RegExp(`^cd ["']?${dir}/?["']? ?(?:&&|;) ?`).exec(s);
    if (lead) s = s.slice(lead[0].length);
    s = s.split(checkout).join(".").trim();
  }
  if (home && home.length > 1) s = s.split(home).join("~");
  return s.slice(0, COMMAND_CHARS);
}

/**
 * One pass's parts (the module comment), in ms: `{model, tool, wait, idle, other}` (the main session's, adding up to the
 * pass's wall time), `subModel` (each sub-agent's model intervals, merged), `mainModel` (the main session's model
 * intervals) and `commands` (`{command, ms}` of each of the main session's calls that ran one).
 */
function passParts(pass, { items, agentCalls, background }, exitAt) {
  const { start, end } = pass;
  const clip = (t) => Math.min(Math.max(t, start), end);
  // When each call was made and each background task ended (its recorded end, else its call plus its recorded duration,
  // else the first timed event after it said it ended, else the pass's end).
  const callAt = new Map();
  for (const x of items) if (x.kind === "call" && !callAt.has(x.id)) callAt.set(x.id, x.t);
  const bgEnd = new Map();
  for (let i = 0; i < items.length; i++) {
    const x = items[i];
    if (x.kind !== "notified" || bgEnd.has(x.id)) continue;
    const b = background.get(x.id);
    const next = items.slice(i + 1).find((y) => y.t !== null)?.t ?? end;
    bgEnd.set(x.id, b.end ?? (b.ms !== null && callAt.has(x.id) ? callAt.get(x.id) + b.ms : next));
  }
  const bg = [...background.entries()].filter(([id]) => callAt.has(id)).map(([id, b]) => ({ id, agent: b.agent, from: clip(callAt.get(id)), to: clip(bgEnd.get(id) ?? b.end ?? end) }));
  const bgAgents = bg.filter((b) => b.agent).map((b) => [b.from, b.to]);
  const bgCommands = bg.filter((b) => !b.agent).map((b) => [b.from, b.to]);

  const parts = { model: [], tool: [], wait: [], other: [] };
  // Between turns, [a, b]: a background sub-agent running is waiting, else a background command is tool time; the rest
  // after the last background end in it is the woken session's model time (`woken`), and before it other.
  const between = (a, b, woken) => {
    const agents = union(within(bgAgents, a, b));
    const commands = union(within(bgCommands, a, b)).flatMap(([x, y]) => less(x, y, agents));
    parts.wait.push(...agents);
    parts.tool.push(...commands);
    const ends = [...agents, ...commands].map(([, y]) => y).filter((y) => y < b);
    const wake = woken && ends.length ? Math.max(...ends) : b;
    for (const [x, y] of less(a, b, [...agents, ...commands])) {
      if (y <= wake) parts.other.push([x, y]);
      else if (x >= wake) parts.model.push([x, y]);
      else parts.other.push([x, wake]), parts.model.push([wake, y]);
    }
  };
  const commands = [];
  let prev = start;
  let ended = false;
  const open = new Map();
  const gap = (to, woken) => {
    const b = clip(to);
    if (b <= prev) return;
    if (ended) between(prev, b, woken);
    else if ([...open.values()].some((o) => o.agent)) parts.wait.push([prev, b]);
    else if (open.size) parts.tool.push([prev, b]);
    else parts.model.push([prev, b]);
    prev = b;
  };
  for (const x of items) {
    if (x.agent !== null) continue;
    if (x.t !== null) gap(x.t, true);
    if (x.kind === "tick") ended = false;
    else if (x.kind === "call") {
      // A background task's call ends at its launch; its command runs until the task ends.
      open.set(x.id, { agent: agentCalls.has(x.id) });
      if (x.command !== null && background.has(x.id)) commands.push({ command: x.command, ms: Math.max(0, clip(bgEnd.get(x.id) ?? end) - clip(x.t)) });
      else if (x.command !== null) open.get(x.id).command = { command: x.command, from: clip(x.t) };
    } else if (x.kind === "result") {
      const o = open.get(x.id);
      if (o?.command) commands.push({ command: o.command.command, ms: Math.max(0, clip(x.t) - o.command.from) });
      open.delete(x.id);
    } else if (x.kind === "end") {
      ended = true;
      open.clear();
    }
  }
  gap(end, false);

  // After the exit record's last write, to the pass's end: idle, whatever the session did.
  const idle = exitAt !== null && exitAt >= start && exitAt < end ? [[exitAt, end]] : [];
  const cut = (list) => (idle.length ? within(list, start, exitAt) : list);

  // Each sub-agent's model time: from its call (else its first event) to each of its events with no tool call of its own open.
  const subModel = [];
  const subs = new Map();
  for (const x of items) if (x.agent !== null) subs.set(x.agent, [...(subs.get(x.agent) ?? []), x]);
  for (const [key, list] of subs) {
    let from = callAt.has(key) ? clip(callAt.get(key)) : null;
    const mine = new Set();
    for (const x of list) {
      if (x.t === null) continue;
      const t = clip(x.t);
      if (from === null) from = t;
      if (t > from && !mine.size) subModel.push([from, t]);
      from = Math.max(from, t);
      if (x.kind === "call") mine.add(x.id);
      else if (x.kind === "result") mine.delete(x.id);
    }
  }
  return { model: cut(parts.model), tool: cut(parts.tool), wait: cut(parts.wait), other: cut(parts.other), idle, subModel, commands };
}

/**
 * The stage's time record (#686) from its stream's text, or null when no harness pass ran (no `pendulum.run` line):
 * `{passMs, modelMs, subagentModelMs, overlapMs, toolMs, slowest, subagentWaitMs, idleMs, otherMs}`. `passMs` is the
 * harness passes' wall time; `modelMs`, `toolMs`, `subagentWaitMs`, `idleMs` and `otherMs` add up to it; `slowest` is
 * the main session's slowest commands, slowest first, `{command, ms}` (commandText). With a harness not in
 * TIMED_HARNESSES every part and `slowest` are null: not recorded. `exitAt`: when the exit record was last written (ms),
 * or null for none. `checkout` and `home`: what commandText takes out of a command.
 */
export function stageTime(text, { harness, exitAt = null, checkout = null, home = null } = {}) {
  const passes = passesOf(eventsOf(text));
  if (!passes.length) return null;
  const passMs = passes.reduce((s, p) => s + (p.end - p.start), 0);
  const read = ITEMS[harness];
  if (!read) return { passMs, ...Object.fromEntries(TIME_PARTS.map((k) => [k, null])), slowest: null };
  const sums = { model: 0, tool: 0, wait: 0, idle: 0, other: 0, sub: 0, overlap: 0 };
  const commands = [];
  for (const p of passes) {
    const r = passParts(p, read(p.events), Number.isFinite(exitAt) ? exitAt : null);
    for (const k of ["model", "tool", "wait", "idle", "other"]) sums[k] += total(r[k]);
    const sub = r.subModel.reduce((s, [a, b]) => s + (b - a), 0);
    sums.sub += sub;
    sums.overlap += total(r.model) + sub - total(union([...r.model, ...r.subModel]));
    commands.push(...r.commands);
  }
  const slowest = commands
    .map((c, i) => ({ ...c, i }))
    .sort((a, b) => b.ms - a.ms || a.i - b.i)
    .slice(0, SLOWEST)
    .map((c) => ({ command: commandText(c.command, { checkout, home }), ms: c.ms }));
  return { passMs, modelMs: sums.model, subagentModelMs: sums.sub, overlapMs: sums.overlap, toolMs: sums.tool, slowest, subagentWaitMs: sums.wait, idleMs: sums.idle, otherMs: sums.other };
}

const count = (v) => Number.isSafeInteger(v) && v >= 0;
/**
 * A time record read back (from a usage record, a spend line or a finish card's summary): the record as stageTime
 * writes it, or null for none or a broken one. Its parts are all counts or all null (not recorded).
 */
export function timeRead(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || !count(v.passMs)) return null;
  const timed = TIME_PARTS.every((k) => count(v[k]));
  const untimed = TIME_PARTS.every((k) => v[k] === null) && v.slowest === null;
  if (!timed && !untimed) return null;
  if (untimed) return { passMs: v.passMs, ...Object.fromEntries(TIME_PARTS.map((k) => [k, null])), slowest: null };
  if (!Array.isArray(v.slowest) || v.slowest.length > SLOWEST || !v.slowest.every((c) => typeof c?.command === "string" && c.command.length <= COMMAND_CHARS && count(c.ms))) return null;
  return { passMs: v.passMs, ...Object.fromEntries(TIME_PARTS.map((k) => [k, v[k]])), slowest: v.slowest.map((c) => ({ command: c.command, ms: c.ms })) };
}
