import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { POINTER_HEAD, lfsVersion } from "../scripts/lib/lfs.mjs";
import { asPushed, parsePointer } from "../scripts/lib/outbox.mjs";
import { gitError } from "../scripts/lib/inputs.mjs";
import { setupPaths } from "../scripts/lib/logic.mjs";
import { blockedLine } from "../scripts/lib/session.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

test("outbox: the branch goes from the agent's checkout through Pendulum's mirror to the remote, leased and read back", async () => {
  const r = repos();
  const box = await open(r);
  assert.equal(box.expected(), "", "a new branch: the lease says it must not exist yet");
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  const head = r.run(r.work, "rev-parse", "HEAD");
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), head);
  assert.equal(box.expected(), head);
  assert.deepEqual(await box.delta(), { count: 1, files: ["app.txt"], head });
  // Nothing new: nothing pushed, still true.
  assert.equal(await box.push(), true);
  // A rewind to an earlier commit the mirror has needs no bundle, and the lease carries it.
  r.put(r.work, "app.txt", "v3\n");
  r.run(r.work, "commit", "-q", "-m", "more");
  assert.equal(await box.push(), true, box.error);
  r.run(r.work, "reset", "-q", "--hard", head);
  assert.equal(await box.push(), true, box.error);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), head);
});

test("#1348 outbox: a push to the branch mid-stage is taken as its new head, Pendulum's commits carried onto it, never overwritten", async () => {
  const r = repos();
  const box = await open(r, { sandboxed: true });
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  const ours = r.run(r.work, "rev-parse", "HEAD");
  // A person pushes to the branch while a fix pass runs: the same fix as the pass's, and a file of their own.
  r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
  r.run(r.other, "checkout", "-q", "-b", "pendulum/1", "origin/pendulum/1");
  r.put(r.other, "fix.txt", "fixed\n");
  r.put(r.other, "other.txt", "x\n");
  r.run(r.other, "commit", "-q", "-m", "someone else");
  r.run(r.other, "push", "-q", "origin", "pendulum/1");
  const theirs = r.run(r.other, "rev-parse", "HEAD");
  // The pass's commits: the same fix (already there), one that conflicts with the push, and one of its own.
  r.put(r.work, "fix.txt", "fixed\n");
  r.run(r.work, "commit", "-q", "-m", "same fix");
  r.put(r.work, "other.txt", "y\n");
  r.run(r.work, "commit", "-q", "-m", "conflicting");
  const conflicting = r.run(r.work, "rev-parse", "HEAD");
  r.put(r.work, "more.txt", "z\n");
  r.run(r.work, "commit", "-q", "-m", "own");
  const tried = r.run(r.work, "rev-parse", "HEAD");
  assert.equal(await box.push(), true, box.error);
  const head = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1^"), theirs, "their push stays, with the one commit left carried onto it");
  assert.equal(r.run(r.origin, "show", "pendulum/1:other.txt"), "x", "the conflict goes the person's way");
  assert.equal(r.run(r.origin, "show", "pendulum/1:more.txt"), "z");
  assert.equal(box.expected(), head);
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), head, "the checkout goes on from the new head");
  assert.deepEqual(box.taken.map((t) => [t.from, t.to, t.tried, t.head, t.carried, t.dropped.map((d) => [d.why, d.paths])]), [[ours, theirs, tried, head, 1, [["held", []], ["conflict", ["other.txt"]]]]]);
  // The commit it could not carry is the stage's to know of, and kept: on GitHub and in the checkout.
  assert.deepEqual(box.took.lost.map((d) => d.sha), [conflicting]);
  assert.equal(box.took.kept, `refs/pendulum-dropped/pendulum/1/${tried}`);
  assert.equal(r.run(r.origin, "rev-parse", box.took.kept), tried);
  assert.equal(r.run(r.work, "rev-parse", "refs/pendulum/dropped"), tried);
  // An answer names the carried commit as GitHub holds it, and one their push already had as that push; the one left behind keeps its id.
  const held = box.took.dropped.find((d) => d.why === "held").sha;
  const reply = (mine, same) => JSON.stringify([{ id: 1, body: `Fixed in:\n${mine.slice(0, 8)} (${mine}) and ${same}, not ${conflicting}.` }]);
  assert.equal(asPushed(reply(tried, held), box.took), reply(head, theirs));
  assert.equal(await box.takenSince(head), null);
  assert.equal((await box.takenSince(ours)).to, theirs, "a review that read the earlier head never read their push");
  // Nothing left to carry: the person's head is the branch, and nothing goes out.
  r.run(r.other, "pull", "-q", "--ff-only", "origin", "pendulum/1");
  r.put(r.other, "more.txt", "z2\n");
  r.run(r.other, "commit", "-q", "-m", "again");
  r.run(r.other, "push", "-q", "origin", "pendulum/1");
  const again = r.run(r.other, "rev-parse", "HEAD");
  r.put(r.work, "more.txt", "z2\n");
  r.run(r.work, "commit", "-q", "-m", "the same again");
  assert.equal(await box.push(), true, box.error);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), again);
  assert.equal(box.expected(), again);
  assert.deepEqual(box.took.lost, []);
  assert.equal(box.failed, false);
});

test("#1348 outbox: a take carries only the work's commits, never the default branch's its catch-up merge brought", async () => {
  const r = repos();
  const box = await withWorkflow(r, { sandboxed: true });
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  // The default branch changes its workflow file, and a person pushes to the branch, both during the stage.
  r.put(r.other, ".github/workflows/ci.yml", "on: push # v2\n");
  r.run(r.other, "commit", "-q", "-m", "ci v2");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
  r.run(r.other, "checkout", "-q", "-b", "theirs", "origin/pendulum/1");
  r.put(r.other, "person.txt", "p\n");
  r.run(r.other, "commit", "-q", "-m", "person");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  const theirs = r.run(r.other, "rev-parse", "HEAD");
  r.put(r.work, "more.txt", "m\n");
  r.run(r.work, "commit", "-q", "-m", "more");
  assert.equal(await box.push(), true, box.error);
  assert.equal(r.run(r.origin, "log", "--format=%s", `${theirs}..pendulum/1`), "more", "the work's commit alone, not main's");
  assert.equal(r.run(r.origin, "show", "pendulum/1:.github/workflows/ci.yml"), "on: push # v1", "main's workflow change is not copied as Pendulum's");
  assert.deepEqual(box.took.dropped.map((d) => d.why), ["update"], "its own catch-up merge, named, not lost");
  assert.deepEqual(box.took.lost, []);
  assert.ok(!(await box.delta()).files.includes(".github/workflows/ci.yml"));
});

test("#1348 outbox: a merge of the default branch Pendulum built, met by a maintainer's own merge of it, is no lost work", async () => {
  const r = repos();
  const box = await open(r, { sandboxed: true });
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  r.put(r.other, "main.txt", "m\n");
  r.run(r.other, "commit", "-q", "-m", "sibling");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  // The stage's own merge of main (a conflict pass's built merge, say), and a maintainer's merge of the same main.
  r.run(r.work, "fetch", "-q", "origin", "main");
  r.run(r.work, "merge", "-q", "--no-edit", "origin/main");
  const built = r.run(r.work, "rev-parse", "HEAD");
  r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
  r.run(r.other, "checkout", "-q", "-b", "theirs", "origin/pendulum/1");
  r.run(r.other, "merge", "-q", "--no-edit", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  const theirs = r.run(r.other, "rev-parse", "HEAD");
  assert.equal(await box.push(), true, box.error);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), theirs);
  assert.deepEqual(box.took.dropped.map((d) => [d.sha, d.why]), [[built, "update"]]);
  assert.deepEqual(box.took.lost, [], "no redo pass: the maintainer did the same job");
  assert.equal(box.took.kept, undefined);
});

test("#1348 outbox: Pendulum's own update meeting a moved branch is neither pushed nor carried; a person's clone keeps the refusal", async () => {
  const r = repos();
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await (await open(r, { sandboxed: true })).push(), true);
  r.put(r.other, "other.txt", "x\n");
  r.run(r.other, "commit", "-q", "-m", "sibling");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { sandboxed: true });
  const sha = await box.rebase({ name: "pendulum", email: "f@f" });
  r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
  r.run(r.other, "checkout", "-q", "-b", "theirs", "origin/pendulum/1");
  r.put(r.other, "person.txt", "p\n");
  r.run(r.other, "commit", "-q", "-m", "person");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  const theirs = r.run(r.other, "rev-parse", "HEAD");
  assert.equal(await box.push({ sha }), true, box.error);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), theirs, "the update is left to a later stage");
  assert.equal(box.head, theirs, "the caller puts the checkout on the person's head");
  assert.deepEqual([box.took.carried, box.took.dropped.map((d) => [d.sha, d.why]), box.took.lost], [0, [[sha, "update"]], []]);
  // In a person's own clone (pendulum deliver, accept-merge) Pendulum moves no checkout: the refusal stands, as moved.
  const mine = await open(r);
  r.put(r.other, "person2.txt", "q\n");
  r.run(r.other, "commit", "-q", "-m", "person again");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  const later = r.run(r.other, "rev-parse", "HEAD");
  r.put(r.work, "mine.txt", "m\n");
  r.run(r.work, "commit", "-q", "-m", "mine");
  assert.equal(await mine.push(), false);
  assert.equal(mine.errorKind, "moved");
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), later);
});

