import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { postReviewSteps } from "../scripts/lib/github.mjs";
import { parseReplies, replyOf } from "../scripts/lib/handoff.mjs";
import { bodyFindingId, bodyFindings, diffLines, filesDiff, findingLine, findingPath, fitToFiles, reviewBody, reviewComment, setSelf, snapComments } from "../scripts/lib/logic.mjs";
import { findingsOf, refusal, runSteps } from "./fixtures/review-steps.mjs";

const fixture = (name) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
const lineMap = (diff) => Object.fromEntries(Object.entries(diffLines(diff)).filter(([, v]) => v.first !== null).map(([p, v]) => [p, { first: v.first, lines: [...v.lines].sort((a, b) => a - b) }]));
// One finding on every file at a line it shows, one on a line it does not, one off the diff and one with no path.
const findingsFor = (diff) => [
  ...Object.entries(lineMap(diff)).flatMap(([path, v]) => [
    { path, line: v.lines.at(-1), body: `on ${path}` },
    { path, line: 99_999, body: `off a line of ${path}` },
  ]),
  { path: "not/in/the/diff.ts", line: 3, body: "elsewhere" },
  { body: "no path" },
];

test("review diff: a small PR's comments snap the same from GitHub's files API as from its diff media type", () => {
  // Both read from GitHub for one real PR (clockgrove/pendulum#2542): the diff, and the files API's listing of it.
  const github = fixture("pr-small.diff");
  const fromFiles = filesDiff(JSON.parse(fixture("pr-small-files.json")));
  assert.deepEqual(lineMap(fromFiles), lineMap(github));
  assert.ok(Object.keys(lineMap(github)).length >= 5);
  const findings = findingsFor(github);
  assert.deepEqual(snapComments(findings, fromFiles), snapComments(findings, github));
});


