# The cost report

`pendulum report` prints Markdown or, with `--json`, precomputed figures from Pendulum's records. The [report skill](../plugin/skills/pendulum-report/SKILL.md) presents them without deriving dollar figures.

```sh
pendulum report [--since DATE] [--until DATE] [--issue N[,N...] | --label NAME | --parent N | --compare A,B | --compare-label A --compare-label B] [--json] [--max-calls N] [--by account] [--rates MODEL[,MODEL...]] [--findings] [--app ID] [--self LOGIN]... [--repo OWNER/NAME]
```

- **Scope.** `--since` and `--until` give a period (a date, or a time with its zone; `--until` exclusive): every Objective with a stage that started in it. `--issue`, `--label` and `--parent` (its sub-issues) give a set, read whole unless a period is also given. With neither, the period is the 30 days before `--until` (or now), from that day's UTC midnight (`scope.defaultPeriod`). A decision-spend line counts when its UTC day starts in the period.
- **Reads.** Every marker the report needs is in issue comments: `--issue` reads each issue's, otherwise one paged repository-wide read. An Objective whose issue predates the period has its thread read back to the period's start, so consecutive periods add up. The issues and the PRs on `pendulum/<n>` branches give outcomes. Nothing is written.
- **Summaries.** The report uses a trusted merged card covering the whole run within the period if every stage has pass figures and no stage comment changed later. `--by account` and `--rates` always read stages.
- **Usage artifacts** are read only for a stage whose comment lacks its dollars (no spend line), ledger or model; a spend line's dollars win. One from a fork's run, or naming no repository id, is never read (`artifact-foreign`). Downloads (`gh run download`) are cached by artifact id under `$XDG_CACHE_HOME` (else `~/.cache`; `~/Library/Caches` on macOS) in `pendulum/artifacts/<API host>/<owner>/<name>/`. In a clone, local mode's records in `<clone>/.pendulum/<n>/` are read.
- **Budget.** It prints its planned GitHub API calls to stderr, stops at `--max-calls` (300 by default), prints what it read with `source.complete` false, and exits 3. What it did not read is runs of unknown cost for `stopped`; an Objective with unread PRs has outcome null.
- **Token.** Local mode's saved token, else your `gh` login.
- **Trust.** A marker counts only from Pendulum's own login (the token's), a `--self` login on a comment by someone who can push, or Pendulum's App. The App id comes from `--app`, else the repository variable `PENDULUM_APP_ID`, else its local copy (`~/.config/pendulum/repos/OWNER/NAME.json`), else `PENDULUM_LOCAL_APP_ID`. No name or slug stands in for the id. Without one, `source.missing` says `app-unreadable` or `app-not-given`; set it with `gh variable set PENDULUM_APP_ID --repo OWNER/NAME --body <id>`.
  - Someone who can push is the owner, or a member or collaborator with write, maintain or admin permission (one call per login). A permission not read (`author-unchecked`) or unreadable (`author-unverifiable`) is never trusted.
  - A stage comment by another login that can push, or through another App, is a stage of unknown cost (`unattributed`), its decision-spend lines decision calls of unknown cost. Anyone else's markers, `github-actions[bot]`'s included, count nothing.
  - `source.trusted` lists the trusted logins and App, and the `--self` logins refused, with why.

## Compare two arms

Tag each arm's Objectives `pendulum:experiment:<name>` ([USAGE.md](USAGE.md#run-an-experiment)), then:

```sh
pendulum report --compare sonnet,opus          # pendulum:experiment:sonnet against pendulum:experiment:opus
pendulum report --compare-label wave-6 --compare-label wave-7   # any two labels
```

