// A spend cap holding ready work, noted on each held Objective's issue by the dispatcher (cap-hold.mjs) so `pendulum wait`
// tells it from GitHub: one note per hold, there only while it holds, never posted twice. The real holdSteps run with
// GitHub's answers as plain values: each issue's comments, as a fresh read would give them.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldOf, holdBody, holdFix, holdLive, holdReason, holdRecord, holdSteps, holdsOf, notesOf } from "../scripts/lib/cap-hold.mjs";
import { noAnswer, refusal, stepsOf } from "./fixtures/steps.mjs";
import { DAILY_CAP, UNDECIDED, relationFacts, selectReady } from "../scripts/lib/logic.mjs";

const T0 = Date.parse("2026-12-15T23:25:00Z");
const MIDNIGHT = "2026-12-16T00:00:00.000Z";
const spend = { spent: 165.05, unknown: 8, byBilling: { subscription: 165.04, api: 0.01 } };
const mine = () => true;
/** Pendulum's own comments (logic.mjs ownRecord): the ones it posts here. A person's (`kirk`, who can push) are not. */
const ours = (c) => c.user?.login === "pendulum[bot]";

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
    // The repository's issue comments, each with the issue it is on.
    if (step.read === "recent") return [...issues].flatMap(([n, cs]) => cs.map((c) => ({ ...c, issue_url: `https://api.github.com/repos/acme/widgets/issues/${n}` })));
    if (step.write === "post") return issues.get(step.issue).push({ id: (id += 1), body: step.body, user: { login: step.by ?? "pendulum[bot]" }, html_url: `u${id}`, ...(step.at ? { created_at: step.at, updated_at: step.at } : {}) });
    if (step.write === "delete") return issues.set(step.issue, issues.get(step.issue).filter((c) => c.id !== step.id));
    throw noAnswer(step);
  };
  const post = (n, rec, by, at) => answer({ write: "post", issue: n, body: holdBody(n, rec), by, at });
  return { issues, unreadable, answer, post };
}

/**
 * One tick: `read` the Objectives whose comments it read (as GitHub has them now, unless `stale` gives them as an
 * earlier listing did), `evaluated` and `held` as selectReady left them. Its steps, as `read #n`, `post #n`, `delete #n`.
 */
async function tick(gh, { read = [...gh.issues.keys()], stale = {}, evaluated = read, undecided = [], held, keep = [], sweep = false, listedAt = null, now }) {
  const given = read.map((n) => ({ n, comments: stale[n] ?? gh.issues.get(n).map((c) => ({ ...c })) }));
  const { value, error, asked } = await stepsOf(holdSteps({ read: given, evaluated, undecided, held, keep, sweep, listedAt, spend, limit: 100, now, own: mine, mine: ours }), gh.answer);
  if (error) throw error;
  return { noted: value, asked: asked.map((s) => (s.read === "recent" ? `read recent since ${s.since}` : `${s.read ? "read" : s.write} #${s.issue}`)) };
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

test("#1848: a send-back takes a work slot only once the daily cap allows it", () => {
  const pick = (spentToday) => selectReady({ issues: [{ number: 5 }, { number: 7 }], statuses: { 7: "In review" }, sentBack: [7], maxConcurrent: 1, dailyUsd: 100, spentToday });
  const held = pick(100);
  assert.deepEqual(held.ready, []);
  assert.deepEqual(held.skipped.filter((s) => s.code === DAILY_CAP).map((s) => s.number), [7, 5]);
  assert.deepEqual(pick(0).ready, [7]);
});

test("selectReady marks the skips that decided nothing (UNDECIDED), which the hold pass leaves alone, apart from a named blocker and the cap", () => {
  const issue = (number, extra = {}) => ({ number, labels: [], body: "", ...extra });
  const summary = { issue_dependencies_summary: { blocked_by: 1, total_blocked_by: 1, blocking: 0, total_blocking: 0 } };
  // #1 relations unread; #2 a backoff; #3 the caller's hold; #4 a counted blocker not read; #5 an open blocker; #6 ready.
  const issues = [issue(1, relationFacts({ error: { status: 404 } })), issue(2), issue(3), issue(4, { ...summary, blockedBy: [] }), issue(5, { blockedBy: [{ number: 9, state: "open" }] }), issue(6)];
  const { skipped } = selectReady({ issues, statuses: {}, deferred: { 2: "retrying" }, held: { 3: "restarting" }, maxConcurrent: 5, dailyUsd: 100, spentToday: 100 });
  assert.deepEqual(skipped.map((s) => [s.number, s.code ?? null]), [[1, UNDECIDED], [2, UNDECIDED], [3, UNDECIDED], [4, UNDECIDED], [5, null], [6, DAILY_CAP]]);
});

test("an Objective whose weighing bailed on an unread fact keeps its note as it is, unless its UTC day is over", async () => {
  const gh = repoState([19, 20]);
  gh.post(19, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }));
  gh.post(20, holdRecord({ ...spend, limit: 100, since: T0 - 86_400_000, now: T0 - 86_400_000 }));
  // Both weighed, neither held, both undecided (relations unread, a relaunch whose read failed): only yesterday's goes.
  const r = await tick(gh, { held: [], undecided: [19, 20], now: T0 + 60_000 });
  assert.deepEqual(r.asked, ["delete #20"]);
  assert.deepEqual([notes(gh, 19).length, notes(gh, 20).length], [1, 0]);
  // Decided the next tick (still held): the note stands, nothing posted.
  assert.deepEqual((await tick(gh, { held: [19], now: T0 + 120_000 })).asked, []);
});

