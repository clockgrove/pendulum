<p align="center">
  <img src="assets/brand/pendulum/web/mark-240.png" width="120" height="120" alt="The Pendulum mark: a brass pendulum in an arched wooden clock case">
</p>

<h1 align="center">Clockgrove Pendulum</h1>

<p align="center">
  <a href="https://github.com/clockgrove/pendulum/releases"><img src="https://img.shields.io/github/v/release/clockgrove/pendulum" alt="Release"></a>
  <a href="https://github.com/clockgrove/pendulum/actions/workflows/quality.yml?query=event%3Amerge_group"><img src="https://github.com/clockgrove/pendulum/actions/workflows/quality.yml/badge.svg?event=merge_group" alt="Quality"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/clockgrove/pendulum" alt="License: MIT"></a>
</p>

Pendulum turns a GitHub issue into a reviewed, merged pull request (PR). The coding agent you choose does the work: Claude Code, Codex or Copilot CLI. It runs on GitHub Actions or on your own machine, and keeps its state in GitHub. There is no server; nothing goes to Clockgrove.

## How it works

1. **You write an Objective:** an issue with a Goal and Acceptance entries, labelled `pendulum:objective` and `pendulum:draft`. Only people who can push, or maintainers you name, can file or start one.
2. **You remove `pendulum:draft`.** That queues it.
3. **The agent plans, builds and tests.** It posts its plan on the issue, proves each Acceptance entry through your tests, and Pendulum opens the PR. When it cannot finish, the issue says why (Blocked) or asks you to decide (a Question).
4. **A second agent reviews.** It comments on the PR, judges each Acceptance entry and never approves. The first agent answers every comment.
5. **Your CI gates the merge.** Once review comments are settled and your required checks pass, Pendulum merges the PR, by merge queue where GitHub offers one. With `auto_merge` off, the PR waits for you.
6. **A finish card** on the issue gives the run's time and cost. A cost with no record shows as unknown, never as an estimate.

## One run on GitHub Actions

**The issue,** one of eleven behind the [WebGPU beach demo](https://github.com/clockgrove/pendulum-demo-beach):

<img src="assets/screenshots/objective-issue.png" width="720" alt="A GitHub issue with Goal and Acceptance headings; its timeline shows pendulum:draft removed, then Pendulum adding pendulum:running.">

**The PR,** reviewed and merged:

<img src="assets/screenshots/objective-pr-review.png" width="720" alt="The PR's timeline: the reviewer's comment judges each Acceptance entry, then the merge queue merges the PR.">

**The finish card** on the issue ([each part explained](docs/USAGE.md#the-finish-card)):

<img src="assets/screenshots/objective-finish-card.png" width="720" alt="Pendulum's finish card: the outcome, total time and cost, a timeline chart, and each stage's time and cost.">

## Results and cost

The [live scorecard](https://clockgrove.github.io/pendulum/) shows the walk-away rate (Objectives that merged with no human input once started), the merged share and the cost per merged Objective. It is regenerated hourly from adopters' GitHub records.

You pay for model tokens and GitHub:

- **Tokens** bill to your own credential: an API key, a Claude plan (your own repository only), a Copilot seat, or in local mode a ChatGPT plan. Pendulum's [caps](docs/INSTALL.md#inputs-that-tune-cost) cover only spend it can count.
- **Branch rules,** which Pendulum requires, need GitHub Pro, Team or Enterprise Cloud on a private repository.
- **The merge queue** exists only on an organization's repositories: public, or private on Enterprise Cloud. Elsewhere Pendulum uses strict required checks.
- **Actions usage:** on a private repository, Pendulum's jobs on GitHub-hosted runners, its ten-minute scheduled check included, count against your plan's included usage.

## Quick start

You need admin rights on the repository, a CI workflow that runs on pull requests, and a credential for Claude Code, Codex or Copilot CLI. Setup also needs the `gh` CLI, logged in, and Node 22.19 or newer ([Requirements](docs/INSTALL.md#requirements)).

1. Install the plugin in your coding agent.

   Claude Code:

   ```sh
   claude plugin marketplace add https://github.com/clockgrove/pendulum.git
   claude plugin install pendulum@clockgrove
   ```

   Codex:

   ```sh
   codex plugin marketplace add clockgrove/pendulum
   codex plugin add pendulum@clockgrove
   ```

   GitHub Copilot CLI:

   ```sh
   copilot plugin marketplace add clockgrove/pendulum
   copilot plugin install pendulum@clockgrove
   ```

2. In a clone of your repository, ask the agent: "Set up Pendulum for this repository." (`/pendulum:pendulum-setup`). It asks before each change: a PR adding `.github/workflows/pendulum.yml`, a GitHub App, labels, and branch rules requiring your CI checks. You save the model credential (`gh secret set`). Its first-run preset caps each job at $5, runs one Objective at a time and leaves merging to you.
3. Merge the setup PR. Then ask "Is Pendulum set up correctly here?" The check ends with `ready`, or names the fix for each FAIL.
4. Ask "File a Pendulum Objective: …" with what you want ([example](docs/USAGE.md#write-an-objective)). Read the issue it writes, then let it remove `pendulum:draft`.
5. Watch the progress comment on the issue. A [Blocked notice or a Question](docs/USAGE.md#blocked-and-question) says what you need to do. The run has succeeded when a reviewed PR waits for your merge.

The plugin installs from `main`; the workflow pins an exact release tag ([Upgrade](docs/INSTALL.md#upgrade)).

## Where to go next

- [docs/INSTALL.md](docs/INSTALL.md): manual setup, credentials, cost caps, upgrade, uninstall.
- [docs/USAGE.md](docs/USAGE.md): writing and following Objectives, every command.
- [docs/LOCAL.md](docs/LOCAL.md): running on your own machine.
- [docs/REPORT.md](docs/REPORT.md): where the cost and tokens went.
- [docs/PRIVACY.md](docs/PRIVACY.md): what goes where.
- [docs/COMPARISON.md](docs/COMPARISON.md): Pendulum beside other tools.
- [SECURITY.md](SECURITY.md): reporting a vulnerability.
- [Report a bug](https://github.com/clockgrove/pendulum/issues/new?template=bug.yml) or [ask a question](https://github.com/clockgrove/pendulum/issues/new?template=question.yml) ([CONTRIBUTING.md](CONTRIBUTING.md)).

## License

[MIT](LICENSE) © Clockgrove
