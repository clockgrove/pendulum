import "./temp.mjs";
import { exitsBody, reconcile } from "../scripts/lib/reconcile.mjs";
import { readRecoveryEpoch } from "../scripts/lib/stop.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_ROUNDS, answerRecordBody, answerRoundsOf, conversationSteps, mergeBlockCause, mergeBlockReason, mergeStepWrites, personWaitKey, queueConflictSteps, rebaseBlock, requeueRecords, rebaseNotice, rebaseSeen } from "../scripts/lib/session.mjs";
import { prNotes, HOLD_LABEL, PLACEHOLDER_MARKER, REVIEW_LABEL, marker, ontoRecord, queueRetry, setSelf, setVerified, setWriters, staleDecision } from "../scripts/lib/logic.mjs";
import { followSteps, mergeEnd, runExit } from "../scripts/local.mjs";
import { threadsOf } from "../scripts/lib/github.mjs";
import { generatedPaths, TrialUnread } from "../scripts/lib/outbox.mjs";
import { EDITED_REASON } from "../scripts/lib/objective-trust.mjs";
import { logTo } from "../scripts/lib/inputs.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";
import { HEAD, SELF, mergeOf, prOf, stepName } from "./fixtures/merge-steps.mjs";

// The merge pass (session.mjs mergeSteps), its send-back's count (rebaseSeen), its review conversations
// (conversationSteps) and a local --wait follow (local.mjs followSteps), each driven with GitHub's answers as plain
// values. What GitHub itself does (a merge, a refusal, the queue, a review thread) is proven by the scratch scenarios
// merge-race, behind-no-queue, person-thread and conflict-pass (bench/README.md).

const repo = { full: "o/r", owner: "o", name: "r" };
const SCRIPTS = join(import.meta.dirname, "..", "scripts");
const sha = (c) => c.repeat(40);
const ONE = sha("1");
const THREE = sha("3");
const NOW = () => new Date().toISOString();
const later = (s) => new Date(Date.now() + s * 1000).toISOString();

/** Pendulum's own comment on the issue or PR. */
const own = (body, more = {}) => ({ id: 900, user: { login: SELF, type: "Bot" }, body, created_at: NOW(), ...more });

/** Pendulum's comment as upsertComment writes it on Objective 2: its marker of `kind`, then `body`. */
const upserted = (kind, body) => own(`${marker(2, kind)}\n${body}`);

/** Run `fn` as Pendulum (SELF), with no writer list or permission read carried to the next test (#605). */
async function asSelf(fn) {
  setSelf(SELF);
  try {
    await fn();
  } finally {
    setSelf(null);
    setWriters(null, []);
  }
}

/** The send-backs on PR `pr` of Objective 2 (session.mjs rebaseSeen), from the PR's `comments` and the base's `tip`. */
const seenOf = async (pr, comments, tip = { head: sha("d") }) => (await stepsOf(rebaseSeen({ issue: 2, pr }), inOrder({ since: null, self: SELF, comments: [comments], tip }, stepName))).value;

test("#2647: two sibling PRs on one file: the second conflicts at its merge and goes back for a rebase, never a Block; it merges after it; a third sibling's conflict sends it back again", async () => {
  await asSelf(async () => {
    // GitHub reads the PR conflicting with main: no merge or enqueue is asked for, and no Block.
    const dirty = await mergeOf({}, { pr: prOf({ mergeable_state: "dirty" }) });
    assert.deepEqual([dirty.value, dirty.names], ["conflict", ["pr", "issue", "timeline", "draft-hold"]]);
    assert.equal(mergeBlockReason("conflict"), null, "a conflict at the merge is not a Block");

    // The send-back (dispatch.mjs): a rebase, with its notice on the PR naming the head it saw.
    const pr = prOf({ mergeable_state: "dirty" });
    let seen = await seenOf(pr, []);
    assert.deepEqual([seen.effective, seen.already], [0, false]);
    assert.equal(staleDecision({ pr, rebases: seen.recent, stuck: seen.stuck, queue: true }), "rebase");
    const notice = rebaseNotice(2, pr);
    assert.match(notice, /conflicts with `main` after other PRs merged; sending it back to the worker to rebase/);
    assert.deepEqual(prNotes([own(notice)], 2, "rebase").map((x) => x.key), [HEAD]);
    seen = await seenOf(pr, [own(notice)]);
    assert.deepEqual([seen.effective, seen.already], [0, true], "the same head again: no second notice, no rebase counted");

    // The worker rebased onto the first sibling's main (`one`), conflicting in store.mjs, and pushed `rebased`: the
    // review records it and it merges with no person.
    const rebased = sha("b");
    const merged = await mergeOf({}, { pr: prOf({ head: { sha: rebased, ref: "pendulum/2" } }), recorded: rebased });
    assert.equal(merged.value, "queued");
    assert.equal(merged.asked.at(-1).sha, rebased, "the recorded head is the one merged");

    // A third sibling lands on the same lines: a new base, so it goes back again rather than Blocking.
    const again = prOf({ head: { sha: rebased, ref: "pendulum/2" }, mergeable_state: "dirty" });
    seen = await seenOf(again, [own(notice), own(ontoRecord(2, { from: HEAD, base: ONE, files: ["store.mjs"] }), { id: 901 })], { head: THREE });
    assert.deepEqual([seen.effective, seen.recent, seen.stuck, seen.record?.base], [1, 1, null, ONE], "the last rebase was onto the first sibling's main");
    assert.equal(staleDecision({ pr: again, rebases: seen.recent, stuck: seen.stuck, queue: true }), "rebase");
  });
});

