# Plan of record

The owner's design rules, release bars, dependency, scale and security reasoning, and cost tiers: what neither the code nor a check carries. The owner changes it. The 0.10.x bar and the 1.0 freeze list are proposals until the owner settles them.

## Design rules

- **No planner, compiler or Work Items.** The worker session plans in a comment on the issue and implements with pinned sub-agents.
- **Pendulum merges on its own** (`auto_merge`, on by default). The gate is CI on the reviewed head and on the integrated commit, the comment-only reviewer pass and the merge queue's re-run. `auto_merge: false` gives ready-for-review PRs instead.
- **The only stops are Blocked and Question, and neither stops the queue.**
- **GitHub is the only database, and the Action the only controller on every backend.** The install is the Action plus the App's two secrets. No server, database or vendor platform is required.
- **Every stage runs behind three interfaces:** Trigger (which process takes an Objective), Sandbox (where commands and the harness run) and Gate (how validation decides), in `plugin/scripts/lib/backend.mjs`. Every third-party service sits behind an adapter contract (`docs/ADAPTERS.md`). A new backend or vendor is one module.
- **Claude Code, Codex and Copilot are peers:** same task card, same skills, each with its own credential.
- **No knowledge loop.** Pendulum learns through skills people edit and a bench that scores each edit. A correction that repeats across adopters becomes a line in a Pendulum skill; one that repeats for one adopter goes in a skill in their repository.
- **Skills are capped and measured.** Each skill fits one page (60 lines, 700 words; `bench/skills.mjs`). Each is versioned by hash in `bench/skills.json`, re-recorded with every skill change, and CI runs `node bench/skills.mjs --check`. Every scorecard row carries the scoring checkout's digest. A skill's text changes only with its instrument run: the reviewer replay set (`bench/review-replay.mjs`) for pendulum-review-pr, the medium drill set (`bench/drill.mjs --set medium`) for the worker skills.
- **No adopter has a code path.** Runner and toolchain are the `runs-on` and `setup` lines in the adopter's file. A need those cannot express is a Pendulum bug.
- **Pendulum never builds itself.** Objectives and drills run on scratch adopter repositories; the `pendulum-run` skill refuses this one.
- **The App and the Project board are required.** The App is the only identity that both triggers the adopter's CI on Pendulum's PRs and gets a merge-queue run (Security). The board is the dashboard.
- **Adopters take releases by exact tag**, on their own cadence (INSTALL.md, Upgrade).

## Dependencies

Pendulum uses an existing SDK or library before writing its own (AGENTS.md). The plugin runs with nothing installed, from a plugin install and from the Action's checkout, so a runtime library ships inside it.

- **Vendored, byte for byte.** `plugin/vendor/<name>/` holds the files the library published, as `tools/deps/package-lock.json` pins them, never rebuilt. `node tools/deps/sync.mjs` copies them after `npm ci --ignore-scripts --prefix tools/deps`. CI checks the copy matches and that each library's folder (and a scope's, `plugin/vendor/@scope/`) is a real directory, never a link. Dependabot bumps the pin; its PR stays red until `sync.mjs` runs and the copy is committed. The vendored libraries:
  - `yaml`: workflows, `pnpm-workspace.yaml`, agent frontmatter.
  - `smol-toml`: Cargo and uv workspace members.
  - `unbash`: reads the `setup`, `install` and validation commands by bash's grammar.
  - `tldts`: the Public Suffix List, for a `pendulum:host:` label's wildcard. Its API answers whether a name is a suffix; its published rule data (`dist/cjs/src/data/trie.js`) answers whether a rule lies below one.
  - `canonicalize`: RFC 8785 canonical JSON, the form of the usage record a sealed session's associated data hashes.
  - `@actions/expressions`: GitHub's expression parser, for a red job's `continue-on-error`.
