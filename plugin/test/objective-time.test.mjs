// #1224: where an Objective's time went, from the records its stages write (each stage's ledger and steps lines, the
// exit records, the merge queue): one roll-up whose parts add up to its wall clock, each moment counted once.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ledgerMarker, setSelf, spendMarker } from "../scripts/lib/logic.mjs";
import { exitsBody } from "../scripts/lib/reconcile.mjs";
import { finishCardBody, finishData, readSummary } from "../scripts/lib/finish-card.mjs";
import { TIME_PARTS, stepsMarker, stepsRecord, timeRollupRead } from "../scripts/lib/objective-time.mjs";

const SELF = "clockgrove-pendulum[bot]";
const bot = { login: SELF, type: "Bot" };
const T0 = Date.parse("2026-12-13T10:00:00Z");
const t = (min) => T0 + min * 60_000;
const iso = (min) => new Date(t(min)).toISOString();
const N = 957;
let id = 100;
const comment = (from, to, body) => ({ id: (id += 1), user: bot, created_at: iso(from), updated_at: iso(to), body });
const pass = (label, from, to) => ({ label, model: "claude-opus-5-5", started: iso(from), ended: iso(to), usd: 0.1, usdUnknown: 0, usdUnknownWhy: [], billing: "api", usdByBilling: { api: 0.1 }, tokens: { input: 10, output: 1, cached: 0, written: 0 } });
/**
 * A stage's progress comment as the reporter writes it: its spend and ledger lines, and its steps line from the stage's
 * progress lines (`lines`, [minute, step]) and the validation commands it ran (`runs`, [command, from, to, ok]).
 */
const stage = (kind, key, from, to, passes, { lines = [], runs = [] } = {}) =>
  comment(from, to, [
    `<!-- pendulum:${N}:progress:${kind}:${key} -->`,
    spendMarker(0.1 * passes.length, { usdByBilling: { api: 0.1 * passes.length }, billing: "api" }),
    ledgerMarker(passes, { model: "claude-opus-5-5", published: ["claude-opus-5-5"] }),
    stepsMarker(stepsRecord(lines.map(([m, step]) => [t(m), "a line", step]), runs.map(([command, a, b, ok]) => ({ command, start: t(a), end: t(b), ok })), t(from))),
  ].join("\n"));

test("time roll-up: an Objective's stages, exits and merge queue split its wall clock into parts that add up to it, each moment once", () => {
  const comments = [
    // The build: a work pass, two commands side by side (one red), its fix pass for that check, then a wait on CI.
    stage("work", "1", 1, 40, [pass("work-1", 2, 20), pass("validation-fix-1", 31, 38)], {
      runs: [["npm test", 21, 30, false], ["npm run lint", 21, 25, true]],
      lines: [[30.5, { step: "fix", check: "npm test" }], [38, { step: "ci", wait: true, end: t(39.5) }]],
    }),
    // A review whose wait on CI overlaps its own review pass, then ends waiting for the checks; a second round.
    stage("review", "2", 45, 70, [pass("review", 46, 56)], { lines: [[50, { step: "ci", wait: true, end: t(60) }]] }),
    stage("review", "3", 80, 90, [pass("review", 81, 85)]),
    comment(40, 90, exitsBody(N, [
      { kind: "delivered", stage: "work", at: iso(40), pr: 12 },
      { kind: "waiting", stage: "review", event: "checks", at: iso(70), pr: 12 },
      { kind: "delivered", stage: "review", at: iso(90), pr: 12 },
    ])),
  ];
  const pr = { number: 12, user: bot, created_at: iso(20), merged_at: iso(100), state: "closed", html_url: "https://github.com/acme/app/pull/12", commits: 1, additions: 1, deletions: 0, changed_files: 1 };
  const timeline = [{ event: "labeled", label: { name: "pendulum:objective" }, actor: { login: "kirk" }, created_at: iso(0) }];
  setSelf(SELF);
  try {
    const d = finishData({ repo: "acme/app", issue: { number: N, user: { login: "kirk" }, body: "" }, timeline, comments, pulls: [{ pr, timeline: [{ event: "added_to_merge_queue", created_at: iso(95) }, { event: "removed_from_merge_queue", created_at: iso(100) }], reviews: [], reviewComments: [] }] });
    const m = (min) => min * 60_000;
    assert.deepEqual(d.time.parts, {
      build: m(18), conflict: 0, review: m(14), answer: 0, fix: m(7),
      // The two commands' union; the CI waits less the review pass they overlap, and the wait between the review rounds.
      validation: m(9), checks: m(1.5 + 4 + 10),
      // Each stage's own time no pass, command or wait covers.
      stage: m(3.5 + 11 + 6),
      blocked: 0, onHold: 0, blockedBy: 0, mergeQueue: m(5), defaultBranch: 0, outsideReview: 0,
      // The minute from the label to the first stage: its own part, before any stage, not time between stages.
      ready: m(5), queued: m(5), starting: m(1), between: 0,
    });
    assert.equal(Object.values(d.time.parts).reduce((s, x) => s + x, 0), d.time.wallMs);
    assert.equal(d.time.wallMs, m(100));
    assert.deepEqual(d.time.commands, [{ command: "npm test", runs: 1, failed: 1, ms: m(9) }, { command: "npm run lint", runs: 1, failed: 0, ms: m(4) }]);
    assert.deepEqual(d.time.fixes, [{ stage: "1", check: "npm test", ms: m(7) }]);
    assert.deepEqual(d.time.rounds, [{ pr: 12, reviews: 2 }]);
    // The count first and the PR last: GitHub shows a reference in a list with the PR's title.
    assert.equal(finishCardBody(d).split("\n").find((l) => l.startsWith("- **Review rounds:**")), "- **Review rounds:** 2 (PR #12)");
    assert.equal(d.time.unsplit, 0);
    // The finish card's summary carries it, and reads it back for the report.
    assert.deepEqual(readSummary(finishCardBody(d), N).time, d.time);
  } finally {
    setSelf(null);
  }
});

test("a roll-up written before a part was added still reads: that part took none of its clock", () => {
  // A finish card from before `starting` counted that time in `between`, so its parts still add up to its clock, and
  // `pendulum report` and the scorecard keep reading it (#1261 review).
  const old = Object.fromEntries(TIME_PARTS.filter((p) => p !== "starting").map((p) => [p, 0]));
  const card = { started: iso(0), ended: iso(10), wallMs: 600_000, parts: { ...old, build: 540_000, between: 60_000 }, commands: [], fixes: [], rounds: [], unsplit: 0 };
  assert.deepEqual(timeRollupRead(card)?.parts, { ...old, build: 540_000, starting: 0, between: 60_000 });
});
