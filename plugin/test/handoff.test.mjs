import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FILE_CAP, MAX_PARTS, PARTS_FILE, checkFile, closingVerdict, exitFromOut, handoffDirs, inFiles, parsePrText, parseReplies, planTicker, prFooter, readOut, reviewerIn, sanitize, writeIn } from "../scripts/lib/handoff.mjs";
import { partBrief, planProofsIn } from "../scripts/lib/ledger.mjs";
import { mergedPartsOf } from "../scripts/lib/reconcile.mjs";
import { proofFacts, unprovable } from "../scripts/lib/proofs.mjs";
import { asAgent, setAgent } from "../scripts/lib/proc.mjs";
import { liveActivity } from "../scripts/lib/session.mjs";
import { reviewerCall, splitPartBrief } from "../scripts/review.mjs";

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

test("pr.md: the first line is the title, as the harness wrote it; the body is sanitised; the closing line is Pendulum's", () => {
  assert.deepEqual(parsePrText("\n# Add the thing\n\n## Acceptance\nCloses #5 <!-- hidden -->"), { title: "Add the thing", body: "## Acceptance\nrefs #5 &lt;!-- hidden -->" });
  assert.equal(parsePrText("  \n\n"), null);
  assert.equal(prFooter(5, false), "Closes #5");
  assert.equal(prFooter(5, true), "Refs #5");
  assert.equal(MAX_PARTS, 6);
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
  assert.deepEqual(Object.keys(dirs.env), ["PENDULUM_IN", "PENDULUM_OUT", "PENDULUM_HANDOVER", "PENDULUM_LFS", "PENDULUM_CI"]);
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
  assert.deepEqual(readdirSync(dirs.in).sort(), ["acceptance.json", "base.txt", "checks", "decisions.md", "issue.md", "review-comments.json"]);
});

test("#1203: a plan.json one tool call writes is read as that call ends, with no clock: a proof reaching a host the sandbox denies stops the harness before its next call", async () => {
  const env = { PATH: process.env.PATH };
  const dirs = await handoffDirs(env, mkdtempSync(join(tmpdir(), "pendulum-tick-")));
  const facts = proofFacts({ validation: ["npm test"], ciChecks: [], withChecks: true, hosts: ["github.com"] });
  const entries = [{ id: "1", text: "A script reports each test file's seconds." }];
  const stop = new AbortController();
  // The worker's plan-time check on the tick (worker.mjs): an entry no stage here can prove stops the harness.
  const onPlan = (_md, planJson) => {
    if (unprovable(planProofsIn(planJson), entries, facts).length) stop.abort();
  };
  const tick = planTicker({ read: async () => (await readOut(dirs, env)).files });
  let read = null;
  const live = liveActivity(null, { harness: "claude", model: "claude-opus-5-5", tick: () => (read = tick(onPlan)) });
  const line = (e) => live.onLine(JSON.stringify(e));
  const call = (id, name, input) => line({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  call("w1", "Write", { file_path: join(dirs.out, "plan.json") });
  assert.equal(read, null, "a call's start reads nothing: what it writes is not there yet");
  writeFileSync(join(dirs.out, "plan.md"), "## Goal\nreport seconds");
  writeFileSync(join(dirs.out, "plan.json"), JSON.stringify({ items: [{ id: "i1", text: "add it", acceptance: ["1"], files: ["scripts/seconds.mjs"] }], proofs: [{ entry: "1", by: "stage", command: "node scripts/seconds.mjs", hosts: ["example.com"] }] }));
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w1", content: "written" }] } });
  await read;
  assert.equal(stop.signal.aborted, true, "stopped before the harness's first code call");
  // Codex: a sub-agent call's end reads too, as a command's does.
  let ticks = 0;
  const codex = liveActivity(null, { harness: "codex", model: "gpt-5.5", tick: () => ticks++ });
  codex.onLine(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "collab_tool_call" } }));
  assert.equal(ticks, 1, "a Codex sub-agent call ends a tool call");
});

test("#1731: a later part's worker and reviewer read each merged part's body, and the reviewer's brief names that file from the second part on", () => {
  const parts = [
    { number: 40, title: "Read orders", html_url: "https://github.com/o/r/pull/40", body: "## Undone\n\nThe export of cancelled orders follows in part 2." },
    { number: 41, title: "Export orders", html_url: "https://github.com/o/r/pull/41", body: "## Undone\n\nnone" },
  ];
  const worker = inFiles({ issue: 7, issueTitle: "T", issueBody: "B", parts })[PARTS_FILE];
  const reviewer = reviewerIn({ issue: 7, issueTitle: "T", issueBody: "B", parts })[PARTS_FILE];
  assert.equal(reviewer, worker);
  assert.deepEqual(parts.filter((p) => reviewer.includes(p.body)).map((p) => p.number), [40, 41]);
  assert.equal(reviewerIn({ issue: 7, issueTitle: "T", issueBody: "B" })[PARTS_FILE], undefined);
  const part = (number, last) => ({ number, last, claimed: [{ id: "i2", text: "x", acceptance: ["1"] }], deferred: [], left: last ? [] : ["i3"], open: last ? [] : [{ id: "i3", text: "y", acceptance: ["2"] }] });
  const named = (p) => splitPartBrief(p).includes(`$PENDULUM_IN/${PARTS_FILE}`);
  assert.deepEqual([named(part(1, false)), named(part(2, false)), named(part(3, true))], [false, true, true]);
  // After a restart no exit record follows a merged part: the ledger's booked PRs still count, so the last part is no part 1.
  const ledger = { items: [{ id: "i1", text: "x", acceptance: ["1"], pr: 40 }, { id: "i2", text: "y", acceptance: ["2"], pr: 41 }, { id: "i3", text: "z", acceptance: ["2"] }] };
  assert.deepEqual([mergedPartsOf([{ followed: 41 }], ledger), mergedPartsOf([{ followed: 41 }])], [[40, 41], [41]]);
  assert.equal(partBrief(ledger, ["i3"], { parts: mergedPartsOf([], ledger).length }).number, 3);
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
  assert.match(src, /\n {4}reviewer: \(\) => writeIn\(dirs, reviewerIn\(\{ issue, issueTitle: issueData\.title, issueBody: issueData\.body, decisions, earlier, ruleFiles, parts \}\), env\),\n/);
  assert.match(src, /\n {4}set\(\{ decisions: d, reviewComments: c, prNumber: n, earlier: e, ruleFiles: rf \} = \{\}\) \{\n {6}if \(d\) decisions = d;/);
});

test("closingVerdict: a PR read as closing nothing yet is GitHub's lag, not another issue to unlink", () => {
  assert.equal(closingVerdict("12", "12"), "exact");
  assert.equal(closingVerdict("", ""), "exact");
  assert.equal(closingVerdict("", "12"), "missing");
  assert.equal(closingVerdict("11,12", "12"), "other");
  assert.equal(closingVerdict("11", "12"), "other");
  assert.equal(closingVerdict("12", ""), "other");
  assert.equal(closingVerdict("o/r#3", "12"), "other");
  assert.equal(closingVerdict(null, "12"), "unread");
});

test("a runner's agent gets every hand-off directory's variable", async () => {
  const { env } = await handoffDirs({ PATH: process.env.PATH }, mkdtempSync(join(tmpdir(), "pendulum-handoff-test-")));
  setAgent({ user: "pendulum-agent", home: "/a", tmp: "/a/tmp", allow: new Set() });
  try {
    assert.deepEqual(asAgent("true", [], env)[2], env);
  } finally {
    setAgent(null);
  }
});