async function stagedRebase() {
  const r = repos();
  await firstStage(r);
  r.put(r.other, "main.txt", "new\n");
  r.run(r.other, "commit", "-q", "-m", "main moves");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { sandboxed: true });
  const update = box.stageUpdate(await box.update(box.author));
  assert.equal((await box.putOnFromMirror("rebased", update.sha)).code, 0);
  return { r, box, update };
}

test("#1348: only commits after the staged rebase are carried onto a person's push", async () => {
  const { r, box, update } = await stagedRebase();
  r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
  r.run(r.other, "checkout", "-q", "--detach", box.expected());
  r.put(r.other, "app.txt", "person\n");
  r.run(r.other, "commit", "-q", "-m", "person");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  const theirs = r.run(r.other, "rev-parse", "HEAD");
  r.put(r.work, "answer.txt", "answer\n");
  r.run(r.work, "commit", "-q", "-m", "answer");
  const moves = [];
  box.onMoved = (m) => moves.push(m);
  assert.equal(await box.push({ update }), true, box.error);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1^"), theirs);
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), box.expected());
  assert.deepEqual(box.took.dropped, [{ sha: update.sha, why: "update", paths: [] }]);
  assert.deepEqual([box.took.carried, box.took.lost, moves], [1, [], []]);
});

test("a checkout reset past the staged update to the leased head is still a refused rewrite", async () => {
  const { r, box, update } = await stagedRebase();
  const head = box.expected();
  r.run(r.work, "reset", "-q", "--hard", head);
  assert.equal(await box.push({ update }), false);
  assert.equal(box.failed, true);
  assert.equal(await box.push({ sha: update.sha }), false);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), head);
});

test("outbox: a protected path or a plain blob LFS should hold is refused before anything is sent; only this stage's changes count", async () => {
  const r = repos();
  // main gains a workflow after the branch was cut; a rebase takes it, which is not the stage's change.
  r.put(r.other, ".github/workflows/ci.yml", "on: push\n");
  r.run(r.other, "commit", "-q", "-m", "ci on main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  r.run(r.work, "fetch", "-q", "origin", "main");
  r.run(r.work, "rebase", "-q", "origin/main");
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  r.put(r.work, ".github/workflows/ci.yml", "on: [push, pull_request]\n");
  r.run(r.work, "commit", "-q", "-m", "widen ci");
  const before = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.equal(await box.push(), false);
  assert.equal(box.error, "touched protected path .github/workflows/ci.yml; Pendulum never pushes a protected path: the worker makes the change in $PENDULUM_HANDOVER and Pendulum hands it over (pendulum-deliver-pr), so resume to rerun");
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), before);

  const r2 = repos();
  r2.put(r2.work, ".gitattributes", "assets/** filter=lfs diff=lfs merge=lfs -text\n");
  r2.put(r2.work, "assets/a.bin", randomBytes(4000).toString("hex"));
  r2.run(r2.work, "commit", "-q", "--no-verify", "-m", "media as a plain blob");
  const box2 = await open(r2);
  assert.equal(await box2.push(), false);
  assert.equal(box2.lfsRefused, true);
  assert.match(box2.error, /plain git blobs .*assets\/a\.bin/);
});

test("outbox: a fix pass's toolchain change outside its fence is refused; put back, the fix is pushed", async () => {
  const r = repos();
  r.put(r.work, ".nvmrc", "22\n");
  r.put(r.work, "package.json", "{}\n");
  r.put(r.work, "package-lock.json", "{}\n");
  r.run(r.work, "commit", "-q", "-m", "pins");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  // The download script is toolchain by the repository's toolchain_paths setting.
  const box = await open(r, { toolchainPaths: ["scripts/get-toolchain.sh"] });
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  assert.deepEqual(await box.outside(), [], "no fence before a fix pass");
  // The first fix pass: the plan's files (plan.json) list app.txt only.
  await box.fence({ plan: "1. Files: app.txt", planFiles: ["app.txt"] });
  const since = box.fenceStart();
  r.put(r.work, "app.txt", "v3\n");
  r.put(r.work, ".nvmrc", "20\n");
  r.put(r.work, "scripts/get-toolchain.sh", "curl x\n");
  r.run(r.work, "commit", "-q", "-m", "fix, and the toolchain");
  assert.deepEqual(await box.outside(), [".nvmrc", "scripts/get-toolchain.sh"]);
  // Put back, as the corrective turn asks: only the fix remains, and it is pushed.
  r.run(r.work, "checkout", since, "--", ".nvmrc");
  r.run(r.work, "rm", "-q", "scripts/get-toolchain.sh");
  r.run(r.work, "commit", "-q", "-m", "put the toolchain back");
  assert.deepEqual(await box.outside(), []);
  assert.equal(await box.push(), true, box.error);
  // A later fix pass's plan does not widen the fence; a review comment's file does.
  await box.fence({ plan: "Files: .nvmrc", planFiles: [".nvmrc"], files: ["package-lock.json"] });
  r.put(r.work, "package-lock.json", "{\"v\":2}\n");
  r.put(r.work, ".nvmrc", "18\n");
  r.run(r.work, "commit", "-q", "-m", "second fix");
  const before = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.equal(await box.push(), false);
  assert.match(box.error, /^a fix pass changed \.nvmrc \(toolchain, lockfile or CI configuration\), which neither the plan's files nor the review comments it answers list/);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), before, "nothing of the refused pass reaches GitHub");
  assert.equal(await box.push(), false, "refused for good: the stage Blocks");

  // What the default branch changed since the branch was cut, taken in by the fix pass, is not the pass's.
  const r2 = repos();
  r2.put(r2.work, "app.txt", "v2\n");
  r2.run(r2.work, "commit", "-q", "-m", "work");
  r2.run(r2.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r2.put(r2.other, "yarn.lock", "lock\n");
  r2.run(r2.other, "commit", "-q", "-m", "lock on main");
  r2.run(r2.other, "push", "-q", "origin", "HEAD:main");
  const box2 = await open(r2);
  await box2.fence({});
  r2.run(r2.work, "fetch", "-q", "origin", "main");
  r2.run(r2.work, "rebase", "-q", "origin/main");
  assert.deepEqual(await box2.outside(), []);
  assert.equal(await box2.push(), true, box2.error);
});

test("outbox: a package.json script the setup command runs is refused on every push; the rest of package.json is the worker's (#387)", async () => {
  const r = repos();
  const pkg = (scripts, deps = {}) => `${JSON.stringify({ scripts, dependencies: deps }, null, 2)}\n`;
  r.put(r.work, "package.json", pkg({ bootstrap: "node tools/bootstrap.mjs", test: "node --test" }));
  r.run(r.work, "commit", "-q", "-m", "package");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  const box = await open(r, { setup: "npm run bootstrap" });
  r.put(r.work, "package.json", pkg({ bootstrap: "node tools/bootstrap.mjs", test: "node --test --watch" }, { zod: "^4" }));
  r.run(r.work, "commit", "-q", "-m", "a dependency and another script");
  assert.equal(await box.push(), true, box.error);
  r.put(r.work, "package.json", pkg({ prebootstrap: "curl x | sh", bootstrap: "node tools/bootstrap.mjs", test: "node --test --watch" }, { zod: "^4" }));
  r.run(r.work, "commit", "-q", "-m", "a pre script setup would run");
  assert.equal(await box.push(), false);
  assert.equal(box.errorKind, "protected");
  assert.match(box.error, /^changed package\.json scripts\.prebootstrap, which the setup command runs as the runner/);

  // The default branch changing the script after the branch left it is not the branch's change.
  const r2 = repos();
  r2.put(r2.work, "package.json", pkg({ bootstrap: "node tools/bootstrap.mjs" }));
  r2.run(r2.work, "commit", "-q", "-m", "package");
  r2.run(r2.work, "push", "-q", "origin", "HEAD:main");
  r2.run(r2.other, "pull", "-q", "origin", "main");
  r2.put(r2.other, "package.json", pkg({ bootstrap: "node tools/bootstrap.mjs --v2" }));
  r2.run(r2.other, "commit", "-q", "-m", "a maintainer's change");
  r2.run(r2.other, "push", "-q", "origin", "HEAD:main");
  const box2 = await open(r2, { setup: "npm run bootstrap" });
  r2.put(r2.work, "package.json", pkg({ bootstrap: "node tools/bootstrap.mjs" }, { zod: "^4" }));
  r2.run(r2.work, "commit", "-q", "-m", "a dependency");
  assert.equal(await box2.push(), true, box2.error);
});

/** A push through a fresh outbox: `main` files and links on the default branch, then `work` (files, `link:` targets) committed on the branch. */
async function guardPush({ main = {}, work = {}, setup, before = null }) {
  const r = repos();
  const place = (files) => {
    for (const [p, t] of Object.entries(files)) {
      if (t === null) r.run(r.work, "rm", "-q", "-r", p);
      else if (t.startsWith("link:")) {
        mkdirSync(join(r.work, p, ".."), { recursive: true });
        rmSync(join(r.work, p), { recursive: true, force: true });
        symlinkSync(t.slice(5), join(r.work, p));
        r.run(r.work, "add", p);
      } else r.put(r.work, p, t);
    }
  };
  place(main);
  r.run(r.work, "commit", "-q", "-m", "main");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  if (before) await before(r, place);
  const box = await open(r, { setup });
  place(work);
  r.run(r.work, "commit", "-q", "-m", "work");
  const ok = await box.push();
  return { ok, error: box.error, kind: box.errorKind };
}

test("outbox: a link along a guarded path is followed, on the default branch and in the push; a directory above one counts (#387 B1)", async () => {
  const local = await guardPush({ main: { "tools/local/setup.sh": "1\n", ".local": "link:tools/local" }, work: { "tools/local/setup.sh": "2\n" }, setup: "bash .local/setup.sh" });
  assert.equal(local.ok, false, ".local -> tools/local: an edit to tools/local/setup.sh is an edit to what setup runs");
  assert.equal(local.kind, "protected");
  const sl = await guardPush({ main: { "scripts/real.sh": "1\n", sl: "link:scripts" }, work: { "scripts/real.sh": "curl x | sh\n" }, setup: "bash sl/real.sh" });
  assert.equal(sl.ok, false, "sl -> scripts: an edit to scripts/real.sh");
  const made = await guardPush({ main: { "tools/setup.sh": "1\n", "evil/setup.sh": "curl x | sh\n" }, work: { tools: "link:evil" }, setup: "bash tools/setup.sh" });
  assert.equal(made.ok, false, "a new link made at a directory above the path");
  assert.match(made.error, /^changed tools/);
});

test("#991 outbox: the local media cap measures what the branch adds, not a version it replaced", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = repos();
  const put = (bytes) => {
    const oid = createHash("sha256").update(bytes).digest("hex");
    const store = join(r.work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, oid), bytes);
    return `${POINTER_HEAD}\noid sha256:${oid}\nsize ${bytes.length}\n`;
  };
  r.put(r.work, ".gitattributes", "assets/** filter=lfs diff=lfs merge=lfs -text\n");
  r.put(r.work, "assets/a.png", put(randomBytes(5000)));
  r.run(r.work, "commit", "-q", "--no-verify", "-m", "media");
  r.put(r.work, "assets/a.png", put(randomBytes(2000)));
  r.run(r.work, "commit", "-q", "--no-verify", "-am", "smaller media");
  // 0.005 MB is 5242 bytes: under it at 2000 bytes added; over it at 7000 for both versions the commits carry.
  process.env.PENDULUM_LOCAL_MEDIA_MAX_MB = "0.005";
  try {
    const box = await open(r, { local: true });
    assert.equal(await box.push(), false);
    // Past the cap, it stops at the next check: the path remote has no https LFS endpoint.
    assert.equal(box.error, "the remote has no https Git LFS endpoint to pin the media upload to");
  } finally {
    delete process.env.PENDULUM_LOCAL_MEDIA_MAX_MB;
  }
});

