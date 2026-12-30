// The one decision every pass makes on an Objective: read the facts from GitHub, ask the pure
// `reconcile` for the Objective's state and its next action, take the Objective's lease when the action writes, act,
// and write only facts. The serve tick, the Action's dispatcher, a stage's start and its end, the merge and a stop or
// restart all run this loop, so no two of them decide the same thing differently.
//
//  - Facts are plain values: the issue (open, the labels a person sets), Pendulum's own records on it (the lease, the
//    exit records, the restart) and the PR (open, merged or closed, draft, behind or conflicting, its review label).
//    What GitHub settles outranks Pendulum's records: a merged PR finishes its part whatever any record says.
//  - The state label and the board card are a projection of `state`, written by `project` alone. No code reads them back.
//  - A stage's exit writes its exit record and stops there; what follows is the next reconcile's call.
//  - One lease per Objective, a marker comment: taken by write-then-read-back, the oldest unexpired holder wins,
//    renewed while the action runs, released at its end.
import { CHECKS_APPEAR_MS, callEnd, contentOpen, labelsNow, blockedByRelations, findPr, findProject, getIssue, getPr, listTimeline, moveCard, rest, listComments, primeWriters, githubNow, sharesReads, verifyAuthors } from "./github.mjs";
import { withStageSections, BLOCK_NEXT, RESUME_REASONS, blockReasonOf, dependenciesRefused, knownWriter, marker, openBlockersOf, ownRecord, unverifiedApp, pinnedMaintainer, restartedAt, reviewRequestOf, selfLogin, spendParts, staleDecision, prQuestion } from "./logic.mjs";
import { displayIO, displaySteps } from "./labels.mjs";
import { drive } from "./steps.mjs";
import { goTrust, labelTrust, reopenedIn, requeuedIn } from "./stop.mjs";
import { askAhead, sameMoment } from "./moment.mjs";
import { objectiveZone, timeZone, whenText } from "./clock.mjs";
import { APP_ID_FIX, NO_LEDGER, NO_LEDGER_FIX, claimOf, leftAfter, ledgerIn, openItems, planHomeIn } from "./ledger.mjs";
import { commandsResume, resumedPair } from "./commands-resume.mjs";
import { PENDULUM_VERSION } from "./inputs.mjs";
import { BLOCKER_EVENT, BUILT_AHEAD_LABEL, aheadIn, aheadMarker, builtOnName } from "./ahead.mjs";

// ------------------------------------------------------------------ states

export const STATES = Object.freeze(["Queued", "Running", "In review", "Question", "Blocked", "Done"]);

/**
 * The state label each state shows (none for Queued and Done) and the board column its card sits in. Waiting is no
 * state reconcile returns: it is how a Queued Objective with an open Blocked-by dependency is shown (shownState), on a
 * board that lacks its column in Queued's (`fallback`, columnOn).
 */
export const PROJECTION = Object.freeze({
  Queued: { label: null, column: "Queued" },
  Waiting: { label: "pendulum:waiting", column: "Waiting", fallback: "Queued" },
  Running: { label: "pendulum:running", column: "Running" },
  "In review": { label: "pendulum:in-review", column: "In review" },
  // The board has no Question column: a Question's card sits in In review, and its label says which it is.
  Question: { label: "pendulum:question", column: "In review" },
  Blocked: { label: "pendulum:blocked", column: "Blocked" },
  Done: { label: null, column: "Done" },
});
export const STATE_LABELS = Object.freeze(Object.values(PROJECTION).map((p) => p.label).filter(Boolean));
/** The Waiting label's description, as setup creates it and doctor checks it. */
export const WAITING_DESCRIPTION = "Waiting on an open Blocked-by issue; starts when it closes, or earlier on its finished PR";

/**
 * The state an Objective's projection shows for reconcile's `decision` (#1356): Waiting for a Queued one, not
 * stopped, that `issue` (as the tick read it, its Blocked-by relations included: logic.mjs relationFacts) shows any
 * open blocker on (openBlockersOf, the read that orders starts), so its label and card say why it does not start. Its
 * relations unread (`relationsUnread`), what `labels` show stays: Waiting with the label on, else Queued. Any other
 * decision shows its own state, so the label comes off when the last blocker closes or any other state is drawn.
 */
export function shownState(decision, issue, labels = names(issue)) {
  if (decision.state !== "Queued" || decision.stops) return decision.state;
  if (issue?.relationsUnread) return labels.includes(PROJECTION.Waiting.label) ? "Waiting" : "Queued";
  return openBlockersOf(issue ?? {}).count > 0 ? "Waiting" : "Queued";
}

const WORKING = "0E8A16";
const WAITS = "FBCA04";
const PERSON = "D93F0B";
/**
 * The status labels of a started Objective, on its issue and its open PR: one at a time, saying where it stands
 * (prStatus), as `{label: {color, description}}`. The colour says who has it: a stage works on it, it waits and goes on by
 * itself, or a person is needed. On the issue the two that are state labels too (STATE_LABELS) are `project`'s to write.
 * Shown only: nothing is decided by one, and none starts a stage or a workflow job.
 */
export const PR_STATUS = Object.freeze({
  "pendulum:queued": { color: WAITS, description: "Started; a worker takes it once a slot is free or its pause is over" },
  "pendulum:building": { color: WORKING, description: "A worker is building it" },
  "pendulum:fixing": { color: WORKING, description: "A worker is changing its PR after its delivery (findings, a conflict, checks)" },
  "pendulum:reviewing": { color: WORKING, description: "Its PR's review, or the answer to its findings, is running" },
  "pendulum:review-queued": { color: WAITS, description: "Its PR's review has not started yet, or is paused; it starts by itself" },
  "pendulum:fix-queued": { color: WAITS, description: "A worker takes its PR next, once a slot is free or its pause is over" },
  "pendulum:conflict": { color: WAITS, description: "Its PR conflicts with the default branch; its rebase waits for another PR" },
  "pendulum:checks": { color: WAITS, description: "Its PR waits for CI, its own or the default branch's" },
  "pendulum:merging": { color: WAITS, description: "Its PR is reviewed; in the merge queue or waiting its turn to merge" },
  [BUILT_AHEAD_LABEL]: { color: WAITS, description: "Built on a blocker's unmerged PR; a draft until that closes, then rebased and reviewed" },
  "pendulum:needs-person": { color: PERSON, description: "Its PR is ready, and a person has to merge it or settle what holds it" },
  "pendulum:paused": { color: PERSON, description: "Its PR is stopped by a person, or by an open issue it is blocked by" },
  "pendulum:question": { color: PERSON, description: "Pendulum opened a draft PR with a question" },
  "pendulum:blocked": { color: PERSON, description: "Pendulum stopped; see the Blocked comment" },
});

/** The status while a `stage` runs: a worker's first delivery of PR `n` (null before it opens one), its later change, or a review. `exits`: the Objective's records. */
export const stageStatus = (stage, exits, n) => (stage === "review" ? "pendulum:reviewing" : exits.some((x) => x.kind === "delivered" && x.pr === n) ? "pendulum:fixing" : "pendulum:building");

/** What a wait of an Objective in review shows, by its event; any other is a review that starts by itself. Null: a passing wait, which leaves what is shown. */
const WAIT_STATUS = {
  checks: "pendulum:checks", base: "pendulum:checks", red: "pendulum:checks",
  queue: "pendulum:merging", order: "pendulum:merging",
  [BLOCKER_EVENT]: BUILT_AHEAD_LABEL,
  person: "pendulum:needs-person", "account-labels": "pendulum:needs-person",
  ready: "pendulum:paused",
  lease: null, read: null, review: null, pr: null, stop: null, merged: null,
};

/**
 * The one PR_STATUS label Objective `f` shows, on its issue and on its open PR, from its facts and reconcile's decision
 * `d`: "" for none (no PR, and stopped or waiting on a blocker, which its Draft or Waiting label says), null to leave what
 * is shown as it is (nothing said yet: a merge not tried, a passing wait). `done`: what act answered for `d` this pass,
 * when it did it (`{state, action, how, held, updated}`).
 */
export function prStatus(f, d, done = null) {
  if (!f.issue.open || f.issue.restart || done?.how === "merged") return null;
  const open = f.pr?.state === "open";
  if (stageRuns(f.lease)) return stageStatus(f.lease.action, f.exits, open ? f.pr.number : null);
  const state = done?.state ?? d.state;
  if (state === "Blocked") return "pendulum:blocked";
  if (state === "Question") return "pendulum:question";
  // Its stage is paused and goes on by itself, unless a stop or a blocker holds the Objective by then.
  if (stagePaused(f.lease) && !d.stops && !holdingBlockers(f).length) {
    if (f.lease.action === "work") return open ? "pendulum:fix-queued" : "pendulum:queued";
    if (open) return "pendulum:review-queued";
  }
  if (!open) {
    if (d.stops || f.issue.blocked?.length) return "";
    // A lease another pass holds, or one unread, is a start or a stage about to say its own.
    const settled = !f.lease?.live && !f.lease?.unread && !f.issue.blockersUnread;
    return settled && (state === "Queued" || state === "Running") ? "pendulum:queued" : null;
  }
  // Built ahead (ahead.mjs): its draft PR waits for its blocker to close, and goes on by itself.
  if (!d.stops && (done?.action ?? d.action) === "wait" && d.event === BLOCKER_EVENT) return BUILT_AHEAD_LABEL;
  if (d.stops || f.issue.blocked?.length) return "pendulum:paused";
  if (state === "Queued" || state === "Running") return "pendulum:fix-queued";
  if (state !== "In review") return null;
  // What the merge order holds: a rebase (its PR conflicts), or a merge or update whose turn it is not.
  if (done?.held) return d.action === "send back" || done.how === "conflict" ? "pendulum:conflict" : "pendulum:merging";
  if (done?.updated) return "pendulum:checks";
  const action = done?.action ?? d.action;
  if (action === "send back") return "pendulum:fix-queued";
  if (startStage(done?.action ? done : d) === "review") return "pendulum:review-queued";
  if (action === "nothing") return "pendulum:needs-person";
  if (action !== "wait") return null;
  const event = done?.how ? MERGE_WAITS[done.how] : d.event;
  if (!event) return null;
  return event in WAIT_STATUS ? WAIT_STATUS[event] : "pendulum:review-queued";
}

/** The status labels among `labels` that prStatus' writer may take off an issue: not its state label. */
export const issueStatus = (labels) => (labels ?? []).filter((l) => Object.hasOwn(PR_STATUS, l) && !STATE_LABELS.includes(l));

/**
 * The column `state`'s card sits in on `board` (a project as findProject reads it, its Status options in `field`): its
 * own, or its `fallback` on a board whose options lack it (one made before Waiting had a column, until setup adds it).
 */
export function columnOn(state, board) {
  const { column, fallback } = PROJECTION[state];
  const options = board?.field?.options;
  return fallback && Array.isArray(options) && !options.some((o) => o.name === column) ? fallback : column;
}

/** The actions `reconcile` names. The ones in WRITES change the Objective, so their pass takes the lease first. */
export const ACTIONS = Object.freeze(["start work", "start review", "answer pass", "update branch", "send back", "merge", "next part", "finish", "block", "ask", "stop", "hold", "restart", "wait", "nothing"]);
const WRITES = new Set(["start work", "start review", "answer pass", "update branch", "send back", "merge", "next part", "finish", "block", "ask", "stop", "hold", "restart"]);
export const writes = (action) => WRITES.has(action);

// ------------------------------------------------------------- records' trust

const names = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name));

/**
 * Whether a record comment is one Pendulum trusts: its own, or, since a local loop writes as its developer, a
 * person's whose push access is known (the writer list, a maintainer pinned by id). Never an author association alone.
 */
export const recordAuthor = (c) => ownRecord(c) || (c?.user?.type !== "Bot" && (knownWriter(c?.user?.login) === true || pinnedMaintainer(c?.user)));

/**
 * The trusted comments among `comments` that start with `mark`, oldest first; `unread` when one is there whose author
 * cannot be checked for now (unknown writer list, login or App id): no answer, never "no record".
 */
function recordsOf(comments, mark, { writersKnown = true } = {}) {
  const marked = (comments || []).filter((c) => (c?.body || "").startsWith(mark));
  const ours = marked.filter(recordAuthor);
  if (marked.some(unverifiedApp)) return { ours, unread: { unread: true, why: `Pendulum's App id could not be read. ${APP_ID_FIX}` } };
  const unknownWriter = (!writersKnown || !selfLogin()) && marked.some((c) => c.user?.type !== "Bot" && !recordAuthor(c));
  return { ours, unread: unknownWriter ? { unread: true } : null };
}

/** The comments made after the Objective's last restart (logic.mjs restartedAt), or all of them when it has none. */
const sinceRestartOf = (comments) => {
  const since = Date.parse(restartedAt(comments || []));
  return Number.isFinite(since) ? (comments || []).filter((c) => !(Date.parse(c.created_at) <= since)) : comments || [];
};

const jsonLine = (body, tag) => {
  const m = new RegExp(`^<!-- pendulum:${tag} (.*) -->$`, "m").exec(body || "");
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
};

// ------------------------------------------------------------------ the lease

