// The outbox after a send-back's conflict pass: what the rebase left (rebaseLeft) and whether the branch's work survived
// it (the rebase check: #243, #362, #452, #515). Real git repositories throughout (fixtures/outbox.mjs).
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JUDGE_PATH_MAX_BYTES } from "../scripts/lib/outbox.mjs";
import { openRegeneration } from "../scripts/lib/checkout.mjs";
import { KEPT_QUESTION, hunkHeld, hunksOf, openKeptCheck } from "../scripts/lib/kept.mjs";
import { sentenceMerge } from "../scripts/lib/sentences.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

/**
 * #243: a send-back whose rebase conflicts. The branch has three commits (app.txt, b.txt, c.txt); main changed app.txt
 * and b.txt the other way and added the same c.txt, so git drops that commit as already upstream. The worker's
 * conflict pass then ends in `pass` in the checkout; rebaseLeft says whether that is the branch rebased onto main.
 */
async function conflictPass(pass, judge = null) {
  const r = repos();
  r.put(r.work, "app.txt", "ours\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.put(r.work, "b.txt", "ours-b\n");
  r.run(r.work, "commit", "-q", "-m", "c2");
  r.put(r.work, "c.txt", "same\n");
  r.run(r.work, "commit", "-q", "-m", "c3");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "app.txt", "theirs\n");
  r.put(r.other, "b.txt", "theirs-b\n");
  r.put(r.other, "c.txt", "same\n");
  r.run(r.other, "commit", "-q", "-m", "sibling");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const from = box.expected();
  assert.equal(await box.rebase({ name: "pendulum", email: "f@f" }), null, "Pendulum's own rebase conflicts");
  const onto = box.base;
  r.run(r.work, "fetch", "-q", "origin", "main");
  assert.throws(() => r.run(r.work, "rebase", "-q", "origin/main"), "the conflict pass meets the conflict on c1");
  const resolve = (file, text) => {
    writeFileSync(join(r.work, file), text);
    r.run(r.work, "add", file);
  };
  const go = (...a) => execFileSync("git", ["-C", r.work, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8", env: { ...process.env, ...quiet, GIT_EDITOR: "true" }, stdio: "pipe" });
  await pass({ resolve, go, r });
  return { box, r, from, onto, left: await box.rebaseLeft({ from, onto, judge }) };
}

/**
 * A fake decision client behind the real judge (kept.mjs openKeptCheck): it answers each path's question from
 * `verdicts` (a path to "kept", "lost", "error" or a confidence for "kept"; any other path gets `fallback`) and records
 * what it was asked.
 */
function fakeJudge(verdicts = {}, fallback = "kept") {
  const asked = [];
  const decider = {
    name: "fake",
    model: "fake/model",
    async decide(input, question) {
      const path = /^File:\n<<<BEGIN [0-9a-f]{16}>>>\n(.+)\n<<<END [0-9a-f]{16}>>>\n/.exec(input)[1];
      asked.push({ path, input, question });
      const v = verdicts[path] ?? fallback;
      if (v === "error") return { verdict: null, confidence: null, error: "unavailable" };
      return typeof v === "number" ? { verdict: "kept", confidence: v } : { verdict: v, confidence: 0.9 };
    },
  };
  return { asked, judge: openKeptCheck({ inputs: { triageModel: "fake/model" }, decider }).judge };
}

test("outbox: rebaseLeft reads what a send-back's conflict pass left: resolved, aborted, stopped mid-rebase, or a commit skipped (#243, #362)", async () => {
  // Resolved: both conflicts resolved and the rebase finished; c3 dropped by git as already upstream is no loss. The
  // resolutions reshaped app.txt and b.txt, so the decision model is asked about those two paths only, and says kept.
  const resolve2 = async ({ resolve, go }) => {
    resolve("app.txt", "ours and theirs\n");
    assert.throws(() => go("rebase", "--continue"), "c2 conflicts next");
    resolve("b.txt", "ours-b and theirs-b\n");
    go("rebase", "--continue");
  };
  const kept = fakeJudge();
  const ok = await conflictPass(resolve2, kept.judge);
  assert.equal(ok.left, "", ok.left);
  assert.deepEqual(kept.asked.map((a) => a.path).sort(), ["app.txt", "b.txt"], "asked about the reshaped paths only");
  assert.equal(await ok.box.push(), true, ok.box.error);

  // Aborted: the branch is as it was, not on main.
  const aborted = await conflictPass(async ({ go }) => go("rebase", "--abort"));
  assert.equal(aborted.left, "the branch it left is not rebased onto it");

  // Stopped on the first commit: HEAD is main itself, with the rebase in progress.
  const first = await conflictPass(async () => {});
  assert.equal(first.left, "the conflict pass left a rebase in progress, with app.txt unmerged");

  // Skipped: c1 dropped with `rebase --skip`, c2 resolved, the rebase finished. Contains main, yet c1's change to
  // app.txt is lost: the decision model says so, and the Block names the path and the commit.
  const skip = async ({ resolve, go }) => {
    assert.throws(() => go("rebase", "--skip"));
    resolve("b.txt", "ours-b and theirs-b\n");
    go("rebase", "--continue");
  };
  const lost = fakeJudge({ "app.txt": "lost" });
  const skipped = await conflictPass(skip, lost.judge);
  const c1 = skipped.r.run(skipped.r.work, "rev-parse", "--short=7", `${skipped.from}~2`);
  assert.ok(skipped.left.includes(`app.txt (${c1})`), skipped.left);
});

/**
 * #362: a branch of two commits whose rebase onto main conflicts. c1 changes line 6 of app.txt (main changed line 3:
 * no conflict, but the context of c1's patch moved) and conf.txt (which main changes too with `confOnMain`: a conflict);
 * c2 deletes old.txt, which main edited and listed in registry.txt (a conflict). Returns what `pass` left, read by
 * rebaseLeft with `judge`.
 */
async function rebasedBranch(pass, judge = null, { confOnMain = true } = {}) {
  const r = repos();
  const lines = (at, text) => Array.from({ length: 10 }, (_, i) => (i + 1 === at ? text : `l${i + 1}`)).join("\n") + "\n";
  r.put(r.work, "app.txt", lines(0));
  r.put(r.work, "conf.txt", "a=1\n");
  r.put(r.work, "old.txt", "old\n");
  r.run(r.work, "commit", "-q", "-m", "base files");
  r.run(r.work, "push", "-q", "origin", "HEAD:main");
  r.run(r.other, "pull", "-q", "origin", "main");
  r.put(r.work, "app.txt", lines(6, "L6 objective"));
  r.put(r.work, "conf.txt", "a=objective\n");
  r.run(r.work, "commit", "-q", "-m", "c1");
  r.run(r.work, "rm", "-q", "old.txt");
  r.run(r.work, "commit", "-q", "-m", "c2 removes old.txt");
  r.run(r.work, "push", "-q", "origin", "HEAD:pendulum/1");
  r.put(r.other, "app.txt", lines(3, "L3 main"));
  r.put(r.other, "old.txt", "old, edited\n");
  r.put(r.other, "registry.txt", "old.txt\n");
  if (confOnMain) r.put(r.other, "conf.txt", "a=main\n");
  r.run(r.other, "commit", "-q", "-m", "sibling");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  const box = await open(r);
  const from = box.expected();
  assert.equal(await box.rebase({ name: "pendulum", email: "f@f" }), null, "Pendulum's own rebase conflicts");
  const onto = box.base;
  const go = (...a) => execFileSync("git", ["-C", r.work, "-c", "user.email=w@w", "-c", "user.name=w", ...a], { encoding: "utf8", env: { ...process.env, ...quiet, GIT_EDITOR: "true" }, stdio: "pipe" });
  go("fetch", "-q", "origin", "main");
  await pass({ go, r, from });
  return { box, r, from, onto, left: await box.rebaseLeft({ from, onto, judge }) };
}

test("outbox: a squashed rebase that keeps the Objective's work, with a commit joining it to main's, is delivered on content alone (#362)", async () => {
  const { asked, judge } = fakeJudge({}, "lost");
  const squash = async ({ go, r }) => {
    // c2 conflicts with main's edit of old.txt: the Objective deletes it.
    assert.throws(() => go("rebase", "-q", "origin/main"));
    go("rm", "-q", "old.txt");
    go("rebase", "--continue");
    // Squashed under the worker's own name and time, then a commit taking old.txt out of main's registry.
    go("reset", "-q", "--soft", "origin/main");
    go("commit", "-q", "-m", "The Objective's work");
    writeFileSync(join(r.work, "registry.txt"), "");
    go("commit", "-q", "-am", "Join main's registry");
  };
  const done = await rebasedBranch(squash, judge, { confOnMain: false });
  assert.equal(done.left, "", done.left);
  assert.deepEqual(asked, [], "every change is in the head as written: no decision model call");
  assert.equal(await done.box.push(), true, done.box.error);
  assert.equal(done.r.run(done.r.origin, "rev-parse", "pendulum/1"), done.r.run(done.r.work, "rev-parse", "HEAD"));
  // No key: decided on content all the same, before any commit match.
  assert.equal((await rebasedBranch(squash, null, { confOnMain: false })).left, "");
});

test("outbox: a resolution that keeps a commit but takes main's side of its conflict drops its change, named by the decision model (#362)", async () => {
  const takeMain = async ({ go }) => {
    // Rebased with each commit's author, time and subject kept; c1's conflict on conf.txt resolved as main has it.
    assert.throws(() => go("rebase", "-q", "origin/main"));
    go("checkout", "-q", "--ours", "conf.txt");
    go("add", "conf.txt");
    assert.throws(() => go("rebase", "--continue"));
    go("rm", "-q", "old.txt");
    go("rebase", "--continue");
  };
  const { asked, judge } = fakeJudge({}, "lost");
  const lost = await rebasedBranch(takeMain, judge);
  const c1 = lost.r.run(lost.r.work, "rev-parse", "--short=7", `${lost.from}~1`);
  const sibling = lost.r.run(lost.r.work, "rev-parse", "--short=7", lost.onto);
  // Main changed the very line the Objective changed (#740): asked whether that made the hunk moot; a conflict is not.
  assert.equal(lost.left, `the branch it left drops the Objective's change to 1 path(s): conf.txt (${c1}): hunk 1 of 1 (@@ -1 +1 @@): the decision model (fake/model) judged it lost at 0.90; the default branch (${sibling}) also changed or removed every line it changes, and the decision model did not judge it moot: it said lost at 0.90`);
  assert.deepEqual(asked.map((a) => [a.path, a.question.name]), [["conf.txt", "hunks_kept"], ["conf.txt", "hunk_moot"]], "only conf.txt is not the branch's version");
  const { input, question } = asked[0];
  assert.equal(question, KEPT_QUESTION);
  const tag = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(input)[1];
  // One hunk of the branch's change from the conflict's base, asked against the whole file as the head has it.
  assert.equal(input, `File:\n<<<BEGIN ${tag}>>>\nconf.txt\n<<<END ${tag}>>>\n\nHunk 1 of 1 of the branch's change to the file:\n<<<BEGIN ${tag}>>>\n@@ -1 +1 @@\n-a=1\n+a=objective\n<<<END ${tag}>>>\n\nThe whole file as the rebased branch has it:\n<<<BEGIN ${tag}>>>\na=main\n<<<END ${tag}>>>`, "the head has main's conf.txt");
  // The worker's guard Blocks with it, and nothing goes out.
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  const why = await sendBackGuard({ outbox: lost.box, onto: { from: lost.from, base: lost.onto, files: ["conf.txt", "old.txt"] }, defaultBranch: "main", judge });
  assert.ok(why.endsWith(`: ${lost.left}; nothing of it was pushed`), why);
  assert.equal(await lost.box.push(), false);
  assert.equal(lost.r.run(lost.r.origin, "rev-parse", "pendulum/1"), lost.from, "the branch on GitHub is as it was");
});

/**
 * A send-back whose rebase conflicts: main gets `base`, the branch one commit per entry of `commits` (each a map of
 * path to text, null to delete, or a function of the clone for a git step), and main then `main`. Returns the outbox,
 * the branch's head before (`from`), the base (`onto`) and the worker's git, with the default branch fetched. `clean`:
 * Pendulum's own rebase goes on instead, and its commit (`sha`) is returned with the repositories and the outbox.
 */
async function sentBack({ base, commits, main, outbox = {}, clean = false }) {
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
  const from = box.expected();
  const sha = await box.rebase({ name: "pendulum", email: "f@f" });
  if (clean) return { r, box, sha };
  assert.equal(sha, null, "Pendulum's own rebase conflicts");
  const go = (...a) => execFileSync("git", ["-C", r.work, "-c", "user.email=w@w", "-c", "user.name=w", ...a], { encoding: "utf8", env: { ...process.env, ...quiet, GIT_EDITOR: "true" }, stdio: "pipe" });
  go("fetch", "-q", "origin", "main");
  return { r, box, from, onto: box.base, go };
}

test("worker: a send-back's conflict pass ended by a cap mid-rebase pushes nothing; the cap stays the Block's reason (#243)", async () => {
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  const { decideExit } = await import("../scripts/lib/logic.mjs");
  // The time cap stopped the pass on its first conflict: HEAD is main itself, with the rebase in progress.
  const { box, r, from, onto } = await conflictPass(async () => {});
  const unresolved = await sendBackGuard({ outbox: box, onto: { from, base: onto, files: ["app.txt"] }, defaultBranch: "main" });
  assert.match(unresolved, /in `app\.txt`: the conflict pass left a rebase in progress, with app\.txt unmerged; nothing of it was pushed$/);
  assert.equal(await box.push(), false, "nothing goes out");
  assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), from, "the branch on GitHub is as it was");
  const pr = { exists: true, draft: false, body: "Closes #1" };
  assert.equal(decideExit({ harness: { ok: false, timedOut: true }, pr, commits: 0, unresolved, pushRejected: box.error !== unresolved ? box.error : "" }).reason, "time cap reached");
  // The worker calls the guard for every send-back conflict, caps or not.
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "worker.mjs"), "utf8");
  assert.match(src, /\n {2}const keptCheck = rebaseOnto \? openKeptCheck\(\{ inputs, stage: decisionStage \}\) : null;\n {2}const unresolved = await sendBackGuard\(\{ outbox, onto: rebaseOnto, defaultBranch, judge: keptCheck\?\.judge \?\? null, progress, limited: keptCheck\?\.limited \?\? null, issue, regenerate: rebaseRegenerate && \{ \.\.\.rebaseRegenerate, check: regenerateFirst \}, correct, rejoin: rerunnable\(\) \? rejoin : null \}\);\n {2}let pushed = await outbox\.push\(\);/);
});

