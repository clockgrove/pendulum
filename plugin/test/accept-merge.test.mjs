// `pendulum accept-merge` (lib/accept-merge.mjs) and the stage's half of it (outbox.mjs setAside, update.mjs
// updateGuard): a conflict pass's merge the conflict check stopped is kept on the origin as refs/pendulum-kept/<n> (real
// git, fixtures/outbox.mjs), or only in the Objective's clone when the push is refused or the merge adds Git LFS
// objects; the Block's exit record names it; the show reads its doubted hunks in another clone; the accept pushes it
// through Pendulum's own push. The command's steps are driven with GitHub's data as plain values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acceptMergeIO, acceptMergeSteps, acceptMergeText, acceptPush, cloneGit } from "../scripts/lib/accept-merge.mjs";
import { openKeptCheck } from "../scripts/lib/kept.mjs";
import { keptRef, setSelf } from "../scripts/lib/logic.mjs";
import { RETRY } from "../scripts/lib/github.mjs";
import { keptAside } from "../scripts/lib/outbox.mjs";
import { exitRecord } from "../scripts/lib/reconcile.mjs";
import { updateGuard } from "../scripts/lib/update.mjs";
import { open, repos } from "./fixtures/outbox.mjs";

// A refused push goes again within its bound (outbox.mjs gitTransport): no real wait between its tries here.
RETRY.sleep = async () => {};

/** A decision model that judges every hunk surely lost (and no hunk moot). */
const lostJudge = () => openKeptCheck({ inputs: { triageModel: "fake/model" }, decider: { name: "fake", model: "fake/model", decide: async (_input, q) => ({ verdict: q.name === "hunk_moot" ? "conflict" : "lost", confidence: 0.9 }) } }).judge;

/**
 * The branch (pendulum/1) and main each change doc.txt's line 2; the conflict pass writes `resolved` into it; the guard
 * runs with the decision model above and no corrective pass. `hook`: the origin's pre-receive hook, when given.
 */
async function stopped({ resolved = "a\nmain\nc\n", hook = null } = {}) {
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
  if (hook) {
    writeFileSync(join(r.origin, "hooks", "pre-receive"), hook);
    chmodSync(join(r.origin, "hooks", "pre-receive"), 0o755);
  }
  const box = await open(r, { local: true });
  const draft = (await box.update({ name: "pendulum", email: "p@p" })).draft;
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  writeFileSync(join(r.work, "doc.txt"), resolved);
  const why = await updateGuard({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, judge: lostJudge(), again: null });
  return { r, box, draft, why, kept: box.aside };
}

test("a merge the conflict check stopped is kept as refs/pendulum-kept/<n>, recorded on the Block, shown in another clone with both sides' change, and pushed through Pendulum's push", async () => {
  const t = await stopped();
  const { r, draft, kept } = t;
  assert.equal(r.run(r.origin, "rev-parse", keptRef(1)), kept.sha, "GitHub holds it");
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", kept.sha).split(" ").slice(1), [draft.from, draft.onto]);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), draft.from, "nothing went out on the branch");
  assert.deepEqual({ ...kept, paths: kept.paths.map((p) => ({ ...p, hunks: p.hunks.map((h) => h.at) })) }, { sha: kept.sha, from: draft.from, onto: draft.onto, host: hostname(), ref: keptRef(1), paths: [{ path: "doc.txt", side: "branch", hunks: [1] }] });
  assert.ok(t.why.includes(`pendulum accept-merge 1\``) && t.why.includes(`--accept ${kept.sha}`), t.why);
  assert.equal(r.run(r.work, "rev-parse", "pendulum/1-conflict-pass"), kept.sha, "and the Objective's clone keeps it too");
  // The stage's Block carries it (session.mjs applyExit reads keptAside) on its exit record, as reconcile.mjs writes it.
  assert.deepEqual(keptAside(1), kept);
  assert.deepEqual(exitRecord({ kind: "blocked", stage: "rebase", kept: keptAside(1) }).kept, kept);
  assert.equal(exitRecord({ kind: "delivered", stage: "work", kept }).kept, undefined, "only a Block keeps one");

  // The show, in a person's clone of the origin on another machine: fetched from the kept ref, no checkout.
  const io = acceptMergeIO({ full: "acme/app" }, 1, { token: null }, { dir: r.other, here: "elsewhere", context: null });
  const head = r.run(r.other, "rev-parse", "HEAD");
  assert.deepEqual(await io({ git: "fetch", kept }), { source: "ref" });
  assert.equal(r.run(r.other, "rev-parse", "HEAD"), head, "the clone's checkout is as it was");
  assert.deepEqual(await io({ git: "parents", sha: kept.sha }), [draft.from, draft.onto]);
  const [view] = await io({ git: "show", kept });
  assert.equal(view.path, "doc.txt");
  const [h] = view.hunks;
  assert.deepEqual(h, {
    side: "branch",
    at: 1,
    header: "@@ -1,3 +1,3 @@",
    ours: "@@ -1,3 +1,3 @@\n a\n-b\n+branch\n c",
    theirs: "@@ -1,3 +1,3 @@\n a\n-b\n+main\n c",
    merged: "a\nmain\nc",
    lines: { from: 1, to: 3, total: 3 },
    missing: ["branch"], // the branch's line is in the merge fewer times than both sides need
  });

  // The accept's push: the lease on the head the checks read, then GitHub's branch is the merge.
  const git = cloneGit(r.other);
  const push = (head) => acceptPush({ dir: r.other, git, remote: r.origin, branch: "pendulum/1", sha: kept.sha, head, token: null, defaultBranch: "main", protectedList: [".github/"], base: r.root });
  assert.deepEqual(await push("0".repeat(40)), { ok: false, kind: "moved", error: `pendulum/1 moved on GitHub to ${draft.from.slice(0, 7)} after it was read` });
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), draft.from);
  assert.deepEqual(await push(draft.from), { ok: true, head: kept.sha });
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), kept.sha);
});

