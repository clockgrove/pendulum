// The start of an Objective built ahead (#1729, ahead.mjs): which waiting Objective may start on its blocker's finished
// code, and whether that code is finished. The rule is facts only: the blocker's own record says its work stage
// delivered the PR, GitHub says the PR is open and ready and its checks are done with none failed, and the plan ledger
// says the PR is the whole Objective. One blocker only: an Objective with two open ones has no one head to start on.
import { checkRuns, requiredChecks, rest, statusChecks } from "./github.mjs";
import { evaluateChecks, openBlockersOf, protectedTouched } from "./logic.mjs";
import { closesWith } from "./reconcile.mjs";

/**
 * The one open blocker Objective `issue` (as listed, its relations read) may be built ahead on, `{number}`, or null:
 * every other blocker closed, that one an issue of this repository (`here`, owner/name), and nothing of the Objective
 * built yet (`facts`: no exit record, no PR), or built on that same blocker already (its record says `built`: a stage
 * of it that stopped goes on from its branch).
 */
export function builtOnCandidate(issue, facts, here) {
  if (!facts || issue.relationsUnread || !Array.isArray(issue.blockedBy)) return null;
  const open = openBlockersOf(issue, here);
  const on = issue.blockedBy.filter((b) => b.state === "open");
  if (open.count !== 1 || open.unseen || on.length !== 1 || (on[0].repo && on[0].repo !== here)) return null;
  if (facts.ahead?.unread) return null;
  if (facts.ahead?.phase === "built") return facts.ahead.on === on[0].number ? { number: on[0].number, record: facts.ahead } : null;
  return facts.exits.length || facts.pr ? null : { number: on[0].number, record: null };
}

/**
 * Why blocker `r` (its facts and decision, as this tick reconciled it; null when this tick read nothing of it) has no
 * finished code to build on, in words for the log, or null: its PR is open and ready, its newest record a delivery of
 * that PR, the PR its whole plan, and it waits on no blocker of its own (so it is not itself built ahead).
 */
export function blockerUnfinished(r) {
  if (!r) return "not read this tick";
  const { facts: f, decision: d } = r;
  const pr = f.pr;
  if (d.state !== "In review" || d.stops) return `it is ${d.state}`;
  if (pr?.state !== "open" || pr.draft || !pr.head) return "its PR is not open and ready";
  if (pr.base === "conflicting") return "its PR conflicts with the default branch";
  const last = f.exits.at(-1);
  if (last?.kind !== "delivered" || last.pr !== pr.number) return "its newest record is no delivery of its PR";
  if (f.issue.blocked?.length || f.issue.blockersUnread) return "it waits on a blocker of its own";
  if (!closesWith(f.ledger, f.exits, pr.number)) return "its PR is one part of its plan";
  return null;
}

/**
 * Whether commit `sha`'s checks are done with none failed, as a merge counts them: the `ci_checks` setting's names
 * (`ciChecks`), else the default branch's required checks, else every check on the commit. A commit with no check at
 * all has passed none.
 */
export async function headPassed(repo, sha, ciChecks, opts) {
  const names = ciChecks.length ? ciChecks : await requiredChecks(repo, opts);
  const runs = [...(await checkRuns(repo, sha, opts)), ...statusChecks(await rest(`repos/${repo.full}/commits/${sha}/status`, opts))];
  const on = names.length ? names : [...new Set(runs.map((x) => x.name))];
  const e = evaluateChecks(on, runs);
  return on.length > 0 && e.done && e.green;
}

/**
 * The record to start Objective `issue` ahead with (`{phase: "built", on, pr, head}`), or `{why}`: blocker `on`'s PR
 * (`r`, blockerUnfinished) read on GitHub once more. Its changed files touch no protected path (`protectedList`: a
 * branch holding such a change is one Pendulum's own token may not push), and its head's checks have passed.
 */
export async function aheadStart(repo, { on, r, ciChecks, protectedList }, opts) {
  const unfinished = blockerUnfinished(r);
  if (unfinished) return { why: `#${on}: ${unfinished}` };
  const pr = r.facts.pr;
  const files = ((await rest(`repos/${repo.full}/pulls/${pr.number}/files?per_page=100`, { ...opts, paginate: true })) || []).map((x) => x?.filename);
  const guarded = protectedTouched(files, protectedList);
  if (guarded.length) return { why: `#${on}'s PR #${pr.number} changes protected paths (${guarded.slice(0, 3).join(", ")})` };
  if (!(await headPassed(repo, pr.head, ciChecks, opts))) return { why: `#${on}'s PR #${pr.number} has checks that are not done, or failed, on ${pr.head.slice(0, 7)}` };
  // The files read are the PR's as it stands now: they say nothing of `pr.head` once the PR has moved on from it.
  const now = await rest(`repos/${repo.full}/pulls/${pr.number}`, opts);
  if (now?.head?.sha !== pr.head || now.state !== "open" || now.draft) return { why: `#${on}'s PR #${pr.number} changed while it was read` };
  return { record: { phase: "built", on, pr: pr.number, head: pr.head } };
}
