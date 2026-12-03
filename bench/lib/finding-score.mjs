// The finding-check replay's scorer (#802), pure: each judged finding's verdicts in, the rates and the pre-registered
// decision rule out. No GitHub, no model, no file: bench/finding-replay.mjs reads the results and hands them here.
//
// A row is one decision of the replay set: `{id, blocking, weight, gold, arms: {A, B, C, ...}, cost?: {A, B}, hold?}`.
// `gold` is the panel's majority (true: the answer settles the finding; false: it does not; null: no majority, left
// out of every rate). Each arm's verdict is true (settle), false (hold) or null (no verdict: left out of that arm's
// rates and counted in its `missing`). `weight` is the row's inverse sampling fraction (the stratified sample keeps
// every not-fixed and split verdict and a share of the fixed ones), so a rate is over the population, not the sample.
// `hold`: what holding this finding cost in the real run ({rounds, usd, hours}), read for A's false holds. `cost`:
// each arm's dollars for this decision, when it ran.

/** Round to 4 places (rates) or cents' hundredths (dollars), so a scorecard diff is stable. */
const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);

/** One arm's false settles and false holds over `rows` (the rows with a gold verdict and this arm's), weighted. */
export function armRates(rows, arm) {
  const out = { n: 0, weight: 0, falseSettle: 0, falseHold: 0, falseSettleW: 0, falseHoldW: 0, missing: 0 };
  for (const row of rows) {
    if (typeof row.gold !== "boolean") continue;
    const v = row.arms?.[arm];
    if (typeof v !== "boolean") {
      out.missing += 1;
      continue;
    }
    const w = Number.isFinite(row.weight) && row.weight > 0 ? row.weight : 1;
    out.n += 1;
    out.weight += w;
    if (v && !row.gold) {
      out.falseSettle += 1;
      out.falseSettleW += w;
    }
    if (!v && row.gold) {
      out.falseHold += 1;
      out.falseHoldW += w;
    }
  }
  return { n: out.n, missing: out.missing, falseSettles: out.falseSettle, falseHolds: out.falseHold, falseSettleRate: out.weight ? r4(out.falseSettleW / out.weight) : null, falseHoldRate: out.weight ? r4(out.falseHoldW / out.weight) : null };
}

/** Each arm's rates, overall and on blocking-class findings only. */
export function scoreArms(rows, arms = ["A", "B", "C"]) {
  const blocking = rows.filter((x) => x.blocking === true);
  return Object.fromEntries(arms.map((a) => [a, { overall: armRates(rows, a), blocking: armRates(blocking, a) }]));
}

/**
 * Arm A's stability over its repeated runs (`runs`: each row's settle verdicts, true, false or null per run): the share of
 * rows whose answered runs all agree, and the rows that do not.
 */
export function stability(rows) {
  let n = 0;
  let agree = 0;
  const unstable = [];
  for (const row of rows) {
    const seen = (row.runs || []).filter((v) => typeof v === "boolean");
    if (seen.length < 2) continue;
    n += 1;
    if (seen.every((v) => v === seen[0])) agree += 1;
    else unstable.push(row.id);
  }
  return { rows: n, agree, rate: n ? r4(agree / n) : null, unstable };
}

/** What A's false holds cost in the real runs, weighted: extra answer rounds, dollars and hours. */
export function falseHoldCost(rows, arm = "A") {
  const out = { holds: 0, rounds: 0, usd: 0, hours: 0, unknown: 0 };
  for (const row of rows) {
    if (row.gold !== true || row.arms?.[arm] !== false) continue;
    const w = Number.isFinite(row.weight) && row.weight > 0 ? row.weight : 1;
    out.holds += 1;
    if (!row.hold || !Number.isFinite(row.hold.usd)) {
      out.unknown += 1;
      continue;
    }
    out.rounds += w * (row.hold.rounds || 0);
    out.usd += w * row.hold.usd;
    out.hours += w * (row.hold.hours || 0);
  }
  return { holds: out.holds, unknown: out.unknown, rounds: r4(out.rounds), usd: r4(out.usd), hours: r4(out.hours) };
}

