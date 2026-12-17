// #1127: when Pendulum moves an Objective's PR's branch onto the default branch again with no merge between (GitHub's
// update-branch, a rebase, a pass's own rebase), one comment on the issue says so, edited in place at each later move
// and ended by the merge (updates.mjs). The count is Pendulum's own records of its moves since its first review: a
// stage's progress comment for what the stage pushed, the issue's merge-order note for an update-branch; the steps are
// driven with GitHub's answers as plain values (fixtures/steps.mjs).
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastRecord, marker, movedIn, movedLine, setSelf } from "../scripts/lib/logic.mjs";
import { laidOver, movedNote, noteBody, orderNote, orderWaitOn, overlapMarker, overlapOf } from "../scripts/lib/overlap.mjs";
import { endUpdateSteps, movesOf, sentBackAt, updateLineBody, updateLineRecord, updateSteps } from "../scripts/lib/updates.mjs";
import { rebaseNotice } from "../scripts/lib/session.mjs";
import { cardStages } from "../scripts/lib/finish-card.mjs";
import { progressNowOf } from "../scripts/lib/status.mjs";
import { deliveryCard, endDelivery } from "../scripts/local.mjs";
import { stepsOf } from "./fixtures/steps.mjs";
import { SELF } from "./fixtures/merge-steps.mjs";

const ME = { login: SELF, type: "Bot" };
const T = (iso) => Date.parse(iso);
const sha = (c) => c.repeat(40);
/** Objective 40's PR #41, as on 12 December: first reviewed by Pendulum on 11 December, then moved again and again. */
const READY = "2026-12-11T13:48:41Z";
/** A move of PR #41's branch onto `main` (logic.mjs movedIn). */
const move = (at, how, on, from, to, after = null) => ({ at, pr: 41, how, on, from: sha(from), to: to ? sha(to) : null, ...(after ? { after } : {}) });
/** A stage's progress comment on issue 40 that records `moves`, by `user`. */
const card = (id, run, moves, user = ME) => ({ id, user, created_at: moves[0].at, body: `${marker(40, "progress", `work:${run}`)}\nPendulum work: a rebase.\n${movedLine(moves)}` });
/** The merge order's gate: Pendulum's own overlap note on issue 40, as it held PR #41 for #50 (PR #51). */
const wait = orderNote({ issue: 40, prNumber: 41, head: sha("1"), hold: { on: 50, pr: 51, why: "conflict", files: ["src/store.mjs"] }, kind: "rebase", now: T("2026-12-11T14:00:00Z") });
const waitNote = { id: 7, user: ME, created_at: "2026-12-11T14:00:00Z", body: `${overlapMarker(40, wait.kind)}\n${wait.text}` };

/** GitHub's answers to the steps' reads; a write answers with the comment as GitHub keeps it. */
const answers = ({ issueComments = [], ready = T(READY) }) => (s) => {
  if (s.read === "ready") return ready;
  if (s.read === "issue-comments") return issueComments;
  if (s.write) return { id: s.id ?? 900, user: ME, body: s.body };
  if ("delete" in s) return null;
  throw new Error(`unexpected step ${JSON.stringify(s)}`);
};
const lineWrite = (run) => run.asked.find((s) => s.write === "line") ?? null;

