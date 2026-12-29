// `pendulum status`'s now line (#925): each decision rule of status.mjs nowOf on GitHub's data as plain values. The
// "no run of a required check" rule is proven through the view's own reads (report.test.mjs, the status test).
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedCommand, blockedReasonOf, nowOf, nowText, progressNowOf, questionOf, sendBackOf } from "../scripts/lib/status.mjs";
import { progressBody, progressCard, stepOf } from "../scripts/lib/progress-card.mjs";
import { orderNote, overlapMarker, overlapOf } from "../scripts/lib/overlap.mjs";
import { WHOLE_ANSWER, blockMarker, rebaseCostMarker } from "../scripts/lib/logic.mjs";
import { baseWaitStep, endStep, questionComments, rebaseNotice } from "../scripts/lib/session.mjs";
import { cardEnd } from "../scripts/lib/finish-card.mjs";
import { heldOf, holdBody, holdRecord } from "../scripts/lib/cap-hold.mjs";

/** Issue 7's Question comment as applyExit posts it: its marker line, then its body. */
const questionComment = (o) => questionComments({ issue: 7, ...o }).map((c) => `${c.mark}\n${c.body}`)[0];

const ME = { login: "pendulum-dev", type: "User" };
const own = (c) => c.user === ME;
const at = (iso) => Date.parse(iso);
const SHA = "b".repeat(40);

test("running: the stage and the Now row of Pendulum's own newest progress comment, with the step's start", () => {
  const t0 = at("2026-12-10T06:09:00Z");
  const lines = [
    [t0 + 10_000, "install", { step: "setup" }],
    [t0 + 60_000, "pre-review-validation pass 1 (required checks)", { step: "ci", begin: true }],
    [t0 + 61_000, "waiting for required checks (quality) on d95e570", { step: "ci", sha: "d95e570", wait: true }],
  ];
  const card = progressCard({ stage: "review", issue: 535, started: t0, now: t0 + 300_000, lines, zone: "America/Los_Angeles", runId: "r1", spend: 0, parts: { running: true } });
  const body = `<!-- pendulum:535:progress:review:r1 -->\n${progressBody(card, "- the log")}\n<!-- pendulum:spend {"usd":0,"running":true} -->`;
  const comments = [{ user: ME, created_at: "2026-12-10T06:09:00Z", updated_at: "2026-12-10T06:14:00Z", html_url: "u1", body }, { user: { login: "stranger" }, created_at: "2026-12-10T06:20:00Z", html_url: "u2", body: "<!-- pendulum:535:progress:work:x -->\n| 1 PM<!-- 2026-12-10T06:20:00Z --> | **Now:** merging | running | — |" }];
  assert.deepEqual(nowOf({ state: "Running", progress: progressNowOf(comments, 535, own) }), { kind: "running", stage: "review", stageKind: "review", rebase: null, step: "waiting for CI on `d95e570` · 4 min", since: "2026-12-10T06:10:00Z", asOf: "2026-12-10T06:14:00Z", url: "u1", ended: null });
});

test("#1109 running: a send-back's rebase names itself, which rebase of the Objective it is and its send-back's count in the rebase_limit window", () => {
  const t0 = at("2026-12-12T19:50:00Z");
  const lines = [[t0 + 5_000, "harness claude attempt 1", { step: "work", attempt: 1, rebase: true }]];
  const card = progressCard({ stage: "work", rebase: true, issue: 954, started: t0, now: t0 + 60_000, lines, zone: "UTC", runId: "r7", spend: 0, parts: { running: true } });
  const progress = (n, body, time) => ({ user: ME, created_at: time, updated_at: time, html_url: `p${n}`, body: `<!-- pendulum:954:progress:work:r${n} -->\n${body}` });
  // Two rebase stages ended before it, each with its rebase line; the running one has none yet.
  const ended = [1, 2].map((n) => progress(n, `ended\n${rebaseCostMarker({ usd: 1, conflict: true })}`, `2026-12-12T1${n}:00:00Z`));
  const comments = [...ended, progress(3, `${progressBody(card, "- the log")}\n<!-- pendulum:spend {"usd":0,"running":true} -->`, "2026-12-12T19:51:00Z")];
  const p = progressNowOf(comments, 954, own);
  assert.deepEqual([p.kind, p.rebase], ["rebase", { number: 3 }]);
  // Its PR's send-back notice records which send-back of the window it is; a stranger's paste of it does not count.
  const pr = { number: 1043, head: { sha: SHA }, base: { ref: "main" }, mergeable_state: "dirty" };
  const notices = [{ user: ME, created_at: "2026-12-12T19:49:00Z", body: rebaseNotice(954, pr, 2, 5) }, { user: { login: "stranger" }, created_at: "2026-12-12T19:55:00Z", body: rebaseNotice(954, pr, 0, 50) }];
  const sendBack = sendBackOf(notices, 954, own);
  assert.deepEqual(sendBack, { n: 3, limit: 5 });
  const now = nowOf({ state: "Running", progress: p, sendBack });
  assert.deepEqual([now.stageKind, now.rebase], ["rebase", { number: 3, sendBack: { n: 3, limit: 5 } }]);
});

