import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, extraSpend, falseHoldCost, finalVerdict, historyClass, majority, meanHoldCost, meanScores, scoreArms, stability } from "../lib/finding-score.mjs";

// Verdict triples in (arm, gold, class), rates and the rule out.
const row = (id, gold, A, B, { blocking = false, classBlocking = false, weight = 1, hold = null, cost = null } = {}) => ({ id, gold, blocking, classBlocking, weight, arms: { A, B, C: true }, hold, cost });
const judge = (rows, follow = null) => decide({ scores: scoreArms(rows), holdCost: falseHoldCost(rows, "A", follow), extra: extraSpend(rows) });

test("false settles and false holds are weighted rates over rows with a gold verdict, per part", () => {
  const rows = [row("1", false, true, false, { blocking: true, classBlocking: true }), row("2", true, false, true), row("3", true, true, true, { weight: 2 }), row("4", null, true, true)];
  const s = scoreArms(rows);
  assert.deepEqual(s.A.overall, { n: 3, missing: 0, falseSettles: 1, falseHolds: 1, falseSettleRate: 0.25, falseHoldRate: 0.25 });
  assert.deepEqual(s.B.overall, { n: 3, missing: 0, falseSettles: 0, falseHolds: 0, falseSettleRate: 0, falseHoldRate: 0 });
  assert.equal(s.C.blocking.falseSettles, 1);
  assert.equal(s.A.classBlocking.falseSettleRate, 1);
  assert.equal(s.C.overall.falseSettleRate, 0.25);
});

test("an arm with no verdict is missing, not a hold", () => {
  const s = scoreArms([row("1", true, null, true)]);
  assert.equal(s.A.overall.n, 0);
  assert.equal(s.A.overall.missing, 1);
  assert.equal(s.A.overall.falseSettleRate, null);
});

test("A's runs are scored one by one: the mean and its range", () => {
  const rows = [{ id: "1", gold: false, weight: 1, arms: { A1: true, A2: false, A3: false } }, { id: "2", gold: true, weight: 1, arms: { A1: true, A2: true, A3: false } }];
  const s = scoreArms(rows, ["A1", "A2", "A3"]);
  const m = meanScores([s.A1, s.A2, s.A3]);
  assert.equal(m.overall.falseSettleRate, 0.1667);
  assert.deepEqual(m.overall.falseSettleRateRange, [0, 0.5]);
  assert.deepEqual(m.overall.falseHoldRateRange, [0, 0.5]);
});

test("stability counts rows whose answered runs agree", () => {
  assert.deepEqual(stability([{ id: "a", runs: [true, true, true] }, { id: "b", runs: [true, false, null] }, { id: "c", runs: [true] }]), { rows: 2, agree: 1, rate: 0.5, unstable: ["b"] });
});

test("every false hold costs at least one follow-up stage; with none to go by, an unpaid hold's cost is unknown", () => {
  const follow = { usd: 0.8, hours: 0.25 };
  const rows = [row("1", true, false, true, { hold: { rounds: 2, usd: 1.5, hours: 1 } }), row("2", true, false, true, { hold: { rounds: 1, usd: 0.3, hours: 0.1 } }), row("3", true, false, true, { hold: { rounds: 0, usd: 0, hours: 0 } }), row("4", true, false, true)];
  // Paid more than a stage: what it paid. Paid less: one stage. A real hold with no later round, and a settled one: one stage.
  assert.deepEqual(falseHoldCost(rows, "A", follow), { holds: 4, floored: 3, unknown: 0, rounds: 5, usd: 3.9, hours: 1.75 });
  assert.deepEqual(falseHoldCost(rows, "A"), { holds: 4, floored: 0, unknown: 2, rounds: 3, usd: null, hours: null });
  assert.equal(meanHoldCost([{ holds: 1, floored: 0, unknown: 0, rounds: 1, usd: 1, hours: 1 }, { holds: 1, floored: 0, unknown: 1, rounds: 1, usd: null, hours: null }]).usd, null);
});

test("rule 1 keeps A when it settles no worse on blocking findings and its false holds cost less than B's extra spend", () => {
  const rows = [row("1", true, false, true, { hold: { rounds: 1, usd: 1, hours: 0.2 }, cost: { A: 0.001, B: 1 } }), row("2", false, false, false, { blocking: true, cost: { A: 0.001, B: 1 } }), row("3", true, true, false, { cost: { A: 0.001, B: 1 } })];
  const d = judge(rows);
  assert.equal(d.rule, 1);
  assert.equal(d.verdict, "keep A");
});

