// What a waiting Objective waits on, where a phone shows it (#1550). GitHub's mobile app shows no issue relationships,
// and its issue list only titles and labels, so a Waiting Objective (pendulum:waiting) carries one label per open
// Blocked-by issue, `pendulum:after:<N>` (`pendulum:after:<repo>-<N>` for another repository's), shared by all of that
// blocker's dependents and taken off as it closes; a label nothing carries any more is deleted. One comment of
// Pendulum's names each blocker with its title and state, is edited as blockers clear, and says so once it starts.
// Both are drawn by the dispatcher's tick from the relations it already read for the starts, on every route, and
// written only when they change.
import { blockerName, marker, STATE_LABELS as LABEL_STATES } from "./logic.mjs";
import { whenText } from "./clock.mjs";

export const AFTER_PREFIX = "pendulum:after:";

/** The label a dependent of blocker `b` ({number, repo}) carries: `pendulum:after:<N>`, or `pendulum:after:<repo>-<N>` for another repository's. */
export const afterLabel = (b, here) => (!b.repo || String(b.repo).toLowerCase() === String(here ?? "").toLowerCase() ? `${AFTER_PREFIX}${b.number}` : `${AFTER_PREFIX}${String(b.repo).split("/")[1]}-${b.number}`);

const labelOf = (l) => (typeof l === "string" ? l : l?.name);

/** One blocker's state as the comment says it: its Pendulum state, else open; closed, merged (an Objective done) or closed, at its time. */
export function blockerState(b, { objectiveLabel = "pendulum:objective", zone } = {}) {
  if (b.state === "open") return (b.labels || []).map(labelOf).map((l) => LABEL_STATES[l]).find(Boolean) ?? "open";
  const how = b.stateReason === "completed" && (b.labels || []).map(labelOf).includes(objectiveLabel) ? "merged" : "closed";
  return b.closedAt ? `${how} ${whenText(b.closedAt, { zone })}` : how;
}

/** The comment's body (its marker first): each blocker, `unseen` the ones counted that the token cannot read, and whether it still waits or has `started`. */
export function waitingNoteBody(issue, { blockers, unseen = 0, here, started = false, objectiveLabel, zone }) {
  const open = blockers.some((b) => b.state === "open") || unseen > 0;
  const head = open
    ? "Pendulum: this Objective waits on its Blocked-by issues and starts by itself once each has closed."
    : started
      ? "Pendulum: every Blocked-by issue of this Objective has closed, and it has started."
      : "Pendulum: every Blocked-by issue of this Objective has closed; it no longer waits on them.";
  const lines = blockers.map((b) => `- ${blockerName(b, here)}${b.title ? ` ${b.title}` : ""}: ${blockerState(b, { objectiveLabel, zone })}`);
  if (unseen > 0) lines.push(`- ${unseen} more that Pendulum's token cannot read: open`);
  return `${marker(issue, "waiting")}\n${head}\n\n${lines.join("\n")}`;
}

/**
 * The writes that make Objective `number` show what it waits on (pure): `{add, remove, note}`, `add`/`remove` the
 * after-labels to put on and take off, `note` `{id, body}` the comment to write (id null: post it), or null. `state` the
 * state it shows now (Waiting, Queued, Running...), `labels` its labels, `blockedBy` its relations as read (each
 * {number, repo, state, title, labels, closedAt, stateReason}), `total` its listing's `total_blocked_by`, `comments`
 * its comments and `own(c)` whether one is Pendulum's. Relations not read write nothing: unknown, never none.
 */
export function waitingWrites({ number, here, state, labels = [], blockedBy, total = null, comments = [], own, objectiveLabel, zone }) {
  const none = { add: [], remove: [], note: null };
  if (!Array.isArray(blockedBy)) return none;
  const have = labels.map(labelOf).filter((l) => l?.startsWith(AFTER_PREFIX));
  const waiting = state === "Waiting";
  const want = waiting ? [...new Set(blockedBy.filter((b) => b.state === "open").map((b) => afterLabel(b, here)))] : [];
  const mark = marker(number, "waiting");
  const existing = (comments || []).find((c) => own(c) && String(c.body || "").startsWith(mark)) ?? null;
  let note = null;
  if (waiting || existing) {
    const unseen = Number.isInteger(total) ? Math.max(0, total - blockedBy.length) : 0;
    const body = waitingNoteBody(number, { blockers: blockedBy, unseen, here, started: !waiting && state !== "Queued", objectiveLabel, zone });
    if (existing?.body !== body) note = { id: existing?.id ?? null, body };
  }
  return { add: want.filter((l) => !have.includes(l)), remove: have.filter((l) => !want.includes(l)), note };
}

/** The after-labels among `removed` that no issue of `issues` (each with its `labels`) carries any more: the ones to delete. */
export const unusedAfterLabels = (removed, issues) => [...new Set(removed)].filter((l) => !(issues || []).some((i) => (i.labels || []).map(labelOf).includes(l)));
