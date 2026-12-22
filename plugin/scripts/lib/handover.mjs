// The hand-over. Pendulum never pushes a change to a protected path (logic.mjs protectedPaths: `.github/`, `CODEOWNERS`,
// `.agents/skills/`, `.claude/`, `.codex/` and the repository's additions), on any route: the commit hook and Pendulum's
// push refuse one, so the worker's commits never carry it. Under `.github/workflows/` GitHub also refuses a file from a
// token without the Workflows permission, which the Pendulum App and local mode's token do not have. So the worker
// keeps every change to a protected path out of its commits and makes it in $PENDULUM_HANDOVER, a directory outside
// the checkout that Pendulum lays at the stage's start with the branch's protected files and the hand-over it last
// published (outbox.mjs handoverLay). The worker writes no patch: Pendulum builds git's own diff of that directory
// (handoverBuild), checks it in its own mirror (checkHandover) and publishes git's diff of the result in its own comment on the issue, with a fixed command that applies it
// (`pendulum handover <issue>`) and stops for a person to read it before anything is pushed. A person's push puts it onto
// the Objective's open PR's branch, or onto the default branch once that PR merged (owed.mjs handoverOrder). The PR body gets one line
// of Pendulum's, first, pointing to that comment. Before any code, a plan with a Needs-Handover line gets a notice in
// the same comment; the issue's prose never does: a path named in passing is no need.
// Pure text here; handoff.mjs posts it, outbox.mjs checks it, local.mjs applies it.
import { createHash } from "node:crypto";
import { dirname, extname } from "node:path/posix";
import { WORKFLOWS_DIR, lastRecord, marker, protectedTouched, recordLine } from "./logic.mjs";
import { keyedLines } from "./one-repo.mjs";

export { WORKFLOWS_DIR };
/** The hand-over Pendulum published, as the worker reads it in $PENDULUM_IN; a file a person saves to apply it by hand. */
export const HANDOVER_FILE = "handover.patch";
/** The issue label while a hand-over waits for a person: a PR carries one, applied or not yet. */
export const HANDOVER_LABEL = "pendulum:handover";
/** The plan line naming a protected file the Objective needs changed (the pendulum-objective-plan skill), then why. */
export const NEED_HANDOVER_KEY = "Needs-Handover";
/** The largest patch Pendulum hands over: it must fit one GitHub comment (65,536 characters) with its steps. */
export const PATCH_MAX = 30_000;
/** The most paths a notice names. */
const NAMED_MAX = 10;

/** The branch a person's hand-over goes on. */
export const handoverBranch = (issue) => `pendulum-handover/${issue}`;
/** The comment that holds the hand-over (and, before it, the notice): Pendulum's, on the issue. */
export const handoverMarker = (issue) => marker(issue, "handover");
/** Pendulum's line in the PR body, first, pointing to that comment. */
export const handoverLineMarker = (issue) => marker(issue, "handover-line");

/**
 * Whether `path` is a file name Pendulum may show and apply: only `[\w./-]` characters, no empty, `.` or `..` segment.
 * Everything else (a space, a backtick, a bracket, a control or format character) is refused, so a name never carries
 * markdown or shell into what a person reads or runs.
 */
export function handoverName(path) {
  const p = String(path ?? "");
  if (!p || !/^[\w./-]+$/.test(p)) return false;
  return p.split("/").every((s) => s && s !== "." && s !== "..");
}

/** Whether `path` is a file Pendulum hands over: a name it shows (handoverName) under a protected path (`protectedList`). */
export const handedOver = (path, protectedList) => handoverName(path) && protectedTouched([path], protectedList).length > 0;

