<p align="center">
  <img src="assets/brand/pendulum/web/mark-240.png" width="120" height="120" alt="The Pendulum mark">
</p>

<h1 align="center">Clockgrove Pendulum</h1>

<p align="center"><strong>Turn a GitHub issue into a reviewed, merged pull request, with the coding agent you already use.</strong></p>

<p align="center">
  <a href="https://github.com/clockgrove/pendulum/releases"><img src="https://img.shields.io/github/v/release/clockgrove/pendulum?include_prereleases" alt="Release"></a>
  <a href="https://github.com/clockgrove/pendulum/actions/workflows/quality.yml?query=event%3Amerge_group"><img src="https://github.com/clockgrove/pendulum/actions/workflows/quality.yml/badge.svg?event=merge_group" alt="Quality"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/clockgrove/pendulum" alt="License: MIT"></a>
  <a href="https://www.npmjs.com/package/@clockgrove/pendulum"><img src="https://img.shields.io/npm/v/%40clockgrove%2Fpendulum" alt="npm"></a>
</p>

You write an issue. Claude Code, Codex or Copilot CLI plans, builds and tests it; a second agent reviews; your CI gates the merge. Pendulum runs on GitHub Actions or your own machine and keeps its state in GitHub. There is no server and nothing goes to Clockgrove.

<img src="assets/screenshots/objective-pr-review.png" width="720" alt="A pull request: the reviewer judges each Acceptance entry, the merge queue merges it.">

## Quick start

You need admin rights, CI that runs on pull requests, a credential for your agent, a logged-in `gh` CLI and Node 24 or newer ([Requirements](docs/INSTALL.md#requirements)). In your repository's clone, run your agent's block.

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

Setup asks before each change: a PR adding `.github/workflows/pendulum.yml`, a GitHub App, labels, and branch rules requiring your CI checks. You save the model credential (`gh secret set`). Its first-run preset caps each job at $5, runs one Objective at a time and leaves merging to you. Then:

1. Merge the setup PR and ask "Is Pendulum set up correctly here?" It ends with `ready`, or names each fix.
2. Ask "File a Pendulum Objective: …" ([example](docs/USAGE.md#write-an-objective)). Read the issue, then let it remove `pendulum:draft`.
3. Follow the issue until a reviewed PR waits for your merge.

[Manual setup](docs/INSTALL.md#set-it-up) needs no plugin.

## How it works

1. **You write an Objective:** an issue with a Goal and Acceptance entries, labelled `pendulum:objective` and `pendulum:draft`. Removing `pendulum:draft` queues it.

   <img src="assets/screenshots/objective-issue.png" width="720" alt="An issue with Goal and Acceptance headings; pendulum:draft removed, pendulum:running added.">

2. **The agent plans, builds and tests.** It posts its plan on the issue and proves each Acceptance entry through your tests; Pendulum opens the PR. If it cannot finish, the issue says why ([Blocked](docs/USAGE.md#blocked-and-question)) or asks you to decide (a Question).
3. **A second agent reviews,** judging each Acceptance entry. The first answers every comment.
4. **Pendulum merges** once findings are settled and your required checks pass, through GitHub's merge queue where offered.
5. **A [finish card](docs/USAGE.md#the-finish-card)** on the issue gives the run's time and cost.

   <img src="assets/screenshots/objective-finish-card.png" width="720" alt="The finish card: outcome, timeline chart, time and cost per stage.">

## Why it is safe to let it merge

- **Your CI gates the merge.** Pendulum merges only the reviewed head, once your required checks are green; a merge queue runs them again on the integrated commit.
- **The reviewer never approves.** It only comments; every finding holds the merge until settled.
- **Only maintainers start work.** An Objective's author and last editor, and whoever removes `pendulum:draft`, must be able to push or be maintainers you name; otherwise it Blocks before any model reads it. The workflow never runs from a fork.
- **The agent cannot write to GitHub.** Pendulum's App pushes for it, on this one repository, without the Workflows permission. A change to `.github/` or another protected path is [handed to you](docs/USAGE.md#changes-to-protected-paths).
- **You can keep the merge:** with `auto_merge` off, reviewed PRs wait for you.

## Agents and routes

A label picks the agent and models [per Objective](docs/USAGE.md#choose-the-harness-and-models).

- **GitHub Actions** (default): GitHub's runners or your own.
- **[Local mode](docs/LOCAL.md):** your Linux or WSL2 machine (macOS for Claude Code and Codex), every command sandboxed.
- **[Cloud sandbox](docs/ADAPTERS.md#cloud-sandbox)** (opt-in): one Vercel Sandbox per Objective.

## Cost

You pay for model tokens and GitHub:

- **Tokens** bill to your credential: an API key, a Claude plan (your own repository only), a Copilot seat or, in local mode, a ChatGPT plan.
- **Caps:** after the first-run preset, $25 per job and $100 per day ([tune them](docs/INSTALL.md#inputs-that-tune-cost)). They count only reported spend; unrecorded cost shows as unknown, never an estimate.
- **GitHub:** a private repository needs Pro, Team or Enterprise Cloud for branch rules, and Pendulum's jobs on GitHub's runners use your plan's included Actions usage.

`pendulum report` shows [where the money went](docs/REPORT.md). The [live scorecard](https://clockgrove.github.io/pendulum/) shows how often Objectives merge with no human input, and their cost.

## Documentation

- [INSTALL.md](docs/INSTALL.md): setup, credentials, tuning, upgrade, uninstall.
- [USAGE.md](docs/USAGE.md): Objectives, every command.
- [SURFACE.md](docs/SURFACE.md): every name.
- [PRIVACY.md](docs/PRIVACY.md): what goes where.
- [COMPARISON.md](docs/COMPARISON.md): beside other tools.
- [SECURITY.md](SECURITY.md): reporting vulnerabilities.
- [Report a bug](https://github.com/clockgrove/pendulum/issues/new?template=bug.yml) or [ask a question](https://github.com/clockgrove/pendulum/issues/new?template=question.yml) ([CONTRIBUTING.md](CONTRIBUTING.md)).

## License

[MIT](LICENSE) © Clockgrove
