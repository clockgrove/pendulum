// The merge order (#1101, overlap.mjs orderSteps): among Pendulum's PRs the one that became ready first merges first. A
// PR waits for a sibling ahead of it only on positive, current evidence that Pendulum drives that sibling (a stage runs
// on it, or Pendulum's own note says it merges or rebases it at its current head), and only when their heads conflict
// by a trial merge; where the default branch requires up-to-date branches and has no merge queue, every PR waits its
// turn. Its steps are driven with GitHub's answers as plain values; the merge pass (session.mjs mergeSteps) takes the
// same steps.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { marker, setPendulumApp, setSelf, setWriters } from "../scripts/lib/logic.mjs";
import { endDriveSteps, gateSteps, orderNote, orderSteps, orderWaitOn, overlapMarker, overlapOf, placeAt, readyAt, stageTends, tendedHere } from "../scripts/lib/overlap.mjs";
import { act } from "../scripts/lib/act.mjs";
import { sentBackAt } from "../scripts/lib/updates.mjs";
import { exitsBody, leaseBody } from "../scripts/lib/reconcile.mjs";
import { baseRefresh, orderWaitOf, resumeBaseWait } from "../scripts/lib/base-wait.mjs";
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

/** GitHub's clock in these cases: after every ready time. */
const NOW = T("2026-12-12T15:00:00Z");
const ME = { login: SELF, type: "Bot" };
/** Objective n's merge-order note by `user`, of `kind` at `head` (its PR's head by default), written at `at`. */
const noteOf = (n, { kind = "merging", head = SIBLINGS[n].head, at = "2026-12-12T14:00:00Z", user = ME, ...more } = {}) => ({ id: n * 10 + 1, user, created_at: at, updated_at: at, body: `${overlapMarker(n, `${kind}-${n}-${T(at) / 1000}-${SIBLINGS[n].pr}-${head}`)}\nPendulum is merging it.`, ...more });
/** Objective n's exit records, of `kinds`, the newest written at `at`. */
const exitsOf_ = (n, kinds, at) => ({ id: n * 10 + 2, user: ME, created_at: "2026-12-12T13:00:00Z", updated_at: at, body: exitsBody(n, kinds.map((kind) => ({ kind, stage: "review", at }))) });
/** Objective n's lease, last renewed at `renewed` (ISO), as a local loop's stage writes it. */
const leaseOf_ = (n, renewed) => ({ id: n * 10 + 3, user: ME, created_at: renewed, body: leaseBody(n, { holder: "local:box:1", route: "local", action: "work", since: renewed, renewed: T(renewed) }) });

/**
 * The answers to orderSteps' reads: `open` the open PRs (Objective numbers, or `{n, pr}` for a PR as given), `issues`
 * Objectives' issues by number, `ready` ready times by PR number (ISO), `trial` the pairs that conflict, or an Error,
 * `comments` each sibling's comments by Objective (by default Pendulum's note that it merges it at its head).
 */
const world = ({ open = [40, 50, 60, 70], issues = {}, ready = {}, trial = CONFLICTS, comments = {}, queued = [] } = {}) => (s) => {
  if (s.read === "sibling-comments") return comments[s.n] ?? [noteOf(s.n)];
  if (s.read === "open-prs") return open.map((x) => (typeof x === "number" ? { issue: x, pr: prFor(x) } : { issue: x.n, pr: x.pr }));
  if (s.read === "ready") {
    const iso = ready[s.pr] !== undefined ? ready[s.pr] : Object.values(SIBLINGS).find((x) => x.pr === s.pr)?.ready;
    return iso ? T(iso) : null;
  }
  if (s.read === "sibling-queued") return queued.includes(s.pr);
  if (s.read === "sibling") return issues[s.n] ?? issueFor(s.n);
  if (s.read === "trial") {
    if (trial instanceof Error) throw trial;
    const hit = trial.find(([a, b]) => (a === s.head && b === s.other) || (a === s.other && b === s.head));
    return { conflict: !!hit, files: hit ? hit[2] : [] };
  }
  throw new Error(`unexpected step ${JSON.stringify(s)}`);
};
/**
 * The merge order's answer for Objective n's PR at its head (`turns`: required up-to-date branches, no queue), as the
 * Actions dispatcher's tick asks it (`tends`: the Objectives its route tends; none for a one-shot local process).
 */
