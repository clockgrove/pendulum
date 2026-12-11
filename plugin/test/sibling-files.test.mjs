import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { repoOf } from "../scripts/lib/github.mjs";
import { marker, rebaseCost, rebaseCostOf, rebaseLine, rebaseTally, setSelf, setWriters, spendOf, vendorBody } from "../scripts/lib/logic.mjs";
import { TrialCap, clearSteps, forgetFiles, objectiveOfPr, plannedFiles, rebaseWaitReason, recordHead, sendBackSteps as sendBackStepsOf, siblingOrder, siblingRecords, siblingTrials } from "../scripts/lib/overlap.mjs";
import { progressReporter, rebaseExitLine, rebaseNotice } from "../scripts/lib/session.mjs";
import { noAnswer, refusal, stepsOf } from "./fixtures/steps.mjs";
import { markdownTable, rebaseCell, rebasesOf, spendRecords } from "../../bench/lib/objective.mjs";

// #277: Objectives that change the same files ran at once and rebased over each other one merge at a time (one spent
// $18.32 against a median of $8.55, almost all of it rebases). Every rebase's cost is on the issue and in the scorecard.
// #340: holding the start of such an Objective held its whole work stage (an answered Question's pass, a resumed draft)
// for a sibling's review and merge, so hot-file Objectives ran one at a time. They start. #906: each is reviewed when it
// is ready; only a conflicting one's entry to the merge queue, and its rebase, wait for the sibling ahead.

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

test("#277: the plan's Files: lines are its file list; prose and odd entries are not read", () => {
  const plan = ["1. Parser", "   Files: `src/parse.ts`, ./docs/usage.md", "- [ ] **Files:** test/fixtures/env.ts", "The Files mentioned in src/other.ts are not a list.", "Files: /etc/passwd, ../up.md, https://x.test/a, has space.md, src/parse.ts"].join("\n");
  assert.deepEqual(plannedFiles(plan), ["src/parse.ts", "docs/usage.md", "test/fixtures/env.ts"]);
  assert.deepEqual(plannedFiles("no list here"), []);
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

// The dispatcher's sibling decisions (overlap.mjs sendBackSteps, clearSteps) run as steps (steps.mjs), each answered from plain values: the Objectives, their PRs, the siblings' records, and what a
// trial merge of two heads finds. Nothing answers an HTTP request.
setSelf(SELF);
const NOW = Date.parse("2026-12-01T12:00:00Z");
const HOUR = 3600_000;
const sha = (c) => c.repeat(40);
const SHARED3 = ["test/fixtures/env.ts", "docs/commands.md", "src/commands/run.ts"].sort();
/** Objective `n` In review or Running (its state label), with `comments` comments. */
const objective = (n, state, comments = 1) => ({ number: n, labels: ["pendulum:objective", state === "In review" ? "pendulum:in-review" : "pendulum:running"].map((name) => ({ name })), comments });
/** The tick's states by Objective (reconcile's, as the dispatcher hands them on), here as each fixture's `objective` names its own. */
const statusesOf = (issues) => Object.fromEntries(issues.map((i) => [i.number, i.labels.some((l) => l.name === "pendulum:in-review") ? "In review" : "Running"]));
const sendBackSteps = (o, more) => sendBackStepsOf({ statuses: statusesOf([...o.issues, ...o.dirty.map((d) => d.issue)]), ...o }, more);
const openPr = (number, head, more = {}) => ({ number, state: "open", draft: false, mergeable_state: "clean", head: { sha: head }, base: { ref: "main" }, labels: [], ...more });
/** A wait record as rebaseWaitOf reads it: waiting for `on` since `since` (ms). */
const waiting = (on, since, more = {}) => ({ id: 950, on, since, unread: [], released: false, over: false, at: since, ...more });
/** What siblingState says of a sibling: whether it was `sentBack`, why its own review waits. */
const sibling = (more = {}) => ({ rebaseWait: null, sentBack: false, cause: null, ...more });
/** Pendulum's rebase-wait record comment on `n`'s PR (sayRebaseWait's form), waiting for `on` since `sinceMs`. */
const waitRecord = (n, on, sinceMs) => ({ id: 950 + n, user: { login: SELF, type: "Bot" }, body: `${marker(n, "sendback-wait").replace(/ -->$/, "")}:${recordHead({ on, since: sinceMs })}\nPendulum: its rebase waits for #${on}.`, created_at: new Date(sinceMs).toISOString(), updated_at: new Date(sinceMs).toISOString() });

/** Trial merges as plain values: each `[a, b, files]` conflicts in `files` (empty: merges cleanly), or throws an Error given there. Any other pair is unanswered. */
const trialOf = (pairs) => (x, y) => {
  const hit = pairs.find(([a, b]) => (a === x && b === y) || (a === y && b === x));
  if (!hit) throw noAnswer({ check: "trial", head: x, theirs: y });
  if (hit[2] instanceof Error) throw hit[2];
  return { conflict: hit[2].length > 0, files: hit[2] };
};

/**
 * The answer to an overlap step from `w`: `prs` and `siblings` by Objective (each a map or a function of the number),
 * `stuck` (Objectives), `trial(head, theirs)`, `notes` (the issue's comments). An Error answer is the step's refusal; a write is taken, and handed to
 * `w.onWrite`. A step `w` has no answer for fails the test.
 */
const answer = (w) => (s) => {
  const of = (k, key) => {
    const v = w[k];
    if (v === undefined) throw noAnswer(s);
    if (key === undefined) return v;
    if (typeof v === "function") return v(key);
    if (!Object.hasOwn(v, key)) throw noAnswer(s);
    return v[key];
  };
  let v;
  if (s.write) return w.onWrite?.(s);
  if (s.check === "stuck") v = of("stuck").includes(s.issue.number);
  else if (s.check === "trial") return of("trial")(s.head, s.theirs);
  else if (s.read === "pr") v = of("prs", s.n);
  else if (s.read === "sibling") v = of("siblings", s.n);
  else if (s.read === "note") v = of("notes");
  else throw noAnswer(s);
  if (v instanceof Error) throw v;
  return v;
};
const names = (asked) => asked.map((s) => s.read ?? s.write ?? s.check);
const written = (asked, what) => asked.filter((s) => s.write === what);

test("#340: a sibling's records are Pendulum's own or a writer's: a local loop's record counts, a stranger's pasted one does not; sent back means handed to review and a rebase marker since", () => {
  setWriters(REPO, ["kirk"]);
  const dev = { ...waitRecord(7, 6, NOW - 60_000), user: { login: "kirk", type: "User" } };
  const stranger = { ...waitRecord(7, 5, NOW - 60_000), user: { login: "mallory", type: "User" }, author_association: "NONE" };
  assert.equal(siblingRecords([dev], 7).rebaseWait?.on, 6);
  assert.equal(siblingRecords([stranger], 7).rebaseWait, null);
  const own = (body) => ({ id: 1, user: { login: SELF, type: "Bot" }, body });
  const validated = own(`${marker(7, "validated", sha("7"))}\nPendulum: validated.`);
  const rebase = own(`${marker(7, "rebase", sha("7"))}\nPendulum: rebase.`);
  assert.deepEqual([[validated, rebase], [rebase], [validated]].map((c) => siblingRecords(c, 7).sentBack), [true, false, false]);
});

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
  } finally {
    trials.close();
    G.reset();
  }
});

