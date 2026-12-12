# Using Pendulum

How to write an Objective, follow it while it runs, and act when it comes back Blocked or with a Question. [INSTALL.md](INSTALL.md) covers setup.

## Glossary

- **Objective:** a GitHub issue labelled `pendulum:objective`. Its text is the whole specification of the work.
- **Draft:** an Objective held by `pendulum:draft`. Add Draft to hold or stop it; remove it to start or resume.
- **Harness:** the coding agent that runs the model: Claude Code, Codex or GitHub Copilot CLI.
- **Stage:** one job of a run. The work stage plans, builds and delivers the PR. The review stage runs the reviewer, then the worker answers its comments. `max_usd` caps each stage's reported spend; a run that never reported its cost is a run of unknown cost, outside the cap.
- **Route:** where a stage runs: GitHub Actions (the default), local mode, or a cloud sandbox. Every route keeps state in GitHub.
- **Dispatcher:** starts ready Objectives in priority order up to `max_concurrent`, follows running ones and tends merges. On Actions it is the `dispatch` job; locally, `pendulum serve`.
- **Tick:** one dispatcher pass. On Actions, ticks run on events, with a ten-minute schedule as backstop. `pendulum serve` ticks every 30 seconds, every two minutes when idle.
- **Local loop:** `pendulum serve` in your clone, running Objectives labelled `pendulum:local` (all with `--all`) on your machine ([LOCAL.md](LOCAL.md)).
- **Task card:** the worker's brief: the issue, budget, skills in order, validation commands and protected paths.
- **Decider:** a model Pendulum asks one structured question, such as whether a red check is flaky. `decision_route` picks it: the Vercel AI Gateway, the stage's own harness, or none ([ADAPTERS.md](ADAPTERS.md), Decision model).
- **Blocked:** Pendulum could not finish. The issue gets a comment with the reason and `pendulum:blocked`; any PR becomes a draft.
- **Question:** the work needs a decision that should be yours. The issue gets `pendulum:question`.
- **Hand-over:** a change to a protected path, which Pendulum posts on the issue for you to apply.
- **Walk-away:** an Objective that merged with no human input after its first activation ([bench/README.md](../bench/README.md)).

## Write an Objective

An Objective is a feature or an epic, delivered as one or more PRs. A quick fix is better as a direct PR. Ask a session to "File a Pendulum Objective: ..." (the pendulum-file skill), or write the issue yourself:

