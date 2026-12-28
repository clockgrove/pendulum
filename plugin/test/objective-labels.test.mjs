// lib/objective-labels.mjs: what one Objective's labels are set to where no dispatcher round follows, driven with its
// facts as plain values. The dispatcher's tick builds what it shows with the same functions.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { labelSteps } from "../scripts/lib/objective-labels.mjs";
import { restingLease } from "../scripts/lib/active.mjs";
import { Local } from "../scripts/local.mjs";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const pull = (o = {}) => ({ number: 9, state: "open", draft: false, head: "a".repeat(40), base: "clean", review: false, mergedAt: null, status: ["pendulum:building"], ...o });
const facts = ({ issue = {}, labels, ...o }) => ({ now: NOW, issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: true, ...issue }, labels: ["pendulum:objective", ...labels], lease: null, exits: [], ledger: null, pr: null, holder: "box", go: null, maxParts: 6, pauseMs: 86_400_000, read: { comments: [] }, ...o });
const lease = (o = {}) => ({ holder: "box:work:7", action: "work", live: true, paused: false, since: "2026-12-15T11:50:00Z", ...o });

/** The steps made, a status as what it shows on the issue and on its PR. */
function steps(f, { failed = [], issue = {}, merge = null } = {}) {
  const made = [];
  const g = labelSteps({ number: 7, labels: f.labels, ...issue }, f);
  for (let r = g.next(); !r.done; r = g.next(r.value.write === "stop" ? failed : r.value.read === "merge" ? merge : undefined)) made.push(r.value.shows ? ["status", r.value.shows.want, r.value.shows.pr?.number ?? null] : [r.value.write ?? r.value.read, ...(r.value.state ? [r.value.state] : [])]);
  return made;
}

test("#1824: a stop with no stage running takes the Running and building labels off itself, and leaves them to a stage that still runs", () => {
  const on = { issue: { draft: true }, labels: ["pendulum:draft", "pendulum:running", "pendulum:building", "pendulum:active"] };
  assert.deepEqual(steps(facts(on)), [["stop"], ["active"], ["status", "", null]]);
  const paused = [["stop"], ["active"], ["status", "pendulum:paused", 9]];
  assert.deepEqual(steps(facts({ ...on, pr: pull() })), paused);
  assert.deepEqual(steps(facts({ ...on, pr: pull(), lease: lease({ paused: true }) })), paused, "a loop that ended kept its lease");
  assert.deepEqual(steps(facts({ ...on, pr: pull() }), { failed: ["PR #9 to draft: HTTP 502"] }).at(-1), ["status", null, 9], "a PR still open says nothing new");
  assert.deepEqual([lease(), { unread: true }].map((l) => steps(facts({ ...on, pr: pull(), lease: l }))), [[], []]);
  // That stage's own stop took its state label off and made its PR a draft: the same status follows.
  assert.deepEqual(steps(facts({ issue: { draft: true }, labels: ["pendulum:draft", "pendulum:building"], pr: pull({ draft: true }) })), [["status", "pendulum:paused", 9]]);
  assert.deepEqual(steps(facts({ issue: { draft: true }, labels: ["pendulum:draft", "pendulum:waiting"] })), [["unwait"], ["status", "", null]]);
});

test("#1824: a run's end shows its Objective queued after a merged part, Waiting behind a blocker, and with no label once it closed", () => {
  const merged = { labels: ["pendulum:in-review", "pendulum:merging"], pr: pull({ state: "merged", mergedAt: "2026-12-15T11:40:00Z", status: [] }) };
  const next = facts({ ...merged, exits: [{ kind: "followed", stage: "merge", followed: 9, at: "2026-12-15T11:41:00Z" }] });
  assert.deepEqual(steps(next), [["state", "Queued"], ["status", "pendulum:queued", null]]);
  const blocked = { ...next, issue: { ...next.issue, blocked: ["#3"] } };
  assert.deepEqual(steps(blocked, { issue: { blockedBy: [{ number: 3, state: "open" }] } })[0], ["state", "Waiting"]);
  assert.deepEqual(steps(facts({ ...merged, issue: { open: false } })), [["done-record"], ["state", "Done"], ["status", "", null]]);
});

test("#1824: a run or review sets the labels once, after its last part", async () => {
  const local = Object.create(Local.prototype);
  const did = [];
  Object.assign(local, { runObjective: async () => (did.push("part"), { exit: "delivered" }), settleEnd: async (n) => did.push(`labels #${n}`) });
  assert.deepEqual(await local.toEnd(7, { exit: "delivered", next: true }, { wait: true }), { exit: "delivered" });
  assert.deepEqual(did, ["part", "labels #7"]);
});

test("#1824: a lease whose holder runs nothing holds the labels no more than a paused stage's", () => {
  const over = (holder) => holder === "box:work:7";
  const at = (f) => steps({ ...f, lease: restingLease(f.lease, over) });
  const on = { labels: ["pendulum:running", "pendulum:building"] };
  assert.deepEqual(at(facts({ ...on, issue: { draft: true }, labels: ["pendulum:draft", ...on.labels], lease: lease() })), [["stop"], ["status", "", null]]);
  assert.deepEqual(at(facts({ ...on, lease: lease() })), [["state", "Running"], ["status", "pendulum:queued", null]], "a run that ended on a usage limit");
  assert.deepEqual(at(facts({ ...on, lease: lease({ holder: "other:work:7" }) })), [], "another machine's");
});

test("#1824: a reviewed PR a run leaves unmerged shows what its merge waits for", () => {
  const reviewed = facts({ autoMerge: true, labels: ["pendulum:in-review", "pendulum:reviewing"], pr: pull({ status: ["pendulum:reviewing"] }), exits: [{ kind: "delivered", stage: "review", pr: 9, at: "2026-12-15T11:40:00Z" }], ledger: { items: [], proofs: [] } });
  const left = (how) => steps(reviewed, { merge: { how, report: {} } }).at(-1)[1];
  assert.deepEqual(["pending", "in-queue", "lease", "held", "behind", "red"].map(left), ["pendulum:checks", "pendulum:merging", "pendulum:merging", "pendulum:needs-person", "pendulum:checks", "pendulum:checks"]);
});

test("#1824: a run whose stage threw under its lease sets the labels too, and one refused before any lease does not", async () => {
  const ends = async (leased) => {
    const local = Object.create(Local.prototype);
    let settled = 0;
    Object.assign(local, { leased: new Set(leased), settleEnd: async () => (settled += 1) });
    await assert.rejects(local.toEnd(7, Promise.reject(new Error("threw"))), /threw/);
    return settled;
  };
  assert.deepEqual([await ends([7]), await ends([])], [1, 0]);
});
