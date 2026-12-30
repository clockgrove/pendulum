// Merges wait while the default branch is red (#1242). A repository names the labels that mean its default branch is red
// (`red_labels`, PENDULUM_RED_LABELS); what counts as red is its CI's and its people's, and Pendulum only reads the labels.
// While an open issue carries one, the merge pass (session.mjs mergeSteps) enqueues or merges no Objective PR that does
// not reference that issue: the PR waits ("red-wait"), and a progress comment on its Objective names the issue. A PR
// that references it still merges, so a fix is never held by its own red. "References" is GitHub's own record, never the
// text: the PR closes the issue (its closingIssuesReferences), or the PR or its Objective's issue cites it (a
// cross-reference on the red issue's timeline from this repository, made by Pendulum or by a writer: citedBy), or the
// Objective is the red issue itself. The
// notes Pendulum writes on an Objective or a PR name another issue (this wait's red issue, a sibling Objective) as a
// code span (logic.mjs quietRef), so none of them reads as that citation. Nothing is recorded for the wait: every merge
// pass reads the open red issues again, so the pass after the issue closes (the dispatcher's tick its `issues: closed`
// event starts, or `serve`'s next one) enqueues the PR with no step of a person's.
// A PR already in the merge queue stays there. With no labels named, nothing here runs.
import { closingIssues, graphql, listIssuesByLabel } from "./github.mjs";
import { actorUser, isPendulumAppBot, isSelf, quietRef } from "./logic.mjs";
import { labelTrust } from "./stop.mjs";

/**
 * The open issues carrying one of `labels` (the red labels, as set): `[{number, labels}]`, `labels` the red ones it
 * carries, lowest number first. One list read per label; pull requests are left out (github.mjs openIssuesOf).
 */
export async function openRedIssues(repo, labels, opts) {
  const found = new Map();
  const lists = await Promise.all(labels.map((label) => listIssuesByLabel(repo, label, opts)));
  for (const [index, issues] of lists.entries()) {
    for (const i of issues) {
      const had = found.get(i.number) ?? { number: i.number, labels: [] };
      had.labels.push(labels[index]);
      found.set(i.number, had);
    }
  }
  return [...found.values()].sort((a, b) => a.number - b.number);
}

/**
 * The open red issues (openRedIssues) with what cites each: `cited`, the issues and PRs of this repository that
 * cross-reference it (its timeline's CrossReferencedEvent sources), Pendulum's or a writer's citations only (citedBy).
 * One timeline read per red issue, the same for every PR: a dispatcher tick reads them once for all its merge passes
 * (dispatch.mjs `redIssues`).
 */
export async function redIssuesCited(repo, labels, opts) {
  const red = await openRedIssues(repo, labels, opts);
  const trusted = labelTrust(repo, opts);
  for (const r of red) {
    const events = [];
    let after = null;
    for (;;) {
      const got = (
        await graphql(
          `query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) { issue(number: $n) { timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ... on CrossReferencedEvent { isCrossRepository actor { __typename login ... on User { databaseId } } source { ... on Issue { number } ... on PullRequest { number } } } } } } } }`,
          { owner: repo.owner, name: repo.name, n: r.number, after },
          opts,
        )
      )?.repository?.issue?.timelineItems;
      events.push(...(got?.nodes || []).filter(Boolean));
      if (!got?.pageInfo?.hasNextPage || !got.pageInfo.endCursor) break;
      after = got.pageInfo.endCursor;
    }
    r.cited = await citedBy(events, trusted);
  }
  return red;
}

/**
 * The issue and PR numbers of this repository whose cross-references (`events`, CrossReferencedEvent nodes) lift a red
 * hold: each made by Pendulum (its own login, or its App's bot) or by a writer (`trusted`, stop.mjs labelTrust: a person
 * who can push or a pinned maintainer). Anyone may mention an issue, so a stranger's citation, or one whose actor's
 * permission could not be read, holds the PR until the next pass reads it again.
 */
export async function citedBy(events, trusted) {
  const out = [];
  for (const e of events || []) {
    if (e?.isCrossRepository !== false || !Number.isInteger(e.source?.number)) continue;
    if (await vouchedActor(e.actor, trusted)) out.push(e.source.number);
  }
  return out;
}

/** Whether GraphQL `actor` is Pendulum (its own login, or its App's bot) or a writer (`trusted`, stop.mjs labelTrust). */
export async function vouchedActor(actor, trusted) {
  if (!actor?.login) return false;
  const user = actorUser(actor);
  return isSelf({ user }) || isPendulumAppBot({ user }) || (await trusted(user)) === true;
}

/** The issues of this repository PR `prNumber` closes (github.mjs closingIssues: its closingIssuesReferences, keywords and links made by hand alike). */
export const redCloses = (repo, prNumber, opts) => closingIssues(repo, Number(prNumber), opts);

/**
 * The red issues (`red`, redIssuesCited) that hold Objective `issue`'s PR `prNumber`: each one it does not reference.
 * It references one it is (the Objective is the red issue), closes (`closes`, redCloses), or that it or its Objective's
 * issue cites (the red issue's `cited`). Pure.
 */
export function redHolds({ red, issue, prNumber, closes = [] }) {
  const by = (n) => [Number(issue), Number(prNumber)].includes(Number(n));
  return red.filter((r) => !by(r.number) && !closes.includes(r.number) && !(r.cited || []).some(by));
}

/**
 * What the merge pass says of a wait on the red issues `holding` (redHolds), for PR `prNumber`: one line naming each and
 * its labels. It goes on the Objective's issue (a progress line, the review stage's card), so each red issue is named as
 * a code span (quietRef): a linked `#n` there is a cross-reference from the Objective, which is the citation that lifts
 * the hold, and the next pass would merge the PR while the red issue is open.
 */
export function redWaitReason(holding, prNumber) {
  const named = holding.map((r) => `${quietRef(r.number)} (${r.labels.map((l) => `\`${l}\``).join(", ")})`).join(", ");
  return `waiting for the default branch: ${named} ${holding.length === 1 ? "says" : "say"} it is red, so PR #${Number(prNumber)} is not enqueued until ${holding.length === 1 ? "it closes" : "they close"}; a PR that closes or cites ${holding.length === 1 ? "it" : "them"} still merges`;
}
