# pendulum-file: reference

Detail for the pendulum-file skill. SKILL.md says when to load each section; every rule here is as binding as one there.

## Files on protected paths

Pendulum never pushes a change on a protected path (`.github/` with its workflows and issue forms, `CODEOWNERS`, `.agents/skills/`, `.claude/`, `.codex/`, the repository's `protected_paths`). When the work needs one, tell the user now, before anything is filed: the run hands that change over in Pendulum's comment on the issue, labelled `pendulum:handover`, for a person to read and apply after the pull request merges with `pendulum handover <issue>`, and the rest lands as usual. Or they land that change themselves first, and the Objective builds on it.

## Issue metadata

Every issue filed in a repository Pendulum runs on, an Objective or not, carries its owner's issue type and exactly one priority label: P0 (drop everything), P1 (next) or P2 (in turn). Read the types with `gh api orgs/OWNER/issue-types --jq '.[].name'`; a user account has none (404), and then none is set. Where the owner's types are Task, Bug and Feature: Feature for an Objective or a new capability, Bug for a defect, Task for maintenance, investigation or measurement. Labels never stand in for a type.

`pendulum file-issue` refuses an issue lacking either, writing nothing, and checks that GitHub holds both once filed; `pendulum file-plan` refuses a plan entry lacking either. `pendulum status` lists the open issues missing one (Missing type or priority). To fix an existing issue: `gh api -X PATCH repos/OWNER/NAME/issues/<issue> -f type=<type>` and `gh issue edit <issue> --repo OWNER/NAME --add-label <P>`.

## Label limits

A label name is at most 50 characters: 35 for the model id of `pendulum:model:<id>`, 26 for that of `pendulum:subagent-model:<id>` and `pendulum:reviewer-model:<id>`. Drop a date suffix to fit.

## Network hosts

An Objective's sandboxes reach GitHub, the npm and Yarn registries and the hosts the repository allows for every Objective. When the work needs one more (a model hub, a vendor's API), offer a `pendulum:host:<host>` label per host (`pendulum:host:huggingface.co`, or `pendulum:host:*.hf.co` for subdomains): it opens that host to this Objective's sandboxes alone, and counts only when someone who can push applies it. A host name only: no scheme, port, path, IP address or `localhost`, and at most 36 characters. `*.` is refused over a top-level name (`*.com`) and over any name the Public Suffix List holds as a public suffix, or holds one below (`*.co.uk`, `*.github.io`, `*.amazonaws.com`). The check is on the name alone: a name that resolves to a loopback or link-local address is not refused. Offer the narrowest host the work needs.

## Sizing

The unit is one outcome that merges on its own and that one review pass can judge, however many lines it takes. The draft is several Objectives when:

- its acceptance entries cover outcomes that stand apart, such as a new capability and each place that adopts it;
- its entries need different kinds of proof, or a different maintainer step;
- the title needs an "and";
- its parts could merge in any order, or each would be useful alone;
- the worker would have to split it into sequential PRs.

Parts of one Objective run one after another, one PR at a time, and whatever waits on the Objective waits on every part. Separate Objectives run side by side unless one blocks another. The worker's own split into sequential PRs is the fallback for what the author could not foresee, not the plan.

To split it:

1. Cut it so parts can run side by side: the shared piece (a contract, fixture, harness or shared state) first, then one Objective per independent adopter. Block each only by the inputs its own work consumes, never by the story's order or by what an integration entry names. An entry saying X reaches every part becomes an early shared piece holding X (its state or contract), plus a "responds to X" entry on each part that consumes it. Start the longest parts as early as their inputs allow: they set when the set finishes. Within a wave, list the longest part first: the dispatcher starts ready Objectives by priority, then issue number, up to the concurrency limit, and file-plan files in plan order.
2. Write each part as SKILL.md writes an Objective. Each documents its interface in its own module: none grows AGENTS.md, CLAUDE.md or another file every part would edit (AGENTS.md keeps rules, commands and pointers to other docs), or side-by-side parts conflict on its prose. A root file several parts need (the package manifest, test config) is created by exactly one Objective the others are blocked by: two side-by-side parts that each create it conflict. Each must be doable from the default branch once its blockers have merged.
3. Show the whole set: titles, bodies, blockers and the order they will run in. Write nothing until the user says yes to the set.
4. Create every part with both `pendulum:objective` and `pendulum:draft`, add each dependency (Blocking Objectives), then start the ones the user wants started. Never start a part before its dependency is recorded.

