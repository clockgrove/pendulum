import { STATE_LABELS } from "./logic.mjs";
import { PR_STATUS } from "./pr-status.mjs";

export const DRAFT_LABEL = "pendulum:draft";
/** The label a person applies to restart an Objective from its issue's current text, in any state. */
export const RESTART_LABEL = "pendulum:restart";

/** The command that resumes Objective `n` (lib/resume.mjs), with its repository (`OWNER/NAME`) when the caller knows it. */
export const resumeCommand = (n, repo = null) => `pendulum resume ${n}${repo ? ` --repo ${repo}` : ""}`;

/**
 * How a person or an agent resumes Objective `n` without changing its identity label: the command, and the same go
 * by hand on GitHub's web page (Draft applied if missing, then removed), as one clause after "then" or a colon.
 */
export const resumeHow = (n, repo = null) => `run \`${resumeCommand(n, repo)}\` (on GitHub's web page: add \`${DRAFT_LABEL}\` if it is missing, then remove it)`;

/**
 * The `labels` toggles on a timeline, oldest first. GitHub may stamp a label applied at an issue's creation at or after
 * its removal (scratch-4#75: Draft removed at :25 and applied at :25 with a higher id; clockgrove#1626: removed at :02,
 * applied at :03), which reads as Draft still on forever. A removal cannot come first, so when a label's first toggle
 * is a removal, that label's next toggle, an application, is the creation's and is put before it.
 */
function labelToggles(events, labels) {
  const seen = new Set();
  const out = (events || []).filter((e) => {
    if ((e?.event !== "labeled" && e?.event !== "unlabeled") || !labels.includes(e.label?.name) || !Number.isFinite(Date.parse(e.created_at))) return false;
    if (e.id === null || e.id === undefined) return true;
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  }).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  for (const name of labels) {
    const i = out.findIndex((e) => e.label.name === name);
    if (out[i]?.event !== "unlabeled") continue;
    const j = out.findIndex((e, k) => k > i && e.label.name === name);
    if (out[j]?.event === "labeled") out.splice(i, 0, ...out.splice(j, 1));
  }
  return out;
}

export const draftEvents = (events) => labelToggles(events, [DRAFT_LABEL]);
export const latestDraftEvent = (events) => draftEvents(events).at(-1) ?? null;

function sameActor(a, b) {
  if (a?.id && b?.id) return a.id === b.id;
  return !!a?.login && a.login.toLowerCase() === b?.login?.toLowerCase();
}

/** A resume writes consecutive Draft changes as the caller. A manual pair can leave the same events. */
export function resumePair(timeline, added, removed) {
  return removed?.event === "unlabeled" && sameActor(added.actor, removed.actor) && timeline[timeline.indexOf(added) + 1] === removed;
}

/** GitHub stamps the filer's labels and other creation events separately. Only filing metadata may precede Draft:
 * a state or status label says Pendulum had already taken the Objective up. */
function draftFiledTogether(events, issue, objective, draft) {
  if (!sameActor(issue?.user, objective.actor) || !sameActor(issue.user, draft.actor)) return false;
  const ordered = events.filter((e) => Number.isFinite(Date.parse(e?.created_at))).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  return ordered.slice(0, ordered.indexOf(draft)).every((e) =>
    ["assigned", "milestoned", "added_to_project", "issue_type_added", "parent_issue_added", "blocked_by_added"].includes(e.event) ||
    (e.event === "labeled" && !Object.hasOwn(STATE_LABELS, e.label?.name) && !Object.hasOwn(PR_STATUS, e.label?.name) && e.label?.name !== RESTART_LABEL));
}

/**
 * An Objective can run when its identity label is present and Draft is absent. New drafts are created with both
 * labels. GitHub can report them in either order or at different times (draftFiledTogether). Only releasing Draft
 * starts such an Objective. A later hold keeps any earlier start.
 * `assumeObjective` applies when the caller already knows the issue is an Objective but the timeline contains no
 * identity events. A recorded removal of the identity still stops it. Equal-time events keep their timeline order.
 */
export function activationEvents(events, label, { assumeObjective = false, issue = null } = {}) {
  const toggles = labelToggles(events, [label, DRAFT_LABEL]);
  let objective = assumeObjective && !toggles.some((e) => e.label.name === label);
  // Null allows the first observed removal when the earlier application is missing from the timeline.
  let draft = null;
  const starts = [];
  for (const e of toggles) {
    if (e.label.name === label) {
      const applied = e.event === "labeled";
      if (applied && !objective && !draft) starts.push(e);
      objective = applied;
    } else if (e.event === "labeled") {
      if (draft) continue;
      draft = true;
      if (starts[0] && starts[0] === toggles[0] && e === toggles[1] && draftFiledTogether(events, issue, starts[0], e)) starts.pop();
      while (starts.at(-1)?.label.name === label && Date.parse(starts.at(-1).created_at) === Date.parse(e.created_at)) starts.pop();
    } else {
      if (draft !== false && objective) starts.push(e);
      draft = false;
    }
  }
  return starts;
}