test("a tick deletes only Pendulum's own notes: a person's note counts as the hold's, and stays", async () => {
  const gh = repoState([19, 20]);
  gh.post(19, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }), "kirk");
  gh.post(20, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }), "kirk");
  // #19 no longer held: its note is a person's, never deleted. #20 held: the person's live note counts, nothing posted.
  assert.deepEqual((await tick(gh, { held: [20], now: T0 + 60_000 })).asked, []);
  assert.deepEqual([notes(gh, 19).length, notes(gh, 20).length], [1, 1]);
  // Swept too: a person's note on an Objective no tick weighs stays.
  assert.deepEqual((await tick(gh, { read: [], held: [], sweep: true, now: T0 + 60_000 })).asked, ["read recent since 2026-12-14T00:00:00Z"]);
});

test("a sweep deletes the notes of Objectives no tick weighs any more (stopped, closed, unlabelled); kept and undecided ones keep a live one", async () => {
  const gh = repoState([19, 21, 22, 23]);
  for (const n of [21, 22, 23]) gh.post(n, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }));
  gh.post(22, holdRecord({ ...spend, limit: 100, since: T0 - 86_400_000, now: T0 - 86_400_000 }));
  // #19 weighed and held (its note posted). #21 drafted, closed or unlabelled: in no set. #22 another route's (kept),
  // with yesterday's note too. #23 undecided this tick.
  const r = await tick(gh, { read: [19], evaluated: [19, 23], undecided: [23], held: [19], keep: [22], sweep: true, now: T0 + 60_000 });
  assert.deepEqual(r.asked, ["read #19", "post #19", "read recent since 2026-12-14T00:00:00Z", "delete #21", "delete #22"]);
  assert.deepEqual([19, 21, 22, 23].map((n) => notes(gh, n).map((h) => h.until)), [[MIDNIGHT], [], [MIDNIGHT], [MIDNIGHT]]);
  // Without a sweep, a tick touches only what it weighed.
  gh.post(21, holdRecord({ ...spend, limit: 100, since: T0, now: T0 }));
  assert.deepEqual((await tick(gh, { read: [19], held: [19], now: T0 + 120_000 })).asked, []);
});

test("a sweep leaves a note written since the tick listed its Objectives (another tick's, on one filed after the listing), and sweeps an older one", async () => {
  const gh = repoState([30, 31]);
  const listedAt = T0 + 60_000;
  const rec = holdRecord({ ...spend, limit: 100, since: T0, now: T0 });
  // #30 filed and held by another route's tick 2 s after this tick's listing: not in `keep`, its note new.
  gh.post(30, rec, undefined, new Date(listedAt + 2000).toISOString());
  // #31 drafted long before the listing: its note is from before it.
  gh.post(31, rec, undefined, new Date(T0 - 120_000).toISOString());
  const r = await tick(gh, { read: [], held: [], sweep: true, listedAt, now: listedAt + 5000 });
  assert.deepEqual(r.asked, ["read recent since 2026-12-14T00:00:00Z", "delete #31"]);
  assert.deepEqual([notes(gh, 30).length, notes(gh, 31).length], [1, 0]);
  // A note written within the clock skew before the listing is left too.
  gh.post(31, rec, undefined, new Date(listedAt - 30_000).toISOString());
  assert.deepEqual((await tick(gh, { read: [], held: [], sweep: true, listedAt, now: listedAt + 5000 })).asked, ["read recent since 2026-12-14T00:00:00Z"]);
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