/**
 * How long a lease lives after its last renewal (the `renewed` stamp in its text, written from GitHub's clock as the
 * holder reads it from GitHub's own answers: github.mjs githubNow), so no machine's own clock decides it. A holder renews every LEASE_RENEW_MS; one that has not for LEASE_MS has gone away (its machine asleep,
 * its job killed). These are the lease's own timings, not a judgement: an expired lease is a fact `reconcile` reads.
 */
export const LEASE_MS = 15 * 60_000;
/** Three renewals inside LEASE_MS (#1022): each costs a write, and one makes every reader's next read of the issue a 200. */
export const LEASE_RENEW_MS = 5 * 60_000;
/** How soon a renewal that did not land is tried again (renewEvery), so a failed one or two still leave the lease live. */
export const LEASE_RETRY_MS = 60_000;

/**
 * A lease's renewals (#1022): `renew()` every `everyMs`, and after one that did not land (it threw, or answered
 * "retry") again after `retryMs`, so a renewal that fails is tried again well before the lease can expire; one that
 * answers "end" (the lease is another holder's) ends them. Returns `stop()`, which ends them and waits for the one in
 * flight, so none writes after it.
 */
export function renewEvery(renew, { everyMs = LEASE_RENEW_MS, retryMs = LEASE_RETRY_MS } = {}) {
  let timer = null;
  let running = null;
  let stopped = false;
  const next = (ms) => {
    if (stopped) return;
    timer = setTimeout(tick, ms);
    timer.unref?.();
  };
  const tick = () => {
    running = Promise.resolve()
      .then(renew)
      .then(
        (r) => r,
        () => "retry",
      )
      .then((r) => {
        running = null;
        if (r !== "end") next(r === "retry" ? Math.min(retryMs, everyMs) : everyMs);
      });
  };
  next(everyMs);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}

/** renewEvery's answer for a renewal's result (renewLease): landed, not read (tried again soon), or another holder's. */
export const renewalNext = (r) => (r?.ok ? "ok" : r?.unread ? "retry" : "end");
/** How long a local loop's expired lease waits for that machine's serve to resume it before the Objective Blocks (claim_pause_hours). */
export const LEASE_PAUSE_MS = 24 * 60 * 60_000;

export const leaseMarker = (issue) => marker(issue, "lease");

/** The actions a stage holds a lease for from its start to its exit record: an expired one with no exit record since is a lost stage. */
const STAGE_ACTIONS = new Set(["work", "review"]);
/** Whether `lease` is a stage's that runs now: live, not paused, and neither a pick whose stage has not begun nor a pass's brief act. */
export const stageRuns = (lease) => !!lease?.live && !lease.paused && STAGE_ACTIONS.has(lease.action);
/** Whether `lease` is the live one a local loop keeps for a stage it paused: it holds the Objective as a running stage's does. */
const stagePaused = (lease) => !!lease?.live && lease.paused && STAGE_ACTIONS.has(lease.action);
/** The state a live lease shows: its stage's, or none for a pass's brief act (the records decide then). */
const leaseState = (action) => (action === "work" || action === "start work" ? "Running" : action === "review" || action === "start review" ? "In review" : null);

/**
 * The lease comment's text: who holds it (`holder`: its route and run id, or a local loop's id), for which `action`,
 * since when, and `renewed`: when it was last written (ISO, GitHub's clock as this process reads it, github.mjs
 * githubNow). The stamp is what a renewal changes, so a renewal is never an edit to the same text, and the lease's
 * expiry is read from it, not from what GitHub does with a comment's `updated_at`. `paused`: the stage it is for is
 * paused, and its loop keeps the lease (local.mjs beatPaused); in the record only then, so every take and every renewal
 * of a running stage's lease writes it without. Only what is shown reads it (stageRuns, prStatus).
 */
export function leaseBody(issue, { holder, route, action, since, renewed, paused = false }) {
  const record = { holder, route, action, since, renewed: new Date(renewed).toISOString(), ...(paused ? { paused } : {}) };
  return `${leaseMarker(issue)}\n<!-- pendulum:lease ${JSON.stringify(record)} -->\nPendulum holds this Objective for \`${action}\` (${route}: ${holder}). Renewed while it runs; released when it ends.`;
}

/**
 * The lease among issue `issue`'s `comments` at `now` (ms, GitHub's clock): the oldest one still unexpired (`live`),
 * else the newest expired one (a holder that went away without releasing it), else null. `{unread: true}` when a marked
 * comment's author cannot be checked: who holds the Objective is then unknown, and nothing rests on it.
 * Returns `{holder, route, action, since, renewed, paused, expires, live, commentId}`.
 */
export function leaseOf(comments, issue, now, { writersKnown = true } = {}) {
  const { ours, unread } = recordsOf(comments, leaseMarker(issue), { writersKnown });
  if (unread) return unread;
  const leases = ours
    .map((c) => {
      const v = jsonLine(c.body, "lease");
      const renewed = Date.parse(v?.renewed);
      if (!v || typeof v.holder !== "string" || !Number.isFinite(renewed)) return null;
      return { holder: v.holder, route: v.route ?? null, action: v.action ?? null, since: v.since ?? c.created_at, renewed, paused: v.paused === true, expires: renewed + LEASE_MS, live: now - renewed < LEASE_MS, commentId: c.id, created: Date.parse(c.created_at) || Date.parse(v.since) || renewed };
    })
    .filter(Boolean)
    .sort((a, b) => a.created - b.created || a.commentId - b.commentId);
  return leases.find((l) => l.live) ?? leases.at(-1) ?? null;
}

/**
 * Only "mine" confirms ownership. When no lease is live and the newest expired one is ours, "renew" lets the stage
 * compete for a new lease before pushing. Another live holder wins, and an unread lease grants nothing.
 */
export function leaseVerdict(lease, holder) {
  if (!lease || lease.unread) return "unread";
  if (!lease.live) return lease.holder === holder ? "renew" : "unread";
  return lease.holder === holder ? "mine" : "other";
}

/** Every trusted lease comment on the issue, as `{id, holder, live}` (takeLease and releaseLease tidy by it). */
function leaseComments(comments, issue, now) {
  return recordsOf(comments, leaseMarker(issue)).ours.map((c) => ({ id: c.id, holder: jsonLine(c.body, "lease")?.holder ?? null, live: now - Date.parse(jsonLine(c.body, "lease")?.renewed) < LEASE_MS }));
}

/**
 * What taking the Objective's lease for `who` (`{holder, route, action}`) writes, from the issue's comments as read at
 * `stamp` (ms, GitHub's clock), with no GitHub call: `{unread: true}` when who holds it cannot be read; else `drop`,
 * the live leases of holders known gone (`gone`: a local loop's dead process on this very machine), which are over now;
 * `held`, the lease in force once they are; `own`, whether that is this holder's to renew in place (its own live one,
 * or one `adopt(lease)` says is this stage's to take over: a pick's `start <stage>` lease; `adopted`, the latter); and `body`, the lease
 * written. Its `since` is the held one's when own (the stint is the pick's); a gone holder's lease's, live or expired,
 * when this take-over goes on from it (the stint is that loop's, so the exit its stage wrote under it still reads as
 * after this lease: reconcile's `exited`, #1163). Recovering our expired lease also continues its stint.
 */
export function leaseTake(comments, issue, who, stamp, { gone = () => false, adopt = () => false, writersKnown = true, recover = false } = {}) {
  let left = comments || [];
  // A pick can still see Queued while an earlier stage's records are unread.
  if (left.some(unverifiedApp)) {
    const unread = [exitsOf(left, issue), ledgerOf(left, issue)].find((r) => r?.unread);
    if (unread) return unread;
  }
  let held = leaseOf(left, issue, stamp, { writersKnown });
  if (held?.unread) return held;
  const drop = [];
  while (held?.live && held.holder !== who.holder && gone(held)) {
    drop.push(held);
    left = left.filter((c) => c.id !== held.commentId);
    held = leaseOf(left, issue, stamp, { writersKnown });
  }
  const heir = drop[0] ?? (held && !held.live && held.holder !== who.holder && gone(held) ? held : null);
  const adopted = !!held && held.holder !== who.holder && !!adopt(held);
  const own = (held?.live && held.holder === who.holder) || adopted;
  const since = own || (recover && held?.holder === who.holder) ? held.since : (heir?.since ?? new Date(stamp).toISOString());
  return { drop: drop.map((l) => l.commentId), held, own, adopted, body: leaseBody(issue, { ...who, since, renewed: stamp }) };
}

/** Only a caller willing to wait takes the lease anew after a content hold. */
export const retryLease = (error, opts) => !!error?.heldUntil && opts?.holdWait !== false;

/**
 * Take the Objective's lease for `who` (`{holder, route, action}`) as leaseTake says: a gone holder's live lease is
 * deleted; its own live lease, or one adopted, is renewed in place with the new action; with another holder's live
 * lease nothing is written (`{ok: false, other}`); else a lease comment is written
 * and read back, and the oldest unexpired holder wins: the loser deletes its own. Expired leases go once this one
 * holds. A lease GitHub's limit on new content holds back is taken anew from the start once that lifts, never written
 * with a stale stamp, unless the caller asks to give up the place at once (`holdWait: false`). Returns
 * `{ok, lease, other, unread, adopted}` (`adopted`: another holder's lease taken over in place). A recovery checks
 * ownership afresh on every attempt, including after a content hold. A concurrent renewal may already have won.
 */
export async function takeLease(repo, issue, who, opts, { now = githubNow, gone = () => false, adopt = () => false, end = callEnd(), recover = false } = {}) {
  const writersKnown = await primeWriters(repo, opts);
  const comments = await listComments(repo, issue, recover ? { ...opts, fresh: true } : opts);
  const stamp = now();
  const take = leaseTake(comments, issue, who, stamp, { gone, adopt, writersKnown, recover });
  if (take.unread) return { ok: false, ...take };
  if (recover) {
    if (take.held?.holder !== who.holder) return { ok: false, other: take.held };
    if (take.held.live) return { ok: true, lease: take.held };
  }
  for (const id of take.drop) await rest(`repos/${repo.full}/issues/comments/${id}`, { ...opts, method: "DELETE" });
  const { held, own, body } = take;
  if (own) {
    await rest(`repos/${repo.full}/issues/comments/${held.commentId}`, { ...opts, method: "PATCH", body: { body }, holdWait: false });
    return { ok: true, adopted: take.adopted, lease: { ...held, holder: who.holder, route: who.route, action: who.action, renewed: stamp, paused: false, expires: stamp + LEASE_MS, live: true } };
  }
  if (held?.live) return { ok: false, other: held };
  const path = `repos/${repo.full}/issues/${issue}/comments`;
  let mine;
  try {
    mine = await rest(path, { ...opts, method: "POST", body: { body }, holdWait: false });
  } catch (e) {
    if (!retryLease(e, opts)) throw e;
    await contentOpen(path, opts, end, e.key);
    return takeLease(repo, issue, who, opts, { now, gone, adopt, end, recover });
  }
  // Read back from GitHub, never a kept copy (#1021): another holder's lease written meanwhile decides.
  const after = await listComments(repo, issue, { ...opts, fresh: true });
  const lease = leaseOf(after, issue, now(), { writersKnown });
  const verdict = leaseVerdict(lease, who.holder);
  if (verdict === "other") {
    await rest(`repos/${repo.full}/issues/comments/${mine.id}`, { ...opts, method: "DELETE" }).catch(() => {});
    return { ok: false, other: lease };
  }
  // A read-back delayed past expiry can itself call for renewal. Only a live winner proceeds to cleanup.
  if (verdict !== "mine") return { ok: false, unread: true, lease, why: lease?.why, commentId: mine.id };
  for (const c of leaseComments(after, issue, now())) if (!c.live && c.id !== lease.commentId) await rest(`repos/${repo.full}/issues/comments/${c.id}`, { ...opts, method: "DELETE" }).catch(() => {});
  return { ok: true, lease };
}

/** A paused loop keeps its stage's comment between hourly beats, even past expiry. */
export function leaseRenewal(lease, who) {
  if (lease?.unread) return { ok: false, unread: true };
  if (!lease || !holds(lease.holder, who.holder)) return { ok: false, lost: lease?.holder ?? null };
  const next = { holder: lease.holder, route: who.route ?? lease.route, action: who.action ?? lease.action, paused: who.paused };
  return { next, edit: lease.live || who.paused ? lease.commentId : null };
}

/**
 * Renew `holder`'s lease (its own, or one of its stages': `holds`): its `renewed` stamp is written anew, so the text
 * always changes. The lease is read first, and one that names another holder is that holder's (`{lost}`:
 * this pass's action ends, nothing is written). A live or paused lease is edited. An expired running lease competes anew through takeLease,
 * since editing the older comment could displace a holder that already won. A lease gone
 * (released by a pass that took this one for expired) is `{lost: null}`. `comments`: the issue's comments as a read made
 * after this holder's last write gave them (serve's kept reads), so none is made; `{ok, comment}` carries the edit. It
 * never waits a secondary limit out past a call's bound (`holdWait`): its caller tries again with a fresh stamp.
 * `who.paused`: the lease is kept for a paused stage (leaseBody).
 */