test("rule 1 is unproven while a false hold's cost is unknown", () => {
  const rows = [row("1", true, false, true, { cost: { A: 0, B: 1 } }), row("2", false, false, false, { blocking: true, cost: { A: 0, B: 1 } })];
  assert.equal(judge(rows).rules[0].holds, false);
  assert.equal(judge(rows, { usd: 0.1, hours: 0.1 }).rule, 1);
});

test("rule 2 replaces A with B when B falsely settles less", () => {
  const rows = [row("1", false, true, false, { cost: { A: 0, B: 0.1 } }), row("2", false, true, false, { blocking: true, cost: { A: 0, B: 0.1 } }), row("3", true, true, true, { cost: { A: 0, B: 0.1 } })];
  assert.equal(judge(rows).rule, 2);
});

test("the first rule that holds decides: rule 1 over rule 2 when both hold", () => {
  // A and B both settle nothing falsely on blocking findings; A holds falsely once (cheap), B never: rules 1 and 2 hold.
  const rows = [row("1", true, false, true, { hold: { rounds: 1, usd: 0.1, hours: 0.1 }, cost: { A: 0, B: 1 } }), row("2", false, false, false, { blocking: true, cost: { A: 0, B: 1 } })];
  const d = judge(rows);
  assert.deepEqual(d.rules.map((r) => r.holds), [true, true, false]);
  assert.equal(d.rule, 1);
});

test("rule 3 drops adjudication only with no blocking false settle and at most 2% overall", () => {
  // A and B cost the same: rule 1 fails (B's extra spend is not more than A's hold cost) and rule 2 has nothing to choose.
  const rows = Array.from({ length: 50 }, (_, i) => row(String(i), true, true, true, { blocking: i < 5, cost: { A: 0, B: 0 } }));
  const d = judge(rows);
  assert.equal(d.rule, 3);
  rows[0] = row("0", false, false, false, { blocking: true, cost: { A: 0, B: 0 } });
  assert.equal(judge(rows).rules.find((r) => r.rule === 3).holds, false);
});

test("rule 4 keeps A only when no rule of 1 to 3 holds", () => {
  const d = judge([row("1", false, true, true, { blocking: true, cost: { A: 0, B: 0 } })]);
  assert.deepEqual(d.rules.map((r) => r.holds), [false, false, false]);
  assert.equal(d.rule, 4);
});

test("the gold panel's majority flags split votes and gives none on a tie", () => {
  assert.deepEqual(majority([true, true, false]), { gold: true, split: true, votes: 3 });
  assert.deepEqual(majority([false, false, false]), { gold: false, split: false, votes: 3 });
  assert.deepEqual(majority([true, false, null]), { gold: null, split: true, votes: 2 });
});

test("#962: a finding posted before the review-finding record reads its class from its old class line (an old ask beside it included), at the start of its body only", () => {
  const read = ["**Class: follow-up · asks: test.** Add a test.", "**Class: blocking.** Fix it.", "**Class: follow-up.** Later.", "Quoted:\n**Class: follow-up.**", undefined].map(historyClass);
  assert.deepEqual(read, [{ class: "follow-up" }, { class: "blocking" }, { class: "follow-up" }, null, null]);
});

test("a judge's verdict is its answer's last line parsed as JSON, nested fields and all; an earlier quoted example or text after it gives none", () => {
  const answer = 'The prompt shows {"verdict": "resolved", "reason": "example"}.\nI read the diff.\n{"verdict": "unresolved", "reason": "the loop still runs", "cites": {"path": "a.mjs", "line": 3}}\n';
  assert.deepEqual(finalVerdict(answer), { verdict: "unresolved", reason: "the loop still runs", cites: { path: "a.mjs", line: 3 } });
  assert.equal(finalVerdict('{"verdict": "resolved", "reason": "ok"}\nOne more thought.'), null);
});

test("a judge's verdict put in a fenced code block still reads: the closing fence after it is skipped", () => {
  assert.deepEqual(finalVerdict('I read the diff.\n```json\n{"verdict": "resolved", "reason": "ok"}\n```\n'), { verdict: "resolved", reason: "ok" });
});
