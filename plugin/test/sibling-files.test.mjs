import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { repoOf } from "../scripts/lib/github.mjs";
import { dropTrialStores } from "../scripts/lib/outbox.mjs";
import { marker, rebaseCost, rebaseCostOf, rebaseLine, rebaseTally, setSelf, spendOf, vendorBody } from "../scripts/lib/logic.mjs";
import { filesKnown, forgetFiles, objectiveOfPr, siblingOrder, siblingTrials } from "../scripts/lib/overlap.mjs";
import { planEdits, planOf, planScope, planWrite } from "../scripts/lib/handoff.mjs";
import { planJsonFiles } from "../scripts/lib/ledger.mjs";
import { progressReporter, rebaseExitLine, rebaseNotice } from "../scripts/lib/session.mjs";
import { markdownTable, rebaseCell, rebasesOf, spendRecords } from "../../bench/lib/objective.mjs";

// #277: Objectives that change the same files ran at once and rebased over each other one merge at a time (one spent
// $18.32 against a median of $8.55, almost all of it rebases). Every rebase's cost is on the issue and in the scorecard.
// #340: holding the start of such an Objective held its whole work stage (an answered Question's pass, a resumed draft)
// for a sibling's review and merge, so hot-file Objectives ran one at a time. They start. #906: each is reviewed when it
// is ready; only its merge, and its rebase, wait in the merge order (merge-order.test.mjs).

const REPO = "acme/app";
const SELF = "pendulum-app[bot]";

/**
 * acme/app on the test's git server (temp.mjs GITHUB_SERVER_URL), where the trial merges fetch from: `main` starts with
 * every file of FILES at LINES lines. `head(tag, edits)` commits on main's first commit, `next(sha, tag, edits)` on
 * `sha`, and `onMain(tag, edits)` on main's head now: each edit `{path: [line, ...]}` writes `tag` over those lines (a
 * path missing starts as LINES lines; `null` deletes the path, `{to, lines}` moves it to `to` and writes there), and the
 * commit is pushed under a ref of its own; each returns its id.
 * `advance(tag, edits)` commits on main and moves main there (another PR merged); `land(sha)` moves main to `sha`, a
 * commit on main's head (the PR merged). Two heads that write different tags over one line conflict there.
 */
