# Pendulum's surface

Every name an adopter or a user depends on, as the code has it.
`node tools/surface.mjs --write` writes this file, and `plugin/test/surface.test.mjs` fails while it differs from the code.
Within 1.x a name here is only added; a change that would break one waits for 2.0. Every addition is in its release's notes.

## Action inputs and settings

`action.yml` describes each input.
A setting is the input's name in the workflow's `env:` block; a repository variable of the same name sets it over the file where the last column says so ([INSTALL.md](INSTALL.md), Settings in layers).

| Input | Setting | Set in |
| --- | --- | --- |
| `mode` | | each job |
| `issue` | | each job |
| `account` | | each job |
| `reviewer_account` | | each job |
| `rendered_accounts` | | each job |
| `pr` | | each job |
| `harness` | `PENDULUM_HARNESS` | file or variable |
| `model` | `PENDULUM_MODEL` | file or variable |
| `effort` | `PENDULUM_EFFORT` | file or variable |
| `rebase_effort` | `PENDULUM_REBASE_EFFORT` | file or variable |
| `resume_policy` | `PENDULUM_RESUME_POLICY` | file or variable |
| `publish_transcripts` | `PENDULUM_PUBLISH_TRANSCRIPTS` | file |
| `compaction_window` | `PENDULUM_COMPACTION_WINDOW` | file or variable |
| `prompt_cache_ttl` | `PENDULUM_PROMPT_CACHE_TTL` | file or variable |
| `subagent_model` | `PENDULUM_SUBAGENT_MODEL` | file or variable |
| `subagent_effort` | `PENDULUM_SUBAGENT_EFFORT` | file or variable |
| `reviewer_model` | `PENDULUM_REVIEWER_MODEL` | file or variable |
| `reviewer_harness` | `PENDULUM_REVIEWER_HARNESS` | file or variable |
| `reviewer_effort` | `PENDULUM_REVIEWER_EFFORT` | file or variable |
| `credential` | `PENDULUM_CREDENTIAL` | file |
| `max_concurrent` | `PENDULUM_MAX_CONCURRENT` | file or variable |
| `guess_hours` | `PENDULUM_GUESS_HOURS` | file or variable |
| `time_zone` | `PENDULUM_TIME_ZONE` | file or variable |
| `rebase_limit` | `PENDULUM_REBASE_LIMIT` | file or variable |
| `daily_usd` | `PENDULUM_DAILY_USD` | file or variable |
| `copilot_credit_usd` | `PENDULUM_COPILOT_CREDIT_USD` | file or variable |
| `max_usd` | `PENDULUM_MAX_USD` | file or variable |
| `max_objective_usd` | `PENDULUM_MAX_OBJECTIVE_USD` | file or variable |
| `timeout_minutes` | `PENDULUM_TIMEOUT_MINUTES` | file or variable |
| `auto_merge` | `PENDULUM_AUTO_MERGE` | file |
| `notify` | `PENDULUM_NOTIFY` | file |
| `maintainers` | `PENDULUM_MAINTAINERS` | file |
| `setup` | `PENDULUM_SETUP` | file |
| `install` | `PENDULUM_INSTALL` | file |
| `validation` | `PENDULUM_VALIDATION` | file |
| `budget_command` | `PENDULUM_BUDGET_COMMAND` | file |
| `regenerate` | `PENDULUM_REGENERATE` | file |
| `protected_paths` | `PENDULUM_PROTECTED_PATHS` | file |
| `toolchain_paths` | `PENDULUM_TOOLCHAIN_PATHS` | file |
| `ci_checks` | `PENDULUM_CI_CHECKS` | file |
| `third_party_reviewers` | `PENDULUM_THIRD_PARTY_REVIEWERS` | file |
| `third_party_wait_minutes` | `PENDULUM_THIRD_PARTY_WAIT_MINUTES` | file |
| `red_labels` | `PENDULUM_RED_LABELS` | file |
| `red_fix_labels` | `PENDULUM_RED_FIX_LABELS` | file |
| `review_policy` | `PENDULUM_REVIEW_POLICY` | file |
| `review_validation` | `PENDULUM_REVIEW_VALIDATION` | file |
| `cross_os_workflow` | `PENDULUM_CROSS_OS_WORKFLOW` | file |
| `cross_os_checks` | `PENDULUM_CROSS_OS_CHECKS` | file |
| `cross_os_wait_minutes` | `PENDULUM_CROSS_OS_WAIT_MINUTES` | file |
| `path_checks` | `PENDULUM_PATH_CHECKS` | file |
| `harness_version` | `PENDULUM_HARNESS_VERSION` | file |
| `harness_min_age_days` | `PENDULUM_HARNESS_MIN_AGE_DAYS` | file |
| `allowed_domains` | `PENDULUM_ALLOWED_DOMAINS` | file |
| `node_version` | `PENDULUM_NODE_VERSION` | file |
| `project` | `PENDULUM_PROJECT` | file |
| `app_id` | `PENDULUM_APP_ID` | file |
| `app_private_key` | | a secret |
| `anthropic_api_key` | | a secret |
| `anthropic_oidc_exchange_url` | `PENDULUM_ANTHROPIC_OIDC_EXCHANGE_URL` | file |
| `claude_code_oauth_token` | | a secret |
| `codex_api_key` | | a secret |
| `codex_vercel_ai_gateway_key` | | a secret |
| `copilot_github_token` | | a secret |
| `route` | `PENDULUM_ROUTE` | file |
| `sandbox` | `PENDULUM_SANDBOX` | file |
| `vercel_token` | | a secret |
| `vercel_team_id` | `PENDULUM_VERCEL_TEAM_ID` | file |
| `vercel_project_id` | `PENDULUM_VERCEL_PROJECT_ID` | file |
| `image_refresh` | `PENDULUM_IMAGE_REFRESH` | file or variable |
| `image_daily_minutes` | `PENDULUM_IMAGE_DAILY_MINUTES` | file or variable |
| `image_max_age_days` | `PENDULUM_IMAGE_MAX_AGE_DAYS` | file or variable |
| `image_owed` | `PENDULUM_IMAGE_OWED` | file |
| `sandbox_idle_days` | `PENDULUM_SANDBOX_IDLE_DAYS` | file or variable |
| `sweep_max_destroys` | `PENDULUM_SWEEP_MAX_DESTROYS` | file or variable |
| `usage_limit_waits` | `PENDULUM_USAGE_LIMIT_WAITS` | file or variable |
| `usage_limit_move_minutes` | `PENDULUM_USAGE_LIMIT_MOVE_MINUTES` | file or variable |
| `claim_pause_hours` | `PENDULUM_CLAIM_PAUSE_HOURS` | file or variable |
| `max_parts` | `PENDULUM_MAX_PARTS` | file or variable |
| `step_stall_factor` | `PENDULUM_STEP_STALL_FACTOR` | file or variable |
| `step_stall_floor_minutes` | `PENDULUM_STEP_STALL_FLOOR_MINUTES` | file or variable |
| `queue_stall_minutes` | `PENDULUM_QUEUE_STALL_MINUTES` | file or variable |
| `vercel_ai_gateway_key` | | a secret |
| `openrouter_api_key` | | a secret |
| `worker_secrets` | `PENDULUM_WORKER_SECRETS` | file |
| `worker_secret_values` | | a secret |
| `decision_route` | `PENDULUM_DECISION_ROUTE` | file |
| `triage_model` | `PENDULUM_TRIAGE_MODEL` | file |
| `triage_min_confidence` | `PENDULUM_TRIAGE_MIN_CONFIDENCE` | file |
| `drift_model` | `PENDULUM_DRIFT_MODEL` | file or variable |
| `vars` | | each job |
| `github_token` | | a secret |

