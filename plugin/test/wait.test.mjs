// #272: an orchestrator waits on the queue (`pendulum wait`) and is told, within a poll, when an Objective Blocks, asks a
// Question, goes In review, merges or closes, or the queue drains. The real waitSteps run with GitHub's answers as
// plain values: the repository's issue events newest first, 30 a page; its open Objectives; a branch's newest PR.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { WAIT_KINDS, jsonLine, parseCursor, waitSteps } from "../scripts/lib/wait.mjs";
import { noAnswer, stepsOf } from "./fixtures/steps.mjs";
import { openIssuesOf } from "../scripts/lib/github.mjs";

const OBJ = "pendulum:objective";
const T0 = Date.parse("2026-11-14T14:00:00Z");
/** A printed cursor's event id and queue state. */
const idOf = (c) => parseCursor(c).id;

/** One repository's issues, PRs and issue events; `answer(step)` is GitHub's answer to a waitSteps read. */
function repoState() {
  const s = { issues: new Map(), events: [], prs: {}, nextId: 36_000_000_000, at: T0 };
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
    // The Objective's state as its facts give it: here the fixture's labels stand for the facts.
    if (step.read === "state") return { "pendulum:running": "Running", "pendulum:blocked": "Blocked", "pendulum:question": "Question", "pendulum:in-review": "In review" }[s.issues.get(step.issue).labels.map((l) => l.name).find((l) => l !== OBJ)] ?? "Queued";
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
  const r = await waiting(gh, [() => {}, () => gh.state(5, "pendulum:blocked")], { kinds: WAIT_KINDS.filter((k) => k !== "drained") });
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
