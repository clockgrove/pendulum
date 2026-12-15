// `pendulum file-plan` (#898): a plan of many Objectives, as a PRD breaks down, filed in one pass. Each entry becomes an
// issue with its acceptance entries and the files it owns, its blockers as GitHub issue dependencies and its parent as a
// sub-issue, filed as Drafts; `--release` then takes Draft off every Objective of the plan at once. A rerun files
// nothing twice: each issue carries the plan's marker, and a relation is added only where GitHub's own count on the
// issue is short of the plan's. The control flow is steps (steps.mjs): a test answers them with plain values.

import { DRAFT_LABEL } from "./activation.mjs";
import { PRIORITIES, typeProblems } from "./issue-meta.mjs";

/** The marker that ties an issue to its plan entry: `<!-- pendulum-plan:<plan>:<key> -->`. */
export const planMarker = (plan, key) => `<!-- pendulum-plan:${plan}:${key} -->`;
const MARKER = /<!-- pendulum-plan:([a-z0-9][a-z0-9-]{0,63}):([a-z0-9][a-z0-9-]{0,63}) -->/;
const KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** GitHub's own limits on sub-issues: 100 per parent and 8 levels of nesting (GitHub Docs, Adding sub-issues). */
export const SUB_ISSUES_MAX = 100;
export const SUB_ISSUE_LEVELS = 8;

/**
 * The problems with a plan, as lines; empty when it can be filed. A plan is `{plan, objectives: [...]}`: `plan` and each
 * entry's `key` are slugs; an entry is an Objective (`goal`, `acceptance`: a non-empty list, optional `context`,
 * `files`, `labels`) unless `objective: false`, a tracking issue (`body`) that only parents others. Every entry has a
 * `priority`, P0 to P2, and, where the owner has issue types (`types`, per issue-meta.mjs typeProblems; omitted: not
 * checked), a `type` among them (#918). `blockedBy` names Objectives' keys, with no cycle; `parent` names a tracking entry's key,
 * within GitHub's limits.
 */
export function planProblems(input, { types } = {}) {
  const out = [];
  if (!input || typeof input !== "object") return ["the plan is no JSON object"];
  if (!KEY.test(String(input.plan ?? ""))) out.push(`"plan" must be a slug (a-z, 0-9, -), not ${JSON.stringify(input.plan)}`);
  const items = Array.isArray(input.objectives) ? input.objectives : null;
  if (!items?.length) return [...out, `"objectives" must be a non-empty list`];
  const byKey = new Map();
  for (const [i, o] of items.entries()) {
    const at = `objectives[${i}]${o?.key ? ` (${o.key})` : ""}`;
    if (!o || typeof o !== "object") {
      out.push(`${at} is no object`);
      continue;
    }
    if (!KEY.test(String(o.key ?? ""))) out.push(`${at}: "key" must be a slug (a-z, 0-9, -)`);
    else if (byKey.has(o.key)) out.push(`${at}: key ${o.key} is used twice`);
    else byKey.set(o.key, o);
    if (!String(o.title ?? "").trim()) out.push(`${at}: "title" is empty`);
    if (!PRIORITIES.includes(o.priority)) out.push(`${at}: "priority" is P0, P1 or P2, not ${JSON.stringify(o.priority ?? null)}`);
    if (types !== undefined) for (const m of typeProblems(o.type ?? null, types)) out.push(`${at}: "type": ${m}`);
    if (o.objective === false) {
      if (o.blockedBy?.length) out.push(`${at}: a tracking issue has no blockers`);
      continue;
    }
    if (!String(o.goal ?? "").trim()) out.push(`${at}: "goal" is empty`);
    if (!Array.isArray(o.acceptance) || !o.acceptance.length || o.acceptance.some((a) => !String(a ?? "").trim())) out.push(`${at}: "acceptance" must be a non-empty list of entries`);
    if (o.files !== undefined && (!Array.isArray(o.files) || o.files.some((f) => typeof f !== "string" || !f.trim()))) out.push(`${at}: "files" must be a list of paths`);
    if (o.labels !== undefined && (!Array.isArray(o.labels) || o.labels.some((l) => typeof l !== "string" || !l.trim()))) out.push(`${at}: "labels" must be a list of label names`);
  }
  for (const o of byKey.values()) {
    for (const b of o.blockedBy ?? []) {
      const to = byKey.get(b);
      if (!to) out.push(`${o.key}: blocked by ${b}, which is no key of this plan`);
      else if (to.objective === false) out.push(`${o.key}: blocked by ${b}, a tracking issue`);
    }
    if (o.parent !== undefined) {
      const p = byKey.get(o.parent);
      if (!p) out.push(`${o.key}: parent ${o.parent} is no key of this plan`);
      else if (p.objective !== false) out.push(`${o.key}: parent ${o.parent} is an Objective; a parent is a tracking issue (objective: false)`);
    }
  }
  const children = new Map();
  for (const o of byKey.values()) if (byKey.has(o.parent)) children.set(o.parent, (children.get(o.parent) ?? 0) + 1);
  for (const [p, n] of children) if (n > SUB_ISSUES_MAX) out.push(`${p}: ${n} sub-issues; GitHub takes ${SUB_ISSUES_MAX} per parent`);
  for (const o of byKey.values()) {
    let depth = 1;
    const seen = new Set([o.key]);
    for (let p = byKey.get(o.parent); p; p = byKey.get(p.parent)) {
      if (seen.has(p.key)) {
        out.push(`${o.key}: its parents form a cycle`);
        break;
      }
      seen.add(p.key);
      depth += 1;
    }
    if (depth > SUB_ISSUE_LEVELS) out.push(`${o.key}: ${depth} levels of sub-issues; GitHub takes ${SUB_ISSUE_LEVELS}`);
  }
  const cycle = blockerCycle(byKey);
  if (cycle) out.push(`blockers form a cycle: ${cycle.join(" → ")}`);
  return out;
}