const order = async (n, w = {}, { turns = false, head = SIBLINGS[n].head, ...o } = {}) => (await stepsOf(orderSteps({ issue: n, prNumber: SIBLINGS[n].pr, head, turns, kind: o.kind, now: NOW, tends: "tends" in o ? o.tends : tendedHere }), world(w))).value;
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


test("#1101: the PR ready first goes first: its rebase and merge wait for none of the later ones, and a later one that conflicts with it waits while Pendulum merges it", async () => {
  // Ready is Pendulum's first review of the PR: a later review again never moves its place.
  const review = (at) => ({ user: ME, body: `${marker(40, "review")}\nPendulum reviewer`, submitted_at: at });
  await asSelf(async () => {
    assert.equal(readyAt([review("2026-12-12T19:00:00Z"), review(SIBLINGS[40].ready)], 40), T(SIBLINGS[40].ready));
    assert.equal(readyAt([{ ...review(SIBLINGS[40].ready), user: { login: "stranger", type: "User" }, author_association: "NONE" }], 40), null, "a stranger's paste is no review of Pendulum's");
    // 40 conflicts with the default branch and goes back for its rebase: nothing ahead of it holds that, or its merge.
    assert.equal(await order(40), null);
    // 50 and 60 conflict with 40, ahead of them, which Pendulum is merging at its head: each waits for 40.
    assert.deepEqual([holder(await order(50)), holder(await order(60))], [[40, "conflict"], [40, "conflict"]]);
    // 70 changes other files: nothing holds it.
    assert.equal(await order(70), null);
    // Not reviewed yet: ahead of no one, so it holds no one.
    assert.equal(await order(50, { ready: { 41: null } }), null);
    // A trial merge that cannot be computed is no evidence of a conflict: it holds nothing (at worst, a rebase more).
    assert.equal(await order(50, { trial: new TrialUnread("the mirror could not be fetched") }), null);
  });
});

test("#1642: a PR keeps its place from when it was first handed to review: one whose first review ended on a conflict, with nothing posted, rebases before a conflicting one handed over later and reviewed", async () => {
  const review = (n, at) => ({ user: ME, body: `${marker(n, "review")}\nPendulum reviewer`, submitted_at: at });
  const asked = (at, name = "pendulum:review-trigger") => ({ event: "labeled", label: { name }, created_at: at });
  await asSelf(async () => {
    // 40 was handed over first and has no review; 50 was handed over an hour later and reviewed.
    const place = {
      41: placeAt([asked("2026-12-12T09:00:00Z", "other"), asked("2026-12-12T10:00:00Z")], [], 40),
      51: placeAt([asked("2026-12-12T11:00:00Z")], [review(50, "2026-12-12T11:20:00Z")], 50),
    };
    const w = { open: [40, 50], comments: { 40: [noteOf(40, { kind: "rebasing" })], 50: [noteOf(50)] } };
    const answers = (s) => (s.read === "ready" ? place[s.pr] : world(w)(s));
    const rebase = async (n) => holder((await stepsOf(orderSteps({ issue: n, prNumber: SIBLINGS[n].pr, head: SIBLINGS[n].head, kind: "rebase", now: NOW, tends: tendedHere }), answers)).value);
    assert.deepEqual([await rebase(40), await rebase(50)], [null, [40, "conflict"]]);
    // Handed over again after its rebase, and reviewed then: the same place.
    assert.equal(placeAt([asked("2026-12-12T10:00:00Z"), asked("2026-12-12T13:00:00Z")], [review(40, "2026-12-12T13:20:00Z")], 40), T("2026-12-12T10:00:00Z"));
    // Reviewed with no label ever asked: its first review. Neither: no place.
    assert.deepEqual([placeAt([], [review(40, SIBLINGS[40].ready)], 40), placeAt([], [], 40)], [T(SIBLINGS[40].ready), null]);
  });
});

