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
import { acceptMergeIO, acceptMergeSteps, acceptMergeText, acceptRef, acceptPush, cloneGit, keptSettles } from "../scripts/lib/accept-merge.mjs";
import { keptToSettle } from "../scripts/dispatch.mjs";
import { holdSecrets } from "../scripts/lib/inputs.mjs";
import { openKeptCheck } from "../scripts/lib/kept.mjs";
import { KEPT_CHARS, keptMergeOf, keptRef, setSelf } from "../scripts/lib/logic.mjs";
import { RETRY } from "../scripts/lib/github.mjs";
import { keptAside } from "../scripts/lib/outbox.mjs";
import { exitRecord, exitRecordsIn, exitsBody } from "../scripts/lib/reconcile.mjs";
import { blockFields } from "../scripts/lib/session.mjs";
import { updateGuard } from "../scripts/lib/update.mjs";
import { open, repos } from "./fixtures/outbox.mjs";

// A refused push goes again within its bound (outbox.mjs gitTransport): no real wait between its tries here.
RETRY.sleep = async () => {};

/** A decision model that judges every hunk surely lost (and no hunk moot). */
const lostJudge = () => openKeptCheck({ inputs: { triageModel: "fake/model" }, decider: { name: "fake", model: "fake/model", decide: async (_input, q) => ({ verdict: q.name === "hunk_moot" ? "conflict" : "lost", confidence: 0.9 }) } }).judge;

/**
 * The branch (pendulum/1) and main each change doc.txt's line 2; the conflict pass writes `resolved` into it; the guard
 * runs with the decision model above and no corrective pass. `hook`: the origin's pre-receive hook, when given.
 * `generated`: both sides also change gen.txt, which main's .gitattributes declares generated, and the repository has a
 * regeneration check. `pushed` false: the branch's commit was never pushed (a catch-up's conflict: main changed a
 * workflow file too), so its merge builds on no head of GitHub's.
 */
async function stopped({ resolved = "a\nmain\nc\n", hook = null, generated = false, pushed = true } = {}) {
  const r = repos();
  r.put(r.work, "doc.txt", "a\nb\nc\n");
  if (generated) {
    r.put(r.work, ".gitattributes", "gen.txt pendulum-generated\n");
    r.put(r.work, "gen.txt", "g\n");
  }
  r.run(r.work, "commit", "-q", "-m", "base");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "doc.txt", "a\nbranch\nc\n");
  if (generated) r.put(r.work, "gen.txt", "branch\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  if (pushed) r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "doc.txt", "a\nmain\nc\n");
  if (generated) r.put(r.other, "gen.txt", "main\n");
  if (!pushed) r.put(r.other, ".github/workflows/ci.yml", "on: push\n");
  r.run(r.other, "commit", "-q", "-m", "main");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  if (hook) {
    writeFileSync(join(r.origin, "hooks", "pre-receive"), hook);
    chmodSync(join(r.origin, "hooks", "pre-receive"), 0o755);
  }
  const box = await open(r, { local: true });
  let draft;
  if (pushed) draft = (await box.update({ name: "pendulum", email: "p@p" })).draft;
  else {
    assert.equal(await box.push(), false, "the catch-up conflicts");
    draft = await box.draft({ from: box.head, onto: box.conflict.default });
  }
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  writeFileSync(join(r.work, "doc.txt"), resolved);
  const why = await updateGuard({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, judge: lostJudge(), again: null, regenerate: generated ? { check: async () => "" } : null });
  return { r, box, draft, why, kept: box.aside };
}