**Outputs:** `issues`, `count`, `queue_watch`, `image_owed`, `wake_at`, `wake_kind`, `exit`, `sweep`, `reason`, `pr`, `usd`, `usd_unknown`, `store_kept`, `issue_number`, `issue`, `start`, `tick`, `usage_name`, `sandbox_id`, `latency_ms`, `snapshot`, `build_ms`, `destroyed`, `usage_dir_1`, `usage_name_1`, `usage_dir_2`, `usage_name_2`, `usage_dir_3`, `usage_name_3`, `account`, `reviewer_account`, `usage_dir`.

**Local settings** (file or variable unless marked; [LOCAL.md](LOCAL.md), Configuration): `PENDULUM_LOCAL_DOMAINS` (file), `PENDULUM_LOCAL_ENV` (file), `PENDULUM_LOCAL_SETUP` (file), `PENDULUM_LOCAL_VALIDATION` (file), `PENDULUM_LOCAL_CACHE_PATHS` (file), `PENDULUM_LOCAL_DB` (file), `PENDULUM_LOCAL_DB_INIT` (file), `PENDULUM_PG_BIN` (file), `PENDULUM_LOCAL_MAX_CONCURRENT`, `PENDULUM_LOCAL_MEDIA_MAX_MB`, `PENDULUM_LOCAL_WAIT_MINUTES`, `PENDULUM_LOCAL_OUTAGE_HOURS`, `PENDULUM_LOCAL_LAPSE_MAX`, `PENDULUM_LOCAL_TOKEN_PROBE_MAX`.

