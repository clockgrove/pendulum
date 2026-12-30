// #1206, #1595: a conflicted update is one Pendulum-owned transaction (update.mjs resolveMerge). Pendulum merges in its
// mirror and puts the checkout on a draft with git's markers in the conflicted files; a scripted "harness" then does one
// thing in the checkout; Pendulum builds the merge from what it chose and checks exact facts. Real git throughout
// (fixtures/outbox.mjs), Pendulum's own commit hook installed in the checkout, and the default branch also changing a
// protected path (.github/workflows/ci.yml): the case that made the agent's own merge commit impossible.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { test } from "node:test";
import { acceptMerge } from "../scripts/lib/accept-merge.mjs";
import { installDeps, stageRegeneration } from "../scripts/lib/checkout.mjs";
import { configureGit, mergesSince, reviewScope, sinceReview } from "../scripts/lib/session.mjs";
import { redProgress } from "../scripts/lib/fix-progress.mjs";
import { QUESTION_CAUSE, decideExit, pushRefusal, setupPaths, unpushedRef, workflowScopeReason } from "../scripts/lib/logic.mjs";
import { logName } from "../scripts/lib/inputs.mjs";
import { RETRY } from "../scripts/lib/github.mjs";
import { exitFromOut } from "../scripts/lib/handoff.mjs";
import { adviceSaid, conflictUpdate, droppedRedoBlock, exitSince, pushUpdate, redOnUpdate, resolveMerge, sameFailedChecks, updateToTested } from "../scripts/lib/update.mjs";
import { SAFETY_MERGE, answerApplied, resolutionBrief, reviewerPrompt } from "../scripts/review.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

const RESOLVED = "a\nbranch\nmain\nc\n";

/**
 * A branch and a default branch that conflict in `files` (each: line 2, "branch" against "main"); the branch also adds
 * added.txt, and the default branch adds a line to other.txt and the workflow file. The checkout is on Pendulum's draft.
 * `base(r)` adds to the first commit; `before(r)` runs in the checkout before it is put on the draft.
 */
