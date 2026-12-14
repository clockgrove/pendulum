// Merges wait while the default branch is red (#1242). A repository names the labels that mean its default branch is red
// (`red_labels`, PENDULUM_RED_LABELS); what counts as red is its CI's and its people's, and Pendulum only reads the labels.
// While an open issue carries one, the merge pass (session.mjs mergeSteps) enqueues or merges no Objective PR that does
// not reference that issue: the PR waits ("red-wait"), and a progress comment on its Objective names the issue. A PR
// that references it still merges, so a fix is never held by its own red. "References" is GitHub's own record, never the
// text: the PR closes the issue (its closingIssuesReferences), or the PR or its Objective's issue cites it (a
// cross-reference on the red issue's timeline from this repository), or the Objective is the red issue itself. Nothing
// is recorded for the wait: every merge pass reads the open red issues again, so the pass after the issue closes (the
// dispatcher's tick its `issues: closed` event starts, or `serve`'s next one) enqueues the PR with no step of a person's.
// A PR already in the merge queue stays there. With no labels named, nothing here runs.
import { graphql, listIssuesByLabel } from "./github.mjs";

/**
 * The open issues carrying one of `labels` (the red labels, as set): `[{number, labels}]`, `labels` the red ones it
 * carries, lowest number first. One list read per label; pull requests are left out (github.mjs openIssuesOf).
 */
export async function openRedIssues(repo, labels, opts) {
  const found = new Map();
  for (const label of labels) {
    for (const i of await listIssuesByLabel(repo, label, opts)) {
      const had = found.get(i.number) ?? { number: i.number, labels: [] };
      had.labels.push(label);
      found.set(i.number, had);
    }
  }
  return [...found.values()].sort((a, b) => a.number - b.number);
}

/** Every node of a paged GraphQL connection: `at(data)` the connection in one page's answer, read until it has no next page. */
async function pagedNodes(query, variables, at, opts) {
  const out = [];
  let after = null;
  for (;;) {
    const got = at(await graphql(query, { ...variables, after }, opts));
    out.push(...(got?.nodes || []).filter(Boolean));
    if (!got?.pageInfo?.hasNextPage || !got.pageInfo.endCursor) return out;
    after = got.pageInfo.endCursor;
  }
}

/**
 * What GitHub records of PR `prNumber`'s references to the red issues `numbers`: `closes`, the issues of this repository
 * the PR closes (its closingIssuesReferences, keywords and links made by hand alike), and `cited`, per red issue, the
 * issues and PRs of this repository that cross-reference it (its timeline's CrossReferencedEvent sources).
 */
export async function redReferences(repo, { prNumber, numbers }, opts) {
  const vars = { owner: repo.owner, name: repo.name };
  const own = String(repo.full).toLowerCase();
  const closing = await pagedNodes(
    `query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { closingIssuesReferences(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { number repository { nameWithOwner } } } } } }`,
    { ...vars, n: Number(prNumber) },
    (d) => d?.repository?.pullRequest?.closingIssuesReferences,
    opts,
  );
  const cited = {};
  for (const n of numbers) {
    const events = await pagedNodes(
      `query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) { issue(number: $n) { timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ... on CrossReferencedEvent { isCrossRepository source { ... on Issue { number } ... on PullRequest { number } } } } } } } }`,
      { ...vars, n: Number(n) },
      (d) => d?.repository?.issue?.timelineItems,
      opts,
    );
    cited[n] = events.filter((e) => e.isCrossRepository === false && Number.isInteger(e.source?.number)).map((e) => e.source.number);
  }
  return { closes: closing.filter((c) => String(c.repository?.nameWithOwner).toLowerCase() === own).map((c) => c.number), cited };
}

/**
 * The red issues (`red`, openRedIssues) that hold Objective `issue`'s PR `prNumber`: each one it does not reference. It
 * references one it is (the Objective is the red issue), closes (`refs.closes`), or that it or its Objective's issue
 * cites (`refs.cited[number]`, redReferences). Pure.
 */
export function redHolds({ red, issue, prNumber, refs }) {
  const by = (n) => [Number(issue), Number(prNumber)].includes(Number(n));
  return red.filter((r) => !by(r.number) && !(refs?.closes || []).includes(r.number) && !(refs?.cited?.[r.number] || []).some(by));
}

/** What the merge pass says of a wait on the red issues `holding` (redHolds), for PR `prNumber`: one line naming each and its labels. */
export function redWaitReason(holding, prNumber) {
  const named = holding.map((r) => `#${r.number} (${r.labels.map((l) => `\`${l}\``).join(", ")})`).join(", ");
  return `waiting for the default branch: ${named} ${holding.length === 1 ? "says" : "say"} it is red, so PR #${Number(prNumber)} is not enqueued until ${holding.length === 1 ? "it closes" : "they close"}; a PR that closes or cites ${holding.length === 1 ? "it" : "them"} still merges`;
}
