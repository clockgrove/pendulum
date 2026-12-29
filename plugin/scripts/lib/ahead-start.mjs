// The start of an Objective built ahead (#1729, ahead.mjs): which waiting Objective may start on its blocker's finished
// code, and whether that code is finished. The rule is facts only: the blocker's own record says its work stage
// delivered the PR, GitHub says the PR is open and ready and its checks are done with none failed, and the plan ledger
// says the PR is the whole Objective. One blocker only: an Objective with two open ones has no one head to start on.
import { checkRuns, commitStatuses, requiredChecks, rest, statusChecks } from "./github.mjs";
import { blockerHere, evaluateChecks, openBlockersOf, protectedTouched } from "./logic.mjs";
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
  if (open.count !== 1 || open.unseen || on.length !== 1 || !blockerHere(on[0], here)) return null;
  if (facts.ahead?.unread) return null;
  const begun = facts.exits.length > 0 || !!facts.pr;
  // A record with nothing built on it names a head that may be gone (its blocker restarted): it starts as a new one.
  if (facts.ahead?.phase === "built" && begun) return facts.ahead.on === on[0].number ? { number: on[0].number, record: facts.ahead } : null;
  // `dropped`: the head its newest record says nothing could be built on (blockerUnfinished: never offered again).
  return begun ? null : { number: on[0].number, record: null, dropped: facts.ahead?.phase === "dropped" && facts.ahead.on === on[0].number ? facts.ahead.head : null };
}

/**
 * Why blocker `r` (its facts and decision, as this tick reconciled it; null when this tick read nothing of it) has no
 * finished code to build on, in words for the log, or null: its PR is open and ready, its newest record a delivery of
 * that PR, the PR its whole plan, and it waits on no blocker of its own (so it is not itself built ahead). `dropped`:
 * the head a stage of the waiting Objective found it could not be built on (builtOnCandidate): while the PR's head is
 * that one, nothing starts on it again, so a head no stage can use costs one start, not one each tick.
 */
export function blockerUnfinished(r, { dropped = null } = {}) {
  if (!r) return "not read this tick";
  const { facts: f, decision: d } = r;
  const pr = f.pr;
  if (d.state !== "In review" || d.stops) return `it is ${d.state}`;
  if (pr?.state !== "open" || pr.draft || !pr.head) return "its PR is not open and ready";
  if (dropped && pr.head === dropped) return `nothing could be built on its PR's head ${String(dropped).slice(0, 7)}`;
  if (pr.base === "conflicting") return "its PR conflicts with the default branch";
  const last = f.exits.at(-1);
  if (last?.kind !== "delivered" || last.pr !== pr.number) return "its newest record is no delivery of its PR";
  if (f.issue.blocked?.length || f.issue.blockersUnread) return "it waits on a blocker of its own";
  if (!closesWith(f.ledger, f.exits, pr.number)) return "its PR is one part of its plan";
  return null;
}

/**
 * The record to start an Objective ahead with on blocker `on`'s PR (`{phase: "built", on, pr, head}`), or `{why}`,
 * from what GitHub answered (pure). `pr`: that PR as this tick reconciled it ({number, head}). `files`: the files it
 * changes: none on a protected path (`protectedList`: a branch holding such a change is one Pendulum's own token may
 * not push). `names`: the checks a merge of it waits for (the `ci_checks` setting's, else the default branch's
 * required checks); `runs`: its head's check runs and statuses: every named one done, none failed. A repository that
 * names no check starts nothing ahead: nothing says the head's code works, and Pendulum merges no PR there either.
 * A named check that is not among `runs` (none yet, or one the token may not read: github.mjs checkRuns,
 * commitStatuses) is not done: it refuses the start, and never counts as green.
 * `now`: the PR read once more after the files, which say nothing of `pr.head` once the PR has moved on from it.
 */
export function aheadVerdict({ on, pr, files, protectedList, names, runs, now }) {
  const guarded = protectedTouched(files, protectedList);
  if (guarded.length) return { why: `#${on}'s PR #${pr.number} changes protected paths (${guarded.slice(0, 3).join(", ")})` };
  if (!names.length) return { why: `no check is named for #${on}'s PR #${pr.number} (ci_checks, or the default branch's required checks)` };
  const e = evaluateChecks(names, runs);
  if (!e.done || !e.green) return { why: `#${on}'s PR #${pr.number} has checks that are not done, or failed, on ${pr.head.slice(0, 7)}` };
  if (now?.head?.sha !== pr.head || now.state !== "open" || now.draft) return { why: `#${on}'s PR #${pr.number} changed while it was read` };
  return { record: { phase: "built", on, pr: pr.number, head: pr.head } };
}

/** aheadVerdict for blocker `on` (`r`: its facts and decision, blockerUnfinished), its PR read on GitHub once more. */
export async function aheadStart(repo, { on, r, ciChecks, protectedList, dropped = null }, opts) {
  const unfinished = blockerUnfinished(r, { dropped });
  if (unfinished) return { why: `#${on}: ${unfinished}` };
  const pr = r.facts.pr;
  const files = ((await rest(`repos/${repo.full}/pulls/${pr.number}/files?per_page=100`, { ...opts, paginate: true })) || []).map((x) => x?.filename);
  const names = ciChecks.length ? ciChecks : await requiredChecks(repo, opts);
  const runs = [...(await checkRuns(repo, pr.head, opts)), ...statusChecks({ statuses: await commitStatuses(repo, pr.head, opts) })];
  return aheadVerdict({ on, pr, files, protectedList, names, runs, now: await rest(`repos/${repo.full}/pulls/${pr.number}`, opts) });
}