async function conflicted({ files = ["doc.txt"], outbox = {}, base = () => {}, before = () => {} } = {}) {
  const r = repos();
  for (const f of files) r.put(r.work, f, "a\nb\nc\n");
  r.put(r.work, "other.txt", "x\n");
  base(r);
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  for (const f of files) r.put(r.work, f, "a\nbranch\nc\n");
  r.put(r.work, "added.txt", "the branch adds it\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  for (const f of files) r.put(r.other, f, "a\nmain\nc\n");
  r.put(r.other, "other.txt", "x\nmain's line\n");
  r.put(r.other, ".github/workflows/ci.yml", "on: push\n");
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const env = { ...process.env, ...quiet };
  const box = await open(r, outbox);
  await configureGit(r.work, { login: "w", id: 1, protectedList: [".github/"], credentialHelper: null, env });
  const up = await box.update({ name: "pendulum", email: "p@p" });
  assert.equal(up.sha, null, "the merge conflicts");
  const draft = up.draft;
  assert.deepEqual(draft.conflicts, files);
  before(r);
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  // The harness's git, with the checkout's own identity and hook.
  const git = (...a) => execFileSync("git", ["-C", r.work, ...a], { encoding: "utf8", env: { ...env, GIT_EDITOR: "true" }, stdio: "pipe" }).trim();
  const resolve = (f = files[0]) => writeFileSync(join(r.work, f), RESOLVED);
  return { r, box, draft, git, resolve, from: draft.from, onto: draft.onto };
}

/**
 * resolveMerge on `t`'s draft: `pass(t)` is the conflict pass, `next(t)` the one more pass a failed fact gets; then
 * Pendulum's push. `asked`: how many passes ran after the first; `briefs`: what each pass was handed.
 */
async function settle(t, pass, next = async () => {}, more = {}) {
  const briefs = [];
  const run = async (brief) => {
    briefs.push(brief);
    await (briefs.length === 1 ? pass : next)(t);
    return { ok: true };
  };
  const why = await resolveMerge({ outbox: t.box, draft: t.draft, branch: "pendulum/1", defaultBranch: "main", run, ...more });
  const pushed = why ? false : await t.box.push();
  const head = t.r.run(t.r.origin, "rev-parse", "pendulum/1");
  return { why, asked: briefs.length - 1, briefs, pushed, head, show: (f) => t.r.run(t.r.origin, "show", `${head}:${f}`) };
}
/** resolveMerge on a draft whose pass already ran (the working tree is as it left it). */
const built = (box, draft) => resolveMerge({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", first: null, more: () => false });

/** Delivered: GitHub's branch is a merge of `from` and `onto` holding the resolution and both sides' other changes. */
function delivered(t, s) {
  assert.equal(s.why, "", s.why);
  assert.equal(s.pushed, true, t.box.error);
  assert.deepEqual(t.r.run(t.r.origin, "rev-list", "--parents", "-n", "1", s.head).split(" ").slice(1), [t.from, t.onto]);
  assert.equal(s.show("doc.txt"), RESOLVED.trim());
  assert.equal(s.show("added.txt"), "the branch adds it");
  assert.equal(s.show("other.txt"), "x\nmain's line");
  assert.equal(s.show(".github/workflows/ci.yml"), "on: push");
}

test("#1595: conflict markers left in the merge stop the push: one more pass is told the files, then a Block names them, with the branch as it was", async () => {
  const t = await conflicted({ files: ["doc.txt", "two.txt"] });
  const s = await settle(t, async ({ resolve }) => resolve("doc.txt"));
  assert.equal(s.asked, 1, "one more pass first");
  assert.ok(s.briefs[1].includes("two.txt") && s.why.includes("two.txt"), s.why);
  assert.deepEqual([s.pushed, s.head], [false, t.from], "the branch on GitHub is as it was");
  assert.deepEqual((await t.box.result(t.draft)).marked, ["two.txt"], "the resolved file is not named");
  // The one more pass that resolves the rest delivers.
  const again = await conflicted({ files: ["doc.txt", "two.txt"] });
  delivered(again, await settle(again, async ({ resolve }) => resolve("doc.txt"), async ({ resolve }) => resolve("two.txt")));
});

test("#1595: a commit without both parents is no merge of the draft, whatever its tree holds", async () => {
  const t = await conflicted();
  t.resolve();
  const merged = await t.box.result(t.draft);
  assert.deepEqual([merged.marked, merged.guarded, merged.beside], [[], [], []]);
  // The same tree as an ordinary commit on the merge: its only parent is neither the branch's head nor main's.
  t.r.put(t.r.work, "more.txt", "more\n");
  t.git("commit", "-q", "-m", "on top");
  const facts = await t.box.facts(t.draft);
  assert.ok(facts.problem && !facts.sha, JSON.stringify(facts));
});

test("#1206 T4, T5, T6: resolved and left unstaged, staged, or committed through Pendulum's hook: one tree, a merge of the branch and main", async () => {
  const trees = [];
  for (const how of ["unstaged", "staged", "committed"]) {
    const t = await conflicted();
    const s = await settle(t, async ({ git, resolve }) => {
      resolve();
      if (how === "staged" || how === "committed") git("add", "doc.txt");
      if (how === "committed") git("commit", "-q", "-m", "resolve");
    });
    delivered(t, s);
    assert.equal(s.asked, 0);
    assert.equal(t.git("symbolic-ref", "HEAD"), "refs/heads/pendulum/1", "the checkout is back on the Objective's branch");
    trees.push(t.r.run(t.r.origin, "rev-parse", `${s.head}^{tree}`));
  }
  assert.equal(new Set(trees).size, 1, "the same tree whatever the pass did with git");
});

test("#1595: a file both sides added under one number is renumbered, with the index that lists it corrected, and goes through on the exact checks alone", async () => {
  const r = repos();
  const journal = (...names) => names.map((n) => `${n}\n`).join("");
  r.put(r.work, "migrations/0001.sql", "create table a (id int);\n");
  r.put(r.work, "migrations/journal.txt", journal("0001 init"));
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "migrations/0002.sql", "create table tags (id int);\n");
  r.put(r.work, "migrations/journal.txt", journal("0001 init", "0002 tags"));
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "migrations/0002.sql", "create table users (id int);\n");
  r.put(r.other, "migrations/journal.txt", journal("0001 init", "0002 users"));
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const { draft } = await box.update({ name: "pendulum", email: "p@p" });
  assert.deepEqual([draft.conflicts, draft.settled], [["migrations/0002.sql"], ["migrations/journal.txt"]], "git's finer merge lists both under 0002: only the pass can correct it");
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  // The pass: the default branch's migration stays where it is, the branch's takes the next number in a new file, and
  // the journal lists both in order.
  let passes = 0;
  const run = async () => {
    passes += 1;
    writeFileSync(join(r.work, "migrations/0002.sql"), "create table users (id int);\n");
    r.put(r.work, "migrations/0003.sql", "create table tags (id int);\n");
    writeFileSync(join(r.work, "migrations/journal.txt"), journal("0001 init", "0002 users", "0003 tags"));
    return { ok: true };
  };
  assert.equal(await resolveMerge({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", run }), "");
  assert.equal(await box.push(), true, box.error);
  assert.equal(passes, 1, "no second pass, and no question of any model: resolveMerge is given none to ask");
  const show = (f) => r.run(r.origin, "show", `pendulum/1:migrations/${f}`);
  assert.deepEqual([show("0002.sql"), show("0003.sql"), `${show("journal.txt")}\n`], ["create table users (id int);", "create table tags (id int);", journal("0001 init", "0002 users", "0003 tags")]);
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", "pendulum/1").split(" ").slice(1), [draft.from, draft.onto]);
});

test("#1595: the merge holds what the pass chose, its changes to tracked files and the new files it staged, and nothing else the checkout holds; the pass is told once of the new files it left unstaged", async () => {
  // In the base: a CRLF blob under `eol=lf` and a submodule not checked out, which neither side touches.
  const t = await conflicted({
    base: (r) => {
      r.put(r.work, ".gitattributes", "*.md text eol=lf\n");
      writeFileSync(join(r.work, "win.md"), "l1\r\nl2\r\n");
      const blob = r.run(r.work, "hash-object", "-w", "--no-filters", "win.md");
      r.run(r.work, "update-index", "--add", "--cacheinfo", `100644,${blob},win.md`);
      r.put(r.work, ".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ../x\n');
      r.run(r.work, "update-index", "--add", "--cacheinfo", `160000,${r.run(r.work, "rev-parse", "HEAD")},sub`);
    },
    // What a setup or an earlier pass left in the checkout.
    before: (r) => writeFileSync(join(r.work, ".env"), "TOKEN=not-for-the-pr\n"),
  });
  const { r } = t;
  const entry = (rev, f) => r.run(r.origin, "ls-tree", rev, "--", f);
  const s = await settle(t, async ({ git, resolve }) => {
    resolve();
    // Chosen: a new file staged, a tracked file moved with git, another made executable.
    r.put(r.work, "new.txt", "the merge needs it\n");
    git("mv", "other.txt", "moved.txt");
    chmodSync(join(r.work, "added.txt"), 0o755);
    // Not chosen: test output, a nested clone, an untracked file at a protected path.
    mkdirSync(join(r.work, "coverage"));
    writeFileSync(join(r.work, "coverage/lcov.info"), "cov\n");
    execFileSync("git", ["clone", "-q", r.origin, join(r.work, "scratch-clone")], { env: { ...process.env, ...quiet } });
    writeFileSync(join(r.work, ".github/extra.yml"), "x\n");
  });
  assert.deepEqual([s.why, s.pushed, s.asked], ["", true, 1], t.box.error);
  const left = [".github/extra.yml", "coverage/lcov.info", "scratch-clone/"];
  assert.ok(s.briefs[1].includes(adviceSaid({ unstaged: left })), s.briefs[1]);
  assert.deepEqual(r.run(r.origin, "ls-tree", "-r", "--name-only", s.head).split("\n"), [".gitattributes", ".github/workflows/ci.yml", ".gitmodules", "added.txt", "app.txt", "doc.txt", "moved.txt", "new.txt", "sub", "win.md"]);
  assert.equal(entry(s.head, "added.txt").split(" ")[0], "100755");
  assert.deepEqual([entry(s.head, "win.md"), entry(s.head, "sub")], [entry(t.from, "win.md"), entry(t.from, "sub")], "a file neither side nor the pass touched is as it was, bytes and mode");
});

test("#1595: a reset to one side is said to the pass once, and a separator line left alone stops the push", async () => {
  const t = await conflicted();
  const s = await settle(t, async ({ git }) => git("reset", "-q", "--hard", t.from), async ({ git, resolve }) => (git("checkout", "-q", t.draft.sha, "--", "."), resolve()));
  assert.ok(s.briefs[1].includes(adviceSaid({ oneSided: "branch" })), s.briefs[1]);
  delivered(t, s);
  // The opening and closing lines taken out, the line between the sides left in.
  const u = await conflicted();
  writeFileSync(join(u.r.work, "doc.txt"), "a\nbranch\n=======\nmain\nc\n");
  assert.deepEqual((await u.box.result(u.draft)).marked, ["doc.txt"]);
});

test("#1595: the conflict pass's hand-off is rendered before it runs, and a conflict pass after a work pass leaves that pass's exit record in place", async () => {
  const t = await conflicted();
  const order = [];
  await resolveMerge({ outbox: t.box, draft: t.draft, branch: "pendulum/1", defaultBranch: "main", render: async () => order.push("render"), run: async () => (order.push("pass"), t.resolve(), { ok: true }) });
  assert.deepEqual(order, ["render", "pass"]);
  // The work pass's record, written before the conflict pass: read as no Question of the conflict pass's, and never cleared.
  const out = { at: 1, record: { exit: "blocked", reason: "the work pass's own" } };
  const kept = await exitSince({ written: async () => out.at, read: async () => out.record });
  await kept.clear();
  assert.deepEqual([out.record.exit, await kept.exit()], ["blocked", null]);
  Object.assign(out, { at: 2, record: { exit: "question", questions: [] } });
  assert.equal((await kept.exit()).exit, "question", "one written since is the conflict pass's");
});

test("#1595: a new branch's work, on no branch on GitHub when its catch-up conflict stops the stage, is kept in the clone under a named ref the notice names and the next stage starts from", async () => {
  const r = repos();
  r.put(r.work, "doc.txt", "a\nb\nc\n");
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  const box = await open(r);
  r.put(r.work, "doc.txt", "a\nbranch\nc\n");
  r.put(r.work, "feature.txt", "hours of work\n");
  r.run(r.work, "commit", "-q", "-m", "the work");
  const work = r.run(r.work, "rev-parse", "HEAD");
  r.put(r.other, "doc.txt", "a\nmain\nc\n");
  r.put(r.other, ".github/workflows/ci.yml", "on: push\n");
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  assert.equal(await box.push(), false);
  const draft = await box.draft({ from: box.head, onto: box.conflict.default });
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  const ref = unpushedRef("pendulum/1", "2026-12-20T08:00:00Z");
  const ask = { question: "Which value?", test: "contract", existing: "doc.txt's readers" };
  const why = await resolveMerge({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", run: async () => ({ ok: true }), exit: () => ({ exit: "question", questions: [ask] }), keep: (sha) => box.keepUnpushed(ref, sha) });
  assert.ok(why.includes(ref) && box.errorCause === QUESTION_CAUSE, why);
  assert.equal(r.run(r.origin, "for-each-ref", "refs/heads/pendulum"), "", "nothing of it is on GitHub");
  // The next stage: the checkout put on the default branch and fed again, as a fresh stage's is; the work is still there.
  assert.equal((await box.putOn("refs/remotes/origin/main")).code, 0);
  await box.feed({ draft: box.base });
  assert.equal((await box.putOn("refs/remotes/origin/main", { keptRef: unpushedRef("pendulum/1", "2026-12-21T09:00:00Z") })).kept, null);
  assert.deepEqual(await box.putOn("refs/remotes/origin/main", { keptRef: ref }), { code: 0, error: "", kept: work });
  assert.equal(readFileSync(join(r.work, "feature.txt"), "utf8"), "hours of work\n");
  // The next stage's work meets the default branch's own line, so its push goes out. A later part, whose branch is new
  // again, must not start from that old work.
  const next = await open(r);
  r.put(r.work, "doc.txt", "a\nmain\nc\n");
  r.run(r.work, "commit", "-q", "-m", "the work, on");
  assert.equal(await next.push(), true, next.error);
  assert.equal(r.run(r.work, "for-each-ref", ref), "");
});

test("#1595: a resolution that drops the default branch's change is pushed, and its review is given the merge, both parents, their base and the resolution against git's own merge", async () => {
  const t = await conflicted();
  // The pass keeps the branch's line alone, and reverts the default branch's change to a file that was in no conflict.
  const s = await settle(t, async ({ r }) => {
    writeFileSync(join(r.work, "doc.txt"), "a\nbranch\nc\n");
    writeFileSync(join(r.work, "other.txt"), "x\n");
  });
  assert.deepEqual([s.why, s.pushed, s.asked], ["", true, 0], t.box.error);
  assert.deepEqual([s.show("doc.txt"), s.show("other.txt")], ["a\nbranch\nc", "x"], "both losses are on the PR's branch, for its checks and its review");
  // What the review of the commits since the reviewed head `from` reads (session.mjs reviewScope).
  const merges = await mergesSince(t.box.git, { base: t.onto, from: t.from, head: s.head });
  const base = t.r.run(t.r.origin, "merge-base", t.from, t.onto);
  assert.deepEqual(merges, [{ merge: s.head, ours: t.from, theirs: t.onto, base }]);
  const brief = resolutionBrief(merges);
  assert.ok([s.head, t.from, t.onto, base].every((sha) => brief.includes(sha)), brief);
  const since = await sinceReview(t.box.git, { base: t.onto, covered: t.from, head: s.head });
  assert.deepEqual(since.conflicts, ["doc.txt"]);
  assert.ok(since.diff.includes("other.txt") && since.diff.includes("-main's line"), "the diff against git's own merge shows the default branch's line gone");
  // A first review, with no reviewed head to read from, is told of the merge too, under any review policy.
  const first = await reviewScope(t.box.git, { reviews: [], comments: [], issue: 1, base: t.onto, head: s.head, maxBytes: 1024 * 1024 });
  assert.deepEqual([first.first, first.merges], [true, merges]);
  const prompt = reviewerPrompt({ issue: 1, issueTitle: "t", issueBody: "b", prBody: "p", diff: "", harness: "claude", merges: first.merges, policy: "safety-only" });
  assert.ok(prompt.includes(resolutionBrief(merges, { reviewed: false })) && prompt.includes(SAFETY_MERGE), prompt);
  // An ordinary commit, or a merge of something else, is no merge under review.
  t.r.put(t.r.work, "answer.txt", "fix\n");
  t.git("commit", "-q", "-m", "answer");
  assert.deepEqual(await mergesSince(t.box.git, { base: t.onto, from: s.head, head: s.head }), []);
});

test("#1595, #1608: a conflict pass's Question ends the stage as a Question with nothing pushed, and the next pass is handed the answer and its merge goes out", async () => {
  const t = await conflicted();
  const out = join(t.r.root, "out");
  mkdirSync(out);
  const exit = () => exitFromOut(existsSync(join(out, "exit.json")) ? { "exit.json": readFileSync(join(out, "exit.json"), "utf8") } : {});
  const ask = { question: "Should line 2 read branch or main?", test: "contract", existing: "what released readers of doc.txt parse" };
  const asked = await settle(t, async () => writeFileSync(join(out, "exit.json"), JSON.stringify({ exit: "question", questions: [ask] })), undefined, { exit });
  assert.deepEqual([asked.asked, asked.pushed, asked.head, t.box.errorCause], [0, false, t.from, QUESTION_CAUSE]);
  const stage = decideExit({ harness: { ok: true }, pr: { exists: true }, unresolved: asked.why, unresolvedCause: t.box.errorCause });
  assert.equal(stage.exit, "question");
  assert.ok(stage.reason.includes(ask.question), stage.reason);
  // The next stage merges again; its pass is handed the owner's answer, and its exit record is its own.
  const next = await conflicted();
  const answer = { key: "c1", author: "owner", at: "2026-12-20T08:00:00Z", body: "line 2 keeps both, branch first" };
  const done = await settle(next, async ({ resolve }) => resolve(), undefined, { exit, clear: async () => writeFileSync(join(out, "exit.json"), ""), decisions: [answer] });
  assert.ok(done.briefs[0].includes(answer.body));
  delivered(next, done);
  // A question that names no test of the Question rule is not asked: the merge goes on its facts.
  const loose = await conflicted();
  delivered(loose, await settle(loose, async ({ resolve }) => (resolve(), writeFileSync(join(out, "exit.json"), JSON.stringify({ exit: "question", questions: [{ question: "Which?" }] }))), undefined, { exit }));
});

test("#1595: an Objective an older version Blocked with a kept merge resumes: the stage merges again and pushes with the old refs/pendulum-kept ref in place, and accept-merge refuses", async () => {
  // What the older version's Block left: the merge under refs/pendulum-kept/1 on GitHub and as the clone's own
  // pendulum/1-conflict-pass branch (its exit record: reconcile.test.mjs).
  const t = await conflicted();
  const old = t.git("commit-tree", `${t.draft.sha}^{tree}`, "-p", t.from, "-p", t.onto, "-m", "kept");
  t.git("push", "-q", "origin", `${old}:refs/pendulum-kept/1`);
  t.git("branch", "pendulum/1-conflict-pass", old);
  // Its work stage merges again and pushes; the old ref is not read, moved or needed.
  delivered(t, await settle(t, async ({ resolve }) => resolve()));
  assert.equal(t.r.run(t.r.origin, "rev-parse", "refs/pendulum-kept/1"), old);
  const refused = acceptMerge(1, { repo: "acme/app", accept: old, older: old });
  assert.deepEqual([refused.schema, refused.outcome, refused.exit, refused.refused.code, refused.accept, refused.kept, refused.pushed], ["pendulum-accept-merge/1", "refused", 1, "no-kept", old, null, null]);
  assert.deepEqual(refused.next.map((x) => x.command), ["pendulum resume 1 --repo acme/app", "git push origin :refs/pendulum-kept/1"]);
  assert.deepEqual(acceptMerge(1, { repo: "acme/app" }).next.map((x) => x.command), ["pendulum resume 1 --repo acme/app"]);
});

test("#1206 T24: a conflict only in a declared generated path runs no pass: the merge takes main's side, and the stage's regeneration check runs on it at whichever update made it", async () => {
  // golden.json is what gen.sh writes from a.txt and b.txt; the branch changes a.txt, main b.txt.
  const golden = (a, b) => `{"a":"${a}","b":"${b}"}\n`;
  const gen = `printf '{"a":"%s","b":"%s"}\\n' "$(cat a.txt)" "$(cat b.txt)" > golden.json\n`;
  const r = repos();
  const files = (cwd, fs) => Object.entries(fs).forEach(([f, text]) => r.put(cwd, f, text));
  files(r.work, { ".gitattributes": "golden.json pendulum-generated\n", "gen.sh": gen, "a.txt": "a0\n", "b.txt": "b0\n", "golden.json": golden("a0", "b0") });
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  files(r.work, { "a.txt": "a1\n", "golden.json": golden("a1", "b0") });
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  files(r.other, { "b.txt": "b1\n", "golden.json": golden("a0", "b1") });
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { regenerate: "sh gen.sh" });
  const up = await box.update({ name: "pendulum", email: "p@p" });
  assert.ok(up.sha, "no conflict is left for a pass");
  assert.deepEqual([up.draft.conflicts, up.draft.generated], [[], ["golden.json"]]);
  assert.equal((await box.git(["show", `${up.sha}:golden.json`])).stdout, golden("a0", "b1"), "main's side");
  // The update a send-back or a work pass makes.
  assert.equal(await box.push({ sha: up.sha }), true, box.error);
  assert.equal((await box.putOnFromMirror("merged", up.sha)).code, 0);
  const env = { ...process.env, ...quiet };
  const stage = (command) => stageRegeneration({ command, outbox: box }).check(r.work, { env, echo: false });
  const stale = await stage("sh gen.sh");
  assert.ok(stale.green === false && stale.failed.output.includes("golden.json"), stale.failed?.output);
  r.run(r.work, "commit", "-q", "-am", "regenerate");
  assert.equal((await stage("sh gen.sh")).green, true);
  assert.equal(r.run(r.work, "show", "HEAD:golden.json"), golden("a1", "b1").trim());
});

test("#1206 T25: a conflict in a protected path is a hand-over, never a pass's", async () => {
  const r = repos();
  r.put(r.work, ".github/workflows/ci.yml", "on: push\n");
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, ".github/workflows/ci.yml", "on: [push]\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, ".github/workflows/ci.yml", "on: pull_request\n");
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const up = await box.update({ name: "pendulum", email: "p@p" });
  assert.equal(up.sha, null);
  assert.deepEqual([up.draft.handover, up.draft.conflicts, up.draft.sha], [[".github/workflows/ci.yml"], [], ""]);
});

test("#1206 T18: a conflicted file that holds marker-like lines of its own is delivered: only marker lines neither side has count", async () => {
  const r = repos();
  const doc = (mid) => `${["# How to resolve", "<<<<<<< HEAD", "ours", "=======", "theirs", ">>>>>>> topic", "", "a", mid, "c"].join("\n")}\n`;
  r.put(r.work, "doc.txt", doc("b"));
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "doc.txt", doc("branch"));
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "doc.txt", doc("main"));
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const { draft } = await box.update({ name: "pendulum", email: "p@p" });
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  writeFileSync(join(r.work, "doc.txt"), doc("branch\nmain"));
  assert.equal(await built(box, draft), "");
  assert.equal(await box.push(), true, box.error);
  assert.equal(`${r.run(r.origin, "show", "pendulum/1:doc.txt")}\n`, doc("branch\nmain"));
});

test("#1206: a conflict in a CRLF text file goes to the conflict pass, and a CRLF marker line left in it is found", async () => {
  const r = repos();
  r.put(r.work, "w.txt", "a\r\nb\r\nc\r\n");
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "w.txt", "a\r\nbranch\r\nc\r\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "w.txt", "a\r\nmain\r\nc\r\n");
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const { sha, draft } = await box.update({ name: "pendulum", email: "p@p" });
  assert.deepEqual([sha, draft.conflicts, draft.person], [null, ["w.txt"], []]);
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  // A pass that leaves the file as the draft has it, or keeps one CRLF marker line, is found unresolved.
  const left = readFileSync(join(r.work, "w.txt"), "utf8");
  writeFileSync(join(r.work, "w.txt"), left.replace("=======\r\n", "").replace(/^>>>>>>> .*\r\n/m, ""));
  assert.deepEqual((await box.result(draft)).marked, ["w.txt"]);
  writeFileSync(join(r.work, "w.txt"), "a\r\nbranch\r\nmain\r\nc\r\n");
  assert.equal(await built(box, draft), "");
  assert.equal(await box.push(), true, box.error);
});

test("#1206: a send-back whose conflict is in a manifest installs on the branch's own tree, then its conflict pass resolves the manifest on the draft", async () => {
  const pkg = (version) => `${JSON.stringify({ name: "app", version, private: true }, null, 2)}\n`;
  const r = repos();
  r.put(r.work, "package.json", pkg("1.0.0"));
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "package.json", pkg("1.1.0"));
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "package.json", pkg("2.0.0"));
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const up = await box.update({ name: "pendulum", email: "p@p" });
  assert.deepEqual([up.sha, up.draft.conflicts], [null, ["package.json"]], "both sides changed one key: no JSON merge settles it");
  // The install reads the manifest, as every package manager does first (worker.mjs step 4, before the draft).
  const install = `node -e 'JSON.parse(require("fs").readFileSync("package.json", "utf8"))'`;
  const env = { ...process.env, ...quiet };
  assert.equal((await installDeps(r.work, install, { env })).ok, true, "the branch's own tree installs");
  assert.equal((await box.putOnFromMirror("draft", up.draft.sha)).code, 0);
  assert.equal((await installDeps(r.work, install, { env })).ok, false, "the draft, with its markers, would not");
  writeFileSync(join(r.work, "package.json"), pkg("2.1.0"));
  assert.equal(await built(box, up.draft), "");
  assert.equal(await box.push(), true, box.error);
});

test("#1498: a conflict in the lockfile of an `install: auto` install takes the default branch's lockfile and reruns its lockfile-only install on the merged manifests: no pass merges it, no check judges it", async () => {
  // The branch bumps the version, the default branch adds a license: package.json merges clean, npm's lockfile does not.
  const pkg = (fields) => `${JSON.stringify({ name: "app", version: "1.0.0", description: "d", keywords: [], private: true, ...fields }, null, 2)}\n`;
  const r = repos();
  const relock = (cwd) => {
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd, stdio: "pipe" });
    r.run(cwd, "add", "package-lock.json");
  };
  r.put(r.work, "package.json", pkg({}));
  relock(r.work);
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "package.json", pkg({ version: "1.1.0" }));
  relock(r.work);
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "package.json", pkg({ license: "MIT" }));
  relock(r.other);
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { install: "auto" });
  const up = await box.update({ name: "pendulum", email: "p@p" });
  assert.deepEqual([up.sha, up.draft.conflicts, up.draft.relock.map((x) => x.path)], [null, [], ["package-lock.json"]]);
  assert.equal((await box.putOnFromMirror("draft", up.draft.sha)).code, 0);
  // #1595: what else the checkout holds, and what else the install might write, is not the merge's.
  writeFileSync(join(r.work, ".env"), "TOKEN=not-for-the-pr\n");
  writeFileSync(join(r.work, "app.txt"), "changed by no pass\n");
  assert.equal(await built(box, up.draft), "");
  assert.equal(await box.push(), true, box.error);
  assert.deepEqual(r.run(r.origin, "diff", "--name-only", "main", "pendulum/1").split("\n"), ["package-lock.json", "package.json"]);
  const root = JSON.parse(r.run(r.origin, "show", "pendulum/1:package-lock.json")).packages[""];
  assert.deepEqual([root.version, root.license], ["1.1.0", "MIT"]);
});

