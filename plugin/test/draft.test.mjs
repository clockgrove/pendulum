// Draft Objectives (#204): an issue with `pendulum:draft` is never run, on any route, even with `pendulum:objective` on
// it too: no dispatch, no claim, no spend. Removing Draft starts an admitted Objective and keeps its identity. The
// dispatcher's split and start check (draftSplit, startSteps), the merge pass's steps and the Draft fence
// (draftActivationHold) are driven with GitHub's data as plain values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DRAFT_ACTIVATION_REFUSED, DRAFT_LABEL, DRAFT_REMOVAL_UNREAD, RESTART_LABEL, draftActivationHold, goTrust, isDraft, labelVouches, requeuedIn, restartMarker, restartRecord, stopCause, stopText, watchObjective } from "../scripts/lib/stop.mjs";
import { selectReady, setSelf } from "../scripts/lib/logic.mjs";
import { draftSplit, startSteps } from "../scripts/dispatch.mjs";
import { watchedIssue } from "../scripts/lib/github.mjs";
import { mergeSteps } from "../scripts/lib/session.mjs";
import { inOrder, stepsOf } from "./fixtures/steps.mjs";

const REPO = { owner: "acme", name: "app", full: "acme/app" };
const SCRIPTS = join(import.meta.dirname, "..", "scripts");
const OBJ = "pendulum:objective";
const issue = (labels, state = "open", number = 7, extra = {}) => ({ number, state, labels: labels.map((name) => ({ name })), body: "", updated_at: new Date().toISOString(), user: { login: "maintainer" }, ...extra });

test("#1688: a stage's one watch query gives the stop REST's reads of its issue and blockers give; an answer not whole gives none", () => {
  const page = (nodes, totalCount = nodes.length) => ({ totalCount, nodes });
  const blocker = (state) => ({ number: 3, state, repository: { nameWithOwner: "acme/lib" } });
  const node = (more = {}) => ({ number: 7, state: "OPEN", updatedAt: "2026-12-25T09:00:00Z", comments: { totalCount: 4 }, labels: page([{ name: OBJ }]), blockedBy: page([blocker("CLOSED")]), ...more });
  const cause = (more) => stopCause(watchedIssue(node(more)), OBJ);
  assert.deepEqual([cause(), cause({ state: "CLOSED" }), cause({ labels: page([{ name: OBJ }, { name: DRAFT_LABEL }]) }), cause({ labels: page([]) }), cause({ blockedBy: page([blocker("OPEN")]) })], [null, "closed", "draft", "unlabeled", "blocked"]);
  // What the stage's kept comments are judged by (github.mjs noteIssueRead).
  const { comments, updated_at } = watchedIssue(node());
  assert.deepEqual([comments, updated_at], [4, "2026-12-25T09:00:00Z"]);
  assert.deepEqual([null, node({ blockedBy: page([null]) }), node({ blockedBy: page([], 1) }), node({ labels: page([null]) })].map(watchedIssue), [null, null, null, null]);
});

test("stopCause: a draft never runs, its Objective label on or not, and a draft label wins over a restart; closed is still closed", () => {
  assert.equal(stopCause(issue([OBJ, DRAFT_LABEL]), OBJ), "draft", "both labels: a draft");
  assert.equal(stopCause(issue([DRAFT_LABEL]), OBJ), "draft");
  assert.equal(stopCause(issue([OBJ, DRAFT_LABEL, RESTART_LABEL]), OBJ), "draft", "a restart waits until the draft is started");
  assert.equal(stopCause(issue([OBJ, DRAFT_LABEL], "closed"), OBJ), "closed");
  assert.equal(stopCause({ state: "open", labels: [OBJ, DRAFT_LABEL] }, OBJ), "draft", "labels as names");
  assert.equal(stopCause(issue([OBJ]), OBJ), null, "started: runs");
  assert.ok(isDraft(issue([DRAFT_LABEL])) && !isDraft(issue([OBJ])));
  assert.equal(stopText("draft"), "`pendulum:draft` was applied", "no brackets inside the exit line's own: exit: stopped (`pendulum:draft` was applied)");
});