- **State the goal and the acceptance entries.** List entries under a heading that is exactly `Acceptance`, at any level. Lists under its sub-headings count too, so put out-of-scope notes elsewhere. The reviewer judges each entry, citing the line that shows it. Without the heading, it derives entries from the text.
- **File it with both `pendulum:objective` and `pendulum:draft`.** Remove Draft when it is ready to queue.
- **Order it after another Objective** with a GitHub issue dependency (blocked by), added before you remove Draft. Only that dependency orders it, never a `Blocked by #N` body line. Where Pendulum cannot read GitHub's issue dependencies, nothing starts; doctor's `issue dependencies` row names the fix.
- **Say what you have decided.** Otherwise the worker takes the simplest reading that meets every entry and records it as an assumption.
- **File it as someone who can push.** Its author, last editor and latest title renamer must each be able to push, or be maintainers the workflow names. Otherwise the run Blocks before any model reads the text. The author is checked on every run, so another person's issue needs refiling.
- **Keep it to one repository** ([One repository per Objective](#one-repository-per-objective)).
- **To run it locally,** label it `pendulum:local`. With no active `pendulum.yml` workflow, `pendulum serve` takes every Objective and labels it so ([LOCAL.md](LOCAL.md), Routing).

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

Ready Objectives start in priority order (`P0` to `P2`, then lowest issue number), up to `max_concurrent` at once. One started by hand with `gh workflow run pendulum.yml -f issue=<number>` runs even past that limit. An Objective too large for one session is delivered as sequential PRs, one open at a time, up to `max_parts` (6 by default).

### Split Objectives and the plan ledger

The plan comment ends with the plan ledger: each checklist item with an id, the acceptance entries it serves, and the PR that delivered it, `open`, or dropped with a reason. Each work stage's PR claims the items it delivers; only its merge books them. What is left is computed from the ledger, never reported by the worker:

- **Merged with items open:** the PR says `Refs #N`, the issue stays open, and the next part starts from the default branch.
- **Merged with nothing open:** the PR says `Closes #N`, and the Objective is Done.
- **Review:** the reviewer judges the items the PR claims. An acceptance entry that only later items serve is deferred, not "not met".
- **Revisions:** a later part may add items or drop open ones with a reason; booked items never change. The ledger lists each revision.
- **Blocks at the exit:** a plan that is malformed, an item that serves no entry, an entry no item serves, or a claim that is empty or names an unknown or booked item.
- **No ledger** (a plan comment written before the ledger, or one deleted): the Objective Blocks. Restart it (`pendulum:restart`) to plan it again; the new plan marks work its merged PRs already delivered as done, and Pendulum checks each such PR.
- **A blocked part you merge by hand** books what its exit claimed; whatever is left goes to the next part.

## Choose the harness and models

The workflow's settings below are the repository's defaults; doctor lists them. A label overrides one for that Objective alone.

| Label | Overrides |
| --- | --- |
| `pendulum:harness:<name>`: `claude`, `codex` or `copilot` | `PENDULUM_HARNESS`. Models no label names become that harness's own defaults. |
| `pendulum:model:<id>` | `PENDULUM_MODEL`: the worker and its fix and answer passes. |
| `pendulum:subagent-model:<id>` | `PENDULUM_SUBAGENT_MODEL`: the implementer sub-agents. |
| `pendulum:reviewer-model:<id>` | `PENDULUM_REVIEWER_MODEL`: the reviewer, on the work harness unless one is named. |
| `pendulum:reviewer-harness:<name>` | `PENDULUM_REVIEWER_HARNESS`: the reviewer, on that harness's models. Default: Codex on a ChatGPT login (never an API key), else the work's. |

- **Apply them when you file,** beside `pendulum:draft`. Create a missing label with `gh label create <name>` first.
- **Who applied a label counts.** Pendulum acts on a label only when its last applier can push or is a maintainer the workflow names (anyone with triage access can apply labels); otherwise the Objective Blocks before any spend. The same rule covers removing Draft and applying `pendulum:restart`; bots and Apps can do neither.
- **A choice it cannot run Blocks before any spend:** two labels of one kind, an unknown harness, or a model the harness cannot run. Claude Code takes any id; a sub-agent model it refuses Blocks when that sub-agent starts. Codex runs only models priced in `plugin/scripts/lib/codex-prices.json`, because `max_usd` needs a price. Copilot's catalog cannot be read before a run, so only the id's form is checked.
- **GitHub caps a label at 50 characters,** leaving 35 for an id after `pendulum:model:` and 26 after the sub-agent and reviewer prefixes. Drop the date suffix, or make the model the repository default.
- **Every route honours it.** A harness lacking its secret on Actions, or its CLI and sandbox locally, Blocks. `/pendulum:pendulum-run --here` uses your session's harness and model, whatever the labels say.
- **A manual run's `harness` input** (`gh workflow run pendulum.yml -f issue=<number> -f harness=codex`) overrides the default; a harness label wins over it.
- **After the plan,** adding, removing or changing one is an edit: the next stage Blocks ([Edit an Objective](#edit-an-objective)). Before it, removing one restores the default.
- **What ran:** the progress comment's harness line, the usage record's `ran` and the scorecard's Harness column.
- **Every session carries Pendulum's context rules.** A session costs its number of model calls times its size, so each harness is told, in its own terms, to wait for a running command in long blocks rather than poll it, to batch the reads it already knows it needs, and to read lines rather than whole files. Codex gets them as developer instructions, Claude Code appended to its system prompt, Copilot at the head of its prompt; sub-agents carry them too.
- **`pendulum:account:<name>`** moves an Objective to another account of its harness, one the machine ([LOCAL.md](LOCAL.md), Accounts) or the workflow ([INSTALL.md](INSTALL.md#several-accounts)) declares. It is trusted like the labels above but is not an edit.

## Ask for a foundation review

Label an Objective `pendulum:foundation` when later work builds on what it adds: a shared type, schema, error table, command registry, file format or test fixture. Its review then runs a second reviewer call, the foundation pass.

- **It checks** each shared contract the diff changes against its callers: every value it produces is handled, every caller matches it, and a shared fixture keeps tests off the real home directory.
- **One review:** its findings join the usual pass's comment-only review, and one answer pass answers them all.
- **It runs beside the usual pass**, locally and on a runner: the review takes as long as the slower.
- **It costs one more reviewer call,** within `max_usd`. Without budget or time left, the stage Blocks before it. A failed call is retried once, then Blocks.
- **It is trusted like the harness labels** and is not an edit. Added after a review, it runs alone at the next review stage (re-apply `pendulum:review` to start one now). A PR already waiting to merge merges on its earlier review.

## Open a network host for one Objective

Sandboxes reach GitHub, the npm and Yarn registries, and the repository's `allowed_domains` (`PENDULUM_LOCAL_DOMAINS` in local mode). Add one more host for one Objective with `pendulum:host:<host>`, such as `pendulum:host:huggingface.co` or `pendulum:host:*.hf.co`. Use one label per host.

- **It opens the host to this Objective's sandboxes alone,** on every route and stage.
- **Who applied it counts,** as for a model label. An untrusted label Blocks before any spend.
- **A host name only:** `example.com`, or `*.` and a name. No scheme, port, path, IP address or `localhost`. The 50-character label cap leaves 36 for the host; put a longer one in the repository setting.
- **The check is on the name alone.** `*.` is refused over a public suffix (`*.co.uk`, `*.github.io`) or a top-level name. A name resolving to a loopback or link-local address is not refused. In local mode, anyone who can push can open a host from your machine. Apply the narrowest host.
- **Adding, removing or changing one after the plan is an edit.**
- **See them** on the progress comment's Network line, the usage record's `ran.hosts`, and doctor's `objective hosts` line.

## Run an experiment

Tag each Objective with its arm, such as `pendulum:experiment:sonnet` and `pendulum:experiment:opus`. `pendulum report --compare sonnet,opus` shows the arms side by side ([REPORT.md](REPORT.md#compare-two-arms)).

- **The label only tags.** Set the arm's model or setting yourself. The label is never an edit.
- **Who applied it counts,** as for a model label; the report lists untrusted ones outside the arm.
- **A name** is letters, digits, `.`, `_` and `-`, up to 30 characters. An Objective with both arms' labels is in neither.
- **Any two labels** compare too: `pendulum report --compare-label wave-6 --compare-label wave-7`.

## What you see on the issue

While a stage runs, its progress comment is edited in place. [Issue #52](https://github.com/clockgrove/pendulum-scratch/issues/52) and [PR #53](https://github.com/clockgrove/pendulum-scratch/pull/53) show one full run, from the issue to the finish card.

- **Headline:** the state (⏳ running, ✅ delivered, ⛔ Blocked, ❓ Question, ⏸️ paused or waiting, ⏹️ stopped), stage, PR, elapsed time and cost. The second line says what the dollars are (API-equivalent, not billed; billed to your API key; or Copilot AI credits, billed to your seat) and counts runs of unknown cost, never shown as $0. A finish card also names what the worker's Vercel AI Gateway calls spent on your worker key.
- **What to do:** added for a Blocked, Question, paused or waiting stage.
- **Step table:** each step (Set up, Built the change, Waited for CI, Fixed CI, Reviewed the change, and so on) with its time and cost. Consecutive steps of one kind fold into one row (×N), so a CI loop shows a row per wait and a row per fix; `—` means no AI ran. The last row shows the step in progress, with live status from the harness's event stream.
- **At the end:** a Total row and a collapsed timeline chart.
- **Run details** (collapsed): models, session, the reviewer's re-check verdicts, the unknown-cost runs, and the **Full log**.
- **Times** are in the Objective's zone ([INSTALL.md](INSTALL.md#time-zone)).

Silence alone kills no harness. Every 30 minutes Pendulum checks each running harness; one silent for that window is killed as hung, and retried once, only when:

- **a command is open** and no process the harness started used CPU or I/O. A long silent build runs on until the wall clock. Work outside its processes (Docker containers, a remote build) counts as no progress.
- **no command is open** on Claude Code or Copilot, whose model output streams as it arrives. Codex ends a stalled stream itself, so its silence decides nothing.

The state labels (`pendulum:running`, `pendulum:in-review`, `pendulum:blocked`, `pendulum:question`) and the board show you the state. Pendulum reads it from the issue, PR and its records; only the Action counts a `pendulum:local` Objective's label toward `max_concurrent`. The plan comment is the harness's checklist, ticked as it goes, and ends with the plan ledger.

## An Objective's lifecycle

`pendulum:objective` identifies the issue throughout. `pendulum:draft` controls whether it can run. Where a skill is named, ask your agent in plain words and confirm its proposed change.

- **Draft.** File with both labels, even to start at once. While Draft is on, no route runs it. "Let's keep working on Pendulum Objective #12" loads the draft to refine.
- **Start.** Remove `pendulum:draft`, keeping `pendulum:objective`; applying `pendulum:objective` to an issue without Draft also starts it. The dispatcher starts it at its next tick with capacity. "Start Pendulum Objective #12" checks readiness, then removes Draft on your yes.
- **Edit.** Free until the first work stage reads the issue; after the plan, see [Edit an Objective](#edit-an-objective).
- **Restart.** Apply `pendulum:restart` to start over from the issue's current text, in any state (the pendulum-restart skill). Only someone who can push, or a named maintainer, can restart. A running stage stops first. The dispatcher then writes a restart record naming what it discards, deletes `pendulum/<issue>`, closes the earlier PR, and queues the Objective from the default branch. `git push origin <sha>:refs/heads/pendulum/<issue>` restores the branch from the commit the record names. Earlier comments do not feed the new run. When a ruleset prevents deleting the branch, it Blocks instead and discards nothing. On a held Objective, the restart waits for Draft's removal.
- **Stop.** Add `pendulum:draft`, or close the issue (the pendulum-stop skill). Your other Objectives keep running.
  - **Running:** the stage reads its issue once a minute, records its spend and exits, normally within two minutes, with `exit: stopped`. Its PR becomes a draft without `pendulum:review`, and its card returns to Queued. If the stage died first, the dispatcher tidies it ten minutes after the stop.
  - **In review, no stage running:** at the next tick the dispatcher takes the PR out of the merge queue and makes it a draft.
  - **Queued, Blocked or Question:** Draft holds it at once.
  - **Everything:** run `gh workflow disable pendulum.yml` and cancel its runs in the Actions tab. Stop `pendulum serve` with Ctrl-C, and any cloud sandboxes in your Vercel project.
- **Resume.** Fix the cause and confirm the previous stage has stopped and any PR left the merge queue. Add `pendulum:draft` if absent, then remove it. Work continues on the existing branch and PR.
- **Close.** Closing the issue counts as done. The Done pass removes its state label, moves the card to Done and makes any open PR a draft.

## Edit an Objective

The first work stage plans from the title, body, and harness, model and host labels as they are when it starts. After that, an edit does not reach the run halfway:

- **The stage running when you edit finishes on the text it read.** The next stage asks the decider whether the edit changes what must be built.
- **A wording-only edit** keeps the plan and code; the progress comment says `edit judged wording-only by <decider> (<confidence>); plan kept`.
- **Any other edit Blocks,** and any PR becomes a draft and leaves the merge queue. So does an edit with no decider to judge it, and any harness, model or host label change. Line endings and trailing spaces are no edit.
- **To continue from the new text,** resume through Draft; the work stage plans again on the same branch and PR. A manual run Blocks until that trusted Draft removal. To start over instead, apply `pendulum:restart`.
- **Comments are not edits.** An answer to a Question or a recorded decision leaves the plan as it is.
- **An unread comment holds the merge.** A comment by someone who can push that no pass has read holds a reviewed PR until the review stage applies it. If the decider reads every such comment as asking nothing (thanks, an approval), the PR merges. A review requesting changes always holds it.
- **An editor or renamer who cannot push** Blocks the run. Someone who can push fixes it by saving the body or changing the title, then resumes.

## Blocked and Question

When Pendulum needs you, it does what it can, then hands the Objective back in one of two states. Neither holds up the queue.

- **Blocked:** Pendulum could not finish. The issue comment gives the reason, the fix, and whether to resume or restart. The card moves to Blocked and any PR becomes a draft.
- **Question:** the work depends on a decision that would change or remove an existing public contract, contradict a recorded decision, or grant new access. The worker takes the simplest reading, finishes the rest, and asks in the draft PR's body. A Question about another repository comes on the issue, with no PR.

"Why is Pendulum Objective 12 Blocked?" (the pendulum-status skill) reads the notice and offers the next step.

- **Blocked:** fix what the comment names, then resume through Draft. Restart only when the work must be redone: it discards the PR, its review and the branch's commits. For red CI, the quoted output lists the red required checks first.
- **A work pass blocked with no cause** (no commit, question, host or note) gets one fresh session first.
- **Red checks a fix pass could not change:** Pendulum tries one fresh worker session with the failing output, once per head, when `max_usd` and time allow. A Block naming both passes means that failed too: fix the cause on the branch, then resume.
- **Lost to the network:** on Actions and the cloud sandbox, a stage whose runner lost its network, could not install the sandbox tools or vanished is relaunched, at most twice per start, then Blocks. Each relaunch spends within `max_usd`, so one start can spend three times `max_usd`. A stage cancelled on Actions Blocks without relaunch. A work job that failed before Pendulum's first step is relaunched once, then Blocks with cause `setup`. Local mode pauses and resumes instead ([LOCAL.md](LOCAL.md)).
- **Question on the PR:** comment the decision on the issue or the PR, then mark the PR ready. The review job applies it. With no answer since the question, the PR goes back to a Question.
- **Question on the issue** (no PR yet): a comment on the issue is enough. The next tick requeues the Objective with your answer.
- **The answer check:** a decider reads whether your comments decide the Question. "I'll look tomorrow" leaves it open, and Pendulum says so once. With no decider, any comment resumes it. A trusted Draft removal resumes it unjudged.

A comment counts only when its author has write access or is a maintainer the workflow names (`notify`, `maintainers`).

`pendulum wait` prints one JSON line per Objective that Blocked, asked a Question, went In review, merged or closed, within 30 seconds, on every route ([LOCAL.md](LOCAL.md#run-it)). Use it to supervise the queue from an agent.

## Pendulum merges on its own

Code lands with no human read. The gate is your CI's checks on the reviewed head and the integrated commit, the comment-only reviewer pass, and the merge queue's re-run where you have one. Set `PENDULUM_AUTO_MERGE: false` to leave ready PRs for a person to merge.

- **The reviewer runs beside the first CI run;** the answer pass starts when the review is posted. A red found by then is fixed by the answer pass; a later one gets a fix pass.
- **A red merge-queue run caused by the PR** gets a fix pass before any Block, and more while each makes progress. So your CI can run the full suite only in the queue. Without a decider, a queue failure that is neither GitHub's side nor the default branch's gets the fix pass too.
- **A flaky or unreadable queue red** is enqueued again once. The same failure after its fix pass Blocks, naming the job and its first failing line.

### Review policy

`PENDULUM_REVIEW_POLICY: all` (the default): every finding holds the merge until it is settled, within two more answer rounds. The review stage runs each round itself while the last round's time and dollars remain. Settled means fixed, answered by an acceptance entry, rule, maintainer's decision or open later plan item (as the reviewer's re-check reads it), or resolved by a person.

`PENDULUM_REVIEW_POLICY: safety-only` gives one review round and one answer round. Set it in the workflow's `env:` block or as `review_policy` under `with:`, never as a repository variable, because it gates a merge.

- **Classes:** the reviewer classes each finding `blocking` (an authorization gap, data loss, a duplicate effect, a broken invariant on stored state) or `follow-up`. The comment opens with `**Class: blocking.** <reason>` or `**Class: follow-up.** <reason>`; a follow-up asking only for a test adds `· asks: test`. Pendulum reads the class from a hidden record, not this line.
- **A finding of Pendulum's reviewer with no class,** an unmet acceptance entry, a code scanning alert and your own line comment are `blocking`. A third-party reviewer's finding is `follow-up`.
- **After the answer round,** an open `blocking` finding Blocks. Each open `follow-up` gets a reply, its thread is resolved, and the PR merges. One comment on the Objective lists them.
- **The answer pass's commits get no second review** unless they touch a file a `blocking` finding was raised on.

## The finish card

When a run ends, Pendulum posts one text-only comment on the issue summing it up:

- **Headline:** how it ended (✅ merged, ⛔ Blocked, ❓ Question, ⏹️ closed without merging), how long it worked and waited, and its cost. The next lines give the PRs, what the dollars are, runs of unknown cost, and time waited per cause (another issue, a usage limit, an outage, you).
- **A Blocked card** adds what to do; **a Question card** adds the question and how to answer.
- **Body:** who did what, a Mermaid timeline, the stage table, where the money went, and Run details.
- **A hidden summary line** under its marker, which `pendulum report` reads ([REPORT.md](REPORT.md#the-finish-cards-summary)).

On Actions and the cloud sandbox, the merged PR's body gets the card's headline. A local loop leaves the PR body alone.

**One card per Objective,** rewritten in place each time the run ends again. A merged card is final. For a closed Objective, the Done pass writes the card on one route only: `pendulum serve` for a `pendulum:local` Objective, the Action otherwise. A closed Objective with no stage and no PR gets no card.

**Every figure comes from a record, never an estimate.** The card trusts markers only on Pendulum's own comments: its login on this route, or its App matched by id (`app_id`, or `PENDULUM_LOCAL_APP_ID`). A stage comment by anyone else who can push, or through another App, is a run of unknown cost, and the total says "+ unknown". Anyone else's comments count for nothing.

- **Clock:** from the first activation (usually the removal of `pendulum:draft`) to the merge, Block, Question or close.
- **Waits:** from a Blocked or Question notice to the next stage; a stage paused on a usage limit or outage, to the next stage; and another issue's blocked-by relation before the first stage, to its close or removal. No time counts in two waits; a gap with no record is never a wait.
- **Stage time:** Run details splits each work stage's harness time into model, tool, sub-agent wait, idle and other time, with the three slowest commands ([REPORT.md](REPORT.md#where-a-stages-time-went)).
- **Stage names:** "Plan + build" ("Build" with no plan), "Part 2", "Rebase", "Work" or "Review", numbered when repeated. Past 20 rows, like stages in a row fold into one ("Review ×3").
- **Dollars:** each stage's spend line, else its own run's usage artifact (`pendulum-usage-<issue>`, `-review`), never a fork's. A stage with neither is unknown. Rows round to cents that add up to the total. CI minutes are not included.
- **Where the money went:** shown for a split Objective, any overhead, or any answer or fix pass. One table is what the issue asked for (work, review, answering, fixing CI, AI judge calls); the other is overhead Pendulum caused (rebases after other merges, catch-up passes, reruns after a Block, review stages that only judged answers).
- **The change:** commits, lines and files from the merged PRs. **CI checks:** each check's latest completed run on the commit that gated the merge.

The card counts no human actions (the scorecard needs the whole history for that) and no tests added.

## Siblings that touch the same files

When two running Objectives edit the same lines, the second to merge goes back to its worker for a rebase, an extra worker run. After `rebase_limit` rebases in 24 hours (5 by default), it Blocks naming the files. Without a merge queue, a PR that only fell behind is updated by GitHub's update-branch, with no worker run.

An Objective's known files are its open PR's changed files and the `Files:` lines of its plan comment; prose is never read for paths. Before its plan, an Objective overlaps nothing. Two PRs conflict when a trial merge (`git merge-tree`) of both heads against the default branch clashes. PRs that change different lines of the same files do not conflict.

- **Starting:** every Queued Objective starts as slots allow, whatever files it shares. A comment on its issue names any Running or In-review sibling it shares files with.
- **Review:** every PR is reviewed when it is ready, whatever siblings it conflicts with.
- **Entering the merge queue:** a reviewed PR whose head conflicts with a sibling's PR in the queue waits out of the queue until that one leaves. Once it merges, the PR goes back for its one rebase, and its review covers only that rebase's change.
- **Sending back** (with `auto_merge`): after a merge, conflicting In-review PRs go back for rebase in priority order, then by number. One waits while an earlier sibling it conflicts with will merge first, because that merge would undo its rebase. Without `auto_merge`, each conflicting PR goes back at once.
- **A rebase waits at most `sibling_wait_hours`** (6 by default); then the PR rebases beside the sibling.

Set `sibling_hold: off` to enqueue such a PR anyway; the queue then takes it out on conflict. Each rebase stage's progress comment gives its cost and the Objective's rebase total. When two fresh Objectives share an area, add a GitHub issue dependency between them, or set `max_concurrent: 1`.

## One repository per Objective

An Objective that needs a change in another repository stops with a Question on the issue before any code: after its plan, or at once when the issue has a `Pendulum-Repository:` line. Split it into one Objective per repository and resume through Draft. For a plan-time Question, you can instead comment how to do the work in this repository alone.

## Changes to protected paths

Pendulum never pushes a change on a protected path, on any route: `.github/`, `CODEOWNERS`, `.agents/skills/`, `.claude/`, `.codex/` and your `protected_paths`. The worker never commits there, and under `.github/workflows/` its token has no Workflows permission either. When an Objective needs such a change (a workflow, an issue form, `dependabot.yml`, a skill, harness configuration), that part is handed over and the rest lands as usual.

- **Before any code,** a plan that needs a protected path (a `Needs-Handover:` line) gets a comment on the issue saying so. A need found later shows up in the PR.
- **The hand-over** is Pendulum's issue comment holding the exact change, with the `pendulum:handover` label. The PR's first line points to it. It holds only text a person can read: a binary file, a symlink or a patch over 30,000 characters Blocks the stage, so add such a file yourself.
- **Apply it** after the PR merges: `pendulum handover <issue>` in a clone. It accepts the comment only from the App you name with `--app <id>` (`PENDULUM_APP_ID` or `PENDULUM_LOCAL_APP_ID`) or from someone who can write. It shows the diff and stops; nothing in your clone changes.
- **Read the diff before you push.** Workflows run with the repository's secrets, and an `on: push` workflow runs as soon as its branch is pushed. `.github/hooks/`, `.github/copilot/` and `.claude/` or `.codex/` settings run code on the machine of anyone whose agent works in a clone. `copilot-instructions.md`, `.github/agents/`, `.github/skills/` and `.agents/skills/` instruct every later AI agent. `CODEOWNERS` and `dependabot.yml` change who reviews and what gets updated.
- **Then** `pendulum handover <issue> --push` commits that diff without a checkout, pushes it as `pendulum-handover/<issue>` and opens the PR. Remove `pendulum:handover` once it merges.
- **When the hand-over is all there is,** there is no PR; the Objective is Blocked until you apply it and close the issue.
- **On the scorecard,** file the Objective whole, protected part included. Pass the owner step's time to the scorer as `--owner-minutes <issue>=<minutes>` ([bench/README.md](../bench/README.md), Workflow hand-over).

To have Pendulum build on a protected change, land that change yourself first.

## Commands

Pendulum's skills ([Agent Skills](https://agentskills.io), under [`plugin/skills/`](../plugin/skills/)) load the same way in Claude Code, Codex and GitHub Copilot CLI. Ask in plain words, or use the command if your session picks the wrong skill. Claude Code names each `/pendulum:<skill>`; Codex and Copilot list them among their skills.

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

Install Pendulum as a plugin ([Quick start](../README.md#quick-start)). Skill-only installers such as `npx skills add` and `gh skill install` copy the skills but not the plugin's scripts. Installed that way, no skill that uses those scripts works.

`/pendulum:pendulum-run --here` and `/pendulum:pendulum-review-here` run inside your own session, unsandboxed, as you. Pendulum's spending caps do not limit them.

On the command line: `gh workflow run pendulum.yml -f issue=<number>` starts one Objective now. Local mode has `pendulum serve`, `pendulum run <issue>` and `pendulum review <pr>`. `pendulum wait` waits for the queue's next event on any route ([LOCAL.md](LOCAL.md#run-it)).
