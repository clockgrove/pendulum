// The outbox's update of a branch with the default branch (outbox.mjs update, draft): what Pendulum merges itself
// before any conflict pass (#362, #830, #1182). Real git repositories throughout (fixtures/outbox.mjs).
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { jsonMerge } from "../scripts/lib/json-merge.mjs";
import { draftPlan, rebuildOf } from "../scripts/lib/update.mjs";
import { mergesSince } from "../scripts/lib/session.mjs";
import { sentenceMerge } from "../scripts/lib/sentences.mjs";
import { open, repos } from "./fixtures/outbox.mjs";


/**
 * A send-back: main gets `base`, the branch one commit per entry of `commits` (each a map of path to text, null to
 * delete, or a function of the clone for a git step), and main then `main`. Returns the repositories, the outbox and
 * Pendulum's update of the branch (`sha`, null when its merge conflicts; outbox.mjs update).
 */
async function sentBack({ base, commits, main, outbox = {} }) {
  const r = repos();
  const apply = (cwd, files) => {
    if (typeof files === "function") return files(cwd, r);
    for (const [f, t] of Object.entries(files)) {
      if (t === null) r.run(cwd, "rm", "-q", f);
      else r.put(cwd, f, t);
    }
  };
  apply(r.work, base);
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  commits.forEach((c, i) => {
    apply(r.work, c);
    r.run(r.work, "commit", "-q", "-m", `c${i + 1}`);
  });
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  apply(r.other, main);
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, outbox);
  const up = await box.update({ name: "pendulum", email: "f@f" });
  return { r, box, sha: up.sha, up };
}

test("#830 review: the sentence merge never merges edits on two adjacent lines, which git's line merge refuses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-"));
  assert.equal(await sentenceMerge({ ours: "Alpha one.\nBeta two. Gamma 3.\n", base: "Alpha one.\nBeta two. Gamma three.\n", theirs: "Alpha 1.\nBeta two. Gamma three.\n", dir }), null);
});

/** #1182: a JSON map of test files, each an entry of its own, written as the repository writes it. */
const tiers = (...names) => `${JSON.stringify(Object.fromEntries(names.map((n, i) => [`test/${n}.test.mjs`, { tier: 0, seconds: i + 1, claim: `${n} works` }])), null, 2)}\n`;
const sections = (...names) => ["# Functions", "", "What each one does.", ...names.flatMap((n) => ["", `## ${n}`, "", `${n} works.`]), ""].join("\n");

test("#1182: two appends at one place, a key of one JSON map and a section after one paragraph, keep both sides in Pendulum's own rebase, with the file the branch adds", async () => {
  const t = await sentBack({
    base: { "data/tiers.json": tiers("x"), "docs/x.md": sections() },
    commits: [{ "test/a.test.mjs": "test('a');\n", "data/tiers.json": tiers("x", "a"), "docs/x.md": sections("a") }],
    main: { "data/tiers.json": tiers("x", "b"), "docs/x.md": sections("b") },
  });
  assert.ok(t.sha, "Pendulum's own rebase goes on");
  assert.equal(await t.box.push({ sha: t.sha }), true, t.box.error);
  const show = (p) => execFileSync("git", ["-C", t.r.origin, "show", `pendulum/1:${p}`], { encoding: "utf8" });
  // main's entry and section, then the branch's: the JSON parses with both.
  assert.deepEqual(JSON.parse(show("data/tiers.json")), { ...JSON.parse(tiers("x", "b")), "test/a.test.mjs": { tier: 0, seconds: 2, claim: "a works" } });
  assert.equal(show("docs/x.md"), `${sections("b")}\n## a\n\na works.\n`);
  assert.equal(show("test/a.test.mjs"), "test('a');\n");
});

test("#1182: the JSON merge refuses two values for one key both sides added", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-"));
  assert.equal(await jsonMerge({ ours: '{\n  "x": 1,\n  "a": 2\n}\n', base: '{\n  "x": 1\n}\n', theirs: '{\n  "x": 1,\n  "a": 3\n}\n', dir }), null);
});

