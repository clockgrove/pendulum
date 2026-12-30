// The hand-over directory (#870, #875): the worker writes no patch. Each stage's first pass gets $PENDULUM_HANDOVER, laid
// with the branch's protected files (base B) and the hand-over Pendulum published; the worker edits files there, and
// Pendulum builds git's own diff of it from B, which its strict check (checkHandover) then decides on exact blobs.
// Real git in temp repositories; Pendulum's mirror is a real outbox; GitHub is never called.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PENDULUM_PROTECTED } from "../scripts/lib/logic.mjs";
import { HANDOVER_CONFLICT_FILE, OUT_FILES, carriedHandover, handoffDirs, handoverChecker, handoverIn, handoverKept, handoverLabel, inFiles, prepareHandover, readOut } from "../scripts/lib/handoff.mjs";
import { applyHandover, dropSessionHandover, makeSessionHandover, sessionHandover, sessionHandoverDir, sessionHandoverFor } from "../scripts/local.mjs";
import { openOutbox } from "../scripts/lib/outbox.mjs";

const quiet = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const env = { ...process.env, ...quiet };
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", env }).trim();
const ci = ".github/workflows/ci.yml";
const lines = (at = {}) => Array.from({ length: 30 }, (_, k) => at[k] ?? `step ${k}`).join("\n") + "\n";

/** A file as a test sets it: null deletes it, {text, x: true} an executable one, {link} a symlink. */
function put(dir, f, v) {
  rmSync(join(dir, f), { force: true });
  if (v === null) return;
  mkdirSync(join(dir, f, ".."), { recursive: true });
  if (typeof v === "object" && v.link) return symlinkSync(v.link, join(dir, f));
  writeFileSync(join(dir, f), typeof v === "string" || Buffer.isBuffer(v) ? v : v.text);
  chmodSync(join(dir, f), v.x ? 0o755 : 0o644);
}

