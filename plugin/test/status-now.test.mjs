// `pendulum status`'s now line (#925): each decision rule of status.mjs nowOf on GitHub's data as plain values. The
// "no run of a required check" rule is proven through the view's own reads (report.test.mjs, the status test).
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedReasonOf, nowOf, nowText, progressNowOf, questionOf } from "../scripts/lib/status.mjs";
import { progressBody, progressCard } from "../scripts/lib/progress-card.mjs";
import { overlapMarker, overlapOf } from "../scripts/lib/overlap.mjs";
import { blockMarker, questionMarker } from "../scripts/lib/logic.mjs";
import { questionNotice } from "../scripts/lib/session.mjs";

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
  assert.deepEqual(nowOf({ state: "Running", progress: progressNowOf(comments, 535, own) }), { kind: "running", stage: "review", step: "waiting for CI on `d95e570` · 4 min", since: "2026-12-10T06:10:00Z", asOf: "2026-12-10T06:14:00Z", url: "u1", ended: null });
});

test("waiting on a required check: its name, the head and the oldest pending required run's start", () => {
  const checks = [
    { name: "lint", status: "in_progress", started_at: "2026-12-10T06:00:00Z" },
    { name: "quality", status: "queued", started_at: "2026-12-10T06:05:00Z" },
    { name: "tests", status: "completed", conclusion: "success", started_at: "2026-12-10T06:01:00Z" },
  ];
  assert.deepEqual(nowOf({ state: "In review", number: 929, wait: null, pr: { number: 940, sha: SHA }, required: ["quality", "tests"], checks }), { kind: "check-waiting", check: "quality", sha: SHA, since: "2026-12-10T06:05:00Z", reported: true, pr: 940 });
});

test("waiting on another Objective: the sibling and why, from Pendulum's own overlap note", () => {
  const since = at("2026-12-09T20:00:00Z") / 1000;
  const comments = [{ user: ME, html_url: "n1", body: `${overlapMarker(911, `waits-902-${since}`)}\nPendulum: PR #915 is ready, and its review waits for #902 to merge.` }];
  assert.deepEqual(nowOf({ state: "In review", number: 911, wait: overlapOf(comments, 911, own) }), { kind: "waiting-on", issue: "#902", issues: ["#902"], why: "its review waits for #902 to merge (Pendulum's overlap note)", since: "2026-12-09T20:00:00Z", url: "n1" });
});

test("queued: an open dependency holds it, else max_concurrent when the repository's Running ones fill it", () => {
  assert.deepEqual(nowOf({ state: "Queued", blockers: ["#902"], running: 0, max: 3 }), { kind: "waiting-on", issue: "#902", issues: ["#902"], why: "a dependency (blocked by) is open", since: null, url: null });
  assert.deepEqual(nowOf({ state: "Queued", blockers: [], running: 3, max: 3 }), { kind: "queued", holds: "max_concurrent", running: 3, max: 3 });
});

test("question: the newest notice of Pendulum's own, its words after the operator's mention, and where it is answered", () => {
  const body = `${questionMarker(7, { stage: "work", runId: "r9", form: "pr" })}\n${questionNotice({ at: "@operator ", stage: "work", reason: "which locale is the default?", pr: { number: 8 } })}`;
  const comments = [{ user: ME, html_url: "q1", created_at: "2026-12-10T07:00:00Z", body }];
  const q = nowOf({ state: "Question", question: questionOf(comments, 7, own, "2026-12-10T06:59:00Z") });
  assert.deepEqual([q.kind, q.stage, q.text.startsWith("which locale is the default?"), q.form, q.url], ["question", "work", true, "pr", "q1"]);
});

test("question: an earlier Question's notice, from before the label went on again, never stands in for the current one", () => {
  const body = `${questionMarker(7, { stage: "work", runId: "r1", form: "issue" })}\n${questionNotice({ stage: "work", reason: "which port?" })}`;
  assert.equal(questionOf([{ user: ME, html_url: "q0", created_at: "2026-12-10T05:00:00Z", body }], 7, own, "2026-12-10T06:00:00Z"), null);
});

test("a fact GitHub refused is unknown, with why, never a guess", () => {
  assert.deepEqual(nowOf({ state: "In review", number: 3, wait: null, pr: { number: 4, sha: SHA }, required: ["test"], checks: { unknown: "check-runs unreadable (HTTP 403)" } }), { kind: "unknown", why: "the checks on bbbbbbb: check-runs unreadable (HTTP 403)" });
});

test("#962: a Blocked notice's stage and reason are its record's, whatever its line says", () => {
  const body = `<!-- pendulum:7:blocked:work:r1 -->\nStopped in work, reworded.\n${blockMarker("work", 8, { stage: "work", reason: "validation red after Pendulum's second pass" })}`;
  assert.deepEqual(blockedReasonOf([{ user: ME, html_url: "b1", body }], 7, own), { stage: "work", cause: "work", text: "validation red after Pendulum's second pass", url: "b1" });
});

test("#962: a Blocked notice from before its record held the stage and reason still counts, with its cause and link", () => {
  const body = `<!-- pendulum:7:blocked:work:r0 -->\n@dev Blocked (work): validation red.\n<!-- pendulum:block {"cause":"work"} -->`;
  const reason = blockedReasonOf([{ user: ME, html_url: "b0", body }], 7, own);
  assert.deepEqual(reason, { stage: null, cause: "work", text: null, url: "b0" });
  assert.equal(nowText({ now: { kind: "blocked" }, blockedReason: reason }), "Blocked (cause work): its reason is in the notice (b0)");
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
  const notice = questionNotice({ stage: "review", reason: "which port?" }).replace("Question (review):", "Asked in review:");
  const comments = [{ user: ME, html_url: "q2", created_at: "2026-12-10T07:00:00Z", body: `${questionMarker(7, { stage: "review", runId: "r2", form: "issue" })}\n${notice}` }];
  const q = questionOf(comments, 7, own, "2026-12-10T06:59:00Z");
  assert.deepEqual([q.stage, q.text], ["review", "which port?"]);
});
