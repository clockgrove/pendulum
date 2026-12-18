# The foundation pass

When `pendulum issue` says the Objective is a foundation one (`pendulum:foundation`), run the foundation pass as well: spawn the `foundation-reviewer` agent definition the same way as the `reviewer`, with the same absolute path to the reviewer skill and its `reference.md` (or, on its model, follow the reviewer skill's reference.md, "Foundation review", yourself), and put its answer in the same JSON under `foundation`:

```json
{"acceptance": [...], "comments": [...], "foundation": {"comments": [...]}}
```

On a foundation Objective whose reviews lack `<!-- pendulum:<issue>:foundation -->`, the foundation pass has not run: re-applying `pendulum:review-trigger` has the review job run it alone. The review job runs it on such an Objective and this review replaces the job's, so `post-review` refuses a foundation Objective's file without it, and any other Objective's file with it.

# Review policy

When `.github/workflows/pendulum.yml` on the default branch sets `PENDULUM_REVIEW_POLICY: safety-only`, comment (the foundation pass too) only on a finding about security, data safety or state safety (an authorization gap, data loss, a duplicate effect, a broken invariant on stored state), or on an acceptance entry the PR leaves unmet. Raise nothing else. Every comment raised holds the merge until it is settled on the PR.

# Posting

`pendulum post-review <pr> <file>` fits each comment to the diff, adds one for each entry judged not met without one, neutralises mentions and markers in the text, and posts one comment-only review with the judgments in its body on the head with the `<!-- pendulum:<issue>:review -->` marker, so the Action's review job does not repeat the pass. It posts nothing from a file with no reviewer JSON or no judgment of the issue's entries; fix the file and run it again.
