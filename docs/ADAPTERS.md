# Third-party adapters

Every third-party service Pendulum uses sits behind an adapter contract: one module per vendor, one shape for all. A second vendor is one new module, and no stage knows a vendor's SDK.

## Cloud sandbox

Contract: `plugin/scripts/lib/adapters/sandbox.mjs`. Vendors: `vercel` (`sandbox-vercel.mjs`, on `@vercel/sandbox`, pinned in `adapters/vercel/package-lock.json`).

A stage runs in one sandbox session (Fresh session per stage, below). Each harness runs there on an API credential: Claude Code on `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, Codex on `PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY` or `CODEX_API_KEY`, Copilot on `COPILOT_GITHUB_TOKEN`. A Codex ChatGPT login is refused before any sandbox starts.

| Operation | Does |
| --- | --- |
| `create({image \| snapshot, vcpus, timeoutMs, tags, network})` → `{id, expiresAt}` | A running sandbox and its session's end (null if unstated). `network`: `"all"`, `"none"` or `{allow: [host, "*.host"]}`. At most 5 tags. |
| `run(id, {argv, cwd, env, user, timeoutMs, onStdout, onStderr})` → `{exitCode, timedOut, durationMs}` | One command, output streamed. |
| `addUser(id, name)` → `{name, home}` | An unprivileged user: no sudo, its own home. |
| `writeFiles(id, [{path, content, mode}])`, `readFile(id, path)` → `Buffer \| null` | As the default user, absolute paths. |
| `stop(id)`, `resume(id)` → `{expiresAt}` | Stop ends the VM and keeps files and users; resume starts a new session. |
| `extend(id, ms)` → `{expiresAt}` | The session ends `ms` later, up to the plan's cap. |
| `account()` → `{account, plan, status, sessionMs}` | The credentials' account (a name, never an id) and plan, logged once per start; `sessionMs`: the longest session that plan grants, or null. |
| `destroy(id)` | Sandbox and saved state gone; a missing one is no error. |
| `list({tag: [key, value]})` → `[{id, state, tags, createdAt}]` | By one tag. |
| `usage(id)` → `{wallMs, activeCpuMs, vcpus, memoryMb, egressBytes, ingressBytes, storedBytes, usd, basis, rates}` | Totals across sessions at list rates. `storedBytes`: the stop snapshot, or null. |
| `rates` (property) | Dated list rates and source: `activeCpuHour`, `memoryGbHour`, `memoryMinMs`, `memoryMbPerVcpu`, `creation`, `snapshotGbMonth`. `openSandbox` refuses an adapter without them. |
| `snapshot(id)` → `{snapshot, sizeBytes, usdPerMonth, usage}` | The files as a create source. The sandbox stays stopped, tagged `snapshot=<id>`; `destroy(id)` deletes the snapshot. |
| `snapshots(id)` → `[{snapshot, state, createdAt, sizeBytes}]` | Sandbox `id`'s snapshots; `state` is `ready`, `deleted` or `failed`. |
| `storage()` → `{snapshots, bytes, limitBytes}` | Every ready snapshot in the project, and the plan's limit when the API states it (Vercel's does not; its HTTP 402 is the only sign). |
| `baseImage(node)` → image | The image a build starts from, for a Node.js version. |

Rules:

- **The id and the tags are the only vendor-side state.** Pendulum records the id in GitHub and finds strays by tag.
- **Errors are `SandboxError` with a `code`** from `ERROR_CODES`: `invalid`, `auth`, `not_found`, `conflict`, `rate_limited`, `quota`, `unsupported`, `unavailable`, `vendor`. Callers decide on the code, never the message.
- **Users.** No `user` is the default user (sudo): Pendulum's process. `"root"` is root. Any other is an `addUser` user: the harness.
- **Env values never go on a command line,** since any VM user can read them. Only variable names go on the sudo line; there is no sandbox-wide env.
- **The network policy is per sandbox.** Pendulum and the harness reach the same hosts.
- **Credentials come from env and are never printed:** `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`.
- **The SDK loads only when an adapter opens,** installed from the adapter's lockfile into Pendulum's cache (`vercel-sdk.mjs`). A failed install is `unavailable`.
- **A snapshot is deleted only through its source sandbox:** a snapshot id alone is valid team-wide.

Vercel specifics: the id is the sandbox's name. A sandbox keeps only its latest stop's snapshot; any call on a stopped one resumes it. vCPUs are 1 or even up to 32, with 2 GB each. The default user is `ubuntu` (home `/vercel`), with passwordless sudo that keeps the caller's environment. `baseImage` is `vercel/sandbox/node:<major>` for Node.js 24 and 26, else `vercel/sandbox/universal`. An image is a Vercel snapshot, made in the same VM a stage runs in (no systemd, no Dockerfile). A snapshot expires 30 days after its last use. Cost uses Pro list rates in `iad1` (`VERCEL_RATES`); data transfer, included on Pro, is not priced.

Proof, never against a fake: `node bench/sandbox-conformance.mjs --vendor vercel`, with the credentials in env. It checks every operation and the uid split, then destroys what it made.

## Decision model

Interface: `plugin/scripts/lib/decider.mjs`. Contract: `plugin/scripts/lib/adapters/decider.mjs`. Vendors: `vercel-ai-gateway` (`decider-vercel-ai-gateway.mjs`, `/v1/decisions`) and `openrouter` (`decider-openrouter.mjs`, `/api/v1/decisions`), on plain `fetch` (`decider-hosted.mjs`), and `harness` (`decider-harness.mjs`, the stage's own harness on its login). The contract's `HOSTED` lists both in key order, with kind, label, key input and file, and default models. Callers name no vendor.

| Call | Module | Asks | With `decision_route: off` |
| --- | --- | --- | --- |
| Red-check triage | `lib/triage.mjs` | per failing CI job: rerun or fix; per red validation command: the change's own (never run on the default branch), the fix pass first, or the default branch first | every red goes to the fix pass |
| Drift advisory | `lib/drift.mjs` | every two minutes of a worker's run | no drift check |
| Answer gate | `review.mjs` `answerGate` | per part of a review stage's answer and fix commits, with the re-check verdicts; a part more than asked, unsure after a second opinion, or unanswered gets its files reviewed; a third hold in a row Blocks | every such commit gets a review pass |
| Conflict check | `lib/kept.mjs` | per conflicted file, then hunk, of each side's change | the exact checks only |
| Answer check | `lib/answer-check.mjs` | per version of the newest writer comment on a Question | the comment resumes it unjudged |
| Fix-progress check | `lib/fix-progress.mjs` | per red after a fix pass the exact checks cannot judge | a red matched only by its folded failure lines gets the next fix pass; any other ends the loop as Pendulum's |
| Edit check | `lib/edit-check.mjs` | per distinct title and body edited after the plan | any edit makes the plan stale |
| Fence check | `lib/fence-check.mjs` | a fix pass's out-of-scope toolchain change no other rule admits | refused; only the plan's files (plan.json) let it in |
| Git LFS refusal check | `lib/lfs.mjs` `openLfsCheck` | per Git LFS refusal whose batch API status and object codes name no cause | no quota: the refusal Blocks as setup, still named as Git LFS's |
| Comment check | `lib/comment-check.mjs` | per set of unread writer comments before a merge | the merge holds until the review stage applies them |
| Plan-answer check | `lib/plan-answer.mjs` | per repository or acceptance entry a plan-time Question named, once: an answer is recorded | no comment answers it; the Question names both ways out, and a rerun on a reply stops at its plan |
| Base-test check | `lib/base-proofs.mjs` | an acceptance test on the starting commit: passed, failed, never ran | "not settled" |
| Settled-finding check | `lib/settled-check.mjs` | per later-review finding on a settled one's entry and file: a variant? | every finding stands |
| Lapse check | `lib/lapse-check.mjs` | `serve`, on a stage that ended with no exit record | the lapse is resumed once |

Triage and drift have their own model settings; other calls use triage's. The finding check is the reviewer's own session.

| Operation | Does |
| --- | --- |
| `openDecider({inputs, env, model, stage, essential})` → `{name, model, off, decide}` | Picks by `decision_route`. `auto` (default): the first hosted adapter with a key (the gateway's wins over OpenRouter's), asked `model`; else `harness` when `stage` (`{harness, model, env, record}`) is given. `gateway`: a hosted adapter only. `off`: none, with `off` saying why (`route-off`, `no-key`, a key-file code). `essential: false` marks the drift advisory. |
| `decide(input, question, {signal, issue, repo})` → `{verdict, confidence, error?}` | One `choice` question. `verdict` is a choice or null. Never throws. `signal` ends it early. `issue` and `repo` name the Objective a call outside a stage books to. |
| `asked()`, `limited()` | Who answers now (`{name, model}`), and the harness refusal that stopped the stage's calls, or null. |

To add a call: define the question (`type: "choice"`, `name`, `instructions`, `choices`), open a decider with the stage's `stage`, and act only on a verdict at the floor.

- **The floor** is `triage_min_confidence` while a hosted triage model answers, else 0.7 (`triage.mjs` `confidenceFloor`). The fence and settled-finding checks never go under 0.7.
- **No answer equals no decider** for triage, drift and the answer, edit, comment and settled-finding checks. The answer gate reads it as undecided. The conflict check re-asks the harness on an unsure, `moot` or `superseded` hosted answer; `no_answer` gets the corrective pass, outages end the stage, others Block. The fix-progress check reads no answer, and a verdict under the floor, as `off`; only `not_closer` at the floor Blocks as the work's.
- **Outside a stage** (dispatcher, launcher, `serve`) only a hosted provider answers. With no key the answer check waits for the work stage, and the lapse is resumed once (LOCAL.md, The lease and deadlines).
- **Deciders with the same `stage`** share its concurrency cap, usage-limit stop and usage record.
- **On `auto`, a hosted provider refusing the key or credits** (`auth`, `billing`) hands the stage's rest to the harness (logged).
- **A worker key** (`worker_secrets`) never answers decision calls, and `decide` strips every held secret, worker secrets' too, from its input.
- **On Copilot each harness call is a premium request.** Doctor warns; use a hosted key or `decision_route: off`.

### The `vercel-ai-gateway` vendor

- **Cost per call,** in order:
  - The answer's own cost (`provider_metadata.gateway.cost`, else `providerMetadata.gateway`). A $0 on an answer that counts tokens is no figure (BYOK may report 0).
  - Else the named generation's `total_cost` from `/v1/generation` (`gateway-relay.mjs` `generationCost`, within two minutes).
  - A call the gateway refused before any model ran costs $0 (a redirect, an auth, size, rate or budget refusal, or a pre-model error type).
  - Else unknown cost, with an `UNKNOWN_WHY` code: `decision-no-cost`, `decision-lookup`, `decision`, or `decision-unsettled` (the stage wrote its usage first).
- **In a stage** (`decider.mjs` `gatewayCall`): a call counts as running, of unknown cost, until priced. It then counts in the stage's spend, `max_usd` and the validation budget, in one usage record labelled `decision` (`decider`, `calls`). The stage's end waits up to two minutes for prices (`settleDecisionCosts`). `result.json` has them in `usd` and as `gatewayDecisionUsd` and `gatewayDecisionCalls`.
- **Outside a stage** (`lib/decision-spend.mjs`): one line per UTC day, `<!-- pendulum:decision-spend {...} -->`, on the Objective's issue. It goes in a record the check writes anyway, else in the role's comment `<!-- pendulum:<n>:decisions:<role> -->` (`dispatcher`, `launcher`, `serve`, `cli`, `worker`, `review`). `daily_usd` and the scorecard count only lines in Pendulum's comments (`daily_usd` also a pusher's).
- **No per-call cap.** The key's budget bounds this route; the drift reserve, the advisory.

### The `openrouter` vendor

Key: `openrouter_api_key` (secret `PENDULUM_OPENROUTER_API_KEY`), locally `~/.config/pendulum/openrouter-api-key`. As the gateway's, except:

- **Each request sends `provider: {data_collection: "deny"}`.**
- **Cost:** `usage.cost` (with BYOK, plus `upstream_inference_cost`), else `/api/v1/generation`'s `total_cost`.
- **A 402 `openrouter_in_flight_budget`** is resent after its `Retry-After`, four sends at most, then `rate_limited`. A 402 or 403 naming spent credits, key, guardrail or workspace budget is `billing` or `auth`, reason logged; another, that call's alone.
- **Doctor reads its limits** (`GET /api/v1/key`).

### The `harness` vendor

One short call per question on the stage's harness, model and login (`harness.mjs` `runDecision`), the question on stdin, with no tools, session, MCP server, or user or repository settings:

| Harness | Command | Effort |
| --- | --- | --- |
| Claude Code | `-p`, stream JSON, `--tools ""`, `--json-schema`, no setting sources, CLAUDE.md or session, `--max-turns 2` | `--effort low` |
| Codex | `exec --json`, `--output-schema`, shell and sub-agents off, read-only sandbox, no web search, user config or AGENTS.md | `model_reasoning_effort="low"` |
| Copilot | `--output-format json`, every built-in tool excluded, shell, write and URL denied, `COPILOT_ALLOW_ALL` and `GITHUB_COPILOT_PROMPT_MODE_*` removed | default |

- **A model that refuses low effort** (Codex: HTTP 400 on `reasoning.effort`) is asked again at its own.
- **Bounds** (`DECISION_RUN`): $0.30 and two minutes per call, three at once per stage (`HARNESS_CALLS`).
- **The prompt** holds the question and a strict JSON Schema (`choice`, `confidence` 0 to 1). The input sits between random-marker lines, marked untrusted.
- **The CLI holds the answer to it** (Claude Code's `structured_output`, Codex's last message). Copilot's text must be that object alone, one code fence at most.
- **Turns:** each Claude Code reply the schema refuses uses one; running out (`error_max_turns`, `error_max_structured_output_retries`) is `no_answer`.
- **Confidence is the model's own word,** uncalibrated; callers keep the floor, 0.7.
- **The login.** Locally, the stage's account in its outer sandbox. On a runner, the agent user with the stage's credential, in its own home under the unit's private `/tmp`. No worker secret reaches it.
- **Codex rollouts.** Off a runner the call reads a ChatGPT plan's usage limit from its rollout (`usage.mjs` `codexLimit`), then deletes it.
- **Usage.** A stage's calls fold into one usage record labelled `decision`, counted in the stage's spend and `max_usd`. It is no pass: run counts and phase costs omit it.
- **A usage limit or refused credential** ends that stage's calls. The conflict check (`update.mjs` `updateGuard`) and the fence check (`session.mjs` `holdScope`) then end the stage as a limited pass does, with nothing pushed (`session.mjs` `usageLimitExit`).
- **On a runner the call shares the agent's uid and PID namespace.** The reap after a pass kills it (`vendor`: the red goes to a fix pass); a leftover worker process could kill it or fake a verdict, buying one CI rerun or drift line at most, no secret.

**The drift reserve** (`harness.mjs` `carveDriftReserve`, both routes). With a `max_usd` and a decider, the stage keeps 10% of it, at least $0.30, for the drift advisory. At `max_usd` $0.30 or less: no advisory. Passes get `max_usd` less the unspent reserve (`passMaxUsd`). The advisory runs only while one call's cap fits in the reserve, then answers `budget`. Essential calls run on the passes' share and can pass `max_usd` only once it is spent: by $0.30 a call on Claude Code or Copilot, by two minutes' spend a call on Codex, and a question asked again is two calls.

Rules:

- **No vendor-side state.** Each question is one stateless call.
- **Errors are codes** from `DECIDER_ERRORS`: `auth`, `billing`, `rate_limited`, `unavailable`, `timeout`, `invalid`, `refused`, `no_answer`, `vendor`, `budget`. Callers act on verdict and code, never a message.
- **An essential call's unreadable answer is asked once more** (`decider.mjs` `askedAgain`, both routes): `no_answer` only, never the drift advisory, nor after a stop or usage limit. On the harness route the second ask says the first was unreadable, and each unreadable answer's text goes to the log. The second call counts like the first; a second `no_answer` is the answer, so checks fail closed.
- **A hosted key never leaves Pendulum's process.** `scrubbedEnv` keeps it out of every child.
- **Doctor names the decider** (`decision calls`): the hosted models, the stage's harness, or off. A refused local key file is a warning.

## GitHub status

Contract: `plugin/scripts/lib/adapters/github-status.mjs`. Vendor: githubstatus.com's `/api/v2/summary.json` (Atlassian Statuspage, plain `fetch`, no key). `GITHUB_STATUS_URL` sets its base URL; unset, it covers GitHub.com only, not GitHub Enterprise Server or GHE.com. `serve` asks it for an Objective paused on GitHub 5xx answers (LOCAL.md).

| Operation | Does |
| --- | --- |
| `githubStatus()` → `{state, components, incidents, maintenances, error?}` | `degraded` when `API Requests`, `Issues` or `Pull Requests` is not `operational`, when an unresolved incident (not `resolved` or `postmortem`) affects one or names no components, or a maintenance is `in_progress`. Else `operational`. `null` when the page cannot say, with `error`: `no page`, `HTTP <status>`, a connect code, `no answer`, `invalid`, `missing <name>`. Never throws. |

Rules:

- **Decided on `status` fields,** never an incident's words.
- **A missing component or unreadable page counts as an incident:** Pendulum waits within its bound rather than Block on a guess. A missing component is logged once per pause.

## Codex model provider

Contract: Codex's own model-provider configuration, set by flags (`lib/harness.mjs` `codexGatewayArgs`). Vendors: the OpenAI API (`CODEX_API_KEY`) and the Vercel AI Gateway (`PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY`, the `codex_vercel_ai_gateway_key` input), which wins when both are set.

| Part | The gateway's |
| --- | --- |
| Endpoint | `-c model_provider="vercel"` with `model_providers.vercel.{name, base_url="https://ai-gateway.vercel.sh/codex/v1", env_key="PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY", wire_api="responses"}` ([Vercel's Codex guide](https://vercel.com/docs/ai-gateway/coding-agents/openai-codex)). |
| Model ids | `openai/<id>` unless the setting has a provider prefix, on resumes too. Prices strip the prefix (`usage.mjs` `codexRate`). |
| Session affinity | `env_http_headers={ "x-session-id" = "PENDULUM_GATEWAY_SESSION" }`, one id per Objective per run of stages, so a resume reaches the credential that wrote its encrypted reasoning. A resume refused anyway (`invalid_encrypted_content`, `organization_mismatch`) runs fresh once; the exit-record ask Blocks instead. |
| Usage | `turn.completed.usage` with `cache_write_input_tokens`, priced from `codex-prices.json` at OpenAI's Standard rates, writes at the 30-minute rate. Requests over 272K input tokens are at long-context rates, read from the rollout (`usage.mjs` `rolloutLong`). |
| Refusals | `quota_for_entity_exceeded` and `insufficient_funds` (402) and `customer_verification_required` (403) Block; `rate_limit_exceeded` (429) does not (`usage.mjs` `providerRefusal`). |
| Doctor | `--probe` asks `/codex/v1/models`, free; 401 or 403 fails. |

The key reaches the Codex child only (`MODEL_SECRET_KEYS`, so `scrubbedEnv` and the worker-secret refusals cover it). It is never `PENDULUM_VERCEL_AI_GATEWAY_KEY`, the decision-model key.

## Launcher (`mode: launch`)

With `PENDULUM_SANDBOX` set (setup `--sandbox vercel`), launch jobs replace the work and review jobs. Each turns one event into at most one stage start in the Objective's sandbox and exits in about thirty seconds. Without the setting, the workflow is the runner one.

| Event | Jobs | Outcome |
| --- | --- | --- |
| Dispatcher pick or relaunch | `launch (<n>)` | `work` for a Running Objective; `review` for a `pendulum:review-trigger` PR |
| Maintainer comment on a Question | `launch gate`, `launch (<n>)` | back to Queued and a tick, unless the answer check reads no decision |
| CI done on `pendulum/<n>` (`workflow_run`, or `check_suite` for App CI) | `launch gate`, then `launch (<n>)` or `merge tick (<n>)` | the stage waiting on that head; else, In review, a tick for the merge pass |
| `pendulum:review-trigger` label, or PR marked ready | `launch gate`, `launch (<n>)` | `review` |
| A third-party App's review (`pull_request_review`) | `dispatch` | `pendulum:review-trigger` back on once that reviewer reviewed the head |
| Stage asks for tokens (`repository_dispatch` `pendulum-stage`, `want: token`) | `launch gate`, `launch (<n>)` | fresh tokens; the session is not extended |
| Work or review stage asks for cross-OS CI or a path check's workflow (`want: cross-os`) | `launch gate`, `launch (<n>)` | that workflow, if `cross_os_workflow` or `path_checks` names it, dispatched on `pendulum/<n>` at that head, the run id handed over (INSTALL.md, Cross-OS CI, Path checks) |
| Review stage's check of the default branch ends another Objective's wait on its red (`want: tick`) | `launch gate`, `merge tick (<n>)` | a dispatcher tick |
| Stage ended (`want: ended`) | `launch gate`, `launch (<n>)` | usage uploaded, sandbox stopped, the next stage started fresh |
| Stop: `pendulum:objective` removed, `pendulum:draft` applied, issue closed | none; the stage polls its issue each minute | the stage records spend, leaves its PR a draft and ends; the launcher stops the sandbox, or destroys it on a closed issue |
| `pendulum:restart` | none; the label ticks the dispatcher | the stage stops; the dispatcher restarts the Objective in the same sandbox from the default branch |

Rules:

- **The gate decides outside any concurrency group.** GitHub keeps one pending job per group, a newer one replacing it, so a stranger's event there would cancel a real launch. Only a gate that says start joins `pendulum-launch-pendulum/<n>`. The gate admits comments only from owners, members, collaborators or a maintainer id setup pins, never from bots or Pendulum's marker comments.
- **Caps live only in the dispatcher** (`max_concurrent`, `daily_usd`). A stage's budget is `max_usd` less its session's most (Vendor cost).
- **A launch that starts nothing ticks the dispatcher.** A failed launch's tick names its Objective (`failed_launch`).
- **Lost events are relaunched** (Sweep). A Running Objective whose lease ran out with no exit is relaunched at most twice (`RELAUNCH_MAX`).
- **The record is claimed before any sandbox call that changes anything.** The claim (Records) is written `running` with a nonce and a ten-minute lease, only over the record the decision read. The stage's heartbeat renews the lease every two minutes.
- **Only the recorded sandbox is adopted,** when the vendor lists it with the Objective's tags (`pendulum=objective`, `pendulum-repo=<repository id>`, `pendulum-issue=<n>`). Otherwise a new one is created.
- **GitHub comments carry codes and times only;** command output and vendor messages go to the job log.
- **Transient errors are retried, not Blocked.** On `rate_limited` or `unavailable` the launch exits `deferred`. Retries come 2, 4, 8 and 16 minutes after each failure, then every 30 (`start-retry` wake). In a suspected outage the dispatcher sends one try at a time and holds new picks (`vendorEvidence`, `lib/logic.mjs`). The issue keeps one `<!-- pendulum:<n>:deferred -->` note until a stage starts.
- **Every attempt is stored** in the record's `launches`: `{ok: true}` or `{ok: false, code}`. A launch job GitHub lists as ended without a result is `lost`. A claim whose lease ran out unstarted is `timeout` (`settleStale`).
- **Three real failures Block** (anything but `rate_limited`, `unavailable` and `timeout`) in one Running stint or review request; so do three `timeout`s in a row.
- **A quota refusal waits, then Blocks.** On `quota` (Vercel's HTTP 402) the launcher runs the sweep and writes `<!-- pendulum:<n>:quota -->`. A work stage goes back to Queued and is not picked before `retryAt`: 5, 10, then every 20 minutes. A refusal 90 minutes after the first, or the eighth, Blocks. A by-hand dispatch does not wait.
- **Any other error Blocks.**
- **CI on Actions fires no `check_suite` event,** so the workflow listens on `workflow_run` for setup's CI workflow (`--ci-workflow`). Doctor checks the name.
- **The SDK installs only in sandbox jobs** (launch, image, sweep), with `npm ci --ignore-scripts` and no secrets in npm's environment.
- **Timing:** the `launch timing` and `dispatch timing` log lines give each step's milliseconds.
- **The vendor's secrets** (`vercel_*` inputs) reach the launcher only. It deletes them from its environment once read, and the App key from memory after minting.

## Stage in the sandbox (`plugin/scripts/stage.mjs`)

The launcher starts the stage detached as the sandbox's default user, and exits. The stage runs the same `worker.mjs` or `review.mjs` as on Actions.

- **Who holds what.** Pendulum's process keeps the App's write token and a read-only token in memory, in no file or start environment; fresh ones over a 600 socket. The harness runs as `pendulum-agent` with the read-only token. Only the stage harness's credential, `vercel_ai_gateway_key`, `openrouter_api_key` and opted-in worker secrets enter the sandbox.
- **The harness's own sandbox.** Each harness runs its commands in bubblewrap inside the agent's confinement, with local mode's lists and `allowed_domains` as the network allow list. The start command installs bubblewrap, socat and iproute2 for every harness, ripgrep for Claude Code, and slirp4netns and iptables for Copilot. Package steps run with only `HOME` and `PATH`.
- **Confinement without systemd** (`proc.mjs` `NAMESPACE_WRAP`): `unshare`, `setpriv` and a cgroup v2 group. Every mount is read-only, nosuid and nodev (`/dev`: read-only and nosuid) except `/proc`, `/dev/pts`, the agent's home and its private temp and lock directories. The agent has its own PID namespace, no capabilities and umask 077. Proof: `PENDULUM_CHECK_AGENT=1 node bench/sandbox-check.mjs --agent` in a throwaway VM.
- **Open to every uid:** user namespaces, Unix sockets, and the network, except the install's and validation's: a network namespace per command, out only through Pendulum's `allowed_domains` proxy (`egress.mjs`) and to setup's services on `127.0.0.1` (not `::1`). TCP 23456 is Vercel's controller ([changelog](https://vercel.com/changelog/port-8080-is-now-available-in-vercel-sandboxes)): the harness reaches it; the model's commands, in its sandbox, do not.
- **Fresh session per stage, fitted to what the vendor grants.** A create asks for `timeout_minutes` plus 16 minutes. A plan with a lower cap refuses with HTTP 400 `bad_request`. The launcher asks at the plan's cap (`account()`'s `sessionMs`; 45 minutes when the plan is unknown or its cap is not under the refused session) and extends toward the rest. The stage's wall clock ends six minutes before the session. A stage the session cut Blocks naming the vendor's cap. Vercel Pro's documented maximum session is 24 hours.
- **From the image.** A new sandbox starts from the adopter's image, else the base image with a cold setup. Setup re-runs either way: a snapshot keeps files, not processes.
- **Waits.** Between stages the sandbox is stopped. Inside a stage (its required checks) it keeps running: a resume would wipe the agent's checkout.
- **Spend.** The stage's progress comment carries its model dollars; its artifact is marked `spendInProgress`, so `daily_usd` counts them once.
- **The stage's log** (`~/pendulum/logs`, 700) holds no secret: `::add-mask::` lines are not written.
- **Lifecycle guards.** Each heartbeat writes only while the claim carries the stage's claim; otherwise the worker ends. A watchdog ends the worker three minutes past its wall clock, then Blocks (`stage: the work passed its wall clock`). A sandbox that fails to stop is recorded with `stopError`; the next start stops it.

## Vendor cost

The launcher holds the vendor's credentials, so it prices each stage. Code: `adapters/sandbox.mjs` (`sessionCeilingUsd`, `stageVendorCost`, `storedUsd`), `launch.mjs` (`startInSandbox`, `bookVendor`).

| When | What |
| --- | --- |
| Start | Usage totals before the resume are the baseline; a created sandbox starts at zero plus its creation. The record keeps them (`meter`, `progress`). |
| Start: the cap | The session's ceiling (every vCPU busy and memory for the whole session, plus a creation) and the stopped stretch's storage come off `max_usd` (`harnessBudgetUsd`). The harness gets the rest (`PENDULUM_MAX_USD`). A cap the ceiling eats Blocks (`budget`). |
| End | After the stop, the difference in totals, priced at `rates`. A failed read or stop leaves `computeUsd` null with `usageUnknown`, never a bound; `usd` keeps creation and storage. A vendor error never Blocks here. |
| Stopped | The stop snapshot's storage from `stoppedAt` to the next resume is booked on the next stage. |
| Booked | Once per stage (`vendorBooked`): `vendor` in `result.json`, and a comment `<!-- pendulum:<n>:vendor:<stage>:<key> -->` with a spend line `{usd, vendorUsd}`. `daily_usd` sums it. An unanswered end is booked by the next start or the sweep. |

The bench reports it as `cost.vendorUsd` and `cost.totalUsd` (bench/README.md, The row).

Not counted: the stop snapshot after an Objective's last stage, until the sweep destroys it (about $0.04 for 2 GB over seven days); a session whose start failed, up to one session's ceiling; the image's storage, which its record shows; and data transfer, included on Pro. A sweep booking can count a stage again on a later day: an over-count, never an under-count.

## Launch lock

`plugin/scripts/lib/lock.mjs`: a create-only git ref, `refs/pendulum-launch/<n>/<stage>-<cue>`, taken before any sandbox call by every launcher.

- **The cue is the same whichever process sees it:** the head for a stage waiting on CI, the latest review request for a review, the Running stint for a work start.
- **GitHub refuses to create an existing ref (HTTP 422),** so one creator holds it. A 422 with no ref there afterwards is an error.
- **The holder decides again on what GitHub says now,** so a launcher with a stale read starts nothing.
- **The ref points at its own commit,** dated when taken, author Pendulum, message the ref.
- **A lock older than 15 minutes is stale** (`LOCK_STALE_MS`): the next launcher takes it over and the dispatcher's tick releases it.
- **Take-over and release are compare-and-swap** (GraphQL `updateRefs`), decided on a read of the ref afterwards.
- **It needs the App's contents write.** The refs show in no branch or tag list, and no ruleset protects them. The dispatcher releases a lock Pendulum did not make and logs `foreign lock`.
- **A stage's own requests lock too:** `<stage>-token-<claim>-<ask>` for a token hand-over, `<stage>-ended-<claim>` for its end.

## Records

Every record comment has one writer, so no write lands over another's. Readers merge the parts.

| Comment | Marker | Writer |
| --- | --- | --- |
| Claim | `<!-- pendulum:<n>:sandbox -->` | launchers and the sweep, under the record lock |
| Stage part | `<!-- pendulum:<n>:stage:<claim> -->` | the stage holding `claim` |
| Progress | `<!-- pendulum:<n>:progress:<stage>:<key> -->` | the stage's progress reporter |
| Vendor cost | `<!-- pendulum:<n>:vendor:<stage>:<key> -->` | the booker holding `refs/pendulum-launch/<n>/<stage>-book-<claim>` |

- **The sandbox record is read merged** (`logic.mjs` `sandboxRecord`): the claim comment and, while it says `running`, its stage part.
- **An unreadable record is not an absent one.** A reader that cannot read it decides nothing on that Objective this tick.
- **The claim comment's writers** hold the record lock `refs/pendulum-launch/<n>/record-sandbox`, write only when their precondition holds, and read the write back before releasing.
- **A repeat booking rewrites the same vendor comment;** past the book lock, `vendorBooked` guards it.

## Sandbox image (`mode: image`)

The adopter's image is a snapshot of a sandbox that ran the adopter's setup command. Contract: `plugin/scripts/lib/image.mjs`; build: `plugin/scripts/image.mjs`.

| Step | Does |
| --- | --- |
| Base | `baseImage(PENDULUM_NODE_VERSION)`, 2 vCPUs, full network, tagged `pendulum=image`, `pendulum-image=<repository id>`, `sha=<head>`. |
| Clone | The default branch's head into `/opt/pendulum/<repo>` from a git bundle; origin the plain GitHub URL, no credential. |
| Packages | git-lfs, gh, getcap, bubblewrap, socat, iproute2, ripgrep, procps: root. |
| Setup | `PENDULUM_SETUP` with `CI=true`; its exports kept at `/opt/pendulum/setup-env.json`. |
| Dependencies | The worker's install (`PENDULUM_INSTALL`), online, unprivileged. |
| Harness CLIs | Claude Code, Codex and Copilot, each at its `harness_version` pin, else the newest release at least `harness_min_age_days` old. |
| Privileged config | Fails the build when setup changed sudoers, `/etc/ld.so.preload`, system or user git config, `/etc/environment`, PAM, harness config, the clone's `.git/config` or hooks, setuid or setgid files, file capabilities, or privileged accounts. Files an installed dpkg package owns unmodified pass. |
| Snapshot | The sandbox stays stopped, tagged with the snapshot: the image's vendor-side record. |
| Record | A marker comment on the image issue (label `pendulum:image`, closed and locked): the newest 30 builds, failed ones included. If recording fails, the image is destroyed. |
| Prune | Images beyond the newest two are destroyed with their snapshots. |

Rules:

- **Two records, each checked against the other.** GitHub's counts only when Pendulum's login opened the issue, titled exactly `Pendulum: sandbox image`, and wrote the comment. A snapshot is used only when the vendor lists it ready with the recorded source sandbox and head.
- **`currentImage(adapter, repo, {token, repoId})`** returns `{snapshot, sha, checkout, envFile, builtAt}` for the newest confirmed build on the default branch, or null. With null, a stage creates from `baseImage` and runs setup cold.
- **Only merged code becomes the image,** built at the default branch's head.
- **The image holds no secret.** The build sandbox gets no credential, and the build fails on a credential helper, extra header or `insteadOf` in the clone's git config.
- **Setup is trusted like CI on the default branch, and it runs as root into every stage,** so setup's files are protected. `setup` adds every file the setup command names to `PENDULUM_PROTECTED_PATHS`, anchored at the root. The command is parsed with bash's grammar (`lib/shell.mjs`, vendored `unbash`), following `cd`, variables, nested shells and `package.json` scripts. A push that changes a file setup runs is refused (`lib/outbox.mjs`). It covers a directory above a guarded path (and a symlink made there), a glob's fixed directory, and a repository PATH entry. It covers the package manager's own files where it runs: `.npmrc`, `.yarnrc`, `.yarnrc.yml` with its `yarnPath` and `plugins`, `.pnpmfile.cjs`, `bunfig.toml` and `turbo.json`. It covers `pnpm-workspace.yaml`, except a change to its `packages` list alone. It covers `pyproject.toml`, `setup.py` and `setup.cfg` where `pip install` builds a directory (`pip install -e .`). It covers an install's lifecycle scripts, unless `--ignore-scripts` or, for npm and pnpm, `ignore-scripts=true` in the nearest `.npmrc`. The task card and each fix pass's ask list setup's files (25 entries at most), so a worker leaves them alone. A path Pendulum cannot resolve makes doctor FAIL: name each file literally, or move the command into a script. Files read by convention (a Makefile) are not followed; list them with `--protected-paths`.
- **One Vercel project per trust domain:** adopters sharing a project share its listing and credentials.
- **Refresh.** `PENDULUM_IMAGE_REFRESH: merge` (default) builds on a default-branch push that changes what the image is made from, until the day's builds reach `PENDULUM_IMAGE_DAILY_MINUTES` (default 5). A head changes what the image is made from when its diff since the current image's head touches a manifest, lockfile or requirements list. Toolchain pins count: the fix-scope toolchain list and every `toolchain_paths` entry. So do convention files (makefiles, `justfile`, `Taskfile.yml`, compose files, `flake.nix`, `shell.nix`, `default.nix`, `devbox.json`) and files the setup or install command runs. Any change builds when either command may run a file Pendulum cannot name. Else the current image's entry records that it covers the head: no build is owed. Then the head is owed to the next UTC day's first dispatcher tick (`image_owed`), with the `41 10 * * *` UTC cron as backstop. `nightly` builds once a day. An image stands for later heads while its inputs match (setup and install commands, harness versions, base image, Pendulum digest) and it is younger than `PENDULUM_IMAGE_MAX_AGE_DAYS` (default 7, 1 to 30). A by-hand build (`workflow_dispatch` with `image: true`) always builds.
- **One build at a time** (group `pendulum-image`). A run that joins the group with `cancel-in-progress` can cancel a build.
- **A stage still runs setup,** so it should be idempotent and fast on the image.

## Sweep

**Lost events** (each dispatcher tick, with `PENDULUM_SANDBOX` set). After a three-minute grace the dispatcher relaunches:

- a Running Objective with no work start since its lease's `since`;
- a `pendulum:review-trigger` PR with no review start since its label;
- a stage waiting on CI (`waiting: "checks"`) once the head's checks are done.

A Question a maintainer answered whose requeue was lost goes back to Queued.

**Unneeded sandboxes and images** (`mode: sweep`, `plugin/scripts/sweep.mjs`). The `sweep` job runs when an Objective closes, is Blocked or asks a Question, when its PR merges, on a quota refusal, by hand (`sweep: true`), and on its own wakes, with an hourly cron as backstop. It lists Objective sandboxes by their tags and destroys one when:

- its Objective is closed, or no issue has that number;
- the record names another sandbox, or none;
- it has been stopped longer than `PENDULUM_SANDBOX_IDLE_DAYS` (default 7), with the Objective neither Running nor In review.

It stops the record's own sandbox when it is running with no live lease and the Objective is neither Running nor In review: it collects the usage and books the cost. A stage that ended under ten minutes ago is left to the launcher.

The current image stays; a superseded one goes 15 minutes after the newer record. With no confirmed current image, no image goes.

Rules:

- **At most `PENDULUM_SWEEP_MAX_DESTROYS` (default 5) a run.**
- **A sandbox a stage holds is left alone, as is an unrecorded one under 15 minutes old,** because a launcher may be about to record it.
- **An Objective's end destroys its sandbox:** the launcher collects usage, books cost and destroys it. If the usage read fails, it only stops with `collected: false`, and the sweep finishes the job.
- **The sweep claims the record first,** as a launcher does, and backs off if a launch claimed first.
- **Uncollected usage comes out first:** `<home>/pendulum/out/usage-<claim>.tgz`, sealed (PRIVACY.md, What goes to GitHub) and uploaded as `pendulum-usage-<n>` (or `-review`), three a run.
- **GitHub gets codes only;** vendor messages go to the job log.