test("a kept ref GitHub refuses, or a merge that adds Git LFS objects, stays in the Objective's clone only, and the show fetches it there on that machine", async () => {
  const refused = await stopped({ hook: `#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/pendulum-kept/*) echo "no custom refs" >&2; exit 1;; esac; done\n` });
  assert.equal(refused.kept.ref, null);
  assert.equal(refused.kept.host, hostname());
  const { r, kept } = refused;
  // This machine's clone of the repository, whose .pendulum holds the Objective's clone (here, the fixture's checkout).
  const dir = join(r.root, "person");
  r.run(r.root, "clone", "-q", r.origin, dir);
  mkdirSync(join(dir, ".pendulum", "1"), { recursive: true });
  symlinkSync(r.work, join(dir, ".pendulum", "1", "repo"));
  assert.deepEqual(await acceptMergeIO({ full: "acme/app" }, 1, { token: null }, { dir, context: null })({ git: "fetch", kept }), { source: "clone" });
  assert.equal(await acceptMergeIO({ full: "acme/app" }, 1, { token: null }, { dir: r.other, here: "elsewhere", context: null })({ git: "fetch", kept }), null, "another machine has nothing to fetch it from");

  const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "4".repeat(64) + "\nsize 12\n";
  const lfs = await stopped({ resolved: pointer });
  assert.equal(lfs.kept.ref, null);
  assert.throws(() => lfs.r.run(lfs.r.origin, "rev-parse", "--verify", keptRef(1)), "no kept ref on GitHub");
  assert.deepEqual(lfs.kept.paths, [{ path: "doc.txt", side: "branch", hunks: [] }, { path: "doc.txt", side: "main", hunks: [] }], "a pointer file is decided whole on each side, no hunk named");
});

const NOW = Date.parse("2026-12-15T12:00:00Z");
const at = (min) => new Date(NOW + min * 60_000).toISOString();
const SHA = (c) => c.repeat(40);
const KEPT = { sha: SHA("c"), from: SHA("a"), onto: SHA("b"), host: "box", ref: keptRef(7), paths: [{ path: "doc.txt", side: "branch", hunks: [{ at: 1, header: "@@ -1,3 +1,3 @@" }] }] };
const blocked = (kept = KEPT) => ({ kind: "blocked", stage: "review", at: at(-30), cause: "work", next: "work", reason: "conflict", ...(kept ? { kept } : {}) });
/** Facts as readFacts returns them: an open Objective Blocked on its kept merge, with its draft PR at the merge's branch head. */
const facts = (more = {}) => ({ now: NOW, issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: false }, lease: null, exits: [blocked()], ledger: { items: [], revisions: [], proofs: [] }, pr: { number: 9, state: "open", draft: true, head: SHA("a"), base: "clean", mergeableState: "clean", review: false, mergedAt: null }, holder: "local:host:1", go: null, goUnread: false, answered: null, merge: null, rebase: null, queue: false, reopened: null, lost: null, resume: false, autoMerge: true, maxParts: 6, pauseMs: 24 * 3600_000, read: { comments: [] }, ...more });

