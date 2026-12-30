// Local validation costs. Keep individual runs on GitHub, including failed and partial runs. The card and report
// each take one observation per command per change, so an extra review round gives that change no extra weight.
import { lstatSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_CHARS } from "./stage-time.mjs";
import { codeSpan } from "./card-kit.mjs";
import { writeNew } from "./fsafe.mjs";

const KINDS = new Set(["full", "path", "shard", "base", "proof", "named", "handover", "control", "regeneration"]);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
function machineOf({ system, arch, threads }) {
  return typeof system === "string" && system && typeof arch === "string" && arch && count(threads) && threads > 0 ? { system, arch, threads } : null;
}
const checkKey = (r) => JSON.stringify([r.command, r.machine.system, r.machine.arch, r.machine.threads]);
const timestamp = (t) => count(t) && Number.isFinite(new Date(t).getTime());

/** Optional fields on a command in the steps line and the summary. No kind means no local cost record. */
export function checkFields(r) {
  if (!KINDS.has(r?.kind)) return {};
  const fields = { kind: r.kind };
  const machine = machineOf(r.machine ?? {});
  if (machine) fields.machine = machine;
  if (Number.isFinite(r.cpuSeconds) && r.cpuSeconds >= 0) fields.cpuSeconds = r.cpuSeconds;
  if (count(r.peakBytes) && r.peakBytes > 0 && (r.peak === "sampled" || r.peak === "exact")) Object.assign(fields, { peakBytes: r.peakBytes, peak: r.peak });
  return fields;
}

/** A stage's local commands. Wall time is the command's own span, never divided between concurrent commands. */
export function stageChecks(steps) {
  return readChecks((steps?.commands ?? []).map((c) => ({ ...c, at: c.ms[1], wallMs: c.ms[1] - c.ms[0] })));
}

/** Read only recorded values. Losing one counter leaves the others usable. */
export function readChecks(list) {
  return (Array.isArray(list) ? list : []).filter((r) => KINDS.has(r?.kind) && typeof r.command === "string" && r.command && timestamp(r.at))
    .map((r) => ({ command: r.command, at: r.at, ...(count(r.wallMs) ? { wallMs: r.wallMs } : {}), ok: r.ok === true, ...checkFields(r) })).filter((r) => r.machine);
}

function latest(runs, key = checkKey) {
  const byCommand = new Map();
  for (const r of runs) {
    if (r.kind !== "full" || !r.ok) continue;
    const k = key(r);
    const was = byCommand.get(k);
    if (!was || r.at >= was.at) byCommand.set(k, r);
  }
  return [...byCommand.values()];
}

const figures = (r) => ({ wallMs: r.wallMs ?? null, cpuSeconds: r.cpuSeconds ?? null, peakBytes: r.peakBytes ?? null, peak: r.peak ?? null });
const wall = (row) => (row.runs ? row.runs.at(-1) : row).wallMs ?? -1;
const largest = (a, b) => wall(b) - wall(a) || a.command.localeCompare(b.command);

/** Compare with a different Objective merged earlier in this repository. Missing figures have no difference. */
export function checkRows(d, previous = new Map()) {
  return latest(d.stages.flatMap((s) => stageChecks(s.steps)), (r) => r.command).sort(largest).map((r) => {
    const before = previous.get(checkKey(r));
    const row = { command: r.command, ...figures(r) };
    if (before && before.issue !== d.issue && before.merged < Date.parse(d.ended)) {
      row.since = before.issue;
      row.delta = {};
      for (const k of ["wallMs", "cpuSeconds", "peakBytes"]) {
        if (r[k] != null && before[k] != null && (k !== "peakBytes" || r.peak === before.peak)) row.delta[k] = r[k] - before[k];
      }
    }
    return row;
  });
}

