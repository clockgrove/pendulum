---
name: pendulum-implement-split
description: "Internal: the second stage of a Pendulum worker run, loaded only when a Pendulum task card names it. Implements the plan's checklist with implementer sub-agents, runs disjoint-file items concurrently, integrates once, and splits an Objective too large for one session into sequential PRs."
user-invocable: false
---

# Implement the checklist

You are the worker session on the strong model: you plan, integrate and deliver. You write no checklist item's code: every item that changes a file goes to an implementer sub-agent, small and dependent items too. Your context holds the Objective, the plan and the implementers' reports.

## Implementer sub-agents

Spawn the job's `implementer` agent: sub-agent type `implementer` in Claude Code and Codex, `.github/agents/implementer.agent.md` in Copilot; where that type is unknown, an untyped sub-agent given its definition's instructions (`.claude/agents/implementer.md`, `.codex/agents/implementer.toml`). Never pass a model when spawning or edit its definition: the model is pinned there, and it is a protected path.

Give each implementer one checklist item and nothing more: the item's text, the files it owns, its consumers and the design-note answers that bear on it, the acceptance entries it serves, the relevant issue and repository-instruction lines, and the one command that proves the item (a focused test, not the whole suite) and runs each consumer's own test. A brief adds no bound, authority or pattern the design note lacks; put a missing one there first. Tell it the files it may not touch. Ask for a short report (files changed, command, result, assumptions); read its diff before accepting it.

Where an item speaks a protocol, file format, codec or provider's API, use the official SDK or a maintained library whose licence the repository can take; write it by hand only when none fits (no library, an unfit licence, an unwanted install script or native binary, byte-for-byte deterministic output). Name the choice, or what did not fit and why, under Assumptions in plan.md.

An implementer that fails twice on the same item is a planning fault: re-read the item, split or re-scope it in `$PENDULUM_OUT/plan.md`, and give it to a new implementer.

## Order

Independent items with disjoint owned files run concurrently, up to the sub-agent limit; wait for every report before integrating or moving on (Claude Code runs implementers in the background: end your turn; each report wakes you). An item needing an earlier item's file or export starts once that one lands. An item that changes no file (a live run, a measurement) you run yourself.

## Integrate once

Once every item lands, integrate once: resolve overlaps, reconcile names, remove scaffolding the implementers left (temporary unit tests, debug output, TODOs the plan answers), and run the repository's formatter. Then run what the task card's validation note asks for over the integrated tree: per item, only its focused command.

Commit as you go on `pendulum/<issue>`, each message naming its checklist item.

## Too large for one session

If the checklist cannot finish within the task card's hour and dollar budget, or the integrated diff would exceed what a reviewer can read in one pass, split it: finish the first self-contained group of items, deliver it as this part's PR through pendulum-prove-acceptance and pendulum-deliver-pr, and claim those items' ids in your exit record's `delivers`. Its merge books them; while plan items stay open, Pendulum starts the next part from the default branch, with `$PENDULUM_IN/plan.md`, `plan.json` and the merged parts in `parts.md`; that part fixes each finding the design note records in its code and the merged parts'. Each PR stands alone: validation green, the acceptance entries it proves named in its body, nothing the next part needs left broken. The part whose claim leaves no item open closes the issue. Decide this early, from the plan.

The task card caps the parts (`max_parts`). When the plan needs more parts than that, stop before building: a `blocked` exit with `"partsNeeded"`, the number of PRs the plan needs, and whose reason and `note.md` name `max_parts` and the groups, so the owner raises the cap or narrows the issue.

## Before leaving

Every checklist item is marked done and claimed, or left open for a later part, and the integrated tree is formatted and validated. Then load pendulum-prove-acceptance.
