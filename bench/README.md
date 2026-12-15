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

**Escapes.** `quality.escapes` lists each issue labelled P1, opened after the merge, that references the merged PR; add others by hand as `{"issue": "owner/name#N", "priority": "P1"}`. `--append` keeps hand-filled escapes and replaces found ones.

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
| `phases` | clone, setup, model, CI-wait, review-beside-CI and other minutes, from each run's records |
| `phases.setupSeconds` | the largest run's setup, from its progress comment to the harness start |
| `dispatch` | per run, seconds from the triggering event to its progress comment; a freed-slot wait apart as `slotWaitSeconds`, a later tick named as `tickEvent` |
| `activity` | turns, harness calls, sessions, work and review runs |
| `models` | worker, sub-agent and reviewer models, and the `labels` that chose them |
| `accounts`, `accountUse` | local accounts used, each with `stages`, `usd` and `limitPauses` |
| `rebases` | send-backs, their dollars and conflict passes, from `<!-- pendulum:rebase-cost -->` lines |
| `skills.digest` | the scoring checkout's `bench/skills.json` digest |

## Workflow hand-over

Pendulum never pushes a protected path, so an Objective that needs such a change hands it over (docs/USAGE.md, Changes to protected paths). Each merged PR whose body carries `<!-- pendulum:N:handover-line -->` leaves a person's step. `--handover` sets how every row scores it:

- **`owner-step`** (default): normal work. With Pendulum's own hand-over comment on the issue, the Objective can still walk away, and the row's `ownerStep` holds `steps`, `applied` (the person removing `pendulum:handover`) and `minutes` (`--owner-minutes <issue>=<n>`, else `unknown`). Without that comment, each step is one human action.
- **`input`**: each step is one asked-for human action, a miss, and its minutes are operator minutes.

`owner-step` is the default because under `input` an Objective needing a workflow change could never walk away. Each row records its rule in `walkAway.handover`. The cell reads `yes, owner step: workflow hand-over`.

## Block causes

Every Blocked notice ends with `<!-- pendulum:block {"cause":"<code>"} -->` (with `"pr":<n>` for a Block about a PR), a code from `BLOCK_CAUSES` in `plugin/scripts/lib/logic.mjs`, which defines each:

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

Several `--repo` values also give the pooled streak: one streak over every repository's finished Objectives, on any harness. `--out` writes `streak.pooled` (`current`, `best`, `walkAway`, `finished`, `sequence`, `inFlight`, `before`) and `streak.repositories`. Per-issue options and `--md`, `--snapshot` and `--replay` take one repository.

