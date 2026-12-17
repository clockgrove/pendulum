// A spend cap holding ready work, noted on each held Objective's issue by the dispatcher (cap-hold.mjs) so `pendulum wait`
// tells it from GitHub: one note per hold, there only while it holds, never posted twice. The real holdSteps run with
// GitHub's answers as plain values: each issue's comments, as a fresh read would give them.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldOf, holdBody, holdFix, holdLive, holdReason, holdRecord, holdSteps, holdsOf, notesOf } from "../scripts/lib/cap-hold.mjs";
import { noAnswer, refusal, stepsOf } from "./fixtures/steps.mjs";

const T0 = Date.parse("2026-12-15T23:25:00Z");
const MIDNIGHT = "2026-12-16T00:00:00.000Z";
const spend = { spent: 165.05, unknown: 8, byBilling: { subscription: 165.04, api: 0.01 } };
const mine = () => true;

/** One repository's issue comments (number -> comments) and the steps a tick asked of it. */
function repoState(numbers) {
  let id = 100;
  const issues = new Map(numbers.map((n) => [n, []]));
  const unreadable = new Set();
  const answer = (step) => {
    if (step.read === "comments") {
      if (unreadable.has(step.issue)) throw refusal(502);
      return issues.get(step.issue).map((c) => ({ ...c }));
    }
    if (step.write === "post") return issues.get(step.issue).push({ id: (id += 1), body: step.body, user: { login: "kirk" }, html_url: `u${id}` });
    if (step.write === "delete") return issues.set(step.issue, issues.get(step.issue).filter((c) => c.id !== step.id));
    throw noAnswer(step);
  };
  const post = (n, rec) => answer({ write: "post", issue: n, body: holdBody(n, rec) });
  return { issues, unreadable, answer, post };
}

/**
 * One tick: `read` the Objectives whose comments it read (as GitHub has them now, unless `stale` gives them as an
 * earlier listing did), `evaluated` and `held` as selectReady left them. Its steps, as `read #n`, `post #n`, `delete #n`.
 */
async function tick(gh, { read = [...gh.issues.keys()], stale = {}, evaluated = read, held, now }) {
  const given = read.map((n) => ({ n, comments: stale[n] ?? gh.issues.get(n).map((c) => ({ ...c })) }));
  const { value, error, asked } = await stepsOf(holdSteps({ read: given, evaluated, held, spend, limit: 100, now, own: mine }), gh.answer);
  if (error) throw error;
  return { noted: value, asked: asked.map((s) => `${s.read ? "read" : s.write} #${s.issue}`) };
}
const notes = (gh, n) => notesOf(gh.issues.get(n), n, mine);

test("a hold is noted once on each held Objective, never rewritten while it holds, and its note deleted once it no longer holds", async () => {
  const gh = repoState([19, 20]);
  assert.deepEqual((await tick(gh, { held: [19], now: T0 })).asked, ["read #19", "post #19"], "read afresh, then posted");
  const [h] = notes(gh, 19);
  assert.deepEqual({ cap: h.cap, spent: h.spent, unknown: h.unknown, limit: h.limit, since: h.since, until: h.until, setting: h.setting }, { cap: "daily_usd", spent: 165.05, unknown: 8, limit: 100, since: new Date(T0).toISOString(), until: MIDNIGHT, setting: "PENDULUM_DAILY_USD" });
  assert.deepEqual((await tick(gh, { held: [19], now: T0 + 60_000 })).asked, [], "the next tick of the same hold reads and writes nothing");
  // #20 becomes ready while the hold goes on: it joins the same hold (its start is the first note's).
  assert.deepEqual((await tick(gh, { held: [19, 20], now: T0 + 120_000 })).asked, ["read #20", "post #20"]);
  assert.equal(notes(gh, 20)[0].since, h.since);
  // The cap is raised: neither is held any more; both notes are deleted, once, and nothing stays behind.
  assert.deepEqual((await tick(gh, { held: [], now: T0 + 180_000 })).asked, ["delete #19", "delete #20"]);
  assert.deepEqual([gh.issues.get(19), gh.issues.get(20)], [[], []]);
  assert.deepEqual((await tick(gh, { held: [], now: T0 + 240_000 })).asked, []);
  // It recurs the same day: a new note, a new start.
  await tick(gh, { held: [19], now: T0 + 300_000 });
  assert.equal(notes(gh, 19)[0].since, new Date(T0 + 300_000).toISOString());
});

