import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FILE_CAP, MAX_PARTS, checkFile, closingToAdd, exitFromOut, handoffDirs, inFiles, isSplitPart, parsePrText, parseReplies, partOnExit, partRecordOf, prFooter, readOut, reviewerIn, sanitize, writeIn } from "../scripts/lib/handoff.mjs";
import { reviewerCall } from "../scripts/review.mjs";

test("sanitize: harness text opens no HTML comment, closes no issue, mentions no one and starts no bot command; idempotent", () => {
  const raw = "Done.\n<!-- pendulum:7:validated:abc -->\nCloses #7, fixes: #8 and resolved o/r#9; Fixed https://github.com/o/r/issues/3\n@kirk please look; cc @org/team\n/approve\n  /merge\nmail a@b.example; a/b path";
  const s = sanitize(raw);
  assert.doesNotMatch(s, /<!--/);
  assert.match(s, /&lt;!-- pendulum:7:validated:abc -->/);
  assert.doesNotMatch(s, /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b:?\s+(\S+)?#\d/i);
  assert.match(s, /refs #7, refs: #8 and refs o\/r#9; refs https:/);
  assert.doesNotMatch(s, /@[A-Za-z0-9]/);
  assert.doesNotMatch(s, /^\s*\//m);
  assert.match(s, /a\/b path$/, "a slash inside a line is left alone");
  assert.equal(sanitize(s), s);
  // Character references and markup cannot rebuild a mention, a reference or a closing keyword.
  assert.equal(sanitize("&#64;kirk &commat;kirk &#35;1 Clos&#101;s #5"), "&amp;#64;kirk &amp;commat;kirk &amp;#35;1 Clos&amp;#101;s #5");
  for (const t of ["**Closes** #5", "Closes [#5](https://x)", "`fixes` #5", "Resolved: o/r#9"]) assert.match(sanitize(t), /^\W*refs\W/, t);
  assert.equal(sanitize("pnpm a && pnpm b, AT&T and R&D, a closed door"), "pnpm a && pnpm b, AT&T and R&D, a closed door");
  for (const t of ["\u00a0/approve", "\ufeff/merge", "\u2003/close", "\u3000 /lgtm", "\u2060/x", "\t\u202f/y"]) {
    assert.doesNotMatch(sanitize(t).trim(), /^\//, t);
    assert.equal(sanitize(sanitize(t)), sanitize(t));
  }
  assert.match(sanitize("x".repeat(70_000)), /\(cut at 60000 characters\)$/);
});

test("pr.md: the first line is the title, prefixed with the issue; the body is sanitised; the closing line is Pendulum's", () => {
  assert.deepEqual(parsePrText("\n# Add the thing\n\n## Acceptance\nCloses #5 <!-- hidden -->", 5), { title: "#5: Add the thing", body: "## Acceptance\nrefs #5 &lt;!-- hidden -->" });
  assert.equal(parsePrText("#5: already prefixed\nbody", 5).title, "#5: already prefixed");
  assert.equal(parsePrText("#55: another issue\nbody", 5).title, "#5: #55: another issue");
  assert.equal(parsePrText("  \n\n", 5), null);
  assert.equal(prFooter(5, false), "Closes #5");
  assert.equal(prFooter(5, true), "Refs #5");
  assert.equal(isSplitPart({ prs: [10, 12], remaining: 2 }, 12), true);
  assert.equal(isSplitPart({ prs: [10, 12], remaining: 0 }, 12), false, "the last part closes the issue");
  assert.equal(isSplitPart({ prs: [10, 12], remaining: 2 }, 10), false);
  assert.equal(isSplitPart(null, 12), false);
  assert.equal(MAX_PARTS, 6);
});

test("#798: a split part whose work stage ends on a Question records its part, so the review keeps `Refs #N` and adds no `Closes #N`; the last part closes", () => {
  // assetgrove#755: part 1 (PR #756) asked a Question with sounds left for part 2; no record had been written yet.
  const asked = exitFromOut({ "exit.json": JSON.stringify({ exit: "question", questions: ["Move the credits report to /3?"], part: { remaining: ["sounds", "batch into an atlas-pack target"] } }) });
  const part = partOnExit({ exit: "question", prNumber: 756, records: [asked], prior: null });
  assert.deepEqual(part, { prNumber: 756, remaining: 2 });
  const record = partRecordOf(null, part.prNumber, part.remaining);
  // The review stage on PR #756 reads that record: its publish keeps `Refs #755`, and its merge path adds no closing line.
  const splitPart = isSplitPart(record, 756);
  assert.equal(prFooter(755, splitPart), "Refs #755");
  assert.equal(closingToAdd({ issue: 755, splitPart, closes: [] }), null);
  // Part 2 (PR #760), the last, asks a Question too: the record says nothing is left, so its PR closes #755.
  const lastAsked = exitFromOut({ "exit.json": JSON.stringify({ exit: "question", questions: ["?"], part: { remaining: [] } }) });
  const last = partOnExit({ exit: "question", prNumber: 760, records: [lastAsked], prior: record });
  const lastRecord = partRecordOf(record, last.prNumber, last.remaining);
  assert.deepEqual(lastRecord, { prs: [756, 760], remaining: 0 });
  assert.equal(prFooter(755, isSplitPart(lastRecord, 760)), "Closes #755");
  assert.equal(closingToAdd({ issue: 755, splitPart: isSplitPart(lastRecord, 760), closes: [] }), "Closes #755");
});

test("replies.json: only the comments the pass was given, one reply each, bodies sanitised; anything else is dropped", () => {
  const text = JSON.stringify([{ id: 11, body: "Fixed in abc. @kirk" }, { id: 11, body: "second" }, { id: 99, body: "not given" }, { id: "12", body: "<!-- x -->" }, { id: 13, body: "  " }, "junk"]);
  assert.deepEqual(parseReplies(text, [11, 12, 13]), [{ id: 11, body: "Fixed in abc. @​kirk" }, { id: 12, body: "&lt;!-- x -->" }]);
  assert.deepEqual(parseReplies("not json", [11]), []);
  assert.deepEqual(parseReplies('{"id":11,"body":"x"}', [11]), []);
});

test("hand-off files: read only as regular files under the cap, never through a symlink or a FIFO; $PENDULUM_IN is written without following one", async () => {
  const root = mkdtempSync(join(tmpdir(), "pendulum-handoff-test-"));
  const env = { PATH: process.env.PATH };
  const dirs = await handoffDirs(env, root);
  assert.deepEqual(Object.keys(dirs.env), ["PENDULUM_IN", "PENDULUM_OUT"]);
  const secret = join(root, "secret");
  writeFileSync(secret, "a token");
  writeFileSync(join(dirs.out, "plan.md"), "## Goal\nplan text");
  symlinkSync(secret, join(dirs.out, "pr.md"));
  execFileSync("mkfifo", [join(dirs.out, "note.md")]);
  writeFileSync(join(dirs.out, "replies.json"), "x".repeat(FILE_CAP + 1));
  mkdirSync(join(dirs.out, "exit.json"));
  const { files, refused } = await readOut(dirs, env);
  assert.deepEqual(files, { "plan.md": "## Goal\nplan text" });
  assert.deepEqual(refused.sort(), ["exit.json (not a regular file)", "note.md (not a regular file)", "pr.md (a symlink)", `replies.json (over ${FILE_CAP} bytes)`]);
  // The out directory swapped for a symlink: nothing is read through it.
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "plan.md"), "planted");
  execFileSync("rm", ["-rf", dirs.out]);
  symlinkSync(elsewhere, dirs.out);
  assert.deepEqual((await readOut(dirs, env)).files, {});
  // $PENDULUM_IN is recreated each pass: a symlink planted where a file goes is removed with the directory, never written through.
  symlinkSync(secret, join(dirs.in, "issue.md"));
  await writeIn(dirs, inFiles({ issue: 7, issueTitle: "T", issueBody: "B", checks: [{ name: "required checks quality on abc1234", output: "boom" }], base: "abc" }), env);
  assert.equal(readFileSync(secret, "utf8"), "a token");
  assert.equal(readFileSync(join(dirs.in, "issue.md"), "utf8"), "# #7: T\n\nB\n");
  assert.equal(readFileSync(join(dirs.in, checkFile(0, "required checks quality on abc1234")), "utf8"), "boom");
  assert.deepEqual(readdirSync(dirs.in).sort(), ["base.txt", "checks", "decisions.md", "issue.md", "review-comments.json"]);
});

test("#634: a reviewer call starts with $PENDULUM_IN/decisions.md holding every trusted decision under its key, those its prompt cuts for length included", async () => {
  // Three decisions of 7,000 characters: the prompt's 12,000 show only the newest.
  const decisions = [1, 2, 3].map((n) => ({ author: "kirk", at: `2026-11-16T10:0${n}:00Z`, key: `comment:${n}`, body: `${n}`.repeat(7000) }));
  const read = reviewerIn({ issue: 7, issueTitle: "T", issueBody: "B", decisions })["decisions.md"];
  assert.deepEqual(decisions.filter((d) => read.includes(`(decision \`${d.key}\`)\n\n${d.body}\n`)).map((d) => d.key), ["comment:1", "comment:2", "comment:3"]);
  // The stage's hand-off writes them from the decisions it holds, before the reviewer runs.
  const order = [];
  await reviewerCall({ reviewer: async () => order.push("in") }, {}, async () => order.push("run"));
  assert.deepEqual(order, ["in", "run"]);
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "lib", "handoff.mjs"), "utf8");
  assert.match(src, /\n {4}reviewer: \(\) => writeIn\(dirs, reviewerIn\(\{ issue, issueTitle: issueData\.title, issueBody: issueData\.body, decisions \}\), env\),\n/);
  assert.match(src, /\n {4}set\(\{ decisions: d, reviewComments: c, prNumber: n \} = \{\}\) \{\n {6}if \(d\) decisions = d;/);
});
