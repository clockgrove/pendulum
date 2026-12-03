import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_ROUNDS, OVERTAKEN_MS, answerRecordBody, answerRoundsOf, conversationSteps, finishSteps, mergeBlockCause, mergeBlockReason, personWaitKey, queueConflictSteps, rebaseBlock, rebaseNotice, rebaseSeen } from "../scripts/lib/session.mjs";
import { REBASE_LIMIT, blockMarker, doneTidies, marker, ontoRecord, queueRetry, setSelf, setVerified, setWriters, staleDecision } from "../scripts/lib/logic.mjs";
import { Local, followSteps, mergeEnd, runExit } from "../scripts/local.mjs";
import { threadsOf } from "../scripts/lib/github.mjs";
import { TrialUnread } from "../scripts/lib/outbox.mjs";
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
    assert.ok(notice.startsWith(marker(2, "rebase", HEAD)));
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

    // Threads this pass resolved may not count yet at GitHub's merge check: once more after a moment, with no settle reads.
    setWriters("o/r", ["kirk"]);
    const answered = codexThread("PRRT_answered", 9, [reply("Keep it.", kirk, "OWNER")]);
    const resolvedNow = await threadPass([answered], "a ruleset", { merge: [refusal(405), "merged"], "pr-settled": open, wait: null }, { queue: false });
    assert.equal(resolvedNow.value, "merged");
    assert.deepEqual(resolvedNow.names.slice(-7), ["merge", "pr-settled", "threads", "rule", "resolve", "wait", "merge"]);
    assert.equal(resolvedNow.asked.find((s) => "wait" in s).wait, 5_000);
    // A refusal GitHub gave for now is thrown at once, for the caller to retry.
    const busy = await mergeOf({ queue: false }, { merge: refusal(502), "pr-settled": open });
    assert.deepEqual([busy.error?.status, busy.names.includes("wait")], [502, false]);
  });

  // The dispatcher leaves the merge of an Objective a local loop's stage runs here to that stage (#760).
  const dispatch = readFileSync(join(SCRIPTS, "dispatch.mjs"), "utf8");
  assert.match(dispatch, /\} else if \(!dryRun && inputs\.autoMerge && pr && !reviewing && !localLive\?\.\(issue\.number\)\) \{\n(?:\s+\/\/[^\n]*\n)*\s+const report = \{\};/);
});

test("#760: a racing pass's Block on a PR that merged as it was written is finished by the next pass; a newer label or a late merge leaves the Block standing", async () => {
  const app = { id: 42, slug: "pendulum-local" };
  const at = Date.parse("2026-11-20T10:00:00Z");
  const iso = (ms) => new Date(at + ms).toISOString();
  // The racing pass's notice, posted through the Pendulum App as a local loop's are, about PR #13.
  const notice = { id: 5, event: "commented", user: { login: `${app.slug}[bot]`, type: "Bot" }, performed_via_github_app: app, body: `${marker(3, "blocked", "merge")}\nBlocked (review): the merge failed (HTTP 405)\n${blockMarker("pendulum", 13)}`, created_at: iso(0) };
  const events = (labelAt) => [{ event: "labeled", label: { name: "pendulum:blocked" }, created_at: labelAt }, notice];
  const pr = (mergedAt) => ({ number: 13, state: "closed", merged: true, merged_at: mergedAt });
  const finish = (evs, answers) => stepsOf(finishSteps({ issue: 3, events: evs, appId: app.id }), inOrder(answers, stepName));
  setSelf("kirk");
  try {
    // Its label newer than the notice (a later Block whose post failed): it stands, with nothing read.
    const newer = await finish(events(iso(5_000)), {});
    assert.deepEqual([newer.value, newer.asked], [null, []]);
    // The PR merged a moment after the notice: the issue closes as completed and a note names the merge.
    const over = await finish(events(iso(-1_000)), { pr: pr(iso(1_000)), parts: null, close: null, note: null });
    assert.deepEqual([over.value.end, over.value.pr.number, over.asked.map(stepName)], ["closed", 13, ["pr", "parts", "close", "note"]]);
    assert.equal(over.asked.at(-1).key, marker(3, "overtaken", "13"));
    // A split part's merge queues the next part instead.
    const part = await finish(events(iso(-1_000)), { pr: pr(iso(1_000)), parts: { prs: [12, 13], remaining: 1 }, "part-merged": "next", note: null });
    assert.deepEqual([part.value?.end, part.asked.map(stepName)], ["next", ["pr", "parts", "part-merged", "note"]]);
    // A person's merge of the Blocked PR well after the notice: the Block stands.
    const late = await finish(events(iso(-1_000)), { pr: pr(iso(OVERTAKEN_MS + 60_000)) });
    assert.equal(late.value, null);
    // Another App's notice is no notice of Pendulum's.
    const other = await finish([events(iso(-1_000))[0], { ...notice, performed_via_github_app: { id: 7, slug: app.slug } }], {});
    assert.deepEqual([other.value, other.asked], [null, []]);
  } finally {
    setSelf(null);
  }
  // The Done pass then takes pendulum:blocked off the closed issue (dispatch.mjs).
  assert.deepEqual(doneTidies([{ number: 3, labels: [{ name: "pendulum:blocked" }] }]), [{ number: 3, labels: ["pendulum:blocked"] }]);
});

