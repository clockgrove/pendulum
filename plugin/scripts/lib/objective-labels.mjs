// The labels one Objective shows, by the dispatcher's rule: its state label and card (reconcile.mjs project), its status
// label on the issue and its open PR (active.mjs showStatus), and `pendulum:active`. The dispatcher's tick writes them
// for every Objective from its listings; `pendulum stop` and the end of a `pendulum run` or `review` write them for
// their one (settleLabels), so they are right with no loop running. Both decide here, so with a loop running they write
// the same labels, and neither writes over a stage that runs.
import { ACTIVE_LABEL, draftStatus, restingLease, showStatus, tidyActive } from "./active.mjs";
import { recordDone } from "./finish-card.mjs";
import { labelRequest, labelScope } from "./github.mjs";
import { log } from "./inputs.mjs";
import { waitingLabels } from "./issue-meta.mjs";
import { PROJECTION, STATE_LABELS, prStatus, project, reconcile, shownState, stageRuns } from "./reconcile.mjs";
import { drive } from "./steps.mjs";
import { applyStop } from "./stop.mjs";
import { endWaitingNote } from "./waiting-note.mjs";

/** The state labels a stop takes off with its PR put back to a draft (stop.mjs applyStop). A Blocked one or a Question keeps its own. */
export const STOPPED_LABELS = Object.freeze([PROJECTION["In review"].label, PROJECTION.Running.label]);

/** What active.mjs tickSteps shows of an open Objective from its `facts`, reconcile's `decision` and what a pass did on it (`done`: prStatus); with no facts, its status stays as it is. */
export const standingShows = (issue, labels, facts, decision, done) => ({ issue, labels, children: facts?.issue.children, pr: facts?.pr?.state === "open" ? facts.pr : null, want: facts ? prStatus(facts, decision, done) : null, ran: stageRuns(facts?.lease), off: waitingLabels(labels) });
/** The same of a draft, `pr` its open PR (prFact) or null; `labels` null when only the PR is written. */
export const draftShows = (issue, labels, pr) => ({ issue, labels, pr, want: draftStatus(pr) });
/** The same of a closed issue, or one whose Objective label is off: no status. */
export const goneShows = (issue, labels) => ({ issue, labels, want: "" });

/** A stopped Waiting Objective (`issue`: number and labels), which has no stage or PR to stop: its label off, its card to Queued, its after-labels off and its comment ended. Returns whether an after-label came off. */
export async function stopWaiting(repo, issue, opts, { board = undefined } = {}) {
  await project(repo, issue.number, "Queued", opts, { labels: issue.labels, board, note: log });
  return endWaitingNote(repo, issue, null, opts);
}

/**
 * What a pass that merges would leave of an Objective whose `facts` say merge, in prStatus' `done`, from the merge
 * pass's answer to a caller that merges nothing (`{how, report}`: "lease" at its first write, so ready but for its turn).
 * A Block or Question it would come to is the dispatcher's to write: until then the PR waits as on its checks.
 */
function mergeLeaves(facts, { how, report }) {
  if (how === "lease") return { action: "wait", how: "queue-wait" };
  const d = reconcile({ ...facts, merge: { how, report } });
  if (d.state !== "In review") return { action: "wait", how: "pending" };
  return d.action === "update branch" ? { updated: true } : { action: d.action, how };
}

/**
 * The writes that leave Objective `issue` (number, labels and Blocked-by relations as read) showing what its `facts`
 * (reconcile.mjs readFacts) say, as steps (steps.mjs, answered by settleLabels): `{write: "stop"}` (applyStop,
 * answered with its failures); `{write: "unwait"}` (stopWaiting); `{write: "done-record", labels}`, a closed one's removals said to be
 * Pendulum's before they are made (finish-card.mjs recordDone); `{write: "state", state}`; `{write: "active"}`, the
 * label a dead stage left; and `{write: "status", shows}`. Where they say merge, `{read: "merge", pr}` first: the merge
 * pass's answer with nothing merged (mergeLeaves), null for none. None while a loop or stage holds it or who does is unread,
 * since its holder shows its own as it ends, nor while a restart is pending, which is the dispatcher's.
 */
export function* labelSteps(issue, facts) {
  const { issue: is, lease } = facts;
  let { labels } = facts;
  if (is.restart || lease?.unread || (lease?.live && !lease.paused)) return;
  const n = issue.number;
  const open = facts.pr?.state === "open" ? facts.pr : null;
  let shows;
  if (!is.open) {
    const on = labels.filter((l) => STATE_LABELS.includes(l));
    if (on.length) yield { write: "done-record", labels: on };
    labels = (yield { write: "state", state: "Done" }) ?? labels;
    shows = [goneShows(n, labels)];
  } else if (is.draft || !is.objective) {
    let pr = open;
    // The PR is the draft the stop made it, said by its answer: GitHub's next read may not show it yet.
    if (labels.some((l) => STOPPED_LABELS.includes(l))) {
      const failed = yield { write: "stop" };
      if (open && !failed.length) pr = { ...open, draft: true };
    } else if (labels.includes(PROJECTION.Waiting.label)) yield { write: "unwait" };
    shows = is.draft ? [draftShows(n, labels, pr)] : [goneShows(n, labels), draftShows(n, null, pr)];
  } else {
    const decision = reconcile(facts);
    const merge = decision.action === "merge" ? yield { read: "merge", pr: open.number } : null;
    // A branch behind its base is updated by the next pass, and its checks run again.
    const done = merge ? mergeLeaves(facts, merge) : decision.action === "update branch" ? { updated: true } : null;
    labels = (yield { write: "state", state: shownState(decision, issue, labels) }) ?? labels;
    shows = [standingShows(n, labels, facts, decision, done)];
  }
  if (labels.includes(ACTIVE_LABEL)) yield { write: "active" };
  for (const s of shows) yield { write: "status", shows: s };
}

/**
 * labelSteps on GitHub. `over(holder)`: whether the caller knows that lease holder runs nothing (its own, its stage
 * ended, or a dead loop's of this machine): its lease holds the Objective no more than a paused stage's (active.mjs
 * restingLease). `merge(pr)`: the merge pass's answer. Never throws: a failed write is logged, and the next dispatcher
 * round makes it.
 */
export async function settleLabels(repo, issue, read, opts, { over = null, merge = () => null } = {}) {
  const n = issue.number;
  repo = labelScope(repo);
  labelRequest(repo).read(issue);
  const facts = { ...read, lease: restingLease(read.lease, over) };
  try {
    await drive(labelSteps(issue, facts), async (s) => {
      if (s.read === "merge") return await merge(s.pr);
      if (s.write === "stop") return applyStop(repo, n, {}, opts);
      if (s.write === "unwait") return stopWaiting(repo, issue, opts);
      if (s.write === "done-record") return recordDone(repo, n, { closed: issue.closed_at ?? null, labels: s.labels }, opts);
      if (s.write === "state") return project(repo, n, s.state, opts, { labels: facts.labels, note: log });
      if (s.write === "active") return tidyActive(repo, n, facts.lease, opts, over);
      if (s.write === "status") return showStatus(repo, s.shows, opts, over);
      throw new Error(`no such step: ${JSON.stringify(s)}`);
    });
  } catch (e) {
    log(`#${n}: its labels: ${String(e?.message || e).slice(0, 120)}`);
  }
}