test("#1206 T19: a new branch's catch-up conflict (the default branch changed a workflow file during the run) goes through Pendulum's draft and its check, and pushes a merge", async () => {
  const r = repos();
  r.put(r.work, "doc.txt", "a\nb\nc\n");
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  const box = await open(r);
  r.put(r.work, "doc.txt", "a\nbranch\nc\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.put(r.other, "doc.txt", "a\nmain\nc\n");
  r.put(r.other, ".github/workflows/ci.yml", "on: push\n");
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  assert.equal(await box.push(), false);
  assert.ok(box.conflict, "the catch-up merge conflicts");
  // The worker's catch-up path: the draft from the head the push read and the default branch it conflicted with.
  const draft = await box.draft({ from: box.head, onto: box.conflict.default });
  assert.deepEqual(draft.conflicts, ["doc.txt"]);
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  writeFileSync(join(r.work, "doc.txt"), RESOLVED);
  assert.equal(await built(box, draft), "");
  assert.equal(await box.push(), true, box.error);
  const head = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1), [draft.from, draft.onto]);
  assert.equal(r.run(r.origin, "show", `${head}:doc.txt`), RESOLVED.trim());
});

test("#1206 T20: an answer pass on a PR the default branch conflicts with: Pendulum's update and conflict pass go first, then the answer's own commit goes on top, no force", async () => {
  const t = await conflicted();
  const moved = [];
  t.box.onMoved = (m) => moved.push(m.how);
  // The review stage's update before the answer pass: the conflict pass resolves and commits, the check holds, it is pushed.
  t.resolve();
  t.git("commit", "-q", "-am", "resolve");
  assert.equal(await built(t.box, t.draft), "");
  assert.equal(await t.box.push(), true, t.box.error);
  const merged = t.r.run(t.r.origin, "rev-parse", "pendulum/1");
  // The answer pass is an ordinary pass on the merge.
  t.r.put(t.r.work, "answer.txt", "the reviewer's fix\n");
  t.git("commit", "-q", "-m", "answer");
  assert.equal(await t.box.push(), true, t.box.error);
  const head = t.r.run(t.r.origin, "rev-parse", "pendulum/1");
  assert.equal(t.r.run(t.r.origin, "rev-parse", `${head}^`), merged);
  assert.deepEqual(t.r.run(t.r.origin, "rev-list", "--parents", "-n", "1", merged).split(" ").slice(1), [t.from, t.onto]);
  assert.deepEqual(moved, ["resolved"], "the move is recorded as Pendulum's merge its conflict pass resolved");
});