/**
 * #452: a fake decision model that reads what it is given the way a model can be sure of: numbered hunks of the
 * branch's change and the file (or each hunk's lines of it) they are judged against. A hunk is kept when each line it
 * adds is in the file as written or adapted (a line holding every word of it: another argument, a wrapper) and each
 * line it removes, unless it re-adds its words, is not back in that form; `kept` 0.95 when every hunk is, else `lost`
 * 0.95. Anything else, such as whole-file diffs of the branch, the default branch and the head interleaved, gets the
 * unsure `kept` at 0.23 the real model gave in the issue.
 */
function hunkReader() {
  const asked = [];
  const words = (l) => l.match(/[A-Za-z0-9_]+/g) || [];
  const holds = (line, w) => w.length > 0 && w.every((x) => words(line).includes(x));
  const decider = {
    name: "fake",
    model: "fake/model",
    async decide(input, question) {
      const blocks = [...input.matchAll(/(?:^|\n)([^\n]*):\n<<<BEGIN ([0-9a-f]{16})>>>\n([\s\S]*?)\n<<<END \2>>>/g)].map((m) => ({ title: m[1], text: m[3] }));
      const hunks = blocks.filter((b) => /^Hunk \d+ of \d+ /.test(b.title));
      asked.push({ input, question, hunks: hunks.map((h) => Number(/^Hunk (\d+)/.exec(h.title)[1])) });
      if (question.name !== "hunks_kept" || !hunks.length) return { verdict: "kept", confidence: 0.23 };
      const whole = blocks.find((b) => b.title === "The whole file as the rebased branch has it");
      const kept = hunks.every((h) => {
        const at = /^Hunk (\d+)/.exec(h.title)[1];
        const file = (whole ?? blocks.find((b) => b.title.endsWith(`around where hunk ${at} applies`))).text.split("\n");
        const lines = h.text.split("\n").slice(1);
        const added = lines.filter((l) => l.startsWith("+")).map((l) => words(l.slice(1)));
        const removed = lines.filter((l) => l.startsWith("-")).map((l) => words(l.slice(1)));
        const present = added.every((w) => !w.length || file.some((f) => holds(f, w)));
        const back = removed.some((w) => w.length && !added.some((a) => w.every((x) => a.includes(x))) && file.some((f) => holds(f, w)));
        return present && !back;
      });
      return { verdict: kept ? "kept" : "lost", confidence: 0.95 };
    },
  };
  return { asked, judge: openKeptCheck({ inputs: { triageModel: "fake/model" }, decider }).judge };
}