**A started Objective found too big.** Narrow it to its first part. Add `pendulum:draft`. Rewrite the body to that part, with your decision on any open Question in it, and file the rest as blocked drafts, showing the user the new text and the set and saving only on a yes (Refine a draft). Then run `pendulum resume <issue> --repo OWNER/NAME`; it refuses while a stage still runs or the PR is in the merge queue, so run it again once they have settled. A resume is an activation, so the next work stage plans again from the new text and keeps the branch and PR. Answering a Question does not narrow it: comments are never edits, so the plan keeps its later parts.

## Blocking Objectives

When the work must follow another Objective `<N>`, record the GitHub issue dependency while Draft is on. The dispatcher reads only that dependency, never a `Blocked by #N` line. In this order:

1. Create the issue with both `pendulum:objective` and `pendulum:draft`.
2. Add the dependency: `gh api -X POST repos/OWNER/NAME/issues/<new>/dependencies/blocked_by -F issue_id=$(gh api repos/OWNER/NAME/issues/<N> --jq .id)`.
3. Check it: `gh api repos/OWNER/NAME/issues/<new>/dependencies/blocked_by --jq '.[].number'` prints `<N>`. If not, stop and say so.
4. To start it, follow Start a draft. Keep both labels while the user wants it held.

For a plan of many Objectives (a PRD broken down), write it as the JSON `pendulum file-plan` takes (`pendulum file-plan --help`); for long bodies give each entry a `bodyFile` (a Markdown file next to the plan, with `## Goal` and `## Acceptance`, and no zone line) in place of its goal, acceptance, context and files. Run `pendulum file-plan <plan.json> --check` (writes nothing) and fix each problem it names by file, line and section until it passes. It also prints the plan's waves, each in plan order (the start order when priorities are equal), and its longest chain: check that each edge on that chain is an input the later Objective's work consumes. Show the user the plan, and on a yes run `pendulum file-plan <plan.json>`, then `--release` when they want it started; with `--json`, each result's `next` holds the exact command.

The dispatcher then starts it only once `<N>` is closed.

## The draft label

When GitHub says `pendulum:draft` does not exist, create it, then run the draft's command again: `gh label create pendulum:draft --repo OWNER/NAME --color D4C5F9 --description "A draft Objective: Pendulum never runs it while this label is on"`.

## Harness and models

When the user wants another harness or model than the workflow's for this Objective, offer one label per kind: `pendulum:harness:claude`, `codex` or `copilot`; `pendulum:model:<id>` (worker); `pendulum:subagent-model:<id>`; `pendulum:reviewer-model:<id>`; `pendulum:reviewer-harness:claude`, `codex` or `copilot` (the reviewer's calls only; by default Codex on a ChatGPT login, never an API key; a reviewer model label with no reviewer harness label or setting reviews on the work harness, so name both to review on another harness's model). A cheaper worker suits a small, bounded change, the strongest one trust, money or concurrency. Claude Code runs `claude-` models, Codex those in `<plugin root>/scripts/lib/codex-prices.json`; no provider prefix. Label names have length limits (Label limits).

## Refine a draft

