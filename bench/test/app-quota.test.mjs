// The release check's App quota (bench/lib/app-quota.mjs): reading Pendulum's quota lines from a job log, the start
// budget, the pacing decision, and a stall's verdict while the quota was spent. Plain values; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { appBudget, appCalls, DEFAULT_BUDGET, newestReading, paceDecision, QUOTA_LINE, quotaLines, quotaVerdict, spentWithin } from "../lib/app-quota.mjs";

const line = (at, summary) => `${at} ${QUOTA_LINE}${JSON.stringify(summary)}`;
const app = (remaining, routes = {}) => ({ app: { routes, quotas: { core: { limit: 5050, used: 5050 - remaining, remaining, reset: 1797402977 }, graphql: { limit: 5000, used: 1, remaining: 4999, reset: 1797402900 } } }, job: { routes: { "GET issues": { n: 9, free: 0 } }, quotas: { core: { limit: 1000, used: 9, remaining: 991, reset: 1797402000 } } } });

test("a job log's quota lines: the newest App core reading, and the App's core calls summed over every line", () => {
  const log = [
    "2026-12-16T06:20:00.1000000Z ##[group]Run node dispatch.mjs",
    line("2026-12-16T06:20:01.5000000Z", app(900, { "GET issues": { n: 7, free: 2 }, "POST graphql": { n: 4, free: 0 } })),
    `2026-12-16T06:20:02.0000000Z ${QUOTA_LINE}{not json`,
    line("2026-12-16T06:20:03.2500000Z", app(880, { "GET pulls": { n: 3, free: 0 } })),
  ].join("\n");
  const lines = quotaLines(log);
  assert.equal(lines.length, 2);
  assert.deepEqual(newestReading(lines), { at: Date.parse("2026-12-16T06:20:03.250Z"), limit: 5050, used: 4170, remaining: 880, reset: 1797402977000 });
  // The App's own calls only (not the job token's), GraphQL's apart: 7 + 3.
  assert.equal(appCalls(lines), 10);
});

test("the start budget is the most App calls a finished scenario made, the default before any has finished", () => {
  assert.equal(appBudget([]), DEFAULT_BUDGET);
  assert.equal(appBudget([310, 640, 220]), 640);
});

test("a scenario starts only while the quota covers a budget for each started scenario and for it; else it waits for the reset", () => {
  const now = 1_000_000;
  const reading = { at: now - 5_000, limit: 5050, remaining: 1000, reset: now + 600_000 };
  assert.equal(paceDecision({ reading: null, budget: 300, running: 0, now }).start, true);
  assert.deepEqual(paceDecision({ reading: null, budget: 300, running: 2, now }), { start: false, until: null, left: null, need: 900 });
  assert.equal(paceDecision({ reading, budget: 300, running: 2, now }).start, true);
  assert.deepEqual(paceDecision({ reading, budget: 300, running: 3, now }), { start: false, until: now + 600_000, left: 1000, need: 1200 });
  // Past its reset the quota is GitHub's limit again.
  assert.equal(paceDecision({ reading, budget: 300, running: 3, now: now + 600_001 }).start, true);
});

test("a stall is not exercised for a spent App quota only when a reading at 0 falls within its wait", () => {
  const lines = quotaLines([line("2026-12-16T06:10:00.0000000Z", app(0)), line("2026-12-16T06:30:00.0000000Z", app(0))].join("\n"));
  const from = Date.parse("2026-12-16T06:20:00Z");
  const to = Date.parse("2026-12-16T06:50:00Z");
  const spent = spentWithin(lines, from, to);
  assert.equal(spent.at, Date.parse("2026-12-16T06:30:00Z"));
  assert.equal(spentWithin(lines, from, Date.parse("2026-12-16T06:25:00Z")), null);
  const stall = { ok: false, what: "#3 to end: not within the scenario's bound", waitedFrom: from };
  assert.equal(quotaVerdict(stall, spent).notExercised, true);
  assert.equal(quotaVerdict(stall, null), stall);
  const failed = { ok: false, what: "PR #4 changed src/other.mjs" };
  assert.equal(quotaVerdict(failed, spent), failed);
});