export async function renewLease(repo, issue, who, opts, { now = githubNow, comments = null } = {}) {
  const lease = leaseOf(comments ?? (await listComments(repo, issue, { ...opts, holdWait: false })), issue, now());
  const renewal = leaseRenewal(lease, who);
  if (!renewal.next) return renewal;
  const { next, edit } = renewal;
  if (edit === null) {
    const took = await takeLease(repo, issue, next, { ...opts, holdWait: false }, { now, recover: true });
    return took.ok || took.unread ? took : { ok: false, lost: took.other?.holder ?? null };
  }
  const comment = await rest(`repos/${repo.full}/issues/comments/${edit}`, { ...opts, method: "PATCH", body: { body: leaseBody(issue, { ...next, since: lease.since, renewed: now() }) }, holdWait: false });
  return { ok: true, comment };
}

/** Each stage's other: a record the other stage wrote is never this one's end (a local loop chains a review after its work under one lease). */
const OTHER_STAGE = { work: "review", review: "work" };

/**
 * Whether stage `stage` ("work", "review") wrote an exit record, of `kind` when given, among `exits` at or after `since`
 * (its stint's start, its lease's `since`), whatever any pass recorded after it (a merged part's `followed`). A record's
 * `stage` names the step that wrote it (`work`, `review`, `rebase`, `install`, `outage`...), so any but the other
 * stage's counts. Record times are compared only with the lease's own stamp.
 */
export const exitedInStint = (exits, { stage, since, kind = null }) => Number.isFinite(Date.parse(since)) && (exits || []).some((x) => x.stage !== OTHER_STAGE[stage] && (!kind || x.kind === kind) && Date.parse(x.at) >= Date.parse(since));

/**
 * Whether the stage `holder` leases has its exit on record, from the issue's `comments` as just read: a record of its
 * `kind` from that `stage` written in the stint of that holder's lease (exitedInStint), so neither a record a pass wrote
 * after it (a merged part's `followed`) nor the other stage's of that kind earlier in the stint decides. With the lease
 * no longer on the issue, the stage's newest record is of that kind. False when the records' author cannot be
 * checked: a stage releases its lease only on its record read back (exitReadBack).
 */
export function exitRecordedIn(comments, issue, holder, { kind, stage }, { writersKnown = true } = {}) {
  const exits = exitsOf(comments, issue, { writersKnown });
  if (exits.unread) return false;
  const mine = recordsOf(comments, leaseMarker(issue), { writersKnown }).ours.map((c) => jsonLine(c.body, "lease")).filter((v) => holds(v?.holder, holder));
  const since = mine.map((v) => Date.parse(v.since)).filter(Number.isFinite);
  if (since.length) return exitedInStint(exits.records, { stage, kind, since: new Date(Math.max(...since)).toISOString() });
  return exits.records.findLast((x) => x.stage !== OTHER_STAGE[stage])?.kind === kind;
}

/**
 * Read stage `holder`'s exit record (`{kind, stage}`) back from GitHub (exitRecordedIn), never a kept copy: true only
 * when it is there. A failed read is false, so the lease stays and expires into the lost-stage rule rather than leave an
 * Objective with no lease and no record (#1269).
 */
export async function exitReadBack(repo, issue, holder, exit, opts) {
  try {
    const writersKnown = await primeWriters(repo, opts);
    return exitRecordedIn(await listComments(repo, issue, { ...opts, fresh: true }), issue, holder, exit, { writersKnown });
  } catch {
    return false;
  }
}

/** Release `holder`'s lease, live or expired: only its own comments go (its stages' with it: `holds`); another holder's is not this pass's to clear. */
export async function releaseLease(repo, issue, holder, opts) {
  const comments = await listComments(repo, issue, opts).catch(() => null);
  for (const c of leaseComments(comments || [], issue, githubNow())) if (holds(c.holder, holder)) await rest(`repos/${repo.full}/issues/comments/${c.id}`, { ...opts, method: "DELETE" }).catch(() => {});
}

/**
 * When the Objective's current work stint began, or null: the `since` of the lease taken for its work (a pick's, a
 * relaunch's, the stage's own), live or expired. Each pick and each relaunch takes a new lease, so each is a new stint;
 * an Objective no work lease is on has none, and nothing that counts from a stint's start decides on a guess. The
 * anchor for a runner job's grace, the relaunch keys, a sandbox launch's cue and a gateway session.
 */
export const stintOf = (lease) => (lease && !lease.unread && (lease.action === "work" || lease.action === "start work") && Number.isFinite(Date.parse(lease.since)) ? lease.since : null);

/** The workflow run a lease's holder names (`run:<id>`: its dispatcher's pick and the work job it started), or null. */
export const holderRun = (lease) => /^run:(\d+)(?::|$)/.exec(lease?.holder ?? "")?.[1] ?? null;

/**
 * A stage's own holder under the pass or loop that runs it: `<holder>:<stage>:<issue>`. A stage never shares its
 * holder with the pass that started it, so that pass's next tick reads the stage's lease as another holder's and
 * waits for it (it never merges beside its own review stage).
 */
export const stageHolder = (holder, stage, issue) => `${holder}:${stage}:${issue}`;
/** Whether the lease holder `held` is `holder` itself or one of its stages (stageHolder). */
export const holds = (held, holder) => typeof held === "string" && !!holder && (held === holder || held.startsWith(`${holder}:`));

/** The route a process runs on, from its environment: a local loop's, a cloud sandbox stage's, else the Action's. */
export const routeOf = (env = process.env) => (env.PENDULUM_LOCAL === "1" || env.PENDULUM_LOCAL_SANDBOX || env.PENDULUM_LOCAL_SRT ? "local" : env.PENDULUM_STAGE_SANDBOX === "1" ? "sandbox" : "actions");

/**
 * The holder a pass of this process takes the lease as: the one its parent handed it (a local loop's stage runs under
 * the loop's lease, a sandbox stage under its launcher's: PENDULUM_LEASE_HOLDER), else its route and workflow run
 * (`run:<run id>`: the dispatcher job and the work job, or the launch job and the sandbox stage, it starts are one
 * run, so the pick's lease is the stage's),
 * else its route, host and process.
 */
export function holderOf(env = process.env, route = routeOf(env)) {
  if (env.PENDULUM_LEASE_HOLDER) return env.PENDULUM_LEASE_HOLDER;
  if (env.GITHUB_RUN_ID) return `run:${env.GITHUB_RUN_ID}`;
  return `${route}:${env.HOSTNAME || "host"}:${process.pid}`;
}

// This process's holder, once a long-lived loop names its own (local.mjs serve: `host:pid:nonce:machine:boot`).
let HOLDER = null;
export const setHolder = (id) => {
  HOLDER = id || null;
};
/** Who this process is when it takes or reads a lease: `{holder, route}`. */
export const self = (env = process.env) => ({ holder: HOLDER ?? holderOf(env), route: routeOf(env) });

/**
 * Hold the Objective's lease for the length of `fn(lease)`: taken first (`fn` never runs under another holder's lease:
 * `{held: other}`, or `{unread: true}` when who holds it could not be read), renewed every LEASE_RENEW_MS, and
 * released at the end unless `keep(result)` says the action goes on under it (a pick whose job adopts the lease). A
 * renewal that finds another holder calls `onLost(holder)`.
 */
export async function withLease(repo, issue, who, opts, fn, { keep = () => false, onLost = () => {}, renewMs = LEASE_RENEW_MS } = {}) {
  const took = await takeLease(repo, issue, who, opts);
  if (!took.ok) return took.unread ? { unread: true } : { held: took.other };
  const stopRenewing = renewEvery(
    () =>
      renewLease(repo, issue, who, opts).then((r) => {
        if (r.lost !== undefined && !r.ok && !r.unread) onLost(r.lost);
        return renewalNext(r);
      }),
    { everyMs: renewMs },
  );
  let result;
  let kept = false;
  try {
    result = await fn(took.lease);
    kept = !!keep(result);
    return { result };
  } finally {
    await stopRenewing();
    if (!kept) await releaseLease(repo, issue, who.holder, opts);
  }
}

/**
 * A lease taken only if the action comes to a write: `take()` takes it at its first call (true once held, false when
 * another pass holds it or who holds it could not be read; later calls answer the same) and renews it from then on;
 * `release()` ends the renewals and releases it, and does nothing when it was never taken. `taken()`: whether it holds.
 */
export function lazyLease(repo, issue, who, opts, { renewMs = LEASE_RENEW_MS } = {}) {
  let asked = null;
  let stopRenewing = async () => {};
  let ok = false;
  const take = () =>
    (asked ??= takeLease(repo, issue, who, opts).then((took) => {
      ok = !!took.ok;
      if (!ok) return false;
      stopRenewing = renewEvery(() => renewLease(repo, issue, who, opts).then(renewalNext), { everyMs: renewMs });
      return true;
    }));
  const release = async () => {
    if (!asked) return;
    await asked.catch(() => {});
    await stopRenewing();
    if (ok) await releaseLease(repo, issue, who.holder, opts);
  };
  return { take, release, taken: () => ok };
}

// ------------------------------------------------------------ exit records

/**
 * The exits a stage or a pass records. `skipped` is none: a stage that did nothing left no fact. `followed` and
 * `finished` and `answered` are a pass's: a merged part's next part queued, a closed or merged Objective tidied (its
 * finish card), and a maintainer's answer to a Question asked on the issue taken (screened: lib/answer-check.mjs).
 * `resumed` is a pass's too: Pendulum's own resume of a Block (ownResume), which no person asked for; its `cause` is
 * one of RESUME_CAUSES.
 */
export const EXIT_KINDS = Object.freeze(["delivered", "question", "blocked", "waiting", "paused", "stopped", "cancelled", "followed", "finished", "answered", "resumed"]);
const EXITS = (issue) => marker(issue, "exits");
/**
 * What a `waiting` or `paused` exit waits for, as its record's `event`: `account` (a usage limit moved the Objective to
 * another account: over at once, `until` is the record's own time), `usage-limit` (a local stage's limit: `until` its
 * reset, none when the provider gave none), `base` (the default branch's failing jobs to pass), `third-party` (a
 * reviewer's review, `until` its bound), `account-labels` (two account labels on the issue), `outage` (this machine's
 * network), `checks` (the required checks on the head `on`, `until` the review stage's own deadline: checksWaitResume),
 * `resume` (a person's stop of an Objective in review, resumed: over at once, act.mjs backToReview), `sub-issues` (a
 * project's parent that compared its list with its goal: over at once, and its open sub-issues hold its next start),
 * `memory` (a local stage its loop paused as memory stalled it: that loop resumes it).
 * A wait with a ready PR is over when its review label is back on (the pass that read the event puts it
 * there, or a person does), a work stage's when its time has come; a person's go ends any of them.
 */

/**
 * A review stage that ended only waiting for the required checks on its head (#908): `{sha, at, until}` from the
 * Objective's last exit record (`exits`, facts' `exits`), or null when the last exit is any other, or when the review
 * label was put on at or after it (`labelledAt`, the PR's last pendulum:review-trigger label).
 */
export const checksWaitOf = (exits, { labelledAt = null } = {}) => {
  const last = exits?.at?.(-1);
  if (!(last?.kind === "waiting" && last.event === "checks" && typeof last.on === "string" && last.on)) return null;
  const at = Date.parse(last.at);
  // The review label put on since the wait was written: a review stage took it up and has not written its exit yet.
  if (labelledAt !== null && Number.isFinite(at) && Date.parse(labelledAt) >= at) return null;
  return { sha: last.on, at: Number.isFinite(at) ? at : null, until: Number.isFinite(Date.parse(last.until)) ? Date.parse(last.until) : null };
};

/**
 * When that wait is over, so the review label goes back on and a review stage takes the PR up again, with the bounds the
 * stage's own wait had: the PR's head moved (`head`); the PR conflicts (`conflict`: a sibling merged, and checks that
 * never started would stay missing); a required check made no progress (`hung`, session.mjs hangsOn, as the stage's
 * wait reads it); one has no run past `appearMs` from the wait (`missing`, github.mjs awaitChecks' appear bound); the
 * required checks on the waited head all ended (`done`, github.mjs checksOn); or the stage's own deadline passed (`now`
 * past `until`). The review stage that takes it up triages a hung or missing check as its own wait would. Returns why,
 * or null while it waits.
 */
export const checksWaitResume = ({ wait, head, done, conflict = false, hung = false, missing = false, appearMs = CHECKS_APPEAR_MS, now = Date.now() }) => {
  if (head && head !== wait.sha) return "head";
  if (conflict) return "conflict";
  if (done) return "done";
  if (hung) return "hung";
  if (missing && wait.at !== null && now - wait.at > appearMs) return "missing";
  return wait.until !== null && now >= wait.until ? "deadline" : null;
};
/** GitHub's limit on a comment's size: the oldest records go when the list would pass it. */
const COMMENT_MAX = 65_536;
const REASON_MAX = 300;
/** A reason as an exit record holds it. */
const reasonKept = (reason) => String(reason).replace(/\s+/g, " ").replace(/--!?>/g, "->").slice(0, REASON_MAX);

/**
 * A `waiting` or `paused` exit's wait as its record's fields (`event`, `on`, `until`), from what the stage that ends
 * knows: the `wait` it names (`{event, on, until}`), else its `usageLimit` (session.mjs usageLimitExit: a stage that
 * ends `waiting` on one moved to another account, which is free now, so its wait is over at the record's own time; a
 * local stage's `paused` waits for the limit's reset). Nothing for any other exit.
 */
