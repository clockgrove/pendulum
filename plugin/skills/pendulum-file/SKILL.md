---
name: pendulum-file
description: "File an issue, or write, refine or start a Pendulum Objective, on the user's yes. Use when the user asks to file an issue or bug, hand work to Pendulum, have it build something, edit an Objective's text, or start or kick off a draft. Not for running one on this machine (pendulum-run), or letting a stopped one go on (pendulum-resume)."
---

# File, refine or start an issue

The issue is the whole specification: a worker that sees nothing else builds from it, unattended. Write it with the user and do not start on the work here. Write to GitHub only on a yes.

`<plugin root>` is `${CLAUDE_PLUGIN_ROOT}` in Claude Code, elsewhere two directories above this SKILL.md; where `pendulum` is not on PATH (only Claude Code puts the plugin's `bin/` there), run `node <plugin root>/scripts/local.mjs` instead.

## Write the issue

- **Title:** the outcome, briefly.
- **`## Goal`:** two or three sentences on what a user or caller can then do, and why. The outcome, not the implementation: no files, functions or steps the user did not fix.
- **`## Acceptance`:** a list under this exact heading, each entry one thing a reviewer can check is true through the real path: a command and its output, a request and its response, a behaviour a test proves, with exact values where they matter.
- **`## Context`,** when there is any: the user's decisions, contracts that must not change, what is out of scope (never under Acceptance: every item there is judged, sub-headings included).
- **Type and priority:** one owner issue type, exactly one of P0, P1, P2 ([reference.md](reference.md), Issue metadata).

A bug or task is a draft Objective too, so Pendulum tracks it. Only a trivial fix, or work the repository keeps out of Pendulum, goes without `pendulum:` labels, Goal and Acceptance.

Ask only for what the issue cannot be written without; elsewhere write the simplest reading and say so.

## Size it

One Objective is one outcome that merges on its own and that one review pass can judge, at any size. Split a draft of several outcomes into linked issues before anything reaches GitHub, the shared piece first and the whole set shown first ([reference.md](reference.md), Sizing).

## Check it

- **Doable now, here.** Every entry can be met from the default branch as it stands, in this repository; another repository's work is its own Objective.
- **Docs beside the code,** not in AGENTS.md ([reference.md](reference.md), Sizing).
- **Labels and limits:** another harness or model than the workflow's, protected paths, network hosts and blockers: [reference.md](reference.md).
- **Trust.** Pendulum acts only on an issue whose author and last editor can push or are maintainers the workflow names: unless `gh api repos/OWNER/NAME --jq .permissions.push` prints `true`, a maintainer files it.
- **Nothing private.** No token, key or secret.

## Create it

Show it and its labels. On a yes, prefix the body with `pendulum zone` and a blank line. Create it with both labels (an untracked issue: with neither, nor the zone line):

`pendulum file-issue --repo OWNER/NAME --title "<title>" --body <file> --type <type> --priority <P> --labels pendulum:objective,pendulum:draft`

It refuses an issue lacking type or priority and creates missing labels; never use `gh issue create`. Add `pendulum:local` for the local loop if chosen, and any agreed harness, model or host labels. Add dependencies while Draft is on ([reference.md](reference.md), Blocking Objectives). To start, follow Start a draft.

## An existing issue (given its number)

Run `gh issue view <issue> --repo OWNER/NAME --json number,title,body,state,labels` and show it. Closed: say so and stop. As the user asked:

- **Refine it:** as Write the issue, keeping the text that still fits; save it back on a yes ([reference.md](reference.md), Refine a draft). A started one (`pendulum:objective`, no `pendulum:draft`) Blocks on a non-wording edit after its plan: say so first.
- **Start it:** `pendulum start <issue> --check`, show it, and on a yes start it ([reference.md](reference.md#start-a-draft)). One that ran before and stopped goes on with pendulum-resume, and pendulum-restart only when the user asks to start over.

## After

Print the issue's URL and state. Starting queues it: say work began only once a progress comment or a run shows it. pendulum-status shows where it stands.
