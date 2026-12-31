// reconcile (lib/reconcile.mjs) decides an Objective's state and next action from plain facts: every pass asks it, so
// these cases are the whole decision, with no GitHub in them. The lease and the exit records are read from comments
// given as plain values.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEASE_MS, PROJECTION, aheadOf, aheadRefs, STATES, blockUnsaid, questionUnsaid, checksWaitOf, columnOn, prStatus, shownState, exitRecordsIn, exitsBody, checksWaitResume, closesWith, exitRecord, exitsOf, factsOf, holderOf, holds, keptAfterEdit, keptTimeline, keptOf, keptReads, keptStamp, tickGiven, lateBlockMark, leaseBody, leaseOf, leaseRenewal, leaseTake, leaseVerdict, questionReady, launchResume, ownResume, reconcile, retryLease, stageHolder, stoppedInReview, sweepReview, waitFields, writes, stageRuns } from "../scripts/lib/reconcile.mjs";
import { ledgerLine } from "../scripts/lib/ledger.mjs";
import { aheadBody, builtOnName } from "../scripts/lib/ahead.mjs";
import { exitPart } from "../scripts/lib/objective-time.mjs";
import { blockCommands, commandsDigest, commandsResume } from "../scripts/lib/commands-resume.mjs";
import { afterMerge, closeSteps, reviewBackSteps, startVerdict } from "../scripts/lib/act.mjs";
import { drive } from "../scripts/lib/steps.mjs";
import { drawn, owedWait, reviewLeased, reviewStartAt, reviewUnbegun } from "../scripts/dispatch.mjs";
import { RUN_SHOWS_MS, reviewLost } from "../scripts/lib/relaunch.mjs";
import { DONE_WINDOW_HOURS, UNJUDGED_PROGRESS, closedCardTidies, decideExit, doneTidies, exitValidation, selectReady, marker, reviewRequestOf, setSelf } from "../scripts/lib/logic.mjs";
import { reopenedIn, stopCause } from "../scripts/lib/stop.mjs";
import { blockFields, blockedBody, lateQuestion, mergeGate, mergeStepWrites } from "../scripts/lib/session.mjs";
import { mergeLeft, questionStands, readied, readyMark } from "../scripts/review.mjs";
import { mergeOf } from "./fixtures/merge-steps.mjs";
import { classicUnseen, commentChange, prUnchanged } from "../scripts/lib/github.mjs";
import { PROBE_STOP_KEY } from "../scripts/lib/probe.mjs";
import { pushLeaseSteps } from "../scripts/lib/stage.mjs";

setSelf("pendulum[bot]");
const NOW = Date.parse("2026-12-03T12:00:00Z");
const at = (min) => new Date(NOW + min * 60_000).toISOString();
const bot = { login: "pendulum[bot]", type: "Bot" };
const issue = (labels = ["pendulum:objective"], state = "open") => ({ number: 7, state, labels: labels.map((name) => ({ name })) });
const exit = (kind, min, more = {}) => ({ kind, stage: "work", at: at(min), ...more });
const open = (more = {}) => ({ number: 40, state: "open", draft: false, head: "a".repeat(40), base: "clean", mergeableState: "clean", review: false, ...more });
const merged = (number = 40) => ({ ...open({ number }), state: "merged" });
const lease = (more = {}) => ({ holder: "actions:1", route: "actions", action: "work", compares: false, since: at(-5), renewed: NOW - 60_000, expires: NOW - 60_000 + LEASE_MS, live: true, ...more });
/** A plan ledger (lib/ledger.mjs) of items `ids`, those in `booked` delivered by the PR it names. */
const ledger = (ids, booked = {}) => ({ items: ids.map((id) => ({ id, text: `item ${id}`, acceptance: ["1"], ...(booked[id] ? { pr: booked[id] } : {}) })), revisions: [], proofs: [{ entry: "1", by: "diff" }] });
/** Facts as a pass assembles them: an open Objective with nothing else (a plan ledger with nothing open), plus what the case says. */
const facts = (more = {}) => ({ now: NOW, issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: false }, lease: null, exits: [], ledger: ledger([]), pr: null, holder: "actions:9", go: null, answered: null, merge: null, rebase: null, queue: false, wait: null, lost: null, resume: false, autoMerge: true, maxParts: 6, pauseMs: 24 * 3600_000, ...more });
const decided = (more) => {
  const d = reconcile(facts(more));
  assert.ok(STATES.includes(d.state), `state ${d.state}`);
  assert.ok(d.why, "every decision says why");
  return d;
};
const is = (more, state, action) => {
  const d = decided(more);
  assert.deepEqual([d.state, d.action], [state, action], d.why);
  return d;
};

test("the exit records' comment shows a row a person reads for each record, in the Objective's zone, and its hidden line stays the record", () => {
  // pendulum-bench-1215-0548-530-happy-path #1: its records were hidden lines alone, so the comment read as empty.
  const records = [
    { kind: "delivered", stage: "work", at: "2026-12-15T05:50:58Z", pr: 2, delivers: ["i1"] },
    { kind: "waiting", stage: "review", at: "2026-12-15T05:51:57Z", pr: 2, event: "checks", on: "233afad" },
    { kind: "finished", stage: "dispatch", at: "2026-12-15T05:53:24.032Z", reason: "finished" },
  ];
  const env = { PENDULUM_TIME_ZONE: "America/Los_Angeles" };
  const body = exitsBody(1, records, { env });
  assert.deepEqual(exitRecordsIn(body), records);
  assert.equal(body, [
    `<!-- pendulum:1:exits -->\n<!-- pendulum:exits ${JSON.stringify(records)} -->`,
    "How each stage of this Objective ended, the newest last. Pendulum decides what happens next from these records and the PR, by one rule on every route.",
    "",
    "| When | Stage | Ended |", "| :-- | :-- | :-- |", "| Dec 14, 9:50:58 PM PST | Work | delivered, PR #2 |", "| Dec 14, 9:51:57 PM PST | Review | waiting (checks), PR #2 |", "| Dec 14, 9:53:24 PM PST | Dispatch | finished |"].join("\n"));
  // An Objective that names its own zone has its table in that zone, whichever process writes it (#1261 review).
  const berlin = exitsBody(1, records, { env, body: "<!-- pendulum:tz Europe/Berlin -->\nThe goal." });
  assert.equal(berlin.split("\n").at(-1), "| Dec 15, 6:53:24 AM GMT+1 | Dispatch | finished |");
});

test("every state has a projection: its label and its board column, and only reconcile's writing actions take the lease", () => {
  for (const s of STATES) assert.ok(PROJECTION[s].column);
  assert.equal(PROJECTION.Question.column, "In review");
  assert.equal(PROJECTION.Queued.label, null);
  assert.ok(writes("merge") && writes("block") && !writes("wait") && !writes("nothing"));
});

test("Queued: an Objective no stage has run starts its work; a draft or one whose label is off starts nothing", () => {
  is({}, "Queued", "start work");
  is({ issue: { ...facts().issue, draft: true } }, "Queued", "nothing");
  is({ issue: { ...facts().issue, objective: false } }, "Queued", "nothing");
});

test("Running: another pass's live lease for work holds the Objective, and this pass waits for its release", () => {
  const d = is({ lease: lease() }, "Running", "wait");
  assert.equal(d.event, "lease");
  // This pass's own work stage, no exit record yet: nothing to decide.
  is({ lease: lease({ holder: "actions:9" }) }, "Running", "nothing");
  // A pick's lease the work job adopts (the same run): the job starts its work under it.
  is({ lease: lease({ holder: "actions:9", action: "start work" }) }, "Running", "start work");
});

test("In review: a delivered PR's review is owed while its review label is on; reviewed, it merges, closing the Objective", () => {
  is({ exits: [exit("delivered", -10, { pr: 40 })], pr: open({ review: true }) }, "In review", "start review");
  const d = is({ exits: [exit("delivered", -10, { pr: 40, stage: "review" })], pr: open() }, "In review", "merge");
  assert.equal(d.closes, true);
  is({ exits: [exit("delivered", -10, { pr: 40, stage: "review" })], pr: open(), autoMerge: false }, "In review", "nothing");
  is({ exits: [exit("delivered", -10, { pr: 40 })], pr: open({ draft: true }) }, "In review", "wait");
});

test("#1729: an Objective built ahead on its blocker's PR is not held by that blocker: its draft PR waits for it, and its own commits go onto the default branch once every blocker has closed", () => {
  const record = { phase: "built", on: 3, pr: 30, head: "b".repeat(40) };
  const comments = [{ id: 1, user: bot, created_at: at(-20), body: aheadBody(7, record) }];
  const ahead = aheadOf(comments, 7);
  assert.deepEqual(ahead, { ...record, how: null, commentId: 1 });
  // What its branch may be built on: every record's head and pull request; a record whose author cannot be checked is no answer.
  const second = { id: 2, user: bot, created_at: at(-19), body: aheadBody(7, { ...record, phase: "dropped", head: "c".repeat(40) }) };
  assert.deepEqual(aheadRefs([...comments, second], 7), { heads: [record.head, "c".repeat(40)], prs: [30], unread: false });
  assert.deepEqual(aheadRefs([{ ...comments[0], user: { login: "dev", type: "User" } }], 7, { writersKnown: false }), { heads: [], prs: [], unread: true });
  const blocked = (names, more) => ({ ...more, ahead, issue: { ...facts().issue, blocked: names } });
  const lost = { relaunch: true };
  // Its work stage, lost while the blocker is open, is relaunched; under any other open blocker it is held.
  const running = { exits: [], lease: lease({ live: false }), lost };
  assert.equal(is(blocked(["#3"], running), "Running", "start work").state, "Running");
  is(blocked(["#3", "#4"], running), "Queued", "hold");
  is({ ...running, issue: { ...facts().issue, blocked: ["#3"] } }, "Queued", "hold");
  // The stage's end: a wait that holds no slot and shows its own label, while any blocker is open.
  const built = { exits: [exit("waiting", -9, { pr: 40, event: "blocker", on: "#3" })], pr: open({ draft: true }) };
  const waits = is(blocked(["#3"], built), "In review", "wait");
  assert.equal(waits.event, "blocker");
  assert.equal(prStatus(facts(blocked(["#3"], built)), waits), "pendulum:built-ahead");
  // That PR marked ready with the blocker open could merge the blocker's change with its own: held, as any other.
  is(blocked(["#3"], { ...built, pr: open() }), "Queued", "hold");
  // Every blocker closed: its commits go onto the default branch, as a send-back that counts toward no limit.
  const restack = is(blocked([], built), "In review", "send back");
  assert.deepEqual([restack.stage, restack.restack], ["work", true]);
  // Blockers counted and not read are unknown, never none.
  is({ ...blocked([], built), issue: { ...facts().issue, blocked: [], blockersUnread: 1 } }, "In review", "wait");
  // A second blocker added while it waits holds nothing more: its draft waits for both, and its work is not built again.
  assert.equal(is(blocked(["#3", "#4"], built), "In review", "wait").event, "blocker");
  // The hold of a ready mark leaves a `stopped` record: the wait goes on from it, to the same restack, with no new pass.
  const held = { exits: [...built.exits, exit("stopped", -8, { pr: 40 })], pr: open({ draft: true }) };
  assert.equal(is(blocked(["#3"], held), "In review", "wait").event, "blocker");
  assert.equal(is(blocked([], held), "In review", "send back").restack, true);
  // A person's go after that stop is theirs: its work starts.
  is(blocked([], { ...held, go: at(-1) }), "Queued", "start work");
  // The stage itself stops on any blocker but the one it is built on.
  const live = { number: 7, state: "open", labels: [{ name: "pendulum:objective" }], blockedBy: [{ number: 3, state: "open", repo: null }] };
  assert.equal(stopCause(live, "pendulum:objective"), "blocked");
  assert.equal(stopCause(live, "pendulum:objective", { ahead: builtOnName(ahead) }), null);
  assert.equal(stopCause({ ...live, blockedBy: [...live.blockedBy, { number: 4, state: "open", repo: null }] }, "pendulum:objective", { ahead: "#3" }), "blocked");
  // The wait is time blocked, not time on hold.
  assert.equal(exitPart(built.exits[0]), "blockedBy");
});

test("#1467: a blocker added to an Objective in review holds it: nothing merges or starts, and it goes on from its PR once the blocker closes", () => {
  // threejs #96: in review with its PR open when the issue that proves one of its entries became its blocker.
  const reviewed = { exits: [exit("delivered", -9, { pr: 40 }), exit("delivered", -5, { stage: "review", pr: 40 })], pr: open() };
  is(reviewed, "In review", "merge");
  const blockedBy = (state) => ({ number: 7, labels: [], issue_dependencies_summary: { total_blocked_by: 1 }, blockedBy: [{ number: 3, state, repo: null }] });
  const blocked = (more) => ({ ...more, issue: { ...facts().issue, blocked: ["#3"] } });
  const picks = (decision, listed) => selectReady({ issues: [listed], statuses: { 7: decision.state }, maxConcurrent: 2 }).ready;
  // Held, whether its review is done or owed: a write, so made under the lease, and no stage is picked meanwhile.
  for (const pr of [open(), open({ review: true })]) {
    const held = is(blocked({ ...reviewed, pr }), "Queued", "hold");
    assert.ok(writes(held.action));
    assert.deepEqual(picks(held, blockedBy("open")), []);
    assert.equal(shownState(held, blockedBy("open")), "Waiting");
  }
  // The hold on record (its PR a draft): still nothing starts while the blocker is open; closed, its work is picked
  // again, on the branch and the PR it has.
  const after = { exits: [...reviewed.exits, exit("stopped", -1, { stage: "dispatch", pr: 40 })], pr: open({ draft: true }) };
  const waits = is(blocked(after), "Queued", "start work");
  assert.deepEqual(picks(waits, blockedBy("open")), []);
  assert.deepEqual(picks(is(after, "Queued", "start work"), blockedBy("closed")), [7]);
  // A hold on record whose PR is still ready is tidied again; a PR a person closed unmerged is left to them.
  is(blocked({ ...after, pr: open() }), "Queued", "hold");
  is(blocked({ ...reviewed, pr: open({ state: "closed" }) }), "In review", "wait");
});