/**
 * #452: the branch changes TTL and adds markStale after isStale; main changes TTL too and adds touch() at the same place,
 * so the rebase conflicts on stale.ts. `resolve` writes the worker's resolution; with `adapt`, a second commit adapts
 * markStale to main's code: one of its lines gets another argument, and a new line calls main's touch().
 */
const staleBase = ["const TTL = 60;", "const LIMIT = 10;", "const UNIT = 1000;", "const NAME = \"stale\";", "const KIND = \"item\";", "", "export function isStale(item, now) {", "  return now - item.at > TTL;", "}", "", "// helpers", "// more helpers", "// end", ""];
const markStale = ["export function markStale(items, now) {", "  return items.filter((i) => isStale(i, now)).map((i) => ({ ...i, stale: true }));", "}"];
const touch = ["export function touch(item, now) {", "  return { ...item, at: now };", "}"];
const staleFile = (ttl, ...adds) => [`const TTL = ${ttl};`, ...staleBase.slice(1, 10), ...adds.flatMap((a) => [...a, ""]), ...staleBase.slice(10)].join("\n");

async function staleConflict(resolve, { adapt = false, outbox = {} } = {}) {
  const t = await sentBack({ base: { "src/stale.ts": staleBase.join("\n") }, commits: [{ "src/stale.ts": staleFile(300, markStale) }], main: { "src/stale.ts": staleFile(120, touch) }, outbox });
  assert.throws(() => t.go("rebase", "-q", "origin/main"));
  writeFileSync(join(t.r.work, "src/stale.ts"), resolve);
  t.go("add", "src/stale.ts");
  t.go("rebase", "--continue");
  if (adapt) {
    const text = readFileSync(join(t.r.work, "src/stale.ts"), "utf8").replace("  return items.filter((i) => isStale(i, now))", "  items = items.map((i) => touch(i, now));\n  return items.filter((i) => isStale(i, now, TTL))");
    writeFileSync(join(t.r.work, "src/stale.ts"), text);
    t.go("commit", "-q", "-am", "Adapt markStale to main's touch()");
  }
  return t;
}

test("#452: a conflict pass that keeps the branch's change and adapts it to main's new code is judged kept, in one question for the path, and pushed", async () => {
  const t = await staleConflict(staleFile(300, touch, markStale), { adapt: true });
  assert.match(t.r.run(t.r.work, "show", "HEAD:src/stale.ts"), /isStale\(i, now, TTL\)/, "a line of the branch's change, adapted");
  const { asked, judge } = hunkReader();
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  assert.equal(await sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: ["src/stale.ts"] }, defaultBranch: "main", judge }), "");
  // One question for the path: the hunk git cannot find in the resolved file (its markStale; its TTL line the worker
  // kept as the branch left it, #830), then the whole resolved file, which holds main's touch() and the worker's
  // adaptation beside the branch's lines.
  assert.equal(asked.length, 1);
  const [{ input, question, hunks }] = asked;
  assert.equal(question, KEPT_QUESTION);
  assert.deepEqual(hunks, [2]);
  assert.match(input, /^File:\n<<<BEGIN [0-9a-f]{16}>>>\nsrc\/stale\.ts\n<<<END [0-9a-f]{16}>>>\n\nHunk 2 of 2 of the branch's change to the file:\n[\s\S]*\+export function markStale/);
  assert.match(input, /\n\nThe whole file as the rebased branch has it:\n<<<BEGIN [0-9a-f]{16}>>>\nconst TTL = 300;\n[\s\S]*export function touch[\s\S]*items = items\.map\(\(i\) => touch\(i, now\)\);\n {2}return items\.filter\(\(i\) => isStale\(i, now, TTL\)\)[\s\S]*\n<<<END [0-9a-f]{16}>>>$/);
  assert.equal(await t.box.push(), true, t.box.error);
  assert.equal(t.r.run(t.r.origin, "rev-parse", "pendulum/1"), t.r.run(t.r.work, "rev-parse", "HEAD"));
});

/**
 * #515: a long doc table (1,200 rows) the branch edits every tenth row of, while main adds an introduction above it and
 * edits row 600 too, so the rebase conflicts there. `resolve` gets the rows and returns the worker's resolved file.
 */
const tableRow = (i, note = `notes for row ${i} of the table`) => `| model-${i} | provider-${i % 7} | ${i * 3} tokens | ${note} |`;
const table = (edit = () => null, intro = []) => [...intro, "| model | provider | context | notes |", "| --- | --- | --- | --- |", ...Array.from({ length: 1200 }, (_, k) => tableRow(k + 1, edit(k + 1) ?? undefined))].join("\n") + "\n";
const branchNote = (i) => (i % 10 === 0 ? `branch note ${i}, checked against the vendor page` : null);
const intro = Array.from({ length: 20 }, (_, i) => `Main's introduction, line ${i + 1}.`);

async function tableConflict(resolved) {
  const t = await sentBack({ base: { "docs/models.md": table() }, commits: [{ "docs/models.md": table(branchNote) }], main: { "docs/models.md": table((i) => (i === 600 ? "main note 600" : null), intro) } });
  assert.throws(() => t.go("rebase", "-q", "origin/main"));
  writeFileSync(join(t.r.work, "docs/models.md"), resolved);
  t.go("add", "docs/models.md");
  t.go("-c", "core.editor=true", "rebase", "--continue");
  return t;
}

const bothNotes = (i) => (i === 600 ? "branch note 600, checked against the vendor page; main note 600" : branchNote(i));
// The worker's join rewords each other row of the branch's too, so git finds none of its rows as the branch left them and
// every hunk goes to the decision model (#830).
const joined = (i) => (i % 10 === 0 && i !== 600 ? `${branchNote(i)}, joined` : bothNotes(i));

test("#515: a long doc table both sides edited, over 32 KiB of the branch's diff, is judged in groups of hunks and kept when every added line survives", async () => {
  const t = await tableConflict(table(joined, intro));
  const branchDiff = t.r.run(t.r.work, "diff", `${t.onto}~1`, t.from, "--", "docs/models.md");
  assert.ok(Buffer.byteLength(branchDiff) > JUDGE_PATH_MAX_BYTES, `the branch's diff is ${Buffer.byteLength(branchDiff)} bytes`);
  const { asked, judge } = hunkReader();
  assert.equal(await t.box.rebaseLeft({ from: t.from, onto: t.onto, judge }), "");
  // Too large for one question: groups of hunks in order, each with the lines around its hunks and under the bound,
  // every one of the 120 hunks asked once; kept, so no hunk is asked alone.
  assert.ok(asked.length > 1 && asked.length < 120, `${asked.length} question(s)`);
  assert.deepEqual(asked.flatMap((a) => a.hunks).sort((x, y) => x - y), Array.from({ length: 120 }, (_, i) => i + 1));
  for (const a of asked) {
    assert.ok(Buffer.byteLength(a.input) <= JUDGE_PATH_MAX_BYTES, `a question of ${Buffer.byteLength(a.input)} bytes`);
    assert.deepEqual(a.hunks, Array.from({ length: a.hunks.length }, (_, i) => a.hunks[0] + i), "a group is a run of hunks");
  }
  const at600 = asked.find((a) => a.hunks.includes(60));
  assert.match(at600.input, /\+\| model-600 \|[^\n]*branch note 600, checked against the vendor page \|\n[\s\S]*around where hunk 60 applies:\n[\s\S]*\| model-600 \|[^\n]*branch note 600, checked against the vendor page; main note 600 \|/);
  // The worker's join drops one of the branch's rows: Blocked, naming that hunk; only the group holding it is asked
  // hunk by hunk, up to that hunk, then its other hunks alone for the corrective pass (#763).
  const dropped = await tableConflict(table((i) => (i === 900 ? null : joined(i)), intro));
  const d = hunkReader();
  assert.match(await dropped.box.rebaseLeft({ from: dropped.from, onto: dropped.onto, judge: d.judge }), /: docs\/models\.md \([0-9a-f]{7}\): hunk 90 of 120 \(@@ -89[0-9],7 \+89[0-9],7 @@\): the decision model \(fake\/model\) judged it lost at 0\.95$/);
  const group = d.asked.find((a) => a.hunks.length > 1 && a.hunks.includes(90)).hunks;
  const alone = d.asked.filter((a) => a.hunks.length === 1).map((a) => a.hunks[0]);
  assert.deepEqual(alone, group);
});

