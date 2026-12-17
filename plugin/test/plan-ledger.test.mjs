// The plan ledger (lib/ledger.mjs, #852): a work stage's exit checks the plan it leaves and the claim its PR makes
// against the ledger on the plan comment, as plain values; reconcile.test.mjs covers what a merge then decides.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ITEMS_MAX, NO_LEDGER, NO_LEDGER_FIX, book, ledgerIn, ledgerLine, partBrief, partsBlock, planExit, planExitAsked, planFilesOf, planIn, planJsonFiles } from "../scripts/lib/ledger.mjs";
import { COMMENT_MAX, inFiles, planEdits, planOf, planWrite, withLedger } from "../scripts/lib/handoff.mjs";
import { USAGE_LIMIT } from "../scripts/lib/harness.mjs";
import { planCheckAtExit, planFixChanged } from "../scripts/lib/session.mjs";
import { acceptanceEntries, entryKey, mergeChecked, setPendulumApp, setSelf, taskCardValues } from "../scripts/lib/logic.mjs";
import { closingBook, ledgerOf } from "../scripts/lib/reconcile.mjs";
import { mergeOf } from "./fixtures/merge-steps.mjs";
import { splitPartBrief } from "../scripts/review.mjs";

const ENTRIES = [{ id: "1", text: "a" }, { id: "2", text: "b" }, { id: "B", text: "c" }];
/** A plan item; these fixtures split the plan, each item its own part (i1 part 1, i2 part 2), unless given another. */
const item = (id, acceptance, part = Number(id.slice(1)) || 1) => ({ id, text: `do ${id}`, acceptance, files: [`src/${id}.mjs`], part });
const PLAN = { items: [item("i1", ["1"]), item("i2", ["2"]), item("i3", ["B"])] };
/** plan.json's text; a plan with no `proofs` states each entry its items name as proved by the diff, once by key. */
const text = (plan) => JSON.stringify({ proofs: [...new Map(plan.items.flatMap((i) => i.acceptance).map((a) => [entryKey(a), a])).values()].map((entry) => ({ entry, by: "diff" })), ...plan });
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

test("#1107: every acceptance entry has one proof in plan.json, by its id; none, a second, one the issue lacks or one missing its field cannot stand; the ledger keeps them", () => {
  const proofs = (list) => exitOf({ planText: JSON.stringify({ items: PLAN.items, proofs: list }) });
  const all = [{ entry: "b", by: "command", command: "npm test" }, { entry: "1", by: "diff" }, { entry: "2", by: "check", check: "quality" }];
  const ok = proofs(all);
  assert.equal(ok.fault, "");
  assert.deepEqual(ok.ledger.proofs.map((p) => [p.entry, p.by]), [["1", "diff"], ["2", "check"], ["B", "command"]]);
  assert.deepEqual(ledgerIn(ledgerLine(ok.ledger)).proofs, ok.ledger.proofs);
  const bad = [all.slice(1), [...all, { entry: "B", by: "diff" }], [...all, { entry: "7", by: "diff" }], [...all.slice(1), { entry: "B", by: "command" }], [...all.slice(1), { entry: "B", by: "elsewhere" }]];
  assert.deepEqual(bad.map((list) => proofs(list).kind), bad.map(() => "plan"));
});

test("an item's `files` lists the files it changes from the repository's root, [] for none; no list, a word for a list or a path that is no root file path cannot stand", () => {
  const with3 = (i3) => exitOf({ planText: text({ items: [...PLAN.items.slice(0, 2), i3] }) });
  const none = with3({ ...item("i3", ["B"]), files: [] });
  assert.deepEqual([none.fault, none.ledger.items[2].files], ["", []]);
  assert.deepEqual(JSON.parse(planIn(none.ledger)).items.map((i) => i.files), [["src/i1.mjs"], ["src/i2.mjs"], []], "a later stage's plan.json keeps each item's files");
  const { files: _, ...bare } = item("i3", ["B"]);
  // Each cannot stand: the exit's plan fault, which the session is asked to fix (planExitAsked).
  const refused = (i3) => [with3(i3).kind, with3(i3).write];
  assert.deepEqual(refused(bare), ["plan", false], "no list");
  assert.deepEqual(refused({ ...bare, files: "none" }), ["plan", false], "a word for a list");
  for (const odd of ["./src/a.mjs", "../a.mjs", "/etc/passwd", "src/*.mjs", "src/", "https://x.test/a", " src/a.mjs", ""]) assert.deepEqual(refused({ ...bare, files: [odd] }), ["plan", false], JSON.stringify(odd));
  // Brackets and colons are literal in a file's name, as in a route file's: compared exactly, each stands.
  for (const path of ["app/[slug]/page.tsx", "src/routes/blog/[id]/+page.svelte", "a:b.md"]) assert.deepEqual([with3({ ...bare, files: [path] }).fault, with3({ ...bare, files: [path] }).ledger.items[2].files], ["", [path]], path);
});