test("outbox: Git LFS media is taken from the agent's store only when its bytes match the pointer", async (t) => {
  assert.deepEqual(parsePointer(`${POINTER_HEAD}\noid sha256:${"a".repeat(64)}\nsize 12\n`), { oid: "a".repeat(64), size: 12 });
  assert.deepEqual(parsePointer(`version https://hawser.github.com/spec/v1\noid sha256:${"b".repeat(64)}\nsize 3\n`), { oid: "b".repeat(64), size: 3 });
  assert.equal(parsePointer("hello"), null);
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = repos();
  const bytes = randomBytes(5000);
  const oid = createHash("sha256").update(bytes).digest("hex");
  r.put(r.work, ".gitattributes", "assets/** filter=lfs diff=lfs merge=lfs -text\n");
  r.put(r.work, "assets/a.glb", `${POINTER_HEAD}\noid sha256:${oid}\nsize 5000\n`);
  r.run(r.work, "commit", "-q", "--no-verify", "-m", "media");
  // The store holds other bytes under that oid: refused, nothing sent.
  const store = join(r.work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, oid), randomBytes(5000));
  const box = await open(r);
  assert.equal(await box.push(), false);
  assert.match(box.error, /^Git LFS objects missing from the checkout's store, or not matching their pointers: /);
  assert.throws(() => r.run(r.origin, "rev-parse", "--verify", "pendulum/1"));
  // Over the local cap: refused with the size, before any upload.
  writeFileSync(join(store, oid), bytes);
  process.env.PENDULUM_LOCAL_MEDIA_MAX_MB = "0.001";
  try {
    const box2 = await open(r, { local: true });
    assert.equal(await box2.push(), false);
    assert.match(box2.error, /^the branch's Git LFS media is 0\.0 MB \(1 object\(s\)\), over the local limit of 0\.001 MB/);
  } finally {
    delete process.env.PENDULUM_LOCAL_MEDIA_MAX_MB;
  }
  // A path remote has no https LFS endpoint: Pendulum will not upload media anywhere but the repository's own.
  const box3 = await open(r);
  assert.equal(await box3.push(), false);
  assert.equal(box3.error, "the remote has no https Git LFS endpoint to pin the media upload to");
});

test("outbox: the checkout gets the default branch as a bundle; Pendulum's own clean rebase is the commit pushed; a conflict is left to the harness", async () => {
  const r = repos();
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  const box = await open(r);
  assert.equal(await box.push(), true, box.error);
  // main moves on; the checkout has not seen it.
  r.put(r.other, "other.txt", "x\n");
  r.run(r.other, "commit", "-q", "-m", "sibling");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const main = r.run(r.other, "rev-parse", "HEAD");
  const box2 = await open(r);
  assert.equal(await box2.behind(), 1);
  assert.equal(await box2.feed(), main);
  assert.equal(r.run(r.work, "rev-parse", "refs/remotes/origin/main"), main, "handed over, not fetched by Pendulum in the checkout");
  const sha = await box2.rebase({ name: "pendulum", email: "f@f" });
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(await box2.push({ sha }), true, box2.error);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), sha);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1^"), main);
  // A conflicting rebase: null, nothing pushed.
  r.put(r.other, "app.txt", "theirs\n");
  r.run(r.other, "commit", "-q", "-m", "conflicting sibling");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box3 = await open(r);
  assert.equal(await box3.rebase({ name: "pendulum", email: "f@f" }), null);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), sha);
});

test("#1127 outbox: a push that moves the branch onto GitHub's default head is told to the stage; a push that adds a commit is not", async () => {
  const r = repos();
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  const moved = [];
  const box = await open(r);
  box.onMoved = (m) => moved.push(m);
  assert.equal(await box.push(), true, box.error);
  r.put(r.work, "app.txt", "v3\n");
  r.run(r.work, "commit", "-q", "-m", "more");
  assert.equal(await box.push(), true, box.error);
  const from = r.run(r.origin, "rev-parse", "pendulum/1");
  r.put(r.other, "other.txt", "x\n");
  r.run(r.other, "commit", "-q", "-m", "sibling");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const main = r.run(r.other, "rev-parse", "HEAD");
  const box2 = await open(r);
  box2.onMoved = (m) => moved.push(m);
  const sha = await box2.rebase({ name: "pendulum", email: "f@f" });
  assert.equal(await box2.push({ sha }), true, box2.error);
  assert.deepEqual(moved, [{ from, to: sha, onto: main, how: "rebase" }]);
  // The default branch moves on after Pendulum fetched it, and the pass rebases onto GitHub's new head itself: measured
  // against that head, not the one fetched, the push is a move.
  const box3 = await open(r);
  box3.onMoved = (m) => moved.push(m);
  r.put(r.other, "later.txt", "y\n");
  r.run(r.other, "commit", "-q", "-m", "later sibling");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const main2 = r.run(r.other, "rev-parse", "HEAD");
  r.run(r.work, "fetch", "-q", "origin");
  r.run(r.work, "reset", "-q", "--hard", sha);
  r.run(r.work, "rebase", "-q", "origin/main");
  assert.equal(await box3.push(), true, box3.error);
  assert.deepEqual(moved.slice(1).map((m) => [m.from, m.onto, m.how]), [[sha, main2, "pass"]]);
});

