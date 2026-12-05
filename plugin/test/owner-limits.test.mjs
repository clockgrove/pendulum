import { reconcile } from "../scripts/lib/reconcile.mjs";
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { localLimits, resolveInputs } from "../scripts/lib/inputs.mjs";
import { LIMIT } from "../scripts/lib/harness.mjs";
import { OUTAGE } from "../scripts/lib/network.mjs";
import { LEASE_PAUSE_MS as CLAIM_PAUSE_MS } from "../scripts/lib/reconcile.mjs";
import { WAIT_MAX_MS } from "../scripts/lib/overlap.mjs";
import { MAX_PARTS } from "../scripts/lib/handoff.mjs";
import { STALL_DEFAULTS } from "../scripts/lib/logic.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

// #423: limits a person owns are settings through the settings layers, with today's values as defaults and an upper
// bound each, so no value can push a time past what a Date holds.

const HOUR = 3600_000;
const MIN = 60_000;

test("#423: every owner limit is a setting whose default is today's value; a value out of its rule reads as the default", () => {
  const d = resolveInputs({ env: {} });
  assert.deepEqual(
    [d.usageLimitWaits, d.usageLimitMoveMs, d.claimPauseMs, d.siblingWaitMs, d.maxParts, d.stall, d.relay],
    [LIMIT.waits, LIMIT.movePastMs, CLAIM_PAUSE_MS, WAIT_MAX_MS, MAX_PARTS, { ...STALL_DEFAULTS }, undefined],
  );
  assert.deepEqual(localLimits({}), { waitMs: OUTAGE.stageWaitMs, outageMs: OUTAGE.blockMs });

  const set = resolveInputs({
    env: {
      PENDULUM_USAGE_LIMIT_WAITS: "0",
      PENDULUM_USAGE_LIMIT_MOVE_MINUTES: "30",
      PENDULUM_CLAIM_PAUSE_HOURS: "48",
      PENDULUM_SIBLING_WAIT_HOURS: "1.5",
      PENDULUM_MAX_PARTS: "10",
      PENDULUM_STEP_STALL_FACTOR: "2",
      PENDULUM_STEP_STALL_FLOOR_MINUTES: "5",
      PENDULUM_QUEUE_STALL_MINUTES: "20",
    },
  });
  assert.deepEqual(
    [set.usageLimitWaits, set.usageLimitMoveMs, set.claimPauseMs, set.siblingWaitMs, set.maxParts, set.stall],
    [0, 30 * MIN, 48 * HOUR, 1.5 * HOUR, 10, { factor: 2, floorMs: 5 * MIN, queueMs: 20 * MIN }],
  );
  assert.deepEqual(localLimits({ PENDULUM_LOCAL_WAIT_MINUTES: "45", PENDULUM_LOCAL_OUTAGE_HOURS: "6" }), { waitMs: 45 * MIN, outageMs: 6 * HOUR });

  // Past its bound, under its least, not a number, or a fraction where a whole number is asked: the default.
  const bad = resolveInputs({ env: { PENDULUM_CLAIM_PAUSE_HOURS: "1e12", PENDULUM_SIBLING_WAIT_HOURS: "-1", PENDULUM_MAX_PARTS: "2.5", PENDULUM_USAGE_LIMIT_WAITS: "many", PENDULUM_STEP_STALL_FACTOR: "0.5" } });
  assert.deepEqual([bad.claimPauseMs, bad.siblingWaitMs, bad.maxParts, bad.usageLimitWaits, bad.stall.factor], [CLAIM_PAUSE_MS, WAIT_MAX_MS, MAX_PARTS, LIMIT.waits, STALL_DEFAULTS.factor]);
  assert.deepEqual(localLimits({ PENDULUM_LOCAL_WAIT_MINUTES: "1e9" }).waitMs, OUTAGE.stageWaitMs);
  // A stall floor or queue stall under a minute would judge every queue commit stalled the moment it is made.
  const tiny = resolveInputs({ env: { PENDULUM_STEP_STALL_FLOOR_MINUTES: "1e-9", PENDULUM_QUEUE_STALL_MINUTES: "0.5" } }).stall;
  assert.deepEqual([tiny.floorMs, tiny.queueMs], [STALL_DEFAULTS.floorMs, STALL_DEFAULTS.queueMs]);
  assert.equal(resolveInputs({ env: { PENDULUM_QUEUE_STALL_MINUTES: "1" } }).stall.queueMs, MIN);
  // A claim pause under two hours would Block a paused Objective between the hourly beats its loop writes.
  assert.equal(resolveInputs({ env: { PENDULUM_CLAIM_PAUSE_HOURS: "1" } }).claimPauseMs, CLAIM_PAUSE_MS);
});

test("#423: max_parts is the part cap: six merged parts with work left Block by default, and go on to a seventh under a cap of ten", () => {
  // Six parts merged and followed, the sixth leaving work: what its merge is followed by is reconcile's (lib/reconcile.mjs).
  const exits = [...[100, 101, 102, 103, 104].map((n) => ({ kind: "followed", stage: "dispatch", followed: n, at: "2026-11-15T00:00:00Z" })), { kind: "delivered", stage: "work", pr: 105, delivers: ["i6"], at: "2026-11-15T01:00:00Z" }];
  const ledger = { items: ["i6", "i7"].map((id) => ({ id, text: id, acceptance: ["1"] })), revisions: [] };
  const facts = (maxParts) => ({ now: Date.parse("2026-11-15T02:00:00Z"), issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: false }, lease: null, exits, ledger, pr: { number: 105, state: "merged", draft: false, head: "a", base: "clean", mergeableState: "clean", review: false }, holder: "run:1", go: null, answered: null, merge: null, rebase: null, queue: false, wait: null, lost: null, resume: false, autoMerge: true, maxParts, pauseMs: 1 });
  const cap = reconcile(facts(resolveInputs({ env: {} }).maxParts));
  assert.deepEqual([cap.action, cap.cause, cap.followed], ["block", "work", 105]);
  assert.equal(reconcile(facts(resolveInputs({ env: { PENDULUM_MAX_PARTS: "10" } }).maxParts)).action, "next part");
});