- **Installed on first use.** The Vercel sandbox adapter's `@vercel/sandbox` is pinned in `plugin/scripts/lib/adapters/vercel/package-lock.json`, outside the plugin root, which holds no `package.json` because Claude Code's plugin installer refuses one with npm `overrides`. The adapter's first open (`lib/adapters/vercel-sdk.mjs`) runs `npm ci --ignore-scripts --omit=dev` into `~/.cache/pendulum/adapters/vercel/<lockfile SHA-256>/`; a changed lockfile installs again. A failed install is the adapter's `unavailable` error naming `node plugin/scripts/lib/adapters/vercel-sdk.mjs`, which runs it by hand. The folder's `package.json` overrides `@vercel/cli-config`'s `zod` for GHSA-mrhx-c7xc-m3w5; remove it once `@vercel/sandbox` pins `@vercel/oidc` 4.0.9 or later.
- **CI only.** The Quality workflow validates every skill with the Agent Skills reference validator, `skills-ref`, installed with hashes from `tools/deps/requirements-skills.txt` through `tools/deps/skills-validate.py`. That script also accepts Claude Code's `user-invocable: false` on the internal stage skills. ESLint lints plugin/, bench/ and tools/ for correctness only (`tools/deps/eslint.config.mjs`), from the `tools/deps` devDependencies, which `sync.mjs` never vendors.

**Harness versions.** Every stage installs its harness CLI on a machine that holds credentials, so each install is an exact version: the `harness_version` pin, else the newest stable `x.y.z` published at least `harness_min_age_days` (3) before the install, by the npm registry's `time` map (`lib/choice.mjs` `resolveHarnessVersion`). A registry Pendulum cannot read Blocks the stage and leaves the image unbuilt, naming the fix (pin a version). The age and the pin are workflow-file-only settings (`WORKFLOW_ONLY_SETTINGS`): no label, variable, Objective or PR can lower or bypass them. The registry read is one `fetch` of plain `x.y.z` versions, so no semver library is added.

Pendulum's own code where no library fits:

- **`lib/untar.mjs`:** runs inside the agent's confinement, where no package is readable and GNU tar fails (Security).
- **`lib/app-token.mjs`:** `node:crypto` signs the App's token.
- **`lib/seal.mjs`:** seals a public repository's event stream and sessions in the usage artifact (PRIVACY.md, What goes to GitHub). HKDF-SHA256 derives the key from the App's private key, and AES-256-GCM seals a gzipped tar. The file is an 8-byte tag, the 12-byte nonce, the ciphertext and the GCM tag. The associated data binds it to its Objective, stage and session. An `age` or JWE (`jose`) library would be a new runtime library for one AEAD stream.
- **`lib/github.mjs`:** GitHub calls go through `gh api`.
- **`lib/handover.mjs`:** only appends closers (a fence, `</details>`) after a line scan by CommonMark's fence rule. A markdown parser (`micromark`) would be a new runtime library for that.
- **Diff reading in `lib/logic.mjs`:** `parse-diff` misreads the quoted names `git diff` prints, and the review needs the new-side line map GitHub's review API takes.
- **Glob matching in `lib/logic.mjs` and `doctor.mjs`:** the patterns come from files a worker can edit, so the matcher runs in linear time. A brace or character-class pattern matches nothing.
- **Harness runners, decision calls and usage parsing:** Pendulum drives each vendor's CLI in its headless mode and owns the launch (sandbox, agent uid, process group, event file). The Claude Agent, Codex and Copilot SDKs start the same CLIs and price nothing Pendulum does not.
- **Stage slots in `lib/machine.mjs`:** a counting budget shared by processes and freed when a holder dies, which a file lock library does not give: `proper-lockfile` judges a stale lock by its age, so a dead holder's slot stays taken, and Node has no `flock`. Each slot is a numbered file of its holder's process record, taken by hard-linking its next generation's file.
- **`lib/adapters/decider-ai-gateway.mjs`:** the AI SDK's decision model is experimental.
- **`lib/app-manifest.mjs`:** GitHub's App Manifest flow is a form post, one redirect to a 127.0.0.1 listener and one REST call; `gh` saves the secrets, and the key never goes to a file. Probot carries the flow only inside its server framework and writes the key to `.env`. The browser opens with the platform's opener, because the `open` package would be a new runtime library for one spawn.
- **`lib/adapters/github-status.mjs`:** githubstatus.com has no SDK; the read is one `fetch` of `summary.json`.
- **Relay price bounds:** no SDK reads `/v1/models` pricing.