test("#1321: a resumed work pass on a conflicting PR: Pendulum's hook refuses the agent's own rebase before it rewrites anything; the conflict pass's merge goes out first, then the work on top", async () => {
  const t = await conflicted();
  const head = t.git("rev-parse", "HEAD");
  const rebasing = () => existsSync(resolvePath(t.r.work, t.git("rev-parse", "--git-path", "rebase-merge")));
  assert.throws(() => t.git("rebase", "-q", t.onto));
  assert.equal(t.git("rev-parse", "HEAD"), head, "the checkout is still on Pendulum's draft");
  assert.equal(rebasing(), false, "no rebase started");
  // The same rebase with no hooks starts and stops on the conflict: Pendulum's pre-rebase hook is what refused it.
  assert.throws(() => t.git("-c", "core.hooksPath=/dev/null", "rebase", "-q", t.onto));
  assert.equal(rebasing(), true);
  t.git("rebase", "--abort");
  assert.equal(t.git("rev-parse", "HEAD"), head);
  t.resolve();
  assert.equal(await built(t.box, t.draft), "");
  assert.equal(await t.box.push(), true, t.box.error);
  const merged = t.r.run(t.r.origin, "rev-parse", "pendulum/1");
  t.r.put(t.r.work, "work.txt", "the work pass's change\n");
  t.git("add", "work.txt");
  t.git("commit", "-q", "-m", "work");
  assert.equal(await t.box.push(), true, t.box.error);
  assert.equal(t.r.run(t.r.origin, "rev-parse", "pendulum/1^"), merged);
  assert.deepEqual(t.r.run(t.r.origin, "rev-list", "--parents", "-n", "1", merged).split(" ").slice(1), [t.from, t.onto]);
});

