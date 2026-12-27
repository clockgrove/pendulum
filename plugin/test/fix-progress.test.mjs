import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decideExit, setSelf } from "../scripts/lib/logic.mjs";
import { PROGRESS_QUESTION, exactJudge, failureChange, linesMatch, openProgressCheck, otherVersionJudges, progressFacts, progressInput, redProgress, touchedBy } from "../scripts/lib/fix-progress.mjs";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { OUTSIDE_RED, validationLoop } from "../scripts/lib/session.mjs";
import { leftBefore, sightingBody, sightingRecord } from "../scripts/lib/shared-reds.mjs";
import { openBaseRuns } from "../scripts/lib/base-runs.mjs";
import { installEnd } from "../scripts/lib/continue.mjs";
import { drive } from "../scripts/lib/steps.mjs";
import { triageSteps } from "../scripts/lib/triage.mjs";

const sig = (id, line = `not ok 1 - ${id}`) => ({ id, line, lines: [line] });
const red = (head, ...jobs) => ({ head, jobs: jobs.map(([name, s = null]) => ({ name, sig: s })) });

test("redProgress: nothing committed is none; the same jobs with the same folded lines is no exact answer; fewer or other failing counts only when the jobs that failed now pass", () => {
  const before = red("a", ["lint", sig("l1")], ["test", sig("t1")]);
  const pass = (r, ...passed) => ({ ...r, passed });
  assert.deepEqual(redProgress(before, red("a", ["test", sig("t1")])), { progress: false, why: "it committed nothing" });
  assert.deepEqual(redProgress(before, pass(red("b", ["build", sig("b1")]), "lint", "test")), { progress: true, why: "the jobs that failed now pass, and a different set fails" });
  assert.deepEqual(redProgress(before, pass(red("b", ["test", sig("t2")]), "lint")), { progress: true, why: "fewer jobs fail, and the ones that stopped failing pass" });
  assert.equal(redProgress(before, red("b", ["test", sig("t1")], ["lint", sig("l1")])), null, "the same folded lines: the model's (linesMatch)");
  // A build break that hides the tests: lint and test did not run, so they did not pass.
  assert.equal(redProgress(before, red("b", ["build", sig("b1")])), null, "a disjoint set whose earlier jobs did not run");
  assert.equal(redProgress(before, pass(red("b", ["build", sig("b1")]), "lint")), null, "one of them passed, the other did not run");
  assert.equal(redProgress(before, red("b", ["test", sig("t2")])), null, "fewer, with lint not run");
  assert.equal(redProgress(before, red("b", ["lint", sig("l1")], ["test", sig("t2")])), null, "the same set, another failure");
  assert.equal(redProgress(before, red("b", ["lint", sig("l1")], ["test", sig("t1")], ["build", sig("b1")])), null, "a superset");
  assert.equal(redProgress(red("a", ["test"]), red("b", ["test"])), null, "no signature matches another");
  assert.equal(redProgress(red("a", ["ci"]), red("b")), null, "nothing comparable left (only roll-ups failed)");
  assert.equal(redProgress(red("", ["test", sig("t1")]), red("", ["test", sig("t2")])), null, "heads unread: the sets decide");
});

