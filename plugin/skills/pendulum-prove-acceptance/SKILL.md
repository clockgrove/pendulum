---
name: pendulum-prove-acceptance
description: "Internal: the third stage of a Pendulum worker run on an Objective, after pendulum-implement-split and before pendulum-deliver-pr, loaded only when a Pendulum task card names it. Proves every acceptance entry through the repository's real path per its testing guide, runs the validation the task card asks for, applies the base-failure rule and iterates locally before the hand-off."
user-invocable: false
---

# Prove the acceptance

Show that each acceptance entry is true, in a way a reviewer can run. The person who filed the issue will not watch you work, so the proof is what they have.

## A good proof

- **It goes through the real path:** the component that owns the behaviour, the real database, HTTP or CLI surface, or browser, as the repository's testing guide says. A fake, a mock or an in-memory stand-in does not prove an entry.
- **It fails without the change.** Assert exact values, and one lasting test per claim, where the guide puts that kind of test.
- **You ran it.** When a repository has its own skill or guide for running the project, follow it, look at the result as a user would, and name it in pr.md.

Playwright's installed headless shell is the browser that starts in this sandbox; full Chrome is refused.

Run a `stage` proof's command here and put its result in pr.md. A `decision` or `handover` proof is shown where plan.json says.

If the real path cannot run here (a denied host, a refused launch), say so rather than deliver around it: list the entry in exit.json's `unproven`, as the task card describes, and mark a fake-only test as such in its name or a comment.

## Leave the checks as strong as you found them

The checks are how a person trusts this PR without reading all of it.

- Do not edit, skip, loosen, retry or delete an existing test, raise a timeout, or move a test out of CI to get a pass, unless the issue asks for it by name. Where a test contradicts the issue, the issue wins: record it as an assumption. Where it contradicts a recorded decision, it is a Question.
- When your change rightly alters what a check sees, adapt only that part, by structure and not with a wider margin. Then plant a defect it used to catch, see it fail, remove it, and name both in pr.md.
- Meet a failing licence, vulnerability or supply-chain check. If only a policy change would, that is a Question.
- Make the task card's budget command pass as given, by shrinking the tests, never by raising an allowance.

## Finishing

Fix your failures here, since a red after your push costs a whole round. A pass that commits nothing, or brings back the same failure, Blocks the Objective. A test that fails the same way on the starting commit (check in a scratch worktree) is not yours: name it in pr.md and leave it.

Comment code only where it cannot explain itself.

Next: pendulum-deliver-pr.
