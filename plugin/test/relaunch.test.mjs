// A stage lost to a network failure on the Action's runners and the cloud sandbox is relaunched, at most twice since a
// person last started the Objective, then Blocked with the count (#245). Each decision is tested on GitHub's data as
// plain values: the issue's comments and timeline events, the work job, the sandbox record, the tick's spend.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { leaseHold, noClaimWait, sandboxDeferral, waitBlock } from "../scripts/dispatch.mjs";
import { blockCauseOf, marker, selectReady, setSelf } from "../scripts/lib/logic.mjs";
import { DRAFT_ACTIVATION_REFUSED, DRAFT_REMOVAL_UNREAD, draftActivationHold, stopCause } from "../scripts/lib/stop.mjs";
import { JOB_GRACE_MS, RELAUNCH_MAX, blockKey, endedNotLost, jobEndedInStint, notLostBlock, outageBlockOf, outageRelaunchable, personStart, relaunchBody, relaunchCapped, relaunchDecision, relaunchRecordOf, relaunchSlot, relaunchUsedBlock, relaunchedNote, stintKey, triesSince } from "../scripts/lib/relaunch.mjs";

const SELF = { login: "pendulum-app[bot]", type: "Bot" };
const PERSON = { login: "maintainer", type: "User" };
const OBJ = "pendulum:objective";
const MIN = 60_000;
const T0 = Date.parse("2026-11-14T08:00:00Z");
const at = (min) => new Date(T0 + min * MIN).toISOString();
// labelTrust's answer: a person who can push.
const trusted = async (actor) => actor?.login === PERSON.login;

setSelf(SELF.login);

/** Pendulum's comment on issue `n` at minute `min`. */
const comment = (id, body, min, user = SELF) => ({ id, user, body, created_at: at(min), updated_at: at(min) });
/** A Blocked notice of `stage` (marker key `stage:run`) with its block marker's cause. */
const blockNotice = (id, n, stage, cause, min, user = SELF) => comment(id, `${marker(n, "blocked", `${stage}:${id}`)}\nBlocked (${stage}): x\n<!-- pendulum:block {"cause":"${cause}"} -->`, min, user);
/** The relaunch record comment Pendulum writes for decision `d` (writeRelaunchRecord). */
const recordComment = (n, d) => comment(900, `${marker(n, "relaunch")}\n${relaunchBody(d.record, d.tries)}`, 0);
const label = (event, name, min, actor = PERSON) => ({ event, label: { name }, actor, created_at: at(min) });

test("a vanished Running stage is relaunched, and relaunched again, then Blocked with the count; the count is the issue's record", () => {
  // Inside its job's start grace a runner stint is not lost yet; past it, it is judged.
  assert.deepEqual(noClaimWait({ hold: null, local: false, since: at(0), now: T0 + JOB_GRACE_MS - 1, claimPause: 0 }), { runner: true });
  assert.equal(noClaimWait({ hold: null, local: false, since: at(0), now: T0 + JOB_GRACE_MS, claimPause: 0 }), null);
  const start = at(-60);
  let record = null;
  for (const k of [1, 2]) {
    const key = stintKey(at(k * 20));
    const d = relaunchDecision({ record, start, key, lost: "vanished", at: at(k * 20 + 16) });
    assert.deepEqual([d.relaunch, d.tries], [true, k], `lost ${k}: relaunched`);
    assert.match(relaunchBody(d.record, d.tries), new RegExp(`relaunched this Objective's stage: ${k} of 2 since it was last started; the latest because it vanished with no exit`));
    // The record round-trips through the comment the dispatcher writes: the count is on the issue.
    record = relaunchRecordOf([recordComment(7, d)], 7);
    assert.deepEqual(record.tries.map((t) => t.lost), Array(k).fill("vanished"));
    assert.deepEqual(relaunchDecision({ record, start, key, lost: "vanished", at: at(99) }), { relaunch: true, tries: k, record: null }, "the same loss found again adds no try");
  }
  assert.deepEqual(relaunchDecision({ record, start, key: stintKey(at(60)), lost: "vanished", at: at(76) }), { block: true, tries: RELAUNCH_MAX }, "used: Blocked, no try added");
  const end = waitBlock({ what: "Running", hold: null, local: false, pauseText: "a day", lostEnd: notLostBlock(null, relaunchedNote(2)) });
  assert.equal(end.noClaim, "worker job vanished: Running with no job in progress; Pendulum relaunched its stage 2 times since the Objective was last started");
  assert.deepEqual([end.hold, end.cause], [null, "pendulum"], "no stage recorded an outage: the vanished cause");
  // Only Pendulum's own record counts.
  assert.equal(relaunchRecordOf([{ ...recordComment(7, { record: record, tries: 2 }), user: { login: "stranger", type: "User" } }], 7), null);
});

