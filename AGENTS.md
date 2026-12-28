# Pendulum

A GitHub Action (`action.yml`), a plugin (`plugin/`: skills, agents, task card, scripts, tests) and a bench (`bench/`). `npm test` runs every test and `npm run lint` the correctness lint. CI enforces the mechanical rules (lint, including unused code and exports, and ratchets on function size, hard-coded text matching in code and wording assertions in tests; doc word budgets, the surface list in `docs/SURFACE.md` (a changed name: `node tools/surface.mjs --write`), skill format, vendored libraries, temp-folder hygiene, the per-PR job set). These are the rules it cannot check:

- **The surface is frozen within 1.x.** Any name `docs/SURFACE.md` lists is only added, never renamed or removed; a change that would break one waits for 2.0. Everything else (records, caches, internal formats) changes in place: no migrations, no code that reads the old form and the new, no tests that old data still reads. Size the version to the change: fixes and small additions are patch releases (1.x.y), a substantial change is a minor release (1.x.0).
- **One regression test per fix:** the smallest unit test of the decision that fails without the fix. No case tables or snapshot assertions, and no end-to-end run where a unit test covers the rule.
- **No fake GitHub.** A test never stands a server or a stubbed client in for GitHub's API; it hands the decision GitHub's data as plain values. What GitHub itself does is proven by a `bench/drill.mjs` scenario on a bench repository made for it: a change to how Pendulum acts on GitHub names the scenario that covers it, or adds one.
- **Decide on structure** (harness JSON, GitHub fields, exit codes, counts), never on prose, a magic number, a fixed wait or a name match. Where no exact check answers, ask the decision model (`plugin/scripts/lib/decider.mjs`). Policy constants a person owns stay constants.
- **No reflex limits.** A cap on size, concurrency or count names beside it the measured cause that makes more fail; fix the mechanism first.
- **GitHub is the database.** Objective state lives in issues, labels, Pendulum's own marker comments, PRs and checks; no server, store or local file becomes authoritative.
- **Fix the cause:** prefer one decision every path goes through over a branch for one more path.
- **No shared lists.** A change adds no entry to a file that unrelated changes also add to when the item can carry it itself. A list that must exist is sorted and checked against what it lists.
- **Harness parity.** Claude Code, Codex and Copilot are peers: build and test a harness feature for all three, or say in the PR why one cannot have it.
- **Libraries first.** Use an official SDK or a maintained library before hand-writing protocol or format code; if none fits, say in the PR what you looked at.
- **Docs describe Pendulum as it is now:** no logs, dated narratives or ledgers. File issues with `pendulum file-issue`.
