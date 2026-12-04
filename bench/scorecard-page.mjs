#!/usr/bin/env node
/**
 * `node bench/scorecard-page.mjs`: the public scorecard page from a pooled `score.mjs --streak --out` JSON. Writes
 * index.html (plain static HTML, readable on a phone) and scorecard.json (the same numbers, lib/scorecard.mjs summarize)
 * into a directory. The scorecard workflow (.github/workflows/scorecard.yml) runs it and deploys the directory to Pages.
 *
 *   node bench/scorecard-page.mjs --in score.json --out DIR
 *
 * Exit codes: 0 written; 64 usage.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { HARNESSES, summarize } from "./lib/scorecard.mjs";
import { UNKNOWN } from "./lib/streak.mjs";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const pct = (x) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
const usd = (n) => (n === null ? "unknown" : `$${n.toFixed(2)}`);
const runs = (n) => (n ? ` plus ${n} run${n === 1 ? "" : "s"} of unknown cost` : "");
const NAMES = Object.fromEntries([...HARNESSES, [UNKNOWN, "Harness unknown"]]);

/** A row's cost cell: its known dollars and any runs of unknown cost beside them, never $0 for what was not reported. */
const costCell = (c) => (c.usd === null ? (c.unknownRuns ? `unknown (${c.unknownRuns} run${c.unknownRuns === 1 ? "" : "s"})` : "unknown") : `${usd(c.usd)}${runs(c.unknownRuns)}`);

const LABELS = ["Objectives ended", "Walk-aways", "Walk-away rate", "Merged share", "Needed operator input", "Reverts", "Cost per merged: median", "Cost per merged: 90th pct", "Cost per merged: max", "Cost of merged: total"];
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One tally's values, in LABELS' order; null for a harness with no Objective (shown as "none run"). */
function measures(t) {
  if (!t) return null;
  const c = t.cost;
  const partial = c.unknownObjectives ? ` (${c.known} of ${c.merged} with known cost)` : "";
  return [
    `${t.ended}${t.inFlight ? ` (+${t.inFlight} in flight)` : ""}`,
    `${t.walkAways} of ${t.ended - t.skipped}${t.skipped ? ` (${t.skipped} skipped)` : ""}`,
    pct(t.walkAwayRate),
    `${pct(t.mergedShare)} (${t.merged} merged, ${t.closedUnmerged} closed unmerged)`,
    `${pct(t.inputShare)} (${t.input} of ${t.ended})${t.inputUnread ? `; ${t.inputUnread} with an input source not read` : ""}`,
    t.reverts === null ? "not read" : String(t.reverts),
    `${usd(c.median)}${partial}`,
    usd(c.p90),
    usd(c.max),
    `${usd(c.totalKnownUsd)}${c.unknownObjectives ? `, plus ${plural(c.unknownObjectives, "Objective")} of unknown cost${c.unknownRuns ? ` (${plural(c.unknownRuns, "run")})` : ""}` : ""}`,
  ];
}

/** One adopter's (or all adopters') table: a row per measure, a column per harness. */
function table(title, block) {
  const cols = [...HARNESSES.map(([h]) => h), ...(block.harnesses[UNKNOWN] ? [UNKNOWN] : [])];
  const per = Object.fromEntries(cols.map((h) => [h, measures(block.harnesses[h])]));
  const head = `<tr><th scope="col">Measure</th>${cols.map((h) => `<th scope="col">${esc(NAMES[h])}</th>`).join("")}</tr>`;
  const body = LABELS.map((l, i) => `<tr><th scope="row">${esc(l)}</th>${cols.map((h) => `<td>${per[h] ? esc(per[h][i]) : i === 0 ? "none run" : ""}</td>`).join("")}</tr>`).join("\n");
  return `<h3>${esc(title)}</h3>\n<div class="scroll"><table>\n<thead>${head}</thead>\n<tbody>\n${body}\n</tbody></table></div>`;
}

const DEFINITIONS = [
  ["Objectives ended", "issues labelled pendulum:objective whose clock started at or after the release above and that merged, closed or Blocked; in flight ones are counted apart."],
  ["Walk-away", "merged with zero operator input, as bench/score.mjs --streak decides it: no human action, Blocked, stall, input source not read or later P1 escape."],
  ["Skipped", "an Objective stopped only by external Blocks, or whose clock start is not known: neither a walk-away nor a miss."],
  ["Walk-away rate", "walk-aways over the ended Objectives that were not skipped."],
  ["Merged share", "merged over merged plus closed without a merge (an open Blocked one is in neither)."],
  ["Needed operator input", "ended Objectives with at least one human action after the clock started, over all ended."],
  ["Reverts", "not read: GitHub keeps no structural link from a revert to the PR it reverts."],
  ["Cost", "each merged Objective's dollars (model and sandbox) from Pendulum's spend lines and usage records; one with a run of unknown cost is left out of the median, 90th percentile (nearest rank) and max, and counted as unknown, never as $0."],
  ["Pooled streak", `consecutive walk-aways across every adopter on any harness, in the order they ended; any miss resets it; the 1.0 bar is five.`],
];

