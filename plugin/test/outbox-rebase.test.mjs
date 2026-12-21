// The outbox's update of a branch with the default branch (outbox.mjs update, draft) and the conflict check after a
// conflict pass (outbox.mjs kept, update.mjs updateGuard): whether both sides' change to each conflicted file survived it
// (#362, #452, #515, #740, #763, #830, #1166, #1182, #1197, #1206). Real git repositories throughout (fixtures/outbox.mjs).
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JUDGE_PATH_MAX_BYTES } from "../scripts/lib/outbox.mjs";
import { EDIT_WORDS, KEPT_QUESTION, WORD_DIFF, editsOf, hunkHeld, hunksOf, keptInput, mootQuestion, nearOf, openKeptCheck, restorable, restoreText, withNear } from "../scripts/lib/kept.mjs";
import { sentenceMerge } from "../scripts/lib/sentences.mjs";
import { ranNoTurn } from "../scripts/lib/harness.mjs";
import { OUTAGE, resetNetwork, unreachable, waitOutages } from "../scripts/lib/network.mjs";
import { parseUsage } from "../scripts/lib/usage.mjs";
import { correctiveSaid, updateGuard } from "../scripts/lib/update.mjs";
import { open, repos } from "./fixtures/outbox.mjs";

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
      asked.push({ input, question, side: /of the default branch's change/.test(hunks[0]?.title) ? "main" : "branch", hunks: hunks.map((h) => Number(/^Hunk (\d+)/.exec(h.title)[1])) });
      if (question.name !== "hunks_kept" || !hunks.length) return { verdict: "kept", confidence: 0.23 };
      const whole = blocks.find((b) => b.title === "The whole file as the merge has it");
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
 * #452: the branch changes TTL and adds markStale after isStale; main adds touch() at the same place, so the rebase
 * conflicts on stale.ts. `resolve` writes the worker's resolution; with `adapt`, a second commit adapts
 * markStale to main's code: one of its lines gets another argument, and a new line calls main's touch().
 */
const staleBase = ["const TTL = 60;", "const LIMIT = 10;", "const UNIT = 1000;", "const NAME = \"stale\";", "const KIND = \"item\";", "", "export function isStale(item, now) {", "  return now - item.at > TTL;", "}", "", "// helpers", "// more helpers", "// end", ""];
const markStale = ["export function markStale(items, now) {", "  return items.filter((i) => isStale(i, now)).map((i) => ({ ...i, stale: true }));", "}"];
const touch = ["export function touch(item, now) {", "  return { ...item, at: now };", "}"];
const staleFile = (ttl, ...adds) => [`const TTL = ${ttl};`, ...staleBase.slice(1, 10), ...adds.flatMap((a) => [...a, ""]), ...staleBase.slice(10)].join("\n");

/**
 * #515: a long doc table (1,200 rows) the branch edits every tenth row of, while main adds an introduction above it and
 * edits row 600 too, so the rebase conflicts there. `resolve` gets the rows and returns the worker's resolved file.
 */
const tableRow = (i, note = `notes for row ${i} of the table`) => `| model-${i} | provider-${i % 7} | ${i * 3} tokens | ${note} |`;
const table = (edit = () => null, intro = []) => [...intro, "| model | provider | context | notes |", "| --- | --- | --- | --- |", ...Array.from({ length: 1200 }, (_, k) => tableRow(k + 1, edit(k + 1) ?? undefined))].join("\n") + "\n";
const branchNote = (i) => (i % 10 === 0 ? `branch note ${i}, checked against the vendor page` : null);
const intro = Array.from({ length: 20 }, (_, i) => `Main's introduction, line ${i + 1}.`);

const bothNotes = (i) => (i === 600 ? "branch note 600, checked against the vendor page; main note 600" : branchNote(i));
// The worker's join rewords each other row of the branch's too, so git finds none of its rows as the branch left them and
// every hunk goes to the decision model (#830).
const joined = (i) => (i % 10 === 0 && i !== 600 ? `${branchNote(i)}, joined` : bothNotes(i));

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
  const { sha, how } = await box.update({ name: "pendulum", email: "f@f" });
  assert.equal(how, "merge", "no conflict, and no rebase");
  assert.equal(await box.push({ sha }), true, box.error);
  assert.deepEqual(r.run(r.origin, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1), [from, box.base]);
});

/**
 * #1206: a send-back whose merge with main conflicts, the checkout on Pendulum's draft (outbox.mjs draft): `base`, the
 * branch's `commits` and `main` as sentBack takes them. `write(files)` is the conflict pass (each path's text in the
 * checkout); `kept(judge)` builds the merge from the conflicted files (outbox.mjs result) and runs the check of both
 * sides' change on it (outbox.mjs kept); `guard(judge, again)` the whole send-back guard (update.mjs updateGuard).
 */
async function drafted({ base, commits, main, outbox = {} }) {
  const { r, box, up } = await sentBack({ base, commits, main, outbox });
  assert.equal(up.sha, null, "the merge conflicts");
  const draft = up.draft;
  assert.equal((await box.putOnFromMirror("draft", draft.sha)).code, 0);
  const write = (files) => Object.entries(files).forEach(([f, text]) => writeFileSync(join(r.work, f), text));
  const kept = async (judge) => {
    const built = await box.result(draft);
    assert.deepEqual([built.problem, built.open], [undefined, []]);
    return { why: await box.kept({ draft, head: built.sha, judge }), lost: box.rebaseLost, note: box.rebaseNote, restore: box.rebaseRestore };
  };
  const guard = (judge, again = null) => updateGuard({ outbox: box, draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, judge, again });
  return { r, box, draft, write, kept, guard, from: draft.from, onto: draft.onto };
}

/** A judge whose every answer is `verdict` at 0.9 (`moot` for the moot question), recording each question's path and kind. */
function always(verdict, moot = "conflict") {
  const asked = [];
  const decider = {
    name: "fake",
    model: "fake/model",
    async decide(input, question) {
      asked.push({ path: /^File:\n<<<BEGIN [0-9a-f]{16}>>>\n(.+)\n/.exec(input)[1], question: question.name, input });
      return { verdict: question.name === "hunk_moot" ? moot : verdict, confidence: 0.9 };
    },
  };
  return { asked, judge: openKeptCheck({ inputs: { triageModel: "fake/model" }, decider }).judge };
}

test("#452: a conflict pass that keeps the branch's change and adapts it to main's new code is judged kept, in one question for the path, and pushed", async () => {
  const t = await drafted({ base: { "src/stale.ts": staleBase.join("\n") }, commits: [{ "src/stale.ts": staleFile(300, markStale) }], main: { "src/stale.ts": staleFile(60, touch) } });
  const adapted = staleFile(300, touch, markStale).replace("  return items.filter((i) => isStale(i, now))", "  items = items.map((i) => touch(i, now));\n  return items.filter((i) => isStale(i, now, TTL))");
  t.write({ "src/stale.ts": adapted });
  const { asked, judge } = hunkReader();
  assert.equal(await t.guard(judge), "");
  // One question, for the branch's markStale hunk git cannot find as the branch left it (its TTL line the worker kept as
  // the branch left it, #830, and main's whole change, are held), against the whole resolved file.
  assert.deepEqual(asked.map((a) => [a.question, a.hunks]), [[KEPT_QUESTION, [2]]]);
  assert.equal(await t.box.push(), true, t.box.error);
  assert.equal(t.r.run(t.r.origin, "show", "pendulum/1:src/stale.ts"), adapted.trimEnd());
});

test("#515: a long doc table both sides edited, over 32 KiB of the branch's diff, is judged in groups of hunks and kept when every added line survives", async () => {
  const resolvedAs = async (resolved) => {
    const t = await drafted({ base: { "docs/models.md": table() }, commits: [{ "docs/models.md": table(branchNote) }], main: { "docs/models.md": table((i) => (i === 600 ? "main note 600" : null), intro) } });
    t.write({ "docs/models.md": resolved });
    return t;
  };
  const t = await resolvedAs(table(joined, intro));
  const branchDiff = t.r.run(t.r.work, "diff", `${t.onto}~1`, t.from, "--", "docs/models.md");
  assert.ok(Buffer.byteLength(branchDiff) > JUDGE_PATH_MAX_BYTES, `the branch's diff is ${Buffer.byteLength(branchDiff)} bytes`);
  const { asked, judge } = hunkReader();
  assert.equal((await t.kept(judge)).why, "");
  // Too large for one question: groups of hunks in order, each under the bound, every one of the branch's 120 hunks asked
  // once; kept, so no hunk is asked alone.
  const branchAsked = asked.filter((a) => a.side === "branch");
  assert.ok(branchAsked.length > 1 && branchAsked.length < 120, `${branchAsked.length} question(s)`);
  assert.deepEqual(branchAsked.flatMap((a) => a.hunks).sort((x, y) => x - y), Array.from({ length: 120 }, (_, i) => i + 1));
  for (const a of asked) {
    assert.ok(Buffer.byteLength(a.input) <= JUDGE_PATH_MAX_BYTES, `a question of ${Buffer.byteLength(a.input)} bytes`);
    assert.deepEqual(a.hunks, Array.from({ length: a.hunks.length }, (_, i) => a.hunks[0] + i), "a group is a run of hunks");
  }
  // The worker's join writes its own note over one of the branch's rows: named for that hunk; only the group holding it
  // is asked hunk by hunk, up to that hunk, then its other hunks alone for the corrective pass (#763).
  const dropped = await resolvedAs(table((i) => (i === 900 ? "the worker's own words" : joined(i)), intro));
  const d = hunkReader();
  const left = await dropped.kept(d.judge);
  assert.deepEqual(left.lost.map((h) => [h.path, h.side, h.at, h.of]), [["docs/models.md", "branch", 90, 120]]);
  const branchD = d.asked.filter((a) => a.side === "branch");
  const group = branchD.find((a) => a.hunks.length > 1 && a.hunks.includes(90)).hunks;
  const asks = (n) => branchD.filter((a) => a.hunks.includes(n)).length;
  assert.deepEqual(Array.from({ length: 120 }, (_, i) => i + 1).filter((n) => asks(n) > 1), group);
});

test("#740: a hunk too large to ask about and a hunk main made moot are kept without a Block; a line of the large hunk dropped still Blocks", async () => {
  // cedar.json is one line: the branch edits two assertions, main removes them and adds others. big.txt: the branch
  // inserts over 64 KiB of lines where main edits the lines around.
  const cedar = (as) => `${JSON.stringify({ assert: as.map(([k, v]) => ({ k, v })) })}\n`;
  const base = Array.from({ length: 100 }, (_, i) => `base line ${i + 1}`);
  const block = Array.from({ length: 1000 }, (_, i) => `inserted line ${i + 1}: ${"x".repeat(60)}`);
  const big = (lines) => `${lines.join("\n")}\n`;
  const withMain = (b) => [...base.slice(0, 49), "main line 50", ...b, "main line 51", ...base.slice(51)];
  const mainCedar = cedar([["age", 3], ["leaf", 4], ["root", 5], ["bark", 6], ["ring", 7]]);
  const pass = async (dropped) => {
    const t = await drafted({
      base: { "worlds/cedar.json": cedar([["height", 1], ["girth", 2], ["age", 3]]), "data/big.txt": big(base) },
      commits: [{ "worlds/cedar.json": cedar([["height", 1.5], ["girth", 2.5], ["age", 3]]), "data/big.txt": big([...base.slice(0, 50), ...block, ...base.slice(50)]) }],
      main: { "worlds/cedar.json": mainCedar, "data/big.txt": big(withMain([])) },
    });
    assert.deepEqual(t.draft.conflicts, ["data/big.txt", "worlds/cedar.json"]);
    // The conflict pass takes main's cedar.json and joins big.txt.
    t.write({ "worlds/cedar.json": mainCedar, "data/big.txt": big(withMain(block.filter((_, i) => i !== dropped))) });
    const j = always("lost", "moot");
    return { ...(await t.kept(j.judge)), asked: j.asked };
  };
  const kept = await pass(-1);
  assert.equal(kept.why, "");
  // big.txt is decided on its lines (every inserted line in the result); only the branch's cedar.json hunk is asked: lost,
  // then moot with main's change to its one line (no second opinion to ask here, so the one sure answer stands). Main's
  // side is the result's exactly or held: never asked.
  assert.deepEqual(kept.asked.map((a) => [a.path, a.question]), [["worlds/cedar.json", "hunks_kept"], ["worlds/cedar.json", "hunk_moot"]]);
  assert.notEqual(kept.note, "");
  // One line of the large insertion dropped: no longer kept on its lines, and too large to ask about.
  const dropped = await pass(500);
  assert.notEqual(dropped.why, "");
  assert.deepEqual(dropped.lost, [], "not a hunk the model judged: no corrective pass");
});