**The 1.0 bar.** 1.0.0 is tagged when the pooled streak over the real adopters `.github/workflows/scorecard.yml` lists, never the scratch set, reaches five consecutive walk-away merges with zero operator input (`BAR` in `bench/lib/scorecard.mjs`). It counts from v0.10.0 across later 0.10.x releases: a new tag does not restart it, a miss on any adopter does.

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
node bench/drill.mjs --repo OWNER/SCRATCH --count 2 --dispatch                 # small: one-function additions over src/math.mjs
node bench/drill.mjs --repo OWNER/SCRATCH --set medium --count 5 --dispatch    # medium: five real-size Objectives over the notes CLI
node bench/drill.mjs --repo OWNER/SCRATCH --set conflict --dispatch            # conflict: two Objectives adding README.md's last line
```

The drill files Objectives on a scratch repository (never Pendulum's own or a product's), removes Draft, follows the dispatcher, and scores them once merged, Blocked or asking a Question. Each stage's usage artifact is awaited `--usage-wait-minutes` (default 10); a missing one is named in `usageMissing`. An Objective still running at `--wait-minutes` (default 40) has its finished stages scored; its dollars are a floor.

The medium set measures changes to the worker's skills; the reviewer's are measured with `bench/review-replay.mjs` against the private replay set.

**The medium base.** The medium set builds on the notes CLI in `bench/medium-base/`: its sources, unit and database tests, `AGENTS.md` (the worker's testing guide) and CI's `test` job with a pgvector Postgres service. Before filing, the drill reads the default branch. Each base file missing or different there is laid by one PR, landed as `repin.mjs` lands a pin; the Objectives are filed once it merged. If it cannot be laid, or the repository is outside the scratch set, the drill files nothing and exits 1, naming the files. The base keeps the scratch set's own modules: `npm test` runs `test/*.test.mjs`.

### Scenarios

```sh
node bench/drill.mjs --list                                                    # scenarios, bounds, what each proves; no GitHub call
node bench/drill.mjs --repo OWNER/SCRATCH --scenario NAME --dry-run            # read-only preflight and Objective texts
node bench/drill.mjs --repo OWNER/SCRATCH --scenario NAME [--out report.json]  # the real run
node bench/drill.mjs --select-for BASE..HEAD                                   # the release check's selection; no GitHub call
node bench/drill.mjs --run-selected BASE..HEAD [--dry-run]                     # run it across the scratch set
node bench/repin.mjs REF                                                       # pin the scratch set to REF first
```

What GitHub itself does is proven by these real runs, never by a stand-in for GitHub (AGENTS.md). Each scenario files Objectives, drives GitHub around them as a person or sibling PR would, and asserts on structure only: issue and PR state, labels, Pendulum's markers, job names and conclusions, and the finish card.

- **Guard.** It runs only on the scratch set (`clockgrove/pendulum-scratch` and its copies `-2` to `-5`, `SCRATCH_SET`) or the exact `--allow-repo OWNER/NAME`, and only when that repository has no open issue or PR.
- **Bound.** It counts from Pendulum's first pick, which has 180 minutes.
- **Cleanup.** On every exit it finishes writes in flight, restores every setting it changed and closes what it opened. A changed ruleset is saved to a temp file first; a failed restore prints the `gh` command that puts it back.
- **Mark.** Every issue and PR the bench files carries one line, `<!-- pendulum-bench {...} -->` (`benchMark`): the run, its start, and the process that would sweep it (a hash of the machine's name, its pid and start). A run killed before its cleanup leaves them open; the release check and the repin close them (below).
- **Waits end with the Objective.** A wait on an Objective's progress (its PR, its review, its merge) ends as soon as the Objective is closed, Blocked or asks a Question the scenario does not expect, and the scenario fails naming that end (`c.whileRuns`, `c.prOrEnd`), not at its bound.
- **Verdict.** The last line is `PASS`, `FAIL` or `NOT EXERCISED`, with the issue, PR, merge time and dollars.
- **Exit codes:** 0 pass, 1 fail (also when scratch lacks what it needs; it then writes nothing), 2 not started, 4 not exercised (the path did not happen: run it again), 64 usage.
- **Spend** counts toward scratch's `daily_usd`.

Each scenario's Objectives write files named after their own functions, so scenarios side by side never change the same lines; `conflict-pass`, whose Objectives edit one shared JSON list, runs alone (below).

### Release check

Each scenario lists the source paths it covers (`covers` in `bench/lib/scenarios.mjs`; one ending in `/` covers what is under it); those proving how an Objective's state moves also cover the state modules (`STATE`).

- **`--select-for BASE..HEAD`** prints the scenarios whose covered paths the range changed, with the matching files, plus `happy-path`.
- **`--run-selected`** starts them all at once, each its own `--scenario` process (`releasePlan`):
  - Those that change nothing shared share `clockgrove/pendulum-scratch` with `--shared`: only what each opened counts.
  - Each changing rulesets, settings, variables or main runs alone on its copy, without `--shared`. Fixed homes: `behind-no-queue` on `-2`, `merge-race` on `-3`, `conflict-pass` on `-4`, `base-red` on `-5`. Any further one takes a copy whose home scenario is not selected, else waits for the first to free.
- **Before anything starts,** what earlier bench runs left open is closed, each logged and commented with the run that left it: an issue or PR with the bench's mark, or Pendulum's PR of such an issue, whose run's process has ended on this machine (`clearLeftovers`). Anything else open refuses the check at once, named with its way on: a person's issue or PR (never touched), a run still going, one filed from another machine, or a cleanup PR that restores main. Then every repository the run uses must have no open issue or PR, and its `pendulum.yml` must pin the range's HEAD commit at every `uses:` and be what HEAD's own setup renders over it (`bench/lib/render.mjs`): HEAD's jobs, not an older template's.
- **Pendulum's doctor** runs on each (a shallow clone) and must report `ready`, naming each FAIL; WARNs refuse nothing. It runs on this machine without this shell's `PENDULUM_*`, and needs gh and the harness CLI on PATH.
- Otherwise `NOT STARTED`, naming each repository and its fix; `--dry-run` prints the plan and these read-only checks.
- One `PASS` or `FAIL` line per scenario and repository; anything but a pass fails.
- **`node bench/repin.mjs REF`** pins and renders the scratch set at REF (pushed), all at once. It renders each `pendulum.yml` with REF's own setup (REF's `plugin/`, `setup.mjs --apply workflow` on a shallow clone), which takes REF's jobs and keeps every setting the file states: the review policy, the spend caps, `PENDULUM_INSTALL`, the board. It skips a repository already at that render, closes what earlier bench runs left open on one it changes, as the release check does, and refuses one with anything else open, naming it. Otherwise its PR lands the render, every `clockgrove/pendulum@` at REF's SHA (its tag or short SHA beside it), merged once the required checks pass, through any queue. `--repo`, repeatable, limits it to those.
- **A scenario needing a setting the scratch set does not state sets it for its run:** `store-cache` commits `PENDULUM_INSTALL: auto` (the set's own is `none`), restored on exit. It cannot run, writing nothing, when main's workflow lacks the template's `pendulum-store` cache steps.
- **`safety-only` is never selected;** run it with `--scenario`. No Objective can force a reviewer finding, so a run may not exercise it, and it changes settings and main, so run it alone on a spare, without `--shared`. Its decision is unit-tested in `plugin/test/finding-check.test.mjs` and `merge-conflict.test.mjs`.
- **`answer-rounds` is never selected either,** for the same reason; its decision is unit-tested in `plugin/test/review-new-commits.test.mjs`. It changes nothing on scratch.
- **`cross-repo-blocker` runs alone on a copy,** though it changes no setting: its blocker goes on `clockgrove/pendulum-scratch` (`-2` when it runs on scratch), where side-by-side scenarios count only their own issues. Its cleanup closes the blocker too; outside the scratch set it fails, writing nothing.
- **`cross-os-sandbox` is never selected;** run it with `--scenario`. It needs the workflow rendered with `--sandbox vercel`, `PENDULUM_CROSS_OS_WORKFLOW` and `PENDULUM_CROSS_OS_CHECKS` set, that workflow on main and the `VERCEL_*` secrets; it fails naming what is missing.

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