test("#1396 redProgress: with the same jobs failing, failure lines gone and none new is progress; every handed line gone for a new one is progress only by a fact (a file the pass changed, or a job the default branch passes); a red seen before is never the facts' to answer", () => {
  const lines = (...ls) => ({ id: ls.join("|"), line: ls[0], lines: ls });
  const overlap = "Error: Web output must not overlap the source pack or artifact";
  const slow = "Error: templates/game-target/test/confrontation.journey.test.ts took 30.1 s, over the 30 s per-file budget";
  // clockgrove#1574: `quality` red with no failure line of its own on both sides, `tests` failing another way after the pass.
  const before = red("a", ["quality", lines()], ["tests", lines(overlap)]);
  const after = (base, ...ls) => ({ head: "b", jobs: [{ name: "quality", sig: lines() }, { name: "tests", sig: lines(...ls), ...(base ? { base } : {}) }] });
  const base = { branch: "main", sha: "c".repeat(40), id: 7, how: "newer" };
  assert.equal(redProgress(before, after(null, slow)), null, "no fact places the new failure: the model's");
  assert.equal(redProgress(before, after(null, slow), [], { touched: ["packages/world-toolchain/vitest.config.ts"] }), null);
  const based = redProgress(before, after(base, slow), [], { touched: ["packages/world-toolchain/vitest.config.ts"] });
  assert.equal(based.progress, true);
  const mine = ["templates/game-target/test/confrontation.journey.test.ts", "README.md"];
  assert.equal(redProgress(before, after(null, slow), [], { touched: mine }).progress, true);
  // Lines gone, none new; and a handed line that stays beside a new one is the model's.
  assert.equal(redProgress(red("a", ["quality", lines()], ["tests", lines(overlap, slow)]), after(base, slow)).progress, true);
  // The bound: a file a red of the stage named before answers nothing by fact again, however its failure now reads.
  assert.equal(redProgress(before, after(base, slow), [red("0", ["quality", lines()], ["tests", lines("Error: test/confrontation.journey.test.ts failed to load")])]), null);
  assert.equal(redProgress(red("a", ["quality", lines()], ["tests", lines(overlap)]), after(base, overlap, slow)), null);
  // The facts as read, which the question carries too.
  const change = failureChange(before, after(null, slow));
  assert.deepEqual(change, { gone: [{ name: "tests", line: overlap }], fresh: [{ name: "tests", line: slow }], stay: 0 });
  assert.deepEqual(touchedBy(change.fresh, [...mine, "other/confrontation.journey.test.ts", "game-target/test/confrontation.journey.test.ts"]), [mine[0], "game-target/test/confrontation.journey.test.ts"], "by the path's trailing parts, never the file name alone");
  assert.equal(progressFacts({ before, after: after({ ...base, files: [], lines: [] }, slow), touched: mine }).split("\n").length, 7);
});

test("the progress question: a verdict at the confidence floor or more decides; no answer leaves it unjudged, Pendulum's or the outage's", async () => {
  const before = red("a", ["test", sig("t1", "not ok 1 - parses the header")]);
  const after = red("b", ["test", sig("t2", "not ok 4 - writes the footer")]);
  const asked = [];
  const check = (answer) => openProgressCheck({ inputs: {}, decider: { name: "fake", decide: async (input, q) => (asked.push({ input, q }), answer) } });
  assert.deepEqual(await check({ verdict: "closer", confidence: 0.9 }).judge({ before, after, diff: " src/a.mjs | 2 +-\n" }), { progress: true, why: "the decision model (perplexity/pplx-decider-v1.2) judged it closer to green at 0.90" });
  assert.equal(asked[0].q, PROGRESS_QUESTION);
  assert.match(asked[0].input, /Before the fix pass:\n<<<BEGIN (\w+)>>>\nFailing: test\n\n--- test: not ok 1 - parses the header/);
  assert.match(asked[0].input, /After the fix pass:\n<<<BEGIN \w+>>>\nFailing: test\n\n--- test: not ok 4 - writes the footer/);
  assert.match(asked[0].input, /own commits \(git log --stat, merges left out\):\n<<<BEGIN \w+>>>\n src\/a\.mjs \| 2 \+-/);
  assert.deepEqual(await check({ verdict: "not_closer", confidence: 0.9 }).judge({ before, after }), { progress: false, why: "the decision model (perplexity/pplx-decider-v1.2) judged it no closer to green at 0.90" });
  assert.deepEqual(await check({ verdict: null, confidence: null, error: "vendor" }).judge({ before, after }), { progress: false, undecided: true, cause: "pendulum", why: "the failing jobs changed without fewer of them failing and the rest passing, and the decision model (perplexity/pplx-decider-v1.2) gave no answer (vendor)" });
  assert.equal((await check({ verdict: null, confidence: null, error: "unavailable" }).judge({ before, after })).cause, "outage");
  const off = openProgressCheck({ inputs: { decisionRoute: "off" } });
  assert.equal(off.off, "route-off");
  // The exact checks never ask.
  asked.length = 0;
  assert.equal((await check({ verdict: "closer", confidence: 0.9 }).judge({ before, after: { ...red("b", ["lint", sig("l1")]), passed: ["test"] } })).why, "the jobs that failed now pass, and a different set fails");
  assert.equal(asked.length, 0);
  assert.doesNotMatch(progressInput({ before, after, diff: null }), /undefined/);
});