**GitHub Actions' and the cloud sandbox's own settings** (file): `PENDULUM_SANDBOX_VCPUS`, `PENDULUM_ACCOUNTS`, `PENDULUM_AUTO_ACCOUNT`.

**Your shell sets these over the repository's in local mode:** `PENDULUM_HARNESS`, `PENDULUM_MODEL`, `PENDULUM_SUBAGENT_MODEL`, `PENDULUM_SUBAGENT_EFFORT`, `PENDULUM_REVIEWER_MODEL`, `PENDULUM_REVIEWER_EFFORT`, `PENDULUM_EFFORT`, `PENDULUM_REBASE_EFFORT`, `PENDULUM_RESUME_POLICY`, `PENDULUM_COMPACTION_WINDOW`, `PENDULUM_PROMPT_CACHE_TTL`, `PENDULUM_TRIAGE_MODEL`, `PENDULUM_TRIAGE_MIN_CONFIDENCE`, `PENDULUM_DRIFT_MODEL`, `PENDULUM_DECISION_ROUTE`, `PENDULUM_WORKER_SECRETS`, `PENDULUM_TIME_ZONE`, `PENDULUM_LOCAL_DOMAINS`, `PENDULUM_LOCAL_ENV`, `PENDULUM_LOCAL_SETUP`, `PENDULUM_LOCAL_VALIDATION`, `PENDULUM_LOCAL_CACHE_PATHS`, `PENDULUM_LOCAL_DB`, `PENDULUM_LOCAL_DB_INIT`, `PENDULUM_LOCAL_MAX_CONCURRENT`, `PENDULUM_LOCAL_MEDIA_MAX_MB`, `PENDULUM_LOCAL_WAIT_MINUTES`, `PENDULUM_LOCAL_OUTAGE_HOURS`, `PENDULUM_LOCAL_LAPSE_MAX`, `PENDULUM_LOCAL_TOKEN_PROBE_MAX`.

**Only your shell sets these:** `PENDULUM_LOCAL_TOKEN`, `PENDULUM_LOCAL_APP_ID`, `PENDULUM_LOCAL_APP_KEY`, `PENDULUM_LOCAL_AUTO_ACCOUNT`.

## Secrets and variables

The workflow reads these repository or organization secrets: `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY`, `COPILOT_GITHUB_TOKEN`, `PENDULUM_APP_ID`, `PENDULUM_APP_PRIVATE_KEY`, `PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY`, `PENDULUM_OPENROUTER_API_KEY`, `PENDULUM_VERCEL_AI_GATEWAY_KEY`, `PENDULUM_WORKER_SECRET_VALUES`, `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID`, `VERCEL_TOKEN`.
An account beyond a harness's first reads the same name with the account's name after it, upper-cased ([INSTALL.md](INSTALL.md), Several accounts).
Setup also records the App's id in the repository variable `PENDULUM_APP_ID`.

## Stage environment

Pendulum sets these for a stage's harness and commands: `PENDULUM_IN`, `PENDULUM_OUT`, `PENDULUM_HANDOVER`, `PENDULUM_LFS`, `PENDULUM_CI`, `PENDULUM_ISSUE`, `PENDULUM_BRANCH`, `PENDULUM_DB_WRAP`, `PENDULUM_INSTALL_CHECK`, `PENDULUM_GIT_DIR`, `PENDULUM_GIT_ID`, `PENDULUM_DB_NAME`, `PENDULUM_DB_USER`, `PENDULUM_COPILOT_PROBE`, `PENDULUM_CLAUDE_PROBE`, `PENDULUM_PROBE_DECOY`, `PENDULUM_PROBE_MARKER`, `PENDULUM_PROBE_SCRIPT`, `PENDULUM_GATEWAY_SESSION`, `PENDULUM_RUN_TAG`, `PENDULUM_SHELL_SECRETS`, `PENDULUM_LFS_PIN`, `PENDULUM_LOCAL`, `PENDULUM_LOCAL_ALL`, `PENDULUM_LOCAL_SANDBOX`, `PENDULUM_LOCAL_SRT`, `PENDULUM_LOCAL_SRT_GIT`, `PENDULUM_LOCAL_SRT_HARNESS`, `PENDULUM_PLUGIN_ROOT`, `PENDULUM_PRIVATE_DIR`, `PENDULUM_USAGE_DIR`, `PENDULUM_STAGE_SANDBOX`.
Any other `PENDULUM_*` name is Pendulum's own and reaches no command.