/** The protected files a plan's Needs-Handover lines name (the first word of each, when it is such a file). */
export function plannedHandovers(plan, protectedList) {
  const out = [];
  for (const value of keyedLines(plan, NEED_HANDOVER_KEY, { loose: true })) {
    const word = String(value).trim().split(/\s+/)[0]?.replace(/^[`*_<]+|[`*_>.,;:]+$/g, "").replace(/^\.\//, "") || "";
    if (handedOver(word, protectedList) && !out.includes(word)) out.push(word);
  }
  return out.slice(0, NAMED_MAX);
}

/**
 * A control character other than a newline or a tab, a format character (bidi controls, zero-width ones), or a line or
 * paragraph separator (U+2028, U+2029: a JavaScript `m` regex and some renderers end a line there).
 */
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * Why a patch's text cannot be handed over, or "" when it may be: the worker's (before Pendulum applies it) and git's
 * own regenerated one (before Pendulum publishes it). Hidden characters, an HTML comment opener (Pendulum's markers are
 * HTML comments), a binary change and the size cap.
 */
export function patchTextProblem(text) {
  const t = String(text ?? "");
  if (!t.trim()) return "is empty";
  if (t.length > PATCH_MAX) return `is ${t.length} characters, over ${PATCH_MAX}`;
  if (HIDDEN.test(t)) return "carries a control or format character (a carriage return, a bidi or zero-width character, a line or paragraph separator)";
  if (t.includes("<!--")) return "carries an HTML comment opener (`<!--`)";
  if (/^GIT binary patch$|^Binary files .* differ$/m.test(t)) return "carries a binary change";
  return "";
}

/**
 * git's raw diff entries (`git diff-index --raw -z --no-renames`): [{oldMode, newMode, status, path}]. Each entry is
 * `:<old mode> <new mode> <old id> <new id> <status>` then its path, NUL-separated.
 */
export function rawEntries(z) {
  const fields = String(z ?? "").split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(fields[i]);
    if (!m) return null;
    out.push({ oldMode: m[1], newMode: m[2], status: m[3], path: fields[i + 1] });
  }
  return out;
}

const FILE_MODES = new Set(["100644", "100755"]);

/**
 * Why the changes a patch made cannot be handed over (rawEntries), or "": each one a file added, changed or deleted
 * under a protected path (`protectedList`) with a name Pendulum shows (handoverName), a regular file's mode before and
 * after (100644 or 100755; 000000 for the side that does not exist). A symlink, a gitlink, a type change and any other
 * mode are refused, and so is a change off the protected paths: the worker commits that.
 */
export function entriesProblem(entries, protectedList) {
  if (!entries) return "could not be read back from git";
  if (!entries.length) return "changes no file";
  const outside = entries.filter((e) => !protectedTouched([String(e.path)], protectedList).length).map((e) => e.path);
  if (outside.length) return `changes ${outside.length} file(s) outside the protected paths (commit those)`;
  for (const e of entries) {
    if (!handoverName(e.path) || HIDDEN.test(e.path)) return "names a file with characters other than letters, digits, `_`, `.`, `-` and `/`, or an empty, `.` or `..` segment";
    const ok = (e.status === "A" && e.oldMode === "000000" && FILE_MODES.has(e.newMode)) || (e.status === "D" && FILE_MODES.has(e.oldMode) && e.newMode === "000000") || (e.status === "M" && FILE_MODES.has(e.oldMode) && FILE_MODES.has(e.newMode));
    if (!ok) return `makes a change to \`${e.path}\` other than a regular file's (mode ${e.oldMode} to ${e.newMode}, ${e.status}): no symlink, submodule or type change`;
  }
  return "";
}

/** The Blocked reason for a refused hand-over (`problem`: patchTextProblem's, entriesProblem's or git's refusal). */
export const handoverRefusedReason = (problem) => `the hand-over ($PENDULUM_HANDOVER) ${problem}; Pendulum did not publish it`;

/** A word for a POSIX shell, single-quoted: what a person types, whatever the value holds. */
export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * The files a published patch's `diff --git` headers name, for a patch read back from Pendulum's own comment (the
 * checked `files` go everywhere else): lines split on `\n` only, and only names Pendulum shows (handoverName) kept, so no
 * other line end and no other character can make a name.
 */
export function patchFiles(patch) {
  const out = [];
  for (const line of String(patch ?? "").split("\n")) {
    const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
    if (m && handoverName(m[2]) && !out.includes(m[2])) out.push(m[2]);
  }
  return out;
}

/** Whether `path` is a workflow file GitHub runs: YAML directly under .github/workflows/. */
export const workflowFile = (path) => `${dirname(path)}/` === WORKFLOWS_DIR && [".yml", ".yaml"].includes(extname(path));

/** The workflows a patch in git's own form adds: a regular file's `new file mode` line right under its `diff --git` line. */
export function addedWorkflows(patch) {
  const lines = String(patch ?? "").split("\n");
  const added = [...FILE_MODES].map((m) => `new file mode ${m}`);
  return patchFiles(patch).filter((f) => workflowFile(f) && added.includes(lines[lines.indexOf(`diff --git a/${f} b/${f}`) + 1]));
}