export function waitFields(kind, { wait = null, usageLimit = null, at = new Date().toISOString() } = {}) {
  if (kind !== "waiting" && kind !== "paused") return {};
  if (wait) return { event: wait.event, on: wait.on ?? null, until: wait.until ?? null };
  if (!usageLimit) return {};
  return kind === "waiting" ? { event: "account", on: usageLimit.harness ?? null, until: at } : { event: "usage-limit", on: usageLimit.harness ?? null, until: usageLimit.reset ?? null };
}

/**
 * One exit record from what a stage knows as it ends: its `kind` (EXIT_KINDS), the `stage` that wrote it, the `pr` it
 * leaves (its number, or null), the `reason`, a Block's `cause` and its way on (`next`, logic.mjs BLOCK_NEXT), a Question's `form` (logic.mjs questionForm) and, asked on the issue, its whole text (`question`: its notice is the only other place that holds it, questionUnsaid), a wait's
 * or a pause's `event` (what it waits for, above), `on` (which one: the branch and jobs, the reviewers, the
 * account) and `until` (ISO: when the wait ends by time alone; none when only its event ends it), and `delivers`: the
 * plan items a work stage's PR claims (ledger.mjs planExit validated them; a merge books them). `followed`: the merged
 * PR whose merge this record follows. `commands`: on a Block that
 * the repository's own setup or install command made, the digest of the command settings its stage ran with
 * (commands-resume.mjs commandsDigest); on a `resumed` record, the digest Pendulum resumed it for (commandsResume).
 * `by`: on a Block, the Pendulum version that wrote it. `launch`: true on a Block whose stage's sandbox never started
 * its harness (harness.mjs sandboxUnstarted); on a `resumed` record, the Pendulum version that resumed it (launchResume).
 * `unjudged`: true on a Block made because a fix pass's progress got no judgement (session.mjs validationLoop,
 * queueRedSteps); on a `resumed` record, the Pendulum version that resumed it (unjudgedResume). `rebase`: true on a
 * record a send-back's rebase stage wrote (worker.mjs rebase mode): that stage applied no answer (questionReady).
 * `whole`: true on the Question a project's parent asks when nothing is left to build (logic.mjs decideExit, #1780).
 */
export function exitRecord({ kind, stage, pr = null, reason = "", cause = null, next = null, form = null, question = null, event = null, until = null, on = null, delivers = null, followed = null, commands = null, launch = null, unjudged = null, rebase = false, whole = false, by = PENDULUM_VERSION, at = new Date().toISOString() }) {
  if (!EXIT_KINDS.includes(kind)) throw new Error(`unknown exit kind ${kind}`);
  return {
    kind,
    stage,
    at,
    ...(Number.isInteger(pr) && pr > 0 ? { pr } : {}),
    ...(reason ? { reason: reasonKept(reason) } : {}),
    ...(cause ? { cause } : {}),
    ...(kind === "blocked" && BLOCK_NEXT.includes(next) ? { next } : {}),
    ...(form ? { form } : {}),
    ...(kind === "question" && form === "issue" && question ? { question: String(question).replace(/--!?>/g, "->") } : {}),
    ...(event ? { event } : {}),
    ...(Number.isFinite(Date.parse(until)) ? { until: new Date(until).toISOString() } : {}),
    ...(on ? { on: String(on).replace(/--!?>/g, "->").slice(0, REASON_MAX) } : {}),
    ...(Array.isArray(delivers) && delivers.length ? { delivers: delivers.map(String) } : {}),
    ...(Number.isInteger(followed) && followed > 0 ? { followed } : {}),
    ...((kind === "blocked" || kind === "resumed") && typeof commands === "string" && commands ? { commands } : {}),
    ...(kind === "blocked" && by ? { by: String(by) } : {}),
    ...((kind === "blocked" && launch === true) || (kind === "resumed" && typeof launch === "string" && launch) ? { launch } : {}),
    ...((kind === "blocked" && unjudged === true) || (kind === "resumed" && typeof unjudged === "string" && unjudged) ? { unjudged } : {}),
    ...(rebase === true ? { rebase: true } : {}),
    ...(kind === "question" && whole === true ? { whole: true } : {}),
  };
}

/** Why Pendulum resumes a Block by itself, as its `resumed` record's `cause`: the repository's command settings changed (commands-resume.mjs), its stage's harness never started (launchResume), or its fix pass's progress got no judgement (unjudgedResume). */
export const RESUME_CAUSES = Object.freeze(["commands", "launch", "unjudged"]);

/**
 * Whether Pendulum resumes a Blocked Objective by itself because its stage never started (#1393), from its exit records
 * and `version`, the Pendulum this pass runs: the newest record is a Block of Pendulum's own making (`cause`) for a
 * stage whose harness never started (`launch`, harness.mjs sandboxUnstarted), and no `resumed` record since its last
 * restart is this version's. So each Pendulum version resumes it at most once: a launch that still fails Blocks again
 * and waits for a person or the next version, and nothing is resumed in a loop. Returns the `resumed` record's fields,
 * or null.
 */
export function launchResume(exits, version) {
  const last = (exits || []).at(-1);
  if (last?.kind !== "blocked" || last.cause !== "pendulum" || last.launch !== true || typeof version !== "string" || !version) return null;
  if (exits.some((x) => x.kind === "resumed" && x.launch === version)) return null;
  return { kind: "resumed", cause: "launch", launch: version, reason: RESUME_REASONS.launch };
}

/** A Block made because a fix pass's progress got no judgement: it says so (`unjudged`). */
const unjudgedBlock = (x) => x?.kind === "blocked" && x.unjudged === true;

/**
 * Whether Pendulum resumes a Blocked Objective by itself because a fix pass's progress got no judgement (#1396), from
 * its exit records and `version`, the Pendulum this pass runs: the newest record is such a Block (unjudgedBlock),
 * written by another version than this one (`by`), and this version has not, since the Objective's last restart,
 * resumed such a Block of that same writer (commands-resume.mjs resumedPair). So each version resumes each other
 * version's Block once: a judgement still not made Blocks again and waits for a person or another version, and two
 * passes on two versions each resume the other's once, never back and forth, whatever their stages wrote between.
 * Returns the `resumed` record's fields, or null.
 */
function unjudgedResume(exits, version) {
  const list = exits || [];
  const last = list.at(-1);
  if (!unjudgedBlock(last) || typeof version !== "string" || !version || last.by === version) return null;
  if (resumedPair(list, "unjudged", "by", version)) return null;
  return { kind: "resumed", cause: "unjudged", unjudged: version, reason: RESUME_REASONS.unjudged };
}

/**
 * Pendulum's own resume of a Blocked Objective, the one rule the dispatcher asks: the `resumed` record's fields (its
 * `cause` one of RESUME_CAUSES), or null. `commands`: the digest of the command settings a stage on this pass's route
 * would run with (commandsResume); `version`: the Pendulum this pass runs (launchResume, unjudgedResume).
 */
export const ownResume = (exits, { commands = null, version = null } = {}) => commandsResume(exits, commands) ?? launchResume(exits, version) ?? unjudgedResume(exits, version);

/**
 * The Objective's exit records since its last restart, oldest first, from Pendulum's record comment on the issue; the
 * newest one's time is GitHub's (the comment's last write), so it compares with the timeline's events on one clock. The
 * next record's write stores that time on it (writeExit), so a record's time never changes once read.
 * `{unread: true}` when the record's author cannot be checked.
 */
export function exitsOf(comments, issue, { writersKnown = true } = {}) {
  const { ours, unread } = recordsOf(sinceRestartOf(comments), EXITS(issue), { writersKnown });
  if (unread) return unread;
  const c = ours[0];
  const records = c ? exitRecordsIn(c.body) : [];
  if (records.length && c.updated_at) records[records.length - 1] = { ...records.at(-1), at: c.updated_at };
  return { records, commentId: c?.id ?? null };
}

/** The exit records an exits comment's body holds (exitsBody), oldest first; none when it holds no readable list. */
export const exitRecordsIn = (body) => {
  const list = jsonLine(body, "exits");
  return (Array.isArray(list) ? list : []).filter((r) => r && EXIT_KINDS.includes(r.kind));
};

/** One exit record as the record comment shows it: when, the stage, and how it ended (its kind, what it waits on, its PR). */
const exitRow = (r, zone) => {
  const cell = (t) => String(t ?? "").replace(/[\\|<>\r\n]/g, " ");
  const stage = cell(r.stage);
  return `| ${whenText(r.at, { zone })} | ${stage ? `${stage[0].toUpperCase()}${stage.slice(1)}` : "—"} | ${r.kind}${r.event ? ` (${cell(r.event)})` : ""}${Number.isInteger(r.pr) ? `, PR #${r.pr}` : ""} |`;
};

/** JSON that stays on one line inside an HTML comment, whatever text a person's or a model's words hold. */
const recordLine = (o) => JSON.stringify(o).replaceAll(">", "\\u003e").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

/**
 * The record comment's body: its marker, the records' hidden line (the record every reader reads), then a table of
 * them a person reads, in the Objective's zone: the one its issue's body (`body`) names, else the repository's setting
 * (clock.mjs timeZone, from `env`), whichever process writes it. Only the newest record keeps a Question's whole text; that goes first, then the oldest
 * records, when it would pass GitHub's limit.
 */
export const exitsBody = (issue, records, { body = null, env = process.env } = {}) => {
  const zone = timeZone(env, { objective: objectiveZone(body) }).zone;
  const short = ({ question, ...r }) => r;
  let kept = [...records.slice(0, -1).map(short), ...records.slice(-1)];
  const text = (list) => [`${EXITS(issue)}\n<!-- pendulum:exits ${recordLine(list)} -->\nHow each stage of this Objective ended, the newest last. Pendulum decides what happens next from these records and the PR, by one rule on every route.`, "", "| When | Stage | Ended |", "| :-- | :-- | :-- |", ...list.map((r) => exitRow(r, zone))].join("\n");
  if (text(kept).length > COMMENT_MAX) kept = kept.map(short);
  while (kept.length > 1 && text(kept).length > COMMENT_MAX) kept = kept.slice(1);
  return text(kept);
};

/**
 * Write one exit record (exitRecord's fields) on the issue: appended to the Objective's record comment, which is made
 * when absent. The one write a stage's exit makes about what happens next: nothing here decides it.
 */
export async function writeExit(repo, issue, fields, opts) {
  // The whole list is written back: read from GitHub, never a kept copy, so another process's record is never lost.
  // Its table in the Objective's zone, read from its issue, never this process's own (the dispatcher takes none); a
  // failed read writes the record all the same, its table in the repository's setting.
  const [comments, objective] = await Promise.all([listComments(repo, issue, { ...opts, fresh: true }), getIssue(repo, issue, { ...opts }).catch(() => null)]);
  const { records = [], commentId = null, unread, why } = exitsOf(comments, issue);
  if (unread) throw new Error(why ?? "The exit records could not be read.");
  if (fields.kind === "stopped" || fields.event === "resume") opts = { ...opts, person: true };
  const body = exitsBody(issue, [...records, exitRecord(fields)], { body: objective?.body });
  if (commentId) await rest(`repos/${repo.full}/issues/comments/${commentId}`, { ...opts, method: "PATCH", body: { body } });
  else await rest(`repos/${repo.full}/issues/${issue}/comments`, { ...opts, method: "POST", body: { body } });
}

/** The marker a restart renames the exit records' comment to, so the restarted run reads none of them. */
export const exitsRetire = (issue) => [EXITS(issue), marker(issue, "restarted-exits")];

/** When the Objective was last Blocked, from its exit records (the newest `blocked` one's time), or null. */
export const lastBlockAt = (exits) => (exits || []).findLast((x) => x.kind === "blocked")?.at ?? null;

/**
 * The Objective's newest exit record when it is a Block whose notice (session.mjs applyExit) is not on the issue, else
 * null: the record is written first, so a notice GitHub refused, or a process that ended between the two, leaves a Block
 * nobody was told of. The notice is one written since the record, on GitHub's clock, or one a repeated condition keeps
 * under a key of its own (a run's starts with the stage), that says this Block already. A Bot's counts whichever App it
 * is, since a notice may be an App's this process does not know; a person's only when they can push (recordAuthor).
 * Null when the records or their authors cannot be read.
 */
export function blockUnsaid(comments, issue, { writersKnown = true } = {}) {
  const last = writersKnown ? exitsOf(comments, issue).records?.at(-1) : null;
  if (last?.kind !== "blocked") return null;
  const notice = `<!-- pendulum:${issue}:blocked:`;
  const says = (c) => {
    if (Date.parse(c.updated_at ?? c.created_at) >= Date.parse(last.at)) return true;
    const said = c.body.startsWith(`${notice}${last.stage}:`) ? null : blockReasonOf(c.body);
    return !!said && said.stage === last.stage && reasonKept(said.reason) === last.reason;
  };
  return (comments || []).some((c) => (c.body || "").startsWith(notice) && (recordAuthor(c) || c.user?.type === "Bot") && says(c)) ? null : last;
}

/** The Objective's newest exit record when it is a Question asked on the issue whose notice is not there, else null: blockUnsaid's rule, on the notice's time alone. */
export function questionUnsaid(comments, issue, { writersKnown = true } = {}) {
  const last = writersKnown ? exitsOf(comments, issue).records?.at(-1) : null;
  if (last?.kind !== "question" || last.form !== "issue") return null;
  const said = (c) => (c.body || "").startsWith(`<!-- pendulum:${issue}:question:`) && (recordAuthor(c) || c.user?.type === "Bot") && Date.parse(c.updated_at ?? c.created_at) >= Date.parse(last.at);
  return (comments || []).some(said) ? null : last;
}