test("an outage exit is relaunched twice, then Blocked once with cause outage and the count, the person mentioned; the dispatcher's notice ends it", () => {
  const start = at(-60);
  let record = null;
  for (const k of [1, 2]) {
    const comments = [blockNotice(100 + k, 8, "outage", "outage", k * 10)];
    const block = outageBlockOf(comments, 8, at(k * 10 - 5));
    assert.equal(block.key, blockKey(comments[0]), `outage ${k}: the stage's own Block is the loss`);
    const d = relaunchDecision({ record, start, key: block.key, lost: "outage", at: at(k * 10 + 1) });
    assert.deepEqual([d.relaunch, d.tries], [true, k]);
    assert.match(relaunchBody(d.record, d.tries), new RegExp(`relaunched this Objective's stage: ${k} of 2 [^]*ended on its network`));
    record = d.record;
  }
  const d = relaunchDecision({ record, start, key: "block:103@x", lost: "outage", at: at(40) });
  assert.deepEqual(d, { block: true, tries: 2 });
  assert.deepEqual(relaunchUsedBlock(d.tries, "kirk"), {
    exit: "blocked",
    reason: "the stage was lost to its network again after Pendulum relaunched it 2 times since the Objective was last started (the outage notice above names the host and since when)",
    fix: "Resume through Draft once the runner's or the sandbox's network is back; the relaunch count starts over.",
    cause: "outage",
    notify: "kirk",
    stage: "relaunch",
  });
  // The next tick finds the dispatcher's own notice newest: no outage to relaunch, no second notice.
  const outage = blockNotice(103, 8, "outage", "outage", 30);
  const used = blockNotice(104, 8, "relaunch", "outage", 31);
  assert.ok(outageBlockOf([outage], 8, at(25)));
  assert.equal(outageBlockOf([outage, used], 8, at(25)), null);
  assert.equal(outageBlockOf([outage], 8, at(35)), null, "a notice from before the last Running stint is not the loss");
});

test("a non-network Block is not relaunched: the worker's own, validation, a crash, another's notice; an outage Block is", () => {
  const since = at(0);
  assert.ok(outageBlockOf([blockNotice(1, 8, "outage", "outage", 5)], 8, since), "the outage Block");
  assert.equal(outageBlockOf([blockNotice(1, 9, "work", "work", 5)], 9, since), null, "the worker's own Block");
  assert.equal(outageBlockOf([blockNotice(1, 10, "crash", "pendulum", 5)], 10, since), null, "a crash");
  assert.equal(outageBlockOf([blockNotice(1, 11, "outage", "outage", 5), blockNotice(2, 11, "validation", "work", 6)], 11, since), null, "a validation Block newer than an outage");
  assert.equal(outageBlockOf([blockNotice(1, 8, "outage", "pendulum", 5)], 8, since), null, "an outage marker whose cause is not outage");
  assert.equal(outageBlockOf([blockNotice(1, 8, "outage", "outage", 5, { login: "stranger", type: "User" })], 8, since), null, "a notice Pendulum did not write");
});

test("a stopped, draft, restarting or local Objective is never relaunched; a Blocked one is", () => {
  assert.equal(outageRelaunchable({ local: false, restarting: false, state: "Blocked" }), true);
  assert.equal(outageRelaunchable({ local: false, restarting: true, state: "Blocked" }), false, "its restart goes ahead instead");
  assert.equal(outageRelaunchable({ local: true, restarting: false, state: "Blocked" }), false, "its loop resumes its own stage");
  for (const state of ["Running", "Queued", "In review", "Question"]) assert.equal(outageRelaunchable({ local: false, restarting: false, state }), false, state);
  // Stopped and draft Objectives never reach the relaunch pass: they are no Objective that may run.
  const issue = (labels) => ({ number: 20, state: "open", labels: labels.map((name) => ({ name })) });
  assert.equal(stopCause(issue(["pendulum:running"]), OBJ), "unlabeled");
  assert.equal(stopCause(issue([OBJ, "pendulum:blocked", "pendulum:draft"]), OBJ), "draft");
  assert.equal(stopCause(issue([OBJ, "pendulum:blocked", "pendulum:restart"]), OBJ), "restart");
  assert.equal(stopCause(issue([OBJ, "pendulum:blocked"]), OBJ), null);
});

test("relaunch holds Running work until its newest Draft activation can be verified", async () => {
  const events = [label("labeled", OBJ, 0), label("labeled", "pendulum:draft", 5)];
  assert.equal(await draftActivationHold(events, 7, OBJ, trusted), DRAFT_REMOVAL_UNREAD, "the removal not on the timeline yet");
  assert.equal(await draftActivationHold([...events, label("unlabeled", "pendulum:draft", 6, SELF)], 7, OBJ, trusted), DRAFT_ACTIVATION_REFUSED, "removed by the App's bot");
  assert.equal(await draftActivationHold([...events, label("unlabeled", "pendulum:draft", 6)], 7, OBJ, trusted), null, "removed by the maintainer");
});