/** An origin whose main has `files` and app.txt, and a clone on pendulum/7 with one commit of its own. */
function repos(files) {
  const root = mkdtempSync(join(tmpdir(), "pendulum-handover-dir-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env });
  for (const [f, v] of Object.entries({ ...files, "app.txt": "v1\n" })) put(work, f, v);
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", "origin", "HEAD:main");
  git(work, "checkout", "-q", "-b", "pendulum/7");
  writeFileSync(join(work, "app.txt"), "v2\n");
  git(work, "commit", "-qam", "work");
  return { root, origin, work };
}

/** main as the origin has it, moved on by `files`, from a second clone. */
function mainMoves(r, files) {
  const other = mkdtempSync(join(r.root, "main-"));
  execFileSync("git", ["clone", "-q", "-b", "main", r.origin, other], { env });
  for (const [f, v] of Object.entries(files)) put(other, f, v);
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "main moves");
  git(other, "push", "-q", "origin", "HEAD:main");
}

const box = (r) => openOutbox({ branch: "pendulum/7", defaultBranch: "main", checkout: r.work, remote: r.origin, agentEnv: env, protectedList: PENDULUM_PROTECTED, base: r.root });

/**
 * One stage's hand-over, as worker.mjs and review.mjs run it: dirs, laid at the first render, checked at publish;
 * `applied`, whether a person has applied `published` (took the label off: handoff.mjs handoverApplied).
 * `publish()`: what a publish carries (checker.now()), its comment then written (checker.written()).
 */
async function stage(r, published = null, { applied = false, outbox = null } = {}) {
  outbox ??= await box(r);
  const dirs = await handoffDirs(env, mkdtempSync(join(r.root, "tmp-")));
  const laid = await prepareHandover(outbox, dirs.handover, published, env, { applied });
  const checker = handoverChecker(() => handoverIn(outbox, dirs.handover, laid, env), outbox, () => handoverKept(laid));
  const publish = async () => {
    const now = await checker.now();
    checker.written()(now === "" ? "" : now?.patch);
    return now;
  };
  return { outbox, dirs, laid, dir: dirs.handover, checker, publish };
}

test("hand-over dir: a worker's edit, creation, deletion and mode change there are handed over as git's diff with full ids, applied as made (#875)", async () => {
  const r = repos({ [ci]: lines(), CODEOWNERS: "* @acme/core\n", ".claude/hooks/check.sh": "echo ok\n" });
  const s = await stage(r);
  assert.equal(s.dirs.env.PENDULUM_HANDOVER, s.dir);
  assert.equal(readFileSync(join(s.dir, ci), "utf8"), lines(), "B: the branch's protected files, at their paths");
  assert.equal(existsSync(join(s.dir, "app.txt")), false, "nothing off the protected paths");
  put(s.dir, ci, lines({ 25: "step 25, cached" }));
  put(s.dir, ".agents/skills/review/SKILL.md", "# review\n");
  put(s.dir, "CODEOWNERS", null);
  chmodSync(join(s.dir, ".claude/hooks/check.sh"), 0o755);
  const got = await s.checker.now();
  assert.equal(s.checker.refused(), "");
  assert.deepEqual(got.files, [".agents/skills/review/SKILL.md", ".claude/hooks/check.sh", ".github/workflows/ci.yml", "CODEOWNERS"]);
  for (const l of got.patch.split("\n").filter((x) => x.startsWith("index "))) assert.match(l, /^index [0-9a-f]{40}\.\.[0-9a-f]{40}( 100644)?$/);
  // A person applies it: main gets exactly the directory's files.
  const person = join(r.root, "person");
  execFileSync("git", ["clone", "-q", r.origin, person], { env });
  const apply = (push) => applyHandover({ dir: person, issue: 7, repoFull: "acme/app", trusted: { patch: got.patch, who: "t", url: "" }, defaultBranch: "main", protectedList: PENDULUM_PROTECTED, push, env });
  assert.equal((await apply(false)).why, undefined);
  const pushed = await apply(true);
  assert.equal(pushed.why, undefined, pushed.why);
  execFileSync(pushed.steps[0][0], pushed.steps[0][1], { env });
  assert.equal(git(r.origin, "show", `pendulum-handover/7:${ci}`), lines({ 25: "step 25, cached" }).trimEnd());
  assert.equal(git(r.origin, "ls-tree", "pendulum-handover/7", "--", ".claude/hooks/check.sh").split(" ")[0], "100755");
  assert.throws(() => git(r.origin, "cat-file", "-e", "pendulum-handover/7:CODEOWNERS"));
});

test("hand-over dir: no edit is no hand-over, and the published one stands; a file put back as laid is no change (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const s = await stage(r);
  assert.equal(await s.checker.now(), undefined, "nothing laid, nothing changed: nothing to decide");
  put(s.dir, ci, lines({ 3: "x" }));
  put(s.dir, ci, lines());
  assert.equal(await s.checker.now(), undefined);
  assert.equal(s.checker.refused(), "");
});

test("hand-over dir: the published hand-over is laid on at the next stage's start, stands unedited, and reverting it drops it (#875 finding 5)", async () => {
  const r = repos({ [ci]: lines(), CODEOWNERS: "* @acme/core\n" });
  const first = await stage(r);
  put(first.dir, ci, lines({ 25: "step 25, cached" }));
  put(first.dir, "CODEOWNERS", null);
  const published = (await first.checker.now()).patch;
  const next = await stage(r, published);
  assert.deepEqual([next.laid.laid, next.laid.conflict], [true, null]);
  assert.equal(readFileSync(join(next.dir, ci), "utf8"), lines({ 25: "step 25, cached" }), "laid in the work tree");
  assert.equal(existsSync(join(next.dir, "CODEOWNERS")), false);
  assert.equal(await next.checker.now(), undefined, "unedited: the published one stands as it is, its label as a person left it (#875 finding 5)");
  put(next.dir, ci, lines());
  put(next.dir, "CODEOWNERS", "* @acme/core\n");
  assert.equal(await next.checker.now(), "", "reverted: the published hand-over is dropped");
});

