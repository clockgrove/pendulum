// reconcile (lib/reconcile.mjs) decides an Objective's state and next action from plain facts: every pass asks it, so
// these cases are the whole decision, with no GitHub in them. The lease and the exit records are read from comments
// given as plain values.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEASE_MS, PROJECTION, STATES, closesObjective, epochOf, exitRecord, exitsOf, factsOf, holderOf, holderRun, lastBlockAt, leaseBody, leaseOf, leaseVerdict, reconcile, remainingOf, splitPartOf, stintOf, writes } from "../scripts/lib/reconcile.mjs";
import { jobEndedInStint, outageSince, stintKey } from "../scripts/lib/relaunch.mjs";
import { setSelf } from "../scripts/lib/logic.mjs";

setSelf("pendulum[bot]");
const NOW = Date.parse("2026-12-03T12:00:00Z");
const at = (min) => new Date(NOW + min * 60_000).toISOString();
const bot = { login: "pendulum[bot]", type: "Bot" };
const issue = (labels = ["pendulum:objective"], state = "open") => ({ number: 7, state, labels: labels.map((name) => ({ name })) });
const exit = (kind, min, more = {}) => ({ kind, stage: "work", at: at(min), ...more });
const open = (more = {}) => ({ number: 40, state: "open", draft: false, head: "a".repeat(40), base: "clean", mergeableState: "clean", review: false, ...more });
const merged = (number = 40) => ({ ...open({ number }), state: "merged" });
const lease = (more = {}) => ({ holder: "actions:1", route: "actions", action: "work", since: at(-5), renewed: NOW - 60_000, expires: NOW - 60_000 + LEASE_MS, live: true, ...more });
/** Facts as a pass assembles them: an open Objective with nothing else, plus what the case says. */
const facts = (more = {}) => ({ now: NOW, issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: false }, lease: null, exits: [], pr: null, holder: "actions:9", go: null, answered: null, merge: null, rebase: null, queue: false, wait: null, lost: null, resume: false, autoMerge: true, maxParts: 6, pauseMs: 24 * 3600_000, ...more });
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

test("Question: one asked on the issue resumes on a maintainer's answer; one its PR asks, on the PR marked ready", () => {
  const asked = [exit("question", -10, { form: "issue" })];
  is({ exits: asked }, "Question", "nothing");
  assert.equal(is({ exits: asked, answered: at(-1) }, "Queued", "answer pass").stage, "work");
  const onPr = [exit("question", -10, { form: "pr", pr: 40, stage: "review" })];
  is({ exits: onPr, pr: open({ draft: true }) }, "Question", "nothing");
  assert.equal(is({ exits: onPr, pr: open() }, "In review", "answer pass").stage, "review");
});

