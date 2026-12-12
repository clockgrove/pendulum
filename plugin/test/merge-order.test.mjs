// The merge order (#1101, overlap.mjs orderSteps): among Pendulum's PRs the one that became ready first merges first. A
// PR waits for a sibling ahead of it only while that sibling moves, and only when their heads conflict by a trial
// merge; where the default branch requires up-to-date branches and has no merge queue, every PR waits its turn. Its
// steps are driven with GitHub's answers as plain values; the merge pass (session.mjs mergeSteps) takes the same steps.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { marker, setSelf } from "../scripts/lib/logic.mjs";
import { gateSteps, orderNote, orderSteps, overlapMarker, overlapOf, personWaitNote, readyAt } from "../scripts/lib/overlap.mjs";
import { baseRefresh } from "../scripts/lib/base-wait.mjs";
import { TrialUnread } from "../scripts/lib/outbox.mjs";
import { stepsOf } from "./fixtures/steps.mjs";
import { HEAD, SELF, mergeOf, prOf } from "./fixtures/merge-steps.mjs";

const sha = (c) => c.repeat(40);
const T = (iso) => Date.parse(iso);

/**
 * The case the merge order came from: Objective 40's PR #41 was first reviewed on 11 Dec and conflicted with the default
 * branch; Objectives 50, 60 and 70, first reviewed on 12 Dec, merged one after another meanwhile, each putting #41 back
 * for another rebase (seven in all). 50 and 60 change what 40 changes; 70 changes other files.
 */
const SIBLINGS = {
  40: { pr: 41, head: sha("4"), ready: "2026-12-11T13:48:41Z" },
  50: { pr: 51, head: sha("5"), ready: "2026-12-12T11:46:55Z" },
  60: { pr: 61, head: sha("6"), ready: "2026-12-12T12:04:00Z" },
  70: { pr: 71, head: sha("7"), ready: "2026-12-12T12:25:00Z" },
};
/** The pairs of heads that conflict by a trial merge, and in which file. */
const CONFLICTS = [[sha("4"), sha("5"), ["src/store.mjs"]], [sha("4"), sha("6"), ["src/store.mjs"]]];

/** Objective n's PR as GitHub's REST list gives it, with `more`. */
const prFor = (n, more = {}) => ({ number: SIBLINGS[n].pr, state: "open", draft: false, head: { sha: SIBLINGS[n].head, ref: `pendulum/${n}` }, updated_at: "2026-12-12T14:00:00Z", ...more });
/** Objective n's issue as GitHub has it: open, with its Objective label, and `labels` more. */
const issueFor = (n, { state = "open", labels = [] } = {}) => ({ number: n, state, labels: ["pendulum:objective", ...labels].map((name) => ({ name })) });

/**
 * The answers to orderSteps' reads: `open` the open PRs (Objective numbers, or `{n, pr}` for a PR as given), `issues`
 * Objectives' issues by number, `ready` ready times by PR number (ISO), `trial` the pairs that conflict, or an Error,
 * `notes` the overlap notes by Objective (overlapOf; none by default).
 */
const world = ({ open = [40, 50, 60, 70], issues = {}, ready = {}, trial = CONFLICTS, notes = {} } = {}) => (s) => {
  if (s.read === "sibling-note") return notes[s.n] ?? null;
  if (s.read === "open-prs") return open.map((x) => (typeof x === "number" ? { issue: x, pr: prFor(x) } : { issue: x.n, pr: x.pr }));
  if (s.read === "ready") {
    const iso = ready[s.pr] !== undefined ? ready[s.pr] : Object.values(SIBLINGS).find((x) => x.pr === s.pr)?.ready;
    return iso ? T(iso) : null;
  }
  if (s.read === "sibling") return issues[s.n] ?? issueFor(s.n);
  if (s.read === "trial") {
    if (trial instanceof Error) throw trial;
    const hit = trial.find(([a, b]) => (a === s.head && b === s.other) || (a === s.other && b === s.head));
    return { conflict: !!hit, files: hit ? hit[2] : [] };
  }
  throw new Error(`unexpected step ${JSON.stringify(s)}`);
};
/** The merge order's answer for Objective n's PR at its head (`turns`: required up-to-date branches, no queue). */
const order = async (n, w = {}, { turns = false, head = SIBLINGS[n].head } = {}) => (await stepsOf(orderSteps({ issue: n, prNumber: SIBLINGS[n].pr, head, turns }), world(w))).value;
const holder = (h) => (h ? [h.on, h.why] : null);
/** Run `fn` as Pendulum (SELF): its reviews and notes are its own. */
async function asSelf(fn) {
  setSelf(SELF);
  try {
    await fn();
  } finally {
    setSelf(null);
  }
}