test("#243: a PR the merge queue took out for a conflict waits while a PR in the queue conflicts with it by a trial merge, then goes back in; such removals count toward no drop Block", async () => {
  // Removals for a conflict count toward no drop: the newest one says to wait for the queue, never a Block.
  const conflicts = [{ at: later(1), reason: "merge_conflict" }, { at: later(2), reason: "merge_conflict" }, { at: later(3), reason: "merge_conflict" }];
  const retry = queueRetry(conflicts, { since: null });
  assert.deepEqual([retry.conflict, retry.drops, retry.block], [{ at: conflicts[2].at }, 0, undefined]);

  await asSelf(async () => {
    const removals = conflicts.slice(0, 2);
    // GitHub's answers for a PR out of the queue for a conflict, with the queue's PRs and its issue's comments given.
    const pass = (queue, comments, trial) => mergeOf({}, { removals: [removals], comments: [comments], epoch: null, commit: { commit: { committer: { date: "2026-01-01T00:00:00Z" } } }, queue, ...(trial ? { trial } : {}), "queue-conflict": null });
    // Dropped twice for a conflict with the sibling ahead of it, which still waits in the queue: no Block, no enqueue.
    const waiting = await pass({ base: sha("d"), entries: [{ pr: 12, head: HEAD }, { pr: 11, head: ONE }] }, [], { conflict: true, files: ["store.mjs"] });
    assert.equal(waiting.value, "queue-wait");
    assert.deepEqual(waiting.asked.filter((s) => s.read === "trial"), [{ read: "trial", head: HEAD, other: ONE }], "only the PRs ahead of it are merged on trial");
    assert.ok(!waiting.names.includes("merge"));
    assert.equal(mergeBlockReason("queue-wait"), null);

    // The one in the queue now touches another file: it goes back in at once, its record naming the queue it went back on.
    const back = await pass({ base: sha("d"), entries: [{ pr: 13, head: THREE }] }, [], { conflict: false, files: [] });
    assert.equal(back.value, "queued");
    const record = back.asked.find((s) => s.write === "queue-conflict");
    assert.match(record.text, /^<!-- pendulum:queue-conflict \{"pr":12,"head":"a{40}","removal":"[^"]+","queue":"d{40} 13:3{40}"\} -->/);
    assert.ok(back.names.indexOf("merge") > back.names.indexOf("queue-conflict"), "recorded before it goes back in");

    // Taken out again for a conflict with the queue as it was then: it waits for the queue to change, with no trial.
    const prior = upserted("queue-conflict", record.text.replace(removals[1].at, removals[0].at));
    const same = await pass({ base: sha("d"), entries: [{ pr: 13, head: THREE }] }, [prior], { conflict: false, files: [] });
    assert.deepEqual([same.value, same.names.includes("trial")], ["queue-wait", false]);
    // A writer's pasted record is no record of Pendulum's.
    const pasted = await pass({ base: sha("d"), entries: [{ pr: 13, head: THREE }] }, [{ ...prior, user: { login: "dana", type: "User" } }], { conflict: false, files: [] });
    assert.equal(pasted.value, "queued");

    // An empty queue: back in with no trial; a trial that cannot be computed: the queue answers.
    const empty = await pass({ base: sha("d"), entries: [] }, []);
    assert.deepEqual([empty.value, empty.names.includes("trial")], ["queued", false]);
    const unread = await pass({ base: sha("d"), entries: [{ pr: 11, head: ONE }] }, [], new TrialUnread("the mirror could not be fetched"));
    assert.equal(unread.value, "queued");
    assert.match(unread.asked.find((s) => s.write === "queue-conflict").text, /no trial merge with the queue's PRs could be computed/);
  });

  // The queue or the record unread, or the record unwritten: next tick, nothing enqueued.
  const steps = (answers) => stepsOf(queueConflictSteps({ issue: 2, prNumber: 12, head: HEAD, base: "main", removal: later(1) }), inOrder(answers, stepName));
  assert.equal((await steps({ queue: refusal(502) })).value, "pending");
  assert.equal((await steps({ queue: { base: "d", entries: [] }, comments: refusal(502) })).value, "pending");
  assert.equal((await steps({ queue: { base: "d", entries: [] }, comments: [[]], "queue-conflict": refusal(502) })).value, "pending");
});

test("#2647 #744 #2669: a merge GitHub refuses is read again: a conflict, a fall behind, another pass's merge or enqueue each explain it, never a thrown error or a Block", async () => {
  await asSelf(async () => {
    // GraphQL's refusal of an enqueue carries no status.
    const refused = Object.assign(new Error("Pull request has merge conflicts"), { status: 0 });
    // A conflict GitHub had not worked out when the PR was read.
    const conflict = await mergeOf({}, { merge: refused, "pr-settled": prOf({ mergeable_state: "dirty" }) });
    assert.deepEqual([conflict.value, conflict.names.slice(-3)], ["conflict", ["merge", "pr-settled", "in-queue"]]);

    // #2669: the dispatcher's pass queued it a moment before: success, watched as for its own enqueue.
    const report = {};
    const queued = await mergeOf({ report }, { merge: refused, "pr-settled": prOf(), "in-queue": [false, true] });
    assert.deepEqual([queued.value, report.watch, queued.names.slice(-3)], ["queued", true, ["merge", "pr-settled", "in-queue"]]);
    assert.equal(mergeBlockReason("queued", report), null);
    // Another pass merged it first (no merge queue): merged.
    const merged = await mergeOf({ queue: false }, { merge: refusal(405), "pr-settled": prOf({ merged: true, state: "closed" }) });
    assert.equal(merged.value, "merged");

    // #744: no merge queue and strict checks: a PR behind main is never asked to merge; a refusal read as behind is behind.
    const behind = await mergeOf({ queue: false }, { pr: prOf({ mergeable_state: "behind" }) });
    assert.deepEqual([behind.value, behind.names.includes("merge"), behind.names.includes("threads")], ["behind", false, true]);
    assert.equal(mergeBlockReason("behind"), null);
    assert.equal(staleDecision({ pr: prOf({ mergeable_state: "behind" }), queue: false }), "update", "the dispatcher's tick updates its branch");
    const late = await mergeOf({ queue: false }, { merge: refusal(405), "pr-settled": prOf({ mergeable_state: "behind" }) });
    assert.equal(late.value, "behind");
    // With a merge queue, behind is not stale: the queue merges it up to date.
    const queue = await mergeOf({}, { pr: prOf({ mergeable_state: "behind" }) });
    assert.equal(queue.value, "queued");

    // A refusal the PR closed unmerged explains is thrown; so is a transient one after the read.
    assert.equal((await mergeOf({ queue: false }, { merge: refusal(405), "pr-settled": prOf({ state: "closed" }) })).error.status, 405);
    assert.equal((await mergeOf({ queue: false }, { merge: refusal(405), "pr-settled": refusal(502) })).error.status, 502);
  });
});

test("#760: a merge refused while another pass merges the PR is read again for a while and ends merged; a refusal of the moment is asked again once; two unexplained refusals are refused", async () => {
  await asSelf(async () => {
    const open = prOf();
    // The other pass's merge is going through: open on the first reads, merged on a later one. No Block.
    const report = {};
    const settling = await mergeOf({ queue: false, report }, { merge: refusal(405), "pr-settled": [open, open, prOf({ merged: true, state: "closed" })], wait: null });
    assert.deepEqual(settling.names.slice(-7), ["merge", "pr-settled", "threads", "wait", "pr-settled", "wait", "pr-settled"]);
    assert.equal(settling.value, "merged");
    assert.equal(mergeBlockReason("merged", report), null);

    // Unexplained through every read (the base moved under it): the merge is asked for once more, and merges.
    const once = await mergeOf({ queue: false }, { merge: [refusal(405), "merged"], "pr-settled": open, wait: null });
    assert.equal(once.value, "merged");
    assert.deepEqual(once.names.filter((n) => n === "merge" || n === "pr-settled"), ["merge", "pr-settled", "pr-settled", "pr-settled", "pr-settled", "merge"]);

    // Refused again and still unexplained: "refused", naming GitHub's status; the review stage's pass leaves it to the dispatcher.
    const twice = {};
    const refused = await mergeOf({ queue: false, report: twice }, { merge: refusal(405), "pr-settled": open, wait: null });
    assert.deepEqual([refused.value, twice.refused], ["refused", "HTTP 405"]);
    assert.match(mergeBlockReason("refused", twice), /^GitHub refused the merge twice \(HTTP 405\), 9 s apart, with the PR open/);
    assert.equal(refused.names.at(-1), "pr-settled", "read once more after the second refusal");

    // Threads this pass resolved (Pendulum's no-finding one) may not count yet at GitHub's merge check: once more after a
    // moment, with no settle reads.
    const pendulum = { __typename: "Bot", login: "pendulum-app" };
    const none = { id: "PRRT_none", isResolved: false, path: "src/store.ts", line: 9, originalLine: 9, comments: { nodes: [{ body: `${PLACEHOLDER_MARKER}\nNothing line-tied.`, authorAssociation: "NONE", author: pendulum, pullRequestReview: { body: `${marker(2, "review")}\nPendulum's review`, authorAssociation: "NONE", author: pendulum } }] } };
    const resolvedNow = await threadPass([none], "a ruleset", { merge: [refusal(405), "merged"], "pr-settled": open, wait: null }, { queue: false });
    assert.equal(resolvedNow.value, "merged");
    assert.deepEqual(resolvedNow.names.slice(-6), ["merge", "pr-settled", "threads", "resolve", "wait", "merge"]);
    assert.equal(resolvedNow.asked.find((s) => "wait" in s).wait, 5_000);
    // A refusal GitHub gave for now is thrown at once, for the caller to retry.
    const busy = await mergeOf({ queue: false }, { merge: refusal(502), "pr-settled": open });
    assert.deepEqual([busy.error?.status, busy.names.includes("wait")], [502, false]);
  });

});

test("#243: the dispatcher and a --wait loop Blocking the same send-back condition write one Blocked comment: one key; a new head is a new condition", () => {
  const pr = prOf({ mergeable_state: "dirty" });
  const since = "2026-11-09T00:00:00Z";
  const dispatch = rebaseBlock({ issue: 2, pr, why: "limit", since, notify: "kirk", stage: "dispatch" });
  const wait = rebaseBlock({ issue: 2, pr, why: "limit", since, notify: "kirk", stage: "merge" });
  assert.equal(dispatch.key, wait.key, "one comment, one @mention");
  assert.notEqual(rebaseBlock({ issue: 2, pr: prOf({ head: { sha: sha("c") } }), why: "limit", since, stage: "merge" }).key, dispatch.key);
  assert.notEqual(rebaseBlock({ issue: 2, pr, why: "limit", since: "2026-11-10T00:00:00Z", stage: "merge" }).key, dispatch.key, "a human recovery notifies again");
  assert.deepEqual([dispatch.cause, dispatch.exit], ["work", "blocked"]);
});

test("#205: an Objective edited while its PR waits in the merge queue is taken out of it and does not merge; its plan's own text waits in the queue", async () => {
  await asSelf(async () => {
    const queued = (edit, more = {}) => mergeOf({}, { "in-queue": true, "queue-checks": [["ci"]], "queue-timeout": 60, entry: { state: "AWAITING_CHECKS", head: sha("q"), position: 1 }, edit, "removal-record": null, ...more });
    const report = {};
    const same = await mergeOf({ report }, { "in-queue": true, "queue-checks": [["ci"]], "queue-timeout": 60, entry: { state: "AWAITING_CHECKS", head: sha("q"), position: 1 }, edit: "same" });
    assert.deepEqual([same.value, report.watch, report.entry], ["in-queue", true, { state: "AWAITING_CHECKS", head: sha("q"), position: 1 }]);
    assert.ok(!same.names.includes("dequeue"));
    const edited = await queued("changed", { dequeue: null });
    assert.deepEqual([edited.value, edited.names.slice(-3)], ["edited", ["edit", "removal-record", "dequeue"]], "taken out of the queue, its record first");
    assert.equal(edited.asked.at(-1).node, "PR_12");
    assert.equal(mergeBlockReason("edited"), EDITED_REASON);
    // A dequeue GitHub refuses still ends "edited": the caller Blocks.
    assert.equal((await queued("changed", { dequeue: refusal(422) })).value, "edited");
    // An edit no decider here could judge: out of the queue, and the review stage judges it.
    const unjudged = await queued("unjudged", { dequeue: null, label: null });
    assert.deepEqual([unjudged.value, unjudged.names.slice(-4)], ["text-edit", ["edit", "removal-record", "dequeue", "label"]]);
    assert.equal(mergeBlockReason("text-edit"), null, "no Block");
    // Out of the queue: an unjudged edit goes to the review stage too, never a merge; the label goes on even when it was not there.
    const out = await mergeOf({}, { pr: prOf({ labels: [{ name: REVIEW_LABEL }] }), edit: "unjudged", unlabel: refusal(404), label: null });
    assert.deepEqual([out.value, out.names.slice(-3)], ["text-edit", ["edit", "unlabel", "label"]]);
  });
});

// #331: clockgrove/clockgrove#339's merge. Its ruleset requires every review conversation resolved, and code scanning's
// thread (a CodeQL alert) was still open, so the merge failed and the Objective Blocked with the generic merge failure.
const codeql = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "codeql-pr-339.json"), "utf8"));
const reply = (body, author = { __typename: "Bot", login: "pendulum-app" }, authorAssociation = "NONE") => ({ body, authorAssociation, author, pullRequestReview: { body: "", authorAssociation, author } });
// A stranger's thread: dana cannot push (#595: a writer's or an App's thread goes to the answer pass instead).
const personThread = { id: "PRRT_person", isResolved: false, path: "src/store.ts", line: null, originalLine: 41, comments: { nodes: [reply("Why a second store?", { __typename: "User", login: "dana" }, "CONTRIBUTOR")] } };
const kirk = { __typename: "User", login: "kirk" };
const codex = { __typename: "Bot", login: "chatgpt-codex-connector" };
const codexThread = (id, line, replies = []) => ({ id, isResolved: false, path: "src/store.ts", line, originalLine: line, comments: { nodes: [{ ...reply("P1: the second store is never flushed", codex), databaseId: 7000 + line }, ...replies] } });
const alert = (id, line) => ({ ...structuredClone(codeql.thread), id, line, originalLine: line });
const NO_ROUNDS = { rounds: [], checks: [] };
const rounds = (n) => ({ rounds: Array.from({ length: n }, (_, i) => new Date(Date.now() - (n - i) * 1000).toISOString()), checks: [] });

