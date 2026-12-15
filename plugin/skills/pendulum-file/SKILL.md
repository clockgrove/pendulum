---
name: pendulum-file
description: "Read issue readiness before source discovery. On the user's yes, file any issue with its type and one priority, or file, refine or start a Pendulum Objective. Use when asked to file an issue or hand work to Pendulum, even in plain language. Not for executing an Objective or resuming a Blocked run."
---

# /pendulum:pendulum-file [issue]

The issue is the whole specification. Read text, labels and readiness before source discovery. The dispatched worker plans the change, owns its branch and edits, and delegates implementation. Write to GitHub only on a yes.

`<plugin root>` is `${CLAUDE_PLUGIN_ROOT}` in Claude Code, elsewhere two directories above this SKILL.md; where `pendulum` is not on PATH (only Claude Code puts the plugin's `bin/` there), run `node <plugin root>/scripts/local.mjs` instead.

## Write the issue

- **Title:** the outcome, briefly.
- **`## Goal`:** two or three sentences on what a user or caller can then do, and why. The outcome, not the implementation: no files, functions or steps the user did not fix.
- **`## Acceptance`:** a list under this exact heading, each entry one thing a reviewer can check is true through the real path: a command and its output, a request and its response, a behaviour a test proves, with exact values where they matter.
- **`## Context`,** when there is any: the user's decisions, contracts that must not change, what is out of scope (never under Acceptance: every item there is judged, sub-headings included).
- **Type and priority:** one owner issue type, exactly one of P0, P1, P2 ([reference.md](reference.md), Issue metadata).

Any other issue (a bug, a task) needs no Goal or Acceptance; file it as below without `pendulum:` labels.

Ask only for what the issue cannot be written without. Where a choice is open, write the simplest reading and say so.

## Size it

One Objective is one outcome that merges on its own and that one review pass can judge, at any size. Split a draft of several outcomes into linked issues before anything reaches GitHub, the shared piece first and the whole set shown first ([reference.md](reference.md), Sizing).

## Check it

- **Doable now, here.** Every entry can be met from the default branch as it stands, in this repository; another repository's work is its own Objective.
- **Docs beside the code.** No entry grows AGENTS.md, CLAUDE.md or another file every Objective edits: an interface is documented in its own module, and AGENTS.md keeps rules, commands and pointers. Objectives running side by side conflict on a shared file's prose.
- **Labels and limits:** another harness or model than the workflow's, protected paths, network hosts, blockers and the draft label: [reference.md](reference.md).
- **Trust.** Pendulum acts only on an issue whose author and last editor can push or are maintainers the workflow names: unless `gh api repos/OWNER/NAME --jq .permissions.push` prints `true`, a maintainer files it.
- **Nothing private.** No token, key or secret.

## Create it

Show the issue and its labels. On a yes to save as a draft or start, prefix the body with `pendulum zone` and a blank line. Create the issue with both labels:

`pendulum file-issue --repo OWNER/NAME --title "<title>" --body <file> --type <type> --priority <P> --labels pendulum:objective,pendulum:draft`

It refuses an issue lacking either and creates missing labels; never use `gh issue create`. Add `pendulum:local` for the local loop if chosen, and any agreed harness, model or host labels. Add dependencies while Draft is on ([reference.md](reference.md), Blocking Objectives). To start, follow Start a draft. To save a draft, leave both labels on. To keep discussing, revise without writing to GitHub.

## An existing issue (given its number)

Run `gh issue view <issue> --repo OWNER/NAME --json number,title,body,state,labels` and show it. Closed: say so and stop. As the user asked:

- **Refine it:** as Write the issue, keeping the text that still fits; save it back on a yes ([reference.md](reference.md), Refine a draft). A started one (`pendulum:objective`, no `pendulum:draft`) Blocks on a non-wording edit after its plan: say so first.
- **Start it:** remove Draft after the trust check ([reference.md](reference.md), Start a draft). Keep `pendulum:objective` and any dependencies. Follow work already in the queue through its dispatcher or existing run. Use pendulum-status for Blocked work or Questions, and pendulum-restart only on request.

## After

Print the issue's URL and state. Draft removal queues the Objective. Cite a run, current progress comment or verified live lease for its stage before reporting that work began. Use pendulum-status or pendulum-serve to follow it.