/** An ordinary pass on a PR's branch main has moved past and conflicts with, in a sandboxed checkout: `pass(git)`, then Pendulum's push. */
async function ordinary(pass) {
  const r = repos();
  r.put(r.work, "doc.txt", "a\nb\nc\n");
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "doc.txt", "a\nbranch\nc\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "doc.txt", "a\nmain\nc\n");
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { sandboxed: true });
  const before = r.run(r.origin, "rev-parse", "pendulum/1");
  const git = (...a) => execFileSync("git", ["-C", r.work, "-c", "user.email=w@w", "-c", "user.name=w", ...a], { encoding: "utf8", env: { ...process.env, ...quiet, GIT_EDITOR: "true" }, stdio: "pipe" });
  await pass({ r, git });
  return { pushed: await box.push(), moved: r.run(r.origin, "rev-parse", "pendulum/1") !== before };
}

test("#1206 T21, T22: an ordinary pass's push is refused when the agent rewrote the branch's history (a rebase left half done, an amend), and an ordinary commit on top goes", async () => {
  const halfRebased = await ordinary(async ({ r, git }) => {
    git("fetch", "-q", "origin", "main");
    r.put(r.work, "new.txt", "work\n");
    git("commit", "-q", "-m", "work");
    assert.throws(() => git("rebase", "-q", "origin/main"));
  });
  assert.deepEqual(halfRebased, { pushed: false, moved: false });
  const amended = await ordinary(async ({ git }) => git("commit", "-q", "--amend", "-m", "c1, reworded"));
  assert.deepEqual(amended, { pushed: false, moved: false });
  const onTop = await ordinary(async ({ r, git }) => {
    r.put(r.work, "new.txt", "work\n");
    git("commit", "-q", "-m", "work");
  });
  assert.deepEqual(onTop, { pushed: true, moved: true });
});