test("#1101: the PR ready first goes first: its rebase and merge wait for none of the later ones, and a later one that conflicts with it waits while it moves", async () => {
  // Ready is Pendulum's first review of the PR: a later review again never moves its place.
  const review = (at) => ({ user: { login: SELF, type: "Bot" }, body: `${marker(40, "review")}\nPendulum reviewer`, submitted_at: at });
  setSelf(SELF);
  try {
    assert.equal(readyAt([review("2026-12-12T19:00:00Z"), review(SIBLINGS[40].ready)], 40), T(SIBLINGS[40].ready));
    assert.equal(readyAt([{ ...review(SIBLINGS[40].ready), user: { login: "stranger", type: "User" }, author_association: "NONE" }], 40), null, "a stranger's paste is no review of Pendulum's");
  } finally {
    setSelf(null);
  }
  // 40 conflicts with the default branch and goes back for its rebase: nothing ahead of it holds that, or its merge.
  assert.equal(await order(40), null);
  // 50 and 60 conflict with 40, ahead of them and still moving (its rebase runs on its open PR): each waits for 40.
  assert.deepEqual([holder(await order(50)), holder(await order(60))], [[40, "conflict"], [40, "conflict"]]);
  // 70 changes other files: nothing holds it.
  assert.equal(await order(70), null);
  // Not reviewed yet: ahead of no one, so it holds no one.
  assert.equal(await order(50, { ready: { 41: null } }), null);
  // A trial merge that cannot be computed is taken as a conflict for this pass: it waits, never a guess to merge.
  assert.deepEqual(holder(await order(50, { trial: new TrialUnread("the mirror could not be fetched") })), [40, "unread"]);
});

test("#1101: the same order with and without a merge queue: the merge pass holds a later conflicting PR, merges the one ready first, and enqueues nothing past it", async () => {
  // PR #12 of Objective 2 (the merge pass's fixture), reviewed 1 Jan; a sibling's PR #41 reviewed a day before conflicts with it.
  const ahead = { issue: 40, pr: prFor(40) };
  const answers = { "open-prs": [[ahead]], ready: () => T("2025-12-31T00:00:00Z"), sibling: issueFor(40), trial: { conflict: true, files: ["src/store.mjs"] }, overlap: null };
  await asSelf(async () => {
    for (const queue of [true, false]) {
      const held = await mergeOf({ queue }, { ...answers, "sibling-note": null });
      assert.deepEqual([held.value, held.names.includes("merge"), held.asked.find((s) => s.write === "overlap")?.kind.split("-")[0]], ["order-wait", false, "mergewait"], `queue ${queue}`);
      // The sibling was reviewed after it: PR #12 goes first.
      const first = await mergeOf({ queue }, { ...answers, ready: () => T("2026-01-02T00:00:00Z") });
      assert.equal(first.value, queue ? "queued" : "merged", `queue ${queue}`);
    }
    // Behind the default branch with no queue and nothing ahead: GitHub's update brings it up to date (#744), its turn kept.
    const behind = await mergeOf({ queue: false }, { pr: prOf({ mergeable_state: "behind" }), "open-prs": [[ahead]], ready: () => T("2026-01-02T00:00:00Z"), sibling: issueFor(40), strict: true });
    assert.equal(behind.value, "behind");
  });
});