test("#1126: a verdict under the floor is no judgement, as no decider or no answer is: progress unknown on a folded-lines match, else undecided and Pendulum's; only not_closer at the floor is the work's", async () => {
  const before = red("a", ["test", sig("t1", "not ok 1 - parses the header")]);
  const changed = red("b", ["test", sig("t2", "not ok 4 - writes the footer")]);
  const same = red("b", ["test", sig("t1", "not ok 1 - parses the header")]);
  const answering = (answer) => openProgressCheck({ inputs: {}, decider: { name: "fake", decide: async () => answer } }).judge;
  const unjudged = { closer: answering({ verdict: "closer", confidence: 0.5 }), notCloser: answering({ verdict: "not_closer", confidence: 0.5 }), unstated: answering({ verdict: "closer", confidence: null }), none: answering({ verdict: null, confidence: null, error: "vendor" }), off: openProgressCheck({ inputs: { decisionRoute: "off" } }).judge, exact: exactJudge };
  const step = async (judge, after) => {
    const j = await judge({ before, after });
    return [j.progress, !!j.unknown, !!j.undecided, j.cause ?? "work"];
  };
  for (const [name, judge] of Object.entries(unjudged)) {
    assert.deepEqual(await step(judge, same), [true, true, false, "pendulum"], `${name}: a folded-lines match goes on`);
    assert.deepEqual(await step(judge, changed), [false, false, true, "pendulum"], `${name}: any other red is undecided`);
  }
  assert.deepEqual(await step(answering({ verdict: "not_closer", confidence: 0.7 }), changed), [false, false, false, "work"]);
  assert.deepEqual(await step(answering({ verdict: "closer", confidence: 0.7 }), same), [true, false, false, "work"]);
});

/**
 * The real validationLoop on the commands route in a git checkout, with a fake Codex whose call n does `steps[n - 1]`:
 * merges a side branch adding its `merge` file (as Pendulum's catch-up merge brings in the default branch's commits),
 * writes its `write` files, deletes its `remove` files and, with `commit`, commits everything (git add -A). `base`: files
 * the first commit holds. `before(git, work)`: a loop of the same stage, with the same `progressCheck` (and so the same
 * seen reds)
 * first, its first red held for the stage's next pass (holdRed), then `before` (that pass's commit). `more`: other
 * arguments of the loop (its triage, its reading of the default branch). Returns the result
 * (or the error it rejected with, as `error`), the earlier loop's result (`held`), the harness calls made and the phase
 * lines.
 */