test("#1348 droppedRedoBlock: a redo of commits a person's push left uncarried that commits nothing goes on to validation", () => {
  const at = { what: "1 of the work's commit(s) conflict with abc1234", kept: "def5678" };
  const why = (more) => droppedRedoBlock({ ...at, ...more }).why;
  // The person's push may hold the same change made another way: validation decides, never a Block.
  assert.equal(why({ pass: { ok: true } }), null);
  assert.equal(why({ pass: null }), "none");
  for (const pass of [{ timedOut: true }, { budgetExceeded: true }, { refusal: "r" }]) assert.equal(why({ pass }), "ended");
  assert.equal(why({ pass: { ok: false }, died: true }), "ended");
  assert.equal(why({ pass: { ok: true }, lostAgain: true }), "lost");
});

/**
 * #1353: a branch pushed through the outbox (`files` its one commit), then the default branch moved past the mirror's
 * fetch (`main` its files). `merge(parents)` stands GitHub's refs/pull/1/merge with those parents on the remote.
 */
async function movedMain({ files = { "app.txt": "v2\n" }, main = { "sea.wgsl": "sea\n" }, before = null, outbox = {} } = {}) {
  const r = repos();
  if (before) {
    for (const [f, text] of Object.entries(before)) r.put(r.work, f, text);
    r.run(r.work, "commit", "-q", "-m", "base");
    r.run(r.work, "push", "-q", "origin", "HEAD:main");
    r.run(r.other, "pull", "-q", "origin", "main");
  }
  for (const [f, text] of Object.entries(files)) r.put(r.work, f, text);
  r.run(r.work, "commit", "-q", "-m", "work");
  const box = await open(r, outbox);
  assert.equal(await box.push(), true, box.error);
  const head = r.run(r.work, "rev-parse", "HEAD");
  for (const [f, text] of Object.entries(main)) r.put(r.other, f, text);
  r.run(r.other, "commit", "-q", "-m", "main moves");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const tip = r.run(r.other, "rev-parse", "HEAD");
  const merge = (parents) => {
    r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
    const made = r.run(r.other, "commit-tree", r.run(r.other, "rev-parse", `${tip}^{tree}`), ...parents.flatMap((x) => ["-p", x]), "-m", "Merge");
    r.run(r.other, "push", "-q", "-f", "origin", `${made}:refs/pull/1/merge`);
  };
  return { r, box, head, main: tip, merge };
}

test("#1933 an update required for validation reports why it cannot replace a kept head", async () => {
  const box = { expected: () => "published", passRefs: async () => ({ head: "private" }) };
  const up = await conflictUpdate(box, { required: true });
  assert.ok(up?.refused);
});

test("#1933 a tree that cannot be read counts every path as a file, so the setup check stays closed", async () => {
  const { box, head } = await movedMain();
  const isFile = async (rev, path) => (await box.treeIo(rev)).isFile(path);
  assert.deepEqual([await isFile(head, "app.txt"), await isFile(head, "none"), await isFile("0".repeat(40), "none")], [true, false, true]);
});

test("#1933 a required update says why a second merge of the same base cannot help", async () => {
  const box = { expected: () => "pushed", passRefs: async () => ({ head: "pushed" }), refresh: async () => "base", updateOwed: async () => true };
  assert.ok((await conflictUpdate(box, { last: "base", required: true }))?.refused);
});

test("an answer keeps a checkout whose head differs from the pushed head", async () => {
  const box = { expected: () => "pushed", passRefs: async () => ({ head: "local" }) };
  assert.deepEqual(await conflictUpdate(box, { beforePass: true }), { skipped: true });
});

test("a clean update before an answer skips the move when the install changed a tracked file", async () => {
  const box = {
    expected: () => "head", passRefs: async () => ({ head: "head" }),
    refresh: async () => "base", carried: async () => null, updateOwed: async () => true,
    update: async () => ({ sha: "merge", draft: { stages: new Map() } }),
    agentGit: async () => ({ code: 0, stdout: " M lockfile" }),
  };
  assert.equal((await conflictUpdate(box, { beforePass: true }))?.skipped, true);
});

test("an ignored file in the way of a new directory skips the update before an answer", async () => {
  const { r, box } = await movedMain({ main: { "notes/a.txt": "new" } });
  writeFileSync(join(r.work, ".git/info/exclude"), "notes\n");
  writeFileSync(join(r.work, "notes"), "local");
  assert.equal((await conflictUpdate(box, { beforePass: true })).skipped, true);
});

test("an untracked file under a directory replaced by a file skips the update before an answer", async () => {
  const { r, box } = await movedMain({ main: { notes: "new" } });
  mkdirSync(join(r.work, "notes"));
  writeFileSync(join(r.work, "notes/a.txt"), "local");
  assert.equal((await conflictUpdate(box, { beforePass: true })).skipped, true);
});

test("a file inside an untracked repository skips an update that would overwrite it", async () => {
  const { r, box } = await movedMain({ main: { "notes/a.txt": "new" } });
  r.run(r.work, "init", "-q", "notes");
  writeFileSync(join(r.work, "notes/a.txt"), "local");
  assert.equal((await conflictUpdate(box, { beforePass: true })).skipped, true);
});

test("a conflict that now merges cleanly keeps the pushed branch as its first parent", async () => {
  const { box, head, main } = await movedMain();
  const up = await conflictUpdate(box, {});
  const parents = await box.git(["rev-list", "--parents", "-1", up.sha]);
  assert.deepEqual(parents.stdout.trim().split(" ").slice(1), [head, main]);
});

async function stagedAnswer(opts = {}) {
  const t = await movedMain({ ...opts, outbox: { sandboxed: true, ...opts.outbox } });
  const { r, box } = t;
  await box.feed();
  await box.putOn("refs/remotes/origin/pendulum/1");
  await box.fence();
  await box.refresh();
  const up = await box.update(box.author);
  const pushes = [];
  const moves = [];
  box.beforePush = () => pushes.push(r.run(r.work, "rev-parse", "HEAD"));
  box.onMoved = (m) => moves.push(m);
  assert.equal((await box.stageUpdate(up)).code, 0);
  return { ...t, up, pushes, moves };
}