test("#1101: where the default branch requires up-to-date branches and has no merge queue, Pendulum's PRs merge in turns, ready first first; elsewhere a PR that conflicts with none is never held", async () => {
  // Strict and no queue: 70 conflicts with no one, and still waits its turn behind 40, which moves.
  assert.deepEqual(holder(await order(70, {}, { turns: true })), [40, "turn"]);
  assert.equal(await order(40, {}, { turns: true }), null, "the turn-holder waits for no one");
  // Without that rule, or with a queue (no turns), nothing holds it.
  assert.equal(await order(70, {}, { turns: false }), null);
  // The replayed case on its own terms: 40 rebases once and merges; while it moves, every later sibling's merge waits.
  for (const n of [50, 60, 70]) assert.deepEqual(holder(await order(n, {}, { turns: true })), [40, "turn"], `#${n}`);
});

test("#1101: a wait ends on a fact, never a timer: the sibling ahead merges, Blocks or asks a Question (its PR a draft), goes to Draft, restarts or closes", async () => {
  const after = (w) => order(60, w);
  const without40 = [50, 70];
  // 40 merged: its PR is no longer open; 50, also ahead of 60 and conflicting with it, is not, so 60 merges after 50.
  assert.deepEqual(holder(await after({ open: [...without40, 60], trial: [[sha("5"), sha("6"), ["src/store.mjs"]]] })), [50, "conflict"]);
  assert.equal(await after({ open: [...without40, 60] }), null, "40 merged and 50 conflicts with nothing");
  // 40 Blocked or asked a Question: Pendulum made its PR a draft.
  assert.equal(await after({ open: [{ n: 40, pr: prFor(40, { draft: true }) }, 60] }), null);
  // A person stopped it (pendulum:draft), it waits for its restart, or its issue closed.
  for (const issue of [issueFor(40, { labels: ["pendulum:draft"] }), issueFor(40, { labels: ["pendulum:restart"] }), issueFor(40, { state: "closed" })]) assert.equal(await after({ open: [40, 60], issues: { 40: issue } }), null);
  // Blocked where its PR could not be made a draft: its label says it stopped.
  assert.equal(await after({ open: [40, 60], issues: { 40: issueFor(40, { labels: ["pendulum:blocked"] }) } }), null);
  // An issue gone (deleted) holds nothing; any other failed read is the caller's to wait on.
  const gone = Object.assign(new Error("HTTP 404"), { status: 404 });
  assert.equal((await stepsOf(orderSteps({ issue: 60, prNumber: 61, head: sha("6") }), (s) => (s.read === "sibling" ? Promise.reject(gone) : world({ open: [40, 60] })(s)))).value, null);
});

test("#1101: the wait is on the Objective's issue as one overlap note: its start kept while it names the same wait, and cleared once it ends", async () => {
  const hold = { on: 40, pr: 41, why: "conflict", files: ["src/store.mjs"] };
  const first = orderNote({ issue: 50, prNumber: 51, hold, kind: "rebase", now: T("2026-12-12T12:00:00Z") });
  const note = { id: 9, user: { login: SELF, type: "Bot" }, body: `${overlapMarker(50, first.kind)}\n${first.text}` };
  setSelf(SELF);
  try {
    const old = overlapOf([note], 50);
    assert.deepEqual([old.kind, old.on, old.pr, old.since], ["rebasewait", 40, 41, T("2026-12-12T12:00:00Z")]);
    // The same wait a tick later: nothing to write.
    assert.equal(orderNote({ issue: 50, prNumber: 51, hold, kind: "rebase", old, now: T("2026-12-12T13:00:00Z") }), null);
    // Now its merge waits on the same sibling: a new note, from now.
    assert.equal(orderNote({ issue: 50, prNumber: 51, hold, kind: "merge", old, now: T("2026-12-12T13:00:00Z") }).kind.split("-")[0], "mergewait");
    // The wait is over: the note says so, once.
    const cleared = await stepsOf(gateSteps({ issue: 50, prNumber: 51, head: sha("5"), kind: "rebase" }), (s) => (s.read === "comments" ? [note] : s.write === "overlap" ? null : world({ open: [50, 60] })(s)));
    assert.deepEqual([cleared.value, cleared.asked.filter((s) => s.write).map((s) => s.kind)], [null, ["cleared-40"]]);
  } finally {
    setSelf(null);
  }
});