async function commandsLoop({ commands, steps, progressCheck = null, base = {}, before = null, more = {}, setup = null }) {
  const root = mkdtempSync(join(tmpdir(), "fix-progress-"));
  const work = join(root, "work");
  mkdirSync(work);
  const g = (...args) => execFileSync("git", ["-C", work, ...args], { encoding: "utf8" });
  g("init", "-q", "-b", "main");
  g("config", "user.name", "t");
  g("config", "user.email", "t@example.com");
  for (const [f, c] of Object.entries({ README: "x\n", ...base })) writeFileSync(join(work, f), c);
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  if (setup) setup(work);
  mkdirSync(join(root, "bin"));
  const calls = join(root, "calls");
  const prompts = join(root, "prompts");
  writeFileSync(
    join(root, "bin", "codex"),
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, "x");
fs.appendFileSync(${JSON.stringify(prompts)}, fs.readFileSync(0, "utf8"));
const n = fs.readFileSync(${JSON.stringify(calls)}, "utf8").length;
const step = ${JSON.stringify(steps)}[n - 1] || {};
if (step.merge) {
  const { execFileSync } = require("node:child_process");
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a]);
  git("checkout", "-q", "-b", "side");
  fs.writeFileSync(step.merge, "upstream\\n");
  git("add", "-A");
  git("commit", "-qm", "upstream change");
  git("checkout", "-q", "-");
  git("merge", "-q", "--no-ff", "side", "-m", "catch-up merge");
}
for (const [f, c] of Object.entries(step.write || {})) fs.writeFileSync(f, c);
for (const f of step.remove || []) fs.rmSync(f);
if (step.commit) {
  const { execFileSync } = require("node:child_process");
  execFileSync("git", ["add", "-A"]);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "fix " + n]);
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "t-" + n }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));
`,
    { mode: 0o755 },
  );
  const env = { HOME: process.env.HOME, PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: process.env.TMPDIR, CODEX_HOME: join(root, "codex") };
  const path = process.env.PATH;
  process.env.PATH = env.PATH;
  const phases = [];
  try {
    let error = null;
    const args = { checkout: work, commands, harness: "codex", model: "gpt-6.1-sol", maxUsd: 0, session: { id: null, canResume: false }, taskCard: "card", env, deadlineAt: Date.now() + 120_000, eventsFile: join(root, "events.jsonl"), progressCheck, onPhase: async (l) => phases.push(l), ...more };
    let held = null;
    if (before) {
      held = await validationLoop({ ...args, label: "pre-review-validation", holdRed: () => true });
      before(g, work);
    }
    const result = await validationLoop(args).catch((e) => ((error = e), null));
    let made = 0;
    let asked = "";
    try {
      made = readFileSync(calls, "utf8").length;
      asked = readFileSync(prompts, "utf8");
    } catch {}
    return { result, error, held, calls: made, phases, prompts: asked };
  } finally {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  }
}
// A command that fails with its own TAP line until `file` holds `want` (any content when none), and what it prints.
const needs = (file, want = null) => `serial: test -f ${file}${want ? ` && grep -qx ${want} ${file}` : ""} || { echo "not ok 1 - ${file} is missing its fix: $(cat ${file} 2>/dev/null || echo none)"; exit 1; }`;
const exitOf = (r) => decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: { passes: r.passes, green: false, command: r.command, stalled: r.stalled, stalledCause: r.stalledCause } });

test("validation loop: a fix pass that committed, with the same command failing the same way after it, judged no closer, Blocks naming the red; with no decider the next pass goes on (#399, #964)", async () => {
  const steps = [{ write: { other: "x\n" }, commit: true }, { write: { fixed: "ok\n" }, commit: true }];
  const check = openProgressCheck({ inputs: {}, decider: { name: "fake", decide: async () => ({ verdict: "not_closer", confidence: 0.9 }) } });
  const r = await commandsLoop({ commands: [needs("fixed")], steps, progressCheck: check });
  assert.equal(r.result.green, false);
  assert.equal(r.calls, 1, "no second fix pass");
  const cmd = "test -f fixed || { echo \"not ok 1 - fixed is missing its fix: $(cat fixed 2>/dev/null || echo none)\"; exit 1; }";
  assert.equal(r.result.stalled, `the fix pass before it made no progress: the decision model (${check.model}) judged it no closer to green at 0.90; failing: ${cmd} (${cmd}: not ok 1 - fixed is missing its fix: none)`);
  assert.deepEqual(exitOf(r.result), { exit: "blocked", reason: `validation red on Pendulum's pass 2 (${cmd}): ${r.result.stalled}`, cause: "work" });
  const unjudged = await commandsLoop({ commands: [needs("fixed")], steps });
  assert.deepEqual([unjudged.calls, unjudged.result.green], [2, true], "progress unknown: the second pass runs");
});

test("#1103: an Objective fixing a red the default branch shares keeps its fix passes after a partial fix, and Blocks when they stall: its command, read as the change's own, is never run on the default branch", async () => {
  // The default branch fails the command the same way (the run there and the same-failure check both say so): read
  // against it, the red after the first fix pass would end the stage waiting for the branch this Objective is fixing.
  const onBase = [];
  const baseRuns = openBaseRuns({ checkout: null, branch: "main", head: () => "c".repeat(40), run: async (_, { commands }) => (onBase.push(commands), { results: commands.map((command) => ({ command, ok: false, code: 1, output: "not ok 1 - fixed is missing its fix: none", lines: [] })) }) });
  const t = triageSteps({ inputs: {}, env: {}, repo: { full: "acme/app" }, issue: 1, prNumber: 2, decider: { name: "fake", decide: async (input, q) => (q.name === "red_site" ? { verdict: "in_goal", confidence: 0.9 } : { verdict: "flaky_or_infra", confidence: 0.6 }) } });
  const github = async (s) => (s.read === "files" || s.read === "comments" ? [] : null);
  const triage = { same: async () => ({ same: true, different: false, exact: false, said: "same_failure 0.90" }), commandBase: (a) => drive(t.commandBase(a), github), commandOwn: (c) => drive(t.commandOwn(c), github) };
  const judged = [{ verdict: "closer", confidence: 0.9 }, { verdict: "not_closer", confidence: 0.9 }];
  const check = openProgressCheck({ inputs: {}, decider: { name: "fake", decide: async () => judged.shift() } });
  const r = await commandsLoop({ commands: [needs("fixed")], steps: [{ write: { other: "x\n" }, commit: true }, { write: { more: "x\n" }, commit: true }], progressCheck: check, more: { triage, baseRuns } });
  assert.deepEqual([r.calls, onBase.length, r.result.baseWait ?? null, r.result.passes], [2, 0, null, 3]);
  assert.deepEqual([exitOf(r.result).exit, exitOf(r.result).cause], ["blocked", "work"]);
});

