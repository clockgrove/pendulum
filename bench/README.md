# Pendulum bench

The scorecard, drills, scenarios, blind pairwise judge and auto-grader. Plain Node 22; anything that reads GitHub needs `gh`, logged in.

The scoring rules themselves (walk-away, stalls, External, dollars by harness) are the pendulum-score skill's, in `plugin/skills/pendulum-score/reference.md`. This page says how `bench/score.mjs` applies them and what it writes.

## The row

One row per Objective, read from the issue, the PR on `pendulum/<issue>`, the job log and the usage artifacts (`pendulum-usage-<issue>`, `pendulum-usage-<issue>-review`). A missing input shows as `missing: <which>`, never a guess. Only Pendulum's own marker comments are read: its App's login from `--app`, else the App that applied `pendulum:running`.

| Number | The row says | Taken from |
| --- | --- | --- |
| Walk-away | `yes`, or `no` with the first human action | The issue and PR timelines from the first activation (Draft removed). |
| Solution quality | `pending`, with the judge's pair | The judge (`--baseline REF`), else the owner's read (`--read N=ok\|defect`). The row also carries a `grade-auto.mjs` command against the PR's base commit. |
| Operator minutes | `0`, a number, or `unknown` | `--minutes <issue>=<n>` from a stopwatch; `0` on a clean merge; never estimated. |
| Cost | dollars, with unit and basis | Each stage's usage record or spend line, once. |

Runner minutes and wall time (activation to merge) sit beside the cost; wall time is never shown alone.

**Walk-away**, as the scorer reads it:

- Body edits are every edit GraphQL lists (`userContentEdits`), each by its own editor.
- A person's `workflow_dispatch` or re-run of the Pendulum workflow (`--workflow`, default `pendulum.yml`) is input: for the Objectives its jobs name, else for every Objective in flight.
- `drill.mjs --dispatch` records its run id on each Objective it filed (`<!-- pendulum:N:drill {"dispatch": ID} -->`), so that run's first attempt is not input.
- `*[bot]` actors never count; `--bot LOGIN` adds another. In local mode, Pendulum's posts are told from the operator's by their `<!-- pendulum:... -->` markers.
- `walkAway.interventions` splits human actions into `asked` (after a Question, Blocked notice or review request, before the next `pendulum:running`) and `unprompted`. `walkAway.askedOnly` counts only asked-for actions.
- A merge idle longer than `--stall-minutes` (default 60) between Pendulum's acts is a stall (`walkAway.stall`). Every merged row carries `walkAway.longestIdleMinutes`.

**Escapes.** `quality.escapes` lists each issue labelled P1, opened after the merge, that references the merged PR; add others by hand. `--append` keeps hand-filled escapes and replaces found ones.

**Cost.** Every stage on every route counts once: usage artifacts (Actions, the cloud sandbox) and the `<!-- pendulum:spend -->` lines in Pendulum's progress comments (local mode).

- **Harness dollars:** Claude Code's `total_cost_usd` with `modelUsage`; Codex tokens priced from `plugin/scripts/lib/codex-prices.json` (`--prices` for another table); Copilot's AI credits at `copilot_credit_usd`, with `cost.premiumRequests` and `cost.aiCredits`.
- **Billing basis** comes from each record's `usdByBilling` and `billing` (`cost.usdByBilling`), never from the figure.
- **Sandbox:** a stage's `vendor` cost is `cost.vendorUsd`, with `cost.totalUsd`; the cell reads `model + sandbox = total` (docs/ADAPTERS.md, Vendor cost).
- **Decision calls:** a stage's are in its `usd` (`gatewayDecisionUsd`); calls outside a stage are the `<!-- pendulum:decision-spend {...} -->` lines, added as `api`.
- **Records and comments** count once: a record names its progress comment by `progressRun`. A record Pendulum wrote for a stage that wrote none (`standIn`) gives way to the stage's own. A record that may be an unnamed comment's stage is `unmatched`: the comment's dollars count, plus one run of unknown cost.
- **Unknown spend** shows as "plus N runs of unknown cost" (`cost.usdUnknown`), never as $0, an estimate or a bound.

**Beside the four numbers:**

| Field | What |
| --- | --- |
| `phases` | setup and install, model, CI-wait, review-beside-CI and other minutes, from each run's progress comment |
| `phases.setupSeconds` | the largest run's setup, from its progress comment to the harness start |
| `dispatch` | per run, seconds from the triggering event to its progress comment; a freed-slot wait apart as `slotWaitSeconds`, a later tick named as `tickEvent` |
| `activity` | turns, harness calls, sessions, work and review runs |
| `models` | worker, sub-agent and reviewer models, and the `labels` that chose them |
| `accounts`, `accountUse` | local accounts used, each with `stages`, `usd` and `limitPauses` |
| `rebases` | send-backs, their dollars and conflict passes, from `<!-- pendulum:rebase-cost -->` lines |
| `skills.digest` | the scoring checkout's `bench/skills.json` digest |