/** A dirty In-review PR the send-back order takes: Objective n with PR 10 + n at `head`, its records. */
const dirtyPr = (n, head, more = {}) => ({ issue: objective(n, "In review"), pr: openPr(10 + n, head, { mergeable_state: "dirty" }), rebaseWait: null, ...more });

test("#366: a conflicting PR that merges cleanly with every sibling ahead of it goes back the same tick; one that conflicts with an In-review sibling ahead waits for it", async () => {
  const h = Object.fromEntries([20, 21, 22, 23, 24].map((n) => [n, sha(String(n % 10))]));
  // #21 and #22 write the registry line; #23 conflicts with main elsewhere and with neither of them; #24 conflicts with
  // #20, which is In review ahead of it (clean, under review), and with nothing else.
  const trial = trialOf([[h[21], h[20], []], [h[22], h[20], []], [h[22], h[21], ["src/registry.ts"]], [h[23], h[20], []], [h[23], h[21], []], [h[23], h[22], []], [h[24], h[20], ["src/m5.ts"]]]);
  const w = { stuck: [], trial, prs: (n) => openPr(10 + n, h[n]), siblings: { 20: sibling(), 21: sibling() } };
  const issues = [20, 21, 22, 23, 24].map((n) => objective(n, "In review"));
  const dirty = [24, 23, 22, 21].map((n) => dirtyPr(n, h[n]));
  const r = await stepsOf(sendBackSteps({ dirty, issues }, { now: NOW }), answer(w));
  assert.deepEqual(r.value.map((d) => [d.issue.number, d.wait?.on ?? null]), [[21, null], [22, 21], [23, null], [24, 20]]);
  assert.deepEqual(r.value.find((d) => d.issue.number === 22).wait, { on: 21, files: ["src/registry.ts"], since: NOW, unread: [], cause: null });
  assert.equal(rebaseWaitReason(r.value[1].wait), "its rebase waits for #21 to merge first: a trial merge of the two heads conflicts in 1 file(s) (`src/registry.ts`)");
  assert.deepEqual(names(r.asked).filter((x) => x === "sibling").length, 2, "a sibling's records are read only for a head that conflicts");
  // A Running sibling ahead holds it only while it rebases a PR that went to review.
  const run = { ...w, siblings: { 20: sibling(), 21: sibling() } };
  const ran = (s21) => stepsOf(sendBackSteps({ dirty: [dirtyPr(22, h[22])], issues: [objective(21, "Running"), objective(22, "In review")] }, { now: NOW }), answer({ ...run, siblings: { 21: s21 } }));
  assert.equal((await ran(sibling())).value[0].wait, null);
  assert.equal((await ran(sibling({ sentBack: true }))).value[0].wait?.on, 21);
  // An In-review sibling ahead holds it; one that merged this tick, will merge nothing soon (stuck), or whose own review
  // waits now does not.
  const two = [objective(21, "In review"), objective(22, "In review")];
  const behind = (more, s21) => stepsOf(sendBackSteps({ dirty: [dirtyPr(22, h[22])], issues: two, ...more }, { now: NOW }), answer({ ...run, siblings: { 21: s21 }, stuck: more.stuck ?? [] }));
  assert.equal((await behind({}, sibling())).value[0].wait?.on, 21, "In review: ahead");
  assert.deepEqual((await behind({ landed: [21] }, sibling())).value[0].wait, null);
  assert.deepEqual((await behind({ stuck: [21] }, sibling())).value[0].wait, null);
  assert.deepEqual((await behind({}, sibling({ cause: "its review waits for a third-party reviewer" }))).value[0].wait, null);
  // The trial merges unread (past the bound, a fetch that failed): the release order alone decides.
  const capped = await stepsOf(sendBackSteps({ dirty, issues }, { now: NOW }), answer({ ...w, trial: () => Promise.reject(new TrialCap("past the bound")) }));
  assert.deepEqual(capped.value.map((d) => [d.issue.number, d.wait?.on ?? null, !!d.wait?.order]), [[21, null, false], [22, 21, true], [23, 22, true], [24, 23, true]]);

});