test("a note from a day that ended is replaced: the new hold's note posted, then the old one deleted", async () => {
  const gh = repoState([19]);
  await tick(gh, { held: [19], now: T0 });
  const next = T0 + 24 * 3_600_000;
  assert.equal(holdLive(notes(gh, 19)[0], next), false, "past its until it holds nothing");
  assert.deepEqual((await tick(gh, { held: [19], now: next })).asked, ["read #19", "post #19", "delete #19"]);
  assert.deepEqual(notes(gh, 19).map((h) => h.until), ["2026-12-17T00:00:00.000Z"]);
});

test("a tick that did not read a held Objective's comments reads them before it posts: a live note there is kept, and its start is the hold's", async () => {
  const gh = repoState([19, 20]);
  gh.post(19, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }));
  // A tick scoped to #20 (an event's), which neither read nor weighed #19: #19's note stands, and #20 joins its hold.
  const scoped = await tick(gh, { read: [20], held: [19, 20], evaluated: [20], now: T0 + 60_000 });
  assert.deepEqual(scoped.asked, ["read #19", "read #20", "post #20"], "#19's live note found by its read: no second note");
  assert.deepEqual(scoped.noted, [20]);
  assert.equal(notes(gh, 19).length, 1);
  assert.equal(notes(gh, 20)[0].since, new Date(T0).toISOString(), "#20 takes the live hold's start from #19's note");
});

test("a held Objective's comments handed over from an earlier listing (serve's pendingReviews) are read afresh: a note they missed is never posted twice", async () => {
  const gh = repoState([19]);
  gh.post(19, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }));
  const r = await tick(gh, { stale: { 19: [] }, held: [19], now: T0 + 60_000 });
  assert.deepEqual(r.asked, ["read #19"]);
  assert.equal(notes(gh, 19).length, 1);
});

test("a failed fresh read posts nothing; an Objective the tick did not weigh keeps its note; extra notes on one held Objective are deleted", async () => {
  const gh = repoState([19, 20]);
  gh.unreadable.add(19);
  assert.deepEqual((await tick(gh, { held: [19], now: T0 })).asked, ["read #19"]);
  assert.equal(notes(gh, 19).length, 0);
  gh.unreadable.delete(19);
  gh.post(20, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }));
  assert.deepEqual((await tick(gh, { held: [], evaluated: [19], now: T0 })).asked, [], "#20, not weighed this tick, keeps its note");
  gh.post(20, holdRecord({ ...spend, limit: 100, since: T0, now: T0 + 1000 }));
  assert.deepEqual((await tick(gh, { held: [20], now: T0 + 2000 })).asked, ["delete #20"], "the newest kept, the older one deleted");
  assert.equal(notes(gh, 20).length, 1);
});

test("heldOf reads only an author's it trusts, and a record it can read", () => {
  const body = holdBody(19, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }));
  assert.equal(heldOf([{ id: 1, body, user: { login: "mallory" } }], 19, (c) => c.user.login === "kirk"), null);
  assert.equal(heldOf([{ id: 1, body: holdBody(19, { ...holdRecord({ ...spend, limit: 100, since: T0, now: T0 }), cap: "max_usd" }), user: { login: "kirk" } }], 19, mine), null, "a cap that holds nothing");
  assert.equal(heldOf([{ id: 1, body, user: { login: "kirk" } }], 20, mine), null, "another issue's marker");
});

test("holdsOf: one hold per cap, from its earliest start, with the newest note's figures and every issue it holds", () => {
  const at = (n, since, now, spent) => ({ issue: n, held: { ...holdRecord({ spent, limit: 100, since, now }), url: `u${n}` } });
  const [h] = holdsOf([at(20, T0 + 60_000, T0 + 60_000, 170), at(19, T0, T0, 165.05), { issue: 21, held: null }], T0 + 120_000);
  assert.deepEqual(h, { anchor: `daily_usd:${T0 / 1000}`, cap: "daily_usd", since: new Date(T0).toISOString(), until: MIDNIGHT, spent: 170, unknown: 0, spend: "$170.00", limit: 100, issues: [19, 20], setting: "PENDULUM_DAILY_USD", reason: holdReason(h), fix: holdFix("daily_usd", MIDNIGHT), url: "u20" });
  assert.deepEqual(holdsOf([at(19, T0, T0, 165.05)], Date.parse(MIDNIGHT)), [], "over at midnight");
});
