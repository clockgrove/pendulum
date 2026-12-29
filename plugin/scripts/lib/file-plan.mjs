// `pendulum file-plan` (#898): a plan of many Objectives, as a PRD breaks down, filed in one pass. Each entry becomes an
// issue with its acceptance entries and the files it owns (or the Markdown body file it names), its blockers as GitHub
// issue dependencies and its parent as a sub-issue, filed as Drafts; `--release` then takes Draft off every Objective of
// the plan at once, and `--check` validates the plan and reads what is filed, writing nothing. A rerun files nothing
// twice: each issue carries the plan's marker, and a relation is added only where GitHub's own count on the issue is
// short of the plan's. The control flow is steps (steps.mjs): a test answers them with plain values.

import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isZoneLine } from "./clock.mjs";
import { codeFence, unwrapMarkdown } from "./unwrap.mjs";
import { DRAFT_LABEL } from "./activation.mjs";
import { PRIORITIES, typeProblems } from "./issue-meta.mjs";
import { acceptanceEntries } from "./logic.mjs";

/** The marker that ties an issue to its plan entry: `<!-- pendulum-plan:<plan>:<key> -->`. */
export const planMarker = (plan, key) => `<!-- pendulum-plan:${plan}:${key} -->`;
const SLUG = "[a-z0-9][a-z0-9-]{0,63}";
const MARKER = new RegExp(planMarker(`(${SLUG})`, `(${SLUG})`));
/** An issue's own marker: the last one in its body, which planBody writes below everything it quotes (text a person adds after it keeps it). */
const lastMarker = (body) => [...String(body ?? "").matchAll(new RegExp(MARKER.source, "g"))].at(-1) ?? null;
const KEY = new RegExp(`^${SLUG}$`);
const isKey = (value) => typeof value === "string" && KEY.test(value);
/** GitHub's own limits on sub-issues: 100 per parent and 8 levels of nesting (GitHub Docs, Adding sub-issues). */
export const SUB_ISSUES_MAX = 100;
export const SUB_ISSUE_LEVELS = 8;
/** The most characters GitHub takes in an issue's body. */
export const ISSUE_BODY_MAX = 65_536;
/** `pendulum file-plan --json`'s record (filePlanRecord). */
export const PLAN_SCHEMA = "pendulum-file-plan/1";
/** The fields a `bodyFile` replaces on an Objective entry. */
const BODY_FIELDS = ["goal", "acceptance", "context", "files"];

/**
 * One problem with a plan: the entry's `key` (null for the plan itself), its `kind` (a code to decide on), the body
 * `file` and its 1-based `line` and `section` where it lies in one (else null), what is wrong, and the `fix` where one
 * edit makes it right.
 */
export const problemOf = (key, kind, problem, { file = null, line = null, section = null, fix = null } = {}) => ({ key, kind, file, line, section, problem, fix });

/** A problem as one line: where (file:line, section), what, and the fix. */
export const problemLine = (p) => `${p.file ? `${p.file}${p.line ? `:${p.line}` : ""}${p.section ? ` (## ${p.section})` : ""}: ` : ""}${p.problem}${p.fix ? `; fix: ${p.fix}` : ""}`;

/**
 * The problems with a plan's JSON (problemOf each); empty when it can be filed. A plan is `{plan, objectives: [...]}`:
 * `plan` and each entry's `key` are slugs; an entry is an Objective (`goal`, `acceptance`: a non-empty list, optional
 * `context`, `files`, `labels`; or instead of the first four a `bodyFile`, planBodyFiles) unless `objective: false`, a
 * tracking issue (`body` or `bodyFile`) that only parents others. Every entry has a `priority`, P0 to P2, and, where the
 * owner has issue types (`types`, per issue-meta.mjs typeProblems; omitted: not checked), a `type` among them (#918).
 * `blockedBy` names Objectives' keys, with no cycle; `parent` names another entry's key, within GitHub's limits: a
 * tracking issue, or an Objective, which is then a project's parent (project.mjs) and starts once its sub-issues close.
 * `separate` (planStated) is refused for nothing: a plan filed before it existed is filed as it was.
 */
