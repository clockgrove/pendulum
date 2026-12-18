// The merge pass's reads and writes as steps (session.mjs mergeSteps), driven with GitHub's answers given as plain values
// (fixtures/steps.mjs): nothing answers an HTTP request. The answers here are those of a merge pass that merges.
import { marker } from "../../scripts/lib/logic.mjs";
import { mergeSteps } from "../../scripts/lib/session.mjs";
import { inOrder, stepsOf } from "./steps.mjs";

/** Pendulum's login on these PRs. */
export const SELF = "pendulum-app[bot]";
/** The reviewed head of PR #12 (Objective 2), recorded mergeable. */
export const HEAD = "a".repeat(40);

/** A step's name: what it reads, writes or runs, or "wait". */
export const stepName = (s) => s.read ?? s.write ?? s.run ?? ("wait" in s ? "wait" : null);

/** PR #12 of Objective 2, open, on `main`, at HEAD, as GitHub's REST gives it, with `more`. */
export const prOf = (more = {}) => ({ number: 12, state: "open", draft: false, merged: false, node_id: "PR_12", title: "Objective 2", labels: [], head: { sha: HEAD, ref: "pendulum/2" }, base: { ref: "main" }, mergeable_state: "clean", updated_at: "2026-01-01T00:00:00Z", ...more });

/** A green check reading on the recorded head (github.mjs checksOn). */
export const GREEN = { failed: [], green: true, pending: [], missing: [] };

/**
 * GitHub's answers, by step name (fixtures/steps.mjs inOrder: a list is answered in turn, its last entry kept, so an
 * answer that is itself a list goes in one), for a merge pass on PR #12 that merges: open, reviewed by Pendulum at
 * HEAD, its checks green, no unread comment, no edit since the plan, no queue drop, no open thread and no sibling ahead in the merge order. `more` replaces
 * any of them.
 */
export const mergeAnswers = (more = {}) => ({
  pr: prOf(),
  issue: { number: 2, state: "open", labels: [{ name: "pendulum:objective" }] },
  timeline: [[]],
  "pr-timeline": [[]],
  "draft-hold": null,
  recorded: HEAD,
  "in-queue": false,
  reviews: [[{ id: 1, user: { login: SELF }, body: `${marker(2, "review")}\nPendulum reviewer`, submitted_at: "2026-01-01T00:00:00Z" }]],
  checks: GREEN,
  self: SELF,
  unread: [[]],
  edit: "same",
  removals: [[]],
  threads: [[]],
  // The merge order (overlap.mjs orderSteps): no other open PR of Pendulum's, and the default branch requires no
  // up-to-date branches (read with no merge queue only).
  "open-prs": [[]],
  strict: false,
  // The issue's comments: none of the merge pass's own to find; the merge order's note: none yet, and one written is taken.
  comments: [[]],
  "order-comments": [[]],
  overlap: null,
  // A split part: PR #12 claims i1 and the plan leaves i2, so its squash commit says Refs (reconcile.mjs closesWith).
  ledger: [{ ledger: { items: [{ id: "i1", text: "a", acceptance: ["1"] }, { id: "i2", text: "b", acceptance: ["2"] }], revisions: [] }, exits: [{ kind: "delivered", pr: 12, delivers: ["i1"] }] }],
  merge: (s) => (s.queue ? "queued" : "merged"),
  ...more,
});

/**
 * The merge pass (mergeSteps) on PR #12 of Objective 2, with a merge queue, the `ci` check and `ctx` over that, driven
 * with mergeAnswers(`more`): `{value, error, asked, names}`, `names` the steps asked, in order.
 */
export async function mergeOf(ctx = {}, more = {}) {
  const r = await stepsOf(mergeSteps({ issue: 2, prNumber: 12, queue: true, checkNames: ["ci"], ...ctx }), inOrder(mergeAnswers(more), stepName));
  return { ...r, names: r.asked.map(stepName) };
}