/**
 * #1327: a decider that records each question and answers a kept question by its count of hunks asked about (`group`
 * for two or more, `alone(n)` for hunk n alone) and a moot question `conflict`, all at 0.9.
 */
function byCount({ group = "lost", alone = () => "kept" } = {}) {
  const asked = [];
  const decider = {
    name: "fake",
    model: "fake/model",
    async decide(input, question) {
      const at = [...input.matchAll(/^Hunk (\d+) of \d+ /gm)].map((m) => Number(m[1]));
      asked.push({ input, question: question.name, instructions: question.instructions, at });
      if (question.name === "hunk_moot") return { verdict: "conflict", confidence: 0.9 };
      return { verdict: at.length > 1 ? group : alone(at[0]), confidence: 0.9 };
    },
  };
  return { asked, judge: openKeptCheck({ inputs: { triageModel: "fake/model" }, decider }).judge };
}

test("#1327: a group judged lost is kept when each hunk, asked alone beside the rest of its group and the other side's change near it, is kept; one hunk alone lost still Blocks", async () => {
  // Main renames both functions; the branch changes both bodies; the conflict pass carries the branch's bodies into
  // main's names, so each of the branch's two hunks is the model's to judge.
  const fn = (a, ra, b, rb) => [`function ${a}() {`, `  return ${ra};`, "}", ...Array.from({ length: 12 }, (_, i) => `// filler ${i}`), `function ${b}() {`, `  return ${rb};`, "}", ""].join("\n");
  const pass = async (alone) => {
    const t = await drafted({ base: { "src/f.js": fn("a", 1, "b", 2) }, commits: [{ "src/f.js": fn("a", 10, "b", 20) }], main: { "src/f.js": fn("alpha", 1, "beta", 2) } });
    t.write({ "src/f.js": fn("alpha", 10, "beta", 20) });
    const j = byCount({ alone });
    return { ...(await t.kept(j.judge)), asked: j.asked };
  };
  const kept = await pass(() => "kept");
  assert.equal(kept.why, "");
  assert.deepEqual(kept.asked.map((a) => a.at), [[1, 2], [1], [2]]);
  // The group's question and each hunk's alone carry main's change near them; each hunk alone, the other hunk.
  const near = /For context: the default branch's change near these hunks, from the same base:\n<<<BEGIN [0-9a-f]+>>>\n[^]*\+function alpha\(\) \{[^]*\+function beta\(\) \{/;
  for (const { input } of kept.asked) assert.match(input, near);
  assert.match(kept.asked[1].input, /For context, not asked about: hunk 2 of 2 of the branch's change/);
  assert.match(kept.asked[2].input, /For context, not asked about: hunk 1 of 2 of the branch's change/);
  // Hunk 2 alone, with hunk 1 beside it, read lost: named, for the corrective pass.
  const lost = await pass((n) => (n === 2 ? "lost" : "kept"));
  assert.match(lost.why, /src\/f\.js .*hunk 2 of 2/);
  assert.deepEqual(lost.lost.map((h) => [h.side, h.at]), [["branch", 2]]);
});

test("#1327: in a file over 32 KiB, a hunk asked alone has each other hunk of its group with its view of the file and its missing lines", async () => {
  const fill = Array.from({ length: 900 }, (_, i) => `// filler line ${i + 1} ${"x".repeat(30)}`);
  const file = (a, b) => [`export const a = ${a};`, ...fill.slice(0, 450), `export const b = ${b};`, ...fill.slice(450), ""].join("\n");
  const t = await drafted({ base: { "src/big.js": file(1, 2) }, commits: [{ "src/big.js": file("load(1)", "load(2)") }], main: { "src/big.js": file("1n", "2n") } });
  t.write({ "src/big.js": file("load(1n)", "load(2n)") });
  assert.ok(Buffer.byteLength(file(1, 2)) > 32 * 1024);
  const j = byCount();
  assert.equal((await t.kept(j.judge)).why, "");
  const one = j.asked.find((a) => a.question === "hunks_kept" && a.at.join() === "1").input;
  assert.match(one, /For context, not asked about: hunk 2 of 2 of the branch's change to the file:/);
  assert.match(one, /Lines hunk 2 adds that the file does not hold as often as both sides' changes need:\n<<<BEGIN [0-9a-f]+>>>\nexport const b = load\(2\);/);
  assert.match(one, /Lines \d+ to \d+ of the \d+ the file has in the merge, around where hunk 2 applies:\n<<<BEGIN [0-9a-f]+>>>\n[^]*export const b = load\(2n\);/);
});

test("#1327: the other side's hunks nearest the hunks asked about are the last a question drops for size", () => {
  const h = (from, count = 1) => ({ from, count, text: `@@ -${from},${count} +${from},${count} @@\n-old ${from}\n+new ${from}` });
  const theirs = [h(200), h(105), h(20), h(12), h(400)];
  // Within 60 lines of the hunk asked about (at 10) first, nearest first; then of the hunk beside it (at 150).
  assert.deepEqual(nearOf([h(10)], theirs, 60, [h(150)]).map((x) => x.from), [12, 20, 105, 200]);
  const q = { path: "f.js", hunks: [{ at: 1, text: h(10).text }], of: 2, file: "x\n" };
  const near = nearOf([h(10)], theirs, 60, [h(150)]);
  const full = Buffer.byteLength(keptInput({ ...q, near: near.map((x) => x.text) }));
  // Room for all but one: the farthest from the hunk asked about goes, the rest shown in the file's order.
  assert.deepEqual(withNear(q, near, full - 1).near, [h(12).text, h(20).text, h(105).text]);
  assert.deepEqual(withNear(q, near, full).near, [h(12).text, h(20).text, h(105).text, h(200).text]);
});

test("#1327: the word edits two hunks can share are a value or name within one line: a word at one line's end and the next line's start pair with nothing, a long run is dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "edits-"));
  writeFileSync(join(dir, "a"), "port 8080 end\nstart here\nx = compute(a, b);\nlisten 8080;\n");
  writeFileSync(join(dir, "b"), "port 9090\nmore here\nx = 42 + y * z - w;\nlisten 9090;\n");
  // git diff --no-index exits 1 on a difference.
  let out = "";
  try {
    execFileSync("git", ["diff", "--no-index", ...WORD_DIFF, "a", "b"], { cwd: dir, encoding: "utf8" });
  } catch (e) {
    out = e.stdout;
  }
  const words = hunksOf(out);
  // The value with its anchor: the word before it on its line and the one after.
  assert.deepEqual([...editsOf({ from: 1, count: 4 }, words)], [["8080\u00009090", [{ before: ["listen"], after: [";"] }]]]);
  assert.equal(EDIT_WORDS, 4);
});

test("#1327: a moot question about a hunk of main's is shown main's other hunks that make the same word edit where the old words still stand here and the new words there: a port moved in two places and kept in one, as written or adapted, a rename kept at the definition only; none where the branch replaced what the edit applied to, or where only a bare value is shared", async () => {
  const fill = (n) => Array.from({ length: n }, (_, i) => `// filler ${i + 1} ${"x".repeat(30)}`).join("\n");
  // Every moot question the check asks about a hunk of main's, by its input.
  const moot = async (path, { base, branch, main, merge }) => {
    const t = await drafted({ base: { [path]: base }, commits: [{ [path]: branch }], main: { [path]: main } });
    t.write({ [path]: merge });
    const j = byCount({ group: "lost", alone: () => "lost" });
    const { why } = await t.kept(j.judge);
    assert.notEqual(why, "");
    return j.asked.filter((a) => a.question === "hunk_moot");
  };
  const shares = (n, of, edit, line) => new RegExp(`For context, not asked about: hunk ${n} of ${of} of the default branch's change to the file, which makes one of the hunk's own edits, and whose new words the merged file has where it applies:\\n<<<BEGIN [0-9a-f]+>>>\\n[^]*\\+${line}[^]*The edits hunk ${n} shares with the hunk asked about, one a line, old words then new words, each quoted:\\n<<<BEGIN [0-9a-f]+>>>\\n${edit}\\n<<<END`);
  const port = (url, listen, filler = 12) => `export const API_URL = ${url};\n${fill(filler)}\napp.listen(${listen});\n`;
  // The branch moves the API on; main moves the port in both places; the merge keeps the branch's URL with 8080 in it.
  const [small] = await moot("src/config.js", { base: port('"http://localhost:8080/api"', "8080"), branch: port('"http://localhost:8080/api/v2"', "8080"), main: port('"http://localhost:9090/api"', "9090"), merge: port('"http://localhost:8080/api/v2"', "9090") });
  assert.match(small.input, shares(2, 2, '"8080" "9090"', "app\\.listen\\(9090\\);"));
  // In a file given in views, the merge has the port at the listen call adapted to the branch's new argument.
  const asked = await moot("src/config.js", { base: port('"http://localhost:8080/api"', "8080", 1000), branch: port('"http://localhost:8080/api/v2"', "8080, host", 1000), main: port('"http://localhost:9090/api"', "9090", 1000), merge: port('"http://localhost:8080/api/v2"', "9090, host", 1000) });
  const large = asked.find((a) => /^-export const API_URL/m.test(a.input));
  assert.match(large.input, shares(2, 2, '"8080" "9090"', "app\\.listen\\(9090\\);"));
  // The listen call's own moot question: no 8080 stands there, so nothing is shared.
  assert.doesNotMatch(asked.find((a) => a !== large).input, /For context, not asked about/);
  const load = (name, call) => `export function ${name}(text) {\n  return JSON.parse(text);\n}\n${fill(1000)}\nexport const config = ${call};\n`;
  const [renamed] = await moot("src/load.js", { base: load("parse", "parse(raw)"), branch: load("parse", "parse(raw, { strict: true })"), main: load("parseConfig", "parseConfig(raw)"), merge: load("parseConfig", "parse(raw, { strict: true })") });
  assert.match(renamed.input, shares(1, 2, '"parse" "parseConfig"', "export function parseConfig\\(text\\) \\{"));
  // The branch replaced the call, or the URL, with its own: the old words are gone here, and the question is as
  // without the same edit elsewhere, which main's change to the whole file leaves moot here.
  const [call] = await moot("src/load.js", { base: load("parse", "parse(raw)"), branch: load("parse", "readYaml(raw)"), main: load("parseConfig", "parseConfig(raw)"), merge: load("parseConfig", "readYaml(raw)") });
  const [url] = await moot("src/config.js", { base: port('"http://localhost:8080/api"', "8080"), branch: port("config.healthUrl", "8080"), main: port('"http://localhost:9090/api"', "9090"), merge: port("config.healthUrl", "9090") });
  // Main moves two unrelated settings from 1 to 2; the branch gives the version its own value, which holds a `1` of its
  // own: the version's 1 is gone from its anchor, and nothing links it to the retries kept at 2.
  const settings = (retries, version) => `export const settings = {\n  retries: ${retries},\n${fill(12)}\n  version: ${version},\n};\n`;
  const [digit] = await moot("src/settings.js", { base: settings(1, 1), branch: settings(1, '"1.5-beta"'), main: settings(2, 2), merge: settings(2, '"1.5-beta"') });
  for (const q of [call, url, digit]) {
    assert.doesNotMatch(q.input, /For context, not asked about/);
    assert.equal(q.instructions, mootQuestion("main").instructions);
  }
});

test("#763: a conflict pass that keeps an entry the branch removed from a JSON array gets one corrective pass naming every hunk; restored it pushes, lost again it Blocks", async () => {
  // Sibling Objectives each remove their own entry from a shared exception list: the branch removes b, main removes a.
  // With `two`, a second list far below: the branch removes y, main x, so the branch's change is two hunks.
  const list = (names, slow = null) => {
    const more = slow ? { notes: Array.from({ length: 8 }, (_, i) => `note ${i + 1}`), slow: slow.map((n) => `test/${n}.test.mjs`) } : {};
    return `${JSON.stringify({ exceptions: names.map((n) => `test/${n}.test.mjs`), ...more }, null, 2)}\n`;
  };
  const file = "scripts/test-file-limit.json";
  const sendBack = async (restore, two = false, ran = true) => {
    const [base, branch, main, fixed] = two ? [list(["a", "b", "c"], ["x", "y", "z"]), list(["a", "c"], ["x", "z"]), list(["b", "c"], ["y", "z"]), list(["c"], ["z"])] : [list(["a", "b", "c"]), list(["a", "c"]), list(["b", "c"]), list(["c"])];
    const t = await drafted({ base: { [file]: base }, commits: [{ [file]: branch }], main: { [file]: main } });
    // The conflict pass takes main's list, keeping the entry the branch removed.
    t.write({ [file]: main });
    const { asked, judge } = hunkReader();
    const told = [];
    const again = async () => {
      told.push(t.box.rebaseLost.map((h) => [h.side, h.at, h.of]));
      if (restore) t.write({ [file]: fixed });
      return ran;
    };
    return { t, why: await t.guard(judge, again), told, asked: asked.filter((a) => a.side === "branch"), lost: t.box.rebaseLost };
  };
  const fixed = await sendBack(true);
  assert.equal(fixed.why, "");
  // One corrective pass; lost, then kept after it with no question (its removal gone from its place, #1197).
  assert.deepEqual(fixed.told, [[["branch", 1, 1]]]);
  assert.equal(fixed.asked.length, 1);
  assert.equal(await fixed.t.box.push(), true, fixed.t.box.error);
  assert.equal(fixed.t.r.run(fixed.t.r.origin, "show", `pendulum/1:${file}`), list(["c"]).trimEnd());
  // Both lists' removals dropped: the path is named for its first hunk, and its second, asked alone, is lost too; the
  // corrective pass is told both, and restoring both pushes.
  const both = await sendBack(true, true);
  assert.equal(both.why, "");
  assert.deepEqual(both.told, [[["branch", 1, 2], ["branch", 2, 2]]]);
  assert.equal(both.asked.length, 3, "the file, then hunk 1 and hunk 2 alone");
  assert.equal(await both.t.box.push(), true, both.t.box.error);
  assert.equal(both.t.r.run(both.t.r.origin, "show", `pendulum/1:${file}`), list(["c"], ["z"]).trimEnd());
  // The corrective pass changes nothing: still lost, it Blocks, and nothing goes out.
  const again = await sendBack(false);
  assert.equal(again.told.length, 1, "one corrective pass per send-back");
  assert.notEqual(again.why, "");
  assert.deepEqual(again.lost.map((h) => [h.path, h.side, h.at, h.of]), [[file, "branch", 1, 1]]);
  assert.equal(await again.t.box.push(), false);
  assert.equal(again.t.r.run(again.t.r.origin, "rev-parse", "pendulum/1"), again.t.from);
  const said = (why, ran) => why.includes(`; ${correctiveSaid({ lost: again.lost, ran, same: again.lost })}`);
  assert.deepEqual([said(again.why, true), said(again.why, false)], [true, false]);
  // #1425: the corrective pass ran no turn (Claude Code 2.1.353's one result line for a resume of a session with no
  // transcript, exit 1): it is not run (worker.mjs conflictRerun), and the Block names no pass that did not restore.
  const none = parseUsage("claude", readFileSync(new URL("./fixtures/claude-2.1.353-resume-target-not-found.jsonl", import.meta.url), "utf8"), "claude-opus-5-5", 1, {});
  assert.deepEqual([none.turns, none.startupFailure, ranNoTurn(none)], [0, "resume_target_not_found", true]);
  // Codex counts only completed turns: a failed one that did work still reads zero, and that is no proof nothing ran.
  assert.equal(ranNoTurn({ ok: false, harness: "codex", turns: 0, tokens: {}, models: {} }), false);
  const unrun = await sendBack(false, false, !ranNoTurn(none));
  assert.deepEqual([said(unrun.why, true), said(unrun.why, false)], [false, true]);
  assert.equal(await unrun.t.box.push(), false);
});

test("#1520: the corrective pass is told the other side's hunk over the lost hunk's lines, to keep it, and no hunk of it elsewhere", async () => {
  // The branch retunes the tint, main the glow on the next line (one conflict); main also renames the far helper.
  const file = "src/scene.js";
  const scene = (tint, glow, helper) => [`const tint = ${tint};`, `const glow = ${glow};`, ...Array.from({ length: 12 }, (_, i) => `const fill${i} = ${i};`), `export function ${helper}() {}`, ""].join("\n");
  const t = await drafted({ base: { [file]: scene("0.1", "0.2", "shade") }, commits: [{ [file]: scene("0.3", "0.2", "shade") }], main: { [file]: scene("0.1", "0.4", "shadeSea") } });
  // The conflict pass takes main's lines, dropping the branch's tint.
  t.write({ [file]: scene("0.1", "0.4", "shadeSea") });
  const told = [];
  const again = async () => {
    told.push(t.box.rebaseKeep.map((h) => [h.path, h.side, h.at, h.of]));
    t.write({ [file]: scene("0.3", "0.4", "shadeSea") });
    return true;
  };
  assert.equal(await t.guard(hunkReader().judge, again), "");
  assert.deepEqual(told, [[[file, "main", 1, 2]]]);
  // Main rewrites two lines, one of which the branch edits; the merge has its own line there. The branch's hunk is moot,
  // main's lost: the pass is told to keep nothing of the branch's.
  const pair = (a, b) => [a, b, ...Array.from({ length: 8 }, (_, i) => `const fill${i} = ${i};`), ""].join("\n");
  const m = await drafted({ base: { [file]: pair("const a = 1;", "const b = 1;") }, commits: [{ [file]: pair("const a = 2;", "const b = 1;") }], main: { [file]: pair("const a = 3;", "const b = 3;") } });
  m.write({ [file]: pair("const a = 4;", "const b = 3;") });
  const decider = {
    name: "fake",
    model: "fake/model",
    decide: async (input, question) => (question.name === "hunk_moot" ? { verdict: input.includes("of the branch's change") ? "moot" : "lost", confidence: 0.9 } : { verdict: "lost", confidence: 0.9 }),
  };
  const kept = [];
  await m.guard(openKeptCheck({ inputs: { triageModel: "fake/model" }, decider }).judge, async () => {
    kept.push([m.box.rebaseLost.map((h) => [h.side, h.at]), m.box.rebaseKeep.map((h) => [h.side, h.at])]);
    return false;
  });
  assert.deepEqual(kept, [[[["main", 1]], []]]);
});

test("#830: prose both sides edited merges at sentence grain; a conflict pass's paragraph git finds kept is not asked, and an unsure verdict gets the corrective pass before any Block", async () => {
  // Pendulum's own merge: the branch and main edit different sentences of one paragraph, one line to git.
  const own = await sentBack({ base: { "docs/a.md": "Alpha one. Beta two. Gamma three.\n" }, commits: [{ "docs/a.md": "Alpha one. Beta 2. Gamma three.\n" }], main: { "docs/a.md": "Alpha one. Beta two. Gamma 3.\n" } });
  assert.ok(own.sha, "Pendulum's own update goes on");
  assert.equal(await own.box.push({ sha: own.sha }), true, own.box.error);
  assert.equal(own.r.run(own.r.origin, "show", "pendulum/1:docs/a.md"), "Alpha one. Beta 2. Gamma 3.");
  // A file with that paragraph and, far below it, one both sides edited in the same sentence: the merge conflicts. The
  // conflict pass joins the first at sentence grain and takes main's side of the second.
  const doc = (p1, p2) => [p1, ...Array.from({ length: 8 }, (_, i) => `Filler ${i + 1}.`), p2, ""].join("\n");
  const t = await drafted({ base: { "docs/b.md": doc("Alpha one. Beta two. Gamma three.", "Delta four. Epsilon five.") }, commits: [{ "docs/b.md": doc("Alpha one. Beta 2. Gamma three.", "Delta 4. Epsilon five.") }], main: { "docs/b.md": doc("Alpha one. Beta two. Gamma 3.", "Delta IV. Epsilon five.") } });
  t.write({ "docs/b.md": doc("Alpha one. Beta 2. Gamma 3.", "Delta IV. Epsilon five.") });
  // The model is unsure of the branch's hunk; of main's, once the branch's sentence stands in its place, it says lost
  // and then moot: the Objective's wording of the sentence both sides set stands.
  const asked = [];
  const decider = {
    name: "fake",
    model: "fake/model",
    async decide(input, question) {
      asked.push({ input });
      if (input.includes("of the branch's change")) return { verdict: "kept", confidence: 0.5 };
      return { verdict: question.name === "hunk_moot" ? "moot" : "lost", confidence: 0.9 };
    },
  };
  const { judge } = openKeptCheck({ inputs: { triageModel: "fake/model" }, decider });
  const told = [];
  const again = async () => {
    told.push(t.box.rebaseLost.map((h) => `${h.path} ${h.side} ${h.at}/${h.of}`));
    t.write({ "docs/b.md": doc("Alpha one. Beta 2. Gamma 3.", "Delta 4. Epsilon five.") });
    return true;
  };
  assert.equal(await t.guard(judge, again), "");
  // First only the branch's second paragraph hunk was asked, kept under the floor; it went back to the worker, whose
  // restored sentence git then finds as the branch left it, with no question. Main's hunk of that sentence is then asked.
  assert.deepEqual(asked.map((a) => [...a.input.matchAll(/\nHunk (\d+) of (\d+) of the (branch|default branch)/g)].map((m) => `${m[3]} ${m[1]}/${m[2]}`)), [["branch 2/2"], ["default branch 2/2"], ["default branch 2/2"]]);
  assert.deepEqual(told, [["docs/b.md branch 2/2"]]);
});

test("#1166: a check question with no readable answer goes back to the worker, as an unsure verdict does, before any Block", async () => {
  // The branch removes b from a one-line list (plain text: a JSON list is kept on its value, with no question), main
  // removes a; the conflict pass's "c" is right, and git's merge of each side's hunk conflicts with it, so the model is asked. Its first answer and the one re-ask (decider.mjs
  // askedAgain) are unreadable; after the corrective pass it answers kept.
  const file = "data/pending.txt";
  const t = await drafted({ base: { [file]: "a, b, c\n" }, commits: [{ [file]: "a, c\n" }], main: { [file]: "b, c\n" } });
  t.write({ [file]: "c\n" });
  const none = { verdict: null, confidence: null, error: "no_answer" };
  const answers = [none, none];
  const decider = { name: "fake", model: "fake/model", decide: async () => answers.shift() ?? { verdict: "kept", confidence: 0.9 } };
  const told = [];
  const again = async () => {
    told.push(...t.box.rebaseLost.map((h) => `${h.path} ${h.side} ${h.at}/${h.of}`));
    return true;
  };
  assert.equal(await t.guard(openKeptCheck({ inputs: { triageModel: "fake/model" }, decider }).judge, again), "");
  assert.deepEqual(told, [`${file} branch 1/1`]);
  assert.equal(answers.length, 0);
});

test("#362: a binary file both sides changed is a person's to resolve, never the decision model's or a conflict pass's", async () => {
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

test("#1197: a block the branch moves up, its later copy deleted, is kept with no question beside main's edits; a result with both copies or an edited copy is not", async () => {
  // The branch drops `helper`, adds `later` and a new `helper` higher up, and deletes `later` below: two removals and one
  // addition. Main inserts a call just above `helper` (the merge conflicts) and another `);` elsewhere.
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
    const t = await drafted({ base: { "src/run.js": file(base) }, commits: [{ "src/run.js": file(branch) }], main: { "src/run.js": file(main) } });
    t.write({ "src/run.js": file(resolved) });
    const { asked, judge } = fakeJudge({}, "lost");
    return { ...(await t.kept(judge)), asked };
  };
  const right = ["open();", "prepare();", ...first, ...later, "const helper = make(later);", ...mid, ...last, ...mainCall, "close();"];
  const kept = await left(right);
  assert.deepEqual([kept.why, kept.asked.length], ["", 0]);
  // The later copy left standing where main changed nothing is decided on the text (#1395): no question, Pendulum's to restore.
  const both = await left([...right.slice(0, -(last.length + mainCall.length + 1)), ...later, ...last, ...mainCall, "close();"]);
  assert.notEqual(both.why, "");
  assert.deepEqual([both.restore.map((h) => [h.path, h.side, h.at, h.of]), both.asked.length], [[["src/run.js", "branch", 3, 3]], 0]);
  // An edited copy of the later block left at its place is not its removal.
  const edited = await left([...right.slice(0, -(last.length + mainCall.length + 1)), 'const later = build("c", "d");', ...last, ...mainCall, "close();"]);
  assert.deepEqual(edited.lost.map((h) => [h.path, h.side, h.at, h.of]), [["src/run.js", "branch", 3, 3]]);
});

test("#1206 T15, T16: a resolution that takes one side only loses the other's change: one corrective pass told that side's hunk; restored it pushes, not restored it Blocks", async () => {
  // The branch edits line 3, main line 4: adjacent, so git's merge conflicts, and either side alone drops the other's edit.
  const file = "app.txt";
  const lines = (three, four) => `${["one", "two", three, four, "five", "six"].join("\n")}\n`;
  for (const [took, lostSide] of [[lines("branch three", "four"), "main"], [lines("three", "main four"), "branch"]]) {
    for (const restore of [true, false]) {
      const t = await drafted({ base: { [file]: lines("three", "four") }, commits: [{ [file]: lines("branch three", "four") }], main: { [file]: lines("three", "main four") } });
      t.write({ [file]: took });
      const { judge } = hunkReader();
      const told = [];
      const again = async () => {
        told.push(t.box.rebaseLost.map((h) => [h.path, h.side, h.at, h.of]));
        if (restore) t.write({ [file]: lines("branch three", "main four") });
        return true;
      };
      const why = await t.guard(judge, again);
      assert.deepEqual(told, [[[file, lostSide, 1, 1]]], `${lostSide} lost, ${restore}`);
      assert.equal(why === "", restore, `${lostSide} lost, ${restore}: ${why}`);
      assert.equal(await t.box.push(), restore);
    }
  }
});

test("#1206 T17: a resolution that keeps both sides and also rewords a line elsewhere in the conflicted file is delivered", async () => {
  const file = "README.md";
  const text = (mid, lead = "An intro line long enough to trim.") => `${[lead, "", "a", mid, "c", "", "x", "y", "z"].join("\n")}\n`;
  const t = await drafted({ base: { [file]: text("b") }, commits: [{ [file]: text("branch b") }], main: { [file]: text("main b") } });
  t.write({ [file]: text("branch b\nmain b", "An intro line, trimmed.") });
  // The branch's hunk is the model's (git's merge of it conflicts with the joined line); the default branch's is held: the
  // result holds the line it adds, and the line it removes is gone.
  const { asked, judge } = hunkReader();
  assert.equal(await t.guard(judge), "");
  assert.deepEqual(asked.map((a) => a.side), ["branch"]);
  assert.equal(await t.box.push(), true, t.box.error);
});

/** #1235: a task map, one line per entry, each task named with its inputs in order, the last line of each without a comma. */
const tasks = (...ts) => ["{", '  "tasks": {', ...ts.flatMap(([name, inputs], i) => [`    "${name}": {`, '      "inputs": [', ...inputs.map((x, k) => `        "${x}"${k < inputs.length - 1 ? "," : ""}`), "      ]", `    }${i < ts.length - 1 ? "," : ""}`]), "  }", "}", ""].join("\n");
const taskA = ["a#check", ["src/**", "tests/**", "docs/**"]];
const taskB = (...mid) => ["b#check", ["src/**", ...mid, "docs/**"]];

test("#1235, #1240: both sides add the same task at different places, the branch's with an extra input; one task kept at main's place with it is asked about as holding every line, with where and the file's lines there", async () => {
  const t = await drafted({
    base: { "turbo.json": tasks(taskA, taskB("ci.json")) },
    commits: [{ "turbo.json": tasks(taskA, ["r#test", ["src/**", "data.json", "tests/**"]], taskB("data.json", "ci.json")) }],
    main: { "turbo.json": tasks(taskA, taskB("infra/**"), ["r#test", ["src/**", "infra/**", "tests/**"]]) },
  });
  const merged = tasks(taskA, taskB("data.json", "infra/**"), ["r#test", ["src/**", "infra/**", "data.json", "tests/**"]]);
  t.write({ "turbo.json": merged });
  const { asked, judge } = fakeJudge();
  assert.equal((await t.kept(judge)).why, "");
  // The branch's task is hunk 1: no line of it is missing, and the merge added its lines in the task at main's place
  // (17 to 24, main's own input at 21 aside) and its extra input in b too (13).
  const said = asked.map((a) => a.input).find((i) => i.includes("the branch's change"));
  assert.ok(said.includes("The file holds every line hunk 1 adds as often as both sides' changes need.\n\nLines of the file, of those the merge added to the base, that are lines hunk 1 adds: 13, 17-20, 22-24.\n"), said);
  assert.ok(!said.includes("does not hold as often"), said);
  // #1240: and the file's lines there, beside the hunk: each run of the task at main's place with the lines before and
  // after it (the lone 13 is no place).
  const tag = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(said)[1];
  const place = (from, to) => `Lines ${from} to ${to} of the file, where the merge added lines hunk 1 adds:\n<<<BEGIN ${tag}>>>\n${merged.split("\n").slice(from - 1, to).join("\n")}\n<<<END ${tag}>>>\n`;
  assert.ok(said.slice(0, said.indexOf("The whole file")).includes(`${place(5, 23)}\n${place(10, 27)}`), said);
});

test("#1235: an input the branch adds that the resolution drops is not kept by the same line elsewhere; the question names it", async () => {
  const t = await drafted({ base: { "turbo.json": tasks(taskA, taskB("ci.json")) }, commits: [{ "turbo.json": tasks(taskA, taskB("tests/**", "ci.json")) }], main: { "turbo.json": tasks(taskA, taskB("infra/**")) } });
  t.write({ "turbo.json": tasks(taskA, taskB("infra/**")) });
  const { asked, judge } = fakeJudge({}, "lost");
  const left = await t.kept(judge);
  assert.deepEqual(left.lost.map((h) => [h.path, h.side, h.at]), [["turbo.json", "branch", 1]]);
  assert.match(asked[0].input, /that the file does not hold as often as both sides' changes need:\n<<<BEGIN [0-9a-f]{16}>>>\n {8}"tests\/\*\*",\n<<<END/);
});

test("#1235: two functions added at one place that share a line, the branch's kept without it, are asked about though the file holds every line", async () => {
  // The count is met by main's copy of the shared line: it keeps no hunk, and the branch's is the model's to judge.
  const fn = (name, ...body) => [`export function ${name}(x) {`, ...body, "}", ""];
  const file = (...fns) => ["const K = 1;", "", ...fns.flat(), "// end", ""].join("\n");
  const guard = "  if (!x) return null;";
  const t = await drafted({ base: { "m.js": file() }, commits: [{ "m.js": file(fn("a", guard, "  return x.a;")) }], main: { "m.js": file(fn("b", guard, "  return x.b;")) } });
  t.write({ "m.js": file(fn("a", "  return x.a;"), fn("b", guard, "  return x.b;")) });
  const { asked, judge } = fakeJudge({}, "lost");
  const left = await t.kept(judge);
  assert.deepEqual([left.lost.map((h) => [h.path, h.side, h.at]), asked.some((a) => a.input.includes("The file holds every line hunk 1 adds"))], [[["m.js", "branch", 1]], true]);
});

/**
 * The two models a moot verdict takes (kept.mjs openKeptCheck): the first says every hunk of the branch's change kept
 * and every hunk of the default branch's lost, and answers the moot question `first` ("none": no readable answer); the
 * second opinion answers it `second`. `lostAt`: both models' confidence in `lost`. `asked`: each question's side, kind and who was asked, with its
 * input.
 */
function twoModels(first, second, firstAt = 0.9, lostAt = 0.9) {
  const asked = [];
  const model = (by, moot, at) => ({
    name: by,
    model: `fake/${by}`,
    async decide(input, question) {
      const side = input.includes("of the default branch's change") ? "main" : "branch";
      asked.push({ side, question: question.name, by, input });
      if (question.name === "hunk_moot") return moot === "none" ? { verdict: null, confidence: null, error: "no_answer" } : { verdict: moot, confidence: at };
      return side === "main" ? { verdict: "lost", confidence: lostAt } : { verdict: "kept", confidence: 0.9 };
    },
  });
  return { asked, judge: openKeptCheck({ inputs: { triageModel: "fake/first" }, decider: model("first", first, firstAt), second: model("second", second, 0.9) }).judge };
}

test("a hunk the other side changed part of, the rest gone from the merge at its place, is moot on two models' word: no corrective pass, no Block; one model's word, or the base's line still standing, is not", async () => {
  // A list of two entries: the branch deletes the first; main rewords the first and deletes the second, one hunk.
  const file = "src/README.md";
  const doc = (...entries) => `${["# Art", "", "Intro.", "", "## Placeholders", "", ...entries, "", "## Credits", "", "Thanks."].join("\n")}\n`;
  const [ground, sky] = ["- `ground.png`: a flat ground tile", "- `sky-light.png`: the light sky"];
  const run = async (first, second, resolved = doc(), firstAt = 0.9, lostAt = 0.9) => {
    const t = await drafted({ base: { [file]: doc(ground, sky) }, commits: [{ [file]: doc(sky) }], main: { [file]: doc("- `ground.png`: the ground tile, 64 px") } });
    t.write({ [file]: resolved });
    const { asked, judge } = twoModels(first, second, firstAt, lostAt);
    const told = [];
    const again = async () => {
      told.push(t.box.rebaseLost.map((h) => [h.path, h.side, h.at, h.of]));
      return true;
    };
    const why = await t.guard(judge, again);
    return { t, why, told, main: asked.filter((a) => a.side === "main").map((a) => [a.question, a.by]), moot: asked.find((a) => a.question === "hunk_moot")?.input };
  };
  // The merge has neither entry. Both models say moot: delivered with no corrective pass, the drop on the note.
  const moot = await run("moot", "moot");
  assert.deepEqual([moot.why, moot.told, moot.main], ["", [], [["hunks_kept", "first"], ["hunk_moot", "first"], ["hunk_moot", "second"]]]);
  assert.ok(moot.t.box.rebaseNote.includes(file) && moot.t.box.rebaseNote.includes("fake/second"), moot.t.box.rebaseNote);
  assert.equal(await moot.t.box.push(), true, moot.t.box.error);
  // The question holds the branch's change to the line both changed, and the line it left alone as gone from the merge.
  const tag = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(moot.moot)[1];
  assert.ok(moot.moot.includes(`same base:\n<<<BEGIN ${tag}>>>\n@@ -7 +6,0 @@ Intro.\n-${ground}\n<<<END ${tag}>>>`) && moot.moot.includes(`the merge removed them at their place:\n<<<BEGIN ${tag}>>>\n${sky}\n<<<END ${tag}>>>`), moot.moot);
  // A `lost` both models gave under the floor is asked about too, and moot settles it before any corrective pass.
  const leaning = await run("moot", "moot", doc(), 0.9, 0.55);
  assert.deepEqual([leaning.why, leaning.told, leaning.main], ["", [], [["hunks_kept", "first"], ["hunks_kept", "second"], ["hunk_moot", "first"], ["hunk_moot", "second"]]]);
  // The first model's sure conflict stands, with no second opinion: one corrective pass told the hunk, then the Block.
  const conflict = await run("conflict", "moot");
  assert.deepEqual([conflict.told, conflict.main.slice(0, 2)], [[[[file, "main", 1, 1]]], [["hunks_kept", "first"], ["hunk_moot", "first"]]]);
  assert.ok(!conflict.main.some(([, by]) => by === "second"));
  assert.notEqual(conflict.why, "");
  assert.equal(await conflict.t.box.push(), false);
  // The first model's moot is not enough: the second opinion's conflict sends it back.
  const split = await run("moot", "conflict");
  assert.deepEqual([split.told.length, split.main.slice(0, 3).map(([, by]) => by)], [1, ["first", "first", "second"]]);
  assert.notEqual(split.why, "");
  // Nor is the second opinion's moot alone: after the first model's conflict under the floor, its moot under the
  // floor or no answer it could read, the second opinion is not asked, and the hunk goes back.
  for (const [first, at] of [["conflict", 0.4], ["moot", 0.6], ["none", 0.9]]) {
    const r = await run(first, "moot", doc(), at);
    assert.deepEqual([r.told.length, r.main.some(([, by]) => by === "second")], [1, false], first);
    assert.notEqual(r.why, "");
  }
  // The merge keeps the second entry, which the branch never touched: the base's line stands, so no moot question.
  const stands = await run("moot", "moot", doc(sky));
  assert.deepEqual([stands.told.length, stands.main.some(([q]) => q === "hunk_moot")], [1, false]);
  assert.notEqual(stands.why, "");
});

test("main rewrites eleven lines, the branch one of them, and the merge keeps the branch's line among the base's other ten: no moot question, the corrective pass", async () => {
  const file = "notes.txt";
  const text = (mid) => `${[...Array.from({ length: 9 }, (_, i) => `head ${i + 1}`), ...mid, ...Array.from({ length: 9 }, (_, i) => `tail ${i + 1}`)].join("\n")}\n`;
  const old = Array.from({ length: 11 }, (_, i) => `old ${i + 10}`);
  const tweaked = old.map((l, i) => (i === 2 ? "old 12, tweaked" : l));
  const t = await drafted({ base: { [file]: text(old) }, commits: [{ [file]: text(tweaked) }], main: { [file]: text(old.map((_, i) => `new ${i + 10}`)) } });
  t.write({ [file]: text(tweaked) });
  const { asked, judge } = twoModels("moot", "moot");
  const left = await t.kept(judge);
  assert.deepEqual([left.lost.map((h) => [h.path, h.side, h.at]), asked.map((a) => a.question)], [[[file, "main", 1]], ["hunks_kept"]]);
});

test("#1206: a hunk of main's whose every line the branch changed is asked about: a function the branch moved to another file without main's fix Blocks on conflict, with its new place in the question; the branch's own value for one setting passes on moot", async () => {
  // The branch moves total() from a.js to a new b.js; main fixes a line inside it. The merge has the branch's a.js.
  const fn = (fix) => ["export function total(items) {", "  let sum = 0;", fix ? "  for (const i of items ?? []) sum += i.price;" : "  for (const i of items) sum += i.price;", "  return sum;", "}"];
  const a = (...body) => `${["const TTL = 60;", "", ...body, "", "export const name = \"a\";"].join("\n")}\n`;
  const moved = await drafted({ base: { "src/a.js": a(...fn(false)) }, commits: [{ "src/a.js": a("// total() lives in b.js"), "src/b.js": `${fn(false).join("\n")}\n` }], main: { "src/a.js": a(...fn(true)) } });
  moved.write({ "src/a.js": a("// total() lives in b.js") });
  const m = twoModels("conflict", "moot");
  const told = [];
  const why = await moved.guard(m.judge, async () => {
    told.push(moved.box.rebaseLost.map((h) => [h.path, h.side, h.at, h.of]));
    return true;
  });
  assert.notEqual(why, "");
  assert.deepEqual([told, m.asked.slice(0, 2).map((x) => [x.side, x.question])], [[[["src/a.js", "main", 1, 1]]], [["main", "hunks_kept"], ["main", "hunk_moot"]]]);
  const tag = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(m.asked[1].input)[1];
  assert.ok(m.asked[1].input.includes(`Another file the merge holds:\n<<<BEGIN ${tag}>>>\nsrc/b.js\n<<<END ${tag}>>>\n\nLines 1 to 5 of that file, where the merge adds lines the branch removed here:\n<<<BEGIN ${tag}>>>\n${fn(false).join("\n")}\n<<<END ${tag}>>>`), m.asked[1].input);
  assert.equal(await moved.box.push(), false);
  // Both sides set TTL, and the merge has the branch's value: both models say moot, and it is delivered.
  const ttl = (n) => `${[`const TTL = ${n};`, "", "export const name = \"a\";"].join("\n")}\n`;
  const set = await drafted({ base: { "src/a.js": ttl(60) }, commits: [{ "src/a.js": ttl(300) }], main: { "src/a.js": ttl(120) } });
  set.write({ "src/a.js": ttl(300) });
  const s = twoModels("moot", "moot");
  assert.equal(await set.guard(s.judge), "");
  assert.deepEqual(s.asked.map((x) => [x.side, x.question, x.by]), [["main", "hunks_kept", "first"], ["main", "hunk_moot", "first"], ["main", "hunk_moot", "second"]]);
  assert.equal(await set.box.push(), true, set.box.error);
});

test("a hunk's change to a line the other side left alone must be in the merge for the moot question: a merge that deletes that line is a loss on either side, with no question", async () => {
  // One side sets the url and the retries, two lines of one hunk; the other renames the url's line only. The merge keeps
  // the renamed line and deletes the retries line: the line is gone from its place, but not as the first side left it.
  const file = "client.conf";
  const conf = (...mid) => `${["# client", "", ...mid, "", "timeout = 30"].join("\n")}\n`;
  const [both, renamed] = [conf('url = "https://api.example/v2"', "retries = 5"), conf('endpoint = "https://api.example/v1"', "retries = 3")];
  for (const [side, branch, main] of [["main", renamed, both], ["branch", both, renamed]]) {
    const t = await drafted({ base: { [file]: conf('url = "https://api.example/v1"', "retries = 3") }, commits: [{ [file]: branch }], main: { [file]: main } });
    t.write({ [file]: conf('endpoint = "https://api.example/v1"') });
    const { asked, judge } = always("lost", "moot");
    const left = await t.kept(judge);
    assert.deepEqual([left.lost.some((h) => h.side === side), asked.some((a) => a.question === "hunk_moot" && a.input.includes(`of the ${side === "main" ? "default branch" : "branch"}'s change`))], [true, false], side);
  }
});

test("a function the branch deleted for good stays moot beside an unrelated new function elsewhere that shares a return and a brace; the question says no other file holds it", async () => {
  const fn = (fix) => ["export function total(items) {", "  let sum = 0;", fix ? "  for (const i of items ?? []) sum += i.price;" : "  for (const i of items) sum += i.price;", "  return sum;", "}"];
  const a = (...body) => `${["const TTL = 60;", "", ...body, "", "export const name = \"a\";"].join("\n")}\n`;
  const count = ["export function count(rows) {", "  const sum = rows.length;", "  return sum;", "}", ""].join("\n");
  const t = await drafted({ base: { "src/a.js": a(...fn(false)) }, commits: [{ "src/a.js": a("// the caller totals now"), "src/c.js": count }], main: { "src/a.js": a(...fn(true)) } });
  t.write({ "src/a.js": a("// the caller totals now") });
  const m = twoModels("moot", "moot");
  assert.equal(await t.guard(m.judge), "");
  const said = m.asked.find((x) => x.question === "hunk_moot").input;
  assert.deepEqual([said.includes("Another file the merge holds"), said.includes("In no other file the branch changed does the merge add")], [false, true], said);
});

test("the moot question's second opinion has its own time, whatever the check has left; cut off, or stopped by a usage limit, it is not moot", async () => {
  // The whole check gets less than one decision call's time: the second opinion is asked all the same.
  const ttl = (n) => `${[`const TTL = ${n};`, "", "export const name = \"a\";"].join("\n")}\n`;
  const t = await drafted({ base: { "src/a.js": ttl(60) }, commits: [{ "src/a.js": ttl(300) }], main: { "src/a.js": ttl(120) } });
  t.write({ "src/a.js": ttl(300) });
  const built = await t.box.result(t.draft);
  const m = twoModels("moot", "moot");
  assert.equal(await t.box.kept({ draft: t.draft, head: built.sha, judge: m.judge, maxMs: 30_000 }), "");
  assert.deepEqual(m.asked.map((x) => [x.question, x.by]), [["hunks_kept", "first"], ["hunk_moot", "first"], ["hunk_moot", "second"]]);
  // The judge alone: the check's signal ended before the second opinion; and a second opinion its usage limit stopped.
  const item = { path: "src/a.js", side: "main", of: 1, file: ttl(300), hunks: [{ at: 1, text: "@@ -1 +1 @@\n-const TTL = 60;\n+const TTL = 120;" }], main: "@@ -1 +1 @@\n-const TTL = 60;\n+const TTL = 300;" };
  const sure = { name: "first", model: "fake/first", decide: async () => ({ verdict: "moot", confidence: 0.95 }) };
  const stop = new AbortController();
  const ended = { name: "first", model: "fake/first", decide: async () => (stop.abort(), { verdict: "moot", confidence: 0.95 }) };
  let seconds = 0;
  const never = { name: "second", model: "fake/second", decide: async () => (seconds++, { verdict: "moot", confidence: 0.95 }) };
  const cut = await openKeptCheck({ inputs: { triageModel: "fake/first" }, decider: ended, second: never }).judge(item, { signal: stop.signal });
  assert.deepEqual([cut.moot, seconds], [false, 0]);
  const limited = { name: "second", model: "fake/second", decide: async () => ({ verdict: null, confidence: null, error: "rate_limited" }) };
  assert.equal((await openKeptCheck({ inputs: { triageModel: "fake/first" }, decider: sure, second: limited }).judge(item)).moot, false);
});

test("#1206: a hunk of main's too large to ask about, every line of it rewritten by the branch, is held as before; a JSON list each side took its own entry out of is kept on its value, with no question", async () => {
  const rows = (word) => Array.from({ length: 900 }, (_, i) => `${word} row ${i + 1}: ${"x".repeat(80)}`);
  const file = (mid) => `${["head", "", ...mid, "", "tail"].join("\n")}\n`;
  const big = await drafted({ base: { "data/rows.txt": file(rows("base")) }, commits: [{ "data/rows.txt": file(rows("branch")) }], main: { "data/rows.txt": file(rows("main")) } });
  big.write({ "data/rows.txt": file(rows("branch")) });
  const b = always("lost");
  assert.deepEqual([(await big.kept(b.judge)).why, b.asked.length], ["", 0]);
  const list = await drafted({ base: { "data/pending.json": '{"pending":["a","b","c"]}\n' }, commits: [{ "data/pending.json": '{"pending":["a","c"]}\n' }], main: { "data/pending.json": '{"pending":["b","c"]}\n' } });
  list.write({ "data/pending.json": '{"pending":["c"]}\n' });
  const l = always("lost");
  assert.deepEqual([(await list.kept(l.judge)).why, l.asked.length], ["", 0]);
  // An entry one side took out that the result still holds is not that value: asked as before.
  const back = await drafted({ base: { "data/pending.json": '{"pending":["a","b","c"]}\n' }, commits: [{ "data/pending.json": '{"pending":["a","c"]}\n' }], main: { "data/pending.json": '{"pending":["b","c"]}\n' } });
  back.write({ "data/pending.json": '{"pending":["b","c"]}\n' });
  const k = always("lost");
  assert.notEqual((await back.kept(k.judge)).why, "");
});

test("a file the branch split in three, with main's fix in the middle function: the moot question shows that function's new file, though it holds a third of what the branch removed", async () => {
  const fn = (name, body) => [`export function ${name}(items) {`, `  const ${name}List = items.filter(Boolean);`, body, `  return ${name}List;`, "}", ""];
  const [one, three] = [fn("one", "  oneList.sort();"), fn("three", "  threeList.reverse();")];
  const two = (fix) => fn("two", fix ? "  twoList.push(...(items.extra ?? []));" : "  twoList.push(...items.extra);");
  const text = (...fns) => `${fns.flat().join("\n")}\n`;
  const t = await drafted({
    base: { "src/a.js": text(one, two(false), three) },
    commits: [{ "src/a.js": "// split into one.js, two.js and three.js\n", "src/one.js": text(one), "src/two.js": text(two(false)), "src/three.js": text(three) }],
    main: { "src/a.js": text(one, two(true), three) },
  });
  t.write({ "src/a.js": "// split into one.js, two.js and three.js\n" });
  const m = twoModels("conflict", "moot");
  assert.notEqual(await t.guard(m.judge, async () => true), "");
  const said = m.asked.find((x) => x.question === "hunk_moot").input;
  const tag = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(said)[1];
  assert.ok(said.includes(`Another file the merge holds:\n<<<BEGIN ${tag}>>>\nsrc/two.js\n<<<END ${tag}>>>`) && !said.includes("src/one.js") && !said.includes("In no other file"), said);
});

test("the moot question says what the merge has where the other side left the hunk's lines alone: other lines, not removed; and that an added line it lacks may be one of theirs reworded", async () => {
  const doc = (...entries) => `${["# Art", "", "## Placeholders", "", ...entries, "", "## Credits", "", "Thanks."].join("\n")}\n`;
  const [ground, sky] = ["- `ground.png`: a flat ground tile", "- `sky-light.png`: the light sky"];
  // Main replaces both entries with one reworded sky entry; the branch rewords the ground entry only; the merge keeps
  // the branch's ground entry and drops the sky entry.
  const mirror = await drafted({ base: { "README.md": doc(ground, sky) }, commits: [{ "README.md": doc("- `ground.png`: the sand tile", sky) }], main: { "README.md": doc("- `sky-light.png`: the sky at dusk, 64 px") } });
  mirror.write({ "README.md": doc("- `ground.png`: the sand tile") });
  const m = twoModels("conflict", "moot");
  assert.notEqual((await mirror.kept(m.judge)).why, "");
  const said = m.asked.find((x) => x.question === "hunk_moot" && x.side === "main").input;
  const tag = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(said)[1];
  assert.ok(said.includes(`the merge replaced them at their place with other lines:\n<<<BEGIN ${tag}>>>\n${sky}\n<<<END ${tag}>>>`) && said.includes("may be the new form of a line the branch left alone") && said.includes(`<<<BEGIN ${tag}>>>\n- \`sky-light.png\`: the sky at dusk, 64 px\n<<<END ${tag}>>>`), said);
  // Main deletes both entries, the branch rewords the ground entry; the merge puts other text where the sky entry was
  // and the sky entry under Credits.
  const gone = await drafted({ base: { "README.md": doc(ground, sky) }, commits: [{ "README.md": doc("- `ground.png`: the sand tile", sky) }], main: { "README.md": doc() } });
  gone.write({ "README.md": doc("- `ground.png`: the sand tile", "- the sky entry is under Credits").replace("Thanks.", `${sky}\nThanks.`) });
  const g = twoModels("conflict", "moot");
  await gone.kept(g.judge);
  const asked = g.asked.find((x) => x.question === "hunk_moot" && x.side === "main")?.input ?? "";
  assert.ok(asked.includes("the merge replaced them at their place with other lines:") && !asked.includes("the merge removed them at their place"), asked);
});

test("clockgrove#1433: an undeclared generated file, `linguist-generated` or not, is judged as text: with more groups of hunks than the calls left it is asked nothing and Blocks saying how to declare it", async () => {
  // Three lines twenty apart, each replaced on the branch by 250 long lines and on main by one, so each of the branch's
  // hunks needs a question of its own.
  const file = "src/wire.generated.ts";
  const lines = (edit) => `${Array.from({ length: 60 }, (_, i) => (i % 20 === 10 ? edit(i) : `line ${i}`)).join("\n")}\n`;
  const long = (i) => Array.from({ length: 250 }, (_, j) => `branch ${i} ${j} ${"x".repeat(70)}`).join("\n");
  const t = await drafted({ base: { ".gitattributes": `${file} linguist-generated\n`, [file]: lines((i) => `line ${i}`) }, commits: [{ [file]: lines(long) }], main: { [file]: lines((i) => `main ${i}`) } });
  assert.deepEqual([t.draft.conflicts, t.draft.generated], [[file], []]);
  t.write({ [file]: lines((i) => `${long(i)}\nmain ${i}, joined`) });
  const built = await t.box.result(t.draft);
  const { asked, judge } = always("kept");
  const why = await t.box.kept({ draft: t.draft, head: built.sha, judge, maxCalls: 1 });
  assert.match(why, /^the result drops the Objective's change to 1 path\(s\): src\/wire\.generated\.ts \([0-9a-f]{7}\): not judged: its 3 hunks to ask about \(of 3\) take 3 questions, more than the 1 decision calls the check has left of its 1; if the file is generated, declare it instead: give its path the `pendulum-generated` attribute/);
  assert.equal(asked.length, 0);
  assert.deepEqual(t.box.rebaseLost, [], "no corrective pass for a path not judged");
});

test("clockgrove#1433: the check's calls go to judging both sides first: a path its calls ran out on is named so, and a sweep never costs another path its judgement or a lost hunk its corrective pass", async () => {
  // a.txt: the branch edits lines 0, 10, 20, 30 and 40, main line 0; the resolution keeps main's line 0 and writes its
  // own line over the branch's line 20. b.txt and c.txt: one line each side changed, kept whole.
  const lines = (edit) => `${Array.from({ length: 50 }, (_, i) => edit(i) ?? `line ${i}`).join("\n")}\n`;
  const t = await drafted({
    base: { "a.txt": lines(() => null), "b.txt": "b\n", "c.txt": "c\n" },
    commits: [{ "a.txt": lines((i) => (i % 10 === 0 ? `branch ${i}` : null)), "b.txt": "branch\n", "c.txt": "branch\n" }],
    main: { "a.txt": lines((i) => (i === 0 ? "main 0" : null)), "b.txt": "main\n", "c.txt": "main\n" },
  });
  t.write({ "a.txt": lines((i) => (i === 0 ? "main 0" : i === 20 ? "worker 20" : i % 10 === 0 ? `branch ${i}` : null)), "b.txt": "branch and main\n", "c.txt": "branch and main\n" });
  const built = await t.box.result(t.draft);
  const check = async (paths, maxCalls) => {
    const { asked, judge } = fakeJudge({ "a.txt": "lost" });
    const why = await t.box.kept({ draft: { ...t.draft, conflicts: paths }, head: built.sha, judge, maxCalls });
    return { why, asked: asked.map((a) => a.path), lost: t.box.rebaseLost.map((h) => `${h.path} ${h.side} ${h.at}/${h.of}`) };
  };
  // The branch's a.txt: its group, hunk 1 alone, and whether main made hunk 1 moot; b.txt once a side; main's a.txt held.
  // Five calls judge both sides, the sweep of hunk 3 has none left, and the corrective pass is told hunk 1.
  const five = await check(["a.txt", "b.txt"], 5);
  assert.deepEqual([five.asked.length, five.asked.filter((p) => p === "b.txt").length], [5, 2]);
  assert.match(five.why, /^the result drops the Objective's change to 1 path\(s\): a\.txt \([0-9a-f]{7}\): hunk 1 of 5 /);
  assert.deepEqual(five.lost, ["a.txt branch 1/5"]);
  // A sixth call goes to the sweep, after both sides, and the corrective pass is told hunk 3 too.
  assert.deepEqual((await check(["a.txt", "b.txt"], 6)).lost, ["a.txt branch 1/5", "a.txt branch 3/5"]);
  // Two calls: hunk 1 judged lost, and the moot question the cap leaves unasked keeps it lost, for the corrective pass.
  const unasked = await check(["a.txt"], 2);
  assert.match(unasked.why, /hunk 1 of 5 \(@@ [^)]*\): the decision model \(fake\/model\) judged it lost at 0\.90; .*, and the moot question could not be asked: the check made the 2 decision calls it may$/);
  assert.deepEqual(unasked.lost, ["a.txt branch 1/5"]);
  // b.txt and c.txt take one call a side: the branch's side spends both, and the default branch's side asks nothing.
  const two = await check(["b.txt", "c.txt"], 2);
  assert.deepEqual(two.asked.sort(), ["b.txt", "c.txt"]);
  assert.match(two.why, /^the result drops the default branch's change to 2 path\(s\): b\.txt \([0-9a-f]{7}\): not judged: the check made the 2 decision calls it may before deciding its 1 hunk\(s\); c\.txt \([0-9a-f]{7}\): not judged: the check made the 2 decision calls it may before deciding its 1 hunk\(s\)$/);
  assert.deepEqual(two.lost, [], "no corrective pass for a path not judged");
});

// #1395 (clockgrove/assetgrove#1194): a command reference, one paragraph a line. The branch trims three paragraphs; main
// adds a sentence to the third of them (the one conflict) and to a fourth. The conflict pass resolves the conflict and
// also puts back, where main changed nothing, the sentence the branch took out of the first two: one line left as the
// base has it, one written anew.
const SAID = " Only a person runs it.";
const reference = ({ spends = "Spends nothing; only a person runs it.", approve = `Sets the card's state to approved.${SAID}`, adopt = "Hands off an edit (its sha256 must equal the lock).", confirm = "Confirms a request at a terminal." } = {}) => `${["# Commands", "Writes one strip per family.", spends, approve, adopt, confirm].join("\n\n")}\n`;
const trimmed = { spends: "Spends nothing.", approve: "Sets the card to approved.", adopt: "Hands off an edit (sha256 equal to the lock)." };
const said = { adopt: `Hands off an edit (its sha256 must equal the lock).${SAID}`, confirm: `Confirms a request at a terminal.${SAID}` };
const passed = { approve: `${trimmed.approve}${SAID}`, adopt: `${trimmed.adopt}${SAID}`, confirm: said.confirm };
const both = { ...trimmed, adopt: passed.adopt, confirm: said.confirm };

test("#1395: lines a side changed and the other side left alone, which a merge has otherwise, are that side's to restore: the base's line left standing, a line written anew, never the line both sides changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "restore-"));
  const file = (name, text) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const u0 = (a, b) => hunksOf(execFileSync("git", ["diff", "--no-index", "--no-color", "-U0", "--exit-code", file("a", a), file("b", b)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).toString());
  const changes = (a, b) => {
    try {
      return u0(a, b);
    } catch (e) {
      return hunksOf(e.stdout);
    }
  };
  const [base, after, main, head] = [reference(), reference(trimmed), reference(said), reference(passed)];
  const mine = changes(base, after);
  const regions = restorable({ subs: mine, mine, other: changes(base, main), toHead: changes(base, head), base, after, head });
  assert.deepEqual(regions, [
    { at: 4, to: 5, lines: ["Spends nothing.\n"], stands: true, was: ["Spends nothing; only a person runs it.\n"] },
    { at: 6, to: 7, lines: ["Sets the card to approved.\n"], stands: false, was: [`Sets the card's state to approved.${SAID}\n`] },
  ]);
  assert.equal(restoreText(head, regions), reference(both));
});

test("#1395: a conflict pass that puts back, outside the conflict, what the branch took out is restored by Pendulum with no corrective pass and no Block, the base's line left standing named with no question", async () => {
  const t = await drafted({ base: { "docs/commands.md": reference() }, commits: [{ "docs/commands.md": reference(trimmed) }], main: { "docs/commands.md": reference(said) } });
  t.write({ "docs/commands.md": reference(passed) });
  const { asked, judge } = always("kept");
  const passes = [];
  assert.equal(await t.guard(judge, async (brief) => passes.push(brief)), "");
  assert.equal(t.r.run(t.r.work, "show", "HEAD:docs/commands.md"), reference(both).trim());
  // The branch's side is asked nothing while the base's line stands (the default branch's is, once), then one question a
  // side on the restored merge; no pass is asked for the lines.
  assert.deepEqual([asked.length, passes.length], [3, 0]);
});

test("#1395: a block the branch moved, which the conflict pass left standing where it was, is restored at both ends in one step: never removed where it was and then left to a question where it goes", async () => {
  // The branch moves `block` from after `first` to after `second`, lines main left alone; both sides change the last line.
  const run = (k) => Array.from({ length: 10 }, (_, i) => `${k} ${i + 1}`);
  const block = ["block one", "block two", "block three"];
  const [first, second, third] = [run("first"), run("second"), run("third")];
  const file = (lines) => `${lines.join("\n")}\n`;
  const t = await drafted({
    base: { "notes.txt": file([...first, ...block, ...second, ...third, "end"]) },
    commits: [{ "notes.txt": file([...first, ...second, ...block, ...third, "end of the branch"]) }],
    main: { "notes.txt": file([...first, ...block, ...second, ...third, "end of main"]) },
  });
  t.write({ "notes.txt": file([...first, ...block, ...second, ...third, "end of the branch and of main"]) });
  assert.equal(await t.guard(always("kept").judge), "");
  assert.equal(t.r.run(t.r.work, "show", "HEAD:notes.txt"), file([...first, ...second, ...block, ...third, "end of the branch and of main"]).trim());
});

test("#1395: a block the branch moved and main changed in place, kept at its place by the conflict pass, is not put back a second time where the branch moved it, though another line of the branch's is restored", async () => {
  const run = (k) => Array.from({ length: 10 }, (_, i) => `${k} ${i + 1}`);
  const block = (two = "block two") => ["block one", two, "block three"];
  const [first, second, third] = [run("first"), run("second"), run("third")];
  const file = (lines) => `${lines.join("\n")}\n`;
  const t = await drafted({
    base: { "notes.txt": file(["top", ...first, ...block(), ...second, ...third, "end"]) },
    commits: [{ "notes.txt": file(["top of the branch", ...first, ...second, ...block(), ...third, "end"]) }],
    main: { "notes.txt": file(["top", ...first, ...block("block two of main"), ...second, ...third, "end"]) },
  });
  // The pass keeps main's block where it was, drops the branch's copy, and leaves the base's first line.
  t.write({ "notes.txt": file(["top", ...first, ...block("block two of main"), ...second, ...third, "end"]) });
  assert.equal(await t.guard(always("kept").judge), "");
  assert.equal(t.r.run(t.r.work, "show", "HEAD:notes.txt"), file(["top of the branch", ...first, ...block("block two of main"), ...second, ...third, "end"]).trim());
});

// #1426 (clockgrove/assetgrove#1194): a command reference, one entry a section. The branch takes "Only a person runs it"
// out of three entries; main then rewords the third (the one conflict) and adds a test that requires the sentence. The
// conflict pass keeps the sentence in all three: the merge has main's file.
const PERSON = "Only a person runs it";
const section = (name, text) => [`### \`${name}\``, "", text, "", ...Array.from({ length: 6 }, (_, i) => `- ${name} option ${i + 1}`), ""];
const manual = ({ approve = `The only way to approve a version. ${PERSON}.`, describe = `Applies the named fields. Free. ${PERSON}.`, pick = `Writes the candidate into the target. ${PERSON}, unless \`pick\` is delegated. Free.` } = {}) => `${["# Commands", "", ...section("approve", approve), ...section("describe", describe), ...section("pick", pick)].join("\n")}\n`;
const withoutPerson = { approve: "The only way to approve a version.", describe: "Applies the named fields. Free.", pick: "Writes the candidate. Free." };
const onMain = { pick: `Writes the candidate and its manifest into the target. ${PERSON}, unless delegated. Free.` };
const requires = `${['import { test } from "node:test";', "", 'test("each command only a person runs says so in its entry", () => {', `  assert.deepEqual(names.filter((n) => !entryOf(doc, n).includes("${PERSON}")), []);`, "});"].join("\n")}\n`;
const requiredAt = requires.split("\n").findIndex((l) => l.includes(PERSON)) + 1;

/**
 * The send-back of #1194 through updateGuard: the conflict pass leaves main's file; the corrective pass (`again`) keeps it
 * and answers every numbered hunk `superseded`, citing `cite`. Two models: the first judges the branch's hunks lost (the
 * moot question a conflict) and both answer the superseded question as a model reading it can: `superseded` when every
 * word of the lines the hunk adds is in the merged lines it is shown (all the hunk does besides the sentence is there),
 * else `conflict`; the second at `secondAt`, or with `alone` no second model at all. `branch`: the branch's entries.
 */
async function supersededRun({ cite, secondAt = 0.9, alone = false, branch = withoutPerson }) {
  const t = await drafted({ base: { "docs/commands.md": manual(), "docs/rules.md": "Rules.\n" }, commits: [{ "docs/commands.md": manual(branch) }], main: { "docs/commands.md": manual(onMain), "test/skills.test.mjs": requires } });
  t.write({ "docs/commands.md": manual(onMain) });
  const asked = [];
  const model = (by, at) => ({
    name: by,
    model: `fake/${by}`,
    async decide(input, question) {
      asked.push({ question: question.name, by, input });
      if (question.name === "hunk_superseded") {
        const part = (title) => new RegExp(`${title}[^\\n]*:\\n<<<BEGIN ([0-9a-f]{16})>>>\\n([\\s\\S]*?)\\n<<<END \\1>>>`).exec(input)[2];
        const words = (text) => text.match(/[A-Za-z]+/g) ?? [];
        const merged = new Set(words(part("around where hunk \\d+ applies")));
        const added = part("Hunk \\d+ of \\d+").split("\n").filter((l) => l.startsWith("+")).flatMap(words);
        return { verdict: added.every((w) => merged.has(w)) ? "superseded" : "conflict", confidence: at };
      }
      return { verdict: question.name === "hunk_moot" ? "conflict" : "lost", confidence: 0.9 };
    },
  });
  const { judge } = openKeptCheck({ inputs: { triageModel: "fake/first" }, decider: model("first", 0.9), ...(alone ? {} : { second: model("second", secondAt) }) });
  let answers = null;
  const again = async () => {
    t.write({ "docs/commands.md": manual(onMain) });
    answers = JSON.stringify({ hunks: [1, 2, 3].map((n) => ({ n, superseded: cite })) });
    return true;
  };
  const why = await updateGuard({ outbox: t.box, draft: t.draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, judge, again, answers: { clear: async () => (answers = null), read: () => answers }, intent: { title: "Shorten the command reference", body: "Trim each entry." } });
  return { t, why, superseded: asked.filter((a) => a.question === "hunk_superseded") };
}

test("#1426: hunks of the branch's change the corrective pass left out, citing the line of the default branch that requires it, are superseded on two models' word: not named again, not restored verbatim, and on the note", async () => {
  const { t, why, superseded } = await supersededRun({ cite: { path: "test/skills.test.mjs", line: requiredAt } });
  assert.equal(why, "");
  // The merge is main's file: the sentence stands in all three entries, the two main left alone included.
  assert.equal(t.r.run(t.r.work, "show", "HEAD:docs/commands.md"), manual(onMain).trim());
  assert.deepEqual(t.box.rebaseSuperseded.map((s) => [s.path, s.side, s.at, s.of, s.cite]), [1, 2, 3].map((at) => ["docs/commands.md", "branch", at, 3, { path: "test/skills.test.mjs", line: requiredAt }]));
  assert.deepEqual([t.box.rebaseRestore, t.box.rebaseLost], [[], []]);
  // Each hunk asked of both models once, with the cited line as main has it (the answer gave only its number) and the Objective.
  assert.deepEqual(superseded.map((a) => a.by), ["first", "second", "first", "second", "first", "second"]);
  const tag = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(superseded[0].input)[1];
  assert.ok(superseded[0].input.includes(`<<<BEGIN ${tag}>>>\n${requires.trimEnd()}\n<<<END ${tag}>>>`) && superseded[0].input.includes(`<<<BEGIN ${tag}>>>\nShorten the command reference\n\nTrim each entry.\n<<<END ${tag}>>>`), superseded[0].input);
  assert.equal(t.box.rebaseNote.split(`test/skills.test.mjs:${requiredAt}`).length - 1, 3, t.box.rebaseNote);
  assert.equal(await t.box.push(), true, t.box.error);
});

test("#1426: a claim that cites a file the default branch has not changed is asked of no model, and one the second model is unsure of, or that only one model could answer, or whose hunk also makes an edit the merge dropped, is not accepted: the hunks main left alone are restored as the branch has them", async () => {
  const wrong = await supersededRun({ cite: { path: "docs/rules.md", line: 1 } });
  assert.deepEqual([wrong.superseded, wrong.t.box.rebaseSuperseded], [[], []]);
  assert.notEqual(wrong.why, "");
  const unsure = await supersededRun({ cite: { path: "test/skills.test.mjs", line: requiredAt }, secondAt: 0.4 });
  assert.deepEqual([unsure.superseded.map((a) => a.by).slice(0, 2), unsure.t.box.rebaseSuperseded], [["first", "second"], []]);
  assert.notEqual(unsure.why, "");
  // One model's sure answer is not two: with no second opinion to ask, the claim is refused.
  const alone = await supersededRun({ cite: { path: "test/skills.test.mjs", line: requiredAt }, alone: true });
  assert.deepEqual([alone.superseded.map((a) => a.by).slice(0, 2), alone.t.box.rebaseSuperseded], [["first", "first"], []]);
  assert.notEqual(alone.why, "");
  // The branch also rewords the first entry, and the merge has the base's wording: more than the sentence is left out.
  const reworded = await supersededRun({ cite: { path: "test/skills.test.mjs", line: requiredAt }, branch: { ...withoutPerson, approve: "The single way to approve a version." } });
  // That hunk is not superseded: Pendulum puts it back as the branch has it, and the other two entries keep the sentence.
  assert.deepEqual([reworded.why, reworded.t.box.rebaseSuperseded.map((s) => s.at)], ["", [2, 3]]);
  assert.equal(reworded.t.r.run(reworded.t.r.work, "show", "HEAD:docs/commands.md"), manual({ ...onMain, approve: "The single way to approve a version." }).trim());
  // What the Block keeps aside has the branch's two entries without the sentence, as their side has them.
  assert.equal(unsure.t.r.run(unsure.t.r.work, "show", "HEAD:docs/commands.md"), manual({ ...withoutPerson, ...onMain }).trim());
});

// #1426 (clockgrove/clockgrove#1574): the branch deletes a package's release page and rewrites the package's README as
// that page; main then adds an example to the release page and a line to the README, so both conflict.
const page = (...more) => `${["# client", "", "The client SDK.", "", "## Example", "", "const scene = connect();", ...more, "scene.disconnect();", "", "## Licence", "", "MIT"].join("\n")}\n`;
const settles = ["const move = await world.moveObject(settlement);", "if (move.status === \"committed\") console.log(move.revision);"];
const guide = (intro, ...more) => `${["# client", "", intro, "", "## Example", "", "const scene = connect();", ...more, "scene.disconnect();"].join("\n")}\n`;

test("#1426: the default branch's change to a file the branch deletes is judged with the deletion: moot when the merge has its effect where the content moved, asked with those lines and no question against the absent file; a conflict goes to the corrective pass as a hunk never restored into the file", async () => {
  const run = async (moot, readme) => {
    const t = await drafted({
      base: { "pkg/release/README.md": page(), "pkg/README.md": guide("Internals of the SDK.") },
      commits: [{ "pkg/release/README.md": null, "pkg/README.md": guide("Connect your app to a world.") }],
      main: { "pkg/release/README.md": page(...settles), "pkg/README.md": guide("Internals of the SDK and its settlement.") },
    });
    assert.deepEqual(t.draft.conflicts, ["pkg/README.md", "pkg/release/README.md"]);
    t.r.run(t.r.work, "rm", "-q", "-f", "--ignore-unmatch", "pkg/release/README.md");
    t.write({ "pkg/README.md": readme });
    const j = always("kept", moot);
    const told = [];
    const why = await t.guard(j.judge, async () => told.push(t.box.rebaseLost.map((h) => [h.path, h.side, h.at, h.gone])));
    return { t, why, told, page: j.asked.filter((a) => a.path === "pkg/release/README.md") };
  };
  // The merge has no release page, and the README holds main's example where the branch moved the page's content.
  const carried = await run("moot", guide("Connect your app to a world, with settlement.", ...settles));
  assert.deepEqual([carried.why, carried.told, carried.page.map((a) => a.question)], ["", [], ["hunk_moot"]]);
  const tag = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(carried.page[0].input)[1];
  assert.ok(carried.page[0].input.includes(`Another file the merge holds:\n<<<BEGIN ${tag}>>>\npkg/README.md\n<<<END ${tag}>>>`) && carried.page[0].input.includes(settles.join("\n")), carried.page[0].input);
  assert.equal(await carried.t.box.push(), true, carried.t.box.error);
  // An adapted carry stands on no exact line of the hunk's: the question still holds the README, whole as the merge has it.
  const adapted = guide("Connect your app to a world, with settlement.", "const moved = await world.moveObject(settlement); // logs the revision once committed");
  const reshaped = await run("moot", adapted);
  assert.equal(reshaped.why, "");
  const at = /<<<BEGIN ([0-9a-f]{16})>>>/.exec(reshaped.page[0].input)[1];
  assert.ok(reshaped.page[0].input.includes(`<<<BEGIN ${at}>>>\npkg/README.md\n<<<END ${at}>>>\n\nThat file, whole as the merge has it:\n<<<BEGIN ${at}>>>\n${adapted.trimEnd()}\n<<<END ${at}>>>`), reshaped.page[0].input);
  // The README lacks it and the model says the content lives on without it: one corrective pass, told the hunk as gone.
  const dropped = await run("conflict", guide("Connect your app to a world."));
  assert.deepEqual(dropped.told, [[["pkg/release/README.md", "main", 1, true]]]);
  assert.notEqual(dropped.why, "");
});

test("#1458: a JSON file both sides added is kept with no question when the merge holds every key either side brings; a key each gave its own value is asked about, shown with both values and both files", async () => {
  const pkg = (o) => `${JSON.stringify(o, null, 2)}\n`;
  const mine = { private: true, scripts: { test: "node --test" }, dependencies: { left: "1.0.0" } };
  const theirs = { private: true, type: "module", scripts: { pretest: "node prepare.mjs", test: "node --test" }, devDependencies: { right: "2.0.0" } };
  const union = await drafted({ base: { "README.md": "# app\n" }, commits: [{ "package.json": pkg(mine) }], main: { "package.json": pkg(theirs) } });
  union.write({ "package.json": pkg({ ...theirs, ...mine, scripts: theirs.scripts }) });
  const u = always("lost");
  assert.deepEqual([(await union.kept(u.judge)).why, u.asked.length], ["", 0]);
  const named = await drafted({ base: { "README.md": "# app\n" }, commits: [{ "package.json": pkg({ name: "app-b", ...mine }) }], main: { "package.json": pkg({ name: "app-a", ...theirs }) } });
  named.write({ "package.json": pkg({ name: "app-b", ...theirs, ...mine, scripts: theirs.scripts }) });
  const n = always("kept");
  assert.equal((await named.kept(n.judge)).why, "");
  const ofMain = n.asked.find((q) => q.input.includes(JSON.stringify({ key: ["name"], "default branch": "app-a", branch: "app-b", merge: "app-b" })));
  assert.ok(ofMain && ofMain.question === KEPT_QUESTION.name && ofMain.input.includes('+  "name": "app-a",') && ofMain.input.includes('+  "name": "app-b",'));
});

// #1457: one line both sides changed, the merge taking main's: the branch's hunk is asked about.
const outageCase = async (decide) => {
  const c = await drafted({ base: { "a.txt": "a\nb\nc\n" }, commits: [{ "a.txt": "a\nbranch\nc\n" }], main: { "a.txt": "a\nmain\nc\n" } });
  c.write({ "a.txt": "a\nmain\nc\n" });
  const check = openKeptCheck({ inputs: { triageModel: "fake/model" }, decider: { name: "fake", model: "fake/model", decide } });
  const ran = { passes: 0 };
  const guard = () => updateGuard({ outbox: c.box, draft: c.draft, branch: "pendulum/1", defaultBranch: "main", issue: 1, judge: check.judge, outage: check.outage, timedOut: check.timedOut, again: async () => ++ran.passes });
  return { c, guard, ran };
};
const ORIGIN = "https://decisions.example";
const DOWN = { verdict: null, confidence: null, error: "unavailable", outage: { origin: ORIGIN, code: "HTTP 503" } };

test("#1457: a conflict check whose decision calls all came back as the provider's outage ends the stage on that outage: no corrective pass, no Block for a change not kept", async (t) => {
  const probe = OUTAGE.probe;
  t.after(() => (OUTAGE.probe = probe));
  // The provider's host answers a probe: the outage is its own, not this machine's network.
  OUTAGE.probe = async () => null;
  const { guard, ran } = await outageCase(async () => DOWN);
  await assert.rejects(guard(), (e) => unreachable(e) && e.origin === ORIGIN && e.code === "HTTP 503" && e.answered === true);
  assert.equal(ran.passes, 0);
});

test("#1457: while the decision model's host answers no probe the check waits for it, then asks again and reads the answer", async (t) => {
  const saved = { probe: OUTAGE.probe, sleep: OUTAGE.sleep };
  t.after(() => (Object.assign(OUTAGE, saved), resetNetwork()));
  const probes = [];
  OUTAGE.probe = async (origin) => (probes.push(origin) === 1 ? "ENOTFOUND" : null);
  OUTAGE.sleep = async () => {};
  waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
  let asked = 0;
  const { guard, ran, c } = await outageCase(async () => (++asked === 1 ? DOWN : { verdict: "kept", confidence: 0.9 }));
  assert.equal(await guard(), "");
  assert.deepEqual([probes, asked, ran.passes, c.box.failed], [[ORIGIN, ORIGIN], 2, 0, false]);
});

test("#1457: a decision call that times out is asked once more; timing out again it Blocks as Pendulum's, with no corrective pass", async () => {
  let asked = 0;
  const { guard, ran, c } = await outageCase(async () => (++asked, { verdict: null, confidence: null, error: "timeout" }));
  const why = await guard();
  assert.deepEqual([asked, ran.passes, c.box.errorCause, c.box.error === why], [2, 0, "pendulum", true]);
});

test("#1510: each hunk the check names is restored at most once: a second hunk named after the first's restore is restored, one named again ends the rounds", async () => {
  let checks = 0;
  let restores = 0;
  let blocks = 0;
  const hunk = (at) => ({ path: "src/scene.js", side: "branch", at, of: 5, header: `@@ -${at} +${at} @@`, regions: [] });
  // The first check names hunk 1 alone (its base lines standing), the next names hunk 3, the last names hunk 3 again.
  const named = [[hunk(1)], [hunk(3)], [hunk(3)]];
  const outbox = {
    result: async () => ({ sha: "m0", open: [], unchanged: [], marked: [] }),
    kept: async () => {
      outbox.rebaseRestore = named[checks++];
      return "the result drops the Objective's change to src/scene.js";
    },
    // Each restore builds a new merge, as one that appends another copy of an added block does.
    restore: async () => ({ sha: `m${++restores}`, open: [], unchanged: [], marked: [] }),
    block: () => (blocks += 1),
  };
  const draft = { from: "f", onto: "b", conflicts: ["src/scene.js"], generated: [] };
  const why = await updateGuard({ outbox, draft, branch: "pendulum/1", defaultBranch: "main", judge: async () => ({}) });
  assert.deepEqual([restores, checks, blocks, why !== ""], [2, 3, 1, true]);
});