## Labels

Setup makes the first 27; Pendulum makes the others when it first uses them.

| Label | Meaning |
| --- | --- |
| `pendulum:objective` | An Objective for Pendulum to build unattended |
| `pendulum:running` | Pendulum worker running (fallback for the Project card) |
| `pendulum:in-review` | Pendulum PR open, reviewer pass pending or done |
| `pendulum:waiting` | Waiting on an open Blocked-by issue; starts when it closes, or earlier on its finished PR |
| `pendulum:active` | A Pendulum stage is working on this now |
| `pendulum:queued` | Started; a worker takes it once a slot is free or its pause is over |
| `pendulum:building` | A worker is building it |
| `pendulum:fixing` | A worker is changing its PR after its delivery (findings, a conflict, checks) |
| `pendulum:reviewing` | Its PR's review, or the answer to its findings, is running |
| `pendulum:review-queued` | Its PR's review has not started yet, or is paused; it starts by itself |
| `pendulum:fix-queued` | A worker takes its PR next, once a slot is free or its pause is over |
| `pendulum:conflict` | Its PR conflicts with the default branch; its rebase waits for another PR |
| `pendulum:checks` | Its PR waits for CI, its own or the default branch's |
| `pendulum:merging` | Its PR is reviewed; in the merge queue or waiting its turn to merge |
| `pendulum:built-ahead` | Built on a blocker's unmerged PR; a draft until that closes, then rebased and reviewed |
| `pendulum:needs-person` | Its PR is ready, and a person has to merge it or settle what holds it |
| `pendulum:paused` | Its PR is stopped by a person, or by an open issue it is blocked by |
| `pendulum:question` | Pendulum opened a draft PR with a question |
| `pendulum:blocked` | Pendulum stopped; see the Blocked comment |
| `pendulum:review-trigger` | Applied by the Pendulum App to trigger the review job |
| `pendulum:restart` | Restart this Objective from the issue's current text (any state) |
| `pendulum:draft` | A draft Objective: Pendulum never runs it while this label is on |
| `pendulum:handover` | A person applies the change to protected paths Pendulum handed over, then removes this label |
| `pendulum:merge-hold` | A maintainer holds this Objective's ready PR out of the merge queue while this label is on |
| `P0` | Priority 0 |
| `P1` | Priority 1 |
| `P2` | Priority 2 |
| `pendulum:account-holds` | On Pendulum's own record issue of account usage-limit holds |
| `pendulum:foundation` | Bug pass checks contracts and fixtures |
| `pendulum:image` | On Pendulum's own record issue of the sandbox image |
| `pendulum:local` | Routes the Objective to a local `serve`, not the Action |

A person applies a family label, its value after the prefix ([USAGE.md](USAGE.md)):

| Family | Names |
| --- | --- |
| `pendulum:account:<name>` | the account its stages run on |
| `pendulum:after:<N>` | an open Blocked-by issue a waiting Objective waits on (`<owner>-<repo>-<N>`, or a hash for `<owner>-<repo>` past 50 characters, in another repository); Pendulum sets it |
| `pendulum:experiment:<name>` | its arm of an experiment, for `pendulum report --compare` |
| `pendulum:harness:<name>` | the Objective's harness |
| `pendulum:host:<host>` | one more network host its stages may reach |
| `pendulum:model:<id>` | its worker model |
| `pendulum:reviewer-harness:<name>` | its reviewer's harness |
| `pendulum:reviewer-model:<id>` | its reviewer's model |
| `pendulum:subagent-model:<id>` | its sub-agent model |
| `waiting:<reason>` | why a draft waits, in free text (`--waiting`); shown only, and off once it starts |

## Commands

`pendulum --help` describes each.