test("#1642: the dispatcher's send-back writes nothing on the PR as it is decided: it hands back the notice, which goes on the PR as the rebase starts and tells the worker its stage is one", async () => {
  await asSelf(async () => {
    const facts = { autoMerge: false, pr: { number: 41, head: SIBLINGS[40].head } };
    const prData = { ...prFor(40, { mergeable_state: "dirty" }), base: { ref: "main" } };
    const send = (rebase) => act(null, 40, facts, { action: "send back", state: "In review" }, { prData, rebase, deferNotice: true }, {});
    // No repository to call: a comment posted here would throw.
    const { sentBack, notice, sendBack } = await send({ recent: 1, already: false });
    assert.deepEqual([sentBack, notice.pr, sendBack.n], [true, 41, 2]);
    assert.equal(sentBackAt([{ user: ME, body: notice.body }], 40, SIBLINGS[40].head), true);
    // Its notice already names this head (an earlier start that pushed nothing): sent back again, with no second one.
    const again = await send({ recent: 1, already: true });
    assert.deepEqual([again.sentBack, "notice" in again], [true, false]);
  });
});

test("#1101: a sibling holds only on positive, current evidence that Pendulum drives it; one waiting on the default branch, paused, stopped, unread or at a new head holds nothing", async () => {
  await asSelf(async () => {
    const at40 = (comments, more = {}) => order(50, { open: [40, 50], comments: { 40: comments }, ...more });
    // The base wait that deadlocked under turns: 40's review stage waits on the default branch (exit "waiting", no
    // label, no running stage) after Pendulum's merging note. Nothing drives 40, so 70's turn is not held by it.
    const waiting = [noteOf(40), exitsOf_(40, ["delivered", "waiting"], "2026-12-12T14:30:00Z")];
    assert.equal(await order(70, { open: [40, 70], comments: { 40: waiting } }, { turns: true }), null);
    // A local sibling paused on its machine: its lease went unrenewed and its stage ended paused after the note.
    assert.equal(await at40([noteOf(40), leaseOf_(40, "2026-12-12T14:20:00Z"), exitsOf_(40, ["paused"], "2026-12-12T14:30:00Z")]), null);
    // A stage running on it now (its live lease), with no note yet: it holds.
    assert.deepEqual(holder(await at40([leaseOf_(40, "2026-12-12T14:58:00Z")])), [40, "conflict"]);
    // Its review owed (the review label on its PR) with no stage ended since: it holds.
    assert.deepEqual(holder(await at40([], { open: [{ n: 40, pr: prFor(40, { labels: [{ name: "pendulum:review-trigger" }] }) }, 50] })), [40, "conflict"]);
    // Pendulum's note names an older head: stale, it holds nothing until a pass decides the new head.
    assert.equal(await at40([noteOf(40, { head: sha("9") })]), null);
    // A Block where its PR could not be made a draft: its label says it stopped, whatever its note says.
    assert.equal(await at40([noteOf(40)], { issues: { 40: issueFor(40, { labels: ["pendulum:blocked"] }) } }), null);
    // Its comments unread: no evidence.
    assert.equal(await order(50, { open: [40, 50], comments: { 40: Promise.reject(new Error("HTTP 502")) } }), null);
  });
});

test("#1101: the same order with and without a merge queue: the merge pass holds a later conflicting PR, merges the one ready first and says so on its issue, and enqueues nothing past it", async () => {
  // PR #12 of Objective 2 (the merge pass's fixture), reviewed 1 Jan; a sibling's PR #41 reviewed a day before conflicts with it.
  const placed = (sibling) => (s) => T(s.pr === 12 ? "2026-01-01T00:00:00Z" : sibling);
  const ahead = { issue: 40, pr: prFor(40) };
  const answers = { "open-prs": [[ahead]], ready: placed("2025-12-31T00:00:00Z"), sibling: issueFor(40), "sibling-comments": [[noteOf(40)]], trial: { conflict: true, files: ["src/store.mjs"] }, overlap: null };
  const noteKind = (r) => r.asked.find((s) => s.write === "overlap")?.kind.split("-")[0];
  await asSelf(async () => {
    for (const queue of [true, false]) {
      const held = await mergeOf({ queue, tends: tendedHere }, answers);
      assert.deepEqual([held.value, held.names.includes("merge"), noteKind(held)], ["order-wait", false, "mergewait"], `queue ${queue}`);
      // The sibling was reviewed after it: PR #12 goes first, and its note says Pendulum is merging it at its head.
      const first = await mergeOf({ queue, tends: tendedHere }, { ...answers, ready: placed("2026-01-02T00:00:00Z") });
      assert.deepEqual([first.value, noteKind(first), first.asked.find((s) => s.write === "overlap").kind.endsWith(`-12-${HEAD}`)], [queue ? "queued" : "merged", "merging", true], `queue ${queue}`);
    }
    // Behind the default branch with no queue and nothing ahead: GitHub's update brings it up to date (#744), its turn kept.
    const behind = await mergeOf({ queue: false }, { ...answers, pr: prOf({ mergeable_state: "behind" }), ready: placed("2026-01-02T00:00:00Z"), strict: true });
    assert.equal(behind.value, "behind");
  });
});

