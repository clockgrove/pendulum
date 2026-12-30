/** The status label of an Objective built ahead whose draft PR waits for its blocker to close. */
export const BUILT_AHEAD_LABEL = "pendulum:built-ahead";
const WORKING = "0E8A16";
const WAITS = "FBCA04";
const PERSON = "D93F0B";
/**
 * The status labels of a started Objective, on its issue and its open PR: one at a time, saying where it stands
 * (reconcile.mjs prStatus), as `{label: {color, description}}`. The colour says who has it: a stage works on it, it
 * waits and goes on by itself, or a person is needed. On the issue the two that are state labels too (reconcile.mjs
 * STATE_LABELS) are its `project`'s to write.
 * Shown only: none starts a stage or a workflow job. One before the first Draft says the clock had begun (activation.mjs).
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