test("a rebase conflict on ordinary source schedules no unconditional generator", async () => {
  const t = await sentBack({ base: { ".gitattributes": "golden.json pendulum-generated\n", "source.txt": "start\n" }, commits: [{ "source.txt": "feature\n" }], main: { "source.txt": "sibling\n" } });
  const { conflictRegeneration } = await import("../scripts/worker.mjs");
  assert.deepEqual(await conflictRegeneration(t.box, "exit 23"), { command: "exit 23", paths: [], required: [] });
});

test("#619: a declared generated file both sides changed takes the base's side unjudged, and the regeneration check passes only on the command's own output with nothing written outside the declared paths", async () => {
  // golden.json is one line of over 64 KiB that gen.sh writes from a.txt and b.txt; the branch changes a.txt, main b.txt.
  const pad = "x".repeat(100_000);
  const golden = (a, b) => `{"a":"${a}","b":"${b}","pad":"${pad}"}\n`;
  const gen = `printf '{"a":"%s","b":"%s","pad":"%s"}\\n' "$(cat a.txt)" "$(cat b.txt)" "$(head -c 100000 /dev/zero | tr '\\0' x)" > golden.json\n`;
  const t = await sentBack({
    base: { ".gitattributes": "golden.json pendulum-generated\n", "gen.sh": gen, "a.txt": "a0\n", "b.txt": "b0\n", "golden.json": golden("a0", "b0") },
    // The branch's own .gitattributes declares a.txt: it counts for nothing until it merges.
    commits: [{ ".gitattributes": "golden.json pendulum-generated\na.txt pendulum-generated\n", "a.txt": "a1\n", "golden.json": golden("a1", "b0") }],
    main: { "b.txt": "b1\n", "golden.json": golden("a0", "b1") },
  });
  assert.deepEqual([...(await t.box.generated([...t.box.conflicts, "a.txt"]))], ["golden.json"]);
  const { conflictRegeneration } = await import("../scripts/worker.mjs");
  assert.deepEqual(await conflictRegeneration(t.box, "sh gen.sh"), { command: "sh gen.sh", paths: ["golden.json"], required: ["golden.json"] });
  // The conflict pass: the base's golden.json, then the rebase finished.
  assert.throws(() => t.go("rebase", "-q", "origin/main"));
  t.go("checkout", "-q", "origin/main", "--", "golden.json");
  t.go("-c", "core.editor=true", "rebase", "--continue");
  const { asked, judge } = hunkReader();
  const env = { ...process.env, ...quiet };
  // The stage's check, as any stage opens it: no rebase state, the trigger read from git.
  // `met`: what the stage's own conflict pass adds (the declared paths it took main's side of).
  const stage = (command, met = []) => openRegeneration({ command, generated: (paths) => t.box.generated(paths), touched: () => t.box.touched(t.onto), also: () => met }).check(t.r.work, { env, echo: false });
  // No Block (nothing judged); the check is red on the head that holds main's golden.json, naming it.
  assert.equal(await t.box.rebaseLeft({ from: t.from, onto: t.onto, judge, regenerate: true }), "");
  assert.deepEqual([asked, t.box.regenerated], [[], ["golden.json"]]);
  // Only ordinary, non-generated paths differ from main here. The recorded conflict is what requires regeneration.
  assert.equal(await stage("exit 23"), null);
  const stale = await stage("sh gen.sh", t.box.regenerated);
  assert.ok(stale.green === false && stale.failed.output.includes("golden.json"), stale.failed?.output);
  t.go("commit", "-q", "-am", "regenerate");
  // A command that writes nothing is red on the committed head too: the file must be written again.
  const idle = await stage("true");
  assert.ok(idle.green === false && idle.failed.output.includes("golden.json"), idle.failed?.output);
  // Committed: green, and the file is the command's output on the merged tree (the branch's a.txt with main's b.txt).
  assert.equal((await stage("sh gen.sh")).green, true);
  assert.equal(t.go("show", "HEAD:golden.json"), golden("a1", "b1"));
  // A command that writes outside the declared paths, or exits non-zero, is a red.
  const outside = await stage("sh gen.sh && echo stray > stray.txt");
  assert.ok(outside.green === false && outside.failed.output.includes("stray.txt"), outside.failed?.output);
  assert.equal((await stage("exit 3")).failed.code, 3);
  // The guard: a red from the check on the paths the pass met leaves the pass unresolved, and nothing is pushed.
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  assert.ok(await sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: ["golden.json"] }, defaultBranch: "main", judge, regenerate: { paths: [], check: async () => "red" } }));
  assert.equal(await t.box.push(), false);
});

test("#673: a branch-added file the conflict pass renumbers past main's is checked under its new name; dropped, it is named at its old one", async () => {
  const y = (n) => `create table y (id int);\n-- migration ${n}_y\ninsert into y values (1);\ninsert into y values (2);\n`;
  const pass = async (keep) => {
    const t = await sentBack({ base: { "m/index.csv": "0001_a\n" }, commits: [{ "m/0002_y.sql": y("0002"), "m/index.csv": "0001_a\n0002_y\n" }], main: { "m/0002_x.sql": "create table x (id int);\n", "m/index.csv": "0001_a\n0002_x\n" } });
    assert.throws(() => t.go("rebase", "-q", "origin/main"));
    t.go("rm", "-q", "-f", "m/0002_y.sql");
    if (keep) writeFileSync(join(t.r.work, "m/0003_y.sql"), y("0003"));
    writeFileSync(join(t.r.work, "m/index.csv"), `0001_a\n0002_x\n${keep ? "0003_y\n" : ""}`);
    t.go("add", "-A", "m");
    t.go("-c", "core.editor=true", "rebase", "--continue");
    const fake = fakeJudge({ "m/0002_y.sql": "lost" });
    const left = await t.box.rebaseLeft({ from: t.from, onto: t.onto, judge: fake.judge });
    return keep ? { left, asked: fake.asked } : left;
  };
  const kept = await pass(true);
  assert.equal(kept.left, "");
  // The index renumbered to match is judged knowing the rename.
  assert.match(kept.asked.find((a) => a.path === "m/index.csv").input, /m\/0002_y\.sql -> m\/0003_y\.sql/);
  assert.match(await pass(false), /: m\/0002_y\.sql \([0-9a-f]{7}\): the branch adds the file, and the head has no such file$/);
});