test("#1101: where the default branch requires up-to-date branches and has no merge queue, Pendulum's PRs merge in turns, ready first first; elsewhere a PR that conflicts with none is never held", async () => {
  await asSelf(async () => {
    // Strict and no queue: 70 conflicts with no one, and still waits its turn behind 40, which Pendulum merges.
    assert.deepEqual(holder(await order(70, {}, { turns: true })), [40, "turn"]);
    assert.equal(await order(40, {}, { turns: true }), null, "the turn-holder waits for no one");
    // Without that rule, or with a queue (no turns), nothing holds it.
    assert.equal(await order(70, {}, { turns: false }), null);
    // 40 merged: its PR is no longer open, and the turn is 50's.
    assert.deepEqual(holder(await order(70, { open: [50, 60, 70] }, { turns: true })), [50, "turn"]);
  });
});

test("#1101: the wait is on the Objective's issue as one overlap note, stamped with the PR's head: its start kept while it names the same wait, and replaced once it ends", async () => {
  const hold = { on: 40, pr: 41, why: "conflict", files: ["src/store.mjs"] };
  const head = sha("5");
  const first = orderNote({ issue: 50, prNumber: 51, head, hold, kind: "rebase", now: T("2026-12-12T12:00:00Z") });
  const note = { id: 9, user: ME, body: `${overlapMarker(50, first.kind)}\n${first.text}` };
  await asSelf(async () => {
    const old = overlapOf([note], 50);
    assert.deepEqual([old.kind, old.on, old.pr, old.since, old.head], ["rebasewait", 40, 41, T("2026-12-12T12:00:00Z"), head]);
    // The same wait a tick later: nothing to write.
    assert.equal(orderNote({ issue: 50, prNumber: 51, head, hold, kind: "rebase", old, now: T("2026-12-12T13:00:00Z") }), null);
    // Now its merge waits on the same sibling: a new note, from now.
    assert.equal(orderNote({ issue: 50, prNumber: 51, head, hold, kind: "merge", old, now: T("2026-12-12T13:00:00Z") }).kind.split("-")[0], "mergewait");
    // The wait is over (40 no longer open): the note says 50 goes back for its rebase now, once.
    const ended = await stepsOf(gateSteps({ issue: 50, prNumber: 51, head, kind: "rebase" }), (s) => (s.read === "order-comments" ? [note] : s.write === "overlap" ? null : world({ open: [50, 60] })(s)));
    // The rebase starts once a slot is free, ticks later: what it waited for stays on the note, at that head only.
    const said = ended.asked.find((s) => s.write === "overlap");
    const going = { id: 9, user: ME, body: `${overlapMarker(50, said.kind)}\n${said.text}` };
    const since = overlapOf([going], 50).since;
    assert.equal(orderNote({ issue: 50, prNumber: 51, head, hold: null, kind: "rebase", old: overlapOf([going], 50), now: since + 60_000 }), null, "a tick later: nothing to write");
    assert.deepEqual([orderWaitOn([going], 50, head), orderWaitOn([going], 50, sha("9"))], [{ issue: 40, pr: 41 }, null]);
    assert.deepEqual([ended.value, ended.asked.filter((s) => s.write).map((s) => s.kind.split("-").slice(0, 2).join("-"))], [null, ["rebasing-50"]]);
  });
});

test("#1101: the merge pass asks nothing of the merge order's reads past the open PRs when no other PR of Pendulum's is open", async () => {
  await asSelf(async () => {
    const r = await mergeOf({ queue: false });
    assert.equal(r.value, "merged");
    assert.deepEqual(r.names.filter((x) => ["open-prs", "ready", "sibling", "sibling-comments", "trial"].includes(x)), ["open-prs"]);
    assert.equal(r.asked.find((s) => s.write === "merge").sha, HEAD);
  });
});