test("hand-over dir: main changed the file since: a clean merge is laid merged, stands unedited (#875 finding 7), and only the worker's hunk goes out; a conflict leaves B and $PENDULUM_IN says redo (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const first = await stage(r);
  put(first.dir, ci, lines({ 25: "step 25, cached" }));
  const published = (await first.checker.now()).patch;
  // Clean: main changed another line; the branch follows main (Pendulum merges it before a stage).
  mainMoves(r, { [ci]: lines({ 3: "step 3, main" }) });
  git(r.work, "pull", "-q", "--no-rebase", "origin", "main");
  git(r.work, "push", "-q", "origin", "HEAD:pendulum/7");
  const clean = await stage(r, published);
  assert.equal(clean.laid.laid, true);
  assert.equal(readFileSync(join(clean.dir, ci), "utf8"), lines({ 3: "step 3, main", 25: "step 25, cached" }));
  assert.equal(await clean.checker.now(), undefined, "unedited: the published one stands, not checked again against the moved branch (#875 finding 7)");
  assert.equal(clean.checker.refused(), "");
  put(clean.dir, ci, lines({ 3: "step 3, main", 25: "step 25, cached", 27: "step 27, too" }));
  const merged = await clean.checker.now();
  assert.equal((merged.patch.match(/^@@ /gm) || []).length, 1, merged.patch);
  assert.match(merged.patch, /^\+step 25, cached$/m);
  // Conflict: main changed the worker's line.
  mainMoves(r, { [ci]: lines({ 3: "step 3, main", 25: "step 25, main" }) });
  git(r.work, "pull", "-q", "--no-rebase", "origin", "main");
  git(r.work, "push", "-q", "origin", "HEAD:pendulum/7");
  const clash = await stage(r, published);
  // Named by the commit that changed the line, main's, which pendulum/7 only merged (#1181).
  const met = git(r.origin, "rev-parse", "main").slice(0, 12);
  assert.deepEqual([clash.laid.laid, clash.laid.conflict], [false, `conflicts with commit ${met}'s change to .github/workflows/ci.yml`]);
  assert.equal(readFileSync(join(clash.dir, ci), "utf8"), lines({ 3: "step 3, main", 25: "step 25, main" }), "B, untouched");
  const handed = inFiles({ issue: 7, issueTitle: "t", issueBody: "b", handover: published, handoverConflict: clash.laid.conflict });
  assert.match(handed[HANDOVER_CONFLICT_FILE], /^The hand-over Pendulum published \(`\$PENDULUM_IN\/handover\.patch`\) conflicts with commit [0-9a-f]{12}'s change to \.github\/workflows\/ci\.yml, so it is not in `\$PENDULUM_HANDOVER`.*Redo the change there/);
  assert.equal(await clash.checker.now(), undefined, "not redone: never silently dropped");
  assert.equal(clash.checker.refused(), `the hand-over ($PENDULUM_HANDOVER) leaves undone the published hand-over of .github/workflows/ci.yml, not laid since the published one conflicts with commit ${met}'s change to .github/workflows/ci.yml: redo it under $PENDULUM_HANDOVER, or someone who can write takes the pendulum:handover label off the issue to drop it; Pendulum did not publish it`);
  put(clash.dir, ci, lines({ 3: "step 3, main", 25: "step 25, cached and main" }));
  assert.match((await clash.checker.now()).patch, /^-step 25, main\n\+step 25, cached and main$/m, "redone against B");
});

