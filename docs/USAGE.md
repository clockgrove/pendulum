# Using Pendulum

How to have an Objective written, follow it, and act on its Blocks and Questions. [INSTALL.md](INSTALL.md) covers setup.

## Glossary

- **Objective:** a GitHub issue labelled `pendulum:objective`. Its text is the whole specification.
- **Draft:** an Objective held by `pendulum:draft`. Add it to hold or stop; remove it to start.
- **Harness:** the coding agent that runs the model: Claude Code, Codex or GitHub Copilot CLI.
- **Stage:** one job of a run. The work stage plans, builds and delivers the PR. The review stage runs the reviewer, then the worker answers its comments. `max_usd` caps each stage's reported spend; one that reported none is a run of unknown cost, outside the cap.
- **Route:** where a stage runs: GitHub Actions (the default), local mode, or a cloud sandbox. Every route keeps state in GitHub.
- **Dispatcher:** starts ready Objectives up to `max_concurrent`, follows running ones and tends merges. On Actions it is the `dispatch` job; locally, `pendulum serve`.
- **Tick:** one dispatcher pass. Actions ticks on events, with a ten-minute backstop. `pendulum serve` ticks every 30 seconds, sooner when a stage ends or work can start.
- **Local loop:** `pendulum serve` in your clone, running Objectives labelled `pendulum:local` (all with `--all`) on your machine ([LOCAL.md](LOCAL.md)).
- **Task card:** the worker's brief: the issue, budget, skills in order, validation commands and protected paths.
- **Decider:** a model Pendulum asks one structured question, such as whether a red check is flaky. `decision_route` picks it: the Vercel AI Gateway or OpenRouter, the stage's own harness, or none ([ADAPTERS.md](ADAPTERS.md), Decision model).
- **Blocked:** Pendulum could not finish; the issue gets the reason and `pendulum:blocked`.
- **Question:** the work needs a decision that should be yours. The issue gets `pendulum:question`.
- **Hand-over:** a protected-path change, posted on the issue for you to apply.
- **Walk-away:** an Objective that merged with no human input after its first activation ([bench/README.md](../bench/README.md)).

## Write an Objective

Your coding agent writes it with you: say "File a Pendulum Objective: ..." (the pendulum-file skill). It files and starts on your yes. Before several start, a fresh agent checks them against the code.

An Objective is one outcome, a feature, bug or task, useful alone. Small changes in the same code go together; a trivial fix is better as a direct PR. Its rules:

