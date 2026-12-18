// The public scorecard's numbers from scored rows, and the rule that lets its hourly run keep a row it read before.
// Invented rows, no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicWhy, summarize } from "../lib/scorecard.mjs";
import { reusable } from "../lib/reuse.mjs";

const FROM = "2031-03-01T00:00:00Z";
const row = (issue, over = {}) => ({
  repository: "acme/app",
  issue,
  harness: "claude",
  exit: "merged",
  mergedAt: null,
  closedAt: null,
  walkAway: { since: "2031-03-02T00:00:00Z", value: false, unseen: [], humanActions: 0, reason: "" },
  cost: { totalUsd: null },
  ...over,
});

test("the scorecard counts walk-aways, input and cost per harness, leaves unknown cost out of the spread, and never counts it as $0", () => {
  const rows = [
    row(1, { mergedAt: "2031-03-02T10:00:00Z", closedAt: "2031-03-02T10:00:00Z", walkAway: { since: "2031-03-02T00:00:00Z", value: true, unseen: [], humanActions: 0 }, cost: { totalUsd: 2 } }),
    row(2, { mergedAt: "2031-03-02T11:00:00Z", closedAt: "2031-03-02T11:00:00Z", walkAway: { since: "2031-03-02T00:00:00Z", value: false, unseen: [], humanActions: 1, reason: "first human action" }, cost: { totalUsd: 4, totalUnknown: 1 } }),
    row(3, { harness: "codex", exit: "closed unmerged", closedAt: "2031-03-02T12:00:00Z" }),
    row(4, { exit: "in review" }),
    row(5, { mergedAt: "2031-02-20T10:00:00Z", walkAway: { since: "2031-02-20T00:00:00Z", value: true, unseen: [], humanActions: 0 }, cost: { totalUsd: 9 } }),
  ];
  const s = summarize({ repositories: ["acme/app"], rows, unscored: [], scoredAt: "2031-03-03T00:00:00Z" }, { from: FROM, tag: "v1.0.0" });
  const claude = s.adopters[0].harnesses.claude;
  assert.deepEqual(
    { ended: claude.ended, inFlight: claude.inFlight, walkAways: claude.walkAways, rate: claude.walkAwayRate, merged: claude.mergedShare, input: claude.inputShare },
    { ended: 2, inFlight: 1, walkAways: 1, rate: 0.5, merged: 1, input: 0.5 },
  );
  assert.deepEqual(claude.cost, { merged: 2, known: 1, unknownObjectives: 1, unknownRuns: 1, median: 2, p90: 2, max: 2, totalKnownUsd: 6 });
  assert.deepEqual([s.adopters[0].harnesses.codex.mergedShare, s.adopters[0].harnesses.codex.cost.median], [0, null]);
  assert.equal(s.adopters[0].harnesses.copilot, null);
  assert.deepEqual({ current: s.streak.current, best: s.streak.best }, { current: 0, best: 1 });
  assert.equal(s.objectives.length, 4);
});

test("a row read before is kept only while its Objective has ended and neither its issue nor its PR has moved since", () => {
  const prev = row(7, { mergedAt: "2031-03-02T10:00:00Z", closedAt: "2031-03-02T10:00:00Z", readAt: "2031-03-02T12:00:00Z" });
  assert.equal(reusable(prev, { issueUpdatedAt: "2031-03-02T10:00:05Z", pullsUpdatedAt: ["2031-03-02T10:00:01Z"] }), true);
  assert.equal(reusable(prev, { issueUpdatedAt: "2031-03-02T10:00:05Z", pullsUpdatedAt: ["2031-03-02T13:00:00Z"] }), false);
  assert.equal(reusable({ ...prev, mergedAt: null, closedAt: null }, { issueUpdatedAt: "2031-03-02T10:00:05Z" }), false);
});

test("a row read under other scoring rules is read again", () => {
  const prev = row(7, { mergedAt: "2031-03-02T10:00:00Z", closedAt: "2031-03-02T10:00:00Z", readAt: "2031-03-02T12:00:00Z", rules: "old" });
  assert.equal(reusable(prev, { issueUpdatedAt: "2031-03-02T10:00:05Z", rules: "new" }), false);
});

test("the public reason names a person's action by kind and place, never by login", () => {
  const reason = "first human action: comment on PR #12 by some-login at 2026-12-01T00:00:00Z";
  const row = { walkAway: { reason, firstHumanAction: { kind: "comment", where: "PR #12", by: "some-login", at: "2026-12-01T00:00:00Z" } } };
  assert.equal(publicWhy(row, { ok: false, why: reason }), "human action: comment on PR #12");
  assert.equal(publicWhy(row, { ok: false, why: "not merged (blocked)" }), "not merged (blocked)");
});

test("the streak the page renders is plain numbers, with no bar or met flag", () => {
  const rows = [row(1, { mergedAt: "2031-03-02T10:00:00Z", closedAt: "2031-03-02T10:00:00Z", walkAway: { since: "2031-03-02T00:00:00Z", value: true, unseen: [], humanActions: 0 } })];
  const s = summarize({ repositories: ["acme/app"], rows, unscored: [], scoredAt: "2031-03-03T00:00:00Z" }, { from: FROM, tag: "v1.0.0" });
  assert.deepEqual(Object.keys(s.streak).sort(), ["best", "complete", "current", "finished", "walkAways"]);
});
