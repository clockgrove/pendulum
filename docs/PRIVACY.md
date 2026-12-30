# Data and privacy

Pendulum has no server and no account. It runs on your Actions runners, your machine (local mode) or your Vercel project (the cloud sandbox), and talks only to services you configure. Nothing goes to Clockgrove.

## What goes to the model provider

The coding agent (Claude Code, Codex or Copilot CLI) sends its conversation to its provider on your credential: Anthropic, OpenAI (or ChatGPT on a local ChatGPT login), GitHub, or the Vercel AI Gateway for Codex on a gateway key. It holds:

- the task card, the issue, and maintainers' decisions from issue and PR comments;
- any file the agent reads and any command output (setup and tests included): all of it can reach the model;
- review comments to answer, and the failing lines of red checks' logs;
- for the reviewer, the PR body and diff.

**Decision calls** (`decision_route` in [`action.yml`](../action.yml)) carry only what each question needs, such as a failing job's log window, less any secret Pendulum holds. They go to the Vercel AI Gateway or OpenRouter with a key, else to the stage's own harness, and nowhere with `decision_route: off`. The `vercel_ai_gateway_key` input lists each call's contents.

## The Vercel AI Gateway and OpenRouter (optional)

Each use needs its own key:

- **Decision calls:** `vercel_ai_gateway_key`, else `openrouter_api_key` (locally, `~/.config/pendulum/vercel-ai-gateway-key` or `openrouter-api-key`), held only by Pendulum's process.
- **Codex's provider:** `codex_vercel_ai_gateway_key`; Codex's whole conversation goes through it.
- **Your code's calls:** `VERCEL_AI_GATEWAY_API_KEY` or `OPENROUTER_API_KEY` in `worker_secrets`, relayed by Pendulum to that provider alone.

Every OpenRouter request carries `provider.data_collection: "deny"`: no provider that stores or trains on prompts serves it.

See [ADAPTERS.md](ADAPTERS.md) and [LOCAL.md](LOCAL.md#worker-secrets).

## The cloud sandbox (optional)

Only with `--sandbox vercel` does anything go to Vercel. Each Objective's sandbox holds the checkout, the stage's model credential and short-lived GitHub tokens; your Vercel token never enters it. Vercel keeps snapshots between stages, and the image holds a clone of your default branch. Closing the issue destroys the sandbox. See [ADAPTERS.md](ADAPTERS.md#cloud-sandbox).

## What goes to GitHub

Your repository holds each Objective's state: branch, PR, review threads, comments, labels and board. Progress comments carry a spend line and ledger of numbers and labels only ([REPORT.md](REPORT.md#the-per-pass-ledger)).

On Actions and the cloud sandbox each job uploads `pendulum-usage-<issue>`, kept up to 90 days, with known secrets masked. It holds `result.json` (models, tokens, dollars, how the stage ended) and the harness's event stream and sessions, which show what the agent read and ran. These are sealed in `transcript.sealed`, encrypted with AES-256-GCM under a key derived (HKDF-SHA256) from your App's private key and the repository's name; only your workflow's jobs hold it. A seal opens only for its Objective, stage and unaltered usage record. A resume takes a session only from this repository's Pendulum run, never a fork's: with the key, only sealed; without, only from the default or the Objective's branch. A rotated App key or renamed repository leaves old sessions closed. A stage killed with no stop signal uploads no usage record, and its unmasked stream only sealed. On a public repository anyone signed in to GitHub can download artifacts. So:

- **Public, `publish_transcripts: false` (default):** sealed only. Without a usable App key (doctor's `seal key` row FAILs), nothing is uploaded but the record.
- **Public, `publish_transcripts: true`:** readable too, and doctor warns. Set it only in the workflow file.
- **Private:** readable too, to those who can read the repository. Delete them before making it public (`gh api -X DELETE repos/OWNER/NAME/actions/artifacts/ID`). Unreadable visibility counts as public.

Job logs hold Pendulum's lines and command output, secrets masked.

## What stays local

- **Local mode:** clones and usage files stay in `.pendulum/<issue>/` (git-ignored), nothing uploaded. `~/.config/pendulum/` holds tokens, keys, GitHub reads (`reads/`) and closed Objectives' sessions for 14 days (`transcripts/`); machine state in `~/.cache/pendulum/`.
- **Actions:** a GitHub-hosted runner is discarded after each job. Your own runner keeps what the job left: the checkout, the harness CLI and the `pendulum-agent` home, which the next Pendulum job empties.

## No telemetry

Pendulum calls no analytics or crash-reporting service. Beyond GitHub, your provider and the optional gateways and sandbox, it contacts only:

- githubstatus.com, when `serve` sees repeated GitHub server errors;
- its own repository, for release tags;
- your provider's host, with a bare request that tells an outage from a failed run;
- your `anthropic_oidc_exchange_url`, if set.

## The coding agent CLIs' own reporting

Pendulum turns off each CLI's reporting with its vendor's documented switch on every route:

- **Claude Code:** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1` ([Data usage](https://code.claude.com/docs/en/data-usage#telemetry-services)).
- **Codex:** `analytics.enabled=false` ([Advanced Configuration](https://learn.chatgpt.com/docs/config-file/config-advanced), Metrics).
- **Copilot CLI:** `--disable-client-telemetry` ([command reference](https://docs.github.com/en/copilot/reference/cli-command-reference)), with auto-update off.

What a vendor records of model calls falls under its terms. The agent's commands run with `DO_NOT_TRACK=1` and `GH_TELEMETRY=false` ([GitHub CLI telemetry](https://docs.github.com/en/github-cli/github-cli/github-cli-telemetry)). In local mode every process Pendulum starts gets both, plus `NEXT_TELEMETRY_DISABLED=1` and `TURBO_TELEMETRY_DISABLED=1`.