test("#740: an added file, a hunk too large to ask about and a hunk main made moot are kept without a Block; a line of the large hunk dropped still Blocks", async () => {
  // cedar.json is one line: the branch edits two assertions, main removes them and adds others. big.txt: the branch
  // inserts over 64 KiB of lines where main edits the lines around. review.md: a 400-line file the branch adds.
  const cedar = (as) => `${JSON.stringify({ assert: as.map(([k, v]) => ({ k, v })) })}\n`;
  const base = Array.from({ length: 100 }, (_, i) => `base line ${i + 1}`);
  const block = Array.from({ length: 1000 }, (_, i) => `inserted line ${i + 1}: ${"x".repeat(60)}`);
  const big = (lines) => `${lines.join("\n")}\n`;
  const withMain = (b) => [...base.slice(0, 49), "main line 50", ...b, "main line 51", ...base.slice(51)];
  const review = Array.from({ length: 400 }, (_, i) => `| rule ${i + 1} | ${"golden review note ".repeat(4)}|`);
  const pass = async (dropped) => {
    const t = await sentBack({
      base: { "worlds/cedar.json": cedar([["height", 1], ["girth", 2], ["age", 3]]), "data/big.txt": big(base) },
      commits: [{ "worlds/cedar.json": cedar([["height", 1.5], ["girth", 2.5], ["age", 3]]), "data/big.txt": big([...base.slice(0, 50), ...block, ...base.slice(50)]), "docs/review.md": big(review) }],
      main: { "worlds/cedar.json": cedar([["age", 3], ["leaf", 4], ["root", 5], ["bark", 6], ["ring", 7]]), "data/big.txt": big(withMain([])) },
    });
    assert.throws(() => t.go("rebase", "-q", "origin/main"));
    // The conflict pass takes main's cedar.json (--ours is main in a rebase) and joins big.txt; then lengthens review.md.
    t.go("checkout", "-q", "--ours", "worlds/cedar.json");
    writeFileSync(join(t.r.work, "data/big.txt"), big(withMain(block.filter((_, i) => i !== dropped))));
    t.go("add", "worlds/cedar.json", "data/big.txt");
    t.go("-c", "core.editor=true", "rebase", "--continue");
    writeFileSync(join(t.r.work, "docs/review.md"), big([...review.filter((_, i) => dropped < 0 || i !== 200), ...Array.from({ length: 24 }, (_, i) => `| added by the pass ${i + 1} |`)]));
    t.go("commit", "-q", "-am", "Lengthen the review");
    const asked = [];
    const decider = {
      name: "fake",
      model: "fake/model",
      async decide(input, question) {
        asked.push({ path: /^File:\n<<<BEGIN [0-9a-f]{16}>>>\n(.+)\n/.exec(input)[1], input, question: question.name });
        return { verdict: question.name === "hunk_moot" ? "moot" : "lost", confidence: 0.9 };
      },
    };
    const left = await t.box.rebaseLeft({ from: t.from, onto: t.onto, judge: openKeptCheck({ inputs: { triageModel: "fake/model" }, decider }).judge });
    return { left, asked, note: t.box.rebaseNote };
  };
  const kept = await pass(-1);
  assert.equal(kept.left, "");
  // review.md (added, 400 of its lines in the head) and big.txt (every inserted line in the head) are decided on their
  // lines; only cedar.json is asked: lost, then moot with main's change to its one line.
  assert.deepEqual(kept.asked.map((a) => [a.path, a.question]), [["worlds/cedar.json", "hunks_kept"], ["worlds/cedar.json", "hunk_moot"]]);
  assert.match(kept.asked[1].input, /The default branch's change to the same lines, from the same base:\n<<<BEGIN [0-9a-f]{16}>>>\n@@ -1 \+1 @@\n-\{"assert":\[\{"k":"height"[^\n]*\n\+\{"assert":\[\{"k":"age"/);
  assert.match(kept.note, /every line of the branch's hunk 1 of worlds\/cedar\.json \([0-9a-f]{7}\), which the decision model judged moot/);
  // One line of the large insertion, and one of the added file's 400, dropped: neither is kept on its lines any more,
  // and both are too large to ask about.
  const dropped = await pass(500);
  assert.match(dropped.left, /drops the Objective's change to 2 path\(s\): data\/big\.txt \([0-9a-f]{7}\): hunk 1 of 1 \(@@ [^)]*\): not judged: the hunk with the lines around it is over 64 KiB[\s\S]*; docs\/review\.md \([0-9a-f]{7}\): hunk 1 of 1 \(@@ -0,0 \+1,400 @@\): not judged: the hunk with the lines around it is over 64 KiB/);
});

test("#763: a conflict pass that keeps an entry the branch removed from a JSON array gets one corrective pass naming every hunk; restored it pushes, lost again it Blocks", async () => {
  // Sibling Objectives each remove their own entry from a shared exception list: the branch removes b, main removes a.
  // With `slow`, a second list far below: the branch removes y, main x, so the branch's change is two hunks.
  const list = (names, slow = null) => {
    const more = slow ? { notes: Array.from({ length: 8 }, (_, i) => `note ${i + 1}`), slow: slow.map((n) => `test/${n}.test.mjs`) } : {};
    return `${JSON.stringify({ exceptions: names.map((n) => `test/${n}.test.mjs`), ...more }, null, 2)}\n`;
  };
  const file = "scripts/test-file-limit.json";
  const worker = await import("../scripts/worker.mjs");
  const sendBack = async (restore, two = false) => {
    const [base, branch, main, fixed] = two ? [list(["a", "b", "c"], ["x", "y", "z"]), list(["a", "c"], ["x", "z"]), list(["b", "c"], ["y", "z"]), list(["c"], ["z"])] : [list(["a", "b", "c"]), list(["a", "c"]), list(["b", "c"]), list(["c"])];
    const t = await sentBack({ base: { [file]: base }, commits: [{ [file]: branch }], main: { [file]: main } });
    // The conflict pass takes main's list (--ours is main in a rebase), keeping the entry the branch removed.
    assert.throws(() => t.go("rebase", "-q", "origin/main"));
    t.go("checkout", "-q", "--ours", file);
    t.go("add", file);
    t.go("-c", "core.editor=true", "rebase", "--continue");
    const { asked, judge } = hunkReader();
    const briefs = [];
    const correct = async (lost) => {
      briefs.push(worker.correctivePassPrompt({ prompt: "TASK CARD", branch: "pendulum/1", defaultBranch: "main", from: t.from, lost }));
      if (restore) {
        writeFileSync(join(t.r.work, file), fixed);
        t.go("commit", "-q", "-am", "Restore the branch's removal");
      }
      return true;
    };
    const why = await worker.sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: [file] }, defaultBranch: "main", judge, correct });
    return { t, why, briefs, asked };
  };
  const fixed = await sendBack(true);
  assert.equal(fixed.why, "");
  // One corrective pass: told the file, the hunk (its removal of b) and the file's lines as main has them, as JSON data.
  assert.equal(fixed.briefs.length, 1);
  const [brief] = fixed.briefs;
  assert.match(brief, /^TASK CARD\n\n---\n\nYou rebased pendulum\/1 onto origin\/main, and Pendulum's rebase check found that the result drops, or may drop, part of this branch's change: the hunk below\. Restore each one's effect on top of the default branch's version/);
  assert.ok(brief.includes(`\`git diff origin/main...${fixed.t.from}\``), brief);
  const hunk = ["@@ -1,7 +1,6 @@", " {", '   "exceptions": [', '     "test/a.test.mjs",', '-    "test/b.test.mjs",', '     "test/c.test.mjs"', "   ]", " }"].join("\n");
  assert.ok(brief.endsWith(`\n\n- File "${file}", hunk 1 of 1 (@@ -1,7 +1,6 @@) of the branch's change: ${JSON.stringify(hunk)}\n  The file now, lines 1 to 6 of its 6: ${JSON.stringify(list(["b", "c"]).trimEnd())}`), brief);
  // Lost, then kept after the pass with no question (its removal gone from its place, #1197), and the restored list goes out.
  assert.equal(fixed.asked.length, 1);
  assert.equal(await fixed.t.box.push(), true, fixed.t.box.error);
  assert.equal(fixed.t.r.run(fixed.t.r.origin, "show", `pendulum/1:${file}`), list(["c"]).trimEnd());
  // Both lists' removals dropped: the path is named for its first hunk, and its second, asked alone, is lost too; the
  // corrective pass is told both, and restoring both pushes.
  const both = await sendBack(true, true);
  assert.equal(both.why, "");
  assert.equal(both.briefs.length, 1);
  assert.match(both.briefs[0], /the 2 hunks below\.[\s\S]*\n- File "scripts\/test-file-limit\.json", hunk 1 of 2 \(@@ [^)]*\) of the branch's change: "[^\n]*test\/b\.test\.mjs[^\n]*\n {2}The file now, [^\n]*\n- File "scripts\/test-file-limit\.json", hunk 2 of 2 \(@@ [^)]*\) of the branch's change: "[^\n]*test\/y\.test\.mjs[^\n]*\n {2}The file now, [^\n]*$/);
  assert.equal(both.asked.length, 3, "the file, then hunk 1 and hunk 2 alone");
  assert.equal(await both.t.box.push(), true, both.t.box.error);
  assert.equal(both.t.r.run(both.t.r.origin, "show", `pendulum/1:${file}`), list(["c"], ["z"]).trimEnd());
  // The corrective pass changes nothing: still lost, it Blocks naming that pass, and nothing goes out.
  const again = await sendBack(false);
  assert.equal(again.briefs.length, 1, "one corrective pass per send-back");
  assert.match(again.why, /: scripts\/test-file-limit\.json \([0-9a-f]{7}\): hunk 1 of 1 \(@@ [^)]*\): the decision model \(fake\/model\) judged it lost at 0\.95; the corrective pass Pendulum ran on hunk 1 of 1 of scripts\/test-file-limit\.json did not restore it; nothing of it was pushed$/);
  assert.equal(await again.t.box.push(), false);
  assert.equal(again.t.r.run(again.t.r.origin, "rev-parse", "pendulum/1"), again.t.from);
});