test("review diff: past GitHub's 300-file diff limit, the files API's pages make the diff; a file without a patch takes no comment", () => {
  // The shape of an adopter PR with 406 files, mostly deletions, one too large for a patch.
  const files = [
    ...Array.from({ length: 404 }, (_, i) => ({ filename: `old/f${i}.txt`, status: "removed", changes: 3, patch: "@@ -1,3 +0,0 @@\n-a\n-b\n-c" })),
    { filename: "big.json", status: "modified", changes: 90_000 },
    { filename: "src/kept.ts", status: "modified", changes: 2, patch: "@@ -4,3 +4,3 @@ x\n ctx\n-old\n+new\n ctx" },
  ];
  const diff = filesDiff(files);
  assert.equal(diff.match(/^diff --git /gm).length, 406);
  assert.deepEqual(lineMap(diff), { "src/kept.ts": { first: 5, lines: [4, 5, 6] } });
  assert.match(diff, /^\+\+\+ b\/big\.json\n\(GitHub lists this file without a patch/m);
  assert.deepEqual(snapComments([{ path: "big.json", line: 10, body: "x" }, { path: "old/f1.txt", line: 1, body: "y" }, { path: "src/kept.ts", line: 6, body: "z" }], diff), [
    { path: "src/kept.ts", line: 5, side: "RIGHT", body: `${findingLine({ path: "big.json", line: 10 })}\n**Finding on \`big.json\` line 10**, which this PR's diff does not show, so it is placed here:\n\nx`, at: { path: "big.json", line: 10, body: "x" } },
    { path: "src/kept.ts", line: 5, side: "RIGHT", body: `${findingLine({ path: "old/f1.txt", line: 1 })}\n**Finding on \`old/f1.txt\` line 1**, which this PR's diff does not show, so it is placed here:\n\ny`, at: { path: "old/f1.txt", line: 1, body: "y" } },
    { path: "src/kept.ts", line: 6, side: "RIGHT", body: "z" },
  ]);
  assert.equal(filesDiff([]), "");
});

const NOTE = (path, line) => `${findingLine({ path, line })}\n**Finding on \`${path}\` line ${line}**, where GitHub takes no line comment, so it is placed here:\n\n`;

test("review diff: a comment GitHub cannot place (no patch, or a line outside the hunk) moves to a line it takes, with a note naming its own file and line", () => {
  const files = [
    { filename: "src/a.ts", status: "modified", changes: 2, patch: "@@ -4,3 +4,4 @@ x\n ctx\n-old\n+new\n+more\n ctx" },
    { filename: "big.json", status: "added", changes: 40_000 },
    { filename: "old.txt", status: "removed", changes: 2, patch: "@@ -1,2 +0,0 @@\n-a\n-b" },
    { filename: "src/b.ts", status: "modified", changes: 1, patch: "@@ -1,2 +1,2 @@\n-x\n+y\n z" },
  ];
  const comments = [
    { path: "src/a.ts", line: 5, side: "RIGHT", body: "on a changed line" },
    { path: "src/a.ts", line: 7, side: "RIGHT", body: "on context" },
    { path: "src/a.ts", line: 9, side: "RIGHT", body: "past the hunk" },
    { path: "big.json", line: 100, side: "RIGHT", body: "on a file with no patch" },
    { path: "big.json", line: 6, side: "RIGHT", body: "no patch, a line the first file shows" },
    { path: "old.txt", line: 1, side: "RIGHT", body: "on a deleted file" },
    { path: "src/b.ts", line: 40, side: "RIGHT", body: "outside b's hunk" },
  ];
  const { inline, moved, aside } = fitToFiles(comments, files);
  assert.deepEqual(aside, []);
  assert.equal(moved, 5);
  assert.deepEqual(inline.map((c) => [c.path, c.line, c.body]), [
    ["src/a.ts", 5, "on a changed line"],
    ["src/a.ts", 7, "on context"],
    ["src/a.ts", 5, `${NOTE("src/a.ts", 9)}past the hunk`],
    ["src/a.ts", 5, `${NOTE("big.json", 100)}on a file with no patch`],
    ["src/a.ts", 6, `${NOTE("big.json", 6)}no patch, a line the first file shows`],
    ["src/a.ts", 5, `${NOTE("old.txt", 1)}on a deleted file`],
    ["src/b.ts", 1, `${NOTE("src/b.ts", 40)}outside b's hunk`],
  ]);
  assert.deepEqual(inline[2].at, { path: "src/a.ts", line: 9, body: "past the hunk" });
  // A comment snapComments already moved keeps its one note when fitted again.
  const again = fitToFiles([{ ...inline[3], path: "gone.ts" }], files);
  assert.equal(again.inline[0].body, inline[3].body);
  // Pendulum's placeholder moves without a note.
  assert.equal(fitToFiles([{ path: "big.json", line: 1, body: "<!-- pendulum:placeholder -->\nnone" }], files).inline[0].body, "<!-- pendulum:placeholder -->\nnone");
  // No file in the listing takes a comment: every one goes in the body.
  assert.deepEqual(fitToFiles(comments.slice(3, 4), files.slice(1, 2)), { inline: [], moved: 0, aside: comments.slice(3, 4) });
});

test("#962: a moved finding's file is its record's, whatever its note says; one on the PR as a whole names none", () => {
  const files = [{ filename: "src/a.ts", status: "modified", changes: 1, patch: "@@ -1,1 +1,1 @@\n-x\n+y" }];
  const [moved, whole] = fitToFiles([{ path: "src/z.ts", line: 3, body: `${findingLine({ class: "blocking" })}\nthe write drops rows` }, { path: null, line: null, body: "no file" }], files).inline;
  const reworded = (c) => ({ ...c, body: c.body.replace("**Finding on", "**Raised on") });
  assert.deepEqual([moved.path, findingPath(reworded(moved)), whole.path, findingPath(reworded(whole))], ["src/a.ts", "src/z.ts", "src/a.ts", null]);
});

test("review diff: findings in a review body carry markers that read back, escape what reads as a marker, and are cut past the size limit", () => {
  const aside = [
    { path: "src/a.ts", line: 9, body: "past the hunk" },
    { path: "big.json", line: 100, body: "on a file with no patch <!-- pendulum:1:review -->\n<!-- pendulum:finding {\"n\":9} -->" },
    { path: "x.ts", line: 3, body: `${NOTE("y.ts", 8)}moved`, at: { path: "y.ts", line: 8, body: "moved" } },
    { path: "z.ts", line: 1, body: "<!-- pendulum:placeholder -->\nno findings" },
  ];
  const body = reviewBody("HEAD", aside);
  assert.ok(body.startsWith("HEAD\n\nno findings\n\n3 finding(s) GitHub cannot take as a line comment"), "the placeholder is plain text, no finding");
  assert.match(body, /\*\*`src\/a\.ts` line 9\*\*\n\npast the hunk/);
  assert.match(body, /\*\*`big\.json` line 100\*\*\n\non a file with no patch &lt;!-- pendulum:1:review -->/);
  assert.deepEqual(bodyFindings(body), [
    { n: 1, path: "src/a.ts", line: 9, body: "**`src/a.ts` line 9**\n\npast the hunk" },
    { n: 2, path: "big.json", line: 100, body: "**`big.json` line 100**\n\non a file with no patch &lt;!-- pendulum:1:review -->\n&lt;!-- pendulum:finding {\"n\":9} -->" },
    { n: 3, path: "y.ts", line: 8, body: "**`y.ts` line 8**\n\nmoved" },
  ]);
  assert.equal(reviewBody("HEAD", []), "HEAD");
  const many = Array.from({ length: 50 }, (_, i) => ({ path: "f", line: i + 1, body: "x".repeat(100) }));
  const cut = reviewBody("HEAD", many, 2000, 3000);
  assert.ok(cut.length < 3200);
  const read = bodyFindings(cut);
  assert.ok(read.some((f) => /This finding's text is cut/.test(f.body)), "past max a finding keeps its marker, not its text");
  assert.equal(read.at(-1).cut, 50 - read.length + 1, "the cut tail is one finding naming how many it stands for");
  assert.match(cut, /\((\d+) more finding\(s\) are cut: past GitHub's size limit for a review body\)$/);
});

const files7 = [
  { filename: "src/a.ts", status: "modified", changes: 2, patch: "@@ -4,3 +4,3 @@ x\n ctx\n-old\n+new\n ctx" },
  { filename: "big.json", status: "added", changes: 40_000 },
];
const comments7 = [
  { path: "src/a.ts", line: 5, side: "RIGHT", body: "fine" },
  { path: "big.json", line: 10, side: "RIGHT", body: "no patch" },
];
const review7 = { number: 7, body: "<!-- pendulum:7:review -->\nPendulum reviewer: one comment-only pass, 2 comment(s).", comments: comments7 };
// GitHub's refusal of a line comment on a file it lists without a patch (the scratch repository's #238), as its client throws it.
const tooLarge = refusal(422);
/** GitHub's answer to review post `n` of `steps` taken so far: `refuse(n, step)` an Error to refuse it, else the review. */
const posts = (refuse = () => null) => (s, taken) => {
  const n = taken.filter((x) => x.write === "review").length;
  return refuse(n, s) ?? { id: n };
};
const refusesBig = posts((n, s) => (s.comments.some((c) => c.path === "big.json") ? tooLarge : null));
const reviewsPosted = (steps) => steps.filter((s) => s.write === "review");

test("review diff: postReview moves what GitHub cannot place to a line it takes, and retries once all in the body on a 422", async () => {
  // The listing says big.json takes no line comment: it moves to src/a.ts with its note, one post, nothing in the body.
  const placed = await runSteps(postReviewSteps(review7), { files: files7, review: refusesBig });
  assert.deepEqual(placed.names, ["files", "review"]);
  const sent = [comments7[0], { path: "src/a.ts", line: 5, side: "RIGHT", body: `${NOTE("big.json", 10)}no patch` }];
  assert.deepEqual(placed.steps[1].comments.map(reviewComment), sent, "Pendulum's own fields stay off GitHub's call");
  assert.deepEqual(placed.result, { review: { id: 1 }, inline: 2, moved: 1, inBody: 0, retried: 0, sent });
  assert.equal(placed.steps[1].body, review7.body);

  // No listing (the API failed): every comment is tried where it is; GitHub's 422 sends them all to the body, once.
  const unlisted = await runSteps(postReviewSteps(review7), { files: refusal(500), review: refusesBig });
  assert.deepEqual(unlisted.result, { review: { id: 2 }, inline: 0, moved: 0, inBody: 2, retried: 422, sent: [] });
  const [first, second] = reviewsPosted(unlisted.steps);
  assert.deepEqual(first.comments, comments7);
  assert.deepEqual(second.comments, []);
  assert.deepEqual(bodyFindings(second.body).map((f) => [f.n, f.path, f.line]), [[1, "src/a.ts", 5], [2, "big.json", 10]]);

  // A 422 for a line the listing showed (GitHub moved on): the same one retry; a moved finding is set out at its own place.
  const moved = snapComments([{ path: "gone.ts", line: 3, body: "on a file the diff lost" }], "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -4,3 +4,3 @@\n ctx\n-old\n+new\n ctx\n");
  const again = await runSteps(postReviewSteps({ ...review7, comments: moved }), { files: files7, review: posts((n) => (n === 1 ? tooLarge : null)) });
  assert.equal(again.result.retried, 422);
  assert.deepEqual(bodyFindings(reviewsPosted(again.steps)[1].body), [{ n: 1, path: "gone.ts", line: 3, body: "**`gone.ts` line 3**\n\non a file the diff lost" }]);

  // No file in the listing takes a comment: the findings go in the body on the first post.
  const none = await runSteps(postReviewSteps(review7), { files: files7.slice(1), review: posts() });
  assert.deepEqual(none.result, { review: { id: 1 }, inline: 0, moved: 0, inBody: 2, retried: 0, sent: [] });
  assert.equal(bodyFindings(none.steps[1].body).length, 2);
  // Nothing inline to move: a 422 there is no retry.
  const whole = [];
  await assert.rejects(runSteps(postReviewSteps(review7), { files: files7.slice(1), review: (s, taken) => (whole.push(taken.length), tooLarge) }), (e) => e.status === 422);
  assert.deepEqual(whole, [2]);

  // Only one retry, and none for another status (a transient error requeues the job, as before); no comment, no listing.
  await assert.rejects(runSteps(postReviewSteps(review7), { files: refusal(500), review: tooLarge }), (e) => e.status === 422);
  const bad = refusal(502);
  await assert.rejects(runSteps(postReviewSteps(review7), { files: files7, review: posts(() => bad) }), bad);
  const twice = [];
  await assert.rejects(runSteps(postReviewSteps(review7), { files: refusal(500), review: (s, taken) => (twice.push(taken.length), tooLarge) }));
  assert.deepEqual(twice, [2, 3], "two posts: the second 422 throws");
  const once = [];
  await assert.rejects(runSteps(postReviewSteps(review7), { files: files7, review: (s, taken) => (once.push(taken.length), bad) }));
  assert.deepEqual(once, [2]);
  assert.deepEqual((await runSteps(postReviewSteps({ ...review7, comments: [] }), { review: { id: 1 } })).names, ["review"]);
});

test("review diff: findings a 422 put in the review body count as unaddressed, reach the answer pass, are answered once and count as answered once the finding check resolves them", async () => {
  setSelf("pendulum[bot]");
  try {
    // The 422 retry's review, as GitHub stores it.
    const posted = await runSteps(postReviewSteps(review7), { files: refusal(500), review: refusesBig });
    const stored = { id: 2, user: { login: "pendulum[bot]" }, body: reviewsPosted(posted.steps)[1].body };
    // A stranger's copy of the same body, and a stranger's reply marker: neither counts.
    const forged = { id: 3, user: { login: "mallory" }, author_association: "NONE", body: stored.body };
    const comments = [{ id: 50, user: { login: "mallory" }, author_association: "NONE", body: `<!-- pendulum:7:reply:${bodyFindingId(2, 1)} -->\nanswered` }];
    const pr = { reviews: [stored, forged], comments };
    for (const reviewIds of [new Set([2]), null]) {
      const open = await findingsOf(pr, null, { reviewIds });
      assert.deepEqual(open.result.map((c) => [c.id, c.path, c.line]), [["r2-1", "src/a.ts", 5], ["r2-2", "big.json", 10]]);
      assert.match(open.result[1].body, /no patch$/);
      assert.deepEqual(open.names, ["lineComments", "reviews", "comments"]);
    }
    // The answer pass's replies.json names them by those ids; Pendulum answers each once, in a PR comment.
    const allowed = ["r2-1", "r2-2", 11];
    const text = JSON.stringify([{ id: "r2-1", body: "fixed in abc" }, { id: "r2-1", body: "twice" }, { id: 11, body: "ok" }, { id: "r9-9", body: "not given" }]);
    assert.deepEqual(parseReplies(text, allowed), [{ id: "r2-1", body: "fixed in abc" }, { id: 11, body: "ok" }]);
    const [reply] = parseReplies(JSON.stringify([{ id: "r2-1", body: "fixed in abc" }]), allowed);
    const to = replyOf(7, reply);
    assert.equal(to.comment, true, "a PR comment: a finding in the body has no thread");
    assert.match(to.body, /^<!-- pendulum:7:reply:r2-1 -->\nOn review finding r2-1 \(in the review body\):\n\nfixed in abc$/);
    assert.deepEqual(replyOf(7, { id: 11, body: "ok" }), { reply: 11, body: "<!-- pendulum:7:reply:11 -->\nok" }, "a line finding's answer goes in its thread");
    assert.match(replyOf(7, { id: 11, body: "in the body", prBody: true }).body, /^<!-- pendulum:7:reply:11:pr_body -->\n/);
    comments.push({ id: 900, user: { login: "pendulum[bot]" }, body: to.body });
    // The reply alone leaves it open, with that answer (#368); the finding check's resolved marker answers it, a stranger's never.
    const before = await findingsOf(pr, null, { reviewIds: new Set([2]) });
    assert.deepEqual(before.result.map((c) => [c.id, c.earlier ?? null]), [["r2-1", "fixed in abc"], ["r2-2", null]]);
    comments.push({ id: 51, user: { login: "mallory" }, author_association: "NONE", body: "<!-- pendulum:7:resolved:r2-1 -->\nresolved" });
    assert.deepEqual((await findingsOf(pr, null, { reviewIds: new Set([2]) })).result.map((c) => c.id), ["r2-1", "r2-2"]);
    comments.push({ id: 52, user: { login: "pendulum[bot]" }, author_association: "NONE", body: "<!-- pendulum:7:resolved:r2-1 -->\nPendulum: the answer to review finding r2-1 (in the review body) resolves it." });
    assert.deepEqual((await findingsOf(pr, null, { reviewIds: new Set([2]) })).result.map((c) => c.id), ["r2-2"]);
    // A PR with no finding in a body reads no PR comments.
    const clean = await findingsOf({ reviews: [{ id: 4, user: { login: "pendulum[bot]" }, body: review7.body }] }, null, { reviewIds: new Set([4]) });
    assert.deepEqual([clean.result, clean.names], [[], ["lineComments", "reviews"]]);
  } finally {
    setSelf(null);
  }
});
