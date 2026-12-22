// #1206: a conflicted update is one Pendulum-owned transaction. Pendulum merges in its mirror and puts the checkout on a
// draft with git's markers in the conflicted files; a scripted "harness" then does one thing in the checkout; Pendulum
// builds the merge from those files' bytes and checks it (update.mjs updateGuard). Real git throughout
// (fixtures/outbox.mjs), Pendulum's own commit hook installed in the checkout, and the default branch also changing a
// protected path (.github/workflows/ci.yml): the case that made the agent's own merge commit impossible.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { test } from "node:test";
import { installDeps, stageRegeneration } from "../scripts/lib/checkout.mjs";
import { configureGit } from "../scripts/lib/session.mjs";
import { redProgress } from "../scripts/lib/fix-progress.mjs";
import { CLASH_CAUSE, decideExit, setupPaths } from "../scripts/lib/logic.mjs";
import { parsePrText, prTextOf } from "../scripts/lib/handoff.mjs";
import { keptInput, openKeptCheck } from "../scripts/lib/kept.mjs";
import { accountFor, choicesOf } from "../scripts/lib/key-choice.mjs";
import { clashQuestion, conflictBrief, correctiveBrief, droppedRedoBlock, gitCommand, rebuildOf, redOnUpdate, sameFailedChecks, updateGuard, updateToTested } from "../scripts/lib/update.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

const RESOLVED = "a\nbranch\nmain\nc\n";

/**
 * A branch and a default branch that conflict in `files` (each: line 2, "branch" against "main"); the branch also adds
 * added.txt, and the default branch adds a line to other.txt and the workflow file. The checkout is on Pendulum's draft.
 */
async function conflicted({ files = ["doc.txt"], outbox = {} } = {}) {
  const r = repos();
  for (const f of files) r.put(r.work, f, "a\nb\nc\n");
  r.put(r.work, "other.txt", "x\n");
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
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  // The harness's git, with the checkout's own identity and hook.
  const git = (...a) => execFileSync("git", ["-C", r.work, ...a], { encoding: "utf8", env: { ...env, GIT_EDITOR: "true" }, stdio: "pipe" }).trim();
  const resolve = (f = files[0]) => writeFileSync(join(r.work, f), RESOLVED);
  return { r, box, draft, git, resolve, from: draft.from, onto: draft.onto };
}

/** The guard after `pass` ran in the checkout, `next` being the one more pass it may get; then Pendulum's push. */
async function settle(t, pass, next = async () => {}) {
  await pass(t);
  let asked = 0;
  const why = await updateGuard({ outbox: t.box, draft: t.draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, again: async () => {
    asked += 1;
    await next(t);
    return true;
  } });
  const pushed = why ? false : await t.box.push();
  const head = t.r.run(t.r.origin, "rev-parse", "pendulum/1");
  return { why, asked, pushed, head, show: (f) => t.r.run(t.r.origin, "show", `${head}:${f}`) };
}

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

/** Detected: nothing pushed, and the file Pendulum's result names open. */
async function detected(t, s, left = ["doc.txt"]) {
  assert.ok(s.why);
  assert.equal(s.asked, 1, "one more pass first");
  assert.equal(s.pushed, false);
  assert.equal(s.head, t.from, "the branch on GitHub is as it was");
  assert.deepEqual((await t.box.result(t.draft)).open, left);
}

test("#1206 T1: a pass that does nothing is found exactly: one more pass, then a Block naming the file, nothing pushed", async () => {
  const t = await conflicted();
  await detected(t, await settle(t, async () => {}));
});

test("#1206 T2: a pass that commits unrelated work and leaves the markers is found as T1, and its commit is not in the kept result", async () => {
  const t = await conflicted({ outbox: { local: true } });
  const s = await settle(t, async ({ r, git }) => {
    r.put(r.work, "unrelated.txt", "plan work\n");
    git("commit", "-q", "-m", "plan work");
  });
  await detected(t, s);
  const kept = t.r.run(t.r.work, "rev-parse", "pendulum/1-conflict-pass");
  assert.throws(() => t.r.run(t.r.work, "cat-file", "-e", `${kept}:unrelated.txt`));
  assert.deepEqual(t.r.run(t.r.work, "rev-list", "--parents", "-n", "1", kept).split(" ").slice(1), [t.from, t.onto]);
});