test("#1182: a branch holding a merge commit is brought up to date by merging the default branch, never rebased past that merge", async () => {
  // The branch and main edit app.txt's one line; a person resolves it in a merge of main into the branch. Main moves on
  // elsewhere: a rebase would replay the branch's edit onto main's and conflict again, the merge does not.
  const r = repos();
  r.put(r.work, "app.txt", "branch\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.put(r.other, "app.txt", "main\n");
  r.run(r.other, "commit", "-q", "-m", "main 1");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.work, "fetch", "-q", "origin", "main");
  assert.throws(() => r.run(r.work, "merge", "-q", "origin/main"));
  r.put(r.work, "app.txt", "branch and main\n");
  r.run(r.work, "commit", "-q", "--no-edit");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "b.txt", "main 2\n");
  r.run(r.other, "commit", "-q", "-m", "main 2");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const from = box.expected();
  const { sha, how } = await box.update({ name: "pendulum", email: "f@f" });
  assert.equal(how, "merge", "no conflict, and no rebase");
  assert.equal(await box.push({ sha }), true, box.error);
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1), [from, box.base]);
  // #1595: the review of the whole branch is told of the merge that resolved a conflict, never of git's own clean one.
  assert.deepEqual((await mergesSince(box.git, { base: box.base, from: box.base, head: sha })).map((m) => m.merge), [from]);
});

test("#362: a binary file both sides changed is a person's to resolve, never a conflict pass's", async () => {
  const bin = (t) => Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(t)]);
  const r = repos();
  r.put(r.work, "img.bin", bin("base"));
  r.run(r.work, "commit", "-q", "-m", "img");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "img.bin", bin("objective"));
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "img.bin", bin("main"));
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const up = await box.update({ name: "pendulum", email: "p@p" });
  assert.equal(up.sha, null);
  assert.deepEqual([up.draft.conflicts, up.draft.person.map((x) => x.path)], [[], ["img.bin"]]);
});

/**
 * #1729: an Objective built on its blocker's branch. The blocker (`pendulum/2`) changes line one; the Objective
 * (`pendulum/1`) is built on that head and changes line three and adds a file. Returns the repositories and that head.
 */
function builtAhead() {
  const r = repos();
  r.put(r.other, "app.txt", "1\n2\n3\n");
  r.run(r.other, "commit", "-q", "-m", "base");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "checkout", "-q", "-b", "pendulum/2");
  r.put(r.other, "app.txt", "one\n2\n3\n");
  r.put(r.other, "blocker.txt", "one\n");
  r.run(r.other, "commit", "-q", "-m", "blocker");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/2");
  const on = r.run(r.other, "rev-parse", "HEAD");
  r.run(r.work, "fetch", "-q", "origin", "pendulum/2");
  r.run(r.work, "reset", "-q", "--hard", on);
  r.put(r.work, "app.txt", "one\n2\nthree\n");
  r.put(r.work, "own.txt", "own\n");
  r.run(r.work, "commit", "-q", "-m", "own");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  return { r, on };
}

test("#1729: a stage built ahead counts from the head it is built on, whatever the default branch does meanwhile", async () => {
  const { r, on } = builtAhead();
  const box = await open(r, { stack: on });
  r.run(r.other, "checkout", "-q", "main");
  r.put(r.other, "late.txt", "late\n");
  r.run(r.other, "commit", "-q", "-m", "main moves");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  assert.equal(await box.refresh(), on);
  assert.deepEqual([box.base, await box.behind(), await box.updateOwed()], [on, 0, false]);
  assert.equal(await box.git(["rev-parse", "refs/remotes/origin/main"]).then((x) => x.stdout.trim()), on);
});

test("#1729: a stage built ahead still reads what must be the default branch's own (the tree setup runs on as the runner) from the default branch, never from its blocker's code", async () => {
  const { r, on } = builtAhead();
  const main = r.run(r.other, "rev-parse", "origin/main");
  const box = await open(r, { stack: on });
  assert.deepEqual([box.base, box.trunk], [on, main]);
  assert.equal(readFileSync(join(await box.defaultTree(), "app.txt"), "utf8"), "1\n2\n3\n");
});