## Job one and how it is measured

Job one: file an Objective, walk away, and come back to correct, merged work at a reasonable cost. The bench takes four measures per Objective from the issue, the PR, the job log and the harness's usage output.

| Measure | Taken from |
| --- | --- |
| Walk-away | Three buckets. Walk-away: merged with no human push, comment or edit on the branch or issue after activation. External: every stop was a Block outside Pendulum and the work (Pendulum's `max_usd` cap, the AI Gateway's budget or credits, a provider's quota, plan limit or billing, Git LFS storage, GitHub's API rate limit, the sandbox vendor's plan, or an outage Pendulum handled by its rules), and the only human input answered those Blocks. Miss: anything else. Each Block records its cause as a code (bench/README.md, Block causes), so the bucket is decided on structure. |
| Solution quality | The bench's blind pairwise judge where there is a comparison; the owner's read of merged diffs; escapes found after merge count against it. |
| Operator minutes | Minutes on Blocked cards and re-filing, from a stopwatch; zero on a clean merge. |
| Dollars per merged Objective | Claude: `total_cost_usd` and per-model usage, sub-agents included. Codex: the thread's token counts (a resumed pass counts its own share), priced from a table, each sub-agent thread read from its rollout and priced at its model. Copilot: GitHub AI Credits from its usage file at $0.01 each (`copilot_credit_usd`), premium requests beside them. Runner minutes beside it. Wall time is reported, never alone. |

The scorecard is one row per Objective (`bench/score.mjs`, `/pendulum:pendulum-score`).

## 0.10.x releases

0.10.x is the release candidate for 1.0, run on real work. Its surface is expected to hold; there is no stability promise until 1.0. A release that renames an input, a label or a job says so in its notes. Releases are batched fixes that ship on CI and review. A candidate tag on the scratch drill meets this bar:

- **Five in a row per harness.** Claude Code, Codex and Copilot each merge five consecutive Objectives of the scratch medium set (`bench/drill.mjs --set medium`) as walk-aways.
- **Every route covered.** Together those runs cover the Actions, local and cloud-sandbox routes.

Counting rules, shared with the 1.0 bar:

- Any Pendulum change means a new candidate tag, and every count starts again.
- Any human input (an answer, un-block, hand-started run or re-run by anyone, an owner's agent session included) breaks the streak. So do a Blocked card, a stall, an unmerged end and an input source the scorer could not read.
- A P1 defect found later in a counted merge breaks the streak. The owner reads the counted diffs.
- An External Objective is skipped: it neither counts nor resets.
- `node bench/score.mjs --streak --repo OWNER/NAME --since <tag>` counts it (bench/README.md, The streak).

## The 1.0 bar

1.0.0 is tagged when five consecutive real Objectives merge with zero operator input, in one pooled streak:

- **Real adopters only:** the six repositories `.github/workflows/scorecard.yml` scores (`clockgrove/clockgrove`, `clockgrove/assetgrove`, `clockgrove/raccoon-world`, `clockgrove/threejs`, `clockgrove/console`, `clockgrove/godot`), never the scratch repositories. (Owner decision 2026-12-09: six, as the public scorecard measures; PLAN.md said three.)
- **One pooled streak:** their Objectives ordered by when each ended, on any harness. A miss on any of them resets it.
- **Counted from v0.10.0** (`--since v0.10.0`), across later 0.10.x releases; only a miss resets it.
- **The counting rules above apply.**

`node bench/score.mjs --streak --since v0.10.0 --repo <a> --repo <b> --repo <c>` prints each adopter's streak per harness, then the pooled streak and its sequence: each finished Objective a walk-away (`yes`), skipped as External, or the miss that reset it. An Objective in flight does not count yet. A parked Objective (label removed while it waits) is scored once it ends; a Blocked one is a miss. `--out` writes the rows and both streaks.

**What freezes at 1.0 (proposed):** the Action's input names; the labels (`pendulum:objective`, `pendulum:running`, `pendulum:in-review`, `pendulum:question`, `pendulum:blocked`, `pendulum:review`, `pendulum:restart`, `pendulum:draft`, `pendulum:handover`, `pendulum:local`, `pendulum:image`, `P0` to `P2`); the markers Pendulum writes; the App's permission set (INSTALL.md, Install footprint); and the workflow template's jobs (`dispatch`, `queue-watch`, `wake`, `work`, `review`; on the sandbox route `launch`, `launch-gate`, `launch-event`, `launch-tick`, `image`, `sweep`, `sweep-wake`, `image-wake`). A 1.x release renames or removes none of them and asks for no new App permission; it may add an optional input. A 0.10.x release may still change one as the exception, called out in its release notes.

What the current release claims beyond the candidate bar:

- The cloud-sandbox route runs a stage in one sandbox session, with Claude Code, Copilot and Codex (through the Vercel AI Gateway) proven (ADAPTERS.md, Cloud sandbox).
- Local mode on macOS is sandbox verified, not run end to end.
- Dozens of Objectives in flight at once is the design target (Scale), not a claim.


## Scale

The design target is dozens of Objectives queued and in flight with nobody watching. It is not yet drilled at that size.

- **The dispatcher is the only scheduler.** Ready Objectives carry `pendulum:objective`, have Draft off, and have no open dependency and no Running, In review, Blocked, Question or Done state. Order: `P0`, `P1`, `P2`, then issue number. Start up to `max_concurrent`; stop for the day at `daily_usd`.
- **Pendulum owns its ticks; GitHub's cron is a backstop,** because GitHub fires schedules late or not at all under load. Every wait has an owner that ticks the dispatcher with `workflow_dispatch`: an event (a label, an issue closing, a merge, CI finishing, a queue drop, an App's review), the job that freed a slot or failed a launch, or, for a wait only time ends, the `wake` job.
  - Each dispatcher run logs its deadlines (`{issue, kind, at}`) and arms one wake for the earliest of eight kinds (`DISPATCH_WAKE_KINDS`: `lease`, `quota`, `start-retry`, `daily-cap`, `retry`, `third-party`, `sibling-wait`, `job-grace`). A wake arms only when no queued or sleeping wake covers its deadline within a minute (read from `wake (<kind> <iso>)` job names), joins no concurrency group and is never cancelled. One sleeps at most 350 minutes; a later deadline is reached in hops.
  - **Visibility decides the kinds** (`wakeKinds`, unknown counts as private). A public repository arms all eight, since its Actions minutes are free. A private one bills each sleeper's minutes, so it arms only `quota`, `start-retry`, `retry` and `job-grace`; the rest wait for events and the cron, and doctor says so.
  - **The sweep arms its own `sweep` wakes,** minutes each, on every repository, for what it left (a just-ended stage, a new sandbox, an older image still in use, a run capped by `sweep_max_destroys`).
  - **An owed image build runs on the UTC day's first dispatcher tick** that finds a head an earlier day left unbuilt and today's turn open (`image_owed`). Any recorded attempt of the head, or the current image covering it, ends the owing (ADAPTERS.md, Sandbox image).
- **Workers do not know about each other.** Coordination is the dispatcher's ordering on known files, the rebase and the merge queue. Two Objectives that keep conflicting past the rebase bound produce a Blocked card naming the files: re-file them or order them with blocked-by.
- **Cost is the only cap.** No cap on merges or Objectives per day. `max_usd` caps each job. `daily_usd` gates starting stages; running stages go on, and each writes its spend so far into its progress comment, which the day counts. `max_objective_usd`, when set, is checked by every work and review stage against all the Objective's known dollars (`lib/objective-cap.mjs`). `timeout_minutes` is the time cap; hosted runners cap a job at 6 hours.
- **`max_concurrent`** is a runner-capacity and conflict-pressure control. The dispatcher's matrix holds at most `max_concurrent` less the Objectives running, and a concurrency group per issue dedupes a repeat trigger.
- **Every figure says how it is billed,** on a positive sign only. `lib/usage.mjs` `BILLING` is `api`, `subscription`, `credits` and `unknown`.
  - The credential sets the start (`lib/harness.mjs` `childBilling`): a `CLAUDE_CODE_USE_*` switch is `api` for Bedrock or Vertex, else `unknown`; `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` is `api`; a non-Anthropic `ANTHROPIC_BASE_URL` with neither is `unknown`; `CLAUDE_CODE_OAUTH_TOKEN` is `subscription`; a Codex key by its auth mode (`chatgpt`, `chatgptAuthTokens`: `subscription`; `apikey`, `personalAccessToken`, `bedrock*`: `api`; other: `unknown`); the AI Gateway key is `api`; Copilot is `credits`; a stored CLI login is `unknown`.
  - Each pass is then decided as it ends (`passBilling`): a Claude `apiKeySource` of `ANTHROPIC_API_KEY`, `apiKeyHelper` or `/login managed key` is `api`, any other but `none` is `unknown`; Bedrock or Vertex is `api`; on an `unknown` credential, a Claude pass with subscription rate-limit windows, or a Codex pass whose rollout has ChatGPT plan limits, is `subscription`. A Claude pass with `isUsingOverage` is `unknown`.
  - Records carry `billing` and `usdByBilling` in `result.json`, the spend line, the rebase line, the vendor comment and the scorecard, and `usdByPass` (work, review, answer, fix, conflict) in `result.json` and the spend line. Text says "API-equivalent at list prices, on the subscription", "Copilot AI credits, billed to the seat" or "billing not recorded"; billed spend is bare. The caps count every figure.
- **Dollars are real or unknown, never estimated.** A recorded figure is one a harness or vendor reported (`total_cost_usd`, Copilot's AI credits, the gateway's cost, the sandbox vendor's usage) or API-reported tokens at the vendor's per-token rate (the Codex price table). Anything else is unknown: a pass killed before reporting, a crash-zeroed or resumed Claude total before Claude Code 2.1.277, a Codex model with no price row or an ended promotional rate, unreadable Codex long-context request sizes, an unpriced gateway call, unreported sandbox usage. Each carries `usd` as reported (null for none), `usdUnknown` (the count) and `usdUnknownWhy` (`UNKNOWN_WHY`), shown as "plus N runs of unknown cost". The caps compare known dollars only; the provider's budget bounds the rest.
- **A stage's time is split from its own stream** (`lib/stage-time.mjs`): for each work, part or rebase stage, `events.jsonl` and the exit record give `time` (model, tool, sub-agent wait, idle after the exit record and other time, plus the three slowest commands), carried to the finish card and `pendulum report`'s `stageTimes`. Codex's stream has no event times, so its parts are null.
- **The board is the dashboard:** Queued, Running, In review (with a question marker), Blocked, Done, moved by the jobs.
- **Runner choice is a line in the file.** Hosted by default; self-hosted for an adopter's own toolchain or hardware, with `setup` and `node_version` the only places a toolchain is named.

## Security

- **Tokens.** The workflow's `permissions:` give the job token `contents: read`, `issues: write` and `actions: read`. Jobs that tick the dispatcher get `actions: write` (work and review also use it for triage's rerun of failed jobs). `id-token: write` is uncommented only for Claude federation. Every code write goes through the App's installation token, minted for that one repository. No org scope, no PAT, no stored subscription token.
- **The harness holds no GitHub write access.** On Actions it runs, with install and validation, as a separate uid, `pendulum-agent`: no groups, sudo, cron, at or lingering session, home always `/home/pendulum-agent` (700), wiped before each job; doctor fails on any other home. It holds its clone and a read-only installation token.
  - Each command runs in a transient systemd unit (or its own namespaces and cgroup v2 group) with the system read-only, other homes hidden, a private `/tmp` and no new privileges, so it cannot read the runner's home or Pendulum's temp directory or environment. Commands start with a fixed `PATH` and no system or global git config, and are killed after each run, before Pendulum reads what they left.
  - The write token lives only in Pendulum's memory. `setup`, which may need sudo, runs as the runner on a clean default-branch tree.
  - A fixed `PENDULUM_APP_TOKEN` is Pendulum's write token; the agent then gets no token and can clone only a public repository.
  - Copilot runs with its built-in GitHub MCP server off and no folder trust.
  - Doctor fails closed: the default workflow token must be read-only (or every workflow must set read-only `permissions:`), no `pull_request` or `merge_group` workflow may ask for write, and the Copilot token must be refused on an issue, a PR and a file write. It checks `sudo -n` and the agent launcher.
- **Session archives.** Sessions and LFS objects are unpacked as the agent by `lib/untar.mjs`, because GNU tar on Ubuntu 26.04 needs `openat2`, which the agent's unit (`RestrictSUIDSGID`) refuses. It takes directories and regular files only, refuses absolute and `..` names and truncated archives, walks real directories, and keeps permission bits only. Doctor checks the round trip (`session restore`).
- **Protected paths**, `.github/` among them (the App has no workflows permission), are never pushed; changes there are handed over (The worker contract, Hand-over of protected paths).
- **`auto_merge` on** means code lands without a human read; the workflow's header comment says so.
- **Cost caps** sit in the file (`daily_usd`, `max_usd`, `max_objective_usd`, `timeout_minutes`) or in a `PENDULUM_<NAME>` repository variable over it, which anyone who can push can set (INSTALL.md, Settings in layers). A variable never sets trust, whom Pendulum answers, the merge gate, what a stage may reach or receive, or setup. Claude's `--max-budget-usd` and Copilot's `--max-ai-credits` enforce the per-job cap inside the run; Codex is checked after each run.
- **Prompt injection.** The surface is the Objective text and the comments Pendulum reads. The text is acted on only under the Trust rule. Only a maintainer can apply the label. Comments count as decisions only from people with write access or named maintainers. Secrets are masked in logs, the task card forbids printing them, and the model credential is step-scoped, so setup, install and validation never see it.

**Notifications.** GitHub Mobile notifies on subscriptions. `notify` names the handle: the Blocked comment @mentions it and a Question draft PR requests it as reviewer. Merges and plan comments stay quiet unless the owner watches the repository.

**Why the App.** Workflows do not run on events the job token causes, and the merge queue attributes its run to whoever enqueued. An App is the only supported identity that both triggers CI on the PR and gets a merge-queue run. Commits carry the App's name.


## Cost tiers and parallelism

The worker session runs on the strong model and does the planning, integration and PR. Each checklist item goes to an implementer sub-agent on a cheaper model, pinned in the agent definition the job writes into the checkout (`.claude/agents/implementer.md` with `model: claude-sonnet-5-5`; `.codex/agents/implementer.toml` for Codex; Copilot's carries a model only when `subagent_model` is set), so the worker cannot drift up. Where the harness reports sub-agent usage (Claude does; Codex's sub-agent rollouts are read; Copilot reports none), the caps and scorecard see it.

**Choosing per Objective.** The workflow's harness and three models are the defaults. An Objective chooses its own with labels (`pendulum:harness:<name>`, `pendulum:model:<id>`, `pendulum:subagent-model:<id>`, `pendulum:reviewer-model:<id>`; `lib/choice.mjs`), never its body, because GitHub records who applied a label. A label counts only when that person can push or is a named maintainer.

- The labels are part of the text the plan's record covers (`objective-trust.mjs` `objectiveSha`), so one changed after the plan Blocks like an edit.
- Every route resolves them before any spend (`choiceGate`, `objectiveInputs`). A model the harness cannot run within Pendulum's caps is refused (`choice.mjs` `modelProblem`). A stage prepared for another harness than its labels now name Blocks (`PENDULUM_STAGE_HARNESS`). The Action reads the harness label before installing a harness.
- **`pendulum:host:<host>`** (`choice.mjs` `hostsOf`) opens one more network host to that Objective's sandboxes, under the same trust and record rules. An IP address, a port or `localhost` is refused, and so is `*.` over a top-level name or a public suffix (the vendored `tldts` rules). In local mode the label opens a host from the operator's machine; the person applying it is the check. A stage whose labels now name other hosts Blocks (`PENDULUM_STAGE_HOSTS`).
- Choosing a model per stage or per sub-agent, or automatically, is out of scope.

**Parallelism has two levels.** The brief owns the inner one: implementers for items on disjoint files run at once, then one integration and one validation. The outer level is the dispatcher's `max_concurrent`.