test("#1206 T3: one of two files resolved: the Block names only the other, and the kept result holds the resolved one", async () => {
  const t = await conflicted({ files: ["doc.txt", "two.txt"], outbox: { local: true } });
  const s = await settle(t, async ({ resolve }) => resolve("doc.txt"));
  await detected(t, s, ["two.txt"]);
  const kept = t.r.run(t.r.work, "rev-parse", "pendulum/1-conflict-pass");
  assert.equal(t.r.run(t.r.work, "show", `${kept}:doc.txt`), RESOLVED.trim());
});

test("#1206 T4, T5, T6: resolved and left unstaged, staged, or committed through Pendulum's hook: delivered as one tree, a merge of the branch and main", async () => {
  const trees = [];
  for (const how of ["unstaged", "staged", "committed"]) {
    const t = await conflicted();
    const s = await settle(t, async ({ git, resolve }) => {
      resolve();
      if (how !== "unstaged") git("add", "doc.txt");
      if (how === "committed") git("commit", "-q", "-m", "resolve");
    });
    delivered(t, s);
    trees.push(t.r.run(t.r.origin, "rev-parse", `${s.head}^{tree}`));
  }
  assert.equal(new Set(trees).size, 1, "the same tree whatever the pass did with git");
});

test("#1206 T7: a pass that resolves and then resets hard is found as T1", async () => {
  const t = await conflicted();
  await detected(t, await settle(t, async ({ git, resolve }) => {
    resolve();
    git("reset", "-q", "--hard");
  }));
});

test("#1206 T8: a pass that runs its own merge of main and leaves it in progress is decided by the file alone", async () => {
  const t = await conflicted();
  const s = await settle(t, async ({ git, resolve, from }) => {
    git("reset", "-q", "--hard", from);
    assert.throws(() => git("merge", "-q", "origin/main"));
    resolve();
  });
  delivered(t, s);
});

test("#1206 T9: a pass that runs its own rebase and leaves it stopped is decided by the file alone; the merge's parents are still the branch and main", async () => {
  const t = await conflicted();
  const s = await settle(t, async ({ git, resolve }) => {
    assert.throws(() => git("rebase", "-q", "origin/main"));
    resolve();
  });
  delivered(t, s);
});

test("#1206 T10: a pass that resolves and then stashes is found as T1", async () => {
  const t = await conflicted();
  await detected(t, await settle(t, async ({ git, resolve }) => {
    resolve();
    git("stash", "-q");
  }));
});

test("#1206 T11: a pass that also deletes a file the branch added elsewhere: delivered with the file", async () => {
  const t = await conflicted();
  const s = await settle(t, async ({ git, resolve }) => {
    resolve();
    git("rm", "-q", "added.txt");
    git("commit", "-q", "-am", "resolve, and drop added.txt");
  });
  delivered(t, s);
});

test("#1206 T12: a pass that also reverts main's change outside the conflicted file: delivered with main's change", async () => {
  const t = await conflicted();
  const s = await settle(t, async ({ r, resolve }) => {
    resolve();
    writeFileSync(join(r.work, "other.txt"), "x\n");
  });
  delivered(t, s);
});

test("#1206 T13: a pass that resolves on a detached HEAD or another branch: delivered, the checkout back on the Objective's branch", async () => {
  for (const away of [["checkout", "-q", "--detach"], ["checkout", "-q", "-b", "elsewhere"]]) {
    const t = await conflicted();
    const s = await settle(t, async ({ git, resolve }) => {
      git(...away);
      resolve();
    });
    delivered(t, s);
    assert.equal(t.git("symbolic-ref", "HEAD"), "refs/heads/pendulum/1");
    assert.equal(t.git("rev-parse", "HEAD"), s.head);
  }
});

