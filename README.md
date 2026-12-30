<p align="center">
  <img src="assets/brand/pendulum/icon-256.png" width="120" height="120" alt="The Pendulum mark">
</p>

<h1 align="center">Clockgrove Pendulum</h1>

<p align="center"><strong>Turn a GitHub issue into a reviewed, merged pull request, with the coding agent you already use.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@clockgrove/pendulum"><img src="https://img.shields.io/npm/v/%40clockgrove%2Fpendulum" alt="npm"></a>
  <a href="https://www.npmjs.com/package/@clockgrove/pendulum"><img src="https://img.shields.io/npm/dm/%40clockgrove%2Fpendulum" alt="Downloads"></a>
  <a href="https://github.com/clockgrove/pendulum/actions/workflows/quality.yml?query=event%3Amerge_group"><img src="https://github.com/clockgrove/pendulum/actions/workflows/quality.yml/badge.svg?event=merge_group" alt="Quality"></a>
  <a href="https://www.npmjs.com/package/@clockgrove/pendulum"><img src="https://img.shields.io/node/v/%40clockgrove%2Fpendulum" alt="Node"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/clockgrove/pendulum" alt="License: MIT"></a>
</p>

File a GitHub issue with a goal and acceptance entries, then walk away. Claude Code, Codex or Copilot CLI builds and tests it, a second agent reviews the PR, and your CI gates the merge. You come back to a merged PR, or to an issue saying what it needs. It runs on GitHub Actions or your own machine, GitHub holds its state, and nothing goes to Clockgrove.

## Quick start

You need admin rights on a repository whose CI runs on pull requests, a model credential, a logged-in `gh` CLI and Node 24 or newer ([Requirements](docs/INSTALL.md#requirements)). In your clone, run your agent's block.

Claude Code:

```sh
claude plugin marketplace add https://github.com/clockgrove/pendulum.git
claude plugin install pendulum@clockgrove
claude "Set up Pendulum for this repository."
```

Codex:

```sh
codex plugin marketplace add clockgrove/pendulum
codex plugin add pendulum@clockgrove
codex "Set up Pendulum for this repository."
```

Copilot CLI:

```sh
copilot plugin marketplace add clockgrove/pendulum
copilot plugin install pendulum@clockgrove
copilot -i "Set up Pendulum for this repository."
```

Setup asks before each change (a PR adding `.github/workflows/pendulum.yml`, a GitHub App, labels, a ruleset), and you save the model credential with `gh secret set`. For a first run it recommends $5 per job, one Objective at a time, and merging left to you.

1. Merge the setup PR and ask "Is Pendulum set up correctly here?" It ends with `ready`, or names each fix.
2. Ask "File a Pendulum Objective: …" ([example](docs/USAGE.md#write-an-objective)). Read it, then say "start it".
3. Follow the issue until a reviewed PR waits for your merge.

[Manual setup](docs/INSTALL.md#set-it-up) needs no plugin.

## How it works

1. **You write an Objective:** an issue with a Goal and Acceptance entries, labelled `pendulum:objective` and `pendulum:draft`. `pendulum start` removes `pendulum:draft` and queues it.

   <img src="assets/screenshots/objective-issue.png" width="720" alt="An Objective: Goal, Acceptance, then pendulum:draft removed.">

2. **The agent plans, builds and tests.** It proves each Acceptance entry through your tests, and Pendulum opens the PR. If it cannot finish, the issue says why ([Blocked](docs/USAGE.md#blocked-and-question)) or asks you (a Question).
3. **A second agent reviews,** judging each Acceptance entry. The first answers every comment.

   <img src="assets/screenshots/objective-pr-review.png" width="720" alt="The review judging each Acceptance entry, then the merge.">

4. **Pendulum merges** once findings are settled and your required checks pass. The agent [resolves conflicts](docs/USAGE.md#siblings-that-touch-the-same-files), and each resolution is reviewed.
5. **A [finish card](docs/USAGE.md#the-finish-card)** on the issue gives the run's time and cost.

   <img src="assets/screenshots/objective-finish-card.png" width="720" alt="The finish card: time and cost per stage.">

**A big goal** gets a parent Objective that lists what must be true at the end, with the others as its sub-issues. An independent reader checks that list against your goal before they start, and the parent closes only once it has proved each line on the finished whole ([Projects](docs/USAGE.md#projects)).

## Safety

- **Your CI gates the merge:** only the reviewed head merges, once your required checks pass; a merge queue reruns them on the merged result.
- **The reviewer never approves.** It only comments, and each finding holds the merge until settled.
- **Only people who can push start work:** whoever wrote, last edited, retitled or started an Objective must have push access or be a named maintainer; otherwise no model reads it. Forks never run the workflow.
- **The agent cannot write to GitHub.** Pendulum pushes for it, to this repository only and never to `.github/` or another [protected path](docs/USAGE.md#changes-to-protected-paths), which it hands to you.
- **You can keep the merge:** with `auto_merge` off, reviewed PRs wait for you.

## Where it runs

A label can override the agent and models [per Objective](docs/USAGE.md#choose-the-harness-and-models).

- **GitHub Actions** (default): GitHub's runners or your own.
- **[Local mode](docs/LOCAL.md):** Linux or WSL2, every command sandboxed; macOS for Claude Code and Codex, sandbox verified but not run end to end.
- **[Cloud sandbox](docs/ADAPTERS.md#cloud-sandbox)** (opt-in): one Vercel Sandbox per Objective.

## Cost

- **Tokens** bill to your credential: an API key, a Claude subscription (your own repository only), a Copilot seat or, in local mode, a ChatGPT plan.
- **Caps:** $25 per job and $100 per day by default ([tune them](docs/INSTALL.md#inputs-that-tune-cost)). A run that reported no cost shows as unknown, never estimated.
- **GitHub:** a private repository needs Pro, Team or Enterprise Cloud, and Pendulum's jobs on GitHub's runners count against its included Actions usage.

[`pendulum report`](docs/REPORT.md) shows where money went; the [scorecard](https://clockgrove.github.io/pendulum/), how often Objectives merge untouched.

## Versions and support

- **Releases:** you pin one exact tag and Pendulum changes only when you [upgrade](docs/INSTALL.md#upgrade); the agent CLI follows its latest release unless pinned.
- **Semantic versioning:** within 1.x a name in [SURFACE.md](docs/SURFACE.md) is only added, never renamed or removed; breaking changes wait for 2.0.
- **Security fixes** go to the latest 1.x release ([SECURITY.md](SECURITY.md)).

## Documentation

[INSTALL.md](docs/INSTALL.md) (setup, tuning, upgrade, uninstall), [USAGE.md](docs/USAGE.md), [PRIVACY.md](docs/PRIVACY.md) and [COMPARISON.md](docs/COMPARISON.md). Questions and bugs: [open an issue](https://github.com/clockgrove/pendulum/issues/new/choose) ([CONTRIBUTING.md](CONTRIBUTING.md)).

## License

[MIT](LICENSE) © Kirk Marple