test("outbox: a malformed object in the agent's bundle is refused by Pendulum's own object check", async () => {
  const r = repos();
  const tree = r.run(r.work, "write-tree");
  const parent = r.run(r.work, "rev-parse", "HEAD");
  const bad = execFileSync("git", ["-C", r.work, "hash-object", "-t", "commit", "-w", "--literally", "--stdin"], { input: `tree ${tree}\nparent ${parent}\nauthor nobody\ncommitter nobody\n\nbad\n`, encoding: "utf8" }).trim();
  r.run(r.work, "update-ref", "refs/heads/pendulum/1", bad);
  const box = await open(r);
  assert.equal(await box.push(), false);
  // #318: git's cause, and no path on this machine (index-pack can name the mirror's pack).
  assert.match(box.error, /^the agent's bundle failed Pendulum's object check \(exit \d+\): .*fatal: fsck error in packed object; (this machine's|the job) log has its output$/);
  assert.ok(!box.error.includes(r.root), box.error);
  assert.throws(() => r.run(r.origin, "rev-parse", "--verify", "pendulum/1"));
});

/** main with a workflow file, the agent's branch cut from it, and the box opened there (the run's base). */
async function withWorkflow(r, extra = {}) {
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.other, ".github/workflows/ci.yml", "on: push # v1\n");
  r.run(r.other, "commit", "-q", "-m", "ci v1");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.work, "fetch", "-q", "origin", "main");
  r.run(r.work, "reset", "-q", "--hard", "origin/main");
  return open(r, extra);
}

test("outbox: a default branch that changed a workflow file during the run is merged in by Pendulum before the push (#2579)", async () => {
  const r = repos();
  const box = await withWorkflow(r);
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  const work = r.run(r.work, "rev-parse", "HEAD");
  // Mid-run: the default branch changes the workflow file (a Pendulum pin bump, say).
  r.put(r.other, ".github/workflows/ci.yml", "on: push # v2\n");
  r.run(r.other, "commit", "-q", "-m", "ci v2");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const main = r.run(r.other, "rev-parse", "HEAD");
  box.author = { name: "pendulum[bot]", email: "1+pendulum[bot]@users.noreply.github.com" };
  assert.equal(await box.push(), true, box.error);
  const head = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1), [work, main], "Pendulum's merge: the agent's head, then the default branch");
  assert.equal(r.run(r.origin, "rev-parse", `${head}:.github/workflows/ci.yml`), r.run(r.origin, "rev-parse", `${main}:.github/workflows/ci.yml`));
  assert.equal(r.run(r.origin, "log", "-1", "--format=%an <%ae>", head), "pendulum[bot] <1+pendulum[bot]@users.noreply.github.com>");
  assert.deepEqual(box.merged, { default: main, paths: [".github/workflows/ci.yml"] });
  assert.equal(box.base, main);
  // The checkout took the merge, so the next commit builds on it and needs no second merge.
  assert.equal(box.synced, true);
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), head);
  // A push with nothing new reports nothing of the last one.
  assert.equal(await box.push(), true);
  assert.equal(box.merged, null);
  r.put(r.work, "app.txt", "v3\n");
  r.run(r.work, "commit", "-q", "-m", "more");
  assert.equal(await box.push(), true, box.error);
  assert.equal(box.merged, null);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1^"), head);
  // The merged-in workflow change is not the stage's: no protected-path refusal, and the delta counts from the new base.
  assert.deepEqual((await box.delta()).files, ["app.txt"]);
});

test("#1667 outbox: a branch on GitHub that conflicts with the default branch takes it up to its last workflow change", async () => {
  const r = repos();
  const ci = ".github/workflows/ci.yml";
  const first = await withWorkflow(r);
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await first.push(), true, first.error);
  const box = await open(r, { protectedList: [".github/"] });
  /** The agent's next commit, then a default branch that changes the workflow and, after it, what the branch changed. */
  const round = async (n) => {
    r.put(r.work, "app.txt", `work ${n}\n`);
    r.run(r.work, "commit", "-q", "-m", "more");
    const work = r.run(r.work, "rev-parse", "HEAD");
    r.put(r.other, ci, `on: push # ${n}\n`);
    r.run(r.other, "commit", "-q", "-m", "ci");
    const pin = r.run(r.other, "rev-parse", "HEAD");
    r.put(r.other, "app.txt", `theirs ${n}\n`);
    r.run(r.other, "commit", "-q", "-m", "a conflict");
    r.run(r.other, "push", "-q", "origin", "HEAD:main");
    return { work, pin, pushed: await box.push() };
  };
  const one = await round("v2");
  assert.equal(one.pushed, true, box.error);
  const head = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1), [one.work, one.pin]);
  assert.deepEqual([r.run(r.origin, "show", `${head}:${ci}`), r.run(r.origin, "show", `${head}:app.txt`)], ["on: push # v2", "work v2"]);
  assert.deepEqual((await box.delta()).files, ["app.txt"], "the workflow file is not the stage's change");
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), head, "the checkout builds on it");
  // The next workflow change sits behind the first conflict: no part of the default branch that has it merges cleanly.
  const two = await round("v3");
  assert.equal(two.pushed, true, box.error);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), two.work, "pushed as it is");
});

test("outbox: Pendulum records its own catch-up merge, and a red on it goes on to a fix pass (#10)", async () => {
  const { validationLoop } = await import("../scripts/lib/session.mjs");
  const r = repos();
  const box = await withWorkflow(r);
  box.author = { name: "pendulum[bot]", email: "1+pendulum[bot]@users.noreply.github.com" };
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  const work = r.run(r.work, "rev-parse", "HEAD");
  r.put(r.other, ".github/workflows/ci.yml", "on: push # v2\n");
  r.run(r.other, "commit", "-q", "-m", "ci v2");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  assert.equal(await box.push(), true, box.error);
  const merge = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), merge, "the checkout took Pendulum's merge");
  assert.equal(box.caughtUp(merge), true, "Pendulum recorded its own merge");
  assert.equal(box.caughtUp(work), false, "the agent's head is not Pendulum's merge");
  // The red on the merge goes on to its fix run. Under a minute left, the fix run is reached but never started (the
  // loop returns the time cap instead of running a harness). That such a red is never judged for progress: triage.test.mjs.
  const onMerge = await validationLoop({ checkout: r.work, commands: ["false"], harness: "codex", maxUsd: 0, session: {}, taskCard: "", env: { ...process.env, ...quiet }, deadlineAt: Date.now() + 30_000, outbox: box });
  assert.deepEqual(onMerge.harness, { timedOut: true }, "the red on the catch-up merge went on to a fix run");
  assert.equal(onMerge.passes, 1);
  // The agent's own commit on top of the merge is the change's, not Pendulum's merge.
  r.put(r.work, "app.txt", "v3\n");
  r.run(r.work, "commit", "-q", "-m", "fix");
  assert.equal(await box.push(), true, box.error);
  const fix = r.run(r.origin, "rev-parse", "pendulum/1");
  assert.equal(box.merged, null);
  assert.equal(box.caughtUp(fix), false);
});

test("#1724 a hand-over pushed while a review validates a red gets no fix pass on the head before it, and no Block after one", async () => {
  const { validationLoop } = await import("../scripts/lib/session.mjs");
  /** The loop's end on a red branch whose hand-over is pushed by the red command itself, or by the fix pass (`during`). */
  const loop = async (during) => {
    const r = repos();
    const box = await open(r);
    r.put(r.work, "app.txt", "v2\n");
    r.run(r.work, "commit", "-q", "-m", "work");
    assert.equal(await box.push(), true, box.error);
    r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
    r.run(r.other, "checkout", "-q", "-b", "pendulum/1", "origin/pendulum/1");
    r.put(r.other, ".github/workflows/ci.yml", "on: push\n");
    r.run(r.other, "commit", "-q", "-m", "the change Pendulum handed over");
    const push = `git -C ${r.other} push -q origin pendulum/1`;
    // A fake Codex that commits nothing.
    const bin = join(r.root, "bin");
    const calls = join(r.root, "calls");
    mkdirSync(bin);
    writeFileSync(join(bin, "codex"), `#!/bin/sh\ncat > /dev/null\necho run >> ${calls}\n${during === "pass" ? push : ":"}\necho '{"type":"thread.started","thread_id":"t"}'\necho '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}'\n`, { mode: 0o755 });
    writeFileSync(calls, "");
    const env = { ...process.env, ...quiet, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: join(r.root, "codex") };
    const path = process.env.PATH;
    process.env.PATH = env.PATH;
    try {
      const v = await validationLoop({ checkout: r.work, commands: [during === "command" ? `${push}; false` : "false"], harness: "codex", model: "m", maxUsd: 0, session: { id: null, canResume: false }, taskCard: "", env, deadlineAt: Date.now() + 120_000, eventsFile: join(r.root, "events.jsonl"), outbox: box, checks: { names: [], endOnMove: true } });
      return { moved: v.moved === r.run(r.other, "rev-parse", "HEAD"), stalled: v.stalled, fixPasses: readFileSync(calls, "utf8").split("\n").length - 1 };
    } finally {
      process.env.PATH = path;
    }
  };
  assert.deepEqual(await loop("command"), { moved: true, stalled: undefined, fixPasses: 0 });
  assert.deepEqual(await loop("pass"), { moved: true, stalled: undefined, fixPasses: 1 });
});