test("#1729: once its blocker is squash-merged, changed since, only the Objective's own commits go onto the default branch, with no conflict from the blocker's", async () => {
  const { r, on } = builtAhead();
  // The blocker changes the same line again after the Objective was built on it, and merges as one squashed commit.
  r.put(r.other, "app.txt", "ONE\n2\n3\n");
  r.run(r.other, "commit", "-q", "-m", "blocker, after its review");
  r.run(r.other, "checkout", "-q", "main");
  r.run(r.other, "merge", "-q", "--squash", "pendulum/2");
  r.run(r.other, "commit", "-q", "-m", "blocker (#2)");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const main = r.run(r.other, "rev-parse", "HEAD");
  const box = await open(r, { ahead: { heads: ["0".repeat(40), on] } });
  // Read from its history, with no phase and no relation to say so: the branch holds the head, the default branch does not.
  assert.equal(await box.carried(), on);
  const up = await box.update({ name: "pendulum", email: "f@f" });
  assert.equal(up.how, "rebase");
  const show = (path) => r.run(box.mirror, "show", `${up.sha}:${path}`);
  assert.deepEqual([show("app.txt"), show("own.txt"), r.run(box.mirror, "rev-list", "--parents", "-n", "1", up.sha)], ["ONE\n2\nthree", "own", `${up.sha} ${main}`]);
  // And it goes out: the blocker's commits it no longer holds are not read as the stage's own change.
  assert.equal(await box.push({ sha: up.sha }), true, box.error);
  // Pushed, it holds that head no more: no later stage moves it again, whatever its record says.
  assert.equal(await box.carried(), null);
});

test("#1729: own commits that conflict with the default branch are merged from the head they were built on, so only their own lines conflict", async () => {
  const { r, on } = builtAhead();
  // The blocker's line as it merged is not the one the Objective was built on; main also changes the Objective's line.
  r.run(r.other, "checkout", "-q", "main");
  r.run(r.other, "merge", "-q", "--squash", "pendulum/2");
  r.put(r.other, "app.txt", "ONE\n2\nIII\n");
  r.run(r.other, "commit", "-q", "-m", "blocker (#2), and line three");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { ahead: { heads: [on] } });
  const up = await box.update({ name: "pendulum", email: "f@f" });
  assert.deepEqual([up.sha, up.draft.conflicts, up.draft.since], [null, ["app.txt"], on]);
  const lines = r.run(box.mirror, "show", `${up.draft.sha}:app.txt`).split("\n");
  assert.deepEqual([lines.slice(0, 2), lines.filter((l) => l === "=======").length], [["ONE", "2"], 1]);
  // The merge's one parent is the default branch: the branch it becomes holds none of the blocker's commits.
  assert.equal(r.run(box.mirror, "rev-list", "--parents", "-n", "1", up.draft.sha), `${up.draft.sha} ${up.draft.onto}`);
  assert.equal((await box.git(["merge-base", "--is-ancestor", on, up.draft.sha])).code, 1);
});

test("#1729: a branch built on a blocker that closed unmerged, or whose relation is gone, is read from its commits: it carries that head until its own commits are moved off it", async () => {
  const { r, on } = builtAhead();
  // Nothing of the blocker reaches the default branch, and nothing but the commits says what the branch is built on.
  assert.equal(await (await open(r)).carried(), null);
  const box = await open(r, { ahead: { heads: [on] } });
  // The default branch has not moved, and the update is owed all the same.
  assert.deepEqual([await box.carried(), await box.behind(), await box.updateOwed()], [on, 0, true]);
  const up = await box.update({ name: "pendulum", email: "f@f" });
  // Its own change to line three was made on the blocker's line one: without it, only its own lines are left to merge.
  assert.deepEqual(up.sha ? r.run(box.mirror, "diff", "--name-only", "refs/remotes/origin/main", up.sha).split("\n") : up.draft.conflicts, ["app.txt", "own.txt"]);
  assert.equal(r.run(box.mirror, "show", `${up.sha}:app.txt`), "1\n2\nthree");
});