/** B's extra spend over A's on every decision of the population (weighted): what replacing A with B would cost. */
export function extraSpend(rows, more = "B", less = "A") {
  let usd = 0;
  let n = 0;
  for (const row of rows) {
    const b = row.cost?.[more];
    const a = row.cost?.[less];
    if (!Number.isFinite(b)) continue;
    const w = Number.isFinite(row.weight) && row.weight > 0 ? row.weight : 1;
    usd += w * (b - (Number.isFinite(a) ? a : 0));
    n += 1;
  }
  return { rows: n, usd: r4(usd) };
}

/** The share C may falsely settle overall under rule 3 (Kirk, 2026-12-03). */
export const C_OVERALL_MAX = 0.02;

/**
 * The pre-registered decision (#802), applied mechanically to `scores` (scoreArms), `holdCost` (falseHoldCost of A) and
 * `extra` (extraSpend of B over A). Each rule's condition is evaluated on its own; exactly one of rules 1 to 3 holding
 * decides. None holding, or more than one (the measures disagree), is rule 4: keep A and write up which inputs it got
 * wrong. A rate that could not be measured (no row) makes its rule's condition false.
 * 1. Keep A: A's false-settle rate on blocking findings is no worse than B's, and A's false holds cost less than B's
 *    extra spend.
 * 2. Replace A with B: B's false-settle rate (overall) is lower than A's, or equal with fewer false holds.
 * 3. Drop adjudication (C): C has zero false settles on blocking findings and at most C_OVERALL_MAX overall.
 */
export function decide({ scores, holdCost, extra }) {
  const fs = (arm, part = "overall") => scores?.[arm]?.[part]?.falseSettleRate;
  const known = (...xs) => xs.every((x) => typeof x === "number" && Number.isFinite(x));
  const rules = [];
  const keepA = known(fs("A", "blocking"), fs("B", "blocking"), holdCost?.usd, extra?.usd) && fs("A", "blocking") <= fs("B", "blocking") && holdCost.usd < extra.usd;
  rules.push({ rule: 1, holds: keepA, says: "keep A", why: `A blocking false-settle ${fs("A", "blocking")} vs B ${fs("B", "blocking")}; A false holds cost $${holdCost?.usd} vs B extra spend $${extra?.usd}` });
  const bFs = fs("B");
  const aFs = fs("A");
  const fewerHolds = known(scores?.B?.overall?.falseHoldRate, scores?.A?.overall?.falseHoldRate) && scores.B.overall.falseHoldRate < scores.A.overall.falseHoldRate;
  const replace = known(aFs, bFs) && (bFs < aFs || (bFs === aFs && fewerHolds));
  rules.push({ rule: 2, holds: replace, says: "replace A with B", why: `B false-settle ${bFs} vs A ${aFs}; false-hold B ${scores?.B?.overall?.falseHoldRate} vs A ${scores?.A?.overall?.falseHoldRate}` });
  const cBlocking = scores?.C?.blocking?.falseSettles;
  const drop = Number.isInteger(cBlocking) && (scores?.C?.blocking?.n ?? 0) > 0 && cBlocking === 0 && known(fs("C")) && fs("C") <= C_OVERALL_MAX;
  rules.push({ rule: 3, holds: drop, says: "drop adjudication (C)", why: `C blocking false settles ${cBlocking} of ${scores?.C?.blocking?.n ?? 0}; overall false-settle ${fs("C")} (max ${C_OVERALL_MAX})` });
  const holding = rules.filter((x) => x.holds);
  if (holding.length === 1) return { rule: holding[0].rule, verdict: holding[0].says, rules };
  return { rule: 4, verdict: "keep A, and write up which inputs it got wrong", why: holding.length ? `rules ${holding.map((x) => x.rule).join(" and ")} both hold: the measures disagree` : "no rule of 1 to 3 holds", rules };
}

/** Majority of the gold panel's votes (true settle, false hold, null none): `{gold, split}`; no majority is null. */
export function majority(votes) {
  const seen = (votes || []).filter((v) => typeof v === "boolean");
  const yes = seen.filter(Boolean).length;
  const no = seen.length - yes;
  const gold = yes > no ? true : no > yes ? false : null;
  return { gold, split: seen.length > 0 && yes > 0 && no > 0, votes: seen.length };
}
