---
name: pendulum-shared-files
description: "Keep parallel changes out of each other's files. Use when planning or reviewing a change that adds an entry to a file other changes also add to: a list, registry or barrel, a budget or hash file, or a function with a case per feature. Not for resolving a merge conflict you already have."
---

# Shared files

Two parallel changes that edit the same lines cannot both merge: one waits, then rebases and proves again. Most collisions come from a file every change of a kind must add to. Plan so that adding a thing adds files, and edits no place that unrelated work also edits.

## Notice it while planning

For each file the plan edits, ask: would an unrelated change of the same kind edit this place too? Signs:

- You add an entry only so your new thing is known (a list, a registry, a switch, a barrel).
- The entry goes at the end, or where `git log -p` shows other recent changes adding theirs.
- An open pull request changes the same file.

## Choose by what the entry is

| The entry is | Do this | Instead, when |
| --- | --- | --- |
| A fact about one item (a test's tier, a doc's budget) | Put it in the item's own file; readers collect it there. | It is about the whole set: keep one place. |
| One item among many (a handler, a release note) | One file per item in a directory, listed by what the toolchain already has: the test runner's pattern, the bundler's glob. | Nothing can list files where the code runs (a bundle, a Worker): use the next row. |
| A list that must exist | A file holding only the list: one entry per line, sorted by the formatter. A check compares it with the directory. | It only repeats a listing: delete it. |
| Computed from other files | Do not commit it; compute it in the check or build. | A person reviews it or tools need it (a golden, a lockfile): declare it generated (`pendulum-generated` in `.gitattributes`, and Pendulum's `regenerate` command); never merge it by hand. |
| A real order (schema upgrades) | Keep it: the conflict is real. State the order as data; make the rebase one command. | |
| A function or doc with a part per feature | A new feature goes in its own module or page; the old file gets one line. | The parts share unnamed state: name that first, separately. |
| Values people tune | A data file per subject, checked against a schema when read. | It needs logic or types: keep it code. |

Leave alone files that rarely change and edits that are about your feature: two changes to one behaviour should conflict.

## What a split must keep

Git no longer sees the two changes meet, so a check on the merged tree must.

- **Whole-set rules:** ids unique, nothing listed twice or missing, totals within limits.
- **Order:** sort what was found by a stated key, never by file-system order.
- **Types:** where code must handle every item, keep a typed list, so the compiler refuses a missing case.
- **Loading:** read only a fixed repository directory, at build or start; never a path from data or input.

## When open work already touches the shared file

- Do not restructure it in your task: that conflicts with every open change.
- Put your new thing in its own file; make the smallest edit to the shared file, at its sorted place, and name it in the plan.
- To move a list into the items, make readers accept both forms first; remove the list in its own change, after open changes merge.

## Do not

- Add a registry or loader for a set that changes one at a time.
- Use `merge=union` or a merge driver: a hosted merge may ignore them, and a union is often invalid.
- Split a file because it is long. Split where unrelated changes meet.
