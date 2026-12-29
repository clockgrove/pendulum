// An issue's metadata (#918): every issue Pendulum files, and every issue its skills file, carries its repository's
// native issue type (when the owner has issue types: an organization's, GET orgs/{org}/issue-types) and exactly one
// priority label, P0, P1 or P2. The filer chooses both; these functions only check what was asked and what GitHub then
// holds, so a filing that drops either is refused or named, never left to drift. `pendulum file-issue`, `pendulum
// file-plan` and `pendulum status` decide by them.

import { DRAFT_LABEL } from "./activation.mjs";
import { DEFAULTS } from "./inputs.mjs";

/** The priority labels: exactly one on every issue. */
export const PRIORITIES = ["P0", "P1", "P2"];

export const labelNames = (labels) => (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

/**
 * The issue types an owner's issues take, by name, from GET orgs/{owner}/issue-types (`list`): the enabled ones. An
 * empty list: the owner has none (a user account, which has no issue types, or an organization with none set up).
 */
export const issueTypesOf = (list) => (Array.isArray(list) ? list.filter((t) => t && typeof t.name === "string" && t.is_enabled !== false).map((t) => t.name) : []);

/**
 * What an issue's metadata lacks, as one line each (none: it is whole). `type`: its type's name (null: none); `labels`:
 * its labels (names or GitHub's label objects); `types`: the owner's issue types (issueTypesOf). Asked before a filing
 * and checked on what GitHub answers after it.
 */
/**
 * What an issue type lacks against the owner's `types`: empty, the owner has none, so none may be set; null, the list
 * could not be read (a token without the organization's read), so a type is required and GitHub's own answer decides.
 */
export function typeProblems(type, types) {
  if (types === null) return type ? [] : ["an issue type (the owner's list could not be read; GitHub checks the name)"];
  if (types.length && !type) return [`an issue type: one of ${types.join(", ")}`];
  if (types.length && !types.includes(type)) return [`"${type}" is not one of this repository's issue types (${types.join(", ")})`];
  if (!types.length && type) return [`no issue type: this repository's owner has none, so "${type}" cannot be set`];
  return [];
}

/** What an issue's metadata lacks: exactly one priority label, and its type per typeProblems. */
export function metaProblems({ type = null, labels = [] }, types) {
  const priorities = labelNames(labels).filter((n) => PRIORITIES.includes(n));
  const out = priorities.length === 1 ? [] : [`exactly one priority label (${PRIORITIES.join(", ")}), not ${priorities.length ? priorities.join(" and ") : "none"}`];
  return [...out, ...typeProblems(type, types)];
}

/** The label names a repeated `--labels A,B` flag gives. */
export const labelsGiven = (flag) => (flag ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);

/** The start of the label that says why a draft waits; its reason after it is free text. Shown only: nothing is decided by it. */
const WAITING_PREFIX = "waiting:";
/** GitHub's longest label name. */
const LABEL_MAX = 50;
/** The label for a `--waiting` reason. */
export const waitingLabel = (reason) => `${WAITING_PREFIX}${reason.trim()}`;
/** The waiting labels among `labels` (names or GitHub's label objects). */
export const waitingLabels = (labels) => labelNames(labels).filter((n) => n.startsWith(WAITING_PREFIX));
/** Why a `--waiting` reason makes no label, or null (none given included). */
export function waitingProblem(reason) {
  if (reason === undefined) return null;
  if (!reason.trim()) return "--waiting needs a reason: what it waits for, in a word or two";
  return waitingLabel(reason).length > LABEL_MAX ? `--waiting takes at most ${LABEL_MAX - WAITING_PREFIX.length} characters (GitHub's limit on a label): what it waits for, in a word or two` : null;
}
/** The drafts among the `open` issues with no waiting label. */
export const unexplained = (open) => open.filter((i) => labelNames(i.labels).includes(DRAFT_LABEL) && !waitingLabels(i.labels).length);

/** Whether `labels` make an issue an Objective. */
export const isObjective = (labels) => labels.includes(DEFAULTS.objective_label);

/** Why a filing's flags contradict each other, or null: `untracked` opts out of the label `labels` ask for (#1597). */
export const untrackedClash = (untracked, labels) => (untracked && isObjective(labels) ? `--untracked files an issue Pendulum does not follow: leave ${DEFAULTS.objective_label} out of --labels, or --untracked` : null);

/** Why a `--waiting` reason cannot go with the `labels` a filing asks for, or null: an Objective filed started is no draft. */
export const waitingClash = (reason, labels) => (reason !== undefined && isObjective(labels) && !labels.includes(DRAFT_LABEL) ? `--waiting says why a draft waits: add ${DRAFT_LABEL} to --labels, or leave --waiting out` : null);

/** What `pendulum file-issue` tells whoever filed an Objective, before it starts: pendulum-file's Size it, in brief. */
export const SIZE_CHECK = "before starting it, check it is one outcome: what someone would use without the rest is its own Objective, unless small and in the same code, and the further places a \"works in every ...\" entry covers are one more where they need work of their own. Its limits, storage, tests and docs stay with it. Split it now if not (the pendulum-file skill, Size it).";

/**
 * `pendulum file-issue --parent` as given (#1750): `{parent: NUMBER}` (the issue is filed as that one's sub-issue),
 * `{parent: null}` ("none": it stands alone), `{unsaid: true}` (not given: filed as before, and told, parentNote), or
 * `{problem}` for anything else. Whether an Objective is part of a bigger project is said by whoever files it.
 */
export function parentGiven(value) {
  if (value === undefined) return { unsaid: true };
  if (value === "none") return { parent: null };
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? { parent: n } : { problem: `--parent takes the parent issue's number, or "none" for an Objective that stands alone, not ${JSON.stringify(value)}` };
}

/** The command that makes the issue with GitHub's `id` a sub-issue of `parent` (a number, or a placeholder to fill in) in `repo`. */
export const parentCommand = ({ repo, parent = "PARENT", id }) => `gh api -X POST repos/${repo}/issues/${parent}/sub_issues -F sub_issue_id=${id}`;

/**
 * What `pendulum file-issue` says of the parent `p` (the issue as GitHub gives it) an Objective is filed under, or
 * null: closed, or no Objective, it is no project's parent, so nothing compares the parts with a goal.
 */
export const parentWarning = (p) => {
  const what = [...(p.state === "closed" ? ["closed"] : []), ...(isObjective((p.labels || []).map((l) => (typeof l === "string" ? l : l?.name))) ? [] : ["no Objective"])];
  return what.length ? `#${p.number} is ${what.join(" and ")}, so it is no project's parent: nothing will compare what is filed under it with a goal. A project's parent is an open Objective whose acceptance entries list what the whole must do` : null;
};

/** What `pendulum file-issue` says when the issue was filed and GitHub refused the link under `parent`: the command to run, and not to file again. */
export const unlinkedNote = ({ repo, number, parent, id, why }) => `#${number} was filed, but GitHub did not link it under #${parent} (${why}). Do not file it again; link it: ${parentCommand({ repo, parent, id })}`;

/**
 * `pendulum file-issue`'s writes as steps (steps.mjs), for `parent` (parentGiven: a number, or null for none): `{read:
 * "issue", number}` (the parent, null when GitHub has none; read first, so one that is no issue refuses the filing
 * before any write), `{write: "issue"}` (the filing; answers the issue) and `{write: "sub-issue", number, child}` (the
 * link, `child` the filed issue's id). Returns `{refused: true}`, or `{issue, warning, unlinked}`: parentWarning's
 * line, and the error of a link GitHub refused, after which the issue stands filed.
 */
export function* fileIssueSteps({ parent = null }) {
  let warning = null;
  if (parent !== null) {
    const p = yield { read: "issue", number: parent };
    if (!p || p.pull_request) return { refused: true };
    warning = parentWarning(p);
  }
  const issue = yield { write: "issue" };
  let unlinked = null;
  if (parent !== null) {
    try {
      yield { write: "sub-issue", number: parent, child: issue.id };
    } catch (e) {
      unlinked = e;
    }
  }
  return { issue, warning, unlinked };
}

/** What `pendulum file-issue` tells whoever filed an Objective without `--parent`: what is missing, and the command that settles it. */
export const parentNote = ({ repo, id }) => `it was not said whether it is part of a bigger project. If it is, link it under the project's parent Objective (PARENT: its number): ${parentCommand({ repo, id })}. If it stands alone, nothing more is needed. Say it when filing: --parent NUMBER or --parent none`;

/**
 * The labels `pendulum file-issue` files with (#1597): in a repository Pendulum runs on (`runsHere`), an issue asked for
 * without the Objective label is made a draft Objective, so Pendulum follows it, unless the filer said `untracked`.
 */
export const filedLabels = (labels, { runsHere, untracked = false }) => (runsHere && !untracked && !isObjective(labels) ? [...new Set([...labels, DEFAULTS.objective_label, DRAFT_LABEL])] : labels);

/**
 * What `pendulum file-issue` says of an issue filed as a draft (`labels`: those it was filed with), or null for any
 * other (#1678): nothing starts it, and `start`, the command that does, with what it needs first: the Objective
 * label, and an acceptance list (`accepted`: its body has one).
 */
export function draftNote(labels, { start, accepted }) {
  if (!labels.includes(DRAFT_LABEL)) return null;
  const first = [...(isObjective(labels) ? [] : [`the ${DEFAULTS.objective_label} label`]), ...(accepted ? [] : ["a ## Acceptance list"])];
  return `a draft, which nothing starts by itself; on the user's yes, \`${start}\` starts it${first.length ? `, once it has ${first.join(" and ")}` : ""}`;
}

export const metaOf = (issue) => ({ type: typeof issue?.type?.name === "string" ? issue.type.name : null, labels: issue?.labels || [] });
