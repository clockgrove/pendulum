// #272: an orchestrator waits on the queue (`pendulum wait`) and is told, within a poll, when an Objective Blocks, asks a
// Question, goes In review, merges or closes, or the queue drains. The real waitSteps run with GitHub's answers as
// plain values: the repository's issue events newest first, 30 a page; its open Objectives; a branch's newest PR.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { WAIT_KINDS, cursorText, jsonLine, objectiveRead, parseCursor, waitSteps } from "../scripts/lib/wait.mjs";
import { heldOf, holdBody, holdFix, holdReason, holdRecord } from "../scripts/lib/cap-hold.mjs";
import { exitsBody, leaseBody } from "../scripts/lib/reconcile.mjs";
import { ledgerLine } from "../scripts/lib/ledger.mjs";
import { setPendulumApp, setSelf, spendMarker, spendText } from "../scripts/lib/logic.mjs";
import { noAnswer, stepsOf } from "./fixtures/steps.mjs";
import { openIssuesOf } from "../scripts/lib/github.mjs";

const OBJ = "pendulum:objective";
const T0 = Date.parse("2026-11-14T14:00:00Z");
/** A printed cursor's event id and queue state. */
const idOf = (c) => parseCursor(c).id;

/** One repository's issues, PRs and issue events; `answer(step)` is GitHub's answer to a waitSteps read. */
function repoState() {
  // `stalls`: each Objective's stall (attention.mjs attentionOf) as its facts would give it, by issue number.
  // `holds`: each Objective's newest spend-cap hold note (cap-hold.mjs heldOf) as its facts would give it.
  const s = { issues: new Map(), events: [], prs: {}, stalls: new Map(), holds: new Map(), nextId: 36_000_000_000, at: T0 };
  const issue = (number, labels = [OBJ], extra = {}) => s.issues.set(number, { number, title: `Objective ${number}`, html_url: `https://github.com/acme/widgets/issues/${number}`, state: "open", labels: labels.map((name) => ({ name })), ...extra });
  const event = (number, event, label = null, id = null) => {
    const i = s.issues.get(number);
    if (event === "labeled") i.labels = [...i.labels.filter((l) => l.name !== label), { name: label }];
    if (event === "unlabeled") i.labels = i.labels.filter((l) => l.name !== label);
    if (event === "closed") i.state = "closed";
    if (event === "reopened") i.state = "open";
    s.at += 1000;
    s.events.push({ id: id ?? (s.nextId += 7), event, created_at: new Date(s.at).toISOString(), ...(label ? { label: { name: label } } : {}), issue: i });
  };
  /** Pendulum's setStateLabel: every other state label off, then this one on. */
  const state = (number, to) => {
    for (const l of ["pendulum:running", "pendulum:blocked", "pendulum:question", "pendulum:in-review"]) if (l !== to && s.issues.get(number).labels.some((x) => x.name === l)) event(number, "unlabeled", l);
    if (to) event(number, "labeled", to);
  };
  const answer = (step) => {
    if (step.read === "events") return [...s.events].sort((a, b) => b.id - a.id).slice((step.page - 1) * 30, step.page * 30).map((e) => ({ ...e, issue: { ...e.issue, labels: [...e.issue.labels] } }));
    // The Objective's reading as its facts give it: here the fixture's labels stand for the facts.
    if (step.read === "state") {
      const state = { "pendulum:running": "Running", "pendulum:blocked": "Blocked", "pendulum:question": "Question", "pendulum:in-review": "In review" }[s.issues.get(step.issue).labels.map((l) => l.name).find((l) => l !== OBJ)] ?? "Queued";
      return { state, attention: step.attention ? (s.stalls.get(step.issue) ?? null) : null, expires: null, pr: null, held: s.holds.get(step.issue) ?? null };
    }
    if (step.read === "open") return [...s.issues.values()].filter((i) => i.state === "open" && i.labels.some((l) => l.name === OBJ));
    if (step.read === "pulls") return (s.prs[`pendulum/${step.issue}`] || []).slice(0, 1);
    throw noAnswer(step);
  };
  return { s, issue, event, state, answer };
}

