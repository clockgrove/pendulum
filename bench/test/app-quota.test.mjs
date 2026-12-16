// The release check's App quota (bench/lib/app-quota.mjs): reading Pendulum's quota lines from a job log, the start
// budget, the pacing decision, and a stall's verdict while the quota was spent. Plain values; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { appBudget, appCalls, budgetCalls, callsWithin, DEFAULT_BUDGET, measuredCalls, newestReading, paceDecision, QUOTA_LINE, quotaLines, quotaVerdict, spentAtEnd, TICK_MS } from "../lib/app-quota.mjs";

const line = (at, summary) => `${at} ${QUOTA_LINE}${JSON.stringify(summary)}`;
const app = (remaining, routes = {}, reset = 1797402977) => ({ app: { routes, quotas: { core: { limit: 5050, used: 5050 - remaining, remaining, reset }, graphql: { limit: 5000, used: 1, remaining: 4999, reset: 1797402900 } } }, job: { routes: { "GET issues": { n: 9, free: 0 } }, quotas: { core: { limit: 1000, used: 9, remaining: 991, reset: 1797402000 } } } });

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
  assert.deepEqual(paceDecision({ reading: null, budget: 300, running: 2, now }), { start: false, until: null, left: null, need: 900, each: 300 });
  assert.equal(paceDecision({ reading, budget: 300, running: 2, now }).start, true);
  assert.deepEqual(paceDecision({ reading, budget: 300, running: 3, now }), { start: false, until: now + 600_000, left: 1000, need: 1200, each: 300 });
  // Past its reset the quota is GitHub's limit again.
  assert.equal(paceDecision({ reading, budget: 300, running: 3, now: now + 600_001 }).start, true);
});

test("a process that ended on a spent quota counts toward no budget, and its scenario's measurement sets none", () => {
  const lines = quotaLines([line("2026-12-16T06:20:00.0000000Z", app(40, { "GET issues": { n: 5, free: 0 } })), line("2026-12-16T06:21:00.0000000Z", app(0, { "GET issues": { n: 90, free: 0 } }))].join("\n"));
  assert.deepEqual(budgetCalls(lines), { calls: 5, spent: 1 });
  assert.equal(measuredCalls([{ status: "fulfilled", value: { calls: 5, jobs: 2, unread: 0, spent: 1 } }]), null);
});

test("a finished scenario that measured no App calls never sets a budget of 0", () => {
  assert.equal(appBudget([0]), DEFAULT_BUDGET);
  assert.equal(appBudget([0, 250]), 250);
});

test("the budget is capped below the quota's limit, so a scenario always fits a whole hour's quota", () => {
  const now = 1_000_000;
  const d = paceDecision({ reading: { at: now, limit: 5050, remaining: 5050, reset: now + 60_000 }, budget: 9_000, running: 0, now });
  assert.deepEqual([d.start, d.each], [true, 5049]);
});

test("with no reading from a scenario ready long enough, the quota is unknown and the next one starts unpaced", () => {
  assert.deepEqual(paceDecision({ reading: null, budget: 300, running: 2, now: 0, unknown: true }), { start: true, unknown: true });
});

test("a stall is not exercised only when the quota was still spent as its wait ended, a tick before its reset at most", () => {
  const at = (t) => Date.parse(`2026-12-16T${t}Z`);
  const from = at("06:20:00");
  // One 0 at 06:22 whose quota came back at 06:25: a wait that ran on to 06:50 was not the quota's.
  const early = quotaLines(line("2026-12-16T06:22:00.0000000Z", app(0, {}, at("06:25:00") / 1000)));
  assert.equal(spentAtEnd(early, from, at("06:50:00")), null);
  assert.equal(spentAtEnd(early, from, at("06:25:00") + TICK_MS).reset, at("06:25:00"));
  // Still spent at the end: the latest reset counts.
  const late = quotaLines([line("2026-12-16T06:22:00.0000000Z", app(0, {}, at("06:25:00") / 1000)), line("2026-12-16T06:40:00.0000000Z", app(0, {}, at("07:10:00") / 1000))].join("\n"));
  const spent = spentAtEnd(late, from, at("06:50:00"));
  assert.equal(spent.reset, at("07:10:00"));
  const stall = { ok: false, what: "#3 to end: not within the scenario's bound", waitedFrom: from };
  assert.equal(quotaVerdict(stall, { spent, calls: 200, budget: 600 }).notExercised, true);
  assert.equal(quotaVerdict(stall, { spent: null, calls: 200, budget: 600 }), stall);
  const failed = { ok: false, what: "PR #4 changed src/other.mjs" };
  assert.equal(quotaVerdict(failed, { spent, calls: 200, budget: 600 }), failed);
});

test("a stall whose own repository's App calls over the wait passed the budget stays a fail: it spent the quota itself", () => {
  const at = (t) => Date.parse(`2026-12-16T${t}Z`);
  const lines = quotaLines([line("2026-12-16T06:30:00.0000000Z", app(10, { "GET issues": { n: 700, free: 0 } })), line("2026-12-16T06:45:00.0000000Z", app(0, {}, at("07:10:00") / 1000))].join("\n"));
  const from = at("06:20:00");
  const to = at("06:50:00");
  const calls = callsWithin(lines, from, to);
  assert.equal(calls, 700);
  const stall = { ok: false, what: "#3 to end: not within the scenario's bound", waitedFrom: from };
  assert.equal(quotaVerdict(stall, { spent: spentAtEnd(lines, from, to), calls, budget: 600 }), stall);
});

test("a stall whose own flood drained the quota, its controller ending on a reading of 0, stays a fail", () => {
  const at = (t) => Date.parse(`2026-12-16T${t}Z`);
  const lines = quotaLines(line("2026-12-16T06:40:00.0000000Z", app(0, { "GET issues": { n: 4990, free: 0 } }, at("07:10:00") / 1000)));
  const from = at("06:20:00");
  const to = at("06:50:00");
  const calls = callsWithin(lines, from, to);
  assert.equal(calls, 4990);
  const stall = { ok: false, what: "#3 to end: not within the scenario's bound", waitedFrom: from };
  assert.equal(quotaVerdict(stall, { spent: spentAtEnd(lines, from, to), calls, budget: 600 }), stall);
});

test("a scenario's bare second repository (no Pendulum workflow, a 404) counts no calls; any other failed read measures nothing", () => {
  const primary = { status: "fulfilled", value: { calls: 320, jobs: 14, unread: 1, spent: 0 } };
  assert.deepEqual(measuredCalls([primary, { status: "rejected", reason: Object.assign(new Error("not found"), { status: 404 }) }]), { calls: 320, jobs: 14, unread: 1, spent: 0 });
  assert.equal(measuredCalls([primary, { status: "rejected", reason: Object.assign(new Error("server"), { status: 502 }) }]), null);
});