/**
 * The merge pass on PR #12 with GitHub's review `threads` (GraphQL's nodes, classified as reviewThreads does: threadsOf),
 * the base's `rule` (resolutionRule: "a ruleset", "branch protection" or null) and `more` answers: the answer rounds
 * none taken yet, every write answered.
 */
const threadPass = (threads, rule, more = {}, ctx = {}) =>
  mergeOf(ctx, { threads: (s) => threadsOf(structuredClone(threads), { issue: 2, thirdParty: s.thirdParty, unlisted: true }), rule, rounds: NO_ROUNDS, "rounds-record": null, unlabel: null, label: null, resolve: null, comments: [[]], progress: null, ...more });

test("#331 #368: code scanning's open comment at the merge goes to the answer pass; Pendulum's answer alone leaves it open; once the finding check resolved its thread the PR merges", async () => {
  await asSelf(async () => {
    const thread = structuredClone(codeql.thread);
    const report = {};
    const back = await threadPass([thread], "a ruleset", {}, { report });
    assert.equal(back.value, "answer-threads");
    assert.deepEqual(back.names.slice(-4), ["threads", "rounds", "rounds-record", "label"], "a round taken and recorded, the review label back on");
    assert.ok(!back.names.includes("merge"), "no merge GitHub would refuse");
    assert.equal(mergeBlockReason("answer-threads", report), null, "not a Block");
    // Code scanning's thread is the answer pass's on any repository: the rule is not even read.
    assert.ok(!back.names.includes("rule"));
    // The answer pass replied in its thread; the finding check did not read it as resolving the alert: still open, nothing resolved.
    thread.comments.nodes.push(reply("<!-- pendulum:2:reply:4580153891 -->\nFixed in abc1234: the key is checked against __proto__."));
    const answered = await threadPass([thread], "a ruleset");
    assert.deepEqual([answered.value, answered.names.includes("resolve")], ["answer-threads", false]);
    // The finding check's yes resolved the thread (finding-check.mjs): the merge goes on.
    const resolved = await threadPass([{ ...thread, isResolved: true }], "a ruleset");
    assert.equal(resolved.value, "queued");
    // A person's reply in it is no answer either: never resolved on a person's word.
    setVerified("o/r", "dana", true);
    const person = await threadPass([{ ...structuredClone(codeql.thread), comments: { nodes: [...codeql.thread.comments.nodes, reply("Looking into it.", { __typename: "User", login: "dana" }, "MEMBER")] } }], null);
    assert.deepEqual([person.value, person.names.includes("resolve")], ["answer-threads", false]);
  });
});