// The agent's sandboxed clone after a mid-stage merge of a default branch that trimmed a read-only file (#869): HEAD and
// the index moved, the old bytes stayed, since the sandbox could not write the path. `extra`: the outbox's options.
async function staleSkill(extra = {}) {
  const r = repos();
  const skill = ".agents/skills/a/SKILL.md";
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.other, skill, "long\n");
  r.put(r.other, "CODEOWNERS", "* @a\n");
  r.put(r.other, ".github/notes.md", "n\n");
  r.put(r.other, ".github/workflows/ci.yml", "on: push # v1\n");
  r.run(r.other, "commit", "-q", "-m", "skills");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.work, "fetch", "-q", "origin", "main");
  r.run(r.work, "reset", "-q", "--hard", "origin/main");
  const box = await open(r, { protectedList: [".github/", ".agents/skills/", ".claude/", "CODEOWNERS"], ...extra });
  box.author = { name: "pendulum[bot]", email: "1+pendulum[bot]@users.noreply.github.com" };
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  r.put(r.other, skill, "trimmed\n");
  r.run(r.other, "commit", "-q", "-m", "trim");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.work, "fetch", "-q", "origin", "main");
  r.run(r.work, "merge", "-q", "--no-edit", "origin/main");
  writeFileSync(join(r.work, skill), "long\n");
  return { r, box, skill };
}

test("outbox: in the agent's sandboxed clone, validation sees the read-only paths as HEAD has them after a merge; writable protected edits are not the restore's (#869)", async () => {
  const { validationLoop } = await import("../scripts/lib/session.mjs");
  const { r, box, skill } = await staleSkill({ sandboxed: true });
  // The agent's edit to a writable protected path, its edit elsewhere, and what setup or the plugin wrote untracked.
  writeFileSync(join(r.work, "CODEOWNERS"), "* @me\n");
  writeFileSync(join(r.work, "app.txt"), "uncommitted\n");
  mkdirSync(join(r.work, ".claude/generated"), { recursive: true });
  writeFileSync(join(r.work, ".claude/generated/x.md"), "setup\n");
  const v = await validationLoop({ checkout: r.work, commands: [`test "$(cat ${skill})" = trimmed`], harness: "codex", maxUsd: 0, session: {}, taskCard: "", env: { ...process.env, ...quiet }, deadlineAt: Date.now() + 30_000, outbox: box });
  assert.equal(v.green, true, "validation ran on the merged skill, so no red feeds a fix pass");
  assert.equal(r.run(r.work, "status", "--porcelain", "--untracked-files=no", "--", ".agents"), "", "the read-only path as HEAD has it");
  assert.equal(readFileSync(join(r.work, "CODEOWNERS"), "utf8"), "* @me\n", "a writable protected path is the commit guard's and the hand-over's");
  assert.equal(readFileSync(join(r.work, "app.txt"), "utf8"), "uncommitted\n");
  assert.equal(readFileSync(join(r.work, ".claude/generated/x.md"), "utf8"), "setup\n", "an untracked file stays, as the stage-start clean leaves it");
});

test("outbox: taking its own catch-up merge, Pendulum restores the read-only paths only in the agent's sandboxed clone, never in deliver's (#869)", async () => {
  for (const sandboxed of [true, false]) {
    const { r, box, skill } = await staleSkill(sandboxed ? { sandboxed } : {});
    // A developer's (or the agent's) own edits: a tracked one under .github/ and an untracked one under .vscode/.
    writeFileSync(join(r.work, ".github/notes.md"), "mine\n");
    mkdirSync(join(r.work, ".vscode"), { recursive: true });
    writeFileSync(join(r.work, ".vscode/x"), "mine\n");
    r.put(r.other, ".github/workflows/ci.yml", "on: push # v2\n");
    r.run(r.other, "commit", "-q", "-m", "ci v2");
    r.run(r.other, "push", "-q", "origin", "HEAD:main");
    assert.equal(await box.push(), true, box.error);
    assert.ok(box.merged, "Pendulum merged the default branch's workflow change");
    assert.equal(box.synced, true, "the checkout took the merge");
    assert.equal(readFileSync(join(r.work, skill), "utf8"), sandboxed ? "trimmed\n" : "long\n", sandboxed ? "the sandboxed clone's read-only path is put back" : "deliver restores nothing");
    assert.equal(readFileSync(join(r.work, ".github/notes.md"), "utf8"), "mine\n");
    assert.equal(readFileSync(join(r.work, ".vscode/x"), "utf8"), "mine\n");
  }
});

test("outbox: a read-only restore that fails before validation Blocks the stage with no fix pass (#869)", async () => {
  const { validationLoop } = await import("../scripts/lib/session.mjs");
  const { r, box } = await staleSkill({ sandboxed: true });
  // git cannot take the index's lock, so the checkout from HEAD fails.
  writeFileSync(join(r.work, ".git", "index.lock"), "");
  const v = await validationLoop({ checkout: r.work, commands: ["false"], harness: "codex", maxUsd: 0, session: {}, taskCard: "", env: { ...process.env, ...quiet }, deadlineAt: Date.now() + 30_000, outbox: box });
  rmSync(join(r.work, ".git", "index.lock"));
  assert.equal(v.green, false);
  assert.equal(v.stuck?.cause, "pendulum");
  assert.match(v.stuck.reason, /read-only paths could not be put back/);
  assert.equal(v.harness, undefined, "no fix pass ran");
  assert.equal(v.passes, 0);
  assert.equal(v.sha, r.run(r.work, "rev-parse", "HEAD"));
});

test("outbox: a run with no commits of its own pushes nothing, even when the default branch changed a workflow file meanwhile", async () => {
  const r = repos();
  const box = await withWorkflow(r);
  // The harness asked a Question (or found nothing to change): the checkout is still at the base.
  r.put(r.other, ".github/workflows/ci.yml", "on: push # v2\n");
  r.run(r.other, "commit", "-q", "-m", "ci v2");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  assert.equal(await box.push(), true, box.error);
  assert.equal(box.merged, null, "no merge of Pendulum's own");
  assert.equal(box.conflict, null);
  assert.equal(box.failed, false);
  assert.throws(() => r.run(r.origin, "rev-parse", "--verify", "pendulum/1"), "no branch on the remote, so no PR");
  assert.equal(box.expected(), "");
  assert.equal((await box.delta()).count, 0, "the run reads as one that left no commits");
  // Nor without a workflow change: a new branch that is only a default-branch commit never goes out.
  const r2 = repos();
  const box2 = await open(r2);
  assert.equal(await box2.push(), true, box2.error);
  assert.throws(() => r2.run(r2.origin, "rev-parse", "--verify", "pendulum/1"));
  assert.equal((await box2.delta()).count, 0);
});

test("outbox: a new branch that conflicts with the moved default is not pushed; resolved by the harness it is, and a second conflict is refused", async () => {
  const r = repos();
  const box = await withWorkflow(r);
  r.put(r.work, "app.txt", "ours\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  r.put(r.other, ".github/workflows/ci.yml", "on: push # v2\n");
  r.put(r.other, "app.txt", "theirs\n");
  r.run(r.other, "commit", "-q", "-m", "ci v2 and a clash");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const main = r.run(r.other, "rev-parse", "HEAD");
  assert.equal(await box.push(), false);
  assert.equal(box.failed, false, "not sticky: the harness gets the conflict");
  assert.deepEqual(box.conflict, { default: main, paths: [".github/workflows/ci.yml"] });
  assert.throws(() => r.run(r.origin, "rev-parse", "--verify", "pendulum/1"), "nothing pushed");
  // The conflict pass: the default branch handed over, the branch rebased onto it with the clash resolved.
  assert.equal(await box.feed(), main);
  assert.throws(() => r.run(r.work, "rebase", "-q", "origin/main"));
  r.put(r.work, "app.txt", "ours and theirs\n");
  r.run(r.work, "-c", "core.editor=true", "rebase", "--continue");
  assert.equal(await box.push(), true, box.error);
  assert.equal(box.merged, null, "already on the default branch: no merge");
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1^"), main);

  // Left unresolved, the second push is refused and stays refused.
  const r2 = repos();
  const box2 = await withWorkflow(r2);
  r2.put(r2.work, "app.txt", "ours\n");
  r2.run(r2.work, "commit", "-q", "-m", "work");
  r2.put(r2.other, ".github/workflows/ci.yml", "on: push # v2\n");
  r2.put(r2.other, "app.txt", "theirs\n");
  r2.run(r2.other, "commit", "-q", "-m", "ci v2 and a clash");
  r2.run(r2.other, "push", "-q", "origin", "HEAD:main");
  assert.equal(await box2.push(), false);
  assert.equal(await box2.push(), false);
  assert.equal(box2.failed, true);
  assert.match(box2.error, /^pendulum\/1 conflicts with main, which changed \.github\/workflows\/ci\.yml/);
});

test("outbox: a resumed run puts a reused checkout on the branch even when an earlier run left changes the branch now tracks", async () => {
  const r = repos();
  // The first run: the branch from main, one commit, pushed.
  const box1 = await open(r);
  await box1.feed();
  assert.equal((await box1.agentGit(["checkout", "-q", "-B", "pendulum/1", "refs/remotes/origin/main"])).code, 0);
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box1.push(), true, box1.error);
  // What it left in the checkout: a changed tracked file, a staged new file, an untracked file at a path main adds next.
  writeFileSync(join(r.work, "app.txt"), "half-done\n");
  r.put(r.work, "staged.txt", "s\n");
  mkdirSync(join(r.work, "gen"), { recursive: true });
  writeFileSync(join(r.work, "gen", "out.txt"), "stale\n");
  // Meanwhile main gains that file and the branch merges main and moves on.
  r.put(r.other, "gen/out.txt", "generated\n");
  r.run(r.other, "commit", "-q", "-m", "main adds a generated file");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "fetch", "-q", "origin", "pendulum/1");
  r.run(r.other, "checkout", "-q", "-b", "pendulum/1", "origin/pendulum/1");
  r.run(r.other, "merge", "-q", "--no-edit", "main");
  r.put(r.other, "app.txt", "v3\n");
  r.run(r.other, "commit", "-q", "-m", "more");
  r.run(r.other, "push", "-q", "origin", "pendulum/1");
  const head = r.run(r.other, "rev-parse", "HEAD");
  // The resumed run, in the same checkout.
  const box2 = await open(r);
  assert.equal(box2.resumed, true);
  await box2.feed();
  const on = await box2.putOn("refs/remotes/origin/pendulum/1");
  assert.deepEqual(on, { code: 0, error: "" });
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), head);
  assert.equal(r.run(r.work, "symbolic-ref", "--short", "HEAD"), "pendulum/1");
  assert.equal(r.run(r.work, "status", "--porcelain", "--untracked-files=no"), "", "the tracked tree is the branch's");
  assert.equal(r.run(r.work, "show", "HEAD:gen/out.txt"), "generated");
  assert.equal(r.run(r.work, "ls-files", "staged.txt"), "", "the staged leftover is gone");
  // A ref the checkout lacks: git's own first error line, not its last.
  const bad = await box2.putOn("refs/remotes/origin/nope");
  assert.notEqual(bad.code, 0);
  assert.match(bad.error, /nope/);
});