/** The marker of the notice a later pass posts for the Block record `r` (blockUnsaid): one comment, whichever pass posts it. */
export const lateBlockMark = (issue, r) => marker(issue, "blocked", `${r.stage}:${Date.parse(r.at)}`);

/** When the Objective last asked a Question its PR carries (form `pr`: answered by a person's ready mark), from its exit records, or null. */
export const lastAskedAt = (exits) => (exits || []).findLast((x) => x.kind === "question" && prQuestion(x))?.at ?? null;

/** The exits that end a run of the Objective's stages: what starts after one (a pick, an answer pass, a next part) is a new run. */
const RUN_ENDS = new Set(["question", "blocked", "stopped", "cancelled", "followed", "answered", "resumed", "finished"]);

/**
 * When the Objective's current run of stages began, as one stable time: the newest of its last restart (`restart`,
 * logic.mjs restartedAt) and the newest exit record that ended a run, else `created` (the
 * issue's). A delivery, a wait or a pause ends no run, so a work stage, its review and every resume of either read the
 * same time: the key of a gateway session, and the guard a paused work stage's continuation checks.
 */
export function epochOf({ exits = [], restart = null, created = null }) {
  const end = exits.findLast((x) => RUN_ENDS.has(x.kind));
  const times = [restart, end?.at ?? null].filter((x) => Number.isFinite(Date.parse(x)));
  return times.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? created ?? null;
}

/** epochOf from the issue and its comments as GitHub returned them. */
export const epochIn = (issue, comments, { writersKnown = true } = {}) => epochOf({ exits: exitsOf(comments, issue.number, { writersKnown }).records ?? [], restart: restartedAt(comments || []), created: issue.created_at ?? null });

/** The PRs whose merge Pendulum has followed (a next part queued, the split's cap Blocked), oldest first. */
export const followedOf = (exits) => exits.filter((x) => Number.isInteger(x.followed)).map((x) => x.followed);

/**
 * The Objective's earlier parts that merged, oldest first: the followed PRs' numbers, and with `ledger` the PRs its
 * items are booked to as well, which is all that names them after a restart (the exit records start over, #1731).
 */
export const mergedPartsOf = (exits, ledger = null) => [...new Set([...(ledger?.items ?? []).map((i) => i.pr).filter(Number.isInteger), ...followedOf(exits)])].sort((a, b) => a - b);

/**
 * The plan ledger (ledger.mjs) on the Objective's plan comment, the one every route reads and writes (ledger.mjs
 * planHomeIn): null when there is none, `{unread: true}` when a plan comment is there whose author cannot be checked
 * for now.
 */
export function ledgerOf(comments, issue, { writersKnown = true } = {}) {
  const { unread } = recordsOf(sinceRestartOf(comments), marker(issue, "plan"), { writersKnown });
  if (unread) return unread;
  const c = planHomeIn(comments, issue);
  return c ? ledgerIn(c.body) : null;
}

/**
 * What Objective `issue` was built ahead on (ahead.mjs aheadIn: `{phase, on, pr, head, how}`, with `commentId`), from
 * the newest trusted record since its last restart; null for none, `{unread: true}` when one is there whose author
 * cannot be checked for now: unknown, never none.
 */
export function aheadOf(comments, issue, { writersKnown = true } = {}) {
  const { ours, unread } = recordsOf(sinceRestartOf(comments), aheadMarker(issue), { writersKnown });
  if (unread) return unread;
  const c = ours.findLast((x) => aheadIn(x.body));
  return c ? { ...aheadIn(c.body), commentId: c.id } : null;
}

/**
 * What Objective `issue` may be built ahead on, from every trusted record since its last restart, whatever its phase:
 * `heads` (each head a record names) and `prs` (each pull request). Hints for outbox.mjs builtOnOf, which reads the
 * branch's history against them. `unread` when a record is there whose author cannot be checked for now: no answer,
 * never "built on nothing".
 */
export function aheadRefs(comments, issue, { writersKnown = true } = {}) {
  const { ours, unread } = recordsOf(sinceRestartOf(comments), aheadMarker(issue), { writersKnown });
  const recs = ours.map((c) => aheadIn(c.body)).filter(Boolean);
  return { heads: [...new Set(recs.map((r) => r.head))], prs: [...new Set(recs.map((r) => r.pr))], unread: !!unread };
}

/**
 * The open blockers that hold Objective `f` (its `issue.blocked`), less the one it was built ahead on while its
 * record says `built` (ahead.mjs): that blocker's code is the branch's base, so its being open stops no work stage.
 */
export const holdingBlockers = (f) => {
  const on = f.ahead?.phase === "built" ? builtOnName(f.ahead) : null;
  return (f.issue.blocked ?? []).filter((b) => b !== on);
};

/**
 * Whether PR `pr`'s merge closes the Objective (`Closes #N`) or leaves it open for the next part (`Refs #N`): it closes
 * when nothing of the plan is left once its claim is booked (`claim`: the stage's own, else the newest its records
 * name). No ledger closes nothing.
 */
export const closesWith = (ledger, exits, pr, claim = null) => !!ledger && !ledger.unread && leftAfter(ledger, claim ?? claimOf(exits, pr)).length === 0;

/**
 * What the merge that closed the issue books on the plan ledger: `{pr, claim}`, merged PR `pr`'s claim (claimOf) less
 * the items already booked or dropped, when a ledger is there to book it on; null when nothing is left to book. A PR
 * whose `Closes #N` closed the issue (the merge queue merged it, or a person did) has its merge followed by no
 * reconcile pass, which reads open issues only: the Done pass books it with this (dispatch.mjs doneSteps), as
 * reconcile books every other merge (decide's `books`).
 */
export function closingBook(ledger, exits, pr) {
  if (!ledger || ledger.unread || !Number.isInteger(pr)) return null;
  const open = openItems(ledger);
  const claim = claimOf(exits, pr).filter((id) => open.includes(id));
  return claim.length ? { pr, claim } : null;
}

// ------------------------------------------------------------------ the facts

/** How GitHub says a PR stands against its base, from its `mergeable_state`. */
const baseOf = (state) => (state === "dirty" ? "conflicting" : state === "behind" ? "behind" : !state || state === "unknown" ? "unknown" : "clean");

/** A PR as a fact, from GitHub's own fields; null for none. `review`: its review label is on (a review is owed or runs); `labels`: the names it showed. */
export function prFact(pr, { reviewLabel = "pendulum:review-trigger" } = {}) {
  if (!pr) return null;
  return {
    number: pr.number,
    state: pr.merged_at || pr.merged ? "merged" : pr.state === "open" ? "open" : "closed",
    draft: pr.draft === true,
    head: pr.head?.sha ?? null,
    base: baseOf(pr.mergeable_state),
    mergeableState: pr.mergeable_state ?? null,
    review: names(pr).includes(reviewLabel),
    labels: names(pr),
    mergedAt: pr.merged_at ?? null,
    closedAt: pr.closed_at ?? null,
  };
}

/**
 * The Objective's newest work or review stage card (its progress comment, session.mjs progressReporter) among the
 * trusted `comments`: `{stage, ended, at, url}`, `ended` the exit its final spend line records (null while it runs, or
 * when the stage died before writing it), `at` when GitHub made the comment. Null when there is none.
 */
export function stageCardOf(comments, issue) {
  const stageOf = (c) => ["work", "review"].find((stage) => String(c?.body || "").startsWith(`<!-- pendulum:${issue}:progress:${stage}:`)) ?? null;
  const c = sinceRestartOf(withStageSections(comments, issue))
    .filter((x) => stageOf(x) && recordAuthor(x) && Number.isFinite(Date.parse(x.created_at)))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
    .at(-1);
  if (!c) return null;
  const parts = spendParts(c.body);
  return { stage: stageOf(c), ended: parts && !parts.running ? (parts.exit ?? null) : null, at: c.created_at, url: c.html_url ?? null };
}

/**
 * The facts of one Objective, as plain values, from what a pass read on GitHub: `issue` (as listed or read), its
 * `comments` (the lease and the exit records are among them), its `pr` (the open PR of pendulum/<n>, else the PR its
 * newest exit record names, as read; null for none) and `now` (ms, GitHub's clock). The rest a pass adds when it has
 * read it: `holder` (this pass's lease holder), `go` (ISO: the newest go of a person who can push, stop.mjs goSince),
 * `answered` (ISO: a maintainer's decision since the Question), `merge` (this pass's merge attempt as mergeReadyOne
 * answered: `{how, report}`), `rebase` (`{rebases, stuck, limit, reviewRunning}`), `queue` (the base has a merge queue),
 * `reopened` (ISO: when a person who can push last reopened the issue), `lost` (the lost-stage rule's inputs:
 * `{relaunch, reason, cause}`), `resume` (this pass is the local loop that may take a paused or lost stage of its own
 * up again now) and the settings `autoMerge`, `pauseMs`. `maxParts`, the repository's max_parts setting as the pass
 * read it, has no default: every pass gives it (partCap). A wait is no fact a pass adds: it is read from the exit
 * record that began it (`event`, `on`, `until`). `ledger`: the plan ledger on the plan comment (ledgerOf). `ahead`: what
 * it was built ahead on (aheadOf). `blocked`: openBlockersOf's names of known open blockers and count of unseen ones.
 */
export function factsOf({ issue, comments, pr = null, now, label = "pendulum:objective", writersKnown = true, maxParts, blocked = openBlockersOf(issue), ...read }) {
  const labels = names(issue);
  const exits = exitsOf(comments, issue.number, { writersKnown });
  const lease = leaseOf(comments, issue.number, now, { writersKnown });
  return {
    now,
    issue: { number: issue.number, open: !issue.state || issue.state === "open", objective: labels.includes(label), draft: labels.includes("pendulum:draft"), restart: labels.includes("pendulum:restart") || issue.restarted === true, local: labels.includes("pendulum:local"), blocked: blocked.names, blockersUnread: blocked.unseen },
    lease: exits.unread && !lease?.why ? exits : lease,
    exits: exits.records ?? [],
    ledger: ledgerOf(comments, issue.number, { writersKnown }),
    ahead: aheadOf(comments, issue.number, { writersKnown }),
    pr: prFact(pr),
    holder: null,
    go: null,
    answered: null,
    merge: null,
    rebase: null,
    queue: false,
    reopened: null,
    lost: null,
    resume: false,
    autoMerge: true,
    maxParts: partCap(maxParts),
    pauseMs: LEASE_PAUSE_MS,
    ...read,
  };
}

/**
 * The max_parts setting a pass read (inputs.mjs resolveInputs `maxParts`), checked: a whole number above 0, else it
 * throws. The split's cap is never a default here, so a pass that leaves it out fails rather than cap at another number.
 */
export function partCap(maxParts) {
  if (!Number.isSafeInteger(maxParts) || maxParts < 1) throw new Error(`the max_parts setting is required: the pass gave ${maxParts}, not a whole number above 0`);
  return maxParts;
}

/**
 * The settings beside max_parts that a pass gives readFacts or factsOf, as the dispatcher's tick gives them
 * (dispatch.mjs): `autoMerge` (auto_merge) and `pauseMs` (claim_pause_hours in ms), each only when the pass read it, so
 * one it did not read keeps factsOf's default (#1312).
 */
export const stateSettings = ({ autoMerge, pauseMs } = {}) => ({ ...(autoMerge === undefined ? {} : { autoMerge: !!autoMerge }), ...(Number.isFinite(pauseMs) && pauseMs > 0 ? { pauseMs } : {}) });

/** The exits after which a person's go (stop.mjs requeuedIn) puts the Objective back to its work stage. */
export const GO_AFTER = new Set(["blocked", "question", "delivered", "waiting", "paused", "finished"]);

/**
 * The open issues that block `issue` (as listed or read), each named as logic.mjs blockerName names it: the hold a
 * started Objective is under (#1467, decide). From the relations a pass attached (`blockedBy`: the dispatcher's
 * read for its starts), else GitHub's, read only where its summary counts any (`issue_dependencies_summary`), with the
 * caller's conditional reads. Only a blocker read open stops a stage. Every unseen one holds the merge.
 */
export async function openBlockers(repo, issue, opts) {
  let relations = issue?.blockedBy;
  if (!relations && !issue?.relationsUnread && issue?.issue_dependencies_summary?.total_blocked_by > 0) {
    relations = await blockedByRelations(repo, issue.number, opts).catch((e) => (dependenciesRefused(e) ? null : Promise.reject(e)));
  }
  return openBlockersOf({ ...issue, blockedBy: relations }, repo.full);
}

/**
 * Read one Objective's facts from GitHub, the same way on every route: its issue, its comments, its PR (the open PR of
 * pendulum/<n>, else the PR its newest exit record names, which may have merged) and, after an exit a person's go
 * resumes, its timeline for that go. Anything a pass has read already is given (`issue`, `comments`, `pr`, `events`,
 * `writersKnown`: whether the repository's writers are known, github.mjs primeWriters;
 * `openPr`: its open PR as a listing gave it, null for none, so only a merged one is looked up)
 * and not read again, and the rest is read together where no read needs another's answer (one moment: moment.mjs), with
 * the timeline beside it for a pass that has `justExited`; `maxParts` is the max_parts setting the pass read, required (partCap); `extra` adds the facts only
 * that pass knows (factsOf). `reads`: the options the issue, its comments and its timeline are read with (an Actions
 * tick's job token, github.mjs listComments `authors`); `opts` reads the rest. `goUnread`: who gave the newest go could
 * not be checked this time; with `refusals` (a person's command, stop.mjs labelTrust's), GitHub refusing the token
 * that check reads with throws instead (#1492). `blocked`: its open blockers as the pass read them (openBlockers), else read here. Throws
 * when a read fails: no fact is ever guessed.
 */
