// What a waiting Objective waits on, where a phone shows it (#1550). GitHub's mobile app shows no issue relationships,
// and its issue list only titles and labels, so a Waiting Objective (pendulum:waiting) carries one label per open
// Blocked-by issue (afterLabel), shared by all of that blocker's dependents and taken off as it closes; a label no open
// Objective carries is deleted. One comment of Pendulum's names each blocker with its title and state, is edited as
// blockers clear, and says so once it starts, or once it is stopped or closed first. Both are drawn by the dispatcher's
// tick from the relations it already read for the starts, on every route, and written only when they change.
import { createHash } from "node:crypto";
import { blockerName, lastRecord, marker, recordLine, STATE_LABELS as LABEL_STATES } from "./logic.mjs";
import { whenText } from "./clock.mjs";
import { addLabels, listComments, ownComment, removeLabel, rest } from "./github.mjs";
import { log } from "./inputs.mjs";

export const AFTER_PREFIX = "pendulum:after:";
/** GitHub's longest label name. */
const LABEL_MAX = 50;

const sameRepo = (b, here) => !b.repo || String(b.repo).toLowerCase() === String(here ?? "").toLowerCase();

/**
 * The label a dependent of blocker `b` ({number, repo}) carries: `pendulum:after:<N>` for one of `here`, else
 * `pendulum:after:<owner>-<repo>-<N>`, or, where that passes GitHub's 50 characters, `pendulum:after:<hash>-<N>`, the
 * hash the first 8 hex digits of the SHA-256 of its `owner/repo` (lower case), so every name fits and none collides.
 */
export const afterLabel = (b, here) => {
  if (sameRepo(b, here)) return `${AFTER_PREFIX}${b.number}`;
  const full = String(b.repo).toLowerCase();
  const named = `${AFTER_PREFIX}${full.replace("/", "-")}-${b.number}`;
  return named.length <= LABEL_MAX ? named : `${AFTER_PREFIX}${createHash("sha256").update(full).digest("hex").slice(0, 8)}-${b.number}`;
};

const labelOf = (l) => (typeof l === "string" ? l : l?.name);
export const afterLabelsOf = (labels) => (labels || []).map(labelOf).filter((l) => l?.startsWith(AFTER_PREFIX));

/** One blocker's state as the comment says it: its Pendulum state, else open; merged (an Objective done) or closed, at its time. */
export function blockerState(b, { objectiveLabel = "pendulum:objective", zone } = {}) {
  if (b.state === "open") return (b.labels || []).map(labelOf).map((l) => LABEL_STATES[l]).find(Boolean) ?? "open";
  const how = b.stateReason === "completed" && (b.labels || []).map(labelOf).includes(objectiveLabel) ? "merged" : "closed";
  return b.closedAt ? `${how} ${whenText(b.closedAt, { zone })}` : how;
}

/** Where the comment stands: waiting, cleared (no blocker open, not started), started, or stopped (stopped or closed before it started). */
export const PHASES = Object.freeze(["waiting", "cleared", "started", "stopped"]);
const HEADS = {
  waiting: "Pendulum: this Objective waits on the issues below and starts by itself once each has closed, or, with one Blocked-by issue left open, on that one's pull request once it is ready with passing checks.",
  cleared: "Pendulum: this Objective no longer waits on the issues below: each has closed, or its project's list has been compared with its goal.",
  started: "Pendulum: this Objective has started; it no longer waits to start on the issues below.",
  stopped: "Pendulum: this Objective was stopped or closed while it waited on the issues below; it waits no more.",
};

/** The phase a comment of Pendulum's records (its `waiting` record line), or null. */
export const phaseOf = (body) => (PHASES.includes(lastRecord(body, "waiting")?.phase) ? lastRecord(body, "waiting").phase : null);

/** The comment's body: its marker, the head for `phase`, each blocker, `unseen` the ones counted the token cannot read, and the record of its phase. */
export function waitingNoteBody(issue, { blockers, unseen = 0, children = null, here, phase, objectiveLabel, zone }) {
  // A project's own state is left out: every one of its sub-issues shows it, so each change would be an edit of them all (#1776).
  const lines = blockers.map((b) => `- ${blockerName(b, here)}${b.title ? ` ${b.title}` : ""}: ${b.compares ? "its project, which compares its list with its goal before this one starts, not when it closes" : blockerState(b, { objectiveLabel, zone })}`);
  if (unseen > 0) lines.push(`- ${unseen} more that Pendulum's token cannot read: open`);
  // A project's parent (logic.mjs openChildrenOf): it proves the whole once its sub-issues have closed, so it says how many are left.
  if (children?.total > 0) lines.push(`- its sub-issues: ${children.open} of ${children.total} open${children.open ? "; it starts, to prove the whole, once none is" : ""}`);
  return `${marker(issue, "waiting")}\n${HEADS[phase]}\n\n${lines.join("\n")}\n${recordLine("waiting", { phase })}`;
}

