---
name: pendulum-prove-acceptance
description: "Internal: the third stage of a Pendulum worker run on an Objective, after pendulum-implement-split and before pendulum-deliver-pr, loaded only when a Pendulum task card names it. Proves every acceptance entry through the repository's real path per its testing guide, runs the validation the task card asks for, applies the base-failure rule and iterates locally before the hand-off."
user-invocable: false
---

# Prove the acceptance

Every acceptance entry gets a proof a reviewer can run. A claim without a proof is not done.

## The real path

Prove each entry through the path the repository's testing guide calls real: the component that owns the behaviour, the real database, the real HTTP or CLI surface, the real browser where the guide places browser tests. One lasting test per claim, asserting exact values, placed where the guide says that kind of test lives. A proof that runs only against a fake, a mock or an in-memory stand-in is not a proof of the entry. Browser proofs run Playwright's installed headless shell; the sandbox refuses full Chrome. If the real path cannot run here (a host denied, a refused launch), never deliver around it: list the entry by its id in exit.json's `unproven` with its command, `why` (`denied-host` with its `hosts`, `sandbox` or `other`) and the `error` it printed, and mark any fake-only test as such in its name or a comment. Delete scaffolding tests the guide calls disposable before handoff. Run a `stage` proof's command here; name it and its result in pr.md. A `decision` proof is proved where that decision says, a `handover` one by the hand-over under `$PENDULUM_HANDOVER`; neither is `unproven`.

## Never weaken a test

Do not edit, skip, loosen, retry or delete an existing test to make it pass, unless the issue asks for that change by name. Do not raise a timeout, widen an assertion, add `skip` or `only`, or move a test out of CI. If a test contradicts the issue, the issue wins and the plan comment records the contradiction as an assumption; if it contradicts a recorded decision, the Question rule applies.

When the Objective's change rightly alters what an existing check sees (new content inside a region, a case or an input it measures), adapt only that part. Exclude exactly what the change added, by the structure the code exposes, never a cutoff, margin or band that also drops neighbours; everything else stays covered at the same thresholds. Before handing off, plant a defect the old check caught inside the kept part, watch the adapted check fail, and remove it. Name the planted defect and that result in pr.md, and record the adaptation as an assumption.

## Never dodge a policy check

Meet a failing license, vulnerability or supply-chain check; never remove, override or pin away a needed dependency, or edit the policy. If only a policy change would meet it, apply the Question rule and name the decision.

## The budget command

Run the budget command from the task card exactly as given and make it pass. It compares your change with its base; in a checkout that lacks the default-branch ref, pass the base commit the way the repository's testing guide says. The owner grants no exceptions through you: do not edit the budget file, add an exception entry or raise an allowance. If the budget fails, shrink the tests (rewrite them smaller, remove redundant variants, delete scaffolding) or move more of the change into production code that earns its tests.

## The base-failure rule

A test that fails identically on the untouched base commit is not yours. Before chasing a failure, run the same command on the base in a scratch worktree and compare. If it fails the same way there, name the test and the identical failure in pr.md under validation results and leave it alone. Do not fix, skip or mention it elsewhere. A failure that appears only with your change is yours.

## Iterate locally

Read every failure, fix, and rerun until green. Pendulum pushes and runs every validation command and the budget command itself, sending each red back while your fixes progress; a fix that commits nothing, leaves the same failures or brings back an earlier red Blocks the Objective. Your iterations are cheap; Pendulum's are not. Run the formatter before the final run.

## Comments

Comment only what the code does not explain: a non-obvious invariant, a number's source, a workaround's issue. No narration or restated signatures.

## Before leaving this step

Every acceptance entry maps to a test that ran and passed through its real path or is in `unproven`; what the task card's validation note asks for is green or carries a base failure named in your notes; the formatter has run. Then load pendulum-deliver-pr.