export async function readFacts(repo, n, opts, { justExited = false, ...given } = {}) {
  partCap(given.maxParts);
  // The labels among the facts are those this process's last drawing left.
  await drawn(repo, n);
  return sameMoment(async () => {
    const writersKnown = given.writersKnown ?? (await primeWriters(repo, opts));
    const { reads = opts } = given;
    // Reads with a deadline of their own are shared with nobody, so one made ahead would only be made twice.
    // gather takes what these say in its own order. Most exits' facts take a person's go from the timeline (GO_AFTER).
    if (sharesReads(reads ?? {}) && sharesReads(opts ?? {})) askAhead([
      ...(given.issue ? [] : [() => getIssue(repo, n, reads)]),
      ...(given.comments ? [] : [() => listComments(repo, n, { ...reads, fresh: true })]),
      ...(given.pr === undefined && given.openPr === undefined ? [() => findPr(repo, `pendulum/${n}`, opts)] : []),
      ...(justExited && !given.events ? [() => listTimeline(repo, n, reads)] : []),
    ]);
    return gather(repo, n, opts, { ...given, writersKnown });
  });
}

async function gather(repo, n, opts, { issue = undefined, comments = undefined, pr = undefined, openPr = undefined, events = undefined, writersKnown, label = "pendulum:objective", holder = self().holder, maxParts, reads = opts, blocked = undefined, refusals = false, ...extra }) {
  issue ??= await getIssue(repo, n, reads);
  if (blocked === undefined) blocked = await openBlockers(repo, issue, reads);
  comments ??= await listComments(repo, n, reads);
  const exits = exitsOf(comments, n, { writersKnown }).records ?? [];
  if (pr === undefined) {
    pr = openPr === undefined ? await findPr(repo, `pendulum/${n}`, opts) : openPr;
    const named = exits.findLast((x) => x.pr)?.pr ?? null;
    if (!pr && named) pr = await getPr(repo, named, opts);
  }
  const last = exits.at(-1) ?? null;
  let go = null;
  let goUnread = false;
  let refused = [];
  if (last && GO_AFTER.has(last.kind) && (!issue.state || issue.state === "open")) {
    events ??= await listTimeline(repo, n, reads);
    const r = await requeuedIn(events, label, goTrust(events, n, labelTrust(repo, opts, { refusals })), last.at);
    go = r.requeued ? r.at : null;
    goUnread = r.unread;
    refused = r.refused;
  }
  // A person reopening an issue whose PR merged asks for new work (M2): read once the merge or the finish is on record.
  let reopened = null;
  if ((!issue.state || issue.state === "open") && (pr?.merged_at || pr?.merged || last?.kind === "finished")) {
    events ??= await listTimeline(repo, n, reads);
    const r = await reopenedIn(events, labelTrust(repo, opts, { refusals }));
    reopened = r.at;
    goUnread ||= r.unread;
  }
  // `read`: the comments and timeline this read made, which a later reader of the same tick may take (#911).
  // `progress`: the newest stage card (stageCardOf), which attention.mjs reads beside the records.
  return { ...factsOf({ issue, comments, pr, now: githubNow(), label, writersKnown, holder, go, reopened, maxParts, blocked, ...extra }), progress: stageCardOf(comments, n), goUnread, goRefused: refused, events: events ?? null, labels: names(issue), read: { comments, ...(events ? { events } : {}) } };
}

/**
 * An Objective's comments and timeline as a loop last read them (#996), kept across its ticks (serve's): `{at, count,
 * labels, comments, events}`, where `at`, `count` and `labels` are the issue's `updated_at`, comment count and label
 * names (labelsKey) the read was made against, as its listing gave them.
 */
export const keptOf = (issue, read) => ({ at: issue?.updated_at ?? null, count: issue?.comments ?? null, labels: labelsKey(issue), comments: read.comments, events: read.events ?? null });

/**
 * What a pass keeps of a facts read against `issue` as its listing (asked for at `listedAt`) gave it: keptOf, unless
 * the comments are older than this listing (`given`: another reader's, serve's pendingReviews, or this loop's own kept
 * from before its stage's last edits, keptReads `since`): stamped with it they would pass for current and hide what came between. Null then.
 */
export const keptStamp = (issue, read, { given = false, listedAt }) => (given ? null : { ...keptOf(issue, read), checked: listedAt });

/** An issue's label names, sorted, as one string; its status labels (issueStatus) left out, which no reader decides by. */
export const labelsKey = (issue) => {
  const all = names(issue);
  const shown = issueStatus(all);
  return all.filter((l) => !shown.includes(l)).sort().join("\n");
};

/**
 * The kept reads (keptOf) still current for `issue` as a listing gives it now, as readFacts takes them (`{comments,
 * events}`), else null. GitHub moves an issue's `updated_at` for every comment written, edited or deleted, label, close
 * and edit of it, so the same `updated_at`, comment count and labels mean nothing they show has changed: no read is
 * made. readFacts still decides on the time now (githubNow), so a lease's expiry, a stall and a wake still fall due.
 *
 * `since`: when this process took the lease it holds on the Objective now (local.mjs `runs`), null for one it runs no
 * stage of. Its stage edits its own comments all the time (the lease, the progress card), so there `updated_at` alone
 * says nothing: a read whose listing was asked for after `since` stays good while the comment count and labels are the
 * same and the lease it shows is live, so no stage of this loop is ever taken for one that went away.
 */
export function keptReads(kept, issue, { since = null, now = githubNow() } = {}) {
  if (!kept?.at || kept.count !== issue?.comments || kept.labels !== labelsKey(issue)) return null;
  const own = since !== null && kept.checked > since && leaseOf(kept.comments, issue.number, now)?.live === true;
  if (kept.at !== issue.updated_at && !own) return null;
  return { comments: kept.comments, ...(kept.events ? { events: kept.events } : {}) };
}

/** keptReads (`since` as there) as readFacts takes them (`{}` when not current), their authors' access checked as a read's would be (verifyAuthors). */
export async function keptGiven(repo, kept, issue, opts, { since = null } = {}) {
  const reads = keptReads(kept, issue, { since });
  if (!reads) return {};
  return { comments: await verifyAuthors(repo, reads.comments, opts), ...(reads.events ? { events: await verifyAuthors(repo, reads.events, opts) } : {}) };
}

/**
 * What a tick reads the facts of `issue` with, beside its own listing: `{read, given}`. `read` is what readFacts takes
 * unread: no comments for one its listing shows with none, its kept reads (`kept`, keptGiven with `since`), and over
 * both `known`, another reader's this tick (serve's pendingReviews). `given`: they may be older than the listing (keptStamp).
 */
export async function tickGiven(repo, kept, issue, opts, { known = null, since = null } = {}) {
  const own = await keptGiven(repo, kept, issue, opts, { since });
  return { read: { ...(issue.comments === 0 ? { comments: [] } : {}), ...own, ...(known ?? {}) }, given: !!known || (!!own.comments && kept.at !== issue.updated_at) };
}

/**
 * An issue's timeline for a pass that decides on it whatever its facts read: the one in `keptBy` (keptOf's, by number)
 * while the listing shows `issue` unchanged (keptGiven, `since` as there), else `read()`'s, kept beside those comments.
 * Its ETag alone would not do: a PR that mentions the issue is on its timeline with the repository's own `pushed_at`, so
 * a push to any branch changes the page (#1681). Throws when the read does.
 */
export async function keptTimeline(repo, keptBy, issue, opts, read, { since = null } = {}) {
  const { events } = await keptGiven(repo, keptBy.get(issue.number), issue, opts, { since });
  if (events) return events;
  const made = await read();
  const kept = keptBy.get(issue.number);
  if (keptReads(kept, issue, { since })) keptBy.set(issue.number, { ...kept, events: made });
  return made;
}

/**
 * The kept reads after this loop's own edit of one of its comments (`c`, GitHub's answer to the PATCH): that comment as
 * edited, and the issue's `updated_at` moved to the edit's, which is what GitHub moves it to. So the loop's own lease
 * renewal is never read back. Only for kept reads a listing found current after the loop's last write (local.mjs
 * renewHere): another comment, a deletion or a label change since then still differs in count or labels, and the next
 * change to the issue that is not this loop's renewal reads it all again, or for one whose stage runs in this loop
 * (keptReads `since`) that stage's end does. Null when the comment is not among them.
 */
export function keptAfterEdit(kept, c) {
  if (!kept || !c?.updated_at || !kept.comments.some((x) => x.id === c.id)) return null;
  const edit = (x) => (x.id === c.id ? { ...x, body: c.body, updated_at: c.updated_at } : x);
  return { ...kept, at: c.updated_at, comments: kept.comments.map(edit), events: kept.events?.map((e) => (e.event === "commented" ? edit(e) : e)) ?? null };
}

/**
 * One pass's reading of an Objective with nothing to act on: its facts read (readFacts), reconciled, and its state
 * drawn (project). Returns `{facts, decision}`. A stage's exit ends with it, so the label and the card always follow
 * the record just written.
 */
export async function settle(repo, n, opts, read = {}, { board = undefined, card = undefined, note = () => {} } = {}) {
  const facts = await readFacts(repo, n, opts, { ...read, justExited: true });
  const decision = reconcile(facts);
  await project(repo, n, decision.state, opts, { labels: facts.labels, board, card, note });
  return { facts, decision };
}

// --------------------------------------------------------------- reconcile

/** Whether time `a` is at or after `b` (GitHub's times have one-second precision: a tie counts as after). */
export const later = (a, b) => !!a && Date.parse(a) >= Date.parse(b);
const mergeBlocks = { red: "work", unchecked: "setup", edited: "work", threads: "work", dropped: null, refused: "pendulum" };
/** The merge pass's answers that put the PR back to its review (mergeSteps re-applied the review label). */
const MERGE_REVIEWS = new Set(["re-review", "unread", "answer-threads", "queue-red", "text-edit"]);
/** The merge pass's answers that wait: on the PR's checks, the merge queue, a sibling ahead in the merge order, a person, or a red default branch. */
const MERGE_WAITS = { lease: "lease", pending: "checks", "not-recorded": "review", "not-open": "pr", queued: "queue", "in-queue": "queue", "queue-wait": "queue", "order-wait": "order", held: "person", "person-threads": "person", "red-wait": "red", stopped: "stop" };

/**
 * Whether the stage holding `lease` has written its exit record already: the newest of `exits` is at or after the
 * lease's start. Its stage then only tidies up (labels, notices, cards) before the lease goes.
 */
export const exitedUnder = (lease, exits) => {
  const last = exits?.at(-1) ?? null;
  const since = lease && !lease.unread ? lease.since : null;
  return !!last && !!since && Date.parse(last.at) >= Date.parse(since);
};

/**
 * The Objective's state and next action from its facts (factsOf). Pure: no read, no write, no clock but `facts.now`.
 * Returns `{state, action, why}` and, with the action: a Block's `cause` and `reason`; a wait's `event` and `until`
 * (ms, when only time ends it); an ask's `reason` (the Question the merge pass holds the PR with); a start's `stage`, and `resumes` (the wait it ends) when it takes a waiting stage up
 * again; `followed`, the merged PR a next part, a finish or a cap follows, and `books`, the plan items its merge books
 * (its claim, ledger.mjs claimOf); a Block's `fix` and `next` when it has its own; `closes`, for a merge, whether the
 * PR closes the Objective; `answers`, a ready mark on a Question's PR (questionReady).
 *
 * The order is the rule. What GitHub settles comes first (a closed issue, a merged PR), then what a person set (a
 * stop, a restart), then who holds the Objective (the lease), then Pendulum's own records. An open Blocked-by
 * dependency holds what those records would run, review or merge (`hold`).
 */
export function reconcile(facts) {
  const d = held(facts);
  // A Question its PR asks, with that PR marked ready, is answered: a fact of the records and the PR alone, the same
  // whoever holds the lease (the review stage that applies the answer runs under one).
  return questionReady(facts) ? { ...d, answers: true } : d;
}

/** The stage a decision starts. A send-back starts a worker and a Question's answer runs on the stage that owns it. */
export function startStage(decision) {
  const action = decision?.action;
  if (action === "start work" || action === "send back") return "work";
  if (action === "start review") return "review";
  return action === "answer pass" ? decision.stage : null;
}

/** A sandbox sweep can recover an unlabelled review only while the ready PR still answers a Question. */
export function sweepReview(facts, decision) {
  const { pr } = facts;
  return !!pr && !pr.draft && !conflicts(pr) && (pr.review || (decision.answers === true && startStage(decision) === "review"));
}

/** A PR's review cue for both the dispatcher and the launcher, from its current label and GitHub's timeline. */
export async function reviewRequest(repo, pr, opts) {
  const events = await rest(`repos/${repo.full}/issues/${pr.number}/timeline?per_page=100`, { ...opts, paginate: true });
  return { pr: pr.number, draft: pr.draft, labelled: pr.review, ...reviewRequestOf(events, { labelled: pr.review }) };
}