test("#1729: a conflict pass's result for a branch built ahead has the default branch as its one parent, goes out, and leaves the branch holding none of its blocker's commits", async () => {
  const { r, on } = builtAhead();
  r.run(r.other, "checkout", "-q", "main");
  r.run(r.other, "merge", "-q", "--squash", "pendulum/2");
  r.put(r.other, "app.txt", "ONE\n2\nIII\n");
  r.run(r.other, "commit", "-q", "-m", "blocker (#2), and line three");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { sandboxed: true, ahead: { heads: [on] } });
  const { draft } = await box.update({ name: "pendulum", email: "f@f" });
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  // The pass resolves the one file both changed.
  r.put(r.work, "app.txt", "ONE\n2\nthree and III\n");
  const built = await box.result(draft);
  assert.deepEqual([built.marked, r.run(box.mirror, "rev-list", "--parents", "-n", "1", built.sha)], [[], `${built.sha} ${draft.onto}`]);
  assert.equal(await box.push(), true, box.error);
  assert.deepEqual([r.run(r.origin, "rev-parse", "pendulum/1"), await box.carried(), r.run(r.origin, "diff", "--name-only", "main", "pendulum/1").split("\n")], [built.sha, null, ["app.txt", "own.txt"]]);
  // Pushed, that result is the branch: a person's commit on it, and then an agent's head that went back to the result
  // and left that commit out, is refused as any rewrite of the agent's is (#1206).
  r.run(r.other, "fetch", "-q", "origin");
  r.run(r.other, "checkout", "-q", "-B", "p1", "origin/pendulum/1");
  r.put(r.other, "person.txt", "a person's fix\n");
  r.run(r.other, "commit", "-q", "-m", "a person's commit");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.work, "fix1.txt", "fix one\n");
  r.run(r.work, "commit", "-q", "-m", "fix one");
  assert.equal(await box.push(), true, box.error);
  r.run(r.work, "reset", "-q", "--hard", built.sha);
  r.put(r.work, "fix2.txt", "fix two\n");
  r.run(r.work, "commit", "-q", "-m", "fix two");
  assert.equal(await box.push(), false);
  assert.deepEqual(r.run(r.origin, "log", "--format=%s", `${built.sha}..pendulum/1`).split("\n").sort(), ["a person's commit", "fix one"]);
});

test("#1729: with two heads of its blocker's pull request recorded, the branch is counted from the newer one it holds, so the blocker's commits between them are never replayed as its own", async () => {
  const { r, on: h1 } = builtAhead();
  // The blocker moved on (a fix pass) before the Objective's stage began: a second record names the head it is built on.
  r.put(r.other, "a2.txt", "the blocker's fix pass\n");
  r.run(r.other, "commit", "-q", "-m", "blocker, its fix pass");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/2");
  const h2 = r.run(r.other, "rev-parse", "HEAD");
  r.run(r.work, "fetch", "-q", "origin", "pendulum/2");
  r.run(r.work, "rebase", "-q", h2);
  r.run(r.work, "push", "-q", "-f", "origin", "HEAD:pendulum/1");
  // The blocker closes unmerged: nothing of it is on the default branch.
  const box = await open(r, { ahead: { heads: [h1, h2] } });
  assert.equal(await box.carried(), h2);
  const up = await box.update({ name: "pendulum", email: "f@f" });
  assert.equal(await box.push({ sha: up.sha }), true, box.error);
  assert.deepEqual([await box.carried(), r.run(r.origin, "diff", "--name-only", "main...pendulum/1").split("\n")], [null, ["app.txt", "own.txt"]]);
});

test("#1729: a head of its blocker's pull request that no record names is found from that pull request's head as GitHub has it", async () => {
  const { r, on } = builtAhead();
  // The pull request has moved on since; no record names `on`.
  r.put(r.other, "a2.txt", "later\n");
  r.run(r.other, "commit", "-q", "-m", "blocker, later");
  r.run(r.other, "push", "-q", "origin", "HEAD:refs/pull/30/head");
  const box = await open(r, { ahead: { heads: [], prs: [30] } });
  assert.equal(await box.carried(), on);
});

test("#1729: what a branch built ahead took in from the default branch since is not its own: a file the default branch then removes stays removed", async () => {
  const { r, on } = builtAhead();
  // The default branch gains a file, and the branch takes it in by a merge (a catch-up, "Update branch", a person's).
  r.run(r.other, "checkout", "-q", "main");
  r.put(r.other, "helper.txt", "helper\n");
  r.run(r.other, "commit", "-q", "-m", "a helper");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.work, "fetch", "-q", "origin");
  r.run(r.work, "merge", "-q", "--no-edit", "origin/main");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  // The default branch takes the helper out again, and the blocker merges.
  r.run(r.other, "rm", "-q", "helper.txt");
  r.run(r.other, "commit", "-q", "-m", "helper taken out");
  r.run(r.other, "merge", "-q", "--squash", "pendulum/2");
  r.run(r.other, "commit", "-q", "-m", "blocker (#2)");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { ahead: { heads: [on] } });
  const up = await box.update({ name: "pendulum", email: "f@f" });
  assert.equal(await box.push({ sha: up.sha }), true, box.error);
  assert.deepEqual([up.how, r.run(r.origin, "diff", "--name-status", "main", "pendulum/1").split("\n")], ["merge", ["M\tapp.txt", "A\town.txt"]]);
});