const LINES = 30;
const FILES = ["test/fixtures/env.ts", "docs/commands.md", "src/commands/run.ts", "README.md", "src/registry.ts", ...Array.from({ length: 6 }, (_, i) => `src/m${i}.ts`)];
function gitServer() {
  const origin = join(process.env.GITHUB_SERVER_URL, "acme", "app.git");
  const work = mkdtempSync(join(tmpdir(), "work-"));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.test" };
  const git = (...args) => execFileSync("git", ["-C", work, ...args], { encoding: "utf8", env }).trim();
  mkdirSync(dirname(origin), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", origin]);
  git("init", "-q", "-b", "main");
  const lines = (path) => Array.from({ length: LINES }, (_, i) => `${path} ${i}`);
  const put = (path, text) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  for (const f of FILES) put(f, `${lines(f).join("\n")}\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("push", "-q", origin, "main");
  const base = git("rev-parse", "HEAD");
  let main = base;
  let n = 0;
  const commit = (from, tag, changes) => {
    git("checkout", "-q", "--detach", from);
    for (let [path, at] of Object.entries(changes)) {
      // `null`: the file goes; `{to, lines}`: it moves to `to`, then those lines change there.
      if (at === null) {
        git("rm", "-q", path);
        continue;
      }
      if (!Array.isArray(at)) {
        mkdirSync(dirname(join(work, at.to)), { recursive: true });
        git("mv", path, at.to);
        [path, at] = [at.to, at.lines];
      }
      const file = join(work, path);
      const text = existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : lines(path);
      for (const k of at) text[k] = `${tag} ${path} ${k}`;
      put(path, `${text.join("\n")}\n`);
    }
    git("add", "-A");
    git("commit", "-q", "-m", tag);
    const sha = git("rev-parse", "HEAD");
    git("push", "-q", origin, `HEAD:refs/heads/t${n++}`);
    return sha;
  };
  const land = (sha) => {
    git("push", "-q", origin, `+${sha}:refs/heads/main`);
    main = sha;
  };
  return {
    head: (tag, changes) => commit(base, tag, changes),
    next: (sha, tag, changes) => commit(sha, tag, changes),
    onMain: (tag, changes) => commit(main, tag, changes),
    advance: (tag, changes) => land(commit(main, tag, changes)),
    land,
    /** Main back at its first commit (a test that moved it, done). */
    reset: () => land(base),
  };
}
const G = gitServer();
/** Edits of line `k` in each of `paths`. */
const edits = (paths, k) => Object.fromEntries(paths.map((p) => [p, [k]]));

test("#277: an Objective's planned files are its plan.json open items' `files`, as the plan comment records them; the plan's prose is never read", () => {
  setSelf(SELF);
  const item = (id, files, more = {}) => ({ id, text: `do ${id}`, acceptance: [], files, ...more });
  const planJson = JSON.stringify({ items: [item("i1", ["src/parse.ts", "docs/usage.md"]), item("i2", ["test/fixtures/env.ts", "src/parse.ts"]), item("i3", []), item("i4", ["src/shipped.ts"], { done: 40 })], proofs: [] });
  // Prose a model may write about files, a `Files:` line and a table included: none of it is a file list.
  const prose = "## Plan\n1. Parser\n   Files: src/other.ts\n\n| File |\n| --- |\n| src/table.ts |";
  const comment = (body) => ({ id: 1, user: { login: SELF, type: "Bot" }, created_at: "2026-12-14T00:00:00Z", body });
  const posted = planWrite([], 7, planEdits.sync(prose, null, planJson)).body;
  assert.deepEqual(planOf([comment(posted)], 7).files, ["src/parse.ts", "docs/usage.md", "test/fixtures/env.ts"], "an item marked done is delivered; [] names none");
  assert.equal(planOf([comment(posted)], 7).text, prose, "the files line is no part of the plan text");
  assert.deepEqual(planOf([comment(planWrite([], 7, planEdits.sync(prose, null)).body)], 7).files, [], "plan.md alone names no file");
  // A plan.json that does not read keeps what the comment recorded; one that reads replaces it.
  assert.equal(planJsonFiles("{"), null);
  assert.equal(planWrite([comment(posted)], 7, planEdits.sync(prose, null, "{")), null, "nothing to write");
  const empty = JSON.stringify({ items: [item("i1", [])] });
  assert.deepEqual(planOf([comment(planWrite([comment(posted)], 7, planEdits.sync(prose, null, empty)).body)], 7).files, []);
  // What reads them: the overlap joins them with the PR's changed files; the fix-pass fence takes them with the plan it
  // hands, and none when it hands no plan (another text's).
  assert.deepEqual(filesKnown(["src/parse.ts", "README.md"], [comment(posted)], 7), ["src/parse.ts", "README.md", "docs/usage.md", "test/fixtures/env.ts"]);
  assert.equal(filesKnown([], [comment(planWrite([], 7, planEdits.sync(prose, null)).body)], 7), null, "neither: unknown");
  assert.deepEqual(planScope(planOf([comment(posted)], 7), null), { plan: prose, planFiles: ["src/parse.ts", "docs/usage.md", "test/fixtures/env.ts"] });
  assert.deepEqual(planScope(planOf([comment(posted)], 7), { sha256: "another text" }), { plan: null, planFiles: [] });
});

test("#340: siblingOrder starts every pick while slots last, overlap or not, and notes each overlap", () => {
  const siblings = [{ number: 7, state: "In review", files: ["a", "b", "c", "q"] }];
  const r = siblingOrder({
    candidates: [
      { number: 8, files: ["a", "b", "c", "d"] },
      { number: 9, files: null },
      { number: 10, files: ["a", "x", "y"] },
      { number: 11, files: ["x", "y"] },
      { number: 12, files: ["z"] },
    ],
    siblings,
    slots: 4,
  });
  assert.deepEqual(r.ready, [8, 9, 10, 11], "nothing waits at its start: each has work of its own to write");
  assert.deepEqual(r.notes, [
    { number: 8, with: [{ number: 7, shared: ["a", "b", "c"] }] },
    { number: 10, with: [{ number: 7, shared: ["a"] }, { number: 8, shared: ["a"] }] },
    { number: 11, with: [{ number: 10, shared: ["x", "y"] }] },
  ]);
  assert.equal(r.waits, undefined);
});

/** The progress comment's writer (session.mjs progressReporter `writer`): each body written goes to `bodies`. */
const writerTo = (bodies) => ({ write: async (b) => (bodies.push(b), 1), writeNow: async (id, b) => (bodies.push(b), { ok: true }) });

setSelf(SELF);
const SHARED3 = ["test/fixtures/env.ts", "docs/commands.md", "src/commands/run.ts"].sort();

test("#365: a sibling conflict is a trial merge of the two heads: many shared files that merge cleanly conflict in none, one shared file written on the same line conflicts", async () => {
  forgetFiles();
  const trials = siblingTrials(repoOf(REPO), { token: "t" });
  try {
    const ten = [...SHARED3, "README.md", ...FILES.filter((f) => /^src\/m\d\.ts$/.test(f))];
    // #7 writes line 2 of ten files, #8 line 20 of the same ten: every file shared, no conflict.
    const h7 = G.head("seven-wide", edits(ten, 2));
    const wide = G.head("eight-wide", edits(ten, 20));
    assert.deepEqual(await trials.conflicts(wide, h7), { conflict: false, files: [] });
    // #8 shares one of #7's ten files and writes the same line of it: they conflict there.
    const one = G.head("eight-one", { ...edits(["src/one.ts", "src/two.ts", "src/three.ts", "src/four.ts"], 0), "README.md": [2] });
    assert.deepEqual(await trials.conflicts(one, h7), { conflict: true, files: ["README.md"] });
    // The next tick's trials use the copy this process has: no second one is made (#1776).
    const copies = () => readdirSync(tmpdir()).filter((n) => n.startsWith("trial-merge-")).sort();
    const had = copies();
    trials.close();
    forgetFiles();
    const next = siblingTrials(repoOf(REPO), { token: "t" });
    assert.deepEqual(await next.conflicts(one, h7), { conflict: true, files: ["README.md"] });
    assert.deepEqual([had.length, copies()], [1, had]);
    // One broken on disk fails that tick and is made afresh for the next.
    writeFileSync(join(tmpdir(), had[0], "config"), "[");
    next.close();
    forgetFiles();
    await assert.rejects(siblingTrials(repoOf(REPO), { token: "t" }).conflicts(one, h7));
    forgetFiles();
    assert.deepEqual(await siblingTrials(repoOf(REPO), { token: "t" }).conflicts(one, h7), { conflict: true, files: ["README.md"] });
    dropTrialStores();
    assert.deepEqual(copies(), []);
  } finally {
    trials.close();
    G.reset();
  }
});

test("#277: a rebase stage's progress comment carries its rebase line on every route, and the tally and scorecard read it back", async () => {
  const bodies = [];
  // The Actions route: no spend line in the progress comment (its dollars are in the usage artifact).
  const progress = progressReporter(repoOf(REPO), 7, { token: "t" }, { stage: "work", runId: "42", soFar: null, batch: false, writer: writerTo(bodies) });
  progress.rebase({ usd: 1.25, conflict: true });
  await progress(`exit: delivered; usd 1.25; ${rebaseLine({ usd: 1.25, conflict: true, passes: 1 }, { count: 2, usd: 0.5, unknown: 0 })}`);
  const body = bodies.at(-1);
  assert.deepEqual(rebaseCostOf(body), { usd: 1.25, conflict: true });
  assert.doesNotMatch(body, /pendulum:spend/, "no spend line on the Actions route: the daily sum is unchanged");
  assert.match(body, /rebase 3 of this Objective \(a conflict pass\): \$1\.25; all its rebases: \$1\.75/);

  const at = (m) => new Date(Date.UTC(2026, 10, 14, 10, m)).toISOString();
  const own = (b, m) => ({ id: m, user: { login: SELF, type: "Bot" }, body: b, created_at: at(m) });
  const clean = `${marker(7, "progress", "work:41")}\nPendulum work: started.\n<!-- pendulum:rebase-cost {"usd":0,"conflict":false} -->`;
  const pasted = { id: 99, user: { login: "someone", type: "User" }, author_association: "NONE", body: `${marker(7, "progress", "work:9")}\n<!-- pendulum:rebase-cost {"usd":50,"conflict":true} -->`, created_at: at(9) };
  const comments = [own(clean, 1), own(body.startsWith("<!--") ? body : `${marker(7, "progress", "work:42")}\n${body}`, 2), pasted];
  assert.deepEqual(rebaseTally(comments, 7, (c) => c.user.login === SELF), { count: 2, usd: 1.25, unknown: 0, conflicts: 1 });

  const pr = { number: 12, state: "closed", merged_at: at(30), head: { ref: "pendulum/7", sha: "b".repeat(40) }, base: { sha: "c".repeat(40) }, created_at: at(0) };
  const notices = [rebaseNotice(7, { head: { sha: "1".repeat(40) }, base: { ref: "main" }, mergeable_state: "dirty" }, 0), rebaseNotice(7, { head: { sha: "2".repeat(40) }, base: { ref: "main" }, mergeable_state: "dirty" }, 1)];
  assert.match(notices[1], /rebase 2 of at most 5 in 24 h/);
  const collected = {
    repository: REPO,
    issue: { number: 7, title: "x", created_at: at(0), labels: [], state: "closed" },
    issueTimeline: [{ event: "labeled", label: { name: "pendulum:running" }, actor: { login: SELF, type: "Bot" }, created_at: at(0) }],
    issueComments: comments,
    pulls: [pr],
    pullDetails: { 12: { comments: notices.map((b, i) => own(b, 10 + i)), commits: [], timeline: [], reviews: [], reviewComments: [] } },
  };
  const rebases = rebasesOf(collected);
  assert.deepEqual(rebases, { sentBack: 2, stages: 2, usd: 1.25, unknown: 0, conflicts: 1 });
  const row = { issue: 7, exit: "merged", parked: false, walkAway: { value: true, interventions: { asked: 0, unprompted: 0 }, askedOnly: { value: true } }, quality: { status: "pending" }, operator: { minutes: 0 }, cost: { usd: 3, tokens: { input: null }, unit: "usd", basis: "b" }, missing: [], rebases, activity: {} };
  const table = markdownTable([row]);
  assert.match(table.split("\n")[0], /\| Rebases \| Harness \|$/);
  assert.match(table.split("\n")[2], /\| 2, \$1\.25 \|/);
});

test("#277: a rebase's runs of unknown cost go from the end's figure to the tally and the scorecard, and a sandbox rebase counts its sandbox", async () => {
  // As the spend line: a pass with no figure beside a priced one is a run of unknown cost beside the known dollars.
  const one = { usdUnknown: 1, usdUnknownWhy: ["unreported"] };
  assert.deepEqual(rebaseCost({ usd: 1.2, ...one }, { records: [{ usd: 1.2 }, { usd: null }] }), { usd: 1.2, ...one });
  assert.deepEqual(rebaseCost({ usd: null }, { records: [{ usd: null }] }), { usd: null, ...one });
  assert.deepEqual(rebaseCost({ usd: 0 }, { records: [{ usd: null, noRun: true }] }), { usd: 0 });

  const bodies = [];
  const progress = progressReporter(repoOf(REPO), 7, { token: "t" }, { stage: "work", runId: "43", soFar: null, batch: false, writer: writerTo(bodies) });
  const cost = rebaseCost({ usd: 1.2, ...one }, { records: [{ usd: 1.2 }, { usd: null }] });
  const before = `${marker(7, "progress", "work:41")}\nPendulum work: started.\n<!-- pendulum:rebase-cost {"usd":0.5,"conflict":false} -->`;
  const line = await rebaseExitLine(progress, 7, { cost, conflict: true, passes: 2 }, async () => [{ id: 1, user: { login: SELF, type: "Bot" }, body: before }]);
  await progress(`exit: delivered; ${line}`);
  assert.equal(line, "rebase 2 of this Objective (a conflict pass): $1.20 plus 1 run of unknown cost; all its rebases: $1.70 plus 1 run of unknown cost");
  const body = bodies.at(-1);
  assert.deepEqual(rebaseCostOf(body), { usd: 1.2, conflict: true, ...one });

  const at = (m) => new Date(Date.UTC(2026, 10, 14, 10, m)).toISOString();
  const own = (b, m) => ({ id: m, user: { login: SELF, type: "Bot" }, body: b, created_at: at(m) });
  // The sandbox route: the launcher books the sandbox's dollars in a vendor comment keyed as the stage's progress comment.
  const sandbox = own(`${marker(7, "progress", "work:44")}\nPendulum work: started.\n<!-- pendulum:rebase-cost {"usd":0.3,"conflict":false} -->`, 3);
  const vendor = own(`${marker(7, "vendor", "work:44")}\n${vendorBody({ line: "sandbox", vendorUsd: 0.05 })}`, 4);
  const comments = [own(body.startsWith("<!--") ? body : `${marker(7, "progress", "work:43")}\n${body}`, 2), sandbox, vendor];
  assert.deepEqual(rebaseTally(comments, 7, (c) => c.user.login === SELF), { count: 2, usd: 1.55, unknown: 1, conflicts: 1 });

  const collected = { repository: REPO, issue: { number: 7, title: "x", created_at: at(0), labels: [], state: "open" }, issueTimeline: [{ event: "labeled", label: { name: "pendulum:running" }, actor: { login: SELF, type: "Bot" }, created_at: at(0) }], issueComments: comments, pulls: [], pullDetails: {} };
  const rebases = rebasesOf(collected);
  assert.deepEqual(rebases, { sentBack: 0, stages: 2, usd: 1.55, unknown: 1, conflicts: 1 });
  assert.match(rebaseCell(rebases), /^0, \$1\.55 plus 1 run of unknown cost/);
});

test("#277: a sandbox rebase's vendor cost: a reported one adds its dollars, one the vendor did not report is a run of unknown cost, in the tally, the cell and the row's cost", () => {
  const at = (m) => new Date(Date.UTC(2026, 10, 14, 10, m)).toISOString();
  const own = (b, m) => ({ id: m, user: { login: SELF, type: "Bot" }, body: b, created_at: at(m) });
  const stage = (run, m) => own(`${marker(7, "progress", `work:${run}`)}\nPendulum work: started.\n<!-- pendulum:spend {"usd":0.3} -->\n<!-- pendulum:rebase-cost {"usd":0.3,"conflict":false} -->`, m);
  // A sandbox the vendor reported, and one whose usage it did not (stageVendorCost: null), booked as the launcher books them.
  const priced = own(`${marker(7, "vendor", "work:51")}\n${vendorBody({ line: "sandbox", vendorUsd: 0.08 })}`, 2);
  const unpriced = own(`${marker(7, "vendor", "work:52")}\n${vendorBody({ line: "sandbox", vendorUsd: null })}`, 4);
  assert.deepEqual(spendOf(unpriced.body), { usd: 0, unknown: 1 }, "an unreported sandbox adds no dollars to the daily sum and is counted as unknown");
  const mine = (c) => c.user.login === SELF;
  assert.deepEqual(rebaseTally([stage(51, 1), priced], 7, mine), { count: 1, usd: 0.38, unknown: 0, conflicts: 0 });
  assert.deepEqual(rebaseTally([stage(52, 3), unpriced], 7, mine), { count: 1, usd: 0.3, unknown: 1, conflicts: 0 });
  assert.equal(rebaseLine({ usd: 0.1, conflict: false, passes: 1 }, rebaseTally([stage(52, 3), unpriced], 7, mine)), "rebase 2 of this Objective (clean, 1 fix pass(es)): $0.10; all its rebases: $0.40 plus 1 run of unknown cost");

  const comments = [stage(51, 1), priced, stage(52, 3), unpriced];
  const collected = { repository: REPO, issue: { number: 7, title: "x", created_at: at(0), labels: [], state: "open" }, issueTimeline: [{ event: "labeled", label: { name: "pendulum:running" }, actor: { login: SELF, type: "Bot" }, created_at: at(0) }], issueComments: comments, pulls: [], pullDetails: {} };
  const rebases = rebasesOf(collected);
  assert.deepEqual(rebases, { sentBack: 0, stages: 2, usd: 0.68, unknown: 1, conflicts: 0 });
  assert.match(rebaseCell(rebases), /^0, \$0\.68 plus 1 run of unknown cost/);
  // The row's cost reads the same vendor comments: the reported one priced, the unreported one unknown.
  assert.deepEqual(spendRecords(collected).map((r) => r.vendor), [{ usd: 0.08 }, { usd: null, usdUnknown: 1 }]);
});

test("#911 serve: a fork's PR on a pendulum/<n> branch is no Objective's, so serve's reads never take it as the open PR", () => {
  const head = (full) => ({ head: { ref: "pendulum/12", repo: { full_name: full } } });
  assert.deepEqual([objectiveOfPr(head("o/r"), "o/r"), objectiveOfPr(head("fork/r"), "o/r")], [12, 0]);
});