test("#331: another unresolved thread a ruleset or branch protection requires resolved Blocks naming its author, file and line, never as a merge failure; with no rule it holds nothing", async () => {
  await asSelf(async () => {
    const report = {};
    const ruleset = await threadPass([personThread], "a ruleset", {}, { report });
    assert.deepEqual([ruleset.value, ruleset.names.slice(-2)], ["threads", ["threads", "rule"]], "no answer round, no label, no merge");
    assert.equal(mergeBlockReason("threads", report), "PR #12 cannot merge: a ruleset on main requires every review conversation resolved, and 1 is open: dana on src/store.ts:41. Answer or resolve each on the PR, then resume");
    assert.equal(mergeBlockCause("threads", report), "work");
    const prot = {};
    assert.equal((await threadPass([personThread], "branch protection", {}, { report: prot, queue: false })).value, "threads");
    assert.match(mergeBlockReason("threads", prot), /^PR #12 cannot merge: branch protection on main requires every review conversation resolved/);
    // No rule requires it: the open thread holds nothing; unreadable rules are none, and GitHub's own rule decides.
    assert.equal((await threadPass([personThread], null)).value, "queued");
    assert.equal((await threadPass([personThread], refusal(502))).value, "queued");
    // A thread opened between the read and the merge is named from the threads read after GitHub's refusal.
    const late = {};
    const raced = await threadPass([], "a ruleset", { threads: [[], (s) => threadsOf([personThread], { issue: 2, thirdParty: s.thirdParty, unlisted: true })], merge: Object.assign(new Error("review conversations must be resolved"), { status: 0 }), "pr-settled": prOf() }, { report: late });
    assert.equal(raced.value, "threads");
    assert.match(mergeBlockReason("threads", late), /dana on src\/store\.ts:41/);
  });
});

test("#331 #1190: code scanning's review rounds at the merge are bounded per re-entry, counted in Pendulum's record; past the bound a Question names each open alert", async () => {
  await asSelf(async () => {
    const one = await threadPass([alert("A1", 239)], null, { rounds: rounds(1) });
    assert.equal(one.value, "answer-threads");
    const record = one.asked.find((s) => s.write === "rounds-record").body;
    assert.equal(answerRoundsOf([upserted("answer-rounds", record)], { issue: 2, prNumber: 12 }).rounds.length, 2, "the round taken is recorded");
    const report = {};
    const past = await threadPass([alert("A3", 260), alert("A4", 12)], null, { rounds: rounds(ANSWER_ROUNDS) }, { report });
    assert.deepEqual([past.value, past.names.includes("rounds-record"), past.names.includes("label")], ["ask", false, false]);
    // The rounds unread or unrecorded: no round, no Block, next tick.
    assert.equal((await threadPass([alert("A1", 239)], null, { rounds: refusal(502) })).value, "pending");
    assert.equal((await threadPass([alert("A1", 239)], null, { "rounds-record": refusal(502) })).value, "pending");
    // A re-entry (the Objective label applied again) starts the count over: only rounds recorded after it count.
    const rec = upserted("answer-rounds", answerRecordBody(2, 12, rounds(2), ANSWER_ROUNDS));
    assert.equal(answerRoundsOf([rec], { issue: 2, prNumber: 12 }).rounds.length, 2);
    assert.equal(answerRoundsOf([rec], { issue: 2, prNumber: 12, since: new Date(Date.now() + 1000).toISOString() }).rounds.length, 0);
  });
});

test("#595 #885 #1190: a named reviewer's or an unlisted App's open thread goes to the answer pass within the rounds, under a rule or none; past them a Question names it", async () => {
  await asSelf(async () => {
    const greptile = { id: "PRRT_late", isResolved: false, path: "src/a.ts", line: 3, originalLine: 3, comments: { nodes: [reply("P2: missing check", { __typename: "Bot", login: "greptile-apps" })] } };
    const named = { thirdParty: ["greptile-apps[bot]"] };
    assert.equal((await threadPass([greptile], "a ruleset", {}, named)).value, "answer-threads");
    assert.equal((await threadPass([greptile], null, {}, named)).value, "answer-threads");
    // An App nobody named: the answer pass's within the rounds, with no read of the rule.
    const thread = codexThread("PRRT_codex", 41);
    const first = await threadPass([thread], "a ruleset");
    assert.deepEqual([first.value, first.names.includes("rule")], ["answer-threads", false]);
    // Pendulum's answer alone resolves nothing: the finding check's yes does.
    thread.comments.nodes.push(reply("<!-- pendulum:2:reply:7041 -->\nNot a defect: flush() runs on close."));
    assert.deepEqual(((await threadPass([thread], "a ruleset")).names.includes("resolve")), false);
    const report = {};
    assert.equal((await threadPass([thread], "a ruleset", { rounds: rounds(ANSWER_ROUNDS) }, { report })).value, "ask");
    // No rule (#885, clockgrove/assetgrove#863: the Codex connector's P1 merged unanswered): the same answer round.
    assert.equal((await threadPass([thread], null)).value, "answer-threads");
  });
});

test("#1194: a maintainer's hold label on the PR or the issue skips only the enqueue, said once with who applied it; a queued PR is taken out on its record; off, it goes in", async () => {
  await asSelf(async () => {
    const hold = { name: "pendulum:merge-hold" };
    const applied = { event: "labeled", label: hold, actor: { login: "kirk" }, created_at: "2026-12-13T20:40:00Z" };
    const report = {};
    const onPr = await mergeOf({ report }, { pr: prOf({ labels: [hold] }), "pr-timeline": [[applied]], progress: null });
    assert.deepEqual([onPr.value, onPr.names.includes("merge"), onPr.names.includes("progress"), onPr.names.includes("checks")], ["held", false, true, true], "checks and conversations read as usual; no enqueue");
    assert.equal(onPr.asked.find((s) => s.write === "progress").line, report.reason);
    const onIssue = await mergeOf({}, { issue: { number: 2, state: "open", labels: [{ name: "pendulum:objective" }, hold] }, timeline: [[applied]], progress: null });
    assert.equal(onIssue.value, "held");
    const queued = await mergeOf({}, { pr: prOf({ labels: [hold] }), "pr-timeline": [[applied]], "in-queue": true, "removal-record": null, dequeue: null, progress: null });
    assert.deepEqual([queued.value, queued.names.indexOf("removal-record") < queued.names.indexOf("dequeue"), queued.names.includes("dequeue")], ["held", true, true]);
    assert.equal((await mergeOf()).value, "queued", "the label off: enqueued on the next pass");
  });
});

test("#1376: a hold removed by someone who cannot push still holds; a writer's removal lifts it", async () => {
  await asSelf(async () => {
    const hold = { name: HOLD_LABEL };
    const removed = { event: "unlabeled", label: hold, actor: { login: "triager", type: "User" }, created_at: "2026-12-13T21:00:00Z" };
    const stranger = await mergeOf({}, { "pr-timeline": [[removed]], "label-trust": false, progress: null });
    assert.deepEqual([stranger.value, stranger.names.includes("merge")], ["held", false]);
    assert.equal((await mergeOf({}, { "pr-timeline": [[removed]], "label-trust": true })).value, "queued");
  });
});

test("#885: an App's thread that opened while the PR waits in the merge queue takes it out, recorded as no drop, and sends it to the answer round before any merge", async () => {
  await asSelf(async () => {
    const queued = { "in-queue": true, "queue-checks": [[]], "queue-timeout": 60, entry: { stalled: false, state: "AWAITING_CHECKS", head: sha("q") }, "removal-record": null, dequeue: null, epoch: null, commit: { commit: { committer: { date: "2026-01-01T00:00:00Z" } } } };
    const pass = await threadPass([codexThread("PRRT_late", 41)], null, queued);
    assert.deepEqual([pass.value, pass.names.includes("merge")], ["answer-threads", false]);
    assert.ok(pass.names.indexOf("removal-record") < pass.names.indexOf("dequeue"), "recorded before it leaves the queue");
    // A later pass reads that removal back from Pendulum's record: no drop toward the queue's Block, and no hold.
    const [rec] = requeueRecords([own(`${marker(2, "requeue", "threads")}\n${pass.asked.find((s) => s.write === "removal-record").body}`)], 2);
    assert.deepEqual(queueRetry([{ at: rec.at, actor: SELF, code: rec.code }], { since: null, self: SELF }), { enqueue: true, drops: 0, last: null });
  });
});

test("#595 #752 #885 #1218: a writer's thread, and an App's or Pendulum's one a writer replied in, go to the answer pass, never resolved on a reply; a stranger's and github-actions[bot]'s Block at once under the rule, and hold nothing with none", async () => {
  await asSelf(async () => {
    setWriters("o/r", ["kirk"]);
    // A writer's own thread with their own follow-up: no reply settles it, only the finding check's yes.
    const writer = { id: "PRRT_writer", isResolved: false, path: "src/a.ts", line: 3, originalLine: 3, comments: { nodes: [{ ...reply("Rename this.", kirk, "MEMBER"), databaseId: 33 }, reply("Or move it.", kirk, "MEMBER")] } };
    const answered = codexThread("PRRT_answered", 9, [reply("Keep it: decided on the issue.", kirk, "OWNER")]);
    const both = await threadPass([writer, answered], "a ruleset");
    assert.equal(both.value, "answer-threads");
    assert.deepEqual(both.asked.filter((s) => s.write === "resolve").map((s) => s.id), [], "a writer's reply resolves neither the App's thread nor the writer's own");
    // A stranger's thread, and the job token's (any workflow posts as it), never go to a model: Blocked, named, no round.
    const actions = { id: "PRRT_actions", isResolved: false, path: "src/b.ts", line: 7, originalLine: 7, comments: { nodes: [reply("lint: unused import", { __typename: "Bot", login: "github-actions" })] } };
    const report = {};
    const strangers = await threadPass([personThread, actions], "a ruleset", {}, { report });
    assert.deepEqual([strangers.value, strangers.names.includes("rounds")], ["threads", false]);
    assert.equal(mergeBlockReason("threads", report), "PR #12 cannot merge: a ruleset on main requires every review conversation resolved, and 2 are open: dana on src/store.ts:41; github-actions[bot] on src/b.ts:7. Answer or resolve each on the PR, then resume");
    // An App's open thread beside a stranger's: the stranger's holds the merge anyway, so it Blocks at once, no round spent.
    const mixed = {};
    const app = await threadPass([codexThread("PRRT_codex2", 12), personThread], "a ruleset", {}, { report: mixed });
    assert.deepEqual([app.value, app.names.includes("rounds")], ["threads", false]);
    assert.match(mergeBlockReason("threads", mixed), /and 2 are open: chatgpt-codex-connector\[bot\] on src\/store\.ts:12; dana on src\/store\.ts:41\./);
    // Pendulum's own open thread is no stranger's: code scanning's comment beside it still gets its answer round.
    const pendulum = { __typename: "Bot", login: "pendulum-app" };
    const ours = { id: "PRRT_ours_open", isResolved: false, path: "src/store.ts", line: 41, originalLine: 41, comments: { nodes: [{ body: "acceptance 1: a second store", authorAssociation: "NONE", author: pendulum, pullRequestReview: { body: `${marker(2, "review")}\nPendulum's review`, authorAssociation: "NONE", author: pendulum } }] } };
    assert.equal((await threadPass([ours, codeql.thread], "a ruleset")).value, "answer-threads");
    // Pendulum's finding a maintainer reopened and replied in: its answer round, no resolve, with no rule too (#1218).
    const reopened = { ...ours, comments: { nodes: [...ours.comments.nodes, reply("Reopened: fix it on this PR.", kirk, "OWNER")] } };
    const again = await threadPass([reopened], null);
    assert.deepEqual([again.value, again.names.includes("resolve")], ["answer-threads", false]);
    // No rule: the writer's thread and the App's a writer replied in still go to the answer pass; the stranger's holds nothing.
    const none = await threadPass([writer, codexThread("PRRT_answered2", 9, [reply("Keep it.", kirk, "OWNER")]), personThread], null);
    assert.deepEqual([none.value, none.names.includes("resolve"), none.names.includes("merge")], ["answer-threads", false, false]);
    assert.equal((await threadPass([personThread], null)).value, "queued");
  });
});

test("#752: a writer's thread whose answer was judged fixed holds the merge as a wait, said once, never a Block; unreadable threads hold it; resolved by a person, it merges with no worker run", async () => {
  await asSelf(async () => {
    setWriters("o/r", ["kirk"]);
    // clockgrove/clockgrove#623: the owner's blocking line comment, Pendulum's answer and the finding check's verdict in
    // the thread (finding-check.mjs settleSteps). No rule on the base requires conversations resolved.
    const owner = { id: "PRRT_owner", isResolved: false, path: "apps/runtime/test/journal-parity.ts", line: 40, originalLine: 40, comments: { nodes: [{ ...reply("Owner finding, blocking.", kirk, "MEMBER"), databaseId: 4777203589 }, reply("<!-- pendulum:2:reply:4777203589 -->\nFixed in 567211b."), reply(`${marker(2, "judged", "4777203589")}\nPendulum: the finding check judged this answer fixed.`)] } };
    const report = {};
    const wait = await threadPass([owner], null, {}, { report });
    assert.deepEqual([wait.value, mergeBlockReason("person-threads", report)], ["person-threads", null]);
    // #1101: then the merge order's note is read, so a note saying Pendulum merges it would end (none here).
    assert.deepEqual([wait.names.slice(-3), wait.names.includes("rule")], [["comments", "progress", "order-comments"], false], "no merge, label or Block; the wait said on the issue");
    assert.match(report.reason, /^the merge waits for 1 review thread\(s\) a person started: kirk on apps\/runtime\/test\/journal-parity\.ts:40 \(Pendulum's answer judged settled\)\./);
    const said = wait.asked.find((s) => s.write === "progress");
    assert.deepEqual([said.runId, said.line], [personWaitKey(2, [{ rootId: 4777203589 }]).runId, report.reason]);
    // Said already (Pendulum's progress comment with that key): not again. A writer's pasted one is not Pendulum's.
    const key = personWaitKey(2, [{ rootId: 4777203589 }]).key;
    assert.equal(key, marker(2, "progress", "merge:threads-4777203589"));
    const again = await threadPass([owner], null, { comments: [[own(`${key}\nsaid`)]] });
    assert.deepEqual([again.value, again.names.slice(-2)], ["person-threads", ["comments", "order-comments"]]);
    const pasted = await threadPass([owner], null, { comments: [[{ ...own(`${key}\nsaid`), user: { login: "dana", type: "User" } }]] });
    assert.equal(pasted.names.at(-2), "progress");
    // The issue unreadable: the wait holds, unsaid.
    assert.equal((await threadPass([owner], null, { comments: refusal(502) })).value, "person-threads");
    // Under a rule too: its answer judged settled, no answer round takes it again; only a person resolves it.
    const ruled = await threadPass([owner], "a ruleset");
    assert.deepEqual([ruled.value, ruled.names.includes("rounds")], ["person-threads", false]);
    // Threads that cannot be read may hide such a thread: no merge, a wait for the next pass.
    assert.equal((await threadPass([owner], null, { threads: refusal(502) })).value, "pending");
    // A thread whose opener's push access no read settled may be a person's: no merge until it is read.
    setWriters("o/r", []);
    assert.equal((await threadPass([owner], null)).value, "pending");
    setWriters("o/r", ["kirk"]);
    // The owner resolves it: the next pass merges, with no worker run.
    assert.equal((await threadPass([{ ...owner, isResolved: true }], null)).value, "queued");
  });
});

test("#331 #1190: under the safety-only review policy an App's thread opened while the PR waits takes its answer round like code scanning's alert and holds the merge past it; nothing goes off the PR", async () => {
  await asSelf(async () => {
    const thread = codexThread("PRRT_app", 5);
    const ctx = { issue: 2, prNumber: 12, base: "main", policy: "safety-only" };
    const app = (n) => stepsOf(conversationSteps({ ...ctx }, {}), inOrder({ threads: (s) => threadsOf([thread], { issue: 2, thirdParty: s.thirdParty, unlisted: true }), rule: "a ruleset", rounds: rounds(n), "rounds-record": null, unlabel: null, label: null }, stepName));
    const first = await app(0);
    assert.equal(first.value, "answer-threads");
    assert.deepEqual(first.asked.filter((s) => s.write && !["rounds-record", "unlabel", "label"].includes(s.write)), [], "nothing listed, filed or resolved");
    assert.equal((await app(1)).value, "ask");
    // Code scanning's alert: one late answer round under safety-only (two under all), then it holds the merge.
    const scan = (n, policy = "safety-only") => stepsOf(conversationSteps({ ...ctx, policy }, {}), inOrder({ threads: (s) => threadsOf([alert("A1", 239)], { issue: 2, thirdParty: s.thirdParty, unlisted: true }), rounds: rounds(n), "rounds-record": null, unlabel: null, label: null }, stepName));
    assert.equal((await scan(0)).value, "answer-threads");
    assert.equal((await scan(1)).value, "ask");
    assert.equal((await scan(1, "all")).value, "answer-threads");
  });
});

test("#1190: a thread opened while the PR waits to merge, still open past its late answer rounds, holds the merge with a Question on the PR, not a Block; only a person's answer and ready mark take it on", async () => {
  await asSelf(async () => {
    const thread = codexThread("PRRT_late", 9);
    const report = {};
    const past = await stepsOf(conversationSteps({ issue: 2, prNumber: 12, base: "main", policy: "safety-only" }, report), inOrder({ threads: (s) => threadsOf([thread], { issue: 2, thirdParty: s.thirdParty, unlisted: true }), rule: "a ruleset", rounds: rounds(1), "rounds-record": null, unlabel: null, label: null }, stepName));
    assert.equal(past.value, "ask");
    assert.deepEqual(past.asked.filter((s) => s.write), [], "no round taken, no label put back");
    assert.equal(mergeBlockReason("ask", report), null, "no Block");
    // Every route reads that answer as a Question on the PR (act.mjs "ask"), and the local follow ends on it.
    const pass = passOf("ask", report);
    assert.deepEqual([pass.action, pass.state, pass.applied.exit], ["ask", "Question", "question"]);
    const follow = await followOf({ merge: (s) => (Object.assign(s.report, report), "ask") });
    assert.deepEqual([follow.value, follow.names.slice(-2)], [false, ["merge", "flush"]]);
    // Its record drafts the PR: no pass merges, reviews or asks again (an App commenting on every push included) until a
    // person marks the PR ready, which is the answer pass; a later Question or Block is the person's to take on.
    const base = { now: Date.now(), issue: { number: 2, open: true, objective: true, draft: false, restart: false }, lease: null, pr: { number: 12, state: "open", draft: true, head: HEAD, base: "clean", mergeableState: "clean", review: false }, holder: "box", go: null, answered: null, merge: null, rebase: null, queue: true, wait: null, lost: null, resume: false, autoMerge: true, maxParts: 5, pauseMs: 1 };
    const exits = [{ kind: "delivered", stage: "review", pr: 12, at: later(-60) }, { kind: "question", stage: "dispatch", pr: 12, form: "pr", at: later(-30) }];
    const drafted = reconcile({ ...base, exits });
    assert.deepEqual([drafted.state, drafted.action], ["Question", "nothing"]);
    const ready = reconcile({ ...base, exits, pr: { ...base.pr, draft: false } });
    assert.deepEqual([ready.action, ready.stage, ready.answers], ["answer pass", "review", true]);
  });
});

test("#1190: a Question its PR asks gives the answer rounds back once answered, as a Block and its resume does", async () => {
  await asSelf(async () => {
    const rec = rounds(ANSWER_ROUNDS);
    const record = upserted("answer-rounds", answerRecordBody(2, 12, rec, ANSWER_ROUNDS));
    const exits = (kind, extra = {}) => own(exitsBody(2, [{ kind: "delivered", stage: "review", pr: 12, at: later(-60) }, { kind, stage: "review", pr: 12, at: new Date(Date.now() - 500).toISOString(), ...extra }]), { id: 901 });
    const since = (comments) => readRecoveryEpoch(repo, 2, "pendulum:objective", {}, { events: [], blocked: true, asked: true, comments });
    const left = async (kind, extra) => answerRoundsOf([record], { issue: 2, prNumber: 12, since: await since([exits(kind, extra), record]) }).rounds.length;
    assert.equal(await left("question", { form: "pr" }), 0, "the Question's answer starts the rounds over");
    assert.equal(await left("blocked", { cause: "work" }), 0, "as a Block does");
    assert.equal(await left("delivered"), ANSWER_ROUNDS, "a delivery gives none back");
  });
});

/**
 * A local --wait follow of PR #12 (local.mjs followSteps), auto_merge on, its clock moved on by each poll's pause, with
 * GitHub's answers by step (`answers`, each a value, a list in turn or a function of the step and the minutes since the
 * start). Returns `{value, asked, names, minutes, lines}`.
 */
/**
 * One pass on the followed Objective as Local.mergePass answers it (act.mjs act), from what the merge call said (`how`,
 * its `report`): reconcile's own reading of that answer, with no GitHub. A value that is no string is the answer as given.
 */
function passOf(how, report = {}) {
  if (typeof how !== "string") return how;
  const facts = { now: Date.parse("2026-11-20T10:00:00Z"), issue: { number: 2, open: true, objective: true, draft: false, restart: false, local: true }, lease: null, exits: [{ kind: "delivered", stage: "review", pr: 12, at: "2026-11-20T09:00:00Z" }], pr: { number: 12, state: "open", draft: false, head: HEAD, base: "clean", mergeableState: "clean", review: false }, holder: "box", go: null, answered: null, merge: { how, report, reason: report.reason ?? mergeBlockReason(how, report) }, rebase: null, queue: true, wait: null, lost: null, resume: false, autoMerge: true, maxParts: 5, pauseMs: 1 };
  // The merge call says "behind" only where no merge queue updates the branch.
  if (how === "behind") facts.queue = false;
  const d = reconcile(facts);
  return { action: d.action, state: d.state, why: d.why, how, report, ...(d.action === "block" ? { applied: { exit: "blocked", reason: facts.merge.reason, cause: d.cause } } : {}), ...(d.action === "ask" ? { applied: { exit: "question", reason: d.reason } } : {}), ...(d.action === "send back" ? { sentBack: true } : {}), ...(d.action === "update branch" ? { updated: true } : {}) };
}

async function followOf(answers, { pollMs = 60_000, inputs = {} } = {}) {
  let t = Date.parse("2026-11-20T10:00:00Z");
  const start = t;
  const min = () => (t - start) / 60_000;
  const lines = [];
  logTo({ write: (s) => lines.push(s) });
  try {
    // The merge pass's answer: each `how` given is read as reconcile reads it (passOf).
    const pass = (v) => (typeof v === "function" ? (s) => ((s.report = {}), passOf(v(s, min()), s.report)) : Array.isArray(v) ? v.map((x) => passOf(x)) : passOf(v));
    const timed = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, k === "merge" ? pass(v) : typeof v === "function" ? (s) => v(s, min()) : v]));
    const r = await stepsOf(
      followSteps({ issue: 2, prNumber: 12, pollMs, inputs: { autoMerge: true, notify: "", maxParts: 5, ...inputs }, now: () => t }),
      inOrder({ "has-queue": true, "queue-timeout": 60, flush: null, "pr-quick": null, wait: (s) => {
        t += s.wait;
        if (min() > 24 * 60) throw new Error("still following after a day");
      }, ...timed }, stepName),
    );
    return { ...r, names: r.asked.map(stepName), minutes: min(), lines: lines.join("") };
  } finally {
    logTo(null);
  }
}