test("#1127: a PR moved twice with no merge carries the line, with the mention once; a third move edits it to 3; the merge ends it", async () => {
  setSelf(SELF);
  // Move 1: the send-back's rebase stage, once the merge order let it go, pushes Pendulum's rebase: its progress comment
  // records it, with what its notice said it waited on. One move since the first review: nothing on the issue.
  const m1 = move("2026-12-11T15:02:00Z", "rebase", "conflict", "1", "2", orderWaitOn([waitNote], 40));
  const stage1 = card(11, "1", [m1]);
  const one = await stepsOf(updateSteps({ issue: 40, prNumber: 41, move: m1, notify: "owner" }), answers({ issueComments: [waitNote, stage1] }));
  assert.deepEqual([one.value, lineWrite(one)], [{ count: 1 }, null]);

  // Move 2: GitHub's update-branch, which the dispatcher recorded on the order note: the line is made, with the mention.
  const m2 = move("2026-12-11T18:10:00Z", "update", "behind", "2", null);
  const note = { ...waitNote, body: `${waitNote.body}\n${movedLine([m2])}` };
  const two = await stepsOf(updateSteps({ issue: 40, prNumber: 41, move: m2, notify: "owner" }), answers({ issueComments: [note, stage1] }));
  const made = lineWrite(two);
  const updates = [m1, m2].map((m) => ({ at: m.at, how: m.how, on: m.on, after: m.after ?? null }));
  assert.deepEqual([two.value.count, made.id, made.body], [2, null, updateLineBody(40, { pr: 41, ready: T(READY), updates, at: "@owner " })]);
  assert.deepEqual(updateLineRecord(made.body).updates.map((u) => [u.how, u.on, u.after]), [["rebase", "conflict", { issue: 50, pr: 51 }], ["update", "behind", null]]);

  // Move 3: an answer pass's own rebase, which the review stage pushed. The same comment is edited, to 3, with no mention.
  const line = { id: 900, user: ME, created_at: "2026-12-11T18:10:00Z", body: made.body };
  const m3 = move("2026-12-12T09:30:00Z", "pass", "behind", "3", "4");
  const three = await stepsOf(updateSteps({ issue: 40, prNumber: 41, move: m3, notify: "owner" }), answers({ issueComments: [note, stage1, card(12, "2", [m3]), line] }));
  const edited = lineWrite(three);
  assert.deepEqual([edited.id, edited.body], [900, updateLineBody(40, { pr: 41, ready: T(READY), updates: [...updates, { at: m3.at, how: "pass", on: "behind", after: null }] })]);

  // The merge ends it: the same comment says it merged, with the count it had.
  const end = await stepsOf(endUpdateSteps({ issue: 40, prNumber: 41, mergedAt: "2026-12-12T22:00:00Z" }), answers({ issueComments: [{ ...line, body: edited.body }] }));
  const ended = lineWrite(end);
  assert.deepEqual([ended.id, updateLineRecord(ended.body).count, updateLineRecord(ended.body).merged, end.value], [900, 3, "2026-12-12T22:00:00Z", [41]]);
  // Ended, it is not ended again.
  const again = await stepsOf(endUpdateSteps({ issue: 40, prNumber: 41, mergedAt: "2026-12-12T22:00:00Z" }), answers({ issueComments: [{ ...line, body: ended.body }] }));
  assert.equal(lineWrite(again), null);
});

test("#1127: only Pendulum's own moves of this PR since its first review count, each once", async () => {
  setSelf(SELF);
  const before = card(1, "1", [move("2026-12-11T12:00:00Z", "pass", "behind", "1", "2")]);
  const pasted = card(2, "2", [move("2026-12-11T16:00:00Z", "rebase", "conflict", "2", "3")], { login: "someone", type: "User" });
  const otherPr = card(3, "3", [{ ...move("2026-12-11T16:30:00Z", "rebase", "conflict", "3", "4"), pr: 39 }]);
  const mine = move("2026-12-11T17:00:00Z", "rebase", "conflict", "4", "5");
  // A progress comment posted again below a newer comment carries the same record until the one above is deleted.
  const run = await stepsOf(updateSteps({ issue: 40, prNumber: 41, move: mine }), answers({ issueComments: [before, pasted, otherPr, card(4, "4", [mine]), card(5, "4", [mine])] }));
  assert.deepEqual([run.value, lineWrite(run)], [{ count: 1 }, null]);
  // A PR Pendulum has not reviewed yet has no move that counts.
  const unready = await stepsOf(updateSteps({ issue: 40, prNumber: 41, move: mine }), answers({ ready: null }));
  assert.deepEqual(unready.value, { count: 0 });
});