/** Run the real waitSteps on `gh`'s answers; each sleep runs the next step of `steps` (what happens on GitHub meanwhile). */
async function waiting(gh, steps, options = {}) {
  let t = T0;
  const lines = [];
  const slept = [];
  const run = waitSteps("acme/widgets", {
    emit: (l) => lines.push(l),
    now: () => t,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
      const step = steps.shift();
      if (step) step();
      else if (!options.timeoutMs) throw new Error("waited past the last step");
    },
    ...options,
  });
  const { value, error, asked } = await stepsOf(run, gh.answer);
  if (error) throw error;
  return { ...value, lines, slept, asked: asked.map((x) => (x.read === "events" ? `events ${x.page}` : x.read === "pulls" ? `pulls ${x.issue}` : x.read === "state" ? `state ${x.issue}` : x.read)) };
}

test("a Block is told on the poll after it, once, with the newest event as the cursor", async () => {
  const gh = repoState();
  gh.issue(5, [OBJ, "pendulum:running"]);
  gh.issue(6, [OBJ]);
  gh.event(5, "labeled", "pendulum:running");
  const r = await waiting(gh, [() => {}, () => gh.state(5, "pendulum:blocked")], { kinds: WAIT_KINDS.filter((k) => !["drained", "stalled", "held"].includes(k)) });
  assert.equal(r.code, 0);
  const last = gh.s.events.at(-1).id;
  assert.deepEqual(r.lines.map(({ cursor, ...l }) => l), [{ event: "blocked", issue: 5, title: "Objective 5", url: "https://github.com/acme/widgets/issues/5", at: gh.s.events.at(-1).created_at }]);
  assert.equal(idOf(r.lines[0].cursor), last);
  assert.deepEqual(r.slept, [30_000, 30_000], "a poll every 30 seconds by default");
  // The start reads the newest events (no open read: drained is not watched); a poll reads one page each.
  assert.deepEqual(r.asked, ["events 1", "events 1", "events 1", "events 1", "state 5"], "and the Blocked Objective's facts once");
});

test("--since goes on from a cursor with nothing missed or told twice, paging back past one page; a time works as a cursor too", async () => {
  const gh = repoState();
  gh.issue(5, [OBJ, "pendulum:running"]);
  gh.issue(6, [OBJ, "pendulum:running"]);
  gh.issue(9, ["bug"]);
  for (let i = 0; i < 30; i += 1) gh.event(9, i % 2 ? "unlabeled" : "labeled", "P1");
  gh.state(5, "pendulum:blocked");
  const cursor = gh.s.events.at(-1).id;
  const told = gh.s.events.at(-1).created_at;
  gh.state(6, "pendulum:question");
  for (let i = 0; i < 40; i += 1) gh.event(9, i % 2 ? "unlabeled" : "labeled", "P1");
  const r = await waiting(gh, [], { since: parseCursor(String(cursor)), kinds: ["blocked", "question"] });
  assert.deepEqual(r.lines.map((l) => [l.event, l.issue]), [["question", 6]], "the Block at the cursor is not told again; the Question two pages back is");
  assert.equal(idOf(r.lines[0].cursor), gh.s.events.at(-1).id);
  assert.deepEqual(r.asked, ["events 1", "events 2", "state 6"], "back to the page with the cursor, no further");
  assert.deepEqual(r.slept, [], "told on the first read");
  const byTime = await waiting(gh, [], { since: parseCursor(told), kinds: ["blocked", "question"] });
  assert.deepEqual(byTime.lines.map((l) => [l.event, l.issue]), [["question", 6]]);
  assert.deepEqual(byTime.asked, ["events 1", "events 2", "state 6"], "back to the page with the cursor's time, no further");
  const before = await waiting(gh, [], { since: parseCursor(new Date(T0).toISOString()), kinds: ["blocked", "question"] });
  assert.deepEqual(before.lines.map((l) => [l.event, l.issue]), [["blocked", 5], ["question", 6]]);
});