- **Arms.** Each arm is every issue with its label, read whole (`--since` and `--until` refused). An issue in both arms is in neither (`comparison.inBoth`).
- **Who applied the label.** It counts only when its last applier (the issue's timeline) can push or is a named maintainer; anyone else's, a bot's or an App's is `untrusted` (`label-untrusted`), an unreadable applier's permission `unverifiable` (`label-unverifiable`).
- **Per arm:** n and outcomes; then, over merged Objectives, the median and p25..p75 of dollars per billing kind, model minutes, wall clock, review rounds and fix passes; and runs of unknown cost with reasons. Medians interpolate between the closest ranks.
- **Left out** (`leftOut`): a merged Objective with a run of unknown cost from every dollar measure, one missing a measure from that one. A kind's median counts an Objective billed at another kind as $0.
- **No claims:** no difference between arms, significance test or total across kinds; every measure carries its n. `totals`, `breakdowns`, `objectives` and `hotSpots` cover both arms together.

## Rate ratios

`--rates` names candidate models (`--rates gpt-6.1-terra,gpt-6-luna`). For each recorded model, each candidate's published rates over the model's own, weighed on its recorded token mix: one unitless ratio.

- **One vendor.** Both rates come from one vendor's published table (`other-vendor` otherwise). Pendulum holds OpenAI's (`plugin/scripts/lib/codex-prices.json`); Claude Code reports its own dollars, so Claude models get no ratio (`no-rate-table`). A candidate equal to the model is `same-model`.
- **The mix.** A model's tokens across its stages, split by pass where passes ran on several models; a Codex sub-agent thread is under its own model. A stage whose pass models are not recorded (`pass-models`, `sub-agents`), or reporting no tokens (`no-tokens`), gives no ratio.
- **The weighing** follows the cost join: uncached input, cache reads, cache writes and output each at their rate, requests over `longContextAbove` at long-context rates. An unknown long-context share gives no ratio (`long-context`), nor an ended promotional rate (`price-ended`).
- **No dollars:** never what another model would have cost.

## Rules

- **Dollars** are vendor-reported (Claude Code's `total_cost_usd`, Copilot's AI credits, the Vercel AI Gateway's or OpenRouter's cost, the sandbox vendor's usage at list rates), API-reported tokens at the published rate (the Codex price table), or unknown; never estimated. The report and the scorer share one cost join (`plugin/scripts/lib/cost-join.mjs`), counting each stage once.
- **Totals stay split by billing kind** and are never added together: `api` (billed per use on a key), `subscription` (API-equivalent, on a subscription), `credits` (Copilot AI credits, billed to the seat), `unknown` (billing not recorded) and `sandbox` (the cloud sandbox vendor).
- **Unreported spend** is runs of unknown cost with reasons, never $0.
- **Runs in flight** read `running` while the Objective carries `pendulum:running` and the spend line is on its newest stage comment; then `unreported`.
- **Hot spots** and **faults** are ranked by exact counts and ratios, never flagged against a threshold.
- **Privacy:** no reason, Block text, task card, transcript or credential is in the report; an account only with `--by account`.

## Schema

The JSON's `schema` is `pendulum-report/2`. Renaming, removing or retyping a field, or changing what it measures, makes a new version; adding one does not. Dollars are USD to a millionth.

- A **cost** is `{usd: {api, subscription, credits, unknown, sandbox}, unknownRuns, unknownDecisionCalls, unknownUnsplitRuns, unknownWhy}`: known dollars per kind (0 for none), runs of unknown cost, the decision calls among them (`unknownDecisionCalls`), the runs no record classes either way (`unknownUnsplitRuns`), and reason codes.
- A **pass** is a harness pass (work, review, answer, fix or conflict). A decision record (a stage's decision calls, one ledger entry) is no pass; `decisionRecords` counts them.
- **Model minutes** run from a harness pass's start to its end. A decision record has none.
- **Tokens** are `{input, output, cached, written}`, summed where reported (input includes cache reads and writes), else null.

| Field | What it holds |
| --- | --- |
| `schema`, `repository`, `generatedAt`, `pendulum` | `pendulum-report/2`, `OWNER/NAME`, when it was made (ISO), the Pendulum release that made it |
| `scope` | `since`, `until`, `defaultPeriod`, `issues`, `label`, `parent`, `compare` (the two arms' labels, or null), `by` |
| `words` | The label for each cost kind, to use exactly |
| `totals` | `objectives`, `stages`, `passes`, `decisionRecords`, `cost`, `tokens`; `asked`, `churn` (the Objectives' rows summed), `ahead`; `perMerged` ([Per merged Objective](#per-merged-objective)) |
| `unknown` | `runs`, `decisionCalls`, `unsplitRuns`; `stages` (stages with unknown cost); `reasons` (`{code, stages, runs, text}`; `runs` null when a stage gives the code beside another); `items` (`{issue, stage, runs, decisionCalls, unsplitRuns, why}` per stage; `stage` null for an Objective's unread comments) |
| `breakdowns` | Rows `{key, stages, cost, tokens}` (`key` null where no record names it), each covering the totals. `stage`: `work`, `rebase`, `review`, `decisions` (decision calls outside a stage). `pass`: by ledger label without its count (`work-2` is `work`), with `passes`, `decisionRecords` and `modelMinutes` for `stages`, `spendLineStages` (stages with no ledger, booked by their spend line's `usdByPass`), a `worker-key` row (no passes): the worker's own commands' spend on the relayed worker key, out of its pass's row, and a last null-key row for dollars no pass names (never negative). `model`: by the model each pass ran on ([Dollars by model](#dollars-by-model)), with `basis` and `usdPerModelMinute`. `harness`; `version` (the release that ran the stage); `route` (`actions`, `local`, `sandbox` from the spend line, `decisions`, or null); `day` (each stage's UTC start date, oldest first); `account` only with `--by account` |
| `findings` | `outcomes` (the outcome codes, in order), `totals`, `byReviewer`, `byStage`, `list` ([Review findings](#review-findings)) |
| `objectives` | One row per Objective, below |
| `checkCosts` | Grouped by exact `command` and `machine` (system, arch, threads), ranked by latest wall time. Chronological `runs` give each Objective’s last full pass with `issue` and measurements. Missing figures are null |
| `hotSpots` | Each `{rankBy, items}`, largest first: `reviewLoops` (`issue`, `reviews`, `reviewerPasses`), `answerAndFixPasses` (`unrecorded`: Objectives with no ledger), `cacheWriteShare` (per pass label), `costPerModelMinute` (`model`, `billing`, `usd`, `pricedMinutes`, `pricedPasses`, `usdPerModelMinute`), `blockedOrUnmergedSpend` (Objectives ended Blocked or closed unmerged: `stages`, `cost`), `blockedStages` (stages whose spend line records `exit` `blocked`: `stages`, `keys`, `cost`; `unrecorded`: Objectives with a stage that does not say) |
| `faults` | Each `{rankBy, items}`: [Faults](#faults) |
| `comparison` | Null without `--compare` or `--compare-label`. Else `inBoth` and two `arms`: `label`, `experiment`, `n`, `outcomes`, `merged`; `usdPerMerged` (per kind), `modelMinutes`, `wallMinutes`, `reviewRounds`, `fixPasses`, each `{median, p25, p75, n, leftOut}`; `findings`, `unknown`, `untrusted`, `unverifiable`, `unchecked`, and per-Objective `objectives` |
| `rates` | Null without `--rates`. Else `words`, `usable` (false when no ratio could be weighed), `candidates`, `basis`, `tables` (`{vendor, file, date}`), `items` (`{model, rateOf, candidate, candidateRateOf, vendor, mix, long, ratio}`) and `skipped` (`{model, candidate, why, text}`) |
| `source` | `complete`, `stoppedAt`, `maxCalls`, `calls` (`planned`, `plannedAtLeast`, `made`, `byKind`), `trusted` (`logins`, `refused`, `app`, `appFrom`, `appWhy`), `read` (counts of comments, issues, PRs, artifacts, local records and `summaries`), `missing` (below) |

Each `objectives` row holds:

- `issue`, `title`, `url`.
- `outcome`: `blocked` or `question` by state label; `open` while the issue is open; `merged` when the newest PR on `pendulum/<n>` from the repository merged; else `closed-unmerged`; null unread.
- `stages` (`work`, `rebase`, `review` counts) and `reviewRounds` (review stages that ran a pass, each counted once per review pass it ran).
- `passes` (`total`, `answer`, `fix`) and `decisionRecords`, null unless every stage has a ledger.
- `cost` and `tokens`.
- `modelMinutes`: to a hundredth; null unless every stage has its ledger, none is unattributed, and every harness pass has its times.
- `usdPerModelMinute`: per billing kind, `{usd, pricedMinutes, pricedPasses, usdPerModelMinute}` over timed passes with all dollars reported; `unpricedPasses` counts the rest.
- `findings`: its review findings; null with no findings record.
- `asked`, `churn`, `ahead`: [Where the dollars went](#where-the-dollars-went).
- `started` (first activation), `merged` (its last merge), `wallMinutes` between them, and `clockWhy` when any is null: `not-merged`, `outcome-unread`, `no-card`, or `no-label`.
- `route`: one route, `mixed`, or null when not recorded.
- `blockedNotices`: Pendulum's Blocked notices in the period (a repeated Block updates its one notice).
- `running`: whether the issue carried the Running label when read.
- `stageTimes`: `{stage, key, time}` per attributed stage, `time` as in [Where a stage's time went](#where-a-stages-time-went).
- `time`: its finish card summary's [roll-up](#where-an-objectives-time-went), else null.

`source.missing` lists `{code, count, counts, issues, text}` for each thing not read or not recorded. `count` is in the code's own unit; `counts` is `{objectives, stages}`, each null where the code concerns neither.

| Code | Meaning |
| --- | --- |
| `stopped` | The call budget ended the reads |
| `comments-stopped` | An Objective's comments not all read; the rest are runs of unknown cost |
| `stopped-before-records`, `ledger-stopped`, `model-stopped` | Usage records, ledgers or models the budget did not reach (`ledger-stopped` lists `stages`) |
| `app-unreadable`, `app-not-given` | No App id: the variable gave 403, or is not set |
| `self-unknown` | The login the token belongs to could not be read |
| `unattributed` | Stage comments Pendulum cannot attribute to itself |
| `author-unchecked`, `author-unverifiable` | Records by a member or collaborator whose permission was not read, or gave 403 |
| `label-untrusted`, `label-unverifiable`, `label-unchecked` | An arm's label whose applier cannot push, could not be read, or was not reached |
| `in-both-arms` | Issues in both arms |
| `no-record` | A stage with no spend line and no usage record read |
| `no-ledger`, `no-model`, `no-version`, `route-unrecorded` | Stages with no recorded ledger, model, Pendulum release or route |
| `ledger-overruns` | Stages whose passes name more than the stage's own figure (lists `stages`), the excess in the pass breakdown's null row |
| `issue-unread` | Issues that could not be read |
| `no-link` | Paged reads that ended on a full first page with no `Link` header |
| `artifact-foreign`, `artifact-expired`, `artifact-failed`, `artifacts-unreadable` | Usage artifacts from forks, expired, failed to download, or unreadable by the token |

## Where the dollars went

Each Objective's `asked` and `churn` are its finish card's breakdown ([USAGE.md](USAGE.md#the-finish-card)), from each stage's spend and rebase lines. A stage with no spend line stays whole under its own kind, so a merged Objective reads the same from its summary as from its stages.

- `asked`: `{what, usd, unknownRuns}`, `what` one of `work`, `review`, `answer`, `fix`, `decision` (calls inside a stage) or `sandbox` (the cloud sandbox vendor).
- `churn` (overhead Pendulum caused): `{row, stages, usd, unknownRuns}`, `row` one of `rebase-conflict`, `rebase-clean`, `restack-conflict`, `restack-clean` (a built-ahead Objective's rebase), `catch-up`, `judge`, `block`.
- `ahead` (the summary's too): `{on, ms}`, stage time while blocker `on` was open, or null; in `totals`, `{objectives, ms}`.
- Rows add up to the Objective's stage dollars; decision calls outside a stage and runs the budget stopped are in neither. Reasons for unknown runs are per stage, in `unknown.items`.

## Per merged Objective

`totals.perMerged` measures the Objectives merged in the period (at or after `--since`, before `--until`; with no period, every merged one of the set), each with all its stages, even those outside the period, so its figures may exceed its row's.

It holds `n`, then `usd` (per kind, over those with no run of unknown cost), `reviewRounds`, `fixPasses` and `wallMinutes`, each `{median, p25, p75, n, leftOut}`, `leftOut` the count it leaves out. `perMerged.leftOut` lists `{issue, why}`, `why` a list of:

- `comments-stopped`: the budget stopped before its comments were read.
- `no-records`: its thread holds no cost record.
- `unknown-runs`: a run of unknown cost, so no dollars.
- `no-passes`: no fix pass count.
- `no-clock`: no wall clock; its row's `clockWhy` says why.

## The finish card's summary

The [finish card](USAGE.md#the-finish-card) stores its figures below `<!-- pendulum:<n>:finish -->` as `<!-- pendulum:<n>:summary {...} -->` (one JSON line with `<` and `>` escaped).

- Readers use stage records if the summary is invalid or `v` differs from 1.
- Dollars are to a millionth, `cents` are the card's whole cents, times are ISO, and `ms` and `wallMs` are milliseconds.
- The report reads it only from a merged card with at least one stage. A card for another end writes `merged` null, `end` (`blocked`, `question`, `closed`) and `ended`.
- Over 30,000 characters, omit stage `checks` (read from comments), then null out stage `passes`, then omit the summary. Comments allow 65,536 characters.

| Field | What it holds |
| --- | --- |
| `v`, `pendulum`, `issue` | Version, the Pendulum release that posted the card, the issue |
| `started`, `merged`, `wallMs` | The card's clock and its wall time; `wallMs` is null with no recorded activation |
| `workMs`, `waitMs`, `waits` | Work, waiting and recorded waits `{kind, why, start, end, blockers}`, oldest first. `kind` is `blocked-by`, `paused`, `blocked`, `question` or `draft`. `why` is `blocked-by`, `usage-limit`, `outage`, `you` or null. `blockers` names the blocking issues. Overlaps count once |
| `prs`, `commits`, `additions`, `deletions`, `files` | The merged PRs and their change, summed over a split |
| `checks`, `reviews` | `{passed, failed, required}` of the gating checks; `{count, findings}` of Pendulum's reviews |
| `stageCounts` | `{work, rebase, review}`; a build and a split part are `work` |
| `passes`, `decisionRecords`, `modelMinutes`, `tokens` | As the report's Objective row counts them |
| `labelled`, `labelledWallMs` | The scorer's first activation and the wall time from it to the merge |
| `cost` | `{usd, cents, unknown, why, byBilling}`, sandbox included |
| `sandbox` | The cloud sandbox's own `{usd, cents, unknown, why, foreign}`, or null |
| `stages` | Chronological `kind` (`build`, `part`, `work`, `rebase`, `review`), `key`, `part`, `model`, `harness`, `version`, `ms`, `usd`, `cents`, `unknown`, `why`, `byBilling`, `sandbox`, `churn`, `tokens`, `passes`, `noPass`, `reviewPasses`, `time`, `unattributed`, `checks` |
| `stages[].checks` | Local `command`, `machine`, `kind`, `ok`, `at` (end, Unix milliseconds), `wallMs`. Linux records `cpuSeconds` (larger of reaped and sampled tree CPU) and `peakBytes` when available. `peak` is `exact` for a dedicated cgroup or `sampled` for the process tree’s anonymous RSS measured every second after launch |
| `stages[].passes` | Null with no ledger; else per pass kind, in order of first pass: `kind`, `passes`, `cost`, `tokens`, `minutes`, `harnessMinutes` (without decision records; omitted when equal), `untimed`, `cache` (`{passes, written, input}`), `priced` (`{minutes, passes, cost}`) and `unpriced`. Empty fields are omitted |
| `asked` | `{part, what, usd, cents, unknown, byBilling}` |
| `churn` | `{row, stages, usd, cents, unknown, byBilling}` |
| `time` | The [roll-up](#where-an-objectives-time-went), or null with no clock |

## Where a stage's time went

Each work stage records its wall time in parts, `time`, from its harness stream (`events.jsonl`) at its end (`plugin/scripts/lib/stage-time.mjs`), in milliseconds, in the usage record, spend line, finish card and `objectives[].stageTimes`.

| Field | What it holds |
| --- | --- |
| `passMs` | The harness passes' wall time |
| `modelMs` | The main session waiting on its model, including harness start-up |
| `toolMs` | A main-session tool call open, or a background command running between turns |
| `subagentWaitMs` | A main-session sub-agent call open, or a background sub-agent running between turns |
| `idleMs` | From the exit record's last write to the end of its pass |
| `otherMs` | Between turns with nothing running |
| `subagentModelMs` | The sub-agents' own model time, summed; beside the parts above, not in them |
| `overlapMs` | The part of `subagentModelMs` that overlapped other model time |
| `slowest` | The three slowest main-session commands: `{command, ms}`, `command` its first 80 characters |

`modelMs`, `toolMs`, `subagentWaitMs`, `idleMs` and `otherMs` add up to `passMs`. Codex's stream has no event times: a Codex stage has `passMs` alone, every other field null (not recorded, never zero). Copilot's stream records no background tasks, so its between-turn time is `otherMs`. A stage with no harness pass has no `time`.

## Where an Objective's time went

The finish card splits the clock into `parts` (`plugin/scripts/lib/objective-time.mjs`), each moment in the first covering it, adding up to `wallMs`:

1. A harness pass by ledger label: `build` (work), `conflict`, `review`, `answer`, `fix`.
2. In a stage: `validation` (a command running), `checks` (waiting on GitHub's checks), else `stage`.
3. The card's waits include `blocked`, `onHold` (paused, a Question), `blockedBy` and `draft` (back in Draft after activation), followed by `mergeQueue`.
4. From an exit record to the next stage: `blocked`, `onHold`, `checks`, `defaultBranch`, `outsideReview`, `ready` (after a review), `queued` (after work).
5. `starting` covers the remaining time before the first stage, `between` the rest.

The `<!-- pendulum:steps {...} -->` marker records `commands` (command, span, outcome and local measurements), `waits` (spans) and `fixes` (time and check). Oldest entries drop past 8,000 characters (`more`). The roll-up groups overlapping commands by kind and text, with `fixes`, `rounds` per PR and `unsplit` stages missing steps.

## The per-pass ledger

Each stage's usage record (`result.json`, in the Actions artifact `pendulum-usage-<n>[-review]` or local mode's `<clone>/.pendulum/<n>/usage-*/`) carries `ledger`: one entry per harness pass and decision record. Its fields are `label`, `decision`, `calls`, `model`, `effort`, `started`, `ended`, `usd`, `usdUnknown`, `usdUnknownWhy`, `billing`, `usdByBilling`, `workerKeyUsd`, `tokens`, `resumed` and `firstCache`. The record's dollars are its passes' sums, plus any relayed-key spend outside every pass (`workerKeyUsd`). The artifact is kept 90 days.

The progress card keeps each stage’s ledger after its spend line, `<!-- pendulum:ledger {...} -->`, numbers and labels only: `v` (release), `m` (model), `b` (billing), and `p`, one entry per pass with the usage ledger's figures.

- **Models:** a model is written only when the harness line names it, so an id the harness resolved itself (a Bedrock ARN names an AWS account) never reaches the comment. A stage whose harness line names none (Copilot at its default) writes its usage record's.
- **Size:** a line over 6,000 characters, or taking the comment past 60,000, is replaced by `{"cut": N}`; the usage record stays that stage's ledger.
- **Use:** the report reads the line for passes, tokens, model and release; never for dollars, which always come from the spend line.

### Dollars by model

`breakdowns.model` books each stage's dollars, unknown runs and tokens by the model each pass ran on (`basis.pass`), where its ledger line (or local record in this clone) names it: a review stage's review pass under the reviewer's model, its answer and fix passes under the worker's.

- **Claude per-model usage:** a local record's Claude Code per-model usage that matches the ledger's harness passes exactly books the stage, so sub-agent models get their own rows.
- **Unpublished names:** a model name counts only if the stage's harness line publishes it; a self-resolved name (a Bedrock ARN, an alias such as `opus`) is never a row.
- **By stage:** what no pass names stays under the stage's own model (`basis.stage`), as does a whole stage with no usable ledger, or whose passes exceed its own figures.
- **Counts:** a stage counts once, under its own model, so a row's dollars may include other stages' passes: dollars over `stages` are no cost per stage.
- **Model names:** an OpenAI model is named by the Codex price table's id, after prefix and alias (`openai/gpt-6.1-sol` is `gpt-6.1-sol`). A Copilot catalog name for a Claude model maps to its Anthropic API id via `plugin/scripts/lib/claude-models.json` (`claude-sonnet-5.5` is `claude-sonnet-5-5`).

## Review findings

Each review stage records finding outcomes in its `<!-- pendulum:findings {...} -->`: `pr`, `reviews` (its reviewer's reviews) and `items`, each `{id, outcome, review, from, listed}`. `from` names an outside reviewer, such as code scanning; `listed` is true for an `open` finding with no check of its own. Past 8,000 characters, `more` counts findings left out. The finding check (`plugin/scripts/lib/finding-check.mjs`) writes each outcome from the branch it took, never from a reply's words.

| Outcome | When |
| --- | --- |
| `fixed-test` | The test the answer named fails without the fix and passes with it, and the finding is resolved |
| `fixed-verdict` | The reviewer's re-check judged it `fixed`, and the finding is resolved |
| `answered` | The re-check judged it `answered` (an entry, rule or maintainer's decision permits the code), and the finding is resolved |
| `deferred` | On a split part that is not the last, the re-check judged it `deferred` to plan items still open for later parts, each checked open, and the finding is resolved |
| `not-fixed` | The named test failed on a head not known green, or the re-check judged it `unresolved` |
| `not-checkable` | No verdict and no deciding test: the answer stands unjudged |
| `open` | No answer from Pendulum in that stage, or its resolution could not be posted |

Pendulum never resolves a thread a person who can push started: there `fixed-*`, `answered` or `deferred` means judged, thread open.

The report reads findings lines only from Pendulum's own review sections. A finding's outcome is the latest recorded before `--until`; it counts in the period when the stage that raised it started there.

- `totals` and each Objective's `findings`: `findings`, `outcomes` (a count per code), `reviewStages` (review stages with a findings record), `cost` (those stages' dollars) and `unnamed` (findings counted but not named).
- `byReviewer`: `{key, outside, findings, outcomes, reviewStages, cost}`. `key` is the reviewer model, or an outside reviewer's login (`outside` true; its `reviewStages` and `cost` null).
- `byStage`: `{issue, stage, model, findings, outcomes, cost}` per review stage in the period.
- `list`: null without `--findings`, which reads each such PR's comments. Else every finding of the Objectives merged in scope, whenever raised: `objectives`, `noRecord` (issues with no findings record), `unnamed`, and `items`: `{issue, pr, id, from, outcome, url, path, line, entry, text, textWhy, answer, answerWhy}`. `from`: an outside reviewer's login; `entry`: the acceptance entry named (null: `text` says what it concerns); `textWhy`: `stopped` or `missing`; `answer`: Pendulum's latest, `{url, text}`; `answerWhy`: `stopped` when `--max-calls` left answers unread. Texts are untrusted (code spans in the Markdown). On request the skill [proposes a check for each repeated cause](../plugin/skills/pendulum-report/repeats.md).

## Faults

A stage's end records its faults in its usage record (`faults`) and progress comment (`<!-- pendulum:faults {...} -->`): `kinds` (`sandbox-start`: a sandbox failed to start a command; `subagent-stopped`: its harness stopped a sub-agent), `unjudged`, `failed` (a count) and `reds`. Pendulum's commands mark their start (never red); the decision model judges failed harness commands at triage's floor (none: `unjudged`). A red is its command, or its check, failed step and annotated tests (`path`, `title`), never text.

- `repeated`: per kind, `stages`, `objectives`, `first`, `last`, `unjudged`; `unrecorded`: stages with no faults line.
- `reds`: in more than one Objective.
- `daily`: per UTC `day`, each red in two or more of its stages: `stages`, `objectives`.
- `pendulumBlocks`: Blocks in the period with exit cause `pendulum`; `uncaused`: with none.
- `updates`: PRs Pendulum moved onto the default branch again with no merge between ([USAGE.md](USAGE.md#the-merge-order)), the last move in the period: `issue`, `pr`, `updates`, `first`, `last`, `merged`, `closed`.

## The context report

```sh
pendulum report --context [--since DATE] [--until DATE] [--issue N[,N...]] [--artifacts] [--json]
```

`--context` reads the sessions saved beside usage records, one model call at a time: this clone's own (`.pendulum/<n>/usage-*`) with no GitHub call, and with `--artifacts` the Action's usage artifacts, each downloaded once, within `--max-calls`. Per harness and model: the calls and their context, the bill by component (cache reads, first reads, first calls, uncached rereads, output, long-context premium) and by what each call was for, and tool output sizes. The same by stage, thread and model, and for sub-agents by agent type, copied context and model, with their share of each stage kind's dollars. A call counts once, by its own time.

Every figure is in tokens, with dollars beside them for Codex alone, each call at its model's rates in `codex-prices.json`. Claude Code reports dollars per run, not per call, and Pendulum holds no Claude price table, so its calls have none; `source.reported` gives what Claude Code reported for the records read. Sealed sessions (a public repository's artifacts) are counted, never opened; Copilot's saved sessions are not read yet. The JSON's fields (schema `pendulum-context/1`): [context.md](../plugin/skills/pendulum-report/context.md).