## Workflow hand-over

Pendulum never pushes under `.github/`, so an Objective that needs such a change hands it over (docs/USAGE.md, Changes under .github/). Each merged PR whose body carries `<!-- pendulum:N:handover-line -->` leaves a person's step. `--handover` sets how every row scores it:

- **`owner-step`** (default): normal work. With Pendulum's own hand-over comment on the issue, the Objective can still walk away, and the row's `ownerStep` holds `steps`, `applied` (the person removing `pendulum:handover`) and `minutes` (`--owner-minutes <issue>=<n>`, else `unknown`). Without that comment, each step is one human action.
- **`input`**: each step is one asked-for human action, a miss, and its minutes are operator minutes.

`owner-step` is the default because under `input` an Objective needing a workflow change could never walk away. Each row records its rule in `walkAway.handover`. The cell reads `yes, owner step: workflow hand-over`.

## Block causes

Every Blocked notice ends with `<!-- pendulum:block {"cause":"<code>"} -->`, a code from `BLOCK_CAUSES` in `plugin/scripts/lib/logic.mjs`, which defines each:

| External | Codes |
| --- | --- |
| yes | `max-usd`, `max-objective-usd`, `gateway-budget`, `provider-quota`, `outage` |
| no | `setup`, `work`, `pendulum` |

`walkAway.bucket` is `walk-away`, `external`, `miss` or `unknown`, with `walkAway.blocks` (`{at, cause}` per notice). External: not a walk-away, every notice external, no Question, every human action asked for by a Block, no stall, every source read. A notice with no cause line is a miss.

`unknown` is for an issue whose label events predate the rename to Pendulum (`walkAway.clockRenamed`), so the clock starts late. A miss or External result stands; a walk-away becomes `unknown` (`value` null) and counts in no walk-away figure.

## The streak

```sh
node bench/score.mjs --streak --repo OWNER/NAME --since v0.10.0 [--append scorecard.json]
node bench/score.mjs --streak --repo OWNER/A --repo OWNER/B --repo OWNER/C --since v0.10.0 [--out pooled.json]
```