test("#1856: a refused branch update gives the pass no new head and leaves the checkout alone", async () => {
  const outbox = { error: "refusal", push: async () => false, putOnFromMirror: assert.fail };
  const result = await pushUpdate(outbox, { sha: "candidate", how: "rebase" });
  assert.deepEqual(result, { refused: outbox.error });
});

test("#1842: without workflow write permission a person's rebased workflow is pushed before the answer", async () => {
  const { r } = await movedMain();
  r.put(r.work, ".github/workflows/ci.yml", "on: push\n");
  r.run(r.work, "commit", "-q", "-m", "hand-over");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  const token = Object.assign(() => "t", { permissions: () => ({ contents: "write" }) });
  const box = await open(r, { sandboxed: true, token, deadlineAt: 0 });
  const up = await box.update(box.author);
  writeFileSync(join(r.origin, "hooks", "pre-receive"), "#!/bin/sh\nread old new ref\necho \"$new\" > attempted\nexit 1\n", { mode: 0o755 });
  await box.stageUpdate(up);
  assert.equal(box.failed, true);
  assert.equal(readFileSync(join(r.origin, "attempted"), "utf8").trim(), up.sha);
});

test("#1911: a local token's refused merge of a person's workflow change is the person's to push, and the reason says so", async () => {
  const wf = ".github/workflows/ci.yml";
  const lines = (first, last) => `${first}\n${"#\n".repeat(8)}${last}\n`;
  const { r } = await movedMain({ before: { [wf]: lines("name: ci", "on: push") }, main: { [wf]: lines("name: checks", "on: push") } });
  r.put(r.work, wf, lines("name: ci", "on: [push, pull_request]"));
  r.run(r.work, "commit", "-q", "-m", "hand-over");
  r.run(r.work, "fetch", "-q", "origin", "main");
  r.run(r.work, "merge", "-q", "--no-edit", "FETCH_HEAD");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  const box = await open(r);
  // The default branch moves again after the stage opened, and the worker takes that in too.
  r.put(r.other, wf, lines("name: tests", "on: push"));
  r.run(r.other, "commit", "-q", "-m", "main moves again");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.work, "fetch", "-q", "origin", "main");
  r.run(r.work, "merge", "-q", "--no-edit", "FETCH_HEAD");
  const hook = join(r.origin, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.equal(await box.push(), false);
  assert.equal(box.error, workflowScopeReason({ branch: "pendulum/1", own: [wf], unsure: logName({}) }));
  // With that merge on the branch, a refused commit of the stage's own has another cause.
  writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  const later = await open(r);
  r.put(r.work, "more.txt", "more\n");
  r.run(r.work, "commit", "-q", "-m", "more");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.equal(await later.push(), false);
  assert.equal(later.error, pushRefusal({ branch: "pendulum/1", out: ["!\tHEAD:refs/heads/pendulum/1\t[remote rejected] (declined)"], where: logName({}) }));
});

test("#1842: an answer with no commits leaves an unsynced merge as the answer head", async () => {
  const { r, box } = await movedMain({ main: { ".github/workflows/ci.yml": "on: push\n", "notes.txt": "main\n" } });
  r.put(r.work, "fix.txt", "fix\n");
  r.run(r.work, "commit", "-q", "-m", "fix");
  writeFileSync(join(r.work, "notes.txt"), "scratch\n");
  assert.equal(await box.push(), true, box.error);
  assert.equal(box.synced, false);
  const answerFrom = box.passHead();
  assert.equal(await box.push(), true, box.error);
  assert.equal(box.agentHead, answerFrom);
});

test("#1842: a reset to origin during the answer keeps the rebase and the single push leases the old head", async () => {
  const { r, box, up, head, main, pushes, moves } = await stagedAnswer();
  await box.feed();
  assert.deepEqual([box.expected(), r.run(r.origin, "rev-parse", "pendulum/1")], [head, head]);
  assert.deepEqual([box.passHead(), box.fenceStart(), r.run(r.work, "rev-parse", "origin/pendulum/1")], [up.sha, up.sha, up.sha]);
  r.run(r.work, "reset", "-q", "--hard", "origin/pendulum/1");
  r.put(r.work, "answer.txt", "fixed\n");
  r.run(r.work, "commit", "-q", "-m", "answer");
  const to = r.run(r.work, "rev-parse", "HEAD");
  assert.equal(await box.push(), true, box.error);
  assert.deepEqual(pushes, [to]);
  assert.deepEqual(moves, [{ from: head, to, onto: main, how: "rebase" }]);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1^"), up.sha);
  assert.equal(box.passHead(), to);
});

test("#1842: resetting past the staged update to the leased head is still a rewrite", async () => {
  const { r, box, head } = await stagedAnswer();
  r.run(r.work, "reset", "-q", "--hard", head);
  assert.equal(await box.push(), false);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), head);
});

test("#1842: with no answer commit a clean merge goes up once and no update counts as the answer", async () => {
  const { r, box, up, head, pushes, moves } = await stagedAnswer({ outbox: { regenerate: "sh gen.sh" }, before: { ".gitattributes": "generated.txt pendulum-generated\n", "generated.txt": "base\n" }, files: { "generated.txt": "work\n" }, main: { "generated.txt": "main\n" } });
  const answerFrom = box.passHead();
  r.put(r.other, ".github/workflows/ci.yml", "on: push\n");
  r.run(r.other, "commit", "-q", "-m", "workflow");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  assert.equal(await box.push(), true, box.error);
  assert.deepEqual(pushes, [up.sha]);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1^"), up.sha);
  assert.deepEqual(moves, [{ from: head, to: box.expected(), onto: r.run(r.origin, "rev-parse", "main"), how: "merge" }]);
  assert.equal(answerApplied({ answerQuestion: true, answerFrom, answerTo: box.agentHead }), false);
});

test("#1842: two pushes by a person carry only the answer and drop the staged rebase once", async () => {
  const { r, box, up, head, moves } = await stagedAnswer();
  r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
  r.run(r.other, "checkout", "-q", "--detach", head);
  r.put(r.other, "app.txt", "person\n");
  r.run(r.other, "commit", "-q", "-m", "person");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  const first = r.run(r.other, "rev-parse", "HEAD");
  r.put(r.other, "more.txt", "more\n");
  r.run(r.other, "commit", "-q", "-m", "person again");
  const second = r.run(r.other, "rev-parse", "HEAD");
  r.run(r.other, "push", "-q", "origin", "HEAD:refs/heads/aside");
  // Move the ref again just as git receives the first replay.
  writeFileSync(join(r.origin, "hooks", "pre-receive"), `#!/bin/sh
read old new ref
if [ "$old" = "${first}" ]; then
  unset GIT_QUARANTINE_PATH
  git update-ref "$ref" ${second} ${first}
fi
`, { mode: 0o755 });
  r.put(r.work, "answer.txt", "fixed\n");
  r.run(r.work, "commit", "-q", "-m", "answer");
  const answer = r.run(r.work, "rev-parse", "HEAD");
  assert.equal(await box.push(), true, box.error);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1^"), second);
  assert.equal(box.took.renamed.get(answer), r.run(r.work, "rev-parse", "HEAD"));
  assert.deepEqual(box.took.dropped, [{ sha: up.sha, why: "update", paths: [] }]);
  assert.deepEqual(moves, []);
});