test("#1706: an Objective stopped in review goes back to its review when resumed, and to a worker when anything needs one or could not be read", async () => {
  const label = (event, min, name = "pendulum:draft") => ({ event, created_at: at(min), label: { name } });
  const events = [label("unlabeled", -60), label("labeled", -6), label("unlabeled", -2)];
  const good = { drafted: { at: at(-5), own: true }, pr: { state: "open", mergeable: true, head: { sha: "a".repeat(40) } }, edited: at(-60), threads: [{ resolved: true }, { resolved: false, noFinding: true }], checks: { failed: [] } };
  const delivered = [exit("delivered", -30, { pr: 40 })];
  const stopped = [...delivered, exit("stopped", -5, { stage: "review", pr: 40 })];
  // True: its review; false: a worker.
  const back = async (exits, { go = null, timeline = events, ...read } = {}) => {
    const f = facts({ exits, go, pr: open({ draft: true }) });
    const was = stoppedInReview(f, is(f, "Queued", "start work"));
    return !!was && (await drive(reviewBackSteps({ was, events: timeline, label: "pendulum:objective" }), (s) => ({ ...good, ...read })[s.read] ?? null)) === null;
  };
  // Its review stage ran as the stop came; or none did, its review delivered or waiting, and the go is read instead.
  assert.equal(await back(stopped), true);
  assert.equal(await back([...delivered, exit("delivered", -20, { stage: "review", pr: 40 })], { go: at(-2) }), true);
  assert.equal(await back([...delivered, exit("waiting", -20, { stage: "review", pr: 40, event: "checks" })], { go: at(-2) }), true);
  assert.equal(await back(stopped, { edited: null }), true, "never edited");
  // `pendulum stop` drafted the PR as the person who ran it, before Pendulum did.
  const stoppedBy = (login) => events.map((e) => ({ ...e, actor: { login } }));
  assert.equal(await back(stopped, { drafted: { at: at(-5), own: false, actor: "bo" }, timeline: stoppedBy("bo") }), true);
  // The record it leaves starts the review, with its PR ready.
  is({ exits: [...stopped, exit("waiting", -1, { stage: "review", pr: 40, event: "resume", until: at(-1) })], pr: open({ review: true }) }, "In review", "start review");
  // Never delivered, or its Question still open.
  assert.equal(await back([exit("blocked", -30, { pr: 40 })], { go: at(-2) }), false);
  assert.equal(await back([exit("stopped", -5)]), false);
  assert.equal(await back([...delivered, exit("stopped", -5)]), false, "a rebase stage");
  assert.equal(await back([exit("question", -30, { stage: "review", pr: 40, form: "pr" }), exit("delivered", -20, { pr: 40, rebase: true }), exit("stopped", -5, { stage: "review", pr: 40 })]), false);
  // Held for a blocker, by its review stage or by the dispatcher; or stopped by a person too.
  assert.equal(await back(stopped, { timeline: events.slice(0, 1) }), false);
  assert.equal(await back([...delivered, exit("stopped", -5, { stage: "dispatch", pr: 40 })]), false);
  assert.equal(await back(stopped, { timeline: [...events, { event: "blocked_by_added", created_at: at(-10) }] }), false);
  const worker = {
    "a conflict": { pr: { ...good.pr, mergeable: false } },
    "a merge GitHub has not worked out": { pr: { ...good.pr, mergeable: null } },
    "an open thread": { threads: [{ resolved: false }] },
    "a failing check": { checks: { failed: [{ name: "ci" }] } },
    "its body edited since": { edited: at(-3) },
    "its title edited since": { timeline: [...events, { event: "renamed", created_at: at(-3) }] },
    "another person's draft": { drafted: { at: at(-5), own: false, actor: "ann" }, timeline: stoppedBy("bo") },
    "a draft and a stop with no names": { drafted: { at: at(-5), own: false, actor: null } },
    "the stopper's draft from before the stop": { drafted: { at: at(-10), own: false, actor: "bo" }, timeline: stoppedBy("bo") },
    "a draft from before the stop": { drafted: { at: at(-10), own: true } },
  };
  for (const [what, read] of Object.entries(worker)) assert.equal(await back(stopped, read), false, what);
  // A read that fails is never taken as good.
  for (const what of Object.keys(good)) {
    const was = stopped[0];
    assert.notEqual(await drive(reviewBackSteps({ was, events, label: "pendulum:objective" }), (s) => (s.read === what ? Promise.reject(new Error("502")) : good[s.read])), null, what);
  }
  assert.notEqual(await drive(reviewBackSteps({ was: stopped[0], events: null, label: "pendulum:objective" }), (s) => good[s.read]), null);
});

test("#1866: a built-ahead draft keeps waiting on named blockers when another is unseen", () => {
  const issue = { ...facts().issue, blocked: ["#3", "#4"], blockersUnread: 1 };
  const d = decided({ issue, ahead: { phase: "built", on: 3 }, exits: [exit("waiting", -5, { pr: 40, event: "blocker", on: "#3" })], pr: open({ draft: true }) });
  assert.deepEqual([d.action, d.event], ["wait", "blocker"]);
});

test("#1866: a short relation list holds both merge decisions and a restack, without stopping work", () => {
  const listed = { ...issue(), issue_dependencies_summary: { total_blocked_by: 1 }, blockedBy: [] };
  const read = factsOf({ issue: listed, comments: [], now: NOW, maxParts: 6 }).issue;
  const reviewed = { issue: read, exits: [exit("delivered", -5, { stage: "review", pr: 40 })], pr: open() };
  const ahead = { issue: read, exits: [exit("waiting", -5, { pr: 40, event: "blocker", on: "#3" })], pr: open({ draft: true }) };
  assert.deepEqual([decided(reviewed).action, mergeGate(listed, "pendulum:objective"), decided(ahead).action, stopCause(listed, "pendulum:objective")], ["wait", "pending", "wait", null]);
});

test("#1467: a blocker GitHub counts whose relations were not read merges nothing: the merge gate answers pending, and reconcile names no merge", () => {
  const listed = (more = {}) => ({ number: 7, state: "open", labels: [{ name: "pendulum:objective" }], issue_dependencies_summary: { total_blocked_by: 1 }, ...more });
  assert.equal(mergeGate(listed(), "pendulum:objective"), "pending");
  assert.equal(mergeGate(listed({ blockedBy: [{ number: 3, state: "open", repo: null }] }), "pendulum:objective"), "stopped");
  assert.equal(mergeGate(listed({ blockedBy: [{ number: 3, state: "closed", repo: null }] }), "pendulum:objective"), null);
  const reviewed = { exits: [exit("delivered", -9, { pr: 40 }), exit("delivered", -5, { stage: "review", pr: 40 })], pr: open() };
  const d = is({ ...reviewed, issue: { ...facts().issue, blockersUnread: 1 } }, "In review", "wait");
  assert.equal(d.event, "read");
});

test("#1467: a blocker added while a stage runs stops that stage: its own read of the issue says so, and a pass waits for its lease", () => {
  // console #119: its work stage ran on after the blocker was added.
  const read = (state) => ({ number: 7, state: "open", labels: [{ name: "pendulum:objective" }], blockedBy: [{ number: 3, state, repo: null }] });
  assert.equal(stopCause(read("open"), "pendulum:objective"), "blocked");
  assert.equal(stopCause(read("closed"), "pendulum:objective"), null);
  const d = is({ lease: lease(), issue: { ...facts().issue, blocked: ["#3"] } }, "Running", "wait");
  assert.equal(d.event, "lease");
});

test("Question: one asked on the issue resumes on a maintainer's answer; one its PR asks, on the PR marked ready", () => {
  const asked = [exit("question", -10, { form: "issue" })];
  is({ exits: asked }, "Question", "nothing");
  assert.equal(is({ exits: asked, answered: at(-1) }, "Queued", "answer pass").stage, "work");
  const onPr = [exit("question", -10, { form: "pr", pr: 40, stage: "review" })];
  is({ exits: onPr, pr: open({ draft: true }) }, "Question", "nothing");
  assert.equal(is({ exits: onPr, pr: open() }, "In review", "answer pass").stage, "review");
});

test("#1471: an answered PR Question whose PR conflicts goes back to a worker for its rebase, and the review after it still answers the Question", () => {
  // GitHub starts no pull_request workflow on a conflicting PR, so no review job would start for it.
  const onPr = [exit("question", -10, { form: "pr", pr: 40, stage: "review" })];
  assert.equal(is({ exits: onPr, pr: open({ mergeableState: "dirty", base: "conflicting" }) }, "In review", "send back").stage, "work");
  const after = (more) => is({ exits: [...onPr, exit("delivered", -5, { pr: 40, ...more })], pr: open({ review: true }) }, "In review", "start review").answers;
  assert.equal(after({ rebase: true }), true);
  // A work pass a person resumed took the Question on: its delivery is reviewed, never read as the ready mark's answer.
  assert.equal(after({}), undefined);
});

test("Blocked: a Block stands until a person who can push resumes it after it", () => {
  const blocked = [exit("blocked", -10, { cause: "work", reason: "a required check is red" })];
  is({ exits: blocked }, "Blocked", "nothing");
  is({ exits: blocked, go: at(-20) }, "Blocked", "nothing");
  is({ exits: blocked, go: at(-1) }, "Queued", "start work");
});

test("#1392: a setup Block made by the repository's own command is resumed by Pendulum once per change from its digest to another, and two serves reading different settings never resume each other forever", () => {
  const block = (commands, min, more = {}) => exit("blocked", min, { stage: "setup", cause: "setup", commands, ...more });
  const resumed = (commands, min) => exit("resumed", min, { stage: "dispatch", cause: "commands", commands });
  // The same settings, an unread digest, another cause, a Block that names none, or a Block that is not the newest record: it stands.
  assert.equal(commandsResume([block("aaaa", -60)], "aaaa"), null);
  assert.equal(commandsResume([block("aaaa", -60)], null), null);
  assert.equal(commandsResume([block("aaaa", -60, { cause: "work" })], "bbbb"), null);
  assert.equal(commandsResume([exit("blocked", -60, { cause: "setup" })], "bbbb"), null);
  assert.equal(commandsResume([block("aaaa", -60), exit("stopped", -5)], "bbbb"), null);
  // The settings changed: the pass writes this record, and every reader starts the work from it with no person's go.
  const resume = commandsResume([block("aaaa", -60)], "bbbb");
  assert.deepEqual([resume.kind, resume.commands], ["resumed", "bbbb"]);
  assert.equal(is({ exits: [block("aaaa", -60), exitRecord({ ...resume, stage: "dispatch", at: at(-1) })] }, "Queued", "start work").why, resume.reason);
  // Still broken on bbbb: it waits. Reverting the bad setup to aaaa resumes it; then neither digest resumes this run again.
  const again = [block("aaaa", -60), resumed("bbbb", -30), block("bbbb", -20)];
  assert.equal(commandsResume(again, "bbbb"), null);
  is({ exits: again }, "Blocked", "nothing");
  assert.equal(commandsResume(again, "aaaa").commands, "aaaa");
  assert.equal(commandsResume([...again, resumed("aaaa", -15), block("aaaa", -10)], "bbbb"), null);
  // What the resumed stage wrote between (a delivery) makes no resume new: aaaa to bbbb was made once. Another digest's
  // Block is another pair, so a revert to bbbb from cccc resumes.
  const delivered = (min) => exit("delivered", min, { pr: 40 });
  assert.equal(commandsResume([...again, resumed("aaaa", -15), delivered(-12), block("aaaa", -10)], "bbbb"), null);
  assert.equal(commandsResume([...again, resumed("aaaa", -15), delivered(-12), block("cccc", -10)], "bbbb").commands, "bbbb");
  // Two serves, one reading aaaa and one bbbb: whichever of them runs the stage that Blocks next (the one that resumed
  // it, or the other) and whatever it delivered first, each resumes the other's Block at most once, then both wait.
  const resumesWhen = (nextBlock) => {
    const records = [block("aaaa", -60)];
    const done = [];
    for (let serve; done.length < 8 && (serve = ["aaaa", "bbbb"].find((d) => commandsResume(records, d))); ) {
      done.push(serve);
      records.push(resumed(serve, -50 + done.length), delivered(-50 + done.length), block(nextBlock(serve), -50 + done.length));
    }
    return done;
  };
  assert.deepEqual(resumesWhen((serve) => serve), ["bbbb", "aaaa"]);
  assert.deepEqual(resumesWhen((serve) => (serve === "aaaa" ? "bbbb" : "aaaa")), ["bbbb"]);
  // A validation loop's failed install is the same Block: its decision says so, and only while it is still a setup gap.
  const stuck = decideExit({ harness: { ok: true }, pr: { exists: true, draft: false, body: "" }, commits: 1, validation: exitValidation({ passes: 1, green: false, stuck: { reason: "install failed", cause: "setup", commands: true } }) });
  assert.equal(blockCommands(stuck, { setup: "make deps" }), commandsDigest({ setup: "make deps" }));
  assert.equal(blockCommands({ ...stuck, cause: "work" }, {}), null);
});