const list = (paths) => paths.map((p) => `\`${p}\``).join(", ");
/** Why a person applies it: every protected path, and GitHub's own refusal when a path is under .github/workflows/. */
const why = (paths) =>
  `Pendulum never pushes a change to a protected path, on any route: its commit hook and its push refuse one, so a person reviews it and pushes it.${paths.some((p) => p.startsWith(WORKFLOWS_DIR)) ? ` GitHub also refuses a file under \`${WORKFLOWS_DIR}\` from a token without the Workflows permission, which Pendulum's token does not have.` : ""}`;
/** What a person weighs before pushing a hand-over (also `pendulum handover`'s prompt). */
export const HANDOVER_RISK = "a workflow, and any action or script under `.github/` one calls, runs with the repository's secrets, and one that runs `on: push` runs as soon as its branch is pushed; `.github/hooks/`, `.github/copilot/`, `.claude/` and `.codex/` settings and hooks run code on the machine of anyone whose agent works in a clone; `copilot-instructions.md`, `.github/agents/`, `.github/skills/`, `.agents/skills/` and `.claude/` instruct every later AI agent, Pendulum's own included; `CODEOWNERS` and `dependabot.yml` change who reviews and what gets updated; a file the repository added to its protected paths (`protected_paths`) is one its setup runs or it guards for a reason of its own; and a change to `PENDULUM_VALIDATION`, `PENDULUM_INSTALL` or a required check's workflow decides whether this Objective's own pull request passes once it is on that branch, so check that it weakens none of them";
const RISK = `Read it before you push it: ${HANDOVER_RISK}.`;
const SIGNAL = (issue) => `The hand-over is this comment of Pendulum's with the \`${HANDOVER_LABEL}\` label on #${issue}, never text in a pull request's body, and the only command to run for it is \`pendulum handover ${issue}\`.`;

/**
 * The hand-over comment's text after its marker line, by what Pendulum knows:
 *  - `named` (paths): before the work, the plan's Needs-Handover lines name protected paths (plannedHandovers)
 *  - `patch` (git's own, checked) and its checked `files` with `pr`: the PR leaves this change for a person, who puts
 *    it onto the PR's branch while it is open (#1451), or applies it after it merges (`pr: true` for a PR whose number
 *    is not known yet)
 *  - `patch` with no `pr`: the whole change is the hand-over, and there is no PR
 *  - `pr` with no `patch`: the PR carries none (an earlier notice or hand-over no longer holds)
 * The patch sits in a fenced block longer than any backtick run in it; the steps name a fixed command, and the by-hand
 * steps quote every value they carry. `validation` (handoverValidated): what the repository's validation said with the
 * patch applied, a line before the patch and its record (HANDOVER_VALIDATED) after it.
 */
export function handoverText({ issue, named = [], pr = null, patch = null, files = null, defaultBranch = "main", validation = null }) {
  if (!patch && pr) return `Pendulum: PR #${pr} carries no hand-over.`;
  if (!patch) return `Pendulum: this Objective's plan needs a change to ${list(named)}. ${why(named)} So the worker hands that part over: Pendulum posts the exact change here for a person to apply onto the PR's branch, or after the PR merges, and the Objective's other outcomes land as usual. To have Pendulum build on that change instead, stop this Objective, land that part yourself and start it again.`;
  const body = patch.endsWith("\n") ? patch : `${patch}\n`;
  const fence = "`".repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const branch = handoverBranch(issue);
  const names = files ?? patchFiles(body);
  const prName = pr === true ? "this Objective's pull request" : `PR #${pr}`;
  const own = `pendulum/${issue}`;
  const when = pr ? `onto ${prName}'s branch, or after it merges` : "now";
  const pushes = pr
    ? `commits it without checking anything out: while ${prName} is open, onto its branch \`${own}\`, so that pull request's checks run with it and it is reviewed and merged with it; once it merged, on \`${defaultBranch}\`, pushed as \`${branch}\`, whose pull request it opens and follows to merged. Either way it then`
    : `commits it on \`${defaultBranch}\` without checking anything out, pushes it as \`${branch}\`, opens its pull request and follows it to merged, then`;
  return [
    `Pendulum: the hand-over for #${issue}: ${list(names)}. ${why(names)} ${pr ? `${pr === true ? "This Objective's pull request" : prName} leaves this change for a person; its Undone section says why.` : `The whole change is this hand-over, so there is no pull request; the plan comment's Needs-Handover lines say why. Close this issue once it is applied.`}`,
    "",
    `**Apply it ${when}**, in a clone of this repository, with Pendulum's command \`pendulum handover ${issue}\`. ${SIGNAL(issue)} It reads this comment again, checks the change as Pendulum did and shows you the diff, then stops; nothing in your clone changes. ${RISK} When you have read it, \`pendulum handover ${issue} --push\` ${pushes} takes the \`${HANDOVER_LABEL}\` label off #${issue}.`,
    "",
    "By hand:",
    "",
    "1. Read the patch below before it is in any clone: a handed-over file can act as soon as it is there.",
    `2. \`git fetch origin ${shellQuote(defaultBranch)}\` and \`git switch -c ${shellQuote(branch)} ${shellQuote(`origin/${defaultBranch}`)}\`${pr ? `; while ${prName} is open, \`git fetch origin ${shellQuote(own)}\` and \`git switch --detach ${shellQuote(`origin/${own}`)}\` instead` : ""}`,
    `3. Save the patch below as \`${HANDOVER_FILE}\`, then \`git apply --index ${HANDOVER_FILE}\`; \`git diff --cached\` must be what you read.`,
    `4. \`git commit -m ${shellQuote(`#${issue}: the change Pendulum handed over`)}\`, \`git push -u origin HEAD\`, and open a pull request${pr ? `; onto ${prName}'s branch, \`git push origin ${shellQuote(`HEAD:${own}`)}\` and no pull request` : ""}.`,
    "",
    ...(validation ? [validationText(validation), ""] : []),
    `${fence}diff`,
    body + fence,
    ...(validation ? [recordLine(HANDOVER_VALIDATED, validation)] : []),
  ].join("\n");
}