test("#243: local --wait sends a conflicting PR back each time other PRs merged; Blocks when the conflict comes back on the same base or at the bound", async () => {
  const pr = { number: 12, state: "open", head: { sha: "a".repeat(40) }, base: { ref: "main" }, mergeable_state: "dirty" };
  const posted = [];
  const exits = [];
  const ran = [];
  const loop = Object.assign(Object.create(Local.prototype), { repo, opts: { token: "t" }, work: async (issue, o) => (ran.push([issue, o]), { exit: "delivered" }) });
  const gh = (recent, already, stuck = null) => ({ getPrSettled: async () => pr, rebaseMarkers: async () => ({ effective: recent, recent, already, stuck, record: stuck }), prComment: async (_r, n, body) => posted.push([n, body]), applyExit: async (_r, x) => exits.push(x) });
  const inputs = { objectiveLabel: "pendulum:objective", notify: "" };

  assert.equal(await loop.sendBack(2, 12, inputs, { gh: gh(0, false) }), true);
  assert.deepEqual(ran, [[2, { wait: true }]], "the worker rebases and the review runs again, waiting for the merge");
  assert.equal(posted.length, 1);
  assert.ok(posted[0][1].startsWith(marker(2, "rebase", pr.head.sha)));
  assert.deepEqual(exits, []);

  // The same head (the last send-back produced no push): no second notice, the worker runs again.
  assert.equal(await loop.sendBack(2, 12, inputs, { gh: gh(0, true) }), true);
  assert.equal(posted.length, 1);
  assert.equal(ran.length, 2);

  // A conflict after a rebase, on a new base: sent back again.
  assert.equal(await loop.sendBack(2, 12, inputs, { gh: gh(1, false) }), true);
  assert.deepEqual([ran.length, posted.length, exits.length], [3, 2, 0]);

  // The same conflict on the same base: Blocked naming the files, no worker run.
  const stuck = { from: "9".repeat(40), base: "b".repeat(40), files: ["docs/decisions.md"] };
  assert.equal(await loop.sendBack(2, 12, inputs, { gh: gh(1, false, stuck) }), false);
  assert.equal(ran.length, 3);
  assert.match(exits[0].reason, /no progress: the branch still conflicts with `main` at bbbbbbb.*`docs\/decisions\.md`/);
  assert.equal(exits[0].cause, "work");
  assert.equal(exits[0].key, rebaseBlock({ issue: 2, pr, why: "stuck" }).key, "the Block the dispatcher would write too, one comment");

  // The bound: Blocked, no worker run.
  assert.equal(await loop.sendBack(2, 12, inputs, { gh: gh(REBASE_LIMIT, false) }), false);
  assert.equal(ran.length, 3);
  assert.match(exits[1].reason, new RegExp(`rebased ${REBASE_LIMIT} times in 24 h`));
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
    const queued = (edit, more = {}) => mergeOf({}, { "in-queue": true, "queue-checks": [["ci"]], "queue-timeout": 60, entry: { state: "AWAITING_CHECKS", head: sha("q"), position: 1 }, edit, ...more });
    const report = {};
    const same = await mergeOf({ report }, { "in-queue": true, "queue-checks": [["ci"]], "queue-timeout": 60, entry: { state: "AWAITING_CHECKS", head: sha("q"), position: 1 }, edit: "same" });
    assert.deepEqual([same.value, report.watch, report.entry], ["in-queue", true, { state: "AWAITING_CHECKS", head: sha("q"), position: 1 }]);
    assert.ok(!same.names.includes("dequeue"));
    const edited = await queued("changed", { dequeue: null });
    assert.deepEqual([edited.value, edited.names.slice(-2)], ["edited", ["edit", "dequeue"]], "taken out of the queue");
    assert.equal(edited.asked.at(-1).node, "PR_12");
    assert.equal(mergeBlockReason("edited"), EDITED_REASON);
    // A dequeue GitHub refuses still ends "edited": the caller Blocks.
    assert.equal((await queued("changed", { dequeue: refusal(422) })).value, "edited");
    // An edit no decider here could judge: out of the queue, and the review stage judges it.
    const unjudged = await queued("unjudged", { dequeue: null, unlabel: null, label: null });
    assert.deepEqual([unjudged.value, unjudged.names.slice(-4)], ["text-edit", ["edit", "dequeue", "unlabel", "label"]]);
    assert.equal(mergeBlockReason("text-edit"), null, "no Block");
    // Out of the queue: an unjudged edit goes to the review stage too, never a merge; the label goes on even when it was not there.
    const out = await mergeOf({}, { edit: "unjudged", unlabel: refusal(404), label: null });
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
    assert.deepEqual(back.names.slice(-5), ["threads", "rounds", "rounds-record", "unlabel", "label"], "a round taken and recorded, the review label back on");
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
    assert.equal(mergeBlockReason("threads", report), "PR #12 cannot merge: a ruleset on main requires every review conversation resolved, and 1 is open: dana on src/store.ts:41. Answer or resolve each on the PR, then add `pendulum:draft` if it is missing, then remove it to resume");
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

test("#331: code scanning's review rounds at the merge are bounded per re-entry, counted in Pendulum's record; past the bound it Blocks naming each open alert", async () => {
  await asSelf(async () => {
    const one = await threadPass([alert("A1", 239)], null, { rounds: rounds(1) });
    assert.equal(one.value, "answer-threads");
    const record = one.asked.find((s) => s.write === "rounds-record").body;
    assert.equal(answerRoundsOf([upserted("answer-rounds", record)], { issue: 2, prNumber: 12 }).rounds.length, 2, "the round taken is recorded");
    const report = {};
    const past = await threadPass([alert("A3", 260), alert("A4", 12)], null, { rounds: rounds(ANSWER_ROUNDS) }, { report });
    assert.deepEqual([past.value, past.names.includes("rounds-record"), past.names.includes("label")], ["threads", false, false]);
    assert.equal(mergeBlockReason("threads", report), "code scanning still has 2 open alert(s) on PR #12 after 2 answer rounds: packages/application/src/wake-triage-cases.ts:260; packages/application/src/wake-triage-cases.ts:12. Fix them on the branch or resolve them on the PR, then add `pendulum:draft` if it is missing, then remove it to resume");
    assert.equal(mergeBlockCause("threads", report), "work");
    // The rounds unread or unrecorded: no round, no Block, next tick.
    assert.equal((await threadPass([alert("A1", 239)], null, { rounds: refusal(502) })).value, "pending");
    assert.equal((await threadPass([alert("A1", 239)], null, { "rounds-record": refusal(502) })).value, "pending");
    // A re-entry (the Objective label applied again) starts the count over: only rounds recorded after it count.
    const rec = upserted("answer-rounds", answerRecordBody(2, 12, rounds(2)));
    assert.equal(answerRoundsOf([rec], { issue: 2, prNumber: 12 }).rounds.length, 2);
    assert.equal(answerRoundsOf([rec], { issue: 2, prNumber: 12, since: new Date(Date.now() + 1000).toISOString() }).rounds.length, 0);
  });
});

test("#595: under the rule a named reviewer's or an unlisted App's open thread goes to the answer pass within the rounds; past them it Blocks naming it; with no rule it holds nothing", async () => {
  await asSelf(async () => {
    const greptile = { id: "PRRT_late", isResolved: false, path: "src/a.ts", line: 3, originalLine: 3, comments: { nodes: [reply("P2: missing check", { __typename: "Bot", login: "greptile-apps" })] } };
    const named = { thirdParty: ["greptile-apps[bot]"] };
    assert.equal((await threadPass([greptile], "a ruleset", {}, named)).value, "answer-threads");
    assert.equal((await threadPass([greptile], null, {}, named)).value, "queued");
    // An App nobody named: the rule is read for it; under it, the answer pass's within the rounds.
    const thread = codexThread("PRRT_codex", 41);
    const first = await threadPass([thread], "a ruleset");
    assert.deepEqual([first.value, first.names.includes("rule")], ["answer-threads", true]);
    // Pendulum's answer alone resolves nothing: the finding check's yes does.
    thread.comments.nodes.push(reply("<!-- pendulum:2:reply:7041 -->\nNot a defect: flush() runs on close."));
    assert.deepEqual(((await threadPass([thread], "a ruleset")).names.includes("resolve")), false);
    const report = {};
    assert.equal((await threadPass([thread], "a ruleset", { rounds: rounds(ANSWER_ROUNDS) }, { report })).value, "threads");
    assert.equal(mergeBlockReason("threads", report), "1 review thread(s) still open on PR #12 after 2 answer rounds: chatgpt-codex-connector[bot] on src/store.ts:41. Fix them on the branch, or answer or resolve each on the PR, then add `pendulum:draft` if it is missing, then remove it to resume");
    // No rule: an App nobody named is no reviewer Pendulum answers; its thread holds nothing.
    assert.equal((await threadPass([thread], null)).value, "queued");
  });
});

test("#595 #752: a writer's thread goes to the answer pass and one a writer answered is resolved; a stranger's and github-actions[bot]'s Block at once; with no rule only the writer's holds the merge", async () => {
  await asSelf(async () => {
    setWriters("o/r", ["kirk"]);
    // A writer's own thread with their own follow-up: no reply settles it, only the finding check's yes.
    const writer = { id: "PRRT_writer", isResolved: false, path: "src/a.ts", line: 3, originalLine: 3, comments: { nodes: [{ ...reply("Rename this.", kirk, "MEMBER"), databaseId: 33 }, reply("Or move it.", kirk, "MEMBER")] } };
    const answered = codexThread("PRRT_answered", 9, [reply("Keep it: decided on the issue.", kirk, "OWNER")]);
    const both = await threadPass([writer, answered], "a ruleset");
    assert.equal(both.value, "answer-threads");
    assert.deepEqual(both.asked.filter((s) => s.write === "resolve").map((s) => s.id), ["PRRT_answered"], "a writer's answer resolves the App's thread, never the writer's own");
    // A stranger's thread, and the job token's (any workflow posts as it), never go to a model: Blocked, named, no round.
    const actions = { id: "PRRT_actions", isResolved: false, path: "src/b.ts", line: 7, originalLine: 7, comments: { nodes: [reply("lint: unused import", { __typename: "Bot", login: "github-actions" })] } };
    const report = {};
    const strangers = await threadPass([personThread, actions], "a ruleset", {}, { report });
    assert.deepEqual([strangers.value, strangers.names.includes("rounds")], ["threads", false]);
    assert.equal(mergeBlockReason("threads", report), "PR #12 cannot merge: a ruleset on main requires every review conversation resolved, and 2 are open: dana on src/store.ts:41; github-actions[bot] on src/b.ts:7. Answer or resolve each on the PR, then add `pendulum:draft` if it is missing, then remove it to resume");
    // An App's open thread beside a stranger's: the stranger's holds the merge anyway, so it Blocks at once, no round spent.
    const mixed = {};
    const app = await threadPass([codexThread("PRRT_codex2", 12), personThread], "a ruleset", {}, { report: mixed });
    assert.deepEqual([app.value, app.names.includes("rounds")], ["threads", false]);
    assert.match(mergeBlockReason("threads", mixed), /and 2 are open: chatgpt-codex-connector\[bot\] on src\/store\.ts:12; dana on src\/store\.ts:41\./);
    // Pendulum's own open thread is no stranger's: code scanning's comment beside it still gets its answer round.
    const pendulum = { __typename: "Bot", login: "pendulum-app" };
    const ours = { id: "PRRT_ours_open", isResolved: false, path: "src/store.ts", line: 41, originalLine: 41, comments: { nodes: [{ body: "acceptance 1: a second store", authorAssociation: "NONE", author: pendulum, pullRequestReview: { body: `${marker(2, "review")}\nPendulum's review`, authorAssociation: "NONE", author: pendulum } }] } };
    assert.equal((await threadPass([ours, codeql.thread], "a ruleset")).value, "answer-threads");
    // No rule: nothing is answered, resolved or Blocked for any of them, but the writer's open thread holds the merge (#752).
    const none = await threadPass([writer, codexThread("PRRT_answered2", 9, [reply("Keep it.", kirk, "OWNER")]), personThread], null);
    assert.deepEqual([none.value, none.names.includes("resolve"), none.names.includes("merge")], ["person-threads", false, false]);
    assert.equal((await threadPass([codexThread("PRRT_answered2", 9), personThread], null)).value, "queued");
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
    assert.deepEqual(wait.names.slice(-3), ["rule", "comments", "progress"], "no merge, label or Block; the wait said on the issue");
    assert.match(report.reason, /^the merge waits for 1 review thread\(s\) a person started: kirk on apps\/runtime\/test\/journal-parity\.ts:40 \(Pendulum's answer judged settled\)\./);
    const said = wait.asked.at(-1);
    assert.deepEqual([said.runId, said.line], [personWaitKey(2, [{ rootId: 4777203589 }]).runId, report.reason]);
    // Said already (Pendulum's progress comment with that key): not again. A writer's pasted one is not Pendulum's.
    const key = personWaitKey(2, [{ rootId: 4777203589 }]).key;
    assert.equal(key, marker(2, "progress", "merge:threads-4777203589"));
    const again = await threadPass([owner], null, { comments: [[own(`${key}\nsaid`)]] });
    assert.deepEqual([again.value, again.names.at(-1)], ["person-threads", "comments"]);
    const pasted = await threadPass([owner], null, { comments: [[{ ...own(`${key}\nsaid`), user: { login: "dana", type: "User" } }]] });
    assert.equal(pasted.names.at(-1), "progress");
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

test("#331: conversationSteps under the safety-only review policy sends a follow-up thread to the follow-up issue and resolves nothing else", async () => {
  await asSelf(async () => {
    const thread = codexThread("PRRT_follow", 5);
    const ctx = { issue: 2, prNumber: 12, base: "main", policy: "safety-only" };
    const steps = (more) => stepsOf(conversationSteps({ ...ctx }, {}), inOrder({ threads: (s) => threadsOf([thread], { issue: 2, thirdParty: s.thirdParty, unlisted: true }), rule: "a ruleset", "line-comments": [[{ id: 7005, body: "P1: the second store is never flushed" }]], "follow-ups": null, ...more }, stepName));
    const filed = await steps({});
    assert.equal(filed.value, null, "filed and resolved there: it holds nothing");
    assert.deepEqual(filed.asked.find((s) => s.write === "follow-ups").findings.map((f) => f.id), [7005]);
    assert.equal((await steps({ "follow-ups": refusal(502) })).value, "pending");
  });
});

/**
 * A local --wait follow of PR #12 (local.mjs followSteps), auto_merge on, its clock moved on by each poll's pause, with
 * GitHub's answers by step (`answers`, each a value, a list in turn or a function of the step and the minutes since the
 * start). Returns `{value, asked, names, minutes, lines}`.
 */
async function followOf(answers, { pollMs = 60_000, inputs = {} } = {}) {
  let t = Date.parse("2026-11-20T10:00:00Z");
  const start = t;
  const min = () => (t - start) / 60_000;
  const lines = [];
  logTo({ write: (s) => lines.push(s) });
  try {
    const timed = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, typeof v === "function" ? (s) => v(s, min()) : v]));
    const r = await stepsOf(
      followSteps({ issue: 2, prNumber: 12, pollMs, inputs: { autoMerge: true, notify: "", maxParts: 5, ...inputs }, now: () => t }),
      inOrder({ "has-queue": true, "queue-timeout": 60, flush: null, wait: (s) => {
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
  const blocked = await followOf({ merge: (s) => ((s.report.reason = why), "threads"), "block-pr": prOf(), block: null });
  assert.equal(blocked.value, false);
  const exit = blocked.asked.at(-1).exit;
  assert.deepEqual([exit.reason, exit.cause, exit.stage, exit.exit, exit.pr.number], [why, "work", "merge", "blocked", 12]);
  // Each answer that leaves the PR to the review stage runs it.
  for (const how of ["re-review", "unread", "queue-red", "text-edit"]) assert.equal((await followOf({ merge: how, review: { exit: "delivered" } })).asked.at(-1).run, "review", how);
  // A conflict is the send-back's; "retry" polls again.
  const sent = await followOf({ merge: ["conflict", "in-queue"], "send-back": ["retry"], pr: prOf({ merged_at: "2026-11-20T10:30:00Z" }), project: null, "next-part": null, "state-label": null });
  assert.deepEqual([sent.value, sent.names.filter((n) => n === "send-back" || n === "merge")], [true, ["merge", "send-back"]]);
  assert.equal((await followOf({ merge: "conflict", "send-back": false })).value, false);
});

test("#744: local --wait has GitHub update a PR behind main, as the dispatcher's tick does; a refusal is said and the next poll reads it again", async () => {
  const merged = prOf({ merged_at: "2026-11-20T11:00:00Z" });
  const behind = await followOf({ merge: ["behind", "queued"], "update-branch": null, pr: [prOf(), merged], project: null, "next-part": null, "state-label": null }, { pollMs: 60_000 });
  assert.equal(behind.value, true);
  assert.deepEqual(behind.names.slice(2, 6), ["merge", "flush", "update-branch", "pr"]);
  const refused = await followOf({ merge: ["behind", "queued"], "update-branch": refusal(422), pr: [prOf(), merged], project: null, "next-part": null, "state-label": null });
  assert.equal(refused.value, true);
  assert.match(refused.lines, /is behind and update-branch failed/);
});

test("#575: a review the merge path sends back to (code scanning's comment) that pauses on this machine's network ends the --wait review paused, never delivered, so run exits 75, not 0", async () => {
  const paused = { exit: "paused", stage: "review", code: 0, outage: { host: "api.anthropic.test", origin: "https://api.anthropic.test", code: "EAI_AGAIN", since: "2026-11-17T08:47:00.000Z" } };
  const r = await followOf({ merge: "answer-threads", review: paused });
  assert.equal(r.value, paused, "the pause is the review's end, for withClaim to keep the claim and run to wait it out");
  assert.equal(runExit(mergeEnd(r.value)), 75);
  assert.equal((await followOf({ merge: "answer-threads", review: { exit: "delivered", next: true } })).value, "next");
  // The review stage ends on the follow's end when that is not a merge (local.mjs review): the pause is its end.
  const local = readFileSync(join(SCRIPTS, "local.mjs"), "utf8");
  assert.match(local, /const merged = await this\.followToMerge\(issue, prNumber\);\n\s+if \(merged\.exit !== "delivered"\) return merged;/);
});

test("#438 #752: local --wait follows a PR through a long merge queue while its entry moves, past any fixed bound; an entry that does not move, a person's thread or a PR out of the queue stops it at its bound", async () => {
  const entryAt = (state, position) => ({ state, head: null, position });
  const merged = prOf({ merged_at: "2026-11-20T14:00:00Z" });
  // Four hours in the queue, its place moving up each hour (never still for the queue's bound), then it merges.
  const moving = await followOf(
    {
      merge: (s, min) => ((s.report.entry = min >= 180 ? entryAt("AWAITING_CHECKS", 1) : entryAt("QUEUED", 3 - Math.floor(min / 60))), "in-queue"),
      pr: (s, min) => (min >= 240 ? merged : prOf()),
      project: { id: "P" },
      "next-part": null,
      "state-label": null,
      card: null,
    },
    { pollMs: 30 * 60_000 },
  );
  assert.equal(moving.value, true, moving.lines);
  assert.ok(moving.minutes >= 240, "followed past 120 minutes and past the hung bound, while it moved in the queue");
  assert.match(moving.lines, /following PR #12: in the merge queue \(entry QUEUED, position 3\)\n[^]*following PR #12: in the merge queue \(entry AWAITING_CHECKS, position 1\)\n/, "it says where the PR is as that changes");
  assert.deepEqual(moving.asked.filter((s) => s.write === "card" || s.write === "state-label").map((s) => s.column ?? s.label), [null, "Done"]);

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
  const r = await followOf({ entry: [null, { state: "QUEUED", position: 1, head: null }], pr: [prOf(), prOf({ merged_at: "2026-11-20T10:01:00Z" })], project: null, "next-part": "next", "state-label": null }, { inputs: { autoMerge: false } });
  assert.deepEqual([r.value, r.names.includes("merge")], ["next", false]);
  assert.match(r.lines, /waiting for a person to merge it or put it in the merge queue \(auto_merge is off\)[^]*in the merge queue \(entry QUEUED, position 1\)/);
});