test("the count survives across ticks, and starts over when a person re-applies the label", async () => {
  const first = [label("labeled", OBJ, 0)];
  const start = await personStart(first, [], OBJ, trusted);
  assert.equal(start, at(0));
  let record = null;
  for (const k of [1, 2]) record = relaunchDecision({ record, start, key: stintKey(at(k * 20)), lost: "vanished", at: at(k * 20) }).record;
  assert.deepEqual(relaunchDecision({ record, start, key: stintKey(at(60)), lost: "vanished", at: at(60) }), { block: true, tries: 2 });
  // A label applied by someone who cannot push is no start.
  assert.equal(await personStart([...first, label("unlabeled", OBJ, 70), label("labeled", OBJ, 71, { login: "drive-by", type: "User" })], [], OBJ, trusted), at(0));
  // A person re-applies the label: the next loss counts from there, the record keeping the earlier tries.
  const again = await personStart([...first, label("unlabeled", OBJ, 70), label("labeled", OBJ, 71)], [], OBJ, trusted);
  assert.equal(again, at(71));
  assert.deepEqual(triesSince(record, again), []);
  const d = relaunchDecision({ record, start: again, key: stintKey(at(90)), lost: "vanished", at: at(90) });
  assert.deepEqual([d.relaunch, d.tries, d.record.tries.length], [true, 1, 3]);
  assert.notEqual(d.record.tries[2].start, d.record.tries[0].start, "each try names the start it counted against");
  assert.deepEqual(relaunchDecision({ record: d.record, start, key: "stint:x", lost: "vanished", at: at(91) }), { block: true, tries: 2 }, "against the earlier start, the two tries then");
});

test("max_concurrent: a relaunch takes the slot its stage held, before any new pick; none is taken past the cap", () => {
  assert.equal(relaunchSlot({ capped: false, busy: 0, maxConcurrent: 1 }), null);
  assert.equal(relaunchSlot({ capped: false, busy: 1, maxConcurrent: 1 }), "full", "another Running Objective holds the one slot");
  assert.equal(relaunchSlot({ capped: false, busy: 1, maxConcurrent: 2 }), null);
  // The relaunched Objective is Running (relaunchLost sets its status), so the pick after it counts it.
  const issues = [{ number: 8, labels: [{ name: OBJ }, { name: "pendulum:blocked" }] }, { number: 9, labels: [{ name: OBJ }, { name: "P0" }] }];
  assert.deepEqual(selectReady({ issues, statuses: { 8: "Running" }, maxConcurrent: 1, dailyUsd: 0 }).ready, []);
  assert.deepEqual(selectReady({ issues, statuses: { 8: "Running" }, maxConcurrent: 2, dailyUsd: 0 }).ready, [9]);
});