test("#1101: Pendulum's notes and reviews count across routes in one repository: Actions reads a local loop's, a local loop reads the App's; never a stranger's", async () => {
  const kirk = { login: "kirk", type: "User" };
  const app = { login: "pendulum-app[bot]", type: "Bot" };
  const viaApp = { performed_via_github_app: { id: 77, slug: "pendulum-app" } };
  const conflictWith40 = (comments) => order(50, { open: [40, 50], comments: { 40: comments } });
  setWriters("o/r", ["kirk"]);
  try {
    // On Actions (Pendulum is the App): a note a local loop wrote as its developer, who can push, holds.
    await asSelf(async () => {
      assert.deepEqual(holder(await conflictWith40([noteOf(40, { user: kirk })])), [40, "conflict"]);
      assert.equal(await conflictWith40([noteOf(40, { user: { login: "mallory", type: "User" } })]), null, "a stranger's pasted note");
    });
    // On a local loop (Pendulum writes as kirk): the App's note holds; its comments tell the App's bot, whose review is a ready time.
    setPendulumApp(77);
    setSelf("kirk");
    const review = { user: app, body: `${marker(40, "review")}\nPendulum reviewer`, submitted_at: SIBLINGS[40].ready };
    assert.equal(readyAt([review], 40), null, "the App's bot not known yet");
    assert.deepEqual(holder(await conflictWith40([noteOf(40, { user: app, ...viaApp })])), [40, "conflict"]);
    assert.equal(readyAt([review], 40), T(SIBLINGS[40].ready));
    assert.equal(await conflictWith40([noteOf(40, { user: { login: "other-app[bot]", type: "Bot" }, performed_via_github_app: { id: 78, slug: "other-app" } })]), null, "another App's note");
  } finally {
    setSelf(null);
    setPendulumApp(null);
    setWriters("o/r", []);
  }
});

test("#1101: a person taking the PR out of the merge queue ends Pendulum's note that it merges it, so no sibling waits behind a person", async () => {
  await asSelf(async () => {
    const merging = { id: 5, user: ME, body: `${overlapMarker(2, `merging-2-1767225600-12-${HEAD}`)}\nPendulum is merging it.` };
    const removals = [{ at: "2026-01-02T00:00:00Z", actor: "kirk", person: true, reason: "dequeued" }];
    const r = await mergeOf({ queue: true }, { removals: [removals], epoch: null, commit: { commit: { committer: { date: "2026-01-01T00:00:00Z" } } }, "order-comments": [[merging]], progress: null });
    assert.deepEqual([r.value, r.asked.at(-1).write, r.asked.at(-1).kind], ["held", "overlap", "cleared-2"]);
  });
});

test("#1101: a base wait's resume asks the merge order before GitHub's update-branch: one it holds is neither updated nor rerun, and its wait stays", async () => {
  const wait = { sha: sha("b"), branch: "main", jobs: ["ci"] };
  const moved = { resume: "green", tip: sha("c") };
  await asSelf(async () => {
    const hold = await order(70, {}, { turns: true });
    assert.deepEqual([baseRefresh({ state: moved, wait, held: hold }), baseRefresh({ state: moved, wait, held: await order(40, {}, { turns: true }) })], ["held", "update"]);
  });
  assert.equal(baseRefresh({ state: { resume: "green", tip: sha("b") }, wait, held: null }), "rerun", "the default branch did not move: nothing to update");
  // Held: no call to GitHub at all (no repository to call), and not resumed.
  const r = await resumeBaseWait({ repo: null, pr: prFor(70), wait, state: moved, opts: {}, ordered: async () => ({ action: "wait", retry: "merge order" }) });
  assert.equal(r.resumed, false);
});