test("#1842: a hand-over conflicting with the staged update is redone on the updated line", async () => {
  const r = repos({ [ci]: "node: 20\n" });
  const first = await stage(r);
  put(first.dir, ci, "node: 24\n");
  const published = (await first.publish()).patch;
  assert.equal(await first.outbox.push(), true);
  mainMoves(r, { [ci]: "node: 22\n" });
  const outbox = await box(r);
  assert.equal((await outbox.stageUpdate(await outbox.update(outbox.author))).code, 0);
  const answer = await stage(r, published, { outbox });
  assert.deepEqual(answer.laid.pending, [ci]);
  assert.equal(readFileSync(join(answer.dir, ci), "utf8"), readFileSync(join(r.work, ci), "utf8"));
  put(answer.dir, ci, "node: 24\n");
  assert.equal(await outbox.push(), true, outbox.error);
  assert.deepEqual((await answer.publish())?.files, [ci]);
});

test("hand-over dir: a file off the protected paths or a symlink is refused by name (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const s = await stage(r);
  put(s.dir, "src/app.js", "x\n");
  assert.equal(await s.checker.now(), undefined);
  assert.equal(s.checker.refused(), "the hand-over ($PENDULUM_HANDOVER) holds src/app.js, on no protected path: commit a change there, never hand it over; Pendulum did not publish it");
  put(s.dir, "src/app.js", null);
  put(s.dir, ".github/link.yml", { link: "workflows/ci.yml" });
  assert.equal(await s.checker.now(), undefined);
  assert.equal(s.checker.refused(), "the hand-over ($PENDULUM_HANDOVER) holds .github/link.yml (a symlink): only regular files are handed over; Pendulum did not publish it");
});

test("hand-over dir: blobs are laid and built as git holds them: export-ignore and ident on main change nothing (#875)", async () => {
  const r = repos({ [ci]: "on: push # $Id$\n", ".gitattributes": ".github/** export-ignore ident\n" });
  const s = await stage(r);
  assert.equal(readFileSync(join(s.dir, ci), "utf8"), "on: push # $Id$\n", "the blob's bytes: no ident expansion, not left out");
  assert.equal(existsSync(join(s.dir, ".gitattributes")), false, "no file off the protected paths is laid");
  put(s.dir, ci, "on: [push] # $Id$\n");
  const got = await s.checker.now();
  assert.match(got.patch, /^-on: push # \$Id\$\n\+on: \[push\] # \$Id\$$/m);
});

test("hand-over dir: a session's `pendulum handover-dir` lays it as a stage does, deliver builds from it in the clone and checks it in the mirror, and drops it after (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const sessionEnv = { ...env, PENDULUM_HANDOVER: "" };
  const hd = await makeSessionHandover(r.work, 7, { published: null, protectedList: PENDULUM_PROTECTED, env: sessionEnv });
  assert.equal(hd, sessionHandoverDir(r.work, sessionEnv));
  assert.equal(hd, join(git(r.work, "rev-parse", "--absolute-git-dir"), "pendulum-handover"));
  put(hd, ci, lines({ 25: "step 25, cached" }));
  // A later commit in the session moves HEAD: the base stays the one the directory was laid on.
  writeFileSync(join(r.work, "app.txt"), "v3\n");
  git(r.work, "commit", "-qam", "more work");
  const scratch = mkdtempSync(join(r.root, "scratch-"));
  assert.equal(await sessionHandover(r.work, 8, { protectedList: PENDULUM_PROTECTED, env: sessionEnv, scratch }), undefined, "another issue's session has none");
  const outbox = await box(r);
  assert.equal(await outbox.push(), true, outbox.error);
  const checker = handoverChecker(() => sessionHandover(r.work, 7, { protectedList: PENDULUM_PROTECTED, env: sessionEnv, scratch }), outbox);
  const got = await checker.now();
  assert.deepEqual(got.files, [ci]);
  assert.match(got.patch, /^\+step 25, cached$/m);
  dropSessionHandover(r.work, 8, sessionEnv);
  assert.equal(existsSync(hd), true, "another issue's delivery leaves it (#875 finding 6)");
  dropSessionHandover(r.work, 7, sessionEnv);
  assert.equal(existsSync(hd), false);
  assert.equal(await sessionHandover(r.work, 7, { protectedList: PENDULUM_PROTECTED, env: sessionEnv, scratch }), undefined);
  // The next session's directory has what Pendulum published laid on.
  await makeSessionHandover(r.work, 7, { published: got.patch, protectedList: PENDULUM_PROTECTED, env: sessionEnv });
  assert.equal(readFileSync(join(hd, ci), "utf8"), lines({ 25: "step 25, cached" }));
  assert.equal(await checker.now(), undefined, "unedited: the published one stands");
});