test("#1127: the merge-order note keeps its record of update-branch calls whatever it says next", () => {
  const m = move("2026-12-11T18:10:00Z", "update", "behind", "2", null);
  const old = { body: `${waitNote.body}\n${movedLine([m])}` };
  const next = orderNote({ issue: 40, prNumber: 41, head: sha("2"), hold: null, old, now: T("2026-12-11T19:00:00Z") });
  assert.deepEqual(movedIn(noteBody(40, next.kind, next.text, old)), [{ ...m, after: null }]);
  // The note it would write again, record and all, is no write.
  assert.equal(orderNote({ issue: 40, prNumber: 41, head: sha("2"), hold: null, old: { ...old, body: noteBody(40, next.kind, next.text, old), kind: "merging", on: 40, pr: 41, head: sha("2"), since: T("2026-12-11T19:00:00Z") }, now: T("2026-12-11T19:05:00Z") }), null);
});

test("#1127: a long-lived process's own copy of the order note never drops a move another process recorded since", () => {
  setSelf(SELF);
  const [m1, m2, m3] = ["1", "2", "3"].map((c, i) => move(`2026-12-11T1${5 + i}:00:00Z`, "update", "behind", c, null));
  // This process (serve) wrote m1 at 15:00; a stage then added m2 on GitHub.
  const mine = { ...waitNote, updated_at: "2026-12-11T15:00:00Z", body: movedNote({ body: waitNote.body }, m1) };
  const theirs = (at) => ({ ...waitNote, updated_at: at, body: movedNote({ body: mine.body }, m2) });
  // GitHub's copy strictly newer, and written in the same second (the overlay wins the tie): m3 joins both, never replaces m2.
  for (const at of ["2026-12-11T16:00:01Z", "2026-12-11T15:00:00Z"]) {
    const old = overlapOf(laidOver(mine, [theirs(at)], 40), 40);
    assert.deepEqual(movedIn(movedNote(old, m3)).map((m) => m.from), [m1, m2, m3].map((m) => m.from), at);
  }
  // GitHub's copy strictly newer is the note read, whatever it now says; a stale one is not.
  const cleared = (at) => ({ ...waitNote, updated_at: at, body: movedNote({ body: `${overlapMarker(40, "cleared-50")}\nPendulum: #50 no longer holds PR #41.` }, m2) });
  assert.deepEqual(["2026-12-11T16:00:01Z", "2026-12-11T14:59:59Z"].map((at) => overlapOf(laidOver(mine, [cleared(at)], 40), 40).kind), ["cleared", "rebasewait"]);
  // A rewrite of the note on the tie's read keeps both, and is a write though only the record grew.
  const old = overlapOf(laidOver(mine, [theirs("2026-12-11T15:00:00Z")], 40), 40);
  const next = orderNote({ issue: 40, prNumber: 41, head: sha("1"), hold: { on: 50, pr: 51, why: "conflict", files: ["src/store.mjs"] }, kind: "rebase", old, now: T("2026-12-11T14:00:00Z") });
  assert.deepEqual(movedIn(noteBody(40, next.kind, next.text, old)).map((m) => m.from), [m1.from, m2.from]);
});

test("#1127: a line whose PR was closed unmerged ends; a second line a race made goes, the first one stays", async () => {
  setSelf(SELF);
  const updates = [move("2026-12-11T15:02:00Z", "rebase", "conflict", "1", "2"), move("2026-12-11T18:10:00Z", "update", "behind", "2", null)].map((m) => ({ at: m.at, how: m.how, on: m.on, after: null }));
  const line = { id: 900, user: ME, created_at: "2026-12-11T18:10:00Z", body: updateLineBody(40, { pr: 41, ready: T(READY), updates }) };
  const closedPr = { number: 41, state: "closed", merged_at: null, closed_at: "2026-12-12T08:00:00Z" };
  const end = await stepsOf(endUpdateSteps({ issue: 40 }), (s) => (s.read === "pr" ? closedPr : answers({ issueComments: [line] })(s)));
  const ended = updateLineRecord(lineWrite(end).body);
  assert.deepEqual([end.value, ended.closed, ended.merged, ended.count], [[41], "2026-12-12T08:00:00Z", null, 2]);

  // Two moves of PR #41 counted at once by two processes: the one that posted second finds the first's line and deletes its own.
  const cards = [card(11, "1", [move("2026-12-11T15:02:00Z", "rebase", "conflict", "1", "2")]), card(12, "2", [move("2026-12-11T18:10:00Z", "pass", "behind", "2", "3")])];
  let reads = 0;
  const race = await stepsOf(updateSteps({ issue: 40, prNumber: 41 }), (s) => {
    if (s.read === "issue-comments") return (reads += 1) === 1 ? cards : [...cards, { ...line, id: 899 }, { ...line, id: 901 }];
    if (s.write) return { id: 901, user: ME, body: s.body };
    return answers({})(s);
  });
  assert.deepEqual(race.asked.filter((s) => "delete" in s), [{ delete: 901 }]);
});