/** A cycle among the entries' `blockedBy`, as its keys (the first again at the end), or null. */
function blockerCycle(byKey) {
  const state = new Map();
  const path = [];
  const visit = (k) => {
    if (state.get(k) === "done") return null;
    if (state.get(k) === "open") return [...path.slice(path.indexOf(k)), k];
    state.set(k, "open");
    path.push(k);
    for (const b of byKey.get(k)?.blockedBy ?? []) {
      if (!byKey.has(b)) continue;
      const c = visit(b);
      if (c) return c;
    }
    path.pop();
    state.set(k, "done");
    return null;
  };
  for (const k of byKey.keys()) {
    const c = visit(k);
    if (c) return c;
  }
  return null;
}

/** An entry's issue body: the zone line, Goal, Acceptance and Context (the files it owns), then the plan's marker. */
export function planBody(plan, o, zone = "") {
  const head = zone ? `${zone}\n\n` : "";
  if (o.objective === false) return `${head}${String(o.body ?? "").trim()}\n\n${planMarker(plan, o.key)}\n`;
  const context = [String(o.context ?? "").trim(), o.files?.length ? `Files this Objective owns: ${o.files.map((f) => `\`${f}\``).join(", ")}.` : ""].filter(Boolean).join("\n\n");
  return `${head}## Goal\n\n${String(o.goal).trim()}\n\n## Acceptance\n\n${o.acceptance.map((a) => `- ${String(a).trim()}`).join("\n")}\n${context ? `\n## Context\n\n${context}\n` : ""}\n${planMarker(plan, o.key)}\n`;
}

/** An entry's labels: its priority, with an Objective's role and Draft labels, then its own. */
export const planLabels = (o) => [...(o.objective === false ? [] : ["pendulum:objective", DRAFT_LABEL]), ...(o.priority ? [o.priority] : []), ...(o.labels ?? [])];

/**
 * The plan's issues already on GitHub, by key, from the repository's issues (every state): `{number, id, labels,
 * blockedBy (GitHub's total), subIssues (GitHub's total)}`. Only an issue whose body carries this plan's marker counts.
 */
export function filedOf(plan, issues) {
  const out = new Map();
  for (const i of issues || []) {
    if (i.pull_request) continue;
    const m = MARKER.exec(String(i.body ?? ""));
    if (!m || m[1] !== plan || out.has(m[2])) continue;
    out.set(m[2], { number: i.number, id: i.id, labels: (i.labels || []).map((l) => (typeof l === "string" ? l : l.name)), blockedBy: i.issue_dependencies_summary?.total_blocked_by ?? 0, subIssues: i.sub_issues_summary?.total ?? 0 });
  }
  return out;
}

/**
 * Every issue of the repository as steps: `{read: "issues"}` (the listing), then `{read: "issue", number}` for each number
 * above the highest it shows (answer null when GitHub has none), until GitHub has none: the listing trails issues
 * created seconds before (seen on scratch: a rerun right after a filing missed the newest one and filed it again), while
 * a read by number is current.
 */