test("drained: told when the last Objective still to run Blocks or merges, not when the queue was drained already, and once", async () => {
  const gh = repoState();
  gh.issue(5, [OBJ, "pendulum:in-review"]);
  gh.issue(6, [OBJ, "pendulum:blocked"]);
  gh.issue(7, [OBJ, "pendulum:draft"]);
  gh.s.prs["pendulum/5"] = [{ number: 71, merged_at: "2026-11-14T14:00:30Z" }];
  const r = await waiting(gh, [() => (gh.state(5, null), gh.event(5, "closed"))]);
  assert.deepEqual(r.lines.map(({ event, issue, blocked, question }) => ({ event, issue, blocked, question })), [{ event: "merged", issue: 5, blocked: undefined, question: undefined }, { event: "drained", issue: null, blocked: [6], question: [] }], "a draft is not still to run");
  // Drained already at the start: a Blocked one closed is told, and the queue is not told drained again.
  const again = await waiting(gh, [() => gh.event(6, "closed")]);
  assert.deepEqual(again.lines.map((l) => l.event), ["closed"]);
  // A new Objective moves the queue; its Question drains it again, told once in a --follow.
  gh.issue(8, []);
  const follow = await waiting(gh, [() => gh.event(8, "labeled", OBJ), () => gh.state(8, "pendulum:running"), () => gh.state(8, "pendulum:question"), () => gh.event(8, "labeled", "P1")], { follow: true, timeoutMs: 125_000 });
  assert.deepEqual(follow.lines.map((l) => [l.event, l.issue]), [["question", 8], ["drained", null], ["timeout", null]]);
  assert.deepEqual(follow.lines[1].question, [8]);
});

test("an event GitHub lists late, below an id already read (#285 review), is told on the next read, and once", async () => {
  const gh = repoState();
  gh.issue(5, [OBJ, "pendulum:running"]);
  gh.issue(6, [OBJ, "pendulum:running"]);
  gh.event(5, "labeled", "pendulum:running");
  let late;
  const r = await waiting(gh, [() => gh.state(5, "pendulum:in-review"), () => {
    // Its id is below #5's In review, which the last read already returned.
    late = gh.s.events.at(-1).id - 3;
    gh.event(6, "unlabeled", "pendulum:running", late);
    gh.event(6, "labeled", "pendulum:blocked", late + 1);
  }, () => {}], { follow: true, timeoutMs: 95_000, kinds: ["blocked", "in-review"] });
  assert.deepEqual(r.lines.map((l) => [l.event, l.issue]), [["in-review", 5], ["blocked", 6], ["timeout", null]]);
});

/** A stall as attention.mjs attentionOf gives it, begun at `since`. */
const stallOf = (n, since) => ({ kind: "exit-missing", reason: "its review stage ended `waiting` with no exit record and no lease, so no route takes it on", since, until: null, evidence: {}, command: `pendulum resume ${n} --repo acme/widgets` });

test("stalled: told once per anchor and carried on the cursor; an Objective whose comments and labels did not change is not read again", async () => {
  const gh = repoState();
  gh.issue(5, [OBJ, "pendulum:in-review"], { comments: 4 });
  gh.issue(6, [OBJ, "pendulum:running"], { comments: 2 });
  gh.event(6, "labeled", "pendulum:running");
  // #5's review stage released its lease with no exit record: the lease comment's deletion moves its comment count.
  const r = await waiting(gh, [() => {}, () => (gh.s.stalls.set(5, stallOf(5, "2026-11-14T13:50:00.000Z")), (gh.s.issues.get(5).comments = 3)), () => {}], { kinds: ["stalled"], follow: true, timeoutMs: 95_000 });
  assert.deepEqual(r.lines.map((l) => [l.event, l.issue, l.kind ?? null]), [["stalled", 5, "exit-missing"], ["timeout", null, null]]);
  assert.equal(r.lines[0].command, "pendulum resume 5 --repo acme/widgets");
  assert.deepEqual(r.asked.filter((a) => a.startsWith("state")), ["state 5", "state 6", "state 5"], "each read at the first poll, then #5 alone, once its comments changed");
  assert.equal(r.asked.filter((a) => a === "open").length, r.asked.filter((a) => a === "events 1").length - 1, "the open listing once a poll (a conditional read), not at the start");
  const cursor = parseCursor(r.lines.at(-1).cursor);
  assert.deepEqual(cursor.stalled, ["5:exit-missing:1794664200"]);
  // A wait started again from the cursor does not tell it again; the same Objective stalled anew is told.
  const again = await waiting(gh, [], { since: cursor, kinds: ["stalled"], timeoutMs: 30_000 });
  assert.deepEqual(again.lines.map((l) => l.event), ["timeout"]);
  gh.s.stalls.set(5, stallOf(5, "2026-11-14T14:20:00.000Z"));
  const anew = await waiting(gh, [], { since: cursor, kinds: ["stalled"] });
  assert.deepEqual(anew.lines.map((l) => [l.event, l.issue, l.since]), [["stalled", 5, "2026-11-14T14:20:00.000Z"]]);
  assert.deepEqual(parseCursor(anew.lines[0].cursor).stalled, ["5:exit-missing:1794666000"], "the stall gone by is no longer carried");
});