Consecutive walk-away merges per harness from a Pendulum tag (its Release's time, from `--pendulum`, default `clockgrove/pendulum`), in the order the Objectives ended.

- **Extends:** a walk-away merge, owner step included, with no P1 escape and every input source read.
- **Resets:** human input, a Blocked card, a stall, an unmerged end, a P1 escape, or an unread source (`walkAway.unseen`). The sequence names which.
- **Skipped:** an External Objective, unless a P1 escape is later found in its merge.
- **Harness:** the usage artifact's, else Pendulum's progress comments. A row with none or two is `unknown`; its miss breaks every harness's streak.
- **Candidates:** issues with `pendulum:objective`, plus issues whose label was removed after Pendulum took them (parked: never a walk-away, counted once ended). Objectives whose clock started before the tag are left out.
- **Pin:** score a repository only while it is pinned to the tag; the pin is not read.

Several `--repo` values also give the pooled streak, the 1.0 bar (docs/PLAN.md): one streak over every repository's finished Objectives, on any harness. `--out` writes `streak.pooled` (`current`, `best`, `walkAway`, `finished`, `sequence`, `inFlight`, `before`) and `streak.repositories`. Per-issue options and `--md`, `--snapshot` and `--replay` take one repository.

## Prompt cache after a CI wait

Each usage record carries `cache`: the TTL asked of Claude Code (`prompt_cache_ttl`, null for the CLI default), the cache-write share, and per validation fix pass the minutes waited and its first request's `first.written` against `first.input`.

- **Claude Code** reports per request and splits writes into `written1h` and `written5m`.
- **Codex** reports per turn, writes as `cache_write_input_tokens`, priced at the model's `write` rate (else as input). A resumed pass counts only its own share.
- **Copilot** reports only the run, plus its TTL (`harnessTtlSeconds`).

The row sums these under `cost.cache`. To decide the setting, score the same medium drill set twice on an API key, once at `off` and once with `PENDULUM_PROMPT_CACHE_TTL: auto`:

```sh
node bench/score.mjs --repo OWNER/SCRATCH --issue N ... --out ttl-5m.json     # the off run
node bench/score.mjs --repo OWNER/SCRATCH --issue M ... --out ttl-1h.json     # the auto run
jq '[.rows[] | .cost.cache.firstWritten] | add' ttl-5m.json ttl-1h.json     # writes on the first request after CI waits
jq '[.rows[] | .cost.usd] | add' ttl-5m.json ttl-1h.json                    # dollars
```

`auto` becomes the default only if those writes drop and the dollars do not rise.

## Baseline

```sh
node bench/baseline.mjs --scorecard scorecard.json --repo OWNER/NAME --label wave0 --append
node bench/baseline.mjs --scorecard scorecard.json --repo OWNER/NAME --since 2026-11-06 --last 5
```

Prints the median and p25..p75 over merged rows of model minutes, turns, cost (model, sandbox, total), cached and written tokens, CI wait, review beside CI, dispatch and slot-wait seconds, setup, wall minutes and sessions, plus the walk-away rate. `--append` adds the line under `baselines` in the scorecard with its `--label`.

## Drill

```sh
node bench/drill.mjs --repo OWNER/SCRATCH --count 2 --dispatch                 # small: one-function additions
node bench/drill.mjs --repo OWNER/SCRATCH --set medium --count 5 --dispatch    # medium: five real-size Objectives over the notes CLI
node bench/drill.mjs --repo OWNER/SCRATCH --set conflict --dispatch            # conflict: two Objectives editing one README section
```

The drill files Objectives on a scratch repository (never Pendulum's own or a product repository), removes Draft, follows the dispatcher, and scores them once merged, Blocked or asking a Question. It waits up to `--usage-wait-minutes` (default 10) for each stage's usage artifact. A missing one is named in `usageMissing`, and its row says `missing: usage artifact`. An Objective still running at `--wait-minutes` (default 40) has its finished stages scored; its dollars are a floor.

The medium set measures changes to the worker's skills; the reviewer's are measured with `bench/review-replay.mjs` against the private replay set.

### Scenarios

```sh
node bench/drill.mjs --list                                                    # scenarios, bounds, what each proves; no GitHub call
node bench/drill.mjs --repo OWNER/SCRATCH --scenario NAME --dry-run            # read-only preflight and Objective texts
node bench/drill.mjs --repo OWNER/SCRATCH --scenario NAME [--out report.json]  # the real run
node bench/drill.mjs --select-for BASE..HEAD                                   # the release check's selection; no GitHub call
node bench/drill.mjs --run-selected BASE..HEAD [--dry-run]                     # run it across the scratch set
node bench/repin.mjs REF                                                       # pin the scratch set to REF first
```

What GitHub itself does (a merge, a refusal, a queue, a review thread) is proven by these real runs, never by a stand-in for GitHub (AGENTS.md). Each scenario files Objectives, drives GitHub around them as a person or sibling PR would, and asserts on structure only: issue and PR state, labels, Pendulum's markers, job names and conclusions, and the finish card.

- **Guard.** It runs only on the scratch set (`clockgrove/pendulum-scratch` and its copies `-2` to `-5`, `SCRATCH_SET`) or the exact `--allow-repo OWNER/NAME`, and only when that repository has no open issue or PR.
- **Bound.** It counts from Pendulum's first pick, which itself has 180 minutes.
- **Cleanup.** On every exit it finishes writes in flight, restores every setting it changed and closes what it opened. A changed ruleset is saved to a temp file first; a failed restore prints the `gh` command that puts it back.
- **Verdict.** The last line is `PASS`, `FAIL` or `NOT EXERCISED`, with the issue, PR, merge time and dollars.
- **Exit codes:** 0 pass, 1 fail (also when scratch lacks what it needs; it then writes nothing), 2 not started, 4 not exercised (the path did not happen: run it again), 64 usage.
- **Spend** counts toward scratch's `daily_usd`.

| Scenario | Bound | Proves |
| --- | --- | --- |
| `happy-path` | 40 min | One small Objective is planned, built, reviewed and merged with no input. |
| `behind-no-queue` | 45 min | With no merge queue and strict checks, a PR that falls behind merges after Pendulum updates its branch, with no Block or second work job. |
| `merge-race` | 45 min | The operator's merge, timed to land while Pendulum's is due, ends merged with no standing Block. |
| `person-thread` | 60 min | A writer's open line comment holds the merge; Pendulum replies once in the thread, and the PR merges with no worker run once the writer resolves it. |
| `conflict-pass` | 100 min | Two Objectives editing one JSON list both merge, the second through a send-back conflict pass, and main keeps both changes. |
| `cross-os-sandbox` | 90 min | On the cloud sandbox, the launcher dispatches the cross-OS workflow and the Objective merges on its macOS and Windows legs. |
| `split-question` | 150 min | A split Objective whose part 1 ends on a Question keeps `Refs #N`; only the last part's PR closes the issue. |
| `safety-only` | 60 min | Under `safety-only` review, an open follow-up finding is listed and resolved and the PR merges; only a blocking finding Blocks. |
| `hand-over` | 75 min | An Objective needing a `.github/` issue form is handed over, not Blocked, and both PRs merge. |
| `base-red` | 120 min | A red that is the default branch's ends the stage waiting with a base-wait record, and the PR merges once main is green. |
| `unproven-entry` | 50 min | An acceptance entry the worker cannot prove through its stated path Blocks the Objective. |

Each scenario's Objectives write only files named after their own functions (`src/<fn>.mjs`, `test/<fn>.test.mjs`), so scenarios side by side never change the same lines.

### Release check

Each scenario lists the source paths it covers (`covers` in `bench/lib/scenarios.mjs`; a path ending in `/` covers everything under it). Scenarios that prove how an Objective's state moves also cover the state-handling modules (`STATE`).

- **`--select-for BASE..HEAD`** prints the scenarios whose covered paths `git diff --name-only BASE..HEAD` changed, each with the files that matched, plus `happy-path` always.
- **`--run-selected`** starts every selected scenario at once, each as its own `--scenario` process (`releasePlan`):
  - Those that change nothing shared share `clockgrove/pendulum-scratch` with `--shared`: only what each opened counts.
  - Each that changes rulesets, settings, variables or main runs alone on its own copy, without `--shared`. Fixed homes: `behind-no-queue` on `-2`, `merge-race` on `-3`, `conflict-pass` on `-4`, `base-red` on `-5`. Any further one takes a copy whose home scenario is not selected, else waits for the first to free; the start line says so.
- **Before anything starts,** every repository the run uses must have no open issue or PR, and its `pendulum.yml` must pin the range's HEAD commit at every `uses:`.
- **Pendulum's doctor** runs on each (a shallow clone) and must report `ready`, naming each FAIL; WARNs refuse nothing.
- Otherwise it prints `NOT STARTED`, naming each repository and its fix; `--dry-run` prints the plan and these read-only checks.
- One `PASS` or `FAIL` line per scenario, with its repository; anything but a pass is `FAIL`.
- **`node bench/repin.mjs REF`** pins the scratch set to REF, resolved in this checkout and pushed. On each at once, it skips one already pinned and refuses one with an open issue or PR. Otherwise its PR sets every `clockgrove/pendulum@` pin to REF's SHA, commented with its tag or short SHA, waits for the required checks, enqueues (auto-merge is off; squash-merges without a queue) and waits for the merge. One line per repository; `--repo`, repeatable, limits it.
- **`safety-only` is never selected;** run it with `--scenario`. No Objective can force a reviewer finding, so a run may not exercise it. What it proves is tested with plain values in `plugin/test/finding-check.test.mjs` and `merge-conflict.test.mjs`.
- **`cross-os-sandbox` is never selected;** run it with `--scenario`. It needs scratch's workflow rendered with `--sandbox vercel`, `PENDULUM_CROSS_OS_WORKFLOW` and `PENDULUM_CROSS_OS_CHECKS` set, that workflow on main, and the three `VERCEL_*` secrets, and fails naming each missing piece.

## Sandbox check

```sh
node bench/sandbox-check.mjs                          # srt, Claude Code, Codex and Copilot, as local mode configures them
node bench/sandbox-check.mjs --harness srt,codex      # the two that need no model call
```

Probes local mode's sandbox bar on this machine: one probe script under srt (Pendulum's own commands) and under each harness's sandbox. Credential stores must be unreadable, writes allowed only in the clone and stage directories (not the clone's hooks and config), only the allow-listed host reachable, no model key in the environment, and planted harness config or git filters inert. Claude Code and Copilot take one model call each. Exit 1 on any result off the bar. On Windows it checks that local mode refuses and names WSL2.