export function* allIssuesSteps() {
  const issues = [...((yield { read: "issues" }) || [])];
  for (let n = Math.max(0, ...issues.map((i) => i.number)) + 1; ; n += 1) {
    const i = yield { read: "issue", number: n };
    if (!i) return issues;
    issues.push(i);
  }
}

/**
 * Filing as steps: every issue of the repository (allIssuesSteps), `{write: "issue", key, title, body, labels, type}` for
 * each entry not filed yet (answer `{number, id}`), then for each relation GitHub's count says is missing:
 * `{read: "blocked-by" | "sub-issues", number}` (the numbers there now) when the issue existed before this run, and
 * `{write: "blocked-by", number, blocker: id}` or `{write: "sub-issue", number: parent, child: id}` for each one absent.
 * Returns `{filed: Map key → number, created: [keys], relations: n}`.
 */
export function* filePlanSteps(plan, { zone = "" } = {}) {
  const filed = filedOf(plan.plan, yield* allIssuesSteps());
  const fresh = new Set();
  for (const o of plan.objectives) {
    if (filed.has(o.key)) continue;
    const got = yield { write: "issue", key: o.key, title: o.title, body: planBody(plan.plan, o, zone), labels: planLabels(o), type: o.type ?? null };
    filed.set(o.key, { number: got.number, id: got.id, labels: planLabels(o), blockedBy: 0, subIssues: 0 });
    fresh.add(o.key);
  }
  let relations = 0;
  // What an issue holds now: nothing for one this run created; else read when GitHub's count is short of the plan's.
  const present = function* (key, kind, wanted) {
    const f = filed.get(key);
    if (fresh.has(key) || (kind === "blocked-by" ? f.blockedBy : f.subIssues) === 0) return new Set();
    if ((kind === "blocked-by" ? f.blockedBy : f.subIssues) >= wanted) return null;
    return new Set(yield { read: kind, number: f.number });
  };
  for (const o of plan.objectives) {
    const blockers = o.blockedBy ?? [];
    if (!blockers.length) continue;
    const have = yield* present(o.key, "blocked-by", blockers.length);
    if (!have) continue;
    for (const b of blockers) {
      if (have.has(filed.get(b).number)) continue;
      yield { write: "blocked-by", number: filed.get(o.key).number, blocker: filed.get(b).id };
      relations += 1;
    }
  }
  const kids = new Map();
  for (const o of plan.objectives) if (o.parent) kids.set(o.parent, [...(kids.get(o.parent) ?? []), o.key]);
  for (const [p, keys] of kids) {
    const have = yield* present(p, "sub-issues", keys.length);
    if (!have) continue;
    for (const k of keys) {
      if (have.has(filed.get(k).number)) continue;
      yield { write: "sub-issue", number: filed.get(p).number, child: filed.get(k).id };
      relations += 1;
    }
  }
  return { filed: new Map([...filed].map(([k, f]) => [k, f.number])), created: [...fresh], relations };
}

/** A filing's result (filePlanSteps) as `pendulum file-plan --json` prints it: `{plan, filed: {key: number}, created: [keys], relations}`. */
export const filedRecord = (plan, r) => ({ plan: plan.plan, filed: Object.fromEntries(r.filed), created: r.created, relations: r.relations });

/**
 * Release as steps: every issue of the repository (allIssuesSteps), then `{write: "undraft", number}` for each of the plan's Objectives still a
 * Draft. Refused (`{missing}`, nothing written) while any entry of the plan is not filed, or GitHub counts fewer of its
 * blockers or sub-issues than the plan names: a partly filed plan would start Objectives whose blockers are not linked. Returns `{released: [numbers]}` or `{missing: [keys]}`.
 */
export function* releasePlanSteps(plan) {
  const filed = filedOf(plan.plan, yield* allIssuesSteps());
  const kids = new Map();
  for (const o of plan.objectives) if (o.parent) kids.set(o.parent, (kids.get(o.parent) ?? 0) + 1);
  // Filed, and its relations linked by GitHub's own counts: a filing run cut short before its relations is not done.
  const missing = plan.objectives.filter((o) => {
    const f = filed.get(o.key);
    return !f || f.blockedBy < (o.blockedBy?.length ?? 0) || f.subIssues < (kids.get(o.key) ?? 0);
  }).map((o) => o.key);
  if (missing.length) return { missing };
  const released = [];
  for (const o of plan.objectives) {
    const f = filed.get(o.key);
    if (o.objective === false || !f.labels.includes(DRAFT_LABEL)) continue;
    yield { write: "undraft", number: f.number };
    released.push(f.number);
  }
  return { released };
}
