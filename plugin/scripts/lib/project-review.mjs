// What a review stage reads of the projects its pull request touches (#1738, project.mjs): the parent's lines this
// Objective is the home of, which the reviewer then judges, and the deletions the pull request may not make yet. Each
// read is handed in (`read`), so a test answers it with plain values. A pull request that is no project's and deletes
// no file reads one thing, its issue's parent.
import { acceptanceEntries, openChildrenOf } from "./logic.mjs";
import { acceptanceEntries as entriesOf, lastRecord, marker, recordLine } from "./logic.mjs";
import { LIST_SCHEMA, compareIn, compareOutcome, comparePrompt, compareSchema, compareSha, heldDeletions, lineKey, lineStates, linesFor, linesIn, listOf, moreLines } from "./project.mjs";

/**
 * The project Objective `issue` is part of, or null: `{parent, title, body, compared, record, lines}`, its parent's
 * number and text, whether the parent's list was ever compared with its goal (its compare `record`), and the parent's
 * lines it is the home of (project.mjs linesFor). `read.parent(n)`: its parent issue as GitHub gives it or null;
 * `read.comments(n)`: an issue's comments; `own(c)`: whether a comment is Pendulum's. Only a parent in this
 * repository (`here`, `owner/name`) that carries `objectiveLabel` is a project: a plain tracking issue, or a parent
 * elsewhere, is none, and nothing more is read or said for it. `read.trusted(n)`: whether Pendulum may act on that
 * issue's text (objective-trust.mjs); a parent it may not act on is no project either.
 */
export async function childProject({ issue, read, own, here, objectiveLabel }) {
  const parent = await read.parent(issue);
  const inRepo = String(parent?.repository_url ?? "").toLowerCase().split("/repos/").at(-1) === String(here ?? "").toLowerCase();
  if (!parent?.number || !inRepo || !(parent.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).includes(objectiveLabel)) return null;
  if (!(await read.trusted(parent.number))) return null;
  const record = compareIn(await read.comments(parent.number), parent.number, own);
  return { parent: parent.number, title: parent.title ?? "", body: parent.body, compared: !!record, record, lines: linesFor(issue, record, acceptanceEntries(parent.body)) };
}

/**
 * The deletions of a pull request that an open line of an open project still needs (project.mjs heldDeletions).
 * `read.deleted()`: the files it deletes, as git reports them (deletedBetween); nothing more is read when it deletes
 * none. `read.parents()`: the open Objectives (as
 * listed: `number`, `body`, `sub_issues_summary`); `read.comments(n)`; `read.children(n)`: a parent's sub-issues
 * (`{number, state}`); `read.renamed(commit)`: {old: new} for the files git reports renamed since `commit`. A
 * project's sub-issues and their line records are read only when one of its files is among the deleted. `issue`: the
 * Objective whose pull request this is; a line that counts on it holds nothing (heldDeletions `by`).
 */
export async function deletionsHeld({ read, own, issue = null }) {
  const deleted = await read.deleted();
  if (!deleted.length) return [];
  const projects = [];
  for (const p of (await read.parents()).filter((i) => openChildrenOf(i).total > 0)) {
    const record = compareIn(await read.comments(p.number), p.number, own);
    if (!record || !Object.keys(record.paths ?? {}).length) continue;
    const renamed = record.commit ? await read.renamed(record.commit) : {};
    const entries = acceptanceEntries(p.body);
    // Every line open: whether a deleted file is one this project names at all, before anything more is read.
    const open = entries.map((e) => ({ id: String(e.id), key: lineKey(e.text), text: e.text, state: "none" }));
    if (!heldDeletions({ deleted, projects: [{ number: p.number, record, states: open }], renamed }).length) continue;
    const children = [];
    for (const c of await read.children(p.number)) children.push(childState(c, c.state === "open" ? null : linesIn(await read.comments(c.number), c.number, own)));
    projects.push({ number: p.number, record, renamed, states: lineStates({ entries, record, children }) });
  }
  return projects.flatMap((p) => heldDeletions({ deleted, projects: [p], renamed: p.renamed, by: issue }));
}

/** A sub-issue as GitHub lists it (`c`) with its lines record, as lineStates reads it: closed as not planned, it proved nothing. */
export const childState = (c, lines) => ({ number: c.number, open: c.state === "open", completed: c.state_reason !== "not_planned", lines });