test("a merge the conflict check stopped is kept as refs/pendulum-kept/<n>, recorded on the Block, shown in another clone with both sides' change, and pushed through Pendulum's push", async () => {
  const t = await stopped();
  const { r, draft, kept } = t;
  assert.equal(r.run(r.origin, "rev-parse", keptRef(1)), kept.sha, "GitHub holds it");
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", kept.sha).split(" ").slice(1), [draft.from, draft.onto]);
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), draft.from, "nothing went out on the branch");
  assert.deepEqual({ ...kept, paths: kept.paths.map((p) => ({ ...p, hunks: p.hunks.map((h) => h.at) })) }, { sha: kept.sha, from: draft.from, onto: draft.onto, host: hostname(), ref: keptRef(1), restores: true, generated: [], paths: [{ path: "doc.txt", side: "branch", hunks: [1] }], omitted: { paths: 0, hunks: 0 } });
  assert.equal(r.run(r.work, "rev-parse", "pendulum/1-conflict-pass"), kept.sha, "and the Objective's clone keeps it too");
  // The stage's Block carries it (session.mjs applyExit's fields, read from keptAside) on its exit record.
  assert.deepEqual(blockFields({ issue: 1, cause: "work" }).kept, kept);
  assert.equal(blockFields({ issue: 2, cause: "work" }).kept, null, "another Objective's Block keeps none");
  assert.deepEqual(exitRecord({ kind: "blocked", stage: "rebase", ...blockFields({ issue: 1, cause: "work" }) }).kept, kept);
  assert.equal(exitRecord({ kind: "delivered", stage: "work", kept }).kept, undefined, "only a Block keeps one");

  // The show, in a person's clone of the origin on another machine: fetched from the kept ref, no checkout.
  const io = acceptMergeIO({ full: "acme/app" }, 1, { token: null }, { dir: r.other, here: "elsewhere", context: null });
  const head = r.run(r.other, "rev-parse", "HEAD");
  // The person's own diff settings change no hunk of the show.
  r.run(r.other, "config", "diff.context", "0");
  r.run(r.other, "config", "diff.interHunkContext", "5");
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
  assert.equal(await io({ git: "forget" }), true);
  assert.throws(() => r.run(r.other, "rev-parse", "--verify", acceptRef(1)), "the clone keeps no ref of it");

  // The accept's push: the lease on the head the checks read, then GitHub's branch is the merge; a branch of the
  // person's named as the Objective clone's conflict-pass branch is theirs, and stays.
  r.run(r.other, "branch", "pendulum/1-conflict-pass");
  const mine = r.run(r.other, "rev-parse", "pendulum/1-conflict-pass");
  const git = cloneGit(r.other);
  const push = (head) => acceptPush({ dir: r.other, git, remote: r.origin, branch: "pendulum/1", sha: kept.sha, head, token: null, defaultBranch: "main", protectedList: [".github/"], base: r.root });
  assert.deepEqual(await push("0".repeat(40)), { ok: false, kind: "moved", error: `pendulum/1 moved on GitHub to ${draft.from.slice(0, 7)} after it was read` });
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), draft.from);
  assert.deepEqual(await push(draft.from), { ok: true, head: kept.sha });
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), kept.sha);
  assert.equal(r.run(r.other, "rev-parse", "pendulum/1-conflict-pass"), mine);
});