test("a running stage stops when its Objective is made a draft", { timeout: 5000 }, async () => {
  const seen = [];
  await new Promise((done) => {
    const reads = [issue([OBJ]), issue([OBJ, DRAFT_LABEL])];
    let i = 0;
    watchObjective({ read: async () => reads[Math.min(i++, 1)], label: OBJ, everyMs: 5, onStop: (cause) => (seen.push(cause), setTimeout(done, 20)) });
  });
  assert.deepEqual(seen, ["draft"]);
});

/** Who can push here (labelVouches given GitHub's permission for each login): the maintainer only. */
const PERMISSIONS = { maintainer: "write", triager: "triage" };
const vouch = async (actor) => labelVouches(actor, PERMISSIONS[actor?.login] ?? "read");
/** startSteps on #7, an Objective, over its timeline `events`, its go checked as the dispatcher checks it (goTrust). */
const start = (events) => stepsOf(startSteps(7, events, { label: OBJ, issue: issue([OBJ]) }), (s) => (s.trust ? goTrust(events, 7, vouch)(s.trust.actor ?? null, s.trust) : undefined));

test("dispatcher: a draft is never picked or restarted, even beside pendulum:objective, and says why; what it blocks stays blocked", () => {
  // #7 a draft that also carries the Objective label (and a restart); #8 a plain Objective; #9 an Objective blocked by #7.
  const listed = [issue([OBJ, DRAFT_LABEL, RESTART_LABEL], "open", 7), issue([OBJ], "open", 8), issue([OBJ], "open", 9, { blockedBy: [{ number: 7, state: "open" }] })];
  const split = draftSplit(listed, OBJ, { routes: () => true });
  assert.deepEqual(split.drafts, [7]);
  assert.deepEqual(split.issues.map((i) => i.number), [8, 9], "no pass sees the draft, its restart included");
  assert.match(split.draftSkips.find((x) => x.number === 7)?.reason ?? "", /draft/);
  const picked = selectReady({ issues: split.issues, maxConcurrent: 5, dailyUsd: 100 });
  assert.deepEqual(picked.ready, [8]);
  assert.match(picked.skipped.find((x) => x.number === 9)?.reason ?? "", /blocked by #7/, "an Objective a draft blocks is not freed by it");
  // Named by hand (workflow_dispatch with the issue): still a draft, said once; another route's draft is not this one's to name.
  assert.deepEqual(draftSplit(listed, OBJ, { named: 7, routes: () => true }).draftSkips.map((x) => x.number), [7]);
  assert.deepEqual(draftSplit(listed, OBJ, { named: 8, routes: () => true }).draftSkips, []);
  assert.deepEqual(draftSplit(listed, OBJ, { routes: () => false }).draftSkips, []);
});

test("dispatcher waits for the Draft removal event and starts with Objective identity retained", async () => {
  const actor = { login: "maintainer", type: "User" };
  const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const record = (event, name, created_at) => ({ event, label: { name }, actor, created_at });
  // The issue listing already shows Draft off. Its timeline still shows the issue as held for editing.
  const timeline = [record("labeled", OBJ, at(3)), record("labeled", DRAFT_LABEL, at(2))];
  const unread = await start(timeline);
  assert.match(unread.value, /Draft removal is not yet visible/);
  assert.deepEqual(unread.asked, [{ retry: "#7's Draft removal" }]);
  timeline.push(record("unlabeled", DRAFT_LABEL, at(1)));
  const ready = await start(timeline);
  assert.equal(ready.value, null);
  assert.deepEqual(ready.asked.map((s) => Object.keys(s)[0]), ["trust"], "started as it is: nothing written");
  // No timeline: who started it is unread, next tick.
  assert.match((await start(null)).value, /unread/);
});

test("a Draft application GitHub recorded after its removal in the same second starts the Objective (scratch-4#75)", async () => {
  const actor = { login: "maintainer", type: "User" };
  const record = (id, event, name, created_at) => ({ id, event, label: { name }, actor, created_at });
  const timeline = [record(1, "labeled", OBJ, "2026-12-10T23:11:24Z"), record(2, "unlabeled", DRAFT_LABEL, "2026-12-10T23:11:25Z"), record(3, "labeled", DRAFT_LABEL, "2026-12-10T23:11:25Z")];
  const ready = await start(timeline);
  assert.equal(ready.value, null);
  assert.deepEqual(ready.asked.map((s) => Object.keys(s)[0]), ["trust"]);
});

test("a creation's Draft application GitHub stamped a second after its removal starts the Objective at that removal (clockgrove#1626)", async () => {
  const actor = { login: "maintainer", type: "User" };
  const record = (id, event, name, created_at) => ({ id, event, label: { name }, actor, created_at });
  const removal = record(2, "unlabeled", DRAFT_LABEL, "2026-12-19T06:59:02Z");
  const ready = await start([record(1, "labeled", OBJ, "2026-12-19T06:59:02Z"), removal, record(3, "labeled", DRAFT_LABEL, "2026-12-19T06:59:03Z")]);
  assert.equal(ready.value, null);
  assert.deepEqual(ready.asked, [{ trust: removal }]);
});

test("an earlier restart in the same second never authorizes a Draft release", async () => {
  const at = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  const maintainer = { login: "maintainer", type: "User" };
  const triager = { login: "triager", type: "User" };
  const release = { id: 13, event: "unlabeled", label: { name: DRAFT_LABEL }, created_at: at, actor: triager };
  const timeline = [
    { id: 10, event: "labeled", label: { name: OBJ }, created_at: at, actor: maintainer },
    { id: 11, event: "commented", created_at: at, actor: { login: "pendulum-app[bot]", type: "Bot" }, body: `${restartMarker(7, at)}\n${restartRecord({ issue: 7, at })}` },
    { ...release, id: 12, event: "labeled", actor: maintainer },
    release,
  ];
  setSelf("pendulum-app[bot]");
  try {
    const queued = await start(timeline);
    assert.match(queued.value, /started by triager/);
    assert.deepEqual(queued.asked.at(-1), { refuse: { at, id: 13, actor: triager, draft: true } }, "one note on the refused go");
    // Named by hand: the Draft fence.
    assert.equal(await draftActivationHold(timeline, 7, OBJ, vouch), DRAFT_ACTIVATION_REFUSED);

    timeline.push({ ...timeline[2], id: 14 }, { ...release, id: 15, actor: maintainer });
    assert.equal((await start(timeline)).value, null);
    assert.equal(await draftActivationHold(timeline, 7, OBJ, vouch), null);
  } finally {
    setSelf(null);
  }
});

test("merge and cloud review wait for a visible and authorized Draft removal", async () => {
  const actor = { login: "maintainer", type: "User" };
  const timeline = [
    { event: "labeled", label: { name: OBJ }, created_at: "2026-10-10T10:00:00Z", actor },
    { event: "labeled", label: { name: DRAFT_LABEL }, created_at: "2026-10-10T10:10:00Z", actor },
  ];
  const removeDraft = (minute, by) => ({ event: "unlabeled", label: { name: DRAFT_LABEL }, created_at: `2026-10-10T10:${minute}:00Z`, actor: by });
  const hold = () => draftActivationHold(timeline, 7, OBJ, vouch);
  // The merge pass's steps with the fence's answer (stop.mjs readDraftActivationHold over the timeline it read).
  const merge = async () => (await stepsOf(mergeSteps({ issue: 7, prNumber: 70, queue: false, objectiveLabel: OBJ }), inOrder({ pr: { number: 70, state: "open", draft: false, mergeable_state: "clean" }, issue: issue([OBJ, "pendulum:in-review"]), timeline: [timeline], "draft-hold": (s) => draftActivationHold(s.events, 7, OBJ, vouch), recorded: null }, (s) => s.read ?? s.write))).value;
  setSelf("pendulum-app[bot]");
  try {
    assert.equal(await hold(), DRAFT_REMOVAL_UNREAD);
    assert.equal(await merge(), "pending");
    timeline.push(removeDraft(11, { login: "triager", type: "User" }));
    assert.equal(await hold(), DRAFT_ACTIVATION_REFUSED);
    assert.equal(await merge(), "pending");
    assert.equal(await draftActivationHold(timeline, 7, OBJ, async () => "unread"), "the Objective's Draft activation permission could not be checked");
    timeline.push({ ...timeline[1], created_at: "2026-10-10T10:12:00Z" }, removeDraft(13, actor));
    assert.equal(await hold(), null);
    assert.equal(await merge(), "not-recorded", "an authorized removal passes Draft admission to normal merge validation");
    assert.equal(await draftActivationHold(null, 7, OBJ, vouch), "the Objective's activation timeline could not be read");
    assert.equal(await draftActivationHold([], 7, OBJ, vouch), null, "no Draft event: the existing admission rules");
  } finally {
    setSelf(null);
  }
});

test("local mode: `pendulum run` refuses a draft before any claim; a draft is neither resumed nor reviewed", async () => {
  const { Local } = await import("../scripts/local.mjs");
  const ws = mkdtempSync(join(tmpdir(), "draft-ws-"));
  const claimed = [];
  const loop = Object.assign(Object.create(Local.prototype), { repo: REPO, repoFull: "acme/app", opts: { token: "t" }, wf: {}, holder: "this-loop", baseEnv: () => ({ PENDULUM_LOCAL_ALL: "1" }), reapHere: () => {}, ws: () => ws, reviewIssueOf: async () => 7, withLease: async (n) => (claimed.push(n), { exit: "delivered" }) });
  const gh = { getIssue: async () => issue([OBJ, DRAFT_LABEL]), findPr: async () => null, timelineOf: async () => assert.fail("a draft's timeline is never read") };
  await assert.rejects(loop.runIssue(7, { gh, waitMs: 1 }), /#7 is a draft \(pendulum:draft\), which Pendulum never runs; start it first/);
  assert.deepEqual(claimed, [], "no claim is taken");
  // Neither resumed nor reviewed: stopCause "draft" (pendingReview, pausedHere; stop.test.mjs).
  assert.equal(stopCause(issue([OBJ, DRAFT_LABEL, "pendulum:running"]), OBJ), "draft");
});

test("a Blocked or Question Objective made a draft and started by taking the draft label off counts as re-applied, so the dispatcher queues it again", async () => {
  const at = (m) => `2031-03-02T0${m}:00:00Z`;
  const ev = (event, name, t) => ({ event, label: { name }, actor: { login: "maintainer", type: "User" }, created_at: t });
  // The Block's or Question's exit record is written as its state is drawn: here the label's event gives its time.
  const run = async (events) => (await requeuedIn(events, OBJ, async () => true, events.findLast((e) => /^pendulum:(blocked|question)$/.test(e.label.name))?.created_at)).requeued;
  for (const state of ["pendulum:blocked", "pendulum:question"]) {
    const base = [ev("labeled", OBJ, at(1)), ev("labeled", "pendulum:running", at(2)), ev("labeled", state, at(3)), ev("labeled", DRAFT_LABEL, at(4))];
    assert.equal(await run([...base, ev("unlabeled", DRAFT_LABEL, at(5))]), true, `${state}: started`);
    assert.equal(await run(base), false, `${state}: still a draft`);
  }
  // A draft removal from before the Block is no restart of the Blocked run.
  assert.equal(await run([ev("labeled", DRAFT_LABEL, at(1)), ev("labeled", OBJ, at(1)), ev("unlabeled", DRAFT_LABEL, at(2)), ev("labeled", "pendulum:blocked", at(3))]), false);
  // A Block and a maintainer's recovery can share a second (GitHub's times have no finer one): the recovery counts.
  const held = [ev("labeled", OBJ, at(1)), ev("labeled", DRAFT_LABEL, at(2))];
  assert.equal(await run([...held, ev("labeled", "pendulum:blocked", at(3)), ev("unlabeled", DRAFT_LABEL, at(3))]), true);
});
