# pendulum-resume: reference

Detail for the pendulum-resume skill. SKILL.md says when to load each section; every rule here is as binding as one there.

## Resume

Run `pendulum resume <issue> --repo OWNER/NAME --json` (a Blocked notice, and `pendulum status --json`'s Blocked row as `command`, give it whole). As the user, it adds `pendulum:draft` if absent and removes it, then reads the go back. Relay its result (`pendulum-resume/1`): `from` and `to` (state and action), `writes`, and each `next` command with its why. A `to` of Waiting means an open Blocked-by dependency holds it: name each issue in `blockers.open` and `blockers.unseen`, the count it could not read, and say it starts by itself once they close. With `blockersUnread` set they could not be read, and nothing starts while they cannot: doctor's `issue dependencies` row names the fix.

- **Exit 0:** resumed (`outcome` `resumed`, or `already` when a go was on the timeline). `next` names `pendulum wait`; for a local Objective, `pendulum serve` when no serve of the repository runs on this machine, or `pendulum status <issue> --checkout <clone>` naming the clone one runs from.
- **Exit 1:** refused, nothing written; `refused` gives the `code` and reason: a stage still holds it (`lease`), its stage was lost (`lost`, `away`), a restart is pending, its PR is in the merge queue (`queue`), its Blocked notice says only a restart gets past it (`replan`, `none`), Pendulum's App id is unknown (`app`: ask the user for it, from the App's settings page), it has nothing to resume, the user cannot push, or it is no Objective (`not-objective`: someone took its Objective label off; pendulum-file's Start a draft puts it back). Offer its `next`; a restart only through pendulum-restart, which asks again. Never toggle the labels around a refusal.
- **Exit 2:** written, but the go is not read back yet: run the same command again; it writes only what is missing.

On GitHub's web page alone, the same go by hand: add `pendulum:draft` if it is missing, wait until no stage runs and the PR is out of the merge queue (pendulum-stop), then remove it.

## Questions

Pendulum's Question notice on the issue starts with the marker `<!-- pendulum:<issue>:question:<stage>:<run>:<form> -->`, `<form>` saying where the answer goes. The latest notice since the issue's last `pendulum:question` label counts. A Question its PR asks often has no notice on the issue: its review request on the PR is the notice.

| Form | Asked | Answer |
| --- | --- | --- |
| `issue` | on the issue: before any code (the plan-time Question), or with no open PR | A comment on the issue. The Objective goes back to the queue at the dispatcher's next tick, on every route. Marking the PR ready would start its review and merge the part done so far. |
| `pr` | in the draft PR's body, as `QUESTION:` items | A comment on the issue or the PR (a review or a line comment works too), then the PR marked ready: the review job applies the answer, and with no answer since the Question the PR goes back to a Question rather than merging. |

A decision model reads whether the comments since the Question decide it. With no model (`decision_route` off, or `gateway` with no key), any comment resumes it. A resume instead reruns the worker with the answer unjudged and takes precedence over a ready mark beside it.

## Accept a kept merge

A Block whose notice says the conflict pass's result is kept (as `refs/pendulum-kept/<issue>` on GitHub, or on the machine that ran it) holds a merge of the PR's head and the default branch that Pendulum's check doubted. Run `pendulum accept-merge <issue> --repo OWNER/NAME --json`, on that machine when the notice says so. It writes nothing: it checks the merge's parents are the PR's head and the default branch commit, and that the PR's head has not moved, then gives each doubted hunk (`paths[].hunks`) with both sides, the merged lines and the lines each side added that the merge lacks. Show the user each hunk and say what the merge kept and dropped from each side. When `kept.omitted` counts paths or hunks, the record left them out: say so. A merge with `generated` paths is not offered: its `next` is a resume.

Only on the user's yes to that merge, run the `--accept <sha>` command its `next` gives, with the printed sha. It runs Pendulum's push checks (protected paths, the setup guard, Git LFS, and the secret scan on the worker secrets set in this shell, as `pendulum serve` reads them), pushes it as the PR's branch only if the head is still the one shown, reads it back, resumes the Objective and deletes the kept ref. Relay its result (`pendulum-accept-merge/1`): `outcome` (`shown`, `accepted`, `refused`, `unconfirmed`), `kept`, `pushed`, `resumed`, `dropped`, and each `next` with its why. Exit 0 shown or accepted; 1 refused, nothing pushed, with `refused.code`: `shallow` (a shallow clone: its `next` deepens it, then runs it again), `no-kept`, `not-blocked`, `lease`, `unreachable` (run it on the host named), `parents` or `moved` (the PR's head is not the one the merge was built on), `sha` (not the merge shown: show it again), `regenerate` (generated files no regeneration check ran on), `protected`, `secret` or `push` (the push checks refused it), `app`, `token` (GitHub refused the token's read: its `next` saves another); offer its `next`, a resume merges again. 2 not confirmed: `pushed.confirmed` false when the push may have landed, else the resume is not read back; run its `next`. A restart deletes the kept merge.
