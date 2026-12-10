// The public scorecard's numbers (bench/scorecard-page.mjs, .github/workflows/scorecard.yml): pure, from scored rows
// (lib/objective.mjs scoreObjective, read by score.mjs) and the time the count starts from (the v0.10.0 Release's).
// Walk-away, skipped and the pooled streak are lib/streak.mjs's own verdicts, so the page and `score.mjs --streak` agree.
import { endedAt, pooledStreak, UNKNOWN, verdict } from "./streak.mjs";

/** The harnesses the page always shows, in order, with their names; a row with none recorded is under UNKNOWN. */
export const HARNESSES = Object.freeze([
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["copilot", "Copilot CLI"],
]);
/** The 1.0 bar: consecutive walk-away merges, pooled across the adopters (bench/README.md, The streak). */
export const BAR = 5;

const ms = (at) => (at ? Date.parse(at) : NaN);
const round2 = (n) => Math.round(n * 100) / 100;
const share = (n, of) => (of ? n / of : null);

/** A row's dollars: model plus sandbox (`cost.totalUsd`), known only when no run of it is of unknown cost. */
export function rowCost(row) {
  const usd = typeof row.cost?.totalUsd === "number" ? row.cost.totalUsd : null;
  const unknownRuns = row.cost?.totalUnknown ?? row.cost?.usdUnknown ?? 0;
  return { usd, unknownRuns, known: usd !== null && !unknownRuns };
}

/** The median and 90th percentile (nearest rank) of `values`, and their max; nulls when there are none. */
export function spread(values) {
  const v = [...values].sort((a, b) => a - b);
  if (!v.length) return { median: null, p90: null, max: null };
  const mid = Math.floor(v.length / 2);
  const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  return { median: round2(median), p90: round2(v[Math.ceil(0.9 * v.length) - 1]), max: round2(v.at(-1)) };
}

/** One cell of the page: the measures over `rows` (one adopter's Objectives on one harness, or any set), null when none. */
export function tally(rows) {
  if (!rows.length) return null;
  const ended = rows.filter((r) => endedAt(r));
  const verdicts = ended.map((r) => verdict(r));
  const skipped = verdicts.filter((v) => v.external || v.unknown).length;
  const walkAways = verdicts.filter((v) => v.ok === true).length;
  const merged = ended.filter((r) => r.mergedAt);
  const closedUnmerged = ended.filter((r) => !r.mergedAt && r.closedAt).length;
  const input = ended.filter((r) => (r.walkAway?.humanActions ?? 0) > 0).length;
  const inputUnread = ended.filter((r) => !((r.walkAway?.humanActions ?? 0) > 0) && (!Array.isArray(r.walkAway?.unseen) || r.walkAway.unseen.length)).length;
  const costs = merged.map(rowCost);
  const known = costs.filter((c) => c.known);
  return {
    objectives: rows.length,
    ended: ended.length,
    inFlight: rows.length - ended.length,
    walkAways,
    skipped,
    walkAwayRate: share(walkAways, ended.length - skipped),
    merged: merged.length,
    closedUnmerged,
    mergedShare: share(merged.length, merged.length + closedUnmerged),
    input,
    inputUnread,
    inputShare: share(input, ended.length),
    // No structural record links a revert to the PR it reverts (a revert is a new PR whose text names the old one).
    reverts: null,
    cost: {
      merged: merged.length,
      known: known.length,
      unknownObjectives: costs.length - known.length,
      unknownRuns: costs.reduce((s, c) => s + c.unknownRuns, 0),
      ...spread(known.map((c) => c.usd)),
      // The known dollars of every merged Objective, those of partly unknown cost included: never a figure for the rest.
      totalKnownUsd: costs.some((c) => c.usd !== null) ? round2(costs.reduce((s, c) => s + (c.usd ?? 0), 0)) : null,
    },
  };
}

/**
 * Why a row is no walk-away, as the public page prints it: the scorer's reason, except that a person's action is named
 * by its kind and place only. The page lists outcomes, never who acted, so no GitHub login is published.
 */
export function publicWhy(row, v) {
  if (!v?.why) return null;
  const first = row.walkAway?.firstHumanAction;
  if (first && v.why === row.walkAway.reason) return `human action: ${first.kind} on ${first.where}`;
  return v.why;
}

/** A row's line in the Objectives list. */
function objectiveEntry(row) {
  const end = endedAt(row);
  const v = end ? verdict(row) : null;
  const walkAway = !v ? "in flight" : v.external || v.unknown ? "skipped" : v.ok ? "yes" : "no";
  const outcome = row.mergedAt ? "merged" : !end ? row.exit : row.closedAt ? "closed unmerged" : row.exit;
  return {
    repository: row.repository,
    issue: row.issue,
    url: `https://github.com/${row.repository}/issues/${row.issue}`,
    title: row.title ?? null,
    harness: row.harness ?? UNKNOWN,
    endedAt: end ?? null,
    outcome,
    walkAway,
    why: publicWhy(row, v),
    humanActions: row.walkAway?.humanActions ?? null,
    cost: rowCost(row),
    readAt: row.readAt ?? null,
    ...(row.stale ? { stale: true } : {}),
  };
}

/**
 * The scorecard from a score.mjs --out JSON (pooled: `repositories`, `rows`, `unscored`, `scoredAt`) and the time the
 * count starts (`from`): per adopter and harness the measures (tally; null where the harness ran none), the same over all,
 * the pooled streak against the bar, and one entry per Objective, newest ended first. Rows whose clock started before
 * `from` are left out, as the streak leaves them.
 */
export function summarize({ repositories = [], rows = [], unscored = [], scoredAt = null }, { from, tag = null }) {
  const counted = rows.filter((r) => !(from && ms(r.walkAway?.since) < ms(from)));
  const slots = (set) => {
    const out = Object.fromEntries(HARNESSES.map(([h]) => [h, tally(set.filter((r) => r.harness === h))]));
    const none = set.filter((r) => !HARNESSES.some(([h]) => h === r.harness));
    if (none.length) out[UNKNOWN] = tally(none);
    return out;
  };
  const pool = pooledStreak(counted, { from });
  return {
    version: 1,
    asOf: scoredAt,
    since: { tag, at: from },
    repositories,
    adopters: repositories.map((repository) => {
      const mine = counted.filter((r) => r.repository === repository);
      return { repository, all: tally(mine), harnesses: slots(mine) };
    }),
    all: { all: tally(counted), harnesses: slots(counted) },
    streak: {
      bar: BAR,
      current: pool.current,
      best: pool.best,
      walkAways: pool.walkAway,
      finished: pool.finished,
      met: pool.best >= BAR,
      // An Objective not read, or not read again, this run may sit anywhere in the sequence: the streak is then not final.
      complete: !unscored.length && !counted.some((r) => r.stale),
    },
    unscored,
    stale: counted.filter((r) => r.stale).length,
    objectives: counted.map(objectiveEntry).sort((a, b) => (ms(b.endedAt) || Infinity) - (ms(a.endedAt) || Infinity) || a.repository.localeCompare(b.repository) || b.issue - a.issue),
  };
}
