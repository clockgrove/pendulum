// The merge order (#1101, overlap.mjs orderSteps): among Pendulum's PRs the highest priority merges first (#1713), and
// within one the PR that became ready first. A
// PR waits for a sibling, to merge or for its rebase, only on positive, current evidence that the sibling can merge now
// (#1657, #1977), and only when their heads conflict by a trial merge; where the default branch requires up-to-date branches and has no merge queue, every PR waits its
// turn. Its steps are driven with GitHub's answers as plain values; the merge pass (session.mjs mergeSteps) takes the
// same steps.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { HOLD_LABEL, lastRecord, marker, setPendulumApp, setSelf, setWriters } from "../scripts/lib/logic.mjs";
import { endDriveSteps, finishedAt, gateSteps, orderIO, orderMemo, orderNote, orderSettleSteps, orderSteps, orderWaitOn, overlapMarker, overlapOf, placeAt, readyAt, stageTends, tendedHere } from "../scripts/lib/overlap.mjs";
import { act, leasesItself } from "../scripts/lib/act.mjs";
import { Local } from "../scripts/local.mjs";
import { rebaseSeen } from "../scripts/lib/session.mjs";
import { sentBackAt } from "../scripts/lib/updates.mjs";
import { ACTIONS, exitsBody, leaseBody, writes } from "../scripts/lib/reconcile.mjs";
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
const leaseOf_ = (n, renewed, action = "work") => ({ id: n * 10 + 3, user: ME, created_at: renewed, body: leaseBody(n, { holder: "local:box:1", route: "local", action, since: renewed, renewed: T(renewed) }) });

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

test("#1642: a PR keeps its place from when it was first handed to review: one whose first review ended on a conflict, with nothing posted, merges before a conflicting one handed over later and reviewed", async () => {
  const review = (n, at) => ({ user: ME, body: `${marker(n, "review")}\nPendulum reviewer`, submitted_at: at });
  const asked = (at, name = "pendulum:review-trigger") => ({ event: "labeled", label: { name }, created_at: at });
  await asSelf(async () => {
    // 40 was handed over first and has no review; 50 was handed over an hour later and reviewed.
    const place = {
      41: placeAt([asked("2026-12-12T09:00:00Z", "other"), asked("2026-12-12T10:00:00Z")], [], 40),
      51: placeAt([asked("2026-12-12T11:00:00Z")], [review(50, "2026-12-12T11:20:00Z")], 50),
    };
    const w = { open: [40, 50], comments: { 40: [noteOf(40)], 50: [noteOf(50)] } };
    const answers = (s) => (s.read === "ready" ? place[s.pr] : world(w)(s));
    const merge = async (n) => holder((await stepsOf(orderSteps({ issue: n, prNumber: SIBLINGS[n].pr, head: SIBLINGS[n].head, now: NOW, tends: tendedHere }), answers)).value);
    assert.deepEqual([await merge(40), await merge(50)], [null, [40, "conflict"]]);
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
    assert.equal(sentBackAt([{ user: ME, body: notice.line }], 40, SIBLINGS[40].head), true);
    // Its notice already names this head (an earlier start that pushed nothing): sent back again, with no second one.
    const again = await send({ recent: 1, already: true });
    assert.deepEqual([again.sentBack, "notice" in again], [true, false]);
  });
});

test("#1681: a send-back the merge order holds takes no lease; one that goes on takes it, and waits when another pass has it; one the dispatcher still has to find room for takes none here (#1848)", async () => {
  await asSelf(async () => {
    let asked = 0;
    const send = (autoMerge, held, deferNotice = false) => act({ full: "acme/app" }, 40, { autoMerge, pr: { number: 41, head: SIBLINGS[40].head } }, { action: "send back", state: "In review" }, { prData: { ...prFor(40, { mergeable_state: "dirty" }), base: { ref: "main" } }, rebase: { recent: 0, already: true }, deferNotice, lease: async () => ((asked += 1), !held), merge: { memo: { comments: async () => [], openPrs: async () => Promise.reject(new Error("HTTP 502")) } } }, {});
    // The order cannot be read, so it holds the PR this tick.
    assert.deepEqual([(await send(true, false)).action, asked], ["wait", 0]);
    assert.deepEqual([(await send(false, false)).sentBack, asked], [true, 1]);
    assert.deepEqual([(await send(false, false, true)).sentBack, asked], [true, 1]);
    const other = await send(false, true);
    assert.deepEqual([other.action, other.how, other.sentBack], ["wait", "lease", undefined]);
  });
  // Every other action that writes is done under a lease its caller holds from the start.
  assert.deepEqual(ACTIONS.filter((a) => writes(a) && leasesItself(a)).sort(), ["merge", "send back", "update branch"]);
  assert.deepEqual(ACTIONS.filter((a) => !writes(a) && !leasesItself(a)), []);
});

