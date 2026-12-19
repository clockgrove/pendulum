---
name: pendulum-restart
description: "Restart one Pendulum Objective from its issue's current text, in any state, on the user's yes: `pendulum restart` names the earlier plan, branch and pull request it discards, then applies the pendulum:restart label, which stops a running stage and discards them. Use when the user asks to restart, redo or start over a Pendulum Objective, or says one was built from the wrong text. Not for pausing one (pendulum-stop), or letting one go on after a fix or an answer (pendulum-status)."
---

# /pendulum:pendulum-restart <issue>

`pendulum restart <issue>` restarts an Objective by applying the `pendulum:restart` label to its issue, in any state: Queued, Running, In review, Blocked or a Question. The run that follows plans from the issue's text as it is now. Confirm first: the work done so far is set aside.

## Check the issue

Run `gh issue view <issue> --repo OWNER/NAME --json number,title,state,labels`. A closed issue cannot restart. Keep `pendulum:objective` on managed issues. If a stopped Objective lacks it, use the filing skill's Draft-first steps to restore the identity while it is held. A restart requested while Draft is on waits for its removal.

For continuing after a fix or an answer, follow pendulum-status. Resuming via Draft keeps the existing branch and pull request.

Then run `pendulum restart <issue> --repo OWNER/NAME --check --json`, which writes nothing. Its `discards` name what the restart throws away: `pr` (its open PR's number, and `queued` when the restart takes it out of the merge queue), `branch` (`pendulum/<issue>`, its head commit and `restore`, the command that keeps those commits) and `plan` (the plan comment's link), each null when there is none. A `refused` outcome says why it cannot restart (`refused.reason`): relay it and stop.

## Ask

Show the issue's number, title and state, list the discards by number, branch, commit and link, and say what the restart does:

- A running stage reads its issue once a minute: it ends its harness run, records the spend so far and exits.
- Then the dispatcher closes the earlier pull request with a comment linking the restart (its commits and review stay readable there), deletes the `pendulum/<issue>` branch, sets the earlier plan aside, and queues the Objective again. The restarted run starts from the default branch and the issue's current text; comments made before the label was applied do not feed it.
- The restart record on the issue names the deleted branch's last commit and the command that keeps its commits on a new branch. The retry and rebase counts start over. The scorecard counts the restart as a human action.

Ask for a yes. Pendulum restarts an Objective only for a person who can push to the repository or is a maintainer its workflow names; the command refuses anyone else, with nothing written.

## Restart it

On a yes, run `pendulum restart <issue> --repo OWNER/NAME --json`. It names the discards again, makes the label when the repository lacks it, applies it and reads it back:

- `restarted` (exit 0): report the restart request with `from` and `to`, and its `next`: `pendulum wait`, which says when it Blocks, asks a Question or goes In review.
- `refused` (exit 1): nothing was written; relay `refused.reason`.
- `unconfirmed` or `failed` (exit 2): run the same command again, as `next` says.

If Draft is on, it still holds the issue, and `next` names Draft's removal. Use pendulum-file to remove Draft when the user approves running it. The restart label comes off after the dispatcher restarts it.