test("#964: a time or dollar cap the fix passes reach while their progress is unknown names why, and the red", () => {
  const progressUnknown = "the same jobs fail with the same folded failure lines, which folded lines cannot tell from another failure, and no decision model can judge it: progress unknown, so the next pass goes on; failing: npm test";
  const capped = (harness) => decideExit({ harness: { ok: true, ...harness }, pr: { exists: true, draft: true, body: "" }, commits: 1 });
  assert.deepEqual(capped({ budgetExceeded: true, progressUnknown }), { exit: "blocked", reason: `dollar cap reached; the fix passes went on with their progress unknown: ${progressUnknown}`, cause: "max-usd" });
  assert.deepEqual(capped({ timedOut: true, progressUnknown }), { exit: "blocked", reason: `time cap reached; the fix passes went on with their progress unknown: ${progressUnknown}`, cause: "work" });
  assert.equal(capped({ timedOut: true }).reason, "time cap reached");
});

test("#701 validation loop: the configured budget command runs after the validation commands on the committed head, and its red goes to the fix pass", async () => {
  const budget = 'test -f trimmed || { echo "not ok 1 - 696 net test lines over the budget of 372"; exit 1; }';
  const inputs = resolveInputs({ env: { PENDULUM_VALIDATION: "true", PENDULUM_BUDGET_COMMAND: budget } });
  const r = await commandsLoop({ commands: inputs.validationRun, steps: [{ write: { trimmed: "ok\n" }, commit: true }] });
  assert.equal(r.calls, 1, "one fix pass, handed the budget command's red");
  assert.match(JSON.stringify(r.result.given), /696 net test lines over the budget of 372/);
  assert.equal(r.result.green, true);
  assert.equal(r.result.passes, 2);
});

test("linesMatch: a red back by its folded lines, the one handed or one seen earlier in the stage, names both and is no exact answer; unsigned jobs match by name (#399)", () => {
  const a = { ...red("1", ["lint", sig("l1")]), at: "pass 1 on 1111111" };
  const b = { ...red("2", ["test", sig("t1")]), at: "pass 2 on 2222222" };
  const again = { ...red("3", ["lint", sig("l1")]), at: "pass 3 on 3333333", passed: ["test"] };
  assert.equal(linesMatch(b, again, [a, b]), "it brought back the folded failure lines of pass 1 on 1111111: lint after the red it was handed (pass 2 on 2222222: test)");
  assert.equal(redProgress(b, again, [a, b]), null);
  assert.deepEqual(redProgress(b, again, []), { progress: true, why: "the jobs that failed now pass, and a different set fails" }, "without the history, a disjoint set");
  assert.deepEqual(redProgress(b, { ...red("3", ["lint", sig("l2")]), passed: ["test"] }, [a, b]).progress, true, "the same job failing another way is not that red");
  assert.ok(linesMatch(b, { ...red("3", ["lint"]), passed: ["test"] }, [red("1", ["lint"]), b]), "unsigned on both sides: matched by name");
  assert.equal(redProgress(b, { ...red("3", ["lint"]), passed: ["test"] }, [a, b]).progress, true, "unsigned against signed: no match");
});

