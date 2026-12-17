# Using Pendulum

How to write an Objective, follow it, and act on a Block or Question. [INSTALL.md](INSTALL.md) covers setup.

## Glossary

- **Objective:** a GitHub issue labelled `pendulum:objective`. Its text is the whole specification of the work.
- **Draft:** an Objective held by `pendulum:draft`. Add Draft to hold or stop it; remove it to start.
- **Harness:** the coding agent that runs the model: Claude Code, Codex or GitHub Copilot CLI.
- **Stage:** one job of a run. The work stage plans, builds and delivers the PR. The review stage runs the reviewer, then the worker answers its comments. `max_usd` caps each stage's reported spend; a run that never reported its cost is a run of unknown cost, outside the cap.
- **Route:** where a stage runs: GitHub Actions (the default), local mode, or a cloud sandbox. Every route keeps state in GitHub.
- **Dispatcher:** starts ready Objectives in priority order up to `max_concurrent`, follows running ones and tends merges. On Actions it is the `dispatch` job; locally, `pendulum serve`.
- **Tick:** one dispatcher pass. On Actions, ticks run on events, with a ten-minute schedule as backstop. `pendulum serve` ticks every 30 seconds, every two minutes when idle.
- **Local loop:** `pendulum serve` in your clone, running Objectives labelled `pendulum:local` (all with `--all`) on your machine ([LOCAL.md](LOCAL.md)).
- **Task card:** the worker's brief: the issue, budget, skills in order, validation commands and protected paths.
- **Decider:** a model Pendulum asks one structured question, such as whether a red check is flaky. `decision_route` picks it: the Vercel AI Gateway or OpenRouter, the stage's own harness, or none ([ADAPTERS.md](ADAPTERS.md), Decision model).
- **Blocked:** Pendulum could not finish; the issue gets the reason and `pendulum:blocked`.
- **Question:** the work needs a decision that should be yours. The issue gets `pendulum:question`.
- **Hand-over:** a protected-path change, posted on the issue for you to apply.
- **Walk-away:** an Objective that merged with no human input after its first activation ([bench/README.md](../bench/README.md)).

## Write an Objective

An Objective is a feature or an epic, delivered as one or more PRs. A quick fix is better as a direct PR. Ask a session to "File a Pendulum Objective: ..." (the pendulum-file skill), or write the issue yourself:

- **State the goal and the acceptance entries.** List entries under a heading exactly `Acceptance`, at any level. Lists under its sub-headings count too, so put out-of-scope notes elsewhere. The reviewer judges each entry, citing the line that shows it. Without the heading, it derives entries from the text.
- **File it with both `pendulum:objective` and `pendulum:draft`.** Remove Draft when it is ready to queue.
- **Order it after another Objective** with a GitHub issue dependency (blocked by), added before you remove Draft. Only that dependency orders it, never a `Blocked by #N` body line. Where Pendulum cannot read GitHub's issue dependencies, nothing starts; doctor's `issue dependencies` row names the fix.
- **Say what you have decided.** Otherwise the worker takes the simplest reading that meets every entry, recorded as an assumption.
- **File it as someone who can push.** Its author, last editor and latest title renamer must each be able to push, or be maintainers the workflow names. Otherwise the run Blocks before any model reads the text. The author is checked on every run, so another person's issue needs refiling.
- **Keep it to one repository** ([Questions before any code](#questions-before-any-code)).
- **To run it locally,** label it `pendulum:local`. With no Action running Objectives, `pendulum serve` takes every Objective and labels it so ([LOCAL.md](LOCAL.md), Routing).

```markdown
## Goal

`mytool list` can print its records as JSON, so scripts can use them without parsing the table.

## Acceptance

- `mytool list --format json` prints a JSON array with one object per record, holding the fields the table shows, and exits 0.
- `mytool list` and `mytool list --format table` print the table as before.
- An unknown format exits 2 with an error that names the accepted values.
- Tests cover each case, and the README documents the option.

## Context

- No new dependencies.
```

Ready Objectives start by priority (`P0` to `P2`, then lowest issue number), up to `max_concurrent`. One started with `gh workflow run pendulum.yml -f issue=<number>` runs even past that limit. A plan the worker splits into parts is delivered as sequential PRs, one per part, up to `max_parts` (6 by default).

### Split Objectives and the plan ledger

The plan comment ends with the plan ledger: each checklist item with an id, the acceptance entries it serves, and the PR that delivered it, `open`, or dropped with a reason. Each work stage's PR claims the items it delivers; only its merge books them. What is left comes from the ledger, never the worker:

- **Merged with items open:** the PR says `Refs #N`, the issue stays open, and the next part starts from the default branch.
- **Merged with nothing open:** the PR says `Closes #N`, and the Objective is Done.
- **Review:** the reviewer judges the items the PR claims. An acceptance entry that only later items serve is deferred, not "not met".
- **Revisions:** a later part may add items or drop open ones with a reason; booked items never change. The ledger lists each revision.
- **Blocks at the exit:** a malformed plan, an item that serves no entry, an entry no item serves or no proof states, a proof naming an unlisted command or check, or a claim that is empty or names an unknown or booked item.
- **No ledger** (none on its plan comment): the Objective Blocks. Restart it (`pendulum:restart`) to plan it again; the new plan marks work its merged PRs already delivered as done, and Pendulum checks each such PR.
- **A blocked part you merge by hand** books what its exit claimed; whatever is left goes to the next part.

## Choose the harness and models

The workflow's settings below are the repository's defaults, which doctor lists; a label overrides one for its Objective alone.

| Label | Overrides |
| --- | --- |
| `pendulum:harness:<name>`: `claude`, `codex` or `copilot` | `PENDULUM_HARNESS`. Models no label names become that harness's own defaults. |
| `pendulum:model:<id>` | `PENDULUM_MODEL`: the worker and its fix and answer passes. |
| `pendulum:subagent-model:<id>` | `PENDULUM_SUBAGENT_MODEL`: the implementer sub-agents. |
| `pendulum:reviewer-model:<id>` | `PENDULUM_REVIEWER_MODEL`: the reviewer, on the work harness unless one is named. |
| `pendulum:reviewer-harness:<name>` | `PENDULUM_REVIEWER_HARNESS`: the reviewer, on that harness's models. Default: the work's, except Codex given a ChatGPT login (never an API key) and no reviewer model or effort. |

- **Apply them when you file,** beside `pendulum:draft`; `gh label create <name>` makes one.
- **Who applied a label counts.** Pendulum acts on a label only when its last applier can push or is a maintainer the workflow names (anyone with triage access can apply labels); otherwise the Objective Blocks before any spend. The same rule covers removing Draft and applying `pendulum:restart`; bots and Apps can do neither.
- **A choice it cannot run Blocks before any spend:** two labels of one kind, an unknown harness, or a model the harness cannot run. Claude Code takes any id; a sub-agent model it refuses Blocks when that sub-agent starts. Codex runs only models priced in `plugin/scripts/lib/codex-prices.json`, because `max_usd` needs a price. Copilot's catalog cannot be read before a run, so only the id's form is checked.
- **GitHub caps a label at 50 characters,** leaving 35 for an id after `pendulum:model:` and 26 after the other model prefixes. Drop the date suffix, or make the model the repository default.
- **Every route honours it.** A harness lacking its secret on Actions, or its CLI and sandbox locally, Blocks. `/pendulum:pendulum-run --here` uses your session's harness and model, whatever the labels say.
- **A manual run's `harness` input** (`gh workflow run pendulum.yml -f issue=<number> -f harness=codex`) overrides the default; a harness label wins.
- **After the plan,** adding, removing or changing one is an edit: the next stage Blocks ([Edit an Objective](#edit-an-objective)). Before it, removing one restores the default.
- **What ran:** the progress comment's harness line, the usage record's `ran` and the scorecard's Harness column.
- **`pendulum:account:<name>`** moves an Objective to another account of its harness, one the machine ([LOCAL.md](LOCAL.md), Accounts) or the workflow ([INSTALL.md](INSTALL.md#several-accounts)) declares. It is trusted like the labels above but is not an edit.

## Ask for a foundation review

Label an Objective `pendulum:foundation` when later work builds on what it adds: a shared type, schema, error table, command registry, file format or test fixture. Its review runs a second reviewer call, the foundation pass.

- **It checks** each shared contract the diff changes against its callers: every value it produces is handled, every caller matches it, and a shared fixture keeps tests off the real home directory.
- **One review:** its findings join the usual pass's comment-only review, and one answer pass answers them all.
- **It runs beside the usual pass:** the review takes as long as the slower.
- **It costs one more reviewer call,** within `max_usd`. Without budget or time left, the stage Blocks before it. A failed call is retried once, then Blocks.
- **It is trusted like the harness labels** and is not an edit. Added after a review, it runs alone at the next review stage (re-apply `pendulum:review` to start one now). A PR already waiting to merge merges on its earlier review.

## Open a network host for one Objective

Sandboxes reach GitHub, the npm and Yarn registries, and the repository's `allowed_domains` (`PENDULUM_LOCAL_DOMAINS` in local mode). Add one more host for one Objective with `pendulum:host:<host>`, such as `pendulum:host:huggingface.co` or `pendulum:host:*.hf.co`. Use one label per host.

- **It opens the host to this Objective's sandboxes alone,** on every route and stage.
- **Who applied it counts,** as for a model label. An untrusted label Blocks before any spend.
- **A host name only:** `example.com`, or `*.` and a name. No scheme, port, path, IP address or `localhost`. The 50-character label cap leaves 36 for the host; put a longer one in the repository setting.
- **The check is on the name alone.** `*.` is refused over a public suffix (`*.co.uk`, `*.github.io`) or a top-level name; a name resolving to a loopback or link-local address is not. In local mode, anyone who can push can open a host from your machine.
- **Adding, removing or changing one after the plan is an edit.**
- **See them** on the progress comment's Network line, the usage record's `ran.hosts`, and doctor's `objective hosts` line.

## Run an experiment

Tag each Objective with its arm, such as `pendulum:experiment:sonnet` and `pendulum:experiment:opus`. `pendulum report --compare sonnet,opus` shows the arms side by side ([REPORT.md](REPORT.md#compare-two-arms)).

- **The label only tags** and is never an edit; set the arm's model or setting yourself.
- **Who applied it counts,** as for a model label; the report lists untrusted ones outside the arm.
- **A name** is letters, digits, `.`, `_` and `-`, up to 30 characters. An Objective with both arms' labels is in neither.

## What you see on the issue

While a stage runs, its progress comment is edited in place.

<img src="../assets/screenshots/objective-progress.png" width="720" alt="Pendulum's plan comment and ledger, then the work and review progress comments.">

- **Headline:** the state (⏳ running, ✅ delivered, ⛔ Blocked, ❓ Question, ⏸️ paused or waiting, ⏹️ stopped), stage, PR, elapsed time and cost. The second line says what the dollars are (your subscription, at API prices; billed to your API key; or Copilot AI credits, billed to your seat) and counts runs of unknown cost, never shown as $0. A finish card also names what the worker's relayed calls spent on your worker key.
- **What to do:** added for a Blocked, Question, paused or waiting stage.
- **Step table:** each step (Built the change, Validated locally per command, Waited for CI, Fixed CI, Reviewed the change) with time and cost. Consecutive steps of one kind fold into one row (×N); `—` means no AI ran. The last row is the step in progress.
- **At the end:** Other time and Total rows, and a collapsed timeline chart.
- **Run details** (collapsed): each role's model and effort, session, the reviewer's re-check verdicts, the unknown-cost runs, and the **Full log**.
- **Times** are in the Objective's zone ([INSTALL.md](INSTALL.md#time-zone)).

Every 30 minutes Pendulum checks each running harness; one silent for that window is killed as hung, and retried once, only when:

- **a command is open** and no process the harness started used CPU or I/O. A long silent build runs on until the wall clock. Work outside its processes (Docker containers, a remote build) counts as no progress.
- **no command is open** on Claude Code or Copilot, whose model output streams as it arrives. Codex ends a stalled stream itself, so its silence decides nothing.

The state labels (`pendulum:running`, `pendulum:in-review`, `pendulum:blocked`, `pendulum:question`) and the board show the state. Pendulum reads it from the issue, PR and records; only the Action counts a `pendulum:local` Objective's label toward `max_concurrent`. The plan comment is the harness's checklist, ticked as it goes.

## An Objective's lifecycle

- **Draft.** File with both labels, even to start at once. While Draft is on, no route runs it.
- **Start.** Remove `pendulum:draft`, keeping `pendulum:objective`; applying `pendulum:objective` without Draft also starts it. The dispatcher starts it at its next tick with capacity. "Start Pendulum Objective #12" checks readiness, then removes Draft on your yes.
- **Edit.** Free until the first work stage reads the issue; after the plan, see [Edit an Objective](#edit-an-objective).
- **Restart.** Apply `pendulum:restart` to start over from the issue's current text, in any state (the pendulum-restart skill). A running stage stops first. The dispatcher writes a restart record naming what it discards, deletes `pendulum/<issue>`, closes the earlier PR, and queues the Objective from the default branch. `git push origin <sha>:refs/heads/pendulum/<issue>` restores the branch from the commit the record names. Earlier comments do not feed the new run. When a ruleset prevents deleting the branch, it Blocks instead and discards nothing. On a held Objective, the restart waits for Draft's removal.
- **Stop.** Add `pendulum:draft`, or close the issue (the pendulum-stop skill).
  - **Running:** the stage reads its issue once a minute, records its spend and exits, normally within two minutes, with `exit: stopped`. Its PR becomes a draft without `pendulum:review`, and its card returns to Queued. If the stage died first, the dispatcher tidies it ten minutes after the stop.
  - **In review, no stage running:** at the next tick the dispatcher takes the PR out of the merge queue and makes it a draft.
  - **Queued, Blocked or Question:** Draft holds it at once.
  - **Everything:** run `gh workflow disable pendulum.yml` and cancel its runs in Actions. Stop `pendulum serve` with Ctrl-C, and any cloud sandboxes in your Vercel project.
- **Resume.** Fix the cause, then `pendulum resume <issue>`, which refuses while a stage runs (on GitHub: add `pendulum:draft` if absent, then remove it). Work continues on the existing branch and PR.
- **Close.** A closed issue is done: its state label comes off, any open PR becomes a draft, its card moves to Done.

## Edit an Objective

The first work stage plans from the title, body, and harness, model and host labels as they are when it starts. A later edit does not reach the run halfway:

- **The stage running when you edit finishes on the text it read.** The next stage asks the decider whether the edit changes what must be built.
- **A wording-only edit** keeps the plan and code; the progress comment says `edit judged wording-only by <decider> (<confidence>); plan kept`.
- **Any other edit Blocks,** and any PR becomes a draft and leaves the merge queue. So does an edit with no decider to judge it, and any harness, model or host label change. Line endings and trailing spaces are no edit.
- **To continue from the new text,** run `pendulum resume <issue>`; the work stage plans again on the same branch and PR. A manual run Blocks until then. To start over instead, apply `pendulum:restart`.
- **Comments are not edits.** An answer to a Question or a recorded decision keeps the plan.
- **An unread comment holds the merge.** A comment by someone who can push that no pass has read holds a reviewed PR until the review stage applies it. If the decider reads every such comment as asking nothing (thanks, an approval), the PR merges. A review requesting changes always holds it.
- **An editor or renamer who cannot push** Blocks the run. Someone who can push fixes it by saving the body or changing the title, then resumes.

## Blocked and Question

Two states mean Pendulum needs you. Neither holds up the queue.

- **Blocked:** the issue comment gives the reason, the fix, and whether to resume or restart. The card moves to Blocked and any PR becomes a draft.
- **Question:** the work depends on a decision that would change or remove an existing public contract, contradict a recorded decision, or grant new access. The worker takes the simplest reading, finishes the rest, and asks in the draft PR's body. Plan-time Questions come on the issue ([below](#questions-before-any-code)).

Then:

- **Blocked:** fix what the comment names, then `pendulum resume`. Restart only when the work must be redone: it discards the PR, its review and the branch's commits. For red CI, the quoted output lists red required checks first.
- **A work pass blocked with no cause** (no commit, plan item, question or host) gets one fresh session first.
- **Red checks a fix pass could not change:** one fresh worker session gets the failing output, once per head, when `max_usd` and time allow. A Block naming both passes means both failed: fix the branch, then resume.
- **A red the default branch shares** waits for it, with no Block; so, told once, does a red outside the change that a sibling shares or a fix pass on its files leaves.
- **Lost to the network:** a pass cut off from its provider reruns at most twice. With its exit record written, green validation on an open PR delivers its work; else it Blocks (`outage`). On Actions and the cloud sandbox, a stage whose runner lost its network, could not install sandbox tools or vanished is relaunched, at most twice per start, then Blocks. Each relaunch spends within `max_usd`: one start can spend three times it. A stage cancelled on Actions Blocks without relaunch. A work job failing before Pendulum's first step is relaunched once, then Blocks (`setup`). Local mode pauses and resumes instead ([LOCAL.md](LOCAL.md)).
- **Question on the PR:** comment the decision on the issue or PR, then mark the PR ready. The review job applies it. With no answer since the question, the PR goes back to a Question.
- **Question on the issue:** comment there; the next tick requeues it with your answer.
- **The answer check:** a decider reads whether your comments decide the Question. "I'll look tomorrow" leaves it open, and Pendulum says so once. With no decider, any comment resumes it. `pendulum resume` resumes it unjudged.

A comment counts only when its author has write access or is a maintainer the workflow names (`notify`, `maintainers`).

`pendulum wait` prints one JSON line per Objective that Blocked, asked a Question, went In review, merged, closed, stalled (nothing takes it on) or held (`daily_usd`), within 30 seconds, on every route ([LOCAL.md](LOCAL.md#run-it)); `pendulum status` shows stalls too.

## Pendulum merges on its own

Code lands with no human read. The gate is your CI's checks on the reviewed head and the integrated commit, the comment-only reviewer pass, and any merge queue's re-run. Set `PENDULUM_AUTO_MERGE: false` to leave ready PRs for a person to merge.

- **The reviewer runs beside the first CI run;** the answer pass starts when the review is posted. A red found by then is the answer pass's; a later one gets a fix pass.
- **A red merge-queue run caused by the PR** gets a fix pass before any Block, and more while each makes progress. So your CI can run the full suite only in the queue. Without a decider, a queue failure that is neither GitHub's side nor the default branch's gets the fix pass too.
- **A flaky or unreadable queue red** is enqueued again once. The same failure after its fix pass Blocks, naming the job and its first failing line.
- **Hold a ready PR** with `pendulum:hold` on the Objective or its PR: it stays out of the merge queue (a queued one comes out) while other passes go on; the progress comment says `held for maintainer` and who. Removal enqueues it next pass. A PR you dequeue by hand stays out until re-enqueued or a new head is pushed.
- **You can push to an Objective's branch while a stage runs.** Your push is taken as the branch's newest state, never overwritten. Pendulum carries its own unpushed commits onto your head and pushes them. Its review runs again on what you pushed. A commit of Pendulum's that conflicts with yours gets one pass that redoes it on your head; validation then checks the work is there. If no pass can run, or it ends early, the stage Blocks naming where the commit is kept. Until the Objective closes, Pendulum's earlier head is kept as `refs/pendulum-dropped/pendulum/<issue>/<sha>`. Pushing to a branch `pendulum deliver` or `accept-merge` is pushing from your clone still refuses that push: your checkout is never moved.
- **A red default branch holds merges:** an open issue carrying a label `PENDULUM_RED_LABELS` (file) names holds every PR that, like its Objective, neither closes nor cites it (any linking comment counts), as the progress comment says, until it closes. Doctor's `red labels` row shows both.

### Review policy

`PENDULUM_REVIEW_POLICY: all` (the default): every finding holds the merge until it is settled, within two more answer rounds, each run by the review stage while its time and dollars remain. Settled means fixed, declined with a reason the reviewer's re-check accepts (the finding is not real, or only a preference), answered by an acceptance entry, rule, maintainer's decision or open later plan item, or resolved by a person. One still unsettled after the last round, or a thread opened while the PR waits to merge and open after its round, holds the merge with a Question on the PR: answer in a comment, then mark the PR ready, which gives the rounds back. A decider then reads the answer's commits with each finding's re-check verdict; only files it doubts (beyond the findings, or under its confidence floor) get a second review.

`PENDULUM_REVIEW_POLICY: safety-only` gives one review round and one answer round. Set it in the workflow's `env:` block or as `review_policy` under `with:`, never as a repository variable: it gates a merge.

- **The reviewer raises only** security, data safety and state safety findings (an authorization gap, data loss, a duplicate effect, a broken invariant on stored state) and unmet acceptance entries.
- **Every finding raised,** a third-party reviewer's included, is settled on its PR as under `all`.
- **The answer pass's commits get no second review** unless they touch a file a finding was raised on.

## The finish card

When a run ends, Pendulum posts one text-only summary on the issue:

- **Headline:** how it ended (✅ merged, ⛔ Blocked, ❓ Question, ⏹️ closed without merging), how long it worked and waited, and its cost. The next lines give the PRs, what the dollars are, runs of unknown cost, and time waited per cause (another issue, a usage limit, an outage, you).
- **A Blocked card** adds what to do; **a Question card** adds the question and how to answer.
- **Body:** who did what, a Mermaid timeline, the stage table, where the time went ([REPORT.md](REPORT.md#where-an-objectives-time-went)) and the money went, and Run details.
- **A hidden summary line** under its marker, which `pendulum report` reads ([REPORT.md](REPORT.md#the-finish-cards-summary)).

<img src="../assets/screenshots/objective-finish-card.png" width="720" alt="A merged Objective's finish card: headline, timeline chart, stage table, time breakdown.">

On Actions and the cloud sandbox, the merged PR's body gets the card's headline; a local loop does not.

**One card per Objective,** rewritten whenever the run ends again; a merged card is final. For a closed Objective, the Done pass writes the card on one route only: `pendulum serve` for a `pendulum:local` Objective, the Action otherwise. A closed Objective with no stage and no PR gets no card.

**Every figure comes from a record, never an estimate.** The card trusts markers only on Pendulum's own comments: its login on this route, or its App matched by id (`app_id`, or `PENDULUM_LOCAL_APP_ID`). A stage comment by anyone else who can push, or through another App, is a run of unknown cost, and the total says "+ unknown".

- **Clock:** from the first activation (usually Draft's removal) to the merge, Block, Question or close.
- **Waits:** from a Blocked or Question notice to the next stage; a stage paused on a usage limit or outage, to the next stage; and another issue's blocked-by relation before the first stage, to its close or removal. No time counts in two waits; a gap with no record is never a wait.
- **Stage time:** Run details splits each work stage's harness time by kind, with its three slowest commands ([REPORT.md](REPORT.md#where-a-stages-time-went)).
- **Stage names:** "Plan + build" ("Build" with no plan), "Part 2", "Rebase", "Work" or "Review", numbered when repeated. Past 20 rows, like stages in a row fold into one ("Review ×3").
- **Dollars:** each stage's spend line, else its own run's usage artifact (`pendulum-usage-<issue>`, `-review`), never a fork's; with neither, unknown. Rows round to cents that add up to the total. CI minutes are not included.
- **Where the money went:** shown for a split Objective, any overhead, or any answer or fix pass. One table is what the issue asked for (work, review, answering, fixing CI, AI judge calls); the other is overhead Pendulum caused (rebases after other merges, catch-up passes, reruns after a Block, review stages that only judged answers).
- **The change:** commits, lines and files from the merged PRs. **CI checks:** each check's latest completed run on the commit that gated the merge.

The card counts no human actions or tests added.

## Siblings that touch the same files

When two Objectives edit the same lines, Pendulum merges the default branch into the later; its worker resolves conflicted files, checked to keep both sides. A doubted result Blocks; `pendulum accept-merge` shows it, `--accept <sha>` pushes it and resumes. Adjacent JSON keys and Markdown sections keep both. After `rebase_limit` rebases in 24 hours, it Blocks. Without a merge queue, a PR merely behind gets GitHub's update-branch.

An Objective's known files are its open PR's files and its plan.json items' `files`; before its plan, it overlaps nothing. Two PRs conflict when a trial merge (`git merge-tree`) of both heads clashes; different lines do not.

- **Starting:** every Queued Objective starts as slots allow; a comment names any active sibling sharing its files.
- **Review:** every PR is reviewed when ready, conflicts or not.

### The merge order

With `auto_merge`, Pendulum's PRs merge in order of Pendulum's first review. A PR waits only for a moving sibling ahead: a stage runs on it, or, for its route's own loop, its review is owed or Pendulum's note says it is merging, rebasing or waiting in the order at its current head, or GitHub's update of it. Other PRs are outside the order.

- **A conflict:** a PR conflicting with a sibling ahead waits to merge and rebase, then rebases once. One conflicting with none waits only for its turn.
- **Turns:** if a ruleset requires up-to-date branches with no merge queue, PRs merge one at a time; the turn-holder gets update-branch when behind.
- **A wait ends** when the sibling merges, Blocks, asks a Question, goes to Draft, restarts, closes, waits on a person or the default branch, pauses, or gets a new head. Never on a timer.
- **Going round:** from Pendulum's second move of a PR's branch onto the default branch (update-branch, its rebase, or a pass's) since its first review without a merge, an issue comment, mentioning `notify`, lists each move and what it waited on. Later moves edit it; a merge or close ends it. It holds nothing; `pendulum report` lists it. Without `auto_merge`, update-branch is uncounted.

Without `auto_merge`, each conflicting PR goes back at once. Each rebase's progress comment gives its cost. For two fresh Objectives sharing an area, add an issue dependency or `max_concurrent: 1`.

## Questions before any code

- **Another repository:** the plan needs a change there, or the issue has a `Pendulum-Repository:` line. Split the Objective and resume, or, for a plan's need, comment how to work here alone.
- **An unprovable entry:** its proof runs only after merge, or needs a protected-path change, an unreachable host or tool, or a command the default branch lacks. The stage runs other commands. Rewrite it and resume, or comment where its proof is accepted.

Accepted answers ([answer check](#blocked-and-question)) are recorded, never asked again.

## Changes to protected paths

Pendulum never pushes to a protected path: `.github/`, `CODEOWNERS`, `.agents/skills/`, `.claude/`, `.codex/` and your `protected_paths`. The worker never commits there; under `.github/workflows/` its token lacks Workflows permission too. An Objective's change there (a workflow, an issue form, `dependabot.yml`, a skill) is handed over; the rest lands.

- **Before any code,** a plan's `Needs-Handover:` line gets a comment. A later need shows up in the PR.
- **The hand-over** is Pendulum's issue comment holding the exact change, labelled `pendulum:handover`; the PR's first line points to it. Only readable text: a binary file, a symlink or a patch over 30,000 characters Blocks the stage.
- **Validated first:** your validation commands rerun with it applied in a sandboxed scratch clone of HEAD (skipped: no validation commands, `run --here` unless its tree holds it, or fetched Git LFS media the checkout lacks); a red goes to a fix pass (on `--here`, back to you); the comment names what passed, on which head.
- **Owed while labelled, until the default branch holds it:** `pendulum status` lists it and whether it applies; the merged card and `pendulum wait` announce it.
- **Apply it:** `pendulum handover <issue>` in a clone shows the diff and changes nothing. It trusts only the App `--app <id>` or `PENDULUM_LOCAL_APP_ID` names (the repository's `PENDULUM_APP_ID`), or someone who can write.
- **Read the diff before you push.** Workflows run with the repository's secrets, `on: push` ones once pushed. `.github/hooks/`, `.github/copilot/` and `.claude/` or `.codex/` settings run code on any machine whose agent works in a clone. `copilot-instructions.md`, `.github/agents/`, `.github/skills/` and `.agents/skills/` instruct every later AI agent. `CODEOWNERS` and `dependabot.yml` change who reviews and what gets updated.
- **Then** `pendulum handover <issue> --push` commits it without a checkout, opens its PR from `pendulum-handover/<issue>` once the Objective's PR merged, then merges it and removes the label.
- **A hand-over alone** Blocks the Objective until you apply it and close the issue.
- **On the scorecard,** file the Objective whole, protected part included; pass the owner step's time as `--owner-minutes <issue>=<minutes>` ([bench/README.md](../bench/README.md), Workflow hand-over).

To build on a protected change, land it yourself first.

## Commands

Pendulum's skills ([Agent Skills](https://agentskills.io)) load the same way in Claude Code, Codex and GitHub Copilot CLI. Ask in plain words, or use the command if your session picks the wrong skill. Claude Code names each `/pendulum:<skill>`; Codex and Copilot list them among their skills.

| Say | Command | What it does |
| --- | --- | --- |
| "Set up Pendulum for this repository." | [`/pendulum:pendulum-setup`](../plugin/skills/pendulum-setup/SKILL.md) | Installs Pendulum step by step, with consent, and opens the workflow's PR |
| "Is Pendulum set up correctly here?" | [`/pendulum:pendulum-doctor`](../plugin/skills/pendulum-doctor/SKILL.md) | Checks the repository, settings, credential and runner; changes nothing |
| "File a Pendulum Objective: ...", "Start Pendulum Objective 12." | [`/pendulum:pendulum-file`](../plugin/skills/pendulum-file/SKILL.md) `[issue]` | Writes, refines or starts an Objective, on your yes |
| "Why is Pendulum Objective 12 Blocked?" | [`/pendulum:pendulum-status`](../plugin/skills/pendulum-status/SKILL.md) `[issue]` | Shows each Objective's state, reason and next step; `pendulum status` also lists open issues that need an owner |
| "Stop Pendulum Objective 12." | [`/pendulum:pendulum-stop`](../plugin/skills/pendulum-stop/SKILL.md) `<issue>` | Adds `pendulum:draft` on your yes |
| "Restart Pendulum Objective 12." | [`/pendulum:pendulum-restart`](../plugin/skills/pendulum-restart/SKILL.md) `<issue>` | Applies `pendulum:restart` on your yes |
| "Run Pendulum Objective 42 here." | [`/pendulum:pendulum-run`](../plugin/skills/pendulum-run/SKILL.md) `<issue>` | Runs one Objective on this machine |
| "Review Pendulum PR 57." | [`/pendulum:pendulum-review-here`](../plugin/skills/pendulum-review-here/SKILL.md) `<pr>` | Runs the reviewer on one PR in your session |
| "Start the Pendulum local loop." | [`/pendulum:pendulum-serve`](../plugin/skills/pendulum-serve/SKILL.md) | Starts or supervises the local loop |
| "Kick the Pendulum dispatcher." | [`/pendulum:pendulum-kick`](../plugin/skills/pendulum-kick/SKILL.md) `[issue]` | Runs the Action's dispatcher now |
| "Apply the Pendulum hand-over for Objective 12." | [`/pendulum:pendulum-handover`](../plugin/skills/pendulum-handover/SKILL.md) `<issue>` | Shows a hand-over of protected paths, changing nothing in your clone; pushes it only on your yes |
| "Show the Pendulum scorecard." | [`/pendulum:pendulum-score`](../plugin/skills/pendulum-score/SKILL.md) | Prints walk-away, quality, operator minutes and cost per Objective |
| "What did Pendulum cost this month?" | [`/pendulum:pendulum-report`](../plugin/skills/pendulum-report/SKILL.md) `[scope]` | Presents `pendulum report --json` as you ask ([REPORT.md](REPORT.md)) |

The worker follows [`pendulum-objective-plan`](../plugin/skills/pendulum-objective-plan/SKILL.md), [`pendulum-implement-split`](../plugin/skills/pendulum-implement-split/SKILL.md), [`pendulum-prove-acceptance`](../plugin/skills/pendulum-prove-acceptance/SKILL.md) and [`pendulum-deliver-pr`](../plugin/skills/pendulum-deliver-pr/SKILL.md), in that order. The reviewer follows [`pendulum-review-pr`](../plugin/skills/pendulum-review-pr/SKILL.md).

Install Pendulum as a plugin ([Quick start](../README.md#quick-start)): skill-only installers (`npx skills add`, `gh skill install`) copy the skills without their scripts.

`/pendulum:pendulum-run --here` and, by default, `/pendulum:pendulum-review-here` run in your own session, unsandboxed, as you, outside Pendulum's spending caps.

On the command line, local mode ([LOCAL.md](LOCAL.md#run-it)) has `pendulum serve`, `pendulum run <issue>` and `pendulum review <pr>`. Any route has `pendulum wait`, `pendulum status`, `pendulum resume <issue>` and `pendulum accept-merge <issue>`.