test("#1101: the turn-holder still holds after GitHub's update of its branch: Pendulum's note names the head that update merged, never a head someone pushed", async () => {
  await asSelf(async () => {
    // Objective 2's merge pass (PR #12) finds it behind with nothing ahead: its note says Pendulum merges it at HEAD, and act updates its branch.
    const behind = await mergeOf({ queue: false }, { pr: prOf({ mergeable_state: "behind" }), strict: true });
    const w = behind.asked.find((s) => s.write === "overlap");
    assert.deepEqual([behind.value, w.kind.split("-")[0]], ["behind", "merging"]);
    const note = { id: 3, user: ME, created_at: "2026-12-12T10:00:00Z", body: `${overlapMarker(2, w.kind)}\n${w.text}` };
    // GitHub's update made H2: a merge of HEAD and main's head, by web-flow, signed.
    const H2 = sha("e");
    const update = { sha: H2, parents: [{ sha: HEAD }, { sha: sha("f") }], committer: { login: "web-flow" }, commit: { verification: { verified: true } } };
    const two = { issue: 2, pr: { number: 12, state: "open", draft: false, labels: [], head: { sha: H2 } } };
    const later = (commit) => (s) => {
      if (s.read === "open-prs") return [two, { issue: 50, pr: prFor(50) }];
      if (s.read === "ready") return s.pr === 12 ? T("2026-01-01T00:00:00Z") : T(SIBLINGS[50].ready);
      if (s.read === "sibling") return issueFor(2);
      if (s.read === "sibling-comments") return [note];
      if (s.read === "sibling-commit") return commit;
      if (s.read === "sibling-on-default") return true;
      throw new Error(JSON.stringify(s));
    };
    const turn = (commit) => stepsOf(orderSteps({ issue: 50, prNumber: 51, head: SIBLINGS[50].head, turns: true, now: NOW, tends: tendedHere }), later(commit));
    assert.deepEqual(holder((await turn(update)).value), [2, "turn"]);
    // Someone pushed H2 instead: the note is stale, and 2 holds nothing until a pass decides its new head.
    assert.equal((await turn({ ...update, committer: { login: "kirk" } })).value, null);
  });
});

test("#1101: another route's note or review label holds nothing, since only its own ticks end them; its running stage (a live lease) still holds", async () => {
  await asSelf(async () => {
    // On Actions, 40 is a local loop's Objective: its note and review label may outlive the loop that wrote them.
    const local = { 40: issueFor(40, { labels: ["pendulum:local"] }) };
    assert.equal(await order(50, { open: [40, 50], issues: local }), null, "a merging note a stopped serve left");
    assert.equal(await order(50, { open: [{ n: 40, pr: prFor(40, { labels: [{ name: "pendulum:review-trigger" }] }) }, 50], issues: local, comments: { 40: [] } }), null, "a lost local review's label");
    assert.deepEqual(holder(await order(50, { open: [40, 50], issues: local, comments: { 40: [leaseOf_(40, "2026-12-12T14:58:00Z")] } })), [40, "conflict"]);
  });
});

test("#1101: a review waiting on two account labels ends Pendulum's note that it drives the PR", async () => {
  await asSelf(async () => {
    const ended = await stepsOf(endDriveSteps(40), (s) => (s.read === "order-comments" ? [noteOf(40)] : null));
    assert.deepEqual(ended.asked.filter((s) => s.write).map((s) => s.kind), ["cleared-40"]);
  });
});

test("#1101: a one-shot local process (run --wait), which tends no queue, trusts no note or review label: only a sibling's live lease holds it", async () => {
  await asSelf(async () => {
    const none = { tends: undefined };
    // A stopped local sibling's merging note and its review label, with no serve to end them: no hold, so its follow never waits on them.
    assert.equal(await order(50, { open: [40, 50] }, none), null);
    assert.equal(await order(50, { open: [{ n: 40, pr: prFor(40, { labels: [{ name: "pendulum:review-trigger" }] }) }, 50], comments: { 40: [] } }, none), null);
    assert.deepEqual(holder(await order(50, { open: [40, 50], comments: { 40: [leaseOf_(40, "2026-12-12T14:58:00Z")] } }, none)), [40, "conflict"]);
    // The merge pass with no `tends` given reads the same way: it merges past a sibling's note.
    const ahead = { "open-prs": [[{ issue: 40, pr: prFor(40) }]], ready: () => T("2025-12-31T00:00:00Z"), sibling: issueFor(40), "sibling-comments": [[noteOf(40)]], trial: { conflict: true, files: [] }, overlap: null };
    assert.equal((await mergeOf({ queue: false }, ahead)).value, "merged");
  });
});

