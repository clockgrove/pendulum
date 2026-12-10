# Pendulum contributor rules

Pendulum is a GitHub Action (`action.yml`), a plugin (`plugin/`: skills, agents, task card, scripts, tests, workflow template) and a bench (`bench/`). Never run Pendulum Objectives against this repository; the first adopter is a scratch repository.

## Docs

Read `docs/PLAN.md` before changing how Pendulum behaves: it holds what Pendulum is, its contracts, 0.10.x releases and the 1.0 bar. The other docs each cover one area; read the one for the area you change:

- `docs/LOCAL.md`: local mode (setup, sandboxes, settings).
- `docs/ADAPTERS.md`: third-party adapter contracts (the cloud sandbox and the decision model).
- `bench/README.md`: the scorecard and drills.
- For adopters: `docs/INSTALL.md` (the install footprint, cost inputs, upgrade, uninstall), `docs/USAGE.md` (writing and following an Objective) and `docs/REPORT.md` (`pendulum report`: the cost and token report and its JSON schema).

`README.md` is the overview and quick start for a first-time reader: keep it short, and put reference detail in `docs/`. Docs describe Pendulum as it is now; git is the history, so write no logs, dated narratives or ledgers.

## Dependencies

Use an existing SDK or library before writing your own: for a protocol, a file format, a codec or a provider's API, look first for the official SDK, then for a maintained library whose licence the repository can take, because hand-written protocol code falls behind its standard and every line of it is ours to maintain. Write it yourself only when nothing fits (no library, a licence that does not fit, an unwanted install script or native binary, or output that must be byte-for-byte deterministic), and say in the PR what you looked at and why it did not fit, then add it to `docs/PLAN.md`'s Dependencies list; a PR that hand-writes such code without that is a review finding. A runtime library ships vendored in `plugin/vendor`, the same section says how.

## Tests and lint

Tests: `node --test plugin/test/*.test.mjs bench/test/*.test.mjs`. Every test file imports `plugin/test/temp.mjs` first. Its temp files then live in a root removed when the file ends, and its home is a fake one there, with no harness login, credential variable, SSH agent or `PENDULUM_LOCAL*` setting of the shell: no test touches a real login or `~/.config/pendulum`. A test that starts a process with an env of its own passes `HOME` in it. CI fails when the suite leaves anything in the temp folder.

No fake GitHub: a test never starts a server, or stubs a client, that stands in for GitHub's REST or GraphQL API. Tests cover Pendulum's own logic directly: the decision a function makes from GitHub's data, given that data as plain values. What GitHub itself does (a merge, a refusal, a queue, a review thread, a label event) is proven by a real run on the scratch repository (`bench/README.md`, drills), named in the PR.

Lint: `npm ci --ignore-scripts --prefix tools/deps && npm run lint --prefix tools/deps` (ESLint, correctness rules only: undefined names, a binding read before it is set, a local that hides an import, a test file that does not import `temp.mjs` first).

## Engineering rules

A reviewer finding that enforces one of these names it. These rules bind every contributor, human or agent.

- **No back-compat before 1.0.** Change a record, marker, setting or file format in place. Write no migrations, no code that reads the old form and the new, no upcasters, and no tests that prove old data still reads. An adopter repins to the new release.
- **One regression test per fix.** It tests the fix's decision logic and is the smallest test that fails without the fix. Write no variants, tables of cases, wording or snapshot assertions, source regexes, real sleeps, or child-process end-to-end tests where a unit test of the decision covers the rule.
- **Decisions, not heuristics.** Code decides on structure only: JSON the harness writes, GitHub fields, exit codes, counts; never prose. Never answer a judgement question with a stand-in: a magic number, a fixed wait that decides an outcome, a name or substring match, or a guessed threshold on a model's score. Use an exact check when one answers the question (a trial merge, a hash). Otherwise ask a typed question through the decision model (`docs/ADAPTERS.md`). Policy constants a person owns (budgets, caps, security lists) stay constants.
- **No reflex limits.** A cap on size, concurrency or count names, beside it in the code, the measured cause that makes more of it fail. It goes when that cause is fixed. Fix the mechanism before adding a cap.
- **GitHub is the database.** Objective state lives in GitHub: issues, labels, Pendulum's own marker comments, PRs and checks. A record Pendulum trusts is one Pendulum wrote (`isSelf`). The default path needs no server, store or vendor sign-in. A design that makes another system authoritative is the maintainer's decision, not a PR's.
- **Fix the cause, not one more path.** A fix that adds a branch for one more exit path, caller or timing is a review question: why is this path different? Prefer the change that makes every path go through one decision.
- **Harness parity.** Claude Code, Codex and Copilot are peers. A harness feature is built and tested for all three, or its PR names why one cannot have it.
- **Workflows.** Reference every secret by a fixed name, never by a computed index (`secrets[...]`), which sends every secret to the runner. Per-PR CI stays fast: a PR never adds a CI job, a matrix leg, an operating system, or a step that reruns the suite.
- **Issue metadata.** Every issue filed here, and every issue Pendulum or its skills file anywhere, carries its owner's native issue type (Feature, Bug or Task here) and exactly one of P0, P1, P2: `pendulum file-issue` refuses one without both. Labels never stand in for a type.
- **GitHub paths are proven on scratch.** A change to how Pendulum acts on GitHub names the `bench/drill.mjs` scenario that covers it. A path no scenario covers gets a new one in the same PR.