test("#1847: the validation step and review status keep the outside red and its siblings", () => {
  const wait = { commands: true, outside: true, shared: [41, 42], jobs: ["npm test"], branch: "main", sha: SHA };
  const step = stepOf({ step: "commands", red: "base", ...baseWaitStep(wait) }, 0);
  const now = nowOf({ state: "In review", number: 1, pr: { number: 2 }, baseWait: { wait } });
  assert.deepEqual([step.waitOutside, step.waitShared, now.outside, now.shared], [true, wait.shared, true, wait.shared]);
});

test("waiting on a required check: its name, the head and the oldest pending required run's start", () => {
  const checks = [
    { name: "lint", status: "in_progress", started_at: "2026-12-10T06:00:00Z" },
    { name: "quality", status: "queued", started_at: "2026-12-10T06:05:00Z" },
    { name: "tests", status: "completed", conclusion: "success", started_at: "2026-12-10T06:01:00Z" },
  ];
  assert.deepEqual(nowOf({ state: "In review", number: 929, wait: null, pr: { number: 940, sha: SHA }, required: ["quality", "tests"], checks }), { kind: "check-waiting", check: "quality", sha: SHA, since: "2026-12-10T06:05:00Z", reported: true, pr: 940 });
});

test("waiting on another Objective: the sibling ahead in the merge order, its PR and the wait's kind, from Pendulum's own overlap note", () => {
  const note = orderNote({ issue: 911, prNumber: 915, head: SHA, hold: { on: 902, pr: 905, why: "conflict", files: ["a.mjs"] }, now: at("2026-12-09T20:00:00Z") });
  const comments = [{ user: ME, html_url: "n1", body: `${overlapMarker(911, note.kind)}\n${note.text}` }];
  const now = nowOf({ state: "In review", number: 911, wait: overlapOf(comments, 911, own) });
  assert.deepEqual([now.kind, now.issues, now.wait, now.on, now.since, now.url], ["waiting-on", ["#902"], "mergewait", 905, "2026-12-09T20:00:00Z", "n1"]);
});

test("queued: an open dependency holds it, else max_concurrent when the repository's Running ones fill it", () => {
  assert.deepEqual(nowOf({ state: "Queued", blockers: ["#902"], running: 0, max: 3 }), { kind: "waiting-on", issue: "#902", issues: ["#902"], why: "a dependency (blocked by) is open", since: null, url: null });
  // #1729: built ahead on its blocker's PR, its own draft PR waits for that blocker, whatever its checks say.
  assert.deepEqual(nowOf({ state: "In review", builtAhead: true, blockers: ["#902"], pr: { number: 910, url: "p1", sha: "a".repeat(40) } }), { kind: "waiting-on", issue: "#902", issues: ["#902"], why: "it is built ahead on that issue's pull request; its own draft PR waits for it to close", since: null, url: "p1" });
  assert.deepEqual(nowOf({ state: "Queued", blockers: [], running: 3, max: 3 }), { kind: "queued", holds: "max_concurrent", running: 3, max: 3 });
});

test("queued: the dispatcher's daily_usd hold note says what holds a ready Objective; with none, nothing does", () => {
  const rec = holdRecord({ spent: 165.05, limit: 100, since: Date.parse("2026-12-15T23:25:00Z"), now: Date.parse("2026-12-15T23:25:00Z") });
  const held = heldOf([{ id: 3, user: ME, html_url: "h1", body: holdBody(19, rec) }], 19, own);
  const now = nowOf({ state: "Queued", number: 19, blockers: [], running: 0, max: 3, held });
  assert.deepEqual([now.kind, now.holds, now.held.until, now.held.limit, now.held.spend, now.held.url], ["queued", "daily_usd", "2026-12-16T00:00:00.000Z", 100, rec.spend, "h1"]);
  assert.deepEqual(nowOf({ state: "Queued", number: 19, blockers: [], running: 0, max: 3, held: heldOf([], 19, own) }), { kind: "queued", holds: null, running: 0, max: 3 });
});

test("question: the newest notice of Pendulum's own, its words after the operator's mention, and where it is answered", () => {
  const body = questionComment({ runId: "r9", at: "@operator ", stage: "work", reason: "which locale is the default?", pr: { number: 8 } });
  const comments = [{ user: ME, html_url: "q1", created_at: "2026-12-10T07:00:00Z", body }];
  const q = nowOf({ state: "Question", question: questionOf(comments, 7, own, "2026-12-10T06:59:00Z") });
  assert.deepEqual([q.kind, q.stage, q.text.startsWith("which locale is the default?"), q.form, q.url], ["question", "work", true, "pr", "q1"]);
});

