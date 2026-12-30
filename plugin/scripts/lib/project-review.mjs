// What a review stage reads of the projects its pull request touches (#1738, project.mjs): the parent's lines this
// Objective is the home of, which the reviewer then judges, and the deletions the pull request may not make yet. Each
// read is handed in (`read`), so a test answers it with plain values. A pull request that is no project's and deletes
// no file reads one thing, its issue's parent.
import { blockerHere, sameRepo, issueRepo, acceptanceEntries, lastRecord, marker, pooled, recordLine } from "./logic.mjs";
import { LIST_SCHEMA, closedIn, openLines, compareIn, compareOutcome, comparePrompt, compareSchema, compareSha, heldDeletions, lineKey, lineOfFinding, lineStates, linesFor, linesIn, listOf, moreLines, unmetBy } from "./project.mjs";

/**
 * Objective `issue`'s project parent as GitHub gives it, or null. `read.parent(n)`: its parent issue or null. Only a
 * parent in this repository (`here`, `owner/name`) that carries `objectiveLabel` is a project: a plain tracking issue,
 * or a parent elsewhere, is none, and nothing more is read or said for it. `read.trusted(n)`: whether Pendulum may act
 * on that issue's text (objective-trust.mjs); a parent it may not act on is no project either.
 */
async function projectParent({ issue, read, here, objectiveLabel }) {
  const parent = await read.parent(issue);
  if (!parent?.number || !inRepo(parent, here) || !(parent.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).includes(objectiveLabel)) return null;
  return (await read.trusted(parent.number)) ? parent : null;
}

/** Whether issue `i`, as GitHub lists it, is one of repository `here`. */
const inRepo = (i, here) => sameRepo(issueRepo(i), here);

/**
 * The project Objective `issue` is part of, or null: `{parent, title, body, compared, record, lines}`, its parent's
 * number and text (projectParent), whether the parent's list was ever compared with its goal (its compare `record`),
 * and the parent's lines it is the home of (project.mjs linesFor). `read.comments(n)`: an issue's comments; `own(c)`:
 * whether a comment is Pendulum's. `later`: whether parts of the Objective are still to come after the pull request
 * under review: it then has no lines, which are judged on the last part, when all of the Objective's work is there (#1777).
 */
export async function childProject({ issue, read, own, here, objectiveLabel, later = false }) {
  const parent = await projectParent({ issue, read, here, objectiveLabel });
  if (!parent) return null;
  const record = compareIn(await read.comments(parent.number), parent.number, own);
  return { parent: parent.number, title: parent.title ?? "", body: parent.body, compared: !!record, record, lines: later ? [] : linesFor(issue, record, acceptanceEntries(parent.body)) };
}

// Treat every line as open before reading any siblings. A line this PR would return cannot claim the
// exemption for delivering it, so this is also the deletion check for a return.
async function deletedLines(parent, entries, deleted, read, own) {
  const record = deleted.length ? compareIn(await read.comments(parent.number), parent.number, own) : null;
  if (!Object.keys(record?.paths ?? {}).length) return { held: [] };
  const renamed = record.commit ? await read.renamed(record.commit) : {};
  const held = heldDeletions({ deleted, project: { number: parent.number, record, states: lineStates({ entries }) }, renamed });
  return { record, renamed, held };
}

/** Which project findings are still listed and which would leave a needed file deleted on the answer head. */
export async function lineFacts(findings, { read, own, issue, here, objectiveLabel }) {
  const parent = await projectParent({ issue, read, here, objectiveLabel });
  if (!parent) return findings;
  const entries = acceptanceEntries(parent.body);
  const keys = new Set(entries.map((e) => lineKey(e.text)));
  const { held } = await deletedLines(parent, entries, await read.deleted(), read, own);
  return findings.map((f) => {
    const key = lineOfFinding(f.body);
    return key ? { ...f, parent: parent.number, listed: keys.has(key), deletes: held.some((h) => h.key === key) } : f;
  });
}

/**
 * The deletions of Objective `issue`'s pull request that a line of its own project still needs (project.mjs
 * heldDeletions). One project only: its direct parent (projectParent). With no parent nothing is held (every review
 * already asks whether a removal was asked for), and a parent's own pull request is never held by its own list.
 * `read.deleted()`: the files the head deletes, as git reports them (deletedBetween); nothing more is read when it
 * deletes none. `read.comments(n)`; `read.children(n)`: the parent's sub-issues as GitHub lists them, of which those
 * of another repository are left out; `read.renamed(commit)`: {old: new} for the files git reports renamed since
 * `commit`. The sub-issues' line records are read only when a deleted file is one the parent's record names.
 */
