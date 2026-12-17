// A spend cap holding ready work, noted on each held Objective's issue by the dispatcher (cap-hold.mjs) so `pendulum wait`
// tells it from GitHub: one note per hold, none rewritten while it holds, marked lifted once it no longer does.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldOf, holdBody, holdFix, holdLive, holdReason, holdRecord, holdWrites, holdsOf } from "../scripts/lib/cap-hold.mjs";

const T0 = Date.parse("2026-12-15T23:25:00Z");
const MIDNIGHT = "2026-12-16T00:00:00.000Z";
const spend = { spent: 165.05, unknown: 8, byBilling: { subscription: 165.04, api: 0.01 } };
let id = 100;
/** The comment GitHub keeps for a write (holdWrites' body), as the next tick reads it. */
const comment = (body) => ({ id: (id += 1), body, user: { login: "kirk" }, html_url: `https://github.com/acme/widgets/issues/19#issuecomment-${id}` });
const mine = () => true;
const notes = (comments, n) => heldOf(comments, n, mine);
/** One tick: the writes it owes, applied to the issues' comments (`issues`: number -> comments). */
const tick = (issues, held, now, more = {}) => {
  const read = [...issues].map(([n, comments]) => ({ n, comments }));
  const writes = holdWrites({ read, held, spend, limit: 100, now, own: mine, ...more });
  for (const w of writes) {
    const list = issues.get(w.issue);
    if (w.method === "POST") list.push(comment(w.body));
    else list.splice(list.findIndex((c) => c.id === w.id), 1, { ...list.find((c) => c.id === w.id), body: w.body });
  }
  return writes.map((w) => `${w.method} #${w.issue}`);
};

test("a hold is noted once on each held Objective, never rewritten while it holds, and marked lifted when it no longer holds", () => {
  const issues = new Map([[19, []], [20, []]]);
  assert.deepEqual(tick(issues, [19], T0), ["POST #19"]);
  const h = notes(issues.get(19), 19);
  assert.deepEqual({ cap: h.cap, spent: h.spent, unknown: h.unknown, limit: h.limit, since: h.since, until: h.until, setting: h.setting }, { cap: "daily_usd", spent: 165.05, unknown: 8, limit: 100, since: new Date(T0).toISOString(), until: MIDNIGHT, setting: "PENDULUM_DAILY_USD" });
  assert.deepEqual(tick(issues, [19], T0 + 60_000), [], "the next tick of the same hold writes nothing");
  // #20 becomes ready while the hold goes on: it joins the same hold (its start is the first note's).
  assert.deepEqual(tick(issues, [19, 20], T0 + 120_000), ["POST #20"]);
  assert.equal(notes(issues.get(20), 20).since, h.since);
  // The cap is raised: neither is held any more; both notes are marked lifted, once.
  assert.deepEqual(tick(issues, [], T0 + 180_000), ["PATCH #19", "PATCH #20"]);
  assert.equal(notes(issues.get(19), 19).lifted, new Date(T0 + 180_000).toISOString());
  assert.deepEqual(tick(issues, [], T0 + 240_000), []);
  // It recurs the same day: a new note, a new start.
  assert.deepEqual(tick(issues, [19], T0 + 300_000), ["POST #19"]);
  assert.equal(notes(issues.get(19), 19).since, new Date(T0 + 300_000).toISOString());
  assert.equal(issues.get(19).length, 2, "the lifted note stays as it was; the new hold is a new comment, so the comment count moves");
});

test("a note from a day that ended is lifted at its UTC midnight, and a hold the next day is a new note", () => {
  const issues = new Map([[19, []]]);
  tick(issues, [19], T0);
  const next = T0 + 24 * 3_600_000;
  assert.equal(holdLive(notes(issues.get(19), 19), next), false, "past its until it holds nothing, lifted or not");
  assert.deepEqual(tick(issues, [19], next), ["PATCH #19", "POST #19"]);
  assert.equal(heldOf(issues.get(19).slice(0, 1), 19, mine).lifted, MIDNIGHT);
  assert.equal(notes(issues.get(19), 19).until, "2026-12-17T00:00:00.000Z");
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
