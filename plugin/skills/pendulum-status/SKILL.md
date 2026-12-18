---
name: pendulum-status
description: "Show what Pendulum is doing in the current repository, read-only: each open Objective's state and route, and for a Blocked one or a Question the reason and the way on (resume, answer or restart), taken only on the user's yes. Use when the user asks what Pendulum is doing, what is running or queued, why an Objective is Blocked or stuck, or how to answer or resume one, or which open issues need an owner or hold up a parent. Not for whether the repository is set up (pendulum-doctor) or the scorecard of finished Objectives (pendulum-score)."
---

# /pendulum:pendulum-status [issue]

Read GitHub and report; change nothing. A way on is `pendulum resume`, one of Pendulum's labels or a comment, taken only on the user's yes.

## Read the queue

1. `gh issue list --repo OWNER/NAME --state open --label pendulum:objective --json number,title,labels,createdAt --limit 100`, and the same with `--label pendulum:draft` to include drafts without the Objective label. Combine by issue number. Given an issue number, `gh issue view <issue> --repo OWNER/NAME --json number,title,state,labels` alone.
2. Read state from its labels ([reference.md](reference.md), States). A closed issue is done. Draft holds processing. An issue without `pendulum:objective` is unadmitted, or stopped without its Objective label. `pendulum:restart` records a restart request.
3. Its route: `pendulum:local`, the local loop's; any other, the Action's (the local loop's where no Action is active).
4. What it is on now: each Objective's `now` in `pendulum status --json` ([reference.md](reference.md), Repository triage): its step, the check or Objective it waits on, or what holds it. Relay `unknown` with its reason. A row's `attention` is a stall nothing takes on: relay its reason and offer its `command`, run only on a yes. For a local Objective whose card looks stalled, `pendulum status <issue>` in its clone reads the stage on this machine with no GitHub call: its step now, last activity and latest commit.

Show one line per Objective, oldest first: number, title, state, route and its now line, and for Blocked and Question the one-line reason (below). `pendulum wait` (the pendulum-serve skill) waits for the next change instead of asking again.

## Repository triage

For the other open issues, run `pendulum status` ([reference.md](reference.md), Repository triage) and relay it: issues needing an owner with the evidence, assigned ones with linked PRs, owed hand-overs with where each stands (offer the pendulum-handover skill for one that applies), each parent's sub-issues with the blocked ones and why. It writes nothing. Never call an issue ready; to hand one to Pendulum, offer pendulum-file's Start a draft.

## Blocked

Read the issue's comments (`gh issue view <issue> --repo OWNER/NAME --comments`) and take Pendulum's latest Blocked notice: its first line is the marker `<!-- pendulum:<issue>:blocked:` and its text says `Blocked (<stage>):`. Relay its reason, its fix and its last paragraph, and offer only the way on that paragraph names: the notice's fix, then [its `pendulum resume` command](reference.md#resume) or a restart (pendulum-restart); when its author cannot push, someone who can files it again (pendulum-file). An older notice without that paragraph: its cause's way on ([reference.md](reference.md), Block causes; no cause line: `work`).

## Question

Read Pendulum's Question: its notice on the issue (first line `<!-- pendulum:<issue>:question:`, text `Question (<stage>):`), else the `QUESTION:` items of its draft PR's body (`gh pr list --repo OWNER/NAME --head pendulum/<issue> --state open --json number,body`). Show it and where it is answered ([reference.md](reference.md), Questions):

- **On the issue** (no open PR, or the notice's marker ends `:issue`): the user's decision as a comment on the issue. Never mark the PR ready.
- **On the PR** (otherwise): the decision as a comment on the issue or the PR, then the PR marked ready (`gh pr ready <pr> --repo OWNER/NAME`).

Post the user's approved answer with `gh issue comment` or `gh pr comment`. A comment without a decision may leave it open. A requested worker rerun uses `pendulum resume` instead of sending the answer to the review job.

## Who can act

Pendulum takes a resume, an answer or a restart only from someone who can push or a maintainer the workflow names. Check `gh api repos/OWNER/NAME --jq .permissions.push`. When `gh` fails, relay its message.