test("plan revision: a part adds items and drops open ones with a reason; a booked item never changes; each revision is recorded", () => {
  const was = first();
  const revised = (plan, claim = ["i4"]) => planExit({ ledger: was, planText: text(plan), entries: ENTRIES, claim, exit: "delivered", parts: 1, at: "2026-12-05T00:00:00Z", pr: 41 });
  // Written back as Pendulum handed it ($PENDULUM_IN/plan.json), the plan changes nothing.
  const same = revised(JSON.parse(planIn(was)), ["i2"]);
  assert.deepEqual([same.fault, same.write, same.ledger.revisions.length], ["", false, 1]);
  const next = revised({ items: [PLAN.items[0], item("i2", ["2", "B"]), item("i4", ["B"], 2)], drop: [{ id: "i3", reason: "i2 covers it" }] }, ["i2", "i4"]);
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
  assert.match(body, /\n\| i1 \| do i1 \| 1 \| #40 \|\n\| i2 \| do i2 \| 2 \| open: part 2 \|\n/);
  // A revision names its PR last: GitHub shows a reference in a list with the PR's title, which would split the line.
  assert.equal(body.split("\n").at(-1), "1. 2026-12-04: added i1, i2, i3 (PR #40)");
  // Part 2 claims i2: entry B, served only by i3, a later part's, is deferred; entry 1 was delivered by #40.
  const part = partBrief(ledger, ["i2"], { parts: 1 });
  assert.deepEqual([part.number, part.last, part.claimed.map((i) => i.id), part.deferred], [2, false, ["i2"], ["B"]]);
  // One PR that delivers the whole plan is no split part.
  assert.equal(partBrief(exitOf().ledger, ["i1", "i2", "i3"]), null);
});

test("one home across logins: every write patches the plan comment the ledger is read from, whoever of Pendulum and a writer wrote it", () => {
  const DEV = "kirk";
  const APP = "pendulum-app[bot]";
  // The plan comment a session (`--here`) posted as its developer, a writer, with the ledger the first part left.
  const dev = { id: 1, user: { login: DEV, type: "User" }, author_association: "OWNER", created_at: "2026-12-04T00:00:00Z", body: `<!-- pendulum:7:plan -->\n${withLedger("## Plan", exitOf().ledger)}` };
  // The Action, as the App, books #40's merge: on that comment, by its id, never on a second comment of its own.
  setSelf(APP);
  const booked = planWrite([dev], 7, planEdits.book(40, ["i1"]));
  assert.equal(booked.id, 1);
  const after = [{ ...dev, body: booked.body, updated_at: "2026-12-04T01:00:00Z" }];
  // A later planSync from the developer keeps the App's booking.
  setSelf(DEV);
  const synced = planWrite(after, 7, planEdits.sync("## Plan, ticked", null));
  assert.deepEqual([synced.id, ledgerIn(synced.body).items[0].pr], [1, 40]);
  // A planSync from the App, which has no plan comment of its own, keeps the ledger too.
  setSelf(APP);
  const appSync = planWrite(after, 7, planEdits.sync("## Plan again", null));
  assert.deepEqual([appSync.id, ledgerIn(appSync.body).items[0].pr], [1, 40]);
  // A booking with no ledger to book on throws: the merge is not followed with its claim unbooked.
  assert.throws(() => planWrite([], 7, planEdits.book(40, ["i1"])), /cannot be booked/);
});

test("an item's entries compare by key, as a set: another spelling or order is no change to a booked item, nor a revision of an open one", () => {
  const plan = { items: [item("i1", ["1"]), item("i2", ["2", "B"]), item("i3", ["B"])] };
  const was = book(exitOf({ planText: text(plan) }).ledger, 40, ["i1"]);
  const again = planExit({ ledger: was, planText: text({ items: [item("i1", ["1."]), item("i2", ["b", "2"]), item("i3", ["**B**"])] }), entries: ENTRIES, claim: ["i2"], exit: "delivered", parts: 1 });
  assert.deepEqual([again.fault, again.write], ["", false]);
});

test("a claim the question check's answer leaves empty keeps the record's", () => {
  assert.deepEqual(mergeChecked({ exit: "delivered", delivers: ["i1"] }, { exit: "delivered", delivers: [] }).delivers, ["i1"]);
});

test("a part that claims nothing is told of no deferred entry", () => {
  assert.deepEqual(partBrief(first(), [], { parts: 1 }).deferred, []);
});

test("the plan comment never passes GitHub's limit: the plan text is cut, the ledger kept whole; a plan past ITEMS_MAX items Blocks", () => {
  const long = (n) => item(`i${n}`, ["1", "2", "B"], n + 1);
  const big = exitOf({ planText: text({ items: Array.from({ length: ITEMS_MAX }, (_, n) => ({ ...long(n), text: "x".repeat(400) })) }), claim: ["i0"] });
  assert.equal(big.fault, "");
  const ledger = { ...big.ledger, revisions: Array.from({ length: 20 }, () => ({ at: "2026-12-04T00:00:00Z", added: big.ledger.items.map((i) => i.id) })) };
  const w = planWrite([], 7, planEdits.sync("é".repeat(70_000), null));
  const body = planWrite([{ id: 1, user: { login: "pendulum[bot]" }, created_at: "2026-12-04T00:00:00Z", body: w.body }], 7, planEdits.ledger(ledger)).body;
  assert.ok(Buffer.byteLength(body) <= COMMENT_MAX, `${Buffer.byteLength(body)} bytes`);
  assert.deepEqual(ledgerIn(body), ledger);
  assert.match(exitOf({ planText: text({ items: Array.from({ length: ITEMS_MAX + 1 }, (_, n) => long(n)) }) }).fault, /split the Objective/);
});

test("a plan whose items name more files than the plan comment can record Blocks; the most that stand still fit it", () => {
  setSelf("pendulum[bot]");
  const path = (n) => `src/${"d".repeat(50)}/${n}.mjs`;
  const planned = (n) => text({ items: [{ ...item("i1", ["1", "2", "B"]), files: Array.from({ length: n }, (_, k) => path(k)) }] });
  const at = (n) => exitOf({ planText: planned(n) });
  let [lo, hi] = [1, 2000];
  while (hi - lo > 1) [lo, hi] = at((lo + hi) >> 1).fault ? [lo, (lo + hi) >> 1] : [(lo + hi) >> 1, hi];
  // One more file than the most that stand, and nothing else, is the plan's fault.
  assert.deepEqual([at(lo).fault, at(hi).kind, hi], ["", "plan", lo + 1]);
  // The most that stand: their files line and the ledger written with a plan text past the limit, within it.
  const posted = planWrite([], 7, planEdits.sync("é".repeat(70_000), null, planJsonFiles(planned(lo)))).body;
  const body = planWrite([{ id: 1, user: { login: "pendulum[bot]" }, created_at: "2026-12-04T00:00:00Z", body: posted }], 7, planEdits.ledger(at(lo).ledger)).body;
  assert.ok(Buffer.byteLength(body) <= COMMENT_MAX, `${Buffer.byteLength(body)} bytes`);
  assert.deepEqual([planFilesOf(body)?.length, ledgerIn(body)], [lo, at(lo).ledger]);
});

test("a booked item whose done the session took off counts its files: what revise lets stand, the plan comment holds", () => {
  setSelf("pendulum[bot]");
  const files = (tag, n) => Array.from({ length: n }, (_, k) => `src/${"d".repeat(50)}/${tag}${k}.mjs`);
  const was = book(exitOf({ planText: text({ items: [item("i1", ["1"]), item("i2", ["2", "B"])] }) }).ledger, 40, ["i1"]);
  for (const n of [300, 400]) {
    const planText = text({ items: [{ ...item("i1", ["1"]), files: files("a", n) }, { ...item("i2", ["2", "B"]), files: files("b", n) }] });
    const out = planExit({ ledger: was, planText, entries: ENTRIES, claim: ["i2"], exit: "delivered", parts: 1 });
    if (out.fault) continue;
    assert.doesNotThrow(() => withLedger("é".repeat(70_000), out.ledger, planJsonFiles(planText)), `${n} files each stood`);
  }
});

test("after a restart, an item marked done by a merged PR of this Objective is booked to it at once; any other PR is refused", () => {
  const restarted = (merged, followed = []) => planExit({ ledger: null, planText: text({ items: [{ ...PLAN.items[0], done: 40 }, ...PLAN.items.slice(1)] }), entries: ENTRIES, claim: ["i2"], exit: "delivered", issue: 7, merged, followed });
  const ok = restarted({ 40: { merged: true, head: "pendulum/7" } });
  assert.deepEqual([ok.fault, ok.ledger.items[0].pr, ok.ledger.revisions.at(-1).done], ["", 40, ["i1"]]);
  assert.equal(restarted({ 40: { merged: true, head: "feature" } }, [40]).fault, "");
  assert.match(restarted({ 40: { merged: true, head: "feature" } }).fault, /PR #40, which is no PR of this Objective/);
  assert.match(restarted({ 40: { merged: false, head: "pendulum/7" } }).fault, /PR #40, which is not merged/);
});

test("the merge that closed the issue books its claim on the ledger, and only what is still open of it", () => {
  // pendulum-bench-1215-0548-530-happy-path #1: PR #2's Closes #1 closed the issue through the merge queue; i1 stayed open.
  const ledger = { items: [item("i1", ["1", "2"]), item("i2", ["3"])], revisions: [] };
  const exits = [{ kind: "delivered", stage: "work", pr: 2, delivers: ["i1", "i2"] }, { kind: "delivered", stage: "review", pr: 2 }];
  assert.deepEqual(closingBook(ledger, exits, 2), { pr: 2, claim: ["i1", "i2"] });
  // Booked once (its earlier part's merge, or this one's before), it books nothing again; no ledger books nothing.
  assert.equal(closingBook(book(ledger, 2, ["i1", "i2"]), exits, 2), null);
  assert.deepEqual(closingBook(book(ledger, 1, ["i1"]), exits, 2), { pr: 2, claim: ["i2"] });
  assert.equal(closingBook(null, exits, 2), null);
});

test("the merge's squash commit says Refs while the ledger leaves items after the PR's claim, Closes when it leaves none", async () => {
  setSelf("pendulum-app[bot]");
  const message = async (more) => (await mergeOf({}, more)).asked.find((s) => s.write === "merge").message;
  assert.match(await message(), /Refs #2/);
  assert.match(await message({ ledger: [{ ledger: { items: [item("i1", ["1"])], revisions: [] }, exits: [{ kind: "delivered", pr: 12, delivers: ["i1"] }] }] }), /Closes #2/);
});

test("a person's process knows Pendulum's App's plan comment by PENDULUM_APP_ID; with the id unknown it posts no second plan comment beside it", () => {
  const ledger = first();
  const app = { id: 5, user: { login: "pendulum-app[bot]", type: "Bot" }, performed_via_github_app: { id: 321, slug: "pendulum-app" }, created_at: "2026-12-04T00:00:00Z", body: `<!-- pendulum:7:plan -->\n${withLedger("## Plan", ledger)}` };
  setSelf("kirk");
  setPendulumApp(null);
  assert.throws(() => planWrite([app], 7, planEdits.sync("## Plan, ticked", null)), (e) => /PENDULUM_APP_ID/.test(e.fix));
  setPendulumApp(321);
  assert.deepEqual(ledgerOf([app], 7), ledger);
  const w = planWrite([app], 7, planEdits.sync("## Plan, ticked", null));
  assert.deepEqual([w.id, ledgerIn(w.body)], [5, ledger]);
  setPendulumApp(null);
});

test("the plan ledger and the per-pass cost ledger never read each other's line", async () => {
  const { ledgerOfComment } = await import("../scripts/lib/logic.mjs");
  const plan = ledgerLine({ items: [{ id: "i1", text: "one", acceptance: ["1"] }], revisions: [] });
  const cost = '<!-- pendulum:ledger {"m":"claude-opus-5-5","b":"api","p":[{"l":"review","ms":[1794882387000,1794882398000],"u":0.1}]} -->';
  assert.equal(ledgerOfComment(`### Plan\n${plan}`), null);
  assert.equal(ledgerIn(cost), null);
  assert.equal(ledgerIn(plan).items[0].id, "i1");
});

// #706's shape: bullets with bold lead-ins and no labels, so the ids are their positions.
const BOLD = "## Goal\n\nTidy.\n\n## Acceptance\n\n- **The closed plans leave.** `docs/waves/` holds no plan for waves 0 to 5.\n- **Checks that guard behaviour keep guarding it.** Each reads its own data.\n- `pnpm check` passes.\n";

test("#858: the stage is handed the acceptance entries by id with their text, in $PENDULUM_IN/acceptance.json and on the task card", () => {
  assert.deepEqual(JSON.parse(inFiles({ issue: 706, issueTitle: "t", issueBody: BOLD })["acceptance.json"]), [
    { id: "1", text: "**The closed plans leave.** `docs/waves/` holds no plan for waves 0 to 5." },
    { id: "2", text: "**Checks that guard behaviour keep guarding it.** Each reads its own data." },
    { id: "3", text: "`pnpm check` passes." },
  ]);
  const card = taskCardValues({ issue: 706, maxUsd: 1, timeoutMinutes: 60, validation: [], budgetCommand: "", protectedPaths: [], issueBody: BOLD }).acceptance;
  assert.equal(card, "The issue's acceptance entries, by id: 1 — **The closed plans leave.** `docs/waves/` holds no plan for waves 0 to 5.; 2 — **Checks that guard behaviour keep guarding it.** Each reads its own data.; 3 — `pnpm check` passes.");
});

test("#858: a plan fault at exit is put back to the session once; a fixed plan then stands, a second fault Blocks listing each id with its text", async () => {
  const entries = acceptanceEntries(BOLD);
  const whole = ({ part: _, ...i }) => i;
  const guessed = text({ items: [whole(item("i1", ["1"])), whole(item("i2", ["Checks that guard behaviour keep guarding it.", "3"]))] });
  const fixed = text({ items: [whole(item("i1", ["1"])), whole(item("i2", ["2", "3"]))] });
  const run = async (answer) => {
    let planText = guessed;
    const asked = [];
    const end = await planExitAsked(() => planExit({ ledger: null, planText, entries, claim: ["i1", "i2"], exit: "delivered" }), entries, async (prompt) => {
      asked.push(prompt);
      planText = answer;
      return true;
    });
    return { end, asked };
  };
  const ok = await run(fixed);
  assert.equal(ok.asked.length, 1);
  assert.match(ok.asked[0], /names acceptance entry Checks that guard behaviour keep guarding it\., which the issue does not have[\s\S]*- 2: \*\*Checks that guard behaviour keep guarding it\.\*\* Each reads its own data\./);
  assert.deepEqual([ok.end.fault, ok.end.delivers, ok.end.ledger.items[1].acceptance], ["", ["i1", "i2"], ["2", "3"]]);
  const again = await run(guessed);
  assert.equal(again.asked.length, 1);
  assert.match(again.end.fault, /^the plan \(plan\.json\) cannot stand: item i2 names acceptance entry Checks that guard behaviour keep guarding it\., .*\. The issue's acceptance entries, by id: 1 — \*\*The closed plans leave\.\*\* `docs\/waves\/` holds no plan for waves 0 to 5\.; 2 — \*\*Checks that guard behaviour keep guarding it\.\*\* Each reads its own data\.; 3 — `pnpm check` passes\.$/);
});

test("#858: acceptance ids are unique: a position a label took goes to the next free one, a label an earlier one took is dropped", () => {
  assert.deepEqual(acceptanceEntries("## Acceptance\n- **2:** x\n- y\n").map((e) => e.id), ["2", "3"]);
  assert.deepEqual(acceptanceEntries("## Acceptance\n- **A:** x\n- **A:** y\n").map((e) => e.id), ["A", "2"]);
});

test("#858: the re-ask is skipped when it cannot run or the fault is Pendulum's; a claim fault lists the plan's open items", async () => {
  const entries = acceptanceEntries(BOLD);
  const bad = { ledger: null, planText: text({ items: [item("i1", ["1", "2"]), item("i2", ["x"])] }), entries, claim: ["i1"], exit: "delivered" };
  let asks = 0;
  const refused = await planExitAsked(() => planExit(bad), entries, async () => (asks++, false));
  assert.equal(asks, 1);
  assert.match(refused.fault, /names acceptance entry x, .* The issue's acceptance entries, by id: 1 — /);
  assert.match((await planExitAsked(() => planExit(bad), entries, null)).fault, /The issue's acceptance entries, by id: 1 — /);
  const mine = await planExitAsked(() => planExit({ ...bad, parts: 1 }), entries, async () => assert.fail("a fault with a fix is Pendulum's: not asked"));
  assert.deepEqual([mine.fault, mine.fix], [NO_LEDGER, NO_LEDGER_FIX]);
  const prompts = [];
  const claim = await planExitAsked(() => planExit({ ...bad, planText: text({ items: [item("i1", ["1", "2"]), item("i2", ["3"])] }), claim: ["i9"] }), entries, async (p) => (prompts.push(p), false));
  assert.match(prompts[0], /claims item "i9", which the plan does not have[\s\S]*The plan's open items, by id:\n- i1: do i1\n- i2: do i2/);
  assert.match(claim.fault, /The plan's open items, by id: i1 — do i1; i2 — do i2\.$/);
});

test("#858: a usage limit the re-ask meets ends the stage on it, never as the ledger's Block; a pass that changed the checkout cannot stand", async () => {
  const entries = acceptanceEntries(BOLD);
  const decision = { exit: "delivered" };
  const limit = Object.assign(new Error("usage limit"), { code: USAGE_LIMIT });
  const check = async () => planExit({ ledger: null, planText: "## Plan", entries, claim: ["i1"], exit: "delivered" });
  await assert.rejects(planCheckAtExit(decision, check, entries, async () => { throw limit; }), (e) => e.code === USAGE_LIMIT);
  assert.equal(decision.exit, "delivered");
  // A read that fails is the ledger's Block, and no re-ask follows.
  assert.equal(await planCheckAtExit(decision, async () => { throw new Error("502"); }, entries, async () => assert.fail("not asked")), null);
  assert.match(decision.reason, /the plan ledger could not be read or written: 502/);
  const at = { head: "a1", status: "" };
  assert.deepEqual([planFixChanged(at, { ...at }), !!planFixChanged(at, { head: "b2", status: "" }), !!planFixChanged(at, { head: "a1", status: " M src/x.ts\0" }), !!planFixChanged(at, null)], ["", true, true, true]);
});

test("#957 a part is the last only when no plan item is left after it, even when a claimed item serves every entry", () => {
  // i3 and i4 open, and part 3 claims i5, which serves every entry: nothing is deferred, yet i3 and i4 are left.
  const plan = { items: [item("i1", ["1"]), item("i2", ["2"]), item("i3", ["B"]), item("i4", ["1", "2"]), item("i5", ["1", "2", "B"])] };
  const ledger = book(book(exitOf({ planText: text(plan) }).ledger, 40, ["i1"]), 41, ["i2"]);
  const part = partBrief(ledger, ["i5"], { parts: 2 });
  assert.deepEqual([part.number, part.last, part.deferred, part.open.map((i) => i.id)], [3, false, [], ["i3", "i4"]]);
  // The brief differs from the last part's: the same part with nothing left after it.
  const last = partBrief(book(book(ledger, 42, ["i3"]), 43, ["i4"]), ["i5"], { parts: 4 });
  assert.deepEqual([last.last, last.open], [true, []]);
  assert.notEqual(splitPartBrief(part), splitPartBrief({ ...part, last: true, open: [] }));
});

test("#1325: a PR claims exactly the lowest open part; a plan with no parts ships as one PR; a ledger from before parts is not held to one", () => {
  const plan = (items, claim, more = {}) => exitOf({ planText: text({ items }), claim, ...more });
  const outcome = (end) => [end.kind ?? null, end.delivers];
  const whole = ({ part: _, ...i }) => i;
  // The three-entry, three-item plan with no parts is one PR: it claims all of it, and only that.
  const one = PLAN.items.map(whole);
  assert.deepEqual(outcome(plan(one, ["i1", "i2", "i3"])), [null, ["i1", "i2", "i3"]]);
  assert.deepEqual(outcome(plan(one, ["i1"])), ["claim", null]);
  // Split by the plan: the PR claims the lowest part, not both parts, not some of it, not the later one.
  const two = [item("i1", ["1", "2"], 1), item("i2", ["2"], 1), item("i3", ["B"], 2)];
  assert.deepEqual(outcome(plan(two, ["i1", "i2"])), [null, ["i1", "i2"]]);
  for (const claim of [["i1", "i2", "i3"], ["i1"], ["i3"]]) assert.deepEqual([...outcome(plan(two, claim)), plan(two, claim).write], ["claim", null, false], claim.join());
  // Labels are numbered as the PRs (a gap closes) and round-trip through a later stage's plan.json and the plan comment.
  const ledger = book(plan([...two.slice(0, 2), item("i3", ["B"], 7)], ["i1", "i2"]).ledger, 40, ["i1", "i2"]);
  assert.deepEqual(JSON.parse(planIn(ledger)).items.map((i) => [i.id, i.part]), [["i1", 1], ["i2", 1], ["i3", 2]]);
  assert.deepEqual(ledgerIn(ledgerLine(ledger)), ledger);
  // After part 1 merged, the next PR claims part 2, and an item added with no part (or a null one) joins it.
  const next = (items, claim) => planExit({ ledger, planText: text({ items }), entries: ENTRIES, claim, exit: "delivered", parts: 1 });
  const added = next([...JSON.parse(planIn(ledger)).items, whole(item("i4", ["B"])), { ...item("i5", ["B"]), part: null }], ["i3", "i4", "i5"]);
  assert.deepEqual([outcome(added), added.ledger.items.map((i) => [i.id, i.part])], [[null, ["i3", "i4", "i5"]], [["i1", 1], ["i2", 1], ["i3", 2], ["i4", 2], ["i5", 2]]]);
  // A ledger written before parts: a later part's subset claim stands as it did, and no part is added for it.
  const old = { ...first(), items: first().items.map(whole) };
  const kept = planExit({ ledger: old, planText: planIn(old), entries: ENTRIES, claim: ["i2"], exit: "delivered", parts: 1 });
  assert.deepEqual([outcome(kept), kept.ledger.items.some((i) => i.part != null)], [[null, ["i2"]], false]);
  // Its answer pass may write `"part": 1` on the open items with another change: the ledger keeps no part, so the next pass's subset claim still stands.
  const relabelled = JSON.parse(planIn(old));
  relabelled.items = relabelled.items.map((i) => (i.done ? i : { ...i, part: 1, ...(i.id === "i2" ? { text: "do i2 better" } : {}) }));
  const answered = planExit({ ledger: old, planText: JSON.stringify(relabelled), entries: ENTRIES, claim: ["i2"], exit: "delivered", parts: 1 });
  assert.deepEqual([outcome(answered), answered.write, answered.ledger.items.some((i) => i.part != null)], [[null, ["i2"]], true, false]);
  assert.deepEqual(outcome(planExit({ ledger: answered.ledger, planText: JSON.stringify(relabelled), entries: ENTRIES, claim: ["i2"], exit: "delivered", parts: 1 })), [null, ["i2"]]);
  for (const part of [0, -1, 1.5, "2"]) assert.deepEqual(outcome(plan([{ ...item("i1", ["1", "2", "B"]), part }], ["i1"])), ["plan", null], JSON.stringify(part));
});

test("#1325: a plan whose merged and open parts pass max_parts Blocks at plan time, before anything is built", () => {
  const plan = text({ items: [item("i1", ["1"], 1), item("i2", ["2"], 2), item("i3", ["B"], 3)] });
  const held = (more) => partsBlock({ planText: plan, maxParts: 3, ...more });
  assert.deepEqual([held({}), held({ maxParts: 2 })?.partsNeeded], [null, 3]);
  // The merged parts count, and a booked item is no open part; a plan that does not read, or none yet, holds nothing.
  assert.equal(held({ parts: 1 })?.partsNeeded, 4);
  assert.equal(held({ parts: 1, ledger: { items: [{ id: "i1", text: "do i1", acceptance: ["1"], pr: 40 }] } }), null);
  assert.deepEqual([held({ planText: "## Plan" }), held({ planText: undefined })], [null, null]);
  // Unlabelled items are one part, however many.
  assert.equal(partsBlock({ planText: text({ items: PLAN.items.map(({ part: _, ...i }) => i) }), maxParts: 1 }), null);
});