test("#964: two crashes with one message in two files fold alike: never an exact no-progress; the model is asked, and with no decider the next pass goes on", async () => {
  // The signature's class and folds come from the failure lines alone; the file is only in the stack frame (context).
  const crash = (file) => ({ ...sig("c1", "Error: boom"), context: [`    at run (${file}:3:7)`] });
  const before = red("a", ["test", crash("src/a.mjs")]);
  const after = red("b", ["test", crash("src/b.mjs")]);
  assert.equal(redProgress(before, after), null);
  // #1396: with no decision model wired a person sets one; no other version of Pendulum resumes that Block by itself.
  assert.deepEqual([await exactJudge({ before, after }), { undecided: true, cause: "pendulum" }, { undecided: true, cause: "outage" }].map(otherVersionJudges), [false, true, false]);
  assert.deepEqual(await exactJudge({ before, after }), { progress: true, unknown: true, cause: "pendulum", decider: false, why: "the same jobs fail with the same folded failure lines, which folded lines cannot tell from another failure, and no decision model can judge it: progress unknown, so the next pass goes on" });
  const off = openProgressCheck({ inputs: { decisionRoute: "off" } });
  assert.deepEqual([(await off.judge({ before, after })).progress, (await off.judge({ before, after })).unknown], [true, true]);
  const asked = [];
  const check = openProgressCheck({ inputs: {}, decider: { name: "fake", decide: async (input, q) => (asked.push(q), { verdict: "not_closer", confidence: 0.9 }) } });
  assert.equal((await check.judge({ before, after })).progress, false);
  assert.deepEqual(asked, [PROGRESS_QUESTION]);
});