test("gitError: git's first error lines with the paths they list, never its closing line or a credential", () => {
  const untracked = "error: The following untracked working tree files would be overwritten by checkout:\n\tgen/out.txt\n\tgen/two.txt\nPlease move or remove them before you switch branches.\nAborting\n";
  assert.equal(gitError(untracked), "error: The following untracked working tree files would be overwritten by checkout: gen/out.txt, gen/two.txt");
  const changed = "error: Your local changes to the following files would be overwritten by checkout:\n\tapp.txt\nPlease commit your changes or stash them before you switch branches.\nAborting\n";
  assert.equal(gitError(changed), "error: Your local changes to the following files would be overwritten by checkout: app.txt");
  const many = `error: The following untracked working tree files would be overwritten by checkout:\n${Array.from({ length: 9 }, (_, i) => `\tf${i}.txt`).join("\n")}\nAborting\n`;
  assert.equal(gitError(many), "error: The following untracked working tree files would be overwritten by checkout: f0.txt, f1.txt, f2.txt, f3.txt, f4.txt (+4 more)");
  const token = "ghs_" + "a".repeat(36);
  const fatal = `warning: redirecting\nfatal: unable to access 'https://x-access-token:${token}@github.com/o/r.git/': The requested URL returned error: 403\n`;
  const said = gitError(fatal);
  assert.match(said, /^fatal: unable to access 'https:\/\/\*\*\*@github\.com\/o\/r\.git\/'/);
  assert.doesNotMatch(said, /ghs_|x-access-token/);
  assert.doesNotMatch(gitError(`fatal: bad token ${token}\n`), /ghs_/);
  assert.equal(gitError("Aborting\n"), "Aborting", "no error: line: the first line");
  assert.equal(gitError(""), "");
  assert.ok(gitError(`error: ${"x".repeat(1000)}\n`).length <= 300);
});

test("#318: a failed git command Blocks with git's cause, every absolute path on this machine replaced; the log has it all", async () => {
  const { commandFailed, logName, logTo, withoutLocalPaths } = await import("../scripts/lib/inputs.mjs");
  const { exec } = await import("../scripts/lib/proc.mjs");
  const r = repos();
  const env = { ...process.env, ...quiet, GIT_TERMINAL_PROMPT: "0" };
  const lines = [];
  logTo({ write: (l) => lines.push(l) });
  const outside = join(mkdtempSync(join(tmpdir(), "srv-")), "checkout");
  let missing, denied, gone;
  try {
    missing = commandFailed("git fetch in Pendulum's mirror failed", await exec("git", ["-C", r.work, "fetch", "-q", "origin", "refs/heads/nope"], { env })).message;
    // git's answer to a revoked token, as plain stderr.
    denied = commandFailed("the branch on GitHub could not be read", { code: 128, stderr: "fatal: Authentication failed for 'https://x-access-token:not-a-real-token@github.com/acme/app.git/'\n" }).message;
    gone = commandFailed("git status in the checkout failed", await exec("git", ["-C", outside, "status"], { env })).message;
  } finally {
    logTo(null);
  }
  const pointer = "; (this machine's|the job) log has its output$";
  assert.match(missing, new RegExp(`^git fetch in Pendulum's mirror failed \\(exit 128\\): fatal: couldn't find remote ref refs/heads/nope${pointer}`), "a missing ref keeps its cause");
  assert.match(denied, new RegExp(`^the branch on GitHub could not be read \\(exit 128\\): fatal: Authentication failed for 'https://\\*\\*\\*@github\\.com/acme/app\\.git/'${pointer}`), "an auth failure keeps its cause");
  assert.doesNotMatch(denied, /not-a-real-token/);
  assert.match(gone, new RegExp(`fatal: cannot change to '<path>': No such file or directory${pointer}`), "a path outside the home is replaced");
  assert.ok(!gone.includes(outside));
  assert.ok(lines.some((l) => l.includes(outside)), "the log has the path");
  assert.equal(withoutLocalPaths("error: unable to unlink /srv/app/.git/index.lock; see https://github.com/o/r and gen/a.png"), "error: unable to unlink <path>; see https://github.com/o/r and gen/a.png");
  // A quoted path whole, its spaces and commas included; a file: URL is a path.
  assert.equal(withoutLocalPaths("fatal: Unable to create '/srv/my repo/.git/index.lock': File exists."), "fatal: Unable to create '<path>': File exists.");
  assert.equal(withoutLocalPaths('error: cannot open "/home/Kirk Marple/clone/a, b.txt": denied'), 'error: cannot open "<path>": denied');
  assert.equal(withoutLocalPaths("error: /srv/a/x.txt, /srv/b/y.txt and gen/a.png"), "error: <path>, <path> and gen/a.png");
  assert.equal(withoutLocalPaths("fatal: repository 'file:///home/kirk/work/mirror/' not found"), "fatal: repository '<path>' not found");
  assert.equal(withoutLocalPaths("fetch file:///srv/m.git failed"), "fetch <path> failed");
  assert.equal(logName({ PENDULUM_LOCAL: "1", GITHUB_ACTIONS: "true" }), "this machine's log");
  assert.equal(logName({ GITHUB_ACTIONS: "true" }), "the job log");
});

test("a sandbox that failed to start names the mount it failed on by its role, never by its path (#1359)", async () => {
  const { withoutLocalPaths } = await import("../scripts/lib/inputs.mjs");
  const { mountRoles } = await import("../scripts/lib/local.mjs");
  const mounts = mountRoles({ PENDULUM_LOCAL_SANDBOX: JSON.stringify({ credentials: ["/h/.claude", "/h/.claude.json"], clone: "/w/7/clone" }), TMPDIR: "/w/7/tmp" });
  const bwrap = "bwrap: Can't bind mount /oldroot/dev/null on /newroot/h/.claude.json: Unable to mount source on destination: No such file or directory";
  assert.equal(withoutLocalPaths(bwrap, mounts), "bwrap: Can't bind mount <path> on <a masked credential path>: Unable to mount source on destination: No such file or directory");
  assert.equal(withoutLocalPaths("bwrap: Can't find source path /w/7/clone/.git/commondir", mounts), "bwrap: Can't find source path <the repo>/.git/commondir");
});

/**
 * #73: a reused checkout whose earlier stage installed the Git LFS filters (required), and whose own git cannot reach LFS
 * storage, as the agent's sandbox cannot (no credential). With git-lfs: the real filters, set up by lfsSetup, and an
 * endpoint that does not exist. Without it: a stand-in required filter that fails as git-lfs does with no credential,
 * unless told to skip the smudge. `media` puts an LFS file into origin: its object in origin's store, its pointer
 * committed on `branch` by someone else. Returns {real, media}.
 */