/** An existing comment's body moved to `phase`, its blocker list as it last stood (no relations are read for that). */
const rephased = (body, phase) => {
  const lines = String(body).split("\n").filter((l) => !lastRecord(l, "waiting"));
  lines[1] = HEADS[phase];
  return [...lines, recordLine("waiting", { phase })].join("\n");
};

/**
 * The writes that make Objective `number` show what it waits on (pure): `{add, remove, note}`, `add`/`remove` the
 * after-labels to put on and take off, `note` `{id, body}` the comment to write (id null: post it), or null.
 * `state` the state it shows now (Waiting, Queued, Running...), or `stopped` for one stopped, drafted, unlabelled or
 * closed, which takes every after-label off and ends the comment. `labels` its labels, `blockedBy` its relations as read
 * (each {number, repo, state, title, labels, closedAt, stateReason}), `total` its listing's `total_blocked_by`,
 * `children` its sub-issues as counted (logic.mjs openChildrenOf), `comments` its comments and `own(c)` whether one is Pendulum's. A comment that says it started keeps saying so.
 * Relations not read write nothing on a live Objective: unknown, never none.
 */
export function waitingWrites({ number, here, state, labels = [], blockedBy, total = null, children = null, comments = [], own, objectiveLabel, zone }) {
  const have = afterLabelsOf(labels);
  const mark = marker(number, "waiting");
  const existing = (comments || []).find((c) => own(c) && String(c.body || "").startsWith(mark)) ?? null;
  const was = existing ? phaseOf(existing.body) : null;
  if (state === "stopped") {
    const phase = was === "started" ? "started" : "stopped";
    const body = existing && was !== phase ? rephased(existing.body, phase) : null;
    return { add: [], remove: have, note: body ? { id: existing.id, body } : null };
  }
  if (!Array.isArray(blockedBy)) return { add: [], remove: [], note: null };
  const waiting = state === "Waiting";
  const want = waiting ? [...new Set(blockedBy.filter((b) => b.state === "open").map((b) => afterLabel(b, here)))] : [];
  let note = null;
  if (waiting || existing) {
    const phase = was === "started" ? "started" : waiting ? "waiting" : state === "Running" || state === "In review" ? "started" : "cleared";
    const unseen = Number.isInteger(total) ? Math.max(0, total - blockedBy.length) : 0;
    const body = waitingNoteBody(number, { blockers: blockedBy, unseen, children, here, phase, objectiveLabel, zone });
    if (existing?.body !== body) note = { id: existing?.id ?? null, body };
  }
  return { add: want.filter((l) => !have.includes(l)), remove: have.filter((l) => !want.includes(l)), note };
}

/** The repository's after-labels (`repoLabels`, names or label objects) no issue of `issues` (each with its `labels`) carries: the ones to delete. */
export const unusedAfterLabels = (repoLabels, issues) => {
  const carried = new Set((issues || []).flatMap((i) => afterLabelsOf(i.labels)));
  return [...new Set(afterLabelsOf(repoLabels))].filter((l) => !carried.has(l));
};

/**
 * Write what waitingWrites decided for Objective `n`: its after-labels, then its comment, each on
 * its own, so a refused label never keeps the comment from being written. A failed write is logged; the next tick
 * tries again. Returns whether any label was taken off.
 */
export async function applyWaitingWrites(repo, n, w, opts) {
  let removed = false;
  try {
    if (w.add.length) await addLabels(repo, n, w.add, opts);
    for (const l of w.remove) {
      await removeLabel(repo, n, l, opts);
      removed = true;
    }
  } catch (e) {
    log(`  #${n}: its after-labels: ${String(e?.message || e).slice(0, 120)}`);
  }
  try {
    if (w.note?.id) await rest(`repos/${repo.full}/issues/comments/${w.note.id}`, { ...opts, method: "PATCH", body: { body: w.note.body } });
    else if (w.note) await rest(`repos/${repo.full}/issues/${n}/comments`, { ...opts, method: "POST", body: { body: w.note.body } });
  } catch (e) {
    log(`  #${n}: what it waits on: ${String(e?.message || e).slice(0, 120)}`);
  }
  return removed;
}

/**
 * A stopped, drafted, unlabelled or closed Objective's after-labels taken off and its comment ended (waitingWrites'
 * `stopped`). `comments`: its comments as read, else read here, and only for one still carrying an after-label.
 * Returns whether any label was taken off.
 */
export async function endWaitingNote(repo, issue, comments, opts) {
  if (!comments && !afterLabelsOf(issue.labels).length) return false;
  comments ??= await listComments(repo, issue.number, opts).catch(() => null);
  if (!comments) return false;
  const w = waitingWrites({ number: issue.number, here: repo.full, state: "stopped", labels: issue.labels.map(labelOf), comments, own: ownComment });
  if (!w.remove.length && !w.note) return false;
  const removed = await applyWaitingWrites(repo, issue.number, w, opts);
  issue.labels = issue.labels.map(labelOf).filter((l) => !w.remove.includes(l)).map((name) => ({ name }));
  return removed;
}