/**
 * Who waits for whom, as far as a deletion hold needs it: `{number: [its open blockers of this repository]}` for
 * `issue` and for each of `carriers` and whatever those wait for. `blockers(n)`: an issue's Blocked-by relations as
 * GitHub gives them (`{number, state, repo}`); `here`: the repository.
 */
export async function waitsOf({ issue, carriers, blockers, here }) {
  const waits = {};
  const todo = [issue, ...carriers];
  while (todo.length) {
    const n = todo.pop();
    if (Object.hasOwn(waits, n)) continue;
    waits[n] = (await blockers(n)).filter((b) => b.state === "open" && (!b.repo || String(b.repo).toLowerCase() === String(here).toLowerCase())).map((b) => b.number);
    if (n !== issue) todo.push(...waits[n]);
  }
  return waits;
}

const nulList = (text) => String(text).split("\0").filter(Boolean);

/**
 * The files git reports deleted on `head` since it left `base`, read in Pendulum's mirror (`mgit`, outbox.mjs) with
 * git's own rename detection, so a file moved or renamed is none of them. Throws when git cannot say.
 */
export async function deletedBetween(mgit, base, head) {
  const d = await mgit(["diff", "--no-color", "-M", "--diff-filter=D", "--name-only", "-z", `${base}...${head}`]);
  if (d.code !== 0) throw new Error(`git diff failed (${d.code})`);
  return nulList(d.stdout);
}

/**
 * The files git reports renamed between commit `from` and commit `to`, `{old: new}`, read in Pendulum's mirror; none
 * when git cannot say (a commit the mirror lacks).
 */
export async function renamedSince(mgit, from, to) {
  const d = await mgit(["diff", "--no-color", "-M", "--diff-filter=R", "--name-status", "-z", from, to]).catch(() => null);
  if (!d || d.code !== 0) return {};
  // -z: each rename is its status, the old path and the new one, each ended by a NUL.
  const parts = nulList(d.stdout);
  const out = {};
  for (let i = 0; i + 2 < parts.length; i += 3) out[parts[i + 1]] = parts[i + 2];
  return out;
}

// ---------------------------------------------------------------- the second comparison

/** The record's name, and its comment's marker kind on the parent, of the second comparison: what is being removed, listed again. */
export const RELIST = "relist";
/** The first line of parent `issue`'s second-comparison comment. */
export const relistMark = (issue) => marker(issue, RELIST);
/** That record among the parent's `comments`, by one `own(c)` accepts as Pendulum's; or null. */
export function relistIn(comments, issue, own) {
  const c = (comments || []).findLast((x) => own(x) && String(x.body || "").startsWith(relistMark(issue)));
  return c ? lastRecord(c.body, RELIST) : null;
}

/** The files `paths` as commit `base` holds them, `{path: blob id}`, read in Pendulum's mirror: what "the old code" is, for relistDue. */
export async function blobsAt(mgit, base, paths) {
  const out = {};
  for (let i = 0; i < paths.length; i += 200) {
    const d = await mgit(["ls-tree", "-z", base, "--", ...paths.slice(i, i + 200)]);
    if (d.code !== 0) throw new Error(`git ls-tree failed (${d.code})`);
    for (const row of nulList(d.stdout)) {
      const tab = row.indexOf("\t");
      out[row.slice(tab + 1)] = row.slice(0, tab).split(" ")[2];
    }
  }
  return out;
}

/**
 * Whether a pull request that deletes `files` ({path: blob id at its base}) brings a second comparison (#1738): the
 * project's list (`list`, compareSha of its entries) is not the one the last was made on (`record`, relistIn), or a
 * file it deletes was not among those listed then, or has changed since. So it runs once for a project, and again
 * only when the list or the old code changed.
 */
export const relistDue = (record, { list, files }) => !record || record.list !== list || Object.entries(files).some(([p, blob]) => record.files?.[p] !== blob);

/** The second reader's prompt: what the deleted files' system does at commit `base`, listed without the project's list. */
export function relistPrompt({ parent, title, base, deleted, tag }) {
  return [
    `A pull request of project #${parent} (${title}) deletes the files below. Before it merges, list what the thing they belong to does today. You are not shown the project's list: yours is made from the code alone, so that it can show what that list lacks.`,
    `The files are gone from this checkout. Read them, and the rest of what they belong to, as commit ${base} holds them: \`git show ${base}:<path>\`, \`git ls-tree -r --name-only ${base} -- <folder>\`, \`git grep <words> ${base}\`. Read its code, its tests, its tools, its documents and its configuration: everything it lets a user, an author, an operator or a caller do, as those show it, not only what its main path does.`,
    "A line is one sentence a reviewer could check: what someone can do with it, or what it keeps working. Not a function, a file or a step. One line per behaviour, at the size its tests and documents show it; list what the code does, and nothing you would add. For each line give `source`, the path that shows it, and `paths`, the files at that commit the behaviour needs.",
    "Reach no host and read nothing on GitHub. Your answer is one JSON object, held to the run's answer schema: `{\"lines\": [{\"text\", \"source\", \"paths\"}]}`.",
    `<<<BEGIN ${tag}>>>\n${deleted.join("\n")}\n<<<END ${tag}>>>`,
  ].join("\n\n");
}

