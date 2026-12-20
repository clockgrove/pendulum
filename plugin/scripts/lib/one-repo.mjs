// One repository per Objective. An issue body that names another repository on a `Pendulum-Repository: OWNER/NAME`
// line, or a plan that needs a change in another repository (its `Needs-Repository: OWNER/NAME` line, the
// pendulum-objective-plan skill), is a Question at plan time: the owner splits the Objective into one Objective per repository
// and re-applies the label, or, for a plan's need, answers how to do the work in this repository alone. The body line
// is checked before any harness runs; the plan's line when the harness writes its plan, which stops it there.
import { HOSTED } from "./adapters/decider.mjs";

/** The issue-body line that names a repository for the Objective to change. */
export const DECLARE_KEY = "Pendulum-Repository";
/** The plan line that names a repository the Objective needs a change in (the pendulum-objective-plan skill), then why. */
export const NEED_KEY = "Needs-Repository";

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const key = (full) => String(full).toLowerCase();

/**
 * The values of every `KEY: value` line (any case for the key, a leading `- ` or `* ` allowed) outside fenced code.
 * `loose` (a plan line, the harness's own markdown) also takes a numbered item (`1. `), a task-list item (`- [ ] `), a
 * blockquote and a bold key. A plan's Needs-Handover lines (handover.mjs) and Needs-Host lines (plan-hosts.mjs) are read
 * the same way.
 */