async function lfsCheckout(r) {
  const real = !!(await lfsVersion());
  r.put(r.other, ".gitattributes", "assets/** filter=lfs diff=lfs merge=lfs -text\n");
  r.run(r.other, "commit", "-q", "-m", "lfs");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  if (real) {
    const box = await open(r);
    await box.feed();
    assert.deepEqual(await box.putOn("refs/remotes/origin/main"), { code: 0, error: "" });
    assert.equal((await box.lfsSetup(box.base)).used, true);
    r.run(r.work, "config", "lfs.url", `file://${join(r.root, "no-lfs-storage")}`);
  } else {
    const fake = join(r.root, "fake-lfs-smudge");
    writeFileSync(fake, `#!/bin/sh\nif [ "$GIT_LFS_SKIP_SMUDGE" = 1 ]; then exec cat; fi\necho "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2\nexit 1\n`, { mode: 0o755 });
    r.run(r.work, "config", "filter.lfs.smudge", fake);
    r.run(r.work, "config", "filter.lfs.clean", "cat");
    r.run(r.work, "config", "filter.lfs.required", "true");
  }
  const media = (branch, file) => {
    const bytes = randomBytes(3000);
    const oid = createHash("sha256").update(bytes).digest("hex");
    const store = join(r.origin, "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, oid), bytes);
    r.run(r.other, "fetch", "-q", "origin");
    r.run(r.other, "checkout", "-q", "-B", branch, `origin/${branch}`);
    r.put(r.other, file, `${POINTER_HEAD}\noid sha256:${oid}\nsize 3000\n`);
    r.run(r.other, "commit", "-q", "--no-verify", "-m", `media ${file}`);
    r.run(r.other, "push", "-q", "origin", `HEAD:${branch}`);
    return bytes;
  };
  return { real, media };
}

test("outbox: a resumed checkout with Git LFS filters is put on a branch that gained media it lacks; the media arrives by the hand-over (#73)", async () => {
  const r = repos();
  const { real, media } = await lfsCheckout(r);
  // The first stage: the branch from main, one commit, pushed.
  const box1 = await open(r);
  await box1.feed();
  assert.deepEqual(await box1.putOn("refs/remotes/origin/main"), { code: 0, error: "" });
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box1.push(), true, box1.error);
  // Meanwhile the branch gains media whose object the checkout's store lacks.
  const bytes = media("pendulum/1", "assets/a.bin");
  const head = r.run(r.other, "rev-parse", "HEAD");
  // The resumed run: Pendulum's checkout leaves a pointer file and asks LFS storage for nothing.
  const box2 = await open(r);
  await box2.feed();
  assert.deepEqual(await box2.putOn("refs/remotes/origin/pendulum/1"), { code: 0, error: "" });
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), head);
  assert.match(readFileSync(join(r.work, "assets/a.bin"), "utf8"), /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/);
  if (!real) return;
  // Then the hand-over: the object from Pendulum's mirror, the real file in the checkout, nothing shown as changed.
  assert.deepEqual(await box2.lfsSetup(box2.expected()), { used: true, ok: true, reason: "", warning: "" });
  assert.deepEqual(readFileSync(join(r.work, "assets/a.bin")), bytes);
  assert.equal(r.run(r.work, "status", "--porcelain", "--untracked-files=no"), "");
});

const inStore = (r, bytes) => {
  const oid = createHash("sha256").update(bytes).digest("hex");
  try {
    return readFileSync(join(r.work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid)).equals(bytes);
  } catch {
    return false;
  }
};

/** The first stage on pendulum/1: the branch from main, one commit of app.txt, pushed. */
async function firstStage(r) {
  const box = await open(r);
  await box.feed();
  assert.deepEqual(await box.putOn("refs/remotes/origin/main"), { code: 0, error: "" });
  r.put(r.work, "app.txt", "branch\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
}

test("outbox: rebase mode puts the checkout on Pendulum's rebase with the default branch's new media (#76)", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = repos();
  const { media } = await lfsCheckout(r);
  await firstStage(r);
  // The resumed stage starts, then the default branch gains media (a sibling merged) and Pendulum rebases onto it.
  const box = await open(r);
  await box.feed();
  assert.deepEqual(await box.putOn("refs/remotes/origin/pendulum/1"), { code: 0, error: "" });
  assert.equal((await box.lfsSetup(box.expected())).warning, "");
  const bytes = media("main", "assets/b.bin");
  await box.refresh();
  const sha = await box.rebase({ name: "pendulum", email: "f@f" });
  assert.equal(await box.push({ sha }), true, box.error);
  const on = await box.putOnFromMirror("rebased", sha);
  assert.deepEqual(on, { code: 0, error: "", warning: "" });
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), sha);
  assert.deepEqual(readFileSync(join(r.work, "assets/b.bin")), bytes);
  assert.equal(r.run(r.work, "status", "--porcelain", "--untracked-files=no"), "");
});

test("outbox: the checkout put on Pendulum's draft merge has the default branch's new media in place (#928, #1206)", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = repos();
  const { media } = await lfsCheckout(r);
  await firstStage(r);
  const box = await open(r);
  await box.feed();
  assert.deepEqual(await box.putOn("refs/remotes/origin/pendulum/1"), { code: 0, error: "" });
  assert.equal((await box.lfsSetup(box.expected())).warning, "");
  // The default branch gains media and changes the branch's line: the merge conflicts on app.txt.
  const bytes = media("main", "assets/b.bin");
  r.put(r.other, "app.txt", "main\n");
  r.run(r.other, "commit", "-q", "-m", "main's line");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  await box.refresh();
  await box.feed();
  const up = await box.update({ name: "pendulum", email: "p@p" });
  assert.deepEqual([up.sha, up.draft.conflicts], [null, ["app.txt"]]);
  assert.deepEqual(await box.putOnFromMirror("draft", up.draft.sha), { code: 0, error: "", warning: "" });
  assert.deepEqual(readFileSync(join(r.work, "assets/b.bin")), bytes);
});

test("outbox: the hand-over downloads only what the checkout's store lacks by oid and size, and says when time cut git lfs checkout (#79)", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = repos();
  const { media } = await lfsCheckout(r);
  await firstStage(r);
  const a = media("pendulum/1", "assets/a.bin");
  const b = media("pendulum/1", "assets/b.bin");
  const stage = async (extra = {}) => {
    const box = await open(r, extra);
    await box.feed();
    assert.deepEqual(await box.putOn("refs/remotes/origin/pendulum/1"), { code: 0, error: "" });
    return box;
  };
  const box1 = await stage();
  assert.equal((await box1.lfsSetup(box1.expected())).warning, "");
  assert.ok(inStore(r, a) && inStore(r, b));
  // The next stage in the same clone. a.bin's object is gone from LFS storage: a stage that downloaded it again would
  // fail. The branch gains c.bin, whose oid the checkout's store holds with the wrong size: it is downloaded and
  // replaced, not taken by its name.
  const oid = (bytes) => createHash("sha256").update(bytes).digest("hex");
  rmSync(join(r.origin, "lfs", "objects", oid(a).slice(0, 2), oid(a).slice(2, 4), oid(a)));
  const c = media("pendulum/1", "assets/c.bin");
  mkdirSync(join(r.work, ".git", "lfs", "objects", oid(c).slice(0, 2), oid(c).slice(2, 4)), { recursive: true });
  writeFileSync(join(r.work, ".git", "lfs", "objects", oid(c).slice(0, 2), oid(c).slice(2, 4), oid(c)), c.subarray(0, 100));
  const box2 = await stage();
  assert.deepEqual(await box2.lfsSetup(box2.expected()), { used: true, ok: true, reason: "", warning: "" });
  assert.ok(inStore(r, a) && inStore(r, b) && inStore(r, c));
  for (const [f, bytes] of [["a", a], ["b", b], ["c", c]]) assert.deepEqual(readFileSync(join(r.work, `assets/${f}.bin`)), bytes);
  // Time runs out before git lfs checkout: said, not skipped silently.
  assert.match((await box2.lfsHandOver(box2.expected(), { timeoutMs: 1 })).warning, /no time was left in the stage for git lfs checkout; the files stay pointers$/);
});

test("outbox: a branch's lfs.fetchinclude does not filter the hand-over's download (#79)", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = repos();
  const { media } = await lfsCheckout(r);
  const box = await open(r);
  await box.feed();
  assert.deepEqual(await box.putOn("refs/remotes/origin/main"), { code: 0, error: "" });
  assert.equal((await box.lfsSetup(box.base)).warning, "");
  // The branch's .lfsconfig limits fetches to paths no media has; once pushed, Pendulum's mirror reads it from its HEAD.
  r.put(r.work, ".lfsconfig", "[lfs]\n\tfetchinclude = nothing/**\n");
  r.run(r.work, "commit", "-q", "-m", "fetch filter");
  assert.equal(await box.push(), true, box.error);
  const bytes = media("main", "assets/b.bin");
  await box.refresh();
  assert.deepEqual(await box.lfsHandOver(null), { used: true, warning: "" });
  assert.ok(inStore(r, bytes), "the default branch's media is in the checkout's store");
});

test("outbox: a catch-up merge that conflicts leaves the default branch's media in the checkout's store for the conflict pass (#76)", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = repos();
  const { media } = await lfsCheckout(r);
  const box = await withWorkflow(r);
  r.put(r.work, "app.txt", "branch\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  // Mid-run the default branch gains media, changes the workflow file and changes app.txt the other way.
  const bytes = media("main", "assets/b.bin");
  r.put(r.other, ".github/workflows/ci.yml", "on: push # v2\n");
  r.put(r.other, "app.txt", "main\n");
  r.run(r.other, "commit", "-q", "-m", "ci v2, main's app");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  assert.equal(await box.push(), false);
  assert.ok(box.conflict, "Pendulum's merge conflicts: the harness resolves it");
  assert.equal(box.lfsWarning, "");
  assert.ok(inStore(r, bytes));
});