test("validation loop: the stage harness's usage limit in the progress question ends the stage through UsageLimitReached, never as no progress (#399)", async () => {
  // The decision call runs on the stage's own Claude Code, which answers with its usage limit.
  const { USAGE_LIMIT } = await import("../scripts/lib/harness.mjs");
  const bin = mkdtempSync(join(tmpdir(), "limit-claude-"));
  const limitRun = readFileSync(new URL("./fixtures/claude-2.1.323-usage-limit.jsonl", import.meta.url), "utf8");
  writeFileSync(join(bin, "claude"), `#!${process.execPath}\nrequire("node:fs").readFileSync(0);\nprocess.stdout.write(${JSON.stringify(limitRun)});\nprocess.exit(1);\n`, { mode: 0o755 });
  const kept = [];
  const stage = { harness: "claude", model: "m-1", env: { HOME: process.env.HOME, PATH: `${bin}:${process.env.PATH}`, TMPDIR: process.env.TMPDIR, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-dummy" }, record: (x) => kept.push(x) };
  try {
    const steps = ["one", "done"].map((x) => ({ write: { state: `${x}\n` }, commit: true }));
    const r = await commandsLoop({ commands: [needs("state", "done")], steps, progressCheck: openProgressCheck({ inputs: {}, env: {}, stage }) });
    assert.equal(r.result, null, "the loop ended on the limit, with no Block of its own");
    assert.equal(r.error?.code, USAGE_LIMIT, String(r.error?.stack || r.error));
    assert.equal(r.error.refusal.code, "usage_limit_reached");
    assert.match(r.error.message, /^fix-progress check: claude reached/);
    assert.equal(r.calls, 1, "no further fix pass");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("#1223: a red outside the change gets one fix pass, fenced to the Objective's files, in total: it commits nothing, the stage ends waiting for the default branch's head to move, and a later stage on the same red starts none", async () => {
  // Triage reads the failure as in no file the PR changes and no part of the Objective; main's head passes it.
  const triage = { same: async (a, b) => ({ same: a.name === b.name, said: "same_failure 0.9", exact: false }), commandBase: async () => ({ ok: true, why: "", outside: true }), commandOwn: async () => [] };
  const main = "a".repeat(40);
  const baseRuns = { branch: "main", of: async ({ commands }) => ({ sha: main, runs: new Map(commands.map((c) => [c, { ok: true, code: 0, timedOut: false }])), ran: commands, skipped: null }) };
  // The Objective's PR, as plain comments: its sighting, kept as shared-reds.mjs keeps it; no sibling has one.
  const pr = [];
  const sharedReds = {
    share: async ({ failures, branch, sha, same }) => {
      const left = await leftBefore({ issue: 7, prev: sightingRecord(pr, 7), failures, same });
      pr.push({ id: pr.length + 1, body: sightingBody(7, { branch, sha, failures, left }), user: { login: "pendulum[bot]" }, created_at: "2026-12-13T10:00:00Z" });
      return { with: [], said: [], left };
    },
    left: async ({ failures, branch, sha }) => pr.push({ id: pr.length + 1, body: sightingBody(7, { branch, sha, failures, left: true }), user: { login: "pendulum[bot]" }, created_at: "2026-12-13T10:00:00Z" }),
    clear: async () => {},
  };
  setSelf("pendulum[bot]");
  const wait = (command) => ({ branch: "main", sha: main, jobs: [command], codes: { [command]: 1 }, commands: true, outside: true, shared: [] });
  const r = await commandsLoop({ commands: [needs("fixed")], steps: [{}], more: { triage, baseRuns, sharedReds } });
  assert.equal(r.calls, 1, "one fix pass, and no more");
  assert.equal(r.result.stalled, undefined);
  assert.deepEqual(r.result.baseWait, wait(r.result.command));
  // The stage that goes on once main's head moved meets the same red: no fix pass, the same wait.
  const again = await commandsLoop({ commands: [needs("fixed")], steps: [{}], more: { triage, baseRuns, sharedReds } });
  assert.equal(again.calls, 0, "no fix pass");
  assert.deepEqual(again.result.baseWait, wait(again.result.command));
});

test("#1727: a red the default branch's commit does not have is read as outside the change only with that run in the question: one naming a file the change edits gets its fix pass unfenced, though its message proposes an edit in another file", async () => {
  // The check names the file the change edited first, and proposes an edit in a file it did not; main's commit passes it.
  const check = 'test -f fixed || { echo "not ok 1 - cli/run.mjs reads src/tool.mjs: add tool#build to the dependsOn of check in turbo.json"; exit 1; }';
  const baseRuns = { branch: "main", of: async ({ commands }) => ({ sha: "a".repeat(40), runs: new Map(commands.map((c) => [c, { ok: true, code: 0, timedOut: false }])), ran: commands, skipped: null }) };
  // The decision model as measured on the red this was found on: without the default branch's run it reads the failure
  // as the default branch's and in files the change does not touch; here, with that run in its question, as in the change.
  const asked = [];
  const sites = [];
  const site = (input) => (asked.at(-1).base && input.includes(asked.at(-1).base.there) ? "in_change" : "elsewhere");
  const decider = { name: "fake", decide: async (input, q) => (q.name === "red_site" ? { verdict: sites[sites.push(site(input)) - 1], confidence: 0.94 } : { verdict: "base_failure", confidence: 0.7 }) };
  const t = triageSteps({ inputs: {}, env: {}, repo: { full: "acme/app" }, issue: 1, prNumber: 2, decider });
  const github = async (s) => (s.read === "files" ? [{ filename: "cli/run.mjs" }] : s.read === "comments" ? [] : null);
  const triage = { same: async () => ({ same: false, different: true, exact: false, said: "different_failure 0.96" }), commandBase: (a) => (asked.push(a), drive(t.commandBase(a), github)), commandOwn: (c) => drive(t.commandOwn(c), github) };
  const r = await commandsLoop({ commands: [check], steps: [{ write: { fixed: "ok\n" }, commit: true }], more: { triage, baseRuns } });
  assert.deepEqual([sites, r.calls, r.prompts.includes(OUTSIDE_RED), r.result.green], [["elsewhere", "in_change"], 1, false, true]);
});

test("#1411: on a continued stage, an install that still exits non-zero before validation is left as it is, the commands run, and the fix pass gets installEnd's note with their red", async () => {
  const note = installEnd({ ok: false }, { continued: true, command: "exit 1" }).note;
  // A linked package whose shim names a removed worktree: a gap the check finds, which the install cannot repair.
  const setup = (work) => {
    mkdirSync(join(work, "node_modules", "tool", "bin"), { recursive: true });
    mkdirSync(join(work, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(work, "node_modules", "tool", "package.json"), JSON.stringify({ name: "tool", bin: { tool: "bin/tool" } }));
    writeFileSync(join(work, "node_modules", "tool", "bin", "tool"), "#!/usr/bin/env node\n");
    writeFileSync(join(work, "node_modules", ".bin", "tool"), "#!/bin/sh\n# cmd-shim-target=/nonexistent/i9/node_modules/tool/bin/tool\n");
  };
  const base = { ".gitignore": "node_modules\n", "package.json": JSON.stringify({ name: "app", devDependencies: { tool: "1.0.0" } }) };
  const r = await commandsLoop({ commands: [needs("fixed")], steps: [{ write: { fixed: "ok\n" }, commit: true }], base, setup, more: { scratch: { install: "exit 1", continued: true } } });
  assert.equal(r.result.green, true);
  assert.equal(r.prompts.includes(note), true);
});