/**
 * Whether the Objective's open Question is one its PR asks and that PR is out of draft: the ready mark that answers it
 * (#339). True on every route and under any lease; a person's go after the Question takes its place. The Question is
 * still open through a send-back's rebase of that PR (rebaseFirst): the records after it are all that rebase stage's
 * (`rebase`, exitRecord) and end no run, so the review that follows the rebase is the one that answers it. Any other
 * record after it (a resumed work pass's delivery) is a stage that took the Question on.
 */
export function questionReady({ exits, pr, go }) {
  const i = exits.findLastIndex((x) => x.kind === "question");
  if (i < 0 || !prQuestion(exits[i]) || later(go, exits[i].at)) return false;
  return exits.slice(i + 1).every((x) => x.rebase === true && !RUN_ENDS.has(x.kind)) && pr?.state === "open" && !pr.draft;
}

/**
 * Whether `lease` is `holder`'s own: it names that holder, or it is the pick (`start <stage>`) of the pass or loop
 * whose stage `holder` is (stageHolder), which that stage takes over as it begins.
 */
export const ownLease = (lease, holder) => lease.holder === holder || (String(lease.action).startsWith("start ") && holds(holder, lease.holder));

function held(facts) {
  const d = decide(facts);
  const { lease } = facts;
  // A pass acts only under the lease: with another holder's live one, every writing action waits for its release, and
  // the state shown is that holder's stage (Running, In review) while one runs.
  if (lease?.unread && writes(d.action)) return { state: d.state, action: "wait", event: "read", why: lease.why ?? "who holds the Objective could not be read; nothing rests on that" };
  const others = lease?.live && !ownLease(lease, facts.holder);
  if (others) {
    // A closed issue is Done and a stop is Queued whoever holds it; else the holder's stage is what the state shows.
    const state = d.state === "Done" || d.stops ? d.state : (leaseState(lease.action) ?? d.state);
    if (writes(d.action) || d.action === "nothing") return { state, action: "wait", event: "lease", until: lease.expires, why: `${lease.holder} holds it for ${lease.action}${writes(d.action) ? `; then: ${d.action}` : ""}` };
    return { ...d, state };
  }
  return d;
}

function decide(f) {
  const { issue, exits, pr, lease } = f;
  const last = exits.at(-1) ?? null;
  const followed = followedOf(exits);

  // The plan items a merged PR's merge books: its claim, when there is a ledger to book them on.
  const books = (n) => (f.ledger && !f.ledger.unread ? { books: claimOf(exits, n) } : {});

  // A closed issue is Done, whoever closed it. Its open PR, if any, is left stopped, once.
  if (!issue.open) {
    const tidy = (pr?.state === "open" && (!pr.draft || pr.review)) || (exits.length > 0 && last.kind !== "finished");
    const merged = pr?.state === "merged" ? pr.number : null;
    return tidy ? { state: "Done", action: "finish", followed: merged, ...(merged ? books(merged) : {}), why: "the issue is closed" } : { state: "Done", action: "nothing", why: "the issue is closed" };
  }

  // A merged PR finishes its part, whatever any record says. What is left is the plan ledger's open items less the
  // PR's claim (ledger.mjs leftAfter): with none, the merge finishes the Objective; with some, the next part is queued
  // from the default branch, and a split at max_parts Blocks. No ledger Blocks: nothing says what is left.
  if (pr?.state === "merged" && !followed.includes(pr.number)) {
    // A person who can push reopened the issue after that merge: new work, never a second close. The merge is recorded
    // as followed first (as a split part's is), so the work that starts is read on its own records.
    if (later(f.reopened, pr.mergedAt ?? last?.at ?? f.reopened)) return { state: "Queued", action: "next part", followed: pr.number, ...books(pr.number), reopened: true, why: `a person reopened it after PR #${pr.number} merged: new work starts from the default branch` };
    // Finished already, and open again by no one who can push: nothing is closed twice and nothing starts.
    if (last?.kind === "finished") return { state: "Done", action: "nothing", why: "finished; its issue was reopened by no one who can push" };
    if (f.ledger?.unread) return { state: "In review", action: "wait", event: "read", why: f.ledger.why ?? "who wrote its plan ledger could not be read; nothing rests on that" };
    if (!f.ledger) return { state: "Blocked", action: "block", cause: "pendulum", followed: pr.number, reason: `PR #${pr.number} merged, but ${NO_LEDGER}`, fix: NO_LEDGER_FIX, next: "replan", why: `PR #${pr.number} merged with no plan ledger` };
    const claim = claimOf(exits, pr.number);
    const left = leftAfter(f.ledger, claim);
    if (!left.length) return { state: "Done", action: "finish", followed: pr.number, books: claim, why: `PR #${pr.number} merged and nothing of the plan is left` };
    if (new Set(followed).size + 1 >= f.maxParts) return { state: "Blocked", action: "block", cause: "work", followed: pr.number, books: claim, reason: `split into ${f.maxParts} PRs and plan item(s) ${left.join(", ")} still remain (max_parts); finish it by hand, narrow the issue or raise max_parts, then resume`, why: `PR #${pr.number} merged at the split's cap` };
    return { state: "Queued", action: "next part", followed: pr.number, books: claim, why: `part PR #${pr.number} merged with plan item(s) ${left.join(", ")} left` };
  }

  // A person stopped it (the Objective label off, or made a draft): its PR goes back to a draft, once.
  if (!issue.objective || issue.draft) {
    const tidy = (pr?.state === "open" && (!pr.draft || pr.review)) || (!!last && last.kind !== "stopped");
    return { state: "Queued", stops: true, action: tidy ? "stop" : "nothing", why: issue.draft ? "a draft" : "its Objective label is off" };
  }
  if (issue.restart) return { state: "Queued", stops: true, action: "restart", why: "a restart is asked for" };

  // This pass's own stage, still running under its lease: nothing to decide until its exit record is written.
  const mine = lease?.live && ownLease(lease, f.holder);
  const exited = exitedUnder(lease, exits);
  if (mine && STAGE_ACTIONS.has(lease.action) && !exited) return { state: leaseState(lease.action), action: "nothing", why: `its ${lease.action} stage runs under this pass's lease` };
  // This pass picked it (its lease names the start): the stage it starts begins under that lease.
  if (mine && (lease.action === "start work" || lease.action === "start review") && !exited) return { state: leaseState(lease.action), action: lease.action, stage: lease.action === "start work" ? "work" : "review", why: "picked by this pass: its stage begins under the lease" };

  // An open Blocked-by dependency holds a started Objective as a draft does (#1467): with a stage running, paused or
  // lost, or its PR in review, it is held (act.mjs "hold": its PR a draft out of the merge queue, a `stopped` record),
  // so nothing reviews, merges or resumes it. From that record it is Queued, which starts nothing while a blocker is
  // open (logic.mjs selectReady) and goes on from its branch and PR once every one has closed. A stage still running
  // under another's lease stops itself first (stop.mjs stopCause "blocked"); this pass's own is decided above.
  // A PR a person keeps a draft, or closed unmerged, is that person's call already, and stays theirs. A hold whose
  // record is written and whose PR is still ready (a step GitHub refused, a person's ready mark) is tidied again.
  // Not the blocker it was built ahead on (#1729, holdingBlockers): its work stage runs on that blocker's code, and its
  // PR, a draft, waits for it. That PR marked ready is held as any other: a ready PR with an open blocker could merge
  // the blocker's change with its own. A record whose writer could not be checked decides nothing either way.
  const d = onRecords(f, last, exited);
  const theirs = d.action === "wait" && (d.event === "ready" || d.event === "pr");
  const untidy = last?.kind === "stopped" && pr?.state === "open" && (!pr.draft || pr.review);
  const ready = pr?.state === "open" && !pr.draft;
  const holding = ready ? (issue.blocked ?? []) : holdingBlockers(f);
  const started = ((d.state === "Running" || d.state === "In review") && !theirs) || untidy;
  if (issue.blocked?.length && started && f.ahead?.unread) return { state: d.state, action: "wait", event: "read", why: f.ahead.why ?? "who wrote what it was built on could not be read; nothing rests on that" };
  // Waiting built ahead, its PR a draft: every open blocker is what it waits for already, one added since included.
  if (d.action === "wait" && d.event === BLOCKER_EVENT && !ready) return d;
  if (holding.length && started) return { state: "Queued", action: "hold", why: `blocked by ${issue.blocked.join(", ")}` };
  return d;
}

export const unreadBlockersWhy = (unseen) => `Pendulum's token cannot read ${unseen} Blocked-by ${unseen === 1 ? "dependency" : "dependencies"}. Remove the dependency on GitHub or give the token access. Pendulum checks again next tick.`;
const unreadWait = (state, unseen) => ({ state, action: "wait", event: "read", unseen, why: unreadBlockersWhy(unseen) });

/**
 * The wait of an Objective built ahead whose stage ended with its PR a draft on its blocker's code (#1729): while any
 * blocker is open it waits, holding no slot; with none, its own commits go onto the default branch (a send-back's
 * rebase stage, which marks the PR ready and asks for its review). Blockers counted and not read are unknown, never none.
 */
function aheadWait(f) {
  const { pr } = f;
  if (f.issue.blocked?.length) return { state: "In review", action: "wait", event: BLOCKER_EVENT, until: null, why: `built ahead; its PR is a draft until ${f.issue.blocked.join(", ")} ${f.issue.blocked.length > 1 ? "have" : "has"} closed` };
  if (f.issue.blockersUnread) return unreadWait("In review", f.issue.blockersUnread);
  if (pr?.state !== "open") return { state: "In review", action: "wait", event: "pr", why: "its PR is not open" };
  return { state: "In review", action: "send back", stage: "work", restack: true, why: `every blocker has closed: PR #${pr.number}'s own commits go onto the default branch` };
}

/** decide's answer from the lease and the exit records, once nothing GitHub settled or a person set decides it. */
function onRecords(f, last, exited) {
  const { pr, lease } = f;
  // A lease that expired with no exit record since: its holder went away mid-action.
  if (lease && !lease.unread && !lease.live && (!exited || (last.kind === "paused" && lease.route === "local"))) {
    const gone = lostLease(f, lease);
    if (gone) return gone;
  }

  if (!last) return { state: "Queued", action: "start work", stage: "work", why: "no stage has run" };
  const back = (stage) => (stage === "review" ? "In review" : "Running");
  switch (last.kind) {
    case "stopped":
      // Held while it waited built ahead (a second blocker, a ready mark on its draft: act.mjs "hold"): its work is
      // finished as before the hold, so it waits on, and no stage builds it again. A person's go starts its work.
      if (f.exits.at(-2)?.kind === "waiting" && f.exits.at(-2).event === BLOCKER_EVENT && f.exits.at(-2).pr === last.pr && pr?.state === "open" && !later(f.go, last.at)) return aheadWait(f);
    // falls through
    case "followed":
      return { state: "Queued", action: "start work", stage: "work", why: last.kind === "followed" ? "the next part starts from the default branch" : "started again after its stop" };
    case "answered":
      return { state: "Queued", action: "answer pass", stage: "work", why: "a maintainer answered its Question" };
    case "resumed":
      // Pendulum's own resume of a Block (ownResume): its work starts as after a person's.
      return { state: "Queued", action: "start work", stage: "work", why: last.reason || "resumed by Pendulum after its Block" };
    case "finished":
      // Finished, and its issue is open again: a person who can push reopened it for new work; anyone else's changes nothing.
      if (later(f.reopened, last.at) || later(f.go, last.at)) return { state: "Queued", action: "start work", stage: "work", why: "a person reopened it after it finished" };
      return { state: "Done", action: "nothing", why: "finished; its issue was reopened by no one who can push" };
    case "cancelled":
      return { state: "Blocked", action: "block", cause: "pendulum", reason: last.reason || `its ${last.stage} stage was cancelled`, why: "its stage was cancelled with no exit of its own" };
    case "blocked":
      if (later(f.go, last.at)) return { state: "Queued", action: "start work", stage: "work", why: "a person resumed it after its Block" };
      return { state: "Blocked", action: "nothing", why: last.reason || "Blocked" };
    case "question": {
      if (later(f.go, last.at)) return { state: "Queued", action: "start work", stage: "work", why: "a person resumed it after its Question" };
      if (prQuestion(last)) {
        // A Question its PR asks is answered by the PR marked ready: its review's answer pass applies the answer. A
        // conflicting PR goes back to a worker first (rebaseFirst), and the review after its rebase answers the
        // Question (questionReady).
        if (pr?.state === "open" && !pr.draft) return rebaseFirst(f, last) ?? { state: "In review", action: "answer pass", stage: "review", why: `PR #${pr.number} was marked ready: the answer to its Question` };
        return { state: "Question", action: "nothing", why: "waiting for the answer and the PR marked ready" };
      }
      if (later(f.answered, last.at)) return { state: "Queued", action: "answer pass", stage: "work", why: "a maintainer answered its Question" };
      return { state: "Question", action: "nothing", why: "waiting for a maintainer's answer" };
    }
    case "paused":
    case "waiting": {
      // A wait is read from the record that began it. A person's go ends any wait. One that left a ready PR (a base
      // failure's, a third-party reviewer's, two account labels') is In review, unlabelled, and is over when the review
      // label is back on: the pass that read its event puts it there. Any other is over when its time has come, or
      // when the local loop that paused it takes it up again (`resume`).
      if (later(f.go, last.at)) return { state: "Queued", action: "start work", stage: "work", why: `a person resumed it after its ${last.kind === "paused" ? "pause" : "wait"}` };
      // Built ahead (#1729): its stage ended with its PR a draft on its blocker's code. It waits, holding no slot, while
      // any blocker is open; with none, its own commits go onto the default branch (a send-back's rebase stage, which
      // marks the PR ready and asks for its review). Blockers counted and not read are unknown, never none.
      if (last.event === BLOCKER_EVENT) return aheadWait(f);
      const ready = pr?.state === "open" && !pr.draft;
      const due = Number.isFinite(Date.parse(last.until)) && f.now >= Date.parse(last.until);
      const event = last.event || (last.kind === "paused" ? "pause" : "wait");
      if (ready) {
        // A conflicting PR goes back to a worker whatever exit came before (a send-back's stage that moved accounts
        // on a usage limit leaves one).
        const rebase = rebaseFirst(f, last);
        if (rebase) return rebase;
        if (pr.review || due) return { state: "In review", action: "start review", stage: "review", resumes: event, why: `its wait (${event}) is over` };
        if (f.resume && last.stage === "review") return { state: "In review", action: "start review", stage: "review", resumes: event, why: "the local loop that paused its review takes it up again" };
        return { state: "In review", action: "wait", event, until: Number.isFinite(Date.parse(last.until)) ? Date.parse(last.until) : null, why: last.reason || `waiting for ${event}` };
      }
      if (due || f.resume) return last.stage === "review" ? { state: "In review", action: "start review", stage: "review", resumes: event, why: `its wait (${event}) is over` } : { state: "Queued", action: "start work", stage: "work", resumes: event, why: `its wait (${event}) is over` };
      return { state: back(last.stage), action: "wait", event, until: Number.isFinite(Date.parse(last.until)) ? Date.parse(last.until) : null, why: last.reason || `waiting for ${event}` };
    }
    default:
      return inReview(f, last);
  }
}

