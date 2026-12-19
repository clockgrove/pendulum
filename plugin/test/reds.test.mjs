import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decideExit, setSelf } from "../scripts/lib/logic.mjs";
import { allOnBase, baseEvidence, baseFailureReason, branchRun, evidenceText, intermittentOnBase, lastGreenHead, leadJobs, baseMatch, placeJobs, probeJobs, rollUp, rollupSuites, sameKeptOut } from "../scripts/lib/reds.mjs";
import { baseWaitRead, jobEvidence } from "../scripts/lib/base-wait.mjs";
import { failureLead, unchangedBlock } from "../scripts/lib/session.mjs";
import { failureSignature } from "../scripts/lib/triage.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const fixture = (name) => readFileSync(new URL(`./fixtures/red-logs/${name}`, import.meta.url), "utf8");

test("lastGreenHead: the newest validated marker Pendulum itself wrote on the PR", () => {
  setSelf("pendulum-app[bot]");
  const c = (login, sha, at) => ({ user: { login }, created_at: at, body: `<!-- pendulum:7:validated:${sha} -->\nPendulum: validation green` });
  assert.equal(lastGreenHead([c("pendulum-app[bot]", A, "2026-11-08T01:00:00Z"), c("pendulum-app[bot]", B, "2026-11-08T02:00:00Z")], 7), B);
  assert.equal(lastGreenHead([c("pendulum-app[bot]", A, "2026-11-08T01:00:00Z"), c("stranger", B, "2026-11-08T02:00:00Z")], 7), A, "anyone can paste a marker");
  assert.equal(lastGreenHead([c("pendulum-app[bot]", A, "2026-11-08T01:00:00Z")], 8), null, "another Objective's marker");
  assert.equal(lastGreenHead([], 7), null);
  setSelf(null);
});

// The base-failure rule (baseMatch) on a same-failure check's answers, each base run's given as a plain value.
const STEP = "Run npm test";
const answered = (answer) => ({ run: { conclusion: "failure" }, side: { answer } });
const byAnswer = async (_job, side) => side.answer;
const steadyOnBase = async (runs) => (await baseMatch({ name: "test", step: STEP }, runs, byAnswer)).base;

test("baseMatch: the base's newest run of the job and at least one more fail the same way; one red run is not enough", async () => {
  const same = answered({ same: true, different: false, exact: false, said: "same_failure 0.90" });
  const other = answered({ same: false, different: true, exact: false, said: "different_failure 0.90" });
  const green = { run: { conclusion: "success" } };
  assert.equal(await steadyOnBase([same, same]), true);
  assert.equal(await steadyOnBase([same, green, same]), true);
  assert.equal(await steadyOnBase([same]), false, "one red run on the base (a flake, an outage) hands nothing back");
  assert.equal(await steadyOnBase([same, green, green]), false);
  assert.equal(await steadyOnBase([green, same, same]), false, "the base's newest run is green: fixed there");
  assert.equal(await steadyOnBase([other, other]), false, "red on the base for another reason");
  assert.equal(await steadyOnBase([]), false);
});

test("#964 baseMatch by structure alone (no decider): another failed step is another failure; the same one, equal signatures and all, is unjudged, never another failure; kept out by triage, the fix pass goes first", async () => {
  const sig = failureSignature("test", fixture("node-test-assert.txt"));
  const red = (step) => ({ run: { conclusion: "failure" }, step, sig });
  const open = await baseMatch({ name: "test", step: STEP, sig }, [red(STEP), red(STEP)]);
  assert.deepEqual([open.base, open.undecided?.undecided, open.undecided?.cause], [false, true, "pendulum"]);
  const other = await baseMatch({ name: "test", step: STEP, sig }, [red("Run lint"), red("Run lint")]);
  assert.deepEqual([other.base, other.undecided, other.said], [false, null, "another failed step (Run npm test, Run lint)"]);
  const kept = await baseMatch({ name: "test", step: STEP, sig }, [red(STEP), red(STEP)], sameKeptOut);
  assert.deepEqual([kept.base, kept.undecided], [false, null]);
});