/** A hold note's reading (heldOf) as the dispatcher writes it: daily_usd reached, from `since`, written at `at`. */
const holdOf = (n, { since = T0 - 3_600_000, at = since, spent = 165.05 } = {}) => {
  const body = holdBody(n, holdRecord({ spent, unknown: 8, byBilling: { subscription: spent }, limit: 100, since, now: at }));
  return heldOf([{ id: 900 + n, body, user: { login: "pendulum-app[bot]" }, html_url: `https://github.com/acme/widgets/issues/${n}#issuecomment-${900 + n}` }], n, () => true);
};

test("held: a spend cap holding ready work is told once per hold, with the cap, spend, lift time and setting, and carried on the cursor", async () => {
  const gh = repoState();
  gh.issue(19, [OBJ], { comments: 3 });
  gh.issue(20, [OBJ], { comments: 1 });
  gh.event(20, "labeled", OBJ);
  // #19's blockers closed and the dispatcher noted the daily_usd hold on it: its comment count moves.
  const r = await waiting(gh, [() => {}, () => (gh.s.holds.set(19, holdOf(19)), (gh.s.issues.get(19).comments = 4)), () => {}], { follow: true, timeoutMs: 95_000 });
  assert.deepEqual(r.lines.map((l) => [l.event, l.issue]), [["held", null], ["timeout", null]]);
  const { cursor, at, ...line } = r.lines[0];
  assert.deepEqual(line, {
    event: "held",
    issue: null,
    cap: "daily_usd",
    since: "2026-11-14T13:00:00.000Z",
    until: "2026-11-15T00:00:00.000Z",
    spent: 165.05,
    unknown: 8,
    spend: line.spend,
    limit: 100,
    issues: [19],
    setting: "PENDULUM_DAILY_USD",
    reason: line.reason,
    fix: line.fix,
    url: "https://github.com/acme/widgets/issues/19#issuecomment-919",
  });
  assert.deepEqual([line.spend, line.reason, line.fix], [spendText({ usd: 165.05, unknown: 8, byBilling: { subscription: 165.05 } }), holdReason(line), holdFix("daily_usd", "2026-11-15T00:00:00.000Z")]);
  assert.deepEqual(parseCursor(cursor).held, ["daily_usd:1794661200"]);

  // From the cursor, the same hold is not told again, though another Objective joins it.
  gh.s.holds.set(20, holdOf(20, { at: T0 }));
  const again = await waiting(gh, [], { since: parseCursor(cursor), timeoutMs: 30_000 });
  assert.deepEqual(again.lines.map((l) => l.event), ["timeout"]);
  assert.deepEqual(parseCursor(again.lines[0].cursor).held, ["daily_usd:1794661200"], "still held: the anchor goes on");

  // Lifted (the cap raised, both started): the dispatcher deleted both notes; nothing told, and the anchor is no longer carried.
  gh.s.holds.delete(19);
  gh.s.holds.delete(20);
  const lifted = await waiting(gh, [], { since: parseCursor(cursor), timeoutMs: 30_000 });
  assert.deepEqual(lifted.lines.map((l) => l.event), ["timeout"]);
  assert.deepEqual(parseCursor(lifted.lines[0].cursor).held, []);

  // It recurs: a new hold, told again.
  gh.s.holds.set(20, holdOf(20, { since: T0 + 60_000 }));
  const anew = await waiting(gh, [], { since: parseCursor(lifted.lines[0].cursor) });
  assert.deepEqual(anew.lines.map((l) => [l.event, l.issues, l.since]), [["held", [20], "2026-11-14T14:01:00.000Z"]]);
});