test("#1396: a Block made because a fix pass's progress got no judgement is resumed once by each other Pendulum version", () => {
  const opts = { version: "0.10.124" };
  const block = (by, min) => exitRecord({ kind: "blocked", stage: "review", pr: 40, cause: "pendulum", next: "resume", unjudged: true, by, at: at(min) });
  const resumed = (version, min) => exitRecord({ kind: "resumed", stage: "dispatch", cause: "unjudged", unjudged: version, at: at(min) });
  assert.equal(block("0.10.123", -60).unjudged, true);
  assert.equal(ownResume([block("0.10.124", -60)], opts), null, "this version made it: a person, or the next version");
  const resume = ownResume([block("0.10.123", -60)], opts);
  assert.deepEqual([resume.kind, resume.cause, resume.unjudged], ["resumed", "unjudged", "0.10.124"]);
  is({ exits: [block("0.10.123", -60), exitRecord({ ...resume, stage: "dispatch", at: at(-1) })], pr: open() }, "Queued", "start work");
  // Two serves on two versions: each resumes the other's Block once, whatever the resumed stage delivered between.
  const delivered = (min) => exitRecord({ kind: "delivered", stage: "work", pr: 40, at: at(min) });
  const run = [block("0.10.123", -60), resumed("0.10.124", -50), delivered(-45), block("0.10.123", -40)];
  assert.equal(ownResume(run, opts), null);
  assert.equal(ownResume(run, { version: "0.10.125" }).unjudged, "0.10.125");
  const back = [block("0.10.123", -60), resumed("0.10.124", -50), delivered(-45), block("0.10.124", -40)];
  assert.equal(ownResume(back, { version: "0.10.123" }).unjudged, "0.10.123");
  assert.equal(ownResume([...back, resumed("0.10.123", -30), delivered(-25), block("0.10.123", -20)], opts), null);
  // Any other Block of Pendulum's own with resume as its way on needs a person: never resumed.
  assert.equal(ownResume([exitRecord({ kind: "blocked", stage: "review", pr: 40, cause: "pendulum", next: "resume", reason: `the fix pass before it ${UNJUDGED_PROGRESS}`, by: "0.10.123" })], opts), null);
  // The stamp: only a stall whose judgement was not made, Pendulum's own; the work's stall carries none.
  const stall = (more) => decideExit({ harness: { ok: true }, pr: { exists: true, draft: false, body: "" }, commits: 1, validation: exitValidation({ passes: 2, green: false, stalled: "the fix pass before it stalled", ...more }) });
  assert.equal(blockFields({ issue: 7, cause: "pendulum", unjudged: stall({ stalledCause: "pendulum", stalledUnjudged: true }).unjudged }).unjudged, true);
  assert.equal(Object.hasOwn(stall({ stalledCause: "work" }), "unjudged"), false);
  // A refused flake rerun beside it needs a person: no stamp.
  assert.equal(Object.hasOwn(stall({ stalledCause: "pendulum", stalledUnjudged: true, triageRefused: "the rerun was refused" }), "unjudged"), false);
});

test("Done: a closed issue is Done whatever its records say, and is tidied once", () => {
  is({ issue: { ...facts().issue, open: false }, exits: [exit("delivered", -10, { pr: 40 })], pr: merged() }, "Done", "finish");
  is({ issue: { ...facts().issue, open: false }, exits: [exit("delivered", -10, { pr: 40 }), exit("finished", -1, { followed: 40 })], pr: merged() }, "Done", "nothing");
  is({ issue: { ...facts().issue, open: false } }, "Done", "nothing");
});

test("the actions an In-review PR's facts name: update a branch that is behind with no queue, send a conflict back, Block a rebase that cannot progress", () => {
  const x = [exit("delivered", -10, { pr: 40, stage: "review" })];
  is({ exits: x, pr: open({ mergeableState: "behind" }) }, "In review", "update branch");
  is({ exits: x, pr: open({ mergeableState: "behind" }), queue: true }, "In review", "merge");
  is({ exits: x, pr: open({ mergeableState: "dirty" }) }, "In review", "send back");
  assert.equal(is({ exits: x, pr: open({ mergeableState: "dirty" }), rebase: { rebases: 5, limit: 5 } }, "Blocked", "block").rebase, "limit");
  assert.equal(is({ exits: x, pr: open({ mergeableState: "dirty" }), rebase: { stuck: { base: "b" } } }, "Blocked", "block").rebase, "stuck");
});

test("a merge attempt's answer is a fact: one rule says which answers wait, which go back to review and which Block", () => {
  const x = [exit("delivered", -10, { pr: 40, stage: "review" })];
  const after = (how, report = {}) => decided({ exits: x, pr: open(), merge: { how, report, reason: report.reason } });
  assert.deepEqual([after("pending").action, after("pending").event], ["wait", "checks"]);
  assert.deepEqual([after("queued").action, after("queued").event], ["wait", "queue"]);
  assert.deepEqual([after("order-wait").action, after("order-wait").event], ["wait", "order"], "a sibling ahead in the merge order: a wait, never a send-back or a Block");
  assert.deepEqual([after("person-threads").action, after("person-threads").event], ["wait", "person"]);
  assert.deepEqual([after("red-wait").action, after("red-wait").event], ["wait", "red"], "#1242: a red default branch holds it: a wait, never a merge again in the same pass");
  assert.equal(after("re-review").action, "start review");
  assert.deepEqual([after("red").action, after("red").cause], ["block", "work"]);
  assert.deepEqual([after("dropped", { cause: "infrastructure" }).action, after("dropped", { cause: "infrastructure" }).cause], ["block", "infrastructure"]);
  assert.equal(after("conflict").action, "send back");
});

test("a person's stop and restart outrank Pendulum's records: a stopped Objective's PR is left a draft once, a restart waits for a running stage", () => {
  const off = { ...facts().issue, objective: false };
  is({ issue: off, exits: [exit("delivered", -10, { pr: 40 })], pr: open() }, "Queued", "stop");
  is({ issue: off, exits: [exit("delivered", -10, { pr: 40 }), exit("stopped", -1)], pr: open({ draft: true }) }, "Queued", "nothing");
  is({ issue: { ...facts().issue, restart: true } }, "Queued", "restart");
  assert.deepEqual([reconcile(facts({ issue: { ...facts().issue, restart: true }, lease: lease() })).state, reconcile(facts({ issue: { ...facts().issue, restart: true }, lease: lease() })).action], ["Queued", "wait"]);
});

test("a lease that cannot be read decides nothing: every writing action waits for the read", () => {
  const d = is({ lease: { unread: true } }, "Queued", "wait");
  assert.equal(d.event, "read");
});

/** A waiting or paused exit as the stage that ends writes it (worker.mjs and review.mjs finish: exitRecord with waitFields). */
const waited = (kind, min, { stage = "work", pr = null, wait = null, usageLimit = null } = {}) => exitRecord({ kind, stage, pr, reason: "waiting", at: at(min), ...waitFields(kind, { wait, usageLimit, at: at(min) }) });

test("H3: a wait is the exit record's own fact: over when its time has come or its review label is back, and a person's go ends any wait", () => {
  // A usage limit moved the work stage to another account, which is free now: the wait is over at the record's own
  // time, so the Objective is Queued and picked again. It is never left Running with nothing to end the wait.
  const moved = waited("waiting", -1, { usageLimit: { harness: "claude", reset: at(240) } });
  assert.deepEqual([moved.event, moved.until], ["account", at(-1)]);
  assert.equal(is({ exits: [moved] }, "Queued", "start work").resumes, "account");
  assert.equal(startVerdict({ facts: facts({ exits: [moved] }), decision: reconcile(facts({ exits: [moved] })), stage: "work" }), "go");
  // A local stage's usage limit waits for its reset; the loop that paused it may take it up sooner (a free account).
  const limited = waited("paused", -10, { usageLimit: { harness: "claude", reset: at(30) } });
  assert.deepEqual([limited.event, limited.until], ["usage-limit", at(30)]);
  assert.equal(is({ exits: [limited] }, "Running", "wait").until, NOW + 30 * 60_000);
  is({ exits: [limited], now: NOW + 31 * 60_000 }, "Queued", "start work");
  is({ exits: [limited], resume: true }, "Queued", "start work");
  // No reset reported: only the loop's resume or a person ends it.
  is({ exits: [waited("paused", -10, { usageLimit: { harness: "codex", reset: null } })], now: NOW + 99 * 60 * 60_000 }, "Running", "wait");
  // A base failure's wait leaves a ready PR, unlabelled: In review, and never a merge while it waits. The dispatcher
  // puts the review label back once the jobs pass on the default branch, and that label is the wait's end.
  const base = waited("waiting", -10, { pr: 40, wait: { event: "base", on: "ci on main" } });
  assert.deepEqual([base.event, base.on, base.until], ["base", "ci on main", undefined]);
  assert.equal(is({ exits: [base], pr: open() }, "In review", "wait").event, "base");
  assert.equal(is({ exits: [base], pr: open({ review: true }) }, "In review", "start review").resumes, "base");
  // A third-party reviewer's wait has a bound: over at it, or when the label is back before it.
  const third = waited("waiting", -10, { stage: "review", pr: 40, wait: { event: "third-party", on: "greptile[bot]", until: at(20) } });
  assert.equal(is({ exits: [third], pr: open() }, "In review", "wait").until, NOW + 20 * 60_000);
  is({ exits: [third], pr: open(), now: NOW + 21 * 60_000 }, "In review", "start review");
  is({ exits: [third], pr: open({ review: true }) }, "In review", "start review");
  // Two account labels: until a person leaves one, when the dispatcher puts the review label back.
  assert.equal(is({ exits: [waited("waiting", -10, { stage: "review", pr: 40, wait: { event: "account-labels" } })], pr: open() }, "In review", "wait").event, "account-labels");
  // A person's go (a trusted activation after the record) overrides every one of them.
  for (const x of [limited, base, third]) is({ exits: [x], pr: x.pr ? open() : null, go: at(-5) }, "Queued", "start work");
  is({ exits: [base], pr: open(), go: at(-30) }, "In review", "wait");
  // Any other exit records no wait.
  assert.deepEqual(waitFields("delivered", { usageLimit: { harness: "claude" } }), {});
});