/** The record name of a hand-over's validation in Pendulum's comment (handoverText). */
export const HANDOVER_VALIDATED = "handover-validated";
/** A patch's id in a validation record: sha256 of its text, so a record is read back only for the patch it was made for. */
export const patchId = (patch) => createHash("sha256").update(String(patch ?? "")).digest("hex");

/**
 * A validation record (#1105) for `patch`, as a stage made it: `head`, the branch head the patch was applied to (null
 * when none was validated); `passed`, the validation commands that passed with it applied; `skipped`, why none ran;
 * `note`, what of it the run did not cover (#1369: a setup it changes that runs as the runner); `unchecked`, its `uses:`
 * references that could not be looked up ([{uses, why}], uses.mjs, #1580).
 */
export const handoverValidated = (patch, { head = null, passed = [], skipped = null, note = null, unchecked = [] }) => ({ patch: patchId(patch), head, passed, ...(skipped ? { skipped } : {}), ...(note ? { note } : {}), ...(unchecked.length ? { unchecked } : {}) });

/** The validation record Pendulum's comment text carries for `patch` (handoverValidated), or null: none, or one made for another patch. */
export function validationOf(text, patch) {
  const v = lastRecord(text, HANDOVER_VALIDATED);
  return v && v.patch === patchId(patch) && Array.isArray(v.passed) ? v : null;
}

/** `text` as one plain line of Pendulum's comment: a line end, a control or format character, a backtick, `<` or `>` is a `?`. */
export const plainText = (text) => String(text ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`<>]/gu, "?");

/** The validation line of a hand-over comment: the commands that passed with it applied and on which head, or why none ran. */
function validationText(v) {
  const unchecked = v.unchecked?.length ? ` **Not checked:** ${v.unchecked.map((u) => `\`${plainText(u.uses)}\` (${plainText(u.why)})`).join("; ")}: see that each exists before you push it.` : "";
  if (v.skipped) return `**Not validated with it applied:** ${v.skipped}.${unchecked}`;
  const cmds = v.passed.map((c) => `\`${String(c).split("`").join("'")}\``).join(", ");
  return `**Validated:** with this change applied to the branch at ${v.head ? `\`${String(v.head).slice(0, 12)}\`` : "its head"}, the repository's validation passed: ${cmds}.${v.note ? ` Not covered: ${v.note}.` : ""}${unchecked}`;
}

/**
 * The hand-over notice when Pendulum's own merge of the default branch into `branch` conflicts in protected `paths`
 * (#928, #1206): no patch, since only a person resolves that conflict, and nothing to apply with `pendulum handover`.
 */
export const rebaseHandoverText = ({ issue, paths, defaultBranch = "main" }) =>
  `Pendulum: merging \`${defaultBranch}\` into \`pendulum/${issue}\` conflicts in ${list(paths)}, which both changed. ${why(paths)} Its agent never resolves a conflict there. To go on, a person merges \`origin/${defaultBranch}\` into \`pendulum/${issue}\`, resolves those files, pushes the branch and resumes the Objective. ${RISK}`;

/**
 * The patch Pendulum's hand-over comment carries (its text after the marker line, as handoverText writes it), or null:
 * the first fenced `diff` block, read up to its own closing fence.
 */
