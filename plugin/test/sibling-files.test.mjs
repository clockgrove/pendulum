import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { repoOf } from "../scripts/lib/github.mjs";
import { marker, rebaseCost, rebaseCostOf, rebaseLine, rebaseTally, setSelf, setWriters, spendOf, vendorBody } from "../scripts/lib/logic.mjs";
import { TrialCap, aheadVerdict, clearSteps, forgetFiles, holdSteps, keyOf, plannedFiles, rebaseWaitReason, recordHead, resumeSteps as resumeStepsOf, sendBackSteps as sendBackStepsOf, siblingOrder, siblingRecords, siblingTrials, waitReason } from "../scripts/lib/overlap.mjs";
import { progressReporter, rebaseExitLine, rebaseNotice } from "../scripts/lib/session.mjs";
import { noAnswer, refusal, stepsOf } from "./fixtures/steps.mjs";
import { markdownTable, rebaseCell, rebasesOf, spendRecords } from "../../bench/lib/objective.mjs";

// #277: Objectives that change the same files ran at once and rebased over each other one merge at a time (one spent
// $18.32 against a median of $8.55, almost all of it rebases). Every rebase's cost is on the issue and in the scorecard.
// #340: holding the start of such an Objective held its whole work stage (an answered Question's pass, a resumed draft)
// for a sibling's review and merge, so hot-file Objectives ran one at a time. They start; the hand-off to review waits.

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

// The hand-off's and the dispatcher's sibling decisions (overlap.mjs holdSteps, resumeSteps, sendBackSteps, clearSteps)
// run as steps (steps.mjs), each answered from plain values: the Objectives, their PRs, the siblings' records, and what a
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
const resumeSteps = (o, more) => resumeStepsOf({ statuses: statusesOf([...o.issues, o.issue]), ...o }, more);
const sendBackSteps = (o, more) => sendBackStepsOf({ statuses: statusesOf([...o.issues, ...o.dirty.map((d) => d.issue)]), ...o }, more);
const openPr = (number, head, more = {}) => ({ number, state: "open", draft: false, mergeable_state: "clean", head: { sha: head }, base: { ref: "main" }, labels: [], ...more });
/** A wait record as reviewWaitOf reads it: waiting for `on` since `since` (ms). */
const waiting = (on, since, more = {}) => ({ id: 950, on, since, unread: [], released: false, over: false, at: since, ...more });
/** What siblingState says of a sibling: its hand-off's `record`, whether it was `sentBack`, why its own review waits. */
const sibling = (record = null, more = {}) => ({ record, rebaseWait: null, sentBack: false, cause: null, ...more });
/** Pendulum's review-wait record comment on `n`'s PR (reviewHold's form), waiting for `on` since `sinceMs`. */
const holdRecord = (n, on, sinceMs, released = false) => ({ id: 950 + n, user: { login: SELF, type: "Bot" }, body: `${marker(n, "review-wait").replace(/ -->$/, "")}:${recordHead({ on, since: sinceMs, released })}\nPendulum: its review waits for #${on}.`, created_at: new Date(sinceMs).toISOString(), updated_at: new Date(sinceMs).toISOString() });
/** Pendulum's overlap note on issue `n` that it waits for `on` since `sinceMs`. */
const waitsComment = (n, on, sinceMs) => ({ id: 900 + n, user: { login: SELF, type: "Bot" }, body: `${marker(n, "overlap", `waits-${on}-${Math.floor(sinceMs / 1000)}`)}\nPendulum: this Objective waits for #${on}.`, created_at: new Date(sinceMs).toISOString() });

/** Trial merges as plain values: each `[a, b, files]` conflicts in `files` (empty: merges cleanly), or throws an Error given there. Any other pair is unanswered. */
const trialOf = (pairs) => (x, y) => {
  const hit = pairs.find(([a, b]) => (a === x && b === y) || (a === y && b === x));
  if (!hit) throw noAnswer({ check: "trial", head: x, theirs: y });
  if (hit[2] instanceof Error) throw hit[2];
  return { conflict: hit[2].length > 0, files: hit[2] };
};