test("the cloud sandbox: a sandbox record that cannot be read is no absent record; that Objective waits for the next tick's read (#430)", () => {
  assert.equal(leaseHold(null, T0, 60 * MIN), "unread");
  assert.deepEqual(sandboxDeferral(null, T0), { reason: "its sandbox record could not be read; read again next tick" });
  assert.equal(sandboxDeferral({ record: null }, T0), null, "no record written: picked as usual");
  const quota = { quota: { retryAt: at(30) } };
  assert.deepEqual(sandboxDeferral({ record: quota }, T0).due, T0 + 30 * MIN);
  assert.equal(sandboxDeferral({ record: quota }, T0 + 31 * MIN), null, "past the vendor's backoff");
  // The Running and In-review passes decide nothing on an Objective whose record read failed.
  const source = readFileSync(new URL("../scripts/dispatch.mjs", import.meta.url), "utf8");
  const reads = [...source.matchAll(/const read = await recordRead\(issue\.number\);\n\s*(.*)\n/g)].map((m) => m[1]);
  assert.equal(reads.length, 3);
  for (const next of reads) assert.match(next, /^if \(!read\) continue;$|^const lease = leaseHold\(read,/);
});

test("daily_usd: a lost stage is not relaunched while today's spend has reached the cap", () => {
  assert.equal(relaunchCapped({ spentToday: 5 }, 1), true);
  assert.equal(relaunchCapped({ spentToday: 1 }, 1), true, "at the cap");
  assert.equal(relaunchCapped({ spentToday: 5 }, 10), false);
  assert.equal(relaunchCapped({ spentToday: 5 }, 0), false, "no cap");
  assert.equal(relaunchCapped(null, 1), false, "no spend read (the local route)");
  assert.equal(relaunchSlot({ capped: true, busy: 0, maxConcurrent: 5 }), "cap");
  assert.equal(relaunchSlot({ capped: true, busy: 5, maxConcurrent: 5 }), "cap", "the cap is asked before the slot: the day's turn is its wake");
});

test("a relaunch whose record cannot be written is tried again next tick, never Blocked, however old the loss", () => {
  // The dispatcher's relaunch: the record first, then the new stint; a failed write retries and decides nothing more.
  const source = readFileSync(new URL("../scripts/dispatch.mjs", import.meta.url), "utf8");
  const body = /const relaunchLost = async \(issue, d, lost\) => \{([^]*?)\n {2}\};/.exec(source)[1];
  assert.ok(body.indexOf("writeRelaunchRecord(") < body.indexOf("newStint("), "the count is recorded before the new stint");
  const failed = /catch \(e\) \{([^]*?)\n {6}\}/.exec(body)[1];
  assert.match(failed, /retry\(/);
  assert.match(failed, /return false;/);
  assert.doesNotMatch(body, /applyExit|blockLocalWait|vanished\.push/, "no Block on a failed write");
  // Nothing was written, so the next tick's decision on the same record and loss is the same one.
  const loss = { record: null, start: at(0), key: stintKey(at(-120)), lost: "vanished", at: at(10) };
  assert.deepEqual(relaunchDecision(loss), relaunchDecision({ ...loss, at: at(10) }));
  assert.equal(relaunchDecision(loss).relaunch, true);
});

test("a work job cancelled inside its grace is Blocked on the next tick, not relaunched (#528)", () => {
  const since = at(0);
  const cancelled = { name: "work (7)", status: "completed", conclusion: "cancelled", created_at: at(0.1), completed_at: at(1) };
  assert.equal(jobEndedInStint(cancelled, since), true, "judged inside the grace");
  assert.equal(jobEndedInStint({ ...cancelled, completed_at: at(-1) }, since), false, "an earlier stint's job");
  assert.equal(jobEndedInStint({ ...cancelled, status: "in_progress", completed_at: null }, since), false);
  assert.equal(jobEndedInStint(null, since), false);
  const end = endedNotLost({ job: cancelled });
  assert.deepEqual(end, { by: "cancelled" });
  const block = waitBlock({ what: "Running", hold: null, local: false, pauseText: "a day", lostEnd: notLostBlock(end) });
  assert.equal(block.noClaim, "worker job vanished: its work job was cancelled (a person, or its timeout); a stop, so it was not relaunched");
  assert.equal(block.cause, "pendulum");
  assert.equal(blockCauseOf(`x\n<!-- pendulum:block {"cause":"${block.cause}"} -->`), "pendulum");
});

test("the dispatcher's relaunch caps, vanished-stage relaunch, stopped pass and conditional wait reads stay wired (#769)", () => {
  const src = readFileSync(new URL("../scripts/dispatch.mjs", import.meta.url), "utf8");
  const wait = readFileSync(new URL("../scripts/lib/wait.mjs", import.meta.url), "utf8");
  const pass = src.slice(src.indexOf("let busy = issues.filter("), src.indexOf("relaunchesUsed.push(n);"));
  assert.match(src, /const dayCapped = relaunchCapped\(spentNow, inputs\.dailyUsd\);/, "the day's cap is read");
  assert.match(pass, /if \(!outageRelaunchable\(\{ local: hasLocalLabel\(issue\), restarting: !!restarting\[n\], state: stateOf\(issue, statuses\[n\] \?\? null\) \}\)\) continue;/, "only a relaunchable stage is relaunched");
  assert.match(pass, /const slot = relaunchSlot\(\{ capped: dayCapped, busy, maxConcurrent: inputs\.maxConcurrent \}\);\s*if \(slot === "cap"\) \{\s*capHold\(n\);\s*continue;\s*\}\s*if \(slot === "full"\) \{[^]*?continue;\s*\}\s*if \(await relaunchLost\(issue, d, "outage"\)\) busy \+= 1;/, "a capped or full slot relaunches nothing, and each relaunch takes a slot");
  assert.match(src, /if \(d\.block\) note = relaunchedNote\(d\.tries\);\s*else if \(capHold\(n\)\) continue;/, "a vanished stage is not relaunched past daily_usd");
  assert.match(src, /const when = stopDue\(label, off, Date\.now\(\)\);\s*if \(when === "retry"\) retry\([^\n]*\);\s*if \(when !== "tidy"\) continue;\s*await applyStop\(/, "a stage still stopping itself is not tidied");
  assert.equal(wait.match(/\{ \.\.\.opts, (paginate: true, )?cache \}/g)?.length, 2, "both of the wait's reads stay conditional");
});
