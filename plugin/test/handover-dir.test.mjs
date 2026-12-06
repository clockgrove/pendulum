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
import { HANDOVER_CONFLICT_FILE, OUT_FILES, handoffDirs, handoverChecker, handoverIn, inFiles, prepareHandover, readOut } from "../scripts/lib/handoff.mjs";
import { applyHandover, dropSessionHandover, makeSessionHandover, sessionHandover, sessionHandoverDir } from "../scripts/local.mjs";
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
  writeFileSync(join(dir, f), typeof v === "string" ? v : v.text);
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

/** One stage's hand-over, as worker.mjs and review.mjs run it: dirs, laid at the first render, checked at publish. */
async function stage(r, published = null) {
  const outbox = await box(r);
  const dirs = await handoffDirs(env, mkdtempSync(join(r.root, "tmp-")));
  const laid = await prepareHandover(outbox, dirs.handover, published, env);
  const checker = handoverChecker(() => handoverIn(outbox, dirs.handover, laid, env), outbox);
  return { outbox, dirs, laid, dir: dirs.handover, checker };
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

test("hand-over dir: the published hand-over is laid on at the next stage's start, goes out again unedited, and reverting it drops it (#875)", async () => {
  const r = repos({ [ci]: lines(), CODEOWNERS: "* @acme/core\n" });
  const first = await stage(r);
  put(first.dir, ci, lines({ 25: "step 25, cached" }));
  put(first.dir, "CODEOWNERS", null);
  const published = (await first.checker.now()).patch;
  const next = await stage(r, published);
  assert.deepEqual([next.laid.laid, next.laid.conflict], [true, null]);
  assert.equal(readFileSync(join(next.dir, ci), "utf8"), lines({ 25: "step 25, cached" }), "laid in the work tree");
  assert.equal(existsSync(join(next.dir, "CODEOWNERS")), false);
  assert.equal((await next.checker.now()).patch, published, "unedited, it goes out as published");
  put(next.dir, ci, lines());
  put(next.dir, "CODEOWNERS", "* @acme/core\n");
  assert.equal(await next.checker.now(), "", "reverted: the published hand-over is dropped");
});

test("hand-over dir: main changed the file since: a clean merge is laid merged and only the worker's hunk goes out; a conflict leaves B and $PENDULUM_IN says redo (#875)", async () => {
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
  const merged = await clean.checker.now();
  assert.equal((merged.patch.match(/^@@ /gm) || []).length, 1, merged.patch);
  assert.match(merged.patch, /^\+step 25, cached$/m);
  // Conflict: main changed the worker's line.
  mainMoves(r, { [ci]: lines({ 3: "step 3, main", 25: "step 25, main" }) });
  git(r.work, "pull", "-q", "--no-rebase", "origin", "main");
  git(r.work, "push", "-q", "origin", "HEAD:pendulum/7");
  const clash = await stage(r, published);
  assert.deepEqual([clash.laid.laid, clash.laid.conflict], [false, "conflicts with pendulum/7's change to .github/workflows/ci.yml"]);
  assert.equal(readFileSync(join(clash.dir, ci), "utf8"), lines({ 3: "step 3, main", 25: "step 25, main" }), "B, untouched");
  const handed = inFiles({ issue: 7, issueTitle: "t", issueBody: "b", handover: published, handoverConflict: clash.laid.conflict });
  assert.match(handed[HANDOVER_CONFLICT_FILE], /^The hand-over Pendulum published \(`\$PENDULUM_IN\/handover\.patch`\) conflicts with pendulum\/7's change to \.github\/workflows\/ci\.yml, so it is not in `\$PENDULUM_HANDOVER`.*Redo the change there/);
  assert.equal(await clash.checker.now(), undefined, "not redone: the published one stands, never silently dropped");
  put(clash.dir, ci, lines({ 3: "step 3, main", 25: "step 25, cached and main" }));
  assert.match((await clash.checker.now()).patch, /^-step 25, main\n\+step 25, cached and main$/m, "redone against B");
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
  dropSessionHandover(r.work, sessionEnv);
  assert.equal(existsSync(hd), false);
  assert.equal(await sessionHandover(r.work, 7, { protectedList: PENDULUM_PROTECTED, env: sessionEnv, scratch }), undefined);
  // The next session's directory has what Pendulum published laid on.
  await makeSessionHandover(r.work, 7, { published: got.patch, protectedList: PENDULUM_PROTECTED, env: sessionEnv });
  assert.equal(readFileSync(join(hd, ci), "utf8"), lines({ 25: "step 25, cached" }));
  assert.equal((await checker.now()).patch, got.patch);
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
