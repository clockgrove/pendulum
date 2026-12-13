# The foundation pass

When `pendulum issue` says the Objective is a foundation one (`pendulum:foundation`), run the foundation pass as well: spawn the `foundation-reviewer` agent definition the same way as the `reviewer`, with the same absolute path to the reviewer skill and its `reference.md` (or, on its model, follow the reviewer skill's reference.md, "Foundation review", yourself), and put its answer in the same JSON under `foundation`:

```json
{"acceptance": [...], "comments": [...], "foundation": {"comments": [...]}}
```

On a foundation Objective whose reviews lack `<!-- pendulum:<issue>:foundation -->`, the foundation pass has not run: re-applying `pendulum:review` has the review job run it alone. The review job runs it on such an Objective and this review replaces the job's, so `post-review` refuses a foundation Objective's file without it, and any other Objective's file with it.

# Review policy

When `.github/workflows/pendulum.yml` on the default branch sets `PENDULUM_REVIEW_POLICY: safety-only`, give every comment (the foundation pass's too) a `class` and a one-sentence `reason`. The class is `"blocking"` when the finding is about security, data safety or state safety: an authorization gap, data loss, a duplicate effect, a broken invariant on stored state. It is `"follow-up"` for everything else (a missing case, a test, docs, wording, structure). Only a blocking finding can hold the merge or gets an answer pass; a follow-up one is kept on the Objective's follow-ups list for later work and does not hold the merge. A comment about one of the issue's acceptance entries (one it shows unmet, or one it names) carries that entry's id in `entry` and is blocking whatever else it is about. A comment with no class is taken as blocking. `post-review` writes the class as the comment's first line, as the review job does.

# Posting

`pendulum post-review <pr> <file>` fits each comment to the diff, adds one for each entry judged not met without one, neutralises mentions and markers in the text, and posts one comment-only review with the judgments in its body on the head with the `<!-- pendulum:<issue>:review -->` marker, so the Action's review job does not repeat the pass. It posts nothing from a file with no reviewer JSON or no judgment of the issue's entries; fix the file and run it again.
