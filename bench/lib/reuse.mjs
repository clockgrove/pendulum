// `score.mjs --reuse FILE`: keep a row of an earlier run when nothing it was scored from can have changed since, so a
// scorer on a small API quota (the scorecard workflow's GITHUB_TOKEN: 1,000 REST requests an hour, where one Objective
// takes about 20 to 35 reads and the adopters have hundreds) reads only what moved. Each row records `readAt`, when its
// reading began, and `rules`, the scorer's rules it was read under (`--reuse-rules`, the workflow's hash of the scorer's
// code); a row of other rules is read again, and kept marked stale while the quota leaves it unread.
//
// A row is kept when it was read under the same rules, its Objective ended with a merge or a close (its window of input is shut: lib/collect.mjs
// humanWorkflowRuns reads runs up to the merge or the close), every input source was read (walkAway.unseen empty), and
// neither its issue nor any `pendulum/<issue>` PR has been updated since `readAt`: a comment, label, edit, review,
// push, merge, close or reopen updates them. A cross-reference does not, so a P1 escape filed later (lib/objective.mjs
// p1Escapes) is caught apart: a kept merged row's PR timeline is read again when a P1 issue of the scored repositories
// opened after the merge has changed since the row's escapes were read, or when the row already carries a found escape
// (its P1 label may have been removed). A P1 issue in a repository not scored is not seen.
import { p1Escapes } from "./objective.mjs";

const PER_PAGE = "per_page=100";
const ms = (at) => (at ? Date.parse(at) : NaN);

/** Whether `prev` (a row of an earlier run) stands as read: see the header. `pullsUpdatedAt`: its branch PRs' updated_at. */
export function reusable(prev, { issueUpdatedAt, pullsUpdatedAt = [], rules = null }) {
  const read = ms(prev?.readAt);
  if (!Number.isFinite(read)) return false;
  if ((prev.rules ?? null) !== rules) return false; // read under other scoring rules
  if (!prev.mergedAt && !prev.closedAt) return false; // in flight, or Blocked while open: input may still come
  if (!Array.isArray(prev.walkAway?.unseen) || prev.walkAway.unseen.length) return false;
  if (!(ms(issueUpdatedAt) < read)) return false;
  return pullsUpdatedAt.every((at) => ms(at) < read);
}

/** Whether a kept row's P1 escapes must be read again, given the P1 issues `p1` ({created_at, updated_at}) seen. */
export function escapesStale(prev, p1) {
  if (!prev.mergedAt || !prev.pr) return false;
  if ((prev.quality?.escapes || []).some((e) => e && typeof e === "object" && e.source)) return true;
  const read = ms(prev.escapesReadAt ?? prev.readAt);
  return p1.some((i) => !(ms(i.updated_at) < read) && ms(i.created_at) > ms(prev.mergedAt));
}

/** The oldest `readAt` of `rows`, or null. */
export const oldestRead = (rows) => rows.map((r) => r.readAt).filter((at) => Number.isFinite(ms(at))).sort((a, b) => ms(a) - ms(b))[0] ?? null;

/** Each `pendulum/<issue>` PR's updated_at at or after `since`, by issue: the PR list newest-updated first, read until older. */
export async function branchPullsUpdated(api, repoFull, since) {
  const out = new Map();
  if (!since) return out;
  for (let page = 1; ; page += 1) {
    const pulls = await api(`repos/${repoFull}/pulls?state=all&sort=updated&direction=desc&${PER_PAGE}&page=${page}`);
    for (const pr of pulls || []) {
      const n = /^pendulum\/(\d+)$/.exec(pr.head?.ref ?? "")?.[1];
      if (n && !(ms(pr.updated_at) < ms(since))) out.set(Number(n), [...(out.get(Number(n)) ?? []), pr.updated_at]);
    }
    if (!pulls?.length || pulls.length < 100 || ms(pulls.at(-1).updated_at) < ms(since)) return out;
  }
}

/** The P1 issues (not PRs) of `repos` updated at or after `since`. */
export async function p1Issues(api, repos, since) {
  if (!since) return [];
  const out = [];
  for (const repo of repos) {
    const issues = await api(`repos/${repo}/issues?labels=P1&state=all&since=${encodeURIComponent(since)}&${PER_PAGE}`, { paginate: true });
    out.push(...issues.filter((i) => !i.pull_request).map((i) => ({ repository: repo, number: i.number, created_at: i.created_at, updated_at: i.updated_at })));
  }
  return out;
}

/** A kept merged row with its P1 escapes read again from its merged PR's timeline. */
export async function withFreshEscapes(api, row, at) {
  const timeline = await api(`repos/${row.repository}/issues/${row.pr}/timeline?${PER_PAGE}`, { paginate: true });
  const escapes = p1Escapes({ repository: row.repository, issue: { number: row.issue }, pullDetails: { [row.pr]: { timeline } } }, { number: row.pr, merged_at: row.mergedAt });
  return { ...row, quality: { ...row.quality, escapes }, escapesReadAt: at };
}