test("#1729: a person's push the conflict pass's push meets ends Pendulum's leave to rewrite: an agent's head back on that result is refused", async () => {
  const { r, on } = builtAhead();
  r.run(r.other, "checkout", "-q", "main");
  r.put(r.other, "app.txt", "1\n2\nIII\n");
  r.run(r.other, "commit", "-q", "-m", "line three");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { sandboxed: true, ahead: { heads: [on] } });
  const { draft } = await box.update({ name: "pendulum", email: "f@f" });
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  // A person pushes to the branch while the pass runs.
  r.run(r.other, "fetch", "-q", "origin");
  r.run(r.other, "checkout", "-q", "-B", "p1", "origin/pendulum/1");
  r.put(r.other, "app.txt", "one\n2\na person's three\n");
  r.run(r.other, "commit", "-q", "-m", "a person's commit");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  const theirs = r.run(r.other, "rev-parse", "HEAD");
  r.put(r.work, "app.txt", "1\n2\nthree and III\n");
  const built = await box.result(draft);
  assert.equal(await box.push(), true, box.error);
  assert.equal(box.took?.to, theirs);
  r.run(r.work, "reset", "-q", "--hard", built.sha);
  r.put(r.work, "fix.txt", "fix\n");
  r.run(r.work, "commit", "-q", "-m", "fix");
  assert.equal(await box.push(), false);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), theirs);
});

test("#1729: the Objective's own commits are never its blocker's because the blocker's pull request took them in: merged in, they stay its own; fast-forwarded to, nothing is moved on a guess", async () => {
  const merged = builtAhead();
  {
    const { r, on } = merged;
    r.put(r.other, "a2.txt", "blocker, later\n");
    r.run(r.other, "commit", "-q", "-m", "blocker, later");
    r.run(r.other, "fetch", "-q", "origin");
    r.run(r.other, "merge", "-q", "--no-edit", "origin/pendulum/1");
    r.run(r.other, "push", "-q", "origin", "HEAD:refs/pull/30/head");
    const box = await open(r, { ahead: { heads: [on], prs: [30] } });
    assert.deepEqual([await box.carried(), await box.builtOnUnsure()], [on, false]);
    const up = await box.update({ name: "pendulum", email: "f@f" });
    assert.deepEqual(r.run(box.mirror, "diff", "--name-only", "refs/remotes/origin/main", up.sha).split("\n"), ["app.txt", "own.txt"]);
  }
  const { r, on } = builtAhead();
  const tip = r.run(r.work, "rev-parse", "HEAD");
  r.run(r.other, "fetch", "-q", "origin");
  r.run(r.other, "merge", "-q", "--ff-only", "origin/pendulum/1");
  r.run(r.other, "push", "-q", "origin", "HEAD:refs/pull/30/head");
  const box = await open(r, { ahead: { heads: [on], prs: [30] } });
  assert.deepEqual([await box.carried(), await box.builtOnUnsure()], [tip, true]);
  await assert.rejects(box.update({ name: "pendulum", email: "f@f" }), { code: "built-on-unsure" });
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), tip);
});

test("#1868: the conflict pass can diff both sides from the base including a later catch-up", async () => {
  const { r, on } = builtAhead();
  r.run(r.other, "checkout", "-q", "main");
  r.put(r.other, "helper.txt", "helper\n");
  r.run(r.other, "commit", "-qm", "helper");
  r.run(r.work, "pull", "-q", "--no-rebase", r.other, "main");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.run(r.other, "merge", "-q", "--squash", "pendulum/2");
  r.put(r.other, "app.txt", "ONE\n2\nIII\n");
  r.run(r.other, "commit", "-qm", "review and line three");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { ahead: { heads: [on] } });
  const { draft } = await box.update({ name: "t", email: "t@t" });
  assert.equal((await box.putOnDraft(draft)).code, 0);
  const file = rebuildOf(draft, "app.txt");
  const git = (...args) => r.run(r.work, ...args);
  assert.equal(git(...file.branch.change), git("diff", on, draft.from, "--", "app.txt"));
  assert.equal(git(...file.main.change), git("diff", on, draft.onto, "--", "app.txt"));
  assert.deepEqual(git("diff", "--name-only", ...draftPlan(draft).branch).split("\n"), ["app.txt", "own.txt"]);
  assert.deepEqual(file.lines, { branch: 2, main: 4 });
  assert.deepEqual(draftPlan(draft).parents, [draft.onto]);
});
