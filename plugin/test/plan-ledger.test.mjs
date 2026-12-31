// The plan ledger (lib/ledger.mjs, #852): a work stage's exit checks the plan it leaves and the claim its PR makes
// against the ledger on the plan comment, as plain values; reconcile.test.mjs covers what a merge then decides.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { doneIn, ITEMS_MAX, NO_LEDGER, NO_LEDGER_FIX, book, ledgerIn, ledgerLine, partBrief, partsBlock, planExit, planExitAsked, planFilesOf, planIn, planJsonFiles, planJsonListing } from "../scripts/lib/ledger.mjs";
import { FILES_MAX } from "../scripts/lib/overlap.mjs";
import { fenceChanges } from "../scripts/lib/outbox.mjs";
import { COMMENT_MAX, inFiles, planEdits, planOf, planScope, planWrite, withLedger } from "../scripts/lib/handoff.mjs";
import { USAGE_LIMIT } from "../scripts/lib/harness.mjs";
import { planCheckAtExit, planFixChanged } from "../scripts/lib/session.mjs";
import { acceptanceEntries, entryKey, fixScopeRefused, mergeChecked, setupPaths, setPendulumApp, setSelf, taskCardValues } from "../scripts/lib/logic.mjs";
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
  assert.equal(none.fix, NO_LEDGER_FIX);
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
  // #1649: a merged item stays as delivered however the plan changes it, and the rest of the plan stands.
  const rest = [...PLAN.items.slice(1), item("i4", ["B"])];
  for (const [items, drop] of [[[{ ...PLAN.items[0], text: "redo" }, ...rest]], [[{ ...PLAN.items[0], done: 39 }, ...rest]], [rest], [rest, [{ id: "i1", reason: "x" }]]]) {
    const end = revised({ items, drop }, ["i2"]);
    assert.deepEqual([end.fault, end.kept, end.delivers], ["", ["i1"], ["i2"]]);
    assert.deepEqual(end.ledger.items[0], was.items[0]);
    assert.deepEqual(end.ledger.proofs, was.proofs, "an entry only i1 serves keeps its proof when the plan states none");
    assert.deepEqual(end.ledger.revisions.at(-1).added, ["i4"]);
  }
  // Moved to a later part it is work still to do, which a kept item would lose: the session is asked for a new id.
  assert.deepEqual([revised({ items: [{ ...PLAN.items[0], text: "finish i1", part: 3 }, ...rest] }, ["i2"])].map((r) => [r.kind, r.write]), [["plan", false]]);
  assert.deepEqual([doneIn(text({ items: [{ ...PLAN.items[0], done: 7 }, { ...PLAN.items[1], done: 41 }] }), was), doneIn(text({ items: [{ ...PLAN.items[0], done: 7 }] }))], [[41], [7]]);
  assert.deepEqual(same.kept, []);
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

const paths = (n, dir = "src") => Array.from({ length: n }, (_, k) => `${dir}/${k}.mjs`);
const comment = (body) => ({ id: 1, user: { login: "pendulum[bot]" }, body });

test("#1986: 409 deletions beside eleven smaller items leave room for the plan on delivery", () => {
  setSelf("pendulum[bot]");
  const files = paths(409, `engine/${"d".repeat(48)}`);
  const smaller = Array.from({ length: 11 }, (_, n) => ({ ...item(`i${n + 2}`, ["2", "B"]), files: paths(12, `lib/part${n}`), ...(n < 9 ? { done: 39 } : {}) }));
  const planText = text({ items: [{ ...item("i1", ["1"]), files }, ...smaller] });
  const end = exitOf({ planText, issue: 7, merged: { 39: { merged: true, head: "pendulum/7" } } });
  assert.deepEqual([end.fault, end.delivers], ["", ["i1"]]);
  const prose = "p".repeat(30_000);
  const posted = planWrite([], 7, planEdits.sync(prose, null, planText));
  const { body } = planWrite([comment(posted.body)], 7, planEdits.ledger(end.ledger));
  assert.equal(planOf([comment(body)], 7).text.length, prose.length);
  assert.equal(ledgerIn(body).items.flatMap((i) => i.files).length, FILES_MAX);
  assert.equal(body.split(files[0]).length - 1, 1);
});

test("#1986: escaped paths that exceed the record room are counted and left out", () => {
  const files = paths(FILES_MAX, "<".repeat(100));
  const end = exitOf({ planText: text({ items: [{ ...item("i1", ["1", "2", "B"]), files }] }) });
  assert.equal(end.fault, "");
  const [i] = end.ledger.items;
  assert.ok(i.files.length > 0 && i.files.length < files.length);
  assert.equal(i.files.length + i.filesOmitted, files.length);
  assert.ok(Buffer.byteLength(ledgerLine(end.ledger)) <= COMMENT_MAX - 2048);
});