export async function deletionsHeld({ read, own, issue, here, objectiveLabel }) {
  const deleted = await read.deleted();
  if (!deleted.length) return [];
  const parent = await projectParent({ issue, read, here, objectiveLabel });
  if (!parent) return [];
  const entries = acceptanceEntries(parent.body);
  const { record, renamed, held } = await deletedLines(parent, entries, deleted, read, own);
  if (!held.length) return [];
  const children = [];
  for (const c of (await read.children(parent.number)).filter((x) => inRepo(x, here))) children.push(await readChild(c, parent.number, record, read.comments, own));
  return heldDeletions({ deleted, project: { number: parent.number, record, states: lineStates({ entries, record, children }) }, renamed, by: issue });
}

/**
 * Whether a merge of the parent's own pull request is what closed it (#1750), so Pendulum closed it after proving the
 * whole: its newest pull request `pr` (`{number, merged_at}`, or null) merged, no exit record names that merge as
 * followed by new work (`followed`: reconcile.mjs followedOf, a split part's merge or one a person reopened the issue
 * after), and nobody reopened the issue since the merge (`reopened`: when it was reopened, ISO, each time), so a close
 * by hand after a reopen is not the merge's.
 */
export const closedByMerge = ({ pr, followed = [], reopened = [] }) => !!pr?.merged_at && !followed.includes(pr.number) && !reopened.some((at) => Date.parse(at) > Date.parse(pr.merged_at));

/**
 * Whether a project's parent still asks if it is done (logic.mjs decideExit `whole`, #1780), so closing it is the answer:
 * by its newest exit record that says where the project is. One stopped, paused, or waiting for an account since found
 * nothing new; one waiting for its sub-issues has more to build.
 */
export const wholeStands = (exits) => (exits || []).findLast((x) => ["question", "blocked", "delivered"].includes(x.kind) || (x.kind === "waiting" && x.event === "sub-issues"))?.whole === true;

/**
 * The lines a closed project parent leaves open, for the one comment that names them (project.mjs closedNote, #1750),
 * or null when there is nothing to say: this close was reported already (a later close is reported anew), its list
 * was never compared, its own merge closed it (closedByMerge over `read.closing()`: `{pr, followed, reopened}`), a
 * person closed it as its Question asked them to (`whole`: its newest exit asked whether the project is done, #1780), or
 * every line is proved. `issue`: the parent as GitHub lists it; `comments`: its comments; `read.children(n)`,
 * `read.comments(n)`: as GitHub gives them. Only a parent with a compared list is read, its closing before its
 * sub-issues, and of those only the closed ones a line counts on.
 */
export async function closedParentLines({ issue, comments, read, own, here }) {
  if (closedIn(comments, issue.number, own, issue.closed_at)) return null;
  const record = compareIn(comments, issue.number, own);
  if (!record) return null;
  const closing = await read.closing();
  if (closing.whole || closedByMerge(closing)) return null;
  const children = [];
  for (const c of (await read.children(issue.number)).filter((x) => inRepo(x, here))) children.push(await readChild(c, issue.number, record, read.comments, own));
  const open = openLines(lineStates({ entries: acceptanceEntries(issue.body), record, children }));
  return open.length ? open : null;
}

/** A sub-issue as GitHub lists it (`c`) with its lines record, as lineStates reads it: closed as not planned, it proved nothing. */
export const childState = (c, lines) => ({ number: c.number, open: c.state === "open", completed: c.state_reason !== "not_planned", lines });

/** A comparison needs every closed piece. With a compare record, read only the homes it names. */
async function readChild(c, parent, record, comments, own) {
  const needed = c.state === "closed" && (!record || Object.values(record.homes ?? {}).includes(c.number));
  const lines = needed ? linesIn(await comments(c.number), c.number, own) : null;
  return childState(c, lines?.parent === parent ? lines : null);
}

/** How many issues a project's compare reads at a time. */
export const ISSUE_READS = 6;

/** Both comparisons read vouched text. The parent's final run needs only the lines records. */
export function compareChildren(children, { parent, vouched, comments, own }) {
  return pooled(children, ISSUE_READS, async (c) => {
    const trusted = await vouched?.(c.number);
    return { ...await readChild(c, parent, null, comments, own), state: c.state, title: trusted?.title ?? "", entries: acceptanceEntries(trusted?.body) };
  });
}

/**
 * Who waits for whom, as far as a deletion hold needs it: `{number: [the open issues of this repository it waits
 * for]}` for `issue` and for each of `carriers` and whatever those wait for. An issue waits for its open blockers and,
 * a parent, for its open sub-issues. `blockers(n)`: an issue's Blocked-by relations as GitHub gives them (`{number,
 * state, repo}`); `children(n)`: its sub-issues as GitHub lists them; `here`: the repository.
 */