/** Drive acceptMergeSteps on #7, each step answered by `answers` (by its read, git or write), Pendulum's App id 42. */
function run(answers, opts = {}) {
  setSelf("pendulum-dev");
  const made = [];
  const steps = acceptMergeSteps(7, { repo: "acme/app", defaultBranch: "main", ...opts });
  let r = steps.next();
  while (!r.done) {
    made.push(r.value);
    const key = r.value.read ?? r.value.git ?? r.value.write;
    const a = key === "app" ? 42 : answers[key] === undefined ? new Error(`no answer for ${key}`) : typeof answers[key] === "function" ? answers[key](r.value) : answers[key];
    r = a instanceof Error ? steps.throw(a) : steps.next(a);
  }
  return { r: r.value, writes: made.filter((s) => s.write).map((s) => s.write), made };
}
const base = (more = {}) => ({ user: { login: "pendulum-dev" }, facts: { url: "https://github.com/acme/app/issues/7", facts: facts() }, fetch: { source: "ref" }, parents: [SHA("a"), SHA("b")], head: SHA("a"), show: [{ path: "doc.txt", side: "branch", hunks: [{ side: "branch", at: 1, header: "@@ -1,3 +1,3 @@", ours: "@@ -1,3 +1,3 @@\n a\n-b\n+branch", theirs: "@@ -1,3 +1,3 @@\n a\n-b\n+main", merged: "a\nmain\nc", lines: null, missing: ["branch"] }] }], permission: true, push: { ok: true, head: SHA("c") }, resume: { outcome: "resumed", exit: 0, refused: null, to: { state: "Queued", action: "start work" }, next: [{ why: "w", command: "pendulum wait 7 --repo acme/app" }] }, "drop-kept": null, ...more });

test("without --accept it only reads: the doubted hunks, and the accept command with the full sha last", () => {
  const { r, writes } = run(base());
  assert.deepEqual(writes, []);
  assert.deepEqual([r.schema, r.outcome, r.exit, r.issue, r.pr, r.kept.source], ["pendulum-accept-merge/1", "shown", 0, 7, 9, "ref"]);
  assert.deepEqual(r.next.map((x) => x.command), [`pendulum accept-merge 7 --repo acme/app --accept ${SHA("c")}`, "pendulum resume 7 --repo acme/app"]);
  const text = acceptMergeText(r);
  assert.ok(text.includes("doc.txt, hunk 1 of the branch's change") && text.includes("+main") && text.includes("    branch"), text);
  assert.ok(text.includes(`#7: ccccccc (main bbbbbbb, the PR's head aaaaaaa, from ${keptRef(7)}): 1 doubted hunk in doc.txt, above. Accept: pendulum accept-merge 7 --repo acme/app --accept ${SHA("c")}`), text);
});

test("--accept with the kept sha pushes it, resumes, and deletes the kept ref", () => {
  const { r, writes, made } = run(base(), { accept: SHA("c") });
  assert.deepEqual(writes, ["push", "resume", "drop-kept"]);
  assert.deepEqual(made.find((s) => s.write === "push").head, SHA("a"), "the lease is on the head the checks read");
  assert.deepEqual([r.outcome, r.exit, r.pushed, r.dropped], ["accepted", 0, { branch: "pendulum/7", sha: SHA("c") }, keptRef(7)]);
  assert.deepEqual(r.next.map((x) => x.command), ["pendulum wait 7 --repo acme/app"]);
});

test("each refusal writes nothing and names its way on", () => {
  const refused = (answers, opts = {}) => {
    const { r, writes } = run(base(answers), opts);
    assert.deepEqual([r.outcome, r.exit, writes], ["refused", 1, []]);
    return r;
  };
  assert.equal(refused({ facts: { url: null, facts: facts({ exits: [blocked(null)] }) } }).refused.code, "no-kept");
  assert.equal(refused({ facts: { url: null, facts: facts({ go: at(-1) }) } }).refused.code, "not-blocked", "resumed since the Block");
  const away = refused({ fetch: null }, { accept: SHA("c") });
  assert.equal(away.refused.code, "unreachable");
  assert.deepEqual(away.next.map((x) => x.command), ["pendulum accept-merge 7 --repo acme/app"]);
  assert.equal(refused({ parents: [SHA("a"), SHA("d")] }).refused.code, "parents");
  assert.equal(refused({ head: SHA("e"), ancestor: false }, { accept: SHA("c") }).refused.code, "moved");
  assert.equal(refused({ head: "" }).refused.code, "moved", "the branch is gone");
  assert.equal(refused({}, { accept: SHA("d") }).refused.code, "sha");
  assert.equal(refused({ permission: false }, { accept: SHA("c") }).refused.code, "push");
  // Pendulum's push refused it before writing anything (outbox.mjs): no resume, the kept ref stays.
  const guarded = run(base({ push: { ok: false, kind: "protected", error: "it changes .github/workflows/ci.yml" } }), { accept: SHA("c") });
  assert.deepEqual([guarded.r.outcome, guarded.r.exit, guarded.r.refused.code, guarded.writes], ["refused", 1, "protected", ["push"]]);
  // A head the branch's own unpushed commits build on is no move.
  assert.equal(run(base({ head: SHA("f"), ancestor: true })).r.outcome, "shown");
});