test("held: a running wait sees the lift (the note deleted moves the count) and a new hold, even one posted as the old note is deleted", async () => {
  const gh = repoState();
  gh.issue(19, [OBJ], { comments: 4, updated_at: "2026-11-14T13:00:00Z" });
  gh.s.holds.set(19, holdOf(19));
  const i = gh.s.issues.get(19);
  const r = await waiting(
    gh,
    [
      // The cap raised: the note deleted.
      () => (gh.s.holds.delete(19), (i.comments = 3), (i.updated_at = "2026-11-14T14:00:30Z")),
      // It recurs: a new note.
      () => (gh.s.holds.set(19, holdOf(19, { since: T0 + 60_000 })), (i.comments = 4), (i.updated_at = "2026-11-14T14:01:00Z")),
      // A new note posted as the old one is deleted, in one tick: the count is as it was; the issue's time moved.
      () => (gh.s.holds.set(19, holdOf(19, { since: T0 + 90_000 })), (i.updated_at = "2026-11-14T14:01:30Z")),
    ],
    { kinds: ["held"], follow: true, timeoutMs: 125_000 },
  );
  assert.deepEqual(r.lines.map((l) => [l.event, l.since ?? null]), [
    ["held", "2026-11-14T13:00:00.000Z"],
    ["held", "2026-11-14T14:01:00.000Z"],
    ["held", "2026-11-14T14:01:30.000Z"],
    ["timeout", null],
  ]);
  assert.deepEqual(parseCursor(r.lines.at(-1).cursor).held, ["daily_usd:1794664890"]);
});

test("held: a wait from a time cursor no event follows tells a hold once, and the cursor it prints is an id cursor that carries it", async () => {
  const gh = repoState();
  gh.issue(19, [OBJ], { comments: 4 });
  gh.event(19, "labeled", OBJ);
  gh.s.holds.set(19, holdOf(19));
  const r = await waiting(gh, [], { since: parseCursor("2026-11-14T14:30:00Z"), kinds: ["held"] });
  assert.deepEqual(r.lines.map((l) => [l.event, l.issues]), [["held", [19]]]);
  const c = parseCursor(r.lines[0].cursor);
  assert.deepEqual([c.id, c.held], [gh.s.events.at(-1).id, ["daily_usd:1794661200"]]);
  const again = await waiting(gh, [], { since: c, kinds: ["held"], timeoutMs: 30_000 });
  assert.deepEqual(again.lines.map((l) => l.event), ["timeout"], "the anchor came with the cursor: told once");
});

test("held: a hold whose UTC day is over is not told; a narrowed wait tells only the Objectives it watches; --on leaves it out", async () => {
  const gh = repoState();
  gh.issue(19, [OBJ], { comments: 3 });
  gh.issue(21, [OBJ], { comments: 3 });
  gh.s.holds.set(19, holdOf(19, { since: T0 - 86_400_000 }));
  const over = await waiting(gh, [], { timeoutMs: 30_000 });
  assert.deepEqual(over.lines.map((l) => l.event), ["timeout"], "yesterday's note, not deleted yet, holds nothing today");
  gh.s.holds.set(19, holdOf(19));
  gh.s.holds.set(21, holdOf(21));
  const narrowed = await waiting(gh, [], { issues: [21] });
  assert.deepEqual(narrowed.lines.map((l) => [l.event, l.issues]), [["held", [21]]]);
  const off = await waiting(gh, [], { kinds: ["blocked", "stalled", "drained"], timeoutMs: 30_000 });
  assert.deepEqual(off.lines.map((l) => l.event), ["timeout"]);
});

test("held: the cursor round-trips its hold anchors and refuses a malformed list", () => {
  const c = parseCursor(cursorText({ id: 500 }, false, [490], ["5:exit-missing:1"], ["daily_usd:1794661200"]));
  assert.deepEqual(c, { id: 500, drained: false, seen: [500, 490], stalled: ["5:exit-missing:1"], held: ["daily_usd:1794661200"] });
  assert.equal(parseCursor(cursorText({ id: 500 })).held.length, 0, "none told: left out, read back as none");
  const bad = Buffer.from(JSON.stringify({ id: 500, drained: null, seen: [], held: [7] })).toString("base64url");
  assert.equal(parseCursor(bad), null);
});