export function planProblems(input, { types } = {}) {
  const out = [];
  const bad = (key, kind, problem, more) => out.push(problemOf(key, kind, problem, more));
  if (!input || typeof input !== "object") return [problemOf(null, "plan", "the plan is no JSON object")];
  if (!isKey(input.plan)) bad(null, "plan", `"plan" must be a string slug (a-z, 0-9, -), not ${JSON.stringify(input.plan)}`);
  const items = Array.isArray(input.objectives) ? input.objectives : null;
  if (!items?.length) return [...out, problemOf(null, "objectives", `"objectives" must be a non-empty list`)];
  const byKey = new Map();
  for (const [i, o] of items.entries()) {
    const at = `objectives[${i}]${o?.key ? ` (${o.key})` : ""}`;
    if (!o || typeof o !== "object") {
      bad(null, "entry", `${at} is no object`);
      continue;
    }
    const key = typeof o.key === "string" ? o.key : null;
    if (!isKey(o.key)) bad(key, "key", `${at}: "key" must be a string slug (a-z, 0-9, -)`);
    else if (byKey.has(o.key)) bad(key, "key", `${at}: key ${o.key} is used twice`);
    else byKey.set(o.key, o);
    if (!String(o.title ?? "").trim()) bad(key, "title", `${at}: "title" is empty`);
    if (!PRIORITIES.includes(o.priority)) bad(key, "priority", `${at}: "priority" is P0, P1 or P2, not ${JSON.stringify(o.priority ?? null)}`);
    if (types !== undefined) for (const m of typeProblems(o.type ?? null, types)) bad(key, "type", `${at}: "type": ${m}`);
    if (o.labels !== undefined && (!Array.isArray(o.labels) || o.labels.some((l) => typeof l !== "string" || !l.trim()))) bad(key, "labels", `${at}: "labels" must be a list of label names`);
    if (o.bodyFile !== undefined && (typeof o.bodyFile !== "string" || !o.bodyFile.trim())) bad(key, "body-file", `${at}: "bodyFile" must be a path relative to the plan file, not ${JSON.stringify(o.bodyFile)}`);
    if (o.objective === false) {
      if (o.blockedBy?.length) bad(key, "tracking-blockers", `${at}: a tracking issue has no blockers`);
      if (o.bodyFile !== undefined && o.body !== undefined) bad(key, "body-and-file", `${at}: a tracking issue takes "body" or "bodyFile", not both`, { fix: `drop "body" and keep the text in ${o.bodyFile}, or drop "bodyFile"` });
      continue;
    }
    if (o.bodyFile !== undefined) {
      const mixed = BODY_FIELDS.filter((f) => o[f] !== undefined);
      if (mixed.length) bad(key, "fields-and-file", `${at}: "bodyFile" replaces ${BODY_FIELDS.map((f) => `"${f}"`).join(", ")}, and this entry also has ${mixed.map((f) => `"${f}"`).join(", ")}`, { fix: `move them into ${o.bodyFile} (## Goal, ## Acceptance, ## Context) and drop them from the entry, or drop "bodyFile"` });
      continue;
    }
    if (!String(o.goal ?? "").trim()) bad(key, "goal", `${at}: "goal" is empty`);
    if (!Array.isArray(o.acceptance) || !o.acceptance.length || o.acceptance.some((a) => !String(a ?? "").trim())) bad(key, "acceptance", `${at}: "acceptance" must be a non-empty list of entries`);
    if (o.files !== undefined && (!Array.isArray(o.files) || o.files.some((f) => typeof f !== "string" || !f.trim()))) bad(key, "files", `${at}: "files" must be a list of paths`);
  }
  for (const o of byKey.values()) {
    if (o.blockedBy != null && !Array.isArray(o.blockedBy)) bad(o.key, "blocker", `${o.key}: "blockedBy" must be a list of keys, not ${JSON.stringify(o.blockedBy)}`, { fix: `write it as [${JSON.stringify(o.blockedBy)}]` });
    for (const b of Array.isArray(o.blockedBy) ? o.blockedBy : []) {
      const to = byKey.get(b);
      if (!to) bad(o.key, "blocker", `${o.key}: blocked by ${b}, which is no key of this plan`);
      else if (to.objective === false) bad(o.key, "blocker", `${o.key}: blocked by ${b}, a tracking issue`);
    }
    if (o.parent !== undefined) {
      const p = byKey.get(o.parent);
      if (!p) bad(o.key, "parent", `${o.key}: parent ${o.parent} is no key of this plan`);
      // A parent waits for its sub-issues as it is; blocked by one, its compare could not run before they start. (The other
      // way round is a cycle: blockerCycle.)
      if (p && Array.isArray(p.blockedBy) && p.blockedBy.includes(o.key)) bad(p.key, "blocker", `${p.key}: blocked by its own sub-issue ${o.key}; a parent waits for its sub-issues as it is`, { fix: `drop ${o.key} from its "blockedBy"` });
    }
  }
  const children = new Map();
  for (const o of byKey.values()) if (byKey.has(o.parent)) children.set(o.parent, (children.get(o.parent) ?? 0) + 1);
  for (const [p, n] of children) if (n > SUB_ISSUES_MAX) bad(p, "sub-issues", `${p}: ${n} sub-issues; GitHub takes ${SUB_ISSUES_MAX} per parent`);
  for (const o of byKey.values()) {
    let depth = 1;
    const seen = new Set([o.key]);
    for (let p = byKey.get(o.parent); p; p = byKey.get(p.parent)) {
      if (seen.has(p.key)) {
        bad(o.key, "parent", `${o.key}: its parents form a cycle`);
        break;
      }
      seen.add(p.key);
      depth += 1;
    }
    if (depth > SUB_ISSUE_LEVELS) bad(o.key, "sub-issues", `${o.key}: ${depth} levels of sub-issues; GitHub takes ${SUB_ISSUE_LEVELS}`);
  }
  const cycle = blockerCycle(byKey);
  if (cycle) bad(null, "blocker", `blockers form a cycle: ${cycle.join(" → ")} (an Objective that is a parent waits for each of its sub-issues as for a blocker)`);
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
    const blockers = byKey.get(k)?.blockedBy;
    // A parent Objective waits for its sub-issues as for blockers: a blocker that leads back through one never clears.
    const kids = byKey.get(k)?.objective === false ? [] : [...byKey.values()].filter((o) => o.parent === k).map((o) => o.key);
    for (const b of [...(Array.isArray(blockers) ? blockers : []), ...kids]) {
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

/**
 * The problems with a body file's text (`text`, decoded), as problemOf's `{kind, line, section, problem, fix}` without
 * key and file: a zone line outside a code fence or a plan marker anywhere, a fence included (file-plan writes both
 * itself, and a quoted marker of another entry is still one); and for an Objective
 * (`objective`), a non-empty Goal section and an Acceptance section with at least one entry by the worker's own parser
 * (logic.mjs acceptanceEntries): headings whose text is exactly Goal or Acceptance, any level, as that parser reads them.
 */
export function bodyTextProblems(text, { objective = true } = {}) {
  const out = [];
  const bad = (kind, problem, line, section, fix) => out.push({ kind, line, section, problem, fix });
  if (!text.trim()) return [{ kind: "empty", line: null, section: null, problem: "the file is empty", fix: objective ? "write the Objective's ## Goal and ## Acceptance in it" : "write the tracking issue's text in it" }];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const headings = [];
  const fence = codeFence();
  for (const [i, raw] of lines.entries()) {
    if (MARKER.test(raw)) bad("plan-marker", "a plan marker; file-plan writes the entry's marker below the body itself, and one here, even in a code fence, would tie the issue to another entry", i + 1, null, `delete line ${i + 1}, or write the marker without its <!-- -->`);
    const part = fence.read(raw);
    if (part === "delimiter") lines[i] = "";
    if (part) continue;
    if (isZoneLine(raw)) bad("zone-line", "a zone line; file-plan writes this machine's zone line above the body itself", i + 1, null, `delete line ${i + 1}`);
    const h = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(raw);
    if (h) headings.push({ at: i, level: h[1].length, name: h[2].toLowerCase() });
  }
  if (!objective) return out;
  const section = (name) => {
    const k = headings.findIndex((h) => h.name === name);
    if (k < 0) return null;
    const end = headings.slice(k + 1).find((h) => h.level <= headings[k].level)?.at ?? lines.length;
    return { line: headings[k].at + 1, text: lines.slice(headings[k].at + 1, end).join("\n") };
  };
  const goal = section("goal");
  if (!goal) bad("no-goal", 'no "## Goal" section', null, "Goal", 'add a "## Goal" heading above "## Acceptance", with the outcome the Objective delivers under it');
  else if (!goal.text.trim()) bad("empty-goal", '"## Goal" is empty', goal.line, "Goal", `write the outcome the Objective delivers under line ${goal.line}`);
  if (!acceptanceEntries(text).length) {
    const acc = section("acceptance");
    if (!acc) bad("no-acceptance", 'no "## Acceptance" section', null, "Acceptance", 'add a "## Acceptance" heading with one "- " list item per checkable outcome');
    else bad("no-entries", '"## Acceptance" has no entry the worker reads', acc.line, "Acceptance", 'write each entry as a top-level list item ("- ..." at the start of its line, outside a code fence) under the heading');
  }
  return out;
}

/** The first 1-based line of `bytes` that is not UTF-8, or null when all of it is. */
function badUtf8Line(bytes) {
  const strict = new TextDecoder("utf-8", { fatal: true });
  let line = 1;
  let from = 0;
  for (let i = 0; i <= bytes.length; i += 1) {
    if (i < bytes.length && bytes[i] !== 0x0a) continue;
    try {
      strict.decode(bytes.subarray(from, i));
    } catch {
      return line;
    }
    line += 1;
    from = i + 1;
  }
  return null;
}

/**
 * Each Objective's or tracking entry's `bodyFile`, read: `{bodies: Map key → {path (as the plan names it), real,
 * sha256 (of its bytes), text}, problems}`. The path is relative to the plan file's directory and its real path (links
 * followed) must lie inside that directory; the file must be UTF-8 (a byte-order mark is dropped) and pass
 * bodyTextProblems. Entries planProblems refuses for their `bodyFile` are skipped.
 */
export function planBodyFiles(plan, planFile) {
  const bodies = new Map();
  const problems = [];
  const dir = dirname(resolve(planFile));
  const root = realpathSync(dir);
  for (const o of Array.isArray(plan?.objectives) ? plan.objectives : []) {
    if (!isKey(o?.key) || typeof o.bodyFile !== "string" || !o.bodyFile.trim()) continue;
    const file = o.bodyFile;
    const bad = (kind, problem, fix, more = {}) => problems.push(problemOf(o.key, kind, problem, { file, fix, ...more }));
    let real;
    try {
      real = realpathSync(resolve(dir, file));
    } catch {
      bad("no-file", `no such file (${resolve(dir, file)})`, `write it, or name the right path, relative to the plan's directory ${dir}`);
      continue;
    }
    const inside = relative(root, real);
    if (!inside || inside.split(sep)[0] === ".." || isAbsolute(inside)) {
      bad("outside", `its real path ${real} is outside the plan's directory ${root}`, "move or copy the file into the plan's directory and name it from there");
      continue;
    }
    let bytes;
    try {
      if (!statSync(real).isFile()) {
        bad("no-file", `${real} is no regular file`, "name a Markdown file");
        continue;
      }
      bytes = readFileSync(real);
    } catch (e) {
      bad("unreadable", `${real} cannot be read (${e?.code ?? "an error"})`, "make the file readable by this user (chmod u+r) and check again");
      continue;
    }
    const notUtf8 = badUtf8Line(bytes);
    if (notUtf8) {
      bad("not-utf8", "not UTF-8", `save the file as UTF-8 (line ${notUtf8} is the first that is not)`, { line: notUtf8 });
      continue;
    }
    const text = new TextDecoder("utf-8").decode(bytes);
    for (const p of bodyTextProblems(text, { objective: o.objective !== false })) problems.push(problemOf(o.key, p.kind, p.problem, { file, ...p }));
    bodies.set(o.key, { path: file, real, sha256: createHash("sha256").update(bytes).digest("hex"), text });
  }
  return { bodies, problems };
}

/** An entry's issue body: the zone line, Goal, Acceptance and Context (the files it owns), or its body file's `text`, then the plan's marker. */
export function planBody(plan, o, zone = "", text = null) {
  const head = zone ? `${zone}\n\n` : "";
  if (text !== null || o.objective === false) return `${head}${unwrapMarkdown(String(text ?? o.body ?? "").trim())}\n\n${planMarker(plan, o.key)}\n`;
  const context = [String(o.context ?? "").trim(), o.files?.length ? `Files this Objective owns: ${o.files.map((f) => `\`${f}\``).join(", ")}.` : ""].filter(Boolean).join("\n\n");
  return `${head}## Goal\n\n${String(o.goal).trim()}\n\n## Acceptance\n\n${o.acceptance.map((a) => `- ${String(a).trim()}`).join("\n")}\n${context ? `\n## Context\n\n${context}\n` : ""}\n${planMarker(plan, o.key)}\n`;
}

/**
 * The entries whose issue body, with the zone line and marker file-plan adds (planBody), is past GitHub's limit; for a
 * plan planProblems passes, and only the body files planBodyFiles could read (`bodies`).
 */
export function bodyLengthProblems(plan, bodies, zone = "") {
  const out = [];
  for (const o of plan.objectives) {
    if (o.bodyFile !== undefined && !bodies.has(o.key)) continue;
    const n = planBody(plan.plan, o, zone, bodies.get(o.key)?.text ?? null).length;
    if (n <= ISSUE_BODY_MAX) continue;
    const file = bodies.get(o.key)?.path ?? null;
    out.push(problemOf(o.key, "too-long", `the issue body would be ${n} characters, zone line and plan marker included; GitHub takes ${ISSUE_BODY_MAX}`, { file, fix: `cut ${n - ISSUE_BODY_MAX} characters${file ? ` from ${file}` : ""}` }));
  }
  return out;
}

/**
 * Every problem with a plan before file-plan reads GitHub's issues: planProblems with the owner's `types`, then (unless
 * `release`, which reads no body) each body file (planBodyFiles) and, for a plan with no problem of its own, each body's
 * length under `zone` (bodyLengthProblems). Returns `{bodies, problems}`.
 */
export function filePlanProblems(plan, planFile, { types, zone = "", release = false } = {}) {
  const own = planProblems(plan, { types });
  if (release) return { bodies: new Map(), problems: own };
  const { bodies, problems } = planBodyFiles(plan, planFile);
  return { bodies, problems: [...own, ...problems, ...(own.length ? [] : bodyLengthProblems(plan, bodies, zone))] };
}

/** An entry's labels: its priority, with an Objective's role and Draft labels, then its own. */
export const planLabels = (o) => [...(o.objective === false ? [] : ["pendulum:objective", DRAFT_LABEL]), ...(o.priority ? [o.priority] : []), ...(o.labels ?? [])];

/**
 * The plan's issues already on GitHub, by key, from the repository's issues (every state): `{number, id, url, labels,
 * blockedBy (GitHub's total), subIssues (GitHub's total)}`. Only an issue whose last marker is this plan's counts: planBody
 * writes it below the body, so a marker quoted above it names nothing, and notes a person adds below it keep it.
 */
export function filedOf(plan, issues) {
  const out = new Map();
  for (const i of issues || []) {
    if (i.pull_request) continue;
    const m = lastMarker(i.body);
    if (!m || m[1] !== plan || out.has(m[2])) continue;
    out.set(m[2], { number: i.number, id: i.id, url: i.html_url ?? null, labels: (i.labels || []).map((l) => (typeof l === "string" ? l : l.name)), blockedBy: i.issue_dependencies_summary?.total_blocked_by ?? 0, subIssues: i.sub_issues_summary?.total ?? 0 });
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

/** How many sub-issues the plan names under each of its entries, by key; none for one with none. */
const childrenOf = (plan) => {
  const kids = new Map();
  for (const o of plan.objectives) if (o.parent) kids.set(o.parent, (kids.get(o.parent) ?? 0) + 1);
  return kids;
};

/** Whether GitHub counts fewer blockers or sub-issues on an entry's issue (`f`, filedOf) than the plan names. */
const short = (o, f, kids) => f.blockedBy < (o.blockedBy?.length ?? 0) || f.subIssues < (kids.get(o.key) ?? 0);

/**
 * The plan's issues already filed (filedOf), from every issue of the repository (allIssuesSteps). One whose count is
 * short of the plan's is read again by its number: the listing trails a relation linked seconds before, too.
 */
function* filedNowSteps(plan) {
  const filed = filedOf(plan.plan, yield* allIssuesSteps());
  const kids = childrenOf(plan);
  for (const o of plan.objectives) {
    const f = filed.get(o.key);
    if (!f || !short(o, f, kids)) continue;
    const now = filedOf(plan.plan, [yield { read: "issue", number: f.number }].filter(Boolean)).get(o.key);
    if (now) filed.set(o.key, now);
  }
  return filed;
}

/**
 * Filing as steps: the plan's issues there now (filedNowSteps), `{write: "issue", key, title, body, labels, type}` for
 * each entry not filed yet (answer `{number, id, url}`; the body from planBody, with the entry's body file's text from
 * `bodies`, planBodyFiles), then for each relation GitHub's count says is missing:
 * `{read: "blocked-by" | "sub-issues", number}` (the numbers there now) when the issue existed before this run, and
 * `{write: "blocked-by", number, blocker: id}` or `{write: "sub-issue", number: parent, child: id}` for each one absent.
 * Returns `{filed: Map key → {number, url, labels}, created: [keys], relations: n}`.
 */
export function* filePlanSteps(plan, { zone = "", bodies = new Map() } = {}) {
  const filed = yield* filedNowSteps(plan);
  const fresh = new Set();
  for (const o of plan.objectives) {
    if (filed.has(o.key)) continue;
    const got = yield { write: "issue", key: o.key, title: o.title, body: planBody(plan.plan, o, zone, bodies.get(o.key)?.text ?? null), labels: planLabels(o), type: o.type ?? null };
    filed.set(o.key, { number: got.number, id: got.id, url: got.url ?? null, labels: planLabels(o), blockedBy: 0, subIssues: 0 });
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
  return { filed, created: [...fresh], relations };
}

/** The plan's issues already filed (filedOf), read and nothing written: what `--check` reports. */
export function* filedPlanSteps(plan) {
  return { filed: yield* filedNowSteps(plan) };
}

/**
 * The plan's relations by GitHub's own counts on its filed issues (`filed`, filedOf): `planned`, the blockers and
 * sub-issues the plan names; `missing`, how many GitHub counts short of them (an entry not filed counts all of its own).
 */
export function relationsOf(plan, filed) {
  const kids = childrenOf(plan);
  let planned = 0;
  let missing = 0;
  for (const o of plan.objectives) {
    const f = filed.get(o.key);
    const blockers = o.blockedBy?.length ?? 0;
    const children = kids.get(o.key) ?? 0;
    planned += blockers + children;
    missing += Math.max(0, blockers - (f?.blockedBy ?? 0)) + Math.max(0, children - (f?.subIssues ?? 0));
  }
  return { planned, missing };
}

/**
 * The plan's shape from its Objectives' `blockedBy` alone (a tracking issue runs nothing), for a plan planProblems passes:
 * `waves`, each a list of keys in the plan's order, an Objective in the wave after its latest blocker's; `depth`, how many
 * waves; `widest`, the first wave with the most Objectives, `{wave (1-based), size}` (null for none); and `chain`, a
 * longest run of blockers, first to last: the last wave's first Objective back through, at each step, its first blocker
 * in the wave before.
 */
export function planShape(plan) {
  const byKey = new Map(plan.objectives.filter((o) => o.objective !== false).map((o) => [o.key, o]));
  const wave = new Map();
  const waveOf = (k) => {
    if (!wave.has(k)) wave.set(k, 1 + Math.max(0, ...(byKey.get(k).blockedBy ?? []).map(waveOf)));
    return wave.get(k);
  };
  const waves = [];
  for (const k of byKey.keys()) (waves[waveOf(k) - 1] ??= []).push(k);
  const widest = waves.reduce((w, keys, i) => (keys.length > (w?.size ?? 0) ? { wave: i + 1, size: keys.length } : w), null);
  const chain = [];
  for (let k = waves.at(-1)?.[0]; k; k = (byKey.get(k).blockedBy ?? []).find((b) => wave.get(b) === wave.get(k) - 1)) chain.unshift(k);
  return { waves, depth: waves.length, widest, chain };
}

/** A shape (planShape) as the lines `--check` prints: the depth and widest wave, each wave's keys, then the longest chain. */
export function planShapeLines(shape) {
  if (!shape?.depth) return [];
  return [`waves: ${shape.depth}, the widest wave ${shape.widest.wave} with ${shape.widest.size} Objective(s)`, ...shape.waves.map((keys, i) => `  wave ${i + 1}: ${keys.join(", ")}`), `longest chain: ${shape.chain.join(" → ")}`];
}

/** Issue numbers as text, runs collapsed: `#41-#45, #48`. */
export function numbersText(numbers) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const runs = [];
  for (const n of sorted) {
    const last = runs.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  return runs.map(([a, b]) => (a === b ? `#${a}` : `#${a}-#${b}`)).join(", ");
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * `pendulum file-plan --json`'s record (PLAN_SCHEMA): the plan's slug and `file` (as given), `checked` (--check: written
 * nothing), each entry with its issue (`number`, `url`, null when not filed; `created` by this run; `draft` while it
 * carries pendulum:draft), its body's source (`file`: its bodyFile, `path` as the plan names it and the file's
 * sha256; `fields` or `body`: the plan's own text, and the sha256 of the body composed from it before the zone line),
 * its blockers and parent as keys with their numbers; `shape` (planShape; null when the plan has problems of its own);
 * `project` (`{stated, why, command}`: planStated, and when it is not, planUnstated); `relations` ({planned, added, missing}); `released` (numbers,
 * with --release; else null); `problems` (problemOf each; when any, nothing was written); and `next`: `[{why,
 * command}]`, ready to run (planNext; `invalid`: the problems are the plan's own, not a release's missing entries).
 */
export function filePlanRecord(plan, planFile, { checked = false, filed = new Map(), created = [], bodies = new Map(), relations = { planned: 0, added: 0, missing: 0 }, released = null, problems = [], invalid = problems.length > 0 } = {}, commands = { file: (extra) => `pendulum file-plan ${planFile}${extra}`, status: "pendulum status" }) {
  const fresh = new Set(created);
  const entries = (Array.isArray(plan?.objectives) ? plan.objectives : []).filter((o) => o && typeof o === "object");
  const numbered = (key) => ({ key, number: filed.get(key)?.number ?? null });
  const objectives = entries.map((o) => {
    const f = filed.get(o.key);
    const own = bodies.get(o.key);
    const source = o.bodyFile !== undefined ? "file" : o.objective === false ? "body" : "fields";
    const body = { source, path: source === "file" ? o.bodyFile : null, sha256: own?.sha256 ?? (source !== "file" && !problems.length ? sha256(planBody(plan.plan, o)) : null) };
    return {
      key: o.key ?? null,
      title: o.title ?? null,
      objective: o.objective !== false,
      number: f?.number ?? null,
      url: f?.url ?? null,
      created: fresh.has(o.key),
      draft: f ? (f.labels ?? []).includes(DRAFT_LABEL) && !(released ?? []).includes(f.number) : null,
      body,
      blockedBy: (Array.isArray(o.blockedBy) ? o.blockedBy : []).map(numbered),
      parent: o.parent === undefined ? null : numbered(o.parent),
    };
  });
  const record = { schema: PLAN_SCHEMA, plan: plan?.plan ?? null, file: planFile, checked, objectives, shape: invalid ? null : planShape(plan), project: planStated(plan) ? { stated: true, why: null, command: null } : { stated: false, ...planUnstated(commands.file) }, relations, released, problems, next: [] };
  record.next = planNext(record, commands, { invalid });
  return record;
}

/**
 * Whether a plan says if its Objectives are one project (#1750). It is stated, never guessed from their texts: by an
 * Objective that is another's `parent` (a tracking issue as parent is no project), or by `separate`, a non-empty
 * string that says why they serve no common goal. A plan with fewer than two Objectives has nothing to say.
 */
export function planStated(plan) {
  const items = (Array.isArray(plan?.objectives) ? plan.objectives : []).filter((o) => o && typeof o === "object");
  const objectives = items.filter((o) => o.objective !== false);
  if (objectives.length < 2 || (typeof plan.separate === "string" && plan.separate.trim() !== "")) return true;
  return objectives.some((o) => o.parent !== undefined && objectives.some((p) => p.key === o.parent));
}

/** What a plan that does not say it (planStated) is told, with the command that settles it once the plan is edited: `{why, command}`. */
export const planUnstated = (file) => ({
  why: `the plan does not say whether its Objectives are one project. If they serve one goal, add an Objective whose "acceptance" lists what the whole must do and name its key as the others' "parent"; if they do not, add "separate": "<why they serve no common goal>" beside "plan". Then file it again; nothing is filed twice`,
  command: file(""),
});

/** What file-plan prints for a record with no problems: its summary (planSummary), then what the plan leaves unsaid about its Objectives being one project, with the command (planUnstated). */
export const planLines = (record) => [planSummary(record), ...(record.project.stated ? [] : [`${record.project.why}: ${record.project.command}`])];

/**
 * The commands that come next for a record (filePlanRecord), each `{why, command}`; `commands.file(extra)` is the file-plan
 * command with the plan and the flags it was given, `commands.status` the status command with them. Problems with the plan (`invalid`): fix them and check again; entries
 * or relations missing (a release refused for them too):
 file; all filed with Drafts left: release; released: the Objectives' state.
 */
export function planNext(record, { file, status }, { invalid = record.problems.length > 0 } = {}) {
  const os = record.objectives;
  if (invalid) return [{ why: `fix the ${record.problems.length} problem(s) listed, then check again; nothing was written`, command: file(" --check") }];
  if (record.released !== null && !record.problems.length) return [{ why: `see the plan's Objectives as the queue takes them${record.released.length ? ` (${numbersText(record.released)})` : ""}`, command: status }];
  const unfiled = os.filter((o) => o.number === null).length;
  if (unfiled || record.relations.missing) return [{ why: `file ${unfiled} entr${unfiled === 1 ? "y" : "ies"} not filed yet and link ${record.relations.missing} relation(s), all as Drafts; a rerun files nothing twice`, command: file("") }];
  const drafts = os.filter((o) => o.objective && o.draft).length;
  if (drafts) return [{ why: `start the plan: take Draft off its ${drafts} Objective(s) at once`, command: file(" --release") }];
  return [];
}

/** The one line file-plan prints for a record (filePlanRecord) with no problems: what is filed, linked and a Draft, and the next command. */
export function planSummary(record) {
  const os = record.objectives;
  const numbers = os.map((o) => o.number).filter((n) => n !== null);
  const fresh = os.filter((o) => o.created).map((o) => o.number);
  const { planned, missing, added } = record.relations;
  const drafts = os.filter((o) => o.objective && o.draft).length;
  const verb = record.released !== null ? "Follow" : numbers.length < os.length || missing ? "File" : "Start";
  const next = record.next[0] ? `. ${verb}: ${record.next[0].command}` : "";
  if (record.released !== null) return `plan ${record.plan}: released ${record.released.length} Objective(s)${record.released.length ? ` (${numbersText(record.released)})` : ""}${next}`;
  const head = `plan ${record.plan}: ${os.length} issue(s)`;
  if (record.checked) return `${head}, valid; ${numbers.length} filed${numbers.length ? ` (${numbersText(numbers)})` : ""}, ${planned - missing} of ${planned} relation(s) linked${drafts ? `; ${drafts} Draft(s)` : ""}; nothing written${next}`;
  return `${head}, ${fresh.length} filed now${fresh.length ? ` (${numbersText(fresh)})` : ""}, ${added} relation(s) added; ${drafts ? "Drafts" : "none a Draft"}${next}`;
}

/**
 * Release as steps: the plan's issues there now (filedNowSteps), then `{write: "undraft", number}` for each of the plan's Objectives still a
 * Draft. Refused (`{missing}`, nothing written) while any entry of the plan is not filed, or GitHub counts fewer of its
 * blockers or sub-issues than the plan names: a partly filed plan would start Objectives whose blockers are not linked.
 * Returns `{filed, released: [numbers]}` or `{filed, missing: [keys]}`, `filed` as filedOf reads it.
 */
export function* releasePlanSteps(plan) {
  const filed = yield* filedNowSteps(plan);
  const kids = childrenOf(plan);
  // Filed, and its relations linked by GitHub's own counts: a filing run cut short before its relations is not done.
  const missing = plan.objectives.filter((o) => {
    const f = filed.get(o.key);
    return !f || short(o, f, kids);
  }).map((o) => o.key);
  if (missing.length) return { filed, missing };
  const released = [];
  for (const o of plan.objectives) {
    const f = filed.get(o.key);
    if (o.objective === false || !f.labels.includes(DRAFT_LABEL)) continue;
    yield { write: "undraft", number: f.number };
    released.push(f.number);
  }
  return { filed, released };
}
