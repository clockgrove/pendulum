# Local mode

Local mode runs Pendulum's worker and reviewer on your machine instead of a GitHub runner.
The task card, skills, exits and GitHub state are the same; only the sandbox differs.
Use it when your tests need your machine (a database, a toolchain), to bill your own harness login, or to try Pendulum without the App.
[USAGE.md, Glossary](USAGE.md#glossary) defines the terms.

## Platforms

| Platform | Supported | Needs |
| --- | --- | --- |
| Linux, WSL2 | yes | `bubblewrap`, `socat`, `ripgrep`; for Copilot also `slirp4netns`, `iptables`; unprivileged user namespaces that AppArmor allows (Set it up, step 1) |
| macOS | sandbox verified, not run end to end; Claude Code and Codex only | `ripgrep` (Seatbelt is built in); no `PENDULUM_LOCAL_DB` |
| Windows | inside WSL2 only | native Windows has no sandbox for the harness; local mode refuses and says so |

`node bench/sandbox-check.mjs` probes each harness's sandbox, exiting non-zero on any failed check.

## Set it up

1. Install `git`, `gh`, Node 24 or newer, your harness CLI (logged in), and `srt` (0.0.83 or newer): `npm i -g @anthropic-ai/sandbox-runtime@~0.0.83`.
   Add the platform packages above (`sudo apt-get install -y bubblewrap socat ripgrep`).

   On Ubuntu 24.04 and later, AppArmor stops srt's and Claude Code's sandboxes from starting; local mode names what it finds first.
   WSL2 has no AppArmor.
   - Allow unprivileged user namespaces: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, kept in `/etc/sysctl.d`.
   - Where the `bwrap-userns-restrict` profile is loaded (Ubuntu 26.04), unload it: `sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict`, kept off with `sudo ln -s /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/`.
2. Create a fine-grained token on GitHub (Settings, Developer settings, Fine-grained tokens):
   - **Repository access:** this one repository only.
   - **Permissions:** Contents, Issues and Pull requests read and write; Actions read; Variables read; on a private repository, Commit statuses read.
     Give Actions read and write for red-check triage, which reruns failed CI jobs (read only: every red goes to the fix pass), or dispatched workflows (INSTALL.md, Cross-OS CI).
     There GitHub shows fine-grained tokens no other app's check runs: a required one Blocks.
     Without Variables read, `serve` and doctor warn once and the workflow's values stand (INSTALL.md, Settings in layers).
   - **Optional, for the Project board:** on an organization's repository, make the organization the resource owner and add Organization permissions, Projects: Read and write.
     Without it, labels carry the state.

   Save it with `pendulum token set` in the clone.
   It asks without echo (or reads stdin) and writes owner-only to `~/.config/pendulum/tokens/OWNER/NAME`.
   Or export `PENDULUM_LOCAL_TOKEN`.

   Local mode refuses a classic token, a `gh` login, and a token that can write to another repository or lists another private one.
   It probes each other public repository the token lists that you can push to or this repository's owner owns.
   It refuses one whose listing or probe gives no clear answer, or lists more such repositories than `PENDULUM_LOCAL_TOKEN_PROBE_MAX` (100).

   A token GitHub refuses (expired, revoked) stops new work, and `serve` says where it comes from.
   The next tick takes a new token from the file; a new `PENDULUM_LOCAL_TOKEN` needs a restart.

   `serve`, doctor and setup copy the repository variable `PENDULUM_APP_ID` to `~/.config/pendulum/repos/OWNER/NAME.json` for `pendulum report`.

3. **Copilot only:** create a fine-grained token with Copilot Requests (Read) from a user with a Copilot seat.
   Save it to `~/.config/pendulum/copilot-token`, export `COPILOT_GITHUB_TOKEN`, or declare it as an account ([Accounts](#accounts)).
   Copilot's sandbox uses a home Pendulum owns, not your `copilot login`.
4. **Optional, Pendulum's Vercel AI Gateway or OpenRouter key:** save it to `~/.config/pendulum/vercel-ai-gateway-key` or `openrouter-api-key` (chmod 600; the gateway's wins).
   It answers Pendulum's decision calls, such as red-check triage and the lapse check (ADAPTERS.md, Decision model).
   - Without it, the stage's own harness answers them on the stage's account, and the lapse check is not asked.
   - Only Pendulum's own process reads it, never from the environment.
     It must be a regular file, one link, no group or world bits.
   - Its `~/.config/pendulum` must be no symlink and inside no harness home (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME` or another login folder); otherwise `serve` refuses to start.
   - `PENDULUM_TRIAGE_MODEL`, `PENDULUM_DRIFT_MODEL` and `PENDULUM_DECISION_ROUTE` work as on the Action (INSTALL.md).
     Pendulum's merges need git 2.40 or later.
5. Run `pendulum serve` from a clone of the repository, or `/pendulum:pendulum-serve` in a session.
   `pendulum` is on PATH in Claude Code and after `npm i -g @clockgrove/pendulum`; elsewhere run `node <pendulum>/plugin/bin/pendulum serve`.
   Its first start creates the `pendulum:local` label.

## Run it

```sh
pendulum serve [--once] [--all] [--interval 30]   # the loop: every 30 s (/pendulum:pendulum-serve)
pendulum run <issue> [--wait]                     # one Objective; --wait follows it to merged (/pendulum:pendulum-run)
pendulum start <issue> [--check] [--sha SHA] [--json]   # (/pendulum:pendulum-file)
pendulum resume <issue> [--json]                  # let a stopped one go on (/pendulum:pendulum-resume)
pendulum stop <issue> [--json]                    # hold (/pendulum:pendulum-stop)
pendulum restart <issue> [--check] [--json]       # start over (/pendulum:pendulum-restart)
pendulum review <pr> [--wait]                     # a review re-run
pendulum issue <issue> [--out FILE]               # the issue for a session (/pendulum:pendulum-run --here, /pendulum:pendulum-review-here)
pendulum deliver <issue> [--out DIR]              # Pendulum's half of /pendulum:pendulum-run --here: push, PR, plan, replies, exit
pendulum post-review <pr> <findings.json>         # post a /pendulum:pendulum-review-here pass
pendulum handover <issue> [--push [--timeout S] [--json]] [--app ID]   # apply a hand-over (/pendulum:pendulum-handover)
pendulum wait [<issue>...] [--since CURSOR] [--on KINDS] [--follow] [--interval 30] [--timeout S]   # one JSON line per queue event
pendulum accept-merge <issue> [--accept SHA]      # always refuses: no merge is kept
pendulum hold list | pendulum hold release <account>   # this machine's usage-limit holds
pendulum status [<issue>] [--json] [--max-calls N]   # open issues and stalls; <issue>: its local stage, no GitHub call
pendulum report [--since DATE] [--issue N] [--context] [--json]    # cost and token use (/pendulum:pendulum-report, REPORT.md)
pendulum file-plan <plan.json> [--check] [--release] [--json]   # file many Objectives as linked Drafts (Filing a plan)
pendulum file-issue --title T --body FILE --type TYPE --priority P [--labels A,B] [--waiting REASON] [--parent N|none] [--untracked]   # one draft Objective (/pendulum:pendulum-file)
pendulum doctor [--json] [--probe] [--verbose]    # local readiness, as doctor.mjs --local
pendulum token set                                # save the token
```

- `pendulum issue` writes the issue only when its author, last editor and latest title renamer can push.
- `handover` trusts `--app`, `PENDULUM_LOCAL_APP_ID`, then repository or shared organization `PENDULUM_APP_ID`. [Read the diff](USAGE.md#changes-to-protected-paths) before `--push`. See `--help` for exits and `--json`.
- `pendulum hold --repo OWNER/NAME` lists or releases the holds of GitHub Actions and the cloud sandbox instead (INSTALL.md, Several accounts).
- Every command but `hold` and `zone` takes `--repo OWNER/NAME` and `--checkout CLONE` (alias `--dir`); `hold` takes `--repo` alone.
- `--help` or `-h` prints the usage; a usage error exits 64 before anything starts.
- `run` and `review` exit 0 delivered (with `--wait`, merged), 75 paused (resumable), 1 otherwise; `start`, `resume`, `stop` and `restart` exit 0 done, 1 refused, 2 unconfirmed; a signal exits 128 plus its number.

### Routing

An Objective labelled `pendulum:local` runs in the local loop, not the Action.
The Action's review job still starts when the local loop labels the PR `pendulum:review-trigger`; it ends at once, writing nothing.
Where no Action runs, `serve` and `run` take unlabelled Objectives, adding `pendulum:local`.
Pendulum marks each label it adds with a comment, so the scorer tells it from yours.

An Action runs when GitHub lists `.github/workflows/pendulum.yml` as active and its `PENDULUM_ROUTE` is not `local` (setup's `--route local`); a failed read changes nothing.
A workflow that has run only from another branch also lists as active, so the loop leaves unlabelled Objectives to the Action.
`serve` checks at start and every few minutes, counting queued Objectives it leaves the Action.

`--all` (or `PENDULUM_LOCAL_ALL=1`) takes every Objective; an active Action races it for unlabelled ones.

Objectives the loop takes run here even with a cloud sandbox (`PENDULUM_SANDBOX`) set.

### Where `run` starts

`run` starts from the Objective's state on GitHub:
- an open, non-draft PR labelled `pendulum:review-trigger` goes to review;
- a Running issue goes to the work stage;
- an In-review issue with a reviewed PR waits for its merge (with `--wait`);
- anything else starts the work stage.

`--wait` follows a PR while the merge order holds it, and stops on one stalled past bounds from the queue's check timeout (else 60 minutes).
Its stop line names the bound and what is pending.
For a `pendulum:local` Objective nothing tends the merge until `pendulum serve` runs.

### Keeping `serve` running after the terminal closes

`nohup` does not help: Node resets an ignored SIGHUP.
Start `serve` in its own session:
- Linux: `setsid -f pendulum serve >serve.log 2>&1 </dev/null`;
- macOS: `pendulum serve >serve.log 2>&1 </dev/null &!` in zsh (`&` then `disown` in bash);
- anywhere: inside `tmux` or `screen`.

On WSL2, Windows may stop the distribution with no WSL terminal attached: keep one open or raise `.wslconfig`'s idle timeout.
Nothing restarts `serve` after a reboot.

### Stopping and pausing

Ctrl-C, SIGTERM, SIGHUP or `kill <pid>` stops `serve`, `run` or `review`, and its Objectives pause: they stay Running with their leases.
Each stage kills its harness's process group and writes its spend so far.
A picked Objective whose stage has not begun goes back to Queued.
A second signal more than a second after the first exits at once.
Machine sleep or shutdown pauses the same way.
A `serve` killed outright leaves its stages running; the next goes on from their exits, resuming stopped or exitless ones as paused.
Stage hosts keep a pipe on `serve`'s output open until their stages end.

The next `serve` here or `pendulum run <issue>` resumes paused Objectives.
Interrupted work starts fresh. Codex can recover [committed source](#each-objectives-clone) and validates again.
Other machines and the Action leave a paused Objective alone until the dispatcher Blocks it after `claim_pause_hours` (a day).

Pendulum saves reviews that judge at least one acceptance entry, plus foundation answers, in the stage's usage directory.
After an interruption the next review here posts any missing answer if the PR head, Objective text, decisions, scope, policy, harness, model and effort match.
Otherwise the log explains the rerun.
The progress comment and `result.json` then name the original stage, which bears the cost.

### Stopping one Objective

`pendulum stop <issue>` applies `pendulum:draft`; closing the issue stops it too.
Its stage reads its issue once a minute, then records its spend and exits with `exit: stopped`, normally within two minutes.
The loop drops its lease and starts no review of its PR, which stays a draft.
Once stopped, `pendulum resume <issue>` queues it again.

### Drafts

`serve` skips a draft (`pendulum:draft`); `pendulum run`, `issue` and `deliver` refuse it.

### Restarting one Objective

`pendulum restart <issue>` names what it discards, then applies `pendulum:restart`, which stops its stage the same way.
Once no stage runs, `serve`'s next tick closes the earlier PR, deletes the branch and sets the plan aside; the next work stage starts on the default branch.

### Questions and Blocks

A Question or a Block waits for a trusted answer, as on the Action:
- **`pendulum resume <issue>`** after you resolve the cause.
- **A comment answering a Question on the issue** from someone who can push; the worker reruns once the answer check reads it as a decision.
- **Marking the PR ready,** for a Question its draft PR asks; the next tick reviews it.

A resume wins over marking the PR ready ([Blocked and Question](USAGE.md#blocked-and-question)).
Marking a plan-time Question's PR ready starts a review that can merge partial work; answer it on the issue.

### Waiting on the queue

A supervising session leaves source work to the worker; a stage start or lease, not a pick or Running label, confirms work began.

`pendulum wait` exits when something needs a look, on every route, with the local token or your `gh` login.

Each event is one JSON line on stdout, `{"event", "issue", "title", "url", "at", "cursor"}`; logs go to stderr.
- `blocked`, `question` and `in-review` when Pendulum sets that state label;
- `merged` when the issue closes with the newest PR on `pendulum/<issue>` merged, else `closed` (both with `"pr"`);
- `handover` once a hand-over waits for a person (its Objective's PR merged, or none), with `"files"`, `"command"`, `"standing"`;
- `stalled` once per stall nothing takes on (never a live stage), with `"reason"` and `"command"` (`pendulum resume`, or `pendulum serve` on a lost loop's host);
- `held` once per `daily_usd` hold on ready work, with `"issues"`, `"until"`, `"fix"`;
- `drained` (`"issue": null`, listing `"blocked"`, `"question"` and `"stalled"`) when nothing else is Queued, Running or In review.

Name issues to wait on those only; `--on blocked,stalled,held,drained` filters the kinds.
It exits 0 after its first lines; `--follow` keeps going.
`--timeout S` ends with a `timeout` line, exit 3; other failures, an `error` line, exit 1.
`--since <cursor>` (or a zoned time) misses and repeats nothing.
A cursor over ten pages back gets a `gap` line: events may be missing.
Unchanged, its conditional reads cost no rate limit.

### Filing a plan

`pendulum file-plan <plan.json>` files Objectives with your own token; `--help` lists the JSON's fields. An entry's body is its fields or a `bodyFile`: a Markdown file beside the plan with a non-empty `## Goal` and an `## Acceptance` list, and no zone line or plan marker (file-plan writes both). An `objective: false` entry is a tracking issue that parents others.

Every Objective is filed as a Draft, its blockers become issue dependencies and its parent a sub-issue (100 per parent, 8 levels). Any problem refuses the plan before any write, exit 1, naming the entry, file, line, section and fix. `--check` reports them, what is filed and the plan's waves and longest chain by `blockedBy`, writing nothing. A rerun files only what is missing. Past GitHub's rate limit it waits.

`--release` removes Draft from all the plan's Objectives together, once every issue and relation is in place. `--json` prints `pendulum-file-plan/1`, with each body's source and sha256 and the `next` command.

### Third-party reviewers

With `PENDULUM_THIRD_PARTY_REVIEWERS` set (INSTALL.md), a review whose named reviewer has not reviewed the head records the wait on the PR and frees its slot.
`serve` puts `pendulum:review-trigger` back once that review exists, `PENDULUM_THIRD_PARTY_WAIT_MINUTES` (20) passes, or a new head is pushed.
The wait lives on the PR, so a restarted `serve` takes it up; `run` and `review` wait in place.

### Each Objective's clone

Each Objective's git-excluded clone in `.pendulum/<issue>/` lasts until `serve` sees the issue closed.
Package caches copy `.pendulum/seed/`, populated by fetch-only first installs.

Installed dependencies carry over between stages.
Unpushed work that carries over:
- a work pass paused on a usage limit ([A harness's usage limit](#a-harnesss-usage-limit));
- committed source from a cancelled or interrupted ordinary Codex work pass. The next local Codex work stage bundles it privately, restoring it only when the Objective branch, remote head, default-branch head, restart, run and issue text all match. Committed generated changes, uncommitted source, a branch switch, a Git operation in progress, or a protected or setup-file change prevents recovery; uncommitted generated output is discarded. A second interrupted setup keeps it. A send-back rebases the published branch, the source bundled. Recovery validates nothing; push checks still run;
- on a branch its Block names: history rewritten past Pendulum's push (`pendulum/<issue>-rewritten`).

Otherwise each stage starts on the branch as GitHub has it, without leftovers or stale git locks.

### Pendulum's push

Pendulum checks the bundled branch in `.pendulum/<issue>/.private/`, pushes with a lease on the last head and verifies the result.
Every git command on the clone runs inside `srt`, isolating the clone's `.git`.

Work, rebase and review stages resolve conflicts in place, reinstall and validate. Each stage merges a given base once.

### Hand-off

The harness writes nothing to GitHub.
It reads `$PENDULUM_IN` and leaves its plan, PR text, replies, note and exit record in `$PENDULUM_OUT`; Pendulum then pushes and posts.

`deliver` and `post-review` do the same for a session's work.
- A session reads the issue only through `pendulum issue`.
- They refuse an issue that someone who cannot push wrote, last edited or last renamed.
- `deliver` refuses when the issue changed after `pendulum issue` wrote it; read it again and plan from the new text.
- `deliver` refuses a plan.json or exit record `delivers` that cannot stand, printing the fault with each acceptance entry's id; fix the file and rerun.

### GitHub holds all state

Every decision about an Objective comes from its issue, its PR and Pendulum's records there.
The state label and Project card are drawn from those and decide nothing.

### Spend

Each stage records its dollars on the progress card, so `daily_usd` counts local and Actions spend together.
Once the UTC day's spend reaches `daily_usd`, no new stage starts that day; running stages, reviews and answer passes go on.
A `--here` run writes no spend: its Delivery comment is no stage.

Each figure says how it is billed:
- "API-equivalent at list prices, on the subscription": a claude.ai login, `CLAUDE_CODE_OAUTH_TOKEN`, or a Codex ChatGPT login.
- Bare dollars, per use: `ANTHROPIC_API_KEY`, an `apiKeyHelper`, a Console login, `ANTHROPIC_AUTH_TOKEN`, Bedrock, Vertex, a Codex API key, the Vercel AI Gateway or OpenRouter.
- "Copilot AI credits, billed to the seat": Copilot.
- "billing not recorded": a custom `ANTHROPIC_BASE_URL` with no key, an unknown key source, Claude paid extra usage (`isUsingOverage`), or no sign either way.

The caps count every figure, whatever its billing.

While a stage runs, each write of its comment carries the dollars reported so far (`usd`).
A pass still running or ended without a report counts as a run of unknown cost (`usdUnknown`), so a killed stage never shows $0.
`daily_usd` names unknown runs ("plus N runs of unknown cost") without counting them.
A stage that resumes a killed stage's session counts only what the session added since the last write.

### This machine's network

A lost network, a GitHub 5xx or a busy model provider (408, 425, 429 or 5xx) pauses a stage.
A GitHub 5xx, past the client's own retries, ends the stage `paused`.
A busy provider is waited out in place on the same doubling; the pass reruns from its session.
A lost network is waited out in place; a pass cut off from its provider reruns from its session, at most twice.
After `PENDULUM_LOCAL_WAIT_MINUTES` (15), or the stage's wall clock if less, the stage ends `paused`, keeping its lease.

`serve` resumes a network pause once the host answers a probe, with no lapse counted.
It resumes a 5xx or busy pause after 1, 2, 4, 8, 16, then every 30 minutes.
Before resuming a GitHub 5xx pause, it reads githubstatus.com (`GITHUB_STATUS_URL` sets another; ADAPTERS.md).
During an incident it keeps waiting; with all operational, the request gets one more try, and a second 5xx Blocks with cause `pendulum`.

An Objective paused on one outage for `PENDULUM_LOCAL_OUTAGE_HOURS` (12) is Blocked with External cause `outage`.
Another `serve` starts the count afresh.

`run --wait` and `review --wait` wait in place by the same rules and renew the lease every five minutes.
Past twelve hours they exit 75 instead of Blocking.
A paused `run` or `review` ends with the resume command.

### GitHub's rate limit

A low quota slows ticks.
On a spent quota a stage waits up to 15 minutes, else ends `paused` until the reset.
`serve` starts nothing until a quota its reads spent resets.
When GitHub refuses new content, the account's posts here wait together, a stage's to its deadline.

### A harness's usage limit

No other model runs a pass its subscription's usage limit ended.
- A known reset within `PENDULUM_LOCAL_WAIT_MINUTES` is waited out in place, at most `usage_limit_waits` times (2).
- A later reset ends the stage `paused`, and the loop posts a pause notice naming free accounts ([Accounts](#accounts)).
- No reported reset Blocks with External cause `provider-quota`, unless automatic choice picked the account.
- One model's own limit (Fable's weekly one) moves reviews, project comparisons and decision calls to the fallback reviewer (Claude: Opus 5.6).

**The hold.** The limit holds the account until the reset: no `serve` on the machine starts a stage on it.
With one account per harness, the harness stops.
The paused Objective resumes after the reset, on the hold's release, or on a move to a free account.
`serve` renews its lease hourly, so the pause never Blocks it.
A provider refusing again past its stated reset holds it 2, 5, 10, then 15 more minutes per pause in a row.
A hold lasts at most eight days.

**Continuing the paused pass.** The next work stage keeps the clone if the branch, restart record, stage history and issue text match. Otherwise it starts fresh and says why.
Claude Code resumes across accounts. Codex resumes only on the same login. Copilot starts a fresh session.
Fix passes and rebase send-backs start fresh.
An expired prompt cache can make resuming expensive.

**Re-checking a hold.** A provider can lift a limit early.
`serve` probes a held account whose reset is over an hour away, at most once per 30 minutes per account, while work waits on it.
The probe is a one-line call on the loop's model or the held window's model family.
A served answer releases the hold for every `serve`; anything else keeps it.
The probe's cost is logged but counted in no stage, `daily_usd` or `pendulum report`.

**Where holds live:** `~/.cache/pendulum/holds`, one file per limit, read by every `serve` on the machine.
A declared account's hold is kept under its name, else under `<harness>@<hash>` of its login folder.
A Copilot token from `COPILOT_GITHUB_TOKEN` names no login; its hold stays in that `serve`'s memory.
No sandbox can write the folder.

`pendulum hold list` shows each account's harness, hold or guess, end time and back-off count.
`pendulum hold release <account>` lifts the account's hold and guess for every `serve` from its next tick.
A name with nothing held exits 1, naming the held ones.

### What a start finds left over

Each stage records both processes (stage and harness) in its usage directory.
Before starting, Pendulum kills a dead stage's surviving harness for this Objective only if pid, start time and run tag match.
For a running stage, `run` refuses and `serve` skips it, naming the pid.
With the start time unreadable, it refuses too, naming the record file; delete it after checking the pid.

### One machine, one budget

Each stage or cache refresh takes one slot. `serve` reserves the larger work or review peak until review begins. Reviews awaiting checks use none.
- **Budget** defaults to one slot per thread. Set `{"stages": N}` in `~/.cache/pendulum/machine.json`.
- **Order** across loops is `P0`, earned cache refreshes, paused stages, rebases and reviews, then new work.
  Longest since last start wins ties. Waiting loops renew their turn each tick.
- **Pace** estimates each repository's threads and peak memory for work, review and refresh from the past day in `~/.cache/pendulum/stage-use.jsonl`, reaching back to fill the budget. With fewer samples, all stages count.
  If memory allows, one more starts per CPU reading (at least a minute).
- **Optional limits** in machine.json
  - `"pressure": {"memory_psi": 10, "available_gb": 4}` (the defaults);
  - `"guess_hours": [1, 4, 24]`, each at most 192, which wins over `PENDULUM_GUESS_HOURS` ([Accounts](#accounts)).
- **Saturated:** fewer CPU threads idle than the square root of those busy over that reading (about 20 of 24; niced work counts idle);
  memory pressure (PSI `some` avg10) at least `memory_psi`%, or under `available_gb` GB available (Linux only). Another loop's wait at its own limit (`MemoryMax=`) does not count.
  Saturation holds starts and resumes. A full CPU alone admits one `P0` per reading.
- An idle loop can exceed the budget or load limit if memory and pace allow. `run` and `review` take a slot immediately.
- **Equal CPU per loop** (Linux, systemd): `systemd-run --user --scope -p CPUWeight=100 pendulum serve`.
- **Memory stall** (Linux) — After 30 s of memory stalls (PSI `full` over 60%), `serve` stops any refresh and reassesses before pausing its newest stage, never its only one.
  Its work resumes once the stages beside it ended and a slot is free.
- The tick and `pendulum doctor` show the estimate and what holds starts. Ticks also explain pauses.

### Settings and repins while `serve` runs

Every three minutes `serve` rereads the default branch's workflow and repository variables.
A failed read is logged once and keeps both until a good read; the tick line and `pendulum status` show their age.
Later stages take:
`PENDULUM_MAX_CONCURRENT`, `PENDULUM_LOCAL_MAX_CONCURRENT`, `PENDULUM_MODEL`, `PENDULUM_SUBAGENT_MODEL`, `PENDULUM_SUBAGENT_EFFORT`, `PENDULUM_REVIEWER_MODEL`, `PENDULUM_EFFORT`, `PENDULUM_REVIEWER_EFFORT`, `PENDULUM_REBASE_EFFORT`, `PENDULUM_VALIDATION`, `PENDULUM_LOCAL_VALIDATION`, `PENDULUM_LOCAL_CACHE_PATHS`, `PENDULUM_LOCAL_SETUP`, `PENDULUM_INSTALL`, `PENDULUM_REGENERATE`, `PENDULUM_RESUME_POLICY`, `PENDULUM_PROMPT_CACHE_TTL`, `PENDULUM_REBASE_LIMIT`, `PENDULUM_GUESS_HOURS`, `PENDULUM_TIME_ZONE`, `PENDULUM_LOCAL_MEDIA_MAX_MB`, `PENDULUM_ROUTE` and `PENDULUM_LOCAL_DOMAINS` (plus your shell's hosts).
Other settings and your shell's variables wait for a restart; `serve` logs each change.

**Following a new pin.** A `serve` started from the npm package or a clean checkout of a release tag follows a later pin (`uses: clockgrove/pendulum@<ref>`, a `vX.Y.Z` or `vX.Y.Z-pre` tag or full commit SHA).
- It fetches only from `github.com/clockgrove/pendulum`, without your git config, into `~/.cache/pendulum/releases` (newest three kept).
- Every file is hashed before running; a mismatch stops the switch.
- Only startup fetches hold starts and resumes.
- Once no stage starts or ends and no probe runs, `serve` restarts on it (same pid), holding picks, resumes and reviews meanwhile; stages in flight run on, each collected once.
- `pendulum status` names serve's release, or that it is not running; with `<issue>`, the stage's.
- An older release, a branch, a short SHA or a moving tag (`v1.0`) is named once and not followed.
- A failed fetch is retried in ten minutes.
- A `serve` from any other checkout, or `serve --once`, keeps its code and says the pin differs.

### The lease and deadlines

Every pass that changes an Objective first takes its lease: one comment under `<!-- pendulum:<n>:lease -->` naming its holder.
`serve` holds it for each stage and merge, and releases it once the stage's exit record reads back.

- **Expiry** comes after 15 minutes on GitHub's clock. Stages renew every five minutes.
  If all leases expire and the newest is still its own, the stage retakes it and confirms ownership before pushing.
- **Two passes at once:** the oldest unexpired holder wins; the other withdraws.
  A dead loop's lease on this machine is taken over at once, keeping its start.
- **A stage that ends without an exit record** (killed, crashed) keeps its lease, and the lapse check decides whether `serve` resumes it.
  - `same_again` at triage's confidence floor (0.7 by default) Blocks at once.
  - `transient` resumes it; the `PENDULUM_LOCAL_LAPSE_MAX`-th lapse in a row (3) Blocks.
  - With no verdict, or no decision key, it resumes once; a second such end in a row Blocks.
  - The Block (cause `pendulum`) names the stage, its exit code or signal, the check's verdict and its log's path here (home shown as `~`).
- **The loop is away:** a `pendulum:local` Objective whose lease expired waits `claim_pause_hours` (a day) for its machine's `serve`, then Blocks with cause `setup`.
  An owed review counts its day from the later of its delivery and its last `pendulum:review-trigger` label.
- **A reviewed PR** waiting on checks or the merge queue has no local deadline.
  The Action leaves `pendulum:local` PRs to `serve`; without one they wait.
- **A start that fails** before its stage runs returns the Objective to Queued.
  The loop leaves it 5 minutes, doubling to an hour; the third failure in a row Blocks (cause `setup`).
- **A machine-wide cause:** the same failure on two or more Objectives within 5 minutes holds new starts until a probe passes.
  The probes are 2 GB free disk, `git ls-remote`, a GitHub API read, srt starting, or one retried start.

## Configuration

Local mode reads the `env:` block of `.github/workflows/pendulum.yml` on the default branch, never the working tree.
The repository's `PENDULUM_*` variables override it, as on the Action (INSTALL.md, Settings in layers).
`serve` prints each set setting and its layer at start; `--verbose` lists the defaults.

- A variable may lower a cap, so `serve` starts no stage until it has read them or GitHub answers 403 or 404 (the workflow's values stand).
- A branch's workflow cannot widen what a stage may do on your machine.
  Where the working tree differs, `serve` names it and doctor warns (`workflow source`).
- An Actions expression (`${{ … }}`) is left out; a plain number reads as written (`1.0` stays `1.0`).
- A workflow that does not parse stops `serve`, `run` and `review`.

Local mode takes the Action's inputs as `PENDULUM_<INPUT>`, plus the settings below.
It never takes a secret or a per-run name (`PENDULUM_MODE`, `PENDULUM_ISSUE`, `PENDULUM_PR`, `PENDULUM_VARS`, `PENDULUM_ACCOUNT`) from the workflow.
`PENDULUM_LOCAL_TOKEN`, `PENDULUM_LOCAL_APP_ID`, `PENDULUM_LOCAL_APP_KEY` and `PENDULUM_LOCAL_AUTO_ACCOUNT` come only from your shell.
Any other `PENDULUM_*` name is dropped from stages and logged, and doctor warns.

**Your shell wins** over the workflow and variables for these, except where noted:

- **`PENDULUM_HARNESS`, `PENDULUM_MODEL`, `PENDULUM_SUBAGENT_MODEL`, `PENDULUM_SUBAGENT_EFFORT`, `PENDULUM_REVIEWER_MODEL`, `PENDULUM_EFFORT`, `PENDULUM_REVIEWER_EFFORT`, `PENDULUM_REBASE_EFFORT`:** this machine's defaults.
  Another harness drops the workflow's models for its defaults.
  An Objective's harness and model labels override them ([USAGE.md](USAGE.md), Choose the harness and models).
- **`PENDULUM_RESUME_POLICY`, `PENDULUM_COMPACTION_WINDOW`, `PENDULUM_PROMPT_CACHE_TTL`:** the session settings, as on the Action.
- **`PENDULUM_LOCAL_DOMAINS`:** more hosts every stage may reach, space or comma separated; the workflow's list and your shell's add together.
  Write host or `*.` names; Codex and Copilot drop `host:port`, IP and `localhost` entries, and doctor warns.
- **`PENDULUM_LOCAL_ENV`:** variable names a stage may see, each only if `~/.cache/pendulum/machine.json` lists it too (`{"env": ["DATABASE_URL"]}`); doctor names the rest.
- **`PENDULUM_WORKER_SECRETS`:** the worker's secrets ([Worker secrets](#worker-secrets)).
- **`PENDULUM_LOCAL_SETUP`:** the setup command for your machine (the workflow's assumes a fresh runner).
- **`PENDULUM_LOCAL_VALIDATION`** overrides validation locally. GitHub still runs all required checks.
- **`PENDULUM_LOCAL_CACHE_PATHS`** lists literal untracked, unprotected paths separated by commas or newlines. Cache only results keyed by **all inputs**. New clones get private copies. `serve` validates each default head once in a sandbox. Refreshes yield to waiting starts across loops. After two clones see the same copy or none, a refresh that fits alone gets the next slot after P0s. Completed failures count. LFS heads are skipped.
- **`PENDULUM_LOCAL_DB=1`, `PENDULUM_LOCAL_DB_INIT`, `PENDULUM_PG_BIN`:** a throwaway Postgres per validation command ([Databases](#databases)).
  For `PENDULUM_PG_BIN` the workflow wins; a shell value reaches a stage only when `PENDULUM_LOCAL_ENV` names it.
- **`PENDULUM_TIME_ZONE`:** the zone for visible times (INSTALL.md, Time zone); the repository's setting wins over your shell's.
- **`PENDULUM_LOCAL_APP_ID`, `PENDULUM_LOCAL_APP_KEY`:** the Pendulum App's id and private-key path.
  Install it with **Issues read and write**.
  The App posts notices so @mentions reach `PENDULUM_NOTIFY`, even you.
  It posts Objective records when the repository variable `PENDULUM_APP_ID` matches.
  It also edits and deletes issue comments, updates display labels and shares reads.
  Your login handles PRs, stop, restart, resume, typed answers, missing tokens, permission refusals and exhausted installation quotas.
  Your login posts records while an older stage runs on that Objective.
  Each account waits out its content limit across all local loops, oldest post first.
  Move the key under `~/.config/pendulum`, outside harness homes, mode 600, one hard link.
  Only the loop and stage hosts hold it. Stages get issues-only and read-only tokens over IPC, agents neither.
  The key can mint every installation grant. Limit installations to your repositories and other permissions to reading Contents, Pull requests, Checks, Commit statuses and Actions.
- **`PENDULUM_LOCAL_AUTO_ACCOUNT=1`:** an unlabelled stage starts on a free account the machine picks ([Accounts](#accounts)).
  Off by default; only your shell sets it, per `serve`.
- **`PENDULUM_LOCAL_WAIT_MINUTES`:** how long a stage waits in place for the network or a usage-limit reset; 15, above 0, at most 60.
  Keep it under `PENDULUM_LOCAL_OUTAGE_HOURS`.
- **`PENDULUM_LOCAL_OUTAGE_HOURS`:** how long an Objective stays paused on one outage before `serve` Blocks it; 12, above 0, at most 720.
  Keep it under `claim_pause_hours` (INSTALL.md) so the `outage` Block comes first.
- **`PENDULUM_LOCAL_MAX_CONCURRENT`:** this loop's stages at once, under the machine's budget ([One machine, one budget](#one-machine-one-budget)).
  `max_concurrent` still caps the whole repository.
- **`PENDULUM_LOCAL_LAPSE_MAX`:** the lapse in a row that Blocks a transient one; 2 to 10, default 3.
- **`PENDULUM_LOCAL_TOKEN_PROBE_MAX`:** the most other public repositories the token check probes; 1 to 1000, default 100.
- **`PENDULUM_LOCAL_MEDIA_MAX_MB`:** the most Git LFS media a branch may add; default 500.

**Validation order.**
- With required checks, the work stage pushes, runs commands alongside CI and hands off when they pass. Review awaits the checks. `PENDULUM_REVIEW_VALIDATION: local` also runs commands each round.
- Commands run concurrently in separate sandboxes. `serial:` runs alone in order. `named:` runs individual reply tests also covered by validation or required checks. Quote YAML values like `PENDULUM_LOCAL_VALIDATION: 'pnpm check, named: pnpm test'`.
- Stage logs and Blocks name the failed command's full log, `validation-<command>.log`. Failure lines lead each tail.
- Red commands run once on the default head (`.pendulum/base-runs.json`), except in Git LFS repositories or for failures in the Objective's change or goal. Matching failures wait for a new head. Flaky commands passing there retry once.
- Deleting `.pendulum/regenerated/` reruns green regeneration checks. `.pendulum/check-costs.json` caches merged comparisons.

## Accounts

A machine can declare several accounts per harness; each stage runs on one for its whole run and says which.
Declare them in `~/.config/pendulum/accounts.json`, on this machine only, never in a repository.
It must be a regular file of yours, with one link, writable by no one else.

```json
{
  "claude": [{ "name": "personal", "home": "/home/you/.claude" }, { "name": "work", "home": "/home/you/claude-work" }],
  "codex": [{ "name": "codex-main", "home": "/home/you/.codex" }],
  "copilot": [{ "name": "gh-seat", "token_file": "/home/you/.config/pendulum/copilot-token" }]
}
```

- **An account** is a Claude Code config folder (`CLAUDE_CONFIG_DIR`), a Codex home (`CODEX_HOME`) or a Copilot token file.
  Its name is lowercase letters, digits and hyphens, starting with a letter or digit, at most 33 characters, unique, and not `claude`, `codex` or `copilot`.
  A harness's first account is its default.
- **With none declared,** each harness has one account named after it, on the login `serve`'s shell names.
- **Used in place:** a stage uses the folder or token file in place, never a copy.
  Every other login is hidden from the stage ([Logins and credential stores](#logins-and-credential-stores)).
- **The pause notice:** a usage-limit pause posts one comment on the issue, updated in place.
  It names the account, reset, window and available moves.

**Moving an Objective.** Apply `pendulum:account:<name>` to pin the work to that account.
A reviewer on another harness uses automatic choice or waits for its own account to reset.
- A paused Objective resumes on it at once if the account is free; a running stage finishes where it started.
- Removing the label returns it to the default account.
- Pendulum acts on the label only when its last applier can push or is a maintainer the workflow names.
- Two account labels move nothing until one is left.
- An unknown name or another harness's account Blocks a starting stage (cause `setup`).
- On Actions and the cloud sandbox, the label pins to an account the repository declares there (INSTALL.md, Several accounts).

**Automatic choice** (`PENDULUM_LOCAL_AUTO_ACCOUNT=1`) picks the account for each unlabelled stage among unheld accounts:
1. the account the Objective's last stage here paused on, where its session carries over;
2. the account its last stage ran on while its prompt cache is warm;
3. otherwise unmeasured accounts first, then the most quota left, then accounts that report no quota (API keys, Copilot).

Within a group: fewest starts since the account's last reading, then most quota left, then oldest last limit, then oldest last start, then first declared.
An account that fails the harness checks is skipped and rechecked in ten minutes; with none ready, the stage Blocks (cause `setup`).
A paused Objective moves to a free account at the next tick.

**Quota left** comes from each stage's `result.json` (`quota`): Claude Code reports it on a claude.ai subscription, Codex on a ChatGPT login.
API keys, hosted gateways and Copilot report none.
`serve` shares the newest readings in `~/.cache/pendulum/holds/<name>.quota.json`; a reading counts until its window resets.

**A limit with no reset** (Copilot always; Codex when it names none) pauses a stage automatic choice picked, instead of Blocking it.
The account is passed over for 1, then 4, then 24 hours in a row (`PENDULUM_GUESS_HOURS` or machine.json's `guess_hours`), until a pass there is served.
The Objective moves to a free account, or Blocks once with `provider-quota` when none is free.
A pinned stage, or one with automatic choice off, Blocks with `provider-quota`.

**Recorded by name:** `result.json` (`account`), the progress comment and the scorecard name the account; no path or credential reaches GitHub.

**Checked at every stage start.** A bad account stops `serve` from starting and Blocks a stage (cause `setup`), naming only the account.
Fix the file, then run `pendulum resume <issue>`.
An account is bad when:
- its name is invalid, repeated or a harness's name;
- its path is not absolute, not its own real path, missing, or shared with another account;
- its folder is in or around another login, `~/.config/pendulum`, or a directory a sandbox may write;
- its token file is outside `~/.config/pendulum`, is one of Pendulum's own secrets, is not a regular owner-only file with one link, or is empty;
- `serve`'s shell sets a `CLAUDE_CONFIG_DIR` or `CODEX_HOME` no account declares.

`pendulum doctor` checks each declared account, including its login (`claude auth status`, `codex login status`, or GitHub accepting a Copilot token).

## Worker secrets

A worker spends through the repository's own key only on opt-in:
- `PENDULUM_WORKER_SECRETS: VERCEL_AI_GATEWAY_API_KEY=WORKER_VERCEL_AI_GATEWAY_API_KEY` in the workflow's env block (or your shell);
- `export WORKER_VERCEL_AI_GATEWAY_API_KEY=...` in `pendulum serve`'s shell, with that name in machine.json's `secrets` (not `env`); serve and doctor name an unlisted SOURCE.

`VERCEL_AI_GATEWAY_API_KEY` and `OPENROUTER_API_KEY` go through Pendulum's relay, outside the sandbox: the worker gets a relay token under that name and `PENDULUM_GATEWAY_URL`. OpenRouter's relayed `/api/v1` endpoints: chat/completions, completions, embeddings, decisions, models; each with `provider.data_collection` deny.
It needs `socat` and `bwrap`, no `PENDULUM_LOCAL_DOMAINS` entry.
Any other secret reaches the harness as is; add its provider's host to `PENDULUM_LOCAL_DOMAINS`.

Only the worker's harness gets them, never setup, install, validation or the reviewer.
A secret also named in `PENDULUM_LOCAL_ENV` is withheld: that would hand it to every command.
Use a dedicated key with its own budget; Pendulum's own decision keys are refused.

## Databases

A sandbox has no route to the machine's services.
With `PENDULUM_LOCAL_DB=1` (Linux and WSL2), each validation command runs through `plugin/bin/pendulum-db`, which:
1. starts a fresh Postgres on the sandbox's own loopback, with no unix socket;
2. sets `DATABASE_URL` and the `PG*` variables;
3. runs `PENDULUM_LOCAL_DB_INIT` (`psql -qc 'create extension if not exists vector'`);
4. runs the command;
5. removes the database.

It needs the Postgres server binaries (`initdb`, `pg_ctl`).

`run`, `serve` and doctor warn when `PENDULUM_LOCAL_DB` is off and a `package.json` depends on `pg`, `pg-native`, `pg-promise`, `postgres` or `slonik`, CI runs a Postgres service, or `PENDULUM_LOCAL_DB_INIT` is set.

## How the sandbox protects you

Every command a stage runs is sandboxed, limiting what it reads, writes and reaches.
No credential of yours is in its environment unless you pass one (`PENDULUM_LOCAL_ENV`, [Worker secrets](#worker-secrets)).

### What runs where

- The harness CLI (Claude Code, Codex or Copilot) runs on its own login.
  Every command the model runs goes through the harness's sandbox: bubblewrap on Linux and WSL2, Seatbelt on macOS.
- On Linux the whole harness runs inside an outer `srt` sandbox ([The outer sandbox on Linux](#the-outer-sandbox-on-linux)).
  Copilot runs locally only there: its own sandbox applies its file policy best-effort.
- Pendulum's own commands (setup, install, validation) run in `srt` with the model's reach: the model edited their tree.
  An unstarted sandbox is retried once; then the stage Blocks, naming the mount.

### Logins and credential stores

Credential stores are unreadable even inside an allowed folder: `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.config/pendulum`, and others.
So is every harness login:
- `~/.claude/.credentials.json`, `~/.claude.json`, `~/.codex`, `~/.copilot` and `~/.config/github-copilot`;
- every `~/.claude-*`, `~/.codex-*` and `~/.copilot-*` folder;
- the folders `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `COPILOT_HOME` name in `serve`'s environment;
- every declared account.

Each path is judged by its real target.
Commands never read the stage's own login files; only the harness does.
A login stored elsewhere under another name is not found.
On macOS, Claude Code's Keychain login is not covered.
`pendulum doctor` lists the logins found, warning of any a harness could write.

### Credentials are not in a command's environment

Claude Code's sandbox unsets every model, runner and Pendulum credential variable (`sandbox.credentials.envVars`); Codex's and Copilot's flags do the same.

### Writes are limited

Commands may write only the Objective's clone, the stage's temp directory and its own package caches.
- **Read-only in the clone:** `.git/hooks`, `.git/config`, `.git/info/attributes`, the harness configuration (`.claude`, `.codex`, `.agents`, `.github/hooks`, `.github/copilot`, `.github/agents`, `.github/skills`, `.mcp.json`) and the stage's usage directory.
- **Temp directories:** `TMPDIR` and `XDG_RUNTIME_DIR` point at the stage's private directory under `~/.cache/pendulum/s` (Linux) or `/private/tmp/pnd-<uid>` (macOS), removed when the stage ends.

### The network is limited

Commands reach GitHub (with Git LFS's `github-cloud.githubusercontent.com` and `media.githubusercontent.com`), the npm and Yarn registries, and `PENDULUM_LOCAL_DOMAINS`.
One Objective's stages also reach the hosts its approved `pendulum:host:` labels name ([USAGE.md](USAGE.md), Open a network host for one Objective).
- Anyone who can push can open a host from your machine with such a label, checked by name alone.
  `*.` over a public suffix (`*.github.io`) is refused; a name resolving to loopback is not.
- A worker stopped by a denied host names it in its exit record (`deniedHosts`).
  The Blocked comment offers a `pendulum:host:<host>` label or a `PENDULUM_LOCAL_DOMAINS` entry; then resume.

### The sandbox probe

`pendulum doctor --probe` runs the local setup, install and validation commands once on a fresh default-branch copy, like a stage.
Each gap is a FAIL row with its fix, and doctor exits 1:
- a refused host: the exact `PENDULUM_LOCAL_DOMAINS` entry (an address or `localhost` belongs in CI);
- a refused socket or process start (macOS): move the command to CI under `PENDULUM_CI_CHECKS`;
- a worker secret whose source this shell doesn't export;
- any other failed command, with exit and output tail.

A first setup runs the probe at its end; `serve` reruns it in the background when its inputs (lockfiles, commands, hosts, secrets) change.
Work starts meanwhile; a sandbox gap Blocks it by name.
New work waits for the inputs to change.
Reviews never wait; resumed work meets a found gap too.

### Pendulum moves Git LFS media

- **Download:** what the commit's `.lfsconfig` includes (`lfs.fetchinclude`, `lfs.fetchexclude`); others stay pointers, fetched on request (`$PENDULUM_LFS/pendulum-lfs`). `~/.cache/pendulum/lfs` keeps them for every stage; deleting it is safe.
- **Upload:** the harness only commits; Pendulum's push checks each new object against its pointer and uploads it to the repository's LFS endpoint, whatever `.lfsconfig` says.
- **Scratch clones** (hand-over validation, base runs) link to one checked per-stage copy no sandbox writes; unfetched files stay pointers.

### Pendulum keeps one copy of the history

`~/.cache/pendulum/git` holds each repository's default branch as fetched from GitHub. Every stage borrows from it and fetches only what is new. No sandbox reads or writes it; while no stage runs, deleting it is safe.

### No harness loads code-running configuration from the clone

- Claude Code runs with Pendulum's settings only, hooks off; root `CLAUDE.md` loads, nested ones listed.
- Codex and Copilot distrust the clone, skipping its config, hooks and MCP servers; root `AGENTS.md` loads, nested ones listed.
- Before every harness start Pendulum restores the clone's harness settings and hooks to the commit.

### The harness's own git reads only the clone's git directory

Each harness runs git on the host, outside its command sandbox.
- Pendulum removes from `.git` anything that could point git at another directory, and checks out no submodule.
- The harness's git ignores submodules and their changes.
- The first `git` on the harness's PATH is Pendulum's guard, which refuses once `.git` is not the directory Pendulum cloned.
- A stage that finds another `.git` Blocks (`git-identity`) until you remove its `.pendulum/<issue>` directory.
- A changed `.git/config`, `.git/commondir`, `.git/info/attributes` or hook refuses a harness start (`git-state`).
  A setup command that writes one, such as `nbstripout --install --attributes`, fails.

### The outer sandbox on Linux

On Linux the whole harness runs in `srt`, so what it runs on the host cannot:
- read your home or a Windows drive beyond its state, install and the stage's allow-list;
- write outside the clone, the stage's directories and the harness's own state;
- reach hosts beyond the sandboxes' list and the harness's API hosts;
- reach the host's unix sockets (buses, container daemons, X and WSL sockets, ssh and gpg agents) or a VM's host (AF_VSOCK).

macOS has none: Seatbelt cannot nest.
In the harness's state, only what a run needs is writable; settings, hooks, MCP servers, plugins, skills and other projects are read-only; Codex's sessions are the Objective's.
If `srt` leaves PATH mid-stage, it waits up to `PENDULUM_LOCAL_WAIT_MINUTES`, then Blocks naming `npm i -g @anthropic-ai/sandbox-runtime@~0.0.83`.

Codex runs in it only where its sandbox starts inside, checked per machine, account and version set.
Elsewhere `serve` says so once; other guards apply.
Commands and file tools run in a login-free executor; `doctor --probe` warns without.

Copilot needs `/dev/net/tun`, `slirp4netns`, `iptables` and related tools inside it, checked per machine.
Failing that, `serve` refuses `PENDULUM_HARNESS=copilot`.
On Linux Copilot gets a private `TMPDIR`, denied to its commands, and writes no logs: it would open both to every command.

### The GitHub token

The harness holds no GitHub token; what it needs from GitHub is in `$PENDULUM_IN`.
CI results (the branch's commits, the default branch's head) come on request (`$PENDULUM_CI/pendulum-ci`) with the token's Actions read, issues with its Issues read.
Pendulum's own calls use this repository's fine-grained token, never your `gh` login.
Each stage reads the token once from a pipe, never its environment or a file, and no sandbox can read `/proc`.

### What a stage reads under your home

Every sandbox hides your home, except:
- **The Objective's clone**, caches, usage and temp directories.
- **Resolved tools** (read-only) include Node, the project's pnpm or yarn, and validation, setup and install tools (including `package.json` scripts and mise, asdf, Volta, pyenv and rbenv pins).
  - If PATH's Node falls outside `engines.node` in the default branch's root `package.json`, stages use the newest match installed by nvm, Volta, mise, asdf or fnm. Pendulum keeps its Node.
    Without one, `doctor` and each tick say what to install. Objectives stay Queued.
  - A tool's own install (pyenv version, Homebrew keg, `/nix/store`, `/opt/<name>`, `/usr/local`) is read whole; an agent-editable script's word gets its executable alone.
  - Never a harness, `pendulum`, `srt`, `bwrap` or anything sandbox-writable.
  - `serve` names any unresolved word, rustup's proxies among them.
- **Toolchain folders**, read-only: nvm, Volta, mise, asdf, fnm, pnpm, Bun, Deno, Cargo, rustup, `~/go/pkg`, `~/go/bin`, pyenv, rbenv, uv, SDKMAN, Playwright, or their variables' paths.
  Copilot gets none holding credentials (`~/.cargo`).
- **machine.json's `read`:** home paths (`{"read": ["~/bin"]}`), re-read every stage.
  Doctor names dropped entries and hidden PATH folders.
  Stages follow no harness-folder link and need none.

Linux's hidden home is a writable tmpfs; writes are lost.
Without the outer sandbox, Codex's commands list your home and read files made mid-run.

### The sandbox probes

Before each Copilot or Linux Claude Code start, a local stand-in model runs one sandboxed command (no network or bill).
It must run Node and the toolchain, read `.git/config` without writing it, and have no access to secrets, home writes or off-list hosts.
Failure Blocks the stage (`sandbox`).
`pendulum doctor` runs the Claude Code probe, fills the package-manager cache and lists tools and `home reads`.

## Known limits

- Local mode runs only while `serve` runs: a sleeping or stopped machine pauses its Objectives, which Block after `claim_pause_hours`.
  A paused Objective keeps its place in `max_concurrent`.
- Renaming the repository needs two manual steps:
  - Move the token file to `~/.config/pendulum/tokens/OWNER/NEW-NAME`.
  - A workflow with `PENDULUM_PROJECT` still finds the board by node id.
    Without it, rename the board `Pendulum: NEW-NAME` first, then run `setup --apply project,workflow`; the other order creates a second, empty board.
- Validation, setup and install commands may bind unix sockets under `$TMPDIR`; the harness's own commands may not (on Linux, a plain failure).
  Playwright's headless shell (`chromium_headless_shell`, its `headless: true` default) runs, but not full Chrome, which needs one.
  A `127.0.0.1` server works: each sandbox owns its loopback.
- No stage reaches a GPU: srt gives the harness and Pendulum's commands a `/dev` without `/dev/dri`, `/dev/nvidia*` or `/dev/dxg` on Linux, and opens no GPU driver on macOS.
  Rendering falls back to software (SwiftShader, llvmpipe) or fails.
  Run GPU checks on a GPU runner (`PENDULUM_CI_CHECKS`, or a path check's workflow); stages read their results through `$PENDULUM_CI`.
- `/tmp` is read-only in the sandboxes; temp files go to `$TMPDIR`.
  Turborepo's strict mode drops `TMPDIR` unless `turbo.json` lists it in `globalPassThroughEnv`.
- srt write-protects shell, git and editor settings in the clone (`.bashrc`, `.gitconfig`, `.vscode` and others); a command that must change one fails.
  Claude Code's sandbox replaces its settings under `.claude/` with `/dev/null`, so a check that walks `.claude/` must skip non-regular files.
- A nested git checkout in the clone (its own `.git`, not a submodule) stays writable on Linux; on macOS its hooks and config are read-only.
- Private package caches prevent one Objective planting code in another. Each stage copies the machine's hash-checked pinned package manager.
  Fetch-only installs retry for two minutes before Blocking. Tested with pnpm 12.9, Bun 1.4 and Yarn 1. Yarn 4 is untested.
- A standalone pnpm must be the version `packageManager` pins (12.9 or newer), because the sandbox cannot download another.