test("#1101: the merge pass reads its own ready time from the reviews it already read, and asks nothing more when no other PR of Pendulum's is open", async () => {
  await asSelf(async () => {
    const r = await mergeOf({ queue: false });
    assert.equal(r.value, "merged");
    assert.deepEqual(r.names.filter((x) => ["open-prs", "ready", "sibling", "trial"].includes(x)), ["open-prs"]);
    assert.equal(r.asked.find((s) => s.write === "merge").sha, HEAD);
  });
});

/** Objective n's person-wait note (personWaitNote) for its PR as `pr`, read back as overlapOf reads it. */
const personNote = (n, pr) => {
  const note = personWaitNote({ issue: n, pr, reason: "a person took it out of the merge queue" });
  return overlapOf([{ id: 7, user: { login: SELF, type: "Bot" }, body: `${overlapMarker(n, note.kind)}\n${note.text}` }], n);
};

test("#1101: a sibling whose merge waits on a person holds nothing, by the note Pendulum wrote where it decided that wait; once its PR changes, the note is stale and it holds again", async () => {
  await asSelf(async () => {
    const waiting = personNote(40, prFor(40));
    // A person took 40 out of the queue, or a thread a person started holds its merge, or two account labels hold its
    // review or rebase: 50 conflicts with it, and does not wait; under turns, the turn passes to the next that moves.
    assert.equal(await order(50, { notes: { 40: waiting } }), null);
    assert.deepEqual(holder(await order(70, { notes: { 40: waiting } }, { turns: true })), [50, "turn"]);
    assert.equal(await order(50, { notes: { 40: waiting } }, { turns: true }), null);
    // 40's PR changed after the note (a push, a label, a return to the queue): it moves again until its wait is decided again.
    assert.deepEqual(holder(await order(50, { notes: { 40: waiting }, open: [{ n: 40, pr: prFor(40, { updated_at: "2026-12-12T15:00:00Z" }) }, 50] })), [40, "conflict"]);
    // Another PR's note, or a merge-order wait, is no wait on a person.
    assert.deepEqual(holder(await order(50, { notes: { 40: { ...waiting, pr: 99 } } })), [40, "conflict"]);
  });
});

test("#1101: a person taking the PR out of the merge queue is recorded on its issue as a wait on a person, at the PR as the merge pass read it", async () => {
  await asSelf(async () => {
    const removals = [{ at: "2026-01-02T00:00:00Z", actor: "kirk", person: true, reason: "dequeued" }];
    const r = await mergeOf({ queue: true }, { removals: [removals], epoch: null, commit: { commit: { committer: { date: "2026-01-01T00:00:00Z" } } } });
    assert.equal(r.value, "held");
    assert.equal(r.asked.at(-1).kind, `personwait-2-${T("2026-01-01T00:00:00Z") / 1000}-12`);
  });
});

test("#1101: a base wait's resume asks the merge order before GitHub's update-branch: under turns, a PR whose turn it is not is not updated, and its failed jobs rerun instead", async () => {
  const wait = { sha: sha("b"), branch: "main" };
  const moved = { resume: "green", tip: sha("c") };
  const hold = await order(70, {}, { turns: true });
  assert.deepEqual([baseRefresh({ state: moved, wait, held: hold }), baseRefresh({ state: moved, wait, held: await order(40, {}, { turns: true }) })], ["held", "update"]);
  assert.equal(baseRefresh({ state: { resume: "green", tip: sha("b") }, wait, held: null }), "rerun", "the default branch did not move: nothing to update");
});