test("#331: local --wait takes code scanning's comment to the review stage, and Blocks on another thread with its name", async () => {
  const review = await followOf({ merge: "answer-threads", review: { exit: "delivered", stage: "review" } });
  assert.equal(review.value, true, "the review stage answers it and its merge follows");
  assert.deepEqual(review.asked.map(stepName), ["has-queue", "queue-timeout", "merge", "flush", "review"]);
  const why = "PR #12 cannot merge: a ruleset on main requires every review conversation resolved, and 1 is open: dana on src/store.ts:41";
  // A Block is the pass's own (act.mjs): the follow ends on it, with nothing more written here.
  const blocked = await followOf({ merge: (s) => ((s.report.reason = why), "threads") });
  assert.equal(blocked.value, false);
  assert.deepEqual(blocked.names.slice(-2), ["merge", "flush"]);
  assert.deepEqual(passOf("threads", { reason: why }).applied, { exit: "blocked", reason: why, cause: "work" });
  // Each answer that leaves the PR to the review stage runs it.
  for (const how of ["re-review", "unread", "queue-red", "text-edit"]) assert.equal((await followOf({ merge: how, review: { exit: "delivered" } })).asked.at(-1).run, "review", how);
  // A conflict is the send-back's; "retry" polls again.
  const sent = await followOf({ merge: ["conflict", { action: "finish" }], "send-back": ["retry"], pr: prOf({ merged_at: "2026-11-20T10:30:00Z" }) });
  assert.deepEqual([sent.value, sent.names.filter((n) => n === "send-back" || n === "merge")], [true, ["merge", "send-back", "merge"]]);
  assert.equal((await followOf({ merge: "conflict", "send-back": false })).value, false);
});