/**
 * The second comparison (#1738): an independent listing of what a pull request's deleted files belong to, as its base
 * holds it, compared with the project's list. `parent` ({number, title, body}), `states` (project.mjs lineStates of
 * the parent's entries, or null when its list was never compared), `children` (its sub-issues, `{number, title, state,
 * entries}`), `call(prompt, schema, label)` (the reviewer's harness). Returns `{failed}` or `{homeless: [{text, source}], lines}`: the reader's lines the list does not have, and
 * those it has in a line with no home (nothing asks for it, and nothing left it out; a line only read as already true
 * has none here, since what made it true is being removed), unless a sub-issue's own entries ask for the line.
 */
export async function secondCompare({ parent, base, deleted, states = null, children = [], call, tag }) {
  const first = listOf(await call(relistPrompt({ parent: parent.number, title: parent.title, base, deleted, tag }), LIST_SCHEMA, "relist"));
  if (!first) return { failed: "the listing of what is removed" };
  const lines = [...first, ...(await moreLines(call, "relist-more"))];
  const entries = entriesOf(parent.body);
  const answer = await call(comparePrompt({ issue: parent.number, title: parent.title, lines, entries, children, tag }), compareSchema({ entries, children, lines }), "relist-compare");
  if (!answer || typeof answer !== "object") return { failed: "the comparison of that listing with the project's list" };
  const missing = new Set(compareOutcome({ entries, lines, children, answer }).missing.map((m) => m.text));
  // "Already true" was read while the files this pull request deletes were there: here it is no home.
  const none = new Set((states ?? entries.map((e) => ({ id: String(e.id), state: "none" }))).filter((x) => x.state === "none" || x.state === "true").map((x) => x.id));
  // A line under an entry with no home is homeless unless a sub-issue asks for the line itself.
  const numbers = new Set(children.map((c) => c.number));
  const under = new Map((Array.isArray(answer.mine) ? answer.mine : []).map((m) => [m?.line, m]));
  const bare = (i) => none.has(String(under.get(i + 1)?.entry)) && !numbers.has(under.get(i + 1)?.issue);
  return { lines: lines.length, homeless: lines.filter((l, i) => missing.has(l.text) || bare(i)).map((l) => ({ text: l.text, source: l.source, paths: l.paths })) };
}

/** The second comparison's comment on the parent, below its marker line, with its record `{list, files, lines, homeless}`. */
export const relistNote = ({ pr, list, files, lines, homeless }) =>
  [`Pendulum listed again what pull request #${pr} removes, without this project's list, and compared the two: ${lines} line(s), ${homeless.length} with no home.`, ...(homeless.length ? ["", ...homeless.map((h) => `- ${h.text}${h.source ? ` (${h.source})` : ""}`)] : []), recordLine(RELIST, { list, files, lines, homeless: homeless.length })].join("\n");

/**
 * Its findings on the pull request, one for each homeless line, so each is answered and judged by itself (the answer
 * pass and the finding check take a finding at a time) and only those left open reach a person. Each is put on the
 * deleted file the line names (`deleted`: the files the pull request deletes), else on the first deleted.
 */
export const relistFindings = (parent, homeless, deleted) =>
  homeless.map((h) => ({
    path: (h.paths ?? []).find((p) => deleted.includes(p)) ?? deleted[0],
    body: `Pendulum: what this pull request removes does this today, and nothing in project #${parent} asks for it or leaves it out: "${h.text}"${h.source ? ` (${h.source})` : ""}. Restore it; or, when code this pull request keeps already does it, say so and name the test or command that shows it on this head, with its output; or leave it open for a maintainer, who gives it a line in #${parent}'s list with a sub-issue that delivers it, or says that it goes.`,
  }));

/** What the second comparison is made on: the project's entries alone. */
export const listSha = (body) => compareSha(entriesOf(body), []);