A draft lives on GitHub, not in this chat: Pendulum never runs an issue with `pendulum:draft` on it, so edit it freely. Once an Objective has been released from Draft, an edit before its first plan is used by the run. After that, a typo, formatting or wording-only edit keeps the plan. Any other edit Blocks the Objective at its next stage. A resume (`pendulum resume <issue>`) plans again from the new text ([Edit an Objective](https://github.com/clockgrove/pendulum/blob/v1.0.0-rc.1/docs/USAGE.md#edit-an-objective)). Say so before going on, and offer to make it a draft again first: `gh issue edit <issue> --repo OWNER/NAME --add-label pendulum:draft`, which stops a running stage (a missing label: The draft label).

Refine it as SKILL.md writes an Objective: the title, `## Goal`, `## Acceptance`, `## Context`, and its checks. Change only what you discussed. Then show the whole new title and body, and say what changed. Write nothing to GitHub without a yes; on a no, keep discussing or leave the issue as it is. On a yes:

1. Read the issue again. When its title or body changed on GitHub since you loaded it, show that change and ask which text to keep.
2. Check that `gh api repos/OWNER/NAME --jq .permissions.push` prints `true`: whoever saves the body becomes its last editor, and whoever changes the title its latest renamer, and Pendulum acts on an issue only when both can push. Otherwise say a maintainer has to save it.
3. Write the body to a temporary file, run `gh issue edit <issue> --repo OWNER/NAME --title "<title>" --body-file <file>`, and delete the file. If a managed draft lacks `pendulum:objective`, verify Draft is still on before restoring its Objective label. Leave Draft on when saving a draft.

Then offer the next step: keep working on it, leave it as a draft, or start it (Start a draft).

## Start a draft

`pendulum:objective` stays on the issue as its identity. Removing `pendulum:draft` queues it for the dispatcher. Confirm before releasing the hold because processing spends model budget.

**Check the issue.** An Objective without Draft is already released to its configured route. Check dependencies and follow its dispatcher or existing run. Use pendulum-status for a Blocked one or a Question. A draft or unlabelled issue without a goal or acceptance entries needs refinement first (SKILL.md). When Draft was applied to stop work, wait for the old stage to exit and the PR to leave the merge queue before removing it.

Read open dependencies with `gh api --paginate repos/OWNER/NAME/issues/<issue>/dependencies/blocked_by --jq '.[] | select(.state == "open") | .number'`. On a GitHub host without issue dependencies, use the body fallback described under Blocking Objectives. If the read fails, report that readiness is unknown. Report any open dependency as a queue condition and preserve the link.

**Check trust.** Pendulum acts on an issue only when its author, its last editor once the body was edited, and whoever made the latest rename once the title was renamed, is a person who can push to the repository or a maintainer the workflow names (`PENDULUM_NOTIFY` or `PENDULUM_MAINTAINERS` in `.github/workflows/pendulum.yml`, as `login#id`). Otherwise the run Blocks before any model reads the text, so check first:

1. `gh api graphql -f query='query($o:String!,$n:String!,$i:Int!){repository(owner:$o,name:$n){issue(number:$i){lastEditedAt author{__typename login} editor{__typename login} title timelineItems(itemTypes:[RENAMED_TITLE_EVENT],last:1){nodes{...on RenamedTitleEvent{actor{__typename login} currentTitle}}}}}}' -f o=OWNER -f n=NAME -F i=<issue>`. The body was edited when `lastEditedAt` or `editor` is set; then the editor counts too, and an editor that reads as null (a deleted account) fails. The title was renamed when `timelineItems` has a node; then its actor counts too, and one that reads as null, or a `currentTitle` other than `title`, fails.
2. Each one counted must have `__typename` `User`: an App or bot never vouches.
3. For each login, `gh api repos/OWNER/NAME/collaborators/<login>/permission --jq '.permission + " " + .role_name'` must show `admin`, `maintain` or `write`, or the login is one of the workflow's maintainers.

When a check fails, or a login cannot be read, do not start it. Say who and why: an author who fails means a person who can push files it again as a new issue; a last editor who fails means a person who can push reads the body and saves it, becoming its last editor; a renamer who fails means a person who can push reads the title and changes it (the same title records no rename).

**Ask.** Show the issue, labels, dependencies and people the trust check read. Explain that removing Draft queues the Objective for its configured dispatcher, subject to dependency and capacity checks. Confirm the start if the user has not already approved this exact issue and its start.

**Start it.** For an unlabelled issue or a draft missing `pendulum:objective`, add `pendulum:draft` if absent and verify it before adding `pendulum:objective`. Verify both labels before starting. Apply any approved route or dependency updates while Draft is on. Run `gh issue edit <issue> --repo OWNER/NAME --remove-label pendulum:draft`. Print its URL and observed state as described in SKILL.md.