test("rollUp: a required check is left out of the base question only when its workflow says it needs another failing job, whatever its log prints", () => {
  const run = (id, name, started_at, completed_at) => ({ id, name, suite: 9, started_at, completed_at });
  const test1 = run(2, "test", "2026-11-08T10:00:00Z", "2026-11-08T10:05:00Z");
  const ci = run(1, "ci", "2026-11-08T10:05:10Z", "2026-11-08T10:05:20Z");
  const yml = (needs) => `jobs:\n  test:\n    steps: [{ run: x }]\n  ci:\n${needs ? "    needs: [test]\n    if: always()\n" : ""}    steps: [{ run: x }]\n`;
  assert.equal(rollUp(ci, [ci, test1], ["ci"], yml(true)), true, "a roll-up that printed a failure line of its own is still one");
  assert.equal(rollUp(ci, [ci, test1], ["ci"], yml(false)), false, "a required job queued behind a failing one needs none of them");
  assert.equal(rollUp(ci, [ci, test1], ["ci"], ""), false, "needs not known: asked like any job");
  assert.equal(rollUp(test1, [ci, test1], ["ci", "test"], yml(true)), false, "a job that ran before the others failed gathers none");
});

test("base evidence is information for the fix pass, never an instruction", () => {
  const sig = failureSignature("test", fixture("mocha-math.txt"));
  const ran = (sha, f) => ({ sha, run: { conclusion: "failure" }, sig: failureSignature("test", fixture(f)) });
  const green = { sha: A, run: { conclusion: "success" } };
  assert.equal(baseEvidence([green, green]), null);
  const ev = baseEvidence([green, ran(B, "mocha-invoice.txt"), ran(A, "mocha-invoice.txt")]);
  assert.deepEqual({ sha: ev.sha, red: ev.red, of: ev.of }, { sha: B, red: 2, of: 3 });
  const text = evidenceText({ branch: "main", job: "test", evidence: ev, lines: sig.lines });
  assert.match(text, /^main@bbbbbbb's latest runs of test are also red \(2 of 3\) with these failure lines:\n {4}1\) totals the invoice with tax/);
  assert.match(text, /Compare with this run's failure lines:\n {4}1\) adds/);
  assert.doesNotMatch(text, /not yours|leave it|do not fix|ignore/i);
});

test("a red is handed back only when every failing job is a steady base failure", () => {
  const job = (name, base) => ({ name, sig: { id: `${name}-sig`.padEnd(12, "0").slice(0, 12) }, base: base ? { sha: B, said: "same_failure 0.90" } : null });
  const both = { branch: "main", jobs: [job("unit", true), job("lint", true)] };
  assert.equal(allOnBase(both), true);
  assert.equal(allOnBase({ branch: "main", jobs: [job("unit", true), job("lint", false)] }), false, "one job is the change's: the fix pass runs");
  assert.equal(allOnBase({ jobs: [] }), false);
  assert.equal(allOnBase(null), false);
  const reason = baseFailureReason(both);
  assert.match(reason, /^base failure: unit, lint fail the same way on main@bbbbbbb \(.+\); not this change$/);
  const d = decideExit({ harness: { ok: true }, pr: { exists: true, draft: false, body: "" }, commits: 1, validation: { passes: 1, green: false, baseFailure: reason } });
  // With no wait given for it, the Block is Pendulum's: a red read as the default branch's is never the work's (#1103).
  assert.deepEqual([d.exit, d.cause], ["blocked", "pendulum"]);
  assert.match(decideExit({ harness: { ok: true }, pr: { exists: true, draft: false, body: "" }, commits: 1, validation: { passes: 2, green: false } }).reason, /^validation red after Pendulum's second pass/);
});

test("leadJobs: every red required check first and named, even when an optional job failed first; one with no line says so (#280)", () => {
  const j = (name, line, more = {}) => ({ name, sig: { line, lines: line ? [line] : [] }, required: false, aggregate: false, suite: 1, ...more });
  const lead = failureLead(leadJobs([j("e2e", "e2e broke", { suite: 2 }), j("build", "", { required: true }), j("unit", "unit broke", { required: true })]));
  assert.deepEqual(lead.split("\n"), ["--- build (required check): no failure line found in its log", "--- unit (required check): unit broke", "--- e2e (not required): e2e broke"]);
  assert.deepEqual(leadJobs([j("e2e", ""), j("unit", "", { required: true })]), [], "no failure line anywhere: the Block quotes the tail");
  // A roll-up whose gathered jobs are known: a gathered job may fail without failing the run, so it is quoted last.
  const rollup = j("ci", "", { required: true, aggregate: true, gathers: ["a", "b"] });
  const out = leadJobs([j("a", "a broke", { coe: true }), j("b", "b broke", { coe: false }), rollup]);
  assert.deepEqual(out.map((x) => x.name), ["ci (required check), from b", "a (not required: continue-on-error)"]);
  const onlyFinder = leadJobs([j("a", "a broke", { coe: true }), j("ci", "", { required: true, aggregate: true, gathers: ["a"] })]);
  assert.equal(onlyFinder[0].name, "ci (required check), from a (continue-on-error)", "the only failing job it gathers is said to be one that may fail");
  // A known set that holds no failing job with a failure line explains nothing: the roll-up's run's jobs, none called not required.
  const stale = leadJobs([j("b", "b broke"), j("a", ""), j("ci", "", { required: true, aggregate: true, gathers: ["a", "gone"] })]);
  assert.deepEqual(stale.map((x) => x.name), ["ci (required check), from b"]);
  // A required check that printed its own failure still counts the jobs it needs: they are never called not required.
  const own = leadJobs([j("unit", "unit broke", { coe: false }), j("lint", "lint broke", { coe: false }), j("ci", "ci broke", { required: true, gathers: ["unit"] })]);
  assert.deepEqual(own.map((x) => x.name), ["ci (required check)", "unit", "lint (not required)"]);
  // Jobs of the same name in another workflow's run are not the roll-up's.
  const twoRuns = leadJobs([j("test", "other run's test broke", { suite: 2, coe: false }), j("test", "this run's test broke", { coe: null }), j("ci", "", { required: true, aggregate: true, gathers: ["test"] })]);
  assert.deepEqual(twoRuns.map((x) => `${x.name}: ${x.line}`), ["ci (required check), from test: this run's test broke", "test (not required): other run's test broke"]);
});

// A roll-up `ci` (the one required check) needs `check` and the `test` matrix; the macOS and Windows legs are finders
// that may fail without failing the run, and `reuse` is required by nothing.
const ROLLUP_YML = `on: pull_request
jobs:
  check:
    runs-on: ubuntu-26.04
    steps:
      - run: pnpm check
  test:
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-26.04, macos-26, windows-2025]
    runs-on: \${{ matrix.os }}
    continue-on-error: \${{ matrix.os != 'ubuntu-26.04' }}
    steps:
      - run: pnpm test
  ci:
    needs: [check, test]
    if: always()
    runs-on: ubuntu-26.04
    steps:
      - run: test "\${{ needs.test.result }}" = success
  reuse:
    runs-on: ubuntu-26.04
    steps:
      - uses: fsfe/reuse-action@v6
`;

test("rollupSuites and placeJobs: a red required roll-up's run is placed by its workflow file, so its Block leads with the job it needs that cannot fail without failing the run (#280)", () => {
  const j = (id, name, line, more = {}) => ({ id, name, sig: { line, lines: line ? [line] : [] }, required: false, aggregate: false, suite: 9, ...more });
  // GitHub lists the Windows leg first, as on the post-mortem's red.
  const jobs = () => [j(51, "test (windows-2025)", "C:\\tmp\\x is not a POSIX path"), j(52, "test (macos-26)", "the cache key differs on APFS"), j(53, "test (ubuntu-26.04)", "the manifest lists 3 assets, expected 4"), j(54, "reuse", "2 files have no licence"), j(55, "ci", "", { required: true, aggregate: true })];
  const red = jobs();
  assert.deepEqual(rollupSuites(red), [9]);
  assert.deepEqual(rollupSuites(red.filter((x) => x.required)), [], "a run of required jobs alone needs no file");
  assert.deepEqual(rollupSuites([...red.slice(0, 4), { ...red[4], suite: null }]), [], "a check with no suite cannot be placed");
  placeJobs(red, ROLLUP_YML);
  assert.deepEqual(red.map((x) => x.coe), [true, true, false, false, false]);
  assert.deepEqual(red.find((x) => x.name === "ci").gathers, ["test (windows-2025)", "test (macos-26)", "test (ubuntu-26.04)"], "the failing jobs it needs; reuse is not one");
  assert.equal(red[0].gathers, undefined, "only a required job gathers");
  const lead = failureLead(leadJobs(red)).split("\n").filter((l) => l.startsWith("--- "));
  assert.equal(lead[0], "--- ci (required check), from test (ubuntu-26.04): the manifest lists 3 assets, expected 4", lead.join("\n"));
  assert.ok(lead.includes("--- test (macos-26) (not required: continue-on-error): the cache key differs on APFS"), lead.join("\n"));
  assert.ok(lead.includes("--- reuse (not required): 2 files have no licence"), "a job the roll-up does not need is no required check's");
  // An unread file places nothing: every job of the run may count, none called not required.
  const unread = placeJobs(jobs(), "");
  assert.deepEqual(unread.map((x) => [x.coe, x.gathers ?? null]), [[null, null], [null, null], [null, null], [null, null], [null, null]]);
});

test("a red the default branch's commit both passed and failed, or that a run for another ref made, is never waited on (#1474)", async () => {
  // The default branch's head as GitHub lists it: the merge queue's run passed the job, and its rerun failed it.
  const run = (id, conclusion, completed_at) => ({ id, name: "ci", status: "completed", conclusion, completed_at, check_suite: { id: 9 } });
  const wait = { branch: "main", sha: A, jobs: ["ci"] };
  const read = (runs, own) => baseWaitRead(wait, [{ job: "ci", ...jobEvidence("ci", [A], new Map([[A, runs]])), own }], { tip: A, lookback: 1 });
  assert.equal(read([run(1, "success", "2026-12-19T18:22:56Z"), run(2, "failure", "2026-12-19T19:24:45Z")], true).resume, "reread", "intermittent: the wait ends and the review reads the red again");
  assert.equal(read([run(2, "failure", "2026-12-19T19:24:45Z")], true).waiting, true, "red alone, in the branch's own run: the wait stands");
  assert.equal(read([run(2, "failure", "2026-12-19T19:24:45Z")], branchRun({ head_branch: "gh-readonly-queue/main/pr-32-abc" }, "main", { full: "o/r" })).resume, "reread", "the merge queue's run is not made for main again");
  // The stage: such a job is no base failure, so the red is the flake path's, not a base wait.
  const detail = { branch: "main", truncated: false, jobs: [{ name: "ci", base: null, intermittent: { branch: "main", sha: A, passed: 1, failed: 2 } }] };
  assert.deepEqual([allOnBase(detail), intermittentOnBase(detail)], [false, ["ci"]]);
  // A fix pass that changed nothing on such a red: Pendulum's Block, the fact in its reason, never the work's.
  const block = unchangedBlock({ sha: B, red: true, intermittent: "ci: main@aaaaaaa fails it the same way and also passes it." }, "--- ci: timed out");
  assert.deepEqual([block.cause, block.reason.includes("main@aaaaaaa fails it the same way")], ["pendulum", true]);
  // A head that already shows the job mixed is never rerun for it: a rerun that passed would hide the reading.
  let reruns = 0;
  await probeJobs({ jobs: [{ name: "ci", base: null, headMixed: true }], branch: "main", fresh: async () => ((reruns += 1), null) });
  assert.equal(reruns, 0);
});
