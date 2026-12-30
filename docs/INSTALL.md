# Install, tune, upgrade, uninstall

[USAGE.md](USAGE.md) covers Objectives; [LOCAL.md](LOCAL.md), local mode.

## Requirements

- A GitHub repository you administer, whose CI workflow runs on `pull_request`.
- A public repository, or a private one on GitHub Pro, Team or Enterprise Cloud: Pendulum needs a required check, and GitHub Free has branch rules on public repositories only.
- The `gh` CLI, logged in, and Node 24 or newer where you run setup.
- A model credential for Claude Code, Codex or Copilot CLI ([Install footprint](#install-footprint)).
- A merge queue where GitHub offers one (organization-owned, public or on Enterprise Cloud); elsewhere, strict required checks.
- On a private repository, Pendulum's GitHub-hosted jobs, the ten-minute tick included, count against your plan's included Actions usage.

## Where Pendulum runs

GitHub holds every Objective's state on every route: branch, PR, issue comments and labels, board, usage artifact.

- **Actions (the default):** each job runs on a fresh GitHub-hosted runner, or on your own (`--runs-on`), and is discarded. On your own runner Pendulum installs no system packages, only the harness CLI (`npm install -g` into the job's Node.js), and creates a `pendulum-agent` user, adds it to `/etc/cron.deny` and `/etc/at.deny`, and sets the runner's home and temp directory to mode 700. These outlast the job.
- **Local mode** ([LOCAL.md](LOCAL.md)): the same worker and reviewer on your machine, through `pendulum serve` or `pendulum run <issue>`, every command sandboxed. The Action leaves an Objective labelled `pendulum:local` alone. Setup's `--route local` (`PENDULUM_ROUTE: local`) leaves the workflow `workflow_dispatch` and a closed issue's wake of other repositories' Objectives (App secrets needed); `serve` takes every Objective.
- **Cloud sandbox** ([ADAPTERS.md](ADAPTERS.md)): opt-in, one pausable Vercel Sandbox per Objective, stopped between stages. Enable: setup's `--sandbox vercel` and the secrets `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`. Its cost goes in a vendor-cost comment and counts toward `daily_usd`.

This page covers Actions.

## Install footprint

| Added | What |
| --- | --- |
| `.github/workflows/pendulum.yml` | Rendered by setup from `plugin/workflow-template.yml`; runs on a `*/10` cron backstop, manual dispatch, issue, comment, PR, review and `pendulum-wake` events, and CI finishing. Jobs that end a stage tick the dispatcher. It never runs from a fork. |
| A Pendulum GitHub App | Secrets `PENDULUM_APP_ID` and `PENDULUM_APP_PRIVATE_KEY`, and the variable `PENDULUM_APP_ID`, which `pendulum report` reads ([REPORT.md](REPORT.md)). Permissions: contents, pull requests, issues, projects: write; checks, commit statuses: read; actions: read, optional (cloud-sandbox logs and session restore); nothing else, never workflows. Every write uses a short-lived installation token for one repository. |
| A model credential | Claude Code: `ANTHROPIC_API_KEY`, workload identity federation (`id-token: write`), or your subscription ([Claude on your subscription](#claude-on-your-subscription)). Codex: `CODEX_API_KEY`, or a Vercel AI Gateway key as `PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY`, which wins and bills gateway credits. Copilot: `COPILOT_GITHUB_TOKEN`, a fine-grained token with only the Copilot Requests permission from a user with a Copilot seat; doctor checks it cannot write to the repository. Only the harness step gets it. |
| Ruleset, labels, Project board, read-only default workflow token | GitHub settings that setup applies. The board exists only on an organization's repository. |
| An Actions cache, `pendulum-store-<os>-<hash>` | The package managers' download stores (npm, pnpm, Yarn, Go, uv, Poetry), keyed by lockfile hash, saved only from fetch-only installs on fresh branches, under `cache-mode: write` (GitHub warns). The agent never holds its token. Delete it anytime. |
| `merge_group:` in your CI workflow | Add under `on:` if missing. |
| Pendulum's skills (optional) | Setup offers to commit them; the agents' cloud sessions need them. [Uninstall](#uninstall) lists their paths. |

Each credential:

- **The job token:** `contents: read`, `issues: write`, `actions: read`, `actions: write` on jobs that tick the dispatcher or rerun flaky CI. It never writes code. Your repository's default workflow token must be read-only.
- **The harness:** no GitHub write access. On Actions it runs as its own uid with a read-only token, which needs passwordless sudo (hosted runners do).
- **Secrets:** scrubbed from every non-harness child, masked in uploaded logs; off Windows runners, absent from Pendulum's start environment. `setup` stays trusted: it can change later steps (`GITHUB_ENV`, `GITHUB_PATH`, Action files) and, with sudo, read memory.

## Set it up

In your clone, ask a session to set up Pendulum (`/pendulum:pendulum-setup`). It runs these steps, asking before each change. Without the plugin:

1. **Workflow file and GitHub settings.** In your clone:

   ```sh
   git clone --depth 1 --branch "$(gh release list --repo clockgrove/pendulum --limit 1 --json tagName --jq '.[0].tagName')" \
     https://github.com/clockgrove/pendulum.git <pendulum clone>

   node <pendulum clone>/plugin/scripts/setup.mjs --repo OWNER/NAME --ci-checks "<your CI check names>"        # preview, changes nothing
   node <pendulum clone>/plugin/scripts/setup.mjs --repo OWNER/NAME --ci-checks "<your CI check names>" --yes  # apply
   ```

   - It writes the workflow pinned to the release, with other actions pinned to commit SHAs Dependabot can update. It creates the labels, the `pendulum` ruleset and, on an organization's repository, the board (`PENDULUM_PROJECT`).
   - `--ci-checks` sets the required checks and `PENDULUM_CI_CHECKS`; `--ci-checks=` clears them. Without it, existing required checks stay. Its preview lists candidates and flags those with no `merge_group` trigger or a `paths` filter, stalling a PR.
   - `--apply labels|project|protection|default-token|workflow` runs only the named steps (comma-separated or repeated).
   - `--apply default-token` makes the default workflow token read-only, which doctor requires; only when named. Its preview names each workflow that loses write; give any workflow that writes with `GITHUB_TOKEN` its own `permissions:` first.
   - `--preset first-run` sets `max_usd` 5, `max_concurrent` 1 and `auto_merge` false. A flag beside it wins.
2. **The GitHub App.** Run `node <pendulum clone>/plugin/scripts/setup.mjs --repo OWNER/NAME --apply app --yes`.
   - It checks that you are a repository admin and neither secret exists (`--replace` overwrites them).
   - It opens a page on `127.0.0.1` (`$BROWSER` when set) that sends GitHub a pre-filled App ([App Manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)): `Pendulum (<repo>)`, private, webhook off, the permissions above. A user-owned repository's App gets no projects permission; labels carry the state.
   - Click Create. Setup checks the App GitHub made, saves the secrets through `gh secret set` on standard input, and never prints or writes the key. It sets the `PENDULUM_APP_ID` variable and a copy in `~/.config/pendulum/repos/OWNER/NAME.json`. Install the App on this repository only.
   - `--secret-scope org` saves organization secrets shared with this repository; it needs an owner's `gh` login with `admin:org`.
   - If the browser cannot reach `127.0.0.1` (SSH, WSL without localhost forwarding), paste the address from its error page into setup's terminal; setup waits 30 minutes.
   - The step needs github.com. On GitHub Enterprise Server, create the App by hand.

   By hand: create an App at `https://github.com/settings/apps/new` (or `/organizations/<org>/settings/apps/new`) with webhooks off and the permissions above. Projects is an Organization permission in the App's settings; the rest are Repository permissions. Install it on this repository only, then run `gh secret set PENDULUM_APP_ID`, `gh secret set PENDULUM_APP_PRIVATE_KEY < key.pem` and `gh variable set PENDULUM_APP_ID --body <id>`.
3. **The model credential.** Save it with `gh secret set`.
4. **Land the workflow file.** Merge it to the default branch by PR.

## Validation commands

`validation` (`PENDULUM_VALIDATION`, setup's `--validation`) lists comma- or newline-separated commands. Local mode prefers `PENDULUM_LOCAL_VALIDATION`. Agents test affected code. Commands run together locally or without `ci_checks`. Review awaits required checks (`review_validation: checks`). Set `review_validation: local` for commands too.

`serial:` runs one command alone in order. In `'pnpm check, named: pnpm test'` (quote the YAML), replies can use `pnpm test` with a file or filter. It never runs whole, even for plan proofs. A whole command or required check must cover those tests. Doctor rejects all-`named:` lists.

Run fast checks on `pull_request`, full suites on `merge_group`. Doctor flags missing `if:` guards (`ci split`). Doctor and setup flag duplicate tests, shared TypeScript inputs and clone-local caches. When scheduled and PR commands match, compare coverage before scheduling slow tests separately.

`budget_command` (`PENDULUM_BUDGET_COMMAND`) runs last. Failure starts a fix pass.

A finding's test must fail before the fix and pass on the head. `named:` output must show only requested tests ran and passed. Doctor warns about runners without test selection. Work and review merge the default branch before validation if it supplies missing npm or pnpm scripts. A resumed pass with local changes pushes them first.

## Generated files

With both settings below, a conflict takes the default branch's version and regenerates it. Without a command the file is merged and reviewed normally.

1. **Declare the paths** in `.gitattributes` on the default branch: `test/golden/*.json pendulum-generated`. Only the default branch's count.
2. **Set the command** as `regenerate` (`PENDULUM_REGENERATE`, setup's `--regenerate`), like `npm run goldens:write`, read with the declarations from one default-branch commit.

It runs from the root like a validation command, after Pendulum deletes the declared files the branch touches, and must exit 0, rewrite each in place and change no other path.

- **Conflicts:** Pendulum's merge takes the default branch's side of each declared path, then the regeneration check runs the command.
- **Lockfiles** (`install: auto`; pnpm, npm, Cargo, uv) need none: a conflict takes the default branch's, then its lockfile-only install reruns.
- **Regeneration check:** whenever the branch touches a declared path, Pendulum runs the command before validating each new head (locally, each new tree, command or setup); listed in `validation`, it runs there instead. Commands listed before it must read no declared path. Green needs those rules kept and every declared path as committed; a red names the deleted files, the command and the commit both came from.

An undeclared generated file that conflicts is merged as text by the agent, so it can come out wrong or cost a long pass. Doctor's `regenerate` row checks the command and warns when it and the declarations are unpaired.

## Path checks

A check CI runs only after merge can run before delivery on a change to the paths it covers. Name each path's checks in `.gitattributes` on the default branch (`src/server/** pendulum-check=slow`, several as `=slow,nightly`, `!pendulum-check` to clear); the branch's never count. Map each name in `path_checks` (`PENDULUM_PATH_CHECKS`) to a command, or a workflow and its check names:

```yaml
  PENDULUM_PATH_CHECKS: |
    slow: pnpm run test:slow
    nightly: {workflow: nightly.yml, checks: [db tests]}
```

Once a head's other validation passes, the work and review stages run the checks its changed paths name, a command as a validation command (never beside a review harness) and a workflow as [cross-OS legs](#cross-os-ci). A red goes to the fix pass; the progress comment and PR body name each check, passed or not needed. A path-check workflow runs the branch's code with that workflow's secrets, which PR CI often lacks. An undeclared name, a value naming none, or an unreadable setting Blocks; doctor flags these, and checks no path names.

## Claude on your subscription

Claude Code can bill your Claude subscription not an API key: the `plan` credential.

1. **Get a token:** run `claude setup-token` on your machine. It prints a year-long token and saves it nowhere.
2. **Save it:** `gh secret set CLAUDE_CODE_OAUTH_TOKEN`, pasting at the prompt (`--body` leaves it in shell history). A declared account other than `claude` uses `CLAUDE_CODE_OAUTH_TOKEN_<NAME>` ([Several accounts](#several-accounts)).
3. **Select it:** render the workflow with setup's `--credential plan`.

Every Claude call uses only this token, never an `ANTHROPIC_API_KEY` beside it. A pass that hits the plan's usage limit waits for the reset up to `usage_limit_waits` times. Doctor fails without it.

**Your own repository only.** Pendulum does not check who owns the repository. Your plan's terms cover individual use: use the token only for your own work, never for a product. Every Objective in the repository bills your subscription, whoever filed it (doctor warns on Actions). `credential: login` is refused on Actions.

## The plugin and the Action are one tree

`plugin/` holds the skills, agent definitions, task card, scripts and workflow template; the Action (`action.yml`) runs those scripts. Install the plugin:

- Claude Code: `claude plugin marketplace add https://github.com/clockgrove/pendulum.git`, then `claude plugin install pendulum@clockgrove`
- Codex: `codex plugin marketplace add clockgrove/pendulum`, then `codex plugin add pendulum@clockgrove`
- Copilot CLI: `copilot plugin marketplace add clockgrove/pendulum`, then `copilot plugin install pendulum@clockgrove`
- npm, no plugin: `npx @clockgrove/pendulum setup`, or any other `pendulum` command.

Commands: `/pendulum:pendulum-` plus `file`, `status`, `stop`, `restart`, `run`, `serve`, `review-here`, `kick`, `handover`, `score`, `report`, `doctor`, `setup` or `shared-files`. The plugin installs from a release tag, never `main`, and keeps its version until you update it ([Upgrade](#upgrade)); doctor and `pendulum serve` warn when it is older than the workflow's pin. To run setup at one release, clone its tag ([Set it up](#set-it-up)).

## Check and run

```sh
# in your repository's clone
node <pendulum clone>/plugin/scripts/doctor.mjs --repo OWNER/NAME --checkout .   # PASS/WARN/FAIL per check with the fix; changes nothing
gh workflow run pendulum.yml -f issue=811                                         # one Objective now
```

Until the setup PR merges, doctor warns the workflow is off the default branch.

Each job uploads `pendulum-usage-<issue>` (`-review` for review):

- `result.json`: harness and version, models, tokens, dollars, `usdByPass`, `exit`, turns and sessions. `ran` names the models and the labels that chose them; `ran.pendulum` names the Pendulum build (`1.0.0`, `1.0.0+main`, `1.0.0+8a783bda3cca`).
- The harness's event stream and sessions, sealed on a public repository ([PRIVACY.md](PRIVACY.md#what-goes-to-github)).

`bench/score.mjs` turns these, the progress card and PR into the scorecard. A cancelled job uploads `result.json` (`exit` `cancelled`) and stops the harness's processes. A job killed with no stop signal leaves none: one run of unknown cost.

### GitHub API traffic in hosted logs

On exit, a hosted controller logs one `Hosted GitHub HTTP responses` JSON line. `routes` groups its GitHub client's responses by credential (`job`: the default workflow token; `app`: an installation token it minted; `other`: anything else), method and route family: `n` counts responses other than 304, `free` the 304s. `quotas` holds the last rate-limit headers per resource: limit, used, remaining, reset. Responses are traffic, not quota: requests cost differently.

Not counted: App token minting, external actions, CLI subprocesses, failed connections, redirected downloads; a hard cancellation or lost log drops the line. Local service logs keep their hourly summary.

## Inputs that tune cost

A repository variable may set any input here not marked "File" ([Settings in layers](#settings-in-layers)).

`harness`, `model`, `subagent_model`, `reviewer_model` and `reviewer_harness` are the repository's defaults; labels override each per Objective ([USAGE.md](USAGE.md#choose-the-harness-and-models)). `reviewer_model` and `reviewer_effort` are `reviewer_harness`'s, else `harness`'s; a model it cannot run Blocks. With none of the three: Codex given a ChatGPT login (local; never an API key), else `harness`.

| Cap | Default | What it caps |
| --- | --- | --- |
| `max_usd` | $25 | One job. Claude Code and Copilot enforce it inside the run; Codex is checked after each run. |
| `daily_usd` | $100 | New work stages and relaunches: once the UTC day's spend reaches it, the dispatcher starts none until UTC midnight. Running stages, reviews and answers go on, so a day can end above it. |
| `max_objective_usd` | none | One Objective, all stages and parts, since its last restart or reopening. Each stage checks it before any pass; once reached, the Objective Blocks (cause `max-objective-usd`). Raise it, then `pendulum resume <issue>` ([USAGE.md](USAGE.md#an-objectives-lifecycle)). |
| `max_concurrent` | 3 | Worker jobs at once. |
| `timeout_minutes` | 240 | One stage's wall clock. |

- **Counting:** the caps, day’s total and finish card count each stage’s spend line on the progress card. The day's total and `max_objective_usd` also count the sandbox's vendor cost and decision calls made outside a stage.
- **Drift reserve:** a job's passes get `max_usd` less 10% (at least $0.30, at most `max_usd`), which only the drift advisory spends.
- **Unknown cost:** a run whose cost was not reported shows as "plus N runs of unknown cost", never $0 or an estimate. Causes: a run killed before it reported, a zeroed Claude Code result, a resumed session on Claude Code before 2.1.277, a Codex model with no price, unreported Copilot credits, and an unpriced hosted call. No cap counts it; only your provider's budget bounds it.

Each figure names its billing (`billing` and `usdByBilling` in `result.json`):

- **Shown bare (billed per use):** Anthropic API keys and Console logins, federation, `ANTHROPIC_AUTH_TOKEN`, Bedrock, Vertex, Codex API keys, and Vercel AI Gateway or OpenRouter keys.
- **"API-equivalent at list prices, on the subscription":** Claude Code on `credential: plan` or a subscription login; Codex on a ChatGPT login.
- **"Copilot AI credits, billed to the seat":** Copilot credits at `copilot_credit_usd`.
- **"billing not recorded":** anything else, like your own `ANTHROPIC_BASE_URL` with no key, or a Claude pass on paid extra usage.

The caps count every figure whatever its billing.

| Input | What it does |
| --- | --- |
| `effort`, `rebase_effort` | The worker's effort, then its rebase passes' (empty: `effort`). Claude Code is pinned to `medium` so a CLI default change cannot move cost. |
| `subagent_effort`, `reviewer_effort` | The sub-agents' and reviewer's effort. Codex: `medium` and `high`; Claude Code and Copilot: the CLI's, but an Opus reviewer's is `xhigh`. A missed Claude review reruns on `claude-opus-5-6`. |
| `compaction_window` | Tokens at which sessions compact; Claude Code and Codex only. Default: `action.yml`. |
| `decision_route` | Who answers decision calls (red-check triage, the drift advisory). `auto`: the Vercel AI Gateway with `vercel_ai_gateway_key`, else OpenRouter with `openrouter_api_key`, else the stage's harness and credential. `gateway`: those only. `off`: none; each check uses its fixed rule. Caps, costs and each check's rule: [ADAPTERS.md](ADAPTERS.md#decision-model). File. |
| `toolchain_paths` | Extra paths a fix pass treats as toolchain, like lockfiles: changed only when plan.json's `files` or a review comment's file list them, or the fence check judges the change part of the fix. Comma-separated; a trailing `/` is a directory from the root; a file name matches at any depth unless it starts with `/`. File. |
| `rebase_limit` | `5`: rebases in 24 hours a PR gets before its Objective Blocks. |
| `guess_hours` | `1, 4, 24`: hours automatic account choice skips an account whose limit gave no reset, for the first, second, and later in a row. At most 192 each. |
| `usage_limit_waits` | `2`: times a pass waits for its usage limit to reset before the stage ends. 0 to 10. |
| `usage_limit_move_minutes` | `60`: with automatic account choice, a reset further off than this moves the Objective to a free account. At most 1440. |
| `claim_pause_hours` | `24`: how long a local loop may stay away from its paused Objective before the dispatcher Blocks it ([LOCAL.md](LOCAL.md#the-lease-and-deadlines)). 2 to 720; keep it above `PENDULUM_LOCAL_OUTAGE_HOURS`. |
| `max_parts` | `6`: the most sequential PRs one Objective splits into. A plan that needs more Blocks before any is built. Each part's jobs get their own `max_usd`. 1 to 50. |
| `step_stall_factor`, `step_stall_floor_minutes` | `3` and `15`: a required check's step has hung once it runs past the factor times its longest recent green duration and past that duration plus the floor. On the queue, Pendulum then requeues the PR once. |
| `queue_stall_minutes` | `10` minutes without CI while building a queue entry before Pendulum requeues it once. |
| `resume_policy` | `fresh`: fix, answer and rebase passes start fresh sessions. `fix-passes` resumes the worker's session, which cost three to seven times more at equal outcomes on 30-turn Objectives. |
| `publish_transcripts` | `false`: a public repository's artifacts carry sealed sessions; `true` makes them readable ([PRIVACY.md](PRIVACY.md#what-goes-to-github)). File. |
| `prompt_cache_ttl` | Claude Code only. `off`: the CLI's own. `auto`: one hour when billing an API key, which otherwise rewrites the cache after each CI wait. `1h` or `5m` force one. |
| `harness_version` | Exact versions or `latest`, per harness (`claude=2.1.331,codex=0.172.0`) or one value. Unpinned, the newest stable release at least `harness_min_age_days` (3; 1 to 30) old installs; if npm cannot be read, the stage Blocks. File. |
| `node_version` | `26.15.0`: Node.js on the runner and the sandbox image; match your CI, 24 or newer. File. |
| `allowed_domains` | Hosts the harness's commands, the install and validation may reach beyond GitHub and the npm and Yarn registries (`*.example.com` for subdomains); the harness's own process, loopback (service containers: `127.0.0.1`; the hostname and `127.0.1.1` are refused) and Unix sockets stay open. A runner that fails its probe Blocks. Often added: `pypi.org`, `files.pythonhosted.org` (pip); `index.crates.io`, `static.crates.io` (cargo); `proxy.golang.org`, `sum.golang.org` (Go); `cdn.playwright.dev`, `playwright.download.prss.microsoft.com` (or install in setup); `nodejs.org`; font, Prisma and Cypress downloads. JVM tools ignore `HTTPS_PROXY`; raw TCP reaches nothing. Hosts are limited, not data. Doctor warns when your runner's `/etc/resolv.conf` names `127.0.0.1` or `::1`: lookups still leave. One Objective: a `pendulum:host:<host>` label ([USAGE.md](USAGE.md#open-a-network-host-for-one-objective)). File. |

## Settings in layers

Each layer overrides the last:

1. Pendulum's defaults (`action.yml`).
2. The workflow's `env:` block on the default branch, changed by PR.
3. Repository variables named `PENDULUM_<NAME>`, like `gh variable set PENDULUM_MAX_CONCURRENT --body 6`. Anyone who can push, or a token with Variables write, can set them unreviewed.
4. In local mode, the machine's environment ([LOCAL.md](LOCAL.md#configuration)).

Workflow-file-only, because they steer trust, money, merges, gates, commands, network reach, publishing or setup: `PENDULUM_CREDENTIAL`, `PENDULUM_AUTO_MERGE`, `PENDULUM_PUBLISH_TRANSCRIPTS`, `PENDULUM_NOTIFY`, `PENDULUM_MAINTAINERS`, `PENDULUM_THIRD_PARTY_REVIEWERS`, `PENDULUM_THIRD_PARTY_WAIT_MINUTES`, `PENDULUM_RED_LABELS`, `PENDULUM_RED_FIX_LABELS`, `PENDULUM_REVIEW_POLICY`, `PENDULUM_REVIEW_VALIDATION`, `PENDULUM_VALIDATION`, `PENDULUM_LOCAL_VALIDATION`, `PENDULUM_LOCAL_CACHE_PATHS`, `PENDULUM_LOCAL_DB_INIT`, `PENDULUM_TOOLCHAIN_PATHS`, `PENDULUM_DECISION_ROUTE`, `PENDULUM_TRIAGE_MODEL`, `PENDULUM_TRIAGE_MIN_CONFIDENCE`, `PENDULUM_CI_CHECKS`, `PENDULUM_CROSS_OS_WORKFLOW`, `PENDULUM_CROSS_OS_CHECKS`, `PENDULUM_CROSS_OS_WAIT_MINUTES`, `PENDULUM_PATH_CHECKS`, `PENDULUM_PROTECTED_PATHS`, `PENDULUM_ALLOWED_DOMAINS`, `PENDULUM_LOCAL_DOMAINS`, `PENDULUM_WORKER_SECRETS`, `PENDULUM_LOCAL_ENV`, `PENDULUM_ROUTE`, `PENDULUM_SANDBOX`, `PENDULUM_HARNESS_VERSION`, `PENDULUM_HARNESS_MIN_AGE_DAYS`, `PENDULUM_SETUP`, `PENDULUM_INSTALL`, `PENDULUM_BUDGET_COMMAND`, `PENDULUM_REGENERATE`, `PENDULUM_LOCAL_SETUP`, `PENDULUM_LOCAL_DB`, `PENDULUM_PG_BIN`, `PENDULUM_NODE_VERSION`, `PENDULUM_PROJECT`, `PENDULUM_APP_ID`, `PENDULUM_ANTHROPIC_OIDC_EXCHANGE_URL`, `PENDULUM_VERCEL_TEAM_ID`, `PENDULUM_VERCEL_PROJECT_ID`, `PENDULUM_IMAGE_OWED`. `PENDULUM_ACCOUNTS` and `PENDULUM_AUTO_ACCOUNT` are read from the workflow file alone too.

The job log, `serve` and doctor name and ignore a variable that sets one of these, names no setting, or holds a value Pendulum would not take (a non-numeric or raised cap, an unknown harness).

- A variable that switches the harness also drops the workflow's models and effort, unless variables set those too.
- A layer that changes `PENDULUM_TRIAGE_MODEL` drops lower layers' `PENDULUM_TRIAGE_MIN_CONFIDENCE`.
- A variable may only lower `PENDULUM_MAX_USD`, `PENDULUM_DAILY_USD`, `PENDULUM_MAX_OBJECTIVE_USD` and, on Actions, `PENDULUM_TIMEOUT_MINUTES` (the jobs' `timeout-minutes` is the file's), and only raise `PENDULUM_COPILOT_CREDIT_USD`.
- Set variables on the repository. On Actions an organization `PENDULUM_*` variable applies too: the Action cannot tell it apart; `serve` and doctor name each.
- Doctor prints each set setting and its layer, and fails on a command or gate only a variable sets.

## Time zone

Times people read use one zone, by short name (`9:00 AM PST`, else `10:00 AM GMT+1`). The first naming a valid IANA zone wins:

1. **The Objective's:** a body whose first line is exactly `<!-- pendulum:tz America/Los_Angeles -->`. The pendulum-file skill writes it; `pendulum zone` prints yours. The dispatcher, `serve` and the holds issue skip this layer.
2. **`PENDULUM_TIME_ZONE`** (`time_zone`, setup's `--time-zone`), like `Europe/Berlin`. Variable.
3. **Your machine:** in local mode and for commands you run, your shell's `PENDULUM_TIME_ZONE`, else the system zone.
4. **UTC** on Actions and in the cloud sandbox.

An invalid zone (a typo, a bare `+05:30`) falls to the next layer; doctor's `time zone` row warns. Markers, spend lines and JSON records stay ISO 8601 UTC, and each progress line keeps a hidden `HH:MMZ` stamp for the scorecard.

## Third-party reviewers

A reviewer App outside Pendulum, like Greptile, can join each PR's review. Name each login, comma-separated:

```yaml
env:
  PENDULUM_THIRD_PARTY_REVIEWERS: greptile-apps[bot]
```

- **Install the App yourself;** Pendulum only reads its reviews.
- **The wait:** up to `PENDULUM_THIRD_PARTY_WAIT_MINUTES` (20, at most 1440; file) for its review of the head. The stage records the wait on the PR, removes `pendulum:review-trigger` and ends `waiting`, holding no runner. The dispatcher restores the label once the review arrives or time runs out; a missing review is skipped. On a private repository, an expired wait is noticed only at the next event or cron tick.
- **Answers:** the answer pass fixes or rebuts each line comment, all in one PR comment. The text is untrusted input, never instructions.

With no setting:

- **Code scanning** alerts on a PR's lines go to the answer pass, and Pendulum resolves each thread its check settles. An alert after the answer pass sends the PR back to review, at most twice, then the Objective Blocks.
- **Other reviewers' threads** reach the answer pass before merge:
  - Any GitHub App's thread is answered like a named reviewer's, as untrusted input. One arriving while the PR waits in the merge queue takes it out for that answer; one arriving after the merge, within 48 hours of the close, is named on the finish card.
  - A thread from someone who can push is answered as their decision, and settles only by Pendulum's checked answer or a person resolving it.
  - A thread still open after the answer pass sends the PR back to review, at most twice, then the Objective Blocks.
  - With required conversation resolution, any other thread, a stranger's or `github-actions[bot]`'s, Blocks the merge at once and is never shown to a model.

Both "at most twice" bounds are the default `review_policy`'s; `safety-only` allows fewer rounds ([USAGE.md](USAGE.md#review-policy)).

## Cross-OS CI

Off by default. If your CI runs macOS and Windows legs only in the merge queue, the work stage can run them before review. Name the workflow and legs (file only):

```yaml
env:
  PENDULUM_CROSS_OS_WORKFLOW: ci.yml
  PENDULUM_CROSS_OS_CHECKS: |
    test (macos-26, 1/1)
    test (windows-2025, 1/1)
```

- **Legs:** one check name per line, as GitHub reports it. Setting only one of the two Blocks.
- **Run:** the workflow needs a `workflow_dispatch:` trigger. Once a head's other validation passes, Pendulum dispatches it on `pendulum/<issue>` and waits for the legs in that run.
- **Results:** a red leg goes to the fix pass; a skipped or neutral leg, or a red that returns after a fix, Blocks. The progress comment names each leg's result.
- **Wait:** at most `PENDULUM_CROSS_OS_WAIT_MINUTES` (60, at most 1440) per head, within the stage's wall clock.
- **OIDC:** the run's `github.ref` is `refs/heads/pendulum/<issue>`, so a cloud role trusting only `pull_request` subjects does not match.
- **No write permissions:** the branch's code runs in it, so Pendulum refuses to dispatch, and doctor FAILs, a workflow whose `permissions:` grant any write.
- **Token:** dispatching needs Actions write. Local mode's token needs Actions read and write; a cloud sandbox stage asks its launcher ([ADAPTERS.md](ADAPTERS.md#launcher-mode-launch)).
- **Not run** on Pendulum's own conflict-free rebases or on answer-pass commits; the merge queue covers those.
- **Cost:** macOS and Windows minutes cost more than Linux, on every validated head.

## Several accounts

Actions and the cloud sandbox can use several accounts per harness, like local mode ([LOCAL.md](LOCAL.md#accounts)), declared in order:

```yaml
env:
  PENDULUM_ACCOUNTS: '{"claude": ["claude", "claude-2"], "codex": ["codex-2"]}'
```

To add one:

1. **Render it** and merge the PR: ask a session to "add a second Claude account", or run `setup.mjs --repo OWNER/NAME --apply workflow --add-account claude-2` (add `--yes` to write).
2. **Save its secret** before merging: `gh secret set ANTHROPIC_API_KEY_CLAUDE_2`. Until then its stages Block.
3. **Run doctor:** it names missing secrets.

Setup also takes `--add-account HARNESS:NAME`, `--remove-account NAME`, `--accounts JSON` (`--accounts=` clears) and `--auto-account on|off`. Any account change needs a re-render and merge; until then stages Block asking for it.

**Secrets:** the harness's usual secret name, `_`, then the account name upper-cased with hyphens as underscores. `claude-2` uses `ANTHROPIC_API_KEY_CLAUDE_2` or `CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2`; `codex-2` uses `CODEX_API_KEY_CODEX_2` or `PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY_CODEX_2`; Copilot uses `COPILOT_GITHUB_TOKEN_<NAME>`. An account named after its harness uses the usual secrets.

- `credential` applies to every Claude account, so plan tokens and API keys cannot be mixed.
- A ChatGPT login for Codex is refused here; use it in local mode.
- On Actions, a reviewer on another harness (`reviewer_harness`) gets an account of that harness, picked likewise, unpinned; its limits hold it.
- A stage gets only its account's secret. Doctor FAILs a workflow that reads secrets by computed name: GitHub would send every secret to the runner.

**Pinning:** a `pendulum:account:<name>` label pins the Objective to that account. It counts only from someone who can push or a named maintainer; otherwise, or for an unknown account, the stage Blocks. Two account labels hold every stage until one is removed. Without `PENDULUM_ACCOUNTS`, the label does nothing.

**Automatic choice** (`PENDULUM_AUTO_ACCOUNT: "1"`, setup's `--auto-account on`) starts an unpinned stage on a free account:

- A usage limit holds only the account that hit it, recorded until its reset on Pendulum's locked `Pendulum: account holds` issue. A limit with no reported reset skips the account for `guess_hours`.
- Pendulum prefers the account with a warm prompt cache for the Objective, then the most quota left. Only Claude Code on a subscription reports quota.
- If every account is held, the stage waits for the earliest reset when it fits, else Blocks (`provider-quota`).
- A limit resetting more than `usage_limit_move_minutes` away, with another account free, ends the stage `waiting`; the Objective restarts from its branch there. A pinned stage never moves.
- `pendulum hold list --repo OWNER/NAME` shows holds; `pendulum hold release <account> --repo OWNER/NAME` lifts them (only from someone who can push).

The progress comment, `ran.account` and the scorecard name each stage's account.

## Upgrade

Your workflow pins an exact tag (`clockgrove/pendulum@vX.Y.Z`). No tag floats or moves: Pendulum changes only when you upgrade, while the agent CLI follows `harness_version` (default: its newest release `harness_min_age_days` old).

1. Read the release notes between your tag and the new one.
2. Re-render the workflow with the new release's setup: `node <pendulum clone at vX.Y.Z>/plugin/scripts/setup.mjs --repo OWNER/NAME --apply workflow --action clockgrove/pendulum@vX.Y.Z --yes`. It keeps your env lines as written and moves the pin. A commit-pinned file gets `@<sha> # <tag>` on every `uses:` line. Re-render on every upgrade: an older file lacks jobs the new Action expects.
3. Merge it and run doctor. A running `pendulum serve` started from a release takes the new pin at its next stage boundary ([LOCAL.md](LOCAL.md#settings-and-repins-while-serve-runs)).
4. If you committed Pendulum's skills, copy them again; committed copies never update and override the plugin's.
5. Update the plugin on each machine, then start a new session:
   - Claude Code: `claude plugin marketplace update clockgrove && claude plugin update pendulum@clockgrove`
   - Codex: `codex plugin marketplace upgrade clockgrove && codex plugin add pendulum@clockgrove`
   - Copilot CLI: `copilot plugin update pendulum@clockgrove`

## Uninstall

- Delete `.github/workflows/pendulum.yml`, the App, its secrets and variable, and any model key. Optionally: the `pendulum` ruleset, the labels and the Project.
- **Local mode:** delete `~/.config/pendulum`, `~/.cache/pendulum`, each clone's `.pendulum/` and the `pendulum:local` label.
- **Cloud sandbox:** delete the `VERCEL_*` secrets, the project's sandboxes and snapshots, the image issue and the `pendulum:image` label.
- **Committed skills:** delete `.agents/skills/`, `.claude/skills/` and `.claude/agents/`, `.codex/agents/` or `.github/agents/`.
- **Your own runner:** remove the `pendulum-agent` user.