test("#1986: the fence's named files come first, then other open files, then merged files", () => {
  const toolchain = setupPaths({ setup: "sh scripts/prepare.sh", install: "sh scripts/install.sh" });
  const pathsToKeep = ["Cargo.lock", ".nvmrc", ".circleci/config.yml", "tools/pin", "web/package.json", ...toolchain.paths];
  const files = [...paths(FILES_MAX), ...pathsToKeep];
  const planText = text({ items: [PLAN.items[0], { ...item("i2", ["2", "B"]), files }], drop: [{ id: "i3", reason: "included in i2" }] });
  const end = exitOf({ ledger: first(), planText, claim: ["i2"], parts: 1, toolchain, toolchainPaths: ["tools/"] });
  const [merged, open] = end.ledger.items;
  assert.deepEqual([merged.files, merged.filesOmitted, open.files.length], [[], 1, FILES_MAX]);
  const { files: scoped } = planFilesOf(ledgerLine(end.ledger));
  assert.deepEqual(fixScopeRefused([...pathsToKeep, "web/package-lock.json", ".npmrc"], { scoped, extra: toolchain.paths, paths: ["tools/"] }), [".npmrc"]);
});

test("#1986: a booked item stays out of the live plan even when the session takes its done off", () => {
  assert.deepEqual(planJsonFiles(text(PLAN), first()), ["src/i2.mjs", "src/i3.mjs"]);
});

test("#1986: eleven small open lists fit whole beside 409 deletions, at sync and at exit", () => {
  const small = Array.from({ length: 11 }, (_, n) => ({ ...item(`i${n + 2}`, ["2", "B"]), files: paths(12, `lib/${n}`) }));
  const planText = text({ items: [{ ...PLAN.items[0], files: paths(409) }, ...small] });
  const live = planWrite([], 7, planEdits.sync("plan", null, planText));
  const [large, ...rest] = exitOf({ planText }).ledger.items;
  assert.deepEqual(rest.map((i) => i.files), small.map((i) => i.files));
  assert.deepEqual(large.files, paths(FILES_MAX - 11 * 12));
  assert.deepEqual(planFilesOf(live.body).files, [...large.files, ...small.flatMap((i) => i.files)]);
});

const largeLedger = () => exitOf({ planText: text({ items: [{ ...item("i1", ["1", "2", "B"]), files: paths(409) }] }) }).ledger;

test("#1986: the exit counts omissions from the hand-over even when a sync displaces another path", () => {
  const ledger = largeLedger();
  const plan = JSON.parse(planIn(ledger));
  plan.items[0].files.push("Dockerfile");
  const synced = ledgerIn(withLedger("plan", ledger, planJsonListing(text(plan), ledger)));
  assert.equal(synced.items[0].filesOmitted, 210);
  const end = exitOf({ ledger: synced, planText: text(plan) });
  assert.equal(end.ledger.items[0].filesOmitted, 210);
});

test("#1986: a whole replacement list drops the omissions of the list it replaces", () => {
  const ledger = largeLedger();
  const plan = JSON.parse(planIn(ledger));
  plan.items[0].files = ["src/replacement.mjs"];
  delete plan.items[0].filesOmitted;
  const end = exitOf({ ledger, planText: text(plan) });
  assert.equal(end.ledger.items[0].filesOmitted, undefined);
});

test("#1986: a live plan and its ledger share one allowance even when the open files change", () => {
  const ledger = first();
  const files = ["src/i2.mjs", ...paths(FILES_MAX), "Dockerfile"];
  const body = withLedger("plan", ledger, { files });
  const { files: stored } = planFilesOf(body);
  assert.equal(stored.length, FILES_MAX);
  assert.equal(stored.at(-1), "Dockerfile");
  assert.equal(body.split("src/i2.mjs").length - 1, 1);
  assert.deepEqual(planFilesOf(withLedger("plan", ledger, { files: [] })).files, []);
});

function shortScope() {
  setSelf("pendulum[bot]");
  const { body } = planWrite([], 7, planEdits.ledger(largeLedger()));
  return planScope(planOf([comment(body)], 7), null);
}

test("#1986: an outside red cannot rule out an ordinary file missing from a short plan", () => {
  const scope = shortScope();
  const { notOwn } = fenceChanges(["src/408.mjs", ".nvmrc"], { ...scope, own: new Set(scope.planFiles) });
  assert.deepEqual(notOwn, [".nvmrc"]);
});

test("#1986: an unresolved install still fences named commands when the plan is short", () => {
  const toolchain = setupPaths({ setup: "sh scripts/setup.sh", install: "bash $INSTALLER" });
  const scope = shortScope();
  const { files } = fenceChanges(["src/408.mjs", "scripts/setup.sh"], scope, { toolchain });
  assert.deepEqual(fixScopeRefused(files, { scoped: scope.planFiles, extra: toolchain.paths, unknown: toolchain.unresolved }), ["scripts/setup.sh"]);
});

test("#1986: a live list cut before the first ledger tells the fence it is short", () => {
  setSelf("pendulum[bot]");
  const planText = text({ items: [{ ...PLAN.items[0], files: paths(FILES_MAX + 1) }] });
  const { body } = planWrite([], 7, planEdits.sync("plan", null, planText));
  assert.equal(planScope(planOf([comment(body)], 7), null).planShort, true);
});

test("#1986: item texts alone can still exceed the record room", () => {
  const items = Array.from({ length: ITEMS_MAX }, (_, n) => ({ ...item(`i${n + 1}`, ["1", "2", "B"]), text: "<".repeat(300), files: [] }));
  assert.equal(exitOf({ planText: text({ items }) }).kind, "plan");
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

test("#1325: a PR claims exactly the lowest open part; a plan with no parts ships as one PR", () => {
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
