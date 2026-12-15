// The finding-check replay's scorer (#802), pure: each judged finding's verdicts in, the rates and the pre-registered
// decision rule out. No GitHub, no model, no file: bench/finding-replay.mjs reads the results and hands them here.
//
// A row is one decision of the replay set: `{id, blocking, classBlocking, weight, gold, arms: {A1, A2, A3, B, C, ...},
// cost?: {A, B}, hold?}`. `gold` is the panel's majority, or Kirk's spot-check where he gave one (true: the answer
// settles the finding; false: it does not; null: no majority, left out of every rate and listed). Each arm's verdict is
// true (settle), false (hold: a no, and a run that errored, which leaves the finding open as the check's no-answer does)
// or null (the arm did not run on the row: left out of its rates, counted in `missing`). `blocking`: the finding held
// the merge when it was raised (Class: blocking, or no class: findings from before classes and unclassed ones of other
// reviewers); `classBlocking`: Class: blocking itself. `weight` is the row's inverse sampling fraction (the stratified
// sample keeps every not-fixed and split verdict and a share of the fixed ones), so a rate is over the population.
// `hold`: what holding the finding cost in the real run ({rounds, usd, hours}), null when the real run settled it.
// `cost`: each arm's dollars for this decision, when it ran.

/**
 * A judge's verdict, from its answer's final text: the last non-empty line, parsed as JSON, which the replay's prompts
 * ask for ("End with one line of JSON and nothing after it"); an object with a string `verdict` (nested fields kept), else
 * null. A closing Markdown fence after it (a line of backticks alone, the JSON put in a code block) is skipped. Nothing
 * earlier in the text counts, a quoted example included.
 */
export function finalVerdict(text) {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const fence = (l) => l.length >= 3 && [...l].every((ch) => ch === "`");
  const last = (fence(lines.at(-1) ?? "") ? lines.at(-2) : lines.at(-1)) ?? "";
  let v;
  try {
    v = JSON.parse(last);
  } catch {
    return null;
  }
  return v && typeof v === "object" && !Array.isArray(v) && typeof v.verdict === "string" ? v : null;
}

/**
 * A historical finding's class, `{class}`, from the class line Pendulum's reviewer opened its body with before #962
 * (`**Class: follow-up.** …`, which then could carry ` · asks: test` before its period); null without one. It lives here, and nowhere in plugin/,
 * because the replay's input is history, written before the hidden review-finding record existed; finding-replay.mjs
 * reads it only for a finding that has no record.
 */
export function historyClass(body) {
  const m = /^\*\*Class: (blocking|follow-up)(?: · asks: test)?\.\*\*/.exec(String(body ?? ""));
  return m ? { class: m[1] } : null;
}

/** Round to 4 places, so a scorecard diff is stable. */
const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const weightOf = (row) => (Number.isFinite(row.weight) && row.weight > 0 ? row.weight : 1);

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
    const w = weightOf(row);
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

/** The parts each arm is scored on: every row, the findings that held the merge, and Class: blocking alone. */
export const PARTS = Object.freeze({ overall: () => true, blocking: (row) => row.blocking === true, classBlocking: (row) => row.classBlocking === true });

/** Each arm's rates on each part (PARTS). */
export function scoreArms(rows, arms = ["A", "B", "C"]) {
  return Object.fromEntries(arms.map((a) => [a, Object.fromEntries(Object.entries(PARTS).map(([part, keep]) => [part, armRates(rows.filter(keep), a)]))]));
}

/**
 * The mean of one arm's repeated runs (`runs`: scoreArms entries, one per run), part by part: each rate's mean, with
 * its range (`min`, `max`) across the runs, and the counts' means. A run with no rate on a part leaves the mean null.
 */
export function meanScores(runs) {
  const mean = (xs) => (xs.length && xs.every((x) => typeof x === "number") ? r4(xs.reduce((s, x) => s + x, 0) / xs.length) : null);
  const out = {};
  for (const part of Object.keys(PARTS)) {
    const got = runs.map((r) => r[part]);
    const rate = (k) => ({ [k]: mean(got.map((g) => g[k])), [`${k}Range`]: got.every((g) => typeof g[k] === "number") ? [Math.min(...got.map((g) => g[k])), Math.max(...got.map((g) => g[k]))] : null });
    out[part] = { n: got[0]?.n ?? 0, missing: Math.max(0, ...got.map((g) => g.missing)), falseSettles: mean(got.map((g) => g.falseSettles)), falseHolds: mean(got.map((g) => g.falseHolds)), ...rate("falseSettleRate"), ...rate("falseHoldRate") };
  }
  return out;
}

/**
 * Arm A's stability over its repeated runs (`runs`: each row's settle verdicts, true, false or null per run): the share of
 * rows whose runs all agree, and the rows that do not.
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

/**
 * What an arm's false holds cost, weighted: extra answer rounds, dollars and held wall-clock hours. Every false hold
 * costs at least `follow` ({usd, hours}: one follow-up stage, the median answer pass, one round): a hold the real run
 * paid for costs what it paid (`row.hold`) where that is more, and one it never paid (the real run settled the finding,
 * or held it with no later round) costs `follow`, counted in `floored`. With no `follow`, a hold the real run did not
 * pay is `unknown` and the dollars are null: decide then holds rule 1 unproven.
 */