/** The page's HTML from a summary (lib/scorecard.mjs summarize). */
export function renderPage(s) {
  const st = s.streak;
  const streakText = `${st.current} of ${st.bar} now; best ${st.best}; ${st.walkAways} walk-aways in ${st.finished} counted. ${st.met ? "The 1.0 bar has been met." : "The 1.0 bar is not met yet."}${st.complete ? "" : " Not every Objective could be read this run, so this may change."}`;
  const unscored = s.unscored.length ? `<p class="warn">Not read this run: ${s.unscored.map((u) => (u.issue ? `<a href="https://github.com/${esc(u.repository)}/issues/${u.issue}">${esc(u.repository)}#${u.issue}</a>` : esc(u.repository))).join(", ")} (${esc(s.unscored[0].why)}${s.unscored.length > 1 ? " and others" : ""}). They are read again on the next run.</p>` : "";
  const stale = s.stale ? `<p class="warn">${s.stale} row${s.stale === 1 ? " shows its" : "s show their"} last reading (marked *): ${s.stale === 1 ? "it" : "they"} or the scorer's rules changed since, and ${s.stale === 1 ? "it" : "they"} could not be read again this run.</p>` : "";
  const objectives = s.objectives
    .map((o) => `<tr><td><a href="${esc(o.url)}">${esc(o.repository.split("/")[1])}#${o.issue}</a>${o.stale ? " *" : ""}</td><td>${esc(o.title)}</td><td>${esc(NAMES[o.harness] ?? o.harness)}</td><td>${esc(o.endedAt ? o.endedAt.slice(0, 16).replace("T", " ") : "")}</td><td>${esc(o.outcome)}</td><td title="${esc(o.why)}">${esc(o.walkAway)}${o.walkAway === "no" || o.walkAway === "skipped" ? `: ${esc(o.why)}` : ""}</td><td>${esc(costCell(o.cost))}</td></tr>`)
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pendulum scorecard</title>
<style>
body{font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0 auto;max-width:72rem;padding:1rem;color:#1a1a1a;background:#fff}
h1{font-size:1.4rem;margin:.2rem 0}h2{font-size:1.15rem;margin-top:1.6rem}h3{font-size:1rem;margin:1.2rem 0 .3rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}
th,td{border-bottom:1px solid #ddd;padding:.3rem .45rem;text-align:left;vertical-align:top}thead th{border-bottom:2px solid #999}
td:first-child,th[scope=row]{white-space:nowrap}.streak{font-size:1.05rem;padding:.6rem .8rem;border:1px solid #ccc;border-radius:6px}
.warn{color:#8a4b00}.muted{color:#555}dl{margin:0}dt{font-weight:600;margin-top:.4rem}dd{margin:0}
@media (prefers-color-scheme:dark){body{background:#111;color:#e8e8e8}th,td{border-color:#333}thead th{border-color:#666}.streak{border-color:#444}.warn{color:#f0a040}.muted{color:#aaa}a{color:#7ab4ff}}
</style>
</head>
<body>
<h1>Pendulum scorecard</h1>
<p class="muted">As of ${esc(s.asOf)}, counting from ${esc(s.since.tag ?? "")} (${esc(s.since.at)}). Adopters: ${s.repositories.map((r) => `<a href="https://github.com/${esc(r)}">${esc(r)}</a>`).join(", ")}. Regenerated from their GitHub records by bench/score.mjs.</p>
${unscored}${stale}
<h2>Pooled walk-away streak</h2>
<p class="streak">${esc(streakText)}</p>
<h2>By adopter and harness</h2>
${table("All adopters", s.all)}
${s.adopters.map((a) => table(a.repository, a)).join("\n")}
<h2>Objectives</h2>
<div class="scroll"><table>
<thead><tr><th scope="col">Issue</th><th scope="col">Title</th><th scope="col">Harness</th><th scope="col">Ended (UTC)</th><th scope="col">Outcome</th><th scope="col">Walk-away</th><th scope="col">Cost</th></tr></thead>
<tbody>
${objectives}
</tbody></table></div>
<h2>Definitions</h2>
<dl>
${DEFINITIONS.map(([t, d]) => `<dt>${esc(t)}</dt><dd>${esc(d)}</dd>`).join("\n")}
</dl>
<p class="muted">The same numbers: <a href="scorecard.json">scorecard.json</a>.</p>
</body>
</html>
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { in: { type: "string" }, out: { type: "string" } } });
  if (!values.in || !values.out) {
    process.stderr.write("Give --in SCORE.json --out DIR\nSee the header of bench/scorecard-page.mjs for usage.\n");
    process.exit(64);
  }
  let scored;
  try {
    scored = JSON.parse(readFileSync(values.in, "utf8"));
  } catch (error) {
    process.stderr.write(`--in: ${error.message}\n`);
    process.exit(64);
  }
  // A pooled run's JSON (the workflow's), or one repository's --streak JSON.
  const summary = summarize({ ...scored, repositories: scored.repositories ?? [scored.repository] }, { from: scored.streak?.pooled?.from ?? scored.streak?.from ?? null, tag: scored.streak?.tag ?? null });
  mkdirSync(values.out, { recursive: true });
  writeFileSync(join(values.out, "scorecard.json"), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(join(values.out, "index.html"), renderPage(summary));
  process.stderr.write(`${values.out}: index.html and scorecard.json, ${summary.objectives.length} Objective(s)\n`);
}
