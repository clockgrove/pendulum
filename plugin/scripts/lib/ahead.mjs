// An Objective built ahead (#1729): one whose only open Blocked-by issue has finished code and passing checks starts on
// that code, its blocker's PR head, before the blocker has merged. Its own PR is a draft against the default branch
// until every blocker has closed; then its own commits are put onto the default branch (outbox.mjs box.update with the
// commit it was built on) and its review starts. What it was built on is one comment of Pendulum's on its issue, which
// the dispatcher writes before the stage starts and the stage that puts its commits onto the default branch ends: the
// stage reads its base from it, reconcile reads the hold it lifts, and people read what the Objective waits for.
import { prComment, rest } from "./github.mjs";
import { lastRecord, marker, recordLine } from "./logic.mjs";

/** The status label of an Objective built ahead whose draft PR waits for its blocker to close (reconcile.mjs PR_STATUS). */
export const BUILT_AHEAD_LABEL = "pendulum:built-ahead";
/** The event of the wait a stage built ahead ends in (its `waiting` exit record), and of reconcile's wait on it. */
export const BLOCKER_EVENT = "blocker";

/**
 * Where the record stands: `built` (the branch starts at the blocker's head, which the default branch does not hold),
 * `landed` (its own commits are on the default branch: `how` says by Pendulum's rebase, its merge, or a conflict pass)
 * or `dropped` (nothing was built on that head: the branch does not hold it).
 */
export const AHEAD_PHASES = Object.freeze(["built", "landed", "dropped"]);
/** How an Objective's own commits came onto the default branch (box.update's `how`, or a conflict pass's merge). */
export const LANDED_HOW = Object.freeze(["rebase", "merge", "conflict"]);

export const aheadMarker = (issue) => marker(issue, "ahead");

const number = (v) => Number.isSafeInteger(v) && v > 0;

/** The blocker a record names, as logic.mjs blockerName names one of the Objective's own repository. */
export const builtOnName = (rec) => `#${rec.on}`;

const TAILS = {
  built: "This Objective's own pull request stays a draft until every Blocked-by issue has closed; then its commits go onto the default branch and its review starts.",
  landed: "Its own commits are on the default branch now, and its pull request is reviewed as any other.",
  dropped: "Nothing of this Objective was built on it; it waits for its Blocked-by issues as any other.",
};

/** The comment's body: its marker, what it was built on in words, and the record `{phase, on, pr, head, how}`. */
export function aheadBody(issue, { phase, on, pr, head, how = null }) {
  const landed = phase === "landed" && how ? ` (${how === "rebase" ? "Pendulum's rebase" : how === "merge" ? "Pendulum's merge" : "a conflict pass"})` : "";
  return `${aheadMarker(issue)}\nPendulum: built on #${on}'s pull request #${pr} at ${String(head).slice(0, 7)}, before it merged${landed}. ${TAILS[phase]}\n${recordLine("ahead", { phase, on, pr, head, ...(how ? { how } : {}) })}`;
}

/**
 * What a work stage runs on, from the newest record and the issue's blockers as read (pure): `stack`, the head that
 * stands in for the default branch while the record says `built` and the blocker it names is open, else null. `held`
 * when the record says `built` and the blockers could not be read: unknown, never closed, so the stage does nothing.
 */
export function stackOf(record, { blockers = [], unread = false } = {}) {
  const built = record?.phase === "built";
  if (built && unread) return { stack: null, held: true };
  return { stack: built && blockers.includes(builtOnName(record)) ? record.head : null, held: false };
}

/**
 * Whether a work stage's end is the wait for its blockers in place of a ready PR (pure): its PR's branch still
 * carries a head it was built ahead on (`carried`, outbox.mjs box.carried, read from the commits as pushed), and the
 * stage would mark the PR ready: a delivery, or a wait on the default branch's red (base-wait.mjs).
 */
export const endsBuiltAhead = ({ exit, pr, carried }) => !!pr && !!carried && (exit === "delivered" || exit === "waiting");

/** The marker of Pendulum's built-on line in the Objective's own PR body (handoff.mjs builtOnPr). */
export const builtOnLineMarker = (issue) => marker(issue, "built-on-line");

/**
 * That line, for a record still `built`: what the pull request is built on and what it waits for. The PR carries it
 * only while that holds: it comes off once the branch's own commits are on the default branch.
 */
export const builtOnBodyLine = (issue, { on, pr, head }) =>
  `${builtOnLineMarker(issue)}\nPendulum built this on #${on}'s pull request #${pr} at ${String(head).slice(0, 7)}, which has not merged, so the changes shown include that pull request's. It stays a draft until #${on} closes; Pendulum then moves its own commits onto the default branch and its review starts.`;

/** The record a comment's body holds (`{phase, on, pr, head, how}`), null for none or one that lacks a field. */
export function aheadIn(body) {
  const r = lastRecord(body, "ahead");
  if (!r || !AHEAD_PHASES.includes(r.phase) || !number(r.on) || !number(r.pr) || typeof r.head !== "string" || !r.head) return null;
  return { phase: r.phase, on: r.on, pr: r.pr, head: r.head, how: LANDED_HOW.includes(r.how) ? r.how : null };
}

/**
 * Write the record on Objective `issue`: a new comment (the dispatcher's, as it picks the stage), or with `commentId`
 * that comment edited (the stage's, as the record's phase changes).
 */
export const writeAhead = (repo, issue, record, opts, { commentId = null } = {}) =>
  commentId ? rest(`repos/${repo.full}/issues/comments/${commentId}`, { ...opts, method: "PATCH", body: { body: aheadBody(issue, record) } }) : prComment(repo, issue, aheadBody(issue, record), opts);