test("#1101: a sibling holds a rebase only on positive, current evidence that it can merge now; one waiting on the default branch, paused, stopped, unread or at a new head holds nothing", async () => {
  await asSelf(async () => {
    const at40 = (comments, more = {}) => order(50, { open: [40, 50], comments: { 40: comments }, ...more }, { kind: "rebase" });
    // The base wait that deadlocked under turns: 40's review stage waits on the default branch (exit "waiting", no
    // label, no running stage) after Pendulum's merging note. Nothing drives 40, so 70's turn is not held by it.
    const waiting = [noteOf(40), exitsOf_(40, ["delivered", "waiting"], "2026-12-12T14:30:00Z")];
    assert.equal(await order(70, { open: [40, 70], comments: { 40: waiting } }, { turns: true }), null);
    // A local sibling paused on its machine: its lease went unrenewed and its stage ended paused after the note.
    assert.equal(await at40([noteOf(40), leaseOf_(40, "2026-12-12T14:20:00Z"), exitsOf_(40, ["paused"], "2026-12-12T14:30:00Z")]), null);
    // Its merge pass running now (its live lease), with no note yet: it holds.
    assert.deepEqual(holder(await at40([leaseOf_(40, "2026-12-12T14:58:00Z", "merge")])), [40, "conflict"]);
    // Pendulum's note names an older head: stale, it holds nothing until a pass decides the new head.
    assert.equal(await at40([noteOf(40, { head: sha("9") })]), null);
    // A Block where its PR could not be made a draft: its label says it stopped, whatever its note says.
    assert.equal(await at40([noteOf(40)], { issues: { 40: issueFor(40, { labels: ["pendulum:blocked"] }) } }), null);
    // Its comments unread: no evidence.
    assert.equal(await order(50, { open: [40, 50], comments: { 40: Promise.reject(new Error("HTTP 502")) } }, { kind: "rebase" }), null);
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
    assert.deepEqual(holder(await order(50, { open: [40, 50], issues: local, comments: { 40: [leaseOf_(40, "2026-12-12T14:58:00Z", "merge")] } }, { kind: "rebase" })), [40, "conflict"]);
    assert.deepEqual(holder(await order(50, { open: [40, 50], issues: local, comments: { 40: [leaseOf_(40, "2026-12-12T14:58:00Z", "merge")] } })), [40, "conflict"], "its merge pass running now holds a merge");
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
    assert.deepEqual(holder(await order(50, { open: [40, 50], comments: { 40: [leaseOf_(40, "2026-12-12T14:58:00Z", "merge")] } }, none)), [40, "conflict"]);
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

/** Objective n's order note that it waits (`kind`) for `on`, at its PR's head. */
const waitNote = (n, kind, on) => ({ id: n * 10 + 1, user: ME, created_at: "2026-12-12T14:00:00Z", body: `${overlapMarker(n, `${kind}-${on}-${T("2026-12-12T14:00:00Z") / 1000}-${SIBLINGS[on].pr}-${SIBLINGS[n].head}`)}\nwaits` });

test("#1657: a finished PR merges past a conflicting one ahead that cannot merge now, and waits for one that can", async () => {
  await asSelf(async () => {
    const at50 = async (comments, more = {}) => holder(await order(50, { open: [40, 50], comments: { 40: comments }, ...more }));
    const live = "2026-12-12T14:58:00Z";
    // A stage at work on 40, whatever its last note says: a review (its red checks among them), a fix or a rebase.
    for (const action of ["start review", "review", "start work", "work"]) assert.equal(await at50([noteOf(40), leaseOf_(40, live, action)]), null, action);
    assert.equal(await at50([noteOf(40)], { open: [{ n: 40, pr: prFor(40, { labels: [{ name: "pendulum:review-trigger" }] }) }, 50] }), null, "a review owed");
    for (const kind of ["rebasing", "rebasewait"]) assert.equal(await at50([noteOf(40, { kind })]), null, kind);
    // Finished: merging, or its turn, or a merge pass on it now.
    assert.deepEqual(await at50([noteOf(40)]), [40, "conflict"]);
    assert.deepEqual(await at50([noteOf(40), leaseOf_(40, live, "merge")]), [40, "conflict"]);
  });
});

test("#1657: a PR that waits for one ahead that can merge holds nothing; once that one goes back to work, it is next and holds again", async () => {
  await asSelf(async () => {
    // 50 conflicts with 40 and with 60, which does not conflict with 40.
    const trial = [[sha("4"), sha("5"), ["a.mjs"]], [sha("5"), sha("6"), ["b.json"]]];
    const at60 = async (of40) => holder(await order(60, { open: [40, 50, 60], trial, comments: { 40: of40, 50: [waitNote(50, "mergewait", 40)] } }));
    assert.equal(await at60([noteOf(40)]), null, "40 merges, and 50 then needs a rebase");
    assert.deepEqual(await at60([noteOf(40), leaseOf_(40, "2026-12-12T14:58:00Z")]), [50, "conflict"]);
  });
});

test("#1977: a rebase waits for no conflicting PR ahead that is in work, in review, being fixed or rebased, whatever its priority; for one that can merge now, it does", async () => {
  await asSelf(async () => {
    const at50 = async (comments, { labels = [], pr = 40 } = {}) => holder(await order(50, { open: [pr, 50], issues: { 40: issueFor(40, { labels }) }, comments: { 40: comments } }, { kind: "rebase" }));
    for (const labels of [[], ["P0"]]) {
      for (const action of ["start work", "work", "start review", "review"]) assert.equal(await at50([noteOf(40), leaseOf_(40, "2026-12-12T14:58:00Z", action)], { labels }), null, action);
      for (const kind of ["rebasing", "rebasewait"]) assert.equal(await at50([noteOf(40, { kind })], { labels }), null, kind);
      assert.equal(await at50([noteOf(40)], { labels, pr: { n: 40, pr: prFor(40, { labels: [{ name: "pendulum:review-trigger" }] }) } }), null, "a review owed");
      assert.deepEqual(await at50([noteOf(40)], { labels }), [40, "conflict"]);
    }
  });
});

test("#1977: PRs that all conflict with each other and the default branch wait on none of each other, and once one can merge the rest wait for it alone", async () => {
  await asSelf(async () => {
    const all = [40, 50, 60, 70];
    const trial = all.flatMap((a) => all.filter((b) => b > a).map((b) => [SIBLINGS[a].head, SIBLINGS[b].head, ["a.mjs"]]));
    const waits = (comments) => Promise.all(all.map(async (n) => (await order(n, { open: all, trial, comments }, { kind: "rebase" }))?.on ?? null));
    const notes = (kinds) => Object.fromEntries(all.map((n) => [n, [noteOf(n, { kind: kinds[n] ?? "rebasewait" })]]));
    assert.deepEqual(await waits(notes({})), [null, null, null, null]);
    assert.deepEqual(await waits(notes({ 60: "merging" })), [60, 60, null, 60]);
  });
});

test("#1631, #1657: a rebase waits for a later conflicting PR that is queued or can merge now, and for none still at work", async () => {
  await asSelf(async () => {
    const w = (of60, queued = []) => ({ open: [50, 60], trial: [[sha("5"), sha("6"), ["b.json"]]], queued, comments: { 60: of60 } });
    const rebase = (...a) => order(50, w(...a), { kind: "rebase" });
    const hold = await rebase([], [61]);
    assert.deepEqual([holder(hold), holder(await rebase([noteOf(60)])), await rebase([noteOf(60), leaseOf_(60, "2026-12-12T14:58:00Z")])], [[60, "conflict"], [60, "conflict"], null]);
    assert.equal(orderNote({ issue: 50, prNumber: 51, head: sha("5"), hold, kind: "rebase", now: NOW }).kind.split("-")[0], "rebasewait");
    // A default branch with no merge queue: nobody asks whether 60 is in one.
    const none = await stepsOf(orderSteps({ issue: 50, prNumber: 51, head: sha("5"), kind: "rebase", queue: false, now: NOW, tends: tendedHere }), world(w([], [61])));
    assert.deepEqual([none.value, none.asked.some((s) => s.read === "sibling-queued")], [null, false]);
    // 60 waits on no rebase, so the two never wait on each other.
    assert.equal(await order(60, { open: [50, 60], trial: [[sha("5"), sha("6"), ["b.json"]]], comments: { 50: [waitNote(50, "rebasewait", 60)] } }), null);
  });
});

test("#1657: a rebase of a PR overtaken before it was finished counts toward no limit; one finished at that head does", async () => {
  await asSelf(async () => {
    const send = (comments) => act(null, 40, { autoMerge: false, pr: { number: 41, head: SIBLINGS[40].head }, read: { comments } }, { action: "send back", state: "In review" }, { prData: { ...prFor(40, { mergeable_state: "dirty" }), base: { ref: "main" } }, rebase: { recent: 1, already: false }, deferNotice: true }, {});
    const [overtaken, done] = [await send([noteOf(40, { kind: "rebasing" })]), await send([noteOf(40)])];
    assert.deepEqual([overtaken.sendBack, done.sendBack.n], [undefined, 2]);
    // Both pushed since: only the finished one's is among the day's rebases.
    // #1977: finished, and held in the order for a PR ahead that merged first.
    for (const kind of ["mergewait", "turnwait"]) assert.equal((await send([waitNote(40, kind, 50)])).sendBack, undefined, kind);
    const said = [overtaken, done].map((d) => ({ user: ME, created_at: "2026-12-12T14:00:00Z", body: d.notice.line }));
    const seen = await stepsOf(rebaseSeen({ issue: 40, pr: { number: 41, head: { sha: sha("9") }, mergeable_state: "clean" } }, NOW), (q) => ({ since: null, self: SELF, comments: said })[q.read]);
    assert.deepEqual([seen.value.recent, seen.value.effective], [1, 2]);
  });
});

test("#1657: a finished PR sent back for its rebase stays one while that rebase waits to start at the same head", async () => {
  await asSelf(async () => {
    const head = SIBLINGS[40].head;
    const kept = (old, kind, hold = null) => {
      const n = orderNote({ issue: 40, prNumber: 41, head, hold, kind, old: overlapOf([old], 40), now: NOW });
      return { ...noteOf(40), body: `${overlapMarker(40, n.kind)}\n${n.text}` };
    };
    const waits = kept(noteOf(40, { kind: "mergewait" }), "rebase", { on: 50, pr: 51, why: "conflict", files: [] });
    const due = kept(waits, "rebase");
    assert.deepEqual([waits, due, noteOf(40, { kind: "rebasing" })].map((n) => finishedAt([n], 40, head)), [true, true, false]);
    assert.equal(finishedAt([due], 40, sha("9")), false, "a new head");
  });
});

test("#1657: a rebase waits for the PRs that were finished when its wait began, never for one after another", async () => {
  await asSelf(async () => {
    const trial = [[sha("5"), sha("6"), ["b.json"]], [sha("5"), sha("7"), ["b.json"]]];
    const early = "2026-12-12T13:30:00Z";
    const late = "2026-12-12T14:30:00Z";
    // 50's rebase waits for 60 since 14:00; 60 merged. 70 holds it on only if it was finished by then.
    const rebase = (mine, at) => stepsOf(orderSteps({ issue: 50, prNumber: 51, head: sha("5"), kind: "rebase", now: NOW, tends: tendedHere, note: overlapOf([mine], 50) }), world({ open: [50, 70], trial, comments: { 70: [noteOf(70, { at })] } }));
    const waiting = waitNote(50, "rebasewait", 60);
    const hold = (await rebase(waiting, early)).value;
    assert.deepEqual([holder(hold), (await rebase(waiting, late)).value, (await rebase(noteOf(50, { kind: "rebasing" }), early)).value], [[70, "conflict"], null, null]);
    // 70 was finished by then, waiting for 50 itself; its note turned to merging since: it still holds 50.
    const was = { ...waitNote(70, "mergewait", 50), body: noteOf(70, { kind: "mergewait", at: early }).body };
    const turned = orderNote({ issue: 70, prNumber: 71, head: sha("7"), hold: null, old: overlapOf([was], 70), now: T(late) });
    const merging = { ...noteOf(70, { at: late }), body: `${overlapMarker(70, turned.kind)}\n${turned.text}` };
    const again = await stepsOf(orderSteps({ issue: 50, prNumber: 51, head: sha("5"), kind: "rebase", now: NOW, tends: tendedHere, note: overlapOf([waiting], 50) }), world({ open: [50, 70], trial, comments: { 70: [merging] } }));
    assert.deepEqual([overlapOf([merging], 70).since, holder(again.value)], [T(late), [70, "conflict"]]);
    // The wait on 70 is the same wait: its start stays.
    const next = orderNote({ issue: 50, prNumber: 51, head: sha("5"), hold, kind: "rebase", old: overlapOf([waiting], 50), now: NOW });
    assert.equal(overlapOf([{ ...waiting, body: `${overlapMarker(50, next.kind)}\n${next.text}` }], 50).since, T("2026-12-12T14:00:00Z"));
  });
});

test("#1657: a run that sends its followed PR back for a rebase names that work on its lease, so finished siblings pass it", async () => {
  const acts = [];
  const lease = { act: async (a) => acts.push(a) };
  const loop = Object.assign(Object.create(Local.prototype), { work: async (issue, o) => (acts.push(o.lease === lease), { exit: "paused" }) });
  await loop.sendBack(40, 41, lease);
  assert.deepEqual(acts, ["work", true]);
});

test("#1661: a finished PR keeps its finished time across GitHub's own update of its branch, and loses it on any other push", async () => {
  await asSelf(async () => {
    const [head, from] = [sha("e"), SIBLINGS[60].head];
    const update = { sha: head, parents: [{ sha: from }, { sha: sha("f") }], committer: { login: "web-flow" }, commit: { verification: { verified: true } } };
    const old = noteOf(60, { at: "2026-12-12T13:30:00Z" });
    const reads = (commit) => (s) => ({ "order-comments": [old], "open-prs": [], "sibling-commit": commit, "sibling-on-default": true })[s.read] ?? null;
    const args = { issue: 60, prNumber: 61, head, now: NOW };
    // The finished time on the note each writer leaves at the new head: the merge gate, and the merge pass's end.
    const since = async (steps, commit) => {
      const said = (await stepsOf(steps, reads(commit))).asked.find((s) => s.write === "overlap");
      return lastRecord(said.text, "finished")?.since ?? null;
    };
    for (const steps of [() => gateSteps({ ...args, tends: tendedHere }), () => orderSettleSteps({ ...args, how: "behind" })]) {
      assert.deepEqual([await since(steps(), update), await since(steps(), { ...update, committer: { login: "kirk" } })], ["2026-12-12T13:30:00.000Z", null]);
    }
  });
});

/** Objectives' issues, each with its priority label as given (null: none). */
const ranked = (byNumber) => Object.fromEntries(Object.entries(byNumber).map(([n, p]) => [n, issueFor(Number(n), { labels: p ? [p] : [] })]));
const LIVE = "2026-12-12T14:58:00Z";

/** PR #12 reached the enqueue gate with #41 open, by default before its route wrote a merge note. */
const enqueue = ({ priority = "P1", other = issueFor(40, { labels: ["P0"] }), pr = prFor(40), queued = true, open = [{ issue: 40, pr, queued }], conflict = true, comments = [], ready = null } = {}) =>
  mergeOf({ tends: tendedHere }, {
    issue: issueFor(2, { labels: [priority] }),
    "open-prs": [open],
    sibling: other,
    ready: (s) => s.pr === 12 ? NOW : ready,
    "sibling-comments": [comments],
    trial: { conflict, files: conflict ? ["src/store.mjs"] : [] },
  });

test("#1830: a queued P0 holds a conflicting enqueue even without a review time or note, and the wait names its PR", async () => {
  await asSelf(async () => {
    const r = await enqueue();
    const note = r.asked.find((s) => s.write === "overlap");
    const wait = orderWaitOn([{ user: ME, body: overlapMarker(2, note.kind) }], 2);
    assert.deepEqual([r.value, r.names.includes("merge"), wait], ["order-wait", false, { issue: 40, pr: 41 }]);
  });
});

test("#1830: an enqueue that merges cleanly with the queued P0 goes through", async () => {
  await asSelf(async () => {
    const r = await enqueue({ conflict: false });
    assert.deepEqual([r.asked.find((s) => s.read === "trial")?.other, r.value], [sha("4"), "queued"]);
  });
});

test("#1830: a Block or a merge frees the enqueue even with the previous queue entry", async () => {
  await asSelf(async () => {
    assert.equal((await enqueue()).value, "order-wait");
    const blocked = issueFor(40, { labels: ["P0", "pendulum:blocked"] });
    assert.equal((await enqueue({ other: blocked })).value, "queued");
    assert.equal((await enqueue({ pr: prFor(40, { state: "closed", merged: true }) })).value, "queued");
  });
});

/** The P1's enqueue after the reviewed P0's merge pass this tick, with GitHub's queue reading at its head. */
async function afterP0(result, isInMergeQueue) {
  const openPrOf = { all: () => [{ issue: 40, pr: prFor(40) }] };
  const listed = Object.values(ranked({ 2: "P1", 40: "P0" }));
  const done = { 40: [{ action: "merge" }, result] };
  const states = new Map([[41, { number: 41, state: "OPEN", headRefOid: sha("4"), isInMergeQueue, mergeStateStatus: "BLOCKED" }]]);
  const memo = orderMemo({ openPrOf, listed, states, done });
  return (await enqueue({ open: await memo.openPrs(true), ready: NOW, comments: [noteOf(40)] })).value;
}

test("#1830: after a drop a ready P0 still holds while it waits for the queue ahead, unless a person holds it", async () => {
  await asSelf(async () => {
    const dropped = { ready: NOW, queued: false, comments: [noteOf(40)] };
    assert.equal((await enqueue(dropped)).value, "order-wait");
    assert.equal(await afterP0({ how: "queue-wait" }, false), "order-wait");
    assert.equal((await enqueue({ ...dropped, pr: prFor(40, { labels: [{ name: HOLD_LABEL }] }) })).value, "queued");
  });
});

test("#1830: a failed read in the P0's pass leaves its queue entry in force", async () => {
  await asSelf(async () => {
    assert.equal(await afterP0({ how: "pending" }, true), "order-wait");
  });
});

test("#1830: a reviewed P0 outside the queue still holds while its required checks run again", async () => {
  await asSelf(async () => {
    const checks = { sha: sha("4"), pending: ["ci"], missing: [] };
    assert.equal(await afterP0({ how: "pending", report: { checks } }, false), "order-wait");
  });
});

test("#1830: two P0s still go by first review request, even when the later one is queued", async () => {
  await asSelf(async () => {
    const later = { ready: NOW + 1, comments: [noteOf(40)] };
    assert.equal((await enqueue({ ...later, comments: [] })).value, "order-wait");
    assert.equal((await enqueue({ ...later, priority: "P0" })).value, "queued");
    assert.equal((await enqueue({ ...later, priority: "P0", ready: NOW - 1 })).value, "order-wait");
  });
});

test("#1830: with only lower priorities, a ready PR reads no places or queue beyond its own entry", async () => {
  await asSelf(async () => {
    const r = await enqueue({ other: issueFor(40, { labels: ["P2"] }) });
    const count = (name) => r.names.filter((n) => n === name).length;
    assert.deepEqual([r.value, count("open-prs"), count("in-queue"), count("ready"), count("queue"), count("sibling-queued")], ["queued", 1, 1, 0, 0, 0]);
    let listings = 0;
    const memo = orderMemo({ openPrOf: { all: () => (++listings, []) }, listed: Object.values(ranked({ 2: "P1", 40: "P2" })) });
    assert.deepEqual([await memo.siblings(2), listings], [null, 0]);
  });
});

test("#1830: the tick asks once for missing P0s, skips unowned PRs and uses its own later dequeue", async () => {
  const open = [40, 50, 60, 70].map((issue) => ({ issue, pr: prFor(issue) }));
  const listed = Object.values(ranked({ 2: "P1", 40: "P0", 50: "P0", 60: "P0" }));
  const states = new Map([[41, { number: 41, state: "OPEN", headRefOid: sha("4"), isInMergeQueue: true }]]);
  const done = { 40: [{ action: "merge" }, { how: "not-recorded" }] };
  const memo = orderMemo({ openPrOf: { all: () => open }, listed, states, done });
  assert.deepEqual(memo.passes(listed).map((i) => i.number), [40, 50, 60, 2]);
  assert.equal(await memo.siblings(40), null);
  assert.deepEqual((await memo.siblings(2)).numbers, [51, 61]);
  assert.equal(await memo.siblings(2), null);
  assert.equal((await memo.openPrs(true))[0].queued, true);
  done[40] = [{ action: "merge" }, { how: "held" }];
  done[50] = [{ action: "merge" }, { how: "queued", report: { prHead: sha("9") } }];
  const [held, added] = await memo.openPrs(true);
  assert.deepEqual([held.queued, added.queued, added.pr.head.sha], [false, true, sha("9")]);
});

test("#1713: a PR waits for none of a lower priority that is at work, in review or being fixed, though that one was ready first; the lower one waits for it, and still goes first when it can merge now", async () => {
  await asSelf(async () => {
    const at = (n, kind, comments, more = {}) => order(n, { open: [40, 50], issues: ranked({ 40: "P1", 50: "P0" }), comments, ...more }, { kind });
    for (const action of ["work", "review"]) assert.equal(await at(50, "rebase", { 40: [noteOf(40), leaseOf_(40, LIVE, action)] }), null, action);
    assert.equal(await at(50, "rebase", { 40: [noteOf(40, { kind: "rebasing" })] }), null, "a rebase of its own due");
    // Merging, or in the queue: it goes into the P0's one rebase. A finished P0 waits for neither.
    assert.deepEqual([holder(await at(50, "rebase", { 40: [noteOf(40)] })), holder(await at(50, "rebase", { 40: [] }, { queued: [41] })), await at(50, "merge", { 40: [noteOf(40)] })], [[40, "conflict"], [40, "conflict"], null]);
    // The P1 waits, to merge or for its rebase, only while the P0 can merge now.
    assert.deepEqual([holder(await at(40, "rebase", { 50: [noteOf(50)] })), await at(40, "rebase", { 50: [noteOf(50, { kind: "rebasing" })] })], [[50, "conflict"], null]);
    assert.equal((await at(40, "merge", { 50: [noteOf(50)] })).priority.join(), "0,1");
    assert.deepEqual([holder(await at(40, "merge", { 50: [noteOf(50)] })), await at(40, "merge", { 50: [noteOf(50, { kind: "rebasing" })] })], [[50, "conflict"], null]);
    // Up-to-date branches required, no queue: the turn is the P0's, unless it cannot merge now.
    const turn = (of50) => order(40, { open: [40, 50], issues: ranked({ 40: "P1", 50: "P0" }), comments: { 50: of50 } }, { turns: true });
    assert.deepEqual([holder(await turn([noteOf(50)])), await turn([noteOf(50), leaseOf_(50, LIVE)])], [[50, "turn"], null]);
  });
});

test("#1713: three finished PRs that conflict in a chain with mixed priorities wait one way: each for the higher one it conflicts with, the highest for none", async () => {
  await asSelf(async () => {
    const trial = [[sha("4"), sha("5"), ["a.mjs"]], [sha("5"), sha("6"), ["b.json"]]];
    const comments = Object.fromEntries([40, 50, 60].map((n) => [n, [noteOf(n)]]));
    const waits = async (priorities) => Promise.all([40, 50, 60].map(async (n) => (await order(n, { open: [40, 50, 60], trial, comments, issues: ranked(priorities) }))?.on ?? null));
    assert.deepEqual([await waits({ 40: "P2", 50: "P1", 60: "P0" }), await waits({ 40: "P1", 50: "P0", 60: "P1" })], [[50, 60, null], [50, null, 50]]);
    // No priority label comes last, as in the start order; equal ones go by which was ready first.
    assert.deepEqual([await waits({ 40: null, 50: "P2", 60: null }), await waits({ 40: "P2", 50: "P2", 60: "P2" })], [[50, null, 50], [null, 40, 50]]);
  });
});

test("#1713: a priority changed between two passes leaves no two PRs waiting on each other, and a sibling whose labels are unread holds nothing", async () => {
  await asSelf(async () => {
    // 50's pass read both as P1 and waits for 40, ready first; 40's reads 50 as P0 since.
    const at40 = (kind, waited) => order(40, { open: [40, 50], issues: ranked({ 40: "P1", 50: "P0" }), comments: { 50: [waitNote(50, waited, 40)] } }, { kind });
    assert.deepEqual([await at40("rebase", "rebasewait"), await at40("merge", "mergewait")], [null, null]);
    // 40, ready first and merging, with its labels unread: ahead of nothing.
    const unread = (s) => (s.read === "sibling" && s.n === 40 ? Promise.reject(new Error("HTTP 502")) : world({ open: [40, 50] })(s));
    assert.equal((await stepsOf(orderSteps({ issue: 50, prNumber: 51, head: sha("5"), now: NOW, tends: tendedHere }), unread)).value, null);
  });
});

test("#1713: the merge pass takes its own priority from the issue it read, and a tick reads no issue its listing does not have", async () => {
  await asSelf(async () => {
    const pass = (labels) => mergeOf({ tends: tendedHere }, {
      issue: issueFor(2, { labels }),
      "open-prs": [[{ issue: 40, pr: prFor(40) }]],
      ready: (s) => T(s.pr === 12 ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z"),
      sibling: (s) => (s.n === 40 ? issueFor(40, { labels: ["P1"] }) : Promise.reject(new Error("its own issue, read again"))),
      "sibling-comments": [[noteOf(40)]],
      trial: { conflict: true, files: [] },
    });
    assert.deepEqual([(await pass(["P2"])).value, (await pass(["P1"])).value], ["order-wait", "queued"]);
  });
  // No repository to call: a read would throw.
  assert.equal(await orderIO(null, {}, { trials: null, memo: { issue: () => undefined } })({ read: "sibling", n: 9 }), null);
});

test("#1800: siblings are read together, and one of lower priority is never asked when it was ready", async () => {
  const issues = { 40: issueFor(40, { labels: ["P1"] }), 50: issueFor(50, { labels: ["P0"] }), 60: issueFor(60, { labels: ["P1"] }), 70: issueFor(70, { labels: ["P2"] }) };
  const readyOf = async (kind) => (await stepsOf(orderSteps({ issue: 40, prNumber: SIBLINGS[40].pr, head: SIBLINGS[40].head, kind, now: NOW, tends: tendedHere }), world({ issues }))).asked.filter((s) => s.read === "ready").map((s) => s.issue).sort();
  assert.deepEqual(await readyOf("merge"), [40, 50, 60]);
  assert.deepEqual(await readyOf("rebase"), [50, 60, 70]);
  // Each read is held until six are under way: the next starts only as one ends.
  const under = [];
  let most = 0;
  const all = stepsOf(
    (function* () {
      return yield { all: [1, 2, 3, 4, 5, 6, 7, 8] };
    })(),
    (n) =>
      new Promise((resolve, reject) => {
        under.push(() => (n === 3 ? reject(new Error("unread")) : resolve(n * 10)));
        most = Math.max(most, under.length);
        if (n >= 6) for (const end of under.splice(0)) end();
      }),
  );
  assert.deepEqual([(await all).value.map((r) => r.value ?? r.error.message), most], [[10, 20, "unread", 40, 50, 60, 70, 80], 6]);
});