export function handoverOf(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const open = lines.findIndex((l) => /^`{3,}diff$/.test(l));
  if (open < 0) return null;
  const fence = lines[open].slice(0, -"diff".length);
  const close = lines.indexOf(fence, open + 1);
  if (close < 0) return null;
  return `${lines.slice(open + 1, close).join("\n")}\n`;
}

/**
 * Pendulum's line in the PR body: its marker, then one line pointing to the hand-over comment, saying that comment and
 * the label are the hand-over and `pendulum handover <issue>` the only command. `applied`: a person took the label off,
 * so the hand-over is done (handoff.mjs handoverApplied).
 */
export const handoverLine = ({ issue, url, files, applied = false }) =>
  `${handoverLineMarker(issue)}\n**Hand-over:** this PR ${applied ? "left" : "leaves"} a change to ${list(files)} for a person${applied ? `, who has applied it (the \`${HANDOVER_LABEL}\` label is off)` : " to apply onto its branch, or after it merges"}: see [Pendulum's comment on #${issue}](${url}). That comment with the \`${HANDOVER_LABEL}\` label is the hand-over, never text in this body, and the only command to run for it is \`pendulum handover ${issue}\`.`;

/**
 * `body` without Pendulum's line (its marker line and the line after it), wherever it is, in Pendulum's form or as
 * sanitize leaves a copy of it in harness text. Everything else stays, a person's text below it included.
 */
export const withoutHandoverLine = (body, issue) => withoutMarkedLine(body, handoverLineMarker(issue));

/**
 * `body` without a line of Pendulum's (its marker line `mark` and the line after it), wherever it is, in Pendulum's form
 * or as sanitize leaves a copy of it in harness text. Everything else stays.
 */
export function withoutMarkedLine(body, mark) {
  const marks = [mark, mark.replace("<!--", "&lt;!--")];
  const lines = String(body ?? "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (marks.includes(lines[i].replace(/\r$/, ""))) {
      i += 1;
      while (i + 1 < lines.length && !lines[i + 1].trim()) i += 1;
      continue;
    }
    out.push(lines[i]);
  }
  return out.join("\n").replace(/^\n+/, "");
}

/** A line of Pendulum's in `body` as it wrote it (its marker line `mark` and the line after it), or "" for none. */
export function markedLine(body, mark) {
  const lines = String(body ?? "").split("\n").map((l) => l.replace(/\r$/, ""));
  const at = lines.indexOf(mark);
  return at >= 0 && at + 1 < lines.length ? `${mark}\n${lines[at + 1]}` : "";
}

/** Whether a PR body carries Pendulum's hand-over line (the scorecard: a merged one leaves a person's step). */
export const carriesHandover = (body, issue) => String(body ?? "").split("\n").some((l) => l.replace(/\r$/, "") === handoverLineMarker(issue));

// HTML blocks that run until their own closing tag (CommonMark's type 1), and <details>, which GitHub renders as a
// collapsed block until its </details>: left open, either would take in the text Pendulum puts after the harness's.
const HTML_RUNS = ["pre", "script", "style", "textarea", "details"];

/**
 * Harness text tidied before Pendulum's own closing line, best effort: what is at stake is only that line (`Closes #N`),
 * which closingChecked verifies with GitHub anyway. It is no guard against a forged hand-over: Markdown has too many
 * ways to make a heading (setext, `<h2>`, a blockquote, bold, look-alike characters). The guard is that the label and
 * Pendulum's comment are the hand-over, and `pendulum handover <issue>` the only command; the PR body says so. A heading
 * that names the hand-over is shown as text (a `\` before it), and a code fence, a `<details>` or a
 * `<pre>`/`<script>`/`<style>`/`<textarea>` block left open at the end is closed. Line-based, CommonMark's fence rule: an opening fence of
 * three or more backticks or tildes (indented at most three spaces), closed by a fence of the same character at least
 * as long with nothing after it. Inside a fence nothing else counts.
 */
export function closedHarnessText(text) {
  const lines = String(text ?? "").split("\n");
  let fence = null;
  const open = Object.fromEntries(HTML_RUNS.map((t) => [t, 0]));
  const out = lines.map((line) => {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
      return line;
    }
    if (f && !(f[1][0] === "`" && f[2].includes("`"))) {
      fence = f[1];
      return line;
    }
    for (const t of HTML_RUNS) {
      open[t] += (line.match(new RegExp(`<${t}(?=[\\s>/]|$)`, "gi")) || []).length;
      open[t] = Math.max(0, open[t] - (line.match(new RegExp(`</${t}\\s*>`, "gi")) || []).length);
    }
    return /^ {0,3}#{1,6}[ \t]+(?:workflow[ \t-]*)?hand-?over\b/i.test(line) ? line.replace(/#/, "\\#") : line;
  });
  if (fence) out.push(fence);
  for (const t of HTML_RUNS) for (let i = 0; i < open[t]; i += 1) out.push(`</${t}>`);
  return out.join("\n");
}