export function keyedLines(text, name, { loose = false } = {}) {
  const out = [];
  let fence = null;
  const at = loose ? new RegExp(`^(?:(?:[-*+]|\\d+[.)])\\s+(?:\\[[ xX]\\]\\s+)?|>\\s*)*(?:\\*\\*|__)?${name}(?:\\*\\*|__)?:(?:\\*\\*|__)?\\s*(.*)$`, "i") : new RegExp(`^(?:[-*]\\s+)?${name}:\\s*(.*)$`, "i");
  for (const raw of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    const f = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (f) {
      if (!fence) fence = f[0];
      else if (f[0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const m = at.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** One word of a keyed line with its markdown taken off: trailing punctuation, and backticks, bold or angle brackets around it. */
export function unwrapWord(word) {
  const trim = (v) => v.replace(/[.,;:]+$/, "");
  let value = trim(String(word || "").trim());
  for (const [a, b] of [["`", "`"], ["**", "**"], ["__", "__"], ["<", ">"], ["`", "`"]]) if (value.length > a.length + b.length && value.startsWith(a) && value.endsWith(b)) value = trim(value.slice(a.length, -b.length).trim());
  return value;
}

/** One word as OWNER/NAME, or "" when it is none: a placeholder, or an owner and a name of one character each (`N/A`). */
function repoWord(word) {
  const trim = (v) => v.replace(/[.,;:]+$/, "");
  let value = unwrapWord(word);
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)\/([^/?#\s]+)/i.exec(value);
  if (url) value = `${url[1]}/${url[2].replace(/\.git$/i, "")}`;
  value = trim(value.replace(/\/$/, ""));
  const [owner = "", name = ""] = value.split("/");
  return NAME.test(value) && !(owner.length === 1 && name.length === 1) ? value : "";
}

/**
 * The repositories a text's `name` lines name, outside fenced code: {repos: ["owner/name", ...], ignored: count}. The
 * first word of each line is the repository; it may be wrapped in backticks, bold or angle brackets, be a markdown link
 * (its text or, failing that, its target) or a github.com URL. Any other value is no repository, only counted (never
 * repeated: it is the author's or the harness's text): a placeholder such as `none`, `N/A`, `-` or `(dropped: ...)` is
 * how a plan says there is none.
 */
function namedRepos(text, name, opts) {
  const repos = [];
  let ignored = 0;
  for (const value of keyedLines(text, name, opts)) {
    const line = String(value).trim();
    const link = /^\[([^\]]*)\]\(\s*<?([^)\s>]*)>?[^)]*\)/.exec(line);
    const repo = (link ? [link[1], link[2]] : [line.split(/\s+/)[0] || ""]).map(repoWord).find((v) => v) || "";
    if (!repo) ignored += 1;
    else if (!repos.some((r) => key(r) === key(repo))) repos.push(repo);
  }
  return { repos, ignored };
}

/** The repositories the plan says the Objective needs a change in (its Needs-Repository lines): {repos, ignored}. */
export const plannedRepos = (plan) => namedRepos(plan, NEED_KEY, { loose: true });

/** The repositories the issue body names on DECLARE_KEY lines, other than `source` (this repository): ["owner/name", ...]. */
export const declaredRepos = (body, source) => namedRepos(body, DECLARE_KEY).repos.filter((r) => !source || key(r) !== key(source.full));

const ONE_REPO = "Pendulum works in one repository per Objective";

/**
 * The Question for an issue body that names another repository (declaredRepos), or "": asked before any harness runs.
 * The owner splits the Objective, one per repository, takes the line out and re-applies `label`.
 */
export function declaredQuestion(body, { source }) {
  const repos = declaredRepos(body, source);
  if (!repos.length) return "";
  return `the issue names ${repos.join(", ")} on a ${DECLARE_KEY} line, and ${ONE_REPO}; split it into one Objective per repository (this one changes only ${source.full}), remove the line and resume`;
}

/**
 * The repositories a plan-time Question asked about that a maintainer has replied to since: `asked` maps each
 * (lower-cased) to when Pendulum asked (logic.mjs planAskedOf, from its own progress comments); a reply is any maintainer
 * decision (objectiveDecisions, already checked for write access) made or edited after that time. A Set of lower-cased
 * names. Whether a reply answers the Question is the plan-answer check's to judge (plan-answer.mjs judgedAnswers); this
 * is the mid-run stop's set (worker.mjs), so a rerun after a reply runs on until the harness has re-planned with it, and
 * the end of the run decides with the judged set. With the plan-answer check off (`off`, openPlanAnswerCheck's), no
 * reply can answer it, so none is counted: the rerun stops at its plan, never running a whole stage on a reply.
 */
export function repliedRepos(asked, decisions, { off = null } = {}) {
  const out = new Set();
  if (off) return out;
  for (const [repo, at] of Object.entries(asked || {})) {
    const since = Date.parse(at);
    if (!NAME.test(repo) || !Number.isFinite(since)) continue;
    if ((decisions || []).some((d) => Date.parse(d?.seen ?? d?.at) > since)) out.add(key(repo));
  }
  return out;
}

/**
 * A plan-time Question's words when no decision model can judge a reply (`off`, openPlanAnswerCheck's code: route-off
 * or the key's), naming the cause.
 */
export const noDecider = (off) => `no decision model can judge a reply to this Question (${off === "route-off" ? "decision_route is off" : `Pendulum has no ${HOSTED.map((h) => h.label).join(" or ")} key (${off})`}), so a comment cannot answer it`;

/**
 * The plan-time Question, or {}: {reason, repos} when the plan (plannedRepos) needs a change in a repository other than
 * this one (`source`) that the owner has not answered about since it was asked (`answered`, plan-answer.mjs
 * judgedAnswers). `reason` is
 * Pendulum's own one line, naming only values that are OWNER/NAME: Pendulum works in one repository per Objective, so the
 * owner splits the Objective, one per repository, and re-applies `label`, or answers in a comment how to do the work in
 * this repository alone. `repos` are the ones asked about, recorded so the answer is recognised on the rerun. With the
 * plan-answer check off (`off`: openPlanAnswerCheck's code, route-off or the key's), no comment can answer it, so the
 * line names that cause and both ways out instead: give Pendulum a decision model and answer, or split the Objective.
 */
export function planNeeds(plan, { source, answered = new Set(), off = null }) {
  const missing = plannedRepos(plan).repos.filter((r) => key(r) !== key(source.full) && !answered.has(key(r)));
  if (!missing.length) return {};
  const head = `the plan needs a change in ${missing.join(", ")}, and ${ONE_REPO}`;
  if (off) {
    return { repos: missing, reason: `${head}; ${noDecider(off)}: split it into one Objective per repository, so its plan has no Needs-Repository line for another, and resume; or give Pendulum a decision model (the workflow's vercel_ai_gateway_key or openrouter_api_key input, or ~/.config/pendulum/vercel-ai-gateway-key or openrouter-api-key in local mode, with decision_route not off), then answer in a comment how to do the work in ${source.full} alone` };
  }
  return { repos: missing, reason: `${head}; split it into one Objective per repository and resume, or answer in a comment how to do the work in ${source.full} alone` };
}