test("#744: local --wait has GitHub update a PR behind main, as the dispatcher's tick does; a refusal is said and the next poll reads it again", async () => {
  const merged = prOf({ merged_at: "2026-11-20T11:00:00Z" });
  // The pass has GitHub update the branch (act.mjs "update branch"); the follow polls on, and the merge is followed.
  const behind = await followOf({ merge: ["behind", "queued", { action: "finish" }], pr: [prOf(), merged] }, { pollMs: 60_000 });
  assert.equal(behind.value, true);
  assert.deepEqual(behind.names.slice(2, 5), ["merge", "flush", "pr"]);
  assert.match(behind.lines, /was behind; branch updated by GitHub/);
});

test("#1101: local --wait keeps following a PR the merge order holds while the sibling ahead moves, past any bound, and merges it once that wait ends", async () => {
  const merged = prOf({ merged_at: "2026-11-20T15:00:00Z" });
  const held = (s) => ((s.report.reason = "PR #12: its merge waits for #40"), (s.report.order = { on: 40, pr: 41, why: "conflict" }), "order-wait");
  const r = await followOf({ merge: (s, min) => (min >= 300 ? { action: "finish" } : held(s)), pr: (s, min) => (min >= 300 ? merged : prOf()) }, { pollMs: 30 * 60_000 });
  assert.equal(r.value, true);
  assert.ok(r.minutes >= 300, "past the queue's check timeout and the hung bound");
});