test("#1101: a base wait for local validation commands (#1103) that resumes as the default branch moves asks the merge order before GitHub's update-branch: held, or the order unread, it keeps its wait", async () => {
  const wait = { sha: sha("b"), branch: "main", jobs: [] };
  const moved = { resume: "moved", tip: sha("c") };
  // No repository to call: an update-branch would throw, so a result means no call was made.
  const resume = (answer) => resumeBaseWait({ repo: null, pr: prFor(70), wait, state: moved, opts: {}, ordered: async () => answer });
  // The dispatcher reads which (orderWaitOf): a hold is woken when its holder stops this tick, an unread order by a retry.
  const held = await resume({ action: "wait", held: { on: 40, pr: 41, why: "turn" }, why: "it waits its turn behind #40" });
  assert.deepEqual([held.resumed, orderWaitOf(held)], [false, "held"]);
  // The order could not be read: the wait stays for the next tick, never an update past a sibling.
  const unread = await resume({ action: "wait", retry: "merge order" });
  assert.deepEqual([unread.resumed, orderWaitOf(unread)], [false, "retry"]);
});

test("#1101: a review stage's end trusts the notes of the Objectives its route tends on Actions and when a serve launched it; a one-shot local run trusts none", () => {
  assert.equal(stageTends({}), tendedHere);
  assert.equal(stageTends({ PENDULUM_LOCAL: "1", PENDULUM_SERVE_STAGE: "1" }), tendedHere);
  assert.equal(stageTends({ PENDULUM_LOCAL: "1" }), undefined);
});

test("#1631: a rebase that only waits for a PR ahead holds no later merge; one about to start or running does", async () => {
  await asSelf(async () => {
    // 50 conflicts with 40 and with 60; 60 does not conflict with 40. 50's rebase waits for 40, so 60 may merge.
    const trial = [[sha("4"), sha("5"), ["a.mjs"]], [sha("5"), sha("6"), ["b.json"]]];
    const waits = { id: 501, user: ME, created_at: "2026-12-12T14:00:00Z", body: `${overlapMarker(50, `rebasewait-40-${T("2026-12-12T14:00:00Z") / 1000}-41-${sha("5")}`)}\nwaits` };
    const at60 = (w = {}, o = {}) => order(60, { open: [40, 50, 60], trial, comments: { 50: [waits] }, ...w }, o);
    assert.equal(await at60(), null);
    // Its own rebase still waits for 50: rebased now, it would rebase again.
    assert.deepEqual(holder(await at60({}, { kind: "rebase" })), [50, "conflict"]);
    // A stage runs on 50, or 40 is gone and 50's rebase starts next: 60 waits.
    assert.deepEqual(holder(await at60({ comments: { 50: [waits, leaseOf_(50, "2026-12-12T14:58:00Z")] } })), [50, "conflict"]);
    assert.deepEqual(holder(await at60({ open: [50, 60] })), [50, "conflict"]);
    // The gate as Pendulum calls it, with no clock given: a stage running now is seen.
    const running = [waits, leaseOf_(50, new Date().toISOString())];
    const gate = await stepsOf(gateSteps({ issue: 60, prNumber: 61, head: sha("6"), tends: tendedHere }), (s) => (s.read === "order-comments" ? [] : s.write ? null : world({ open: [40, 50, 60], trial, comments: { 50: running } })(s)));
    assert.deepEqual(holder(gate.value), [50, "conflict"]);
  });
});

test("#1631: a rebase nothing ahead holds waits for a later conflicting PR in the merge queue, and holds later merges meanwhile", async () => {
  await asSelf(async () => {
    const trial = [[sha("5"), sha("6"), ["b.json"]], [sha("5"), sha("7"), ["b.json"]]];
    const w = { open: [50, 60, 70], trial, queued: [61] };
    const hold = await order(50, w, { kind: "rebase" });
    assert.deepEqual([holder(hold), await order(50, { ...w, queued: [] }, { kind: "rebase" }), await order(50, w)], [[60, "queued"], null, null]);
    // Its note says so, and 70, not queued yet, waits for 50: the queue never keeps 50 waiting for one PR after another.
    const said = orderNote({ issue: 50, prNumber: 51, head: sha("5"), hold, kind: "rebase", now: T("2026-12-12T14:00:00Z") });
    assert.equal(said.kind.split("-")[0], "queuewait");
    const note = { id: 502, user: ME, created_at: "2026-12-12T14:00:00Z", body: `${overlapMarker(50, said.kind)}\n${said.text}` };
    assert.deepEqual(holder(await order(70, { ...w, comments: { 50: [note] } })), [50, "conflict"]);
  });
});