test("#1127: an update-branch recorded on the order note leaves the gate's next identical note unwritten", () => {
  const m = move("2026-12-11T18:10:00Z", "update", "behind", "2", null);
  const head = sha("2");
  const first = orderNote({ issue: 40, prNumber: 41, head, hold: null, now: T("2026-12-11T18:00:00Z") });
  const recorded = movedNote({ body: noteBody(40, first.kind, first.text, null) }, m);
  const old = overlapOf([{ id: 7, user: ME, body: recorded }], 40, () => true);
  assert.equal(orderNote({ issue: 40, prNumber: 41, head, hold: null, old, now: T("2026-12-11T18:20:00Z") }), null);
});

test("#1127: deliver's comment, made for a move, ends with the exit it applied, or stopped, and is no stage", async () => {
  const ended = async (applied, stop) => {
    const bodies = [];
    const steps = [];
    const writer = { write: async (b) => (bodies.push(b), { id: 1 }), patch: async (id, b) => (bodies.push(b), id) };
    const c = deliveryCard({ full: "o/r" }, 40, { token: "t" }, { runId: "r1", writer, batch: false, env: {} });
    c.moved(move("2026-12-12T10:00:00Z", "pass", "behind", "a", "b"));
    await endDelivery(Object.assign((line, step) => (steps.push(step), c(line, step)), { settled: c.settled }), 40, applied, stop);
    return { exit: steps.at(-1)?.exit, comment: { id: 1, user: ME, created_at: "2026-12-12T10:00:00Z", body: `${marker(40, "progress", "deliver:r1")}\n${bodies.at(-1)}` } };
  };
  const done = await ended({ exit: "delivered", reason: "" }, null);
  assert.equal(done.exit, "delivered");
  // Ended: no running stage's records; its move still counts.
  assert.deepEqual([lastRecord(done.comment.body, "stage"), lastRecord(done.comment.body, "now")], [null, null]);
  assert.equal(movesOf([done.comment], 40, () => true).length, 1);
  // No stage: neither the finish card, `pendulum status` nor the report (their stage readers) takes it for one.
  assert.deepEqual(cardStages([done.comment], 40, () => true), []);
  assert.equal(progressNowOf([done.comment], 40, () => true), null);
  assert.equal((await ended({ exit: "question", reason: "q" }, "nothing was delivered: x")).exit, "stopped");
  assert.equal((await ended(null, null)).exit, "stopped");
});

test("#1321: a send-back is the PR's now only while Pendulum's own notice names its head; a resume after its stage pushed is no send-back", () => {
  const own = (c) => c.user.login === SELF;
  const notice = (head, user = ME) => ({ id: 1, user, created_at: READY, body: rebaseNotice(40, { head: { sha: head }, base: { ref: "main" }, mergeable_state: "dirty" }) });
  assert.equal(sentBackAt([notice(sha("1"))], 40, sha("1"), own), true);
  assert.equal(sentBackAt([notice(sha("1"))], 40, sha("2"), own), false, "its stage pushed: answered");
  assert.equal(sentBackAt([notice(sha("1"), { login: "writer", type: "User" })], 40, sha("1"), own), false, "a writer's pasted notice");
  assert.equal(sentBackAt([notice(sha("1"))], 41, sha("1"), own), false, "another Objective's");
  assert.equal(sentBackAt([notice(sha("1"))], 40, null, own), false, "no PR head");
});