test("H1: a renewal changes the lease's text, and the lease expires by its own stamp, whatever GitHub does with the comment's times", () => {
  const who = { holder: "run:5:review:7", route: "actions", action: "review", since: at(-40) };
  const first = leaseBody(7, { ...who, renewed: NOW - 20 * 60_000 });
  const renewed = leaseBody(7, { ...who, renewed: NOW - 60_000 });
  assert.notEqual(renewed, first, "a renewal is never an edit to the same text");
  // GitHub left `updated_at` where the first write put it: the renewed lease is live all the same.
  const untouched = { created: at(-40), updated: at(-40) };
  assert.equal(leaseOf([comment(1, renewed, untouched)], 7, NOW).live, true);
  assert.equal(leaseOf([comment(1, renewed, untouched)], 7, NOW).expires, NOW - 60_000 + LEASE_MS);
  // GitHub bumped `updated_at` on some other edit: a lease not renewed for LEASE_MS is expired all the same.
  assert.equal(leaseOf([comment(1, first, { created: at(-40), updated: at(0) })], 7, NOW).live, false);
  assert.equal(leaseOf([comment(1, first.replace(/,"renewed":"[^"]+"/, ""))], 7, NOW), null, "a lease with no stamp is none");
});

test("H2: a reviewed PR that waits is read under no lease: the merge call asks for it only at its first write", async () => {
  // The fixture's PR, reviewed by this file's Pendulum login.
  const mine = { self: "pendulum[bot]", reviews: [[{ id: 1, user: bot, body: `${marker(2, "review")}\nPendulum reviewer`, submitted_at: at(-60) }]] };
  const steps = async (more) => (await mergeOf({}, { ...mine, ...more })).asked;
  // Checks still running: the answer is `pending`, every step a read, and reconcile reads that answer as a wait.
  const pending = await mergeOf({}, { ...mine, checks: { failed: [], green: false, pending: ["ci"], missing: [] } });
  assert.equal(pending.value, "pending");
  assert.deepEqual(pending.asked.filter(mergeStepWrites), [], "no step of a waiting PR writes, so no lease is taken for it");
  const delivered = [exit("delivered", -10, { pr: 40, stage: "review" })];
  const waits = is({ exits: delivered, pr: open(), merge: { how: "pending", report: {} } }, "In review", "wait");
  assert.equal(writes(waits.action), false);
  for (const how of ["queued", "in-queue", "queue-wait", "order-wait", "held", "person-threads", "not-recorded", "lease"]) assert.equal(writes(reconcile(facts({ exits: delivered, pr: open(), merge: { how, report: {} } })).action), false, how);
  // A PR that merges: the lease is asked for at the merge itself, after the reads that led to it.
  const merging = await steps({});
  const firstWrite = merging.findIndex(mergeStepWrites);
  // The merge order's note (overlap.mjs gateSteps) is no write the lease guards: any pass may say what it decided.
  assert.ok(firstWrite > 0 && merging.slice(0, firstWrite).every((s) => "read" in s || s.write === "overlap"), "reads come first, the lease with the first write");
  for (const s of [{ write: "merge" }, { write: "dequeue" }, { write: "label" }, { wait: 5000 }, { read: "cleared" }]) assert.equal(mergeStepWrites(s), true);
  for (const s of [{ read: "pr" }, { read: "checks" }, { read: "entry" }]) assert.equal(mergeStepWrites(s), false);
});

test("#963: a ready mark sends a PR back to its Question by Pendulum's Question record, never by the PR body's wording", () => {
  const delivered = exit("delivered", -30, { pr: 40 });
  const asked = exit("question", -10, { pr: 40, stage: "review", form: "pr" });
  // No Question on record (whatever the body still says): the ready PR goes on. One on record, nothing said since: back.
  assert.equal(questionStands({ decision: decided({ exits: [delivered], pr: open() }), answers: [] }), false);
  assert.equal(questionStands({ decision: decided({ exits: [delivered, asked], pr: open() }), answers: [] }), true);
});

test("H5: a ready mark on a Question's PR is the answer on every route and under any lease; an unanswered Question never merges, on the local route either", () => {
  const asked = [exit("delivered", -30, { pr: 40 }), exit("question", -10, { pr: 40, stage: "review", form: "pr" })];
  const loop = "box:1:ab:m:b";
  const review = (more = {}) => lease({ holder: stageHolder(loop, "stage", 7), route: "local", action: "review", since: at(-1), ...more });
  // Unanswered (its PR still a draft): a Question, with nothing to start and nothing to merge, for the loop's tick,
  // for its stage, with a lease or without.
  for (const f of [{}, { holder: loop }, { holder: review().holder, lease: review() }, { holder: loop, lease: review() }]) {
    const d = decided({ exits: asked, pr: open({ draft: true }), ...f });
    assert.equal(d.answers, undefined);
    assert.ok(!["merge", "start review", "answer pass"].includes(d.action), d.action);
    assert.equal(readyMark({ decision: d }), false);
  }
  is({ exits: asked, pr: open({ draft: true }) }, "Question", "nothing");
  // Marked ready: the answer pass, and the answer is read by the review stage that runs under the lease its loop took.
  const free = is({ exits: asked, pr: open(), holder: loop }, "In review", "answer pass");
  assert.equal(free.answers, true);
  const under = decided({ exits: asked, pr: open(), holder: review().holder, lease: review() });
  assert.deepEqual([under.action, under.answers], ["nothing", true], "its own stage runs, and the ready mark is still read");
  assert.equal(readyMark({ decision: under }), true);
  assert.equal(readyMark({ decision: decided({ exits: asked, pr: open(), holder: "run:9", lease: review() }) }), true, "whoever holds the lease");
  // On the Action a person's ready_for_review event says so too; Pendulum's own never does.
  assert.equal(readyMark({ action: "ready_for_review", sender: { type: "User" } }), true);
  assert.equal(readyMark({ action: "ready_for_review", sender: { type: "Bot" }, decision: free }), false);
  // A person's go after the Question takes the ready mark's place: the work stage, not an answer pass.
  assert.equal(questionReady(facts({ exits: asked, pr: open(), go: at(-5) })), false);
  // Any other open Objective's ready PR is no answer.
  assert.equal(questionReady(facts({ exits: [asked[0]], pr: open() })), false);
});

test("M1: a stage's holder is its own: the loop's tick reads its stage's lease as another holder's and never merges beside it", () => {
  const loop = "box:1:ab:m:b";
  const stage = stageHolder(loop, "stage", 7);
  assert.equal(stage, "box:1:ab:m:b:stage:7");
  assert.deepEqual([holds(stage, loop), holds(loop, stage), holds("box:1:ab:m:bb:stage:7", loop), holds(stageHolder("run:5", "review", 7), "run:5"), holds("run:55:review:7", "run:5")], [true, false, false, true, false]);
  // Work then review ran under one lease, so the delivery is newer than the lease's `since`; the review dropped its
  // label and is about to merge as it ends.
  const reviewing = lease({ holder: stage, route: "local", action: "review", since: at(-60) });
  const delivered = [exit("delivered", -10, { pr: 40, stage: "work" })];
  const tick = is({ exits: delivered, pr: open(), holder: loop, lease: reviewing }, "In review", "wait");
  assert.deepEqual([tick.event, writes(tick.action)], ["lease", false], "the tick waits for the stage's lease");
  is({ exits: delivered, pr: open(), holder: stage, lease: reviewing }, "In review", "merge");
  // The same on the Action: the dispatcher's job and the review job of one run.
  const job = lease({ holder: stageHolder("run:5", "review", 7), action: "review", since: at(-60) });
  assert.equal(is({ exits: delivered, pr: open(), holder: "run:5", lease: job }, "In review", "wait").event, "lease");
  // The pass's own pick is its stage's to begin: read as its own by that stage, and by no other pass's.
  const pick = lease({ holder: loop, route: "local", action: "start work", since: at(-1) });
  is({ holder: stage, lease: pick }, "Running", "start work");
  assert.equal(is({ holder: "box:2:cd:m:b:stage:7", lease: pick }, "Running", "wait").event, "lease");
});

test("M2: a person reopening an issue whose PR merged asks for new work: Queued, never closed again; anyone else's reopening changes nothing", async () => {
  const done = [exit("delivered", -60, { pr: 40, stage: "review" })];
  const mergedPr = { ...merged(), mergedAt: at(-50) };
  // The merge left the issue open with nobody reopening it: closed as completed, as before.
  is({ exits: done, pr: mergedPr }, "Done", "finish");
  // Reopened by a person who can push, after the merge: the merge is recorded as followed, and new work is queued.
  const again = is({ exits: done, pr: mergedPr, reopened: at(-5) }, "Queued", "next part");
  assert.deepEqual([again.followed, again.reopened], [40, true]);
  // The merge it follows books its claim, as every followed merge does.
  assert.deepEqual(is({ exits: [exit("delivered", -60, { pr: 40, stage: "review", delivers: ["a"] })], pr: mergedPr, reopened: at(-5), ledger: ledger(["a", "b"]) }, "Queued", "next part").books, ["a"]);
  is({ exits: [...done, exit("followed", -4, { followed: 40, stage: "dispatch" })], pr: mergedPr, reopened: at(-5) }, "Queued", "start work");
  // The new work's own Block stands: the old merge is followed already, so nothing closes the issue.
  is({ exits: [...done, exit("followed", -4, { followed: 40, stage: "dispatch" }), exit("blocked", -1, { cause: "work" })], pr: mergedPr, reopened: at(-5) }, "Blocked", "nothing");
  // After its finish was recorded: a trusted reopening starts new work, and one by anyone else neither closes nor starts.
  const finished = [...done, exit("finished", -40, { stage: "dispatch" })];
  assert.equal(is({ exits: finished, pr: mergedPr, reopened: at(-5) }, "Queued", "next part").followed, 40);
  is({ exits: finished, pr: mergedPr }, "Done", "nothing");
  // An issue reopened while its PR was still in review, which then merged, is finished: the reopening came first.
  is({ exits: done, pr: mergedPr, reopened: at(-55) }, "Done", "finish");
  // The reopening is read from the timeline, and counts only from a person who can push.
  const events = [{ event: "closed", created_at: at(-50), actor: { login: "pendulum[bot]" } }, { event: "reopened", created_at: at(-5), actor: { login: "kirk" } }];
  assert.deepEqual(await reopenedIn(events, async (a) => a.login === "kirk"), { at: at(-5), unread: false });
  assert.deepEqual(await reopenedIn(events, async () => false), { at: null, unread: false });
  assert.deepEqual(await reopenedIn(events, async () => "unread"), { at: null, unread: true });
  assert.deepEqual(await reopenedIn([], async () => true), { at: null, unread: false });
});

test("M3, M4 and #730 for reviews: a review stage lost with its lease is relaunched or Blocked as a work stage is, and a named launch can begin", () => {
  const delivered = [exit("delivered", -60, { pr: 40, stage: "work" })];
  const gone = lease({ holder: "run:5:review:7", action: "review", since: at(-40), live: false, renewed: NOW - 20 * 60_000 });
  // Expired with no exit record since, its PR still labelled for review: lost, and nothing is decided until its job is read.
  const unread = is({ exits: delivered, pr: open({ review: true }), lease: gone }, "In review", "wait");
  assert.deepEqual([unread.lost, unread.event], [true, "lost-read"]);
  const again = is({ exits: delivered, pr: open({ review: true }), lease: gone, lost: { relaunch: true } }, "In review", "start review");
  assert.deepEqual([again.relaunch, again.stage], [true, "review"]);
  assert.equal(is({ exits: delivered, pr: open({ review: true }), lease: gone, lost: { relaunch: false, cause: "pendulum", reason: "its review stage vanished" } }, "Blocked", "block").reason, "its review stage vanished");
  // The relaunched review job begins: its stage is the lost one's kind, on the same route.
  const f = facts({ exits: delivered, pr: open({ review: true }), lease: gone, holder: "run:6:review:7" });
  assert.equal(startVerdict({ facts: f, decision: reconcile(f), stage: "review" }), "go");
  assert.ok(startVerdict({ facts: f, decision: reconcile(f), stage: "work" }).skip, "never the other stage");
  // An exit record since the lease began, or a PR no longer open and ready: the lease is only stale.
  is({ exits: [...delivered, exit("blocked", -30, { stage: "review", cause: "work" })], pr: open({ draft: true }), lease: gone }, "Blocked", "nothing");
  assert.equal(decided({ exits: delivered, pr: open({ draft: true }), lease: gone }).lost, undefined);
  // M4: a pick's lease is the stage's to take over whoever launched it: a launch an earlier run named, live or expired.
  for (const pick of [lease({ holder: "run:1", route: "sandbox", action: "start work", since: at(-3) }), lease({ holder: "run:1", route: "sandbox", action: "start work", since: at(-30), live: false, renewed: NOW - 30 * 60_000 })]) {
    const g = facts({ lease: pick, holder: "run:2:work:7" });
    assert.equal(startVerdict({ facts: g, decision: reconcile(g), stage: "work" }), "go", pick.live ? "within the pick's lease" : "after it expired");
    assert.ok(startVerdict({ facts: g, decision: reconcile(g), stage: "review" }) !== "go");
  }
  // A stage another holder runs is never taken over.
  const busy = facts({ lease: lease({ holder: "run:1:work:7", action: "work" }), holder: "run:2:work:7" });
  assert.equal(startVerdict({ facts: busy, decision: reconcile(busy), stage: "work" }).holder, "run:1:work:7");
});

test("#886: a stage on another route than a pendulum:local Objective's skips quietly, writing nothing on its issue; the local loop's stage starts", () => {
  const f = facts({ issue: { ...facts().issue, local: true }, exits: [exit("delivered", -10, { pr: 40 })], pr: open({ review: true }) });
  assert.deepEqual(startVerdict({ facts: f, decision: reconcile(f), stage: "review", route: "actions" }), { skip: "a pendulum:local Objective: its local loop runs it", quiet: true });
  assert.equal(startVerdict({ facts: f, decision: reconcile(f), stage: "review", route: "local" }), "go");
});

test("H4 and M5: the Done pass and the redraw read reconcile's facts: a finish is due by the records, and the projection is written only when it differs", () => {
  const closed = (number, labels = []) => ({ number, state: "closed", labels: labels.map((name) => ({ name })) });
  // The review stage's own merge drew Done (no state label left): its finish is still due, by its records.
  assert.deepEqual(doneTidies([closed(1)], { ran: { 1: { ran: true, finished: false } } }), [{ number: 1, labels: [], due: true }]);
  // Finished already, nothing left drawn: nothing to do. A label left on it is cleared, with no second card.
  assert.deepEqual(doneTidies([closed(1)], { ran: { 1: { ran: true, finished: true } } }), []);
  assert.deepEqual(doneTidies([closed(1, ["pendulum:blocked"])], { ran: { 1: { ran: true, finished: true } } }), [{ number: 1, labels: ["pendulum:blocked"], due: false }]);
  // An issue Pendulum never ran gets none, whatever labels a person put on it.
  assert.deepEqual(doneTidies([closed(2)], { ran: { 2: { ran: false, finished: false } } }), []);
  assert.equal(is({ issue: { ...facts().issue, open: false }, exits: [exit("delivered", -10, { pr: 40, stage: "review" })], pr: merged() }, "Done", "finish").followed, 40);
  // The redraw: a Blocked Objective a person resumed reads Queued while it still shows Blocked.
  assert.equal(drawn({ labels: ["pendulum:objective", "pendulum:blocked"], state: "Queued" }), false);
  assert.equal(drawn({ labels: ["pendulum:objective"], state: "Queued" }), true, "nothing is written when it already shows it");
  assert.equal(drawn({ labels: ["pendulum:objective", "pendulum:running"], state: "Running", card: "Running" }), true);
  assert.equal(drawn({ labels: ["pendulum:objective", "pendulum:running"], state: "Running", card: "Queued" }), false);
  assert.equal(drawn({ labels: ["pendulum:running", "pendulum:in-review"], state: "Running" }), false, "exactly one state label");
});

test("#1356: a Queued Objective with an open Blocked-by dependency shows Waiting; no open blocker, another state or a stop takes the label off", () => {
  const queued = { state: "Queued", action: "start work" };
  const rel = (state, total = 1) => ({ issue_dependencies_summary: { total_blocked_by: total }, blockedBy: [{ number: 3, state, repo: null }] });
  assert.equal(shownState(queued, rel("open")), "Waiting");
  // A counted blocker the relations left out (one the token may not see) holds it as the dispatcher's start does.
  assert.equal(shownState(queued, { issue_dependencies_summary: { total_blocked_by: 1 }, blockedBy: [] }), "Waiting");
  // Its last blocker closed, or none counted at all: Queued, so the redraw takes the label off before the start.
  assert.equal(shownState(queued, rel("closed")), "Queued");
  assert.equal(shownState(queued, { issue_dependencies_summary: { total_blocked_by: 0 } }), "Queued");
  // Any other state, or a stop (Draft, the Objective label off), is drawn as itself: the label never stays beside Running.
  assert.equal(shownState({ state: "Running", action: "nothing" }, rel("open")), "Running");
  assert.equal(shownState({ state: "Blocked", action: "nothing" }, rel("open")), "Blocked");
  assert.equal(shownState({ state: "Queued", stops: true, action: "stop" }, rel("open")), "Queued");
  // Relations unread this tick (a rate limit): what is shown stays, never a guess either way.
  const unread = { relationsUnread: { why: "rate limited", next: true } };
  assert.deepEqual([shownState(queued, unread, ["pendulum:waiting"]), shownState(queued, unread, [])], ["Waiting", "Queued"]);
  // The redraw writes Running over Waiting; a board made before the Waiting column keeps a Waiting card in Queued.
  assert.equal(drawn({ labels: ["pendulum:objective", "pendulum:waiting", "pendulum:running"], state: "Running" }), false);
  const board = (...names) => ({ field: { options: names.map((name) => ({ name })) } });
  assert.deepEqual([columnOn("Waiting", board("Queued", "Running")), columnOn("Waiting", board("Queued", "Waiting")), columnOn("Blocked", board("Queued"))], ["Queued", "Waiting", "Blocked"]);
  assert.equal(drawn({ labels: ["pendulum:waiting"], state: "Waiting", card: "Queued", board: board("Queued") }), true);
  assert.equal(drawn({ labels: ["pendulum:waiting"], state: "Waiting", card: "Queued", board: board("Queued", "Waiting") }), false);
});

test("every card of a closed issue ends in Done whatever its labels: one a person unlabelled and closed is moved, one the Done pass still owns is left to it", () => {
  const card = (number, labels, closedMin = -60, repo = "o/app") => ({ itemId: `PVTI_${number}`, number, repo, status: "Queued", closedAt: at(closedMin), labels });
  const tidies = (cards) => closedCardTidies(cards, { repo: "O/App", objectiveLabel: "pendulum:objective", now: NOW });
  // assetgrove #793 and #654: the Objective label taken off, then closed; their cards sat in Queued and Blocked for weeks.
  assert.deepEqual(tidies([card(793, ["P1", "pendulum:local"]), { ...card(654, ["P1", "pendulum:local"]), status: "Blocked" }]), [
    { number: 793, itemId: "PVTI_793", labels: [] },
    { number: 654, itemId: "PVTI_654", labels: [] },
  ]);
  // A state label left on one comes off with the move.
  assert.deepEqual(tidies([card(5, ["pendulum:blocked", "bug"])]), [{ number: 5, itemId: "PVTI_5", labels: ["pendulum:blocked"] }]);
  // Another repository's card on the board is that repository's.
  assert.deepEqual(tidies([card(6, [], -60, "o/other")]), []);
  // A closed Objective inside the Done window is the Done pass's (its finish card first); past it, nobody else's.
  const window = DONE_WINDOW_HOURS * 60;
  assert.deepEqual(tidies([card(7, ["pendulum:objective", "pendulum:in-review"], -60), { ...card(8, ["pendulum:objective"]), closedAt: null }]), []);
  assert.deepEqual(tidies([card(9, ["pendulum:objective", "pendulum:in-review"], -window - 1)]), [{ number: 9, itemId: "PVTI_9", labels: ["pendulum:in-review"] }]);
});

test("N1: a ready PR that conflicts goes back to a worker whatever exit came before: a send-back's stage that moved accounts never starts a review", () => {
  // The send-back's work stage met a usage limit and moved accounts: a waiting record, over at once, its PR ready and conflicting.
  const moved = waited("waiting", -1, { pr: 40, usageLimit: { harness: "claude", reset: at(240) } });
  const dirty = (more = {}) => open({ mergeableState: "dirty", base: "conflicting", ...more });
  assert.equal(is({ exits: [moved], pr: dirty() }, "In review", "send back").stage, "work");
  is({ exits: [moved], pr: dirty({ review: true }) }, "In review", "send back");
  for (const wait of [{ event: "base", on: "ci on main" }, { event: "third-party", on: "x[bot]", until: at(20) }]) is({ exits: [waited("waiting", -10, { stage: "review", pr: 40, wait })], pr: dirty() }, "In review", "send back");
  // At the rebase bound it Blocks, as a delivered PR does.
  is({ exits: [moved], pr: dirty(), rebase: { rebases: 9, limit: 3 } }, "Blocked", "block");
  // Not conflicting: the wait's own rule, as before.
  is({ exits: [moved], pr: open() }, "In review", "start review");
});

test("#1849: a ready mark on a Question starts the lost review clock even without a review label", () => {
  const f = facts({ exits: [exit("question", -60, { form: "pr", pr: 40 })], pr: open() });
  const decision = reconcile(f);
  const request = reviewRequestOf([{ event: "ready_for_review", actor: { type: "User" }, created_at: at(0) }], { labelled: f.pr.review });
  assert.equal(reviewUnbegun({ facts: f, decision }), true);
  assert.equal(sweepReview(f, decision), true);
  const anchor = reviewStartAt({ facts: f, decision }, request);
  assert.deepEqual(reviewLost({ anchor, now: NOW }), { wait: NOW + RUN_SHOWS_MS });
  assert.equal(reviewLost({ anchor, now: NOW + RUN_SHOWS_MS }), "lost");
  assert.equal(readyMark({ decision }), true);
});

test("#730: on the runners a review is judged lost from its job's state at once, a lease's expiry only where no job can be read; a stage held out to its deadline records a wait that is over at once", () => {
  const delivered = [exit("delivered", -60, { pr: 40, stage: "work" })];
  const f = facts({ exits: delivered, pr: open({ review: true }) });
  const d = reconcile(f);
  assert.equal(d.action, "start review");
  // Owed with nothing holding it: a candidate, whose live jobs are then read.
  const unbegun = (more) => reviewUnbegun({ facts: { ...f, ...more }, decision: reconcile({ ...f, ...more }) });
  assert.equal(unbegun({}), true);
  assert.equal(unbegun({ lease: lease({ holder: "run:5", action: "start review" }) }), false, "a lease is read by its own rule");
  assert.equal(unbegun({ issue: { ...f.issue, local: true } }), false, "a local loop's review is that loop's");
  assert.equal(unbegun({ pr: open({ review: true, draft: true }) }), false);
  assert.equal(unbegun({ exits: [...delivered, exit("blocked", -5, { stage: "review", cause: "work" })] }), false, "no review is owed");
  // No live job of it (the caller read them). Its cue a minute old (the time GitHub takes to show a run): lost now.
  assert.equal(reviewLost({ anchor: at(-2), now: NOW }), "lost");
  assert.deepEqual(reviewLost({ anchor: new Date(NOW - 20_000).toISOString(), now: NOW }), { wait: NOW - 20_000 + RUN_SHOWS_MS });
  // A relaunch's pick: the same rule from the lease's start, with no wait for its expiry.
  assert.equal(reviewLost({ lease: lease({ holder: "run:6", action: "start review", since: at(-2) }), now: NOW }), "lost");
  // A running review under a live lease: its own run's job completed (cancelled, failed, or done with no exit record) in
  // the stint is lost on that tick; a job still running, or one that cannot be read, is not.
  const running = lease({ holder: "run:5:review:7", action: "review", since: at(-10) });
  assert.equal(reviewLeased({ facts: { ...f, lease: running } }), true);
  assert.equal(reviewLeased({ facts: { ...f, lease: lease({ holder: "box:1:ab:m:b:stage:7", route: "local", action: "review" }) } }), false, "a local stage is its loop's to read (a dead pid)");
  for (const conclusion of ["cancelled", "failure", "success"]) assert.equal(reviewLost({ lease: running, job: { status: "completed", conclusion, completed_at: at(-1) }, now: NOW }), "lost", conclusion);
  assert.deepEqual(reviewLost({ lease: running, job: { status: "in_progress" }, now: NOW }), { wait: running.expires + 1000 });
  assert.deepEqual(reviewLost({ lease: running, job: null, now: NOW }), { wait: running.expires + 1000 }, "unread: the lease's expiry is the bound");
  assert.deepEqual(reviewLost({ lease: running, job: { status: "completed", completed_at: at(-30) }, now: NOW }), { wait: running.expires + 1000 }, "an earlier stint's job");
  assert.equal(reviewLost({ lease: { ...running, live: false }, now: NOW }), "lost", "expired");
  // The relaunch's own lease (a pick's): expired with no stage begun, it is read as lost again.
  const pick = lease({ holder: "run:6", action: "start review", since: at(-30), live: false, renewed: NOW - 30 * 60_000 });
  assert.deepEqual([reconcile({ ...f, lease: pick }).lost, reconcile({ ...f, lease: pick }).event], [true, "lost-read"]);
  // A stage another holder held out to its deadline (act.mjs beginStage) ends `waiting` on the lease, over at once:
  // the holder's live lease still makes every pass wait, and once it is free the stage starts again.
  const work = waited("waiting", -1, { wait: { event: "lease", on: "run:1", until: at(-1) } });
  assert.equal(is({ exits: [work] }, "Queued", "start work").resumes, "lease");
  assert.equal(is({ exits: [work], lease: lease({ holder: "run:1", action: "merge" }) }, "Queued", "wait").event, "lease");
  const review = waited("waiting", -20, { stage: "review", pr: 40, wait: { event: "lease", on: "run:1", until: at(-20) } });
  const g = facts({ exits: [...delivered, review], pr: open() });
  assert.equal(reconcile(g).action, "start review");
  assert.equal(reviewUnbegun({ facts: g, decision: reconcile(g) }), true, "no label and no job: the dispatcher starts it again");
});

// ------------------------------------------------------------- the six bugs

test("#821, #852: what is left is the ledger's open items less the merged PR's claim: a part that Blocked on the way and then delivered the rest finishes", () => {
  // Part 1 (#829) booked i1. Part 2 (#832) Blocked once claiming i2 alone, then delivered claiming i2 and i3.
  const plan = ledger(["i1", "i2", "i3"], { i1: 829 });
  const exits = [exit("followed", -90, { followed: 829 }), exit("blocked", -60, { pr: 832, delivers: ["i2"] }), exit("delivered", -30, { pr: 832, delivers: ["i2", "i3"] })];
  assert.deepEqual(is({ exits, ledger: plan, pr: merged(832) }, "Done", "finish").books, ["i2", "i3"]);
  // Had the delivery claimed i2 alone, i3 is left: the next part is owed, whatever any record says of the part.
  const short = [...exits.slice(0, 2), exit("delivered", -30, { pr: 832, delivers: ["i2"] })];
  assert.equal(is({ exits: short, ledger: plan, pr: merged(832) }, "Queued", "next part").followed, 832);
});

test("#798, #852: a Question mid-part changes no claim: its review's records claim nothing, so the part's merge still queues the next part", () => {
  const exits = [exit("question", -30, { pr: 40, delivers: ["i1"], form: "pr" }), exit("delivered", -5, { pr: 40, stage: "review" })];
  assert.equal(is({ exits, ledger: ledger(["i1", "i2"]), pr: open() }, "In review", "merge").closes, false);
  assert.deepEqual(is({ exits, ledger: ledger(["i1", "i2"]), pr: merged() }, "Queued", "next part").books, ["i1"]);
});

test("#852: a blocked part a person merged books its claim, if any; with none the next part is owed; with no ledger it Blocks for a restart", () => {
  const blocked = (more = {}) => [exit("blocked", -10, { pr: 40, cause: "work", ...more })];
  assert.deepEqual(is({ exits: blocked({ delivers: ["i1", "i2"] }), ledger: ledger(["i1", "i2"]), pr: merged() }, "Done", "finish").books, ["i1", "i2"]);
  assert.deepEqual(is({ exits: blocked(), ledger: ledger(["i1", "i2"]), pr: merged() }, "Queued", "next part").books, []);
  const none = is({ exits: blocked(), ledger: null, pr: merged() }, "Blocked", "block");
  assert.deepEqual([none.next, none.followed], ["replan", 40]);
  // An Objective with no ledger is not merged either: its Closes or Refs is unknown.
  assert.equal(is({ exits: [exit("delivered", -5, { pr: 40, stage: "review" })], ledger: null, pr: open() }, "Blocked", "block").next, "replan");
});

test("#852: Closes or Refs is the ledger's: Closes only when the PR's claim leaves nothing open", () => {
  const exits = [exit("delivered", -30, { pr: 40, delivers: ["i2"] })];
  assert.equal(closesWith(ledger(["i1", "i2"], { i1: 31 }), exits, 40), true);
  assert.equal(closesWith(ledger(["i1", "i2", "i3"], { i1: 31 }), exits, 40), false);
  // The claim a stage is writing outranks the PR's earlier one; no ledger closes nothing.
  assert.equal(closesWith(ledger(["i1", "i2", "i3"], { i1: 31 }), exits, 40, ["i2", "i3"]), true);
  assert.equal(closesWith(null, exits, 40, ["i2"]), false);
});

test("#760: a Block a racing pass wrote about a PR that merged is overtaken: the merge finishes the Objective, and a second merger waits for the lease", () => {
  const exits = [exit("delivered", -10, { pr: 40, stage: "review" }), exit("blocked", -1, { pr: 40, cause: "pendulum", reason: "GitHub refused the merge twice" })];
  is({ exits, pr: merged() }, "Done", "finish");
  // The review stage holds the lease for its merge: the dispatcher's merge of the same PR never starts.
  const d = is({ exits: [exits[0]], pr: open(), lease: lease({ action: "review" }) }, "In review", "wait");
  assert.equal(d.event, "lease");
});

test("#744: a PR behind its base with no merge queue is no Block: its branch is updated, before the merge or after GitHub refused it", () => {
  const x = [exit("delivered", -10, { pr: 40, stage: "review" })];
  is({ exits: x, pr: open({ mergeableState: "behind" }) }, "In review", "update branch");
  is({ exits: x, pr: open(), merge: { how: "behind", report: {} } }, "In review", "update branch");
});

test("#739: the hold of an Objective is its lease alone: one no pass holds acts now, one under a lease acts when it is released", () => {
  const x = [exit("delivered", -10, { pr: 40, stage: "review" })];
  is({ exits: x, pr: open() }, "In review", "merge");
  const held = is({ exits: x, pr: open(), lease: lease({ action: "merge", holder: "local:box:1" }) }, "In review", "wait");
  assert.deepEqual([held.event, held.until], ["lease", lease().expires]);
});

test("#730: a stage that died with no exit record leaves an expired lease: read as lost, it is relaunched or Blocked by its route's rule", () => {
  const gone = lease({ live: false, renewed: NOW - 20 * 60_000 });
  assert.equal(is({ lease: gone, lost: { relaunch: true } }, "Running", "start work").relaunch, true);
  assert.equal(is({ lease: gone, lost: { relaunch: false, cause: "pendulum", reason: "its stage vanished with its relaunches used" } }, "Blocked", "block").cause, "pendulum");
  // A local loop's: its machine's serve resumes it inside the pause, and it Blocks as a setup gap past it.
  const local = { ...gone, route: "local", holder: "box:1:ab:m:b" };
  assert.equal(is({ lease: local }, "Running", "wait").event, "local-pause");
  is({ lease: local, resume: true }, "Running", "start work");
  assert.equal(is({ lease: local, pauseMs: 60_000 }, "Blocked", "block").cause, "setup");
  // An exit record written since the lease began: the stage ended, the lease is only stale.
  is({ lease: gone, exits: [exit("blocked", -1, { cause: "work" })] }, "Blocked", "nothing");
});

// ------------------------------------------- every exit kind, single and split

for (const split of [false, true]) {
  const plan = ledger(split ? ["i1", "i2"] : ["i1"]);
  const name = split ? "a split part that leaves items" : "a one-PR Objective";
  test(`every exit kind on ${name}: the state it leaves, and what its PR's merge then does`, () => {
    const delivered = exit("delivered", -30, { pr: 40, delivers: ["i1"] });
    const after = (kind, more = {}) => [delivered, exit(kind, -10, { pr: 40, stage: "review", ...more })];
    const decided = (more) => {
      const d = reconcile(facts({ ledger: plan, ...more }));
      assert.ok(STATES.includes(d.state) && d.why);
      return d;
    };
    assert.equal(decided({ exits: [delivered], pr: open() }).state, "In review");
    assert.equal(decided({ exits: after("question", { form: "pr" }), pr: open({ draft: true }) }).state, "Question");
    assert.equal(decided({ exits: after("blocked", { cause: "work" }), pr: open({ draft: true }) }).state, "Blocked");
    assert.equal(decided({ exits: after("waiting", { event: "third-party" }), pr: open() }).action, "wait");
    assert.equal(decided({ exits: after("paused", { event: "outage" }), pr: open() }).state, "In review");
    assert.equal(decided({ exits: after("stopped"), pr: open({ draft: true }) }).state, "Queued");
    assert.equal(decided({ exits: after("cancelled"), pr: open() }).action, "block");
    // Whatever the last stage's exit was, the part's merge is followed by what the part left.
    for (const kind of ["delivered", "question", "blocked", "waiting", "paused", "stopped", "cancelled"]) {
      const d = decided({ exits: after(kind), pr: merged() });
      assert.deepEqual([d.action, d.state, d.followed], split ? ["next part", "Queued", 40] : ["finish", "Done", 40], kind);
      assert.equal(closesWith(plan, after(kind), 40), !split, kind);
    }
  });
}

test("a split at max_parts with work left Blocks on its last part's merge; a followed merge is not followed twice", () => {
  const parts = [exit("followed", -90, { followed: 31 }), exit("delivered", -30, { pr: 40, delivers: ["i2"] })];
  const plan = ledger(["i1", "i2", "i3"], { i1: 31 });
  const cap = decided({ exits: parts, ledger: plan, pr: merged(), maxParts: 2 });
  assert.deepEqual([cap.action, cap.cause, cap.books], ["block", "work", ["i2"]]);
  is({ exits: [...parts, exit("followed", -1, { followed: 40 })], ledger: plan, pr: merged() }, "Queued", "start work");
});

// ---------------------------------------------------------------- the lease

test("a held lease post waits by default and gives up at once with holdWait false", () => {
  const refusal = { heldUntil: NOW };
  assert.equal(retryLease(refusal, {}), true);
  assert.equal(retryLease(refusal, { holdWait: false }), false);
});

test("#1766: a paused stage shows that it waits, under a lease that holds the Objective as a running one's does", () => {
  const shows = (action, more = {}) => {
    const f = facts({ ...more, lease: lease({ action, paused: true }) });
    const running = reconcile({ ...f, lease: { ...f.lease, paused: false } });
    assert.deepEqual(reconcile(f), running);
    return prStatus(f, running);
  };
  const delivered = [exit("delivered", -10, { pr: 40 })];
  assert.deepEqual([shows("review", { exits: delivered, pr: open({ review: true }) }), shows("work", { exits: delivered, pr: open() }), shows("work")], ["pendulum:review-queued", "pendulum:fix-queued", "pendulum:queued"]);
});

test("#1766: a lease says that its stage is paused until that stage takes it again", () => {
  const who = { holder: "box:1:ab:m:b:stage:7", route: "local", action: "review" };
  const kept = comment(1, leaseBody(7, { ...who, since: at(-5), renewed: NOW, paused: true }));
  const taken = comment(1, leaseTake([kept], 7, who, NOW).body);
  assert.deepEqual([kept, taken].map((c) => stageRuns(leaseOf([c], 7, NOW))), [false, true]);
});

const comment = (id, body, { created = at(-5), updated = created, user = bot } = {}) => ({ id, body, created_at: created, updated_at: updated, user });
/** A lease comment as takeLease writes it: created and last renewed at `min` (minutes from NOW) unless `renewed` says otherwise. */
const leased = (id, who, min, renewed = min) => comment(id, leaseBody(7, { ...who, since: at(min), renewed: NOW + renewed * 60_000 }), { created: at(min) });

test("#1962: the worker's comparison survives the loop's renewal and retake of the running lease", () => {
  const loop = { holder: "loop:stage:7", route: "local", action: "work" };
  const held = leased(1, { ...loop, compares: true }, -1);
  const { next } = leaseRenewal(leaseOf([held], 7, NOW), loop);
  const again = leaseTake([leased(1, next, -1, 0)], 7, loop, NOW);
  assert.equal(leaseOf([comment(1, again.body)], 7, NOW).compares, true);
});

test("#1962: a local read before the worker names its stage cannot hide the worker's lease edit", () => {
  const listed = { ...issue(), comments: 1, updated_at: at(-1) };
  const comments = [leased(1, { holder: "loop:stage:7", route: "local", action: "work" }, -1)];
  const kept = { ...keptOf(listed, { comments }), checked: NOW };
  assert.equal(keptReads(kept, { ...listed, updated_at: at(0) }, { since: NOW - 1, now: NOW }), null);
});

test("the lease is the oldest unexpired holder's: a later writer reads the other's name back and loses; an expired one is read as its holder gone", () => {
  const me = { holder: "actions:9", route: "actions", action: "merge" };
  const them = { holder: "box:1:ab:m:b", route: "local", action: "review" };
  const mine = leased(2, me, -1);
  const theirs = leased(1, them, -3);
  assert.equal(leaseVerdict(leaseOf([theirs, mine], 7, NOW), "actions:9"), "other");
  assert.equal(leaseVerdict(leaseOf([mine], 7, NOW), "actions:9"), "mine");
  // Expired by its own renewal stamp, written from GitHub's clock.
  const stale = leased(1, them, -60, -20);
  assert.equal(leaseOf([stale], 7, NOW).live, false);
  assert.equal(leaseOf([stale, mine], 7, NOW).holder, "actions:9");
  assert.equal(leaseOf([leased(1, them, -60, -1), mine], 7, NOW).holder, "box:1:ab:m:b");
  assert.equal(leaseOf([], 7, NOW), null);
  // A look-alike by someone Pendulum cannot vouch for is no lease.
  assert.equal(leaseOf([comment(3, mine.body, { user: { login: "stranger", type: "User" } })], 7, NOW), null);
  assert.deepEqual(leaseOf([comment(3, mine.body, { user: { login: "stranger", type: "User" } })], 7, NOW, { writersKnown: false }), { unread: true });
});

test("a paused loop edits its stage's expired lease in place", () => {
  const held = leased(12, { holder: "loop:stage:7", route: "local", action: "work", paused: true }, -60);
  const renewal = leaseRenewal(leaseOf([held], 7, NOW), { holder: "loop", paused: true });
  assert.equal(renewal.edit, held.id);
});

test("a push after an outage retakes only the stage's own expired lease", () => {
  const stage = { holder: "run:1:work:7", route: "actions", action: "work" };
  const expired = lease({ live: false, expires: NOW });
  const push = (held) => pushLeaseSteps(held, stage, () => NOW);
  const steps = push({ ...expired, ...stage });
  assert.equal(steps.next().value.running, true);
  assert.deepEqual(steps.next().value, { take: stage, recover: true });
  steps.next({ lease: lease(stage) });
  assert.equal(steps.next().value.ok, true);
  const other = lease();
  assert.equal(push(other).next().value.lost, other);
  assert.equal(push(expired).next().value.lost, expired);
  assert.deepEqual(push(null).next().value, { lost: null });
});

test("two holders race for one Objective's lease: each writes, then reads back, and the oldest unexpired lease wins for both", () => {
  // GitHub's comment list is the one order both read. Each pass saw no lease, so each wrote its own.
  const a = leased(11, { holder: "run:1", route: "actions", action: "merge" }, 0);
  const b = leased(12, { holder: "box:1:ab:m:b", route: "local", action: "review" }, 0);
  const readBack = (list, holder) => leaseVerdict(leaseOf(list, 7, NOW + 1000), holder);
  // Written in the same second: the comment GitHub numbered first is the older, whatever order the list comes in.
  for (const list of [[a, b], [b, a]]) assert.deepEqual([readBack(list, "run:1"), readBack(list, "box:1:ab:m:b")], ["mine", "other"]);
  // Exactly one of them holds it, and the loser, having deleted its own, leaves the winner's alone.
  assert.equal(leaseOf([a], 7, NOW + 1000).holder, "run:1");
  // The later writer reads back before the earlier one's comment shows: it holds for now, and the earlier writer's own
  // read then shows both, where it is the older: the later one finds that at its next renewal and stops.
  assert.equal(readBack([b], "box:1:ab:m:b"), "mine");
  assert.deepEqual([readBack([a, b], "run:1"), leaseOf([a, b], 7, NOW + 1000).holder], ["mine", "run:1"]);
  // An older lease that expired (its holder went away) does not win: the oldest unexpired one does.
  const dead = leased(3, { holder: "run:0", route: "actions", action: "work" }, -60, -30);
  assert.deepEqual([readBack([dead, a, b], "run:1"), readBack([dead, a, b], "run:0")], ["mine", "other"]);
  // A holder that renewed keeps its place by when its lease was first written, not by its last renewal.
  const renewed = (c, who, min) => ({ ...c, body: leaseBody(7, { ...who, since: at(0), renewed: NOW + min * 60_000 }) });
  assert.equal(leaseOf([renewed(a, { holder: "run:1", route: "actions", action: "merge" }, 10), renewed(b, { holder: "box:1:ab:m:b", route: "local", action: "review" }, 11)], 7, NOW + 11 * 60_000).holder, "run:1");
  // Both expired: nobody holds it (the newest is read as a holder gone), and a pass that reads that back has no answer.
  assert.equal(leaseVerdict(leaseOf([a, b], 7, NOW + LEASE_MS + 60_000), "run:1"), "unread");
});

test("#1163: a loop that takes over a gone loop's lease goes on from its stint: the exit its stage wrote first starts the review at once", () => {
  const dead = { holder: "box:1:ab:m:b:stage:7", route: "local", action: "work" };
  const who = { holder: "box:2:cd:m:b:stage:7", route: "local", action: "work" };
  const delivered = [exit("delivered", -2, { pr: 40 })];
  // The dead loop's lease, still live or expired by the time its stage ended, with the stage's exit written under it.
  for (const left of [leased(1, dead, -30, -1), leased(1, dead, -30, -20)]) {
    const take = leaseTake([left], 7, who, NOW, { gone: (l) => l.holder === dead.holder });
    const more = { exits: delivered, pr: open({ review: true }), lease: leaseOf([comment(2, take.body, { created: at(0) })], 7, NOW), holder: who.holder, issue: { ...facts().issue, local: true } };
    is(more, "In review", "start review");
    const f = facts(more);
    assert.equal(startVerdict({ facts: f, decision: reconcile(f), stage: "review", route: "local" }), "go");
  }
});

test("#1326: a take says whether it adopted another holder's pick in place, or found no pick and writes its own", () => {
  const pick = { holder: "run:5", route: "actions", action: "start work" };
  const who = { holder: "run:5:work:7", route: "actions", action: "work" };
  const adopt = (l) => l.action === "start work";
  const taken = leaseTake([leased(1, pick, -2, -1)], 7, who, NOW, { adopt });
  assert.deepEqual([taken.own, taken.adopted, leaseOf([comment(1, taken.body, { created: at(-2) })], 7, NOW).holder], [true, true, who.holder]);
  const fresh = leaseTake([], 7, who, NOW, { adopt });
  assert.deepEqual([fresh.own, fresh.adopted], [false, false]);
});

test("a pass's holder: the one its parent handed it, else its route and workflow run, so a pick's lease is its job's", () => {
  assert.equal(holderOf({ PENDULUM_LEASE_HOLDER: "box:1:ab:m:b", GITHUB_RUN_ID: "5" }, "local"), "box:1:ab:m:b");
  // The dispatcher's job and the work job it starts, the launcher's and its sandbox stage: one workflow run, one holder.
  assert.equal(holderOf({ GITHUB_RUN_ID: "5" }, "actions"), "run:5");
  assert.equal(holderOf({ GITHUB_RUN_ID: "5" }, "sandbox"), "run:5");
});

test("exit records are read from Pendulum's own comment since the last restart, the newest one timed by GitHub", () => {
  const body = (list) => `<!-- pendulum:7:exits -->\n<!-- pendulum:exits ${JSON.stringify(list)} -->\ntext`;
  const first = exitRecord({ kind: "delivered", stage: "work", pr: 40, delivers: ["i1"], at: at(-30) });
  const second = exitRecord({ kind: "blocked", stage: "review", pr: 40, cause: "work", reason: "red --> still red", at: at(-9) });
  assert.equal(second.reason, "red -> still red");
  const read = exitsOf([comment(5, body([first, second]), { created: at(-30), updated: at(-10) })], 7);
  assert.deepEqual(read.records.map((r) => [r.kind, r.at]), [["delivered", at(-30)], ["blocked", at(-10)]]);
  assert.deepEqual(exitsOf([comment(5, body([first]), { user: { login: "stranger", type: "User" } })], 7).records, []);
  const restart = comment(6, `<!-- pendulum:7:restart:20261203T115500Z -->\n<!-- pendulum:restart {"at":"${at(-5)}"} -->`, { created: at(-5) });
  assert.deepEqual(exitsOf([comment(5, body([first]), { created: at(-30) }), restart], 7).records, []);
  assert.throws(() => exitRecord({ kind: "skipped", stage: "work" }));
});

test("#1595: a Block an older version wrote with a kept merge on its record is read as any Block, and a go resumes it", () => {
  const kept = { sha: "c".repeat(40), from: "a".repeat(40), onto: "b".repeat(40), host: null, ref: "refs/pendulum-kept/7", generated: [], paths: [{ path: "doc.txt", side: "main", hunks: [{ at: 1, header: "@@ -2 +2 @@" }] }], omitted: { paths: 0, hunks: 0 } };
  const body = `<!-- pendulum:7:exits -->\n<!-- pendulum:exits ${JSON.stringify([{ ...exitRecord({ kind: "blocked", stage: "work", cause: "work", pr: 40, at: at(-10) }), kept }])} -->`;
  const read = factsOf({ issue: issue(), comments: [comment(5, body, { created: at(-10) })], now: NOW, maxParts: 6 });
  assert.deepEqual([reconcile(read).state, reconcile(read).action], ["Blocked", "nothing"]);
  assert.equal(reconcile({ ...read, go: at(-1) }).action, "start work");
});

test("factsOf reads only what a person set on the issue and Pendulum's own records: a state label on it changes nothing", () => {
  const body = `<!-- pendulum:7:exits -->\n<!-- pendulum:exits ${JSON.stringify([exitRecord({ kind: "blocked", stage: "work", cause: "work", at: at(-10) })])} -->`;
  const comments = [comment(5, body, { created: at(-10) })];
  const plain = factsOf({ issue: issue(), comments, now: NOW, maxParts: 6 });
  const labelled = factsOf({ issue: issue(["pendulum:objective", "pendulum:running", "pendulum:in-review"]), comments, now: NOW, maxParts: 6 });
  assert.deepEqual(labelled, plain);
  assert.equal(reconcile(labelled).state, "Blocked");
  assert.equal(factsOf({ issue: issue(["pendulum:objective", "pendulum:draft", "pendulum:local"]), comments: [], now: NOW, maxParts: 6 }).issue.draft, true);
  assert.deepEqual(factsOf({ issue: issue(), comments: [], now: NOW, pr: { number: 40, state: "closed", merged_at: at(-1), labels: [{ name: "pendulum:review-trigger" }], head: { sha: "c" }, mergeable_state: "dirty" }, maxParts: 6 }).pr, { number: 40, state: "merged", draft: false, head: "c", base: "conflicting", mergeableState: "dirty", review: true, labels: ["pendulum:review-trigger"], mergedAt: at(-1), closedAt: null });
  // The plan ledger is read from Pendulum's own plan comment, below the plan; a stranger's copy of it is no ledger.
  const plan = `<!-- pendulum:7:plan -->\n## Plan\n\n${ledgerLine(ledger(["i1"]))}\n### Plan ledger`;
  assert.deepEqual(factsOf({ issue: issue(), comments: [comment(6, plan)], now: NOW, maxParts: 6 }).ledger, ledger(["i1"]));
  assert.equal(factsOf({ issue: issue(), comments: [comment(6, plan, { user: { login: "stranger", type: "User" } })], now: NOW, maxParts: 6 }).ledger, null);
});

test("#950: the split's cap is the max_parts the pass read: six merged parts with work left go on under 8, and facts without it throw", () => {
  const followed = [31, 32, 33, 34, 35].map((n, i) => exitRecord({ kind: "followed", stage: "dispatch", followed: n, at: at(-90 + i) }));
  const records = [...followed, exitRecord({ kind: "delivered", stage: "review", pr: 40, delivers: ["i6"], at: at(-30) })];
  const comments = [comment(5, `<!-- pendulum:7:exits -->\n<!-- pendulum:exits ${JSON.stringify(records)} -->`, { created: at(-30) }), comment(6, `<!-- pendulum:7:plan -->\n## Plan\n\n${ledgerLine(ledger(["i1", "i2", "i3", "i4", "i5", "i6", "i7", "i8"], { i1: 31, i2: 32, i3: 33, i4: 34, i5: 35 }))}\n### Plan ledger`)];
  const read = { issue: issue(), comments, pr: { number: 40, state: "closed", merged_at: at(-1), head: { sha: "a" } }, now: NOW };
  const d = reconcile(factsOf({ ...read, maxParts: 8 }));
  assert.deepEqual([d.state, d.action, d.followed], ["Queued", "next part", 40]);
  assert.throws(() => factsOf(read), /max_parts/);
});

test("the records a pass writes are facts too: an answered Question starts its answer pass, a followed part starts the next, a finished Objective is tidied no more", () => {
  is({ exits: [exit("question", -20, { form: "issue" }), exit("answered", -5, { stage: "dispatch" })] }, "Queued", "answer pass");
  is({ exits: [exit("delivered", -20, { pr: 40, delivers: ["i1"] }), exit("followed", -5, { stage: "dispatch", followed: 40 })], pr: merged() }, "Queued", "start work");
  is({ exits: [exit("delivered", -20, { pr: 40 }), exit("finished", -5, { stage: "dispatch", followed: 40 })], pr: merged(), issue: { ...facts().issue, open: false } }, "Done", "nothing");
  // A person's go after a delivery (its PR made a draft, then started again) puts it back to its work stage.
  is({ exits: [exit("delivered", -20, { pr: 40 })], pr: open({ review: true }), go: at(-1) }, "Queued", "start work");
  // A review that waited (a third-party reviewer) is owed again once its PR's review label is back on.
  is({ exits: [exit("delivered", -30, { pr: 40 }), exit("waiting", -10, { pr: 40, stage: "review", event: "third-party" })], pr: open({ review: true }) }, "In review", "start review");
});

test("a lost runner stage decides nothing until its job is read; a paused local stage whose loop never came back Blocks as a setup gap", () => {
  const gone = lease({ live: false, renewed: NOW - 20 * 60_000 });
  assert.equal(is({ lease: gone }, "Running", "wait").event, "lost-read");
  assert.equal(is({ lease: gone, lost: { wait: "job", until: NOW + 60_000 } }, "Running", "wait").until, NOW + 60_000);
  const away = lease({ live: false, route: "local", holder: "box:1:ab:m:b", since: at(-26 * 60), renewed: NOW - 25 * 3600_000 });
  const paused = [exit("paused", -25 * 60, { event: "outage" })];
  assert.equal(is({ lease: away, exits: paused }, "Blocked", "block").cause, "setup");
  assert.equal(is({ lease: { ...away, renewed: NOW - 3600_000 }, exits: paused }, "Running", "wait").event, "local-pause");
  // A review's pick is the review job's own start.
  is({ lease: lease({ holder: "actions:9", action: "start review" }), exits: [exit("delivered", -20, { pr: 40 })], pr: open({ review: true }) }, "In review", "start review");
});

test("on Actions an Objective's work job and its review job (which merges) share one concurrency group", async () => {
  const { readFileSync } = await import("node:fs");
  const template = readFileSync(new URL("../workflow-template.yml", import.meta.url), "utf8");
  // The work job names its Objective by issue, the review job by its PR's branch (pendulum/<issue>): one group.
  assert.match(template, /concurrency: \{ group: "pendulum-pendulum\/\$\{\{ matrix\.issue \}\}", cancel-in-progress: false \}/);
  assert.match(template, /name: review \(\$\{\{ github\.head_ref \}\}\)[^]*?startsWith\(github\.head_ref, 'pendulum\/'\)[^]*?concurrency: \{ group: "pendulum-\$\{\{ github\.head_ref \}\}", cancel-in-progress: false \}/);
});

test("#908: a review stage that ended only waiting for its head's checks is taken up again once they end, not before", () => {
  const sha = "b".repeat(40);
  const wait = checksWaitOf([exitRecord({ kind: "waiting", stage: "review", event: "checks", on: sha, until: "2026-12-10T12:00:00Z" })]);
  const now = Date.parse("2026-12-10T10:00:00Z");
  assert.deepEqual([checksWaitResume({ wait, head: sha, done: false, now }), checksWaitResume({ wait, head: sha, done: true, now })], [null, "done"]);
});

test("#908: a review stage waiting on its head's checks is taken up again once the PR conflicts, though its head and checks are unchanged", () => {
  const sha = "c".repeat(40);
  const wait = checksWaitOf([exitRecord({ kind: "waiting", stage: "review", event: "checks", on: sha, until: "2026-12-10T12:00:00Z" })]);
  assert.equal(checksWaitResume({ wait, head: sha, done: false, conflict: true, now: Date.parse("2026-12-10T10:00:00Z") }), "conflict");
});

test("#908: a parked review is taken up again where the stage's own wait would have ended: a hung required check, or one never started past the appear bound", () => {
  const sha = "d".repeat(40);
  const wait = checksWaitOf([exitRecord({ kind: "waiting", stage: "review", event: "checks", on: sha, until: "2026-12-10T14:00:00Z", at: "2026-12-10T10:00:00Z" })]);
  const at = (t) => Date.parse(`2026-12-10T${t}Z`);
  assert.deepEqual(
    [checksWaitResume({ wait, head: sha, done: false, hung: true, now: at("10:05:00") }), checksWaitResume({ wait, head: sha, done: false, missing: true, now: at("10:05:00") }), checksWaitResume({ wait, head: sha, done: false, missing: true, now: at("10:20:00") })],
    ["hung", null, "missing"],
  );
});

test("#908: a checks wait the review label was put back on since is no live wait: the review stage that took it up has not written its exit yet", () => {
  const exits = [exitRecord({ kind: "waiting", stage: "review", event: "checks", on: "e".repeat(40), until: "2026-12-10T14:00:00Z", at: "2026-12-10T10:00:00Z" })];
  assert.deepEqual([checksWaitOf(exits, { labelledAt: "2026-12-10T10:30:00Z" }), checksWaitOf(exits, { labelledAt: "2026-12-10T09:00:00Z" })?.sha], [null, "e".repeat(40)]);
});

test("#908: an unlabelled In review Objective parked on its checks is owed its review from that wait, as a third-party wait is", () => {
  assert.deepEqual(owedWait({ thirdParty: null, checks: { sha: "f".repeat(40), at: 1000, until: null } }), { updatedAt: 1000 });
});

test("#908: the lost-review sweep leaves a PR parked on its checks with no review label to the checks pass", () => {
  const facts = { lease: null, issue: { local: false }, pr: { state: "open", draft: false, review: false } };
  assert.equal(reviewUnbegun({ facts, decision: { action: "start review", resumes: "checks" } }), false);
});

test("#996: an Objective its listing shows unchanged is not read again, nor after the loop's own lease renewal; any other change is", () => {
  const issue = { number: 7, updated_at: "2026-12-10T10:00:00Z", comments: 2, labels: [{ name: "pendulum:objective" }] };
  const comments = [{ id: 1, body: "plan" }, { id: 2, body: "lease", updated_at: "2026-12-10T10:00:00Z" }];
  const kept = keptOf(issue, { comments, events: [{ event: "commented", id: 2, body: "lease" }] });
  const renewed = keptAfterEdit(kept, { id: 2, body: "lease renewed", updated_at: "2026-12-10T10:02:00Z" });
  const now = { ...issue, updated_at: "2026-12-10T10:02:00Z" };
  assert.deepEqual(
    [keptReads(kept, issue)?.comments, keptReads(kept, now), keptReads(renewed, now)?.events[0].body, keptReads(renewed, { ...now, comments: 3 }), keptReads(renewed, { ...now, labels: [] })],
    [comments, null, "lease renewed", null, null],
  );
  // A status label is no change a reader looks for (#1712).
  const status = { ...issue, labels: [...issue.labels, { name: "pendulum:checks" }] };
  assert.deepEqual([keptReads(kept, status)?.comments, keptReads(kept, { ...issue, labels: [...issue.labels, { name: "pendulum:in-review" }] })], [comments, null]);
  // An answer posted after another reader's earlier read: this listing shows it, so those older comments are not kept as
  // its, and the next tick reads them again.
  const answered = { ...issue, updated_at: "2026-12-10T10:01:00Z", comments: 3 };
  const before = keptOf(issue, { comments });
  const after = keptStamp(answered, { comments }, { given: true, listedAt: 1 }) ?? before;
  assert.equal(keptReads(after, answered), null);
});

test("an Objective whose stage runs in this loop keeps its read through the stage's edits, until a label, a comment, the stage's end or a lease gone quiet", async () => {
  const SINCE = NOW - 60_000;
  const issue = { number: 7, updated_at: at(0), comments: 2, labels: [{ name: "pendulum:objective" }, { name: "pendulum:running" }] };
  const comments = [comment(1, "plan"), leased(2, { holder: "loop:stage:7", route: "local", action: "work", compares: false }, 0)];
  const kept = { ...keptOf(issue, { comments, events: [] }), checked: NOW };
  const edited = { ...issue, updated_at: at(1) };
  const taken = (listed, { since = SINCE, now = NOW + 60_000, from = kept } = {}) => keptReads(from, listed, { since, now })?.comments ?? null;
  assert.equal(taken(edited), comments);
  assert.deepEqual(
    {
      label: taken({ ...edited, labels: [{ name: "pendulum:objective" }, { name: "pendulum:in-review" }] }),
      comment: taken({ ...edited, comments: 3 }),
      // No stage of this loop: ended since the listing, or another loop's.
      ended: taken(edited, { since: null }),
      // Read before this stage took the lease.
      before: taken(edited, { since: NOW + 1 }),
      // Its lease, as that read shows it, has run out by now.
      quiet: taken(edited, { now: NOW + LEASE_MS }),
    },
    { label: null, comment: null, ended: null, before: null, quiet: null },
  );
});

test("a read kept through a stage's edits is never kept as the newer listing's, and its timeline is not read again either", async () => {
  const repo = { full: "acme/app" };
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  const issue = { number: 7, updated_at: stamp, comments: 1, labels: [] };
  const comments = [comment(2, leaseBody(7, { holder: "loop:stage:7", route: "local", action: "work", compares: false, since: stamp, renewed: now }), { created: stamp })];
  const kept = { ...keptOf(issue, { comments, events: [{ event: "labeled" }] }), checked: now };
  const edited = { ...issue, updated_at: new Date(now + 1000).toISOString() };
  const running = await tickGiven(repo, kept, edited, {}, { since: now - 1 });
  const same = await tickGiven(repo, kept, issue, {}, { since: now - 1 });
  assert.deepEqual([running.read.comments, running.given, same.given], [comments, true, false]);
  assert.equal(keptStamp(edited, running.read, { given: running.given, listedAt: now + 1000 }), null);
  let reads = 0;
  await keptTimeline(repo, new Map([[7, kept]]), edited, {}, async () => ((reads += 1), []), { since: now - 1 });
  assert.equal(reads, 0);
});

test("#1681: a kept timeline is read again only once its issue's listing changed, and a kept PR only once what GitHub has of it did", async () => {
  const issue = { number: 7, updated_at: "2026-12-10T10:00:00Z", comments: 0, labels: [] };
  const keptBy = new Map([[7, keptOf(issue, { comments: [] })]]);
  let reads = 0;
  const timeline = (listed) => keptTimeline({ full: "acme/app" }, keptBy, listed, {}, async () => [{ event: "labeled", at: (reads += 1) }]);
  await timeline(issue);
  assert.deepEqual([await timeline(issue), reads], [[{ event: "labeled", at: 1 }], 1]);
  const changed = { ...issue, updated_at: "2026-12-10T10:01:00Z" };
  await timeline(changed);
  assert.equal(reads, 2);
  // With no kept comments of this listing beside it, it is not kept alone.
  const none = new Map();
  await keptTimeline({ full: "acme/app" }, none, issue, {}, async () => []);
  assert.equal(none.size, 0);

  const pr = { state: "open", updated_at: "2026-12-10T10:00:00Z", draft: false, mergeable: true, mergeable_state: "clean", head: { sha: "a", repo: { pushed_at: "1" } }, base: { sha: "b", ref: "main" } };
  const now = { updatedAt: pr.updated_at, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: "a", baseRefOid: "b", baseRefName: "main" };
  assert.equal(prUnchanged(pr, now), true);
  for (const change of [{ updatedAt: "2026-12-10T10:00:01Z" }, { isDraft: true }, { mergeable: "CONFLICTING" }, { mergeStateStatus: "BEHIND" }, { headRefOid: "c" }, { baseRefOid: "c" }, { baseRefName: "next" }]) assert.equal(prUnchanged(pr, { ...now, ...change }), false, JSON.stringify(change));
  assert.equal(prUnchanged({ ...pr, mergeable: null, mergeable_state: "unknown" }, { ...now, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }), false);
  assert.equal(prUnchanged(pr, undefined), false);
});

test("#1393: a Block made before its stage's harness started is resumed by Pendulum itself, once per Pendulum version; any other Block waits for a person", () => {
  const block = exit("blocked", -30, { stage: "review", cause: "pendulum", by: "0.1.0", launch: true });
  is({ exits: [block] }, "Blocked", "nothing");
  // The dispatcher's one rule answers, and the record names why: a launch here, the command settings for #1392's.
  const resume = ownResume([block], { commands: "aaaa", version: "0.1.0" });
  assert.deepEqual([resume.kind, resume.cause, resume.launch], ["resumed", "launch", "0.1.0"]);
  const d = is({ exits: [block, exitRecord({ ...resume, stage: "dispatch", at: at(-1) })] }, "Queued", "start work");
  assert.equal(d.why, resume.reason);
  // A Block names its writer, and one applied after a pass that never started carries the fact; the work's own never does.
  const written = exitRecord({ kind: "blocked", stage: "review", by: "0.1.0", ...blockFields({ issue: 7, cause: "pendulum", unstarted: true }) });
  assert.deepEqual([written.by, written.launch], ["0.1.0", true]);
  assert.equal(blockFields({ issue: 7, cause: "work", unstarted: true }).launch, undefined);
  // Its launch failed again under the version that resumed it: it waits, and the next version resumes it once more.
  const again = [block, exit("resumed", -20, { stage: "dispatch", cause: "launch", launch: "0.1.0" }), exit("blocked", -10, { stage: "work", cause: "pendulum", by: "0.1.0", launch: true })];
  assert.equal(launchResume(again, "0.1.0"), null);
  assert.equal(launchResume(again, "0.1.1").launch, "0.1.1");
  // Pendulum's Block for another reason is a person's to resume.
  assert.equal(launchResume([exit("blocked", -5, { cause: "pendulum", by: "0.1.0", reason: "its stage was lost" })], "0.1.0"), null);
});

test("#1376: with auto_merge and no required check, the merge pass Blocks as a setup gap instead of merging on Pendulum's validation alone", async () => {
  const mine = { self: "pendulum[bot]", reviews: [[{ id: 1, user: bot, body: `${marker(2, "review")}\nPendulum reviewer`, submitted_at: at(-60) }]], required: [[]] };
  const pass = await mergeOf({ checkNames: null }, mine);
  assert.deepEqual([pass.value, pass.names.includes("merge")], ["unchecked", false]);
  const d = is({ exits: [exit("delivered", -10, { pr: 40, stage: "review" })], pr: open(), merge: { how: "unchecked", report: {} } }, "Blocked", "block");
  assert.equal(d.cause, "setup");
  // No protection (404), or protection closed to the token (403, as the App's): no classic check, so the Block; a rate
  // limit or a transient failure is no fact, and the pass waits.
  assert.deepEqual([{ status: 404 }, { status: 403 }, { status: 403, rateLimited: true }, { status: 502 }].map(classicUnseen), [true, true, false, false]);
});

test("a refused close of a merged Objective's issue is done when the issue is closed, and no refusal after a merge Blocks the review stage (#1592)", async () => {
  const refused = Object.assign(new Error("x"), { status: 422 });
  const down = Object.assign(new Error("x"), { status: 502 });
  const close = (e, state) => {
    const steps = closeSteps();
    steps.next();
    assert.deepEqual(steps.throw(e).value, { read: "issue" });
    return steps.next({ state });
  };
  assert.equal(close(refused, "closed").value, "stood");
  assert.throws(() => close(refused, "open"), (e) => e === refused);
  assert.throws(() => close(down, "closed"), (e) => e === down);
  const left = (e, merged) => {
    const steps = mergeLeft(e);
    const first = steps.next();
    return first.done ? first.value : steps.next({ merged }).value;
  };
  assert.deepEqual([left(refused, true), left(refused, false), left(down, false)], ["follow", null, "merge"]);
  const unread = mergeLeft(refused);
  unread.next();
  assert.equal(unread.throw(down).value, "merge");
  const after = await afterMerge(() => Promise.reject(Object.assign(new Error("x"), { status: 422 }))).catch((e) => e);
  assert.deepEqual(mergeLeft(after).next(), { value: "follow", done: true });
});

test("a delivery whose PR GitHub will not mark ready Blocks, and one it marks stays delivered", async () => {
  const draft = { number: 40, draft: true };
  const refused = { exit: "delivered" };
  assert.equal(await readied(refused, draft, () => Promise.reject(Object.assign(new Error("x"), { status: 403 }))), draft);
  assert.deepEqual([refused.exit, refused.cause], ["blocked", "pendulum"]);
  const marked = { exit: "delivered" };
  assert.deepEqual([(await readied(marked, draft, async (p) => ({ ...p, draft: false }))).draft, marked.exit], [false, "delivered"]);
});

test("a repeated keyed Block edits its notice so it sorts after intervening Blocks", () => {
  const mark = marker(7, "blocked", PROBE_STOP_KEY);
  const body = (min) => blockedBody({ issue: 7, stage: "work", reason: "gap", key: PROBE_STOP_KEY, repo: { full: "o/r" } }, new Date(at(min)));
  const first = commentChange(null, mark, body(-2));
  assert.notEqual(commentChange({ body: first }, mark, body(0)), null);
});

test("a Block whose notice never reached the issue is found by a later pass until one is there, and by none after", () => {
  const c = (body, min) => ({ id: min, user: bot, body, created_at: at(min), updated_at: at(min) });
  const record = exitRecord({ kind: "blocked", stage: "dispatch", cause: "work", reason: "split into 2 PRs", followed: 40 });
  const notice = (mark, min) => c(`${mark}\n${blockedBody({ issue: 7, stage: record.stage, reason: record.reason, cause: record.cause, repo: { full: "o/r" } })}`, min);
  const exits = c(exitsBody(7, [record], { env: {} }), 0);
  const earlier = notice(marker(7, "blocked", "dispatch:123-1"), -5);
  const owed = blockUnsaid([earlier, exits], 7);
  assert.deepEqual([owed.followed, owed.at], [40, at(0)]);
  assert.equal(blockUnsaid([earlier, exits, notice(lateBlockMark(7, owed), 1)], 7), null);
  assert.equal(blockUnsaid([notice(marker(7, "blocked", "git-identity:dispatch:ab12"), -5), exits], 7), null);
  assert.equal(blockUnsaid([exits], 7, { writersKnown: false }), null);
});

test("a Question whose notice never reached the issue is posted whole from its record by a later pass, once", () => {
  const c = (body, min) => ({ id: min, user: bot, body, created_at: at(min), updated_at: at(min) });
  const question = `Which port? ${"It is read by both services. ".repeat(20)}`;
  const record = exitRecord({ kind: "question", stage: "work", form: "issue", reason: "question: Which port?", question });
  const exits = c(exitsBody(7, [record], { env: {} }), 0);
  const owed = questionUnsaid([exits], 7);
  const [notice] = lateQuestion(7, owed, null);
  assert.ok(notice.body.includes(question));
  assert.equal(questionUnsaid([exits, c(`${notice.mark}\n${notice.body}`, 1)], 7), null);
  // Pasted text can hold a line separator or an end of comment: neither may cost the record, or those before it.
  const pasted = "Which\u2028port\u2029--> ?";
  assert.deepEqual(exitRecordsIn(exitsBody(7, [record, { ...record, question: pasted }], { env: {} })).map((r) => r.question), [undefined, pasted]);
  // A question too long for the record comment never keeps the record itself, or the ones before it, from being written.
  const long = exitRecordsIn(exitsBody(7, [record, { ...record, question: "x".repeat(70_000) }], { env: {} }));
  assert.deepEqual(long.map((r) => r.question), [undefined, undefined]);
});

test("#1712: an Objective with no open PR shows queued while a slot is all it waits for, its stage's status while one runs, and none once stopped or behind a blocker", () => {
  const shows = (more = {}, on = {}) => {
    const f = facts({ ...more, issue: { ...facts().issue, ...on } });
    return prStatus(f, reconcile(f));
  };
  assert.deepEqual([shows(), shows({ exits: [exit("blocked", -5)], go: at(-1) })], ["pendulum:queued", "pendulum:queued"]);
  assert.deepEqual([shows({ lease: lease() }), shows({ exits: [exit("blocked", -5)] })], ["pendulum:building", "pendulum:blocked"]);
  assert.deepEqual([shows({}, { blocked: ["#3"] }), shows({}, { draft: true })], ["", ""]);
  // Not known, or about to be said by another: what it shows stays.
  assert.deepEqual([shows({}, { blockersUnread: 1 }), shows({ lease: lease({ action: "start work" }) }), shows({ lease: { unread: true } }), shows({}, { open: false })], [null, null, null, null]);
});

test("#1709: an open PR shows one status, from who holds it, reconcile's decision and what the merge pass did", () => {
  const delivered = exit("delivered", -10, { pr: 40 });
  const reviewed = [delivered, exit("delivered", -5, { pr: 40, stage: "review" })];
  const waits = (event, more = {}) => [delivered, exit("waiting", -5, { pr: 40, stage: "review", event, until: at(30), ...more })];
  const shows = (more, done = null) => {
    const f = facts({ pr: open(), exits: reviewed, ...more });
    return prStatus(f, reconcile(f), done)?.replace("pendulum:", "") ?? null;
  };
  const merge = (how, more = {}) => shows({}, { state: "In review", action: "wait", how, ...more });
  const dirty = { pr: open({ mergeableState: "dirty", base: "conflicting" }) };
  const cases = {
    // A stage holds it.
    building: [shows({ exits: [], pr: open({ draft: true }), lease: lease() })],
    fixing: [shows({ exits: [delivered], lease: lease() }), shows({ ...dirty, lease: lease() })],
    reviewing: [shows({ exits: [delivered], pr: open({ review: true }), lease: lease({ action: "review" }) })],
    // It goes on by itself.
    "review-queued": [shows({ exits: [delivered], pr: open({ review: true }) }), shows({ exits: waits("usage-limit") }), shows({ exits: waits("third-party") }), merge("re-review", { action: "start review" })],
    "fix-queued": [shows(dirty, { state: "In review", action: "send back" }), shows({ exits: [delivered, exit("blocked", -5)], go: at(-1) }), shows({ exits: [delivered], lease: lease({ action: "start work" }) })],
    conflict: [shows(dirty, { state: "In review", action: "wait", held: { on: 3 } }), merge("conflict", { held: { on: 3 } })],
    checks: [shows({ exits: waits("checks") }), shows({ exits: waits("base") }), merge("pending"), merge("red-wait"), merge("behind", { action: "update branch", updated: true })],
    merging: [merge("queued"), merge("in-queue"), merge("order-wait"), merge("behind", { held: { on: 3 } })],
    // A person is needed.
    "needs-person": [shows({ autoMerge: false }), merge("held"), merge("person-threads"), shows({ exits: waits("account-labels") })],
    paused: [shows({ pr: open({ draft: true }), issue: { ...facts().issue, draft: true } }), shows({ exits: [delivered], pr: open({ draft: true }) }), shows({ exits: [delivered, exit("stopped", -1)], pr: open({ draft: true }), issue: { ...facts().issue, blocked: ["#3"] } })],
    question: [shows({ exits: [delivered, exit("question", -1, { form: "pr", pr: 40 })], pr: open({ draft: true }) }), merge("ask", { state: "Question" })],
    blocked: [shows({ exits: [delivered, exit("blocked", -1)] }), merge("red", { state: "Blocked", action: "block" })],
    // Nothing is said: what it shows stays.
    null: [shows({ pr: merged() }), shows({ pr: null }), shows({}), merge("merged"), merge("lease"), shows({ lease: { unread: true } }), shows(dirty, { state: "In review", action: "wait", retry: "merge order" })],
  };
  for (const [want, got] of Object.entries(cases)) assert.deepEqual(got, got.map(() => (want === "null" ? null : want)), want);
});
