// An issue's metadata (#918): every issue Pendulum files, and every issue its skills file, carries its repository's
// native issue type (when the owner has issue types: an organization's, GET orgs/{org}/issue-types) and exactly one
// priority label, P0, P1 or P2. The filer chooses both; these functions only check what was asked and what GitHub then
// holds, so a filing that drops either is refused or named, never left to drift. `pendulum file-issue`, `pendulum
// file-plan` and `pendulum status` decide by them.

import { DRAFT_LABEL } from "./activation.mjs";
import { DEFAULTS } from "./inputs.mjs";

/** The priority labels: exactly one on every issue. */
export const PRIORITIES = ["P0", "P1", "P2"];

const labelNames = (labels) => (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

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

/** What a filing says when the issue it made carries no Objective label (`labels`, as GitHub holds them), or null: nothing else shows that Pendulum does not follow it. */
export const untrackedNote = (issue, labels) => (labelNames(labels).includes(DEFAULTS.objective_label) ? null : `#${issue} is not tracked by Pendulum: it has no ${DEFAULTS.objective_label} label. To track it as a draft, give it a ## Goal and ## Acceptance, then add ${DRAFT_LABEL} and ${DEFAULTS.objective_label}`);

export const metaOf = (issue) => ({ type: typeof issue?.type?.name === "string" ? issue.type.name : null, labels: issue?.labels || [] });
