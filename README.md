<p align="center">
  <img src="assets/brand/pendulum/web/mark-240.png" width="120" height="120" alt="The Pendulum mark: a brass pendulum in an arched wooden clock case">
</p>

<h1 align="center">Clockgrove Pendulum</h1>

<p align="center">
  <a href="https://github.com/clockgrove/pendulum/releases"><img src="https://img.shields.io/github/v/release/clockgrove/pendulum" alt="Release"></a>
  <a href="https://github.com/clockgrove/pendulum/actions/workflows/quality.yml?query=event%3Amerge_group"><img src="https://github.com/clockgrove/pendulum/actions/workflows/quality.yml/badge.svg?event=merge_group" alt="Quality"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/clockgrove/pendulum" alt="License: MIT"></a>
</p>

Pendulum turns a GitHub issue into a reviewed, merged pull request (PR), using the coding agent you choose: Claude Code, Codex or GitHub Copilot CLI. It runs on GitHub Actions or on your own machine, and keeps its state in GitHub. There is no server, and nothing goes to Clockgrove.

**See a completed run:** [issue #52](https://github.com/clockgrove/pendulum-scratch/issues/52) is one Objective on GitHub Actions, from its plan to the finish card, and [PR #53](https://github.com/clockgrove/pendulum-scratch/pull/53) is the reviewed PR it produced.

## How it works

- You write an issue with a Goal and Acceptance entries, labelled `pendulum:objective` and `pendulum:draft`. Only issues and labels from people who can push, or maintainers you name, count.
- Removing `pendulum:draft` queues it.
- The coding agent plans, builds with sub-agents and proves each Acceptance entry through your tests. Pendulum opens the PR. When the agent cannot finish, the issue gets a Blocked notice or a Question.
- A separate reviewer run comments on the PR and judges each Acceptance entry. The worker answers every comment. The reviewer never approves.
- Your required CI checks, and the merge queue where GitHub offers one, decide the merge. With `auto_merge` off, the PR waits for you.
- A finish card on the issue books the run's time and dollars. A cost Pendulum has no record of shows as unknown, never as an estimate.

## Results and cost

The [live scorecard](https://clockgrove.github.io/pendulum/) shows the walk-away rate, merge share and cost per merged Objective across adopters' repositories, regenerated hourly from their GitHub records.

Cost is the model's tokens plus GitHub:

- **Tokens** bill to your own credential: an API key, a Claude or ChatGPT plan, or a Copilot seat. Pendulum's caps cover only spend it can count ([Inputs that tune cost](docs/INSTALL.md#inputs-that-tune-cost)).
- **Branch rules** on a private repository need GitHub Pro, Team or Enterprise Cloud. Pendulum requires them.
- **The merge queue** exists only on organization-owned repositories: public ones, and private ones on Enterprise Cloud. Elsewhere Pendulum uses strict required checks.
- **Actions minutes:** on a private repository, every Pendulum job on Actions uses them, including a scheduled check every ten minutes.

## Quick start

You need admin rights on the repository, CI with a required check on the default branch, and a credential for Claude Code, Codex or Copilot CLI. Where you run setup, you need the `gh` CLI logged in and Node 22.19 or newer ([Requirements](docs/INSTALL.md#requirements)).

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

2. In a clone of your repository, ask: "Set up Pendulum for this repository." (`/pendulum:pendulum-setup`). It asks before each change: a GitHub App, secrets, labels, a ruleset, and a PR that adds `.github/workflows/pendulum.yml`. Its recommended first-run preset sets a $5 limit per job (Claude Code and Copilot stop at it; Codex is checked after each run, [Inputs that tune cost](docs/INSTALL.md#inputs-that-tune-cost)), runs one Objective at a time and leaves merging to you.
3. Merge the setup PR. Then ask "Is Pendulum set up correctly here?": doctor ends with `ready`, or names the fix for each FAIL.
4. Ask "File a Pendulum Objective: …" with what you want ([an example Objective](docs/USAGE.md#write-an-objective)). Read the issue it writes, then let it remove `pendulum:draft`.
5. Watch the progress comment on the issue. A Blocked notice or a Question on the issue says what you need to do ([Blocked and Question](docs/USAGE.md#blocked-and-question)). The first run succeeds when a reviewed PR waits for your merge decision.

The plugin follows `main`; the workflow pins an exact release tag ([Upgrade](docs/INSTALL.md#upgrade)).

## Where to go next

- [docs/INSTALL.md](docs/INSTALL.md): setup without the plugin, credentials, cost caps, upgrade and uninstall.
- [docs/USAGE.md](docs/USAGE.md): writing Objectives, following a run, Blocked and Question, every command.
- [docs/LOCAL.md](docs/LOCAL.md): running Objectives on your own machine.
- [docs/REPORT.md](docs/REPORT.md): what Pendulum cost and where the tokens went.
- [docs/PRIVACY.md](docs/PRIVACY.md): what data goes where.
- [docs/COMPARISON.md](docs/COMPARISON.md): Pendulum beside other coding-agent tools, with sources.
- [SECURITY.md](SECURITY.md): reporting a vulnerability, and supported versions.
- [Report a bug](https://github.com/clockgrove/pendulum/issues/new?template=bug.yml) or [ask a question](https://github.com/clockgrove/pendulum/issues/new?template=question.yml) ([CONTRIBUTING.md](CONTRIBUTING.md)).

## License

[MIT](LICENSE) © Clockgrove