/** The report already scopes and verifies the records of a single repository. Oldest to newest by run end. */
export function checkTrends(changes) {
  const byCommand = new Map();
  for (const { issue, runs } of changes) {
    for (const r of latest(runs)) {
      const key = checkKey(r);
      if (!byCommand.has(key)) byCommand.set(key, { command: r.command, machine: r.machine, runs: [] });
      byCommand.get(key).runs.push({ issue, at: r.at, ...figures(r) });
    }
  }
  for (const { runs } of byCommand.values()) runs.sort((a, b) => a.at - b.at);
  return [...byCommand.values()].sort(largest);
}

const mib = 1024 ** 2;
// Three significant digits keep the three figures and their changes on a short line.
const number = (v) => Number(v.toPrecision(3));
const amount = (n, unit) => n == null ? "unknown" : number(n) + unit;
const difference = (n, scale, unit) => n == null ? "" : ` (${n > 0 ? "+" : ""}${amount(n / scale, unit)})`;

/** The card and the report use the same units. Only the card compares with an earlier merge. */
export function checkCells(r) {
  return [
    amount(r.wallMs == null ? null : r.wallMs / 1000, "s") + difference(r.delta?.wallMs, 1000, "s"),
    amount(r.cpuSeconds, "s") + difference(r.delta?.cpuSeconds, 1, "s"),
    amount(r.peakBytes == null ? null : r.peakBytes / mib, " MiB") + difference(r.delta?.peakBytes, mib, " MiB") + (r.peak === "sampled" ? " sampled" : ""),
  ];
}

export function checkLines(d) {
  const rows = checkRows(d, d.previous);
  if (!rows.length) return [];
  return [["**Local checks** · last full pass · wall / CPU / peak", ...rows.map((r) => {
    const since = r.since && Object.keys(r.delta).length ? ` vs ${codeSpan("#" + r.since)}` : "";
    return `- ${codeSpan(r.command.length > COMMAND_CHARS ? r.command.slice(0, COMMAND_CHARS) + "…" : r.command)} ${checkCells(r).join(" / ")}${since}`;
  })].join("\n")];
}

// One cache per clone. Only a successfully posted merge summary can advance it. Losing the file loses comparisons
// until another merge, never the measurements. An unchanged file costs one stat however many cards the loop writes.
const cached = new Map();
function previousChecks(file, repo) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) return new Map();
    const key = [repo, stat.ino, stat.mtimeMs, stat.size].join(":");
    const last = cached.get(file);
    if (last?.key === key) return last.rows;
    const data = JSON.parse(readFileSync(file, "utf8"));
    const rows = new Map();
    if (data.repo === repo && Array.isArray(data.runs)) {
      for (const r of data.runs) {
        const [run] = readChecks([r]);
        if (run?.kind === "full" && run.ok && count(r.issue) && timestamp(r.merged)) rows.set(checkKey(run), { ...run, issue: r.issue, merged: r.merged });
      }
    }
    cached.set(file, { key, rows });
    return rows;
  } catch {
    return new Map();
  }
}

export function checkHistory(dir, repository) {
  if (!dir) return null;
  const file = join(dir, "check-costs.json");
  const repo = repository.toLowerCase();
  return {
    get previous() { return previousChecks(file, repo); },
    keep(summary) {
      const merged = Date.parse(summary?.merged);
      if (!count(merged)) return;
      const runs = latest(summary.stages.flatMap((s) => s.checks ?? []));
      if (!runs.length) return;
      const rows = new Map(previousChecks(file, repo));
      const newer = runs.filter((r) => (rows.get(checkKey(r))?.merged ?? -1) < merged);
      if (!newer.length) return;
      for (const r of newer) rows.set(checkKey(r), { ...r, issue: summary.issue, merged });
      try {
        const tmp = file + "." + process.pid + ".tmp";
        writeNew(tmp, JSON.stringify({ repo, runs: [...rows.values()] }));
        renameSync(tmp, file);
      } catch {
        // No comparison on the next card.
      }
    },
  };
}