test("hand-over dir: the #726 shape cannot occur: no worker-written patch is read, so one without full `index` lines changes nothing (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const s = await stage(r);
  assert.equal(OUT_FILES.includes("handover.patch"), false);
  // What the worker wrote on clockgrove#726: a patch by hand, abbreviated ids, in $PENDULUM_OUT.
  const hand = `diff --git a/${ci} b/${ci}\nindex 1a2b3c4..5d6e7f8 100644\n--- a/${ci}\n+++ b/${ci}\n@@ -26 +26 @@\n-step 25\n+step 25, cached\n`;
  writeFileSync(join(s.dirs.out, "handover.patch"), hand);
  assert.deepEqual((await readOut(s.dirs, env)).files, {}, "Pendulum reads no handover.patch from $PENDULUM_OUT");
  assert.equal(await s.checker.now(), undefined);
  assert.equal(s.checker.refused(), "", "no Block for it");
  // Its edit, made as files, is handed over with full ids.
  put(s.dir, ci, lines({ 25: "step 25, cached" }));
  assert.match((await s.checker.now()).patch, /^index [0-9a-f]{40}\.\.[0-9a-f]{40} 100644$/m);
});

test("hand-over dir: a revert later in the stage drops what that stage published earlier (#875 finding 1)", async () => {
  const r = repos({ [ci]: lines() });
  const s = await stage(r);
  put(s.dir, ci, lines({ 25: "step 25, cached" }));
  assert.match((await s.publish()).patch, /^\+step 25, cached$/m, "published once");
  assert.equal(await s.publish(), undefined, "unchanged since: it stands");
  put(s.dir, ci, lines());
  assert.equal(await s.publish(), "", "reverted in the same stage: dropped");
  assert.equal(await s.publish(), undefined, "dropped stays dropped");
});