```
pendulum run <issue> [--repo OWNER/NAME] [--checkout CLONE] [--wait] [--verbose]
pendulum resume <issue> [--repo OWNER/NAME] [--checkout CLONE] [--json] [--app ID]
pendulum start <issue> [--repo OWNER/NAME] [--checkout CLONE] [--check] [--sha SHA] [--json] [--app ID]
pendulum stop <issue> [--repo OWNER/NAME] [--checkout CLONE] [--waiting REASON] [--json] [--app ID]
pendulum restart <issue> [--repo OWNER/NAME] [--checkout CLONE] [--check] [--json] [--app ID]
pendulum serve [--repo OWNER/NAME] [--checkout CLONE] [--once] [--all] [--interval SECONDS] [--verbose]
pendulum review <pr> [--repo OWNER/NAME] [--checkout CLONE] [--wait] [--verbose]
pendulum doctor [--repo OWNER/NAME] [--checkout CLONE] [--json] [--probe] [--run-setup] [--verbose]
pendulum token set [--repo OWNER/NAME] [--checkout CLONE]
pendulum issue <issue> [--repo OWNER/NAME] [--checkout CLONE] [--out PATH]
pendulum deliver <issue> [--repo OWNER/NAME] [--checkout CLONE] [--out PATH]
pendulum handover-dir <issue> [--repo OWNER/NAME] [--checkout CLONE]
pendulum post-review <pr> <findings.json> [--repo OWNER/NAME] [--checkout CLONE]
pendulum handover <issue> [--repo OWNER/NAME] [--checkout CLONE] [--push] [--app ID] [--timeout SECONDS] [--json]
pendulum wait [<issue>...] [--repo OWNER/NAME] [--checkout CLONE] [--since CURSOR] [--on KINDS] [--follow] [--interval SECONDS] [--timeout SECONDS]
pendulum accept-merge <issue> [--repo OWNER/NAME] [--checkout CLONE] [--accept SHA] [--json] [--app ID]
pendulum file-issue [--repo OWNER/NAME] [--checkout CLONE] [--title TITLE] [--body FILE] [--type TYPE] [--priority P0|P1|P2] [--labels NAME[,NAME...]] [--waiting REASON] [--parent NUMBER|none] [--untracked]
pendulum file-plan <plan> [--repo OWNER/NAME] [--checkout CLONE] [--check] [--release] [--json]
pendulum report [--repo OWNER/NAME] [--checkout CLONE] [--since DATE] [--until DATE] [--issue N[,N...]] [--label NAME] [--parent N] [--compare NAME[,NAME]] [--compare-label LABEL] [--json] [--max-calls N] [--by account] [--rates MODEL[,MODEL...]] [--app ID] [--self LOGIN] [--findings] [--context] [--artifacts]
pendulum status [<issue>...] [--repo OWNER/NAME] [--checkout CLONE] [--json] [--max-calls N] [--app ID]
pendulum setup [--repo OWNER/NAME] [--apply STEP[,STEP...]] [--yes] [setup's other flags]
pendulum zone
pendulum hold list [--repo OWNER/NAME] | pendulum hold release <account> [--repo OWNER/NAME]
pendulum --version
```

`pendulum setup` takes `--accounts`, `--action`, `--add-account`, `--apply`, `--auto-account`, `--auto-merge`, `--checkout`, `--ci-checks`, `--ci-workflow`, `--credential`, `--daily-usd`, `--harness`, `--max-usd`, `--merge-queue`, `--out`, `--preset`, `--remove-account`, `--replace`, `--repo`, `--route`, `--runs-on`, `--sandbox`, `--secret-scope`, `--validation`, `--yes`.

## Comment markers

Pendulum writes hidden HTML comments into issue and PR comments and reads them back, older versions' too.

- **Record lines,** `<!-- pendulum:NAME {…} -->`: `account-hold`, `ahead`, `answer`, `asked-again`, `block`, `bug-miss`, `compare`, `decision-spend`, `decisions-read`, `exits`, `faults`, `finding`, `findings`, `finished`, `group`, `harness`, `held`, `image`, `lease`, `ledger`, `lines`, `moved`, `now`, `placeholder`, `plan-asked`, `plan-decided`, `plan-files`, `plan-ledger`, `plan-text`, `posted`, `question`, `queue-conflict`, `quota`, `rebase-cost`, `red-fix`, `relaunch`, `release`, `relist`, `restart`, `review-finding`, `sandbox`, `sendback`, `spend`, `stage`, `steps`, `triage`, `tz`, `unproved`, `updated`, `waited`, `waiting`.
- **An Objective's markers,** `<!-- pendulum:<issue>:KIND[:<id>] -->`: `account-limit`, `account-wait`, `ahead`, `answer-rounds`, `answer-rounds-record`, `answered`, `answers`, `base-check`, `base-wait`, `blocked`, `bug`, `built-on-line`, `closed-lines`, `compare`, `covered`, `decisions`, `deferred`, `deletion`, `done`, `exits`, `finish`, `finish-end`, `finish-pr`, `foundation`, `group`, `handed-off`, `handled`, `handover`, `handover-line`, `image`, `judged`, `lease`, `lines`, `local-route`, `mergeable`, `no-progress`, `note`, `onto`, `outside-red`, `overlap`, `own-blocker`, `path-checks-line`, `plan`, `progress`, `question`, `question-part`, `queue-build`, `queue-conflict`, `queue-red`, `queue-red-record`, `quota`, `rebase`, `records`, `red-alert`, `red-fix-closed`, `relabel-refused`, `relaunch`, `relist`, `reply`, `requeue`, `requeue-drop`, `resolution`, `resolved`, `restart`, `restart-refused`, `restart-undone`, `restarted`, `restarted-exits`, `restarted-plan`, `review`, `sandbox`, `shared-red`, `stage`, `summary`, `third-party`, `unanswered`, `updated`, `validated`, `vendor`, `waiting`.

