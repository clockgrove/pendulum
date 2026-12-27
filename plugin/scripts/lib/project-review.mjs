// What a review stage reads of the projects its pull request touches (#1738, project.mjs): the parent's lines this
// Objective is the home of, which the reviewer then judges, and the deletions the pull request may not make yet. Each
// read is handed in (`read`), so a test answers it with plain values. A pull request that is no project's and deletes
// no file reads one thing, its issue's parent.
import { acceptanceEntries, openChildrenOf } from "./logic.mjs";
import { compareIn, heldDeletions, lineStates, linesFor, linesIn } from "./project.mjs";

/**
 * The project Objective `issue` is part of, or null: `{parent, lines}`, its parent's number and the parent's lines it
 * is the home of (project.mjs linesFor). `read.parent(n)`: its parent issue (`{number, body}`) or null;
 * `read.comments(n)`: an issue's comments; `own(c)`: whether a comment is Pendulum's.
 */
export async function childProject({ issue, read, own }) {
  const parent = await read.parent(issue);
  if (!parent) return null;
  const record = compareIn(await read.comments(parent.number), parent.number, own);
  return { parent: parent.number, lines: linesFor(issue, record, acceptanceEntries(parent.body)) };
}

/**
 * The deletions of a pull request that an open line of an open project still needs (project.mjs heldDeletions).
 * `read.deleted()`: the files it deletes, as git reports them (deletedBetween); nothing more is read when it deletes
 * none. `read.parents()`: the open Objectives (as
 * listed: `number`, `body`, `sub_issues_summary`); `read.comments(n)`; `read.children(n)`: a parent's sub-issues
 * (`{number, state}`); `read.renamed(commit)`: {old: new} for the files git reports renamed since `commit`. A
 * project's sub-issues and their line records are read only when one of its files is among the deleted.
 */
export async function deletionsHeld({ read, own }) {
  const deleted = await read.deleted();
  if (!deleted.length) return [];
  const projects = [];
  for (const p of (await read.parents()).filter((i) => openChildrenOf(i).total > 0)) {
    const record = compareIn(await read.comments(p.number), p.number, own);
    if (!record || !Object.keys(record.paths ?? {}).length) continue;
    const renamed = record.commit ? await read.renamed(record.commit) : {};
    const entries = acceptanceEntries(p.body);
    // Every line open: whether a deleted file is one this project names at all, before anything more is read.
    const open = entries.map((e) => ({ id: String(e.id), text: e.text, state: "none" }));
    if (!heldDeletions({ deleted, projects: [{ number: p.number, record, states: open }], renamed }).length) continue;
    const children = [];
    for (const c of await read.children(p.number)) children.push({ number: c.number, open: c.state === "open", lines: c.state === "open" ? null : linesIn(await read.comments(c.number), c.number, own) });
    projects.push({ number: p.number, record, renamed, states: lineStates({ entries, record, children }) });
  }
  return projects.flatMap((p) => heldDeletions({ deleted, projects: [p], renamed: p.renamed }));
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