export function falseHoldCost(rows, arm = "A", follow = null) {
  const out = { holds: 0, floored: 0, unknown: 0, rounds: 0, usd: 0, hours: 0 };
  const floor = follow && Number.isFinite(follow.usd) ? { rounds: 1, usd: follow.usd, hours: follow.hours ?? 0 } : null;
  for (const row of rows) {
    if (row.gold !== true || row.arms?.[arm] !== false) continue;
    const w = weightOf(row);
    out.holds += 1;
    const paid = row.hold && Number.isFinite(row.hold.usd) && (row.hold.rounds || 0) > 0 ? row.hold : null;
    if (!paid && !floor) {
      out.unknown += 1;
      continue;
    }
    const cost = { rounds: Math.max(paid?.rounds || 0, floor?.rounds || 0), usd: Math.max(paid?.usd ?? 0, floor?.usd ?? 0), hours: Math.max(paid?.hours || 0, floor?.hours || 0) };
    if (floor && (!paid || paid.usd < floor.usd || (paid.hours || 0) < floor.hours)) out.floored += 1;
    out.rounds += w * cost.rounds;
    out.usd += w * cost.usd;
    out.hours += w * cost.hours;
  }
  return { holds: out.holds, floored: out.floored, unknown: out.unknown, rounds: r4(out.rounds), usd: out.unknown ? null : r4(out.usd), hours: out.unknown ? null : r4(out.hours) };
}

/** The mean of several falseHoldCost results (one per run of an arm): null dollars when any run's are unknown. */
export function meanHoldCost(list) {
  const mean = (k) => (list.length && list.every((x) => typeof x[k] === "number") ? r4(list.reduce((s, x) => s + x[k], 0) / list.length) : null);
  return { holds: mean("holds"), floored: mean("floored"), unknown: Math.max(0, ...list.map((x) => x.unknown)), rounds: mean("rounds"), usd: mean("usd"), hours: mean("hours") };
}

/** B's extra spend over A's on every decision of the population (weighted): what replacing A with B would cost. */
export function extraSpend(rows, more = "B", less = "A") {
  let usd = 0;
  let n = 0;
  for (const row of rows) {
    const b = row.cost?.[more];
    const a = row.cost?.[less];
    if (!Number.isFinite(b)) continue;
    usd += weightOf(row) * (b - (Number.isFinite(a) ? a : 0));
    n += 1;
  }
  return { rows: n, usd: r4(usd) };
}

/** The share C may falsely settle overall under rule 3 (Kirk, 2026-12-03). */
export const C_OVERALL_MAX = 0.02;

/**
 * The pre-registered decision (#802), applied mechanically to `scores` (scoreArms, A being the mean of its runs:
 * meanScores), `holdCost` (A's false holds: falseHoldCost or meanHoldCost) and `extra` (extraSpend of B over A). The
 * first of rules 1 to 3 whose condition holds decides; rule 4 only when none does. A figure that could not be measured
 * (no row, a cost unknown) makes its rule's condition false.
 * 1. Keep A: A's false-settle rate on blocking findings is no worse than B's, and A's false holds cost less than B's
 *    extra spend.
 * 2. Replace A with B: B's false-settle rate (overall) is lower than A's, or equal with fewer false holds.
 * 3. Drop adjudication (C): C has zero false settles on blocking findings and at most C_OVERALL_MAX overall.
 * 4. Otherwise keep A, and write up which inputs it got wrong.
 */
export function decide({ scores, holdCost, extra }) {
  const fs = (arm, part = "overall") => scores?.[arm]?.[part]?.falseSettleRate;
  const fh = (arm, part = "overall") => scores?.[arm]?.[part]?.falseHoldRate;
  const known = (...xs) => xs.every((x) => typeof x === "number" && Number.isFinite(x));
  const rules = [];
  const keepA = known(fs("A", "blocking"), fs("B", "blocking"), holdCost?.usd, extra?.usd) && fs("A", "blocking") <= fs("B", "blocking") && holdCost.usd < extra.usd;
  rules.push({ rule: 1, holds: keepA, says: "keep A", why: `A blocking false-settle ${fs("A", "blocking")} vs B ${fs("B", "blocking")}; A false holds cost $${holdCost?.usd ?? "unknown"} vs B extra spend $${extra?.usd ?? "unknown"}` });
  const replace = known(fs("A"), fs("B")) && (fs("B") < fs("A") || (fs("B") === fs("A") && known(fh("A"), fh("B")) && fh("B") < fh("A")));
  rules.push({ rule: 2, holds: replace, says: "replace A with B", why: `B false-settle ${fs("B")} vs A ${fs("A")}; false-hold B ${fh("B")} vs A ${fh("A")}` });
  const cBlocking = scores?.C?.blocking?.falseSettles;
  const drop = Number.isInteger(cBlocking) && (scores?.C?.blocking?.n ?? 0) > 0 && cBlocking === 0 && known(fs("C")) && fs("C") <= C_OVERALL_MAX;
  rules.push({ rule: 3, holds: drop, says: "drop adjudication (C)", why: `C blocking false settles ${cBlocking} of ${scores?.C?.blocking?.n ?? 0}; overall false-settle ${fs("C")} (max ${C_OVERALL_MAX})` });
  const first = rules.find((x) => x.holds);
  if (first) return { rule: first.rule, verdict: first.says, rules };
  return { rule: 4, verdict: "keep A, and write up which inputs it got wrong", why: "no rule of 1 to 3 holds", rules };
}

/** Majority of the gold panel's votes (true settle, false hold, null none): `{gold, split}`; no majority is null. */
export function majority(votes) {
  const seen = (votes || []).filter((v) => typeof v === "boolean");
  const yes = seen.filter(Boolean).length;
  const no = seen.length - yes;
  const gold = yes > no ? true : no > yes ? false : null;
  return { gold, split: seen.length > 0 && yes > 0 && no > 0, votes: seen.length };
}