test("held: objectiveRead returns the Objective's newest hold note, from Pendulum or a writer, not from a stranger", async () => {
  const N = 19;
  const rec = holdRecord({ spent: 120, limit: 100, since: T0, now: T0 });
  const note = (login, type = "User") => ({ id: 7, body: holdBody(N, rec), user: { login, type }, created_at: new Date(T0).toISOString(), html_url: "u" });
  const data = { number: N, state: "open", labels: [{ name: "pendulum:objective" }] };
  const repo = { owner: "acme", name: "widgets", full: "acme/widgets" };
  const read = (comments) => objectiveRead(repo, { read: "state", issue: N, data }, { opts: {}, objectiveLabel: "pendulum:objective", maxParts: 6, given: { comments, pr: null, events: [], writersKnown: true } });
  setSelf("kirk");
  try {
    const own = await read([note("kirk")]);
    assert.equal(own.state, "Queued");
    assert.deepEqual({ cap: own.held.cap, spent: own.held.spent, limit: own.held.limit, until: own.held.until, id: own.held.id }, { cap: "daily_usd", spent: 120, limit: 100, until: "2026-11-15T00:00:00.000Z", id: 7 });
    assert.equal((await read([note("mallory")])).held, null, "a stranger's pasted marker holds nothing");
  } finally {
    setSelf(null);
  }
});

test("drained: a stalled Objective counts as left for a person, and the drained line lists it", async () => {
  const gh = repoState();
  gh.issue(5, [OBJ, "pendulum:running"], { comments: 1 });
  gh.issue(6, [OBJ, "pendulum:blocked"]);
  const r = await waiting(gh, [() => (gh.s.stalls.set(5, stallOf(5, "2026-11-14T13:50:00.000Z")), (gh.s.issues.get(5).comments = 0))]);
  assert.deepEqual(r.lines.map(({ event, issue, blocked, question, stalled }) => ({ event, issue, blocked, question, stalled })), [
    { event: "stalled", issue: 5, blocked: undefined, question: undefined, stalled: undefined },
    { event: "drained", issue: null, blocked: [6], question: [], stalled: [5] },
  ]);
});

test("a stall read through Pendulum's App: wait sets the App (appId) before it reads, so the App's records are Pendulum's", async () => {
  // Local mode writes as a person; the Action's stages write through Pendulum's App. Every record here is the App's.
  const N = 42;
  const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const app = { user: { login: "pendulum-app[bot]", type: "Bot" }, performed_via_github_app: { id: 9, slug: "pendulum-app" } };
  let id = 500;
  const comment = (body, at) => ({ id: (id += 1), body, ...app, created_at: at, updated_at: at, html_url: `https://github.com/acme/widgets/issues/${N}#issuecomment-${id}` });
  const ledger = { items: [{ id: "1", text: "item 1", acceptance: ["1"] }], revisions: [], proofs: [{ entry: "1", by: "diff" }] };
  const comments = [
    comment(`<!-- pendulum:${N}:plan -->\n## Plan\n\n${ledgerLine(ledger)}\n### Plan ledger`, ago(90)),
    comment(exitsBody(N, [{ kind: "delivered", stage: "work", at: ago(60), pr: 77 }], { env: {} }), ago(60)),
    // The review's card ended `waiting`; its record never landed and its lease is gone.
    comment(`<!-- pendulum:${N}:progress:review:${ago(40)} -->\nPendulum: review\n${spendMarker(1.5, { exit: "waiting" })}`, ago(40)),
  ];
  const data = { number: N, state: "open", labels: [{ name: "pendulum:objective" }, { name: "pendulum:in-review" }] };
  const pr = { number: 77, state: "open", draft: false, head: { sha: "a".repeat(40) }, mergeable_state: "clean", labels: [] };
  const repo = { owner: "acme", name: "widgets", full: "acme/widgets" };
  const step = { read: "state", issue: N, data, attention: true };
  const read = (appId) => objectiveRead(repo, step, { opts: {}, objectiveLabel: "pendulum:objective", maxParts: 6, appId, given: { comments, pr, events: [], writersKnown: true }, timeline: async () => assert.fail("no timeline read") });
  setSelf("kirk");
  try {
    setPendulumApp(null);
    assert.equal((await read(null)).attention, null, "without the App, its records are a stranger's: nothing read");
    const r = await read(9);
    assert.equal(r.attention?.kind, "exit-missing");
    assert.equal(r.attention.command, `pendulum resume ${N} --repo acme/widgets`);
  } finally {
    setPendulumApp(null);
    setSelf(null);
  }
});