export async function waitsOf({ issue, carriers, blockers, children, here }) {
  const waits = {};
  const todo = [issue, ...carriers];
  while (todo.length) {
    const n = todo.pop();
    if (Object.hasOwn(waits, n)) continue;
    const blocking = (await blockers(n)).filter((b) => b.state === "open" && blockerHere(b, here)).map((b) => b.number);
    // What `issue` itself waits for through its own sub-issues is no cycle of a sibling's, and is not followed.
    const kids = n === issue ? [] : (await children(n)).filter((c) => c.state === "open" && inRepo(c, here)).map((c) => c.number);
    waits[n] = [...new Set([...blocking, ...kids])];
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

/** The first line of parent `issue`'s second-comparison comment. */
export const relistMark = (issue) => marker(issue, "relist");
/** That record among the parent's `comments`, by one `own(c)` accepts as Pendulum's; or null. */
export function relistIn(comments, issue, own) {
  const c = (comments || []).findLast((x) => own(x) && String(x.body || "").startsWith(relistMark(issue)));
  return c ? lastRecord(c.body, "relist") : null;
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
 * those it has in a line with no home (nothing asks for it; a line only read as already true
 * has none here, since what made it true is being removed), unless a sub-issue's own entries ask for the line.
 */
export async function secondCompare({ parent, base, deleted, states = null, children = [], call, tag }) {
  const first = listOf(await call(relistPrompt({ parent: parent.number, title: parent.title, base, deleted, tag }), LIST_SCHEMA, "relist"));
  if (!first) return { failed: "the listing of what is removed" };
  const lines = [...first, ...(await moreLines(call, "relist-more"))];
  const entries = acceptanceEntries(parent.body);
  const answer = await call(comparePrompt({ issue: parent.number, title: parent.title, lines, entries, children, tag }), compareSchema({ entries, children, lines }), "relist-compare");
  if (!answer || typeof answer !== "object") return { failed: "the comparison of that listing with the project's list" };
  const out = compareOutcome({ entries, lines, children, answer });
  // A rule or a limit is nothing to build, but it is there today: its removal is a loss as any other line's is.
  const missing = new Set([...out.missing, ...out.rules].map((m) => m.text));
  // "Already true" was read while the files this pull request deletes were there: here it is no home.
  const none = new Map((states ?? lineStates({ entries })).filter((x) => x.state === "none" || x.state === "true").map((x) => [x.id, x.key]));
  // A line under an entry with no home is homeless unless a sub-issue asks for the line itself.
  const byNumber = new Map(children.map((c) => [c.number, c]));
  const under = new Map((Array.isArray(answer.mine) ? answer.mine : []).map((m) => [m?.line, m]));
  const bare = (i) => {
    const m = under.get(i + 1);
    const child = byNumber.get(m?.issue);
    const id = String(m?.entry);
    return none.has(id) && (!child || unmetBy(child, none.get(id)));
  };
  return { lines: lines.length, homeless: lines.filter((l, i) => missing.has(l.text) || bare(i)).map((l) => ({ text: l.text, source: l.source, paths: l.paths })) };
}

/** The second comparison's comment on the parent, below its marker line, with its record `{list, files, lines, homeless}`. */
export const relistNote = ({ pr, list, files, lines, homeless }) =>
  [`Pendulum listed again what pull request #${pr} removes, without this project's list, and compared the two: ${lines} line(s), ${homeless.length} with no home.`, ...(homeless.length ? ["", ...homeless.map((h) => `- ${h.text}${h.source ? ` (${h.source})` : ""}`)] : []), recordLine("relist", { list, files, lines, homeless: homeless.length })].join("\n");

/**
 * Its findings on the pull request, one for each homeless line, so each is answered and judged by itself (the answer
 * pass and the finding check take a finding at a time) and only those left open reach a person. Each is put on the
 * deleted file the line names (`deleted`: the files the pull request deletes), else on the first deleted.
 */
export const relistFindings = (parent, homeless, deleted) =>
  homeless.map((h) => ({
    path: (h.paths ?? []).find((p) => deleted.includes(p)) ?? deleted[0],
    body: `Pendulum: what this pull request removes does this today, and nothing in project #${parent} asks for it: "${h.text}"${h.source ? ` (${h.source})` : ""}. Restore it; or, when code this pull request keeps already does it, say so and name the test or command that shows it on this head, with its output; or leave it open for a maintainer, who gives it a line in #${parent}'s list with a sub-issue that delivers it, or says that it goes.`,
  }));

/** What the second comparison is made on: the project's entries alone. */
export const listSha = (body) => compareSha(acceptanceEntries(body), []);