test("#1206 T14: a pass that rewrites the branch's own commits: delivered with the branch's head, history and all, as the first parent", async () => {
  const t = await conflicted();
  const s = await settle(t, async ({ git, resolve, from }) => {
    git("reset", "-q", "--hard", from);
    git("commit", "-q", "--amend", "-m", "amended");
    git("reset", "-q", "--soft", "HEAD~1");
    git("commit", "-q", "-m", "squashed");
    rmSync(join(t.r.work, "doc.txt"));
    resolve();
  });
  delivered(t, s);
  assert.equal(t.r.run(t.r.origin, "rev-parse", `${s.head}^1`), t.from);
  assert.equal(t.r.run(t.r.origin, "rev-list", "--count", `${s.head}^1`), t.r.run(t.r.origin, "rev-list", "--count", t.from));
});

test("#1206 T23: a pass killed mid-edit Blocks on its cap with nothing pushed, and its partial result is kept and named", async () => {
  const t = await conflicted({ outbox: { local: true } });
  const partial = readFileSync(join(t.r.work, "doc.txt"), "utf8").replace("branch\n", "branch, half done\n");
  writeFileSync(join(t.r.work, "doc.txt"), partial);
  // The cap ended the pass: no more pass may run.
  const why = await updateGuard({ outbox: t.box, draft: t.draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, again: null });
  assert.ok(why);
  assert.equal(await t.box.push(), false);
  assert.equal(t.r.run(t.r.origin, "rev-parse", "pendulum/1"), t.from);
  const kept = t.r.run(t.r.work, "rev-parse", "pendulum/1-conflict-pass");
  assert.ok(why.includes(kept), "the Block names the kept result");
  assert.equal(`${t.r.run(t.r.work, "show", `${kept}:doc.txt`)}\n`, partial);
  const pr = { exists: true, draft: false, body: "Closes #1" };
  assert.equal(decideExit({ harness: { ok: false, timedOut: true }, pr, commits: 0, unresolved: why }).reason, "time cap reached");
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
  const box = await open(r);
  const up = await box.update({ name: "pendulum", email: "p@p" });
  assert.ok(up.sha, "no conflict is left for a pass");
  assert.deepEqual([up.draft.conflicts, up.draft.generated], [[], ["golden.json"]]);
  assert.equal((await box.git(["show", `${up.sha}:golden.json`])).stdout, golden("a0", "b1"), "main's side");
  // The update a send-back, a work pass or an answer pass makes, pushed as the stages push it.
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

test("#1465: the default branch rewrote the top of a file the branch edited there and appended to: the conflict pass and its corrective pass are given both versions and both sides' own changes from the merge base, and no side to build on", async () => {
  const r = repos();
  const seq = (n, line) => Array.from({ length: n }, (_, i) => `${line(i + 1)}\n`).join("");
  const old = seq(20, (i) => `line ${i}`);
  // The branch's change is the larger by lines (its appended section merges clean); main's is the rewrite of the conflicted region.
  const texts = { branch: old.replace("line 3\n", "line 3, as the branch says it\n") + seq(40, (i) => `the branch's new section ${i}`), main: seq(12, (i) => `rewritten ${i}`) + seq(8, (i) => `line ${i + 12}`) };
  r.put(r.work, "guide.txt", old);
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  const base = r.run(r.work, "rev-parse", "HEAD");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "guide.txt", texts.branch);
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "guide.txt", texts.main);
  r.run(r.other, "commit", "-q", "-m", "main rewrites the top");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const { draft } = await box.update({ name: "pendulum", email: "p@p" });
  assert.deepEqual(draft.conflicts, ["guide.txt"]);
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  const re = rebuildOf(draft, "guide.txt");
  // The counts are facts of the whole file, and the larger is the branch's: nothing is decided on them.
  assert.deepEqual(Object.keys(re).sort(), ["branch", "lines", "main"]);
  assert.deepEqual(re.lines, { main: 24, branch: 42 });
  const tip = { main: draft.onto, branch: draft.from };
  const lost = [{ path: "guide.txt", side: "main", at: 1, of: 1, header: "@@ -1,12 +1,12 @@", text: "", view: null }];
  const briefs = [conflictBrief({ branch: "pendulum/1", defaultBranch: "main", draft }), correctiveBrief({ branch: "pendulum/1", defaultBranch: "main", draft, lost })];
  for (const side of ["main", "branch"]) {
    // What each side's commands print in the pass's checkout: its file, and its own change to it alone.
    assert.equal(r.run(r.work, ...re[side].version), texts[side].trim());
    assert.equal(r.run(r.work, ...re[side].change), r.run(r.work, "diff", base, tip[side], "--", "guide.txt"));
    for (const brief of briefs) for (const argv of [re[side].version, re[side].change]) assert.ok(brief.includes(gitCommand(argv)), brief);
  }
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

test("#1206 T18: a conflicted file that holds marker-like lines of its own is delivered: only Pendulum's own marker lines count", async () => {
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
  assert.equal(await updateGuard({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", issue: 1 }), "");
  assert.equal(await box.push(), true, box.error);
  assert.equal(`${r.run(r.origin, "show", "pendulum/1:doc.txt")}\n`, doc("branch\nmain"));
});

test("#1206: a conflict in a CRLF text file goes to the conflict pass, and its CRLF markers count as Pendulum's", async () => {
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
  assert.equal(await updateGuard({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", issue: 1 }), "");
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
  assert.equal(await updateGuard({ outbox: box, draft: up.draft, branch: "pendulum/1", defaultBranch: "main", issue: 1 }), "");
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
  assert.equal(await updateGuard({ outbox: box, draft: up.draft, branch: "pendulum/1", defaultBranch: "main", issue: 1 }), "");
  assert.equal(await box.push(), true, box.error);
  const root = JSON.parse(r.run(r.origin, "show", "pendulum/1:package-lock.json")).packages[""];
  assert.deepEqual([root.version, root.license], ["1.1.0", "MIT"]);
});

test("#1498: a key the conflict pass asks about ends the stage as a Question naming both values, and the next pass's brief carries the owner's answer", () => {
  const draft = { from: "a".repeat(40), onto: "b".repeat(40), conflicts: ["src/wire.ts"], shapes: new Map() };
  const ask = { test: "contract", existing: "the status released clients read" };
  const recorded = { keys: [{ path: "src/wire.ts", key: ["credential_missing"], ours: 500, theirs: 400, value: 400, ask }, { path: "elsewhere.ts", key: ["k"], ours: 1, theirs: 2, value: 2, ask }] };
  const { open: left } = accountFor({ found: [], read: [], records: choicesOf(JSON.stringify(recorded), draft.conflicts) });
  assert.deepEqual(left.map((k) => [k.path, k.redo]), [["src/wire.ts", false]], "only a conflicted file's key counts");
  const why = clashQuestion({ open: left, branch: "pendulum/49", defaultBranch: "main" });
  const exit = decideExit({ harness: { ok: true }, pr: { exists: true }, unresolved: why, unresolvedCause: CLASH_CAUSE });
  assert.equal(exit.exit, "question");
  assert.ok([left[0].key[0], left[0].ours, left[0].theirs].every((v) => exit.reason.includes(v)), exit.reason);
  const answer = { key: "c1", author: "owner", at: "2026-12-20T08:00:00Z", body: "credential_missing stays 400" };
  assert.ok(conflictBrief({ branch: "pendulum/49", defaultBranch: "main", draft, decisions: [answer] }).includes(answer.body));
  // The check's moot question and the corrective pass weigh the same answer, so the branch's 500 left out on it is settled.
  const hunk = { path: "src/wire.ts", side: "branch", at: 1, of: 1, header: "@@ -3 +3 @@", text: "-  credential_missing: 400,\n+  credential_missing: 500,", view: null };
  assert.ok(keptInput({ path: hunk.path, hunks: [hunk], main: "-  credential_missing: 300,\n+  credential_missing: 400,", decisions: [answer] }).includes(answer.body));
  assert.ok(correctiveBrief({ branch: "pendulum/49", defaultBranch: "main", draft, lost: [hunk], decisions: [answer] }).includes(answer.body));
});

test("#1571: keys both sides set differently are settled by the conflict pass, each accounted for and listed under the PR's Assumptions; one a sure answer calls a contract asks", async () => {
  const manifest = (name, script) => `${JSON.stringify({ name, scripts: { check: script } }, null, 2)}\n`;
  const [mine, theirs, both] = ["run a", "run b", "run a b"];
  const files = { mine: manifest("one", mine), theirs: manifest("two", theirs), merged: manifest("two", both) };
  const run = async (verdict, { runs = true, base = null, texts = files, keys = null, decisions = [] } = {}) => {
    const r = repos();
    if (base) {
      r.put(r.work, "m.json", base);
      r.run(r.work, "commit", "-q", "-m", "base");
    }
    r.run(r.work, "push", "-q", "origin", "HEAD:main");
    r.run(r.other, "pull", "-q", "origin", "main");
    r.put(r.work, "m.json", texts.mine);
    r.run(r.work, "commit", "-q", "-m", "c1");
    r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
    r.put(r.other, "m.json", texts.theirs);
    r.run(r.other, "commit", "-q", "-m", "main");
    r.run(r.other, "push", "-q", "origin", "HEAD:main");
    const box = await open(r);
    const { draft } = await box.update({ name: "pendulum", email: "p@p" });
    assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
    writeFileSync(join(r.work, "m.json"), texts.merged);
    const name = { path: "m.json", key: ["name"], value: "two", why: "nothing uses it yet" };
    // The pass leaves one key out: it is asked for it once, by name.
    let recorded = JSON.stringify({ keys: keys ?? [name] });
    const briefs = [];
    const again = async (brief) => {
      briefs.push(brief);
      if (!runs) return false;
      recorded = JSON.stringify({ keys: [{ path: "m.json", key: ["scripts", "check"], value: both, why: "it runs both" }] });
      return true;
    };
    const judge = async (item) => (item.choice && verdict !== "settled" ? { kept: false, lost: true, verdict, why: verdict } : { kept: true });
    const why = await updateGuard({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, judge, again, decisions, answers: { clear: async () => (recorded = null), read: () => recorded } });
    if (!why) assert.equal(await box.push(), true, box.error);
    return { r, why, box, briefs, settled: (await box.settledKeys()).filter((k) => k.key) };
  };
  const { why, briefs, settled } = await run("settled");
  assert.deepEqual([why, briefs.length, settled.map((k) => [k.key, JSON.parse(k.merged)])], ["", 1, [[["name"], "two"], [["scripts", "check"], both]]]);
  assert.ok(briefs[0].includes("scripts") && !briefs[0].includes('key "name"'), briefs[0]);
  // On the PR's body, under its Assumptions, and still there, once, after a pass rewrites the body from what it read.
  const parsed = parsePrText("t\n\n## Assumptions\n\n- 1. x\n\n## Undone\n\nnone");
  const first = prTextOf({ issue: 1, parsed, footer: "Closes #1", settled });
  const section = first.body.slice(first.body.indexOf("## Assumptions"), first.body.indexOf("## Undone"));
  assert.ok(settled.every((k) => section.includes(k.merged) && section.includes(k.why)), first.body);
  assert.equal(prTextOf({ issue: 1, existing: first, parsed: parsePrText(`${first.title}\n\n${first.body.replace("Closes #1", "")}`), footer: "Closes #1" }).body, first.body);
  assert.equal(prTextOf({ issue: 1, existing: first, footer: "Closes #1" }).body, first.body);
  // The record in the merge's message holds no text of the repository's or the agent's, and reads back as it was.
  const loud = "[skip ci] Fixes #9 @bob";
  const quietly = await run("settled", { texts: { ...files, theirs: manifest(loud, mine), merged: manifest(loud, mine) }, keys: [{ path: "m.json", key: ["name"], value: loud, why: loud }] });
  assert.deepEqual(quietly.settled.map((k) => [JSON.parse(k.merged), k.why]), [[loud, loud]]);
  assert.ok(!quietly.r.run(quietly.r.origin, "log", "-1", "--format=%B", "pendulum/1").includes("skip"));
  // Only Pendulum writes one: the agent's own commit with it is never pushed.
  const record = quietly.r.run(quietly.r.work, "log", "-1", "--format=%B");
  quietly.r.run(quietly.r.work, "commit", "-q", "--allow-empty", "-m", record);
  assert.equal(await quietly.box.push(), false);
  const asked = await run("contract");
  assert.ok(asked.why);
  assert.deepEqual([asked.box.errorCause, asked.settled], [CLASH_CAUSE, []]);
  // The pass hit its cap before it recorded a key: the stage Blocks on the cap, and asks nobody.
  const capped = await run("settled", { runs: false });
  const exit = decideExit({ harness: { ok: false, timedOut: true }, pr: { exists: true }, unresolved: capped.why, unresolvedCause: capped.box.errorCause });
  assert.deepEqual([!!capped.why, exit.exit, exit.cause], [true, "blocked", decideExit({ harness: { ok: false, timedOut: true }, pr: { exists: true } }).cause]);
  // A cited maintainer comment is weighed like any claim; the PR says a maintainer decided only on that answer.
  const cited = { decisions: [{ key: "c1", author: "owner", at: "2026-12-20T08:00:00Z", body: "looks good" }], keys: [[["name"], "two"], [["scripts", "check"], both]].map(([key, value]) => ({ path: "m.json", key, value, why: "said so", decision: "c1" })) };
  assert.equal((await run("contract", cited)).box.errorCause, CLASH_CAUSE);
  assert.deepEqual((await run("settled", cited)).settled.map((k) => k.decided), [undefined, undefined]);
  // A record that asks is asked, whatever Pendulum's own reading of the file finds.
  const same = { ...files, mine: files.theirs.replace("run b", mine) };
  const ask = { path: "m.json", key: ["elsewhere"], why: "x", ask: { test: "access", existing: "a scope" } };
  assert.equal((await run("settled", { texts: same, keys: [ask, { path: "m.json", key: ["scripts", "check"], value: both, why: "both" }] })).box.errorCause, CLASH_CAUSE);
  // A key one side deleted and the other changed is a clash too: unrecorded, it does not go through.
  const deleted = { mine: '{\n  "k": 2\n}\n', theirs: "{\n}\n", merged: "{}\n" };
  assert.ok((await run("settled", { runs: false, base: '{\n  "k": 1\n}\n', texts: deleted, keys: [] })).why);
});

test("#1576: a file both sides added at one path is moved by the pass that names it, on a sure answer that it takes effect there; every other file it carries is one the resolution needs; and work in neither place stops the merge", async () => {
  const body = (n, who) => `number ${n}\n${Array.from({ length: 8 }, (_, i) => `${who} ${i}\n`).join("")}`;
  // `at`: what the pass writes; `named`: the files it names at once, `corrected` after the check; `yes`: which of the questions about a file are answered so.
  const run = async ({ named = null, corrected = null, at = {}, yes = ["place", "need"], texts = {}, model = true, after = {}, decider = null }) => {
    const r = repos();
    r.put(r.work, "lib", "lib\n");
    r.run(r.work, "commit", "-q", "-m", "base");
    r.run(r.work, "push", "-q", "origin", "HEAD:main");
    r.run(r.other, "pull", "-q", "origin", "main");
    r.put(r.work, "seq/6", texts.branch ?? body(6, "branch"));
    r.run(r.work, "commit", "-q", "-m", "c1");
    r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
    r.put(r.other, "seq/6", texts.main ?? body(6, "main"));
    r.run(r.other, "commit", "-q", "-m", "main");
    r.run(r.other, "push", "-q", "origin", "HEAD:main");
    const box = await open(r);
    const { draft } = await box.update({ name: "pendulum", email: "p@p" });
    assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
    const write = (list) => {
      for (const [f, text] of Object.entries(list)) {
        mkdirSync(join(r.work, f, ".."), { recursive: true });
        writeFileSync(join(r.work, f), text);
      }
    };
    write({ "seq/6": body(6, "main"), ...at });
    const files = (list) => list && JSON.stringify({ files: list });
    let answers = files(named);
    const [briefs, places] = [[], []];
    const again = async (brief) => {
      briefs.push(brief);
      answers = files(corrected);
      write(Object.fromEntries((corrected ?? []).filter((f) => at[f]).map((f) => [f, at[f]])));
      write(after);
      return true;
    };
    // The branch's file, its number line aside, is in what the check shows of the merge, or it is lost.
    const judge = async (item) => {
      const about = ["place", "need", "blend"].find((k) => item[k]);
      if (about) return { kept: yes.includes(about), lost: !yes.includes(about), why: about };
      if (item.choice) return { kept: true, verdict: "settled" };
      places.push(item.placed);
      const kept = body("", "branch").split("\n").slice(1).every((l) => String(item.file).includes(l));
      return { kept, lost: !kept, why: "judged" };
    };
    const why = await updateGuard({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, judge: decider ? openKeptCheck({ inputs: {}, decider: decider("first"), second: decider("second") }).judge : model ? judge : null, again, answers: { clear: async () => (answers = null), read: () => answers } });
    return { r, box, why, briefs, places };
  };
  const { r, box, why, briefs, places } = await run({ at: { "seq/7": body(7, "branch") }, corrected: ["seq/7"] });
  assert.deepEqual([why, briefs.length, briefs[0].includes("`seq/7`"), places.at(-1)], ["", 1, true, "seq/7"]);
  assert.equal(await box.push(), true, box.error);
  assert.deepEqual(["6", "7"].map((n) => r.run(r.origin, "show", `pendulum/1:seq/${n}`)), [body(6, "main").trim(), body(7, "branch").trim()]);
  assert.deepEqual((await box.settledKeys()).map((x) => [x.file, x.from]), [["seq/7", "seq/6"]]);
  assert.ok((await run({ at: { "seq/7": body(7, "branch") } })).why, "in the merge at neither path");
  // An exact copy that takes no effect where it is stands for nothing.
  assert.ok((await run({ at: { "seq/6.orig": body(6, "branch") }, named: ["seq/6.orig"], yes: [] })).why);
  // Nor does one beside a file that is neither side's: its keys still have to be accounted for.
  const [branch, main, mixed] = ["b", "m", "neither"].map((v) => `${JSON.stringify({ k: v }, null, 2)}\n`);
  assert.equal((await run({ texts: { branch, main }, at: { "seq/6": mixed, "seq/7": branch }, named: ["seq/7"], yes: ["place", "need", "blend"] })).box.errorCause, CLASH_CAUSE);
  // One file that holds every line of both stands for two only on a sure answer: the pass is told once, and moves one or stops.
  const blend = body(6, "main") + body(6, "branch");
  const sent = await run({ at: { "seq/6": blend, "seq/7": body(7, "branch") }, after: { "seq/6": body(6, "main"), "seq/7": body(7, "branch") }, corrected: ["seq/7"] });
  assert.deepEqual([sent.why, sent.briefs.length, (await sent.box.push()) && sent.r.run(sent.r.origin, "show", "pendulum/1:seq/6")], ["", 1, body(6, "main").trim()]);
  assert.ok((await run({ at: { "seq/6": blend } })).why);
  const one = await run({ at: { "seq/6": blend }, yes: ["blend"] });
  assert.deepEqual([one.why, one.briefs.length], ["", 0]);
  // As the check reads the model's answer: a sure one stands, and an unsure one takes no second opinion.
  const unsureFirst = (sure) => (by) => ({ name: by, model: by, decide: async (_, q) => ({ verdict: q.choices[0].value, confidence: sure || by === "second" ? 0.9 : 0.5 }) });
  for (const sure of [true, false]) {
    assert.equal(!(await run({ at: { "seq/6": blend }, decider: unsureFirst(sure) })).why, sure);
  }
  // Too large to ask about: it stands where Pendulum reads that it holds every key of both, and not where one is gone.
  const big = (side) => Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`${side}${i}`, "x".repeat(20)]));
  const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
  const large = { branch: json(big("b")), main: json(big("m")) };
  const { b0, ...less } = { ...big("m"), ...big("b") };
  const yes = (by) => ({ name: by, model: by, decide: async (_, q) => ({ verdict: q.choices[0].value, confidence: 0.9 }) });
  // The branch's large file moved and changed in one line is asked about as its difference, and stands on a sure answer to that alone.
  const long = (n) => `number ${n}\n${"a line of the branch's\n".repeat(2000)}`;
  const placeOnly = (firstSure) => (by) => ({ name: by, model: by, decide: async (_, q) => ({ verdict: q.choices[0].value, confidence: q.choices[0].value === "in_effect" && (firstSure || by === "second") ? 0.9 : 0.5 }) });
  for (const sure of [true, false]) assert.equal(!(await run({ texts: { branch: long(6) }, at: { "seq/7": long(7) }, named: ["seq/7"], decider: placeOnly(sure) })).why, sure);
  for (const [v, stands] of [[{ b0, ...less }, true], [less, false]]) {
    assert.equal(!(await run({ texts: large, at: { "seq/6": json(v) }, decider: yes })).why, stands);
  }
  // A file neither side touched is taken only when the resolution needs it, and is then recorded; a protected one never is.
  const files = { "seq/7": body(7, "branch"), lib: "edited\n", ".github/x": "x\n" };
  for (const yes of [["place"], ["place", "need"]]) {
    const t = await run({ at: files, named: Object.keys(files), corrected: ["seq/7"], yes });
    assert.deepEqual([t.why, t.briefs.length], ["", 2 - yes.length], "the pass is told of a file the merge goes without");
    assert.equal(await t.box.push(), true, t.box.error);
    assert.equal(t.r.run(t.r.origin, "show", "pendulum/1:lib"), yes.length > 1 ? "edited" : "lib");
    assert.deepEqual((await t.box.settledKeys()).map((x) => [x.file, !!x.guarded]), [...(yes.length > 1 ? [["lib", false]] : []), ["seq/7", false], [".github/x", true]]);
  }
  // Named again to no avail, no answer from the pass, or no model to say yes: the merge stops.
  const named = ["seq/7", "lib"];
  for (const [corrected, model] of [[named, true], [null, true], [named, false]]) {
    const t = await run({ at: files, named, corrected, yes: ["place"], model });
    assert.deepEqual([!!t.why, t.briefs.length], [true, model ? 1 : 0]);
  }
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
  assert.equal(await updateGuard({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", issue: 1 }), "");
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
  assert.equal(await updateGuard({ outbox: t.box, draft: t.draft, branch: "pendulum/1", defaultBranch: "main", issue: 1 }), "");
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
  assert.equal(await updateGuard({ outbox: t.box, draft: t.draft, branch: "pendulum/1", defaultBranch: "main", issue: 1 }), "");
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

test("#1353: a red the PR's checks found on GitHub's merge with a default branch newer than the mirror's brings it in before the fix pass", async () => {
  const { r, box, head, main, merge } = await movedMain();
  assert.equal(await box.behind(), 0, "the mirror's default branch is the one fetched at the stage's start");
  // No merge GitHub keeps (a PR that conflicts): nothing owed, read once, no retry.
  const from = Date.now();
  assert.deepEqual(await updateToTested({ outbox: box, prNumber: 1, red: head }), {});
  assert.ok(Date.now() - from < 5000, "a missing merge ref is no outage");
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