## Skills, versioned

`node bench/skills.mjs` records every plugin skill's files (SHA-256, lines, words) in `bench/skills.json`, one entry per skill on lines of its own, so PRs changing different skills do not conflict. The skill-set digest is computed from the entries; each scorecard row carries it. A skill change re-records `bench/skills.json` in the same PR; CI runs `node bench/skills.mjs --check`.

| Exit | Means |
| --- | --- |
| 2 | a SKILL.md is over the one-page cap (60 lines, 700 words) |
| 3 | (`--check`) the recorded entries differ from the tree |
| 4 | a skill, its files or an agent definition names something an installed plugin does not hold |
| 5 | a skill breaks a rule of how it is shown and loaded |
| 6 | the checkout's plugin holds other skills than the pinned set |

An install copies `plugin/` alone, so a skill names plugin files from `<plugin root>/`, bench tools from `<pendulum clone>/`, and docs as links at a release tag. A bare `docs/`, `bench/` or `plugin/…` path is refused. Detail a run looks up rather than follows goes in a reference file beside the SKILL.md.

## Score

```sh
node bench/score.mjs --repo OWNER/NAME --issue 811 --issue 812            # table on stdout
node bench/score.mjs --repo OWNER/NAME --since 2026-11-01 --append scorecard.json   # every closed Objective; standing card
node bench/score.mjs --repo OWNER/NAME --issue 811 --usage ./usage-811 --minutes 811=12 --baseline main~3 --out 811.json
```

