import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, extraSpend, falseHoldCost, majority, scoreArms, stability } from "../lib/finding-score.mjs";

// Verdict triples in (arm, gold, class), rates and the rule out.
const row = (id, gold, A, B, { blocking = false, weight = 1, hold = null, cost = null } = {}) => ({ id, gold, blocking, weight, arms: { A, B, C: true }, hold, cost });

test("false settles and false holds are weighted rates over rows with a gold verdict", () => {
  const rows = [row("1", false, true, false, { blocking: true }), row("2", true, false, true), row("3", true, true, true, { weight: 2 }), row("4", null, true, true)];
  const s = scoreArms(rows);
  assert.deepEqual(s.A.overall, { n: 3, missing: 0, falseSettles: 1, falseHolds: 1, falseSettleRate: 0.25, falseHoldRate: 0.25 });
  assert.deepEqual(s.B.overall, { n: 3, missing: 0, falseSettles: 0, falseHolds: 0, falseSettleRate: 0, falseHoldRate: 0 });
  assert.equal(s.C.blocking.falseSettles, 1);
  assert.equal(s.C.overall.falseSettleRate, 0.25);
});

test("an arm with no verdict is missing, not a hold", () => {
  const s = scoreArms([row("1", true, null, true)]);
  assert.equal(s.A.overall.n, 0);
  assert.equal(s.A.overall.missing, 1);
  assert.equal(s.A.overall.falseSettleRate, null);
});

test("stability counts rows whose answered runs agree", () => {
  assert.deepEqual(stability([{ id: "a", runs: [true, true, true] }, { id: "b", runs: [true, false, null] }, { id: "c", runs: [true] }]), { rows: 2, agree: 1, rate: 0.5, unstable: ["b"] });
});

test("rule 1 keeps A when it settles no worse on blocking findings and its false holds cost less than B's extra spend", () => {
  const rows = [row("1", true, false, true, { hold: { rounds: 1, usd: 1, hours: 0.2 }, cost: { A: 0.001, B: 1 } }), row("2", false, false, false, { blocking: true, cost: { A: 0.001, B: 1 } }), row("3", true, true, false, { cost: { A: 0.001, B: 1 } })];
  const scores = scoreArms(rows);
  const d = decide({ scores, holdCost: falseHoldCost(rows), extra: extraSpend(rows) });
  assert.equal(d.rule, 1);
  assert.equal(d.verdict, "keep A");
});

test("rule 2 replaces A with B when B falsely settles less", () => {
  const rows = [row("1", false, true, false, { cost: { A: 0, B: 0.1 } }), row("2", false, true, false, { blocking: true, cost: { A: 0, B: 0.1 } }), row("3", true, true, true, { cost: { A: 0, B: 0.1 } })];
  const d = decide({ scores: scoreArms(rows), holdCost: falseHoldCost(rows), extra: extraSpend(rows) });
  assert.equal(d.rule, 2);
});

test("rule 3 drops adjudication only with no blocking false settle and at most 2% overall", () => {
  const rows = Array.from({ length: 50 }, (_, i) => row(String(i), true, true, true, { blocking: i < 5, cost: { A: 0, B: 0 } }));
  // A and B tie with nothing to choose; C never falsely settles: only rule 3 can decide, and rule 1 too (B costs nothing extra: not less).
  const d = decide({ scores: scoreArms(rows), holdCost: falseHoldCost(rows), extra: extraSpend(rows) });
  assert.equal(d.rules.find((r) => r.rule === 3).holds, true);
  assert.equal(d.rule, 3);
  rows[0] = row("0", false, false, false, { blocking: true, cost: { A: 0, B: 0 } });
  const after = decide({ scores: scoreArms(rows), holdCost: falseHoldCost(rows), extra: extraSpend(rows) });
  assert.equal(after.rules.find((r) => r.rule === 3).holds, false);
});

test("rule 4 keeps A when the measures disagree or none holds", () => {
  const rows = [row("1", false, true, true, { blocking: true, cost: { A: 0, B: 0 } })];
  const d = decide({ scores: scoreArms(rows), holdCost: falseHoldCost(rows), extra: extraSpend(rows) });
  assert.equal(d.rule, 4);
});

test("the gold panel's majority flags split votes", () => {
  assert.deepEqual(majority([true, true, false]), { gold: true, split: true, votes: 3 });
  assert.deepEqual(majority([false, false, false]), { gold: false, split: false, votes: 3 });
  assert.deepEqual(majority([true, false, null]), { gold: null, split: true, votes: 2 });
});