- **It states the goal and the acceptance entries,** listed under a heading exactly `Acceptance`, at any level. Lists under sub-headings count too, so out-of-scope notes go elsewhere. The reviewer judges each entry, citing its line. Without the heading, it derives entries from the text.
- **Filed with `pendulum:objective` and `pendulum:draft`.**
- **Its order after another issue** is a GitHub issue dependency (blocked by), never a `Blocked by #N` body line. It starts once its blockers close, or early on its last open blocker's ready, green PR: its own PR, a draft naming that one, is rebased and reviewed after the blocker closes, and the finish card gives the time run early beside the rebase's cost. One added after the start stops it as Draft does until all close; it then goes on from its PR. Where Pendulum cannot read dependencies, nothing starts; doctor's `issue dependencies` row names the fix.
- **It holds your decisions.** Otherwise the worker takes the simplest reading and records it as an assumption.
- **Whoever wrote it can push.** Its author, last editor and latest title renamer must each be able to push, or be maintainers the workflow names. Otherwise the run Blocks before any model reads it. The author is checked every run, so another person's issue needs refiling.
- **It keeps to one repository** ([Questions before any code](#questions-before-any-code)).
- **To run locally,** it is labelled `pendulum:local`. With no Action running Objectives, `pendulum serve` takes and labels every one ([LOCAL.md](LOCAL.md), Routing).

```markdown
## Goal

`mytool list` can print its records as JSON. Scripts can then use them without parsing the table.

## Acceptance

- `mytool list --format json` prints a JSON array with one object per record, holding the fields the table shows, and exits 0.
- `mytool list` and `mytool list --format table` print the table as before.
- An unknown format exits 2 with an error that names the accepted values.
- The README documents the option.

## Context

- No new dependencies.
```

Ready Objectives start `P0` first, then open PRs and paused stages, then new ones, each by priority (theirs or that of work waiting for them; a project's comparison first, early starts last), up to `max_concurrent`. One started with `gh workflow run pendulum.yml -f issue=<number>` runs past it. A split plan lands as sequential PRs, up to `max_parts` (6 by default).

### Split Objectives and the plan ledger

The plan comment ends with the plan ledger: each checklist item with an id, the acceptance entries it serves, and the PR that delivered it, `open`, or dropped with a reason. Each work stage's PR claims its items; only its merge books them. The ledger, never the worker, says what is left:

- **Merged with items open:** the PR says `Refs #N`, the issue stays open, and the next part starts from the default branch.
- **Merged with nothing open:** the PR says `Closes #N`, and the Objective is Done.
- **Review:** the reviewer judges the items the PR claims. An acceptance entry that only later items serve is deferred, not "not met".
- **Revisions:** a later part may add items or drop open ones with a reason; booked items never change. The ledger lists each revision.
- **Blocks at the exit:** a malformed plan, an item that serves no entry, an entry no item serves or no proof states, a proof naming an unlisted command or check, or a claim empty or naming an unknown or booked item.
- **No ledger** (none on its plan comment): the Objective Blocks. Restart it (`pendulum:restart`) to plan it again; the new plan marks work merged PRs delivered as done, and Pendulum checks each.
- **A blocked part you merge by hand** books what its exit claimed; whatever is left goes to the next part.

### Projects

Several Objectives that deliver one goal are a project. Its parent is an Objective of the same repository (a plain tracking issue is none): the others are its sub-issues, and its acceptance entries list what the whole must do. Filing says it: `file-issue --parent NUMBER|none`, a plan's `parent` or `separate`.

- **Compare:** the parent's first stage compares list and goal: a reader that sees the goal and not the list makes its own, on the reviewer's model (and harness, locally). What the goal asks and nothing builds is one Question (not what another open parent lists, nor a rule with nothing to build); an answer brings the compare again. Unstarted sub-issues wait for it while the parent can run. A Blocked-by between a parent and its own sub-issue is removed.
- **Lines:** those the parent assigns are judged in the sub-issue's review. Work beyond the sub-issue's own entries returns to the project. Defects still hold the sub-issue. The project's own run builds what is left. `pendulum status` lists gaps.
- **Deletions:** a sub-issue whose PR deletes a file an open line of its parent needs is blocked by the open sibling delivering the line. With none, a review finding: keep the file; take the line out and say so on the parent; or file an Objective for it and mark the PR ready once the parent's compare names it. Edits and moves never are. A compared project's first PR deleting files is listed again: anything unasked is a finding.
- **Removals:** every review names removed behaviour; an unasked loss is a finding.
- **Speed:** tuned last, by one Objective that improves one measured number.
- **Prove the whole:** when all sub-issues close, the parent proves every line. Adding a sub-issue prompts another comparison, which builds nothing. Only removing a line drops it.

Objectives linked by dependencies, with no parent, are read together once; nothing waits or asks. If they serve one goal, a comment drafts the parent to file with them as sub-issues; `pendulum status` shows it.

## Choose the harness and models

A label overrides the workflow's setting, which doctor lists, for its Objective alone.

| Label | Overrides |
| --- | --- |
| `pendulum:harness:<name>`: `claude`, `codex` or `copilot` | `PENDULUM_HARNESS`. Models no label names become that harness's own defaults. |
| `pendulum:model:<id>` | `PENDULUM_MODEL`: the worker and its fix and answer passes. |
| `pendulum:subagent-model:<id>` | `PENDULUM_SUBAGENT_MODEL`: the implementer sub-agents. |
| `pendulum:reviewer-model:<id>` | `PENDULUM_REVIEWER_MODEL`: the reviewer, on the work harness unless one is named. |
| `pendulum:reviewer-harness:<name>` | `PENDULUM_REVIEWER_HARNESS`: the reviewer, on that harness's models. Default: the work's, except Codex given a ChatGPT login (never an API key) and no reviewer model or effort. |

- **Apply them when you file,** beside `pendulum:draft`; `gh label create <name>` makes one.
- **Who applied a label counts.** Pendulum acts on a label only when its last applier can push or is a maintainer the workflow names (anyone with triage access can apply labels); otherwise the Objective Blocks before any spend. The same rule covers removing Draft or `pendulum:merge-hold` and applying `pendulum:restart` or `pendulum:review-trigger`; no other bot or App can.
- **A choice it cannot run Blocks before any spend:** two labels of one kind, an unknown harness, or a model the harness cannot run. Claude Code takes any id; a sub-agent model it refuses Blocks when that sub-agent starts. Codex runs only models priced in `plugin/scripts/lib/codex-prices.json`, because `max_usd` needs a price. For Copilot, only the id's form is checked.
- **GitHub caps a label at 50 characters,** leaving 35 for an id after `pendulum:model:` and 26 after the other model prefixes. Drop the date suffix, or make the model the repository default.
- **Every route honours it.** A harness lacking its secret on Actions, or its CLI and sandbox locally, Blocks. `/pendulum:pendulum-run --here` uses your session's harness and model, whatever the labels say.
- **A manual run's `harness` input** (`gh workflow run pendulum.yml -f issue=<number> -f harness=codex`) overrides the default; a harness label wins.
- **After the plan,** adding, removing or changing one is an edit: the next stage Blocks ([Edit an Objective](#edit-an-objective)). Before it, removing one restores the default.
- **What ran:** the progress comment's harness line, the usage record's `ran` and the scorecard's Harness column.
- **`pendulum:account:<name>`** moves an Objective to another account of its harness, one the machine ([LOCAL.md](LOCAL.md), Accounts) or the workflow ([INSTALL.md](INSTALL.md#several-accounts)) declares. It is trusted like the labels above but is not an edit.

## Ask for a foundation review

Label an Objective `pendulum:foundation` when later work builds on what it adds: a shared type, schema, error table, command registry, file format or test fixture. Its review runs a second reviewer call, the foundation pass.

- **It checks** each shared contract the diff changes against its callers: every value it produces is handled, every caller matches it, and a shared fixture keeps tests off the real home directory.
- **One review:** it runs beside the usual pass, and one answer pass answers both.
- **Its call is within `max_usd`.** Without budget or time left, the stage Blocks before it. A failed call is retried once, then Blocks.
- **It is trusted like the harness labels** and is not an edit. Added after a review, it runs alone at the next review stage (re-apply `pendulum:review-trigger` to start one now). A PR already waiting to merge merges on its earlier review.

## Open a network host for one Objective

Sandboxes reach GitHub, the npm and Yarn registries and the repository's `allowed_domains` (`PENDULUM_LOCAL_DOMAINS` in local mode). Open more for one Objective, on every route and stage, with a `pendulum:host:<host>` label each.

- **Who applied it counts,** as for a model label.
- **A host name only:** `example.com`, or `*.` and a name. No scheme, port, path, IP address or `localhost`. A label holds 36 characters of host; a longer one goes in the repository setting.
- **The check is on the name alone.** `*.` is refused over a public suffix (`*.co.uk`, `*.github.io`) or a top-level name; a name resolving to a loopback or link-local address is not. In local mode, anyone who can push can open a host from your machine.
- **See them** on the progress comment's Network line, the usage record's `ran.hosts` and doctor's `objective hosts`.

## Run an experiment

Tag each Objective with its arm, such as `pendulum:experiment:sonnet`. `pendulum report --compare sonnet,opus` shows the arms side by side ([REPORT.md](REPORT.md#compare-two-arms)).

- **The label only tags** and is never an edit; set the arm's model or setting yourself.
- **Who applied it counts,** as for a model label; the report lists untrusted ones outside the arm.
- **A name** is letters, digits, `.`, `_` and `-`, up to 30 characters. An Objective with both arms' labels is in neither.

## What you see on the issue

The progress card folds earlier stages below the current one. Blocked and Question notices link to it.

<img src="../assets/screenshots/objective-progress.png" width="720" alt="Pendulum’s plan, ledger and stage progress.">

- **Headline:** the state (⏳ running, ✅ delivered, ⛔ Blocked, ❓ Question, ⏸️ paused or waiting, ⏹️ stopped), stage, PR, elapsed time and cost. The second line says how dollars are billed (subscription at API prices, API key, or Copilot AI credits) and counts runs of unknown cost, never $0. A finish card also names your worker key's relayed spend.
- **Next steps** when blocked, paused or waiting for you.
- **Step table:** time and cost per step (×N for repeats, `—` without AI). **Now** shows idle GitHub waits, their cause, start and known reset. One row totals them.
- **Totals** and a folded timeline at the end.
- **Run details** (collapsed): each role's model and effort, session, the reviewer's re-check verdicts, the unknown-cost runs, and the **Full log**.
- **Times** are in the Objective's zone ([INSTALL.md](INSTALL.md#time-zone)).

Pendulum checks after at least 30 minutes of silence, sometimes nearly an hour.

- **Install, setup, validation and open harness commands** stop as hung only if their processes show no CPU or I/O progress. Waiting solely on database queries, another process's lock, Docker or remote builds counts as idle. Unreadable runs continue. Hung commands fail.
- **Without open commands**, silence signals a hang on Claude Code and Copilot. Codex detects stalls itself. Pendulum retries hung harnesses once.

State labels (`pendulum:running`, `pendulum:in-review`, `pendulum:blocked`, `pendulum:question`, and `pendulum:waiting` with `pendulum:after:<N>` and a comment per open blocker) and the board show the state. `pendulum:active` marks running stages. A comparison carries no status label. Pendulum reads state from the issue, PR and records; only the Action counts `pendulum:local` toward `max_concurrent`.

| Status | Labels |
|---|---|
| Working (green) | `pendulum:building`, `pendulum:fixing`, `pendulum:reviewing` |
| Waiting (yellow) | `pendulum:queued`, `pendulum:review-queued`, `pendulum:fix-queued`, `pendulum:conflict` (another PR first), `pendulum:checks`, `pendulum:merging`, `pendulum:built-ahead` |
| Needs a person (orange) | `pendulum:needs-person` (merge it or settle its hold), `pendulum:paused`, `pendulum:question`, `pendulum:blocked` |

## An Objective's lifecycle

- **Draft.** File with both labels, even to start at once. A `waiting:<reason>` label (`--waiting`, filing or stopping) says why; starting removes it.
- **Start.** `pendulum start <issue>` checks who wrote it, then removes `pendulum:draft` (`--check` writes nothing); removing it by hand starts unchecked. It starts at the next tick with capacity.
- **Edit.** Free until the first work stage reads the issue; after the plan, see [Edit an Objective](#edit-an-objective).
- **Restart.** `pendulum restart <issue>` names what it discards, then applies `pendulum:restart` to start over from the issue's current text, in any state. A running stage stops first. The dispatcher records the discards, deletes `pendulum/<issue>`, closes the earlier PR, and queues it from the default branch. `gh api repos/OWNER/NAME/git/refs -f ref=refs/heads/pendulum/<issue>-before-restart -f sha=<sha>` keeps the recorded commits. Earlier comments don't feed the new run. If a ruleset protects the branch, it Blocks and discards nothing. A held Objective's restart waits for Draft's removal.
- **Stop.** `pendulum stop <issue>` adds `pendulum:draft`; closing the issue stops it too.
  - **Running:** the stage reads its issue each minute, records its spend and exits, normally within two, with `exit: stopped`. Its PR becomes a draft; its card returns to Queued. A dead stage's is tidied ten minutes later.
  - **In review, idle:** the next tick takes the PR out of the merge queue and makes it a draft.
  - **Queued, Blocked or Question:** Draft holds it at once.
  - **Everything:** run `gh workflow disable pendulum.yml` and cancel its runs in Actions. Stop `pendulum serve` with Ctrl-C, cloud sandboxes in Vercel.
- **Resume.** Fix the cause, then `pendulum resume <issue>`, which refuses while a stage runs (on GitHub: add `pendulum:draft` if absent, then remove it). Work goes on from its PR, in review if possible.
- **Close.** Done: the state label comes off, any open PR becomes a draft, the card moves to Done.

## Edit an Objective

The first work stage plans from the title, body, and harness, model and host labels as they are when it starts. A later edit does not reach the run halfway:

- **The stage running when you edit finishes on the text it read.** The next stage asks the decider whether the edit changes what must be built.
- **A wording-only edit** keeps the plan and code; the progress comment says `edit judged wording-only by <decider> (<confidence>); plan kept`.
- **Any other edit Blocks,** and any PR becomes a draft and leaves the merge queue. So does an edit with no decider to judge it, and any harness, model or host label change. Line endings and trailing spaces are no edit.
- **To continue from the new text,** `pendulum resume <issue>` plans again on the same branch and PR. A manual run Blocks until then.
- **Comments are not edits;** an answer or a recorded decision keeps the plan.
- **An unread comment holds the merge.** A comment by someone who can push that no pass has read holds a reviewed PR until the review stage applies it. If the decider reads each as asking nothing (thanks, an approval), the PR merges. A review requesting changes always holds it.
- **An editor or renamer who cannot push** Blocks the run. Someone who can push saves the body or changes the title, then resumes.

## Blocked and Question

Two states need you; neither holds up the queue.

- **Blocked:** the issue comment gives the reason, the fix, and whether to resume or restart. The card moves to Blocked; any PR becomes a draft.
- **Question:** the work needs a choice that changes a public contract, contradicts a recorded decision, grants new access, or leaves an entry partly undelivered. The worker takes the simplest reading, finishes the rest, and asks in the draft PR. Plan-time Questions come on the issue ([below](#questions-before-any-code)).

Then:

- **Blocked:** fix what the comment names, then `pendulum resume`. A failed setup or install's Block resumes once those settings change; a never-started harness's or unjudged fix's, once per version. Restart only to redo work: it discards the PR, review and commits. Quoted output lists red required checks first.
- **A work pass blocked with no cause** (no commit, plan item, question or host) gets one fresh session first.
- **Red checks a fix pass could not change:** one fresh worker session gets the failing output, once per head, when `max_usd` and time allow. A Block naming both passes: fix the branch, then resume.
- **A red the default branch shares** waits for it, with no Block; so, told once, does a red outside the change that a sibling shares or a fix pass on its files leaves.
- **Lost to the network:** a pass cut off from its provider reruns at most twice. With its exit record written, green validation on an open PR delivers its work; else it Blocks (`outage`). On Actions and the cloud sandbox, a stage whose runner lost its network, could not install sandbox tools or vanished is relaunched, at most twice per start, then Blocks; one start can spend three times `max_usd`. A stage cancelled on Actions Blocks without relaunch. A work job failing before Pendulum's first step is relaunched once, then Blocks (`setup`). Local mode pauses and resumes instead.
- **Question on the PR:** comment the decision on the issue or PR, then mark the PR ready. The review job applies it; with no answer since the question, the PR returns to a Question.
- **Question on the issue:** comment there; the next tick requeues it with your answer.
- **The answer check:** a decider reads whether your comments decide the Question. "I'll look tomorrow" leaves it open; Pendulum says so once. With no decider, any comment resumes it. `pendulum resume` resumes it unjudged.

A comment counts only when its author has write access or is a maintainer the workflow names (`notify`, `maintainers`).

`pendulum wait` prints one JSON line per Objective that Blocked, asked a Question, went In review, merged, closed, stalled (nothing takes it on) or held (`daily_usd`), within 30 seconds, on every route ([LOCAL.md](LOCAL.md#run-it)); `pendulum status` shows stalls too.

## Pendulum merges on its own

Code lands with no human read. The gate is your CI's checks on the reviewed head and the integrated commit, the comment-only reviewer pass (acceptance, `AGENTS.md`, `CLAUDE.md` and `REVIEW.md` rules, engineering defects), and any merge queue's re-run. With no required check, a reviewed PR Blocks instead of merging. `PENDULUM_AUTO_MERGE: false` leaves ready PRs for a person.

- **Test proof (local route, not `--here`):** beside the reviewer, changed acceptance tests run on the starting commit. A new behaviour's passing is a finding. A runner's test code could read the reviewer's credential.
- **On Actions, review waits for work’s final spend write** and can overlap CI. The answer pass starts when the review posts. It handles failures known then. Later failures get a fix pass.
- **A red merge-queue run caused by the PR** gets a fix pass before any Block, and more while each makes progress, so CI can run the full suite only there. Without a decider, one neither GitHub's nor the default branch's gets it too.
- **A flaky or unreadable queue red** is enqueued again once. The same failure after its fix pass Blocks, naming the job and its first failing line.
- **Hold a ready PR** with `pendulum:merge-hold` on the Objective or its PR: it stays out of the merge queue (a queued one comes out) while other passes go on. A writer's removal enqueues it next pass. A PR you dequeue by hand stays out until re-enqueued or a new head is pushed.
- **Push to an Objective's branch anytime.** A stage takes your push as the head, carrying its commits onto it; one that conflicts gets a pass to redo it. If it cannot run or ends early, the stage Blocks, naming where the commit is kept.
- **A red default branch holds merges:** an open issue with a `PENDULUM_RED_LABELS` label holds every PR that, like its Objective, neither closes nor cites it (Pendulum's or a writer's citation), until it closes.
- **A red default branch starts its fix:** an open issue with a `PENDULUM_RED_FIX_LABELS` label, opened, last edited and labelled by GitHub Actions or a writer, gets a P0 Objective unless taken (an assignee, or an open Objective or PR citing it). One is open at a time, naming every such issue. Each gets one try until reopened; doctor's `red fixes` row names those left.

### Review policy

`PENDULUM_REVIEW_POLICY: all` (the default): every finding holds the merge until settled, within two more answer rounds in the stage's time and dollars. Settled means fixed, declined with a reason the re-check accepts (not real, or a preference), answered by an acceptance entry, rule, maintainer's decision or open later plan item, or resolved by a person. One unsettled after the last round, or a thread opened while the PR waits to merge and open after its round, holds the merge with a Question on the PR: answer in a comment and mark the PR ready to get the rounds back. A decider reads the answer's commits with its re-check verdicts; only files it doubts (beyond the findings, or under its confidence floor) get a second review, in-stage while time and dollars allow.

`PENDULUM_REVIEW_POLICY: safety-only` gives one review round and one answer round. Set it in the workflow's `env:` block or as `review_policy` under `with:`, never as a repository variable: it gates a merge.

- **The reviewer raises only** security, data safety and state safety findings (an authorization gap, data loss, a duplicate effect, a broken invariant on stored state) and unmet acceptance entries.
- **Every finding raised,** a third-party reviewer's included, is settled on its PR as under `all`.
- **The answer pass's commits get no second review** unless they touch a file a finding was raised on.

## The finish card

A run's end posts one text-only summary on the issue:

- **Headline:** how it ended (✅ merged, ⛔ Blocked, ❓ Question, ⏹️ closed without merging), how long it worked and waited, and its cost. The next lines give the PRs, what the dollars are, runs of unknown cost, and time waited per cause (another issue, a usage limit, an outage, you).
- **A Blocked card** adds what to do; **a Question card** adds the question and how to answer.
- **Body** includes the timeline, stages, [time breakdown](REPORT.md#where-an-objectives-time-went), spending and Run details.
- **A hidden summary line** under its marker, which `pendulum report` reads ([REPORT.md](REPORT.md#the-finish-cards-summary)).

<img src="../assets/screenshots/objective-finish-card.png" width="720" alt="A merged Objective's finish card: headline, timeline chart, stage table, time breakdown.">

On Actions and the cloud sandbox, the merged PR's body gets the card's headline; a local loop does not.

**One card per Objective.** Each new ending replaces it until merge. For closed Objectives the local loop writes it for `pendulum:local`, the Action otherwise. No stage or PR means no card.

**Every figure comes from a record, never an estimate.** The card trusts only Pendulum's own markers: its login on this route, or its App matched by id (`app_id`, or `PENDULUM_LOCAL_APP_ID`). Anyone else's stage comment, a writer's or another App's, is a run of unknown cost, and the total says "+ unknown".

- **Clock:** from the first activation (usually Draft's removal) to the merge, Block, Question or close.
- **Waits** include time back in Draft. Blocks, Questions and pauses (usage, outage, memory pressure) count until work resumes. Repeated [stage memory overflows](LOCAL.md#one-machine-one-budget) Block. Before work, dependencies count until closed or removed. Overlaps count once, unrecorded gaps never.
- **Stage time** includes harness activity and the three slowest commands. Local checks compare wall time, CPU and peak memory with the previous merge's matching full run on the same machine type. Whole reruns after fixes count. Single tests and path checks stay separate.
- **Stage names:** "Plan + build" ("Build" with no plan), "Part 2", "Rebase", "Work" or "Review", numbered when repeated. Past 20 rows, consecutive like stages fold into one ("Review ×3").
- **Dollars:** each stage's spend line, else its own run's usage artifact (`pendulum-usage-<issue>`, `-review`), never a fork's; else unknown. Rows round to cents adding up to the total. CI minutes are excluded.
- **Where the money went:** shown for a split Objective, overhead, or an answer or fix pass. One table is what the issue asked for (work, review, answering, fixing CI, AI judge calls); the other, overhead Pendulum caused (rebases after other merges, catch-up passes, reruns after a Block, review stages that only judged answers).
- **The change:** commits, lines and files from the merged PRs. **CI checks:** each check's latest completed run on the commit that gated the merge.

It counts no human actions or added tests.

## Siblings that touch the same files

Every stage resolves conflicts in place and validates the merge. Review includes the resolution. If a clean update would overwrite local edits, the answer pass uses the current checkout. After an answer, the stage judges open findings on the new head. Each new base can get another pass, uncounted toward `rebase_limit`. Adjacent JSON keys and Markdown sections keep both. `pendulum accept-merge` always refuses: no failed merge is kept.

An Objective's known files are its open PR's and plan.json items' `files`; before its plan, none. Two PRs conflict when a trial merge (`git merge-tree`) of both heads clashes.

- **Starting:** every Queued Objective starts as slots allow; a comment names active siblings sharing its files.
- **Review** starts despite conflicts with siblings. Between stages, the dispatcher handles conflicts with the default branch.

### The merge order

With `auto_merge`, Pendulum orders its PRs by priority (P0, P1, P2, none), then first review request.

- **Conflicts** make a finished PR wait only for a sibling ahead that can merge now. A lower priority waits outside the queue for a conflicting P0 that's ready or queued. A send-back waits for active conflicting siblings ahead and any about to merge. An unfinished PR keeps its place and its rebase is uncounted. After `rebase_limit` counted send-backs in 24 hours, Pendulum Blocks.
- **Turns:** if a ruleset requires up-to-date branches with no merge queue, PRs merge singly; the turn-holder gets update-branch when behind.
- **A wait ends** when the sibling merges, Blocks, asks a Question, goes to Draft, restarts, closes, waits on a person or the default branch, pauses, or gets a new head; a merge's wait also when it goes back to work, a rebase's when that sibling's own rebase waits. Never on a timer.
- **Going round:** from Pendulum's second move of a PR's branch onto the default branch (update-branch, its rebase, or a pass's) since its first review, an issue comment, mentioning `notify`, lists each move and what it waited on. Later moves edit it; a merge or close ends it. It holds nothing; `pendulum report` lists it. Without `auto_merge`, update-branch is uncounted.

Without `auto_merge`, send-backs skip the order. Progress comments give each rebase's cost. For Objectives sharing an area, add a dependency or `max_concurrent: 1`.

## Questions before any code

- **Another repository:** the plan needs a change there, or the issue has a `Pendulum-Repository:` line. Split the Objective and resume, or, for a plan's need, comment how to work here alone.
- **A host** a `Needs-Host:` line names, which sandboxes block: [open it](#open-a-network-host-for-one-objective) and resume.
- **An unprovable entry:** its proof runs only after merge, or needs a protected-path change, an unreachable host or tool, or a command the default branch lacks. The stage runs other commands. Rewrite it and resume, or comment where its proof is accepted.

Accepted answers ([answer check](#blocked-and-question)) are recorded, never asked again.

## Changes to protected paths

Pendulum hands over new changes to `.github/`, `CODEOWNERS`, `.agents/skills/`, `.claude/`, `.codex/` and your `protected_paths`. The rest lands.

For default-branch merges with one merge base, Pendulum accepts either side's exact version (including mode) or Git's clean per-file merge without rename detection.

- **Before any code,** a plan's `Needs-Handover:` line gets a comment.
- **The hand-over** is Pendulum's issue comment holding the exact change, labelled `pendulum:handover`; the PR's first line points to it. A binary file, a symlink or a patch over 30,000 characters Blocks the stage.
- **Validation** runs your commands or those in the handed-over `pendulum.yml` with the patch applied. A red or unresolved `uses:` goes to a fix pass (`--here` gives it to you). The comment lists results, unchecked references and any reason for skipping validation, such as a Question, missing Git LFS media or no commands.
- **Owed while labelled, until the default branch holds it:** `pendulum status` lists it and whether it applies; the merged card and `pendulum wait` announce it.
- **Preview** with `pendulum handover <issue>` in a clone. It trusts writers who applied the label or the App named by `--app ID`, `PENDULUM_LOCAL_APP_ID`, then the repository or shared organization variable `PENDULUM_APP_ID`, in that order.
- **Read the diff first.** Workflows run with the repository's secrets, `on: push` ones once pushed. `.github/hooks/`, `.github/copilot/` and `.claude/` or `.codex/` settings run code on any machine whose agent works in a clone. `copilot-instructions.md`, `.github/agents/`, `.github/skills/` and `.agents/skills/` instruct every later AI agent. `CODEOWNERS` and `dependabot.yml` change who reviews and what gets updated. A changed `PENDULUM_VALIDATION`, `PENDULUM_INSTALL` or required-check workflow decides whether this PR passes: check it weakens none.
- **Then** `pendulum handover <issue> --push` commits without a checkout and removes the label. It updates the Objective's open PR or, after merge, opens one from `pendulum-handover/<issue>`.
- **On that branch,** `pendulum.yml`'s install and validation (local mode: setup too) apply to that Objective's stages.
- **A hand-over alone** Blocks the Objective until you apply it and close the issue.
- **On the scorecard,** file the Objective whole; pass the owner step's time as `--owner-minutes <issue>=<minutes>` ([bench/README.md](../bench/README.md), Workflow hand-over).

## Commands

Pendulum's skills ([Agent Skills](https://agentskills.io)) load alike in Claude Code, Codex and Copilot CLI. Ask in plain words, or use the command: `/pendulum:<skill>` in Claude Code, a listed skill in Codex and Copilot.

| Say | Command | What it does |
| --- | --- | --- |
| "Set up Pendulum for this repository." | [`/pendulum:pendulum-setup`](../plugin/skills/pendulum-setup/SKILL.md) | Installs Pendulum step by step, on your yes |
| "Is Pendulum set up correctly here?" | [`/pendulum:pendulum-doctor`](../plugin/skills/pendulum-doctor/SKILL.md) | Checks the repository, settings, credential and runner |
| "File a Pendulum Objective: ...", "Start Pendulum Objective 12." | [`/pendulum:pendulum-file`](../plugin/skills/pendulum-file/SKILL.md) `[issue]` | Writes, refines or starts an Objective, on your yes |
| "Why is Pendulum Objective 12 Blocked?" | [`/pendulum:pendulum-status`](../plugin/skills/pendulum-status/SKILL.md) `[issue]` | Shows each Objective's state and reason |
| "Retry Pendulum Objective 12." | [`/pendulum:pendulum-resume`](../plugin/skills/pendulum-resume/SKILL.md) `<issue>` | Resumes it, or answers its Question, keeping its work, on your yes |
| "Stop Pendulum Objective 12." | [`/pendulum:pendulum-stop`](../plugin/skills/pendulum-stop/SKILL.md) `<issue>` | Adds `pendulum:draft` on your yes |
| "Restart Pendulum Objective 12." | [`/pendulum:pendulum-restart`](../plugin/skills/pendulum-restart/SKILL.md) `<issue>` | Discards its work and starts over, on your yes |
| "Run Pendulum Objective 42 here." | [`/pendulum:pendulum-run`](../plugin/skills/pendulum-run/SKILL.md) `<issue>` | Runs one Objective on this machine |
| "Review Pendulum PR 57." | [`/pendulum:pendulum-review-here`](../plugin/skills/pendulum-review-here/SKILL.md) `<pr>` | Runs the reviewer on one PR in your session |
| "Start the Pendulum local loop." | [`/pendulum:pendulum-serve`](../plugin/skills/pendulum-serve/SKILL.md) | Starts or supervises the local loop |
| "Kick the Pendulum dispatcher." | [`/pendulum:pendulum-kick`](../plugin/skills/pendulum-kick/SKILL.md) `[issue]` | Runs the Action's dispatcher now |
| "Apply the Pendulum hand-over for Objective 12." | [`/pendulum:pendulum-handover`](../plugin/skills/pendulum-handover/SKILL.md) `<issue>` | Shows a hand-over of protected paths; pushes it only on your yes |
| "Show the Pendulum scorecard." | [`/pendulum:pendulum-score`](../plugin/skills/pendulum-score/SKILL.md) | Prints walk-away, quality, operator minutes and cost per Objective |
| "What did Pendulum cost this month?" | [`/pendulum:pendulum-report`](../plugin/skills/pendulum-report/SKILL.md) `[scope]` | Presents `pendulum report --json` as you ask ([REPORT.md](REPORT.md)) |

The worker follows [`pendulum-objective-plan`](../plugin/skills/pendulum-objective-plan/SKILL.md), [`pendulum-implement-split`](../plugin/skills/pendulum-implement-split/SKILL.md), [`pendulum-prove-acceptance`](../plugin/skills/pendulum-prove-acceptance/SKILL.md) and [`pendulum-deliver-pr`](../plugin/skills/pendulum-deliver-pr/SKILL.md), in order; planning also reads [`pendulum-shared-files`](../plugin/skills/pendulum-shared-files/SKILL.md). The reviewer follows [`pendulum-review-pr`](../plugin/skills/pendulum-review-pr/SKILL.md). Stages skip your plugins' skills: commit what they need.

Install Pendulum as a plugin ([Quick start](../README.md#quick-start)): skill-only installers (`npx skills add`, `gh skill install`) copy skills without their scripts.

`/pendulum:pendulum-run --here` and, by default, `/pendulum:pendulum-review-here` run in your session, unsandboxed, as you, outside Pendulum's spending caps.

On the command line, local mode ([LOCAL.md](LOCAL.md#run-it)) has `pendulum serve`, `pendulum run <issue>` and `pendulum review <pr>`. Any route has `pendulum wait`, `status`, `start`, `resume`, `stop`, `restart` and `accept-merge`.
