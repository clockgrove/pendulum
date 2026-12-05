// The plan ledger (lib/ledger.mjs, #852): a work stage's exit checks the plan it leaves and the claim its PR makes
// against the ledger on the plan comment, as plain values; reconcile.test.mjs covers what a merge then decides.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { NO_LEDGER, book, partBrief, planExit, planIn } from "../scripts/lib/ledger.mjs";
import { planOf, withLedger } from "../scripts/lib/handoff.mjs";
import { setSelf } from "../scripts/lib/logic.mjs";

const ENTRIES = [{ id: "1", text: "a" }, { id: "2", text: "b" }, { id: "B", text: "c" }];
const item = (id, acceptance) => ({ id, text: `do ${id}`, acceptance });
const PLAN = { items: [item("i1", ["1"]), item("i2", ["2"]), item("i3", ["B"])] };
const text = (plan) => JSON.stringify(plan);
const exitOf = (more) => planExit({ ledger: null, planText: text(PLAN), entries: ENTRIES, claim: ["i1"], exit: "delivered", at: "2026-12-04T00:00:00Z", pr: 40, ...more });
/** The ledger the first stage leaves, with i1 booked to #40 by its merge. */
const first = () => book(exitOf().ledger, 40, ["i1"]);

test("a delivery's claim: none, an unknown id or an item a merge already booked Blocks; a valid one goes on the exit's record", () => {
  const ok = exitOf();
  assert.deepEqual([ok.fault, ok.delivers, ok.write], ["", ["i1"], true]);
  assert.deepEqual(ok.ledger.items.map((i) => [i.id, i.pr ?? null]), [["i1", null], ["i2", null], ["i3", null]]);
  assert.match(exitOf({ claim: undefined }).fault, /claims no plan item/);
  assert.match(exitOf({ claim: [] }).fault, /claims no plan item/);
  assert.match(exitOf({ claim: ["i9"] }).fault, /claims item "i9", which the plan does not have/);
  assert.match(planExit({ ledger: first(), planText: null, entries: ENTRIES, claim: ["i1", "i2"], exit: "delivered", parts: 1 }).fault, /claims item i1, which PR #40 already delivered/);
  // A Question that leaves a PR claims as a delivery does; a send-back's rebase need not, its PR's claim standing.
  assert.match(exitOf({ exit: "question", claim: undefined }).fault, /claims no plan item/);
  assert.equal(planExit({ ledger: first(), planText: null, entries: ENTRIES, claim: undefined, exit: "delivered", parts: 1, claims: false }).fault, "");
  // A Block keeps its own reason: a claim that stands is still recorded (a person may merge it), one that does not is not.
  assert.deepEqual([exitOf({ exit: "blocked" }).fault, exitOf({ exit: "blocked" }).delivers], ["", ["i1"]]);
  assert.deepEqual([exitOf({ exit: "blocked", claim: ["i9"] }).fault, exitOf({ exit: "blocked", claim: ["i9"] }).delivers], ["", null]);
});

test("a plan that cannot stand Blocks the exit: malformed, an item that serves no entry, an entry no item serves", () => {
  assert.match(exitOf({ planText: "## Plan" }).fault, /plan\.json\) cannot stand: plan\.json is not JSON/);
  assert.match(exitOf({ planText: null }).fault, /wrote no \$PENDULUM_OUT\/plan\.json/);
  assert.match(exitOf({ planText: text({ items: [item("i1", [])] }) }).fault, /item i1 serves no acceptance entry/);
  assert.match(exitOf({ planText: text({ items: [...PLAN.items, item("i4", ["7"])] }) }).fault, /item i4 names acceptance entry 7, which the issue does not have/);
  assert.match(exitOf({ planText: text({ items: PLAN.items.slice(0, 2) }) }).fault, /acceptance entry B is served by no plan item/);
  // An entry named as the issue labels it, in any case, is that entry.
  assert.deepEqual(exitOf({ planText: text({ items: [item("i1", ["1", "2"]), item("i3", ["b"])] }) }).ledger.items.at(-1).acceptance, ["B"]);
  // Merged parts and no ledger: nothing says what they delivered, so only a restart goes on.
  const none = planExit({ ledger: null, planText: text(PLAN), entries: ENTRIES, claim: ["i1"], exit: "delivered", parts: 1 });
  assert.equal(none.fault, NO_LEDGER);
  assert.match(none.fix, /pendulum:restart/);
});

test("plan revision: a part adds items and drops open ones with a reason; a booked item never changes; each revision is recorded", () => {
  const was = first();
  const revised = (plan, claim = ["i4"]) => planExit({ ledger: was, planText: text(plan), entries: ENTRIES, claim, exit: "delivered", parts: 1, at: "2026-12-05T00:00:00Z", pr: 41 });
  // Written back as Pendulum handed it ($PENDULUM_IN/plan.json), the plan changes nothing.
  const same = revised(JSON.parse(planIn(was)), ["i2"]);
  assert.deepEqual([same.fault, same.write, same.ledger.revisions.length], ["", false, 1]);
  const next = revised({ items: [PLAN.items[0], item("i2", ["2", "B"]), item("i4", ["B"])], drop: [{ id: "i3", reason: "i2 covers it" }] });
  assert.equal(next.fault, "");
  assert.deepEqual(next.ledger.revisions.at(-1), { at: "2026-12-05T00:00:00Z", pr: 41, added: ["i4"], changed: ["i2"], dropped: [{ id: "i3", reason: "i2 covers it" }] });
  assert.deepEqual(next.ledger.items.map((i) => [i.id, i.pr ?? i.dropped ?? "open"]), [["i1", 40], ["i2", "open"], ["i3", "i2 covers it"], ["i4", "open"]]);
  assert.match(revised({ items: PLAN.items.slice(1), drop: [{ id: "i1", reason: "x" }] }).fault, /item i1 is booked by PR #40 and cannot be dropped/);
  assert.match(revised({ items: [{ ...PLAN.items[0], text: "redo" }, ...PLAN.items.slice(1), item("i4", ["B"])] }).fault, /item i1 is booked by PR #40 and cannot change/);
  assert.match(revised({ items: [PLAN.items[0], PLAN.items[1], item("i4", ["B"])] }).fault, /item i3 is missing from plan\.json: keep it, or drop it with a reason/);
  assert.match(revised({ items: PLAN.items, drop: [{ id: "i2", reason: "" }] }).fault, /drops item i2 with no reason/);
});

test("the plan comment shows the ledger below the plan: its text stays the plan, and the reviewer is told the claim and the deferred entries", () => {
  setSelf("pendulum[bot]");
  const ledger = first();
  const body = `<!-- pendulum:7:plan -->\n${withLedger("## Plan\n- [x] i1", ledger)}`;
  const posted = planOf([{ id: 1, user: { login: "pendulum[bot]", type: "Bot" }, created_at: "2026-12-04T00:00:00Z", body }], 7);
  assert.equal(posted.text, "## Plan\n- [x] i1");
  assert.deepEqual(posted.ledger, ledger);
  assert.match(body, /\n\| i1 \| do i1 \| 1 \| #40 \|\n\| i2 \| do i2 \| 2 \| open \|\n/);
  // Part 2 claims i2: entry B, served only by i3, a later part's, is deferred; entry 1 was delivered by #40.
  const part = partBrief(ledger, ["i2"], { parts: 1 });
  assert.deepEqual([part.number, part.last, part.claimed.map((i) => i.id), part.deferred], [2, false, ["i2"], ["B"]]);
  // One PR that delivers the whole plan is no split part.
  assert.equal(partBrief(exitOf().ledger, ["i1", "i2", "i3"]), null);
});