test("#575: a review the merge path sends back to (code scanning's comment) that pauses on this machine's network ends the --wait review paused, never delivered, so run exits 75, not 0", async () => {
  const paused = { exit: "paused", stage: "review", code: 0, outage: { host: "api.anthropic.test", origin: "https://api.anthropic.test", code: "EAI_AGAIN", since: "2026-11-17T08:47:00.000Z" } };
  const r = await followOf({ merge: "answer-threads", review: paused });
  assert.equal(r.value, paused, "the pause is the review's end, for withLease to keep the lease and run to wait it out");
  assert.equal(runExit(mergeEnd(r.value)), 75);
  assert.equal((await followOf({ merge: "answer-threads", review: { exit: "delivered", next: true } })).value, "next");
  // The review stage ends on the follow's end when that is not a merge (local.mjs review): the pause is its end.
  const local = readFileSync(join(SCRIPTS, "local.mjs"), "utf8");
  assert.match(local, /const merged = await this\.followToMerge\(issue, prNumber, lease\);\n\s+if \(merged\.exit !== "delivered"\) return merged;/);
});

test("#438 #752: local --wait follows a PR through a long merge queue while its entry moves, past any fixed bound; an entry that does not move, a person's thread or a PR out of the queue stops it at its bound", async () => {
  const entryAt = (state, position) => ({ state, head: null, position });
  const merged = prOf({ merged_at: "2026-11-20T14:00:00Z" });
  // Four hours in the queue, its place moving up each hour (never still for the queue's bound), then it merges.
  const moving = await followOf(
    {
      merge: (s, min) => (min >= 240 ? { action: "finish" } : ((s.report.entry = min >= 180 ? entryAt("AWAITING_CHECKS", 1) : entryAt("QUEUED", 3 - Math.floor(min / 60))), "in-queue")),
      pr: (s, min) => (min >= 240 ? merged : prOf()),
    },
    { pollMs: 30 * 60_000 },
  );
  assert.equal(moving.value, true, moving.lines);
  assert.ok(moving.minutes >= 240, "followed past 120 minutes and past the hung bound, while it moved in the queue");
  assert.match(moving.lines, /following PR #12: in the merge queue \(entry QUEUED, position 3\)\n[^]*following PR #12: in the merge queue \(entry AWAITING_CHECKS, position 1\)\n/, "it says where the PR is as that changes");

  // The same entry all along: it stops once the queue's check timeout plus the hung bound passed, naming the entry.
  const still = await followOf({ merge: (s) => ((s.report.entry = entryAt("QUEUED", 2)), "in-queue"), pr: prOf(), "pending-line": "#2: PR #12 is not merged yet" }, { pollMs: 10 * 60_000 });
  assert.equal(still.value, false);
  assert.match(still.lines, /stopped following PR #12: its merge queue entry \(QUEUED, position 2\) made no progress in \d+ min/);
  assert.ok(still.minutes > 60, "past the queue's 60-min check timeout");
  // A person's thread (#752) or the PR's own checks out of the queue: the hung bound from its start.
  const person = await followOf({ merge: (s) => ((s.report.reason = "the merge waits for 1 review thread(s) a person started"), "person-threads"), pr: prOf(), "pending-line": null }, { pollMs: 10 * 60_000 });
  assert.match(person.lines, /stopped following PR #12 after \d+ min waiting for a person to resolve a review thread they started/);
  const out = await followOf({ merge: (s) => ((s.report.checks = { sha: HEAD, pending: ["ci"], missing: [] }), "pending"), pr: prOf(), "pending-line": null }, { pollMs: 10 * 60_000 });
  assert.match(out.lines, /out of the merge queue, the bound for a hung required check [^]*still pending: its required checks on aaaaaaa \(ci running\)/);
  assert.ok(person.minutes < still.minutes, "out of the queue the bound is the hung bound alone");
  // Waiting for the queue ahead: any change there is progress; read from the PR's base.
  const ahead = await followOf({ merge: "queue-wait", pr: prOf(), "queue-heads": (s, min) => ({ base: sha("d"), entries: [{ pr: 11 + Math.floor(min / 60), head: ONE }] }), "pending-line": null }, { pollMs: 30 * 60_000 });
  assert.ok(ahead.minutes > 180, "the queue ahead moved each hour");
  assert.equal(ahead.asked.find((s) => s.read === "queue-heads").base, "main");
});

test("local --wait with auto_merge off reads the PR's queue entry each poll and never merges", async () => {
  const r = await followOf({ entry: [null, { state: "QUEUED", position: 1, head: null }], pr: [prOf(), prOf({ merged_at: "2026-11-20T10:01:00Z" })], merge: { action: "next part" } }, { inputs: { autoMerge: false } });
  // The one pass it makes follows the merge a person made: the next part is queued.
  assert.deepEqual([r.value, r.names.filter((n) => n === "merge").length, r.names.at(-1)], ["next", 1, "merge"]);
  assert.match(r.lines, /waiting for a person to merge it or put it in the merge queue \(auto_merge is off\)[^]*in the merge queue \(entry QUEUED, position 1\)/);
});

test("#910: local --wait runs its next merge pass as soon as the PR changes, not at the end of the poll", async () => {
  // The PR is read every 15 s between passes; it changes two minutes in (merged), with the poll set to 30 minutes.
  const r = await followOf({ merge: ["queued", { action: "finish" }], pr: prOf({ updated_at: "2026-11-20T10:00:00Z" }), "pr-quick": (s, min) => (min < 2 ? prOf({ updated_at: "2026-11-20T10:00:00Z" }) : prOf({ updated_at: "2026-11-20T10:02:00Z", state: "closed" })) }, { pollMs: 30 * 60_000 });
  assert.equal(r.value, true);
  assert.ok(r.minutes < 3, `followed for ${r.minutes} min`);
});

test("#910: local --wait wakes on a PR that changed before its first quick read, measured from the PR read after the pass", async () => {
  // The PR is open when read after the pass and closed by the first quick read 15 s later; the poll is 30 minutes.
  const r = await followOf({ merge: ["queued", { action: "finish" }], pr: prOf({ updated_at: "2026-11-20T10:00:00Z" }), "pr-quick": prOf({ updated_at: "2026-11-20T10:00:10Z", state: "closed" }) }, { pollMs: 30 * 60_000 });
  assert.equal(r.value, true);
  assert.ok(r.minutes < 1, `followed for ${r.minutes} min`);
});

test("#1637: a review that ended on a conflict runs again once the conflict is gone, whoever cleared it", async () => {
  await asSelf(async () => {
    // The review stage delivered with the PR conflicting, so it recorded no commit; then a person pushed the merge.
    const review = { kind: "delivered", stage: "review", pr: 12 };
    const pass = (pr, exits, then = exits) => mergeOf({}, { pr: prOf({ mergeable: true, ...pr }), recorded: null, ledger: [{ ledger: null, exits }, { ledger: null, exits: then }], unlabel: null, label: null });
    const writes = (r) => r.names.filter((n) => ["unlabel", "label", "merge"].includes(n));

    const owed = await pass({}, [review]);
    assert.deepEqual([owed.value, writes(owed)], ["re-review", ["label"]]);

    // Delivered, and its review label came off with no review run (#1683).
    const work = { kind: "delivered", stage: "work", pr: 12 };
    const dropped = await pass({}, [review, work]);
    assert.deepEqual([dropped.value, writes(dropped)], ["re-review", ["label"]]);
    // A review stage that takes the label off to wait records that wait before its lease goes: seen at once, or, when it
    // ended after the first read, by the read made under the lease.
    for (const event of ["third-party", "checks", "base", "account-labels", "account", "usage-limit"]) {
      const wait = { kind: event === "usage-limit" ? "paused" : "waiting", stage: "review", pr: 12, event };
      for (const r of [await pass({}, [work, wait]), await pass({}, [work], [work, wait])]) assert.deepEqual([r.value, writes(r)], ["not-recorded", []], event);
    }
    assert.equal(mergeStepWrites(dropped.asked.filter((s) => s.read === "ledger").at(-1)), true, "the records it rests on are read under the lease");

    // Not while GitHub has yet to say it merges cleanly, a review is already asked for, or the last stage delivered another PR.
    for (const [pr, exits] of [
      [{ mergeable: null }, [review]],
      [{ labels: [{ name: REVIEW_LABEL }] }, [review]],
      [{}, [{ kind: "delivered", stage: "work", pr: 11 }]],
      [{}, [{ ...review, pr: 11 }]],
      [{}, [{ ...review, kind: "waiting" }]],
      [{}, []],
    ]) {
      const r = await pass(pr, exits);
      assert.deepEqual([r.value, writes(r)], ["not-recorded", []], JSON.stringify([pr, exits]));
    }
  });
});

test("#1869: a declaration alone leaves the file to conflict resolution and review", () => {
  const attrs = new Map([["golden/a.json", "set"]]);
  assert.deepEqual([...generatedPaths(attrs, "")], []);
  assert.deepEqual([...generatedPaths(attrs, "sh gen.sh")], ["golden/a.json"]);
});