Artifacts download with `gh run download` (needs `actions: read`). `--usage DIR` reads `result.json` or `events.jsonl` from `DIR/<issue>/` instead; an issue without its directory has no usage. `--snapshot FILE` writes every GitHub answer used; `--replay FILE` scores from it without a token. `--append` replaces rows of the same repository and issue and keeps the rest. Every flag is in `score.mjs`'s header.

## Judge and auto-grader on two branches

```sh
gh repo clone OWNER/NAME widgets && gh issue view 811 --json body -q .body > objectives/811.md
node bench/judge.mjs --repo widgets --a pendulum/811 --b main~3 --objective objectives/811.md \
    --judge 'node graders/widgets-judge.mjs' --out judgments/811.json
node bench/grade-auto.mjs --repo widgets --commit pendulum/811 --base main~3 --objective objectives/811.md \
    --check "pnpm check" --check "pnpm test" --out grades/811.json
```

Both tools take the flags in their headers.

### Pairwise judge

`judge.mjs` runs the judge blind: which ref is A comes from a hash of the two names, and the answer is unblinded to refs. The judge command runs in a shell with `BENCH_TREE_A` and `BENCH_TREE_B` (checkouts without `.git`), `BENCH_OBJECTIVE`, `BENCH_DEFINITION` and `BENCH_OUT`. It writes `{judgeVersion, intent, quality, reasons}` to `BENCH_OUT`, `intent` and `quality` each `A`, `B` or `tie`. Exit 0 judged, 64 usage, 70 the judge failed.

### Grader

A grader command (such as `node bench/grade-auto.mjs --evidence DIR`) runs in the checkout with `BENCH_TREE`, `BENCH_COMMIT`, `BENCH_DEFINITION` and `BENCH_OUT`. It writes `{graderVersion, criteria: [{id, text, verdict, method, evidence}], metrics}`, each verdict `pass`, `fail` or `unknown`. A grader that fails, times out or writes anything else is recorded as `grade.error`, never as a pass rate.

## Finding-check replay

`node bench/finding-replay.mjs --set DIR` replays settled review findings from adopter repositories against a blind gold panel, in three arms:

- **A:** the finding check as Pendulum ships it (`openFindingCheck`, `judgeAnswers`), sandboxed like a local review stage, plus the verdict the decision model gave at the time (`A0`).
- **B:** the reviewer re-checking its own finding through the bench's prompt, in the same sandbox.
- **C:** trusting the worker's answer.

Steps: `collect` rebuilds each record as the check saw it; `stratify` samples at a fixed seed; the arms and the gold panel judge blind on a tree that stops at the check's head; `bench/finding-replay-scan.mjs` voids any record whose judge made a network call or read outside its tree; `bench/lib/finding-score.mjs` applies decision rules 1 to 3 in order, then rule 4 only when none holds. Spot-check verdicts in `<set>/spotcheck.json` override the gold panel.

## Public scorecard

`.github/workflows/scorecard.yml` builds the public scorecard page every hour and by hand, and deploys it to GitHub Pages: `bench/score.mjs --streak --since v0.10.0 --reuse --reuse-rules` scores the adopters the workflow lists, keeping each earlier row whose Objective has not changed since it was read under the same scorer code (`bench/lib/reuse.mjs`), and `bench/scorecard-page.mjs` writes `index.html` and `scorecard.json` from its JSON: per adopter and harness the walk-aways, merged share, input share and cost per merged Objective, the pooled streak against the 1.0 bar, and one row per Objective.

The repository's Pages must deploy from GitHub Actions (Settings > Pages > Source: GitHub Actions); until it does, every run fails at `configure-pages`. The workflow runs on the default branch only, since the `github-pages` environment lets only that branch deploy.