test("#830: prose both sides edited merges at sentence grain; a conflict pass's paragraph git finds kept is not asked, and an unsure verdict gets the corrective pass before any Block", async () => {
  // Pendulum's own rebase: the branch and main edit different sentences of one paragraph, one line to git.
  const own = await sentBack({ base: { "docs/a.md": "Alpha one. Beta two. Gamma three.\n" }, commits: [{ "docs/a.md": "Alpha one. Beta 2. Gamma three.\n" }], main: { "docs/a.md": "Alpha one. Beta two. Gamma 3.\n" }, clean: true });
  assert.ok(own.sha, "Pendulum's own rebase goes on");
  assert.equal(await own.box.push({ sha: own.sha }), true, own.box.error);
  assert.equal(own.r.run(own.r.origin, "show", "pendulum/1:docs/a.md"), "Alpha one. Beta 2. Gamma 3.");
  // A file with that paragraph and, far below it, one both sides edited in the same sentence: Pendulum's rebase
  // conflicts. The conflict pass joins the first at sentence grain and takes main's side of the second.
  const doc = (p1, p2) => [p1, ...Array.from({ length: 8 }, (_, i) => `Filler ${i + 1}.`), p2, ""].join("\n");
  const t = await sentBack({ base: { "docs/b.md": doc("Alpha one. Beta two. Gamma three.", "Delta four. Epsilon five.") }, commits: [{ "docs/b.md": doc("Alpha one. Beta 2. Gamma three.", "Delta 4. Epsilon five.") }], main: { "docs/b.md": doc("Alpha one. Beta two. Gamma 3.", "Delta IV. Epsilon five.") } });
  assert.throws(() => t.go("rebase", "-q", "origin/main"));
  writeFileSync(join(t.r.work, "docs/b.md"), doc("Alpha one. Beta 2. Gamma 3.", "Delta IV. Epsilon five."));
  t.go("add", "docs/b.md");
  t.go("-c", "core.editor=true", "rebase", "--continue");
  const { asked, judge } = fakeJudge({ "docs/b.md": 0.5 });
  const lost = [];
  const correct = async (hunks) => {
    lost.push(...hunks.map((h) => `${h.path} ${h.at}/${h.of}`));
    writeFileSync(join(t.r.work, "docs/b.md"), doc("Alpha one. Beta 2. Gamma 3.", "Delta 4. Epsilon five."));
    t.go("commit", "-q", "-am", "Restore Delta 4");
    return true;
  };
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  assert.equal(await sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: ["docs/b.md"] }, defaultBranch: "main", judge, correct }), "");
  // Only the second paragraph's hunk was asked, kept under the floor; it went back to the worker, whose restored
  // sentence git then finds as the branch left it, with no question.
  assert.deepEqual(asked.map((a) => [...a.input.matchAll(/\nHunk (\d+) of (\d+) /g)].map((m) => `${m[1]}/${m[2]}`)), [["2/2"]]);
  assert.deepEqual(lost, ["docs/b.md 2/2"]);
});

test("#1166: a rebase check question with no readable answer goes back to the worker, as an unsure verdict does, before any Block", async () => {
  // The branch removes b from a one-line list, main removes a; the conflict pass's ["c"] is right, and git's merge of the
  // hunk conflicts with it, so the model is asked. Its first answer and the one re-ask (decider.mjs askedAgain) are
  // unreadable; after the corrective pass it answers kept.
  const file = "data/pending.json";
  const t = await sentBack({ base: { [file]: '["a","b","c"]\n' }, commits: [{ [file]: '["a","c"]\n' }], main: { [file]: '["b","c"]\n' } });
  assert.throws(() => t.go("rebase", "-q", "origin/main"));
  writeFileSync(join(t.r.work, file), '["c"]\n');
  t.go("add", file);
  t.go("-c", "core.editor=true", "rebase", "--continue");
  const none = { verdict: null, confidence: null, error: "no_answer" };
  const answers = [none, none, { verdict: "kept", confidence: 0.9 }];
  const decider = { name: "fake", model: "fake/model", decide: async () => answers.shift() };
  const told = [];
  const correct = async (hunks) => {
    told.push(...hunks.map((h) => `${h.path} ${h.at}/${h.of}`));
    return true;
  };
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  assert.equal(await sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: [file] }, defaultBranch: "main", judge: openKeptCheck({ inputs: { triageModel: "fake/model" }, decider }).judge, correct }), "");
  assert.deepEqual(told, [`${file} 1/1`]);
  assert.equal(answers.length, 0);
});

test("#830 review: the sentence merge never merges edits on two adjacent lines, which git's line merge refuses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-"));
  assert.equal(await sentenceMerge({ ours: "Alpha one.\nBeta two. Gamma 3.\n", base: "Alpha one.\nBeta two. Gamma three.\n", theirs: "Alpha 1.\nBeta two. Gamma three.\n", dir }), null);
});

test("#830 review: a hunk removing a line main moved elsewhere is not kept without the model, though git's merge of it changes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-"));
  const [before, after, head] = ["X();\nA();\nB();\n", "A();\nB();\n", "A();\nX();\nB();\n"];
  const [hunk] = hunksOf("@@ -1,3 +1,2 @@\n-X();\n A();\n B();\n");
  assert.equal(await hunkHeld({ head, before, after, hunk, dir }), false);
});

test("#452: in local mode a conflict pass the check cannot pass is kept on a branch of the Objective's clone, and nothing of it is pushed", async () => {
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  const t = await staleConflict(staleFile(300, touch, markStale), { adapt: true, outbox: { local: true } });
  const head = t.r.run(t.r.work, "rev-parse", "HEAD");
  const why = await sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: ["src/stale.ts"] }, defaultBranch: "main", judge: fakeJudge({}, 0.23).judge, issue: 1 });
  assert.ok(why.includes("pendulum/1-conflict-pass"), why);
  // #740: delivered as a merge commit with the pass's tree on the PR's head and main: a fast-forward, no force.
  const deliver = `git fetch .pendulum/1/repo pendulum/1-conflict-pass && git fetch origin refs/heads/pendulum/1 && c=$(git commit-tree ${head}^{tree} -p ${t.from} -p ${t.onto} -m 'Merge the default branch: the conflict pass result') && git push origin "$c:refs/heads/pendulum/1"`;
  assert.ok(why.includes(deliver), why);
  assert.doesNotMatch(why, /--force/);
  assert.equal(await t.box.push(), false);
  assert.equal(t.r.run(t.r.origin, "rev-parse", "pendulum/1"), t.from, "the branch on GitHub is as it was");
  // The next stage puts the clone back on the branch as GitHub has it; the conflict pass's head stays on its branch.
  t.r.run(t.r.work, "fetch", "-q", "origin", "pendulum/1:refs/remotes/origin/pendulum/1");
  assert.equal((await t.box.putOn("refs/remotes/origin/pendulum/1")).code, 0);
  assert.equal(t.r.run(t.r.work, "rev-parse", "HEAD"), t.from);
  assert.equal(t.r.run(t.r.work, "rev-parse", "pendulum/1-conflict-pass"), head);
  // The command, run in the owner's own checkout, moves GitHub's branch forward to the pass's tree.
  const who = { GIT_AUTHOR_NAME: "o", GIT_AUTHOR_EMAIL: "o@o", GIT_COMMITTER_NAME: "o", GIT_COMMITTER_EMAIL: "o@o" };
  execFileSync("sh", ["-c", deliver.replace(".pendulum/1/repo", t.r.work)], { cwd: t.r.other, env: { ...process.env, ...quiet, ...who }, stdio: "pipe" });
  const pushed = t.r.run(t.r.origin, "rev-parse", "pendulum/1");
  assert.deepEqual(t.r.run(t.r.origin, "rev-list", "--parents", "-n", "1", pushed).split(" ").slice(1), [t.from, t.onto]);
  assert.equal(t.r.run(t.r.origin, "rev-parse", `${pushed}^{tree}`), t.r.run(t.r.work, "rev-parse", `${head}^{tree}`));
});


