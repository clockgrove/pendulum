---
name: pendulum-file
description: "File an issue, or write, refine or start a Pendulum Objective, on the user's yes. Use when the user asks to file an issue or bug, hand work to Pendulum, have it build something, edit an Objective's text, or start or kick off a draft. Not for running one on this machine (pendulum-run), or letting a stopped one go on (pendulum-resume)."
---

# File, refine or start an issue

A worker builds from the issue alone, unattended. Write it with the user; don't do the work. Write to GitHub only on a yes.

`<plugin root>` is `${CLAUDE_PLUGIN_ROOT}` in Claude Code, elsewhere two directories above this SKILL.md; where `pendulum` is not on PATH (only Claude Code puts the plugin's `bin/` there), run `node <plugin root>/scripts/local.mjs` instead.

## Write the issue

- **Title:** the outcome, briefly.
- **`## Goal`:** two or three sentences on what a user or caller can then do, and why. No files, functions or steps the user did not fix.
- **`## Acceptance`:** a list under this heading of what a reviewer can check through the real path: a command and its output, a request and its response, a behaviour a test proves, with exact values where they matter. Use the repository's own names; define any term two readers could take differently.
- **`## Context`,** if any: the user's decisions, contracts that must not change, what is out of scope (never under Acceptance). Docs go beside the code, not in AGENTS.md.
- **Type and priority:** one owner issue type, exactly one of P0, P1, P2 ([reference.md](reference.md), Issue metadata).

A bug or task is a draft Objective too. Only a trivial fix, or work kept out of Pendulum, is filed `--untracked`, with no Goal or Acceptance needed.

Ask only for what the issue needs; elsewhere write the simplest reading and say so.

## Size it

One Objective is one outcome that merges on its own and that one review pass can judge, at any size. Test a draft before showing it:

- **Useful alone?** What someone would use alone is its own Objective. An outcome's limits, warnings, storage, proof and docs stay with it.
- **"Works in every…"?** Name the places. The first stays; others needing their own work are one more Objective.
- **Fewest that pass.** A piece nobody uses by itself goes with the first outcome that needs it; small outcomes in the same code stay together.

Link several ([reference.md](reference.md), Sizing); show the whole set.

## Check it

- **Doable now, here,** from this repository's default branch as it stands; another repository's work is its own Objective.
- **Labels and limits:** another harness or model than the workflow's, protected paths, network hosts and blockers: [reference.md](reference.md).
- **Trust.** The issue's author and last editor must be able to push or be maintainers the workflow names: unless `gh api repos/OWNER/NAME --jq .permissions.push` prints `true`, a maintainer files it.
- **Nothing private.** No token, key or secret. No link its readers can't open: write out what it decides.

## Create it

Show it and its labels. On a yes, prefix the body with `pendulum zone` and a blank line. Create it with both labels (untracked: neither, no zone line):

`pendulum file-issue --repo OWNER/NAME --title "<title>" --body <file> --type <type> --priority <P> --labels pendulum:objective,pendulum:draft`

It refuses an issue lacking type or priority; never use `gh issue create`. Add `pendulum:local` for the local loop if chosen, any agreed harness, model or host labels, and dependencies while Draft is on ([reference.md](reference.md), Blocking Objectives). To start, follow Start a draft.

## An existing issue

Show it (`gh issue view <issue> --repo OWNER/NAME --json number,title,body,state,labels`). Closed: say so and stop. As asked:

- **Refine it:** as Write the issue, keeping the text that still fits; save it back on a yes ([reference.md](reference.md), Refine a draft). A started one (`pendulum:objective`, no `pendulum:draft`) Blocks on a non-wording edit after its plan: say so first.
- **Start it:** `pendulum start <issue> --check`, show it, and on a yes start it ([reference.md](reference.md#start-a-draft)). One that ran and stopped goes on with pendulum-resume; pendulum-restart only to start over.

## After

Print the issue's URL and state. Work began only once a progress comment or run shows it.