test("#1780: whether a project is done is answered by closing its issue, in the status line as on both cards", () => {
  const body = questionComment({ runId: "r9", stage: "work", reason: "Is this project done?", askOnIssue: true, whole: true });
  const now = nowOf({ state: "Question", question: questionOf([{ user: ME, html_url: "q1", created_at: "2026-12-10T07:00:00Z", body }], 7, own, "2026-12-10T06:59:00Z") });
  assert.deepEqual([now.whole, nowText({ number: 7, now }).includes(WHOLE_ANSWER)], [true, true]);
  const step = endStep({ issue: 7, exit: "question", reason: "Is this project done?", applied: { exit: "question", pr: null, askOnIssue: true, whole: true } });
  assert.deepEqual([step.whole, cardEnd({ exit: "question", form: "issue", whole: true }).whole, cardEnd({ exit: "question", form: "issue" }).whole], [true, true, undefined]);
});

test("question: an earlier Question's notice, from before the label went on again, never stands in for the current one", () => {
  const body = questionComment({ runId: "r1", stage: "work", reason: "which port?" });
  assert.equal(questionOf([{ user: ME, html_url: "q0", created_at: "2026-12-10T05:00:00Z", body }], 7, own, "2026-12-10T06:00:00Z"), null);
});

test("a fact GitHub refused is unknown, with why, never a guess", () => {
  assert.deepEqual(nowOf({ state: "In review", number: 3, wait: null, pr: { number: 4, sha: SHA }, required: ["test"], checks: { unknown: "check-runs unreadable (HTTP 403)" } }), { kind: "unknown", why: "the checks on bbbbbbb: check-runs unreadable (HTTP 403)" });
});

test("#962: a Blocked notice's stage and reason are its record's, whatever its line says", () => {
  const body = `<!-- pendulum:7:blocked:work:r1 -->\nStopped in work, reworded.\n${blockMarker("work", 8, { stage: "work", reason: "validation red after Pendulum's second pass", next: "work" })}`;
  assert.deepEqual(blockedReasonOf([{ user: ME, html_url: "b1", created_at: "2026-12-10T06:00:00Z", body }], 7, own), { stage: "work", cause: "work", text: "validation red after Pendulum's second pass", next: "work", url: "b1", at: "2026-12-10T06:00:00Z" });
});

test("a Blocked row names the command that resumes it, unless its notice says no resume gets past the Block", () => {
  const notice = (next) => blockedReasonOf([{ user: ME, html_url: "b1", body: `<!-- pendulum:7:blocked:work:r1 -->\n${blockMarker("pendulum", null, { stage: "work", reason: "x", next })}` }], 7, own);
  assert.equal(blockedCommand(notice("resume"), 7, "acme/app"), "pendulum resume 7 --repo acme/app");
  assert.equal(blockedCommand(null, 7, "acme/app"), "pendulum resume 7 --repo acme/app", "unread: resume reads the notice itself");
  assert.deepEqual([blockedCommand(notice("replan"), 7, "acme/app"), blockedCommand(notice("none"), 7, "acme/app")], ["pendulum restart 7 --repo acme/app --check", null]);
});

test("#962: a running stage's step and its start are its Now row's record, with no table to read them from", () => {
  const t0 = at("2026-12-10T06:09:00Z");
  const lines = [
    [t0 + 60_000, "pre-review-validation pass 1 (required checks)", { step: "ci", begin: true }],
    [t0 + 61_000, "waiting for required checks (quality) on d95e570", { step: "ci", sha: "d95e570", wait: true }],
  ];
  const card = progressCard({ stage: "review", issue: 535, started: t0, now: t0 + 300_000, lines, zone: "America/Los_Angeles", runId: "r1", spend: 0, parts: { running: true }, table: false });
  const p = progressNowOf([{ user: ME, html_url: "u1", body: `<!-- pendulum:535:progress:review:r1 -->\n${progressBody(card, "- the log")}` }], 535, own);
  assert.deepEqual([p.step, p.since], ["waiting for CI on `d95e570` · 4 min", "2026-12-10T06:10:00Z"]);
});

test("#962: a Question notice's stage and question are its record's, whatever its line says", () => {
  const notice = questionComment({ runId: "r2", stage: "review", reason: "which port?" }).replace("Question (review):", "Asked in review:");
  const comments = [{ user: ME, html_url: "q2", created_at: "2026-12-10T07:00:00Z", body: notice }];
  const q = questionOf(comments, 7, own, "2026-12-10T06:59:00Z");
  assert.deepEqual([q.stage, q.text], ["review", "which port?"]);
});