test("#1200: a conflict pass that commits plan work and never rebases gets the rebase started on what it left; resolved, its commit goes out on main; left again, it Blocks and its commit is kept", async () => {
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  const sendBack = async (resolve, capped = false) => {
    const t = await sentBack({ base: { "app.txt": "base\n" }, commits: [{ "app.txt": "branch\n" }], main: { "app.txt": "main\n" }, outbox: { local: true } });
    // The worker does a plan item instead of the rebase.
    t.r.put(t.r.work, "plan.txt", "plan item\n");
    t.go("commit", "-q", "-m", "plan item");
    const left = t.r.run(t.r.work, "rev-parse", "HEAD");
    const runs = [];
    const rejoin = async (how) => {
      runs.push(how);
      if (resolve) {
        writeFileSync(join(t.r.work, "app.txt"), "branch and main\n");
        t.go("add", "app.txt");
        t.go("-c", "core.editor=true", "rebase", "--continue");
      }
      return true;
    };
    const why = await sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: ["app.txt"] }, defaultBranch: "main", judge: fakeJudge().judge, issue: 1, rejoin: capped ? null : rejoin });
    return { t, why, runs, left };
  };
  // Resolved: Pendulum started the rebase in the checkout, one pass ran on it, and the branch goes out on main with both
  // the branch's commit and the plan work.
  const ok = await sendBack(true);
  assert.equal(ok.why, "");
  assert.deepEqual(ok.runs, [{ started: true, merge: false }]);
  assert.equal(await ok.t.box.push(), true, ok.t.box.error);
  const pushed = ok.t.r.run(ok.t.r.origin, "rev-parse", "pendulum/1");
  assert.equal(ok.t.r.run(ok.t.r.origin, "merge-base", "--is-ancestor", ok.t.onto, pushed), "");
  assert.equal(ok.t.r.run(ok.t.r.origin, "show", `${pushed}:plan.txt`), "plan item");
  assert.equal(ok.t.r.run(ok.t.r.origin, "show", `${pushed}:app.txt`), "branch and main");
  // Left mid-rebase again: Blocked, nothing pushed, and the plan work kept on the clone's conflict-pass branch.
  const stuck = await sendBack(false);
  assert.ok(stuck.why);
  assert.equal(stuck.runs.length, 1);
  assert.equal(await stuck.t.box.push(), false);
  assert.equal(stuck.t.r.run(stuck.t.r.origin, "rev-parse", "pendulum/1"), stuck.t.from);
  assert.equal(stuck.t.r.run(stuck.t.r.work, "rev-parse", "pendulum/1-conflict-pass"), stuck.left);
  // Past a cap (no pass left to run): Blocked, and the plan work still kept.
  const capped = await sendBack(false, true);
  assert.ok(capped.why);
  assert.equal(capped.runs.length, 0);
  assert.equal(capped.t.r.run(capped.t.r.work, "rev-parse", "pendulum/1-conflict-pass"), capped.left);
});

test("outbox: a binary file the conflict left is decided exactly, never by the decision model (#362)", async () => {
  const bin = (t) => Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(t)]);
  const run = async (side) => {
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
    const from = box.expected();
    assert.equal(await box.rebase({ name: "pendulum", email: "f@f" }), null);
    const onto = box.base;
    const go = (...a) => execFileSync("git", ["-C", r.work, "-c", "user.email=w@w", "-c", "user.name=w", ...a], { encoding: "utf8", env: { ...process.env, ...quiet, GIT_EDITOR: "true" }, stdio: "pipe" });
    go("fetch", "-q", "origin", "main");
    assert.throws(() => go("rebase", "-q", "origin/main"));
    go("checkout", "-q", side, "img.bin");
    go("add", "img.bin");
    go("-c", "core.editor=true", "rebase", "--continue");
    const j = fakeJudge();
    return { left: await box.rebaseLeft({ from, onto, judge: j.judge }), asked: j.asked };
  };
  // In a rebase, --theirs is the commit being replayed: the branch's version.
  const branch = await run("--theirs");
  assert.equal(branch.left, "");
  const main = await run("--ours");
  assert.match(main.left, /: img\.bin \([0-9a-f]{7}\): a binary or Git LFS file that is not the branch's version$/);
  assert.deepEqual([...branch.asked, ...main.asked], [], "never asked");
});

/** #1182: a JSON map of test files, each an entry of its own, written as the repository writes it. */
const tiers = (...names) => `${JSON.stringify(Object.fromEntries(names.map((n, i) => [`test/${n}.test.mjs`, { tier: 0, seconds: i + 1, claim: `${n} works` }])), null, 2)}\n`;
const sections = (...names) => ["# Functions", "", "What each one does.", ...names.flatMap((n) => ["", `## ${n}`, "", `${n} works.`]), ""].join("\n");

test("#1182: two appends at one place, a key of one JSON map and a section after one paragraph, keep both sides in Pendulum's own rebase, with the file the branch adds", async () => {
  const t = await sentBack({
    base: { "data/tiers.json": tiers("x"), "docs/x.md": sections() },
    commits: [{ "test/a.test.mjs": "test('a');\n", "data/tiers.json": tiers("x", "a"), "docs/x.md": sections("a") }],
    main: { "data/tiers.json": tiers("x", "b"), "docs/x.md": sections("b") },
    clean: true,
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
  const { jsonMerge } = await import("../scripts/lib/json-merge.mjs");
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
  const sha = await box.rebase({ name: "pendulum", email: "f@f" });
  assert.ok(sha, "no conflict");
  assert.equal(await box.push({ sha }), true, box.error);
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1), [from, box.base]);
});

test("#1182: a file the branch adds that main does not have goes out as the branch has it, whatever the conflict pass left, and is never judged", async () => {
  const added = Array.from({ length: 40 }, (_, i) => `test('case ${i + 1}');`).join("\n");
  const t = await sentBack({ base: { "keep.txt": "k\n" }, commits: [{ "app.txt": "branch\n", "test/a.test.mjs": `${added}\n` }], main: { "app.txt": "main\n" } });
  assert.throws(() => t.go("rebase", "-q", "origin/main"));
  writeFileSync(join(t.r.work, "app.txt"), "branch and main\n");
  // The pass also cuts the added file down.
  writeFileSync(join(t.r.work, "test/a.test.mjs"), "test('case 1');\n");
  t.go("add", "app.txt", "test/a.test.mjs");
  t.go("-c", "core.editor=true", "rebase", "--continue");
  t.box.author = { name: "pendulum", email: "f@f" };
  const { asked, judge } = fakeJudge();
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  assert.equal(await sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: ["app.txt"] }, defaultBranch: "main", judge }), "");
  assert.deepEqual(asked.map((a) => a.path), ["app.txt"]);
  assert.equal(readFileSync(join(t.r.work, "test/a.test.mjs"), "utf8"), `${added}\n`);
  assert.equal(await t.box.push(), true, t.box.error);
  assert.equal(execFileSync("git", ["-C", t.r.origin, "show", "pendulum/1:test/a.test.mjs"], { encoding: "utf8" }), `${added}\n`);
});