test("#1353: a red the PR's checks found on GitHub's merge with a default branch newer than the mirror's brings it in before the fix pass", async (t) => {
  const { r, box, head, main, merge } = await movedMain();
  assert.equal(await box.behind(), 0, "the mirror's default branch is the one fetched at the stage's start");
  // No merge GitHub keeps (a PR that conflicts): nothing owed, read once, no retry.
  const waits = t.mock.method(RETRY, "sleep", async () => {});
  assert.deepEqual(await updateToTested({ outbox: box, prNumber: 1, red: head }), {});
  assert.equal(waits.mock.callCount(), 0, "a missing merge ref is no outage");
  // GitHub's merge of another head says nothing of this red.
  merge([main, r.run(r.other, "rev-parse", `${main}^`)]);
  assert.deepEqual(await updateToTested({ outbox: box, prNumber: 1, red: head }), {});
  merge([main, head]);
  const up = await updateToTested({ outbox: box, prNumber: 1, red: head });
  assert.equal(up.updated?.onto, main, JSON.stringify(up));
  assert.equal(up.updated.took, null);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), up.updated.sha);
  r.run(r.origin, "merge-base", "--is-ancestor", main, "pendulum/1");
  assert.equal(readFileSync(join(r.work, "sea.wgsl"), "utf8"), "sea\n", "the checkout the fix pass runs in has it");
  // Brought in: the same merge owes nothing again.
  merge([main, up.updated.sha]);
  assert.deepEqual(await updateToTested({ outbox: box, prNumber: 1, red: up.updated.sha }), {});
});

test("#1729: the update before a fix pass moves a branch still built on its blocker's head off it, a person's commit with it, and replays none of the blocker's commits", async () => {
  const r = repos();
  r.run(r.other, "checkout", "-q", "-b", "pendulum/2");
  r.put(r.other, "a.txt", "the blocker's, closed unmerged\n");
  r.run(r.other, "commit", "-q", "-m", "blocker");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/2");
  const on = r.run(r.other, "rev-parse", "HEAD");
  r.run(r.work, "fetch", "-q", "origin", "pendulum/2");
  r.run(r.work, "reset", "-q", "--hard", on);
  r.put(r.work, "own.txt", "own\n");
  r.run(r.work, "commit", "-q", "-m", "own");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  // A person's commit on the branch, which still carries the blocker's head.
  r.put(r.work, "person.txt", "x\n");
  r.run(r.work, "commit", "-q", "-m", "a person's commit");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  const head = r.run(r.work, "rev-parse", "HEAD");
  const box = await open(r, { sandboxed: true, ahead: { heads: [on] } });
  box.author = { name: "p", email: "p@p" };
  // The default branch moves, and the red ran on GitHub's merge of the head with it.
  r.run(r.other, "checkout", "-q", "main");
  r.put(r.other, "m.txt", "main moves\n");
  r.run(r.other, "commit", "-q", "-m", "main moves");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const main = r.run(r.other, "rev-parse", "HEAD");
  r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
  r.run(r.other, "merge", "-q", "--no-ff", "-m", "pr merge", head);
  r.run(r.other, "push", "-q", "origin", "HEAD:refs/pull/40/merge");
  const up = await updateToTested({ outbox: box, prNumber: 40, red: head });
  assert.equal(up.updated?.onto, main, JSON.stringify(up));
  assert.deepEqual([await box.carried(), r.run(r.origin, "diff", "--name-only", "main...pendulum/1").split("\n")], [null, ["own.txt", "person.txt"]]);
});

test("#1353: the update before a fix pass never discards the checkout's uncommitted edits", async () => {
  const { r, box, head, main, merge } = await movedMain();
  merge([main, head]);
  writeFileSync(join(r.work, "app.txt"), "an edit the pass's session expects\n");
  const up = await updateToTested({ outbox: box, prNumber: 1, red: head });
  assert.deepEqual([!!up.dirty, up.onto, up.updated], [true, main, undefined], JSON.stringify(up));
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), head, "nothing pushed");
  assert.equal(readFileSync(join(r.work, "app.txt"), "utf8"), "an edit the pass's session expects\n");
});

test("#1353: the update before a fix pass never overwrites an untracked file the checkout holds where the default branch adds one", async () => {
  const { r, box, head, main, merge } = await movedMain();
  merge([main, head]);
  writeFileSync(join(r.work, "sea.wgsl"), "the pass's own sea\n");
  const up = await updateToTested({ outbox: box, prNumber: 1, red: head });
  assert.deepEqual([!!up.dirty, up.onto, up.updated], [true, main, undefined], JSON.stringify(up));
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), head, "nothing pushed");
  assert.equal(readFileSync(join(r.work, "sea.wgsl"), "utf8"), "the pass's own sea\n");
});

test("#1353: the fix-pass fence starts again at Pendulum's update, so a setup script the default branch changed is not the pass's", async () => {
  const pkg = (bootstrap, dep) => `${JSON.stringify({ scripts: { bootstrap }, name: "app", version: "1.0.0", private: true, dependencies: { x: dep } }, null, 2)}\n`;
  const { r, box, head, main, merge } = await movedMain({ before: { "package.json": pkg("node a.mjs", "1") }, files: { "package.json": pkg("node a.mjs", "2") }, main: { "package.json": pkg("node b.mjs", "1") }, outbox: { setup: "npm run bootstrap", toolchain: setupPaths({ setup: "npm run bootstrap" }) } });
  // An earlier fix pass of the stage set the fence on the branch as it was.
  await box.fence({});
  merge([main, head]);
  const up = await updateToTested({ outbox: box, prNumber: 1, red: head });
  assert.ok(up.updated, JSON.stringify(up));
  assert.equal(box.failed, false, box.error);
  assert.equal(box.fenceStart(), up.updated.sha);
  assert.equal(r.run(r.origin, "show", "pendulum/1:package.json"), pkg("node b.mjs", "2").trim());
});

test("#1353: after the update, a fix pass that commits nothing leaves the red as it was handed; one that commits is judged on its own commits", () => {
  const job = (name) => ({ name, sig: { line: "FAIL sea-shore-turn" } });
  const seen = { head: "a".repeat(40), jobs: [job("render")], passed: [], at: "pass 1" };
  const updated = "b".repeat(40);
  const handed = redOnUpdate(seen, updated);
  assert.equal(handed.head, updated);
  assert.deepEqual(redProgress(handed, { head: updated, jobs: [job("render")], passed: [], at: "pass 2" }), { progress: false, why: "it committed nothing" });
  assert.equal(redProgress(seen, { head: updated, jobs: [job("render")], passed: [], at: "pass 2" })?.why === "it committed nothing", false, "on the red's own head it would read as a commit");
  // The same checks failing on the updated head are the red unchanged; others are a new red.
  const runs = (...names) => names.map((name, id) => ({ id, name, conclusion: "failure" }));
  assert.equal(sameFailedChecks(runs("render", "unit"), runs("unit", "render")), true);
  assert.equal(sameFailedChecks(runs("render"), runs("render", "wgsl")), false);
  assert.equal(sameFailedChecks(runs("render"), runs("wgsl")), false);
  assert.equal(sameFailedChecks([], runs("render")), false);
});