/**
 * A stage lost with its lease (expired, no exit record since), by the rule its route has: a local loop's waits
 * `pauseMs` for that machine's serve to resume it (`resume`: this pass is that serve), then Blocks as a setup gap; a
 * runner job's or a sandbox stage's, work or review (#730), is relaunched while `lost.relaunch` allows, else Blocks with
 * the reason given. A
 * pick whose stage never began (the lease still says "start work") is no lost stage on the local route: it is Queued.
 */
function lostLease(f, lease) {
  const stage = lease.action === "review" || lease.action === "start review" ? "review" : "work";
  const state = stage === "review" ? "In review" : "Running";
  if (lease.route === "local") {
    if (!STAGE_ACTIONS.has(lease.action)) return null;
    if (f.resume) return { state, lost: true, action: stage === "review" ? "start review" : "start work", stage, why: "its stage was lost on this machine; resumed" };
    // The dispatching loop is back and holds this stage even while a release switch delays its resume.
    if (f.localHeld) return { state, action: "wait", event: "local-pause", until: null, why: f.localHeld };
    const until = lease.renewed + f.pauseMs;
    if (f.now < until) return { state, lost: true, action: "wait", event: "local-pause", until, why: `the local loop holding it (${lease.holder}) is away; its serve resumes it` };
    return { state: "Blocked", lost: true, action: "block", cause: "setup", reason: `the local loop holding it (${lease.holder}) has been away past the claim pause; start \`pendulum serve\` on the machine that runs it, then resume`, why: "its local loop never came back" };
  }
  if (!STAGE_ACTIONS.has(lease.action) && lease.action !== "start work" && lease.action !== "start review") return null;
  // A review stage's lease with its PR gone, merged or a draft again is only stale: nothing of it is left to run. Nor
  // is a review of a conflicting PR relaunched (conflicts): the records decide, and send it back for its rebase.
  if (stage === "review" && (!(f.pr?.state === "open" && !f.pr.draft) || conflicts(f.pr))) return null;
  // What its job or its sandbox record shows is a fact the pass reads (lib/relaunch.mjs); until it has, nothing is decided.
  if (!f.lost) return { state, lost: true, action: "wait", event: "lost-read", until: null, why: "its stage was lost with no exit record; what its job shows is read first" };
  if (f.lost.wait) return { state, lost: true, action: "wait", event: f.lost.wait, until: f.lost.until ?? null, why: f.lost.reason || "its stage's end is not readable yet" };
  if (f.lost.relaunch) return { state, lost: true, action: stage === "review" ? "start review" : "start work", stage, relaunch: true, why: f.lost.reason || "its stage was lost with no exit record; relaunched" };
  return { state: "Blocked", lost: true, action: "block", cause: f.lost.cause ?? "pendulum", reason: f.lost.reason || "its stage ended with no exit record (its lease expired)", why: "its stage was lost" };
}

/** Whether GitHub says the PR conflicts with its base. */
const conflicts = (pr) => pr?.mergeableState === "dirty" || pr?.base === "conflicting";

/**
 * The decision that takes the place of a review stage's start on a ready PR that conflicts with its base (#1471), or
 * null when the review starts: GitHub runs no `pull_request` workflow for a conflicting PR, so on the Action no review
 * job of it would ever start. It goes back to a worker for its rebase, or Blocks, by the rule every conflicting PR in
 * review has (inReview, logic.mjs staleDecision); the review label its rebase's delivery puts on starts the review.
 */
function rebaseFirst(f, last) {
  if (!conflicts(f.pr) || f.rebase?.reviewRunning) return null;
  const stale = inReview({ ...f, merge: null }, last);
  return stale.action === "send back" || stale.action === "block" ? stale : null;
}

/** An Objective whose work is delivered: its PR's review, its rebase or update, and its merge. */
function inReview(f, last) {
  const { pr } = f;
  const state = "In review";
  // A person's go after the delivery puts it back to its work stage, as after a Block.
  if (later(f.go, last.at)) return { state: "Queued", action: "start work", stage: "work", why: "a person resumed it after its delivery" };
  if (!pr || pr.state !== "open") return { state, action: "wait", event: "pr", why: "its PR is not open" };
  if (pr.draft) return { state, action: "wait", event: "ready", why: `PR #${pr.number} is a draft` };
  // What this pass's merge attempt answered is a fact like any other: one place says what each answer means.
  const how = f.merge?.how ?? null;
  if (how === "merged") return { state: "Done", action: "wait", event: "merged", why: `PR #${pr.number} merged; the facts are read again` };
  if (MERGE_REVIEWS.has(how)) return { state, action: "start review", stage: "review", why: `the merge pass sent PR #${pr.number} back to its review (${how})` };
  // A review thread still open past its answer rounds holds the merge with a Question on the PR (#1190), never a Block.
  if (how === "ask") return { state: "Question", action: "ask", reason: f.merge.reason ?? null, why: `the merge pass holds PR #${pr.number} with a Question: review threads are still open past its answer rounds` };
  if (how in mergeBlocks) return { state: "Blocked", action: "block", cause: mergeBlocks[how] ?? f.merge.report?.cause ?? "pendulum", reason: f.merge.reason ?? null, why: `the merge pass cannot merge PR #${pr.number} (${how})` };
  if (how in MERGE_WAITS) return { state, action: "wait", event: MERGE_WAITS[how], why: f.merge.reason || `PR #${pr.number}: ${how}` };
  // Behind or conflicting: GitHub updates a branch that is only behind; a conflict goes back to a worker for a rebase,
  // and Blocks only when rebasing cannot progress or at its bound (logic.mjs staleDecision). The merge pass's own
  // "behind" and "conflict" are the same two facts, read a moment later.
  const base = how === "behind" ? "behind" : how === "conflict" ? "dirty" : pr.mergeableState;
  const stale = staleDecision({ pr: { draft: pr.draft, mergeable_state: base }, rebases: f.rebase?.rebases ?? 0, stuck: f.rebase?.stuck ?? null, queue: !!f.queue, reviewing: pr.review, reviewRunning: !!f.rebase?.reviewRunning, limit: f.rebase?.limit });
  if (stale === "update") return { state, action: "update branch", why: `PR #${pr.number} is behind its base and no merge queue updates it` };
  if (stale === "rebase") return { state, action: "send back", stage: "work", why: `PR #${pr.number} conflicts with its base` };
  if (stale === "stuck" || stale === "limit") return { state: "Blocked", action: "block", cause: "work", rebase: stale, why: `PR #${pr.number} cannot be rebased further (${stale})` };
  if (pr.review) return { state, action: "start review", stage: "review", why: `PR #${pr.number}'s review is owed` };
  if (!f.autoMerge) return { state, action: "nothing", why: "auto_merge is off: a person merges it" };
  // GitHub counts a blocker whose state was not read: unknown, never none, so nothing merges on it (#1467).
  if (f.issue.blockersUnread) return unreadWait(state, f.issue.blockersUnread);
  // The merge's Closes or Refs is the ledger's: with none, nothing says what the merge leaves, so it is not merged.
  if (f.ledger?.unread) return { state, action: "wait", event: "read", why: f.ledger.why ?? "who wrote its plan ledger could not be read; nothing rests on that" };
  if (!f.ledger) return { state: "Blocked", action: "block", cause: "pendulum", reason: `PR #${pr.number} is reviewed, but ${NO_LEDGER}`, fix: NO_LEDGER_FIX, next: "replan", why: `PR #${pr.number} has no plan ledger to merge against` };
  return { state, action: "merge", closes: closesWith(f.ledger, f.exits, pr.number), why: `PR #${pr.number} is reviewed${last.stage === "review" ? "" : " or waits for its review's record"}` };
}

/**
 * The exit record that left Objective `f` in review when a person stopped it, when what it does next (`d`, reconcile's
 * decision) is to start work again after that stop; else null (#1706). Its review stage ran as the stop came (that
 * stage's `stopped` record follows it), or none did (the go is read after it). Such an Objective may go back to its
 * review (act.mjs reviewBackSteps). Not one with a Question its PR asked still open (questionReady): a worker takes it.
 */
export function stoppedInReview(f, d) {
  if (d.state !== "Queued" || d.action !== "start work" || d.lost || f.pr?.state !== "open") return null;
  const stopped = f.exits.at(-1)?.kind === "stopped";
  if (stopped ? f.exits.at(-1).stage !== "review" : !f.go) return null;
  const before = stopped ? f.exits.slice(0, -1) : f.exits;
  const was = before.at(-1);
  const delivered = was?.kind === "delivered" || ((was?.kind === "waiting" || was?.kind === "paused") && was.stage === "review");
  return delivered && was.pr === f.pr.number && !questionReady({ exits: before, pr: { state: "open", draft: false }, go: null }) ? was : null;
}

// -------------------------------------------------------------- projection

/**
 * Draw `state` on the issue and its card. Return the latest labels. Include `also` in the same add.
 * Drawings run in order. One that waited for another uses its answer or reads again.
 * A board left undefined is looked up here. A failed move goes to `note`.
 */
export function project(repo, issue, state, opts, shows = {}) {
  return inTurn(repo, issue, (waited) => draw(repo, issue, state, opts, waited ? { ...shows, labels: null, card: undefined } : shows));
}

/** The drawings under way in this process, by issue: each a promise that never rejects, resolved once the last one asked for is done. */
const DRAWING = new Map();
const drawingKey = (repo, issue) => `${repo.full}#${issue}`;
/** Resolves once every drawing of the issue asked for in this process is done, landed or not. */
export const drawn = (repo, issue) => DRAWING.get(drawingKey(repo, issue)) ?? Promise.resolve();

/** `make(waited)`'s answer, made once the drawings of the issue asked for before it are done; `waited`, whether there were any. */
export function inTurn(repo, issue, make) {
  const key = drawingKey(repo, issue);
  const before = DRAWING.get(key);
  const mine = before ? before.then(() => make(true)) : make(false);
  const over = mine.then(
    () => {},
    () => {},
  );
  DRAWING.set(key, over);
  void over.then(() => DRAWING.get(key) === over && DRAWING.delete(key));
  return mine;
}

/** Clear other states before adding this one. A single read costs less than removing every possible state blind. */
export function* stateSteps(number, shown, state, also = [], own) {
  const { label } = PROJECTION[state];
  const have = shown ?? (yield { read: "labels", number });
  const others = (labels) => labels.filter((l) => STATE_LABELS.includes(l) && l !== label);
  const { labels } = yield* displaySteps(number, have, [], others);
  // The add may reveal a state missing from the listing.
  return yield* displaySteps(number, labels, label ? [label, ...also] : also, (all) => others(all).concat(own?.(all) ?? []));
}

async function draw(repo, issue, state, opts, { labels = null, also, card = undefined, board = undefined, note = () => {} }) {
  const want = PROJECTION[state];
  if (!want) throw new Error(`unknown state ${state}`);
  const shown = await drive(stateSteps(issue, labelsNow(repo, issue, labels), state, also), displayIO(repo, opts));
  if (card === want.column) return shown.labels;
  try {
    if (board === undefined) board = await findProject(repo, opts).catch(() => null);
    const column = columnOn(state, board);
    if (card === column) return shown.labels;
    await moveCard(board, repo, issue, column, opts);
  } catch (e) {
    note(`card #${issue}: ${String(e?.message || e).slice(0, 120)}`);
  }
  return shown.labels;
}
