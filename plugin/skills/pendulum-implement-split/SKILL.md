---
name: pendulum-implement-split
description: "Internal: the second stage of a Pendulum worker run, loaded only when a Pendulum task card names it. Implements the plan's checklist with implementer sub-agents on the pinned model, runs disjoint-file items concurrently, integrates once, and splits an Objective too large for one session into sequential PRs."
user-invocable: false
---

# Implement the checklist

You are the worker session on the strong model: you plan, integrate and deliver; implementer sub-agents write each checklist item's code. Keep the whole Objective in your context to see which items are independent.

## Implementer sub-agents

Spawn the `implementer` agent definition the job wrote into the checkout (`.claude/agents/implementer.md`, `.codex/agents/implementer.toml` or `.github/agents/implementer.agent.md`). Never pass a model at spawn time or edit the definition: the model is pinned there to keep cost on budget, and the definition is a protected path.

Give each implementer one checklist item and nothing more: the item's text, the files it owns, its consumers and the design-note answers that bear on it, the acceptance entries it serves, the relevant issue and repository-instruction lines, and the one command that proves the item (a focused test, not the whole suite) and runs each consumer's own test. A brief adds no bound, authority or pattern the design note lacks; put a missing one there first. Tell it the files it may not touch. Ask for a short report (files changed, command, result, assumptions). Read its diff before accepting it.

Where an item speaks a protocol, file format, codec or provider's API, use the official SDK or a maintained library whose licence the repository can take; write that code yourself only when none fits (no library, an unfit licence, an unwanted install script or native binary, byte-for-byte deterministic output). Name the choice, or what you looked at and why it did not fit, under Assumptions in plan.md.

An implementer that fails twice on the same item is a planning fault: re-read the item, split or re-scope it in `$PENDULUM_OUT/plan.md`, and retry yourself or with a new implementer.

## Run disjoint items together

Items with disjoint owned files that do not depend on each other's output run concurrently: start their implementers together and wait for all. Items that share a file or need an earlier item's export run after it. Run no more at once than the sub-agent limit allows.

## Integrate once

Once every item lands, integrate once yourself: resolve overlaps, reconcile names, remove scaffolding the implementers left (temporary unit tests, debug output, TODOs the plan answers), and run the repository's formatter. Then run the validation commands once over the whole tree, the first full run: per item, only its focused command.

Commit as you go on `pendulum/<issue>`, each message naming its checklist item. Never push: Pendulum pushes the branch once you stop.

## Too large for one session

If the checklist cannot finish within the task card's hour and dollar budget, or the integrated diff would exceed what a reviewer can read in one pass, split it: finish the first self-contained group of items, deliver it as this part's PR through pendulum-prove-acceptance and pendulum-deliver-pr, mark in plan.md which items remain, and list them in your exit record as `"part": {"remaining": [...]}`. Once that PR merges, Pendulum starts the next part from the default branch, with the plan in `$PENDULUM_IN/plan.md` and the merged parts in `$PENDULUM_IN/parts.md`; that part fixes each finding the design note records in its code and the merged parts'. Each PR stands alone: validation green, the acceptance entries it proves named in its body, nothing the next part needs left broken. The last part leaves `part` out; its PR closes the issue. Decide this early, from the plan.

The task card caps the parts (`max_parts`): a count of PRs, not a spend bound, since each part's jobs have their own budgets. When the plan needs more parts than that, stop before building: a `blocked` exit whose reason names `max_parts` and the groups, so the owner raises the cap or narrows the issue.

## Before leaving

Every checklist item is marked done in plan.md or assigned to a later part, the tree is formatted, and the validation commands have run once over the integrated tree. Then load pendulum-prove-acceptance.