test("Blocked: a Block stands until a person who can push resumes it after it", () => {
  const blocked = [exit("blocked", -10, { cause: "work", reason: "a required check is red" })];
  is({ exits: blocked }, "Blocked", "nothing");
  is({ exits: blocked, go: at(-20) }, "Blocked", "nothing");
  is({ exits: blocked, go: at(-1) }, "Queued", "start work");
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
  assert.deepEqual([after("person-threads").action, after("person-threads").event], ["wait", "person"]);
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

test("a wait a stage recorded stands until its event: then its stage starts again", () => {
  const waiting = [exit("waiting", -10, { pr: 40, stage: "review", event: "third-party" })];
  assert.equal(is({ exits: waiting, pr: open(), wait: { event: "third-party", until: NOW + 60_000 } }, "In review", "wait").until, NOW + 60_000);
  is({ exits: waiting, pr: open(), wait: { event: "third-party", over: true } }, "In review", "start review");
  is({ exits: [exit("paused", -10, { event: "usage-limit" })] }, "Running", "wait");
  is({ exits: [exit("paused", -10, { event: "usage-limit" })], resume: true }, "Running", "start work");
});

// ------------------------------------------------------------- the six bugs

test("#798: a split part that ended in a Question or a Block keeps Refs #N: whether a PR closes the Objective is read from its exit records alone", () => {
  // The part's delivery named two items left; the stage after it (an answer pass that asked a Question) named no part.
  const exits = [exit("delivered", -30, { pr: 40, remaining: 2 }), exit("question", -10, { pr: 40, stage: "review", form: "pr" })];
  assert.equal(remainingOf(exits, 40), 2);
  assert.equal(closesObjective(exits, 40), false);
  assert.equal(is({ exits: [...exits, exit("delivered", -5, { pr: 40, stage: "review" })], pr: open() }, "In review", "merge").closes, false);
  // Merged, the issue stays open and the next part is queued; it is not finished.
  assert.equal(is({ exits, pr: merged() }, "Queued", "next part").followed, 40);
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
  const part = split ? { remaining: 2 } : {};
  const name = split ? "a split part that leaves items" : "a one-PR Objective";
  test(`every exit kind on ${name}: the state it leaves, and what its PR's merge then does`, () => {
    const delivered = exit("delivered", -30, { pr: 40, ...part });
    const after = (kind, more = {}) => [delivered, exit(kind, -10, { pr: 40, stage: "review", ...more })];
    assert.equal(decided({ exits: [delivered], pr: open() }).state, "In review");
    assert.equal(decided({ exits: after("question", { form: "pr" }), pr: open({ draft: true }) }).state, "Question");
    assert.equal(decided({ exits: after("blocked", { cause: "work" }), pr: open({ draft: true }) }).state, "Blocked");
    assert.equal(decided({ exits: after("waiting", { event: "third-party" }), pr: open(), wait: { event: "third-party" } }).state, "In review");
    assert.equal(decided({ exits: after("paused", { event: "outage" }), pr: open() }).state, "In review");
    assert.equal(decided({ exits: after("stopped"), pr: open({ draft: true }) }).state, "Queued");
    assert.equal(decided({ exits: after("cancelled"), pr: open() }).action, "block");
    // Whatever the last stage's exit was, the part's merge is followed by what the part left.
    for (const kind of ["delivered", "question", "blocked", "waiting", "paused", "stopped", "cancelled"]) {
      const d = decided({ exits: after(kind), pr: merged() });
      assert.deepEqual([d.action, d.state, d.followed], split ? ["next part", "Queued", 40] : ["finish", "Done", 40], kind);
      assert.equal(closesObjective(after(kind), 40), !split, kind);
    }
  });
}

test("a split at max_parts with work left Blocks on its last part's merge; a followed merge is not followed twice", () => {
  const parts = [exit("followed", -90, { followed: 31 }), exit("delivered", -30, { pr: 40, remaining: 1 })];
  assert.deepEqual([decided({ exits: parts, pr: merged(), maxParts: 2 }).action, decided({ exits: parts, pr: merged(), maxParts: 2 }).cause], ["block", "work"]);
  is({ exits: [...parts, exit("followed", -1, { followed: 40 })], pr: merged() }, "Queued", "start work");
  assert.deepEqual(splitPartOf(parts, 40), { number: 2 });
  assert.equal(splitPartOf([exit("delivered", -30, { pr: 40 })], 40), null);
});

// ---------------------------------------------------------------- the lease

const comment = (id, body, { created = at(-5), updated = created, user = bot } = {}) => ({ id, body, created_at: created, updated_at: updated, user });

test("the lease is the oldest unexpired holder's: a later writer reads the other's name back and loses; an expired one is read as its holder gone", () => {
  const mine = comment(2, leaseBody(7, { holder: "actions:9", route: "actions", action: "merge", since: at(-1) }), { created: at(-1) });
  const theirs = comment(1, leaseBody(7, { holder: "box:1:ab:m:b", route: "local", action: "review", since: at(-3) }), { created: at(-3) });
  assert.equal(leaseVerdict(leaseOf([theirs, mine], 7, NOW), "actions:9"), "other");
  assert.equal(leaseVerdict(leaseOf([mine], 7, NOW), "actions:9"), "mine");
  // Renewed on GitHub's clock: the comment's last write, never the holder's own time.
  const stale = comment(1, theirs.body, { created: at(-60), updated: at(-20) });
  assert.equal(leaseOf([stale], 7, NOW).live, false);
  assert.equal(leaseOf([stale, mine], 7, NOW).holder, "actions:9");
  assert.equal(leaseOf([comment(1, theirs.body, { created: at(-60), updated: at(-1) }), mine], 7, NOW).holder, "box:1:ab:m:b");
  assert.equal(leaseOf([], 7, NOW), null);
  // A look-alike by someone Pendulum cannot vouch for is no lease.
  assert.equal(leaseOf([comment(3, mine.body, { user: { login: "stranger", type: "User" } })], 7, NOW), null);
  assert.deepEqual(leaseOf([comment(3, mine.body, { user: { login: "stranger", type: "User" } })], 7, NOW, { writersKnown: false }), { unread: true });
});

test("two holders race for one Objective's lease: each writes, then reads back, and the oldest unexpired lease wins for both", () => {
  // GitHub's comment list is the one order both read. Each pass saw no lease, so each wrote its own.
  const a = comment(11, leaseBody(7, { holder: "run:1", route: "actions", action: "merge", since: at(0) }), { created: at(0) });
  const b = comment(12, leaseBody(7, { holder: "box:1:ab:m:b", route: "local", action: "review", since: at(0) }), { created: at(0) });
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
  const dead = comment(3, leaseBody(7, { holder: "run:0", route: "actions", action: "work", since: at(-60) }), { created: at(-60), updated: at(-30) });
  assert.deepEqual([readBack([dead, a, b], "run:1"), readBack([dead, a, b], "run:0")], ["mine", "other"]);
  // A holder that renewed keeps its place by when its lease was first written, not by its last renewal.
  const renewed = { ...a, updated_at: at(10) };
  assert.equal(leaseOf([renewed, { ...b, updated_at: at(11) }], 7, NOW + 11 * 60_000).holder, "run:1");
  // Both expired: nobody holds it (the newest is read as a holder gone), and a pass that reads that back has no answer.
  assert.equal(leaseVerdict(leaseOf([a, b], 7, NOW + LEASE_MS + 60_000), "run:1"), "unread");
});

test("a work stint is its work lease: its start is the lease's `since`, its run the holder's, and no work lease is no stint", () => {
  const work = lease({ holder: "run:77", since: at(-5) });
  assert.equal(stintOf(work), at(-5));
  assert.equal(stintOf({ ...work, action: "start work", live: false }), at(-5), "a pick's lease no stage took yet, live or expired");
  for (const none of [null, { unread: true }, lease({ action: "review" }), lease({ action: "merge" }), lease({ since: "soon" })]) assert.equal(stintOf(none), null);
  // A relaunch takes a new lease: a new stint, so a new relaunch key, and a job from the stint before is not its job.
  const again = lease({ holder: "run:78", since: at(-1) });
  assert.notEqual(stintKey(stintOf(again)), stintKey(stintOf(work)));
  assert.equal(jobEndedInStint({ status: "completed", completed_at: at(-2) }, stintOf(work)), true, "the holder's job ended in the stint: judged within the lease");
  assert.equal(jobEndedInStint({ status: "completed", completed_at: at(-2) }, stintOf(again)), false, "ended before this stint began");
  assert.equal(jobEndedInStint({ status: "in_progress" }, stintOf(work)), false);
  assert.deepEqual([holderRun(work), holderRun(lease({ holder: "box:1:ab:m:b" })), holderRun(null)], ["77", null, null]);
  // The judged stage's Block is reconcile's, from the same facts with the holder read as gone.
  const d = reconcile(facts({ lease: { ...work, live: false }, lost: { relaunch: false, cause: "pendulum", reason: "worker job vanished" } }));
  assert.deepEqual([d.state, d.action, d.cause, d.reason], ["Blocked", "block", "pendulum", "worker job vanished"]);
});

test("the run of stages an Objective is in begins at its last restart or the exit that ended the run before; a delivery, a wait or a pause ends none", () => {
  const created = at(-900);
  assert.equal(epochOf({ created }), created);
  const run = [exit("blocked", -300), exit("delivered", -200, { pr: 40 }), exit("waiting", -100), exit("paused", -50)];
  assert.equal(epochOf({ exits: run, created }), at(-300), "work, its review and their resumes share one time");
  assert.equal(epochOf({ exits: [...run, exit("question", -20)], created }), at(-20));
  assert.equal(epochOf({ exits: run, restart: at(-250), created }), at(-250), "a restart after the Block");
  assert.equal(epochOf({ exits: run, restart: at(-400), created }), at(-300));
  assert.equal(epochOf({}), null);
  // The Block a counter starts over from, and an outage Block's anchor: both read from the records alone.
  assert.equal(lastBlockAt(run), at(-300));
  assert.equal(lastBlockAt([exit("delivered", -5)]), null);
  assert.equal(outageSince([exit("delivered", -9), exit("blocked", -3, { cause: "outage" })]), at(-9));
  assert.equal(outageSince([exit("blocked", -3, { cause: "outage" })]), new Date(0).toISOString());
  assert.equal(outageSince([exit("blocked", -3, { cause: "work" })]), null);
  assert.equal(outageSince([exit("blocked", -3, { cause: "outage" }), exit("delivered", -1)]), null);
});

test("a pass's holder: the one its parent handed it, else its route and workflow run, so a pick's lease is its job's", () => {
  assert.equal(holderOf({ PENDULUM_LEASE_HOLDER: "box:1:ab:m:b", GITHUB_RUN_ID: "5" }, "local"), "box:1:ab:m:b");
  // The dispatcher's job and the work job it starts, the launcher's and its sandbox stage: one workflow run, one holder.
  assert.equal(holderOf({ GITHUB_RUN_ID: "5" }, "actions"), "run:5");
  assert.equal(holderOf({ GITHUB_RUN_ID: "5" }, "sandbox"), "run:5");
});

test("exit records are read from Pendulum's own comment since the last restart, the newest one timed by GitHub", () => {
  const body = (list) => `<!-- pendulum:7:exits -->\n<!-- pendulum:exits ${JSON.stringify(list)} -->\ntext`;
  const first = exitRecord({ kind: "delivered", stage: "work", pr: 40, remaining: 2, at: at(-30) });
  const second = exitRecord({ kind: "blocked", stage: "review", pr: 40, cause: "work", reason: "red --> still red", at: at(-9) });
  assert.equal(second.reason, "red -> still red");
  const read = exitsOf([comment(5, body([first, second]), { created: at(-30), updated: at(-10) })], 7);
  assert.deepEqual(read.records.map((r) => [r.kind, r.at]), [["delivered", at(-30)], ["blocked", at(-10)]]);
  assert.deepEqual(exitsOf([comment(5, body([first]), { user: { login: "stranger", type: "User" } })], 7).records, []);
  const restart = comment(6, `<!-- pendulum:7:restart:20261203T115500Z -->\n<!-- pendulum:restart {"at":"${at(-5)}"} -->`, { created: at(-5) });
  assert.deepEqual(exitsOf([comment(5, body([first]), { created: at(-30) }), restart], 7).records, []);
  assert.throws(() => exitRecord({ kind: "skipped", stage: "work" }));
});

test("factsOf reads only what a person set on the issue and Pendulum's own records: a state label on it changes nothing", () => {
  const body = `<!-- pendulum:7:exits -->\n<!-- pendulum:exits ${JSON.stringify([exitRecord({ kind: "blocked", stage: "work", cause: "work", at: at(-10) })])} -->`;
  const comments = [comment(5, body, { created: at(-10) })];
  const plain = factsOf({ issue: issue(), comments, now: NOW });
  const labelled = factsOf({ issue: issue(["pendulum:objective", "pendulum:running", "pendulum:in-review"]), comments, now: NOW });
  assert.deepEqual(labelled, plain);
  assert.equal(reconcile(labelled).state, "Blocked");
  assert.equal(factsOf({ issue: issue(["pendulum:objective", "pendulum:draft", "pendulum:local"]), comments: [], now: NOW }).issue.draft, true);
  assert.deepEqual(factsOf({ issue: issue(), comments: [], now: NOW, pr: { number: 40, state: "closed", merged_at: at(-1), labels: [{ name: "pendulum:review" }], head: { sha: "c" }, mergeable_state: "dirty" } }).pr, { number: 40, state: "merged", draft: false, head: "c", base: "conflicting", mergeableState: "dirty", review: true });
});

test("the records a pass writes are facts too: an answered Question starts its answer pass, a followed part starts the next, a finished Objective is tidied no more", () => {
  is({ exits: [exit("question", -20, { form: "issue" }), exit("answered", -5, { stage: "dispatch" })] }, "Queued", "answer pass");
  is({ exits: [exit("delivered", -20, { pr: 40, remaining: 1 }), exit("followed", -5, { stage: "dispatch", followed: 40 })], pr: merged() }, "Queued", "start work");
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