test("a Block label's cue read while its stage still holds its lease: the Block record decides, not the lease's In review", async () => {
  // demo-beach#2: the review stage wrote its blocked exit record, then the pendulum:blocked label and its notice, and
  // released its lease only after; a wait's cue read in between read the lease's In review, and the Block went untold.
  const N = 2;
  const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const me = { user: { login: "kirk", type: "User" } };
  let id = 700;
  const comment = (body, at, edited = at) => ({ id: (id += 1), body, ...me, created_at: at, updated_at: edited });
  const lease = comment(leaseBody(N, { holder: "box:1:loop:stage:2", route: "local", action: "review", since: ago(70), renewed: ago(1) }), ago(70));
  const delivered = { kind: "delivered", stage: "work", at: ago(90), pr: 13 };
  // One exits comment, edited as each record is added.
  const exits = (records) => comment(exitsBody(N, records, { env: {} }), ago(90), records.at(-1).at);
  const data = { number: N, state: "open", labels: [{ name: OBJ }, { name: "pendulum:blocked" }, { name: "pendulum:local" }] };
  const pr = { number: 13, state: "open", draft: false, head: { sha: "a".repeat(40) }, mergeable_state: "clean", labels: [] };
  const repo = { owner: "acme", name: "widgets", full: "acme/widgets" };
  const read = (comments) => objectiveRead(repo, { read: "state", issue: N, data }, { opts: {}, objectiveLabel: OBJ, maxParts: 6, given: { comments, pr, events: [], writersKnown: true } });
  setSelf("kirk");
  try {
    const blocked = await read([exits([delivered, { kind: "blocked", stage: "review", at: ago(1), pr: 13, reason: "x", cause: "pendulum", next: "resume" }]), lease]);
    assert.equal(blocked.state, "Blocked");
    assert.ok(blocked.expires !== null, "the lease is still live: the wait reads it again when it falls due");
    // The review stage still running (no exit record since its lease began): the lease's stage is the state.
    assert.equal((await read([exits([delivered]), lease])).state, "In review");
    // A work stage that paused for its account and goes on under the same lease: its `paused` record ends no stage.
    const work = comment(leaseBody(N, { holder: "box:1:loop:stage:2", route: "local", action: "work", since: ago(70), renewed: ago(1) }), ago(70));
    assert.equal((await read([exits([delivered, { kind: "paused", stage: "work", at: ago(5), pr: 13, event: "account" }]), work])).state, "Running");
    // #1497: a conflict pass runs the worker under the serve's review lease; its Block is the state, not In review.
    const conflict = { kind: "blocked", stage: "work", at: ago(1), pr: 13, reason: "x", cause: "work", next: "resume", rebase: true };
    assert.equal((await read([exits([delivered, conflict]), lease])).state, "Blocked");
  } finally {
    setSelf(null);
  }
});

test("jsonLine escapes U+2028, U+2029 and U+0085, and parses back to the same value", () => {
  const o = { title: "a\u2028b\u2029c\u0085d" };
  const line = jsonLine(o);
  assert.doesNotMatch(line, /[\u2028\u2029\u0085\n\r]/);
  assert.deepEqual(JSON.parse(line), o);
});

test("#989: an issue GitHub's open list still returns after it closed is not open; its own state decides", () => {
  const listed = [{ number: 43, state: "closed" }, { number: 44, state: "open" }, { number: 45, state: "open", pull_request: {} }];
  assert.deepEqual(openIssuesOf(listed).map((i) => i.number), [44]);
});

test("#1312: a wait re-reads the repository's settings after each sleep, and a change has each watched Objective read again under them", async () => {
  const gh = repoState();
  gh.issue(5, [OBJ, "pendulum:running"]);
  // The settings' key after each sleep: unchanged twice, then max_parts changed, then unchanged.
  const keys = ["start", "start", "max_parts 2", "max_parts 2"];
  let t = T0;
  const asked = [];
  const run = waitSteps("acme/widgets", { refresh: "start", follow: true, timeoutMs: 125_000, emit: () => {}, now: () => t, sleep: async (ms) => (t += ms) });
  const { error } = await stepsOf(run, (step) => {
    asked.push(step.read === "state" ? `state ${step.issue}` : step.read);
    return step.read === "settings" ? (keys.length > 1 ? keys.shift() : keys[0]) : gh.answer(step);
  });
  assert.equal(error, undefined);
  // #5 read at the start, kept while the settings stand, read again on the poll after they change, then kept.
  const seen = asked.filter((x) => x === "settings" || x === "state 5");
  assert.deepEqual(seen.slice(0, 6), ["state 5", "settings", "settings", "settings", "state 5", "settings"]);
  assert.equal(seen.filter((x) => x === "state 5").length, 2, "never again while they stand");
});
