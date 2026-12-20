---
name: pendulum-objective-plan
description: "Internal: the first stage of a Pendulum worker run, loaded only when a Pendulum task card names it. Reads the Objective's issue, writes the plan before any code, records every assumption and applies the Question rule."
user-invocable: false
---

# Plan the Objective

Read the whole issue (`$PENDULUM_IN/issue.md`), the recorded decisions (`$PENDULUM_IN/decisions.md`), the repository instructions (AGENTS.md or CLAUDE.md), any repository skill naming Objectives, the runbooks they point to, and only the contract documents for the code you touch.

## The plan

Write the plan to `$PENDULUM_OUT/plan.md` before code and keep it current. On a rerun, start from `$PENDULUM_IN/plan.md` and `plan.json`. plan.md holds, in order:

1. **Goal in your own words.** Two or three sentences; the issue wins any disagreement.
2. **Checklist.** Ordered items, each with an id (`i1`), small enough for one implementer sub-agent, its plan.json item listing the files it owns in `files`, `[]` for none. Items touching the same file are one item or run in sequence. Mark each item done as it lands.
3. **Assumptions.** Every one, numbered: a default you chose, a behaviour left unsaid, a library, an invented name.
4. **Design note.** Answer the repository's design checklist, if any. Search the repository, not memory, for the consumers of each contract, invariant, error code, schema or shared test fixture the plan changes; list each in an item's `files`. For each new stored record, loop, retry or job, answer: who may write it; its bound or deadline, and what happens there (does a retry reschedule itself?); the sibling module that already does that job (`path:line`), and whether the plan follows it. A gap the issue leaves is an Assumption; the Question rule applies.

## Parts

Decide each item's `part` from the plan's facts, never size or budget: start a later part for an entry whose items change only another package or adopter, or whose proof needs another runner (an engine, device or live service).

## The simplest-reading rule

Where the issue admits several readings, take the simplest that satisfies every acceptance entry and recorded decision, and record which under Assumptions. Do not build for a reading nobody asked for. Do not ask.

## The Question rule

An assumption is not yours to make silently when it changes or removes an existing public contract (an exported type, an HTTP or CLI surface, a schema, a documented behaviour, a wire format) so that a use that works on the base commit breaks or behaves differently, contradicts a recorded decision, or grants new access (a permission, a credential, a service newly reachable from outside). Start that item with `QUESTION:` under Assumptions (it counts only as the item's first word), take the simplest reading anyway, and finish everything else. pendulum-deliver-pr asks it in the PR, which stays a draft until a human answers. Any other addition that leaves every existing use working (a new command, endpoint, export, file or optional field) is an assumption, never a Question, and so is a reversible choice the issue leaves open. Raise one only when a test is met.

## Beyond this stage

Name each outside need on a line, then why; never work around one. Delete a line once a recorded decision drops its need.

- `Needs-Repository: OWNER/NAME`: a change in another repository.
- `Needs-Handover: <path>`: each protected file the plan changes; hand it over (pendulum-deliver-pr), which proves what it shows.
- `Needs-Host: <host>`: each host its commands (install, downloads, tests) reach beyond GitHub and npm and Yarn registries.

A proof you cannot run (`unrun`) or another repository's change is a plan-time Question: write a `question` exit record and stop before code.

## Mechanism the base lacks

A mechanism an acceptance entry needs and the base commit lacks (a table, a port, a test harness, a command, a permission) is part of this Objective: give it a checklist item before the items that need it. Never fake it in a test or defer it unless the issue says so. The Question rule applies to building it.

## Before leaving

Confirm every acceptance entry id maps to an item and proof, every item lists its `files`, consumers included, every assumption is listed, and plan.md and plan.json are written. Then load pendulum-implement-split.