test("#366: a send-back waits 6 h at most for the sibling ahead: waiting since 7 h ago it goes back, and its record is released", async () => {
  const [h21, h22] = [sha("1"), sha("2")];
  const w = { stuck: [], trial: trialOf([[h22, h21, ["src/registry.ts"]]]), prs: { 21: openPr(31, h21) }, siblings: { 21: sibling() }, notes: [] };
  const issues = [objective(21, "In review"), objective(22, "In review")];
  const send = (since) => stepsOf(sendBackSteps({ dirty: [dirtyPr(22, h22, { rebaseWait: waiting(21, since) })], issues }, { now: NOW }), answer(w));
  // Waiting since an hour ago: it still waits, from that start.
  const young = await send(NOW - HOUR);
  assert.deepEqual([young.value[0].wait?.on, young.value[0].since, young.value[0].gaveUp], [21, NOW - HOUR, false]);
  // Waiting since 7 h ago: it goes back now, with nothing read.
  const late = await send(NOW - 7 * HOUR);
  assert.deepEqual([late.value[0].wait, late.value[0].gaveUp, late.asked], [null, true, []]);
  // The dispatcher releases its record as given up, and clears the issue's note that says it waits.
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "dispatch.mjs"), "utf8");
  assert.match(src, /if \(!dryRun && rebaseWait && !rebaseWait\.released\) await clearRebaseWait\(repo, \{ issue, prNumber: open\.number, record: rebaseWait, how: gaveUp \? "gaveUp" : "sent" \}/);
  const note = { id: 922, user: { login: SELF, type: "Bot" }, body: `${marker(22, "overlap", `rebasewait-21-${(NOW - 7 * HOUR) / 1000}`)}\nPendulum: its rebase waits.` };
  const c = await stepsOf(clearSteps({ issue: objective(22, "In review"), prNumber: 32, record: waiting(21, NOW - 7 * HOUR), how: "gaveUp" }), answer({ notes: [note] }));
  const [record] = written(c.asked, "record");
  assert.deepEqual([record.pr, record.kind], [32, "sendback-wait"]);
  assert.match(recordHead(record.wait), /^21-\d+-released -->$/);
  assert.match(record.text, /stopped waiting for #21 after 6 h, the longest Pendulum holds one for a sibling; it rebases now/);
  assert.deepEqual(written(c.asked, "note").map((s) => [s.kind, s.old.id]), [["cleared", 922]]);
  // A wait that ended with nothing left to rebase is `over`: its bound ends with it.
  const over = await stepsOf(clearSteps({ issue: objective(22, "In review"), prNumber: 32, record: waiting(21, NOW), how: "over" }), answer({ notes: [] }));
  assert.match(recordHead(written(over.asked, "record")[0].wait), /-over -->$/);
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