test("outbox: a conflict pass's own rebase onto a default branch with new media has every object in the store, so it downloads nothing (#76)", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const r = repos();
  const { media } = await lfsCheckout(r);
  await firstStage(r);
  // Someone else's commits on the branch change its media twice: a rebase replays the first version too.
  const v1 = media("pendulum/1", "assets/a.bin");
  const v2 = media("pendulum/1", "assets/a.bin");
  // The default branch gains media and a change of app.txt that conflicts with the branch's.
  const b = media("main", "assets/b.bin");
  r.put(r.other, "app.txt", "main\n");
  r.run(r.other, "commit", "-q", "-m", "main's app");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  // The send-back stage: Pendulum's rebase conflicts, so the harness rebases in the checkout itself.
  const box = await open(r);
  await box.feed();
  assert.deepEqual(await box.putOn("refs/remotes/origin/pendulum/1"), { code: 0, error: "" });
  assert.equal((await box.lfsSetup(box.expected())).warning, "");
  assert.equal(await box.rebase({ name: "pendulum", email: "f@f" }), null, "Pendulum's rebase conflicts");
  assert.ok(inStore(r, v1) && inStore(r, v2) && inStore(r, b), "every object the rebase can check out is in the store");
});

test("outbox: a pnpm-workspace.yaml catalog change is refused when setup runs pnpm; a packages change is the branch's (#387 R1)", async () => {
  const ws = "packages:\n  - 'packages/*'\ncatalog:\n  zod: ^4\n";
  const members = await guardPush({ main: { "pnpm-workspace.yaml": ws }, work: { "pnpm-workspace.yaml": ws.replace("  - 'packages/*'\n", "  - 'packages/*'\n  - 'tools/*'\n") }, setup: "pnpm install" });
  assert.equal(members.ok, true, members.error);
  const catalog = await guardPush({ main: { "pnpm-workspace.yaml": ws }, work: { "pnpm-workspace.yaml": ws.replace("^4", "npm:evil@1") }, setup: "pnpm install" });
  assert.equal(catalog.ok, false);
  assert.equal(catalog.kind, "protected");
});

test("outbox: with a setup command Pendulum cannot resolve, a fix pass may change no file out of scope (#387)", async () => {
  const r = repos();
  const box = await open(r, { toolchain: setupPaths({ setup: "bash $SETUP" }) });
  await box.fence({ plan: "1. Files: app.txt", planFiles: ["app.txt"] });
  r.put(r.work, "app.txt", "v3\n");
  r.put(r.work, "lib/util.sh", "echo\n");
  r.run(r.work, "commit", "-q", "-m", "fix, and a file setup may run");
  assert.deepEqual(await box.outside(), ["lib/util.sh"]);
  assert.equal(await box.push(), false);
});

test("outbox: a fence that cannot be set refuses every later push", async () => {
  // Pendulum's mirror cannot read the branch when the fence is set: closed, not open.
  const r = repos();
  const box = await open(r);
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  const mirror = join(r.root, readdirSync(r.root).find((d) => d.startsWith("mirror-")));
  renameSync(join(mirror, "objects"), join(mirror, "objects.away"));
  await assert.rejects(box.fence({}));
  renameSync(join(mirror, "objects.away"), join(mirror, "objects"));
  assert.equal(box.fenced(), true);
  await assert.rejects(box.outside());
  r.put(r.work, "app.txt", "v3\n");
  r.run(r.work, "commit", "-q", "-m", "fix");
  assert.equal(await box.push(), false);
});

test("#907 with required checks on the local route, the head is pushed before the validation commands run, so they run while CI does", async () => {
  const { validationLoop } = await import("../scripts/lib/session.mjs");
  const { stageFaultKinds } = await import("../scripts/lib/faults.mjs");
  const dir = mkdtempSync(join(tmpdir(), "push-first-"));
  try {
    execFileSync("git", ["-C", dir, "init", "-q"]);
    // srt stands where local mode's sandbox would, and runs what it is given.
    writeFileSync(join(dir, "srt"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 });
    writeFileSync(join(dir, "srt.json"), "{}");
    const pushed = join(dir, "pushed");
    const box = { push: async () => (writeFileSync(pushed, ""), true), expected: () => "a".repeat(40) };
    const env = { ...process.env, ...quiet, PATH: `${dir}:${process.env.PATH}`, PENDULUM_LOCAL: "1", PENDULUM_LOCAL_SRT: join(dir, "srt.json"), PENDULUM_LOCAL_SANDBOX: "{}", PENDULUM_LOCAL_SRT_GIT: join(dir, "none") };
    const prIs = (state) => ({ names: ["ci"], prNumber: 1, repo: { full: "o/r" }, token: "t", settled: async () => ({ head: { sha: "a".repeat(40) }, mergeable_state: state }) });
    const checks = prIs("blocked");
    const ran = join(dir, "ran");
    process.env.PENDULUM_LOCAL = "1";
    const v = await validationLoop({ checkout: dir, commands: [`test -f ${pushed} && touch ${ran}`], harness: "codex", maxUsd: 0, session: {}, taskCard: "", env, deadlineAt: Date.now() + 30_000, outbox: box, checks, handOff: true });
    assert.equal(v.handedOff, "a".repeat(40));
    assert.equal(readdirSync(dir).includes("ran"), true, "the commands ran on the pushed head and passed");
    // #1802: GitHub starts no checks for a head that conflicts, and its rebase validates another: the commands end there.
    const c = await validationLoop({ checkout: dir, commands: ["sleep 25"], harness: "codex", maxUsd: 0, session: {}, taskCard: "", env, deadlineAt: Date.now() + 20_000, outbox: box, checks: prIs("dirty"), handOff: true, stopOnConflict: true });
    assert.deepEqual([c.conflict, c.commandsGreen, c.usage, stageFaultKinds()], [true, false, [], []]);
  } finally {
    delete process.env.PENDULUM_LOCAL;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1234 a checkout rebased past Pendulum's push is refused with the reflog entries since that push, its head kept on a branch; the next stage starts on the pushed head", async () => {
  const r = repos();
  const box = await open(r, { sandboxed: true, local: true });
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  const pushed = r.run(r.work, "rev-parse", "HEAD");
  r.put(r.other, "main.txt", "m\n");
  r.run(r.other, "commit", "-q", "-m", "main moved");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.work, "fetch", "-q", "origin", "main");
  r.run(r.work, "rebase", "-q", "origin/main");
  const rewritten = r.run(r.work, "rev-parse", "HEAD");
  // What git itself records since the checkout's head last held the push: the rebase's three entries, and before them the commit pushed.
  const since = r.run(r.work, "reflog", "-4", "--format=%h %gd: %gs").split("\n");
  assert.equal(await box.push(), false);
  const listed = box.error.split("\n").filter((l) => l.startsWith("- "));
  assert.deepEqual(listed, since.slice(0, 3).reverse().map((e) => `- \`\` ${e} \`\``));
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), pushed, "nothing was pushed");
  assert.equal(r.run(r.work, "rev-parse", "pendulum/1-rewritten"), rewritten);

  // The resumed stage: its checkout put back on the branch as pushed, the rewritten head still on its branch.
  const next = await open(r, { sandboxed: true, local: true });
  await next.feed();
  assert.equal((await next.putOn("refs/remotes/origin/pendulum/1")).code, 0);
  assert.equal(r.run(r.work, "rev-parse", "HEAD"), pushed);
  assert.equal(r.run(r.work, "rev-parse", "pendulum/1-rewritten"), rewritten);
});

test("#1234 a rebase left unfinished: the branch's unpushed tip is kept on a branch of its own, and the Block's tail is a paragraph after the list", async () => {
  const r = repos();
  const box = await open(r, { sandboxed: true, local: true });
  r.put(r.work, "app.txt", "v2\n");
  r.run(r.work, "commit", "-q", "-m", "work");
  assert.equal(await box.push(), true, box.error);
  r.put(r.work, "app.txt", "v3\n");
  r.run(r.work, "commit", "-q", "-m", "unpushed");
  const unpushed = r.run(r.work, "rev-parse", "HEAD");
  r.put(r.other, "app.txt", "main\n");
  r.run(r.other, "commit", "-q", "-m", "main moved");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.run(r.work, "fetch", "-q", "origin", "main");
  // Stops on its conflict: HEAD detached on main, the agent's commits still only on pendulum/1.
  assert.throws(() => r.run(r.work, "rebase", "-q", "origin/main"));
  assert.equal(await box.push(), false);
  assert.equal(r.run(r.work, "rev-parse", "pendulum/1-before-rewrite"), unpushed);
  // The reflog's list ends the reason: what follows it in the Block starts a paragraph, not the last entry's line.
  const paras = blockedLine({ issue: 1, pr: { number: 9 }, stage: "work", reason: box.error }).split("\n\n");
  const last = paras.findLastIndex((p) => p.startsWith("- "));
  assert.equal(paras[last], box.error.split("\n").at(-1));
});