/**
 * The answer to an overlap step from `w`: `issues` by label, `comments` (the PR's own), `self` (its issue), `prs` and
 * `siblings` by Objective (each a map or a function of the number), `stuck` (Objectives), `trial(head, theirs)`,
 * `labelledAt`, `notes` (the issue's comments). An Error answer is the step's refusal; a write is taken, and handed to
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
  // The open Objectives with their states from facts: the fixture lists them by the state each one's facts give.
  else if (s.read === "objectives") v = w.issues instanceof Error ? w.issues : [...(w.issues["pendulum:in-review"] || []).map((issue) => ({ issue, state: "In review" })), ...(w.issues["pendulum:running"] || []).map((issue) => ({ issue, state: "Running" }))];
  else if (s.read === "comments") v = of("comments");
  else if (s.read === "issue") v = of("self");
  else if (s.read === "pr") v = of("prs", s.n);
  else if (s.read === "sibling") v = of("siblings", s.n);
  else if (s.read === "labelledAt") v = of("labelledAt");
  else if (s.read === "note") v = of("notes");
  else throw noAnswer(s);
  if (v instanceof Error) throw v;
  return v;
};
const names = (asked) => asked.map((s) => s.read ?? s.write ?? s.check);
const written = (asked, what) => asked.filter((s) => s.write === what);

test("#340: the work stage's hand-off waits, unlabelled, while a sibling it overlaps heavily is ahead of it: a record on the PR, a note on the issue; a Running sibling, a later waiter, or no auto_merge holds nothing", async () => {
  const [H7, H8] = [sha("7"), sha("8")];
  const pr8 = openPr(13, H8);
  // #7 In review with PR #12 under review; #8 Running, its hand-off of PR #13; their heads conflict in the three hot files.
  const base = { issues: { "pendulum:in-review": [objective(7, "In review")], "pendulum:running": [objective(8, "Running")] }, comments: [], self: objective(8, "Running"), prs: { 7: openPr(12, H7) }, stuck: [], trial: trialOf([[H8, H7, SHARED3]]), siblings: { 7: sibling() }, notes: [] };
  const hold = (w, more = {}) => stepsOf(holdSteps({ issue: 8, pr: pr8, autoMerge: true, ...more }, { now: NOW }), answer({ ...base, ...w }));
  const r = await hold({});
  assert.deepEqual(r.value, { on: 7, files: SHARED3, cause: null, unread: [] });
  assert.equal(waitReason(r.value), "its review waits for #7 to merge: a trial merge of the two heads conflicts in 3 file(s) (`docs/commands.md`, `src/commands/run.ts`, `test/fixtures/env.ts`)");
  // The record on the PR first, then the note on the issue; no review label (the worker labels only what is not held).
  assert.deepEqual(names(r.asked), ["objectives", "comments", "issue", "stuck", "pr", "trial", "sibling", "record", "note", "note"]);
  const [record] = written(r.asked, "record");
  assert.deepEqual([record.n, record.pr, record.kind, record.wait], [8, 13, "review-wait", { on: 7, since: NOW, unread: [] }]);
  assert.equal(recordHead(record.wait), `7-${NOW / 1000} -->`);
  const [note] = written(r.asked, "note");
  assert.equal(note.kind, `waits-7-${NOW / 1000}`);
  assert.match(note.text, /PR #13 is ready, and its review waits for #7 to merge: a trial merge of the two heads conflicts in 3 file\(s\) \(`docs\/commands\.md`, `src\/commands\/run\.ts`, `test\/fixtures\/env\.ts`\)\..*after 6 h of waiting at most since its first wait.*sends it back for its rebase when it conflicts/);

  // #7 Running its work stage (no record: not handed off yet): the first to hand off goes first.
  const running = { issues: { "pendulum:in-review": [], "pendulum:running": [objective(7, "Running"), objective(8, "Running")] } };
  const v = await hold(running);
  assert.equal(v.value, null);
  assert.deepEqual(written(v.asked, "record"), []);
  // #7 Running the rebase that follows its own wait (its record released): it is ahead.
  assert.equal((await hold({ ...running, siblings: { 7: sibling(waiting(6, NOW - HOUR, { released: true })) } })).value?.on, 7);

  // #7 waits itself (for #6), from earlier: it is ahead, and the note says why it holds.
  const chain = { siblings: { 7: sibling(waiting(6, NOW - 60_000)) } };
  const c = await hold(chain);
  assert.equal(c.value?.cause, "it waits for #6 itself");
  assert.match(written(c.asked, "note")[0].text, /waits for #7 to merge \(it waits for #6 itself\)/);
  // #8 waited before (its own record, released, from two hours ago): it keeps that start, so #7, waiting since a minute
  // ago, comes after it in the release order and does not hold it.
  const before = [holdRecord(8, 5, NOW - 2 * HOUR, true)];
  const e = await hold({ ...chain, comments: before });
  assert.equal(e.value, null);
  assert.deepEqual(written(e.asked, "record"), []);
  // Held again, it keeps its first wait start (the bound is per Objective); past the bound a new episode starts.
  assert.equal(written((await hold({ comments: before })).asked, "record")[0].wait.since, NOW - 2 * HOUR);
  assert.equal(written((await hold({ comments: [holdRecord(8, 5, NOW - 7 * HOUR, true)] })).asked, "record")[0].wait.since, NOW);

  // The rebase that follows #8's own wait (its record released) goes to review: it is next. So does the rebase of a PR
  // handed to review before, and a reviewed head Pendulum rebased, with nothing read.
  const next = await hold({ comments: [holdRecord(8, 7, NOW - 60_000, true)] }, { rebaseMode: true });
  assert.deepEqual([next.value, names(next.asked)], [null, ["objectives", "comments"]]);
  const handed = { id: 708, user: { login: SELF, type: "Bot" }, body: `${marker(8, "validated", H8)}\nPendulum: validated.` };
  assert.deepEqual(names((await hold({ comments: [handed] }, { rebaseMode: true })).asked), ["objectives", "comments"]);
  assert.equal((await hold({ comments: [handed] })).value?.on, 7, "a first hand-off with that marker still waits");
  assert.deepEqual((await hold({}, { rebaseMode: true, reviewed: true })).asked, []);
  // Without auto_merge a person merges In-review PRs, as long as they take: nothing waits, nothing is read. Nor with
  // sibling_hold off.
  assert.deepEqual((await hold({}, { autoMerge: false })).asked, []);
  assert.deepEqual((await hold({}, { hold: false })).asked, []);
  // No other Objective In review or Running: nothing more is read.
  assert.deepEqual(names((await hold({ issues: { "pendulum:in-review": [], "pendulum:running": [objective(8, "Running")] } })).asked), ["objectives"]);
  // A sibling that will merge nothing soon (stuck), or whose PR is a draft, is not ahead.
  assert.equal((await hold({ stuck: [7] })).value, null);
  assert.equal((await hold({ prs: { 7: openPr(12, H7, { draft: true }) } })).value, null);
  // A read that fails holds nothing: the review goes on, as without siblings.
  const failed = await hold({ siblings: { 7: refusal(502) } });
  assert.deepEqual([failed.value, written(failed.asked, "record")], [null, []]);

  // The worker hands off through reviewHold with its rebase state, and labels only what it does not hold.
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "worker.mjs"), "utf8");
  assert.match(src, /const held = await reviewHold\(repo, \{ issue, pr, head: outbox\?\.expected\(\) \|\| pr\.head\?\.sha, autoMerge: inputs\.autoMerge, hold: inputs\.siblingHold, objectiveLabel: inputs\.objectiveLabel, rebaseMode, reviewed, waitMaxMs: inputs\.siblingWaitMs \}, token, \{ log \}\);\n\s*if \(held\) decision\.reason = [^\n]*\n\s*else await exitStep\(decision, "the review label could not be applied[^\n]*addLabels\(repo, pr\.number, \[REVIEW_LABEL\], token\)\);/);
});

test("#340: a sibling's records are Pendulum's own or a writer's: a local loop's record counts, a stranger's pasted one does not; sent back means handed to review and a rebase marker since", () => {
  setWriters(REPO, ["kirk"]);
  const dev = { ...holdRecord(7, 6, NOW - 60_000), user: { login: "kirk", type: "User" } };
  const stranger = { ...holdRecord(7, 5, NOW - 60_000), user: { login: "mallory", type: "User" }, author_association: "NONE" };
  assert.equal(siblingRecords([dev], 7).record?.on, 6);
  assert.equal(siblingRecords([stranger], 7).record, null);
  const own = (body) => ({ id: 1, user: { login: SELF, type: "Bot" }, body });
  const validated = own(`${marker(7, "validated", sha("7"))}\nPendulum: validated.`);
  const rebase = own(`${marker(7, "rebase", sha("7"))}\nPendulum: rebase.`);
  assert.deepEqual([[validated, rebase], [rebase], [validated]].map((c) => siblingRecords(c, 7).sentBack), [true, false, false]);
  // Whose review waits now (a third-party reviewer, an account label) is never ahead; a waiting record later in the release order is not either.
  const s = objective(7, "In review");
  assert.equal(aheadVerdict({ sibling: s, state: "In review", cause: "its review waits for one account label", key: keyOf(NOW, objective(8, "Running")) }), false);
  assert.equal(aheadVerdict({ sibling: s, record: waiting(6, NOW), state: "In review", key: keyOf(NOW - 1, objective(8, "Running")) }), false);
  assert.equal(aheadVerdict({ sibling: s, record: waiting(6, NOW - 1), state: "Running", key: keyOf(NOW, objective(8, "Running")) }), false);
  // A Running sibling with no record is ahead only while it rebases a PR it handed to review before (sent back).
  assert.deepEqual([true, false].map((sentBack) => aheadVerdict({ sibling: s, state: "Running", sentBack, key: keyOf(NOW, objective(8, "Running")) })), [true, false]);
});

test("#340: three hand-offs waiting on one sibling that conflict once it merges each rebase exactly once: one goes per merge, the oldest wait first, and none is sent back while the one ahead rebases", async () => {
  const t0 = NOW - 3 * HOUR;
  const heads = { 8: sha("8"), 9: sha("9"), 10: sha("a") };
  const prOf = { 8: 13, 9: 14, 10: 15 };
  // #10 waited first, then #8, then #9: the release order is #10, #8, #9, whatever their numbers.
  const since = { 10: t0, 8: t0 + 60_000, 9: t0 + 120_000 };
  // Each head writes the three hot files: every two of them conflict.
  const trial = trialOf([[heads[8], heads[9], SHARED3], [heads[8], heads[10], SHARED3], [heads[9], heads[10], SHARED3]]);
  // What GitHub holds: each Objective's state, its PR's mergeable state and its review-wait record (the steps' writes set it).
  const state = { 8: "In review", 9: "In review", 10: "In review" };
  const dirty = { 8: true, 9: true, 10: true };
  const records = Object.fromEntries([8, 9, 10].map((n) => [n, waiting(7, since[n])]));
  const issues = () => Object.keys(state).map((n) => objective(Number(n), state[n]));
  const w = { labelledAt: null, stuck: [], trial, notes: [], prs: (n) => openPr(prOf[n], heads[n], { mergeable_state: dirty[n] ? "dirty" : "clean" }), siblings: (n) => sibling(records[n]), onWrite: (s) => s.write === "record" && (records[s.n] = { ...records[s.n], ...s.wait, released: !!s.wait.released }) };
  // One tick: each waiting hand-off is settled (resumeSteps); those that rebase go to the send-back order (sendBackSteps).
  const rebased = { 8: 0, 9: 0, 10: 0 };
  const tick = async () => {
    const out = {};
    for (const n of Object.keys(records).map(Number).filter((n) => !records[n].released)) {
      const r = await stepsOf(resumeSteps({ issue: objective(n, state[n]), pr: w.prs(n), wait: records[n], issues: issues() }, { now: NOW }), answer(w));
      out[n] = r.value?.waiting ? "waits" : r.value;
    }
    const back = Object.keys(out).filter((n) => out[n] === "rebase").map(Number);
    const order = await stepsOf(sendBackSteps({ dirty: back.map((n) => ({ issue: objective(n, state[n]), pr: w.prs(n), reviewWait: records[n], rebaseWait: null })), issues: issues(), held: new Set(Object.keys(out).filter((n) => out[n] === "waits").map(Number)), released: new Set(back) }, { now: NOW }), answer(w));
    assert.deepEqual(order.asked, [], "no hand-off still waiting is read for the send-back order");
    const sent = order.value.filter((d) => !d.wait).map((d) => d.issue.number);
    for (const n of sent) rebased[n] += 1;
    return { sent, held: Object.keys(out).filter((n) => out[n] === "waits").map(Number) };
  };
  for (const n of [10, 8, 9]) {
    // #7 (then each earlier one) merged: the first in order goes back for its rebase; the others wait.
    const others = Object.keys(state).map(Number).filter((x) => x !== n);
    assert.deepEqual(await tick(), { sent: [n], held: others }, `after a merge, #${n} goes`);
    // While it rebases (Running, its record released) the others still wait: none is sent back beside it.
    state[n] = "Running";
    assert.deepEqual(await tick(), { sent: [], held: others });
    // Its rebase goes to review; in review it is still ahead.
    [state[n], dirty[n]] = ["In review", false];
    assert.deepEqual(await tick(), { sent: [], held: others });
    // It merges: every PR still open conflicts again.
    delete state[n];
    delete records[n];
    for (const x of others) dirty[x] = true;
  }
  assert.deepEqual(rebased, { 8: 1, 9: 1, 10: 1 }, "each rebased exactly once");
});

test("#365: the hold is a trial merge of the two heads: many shared files that merge cleanly hold nothing, one shared file that conflicts holds", async () => {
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
    // The hand-off decides on those merges: the clean one holds nothing, the one conflict holds it.
    const w = { issues: { "pendulum:in-review": [objective(7, "In review")], "pendulum:running": [objective(8, "Running")] }, comments: [], self: objective(8, "Running"), prs: { 7: openPr(12, h7) }, stuck: [], trial: (a, b) => trials.conflicts(a, b), siblings: { 7: sibling() }, notes: [] };
    const clean = await stepsOf(holdSteps({ issue: 8, pr: openPr(13, wide), autoMerge: true }, { now: NOW }), answer(w));
    assert.deepEqual([clean.value, written(clean.asked, "record")], [null, []]);
    const held = await stepsOf(holdSteps({ issue: 8, pr: openPr(13, one), autoMerge: true }, { now: NOW }), answer(w));
    assert.deepEqual(held.value, { on: 7, files: ["README.md"], cause: null, unread: [] });
  } finally {
    trials.close();
    G.reset();
  }
});

/** A dirty In-review PR the send-back order takes: Objective n with PR 10 + n at `head`, its records. */
const dirtyPr = (n, head, more = {}) => ({ issue: objective(n, "In review"), pr: openPr(10 + n, head, { mergeable_state: "dirty" }), reviewWait: null, rebaseWait: null, ...more });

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
  // A Running sibling ahead holds it only while it rebases a PR that went to review; a waiting hand-off's never.
  const run = { ...w, siblings: { 20: sibling(), 21: sibling() } };
  const ran = (s21) => stepsOf(sendBackSteps({ dirty: [dirtyPr(22, h[22])], issues: [objective(21, "Running"), objective(22, "In review")] }, { now: NOW }), answer({ ...run, siblings: { 21: s21 } }));
  assert.equal((await ran(sibling())).value[0].wait, null);
  assert.equal((await ran(sibling(null, { sentBack: true }))).value[0].wait?.on, 21);
  assert.equal((await stepsOf(sendBackSteps({ dirty: [dirtyPr(22, h[22])], issues: [objective(21, "In review"), objective(22, "In review")] }, { now: NOW }), answer({ ...run, siblings: { 21: sibling(waiting(6, NOW)) } }))).value[0].wait, null);
  // A sibling ahead whose hand-off this tick released holds it; one that merged this tick, will merge nothing soon
  // (stuck), or whose own review waits now does not.
  const two = [objective(21, "In review"), objective(22, "In review")];
  const behind = (more, s21 = sibling(waiting(6, NOW))) => stepsOf(sendBackSteps({ dirty: [dirtyPr(22, h[22])], issues: two, ...more }, { now: NOW }), answer({ ...run, siblings: { 21: s21 }, stuck: more.stuck ?? [] }));
  assert.equal((await behind({ released: new Set([21]) })).value[0].wait?.on, 21);
  assert.equal((await behind({}, sibling())).value[0].wait?.on, 21, "In review with no record: ahead");
  assert.deepEqual((await behind({ landed: [21] }, sibling())).value[0].wait, null);
  assert.deepEqual((await behind({ stuck: [21] }, sibling())).value[0].wait, null);
  assert.deepEqual((await behind({}, sibling(null, { cause: "its review waits for a third-party reviewer" }))).value[0].wait, null);
  // The trial merges unread (past the bound, a fetch that failed): the release order alone decides.
  const capped = await stepsOf(sendBackSteps({ dirty, issues }, { now: NOW }), answer({ ...w, trial: () => Promise.reject(new TrialCap("past the bound")) }));
  assert.deepEqual(capped.value.map((d) => [d.issue.number, d.wait?.on ?? null, !!d.wait?.order]), [[21, null, false], [22, 21, true], [23, 22, true], [24, 23, true]]);

  // Without auto_merge a person merges, in an order of their own: each conflicting PR goes back at once, as before.
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "dispatch.mjs"), "utf8");
  assert.match(src, /if \(d\.action === "send back" && inputs\.autoMerge\) \{\n\s*dirty\.push\(\{ issue, pr, open, recent, already, reviewWait, rebaseWait \}\);/);
  assert.match(src, /deferSendBack: !!inputs\.autoMerge,/);
  assert.match(readFileSync(join(import.meta.dirname, "..", "scripts", "lib", "act.mjs"), "utf8"), /if \(ctx\.deferSendBack\) return \{ \.\.\.out, dirty: true \};\n\s*if \(!ctx\.rebase\?\.already && prData\) await prComment\(repo, facts\.pr\.number, rebaseNotice\(/);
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
  const over = await stepsOf(clearSteps({ issue: objective(22, "In review"), prNumber: 32, record: waiting(21, NOW), how: "over" }), answer({ notes: [waitsComment(22, 21, NOW)] }));
  assert.match(recordHead(written(over.asked, "record")[0].wait), /-over -->$/);
  assert.deepEqual(written(over.asked, "note"), [], "a note that says its review waits is not the rebase's to clear");
});

test("#340: a hand-off waits 6 h at most from its first wait, then its review goes on beside the sibling and the note says why; two that wait on each other go in the release order, never both held", async () => {
  const [H7, H8] = [sha("7"), sha("8")];
  const long = NOW - 7 * HOUR;
  const issues = [objective(7, "In review"), objective(8, "In review")];
  const r = await stepsOf(resumeSteps({ issue: objective(8, "In review"), pr: openPr(13, H8), wait: waiting(7, long), issues }, { now: NOW }), answer({ labelledAt: null, notes: [waitsComment(8, 7, long)] }));
  assert.equal(r.value, "released");
  // The review label goes on before the record is released; no sibling is read past the bound.
  assert.deepEqual(names(r.asked), ["labelledAt", "unlabel", "label", "record", "note", "note"]);
  assert.equal(written(r.asked, "record")[0].wait.released, true);
  assert.match(written(r.asked, "note")[0].text, /stopped waiting for #7 after 6 h, the longest Pendulum holds a review for a sibling; its review goes on beside it/);

  // #7 and #8 both In review, each recorded waiting for the other (two hand-offs in one moment): #8 waited first, so it goes.
  const since = NOW - 60_000;
  const records = { 7: waiting(8, since), 8: waiting(7, since - 1000) };
  const w = { labelledAt: null, stuck: [], trial: trialOf([[H7, H8, SHARED3]]), notes: [], prs: { 7: openPr(12, H7), 8: openPr(13, H8) }, siblings: (n) => sibling(records[n]), onWrite: (s) => s.write === "record" && (records[s.n] = { ...records[s.n], ...s.wait }) };
  const resume = (n) => stepsOf(resumeSteps({ issue: objective(n, "In review"), pr: w.prs[n], wait: records[n], issues }, { now: NOW }), answer(w));
  assert.equal((await resume(7)).value?.waiting?.on, 8);
  assert.equal((await resume(8)).value, "released");
  // The next tick #8 is In review with its label: #7 still waits for it.
  assert.equal((await resume(7)).value?.waiting?.on, 8);
  // #8's issue had no note that it waits: none is cleared.
  assert.deepEqual(names((await stepsOf(resumeSteps({ issue: objective(8, "In review"), pr: w.prs[8], wait: waiting(7, since), issues: [] }, { now: NOW }), answer(w))).asked), ["labelledAt", "unlabel", "label", "record", "note"]);
  // Without auto_merge, or with sibling_hold off, nothing waits: no sibling is read and its review goes on.
  for (const more of [{ autoMerge: false }, { hold: false }]) assert.deepEqual(names((await stepsOf(resumeSteps({ issue: objective(7, "In review"), pr: w.prs[7], wait: records[7], issues, ...more }, { now: NOW }), answer(w))).asked).slice(0, 2), ["labelledAt", "unlabel"]);
  // The trial merges unread this tick: it still waits, and the next tick decides.
  assert.equal((await stepsOf(resumeSteps({ issue: objective(7, "In review"), pr: w.prs[7], wait: waiting(8, since), issues }, { now: NOW }), answer({ ...w, trial: () => Promise.reject(new TrialCap("past the bound")) }))).value, "deferred");
  // The review label went on after the record (a person, or a review resumed): released, handled as any In-review PR.
  const stale = await stepsOf(resumeSteps({ issue: objective(7, "In review"), pr: w.prs[7], wait: waiting(8, since), issues }, { now: NOW }), answer({ labelledAt: new Date(NOW).toISOString() }));
  assert.deepEqual([stale.value, names(stale.asked)], ["stale", ["labelledAt", "record"]]);
  // A PR back to a draft (a stop, a Block): its record goes, no label.
  const draft = await stepsOf(resumeSteps({ issue: objective(7, "In review"), pr: openPr(12, H7, { draft: true }), wait: waiting(8, since), issues }, { now: NOW }), answer({}));
  assert.deepEqual([draft.value, draft.asked], ["draft", [{ write: "delete", id: 950 }]]);
});

test("#439: a waiting hand-off whose sibling merges in the same tick is decided on its PR as read after that merge: one that conflicts by then goes back for its rebase, not to review", async () => {
  const since = NOW - HOUR;
  // #7's PR merged this tick (landed): #8's PR conflicts with the default branch now.
  const r = await stepsOf(resumeSteps({ issue: objective(8, "In review"), pr: openPr(13, sha("8"), { mergeable_state: "dirty" }), wait: waiting(7, since), issues: [objective(7, "In review"), objective(8, "In review")], landed: [7] }, { now: NOW }), answer({ labelledAt: null, notes: [waitsComment(8, 7, since)] }));
  assert.equal(r.value, "rebase");
  assert.deepEqual(names(r.asked), ["labelledAt", "record", "note", "note"], "no review label on a head that conflicts with the default branch");
  const [record] = written(r.asked, "record");
  assert.deepEqual([record.wait.released, record.text], [true, "Pendulum: this PR's wait for #7 is over; it rebases, then goes to review."]);
  assert.equal(written(r.asked, "note")[0].text, "Pendulum: this Objective no longer waits for #7: no sibling ahead of it conflicts with it now.");
  // One GitHub has not worked out yet is decided the next tick.
  assert.equal((await stepsOf(resumeSteps({ issue: objective(8, "In review"), pr: openPr(13, sha("8"), { mergeable_state: "unknown" }), wait: waiting(7, since), issues: [], landed: [7] }, { now: NOW }), answer({ labelledAt: null }))).value, "unsettled");
});

test("#277: a rebase stage's progress comment carries its rebase line on every route, and the tally and scorecard read it back", async () => {
  const bodies = [];
  // The Actions route: no spend line in the progress comment (its dollars are in the usage artifact).
  const progress = progressReporter(repoOf(REPO), 7, { token: "t" }, { stage: "work", runId: "42", soFar: null, writer: writerTo(bodies) });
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
  const progress = progressReporter(repoOf(REPO), 7, { token: "t" }, { stage: "work", runId: "43", soFar: null, writer: writerTo(bodies) });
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