test("a merge of a branch head GitHub never held is kept in the Objective's clone only, with no accept offered; one with generated files records them", async () => {
  const unpushed = await stopped({ pushed: false });
  assert.equal(unpushed.kept, null);
  assert.equal(keptAside(1), null);
  assert.throws(() => unpushed.r.run(unpushed.r.origin, "rev-parse", "--verify", keptRef(1)), "no kept ref on GitHub");
  assert.ok(unpushed.r.run(unpushed.r.work, "rev-parse", "--verify", "pendulum/1-conflict-pass"), "the Objective's clone keeps it");
  const gen = await stopped({ generated: true });
  assert.deepEqual(gen.kept.generated, ["gen.txt"]);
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
const KEPT = { sha: SHA("c"), from: SHA("a"), onto: SHA("b"), host: "box", ref: keptRef(7), generated: [], paths: [{ path: "doc.txt", side: "branch", hunks: [{ at: 1, header: "@@ -1,3 +1,3 @@" }] }], omitted: { paths: 0, hunks: 0 } };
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
const base = (more = {}) => ({ shallow: false, user: { login: "pendulum-dev" }, facts: { url: "https://github.com/acme/app/issues/7", facts: facts() }, fetch: { source: "ref" }, parents: [SHA("a"), SHA("b")], head: SHA("a"), show: [{ path: "doc.txt", side: "branch", hunks: [{ side: "branch", at: 1, header: "@@ -1,3 +1,3 @@", ours: "@@ -1,3 +1,3 @@\n a\n-b\n+branch", theirs: "@@ -1,3 +1,3 @@\n a\n-b\n+main", merged: "a\nmain\nc", lines: null, missing: ["branch"] }] }], permission: true, push: { ok: true, head: SHA("c") }, forget: true, resume: { outcome: "resumed", exit: 0, refused: null, to: { state: "Queued", action: "start work" }, next: [{ why: "w", command: "pendulum wait 7 --repo acme/app" }] }, "drop-kept": null, ...more });

const gits = (made) => made.filter((s) => s.git).map((s) => s.git);

test("without --accept it only reads: the doubted hunks, and the accept command with the full sha; the fetched ref is dropped", () => {
  const { r, writes, made } = run(base());
  assert.deepEqual(writes, []);
  assert.deepEqual(gits(made), ["shallow", "fetch", "parents", "show", "forget"]);
  assert.deepEqual([r.schema, r.outcome, r.exit, r.issue, r.pr, r.kept.source], ["pendulum-accept-merge/1", "shown", 0, 7, 9, "ref"]);
  assert.deepEqual(r.next.map((x) => x.command), [`pendulum accept-merge 7 --repo acme/app --accept ${SHA("c")}`, "pendulum resume 7 --repo acme/app"]);
  assert.equal(typeof acceptMergeText(r), "string");
  // A merge that took the default branch's side of generated files no regeneration check ran on is shown, never offered.
  const gen = run(base({ facts: { url: null, facts: facts({ exits: [blocked({ ...KEPT, generated: ["gen.txt"] })] }) } }));
  assert.deepEqual([gen.r.outcome, gen.r.generated, gen.r.next.map((x) => x.command)], ["shown", ["gen.txt"], ["pendulum resume 7 --repo acme/app"]]);
});

test("--accept with the kept sha pushes it, resumes, and deletes the kept ref; GitHub's branch already at the merge is only resumed", () => {
  const { r, writes, made } = run(base(), { accept: SHA("c") });
  assert.deepEqual(writes, ["push", "resume", "drop-kept"]);
  assert.equal(gits(made).at(-1), "forget");
  assert.deepEqual(made.find((s) => s.write === "push").head, SHA("a"), "the lease is on the head the checks read");
  assert.deepEqual([r.outcome, r.exit, r.pushed, r.dropped], ["accepted", 0, { branch: "pendulum/7", sha: SHA("c"), confirmed: true }, keptRef(7)]);
  assert.deepEqual(r.next.map((x) => x.command), ["pendulum wait 7 --repo acme/app"]);
  const again = run(base({ head: SHA("c") }), { accept: SHA("c") });
  assert.deepEqual([again.r.outcome, again.writes, again.r.pushed], ["accepted", ["resume", "drop-kept"], { branch: "pendulum/7", sha: SHA("c"), confirmed: true }]);
});

test("a push that may have landed is unconfirmed (exit 2), resumes nothing, and names the same accept to read it again", () => {
  const { r, writes } = run(base({ push: { ok: false, kind: "unconfirmed", error: "no answer" } }), { accept: SHA("c") });
  assert.deepEqual([r.outcome, r.exit, writes, r.pushed], ["unconfirmed", 2, ["push"], { branch: "pendulum/7", sha: null, confirmed: false }]);
  assert.deepEqual(r.next.map((x) => x.command), [`pendulum accept-merge 7 --repo acme/app --accept ${SHA("c")}`]);
  assert.equal(typeof acceptMergeText(r), "string");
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
  assert.equal(refused({ head: SHA("e") }, { accept: SHA("c") }).refused.code, "moved");
  // A head the merge's branch head builds on (the branch rewound): accepting would bring the removed commits back.
  assert.equal(refused({ head: SHA("f") }).refused.code, "moved");
  assert.equal(refused({ head: "" }).refused.code, "moved", "the branch is gone");
  assert.equal(refused({}, { accept: SHA("d") }).refused.code, "sha");
  assert.equal(refused({ permission: false }, { accept: SHA("c") }).refused.code, "push");
  assert.equal(refused({ facts: { url: null, facts: facts({ exits: [blocked({ ...KEPT, generated: ["gen.txt"] })] }) } }, { accept: SHA("c") }).refused.code, "regenerate");
  // Pendulum's push refused it before writing anything (outbox.mjs): no resume, the kept ref stays.
  for (const kind of ["protected", "secret", "moved", ""]) {
    const guarded = run(base({ push: { ok: false, kind, error: "refused" } }), { accept: SHA("c") });
    assert.deepEqual([guarded.r.outcome, guarded.r.exit, guarded.r.refused.code, guarded.writes], ["refused", 1, kind || "push", ["push"]]);
  }
});

test("#1479: a shallow clone is refused before anything is read, naming the unshallow fetch and the same command again", () => {
  const { r, made } = run(base({ shallow: true }), { accept: SHA("c"), checkout: "/clone" });
  assert.deepEqual([r.outcome, r.exit, r.refused.code, made], ["refused", 1, "shallow", [{ git: "shallow" }]]);
  assert.deepEqual(r.next.map((x) => x.command), ["git -C /clone fetch --unshallow", `pendulum accept-merge 7 --repo acme/app --accept ${SHA("c")}`]);
});

test("a kept record is bounded by characters within the exit-records comment, counting what it left out", () => {
  const paths = Array.from({ length: 50 }, (_, i) => ({ path: `src/${"p".repeat(300)}-${i}.txt`, side: "branch", hunks: Array.from({ length: 50 }, (_, j) => ({ at: j + 1, header: `@@ -${j},3 +${j},3 @@ ${"h".repeat(200)}` })) }));
  const k = keptMergeOf({ sha: SHA("c"), from: SHA("a"), onto: SHA("b"), host: "box", ref: keptRef(7), generated: [], paths });
  assert.ok(JSON.stringify(k).length <= KEPT_CHARS, `${JSON.stringify(k).length}`);
  assert.equal(k.paths.length + k.omitted.paths, 50);
  assert.equal(k.paths.reduce((s, p) => s + p.hunks.length, 0) + k.omitted.hunks, 2500);
  // Bounded again as the exit record writes it, the counts left out stay.
  assert.deepEqual(exitRecord({ kind: "blocked", stage: "rebase", reason: "r", cause: "work", kept: k, at: at(0) }).kept.omitted, k.omitted);
  assert.ok(k.omitted.paths > 0);
  // Beside a stage's worth of other records, none is dropped from the comment.
  const records = [...Array.from({ length: 40 }, (_, i) => ({ ...exitRecord({ kind: "delivered", stage: "work", reason: "r".repeat(300), at: at(i) }) })), exitRecord({ kind: "blocked", stage: "rebase", reason: "r".repeat(300), cause: "work", kept: k, at: at(41) })];
  assert.equal(exitRecordsIn(exitsBody(7, records, { env: {} })).length, 41);
});

test("a merge that carries a held worker secret is kept on no ref and offered to no one, and its push is refused", async () => {
  holdSecrets(["s3cr3t-t0ken-value-1234"]);
  const t = await stopped({ resolved: "a\ns3cr3t-t0ken-value-1234\nc\n" });
  assert.equal(t.kept, null);
  assert.equal(keptAside(1), null);
  assert.throws(() => t.r.run(t.r.origin, "rev-parse", "--verify", keptRef(1)), "no kept ref on GitHub");
  const sha = t.r.run(t.r.work, "rev-parse", "pendulum/1-conflict-pass");
  t.r.run(t.r.other, "fetch", "-q", t.r.work, "pendulum/1-conflict-pass");
  const pushed = await acceptPush({ dir: t.r.other, git: cloneGit(t.r.other), remote: t.r.origin, branch: "pendulum/1", sha, head: t.draft.from, token: null, defaultBranch: "main", protectedList: [".github/"], base: t.r.root });
  assert.equal(pushed.kind, "secret");
  assert.equal(t.r.run(t.r.origin, "rev-parse", "pendulum/1"), t.draft.from);
});

test("#1395: a Block whose kept merge names only hunks with lines the other side left alone is Pendulum's to take up again; one that names a line both sides changed stays a person's", async () => {
  // doc.txt: the branch changes lines 2 and 6, main line 6. `merged`: the file a conflict pass left.
  const doc = (two, six) => `a\n${two}\nc\nd\ne\n${six}\ng\n`;
  const kept = async (merged) => {
    const r = repos();
    r.put(r.work, "doc.txt", doc("b", "f"));
    r.run(r.work, "commit", "-q", "-m", "base");
    r.run(r.work, "push", "-q", "origin", "HEAD:main");
    r.run(r.other, "pull", "-q", "origin", "main");
    r.put(r.work, "doc.txt", doc("branch 2", "branch 6"));
    r.run(r.work, "commit", "-q", "-m", "c1");
    r.put(r.other, "doc.txt", doc("b", "main 6"));
    r.run(r.other, "commit", "-q", "-m", "main");
    r.run(r.other, "push", "-q", "origin", "HEAD:main");
    r.run(r.work, "fetch", "-q", "origin", "main");
    const [from, onto] = [r.run(r.work, "rev-parse", "HEAD"), r.run(r.work, "rev-parse", "FETCH_HEAD")];
    r.put(r.work, "doc.txt", merged);
    const sha = r.run(r.work, "commit-tree", r.run(r.work, "write-tree"), "-p", from, "-p", onto, "-m", "merge");
    const record = keptMergeOf({ sha, from, onto, ref: keptRef(1), paths: [{ path: "doc.txt", side: "branch", hunks: [{ at: 1, header: "@@ -1,7 +1,7 @@" }] }] });
    return { settles: await keptSettles(cloneGit(r.work), record), record };
  };
  // The pass kept both sides' line 6 and put the base's line 2 back: the check restores line 2 itself.
  const settled = await kept(doc("b", "branch 6 and main 6"));
  assert.equal(settled.settles, true);
  // The pass took main's line 6 alone: nothing to restore from the text, a person's (or the corrective pass's).
  assert.equal((await kept(doc("branch 2", "main 6"))).settles, false);
  // The dispatch asks only about a Block with a kept merge and no go since, and never about a merge the restoring check
  // itself stopped (`restores`, as setAside records it): what it could not put back is not taken up tick after tick.
  const r = (more = {}, kept = settled.record) => ({ facts: { ...facts(), exits: [blocked(kept)], ...more }, decision: { state: "Blocked", action: "nothing" } });
  assert.deepEqual([keptToSettle(r()), keptToSettle(r({ go: at(-1) })), keptToSettle(r({}, null)), keptToSettle(r({}, keptMergeOf({ ...settled.record, restores: true })))], [settled.record, null, null, null]);
});