## Block causes

Every Blocked notice carries one cause code ([bench/README.md](../bench/README.md), Block causes) and a way on, one of `resume`, `work`, `restart`, `replan`, `none`.

| Code | External | Meaning |
| --- | --- | --- |
| `max-usd` | yes | Pendulum's max_usd cap reached |
| `max-objective-usd` | yes | Pendulum's max_objective_usd cap reached: the Objective's known spend across its stages |
| `gateway-budget` | yes | the Vercel AI Gateway or OpenRouter refused for its own budget or credits |
| `provider-quota` | yes | a provider's quota, usage limit, plan limit or billing refusal: the model provider (a subscription's usage limit included), GitHub's Git LFS storage, GitHub's API rate limit spent until a reset past the stage's deadline, or the sandbox vendor's plan |
| `outage` | yes | a provider or GitHub outage Pendulum waited or retried through by its rules, this machine's own network included (lib/network.mjs) |
| `setup` | no | a setup gap: a credential or payment method, a secret, a host, an install, any other Git LFS refusal, the repository's settings or rules, the author's access |
| `work` | no | the work: the worker's own Block, validation red, review findings, a protected path, the Objective's size, an edit to the Objective after its plan |
| `pendulum` | no | Pendulum itself: a crash, a lost or stuck stage, an exit it could not apply, or a cause it did not place |

## JSON schemas

Each `--json` output names its schema and major version in `schema`; within 1.x a schema's fields are only added, and a renamed, removed or retyped field (a new major version) waits for 2.0.

| Schema | Printed by |
| --- | --- |
| `pendulum-accept-merge/1` | `pendulum accept-merge --json` |
| `pendulum-context/1` | `pendulum report --context --json` |
| `pendulum-file-plan/1` | `pendulum file-plan --json` |
| `pendulum-report/2` | `pendulum report --json` |
| `pendulum-restart/1` | `pendulum restart --json` |
| `pendulum-resume/1` | `pendulum resume --json` |
| `pendulum-start/1` | `pendulum start --json` |
| `pendulum-status/1` | `pendulum status --json` |
| `pendulum-stop/1` | `pendulum stop --json` |

## GitHub App permissions

`contents` write; `pull_requests` write; `issues` write; `checks` read; `statuses` read; `metadata` read; `organization_projects` write (an organization's App only); `actions` read (optional); nothing else.

## Workflow jobs

`plugin/workflow-template.yml`, as setup renders it for each route:

| Route | Triggers | Jobs |
| --- | --- | --- |
| GitHub Actions | `schedule`, `workflow_dispatch`, `issues`, `pull_request`, `repository_dispatch`, `issue_comment`, `pull_request_review`, `check_suite`, `workflow_run` | `dispatch`, `cross-wake`, `queue-watch`, `wake`, `work`, `review` |
| cloud sandbox | `schedule`, `workflow_dispatch`, `issues`, `pull_request`, `push`, `repository_dispatch`, `issue_comment`, `pull_request_review`, `check_suite`, `workflow_run` | `dispatch`, `cross-wake`, `queue-watch`, `wake`, `launch`, `launch-gate`, `launch-event`, `launch-tick`, `image`, `sweep`, `sweep-wake`, `image-wake` |
| local | `issues`, `workflow_dispatch` | `dispatch`, `cross-wake`, `queue-watch`, `wake`, `work`, `review` |

`repository_dispatch` event types, by route: GitHub Actions: `pendulum-wake`; cloud sandbox: `pendulum-wake`, `pendulum-stage`.