test("#1182 review: main's edit to a file the branch moved survives the send-back, never put back as the branch had it", async () => {
  const lines = (edit) => `${Array.from({ length: 10 }, (_, i) => (i === 4 && edit ? edit : `line ${i + 1}`)).join("\n")}\n`;
  const t = await sentBack({
    base: { "old/lib.txt": lines(), "app.txt": "a\n" },
    commits: [(cwd, r) => r.run(cwd, "mv", "old/lib.txt", "lib.txt"), { "app.txt": "branch\n" }],
    main: { "old/lib.txt": lines("main's line 5"), "app.txt": "main\n" },
  });
  assert.throws(() => t.go("rebase", "-q", "origin/main"));
  writeFileSync(join(t.r.work, "app.txt"), "branch and main\n");
  t.go("add", "app.txt");
  t.go("-c", "core.editor=true", "rebase", "--continue");
  assert.equal(readFileSync(join(t.r.work, "lib.txt"), "utf8"), lines("main's line 5"), "the rebase carries main's edit to the new name");
  t.box.author = { name: "pendulum", email: "f@f" };
  const { sendBackGuard } = await import("../scripts/worker.mjs");
  assert.equal(await sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: ["app.txt"] }, defaultBranch: "main", judge: fakeJudge().judge }), "");
  assert.equal(readFileSync(join(t.r.work, "lib.txt"), "utf8"), lines("main's line 5"));
});

test("#1197: a block the branch moves up, its later copy deleted, is kept with no question beside main's edits; a result with both copies or an edited copy is not", async () => {
  // The branch drops `helper`, adds `later` and a new `helper` higher up, and deletes `later` below: two removals and one
  // addition. Main inserts a call just above `helper` (Pendulum's own rebase conflicts) and another `);` elsewhere.
  const filler = (k) => Array.from({ length: 8 }, (_, i) => `use(${k + i});`);
  const helper = ["const helper = make([", '  "a",', '  "b",', "]);"];
  const later = ["const later = build(", '  "c",', ");"];
  const file = (lines) => `${lines.join("\n")}\n`;
  const [first, mid, last] = [filler(1), filler(10), filler(20)];
  const mainCall = ["main(", "  1,", ");"];
  const base = ["open();", ...helper, ...first, ...mid, ...later, ...last, "close();"];
  const branch = ["open();", ...first, ...later, "const helper = make(later);", ...mid, ...last, "close();"];
  const main = ["open();", "prepare();", ...helper, ...first, ...mid, ...later, ...last, ...mainCall, "close();"];
  const left = async (resolved) => {
    const t = await sentBack({ base: { "src/run.js": file(base) }, commits: [{ "src/run.js": file(branch) }], main: { "src/run.js": file(main) } });
    assert.throws(() => t.go("rebase", "-q", "origin/main"));
    writeFileSync(join(t.r.work, "src/run.js"), file(resolved));
    t.go("add", "src/run.js");
    t.go("-c", "core.editor=true", "rebase", "--continue");
    const { asked, judge } = fakeJudge({}, "lost");
    return { why: await t.box.rebaseLeft({ from: t.from, onto: t.onto, judge }), asked, lost: t.box.rebaseLost };
  };
  const right = ["open();", "prepare();", ...first, ...later, "const helper = make(later);", ...mid, ...last, ...mainCall, "close();"];
  const kept = await left(right);
  assert.deepEqual([kept.why, kept.asked.length], ["", 0]);
  const both = await left([...right.slice(0, -(last.length + mainCall.length + 1)), ...later, ...last, ...mainCall, "close();"]);
  assert.notEqual(both.why, "");
  assert.deepEqual(both.lost.map((h) => [h.path, h.at, h.of]), [["src/run.js", 3, 3]]);
  // An edited copy of the later block left at its place is not its removal.
  const edited = await left([...right.slice(0, -(last.length + mainCall.length + 1)), 'const later = build("c", "d");', ...last, ...mainCall, "close();"]);
  assert.deepEqual(edited.lost.map((h) => [h.path, h.at, h.of]), [["src/run.js", 3, 3]]);
});

/** #1204: a send-back where main and the branch's c1 change app.txt and b.txt, Pendulum's merge or rebase started in the checkout. */
async function startedConflict({ merge }) {
  const t = await sentBack({ base: { "app.txt": "base\n", "b.txt": "base\n" }, commits: [{ "app.txt": "branch\n", "b.txt": "branch\n" }, { "c.txt": "c2\n" }], main: { "app.txt": "main\n", "b.txt": "main\n" } });
  // The worker's identity, as the stage configures it in the checkout (session.mjs).
  t.r.run(t.r.work, "config", "user.name", "w");
  t.r.run(t.r.work, "config", "user.email", "w@w");
  assert.equal((await t.box.startRebase({ merge })).started, true);
  const stage = (file, text) => {
    writeFileSync(join(t.r.work, file), text);
    t.go("add", file);
  };
  // The conflict's files as named for the Block: app.txt only, so b.txt in a Block is the check naming it.
  const guard = async () => (await import("../scripts/worker.mjs")).sendBackGuard({ outbox: t.box, onto: { from: t.from, base: t.onto, files: ["app.txt"] }, defaultBranch: "main", judge: fakeJudge().judge });
  return { ...t, stage, guard };
}

test("#1204: a merge Pendulum started that the pass resolved and staged but never committed is committed and pushed", async () => {
  const t = await startedConflict({ merge: true });
  t.stage("app.txt", "branch and main\n");
  t.stage("b.txt", "branch and main\n");
  assert.equal(await t.guard(), "");
  assert.deepEqual((await t.box.inProgress()).ops, []);
  assert.equal(await t.box.push(), true, t.box.error);
  const pushed = t.r.run(t.r.origin, "rev-parse", "pendulum/1");
  assert.deepEqual(t.r.run(t.r.origin, "rev-list", "--parents", "-n", "1", pushed).split(" ").slice(1), [t.from, t.onto]);
  assert.equal(t.r.run(t.r.origin, "show", `${pushed}:app.txt`), "branch and main");
});

test("#1204: a rebase Pendulum started that the pass resolved and staged but never continued is continued to its end and pushed", async () => {
  const t = await startedConflict({ merge: false });
  t.stage("app.txt", "branch and main\n");
  t.stage("b.txt", "branch and main\n");
  assert.equal(await t.guard(), "");
  assert.equal(await t.box.push(), true, t.box.error);
  const pushed = t.r.run(t.r.origin, "rev-parse", "pendulum/1");
  assert.equal(t.r.run(t.r.origin, "rev-parse", `${pushed}~2`), t.onto, "c1 and c2 replayed onto main");
  assert.equal(t.r.run(t.r.origin, "show", `${pushed}:c.txt`), "c2");
});

test("#1204: a merge left with a path unmerged, or with conflict markers staged, Blocks naming the path and pushes nothing", async () => {
  const unmerged = await startedConflict({ merge: true });
  unmerged.stage("app.txt", "branch and main\n");
  assert.ok(await unmerged.guard(), "Blocked");
  assert.deepEqual((await unmerged.box.leftOpen()).unmerged, ["b.txt"], "the path the Block names");
  assert.deepEqual((await unmerged.box.inProgress()).ops, ["merge"]);
  assert.equal(await unmerged.box.push(), false);
  assert.equal(unmerged.r.run(unmerged.r.origin, "rev-parse", "pendulum/1"), unmerged.from);

  const markers = await startedConflict({ merge: true });
  markers.stage("app.txt", "branch and main\n");
  markers.go("add", "b.txt");
  assert.ok(await markers.guard(), "Blocked");
  const held = await markers.box.leftOpen();
  assert.deepEqual(held.unmerged, []);
  assert.ok(held.markers, "git diff --cached --check finds the markers the Block names");
  assert.deepEqual((await markers.box.inProgress()).ops, ["merge"]);
  assert.equal(await markers.box.push(), false);
});