test("hand-over dir: a conflict redone for only some of its files is refused, naming the rest; redone whole, it goes out (#875 finding 2)", async () => {
  const r = repos({ [ci]: lines(), CODEOWNERS: "* @acme/core\n" });
  const first = await stage(r);
  put(first.dir, ci, lines({ 25: "step 25, cached" }));
  put(first.dir, "CODEOWNERS", "* @acme/infra\n");
  const published = (await first.checker.now()).patch;
  mainMoves(r, { [ci]: lines({ 25: "step 25, main" }) });
  git(r.work, "pull", "-q", "--no-rebase", "origin", "main");
  git(r.work, "push", "-q", "origin", "HEAD:pendulum/7");
  const s = await stage(r, published);
  assert.deepEqual(s.laid.pending, [".github/workflows/ci.yml", "CODEOWNERS"]);
  put(s.dir, ci, lines({ 25: "step 25, cached and main" }));
  assert.equal(await s.checker.now(), undefined, "CODEOWNERS would be dropped unsaid");
  assert.match(s.checker.refused(), /leaves undone the published hand-over of CODEOWNERS, not laid since the published one conflicts with commit [0-9a-f]{12}'s change to \.github\/workflows\/ci\.yml: redo it/);
  put(s.dir, "CODEOWNERS", "* @acme/infra\n");
  assert.deepEqual((await s.publish()).files, [".github/workflows/ci.yml", "CODEOWNERS"]);
  assert.equal(await s.publish(), undefined, "once published, no conflict is pending");
});

test("hand-over dir: over 64 MB of protected files and no edit is no hand-over and no Block: only changed bytes are read back (#875 finding 3)", async () => {
  const mb = (n, c) => Buffer.alloc(n * 1024 * 1024, c);
  const r = repos({ ".github/a.bin": mb(35, "a"), ".github/b.bin": mb(35, "b"), [ci]: lines() });
  const s = await stage(r);
  assert.equal(readFileSync(join(s.dir, ".github/b.bin")).length, 35 * 1024 * 1024, "laid whole");
  assert.equal(await s.checker.now(), undefined);
  assert.equal(s.checker.refused(), "");
  put(s.dir, ci, lines({ 25: "step 25, cached" }));
  assert.deepEqual((await s.checker.now()).files, [ci], "an edit beside them is built from its own bytes");
});

test("hand-over dir: a removed directory is refused, never read as every file deleted (#875 finding 4)", async () => {
  const r = repos({ [ci]: lines(), CODEOWNERS: "* @acme/core\n" });
  const s = await stage(r);
  rmSync(s.dir, { recursive: true });
  assert.equal(await s.checker.now(), undefined);
  assert.match(s.checker.refused(), /^the hand-over \(\$PENDULUM_HANDOVER\) is gone: /);
});

test("hand-over dir: a change of type is named as one, not as a conflict with the branch (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const s = await stage(r);
  rmSync(join(s.dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(s.dir, ".github/workflows"), "f\n");
  assert.equal(await s.checker.now(), undefined);
  assert.equal(s.checker.refused(), "the hand-over ($PENDULUM_HANDOVER) turns .github/workflows, a directory on the branch, into a file: a person makes that change of type by hand; Pendulum did not publish it");
  // The same published by hand and checked against the branch: named the same way.
  const t = await stage(r);
  const patch = `diff --git a/.github/workflows b/.github/workflows\nnew file mode 100644\nindex ${"0".repeat(40)}..${execFileSync("git", ["-C", r.work, "hash-object", "-w", "--stdin"], { input: "f\n", env, encoding: "utf8" }).trim()}\n--- /dev/null\n+++ b/.github/workflows\n@@ -0,0 +1 @@\n+f\n`;
  const checked = await t.outbox.handover(patch);
  assert.equal(checked.problem, "turns .github/workflows, a directory on main, into a file: a person makes that change of type by hand");
});

test("hand-over dir: a session's directory is kept per issue, inside the clone's git directory, and laid again when Pendulum publishes anew (#875 finding 6)", async () => {
  const r = repos({ [ci]: lines() });
  const sessionEnv = { ...env, PENDULUM_HANDOVER: "" };
  const opts = { protectedList: PENDULUM_PROTECTED, env: sessionEnv };
  const outside = mkdtempSync(join(r.root, "outside-"));
  await assert.rejects(sessionHandoverFor(r.work, 7, { ...opts, env: { ...env, PENDULUM_HANDOVER: outside } }), /not this clone's /);
  const hd = await sessionHandoverFor(r.work, 7, { ...opts, published: null });
  put(hd, ci, lines({ 25: "step 25, cached" }));
  await assert.rejects(makeSessionHandover(r.work, 8, opts), (e) => e.message.includes(`${hd} holds #7's hand-over; deliver #7 first`));
  assert.equal(readFileSync(join(hd, ci), "utf8"), lines({ 25: "step 25, cached" }), "#7's edit kept");
  assert.equal(await sessionHandoverFor(r.work, 7, { ...opts, published: null }), hd, "named again, not laid over");
  assert.equal(readFileSync(join(hd, ci), "utf8"), lines({ 25: "step 25, cached" }));
  // Pendulum published another since: an edited directory is refused, an unedited one laid again with it.
  const other = await stage(r);
  put(other.dir, ci, lines({ 2: "two" }));
  const published = (await other.checker.now()).patch;
  await assert.rejects(sessionHandoverFor(r.work, 7, { ...opts, published }), /#7's hand-over on the issue has changed since .* was laid \(published anew, or applied\), and this session has edited it; deliver it first/);
  put(hd, ci, lines());
  assert.equal(await sessionHandoverFor(r.work, 7, { ...opts, published }), hd);
  assert.equal(readFileSync(join(hd, ci), "utf8"), lines({ 2: "two" }), "laid again with the newer one");
  put(hd, ci, lines({ 2: "two", 4: "four" }));
  await sessionHandoverFor(r.work, 7, { ...opts, published });
  assert.equal(readFileSync(join(hd, ci), "utf8"), lines({ 2: "two", 4: "four" }), "the same one: never laid over the session's edits");
});

test("hand-over dir: a published hand-over a person applied is history: its conflict with main is not laid, asks no redo and Blocks nothing; unapplied it Blocks (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const first = await stage(r);
  put(first.dir, ci, lines({ 25: "step 25, cached" }));
  const published = (await first.checker.now()).patch;
  // The person applied it with a tweak of their own, merged, and took the label off.
  mainMoves(r, { [ci]: lines({ 25: "step 25, cached (tweaked)" }) });
  git(r.work, "pull", "-q", "--no-rebase", "origin", "main");
  git(r.work, "push", "-q", "origin", "HEAD:pendulum/7");
  const posted = { patch: published, text: "comment" };
  const done = await stage(r, published, { applied: true });
  assert.deepEqual([done.laid.laid, done.laid.pending, done.laid.conflict], [false, null, null]);
  assert.equal(readFileSync(join(done.dir, ci), "utf8"), lines({ 25: "step 25, cached (tweaked)" }), "B alone");
  assert.equal(inFiles({ issue: 7, issueTitle: "t", issueBody: "b", handover: published, handoverConflict: done.laid.conflict })[HANDOVER_CONFLICT_FILE], undefined, "no redo note");
  const now = await done.publish();
  assert.equal(now, undefined, "no edit: nothing to decide");
  assert.equal(done.checker.refused(), "", "no Block");
  assert.equal(handoverLabel({ handover: now, current: carriedHandover(now, posted), applied: true, posted }), null, "the comment stands and the label stays off");
  // Unapplied (the label still on), the same conflict must be redone.
  const open = await stage(r, published);
  assert.deepEqual(open.laid.pending, [ci]);
  assert.equal(await open.checker.now(), undefined);
  assert.match(open.checker.refused(), /leaves undone the published hand-over of \.github\/workflows\/ci\.yml/);
  // Every route asks whether it was applied before laying it.
  const handoff = readFileSync(join(import.meta.dirname, "../scripts/lib/handoff.mjs"), "utf8");
  assert.match(handoff, /laid = await prepareHandover\(outbox, dirs\.handover, handover, env, \{ applied: !!handover && \(await handoverApplied\(repo, issue, opts\)\), input:/);
  const local = readFileSync(join(import.meta.dirname, "../scripts/local.mjs"), "utf8");
  assert.match(local, /const applied = !!published && \(await handoverApplied\(clone\.repo, issue, clone\.opts\)\);\n\s+const hd = await sessionHandoverFor\(clone\.dir, issue, \{ published, applied,/);
});

test("hand-over dir: S moves only when Pendulum's comment is written: a failed write sends it again, a write before a failed publish counts (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const first = await stage(r);
  put(first.dir, ci, lines({ 25: "A" }));
  const p1 = (await first.publish()).patch;
  // (a) The comment write fails (syncHandover reports nothing) though the publish resolves: the next publish sends it again.
  const a = await stage(r, p1);
  put(a.dir, ci, lines({ 25: "C" }));
  const c = await a.checker.now();
  a.checker.written();
  assert.match((await a.checker.now()).patch, /^\+C$/m, "the edit is not lost");
  a.checker.written()("an older patch");
  assert.match((await a.checker.now()).patch, /^\+C$/m, "a write of something else moves nothing");
  a.checker.written()(c.patch);
  assert.equal(await a.checker.now(), undefined, "written: it stands");
  // (b) The comment is written with P2, then the publish throws: P2 is S, so going back to P1's content is a change.
  const b = await stage(r, p1);
  put(b.dir, ci, lines({ 25: "B" }));
  const p2 = await b.checker.now();
  const written = b.checker.written();
  written(p2.patch);
  put(b.dir, ci, lines({ 25: "A" }));
  assert.equal((await b.checker.now()).patch, p1, "P1 goes out again over the comment's P2");
});

test("hand-over dir: a session's directory laid while a conflict was pending is laid again once it is applied, and Blocks no more (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const sessionEnv = { ...env, PENDULUM_HANDOVER: "" };
  const opts = { protectedList: PENDULUM_PROTECTED, env: sessionEnv };
  const first = await stage(r);
  put(first.dir, ci, lines({ 25: "worker" }));
  const published = (await first.checker.now()).patch;
  mainMoves(r, { [ci]: lines({ 25: "worker, tweaked" }) });
  git(r.work, "pull", "-q", "--no-rebase", "origin", "main");
  const scratch = mkdtempSync(join(r.root, "scratch-"));
  await sessionHandoverFor(r.work, 7, { ...opts, published, applied: false });
  assert.match((await sessionHandover(r.work, 7, { ...opts, scratch })).problem, /^leaves undone the published hand-over/);
  // Someone who can write took the label off: handover-dir lays it again from B alone, and deliver has nothing to decide.
  await sessionHandoverFor(r.work, 7, { ...opts, published, applied: true });
  assert.equal(await sessionHandover(r.work, 7, { ...opts, scratch }), undefined);
});

test("hand-over dir: what was laid survives gc: only B's blobs are named by id, a laid change is read back as bytes (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const sessionEnv = { ...env, PENDULUM_HANDOVER: "" };
  const opts = { protectedList: PENDULUM_PROTECTED, env: sessionEnv };
  const first = await stage(r);
  put(first.dir, ci, lines({ 25: "worker" }));
  const published = (await first.checker.now()).patch;
  const hd = await sessionHandoverFor(r.work, 7, { ...opts, published });
  assert.equal(readFileSync(join(hd, ci), "utf8"), lines({ 25: "worker" }));
  git(r.work, "-c", "gc.reflogExpire=now", "gc", "-q", "--prune=now");
  const scratch = mkdtempSync(join(r.root, "scratch-"));
  assert.equal(await sessionHandover(r.work, 7, { ...opts, scratch }), undefined, "untouched after gc: nothing to decide");
  put(hd, ci, lines({ 25: "worker", 3: "more" }));
  assert.match((await sessionHandover(r.work, 7, { ...opts, scratch })), /^\+more$/m);
});

test("hand-over dir: a session's PENDULUM_HANDOVER is the clone's own pendulum-handover or nothing; applied, $PENDULUM_IN carries no patch to redo (#875)", async () => {
  const r = repos({ [ci]: lines() });
  const gitDir = git(r.work, "rev-parse", "--absolute-git-dir");
  for (const elsewhere of [join(gitDir, "refs"), gitDir, join(r.root, "x")]) assert.throws(() => sessionHandoverDir(r.work, { ...env, PENDULUM_HANDOVER: elsewhere }), /not this clone's .*pendulum-handover/);
  assert.equal(sessionHandoverDir(r.work, { ...env, PENDULUM_HANDOVER: join(gitDir, "pendulum-handover") }), join(gitDir, "pendulum-handover"));
  const handoff = readFileSync(join(import.meta.dirname, "../scripts/lib/handoff.mjs"), "utf8");
  assert.match(handoff, /inFiles\(\{[^\n]*handover: laid\.applied \? null : handover, handoverConflict: laid\.conflict,/);
});
