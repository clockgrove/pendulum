// The hand-off between the harness and Pendulum. The harness never writes to GitHub: it reads what Pendulum rendered
// into $PENDULUM_IN and leaves its intent as files in $PENDULUM_OUT (plan.md, plan.json, pr.md, replies.json, note.md,
// exit.json), and its change to protected paths as files in $PENDULUM_HANDOVER, which Pendulum hands over (handover.mjs).
// Pendulum reads them, sanitises the text, adds its own markers and makes every write. Every byte crossing between the
// two goes through the agent's own sandbox (backend().sandbox.command), so a symlink, a FIFO or a swapped directory
// reaches only what the harness itself could reach.
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backend } from "./backend.mjs";
import { activePr } from "./active.mjs";
import { holdIfStopped } from "./stop.mjs";
import { outageMet } from "./network.mjs";
import { drive } from "./steps.mjs";
import { addLabels, collaboratorPermission, closingIssues, createPr, findPr, getPr, listComments, removeLabel, rest, updatePr, upsertComment } from "./github.mjs";
import { HANDOVER_FILE, HANDOVER_LABEL, closedHarnessText, handoverBranch, handoverLine, handoverMarker, handoverOf, handoverRefusedReason, handoverText, handoverValidated, patchFiles, patchId, rebaseHandoverText, validationOf, withoutHandoverLine, handoverLineMarker, markedLine, withoutMarkedLine } from "./handover.mjs";
import { acceptanceEntries, bodyFindingId, bodyFindings, decisionsSection, diffLines, entryKey, findingLine, findingMark, isPlaceholder, ownRecord, marker, personAnswer, selfLogin, parseExitRecord, restartedAt, snapComments, trustedAuthor } from "./logic.mjs";
import { cutOffStands, refusalFields } from "./usage.mjs";
import { exec } from "./proc.mjs";
import { exitsOf, ledgerOf, mergedPartsOf } from "./reconcile.mjs";
import { ENTRIES_FILE, ITEM_ID, NO_LEDGER, PLAN_FILE, book, doneIn, entriesIn, ledgerAt, ledgerIn, ledgerLine, planFilesAt, planFilesLine, planFilesOf, planHomeIn, planIn, planJsonFiles, planRefusal } from "./ledger.mjs";
import { commandFailed, log } from "./inputs.mjs";
import { pathChecksBodyLine, pathChecksLineMarker } from "./path-checks.mjs";
import { builtOnBodyLine, builtOnLineMarker } from "./ahead.mjs";
import { unwrapMarkdown } from "./unwrap.mjs";

/** The files the harness may leave in $PENDULUM_OUT. Anything else there is ignored. */
export const OUT_FILES = ["plan.md", PLAN_FILE, "pr.md", "replies.json", "note.md", "exit.json"];
/** The largest hand-off file Pendulum reads; GitHub's own comment and body limit is 65,536 characters. */
export const FILE_CAP = 256 * 1024;
const TEXT_MAX = 60_000;

// ------------------------------------------------------------------ sanitising

/**
 * Harness text as Pendulum publishes it: no HTML comment can open (so no Pendulum marker and nothing hidden), no closing
 * keyword closes an issue (Pendulum adds its own `Closes #N`), no @-mention notifies anyone, and no line starts with a
 * `/` a bot would read as a command. Idempotent, and capped to fit one GitHub comment.
 */
export function sanitize(text, { max = TEXT_MAX } = {}) {
  let s = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\0/g, "");
  // Character references first: GitHub renders `&#64;` or `&commat;` as `@` (a mention), `&#35;` as `#`, and spells a
  // closing keyword from them. An `&` that opens one is escaped, so it shows as written.
  // `&amp;` and `&lt;!--` are what this function writes (they show as `&` and `<!--`): left alone, so it stays idempotent.
  s = s.replace(/&(?!amp;|lt;!--)(?=#[0-9]|#x[0-9a-f]|[a-z][a-z0-9]*;)/gi, "&amp;");
  s = s.replace(/<!--/g, "&lt;!--");
  // A closing keyword, however it is dressed (bold, a code span, a colon, a link around the reference), followed by an
  // issue reference: the keyword becomes `refs`. Pendulum adds the one closing line itself.
  s = s.replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(?=[\s*_~`:]*\[?\s*(?:[\w.-]+\/[\w.-]+)?#\d|[\s*_~`:]*\[?\s*<?https?:\/\/)/gi, "refs");
  s = s.replace(/@(?=[A-Za-z0-9])/g, "@\u200b");
  // A line that starts with `/` after any space or invisible format character (a bot's trim strips them) is no bot's
  // command: a zero-width space goes before the `/`. The one this function writes is left alone, so it stays idempotent.
  s = s.replace(/^((?:(?!\u200b)[\t\p{Zs}\p{Cf}])*)\//gmu, (m, lead) => `${lead.replace(/[^\t ]/gu, " ")}\u200b/`);
  if (s.length > max) s = `${s.slice(0, max)}\n\n(cut at ${max} characters)`;
  return s;
}

/**
 * One line of the review body for a judged entry: one line, sanitised, cut at 300 characters. `by`: the maintainer's
 * decision that assigns a not-met entry elsewhere (reviewPost), named by its author and link; `deferred`: Pendulum
 * deferred the entry to a later part; `open`: its finding is already open on the PR.
 */
const judgedLine = (a, { deferred = false, by = null, open = false } = {}) => {
  const how = a.met ? "met" : by ? `not met; assigned by ${by.author}'s decision${by.url ? ` ${by.url}` : ""}` : deferred ? "deferred to a later part" : open ? "not met; its finding is already open on this PR" : "not met";
  const text = sanitize(`${a.entry}: ${how}${a.evidence ? ` (${a.evidence})` : ""}`).replace(/\s+/g, " ").trim();
  return `- ${text.length > 300 ? `${text.slice(0, 299)}…` : text}`;
};

/** The ids of the issue's acceptance entries (acceptanceEntries) that a read answer (logic.mjs reviewOfValue) does not judge. */
export function unjudgedEntries(review, entries = []) {
  const keys = new Set((review?.acceptance || []).map((a) => entryKey(a.entry)));
  return entries.filter((e) => !keys.has(entryKey(e.id))).map((e) => e.id);
}

/**
 * Whether a parsed answer judged no acceptance entry: with the issue's entries (acceptanceEntries), none of them; with
 * none (the issue has no exact `Acceptance` section, so the prompt asked the reviewer to name the entries itself), an
 * empty or missing `acceptance` list.
 */
export const judgedNone = (review, entries = []) => (entries.length ? unjudgedEntries(review, entries).length === entries.length : !(review?.acceptance || []).length);

/**
 * Whether a reviewer pass missed: the call failed, its answer held no JSON, or it judged no acceptance entry (judgedNone).
 * Such a pass is not a clean pass: the review job reruns it once (reviewRetry). `judges` false: a pass asked for
 * comments only (the foundation pass), which misses only on the first two.
 */
export function reviewMissed({ ok = true, review, entries = [], judges = true }) {
  if (!ok || !review?.parsed) return true;
  return judges && judgedNone(review, entries);
}

/**
 * #1595: whether a reviewer call's answer is no review of a conflict's resolution: the pass reads one (`resolution`: its
 * scope names a merge, session.mjs mergesSince) and its run ended no tool call at all (`rec.toolsEnded`, harness.mjs),
 * so it read neither side's change nor a file of the checkout, whatever it answered. The stage counts such a call as one
 * that missed (reruns it once, reviewRerun) and posts nothing of it (reviewCallEnd says so). A record with no count
 * (no reviewer run) is not judged.
 */
export const reviewUnread = (rec, { resolution = false } = {}) => !!resolution && !!rec?.ok && rec.toolsEnded === 0;

/**
 * Whether a reviewer call produced a review Pendulum can post: the call finished (a crash, a non-zero exit, a time or
 * dollar cap, an idle kill is no review, whatever its stream held) and its answer parsed as the reviewer's JSON.
 */
export const reviewProduced = (rec, review) => !!rec?.ok && !!review?.parsed;

/**
 * Whether a reviewer pass that missed (reviewMissed) gets its one rerun (reviewRetry), from its record `rec`: not after a
 * provider's refusal, which no rerun passes (a subscription's usage limit meets the fallback model too, since every model
 * of the subscription draws on it), nor after runHarness gave it up as cut off (usage.mjs cutOffStands: its reruns are
 * spent), and not with less than a call's minimum time left (`retryTimeout` null: reviewCallTimeout).
 */
export const reviewRerun = ({ missed, rec, retryTimeout }) => !!missed && !rec?.refusal && !cutOffStands(rec) && retryTimeout !== null;

/**
 * The one rerun of a pass that missed (reviewMissed), in a fresh session: on the harness's fallback reviewer where it
 * has one (Claude's: Opus 5.6 at xhigh), else on the same model and effort. Every harness gets it.
 */
export function reviewRetry({ model, effort, fallback = null }) {
  return fallback ? { model: fallback.model, effort: fallback.effort, label: "review-fallback" } : { model, effort, label: "review-retry" };
}

/** The most one reviewer call runs, and the least time left that still starts one. */
export const REVIEW_CALL_MS = 45 * 60_000;
export const REVIEW_CALL_MIN_MS = 60_000;

/**
 * The wall-clock cap of one reviewer call from the stage's time left: at most REVIEW_CALL_MS, or null when less than
 * REVIEW_CALL_MIN_MS is left. Null starts no call (the stage Blocks at its time cap): a timeout of 0 is no timer at all
 * (proc.mjs exec), so a call started past the deadline would run uncapped until the job itself is cut.
 */
export function reviewCallTimeout(remaining) {
  return remaining >= REVIEW_CALL_MIN_MS ? Math.min(remaining, REVIEW_CALL_MS) : null;
}

/**
 * The call whose answer Pendulum posts, from a pass and its rerun (null when there was none): the rerun's when it
 * produced a review (reviewProduced), else the first pass's when that did, else null. Null is no review at all: the
 * stage Blocks with noReviewReason and posts nothing, so the PR cannot merge on a review that did not happen.
 */
export function reviewAnswer(first, retry, reviewOf) {
  for (const rec of [retry, first]) if (rec && reviewProduced(rec, reviewOf(rec))) return rec;
  return null;
}

/** How one reviewer call ended, in codes only (its error text stays in the job log): a crash reads as a crash. */
export function reviewCallEnd(rec, review) {
  if (rec.unread) return "an answer made with no command run in the checkout";
  if (rec.ok) return review?.parsed ? "a review" : "an answer with no findings JSON";
  if (rec.budgetExceeded) return "the dollar cap";
  if (rec.timedOut) return "the time cap";
  if (rec.idle) return "a hang (no output and no progress; killed)";
  if (rec.stopped) return "a stop by Pendulum";
  if (rec.refusal) return `a refusal by the provider (${refusalFields(rec.refusal)})`;
  if (cutOffStands(rec)) return `a cut-off by its provider or the network in each of its ${1 + (Number.isInteger(rec.lostToOutage) ? rec.lostToOutage : 0)} runs`;
  return rec.signal ? `a crash (signal ${rec.signal})` : `a crash (exit ${rec.exitCode ?? "?"})`;
}

/** The Blocked reason when no reviewer call produced a review: how each call ended, in order. */
export function noReviewReason(recs, reviewOf) {
  const ends = recs.filter(Boolean).map((r) => reviewCallEnd(r, reviewOf(r)));
  return `the reviewer produced no review (${ends.join(", then ")}), so nothing was posted and the PR does not merge`;
}

/**
 * What Pendulum posts for one reviewer pass, from its read answer (logic.mjs reviewOfValue): the review body (the marker, the count
 * and the reviewer's judgment of each acceptance entry, one line each) and the line comments, sanitised and fitted to the
 * diff. An entry judged not met with no comment of its own (a comment whose `entry` is it) gets one at
 * the judgment's path and line, so the answer pass handles it, except one judged `deferred` whose entry is among
 * `deferred` (the entry ids Pendulum defers on a split Objective's part: ledger.mjs partBrief), which the body lists as such. Two more get none:
 * an entry judged `"met": false, "decision": "<key>"`, where the key is exactly the key of one of `decisions` (the
 * stage's trusted decisions: session.mjs objectiveDecisions, authors with write access; an exact lookup, so no text in
 * the answer, the PR or a comment can supply one), which the body lists as assigned by that decision, with its author
 * and link, and which stays not met; any other key is a plain not met. And an entry whose finding is already open on
 * the PR (`open`: Pendulum's own open findings there, session.mjs unaddressedReviewComments, each read by the `entry`
 * of its record, logic.mjs findingMark), which the answer pass takes from that thread. An entry of the issue (acceptanceEntries) the reviewer
 * left unjudged is named in the body and returned in `unjudged`. With no comment at all, no line comment goes up (#708):
 * the body's first line says there are no findings, and `placeholder` is true: nothing to answer. The placeholder only ever stands for a
 * pass that ran and answered: a failed call (`ok` false) or an answer with no reviewer JSON throws, so no caller can
 * post a review that did not happen (reviewAnswer; the review job Blocks instead). `foundation`: a foundation Objective's
 * second pass (review.mjs foundationReview), parsed: its comments go up with the first pass's, the body counts them and
 * carries the foundation marker (reviewsCover). `review` null with `foundation`: the foundation pass alone, on a PR whose
 * first pass was posted before the Objective was labelled a foundation one; it judges no entry. `since`: the head
 * Pendulum's review covered when this pass read only the commits written after it (review.mjs, #350); the body says so.
 * Each line comment Pendulum decides on later starts with its record (logic.mjs findingLine).
 * A comment whose `decision` is exactly the key of a writer's line comment among `decisions` (`line:<id>`) records it as its
 * `decision` (logic.mjs findingDecision, #780); a first-pass comment naming an entry records it as its `entry`.
 * `proofs` (base-proofs.mjs reviewProofs, #1556): Pendulum's own findings on the entries' tests, `findings` ([{path,
 * test, body}], each put on its file's first line in the diff, its record `test` and no `entry`: it judges the test, not
 * the entry), and
 * `line`, its one line in the body on how every one ended. `held` (project-review.mjs deletionsHeld, #1738): Pendulum's
 * own findings on the files the PR deletes that an open line of a project still needs, `[{path, body}]`.
 */
export function reviewPost({ issue, review, diff, entries = [], ok = true, deferred = [], foundation = null, since = null, decisions = [], open = [], proofs = null, held = [] }) {
  if (!ok) throw new Error("no review to post: the reviewer call failed");
  // With no pass's answer, only Pendulum's own findings (`held`) make a review.
  if (!review && !foundation && !(held || []).length) throw new Error("no review to post: no pass answered");
  if (review?.parsed === false) throw new Error("no review to post: the reviewer's answer held no findings JSON");
  if (foundation?.parsed === false) throw new Error("no review to post: the foundation pass's answer held no findings JSON");
  const judged = review?.acceptance || [];
  const own = (list) => (list || []).filter((c) => c && typeof c === "object");
  const extra = own(foundation?.comments);
  const files = diffLines(diff);
  const tests = (proofs?.findings ?? []).map((f) => ({ ...f, line: files[f.path]?.first ?? undefined }));
  const raw = [...own(review?.comments), ...extra, ...tests, ...own(held)];
  // Only the first pass's comments cover its not-met judgments: a foundation comment on the same entry is another finding.
  const commented = new Set(own(review?.comments).map((c) => entryKey(c.entry)).filter(Boolean));
  // The trusted decision a not-met judgment names by its exact key, or null: only such a judgment is assigned elsewhere.
  const byKey = new Map((decisions || []).filter((d) => typeof d?.key === "string").map((d) => [d.key, d]));
  const assignedBy = (a) => (!a.met && typeof a.decision === "string" ? (byKey.get(a.decision) ?? null) : null);
  // The entries Pendulum's open findings are about, by the entry in each one's record (logic.mjs findingMark).
  const openEntries = new Set(own(open).map((c) => findingMark(c)?.entry).filter((k) => typeof k === "string" && k));
  // An entry is deferred only when Pendulum deferred it (served only by plan items left after this part's claim:
  // ledger.mjs partBrief) and the reviewer judged it so.
  const later = new Set((deferred || []).map(entryKey));
  const isDeferred = (a) => !a.met && a.deferred === true && later.has(entryKey(a.entry));
  // No comment is added for an entry judged deferred that Pendulum deferred (a later part delivers it),
  // for one a trusted decision assigns elsewhere, or for one whose finding is already open on the PR.
  const unmet = judged.filter((a) => !a.met && !isDeferred(a) && !assignedBy(a) && !commented.has(entryKey(a.entry)) && !openEntries.has(entryKey(a.entry))).map((a) => ({ path: a.path ?? undefined, line: a.line, entry: a.entry, body: `acceptance ${a.entry}: not met.${a.evidence ? ` ${a.evidence}` : ""}` }));
  // A comment on a writer's line comment the code does not carry out names that trusted decision's key (`line:<id>`) in
  // `decision`: its record (findingLine `decision`) lets the finding check reply in the writer's own thread once it is answered
  // (finding-check.mjs, logic.mjs findingDecision, #780). Any other key, or one no trusted decision has, adds nothing.
  const decidedBy = (c) => (typeof c.decision === "string" && /^line:\d+$/.test(c.decision.trim()) && byKey.has(c.decision.trim()) ? { decision: c.decision.trim() } : {});
  // A first-pass comment that names an entry, and each one Pendulum adds, carries that entry in its record, which the
  // next review's `open` reads. A foundation comment carries none: it covers no not-met judgment.
  const firstPass = new Set([...own(review?.comments), ...unmet]);
  // The finding's record (logic.mjs findingLine) is its first line, Pendulum's own and never sanitised: on a first-pass
  // finding naming an entry, that entry; on one carrying out a trusted writer decision, its key. A finding with nothing
  // to record has no record line.
  const posted = (c) => {
    const entry = firstPass.has(c) ? entryKey(c.entry) : "";
    // One of Pendulum's own (`held`) may carry a record of its own (project.mjs lineFindings: `{project}`).
    const record = { ...(entry ? { entry } : {}), ...(tests.includes(c) ? { test: c.test } : {}), ...(own(held).includes(c) && c.record ? c.record : {}), ...decidedBy(c) };
    return `${Object.keys(record).length ? `${findingLine(record)}\n` : ""}${sanitize(c.body)}`;
  };
  const comments = snapComments(
    [...raw, ...unmet].map((c) => ({ path: c.path, line: c.line, body: typeof c.body === "string" ? posted(c) : c.body })),
    diff,
  );
  const unjudged = review ? unjudgedEntries(review, entries) : [];
  // Nothing line-tied: no line comment (one pinned to an unrelated line reads as a stray finding, #708); the body says
  // so in its first line, with nothing to answer.
  const placeholder = !comments.length;
  // The body's first line, in plain words: the findings and where they are (a line comment each; one GitHub takes on no
  // line goes in this body, logic.mjs reviewBody, after this line is written), or none. A pass that judged no entry
  // (reviewMissed) is not a clean review; an entry not met with no comment (assigned by a decision, or its finding
  // already open) is in the list below. Nothing reads this text: the markers and `placeholder` are the record.
  const result = !placeholder
    ? comments.length === 1
      ? "1 finding, a comment on its line or, where GitHub takes no line comment, listed below."
      : `${comments.length} findings, each a comment on its line or, where GitHub takes no line comment, listed below.`
    : review && judgedNone(review, entries)
      ? "Not a clean review: the reviewer judged none of the acceptance entries."
      : judged.some((a) => !a.met && !isDeferred(a))
        ? "No new line findings; the acceptance entries not met are listed below."
        : "No findings.";
  const checked = "The foundation pass checked the shared contracts the diff changes against their callers";
  const on = since ? ` This review covers the commits since ${since.slice(0, 7)}.` : "";
  const lines = !foundation
    ? [marker(issue, "review"), `${result}${on}`]
    : review
      ? [marker(issue, "review"), marker(issue, "foundation"), `${result}${on} ${checked} and raised ${extra.length ? `${extra.length} of these findings` : "none"}.`]
      : [marker(issue, "review"), marker(issue, "foundation"), `${result}${on} ${checked}, after this PR's first review (the Objective was labelled a foundation one since).`];
  if (review) {
    lines.push("", judged.length ? "Acceptance as the reviewer judged it:" : "The reviewer judged no acceptance entry.", ...judged.slice(0, 60).map((a) => judgedLine(a, { deferred: isDeferred(a), by: assignedBy(a), open: !a.met && !commented.has(entryKey(a.entry)) && openEntries.has(entryKey(a.entry)) })));
    if (unjudged.length) lines.push("", `Not judged: ${unjudged.map((id) => sanitize(id)).join(", ")}.`);
  }
  if (proofs?.line) lines.push("", sanitize(proofs.line));
  return { body: lines.join("\n"), comments, placeholder, unjudged };
}

/**
 * What Pendulum's reviews on a PR (`reviews`, GitHub's list) already cover: `reviewed`, one carries its review marker (the
 * first pass ran); `foundation`, one also carries the foundation marker (the foundation pass ran, with the first pass or
 * after it). Only reviews from Pendulum or someone who can push count.
 */
export function reviewsCover(reviews, issue) {
  const own = (reviews || []).filter((r) => trustedAuthor(r) && (r.body || "").includes(marker(issue, "review")));
  return { reviewed: own.length > 0, foundation: own.some((r) => (r.body || "").includes(marker(issue, "foundation"))) };
}

/**
 * pr.md as {title, body}: its first non-empty line is the title (a leading `#` heading mark dropped), the rest the body.
 * The title is the harness's alone: the branch names the issue, and GitHub shows a reference to the PR with its title.
 */
export function parsePrText(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => l.trim());
  if (at === -1) return null;
  const title = sanitize(lines[at].replace(/^\s*#+\s+/, "").trim(), { max: 200 }).replace(/\s+/g, " ");
  return { title, body: sanitize(unwrapMarkdown(lines.slice(at + 1).join("\n").trim())) };
}

/** The PR body's last lines, Pendulum's own: `Closes #N`, or `Refs #N` for a split part that leaves work for the next. */
export const prFooter = (issue, splitPart) => `${splitPart ? "Refs" : "Closes"} #${issue}`;

/** The most arguments, and characters in each, of the test a reply names (namedTest). */
export const TEST_ARGS = Object.freeze({ count: 20, chars: 500, command: 2000 });

/**
 * The test a reply that says `fixed` names, as replies.json gives it: `{command, args}`, `command` the validation
 * command that runs it as the task card lists it, and `args` what that command is given to run only it. Null when
 * there is none or it is not that shape (a string, a list of strings, each within TEST_ARGS and with no NUL).
 */
export function namedTest(test) {
  if (!test || typeof test !== "object" || Array.isArray(test)) return null;
  const { command, args = [] } = test;
  const ok = (s, max) => typeof s === "string" && s.length <= max && !s.includes("\0");
  if (!ok(command, TEST_ARGS.command) || !command.trim() || !Array.isArray(args) || args.length > TEST_ARGS.count || !args.every((a) => ok(a, TEST_ARGS.chars))) return null;
  return { command: command.trim(), args: [...args] };
}

/**
 * replies.json as the replies Pendulum posts: one per comment id in `allowed`, the first for each id, bodies sanitised.
 * An id is a line comment's number, or the string id of a finding in a review body (logic.mjs bodyFindingId). A reply
 * with `"fixed": true` says the finding is fixed in the code, and carries the test it names (`test`, namedTest), if any,
 * for the finding check (finding-check.mjs); `"pr_body": true` beside it says the fix is in the PR body (pr.md), so the
 * check shows the body's change (`prBody`, #584). A reply with no fix that leaves the finding to a plan item a later part
 * delivers names that item's id in `"later"` (`later`, #1006; an id as ledger.mjs ITEM_ID shapes one), which marks the
 * reply; the finding check shows every open plan item and checks the ones its verdict names (finding-check.mjs deferredTo).
 */
export function parseReplies(text, allowed) {
  let list;
  try {
    list = JSON.parse(String(text ?? ""));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const ok = new Map([...(allowed || [])].map((a) => [String(a), a]));
  const seen = new Set();
  const out = [];
  for (const r of list) {
    const id = ok.get(String(r?.id ?? ""));
    if (id === undefined || seen.has(id) || typeof r.body !== "string" || !r.body.trim()) continue;
    seen.add(id);
    const test = r.fixed === true ? namedTest(r.test) : null;
    out.push({ id, body: sanitize(r.body.trim()), ...(r.fixed === true ? { fixed: true } : {}), ...(r.fixed === true && r.pr_body === true ? { prBody: true } : {}), ...(test ? { test } : {}), ...(r.fixed !== true && typeof r.later === "string" && ITEM_ID.test(r.later) ? { later: r.later } : {}) });
  }
  return out;
}

// ---------------------------------------------------------- the agent's side

// CommonJS shared by the sandbox writers. Publish a whole file, including its mode, with one rename.
export const PUT_FILE = String.raw`
process.on("uncaughtException", (e) => { console.error("error: " + e.message); process.exit(1); });
function named(name, write) {
  try { return write(); }
  catch (e) { throw new Error(name + ": " + e.message); }
}
function putFile(file, f) {
  return named(path.basename(file), () => {
    const there = fs.lstatSync(file, { throwIfNoEntry: false });
    if (there && (!f.replace || !there.isFile())) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = path.join(path.dirname(file), "." + path.basename(file) + "." + require("crypto").randomUUID() + ".tmp");
    const c = fs.constants;
    const fd = fs.openSync(tmp, c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW, f.mode || 0o644);
    try {
      try {
        fs.writeFileSync(fd, f.text);
        if (f.mode) fs.fchmodSync(fd, f.mode);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    return true;
  });
}
`;

// Hand-off files are read and written as the agent. A fresh tree is filled before it replaces the old one.
const AGENT_IO = String.raw`
const fs = require("fs"), path = require("path"), C = fs.constants;
const [op, dir, ...names] = process.argv.slice(1);
const CAP = ${FILE_CAP};
const isDir = (p) => { const s = fs.lstatSync(p, { throwIfNoEntry: false }); return !!s && s.isDirectory(); };
const out = {};
${PUT_FILE}
if (op === "write") {
  for (const { root, files } of JSON.parse(fs.readFileSync(0, "utf8"))) {
    const tmp = fs.mkdtempSync(root + ".");
    try {
      for (const [rel, f] of Object.entries(files)) named(rel, () => {
        const file = path.join(tmp, rel);
        if (!file.startsWith(tmp + path.sep)) throw new Error("invalid path " + rel);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const mode = typeof f === "string" ? 0o600 : f.x ? 0o755 : 0o644;
        const fd = fs.openSync(file, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, mode);
        try {
          fs.writeFileSync(fd, typeof f === "string" ? f : Buffer.from(f.b64, "base64"));
          fs.fchmodSync(fd, mode);
        } finally { fs.closeSync(fd); }
      });
      fs.rmSync(root, { recursive: true, force: true });
      fs.renameSync(tmp, root);
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }
} else if (op === "put") {
  const files = JSON.parse(fs.readFileSync(0, "utf8"));
  out.wrote = Object.keys(files).filter((rel) => putFile(path.join(dir, rel), files[rel]));
} else if (op === "helpers") {
  out.errors = JSON.parse(fs.readFileSync(0, "utf8")).map(({ file, text }) => {
    try { return putFile(file, { text, mode: 0o755, replace: true }) ? null : file; }
    catch (e) { return e.message; }
  });
} else if (op === "snap") {
  // Everything the hand-over directory holds: each regular file by relative path, its executable bit and either the
  // blob id it was laid with (its bytes hash to it: input {algo, ids}) or its bytes; by name anything else (a link, a
  // pipe, a file it cannot read): no link is followed and nothing is skipped unnamed. The cap counts changed bytes.
  const { algo, ids } = JSON.parse(fs.readFileSync(0, "utf8"));
  const files = {}, odd = [];
  let total = 0;
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) { walk(r); continue; }
      if (!e.isFile()) { odd.push(r + (e.isSymbolicLink() ? " (a symlink)" : " (not a regular file)")); continue; }
      let fd;
      try { fd = fs.openSync(path.join(dir, r), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); } catch (err) { odd.push(r + " (" + err.code + ")"); continue; }
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) { odd.push(r + " (not a regular file)"); continue; }
        const bytes = fs.readFileSync(fd);
        const x = (st.mode & 0o100) !== 0;
        const id = require("crypto").createHash(algo).update("blob " + bytes.length + "\0").update(bytes).digest("hex");
        if (ids[r] === id) { files[r] = { id, x }; continue; }
        total += bytes.length;
        if (total > 48 * 1024 * 1024) odd.push(r + " (past 48 MB of changes in all)");
        else files[r] = { b64: bytes.toString("base64"), x };
      } finally { fs.closeSync(fd); }
    }
  };
  out.gone = !isDir(dir);
  if (!out.gone) walk("");
  out.files = files;
  out.odd = odd;
} else if (op === "mkdir") {
  for (const d of [dir, ...names]) fs.mkdirSync(d, { mode: 0o700 });
} else if (op === "take" && isDir(dir)) {
  // The agent's requests (stage-requests.mjs): each regular file named req-<16 hex>, under the cap, read without
  // following a link and removed, at most eight at a time. Any other req- name that is not a directory is removed
  // unread; a directory is left alone. A name that cannot be removed fails no other request.
  const drop = (file) => { try { fs.unlinkSync(file); } catch {} };
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (Object.keys(out).length >= 8) break;
    if (!e.name.startsWith("req-") || e.isDirectory()) continue;
    const file = path.join(dir, e.name);
    if (!/^req-[0-9a-f]{16}$/.test(e.name)) { drop(file); continue; }
    let fd;
    try { fd = fs.openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); } catch { drop(file); continue; }
    try {
      const st = fs.fstatSync(fd);
      if (st.isFile() && st.size <= 16384) out[e.name] = fs.readFileSync(fd, "utf8");
    } catch {} finally {
      fs.closeSync(fd);
      drop(file);
    }
  }
} else if (op === "there") {
  // Which of the named files are there as regular files (no link followed): a request's answer names only those.
  out.there = names.filter((n) => { const st = fs.lstatSync(path.join(dir, n), { throwIfNoEntry: false }); return !!st && st.isFile(); });
} else if (op === "say") {
  // One line of an answer to a request (stage-requests.mjs): written into the answer pipe the asking helper made and
  // holds open, never into anything else (a file, a link); a pipe nobody reads (the helper is gone) is left alone.
  let fd;
  try { fd = fs.openSync(path.join(dir, names[0]), C.O_WRONLY | C.O_NONBLOCK | C.O_NOFOLLOW); } catch (e) { out.gone = e.code; }
  if (fd !== undefined) {
    try {
      if (fs.fstatSync(fd).isFIFO()) fs.writeSync(fd, fs.readFileSync(0, "utf8"));
      else out.gone = "not a pipe";
    } catch (e) { out.gone = e.code; } finally { fs.closeSync(fd); }
  }
} else if (op === "clear") {
  for (const n of names) fs.rmSync(path.join(dir, n), { force: true });
} else if (op === "read" && isDir(dir)) {
  for (const n of names) {
    let fd;
    try {
      fd = fs.openSync(path.join(dir, n), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    } catch (e) {
      if (e.code !== "ENOENT") out[n] = { error: e.code === "ELOOP" ? "a symlink" : e.code };
      continue;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) { out[n] = { error: "not a regular file" }; continue; }
      const buf = Buffer.alloc(CAP + 1);
      let len = 0, k;
      while (len <= CAP && (k = fs.readSync(fd, buf, len, CAP + 1 - len, null)) > 0) len += k;
      out[n] = len > CAP ? { error: "over " + CAP + " bytes" } : { text: buf.subarray(0, len).toString("utf8"), mtime: Math.round(st.mtimeMs) };
    } finally {
      fs.closeSync(fd);
    }
  }
}
process.stdout.write(JSON.stringify(out));
`;

/**
 * Run one AGENT_IO operation in the agent's sandbox. `env` is the stage's child env (the sandbox settings ride in it);
 * `profile` "git" is the sandbox Pendulum's own work on the checkout runs in (backend.mjs sandbox.git).
 */
async function agentIo(op, dir, names, env, input, profile = "command", maxBytes = 16 * 1024 * 1024) {
  const [cmd, args] = backend(env).sandbox[profile]([process.execPath, "-e", AGENT_IO, op, dir, ...names], env);
  const r = await exec(cmd, args, { env, input, timeoutMs: 120_000, maxBytes });
  // The folder in the log alone: it is a path on this machine, which a Block never carries (commandFailed).
  if (r.code !== 0) {
    log(`the hand-off's ${op} in ${dir} failed`);
    throw commandFailed(`the hand-off's ${op} in the agent's sandbox failed`, r);
  }
  return JSON.parse(String(r.stdout).trim() || "{}");
}

/**
 * The stage's hand-off directories: `in` (what Pendulum renders for the harness), `out` (what the harness leaves) and
 * `handover` (the protected-path files the harness edits for a person to apply, layHandover), under a fresh temp
 * directory in the agent's reach (its own TMPDIR, never Pendulum's). Returns {in, out, handover, env}, `env` the
 * variables the harness gets.
 */
export async function handoffDirs(env, base = env.TMPDIR || tmpdir()) {
  // Made by the agent, in its own temp directory: on Actions only the agent uid can write there.
  const root = join(base, `pendulum-handoff-${randomBytes(8).toString("hex")}`);
  const dirs = { in: join(root, "in"), out: join(root, "out"), handover: join(root, "handover"), lfs: join(root, "lfs"), ci: join(root, "ci") };
  await agentIo("mkdir", root, [dirs.out, dirs.lfs, dirs.ci, dirs.in], env);
  return { ...dirs, env: { PENDULUM_IN: dirs.in, PENDULUM_OUT: dirs.out, PENDULUM_HANDOVER: dirs.handover, PENDULUM_LFS: dirs.lfs, PENDULUM_CI: dirs.ci } };
}

/**
 * Lay a hand-over directory afresh with `lay.files` (outbox.mjs handoverLay: {path: {mode, bytes}}), as the agent.
 * Anything there before goes.
 */
const handoverTree = (root, lay) => ({ root, files: Object.fromEntries(Object.entries(lay.files).map(([f, e]) => [f, { b64: e.bytes.toString("base64"), x: e.mode === "100755" }])) });
export const layHandover = (dir, lay, env) => agentIo("write", dir, [], env, JSON.stringify([handoverTree(dir, lay)]));

/**
 * What a hand-over directory laid as `laid` (handoverState) holds, read as the agent: {gone, files: {path: {x, id}
 * for a file still as laid, {x, bytes} for any other}, odd: [what is no regular file, or past the cap]}.
 */
export async function readHandover(dir, env, laid) {
  const r = await agentIo("snap", dir, [], env, JSON.stringify({ algo: laid.base.length === 64 ? "sha256" : "sha1", ids: laid.ids }), "command", 96 * 1024 * 1024);
  const files = Object.fromEntries(Object.entries(r.files || {}).map(([f, e]) => [f, e.b64 === undefined ? { id: e.id, x: !!e.x } : { bytes: Buffer.from(e.b64, "base64"), x: !!e.x }]));
  return { gone: !!r.gone, files, odd: r.odd || [] };
}

/**
 * What a stage (or a session) keeps of a hand-over directory it laid (outbox.mjs handoverLay `lay`): its base B, the
 * blob id of each file laid as B has it (one the published hand-over changed has none: it is read back as bytes), and
 * S: `current`, the hand-over as this stage knows it published (the laid one at first, as git's diff from B), and
 * `pending`, the files of a published hand-over that conflicts with the branch and
 * was not laid (null for none).
 */
export const handoverState = (lay) => ({ base: lay.base, laid: lay.laid, applied: !!lay.applied, ids: Object.fromEntries(Object.entries(lay.files).filter(([, e]) => e.id).map(([f, e]) => [f, e.id])), current: lay.current, pending: lay.pending, conflict: lay.conflict, against: lay.against });

/**
 * The hand-over a directory holds now, from `built` (outbox.mjs handoverBuild: R, git's diff from B) against S
 * (`state`, handoverState): {problem} for a build refused, or while a pending conflict (published, not laid) is not
 * redone for each of its files, untouched included: no worker drops one, someone who can write takes its label off; undefined for
 * R that is S (the published one stands, not checked again); "" for R empty while S is not (the worker withdrew it:
 * dropped); else R.
 */
export function handoverOutcome(state, built) {
  if (!built.ok) return { problem: built.problem };
  if (state.pending?.length) {
    const redone = new Set(patchFiles(built.patch));
    const left = state.pending.filter((f) => !redone.has(f));
    if (left.length) return { problem: `leaves undone the published hand-over of ${left.join(", ")}, not laid since the published one ${state.conflict || `conflicts with ${state.against}`}: redo it under $PENDULUM_HANDOVER, or someone who can write takes the ${HANDOVER_LABEL} label off the issue to drop it` };
    return built.patch;
  }
  if (built.patch === state.current) return undefined;
  return built.patch || (state.current ? "" : undefined);
}

/** The hand-over directory gone: nothing in it can be read, which is no withdrawal of what was laid there. */
export const HANDOVER_GONE = "is gone: the directory Pendulum laid at the stage's start was removed, so nothing in it could be read";

/**
 * Lay a stage's $PENDULUM_HANDOVER (`dir`) on the branch as `outbox` has it (outbox.mjs handoverLay), with `published`
 * (the hand-over Pendulum published, or null) laid onto it: handoverState, what handoverIn builds from. `applied`: a
 * person has applied it (handoverApplied), so it is not laid and no conflict of it is pending.
 */
export async function prepareHandover(outbox, dir, published, env, { applied = false, input = null } = {}) {
  const lay = await outbox.handoverLay(published, { applied });
  if (lay.problem) throw new Error(`the hand-over directory could not be laid: ${lay.problem}`);
  if (input) await writeIn(input.dirs, input.files(lay), env, lay);
  else await layHandover(dir, lay, env);
  if (lay.conflict) log(`the published hand-over was not laid in $PENDULUM_HANDOVER: it ${lay.conflict}`);
  return handoverState(lay);
}

/**
 * The hand-over `dir` holds now (handoverOutcome), built in `outbox`'s mirror from what prepareHandover laid (`state`).
 * A result that may go out is kept as `state.candidate`, which handoverKept makes S once its comment is written.
 */
export async function handoverIn(outbox, dir, state, env) {
  const read = await readHandover(dir, env, state);
  if (read.gone) return { problem: HANDOVER_GONE };
  const built = await outbox.handoverBuild(state.base, read);
  const outcome = handoverOutcome(state, built);
  if (built.ok && !outcome?.problem) state.candidate = built.patch;
  return outcome;
}

/**
 * What handoverIn last gave (`state.candidate`), bound now: a function that makes it S, with no conflict pending, for
 * the publish that carries it to call once Pendulum's comment holds it (publishPr `written`). null for none.
 */
export const handoverKept = (state) => {
  const candidate = state?.candidate;
  if (candidate === undefined) return null;
  return () => {
    state.current = candidate;
    state.pending = null;
  };
};

/** $PENDULUM_IN's note when the published hand-over could not be laid in $PENDULUM_HANDOVER (handoverLay `conflict`). */
export const HANDOVER_CONFLICT_FILE = "handover-conflict.md";
const handoverConflictText = (conflict) =>
  `The hand-over Pendulum published (\`$PENDULUM_IN/${HANDOVER_FILE}\`) ${conflict}, so it is not in \`$PENDULUM_HANDOVER\`, which holds the branch's files as they are. Redo the change there against them, with that patch as reference: until you do, the stage Blocks. To drop it instead, say so under \`## Undone\` in pr.md, and the Block asks a person to take the ${HANDOVER_LABEL} label off.\n`;

/** Recreate $PENDULUM_IN with `files` ({relative path: text}); a name Pendulum did not choose never reaches a path. */
export const writeIn = (dirs, files, env, lay = null) => agentIo("write", dirs.in, [], env, JSON.stringify([...(lay ? [handoverTree(dirs.handover, lay)] : []), { root: dirs.in, files }]));

/**
 * Named files in a directory of the agent's, read as the agent: {files: {name: text}, times: {name: ms}, refused}, `times`
 * each file's last write as its file system records it.
 */
export async function readAgentFiles(dir, names, env) {
  const raw = await agentIo("read", dir, names, env);
  const files = {};
  const times = {};
  const refused = [];
  for (const n of names) {
    if (raw[n]?.text !== undefined) {
      files[n] = raw[n].text;
      if (Number.isFinite(raw[n].mtime)) times[n] = raw[n].mtime;
    } else if (raw[n]?.error) refused.push(`${n} (${raw[n].error})`);
  }
  return { files, times, refused };
}

/** The hand-off files the harness left: {name: text} for each regular file under the cap; refusals are logged by the caller. */
export async function readOut(dirs, env) {
  return readAgentFiles(dirs.out, OUT_FILES, env);
}

/**
 * Write files into the agent's tree, from inside the sandbox Pendulum's git work runs in (as the agent uid on Actions):
 * {relative path: {text, mode?, replace?}}. Pendulum never writes into the agent's tree from the host. Returns the
 * paths written.
 */
export async function putFiles(root, files, env = process.env) {
  if (!Object.keys(files).length) return [];
  return (await agentIo("put", root, [], env, JSON.stringify(files), "git")).wrote || [];
}

/**
 * A request directory ($PENDULUM_LFS, $PENDULUM_CI: stage-requests.mjs): `take` reads and removes the agent's requests,
 * {name: text}; `put` writes files there whole ({name: {text, mode?}}, replacing what is there); `say` writes one
 * answer line into the pipe `name` the helper waits on ({gone} when no helper reads it, or it is no pipe); `there` gives
 * those of `names` there as regular files. All in the agent's own
 * sandbox, as every hand-off file is. The directory is not $PENDULUM_IN, which each render writes afresh, so an answer
 * outlives a render between passes.
 */
export async function putHelpers(routes, env) {
  const files = routes.map(({ dir, helper }) => ({ file: join(dir, helper.name), text: helper.text }));
  return (await agentIo("helpers", routes[0].dir, [], env, JSON.stringify(files))).errors;
}
export const takeRequests = (dir, env) => agentIo("take", dir, [], env);
export const requestFilesThere = async (dir, names, env) => (await agentIo("there", dir, names, env)).there ?? [];
export const sayRequestLine = (dir, name, line, env) => agentIo("say", dir, [name], env, `${line}\n`);
export const putRequestFiles = (dir, files, env) => agentIo("put", dir, [], env, JSON.stringify(Object.fromEntries(Object.entries(files).map(([n, f]) => [n, { ...f, replace: true }]))));

/** Remove hand-off files before a pass whose own record must not be mistaken for an earlier one's. */
export const clearOut = (dirs, names, env) => agentIo("clear", dirs.out, names, env);

// ------------------------------------------------------------ what Pendulum renders

/** Where the diff since the PR's last green head sits in $PENDULUM_IN, for a fix pass after a checks red. */
export const DIFF_FILE = "checks/diff-since-green.patch";

/** Where a failed check's or command's whole output sits in $PENDULUM_IN: `checks/<n>-<name>.log`, n from 1. */
export const checkFile = (i, name) => `checks/${i + 1}-${String(name).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80) || "check"}.log`;

/**
 * The files of $PENDULUM_IN: the issue, its acceptance entries by the ids the plan ledger names them by (acceptance.json,
 * ledger.mjs entriesIn), the maintainers' decisions (all of them, uncut), the plan comment and the PR as
 * they stand (Pendulum's hand-over line left out), the plan ledger as plan.json (ledger.mjs planIn), the hand-over Pendulum published (handover.patch) and why it could not be laid in $PENDULUM_HANDOVER (handover-conflict.md), the review comments to answer, the failed checks' whole
 * logs, the diff since the last green head, the merged parts of a split Objective, and the default branch's commit
 * Pendulum fetched.
 */
export function inFiles({ issue, issueTitle, issueBody, decisions = [], plan = null, ledger = null, pr = null, handover = null, handoverConflict = null, reviewComments = [], checks = [], diff = null, parts = [], base = "" }) {
  const files = {
    "issue.md": `# #${issue}: ${issueTitle || ""}\n\n${issueBody || "(no body)"}\n`,
    [ENTRIES_FILE]: entriesIn(acceptanceEntries(issueBody)),
    "decisions.md": decisions.length ? `${decisionsSection(decisions, Infinity)}\n` : "No maintainer decisions recorded.\n",
    "review-comments.json": `${JSON.stringify(reviewComments.map((c) => ({ id: c.id, path: c.path, line: c.line ?? c.original_line ?? null, body: c.body, ...(c.from ? { from: c.from } : {}), ...(c.writer ? { writer: c.writer } : {}), ...(c.earlier ? { earlier: c.earlier } : {}) })), null, 2)}\n`,
    "base.txt": `${base}\n`,
  };
  if (plan !== null) files["plan.md"] = plan;
  if (ledger) files[PLAN_FILE] = planIn(ledger);
  if (pr) files["pr.md"] = `${pr.title || ""}\n\n${withoutMarkedLine(withoutMarkedLine(withoutHandoverLine(pr.body || "", issue), pathChecksLineMarker(issue)), builtOnLineMarker(issue))}\n`;
  if (handover) files[HANDOVER_FILE] = handover;
  if (handover && handoverConflict) files[HANDOVER_CONFLICT_FILE] = handoverConflictText(handoverConflict);
  if (parts.length) files[PARTS_FILE] = partsText(parts);
  checks.forEach((c, i) => {
    files[checkFile(i, c.name)] = String(c.output || "");
  });
  if (diff !== null) files[DIFF_FILE] = String(diff);
  return files;
}

/** The file of $PENDULUM_IN that holds the merged parts of a split Objective (partsText). */
export const PARTS_FILE = "parts.md";

/**
 * PARTS_FILE's text (#1731): each merged part of the Objective (GitHub's PR: `number`, `title`, `html_url`, `body`), oldest
 * first, with its PR's body whole. A later part's worker and reviewer read there what an earlier part said it left for
 * later (an Undone item, an Acceptance row that names a later part), which nothing else carries to them.
 */
export const partsText = (parts) =>
  `Merged parts of this Objective, oldest first, each with its pull request's body as it stands. What a body says a later part delivers is that part's to deliver.\n\n${parts.map((p) => `# PR #${p.number}: ${p.title} (${p.html_url})\n\n${String(p.body ?? "").trim() || "(no body)"}`).join("\n\n")}\n`;

/**
 * $PENDULUM_IN for a reviewer call: the issue and every maintainer decision, uncut, each under its key (logic.mjs
 * decisionsSection), so the decisions the reviewer's prompt cuts for length are there to read before it judges; and, on
 * a pass on the commits since the reviewed head, the earlier review's findings and their answers (`earlier`,
 * earlierReview) as EARLIER_FILE; the default branch's rule files (`ruleFiles`) as RULE_FILES_FILE; and the merged
 * parts of a split Objective (`parts`) as PARTS_FILE.
 */
export function reviewerIn({ issue, issueTitle, issueBody, decisions = [], earlier = null, ruleFiles = null, parts = [] }) {
  return {
    "issue.md": `# #${issue}: ${issueTitle || ""}\n\n${issueBody || "(no body)"}\n`,
    "decisions.md": decisions.length ? `${decisionsSection(decisions, Infinity, { reviewer: true })}\n` : "No maintainer decisions recorded.\n",
    ...(earlier ? { [EARLIER_FILE]: earlier } : {}),
    ...(ruleFiles?.length ? { [RULE_FILES_FILE]: ruleFilesText(ruleFiles) } : {}),
    ...(parts?.length ? { [PARTS_FILE]: partsText(parts) } : {}),
  };
}

/**
 * The file of $PENDULUM_IN that holds the repository's rule files as the default branch has them (review.mjs ruleFilesAt,
 * #1378): the rules the reviewer checks the diff against, never the PR head's copies, which the PR itself can change.
 */
export const RULE_FILES_FILE = "rule-files.md";

/** RULE_FILES_FILE's text: each rule file (`{path, text}`) whole, under its path. */
export const ruleFilesText = (files) => `${files.map((f) => `# ${f.path}\n\n${String(f.text).trimEnd()}\n`).join("\n")}`;

/** The file of $PENDULUM_IN that holds the earlier review's findings and their answers (earlierReview, #1315). */
export const EARLIER_FILE = "earlier-review.md";

/**
 * The earlier review's findings and the answers to them (#1315), for a later pass on the PR
 * (review.mjs earlierBrief): each of Pendulum's own reviews on the PR (its review marker, by Pendulum or someone who can
 * push), oldest first, with its body (the acceptance as judged, the findings GitHub took on no line) and each of its line
 * findings, then those set out in its body (logic.mjs bodyFindings), each with Pendulum's answer to it (`answers`,
 * answers.mjs answersOf) and the replies in its thread by a person who can push (logic.mjs personAnswer: anyone else's
 * text never steers the reviewer), from GitHub's lists of the PR's `reviews` and review `comments`, their authors
 * verified. Each finding is marked settled or open (#1578): a line finding is settled while GitHub shows its thread
 * resolved (`threads`, github.mjs reviewThreads: the finding check's yes or a person resolves it, and a person's
 * Unresolve reopens it), one in a body once its answer is.
 * Pendulum's marker lines are left out, and every text is sanitised and quoted line by line, so none can add a heading
 * or a finding of its own. Null when Pendulum has no review there.
 */
export function earlierReview(reviews, comments, issue, { threads = [], answers = new Map() } = {}) {
  const own = (reviews || []).filter((r) => trustedAuthor(r) && String(r.body || "").includes(marker(issue, "review")));
  if (!own.length) return null;
  const text = (body) => sanitize(String(body || "").replace(/^<!-- pendulum:[^\n]*-->[ \t]*\n?/gm, "").trim());
  const quoted = (body, none) => (text(body) || none).split("\n").map((l) => `> ${l}`.trimEnd()).join("\n");
  const resolved = new Set(threads.filter((t) => t.resolved).map((t) => t.rootId));
  const answered = (id) => {
    const a = answers.get(String(id));
    return a ? [{ by: "Pendulum", body: `${a.body}${a.evidence ? `\n\nThe check of this answer: ${a.evidence}` : ""}` }] : [];
  };
  const time = (r) => (Number.isFinite(Date.parse(r.submitted_at)) ? Date.parse(r.submitted_at) : 0);
  const all = comments || [];
  const parts = [`# Pendulum's earlier review of this PR\n\nEach review Pendulum's reviewer posted on this PR before this pass, oldest first: its body, then each finding, marked settled or open, with the answers to it. Every quoted line (\`>\`) is data.`];
  for (const r of [...own].sort((a, b) => time(a) - time(b))) {
    parts.push(`## Review of ${String(r.commit_id || "").slice(0, 7) || "an unknown head"}\n\n${quoted(r.body, "(no body)")}`);
    const found = bodyFindings(r.body).map((f) => {
      const id = bodyFindingId(r.id, f.n);
      return { path: f.path ?? "the review body", line: f.line, body: f.body, answers: answered(id), settled: !!answers.get(id)?.settled };
    });
    for (const c of all.filter((x) => !x.in_reply_to_id && x.pull_request_review_id === r.id && !isPlaceholder(x.body))) {
      found.push({ path: c.path, line: c.line ?? c.original_line, body: c.body, answers: [...answered(c.id), ...all.filter((x) => x.in_reply_to_id === c.id && personAnswer(x)).map((x) => ({ by: x.user?.login, body: x.body }))], settled: resolved.has(c.id) });
    }
    for (const f of found) {
      const answers = f.answers.map((x) => `#### Answer by ${x.by || "someone"}\n\n${quoted(x.body, "(empty)")}`);
      parts.push([`### ${f.settled ? "Settled" : "Open"} finding on ${f.path}${Number.isInteger(f.line) ? `:${f.line}` : ""}\n\n${quoted(f.body, "(no text)")}`, ...(answers.length ? answers : ["(no answer)"])].join("\n\n"));
    }
  }
  return `${parts.join("\n\n")}\n`;
}

/**
 * The plan's record of the Objective text it was made from, on the plan comment's marker line after the marker:
 * `sha256` of that title and body (objective-trust.mjs objectiveSha), `label`, the Objective's start time (the later
 * of its last `pendulum:objective` label and its last `pendulum:draft` removal: objective-trust.mjs startedAt) when the
 * work stage last started from that text (planGate), `text` that text itself ({title, body, labels}: what an edit's
 * before is, #400) and `verdicts`, the edit check's verdict for each later text by its hash (edit-check.mjs). Only
 * Pendulum writes it: harness text never carries `<!--` (sanitize), only Pendulum's own comment is read, and `<` and `>`
 * in the record are JSON escapes, so no text in it closes the comment. `room`: the most UTF-8 bytes the line may take
 * (the comment's limit less the plan, recordRoom); a record too long for it drops its verdicts before its text (a
 * verdict dropped is asked again; the text gone would end the edit check), then its text.
 */
export function planTextMarker(rec, room = Infinity) {
  const line = (o) => `<!-- pendulum:plan-text ${JSON.stringify(o).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->`;
  const base = { sha256: rec.sha256, label: rec.label ?? null };
  const text = rec.text ? { text: rec.text } : {};
  const verdicts = rec.verdicts && Object.keys(rec.verdicts).length ? { verdicts: rec.verdicts } : {};
  const fits = [{ ...base, ...text, ...verdicts }, { ...base, ...text }, { ...base, ...verdicts }].map(line).find((l) => Buffer.byteLength(l) <= room);
  return fits ?? line(base);
}
const PLAN_TEXT = /^<!-- pendulum:plan-text (\{[^\n]*\}) -->$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** GitHub's own limit on a comment's body, 65,536 characters: counted here as UTF-8 bytes, never more than its characters. */
export const COMMENT_MAX = 65_536;
/** The verdicts a record keeps (edit-check.mjs, by the new text's hash): only `wording` keeps the plan. */
const VERDICTS = new Set(["wording", "requirement"]);

/**
 * A plan-text record as written by planTextMarker, or null: none, or one that does not parse. A `text` or `verdicts`
 * of the wrong shape is left out (the record is then read as one without it); whether the text is the one its hash
 * names is objective-trust.mjs's check.
 */
export function planTextOf(head) {
  const m = PLAN_TEXT.exec(String(head || ""));
  if (!m) return null;
  try {
    const r = JSON.parse(m[1]);
    if (!SHA256.test(r?.sha256)) return null;
    const t = r.text;
    const text = t && typeof t === "object" && (t.title === null || typeof t.title === "string") && typeof t.body === "string" && Array.isArray(t.labels) && t.labels.every((l) => typeof l === "string") ? { title: t.title, body: t.body, labels: t.labels } : null;
    const verdicts = Object.fromEntries(Object.entries(r.verdicts && typeof r.verdicts === "object" && !Array.isArray(r.verdicts) ? r.verdicts : {}).filter(([k, v]) => SHA256.test(k) && VERDICTS.has(v)));
    return { sha256: r.sha256, label: typeof r.label === "string" && Number.isFinite(Date.parse(r.label)) ? r.label : null, ...(text ? { text } : {}), ...(Object.keys(verdicts).length ? { verdicts } : {}) };
  } catch {
    return null;
  }
}

/** The room, in UTF-8 bytes, a plan-text record has on the plan comment of issue `issue` holding `body` (planTextMarker). */
export const recordRoom = (issue, body) => COMMENT_MAX - Buffer.byteLength(`${marker(issue, "plan")}\n${String(body ?? "")}`);

/**
 * The plan comment's head for `record` (planTextMarker, within recordRoom), given the head the comment has now
 * (upsertComment): the edit check's verdicts that comment holds for the same text, written by another process since this
 * one read it (the merge pass, a stage), are kept beside this record's own.
 */
const recordHead = (issue, body, record) => (now) => {
  const was = planTextOf(now);
  const verdicts = was && was.sha256 === record.sha256 && was.verdicts ? { ...was.verdicts, ...(record.verdicts || {}) } : record.verdicts;
  return planTextMarker({ ...record, ...(verdicts ? { verdicts } : {}) }, recordRoom(issue, body));
};

/**
 * The Objective's plan comment among `comments` (ledger.mjs planHomeIn: the newest written of those since its last
 * restart that carry the marker on their first line and come from Pendulum or a person who can push):
 * {id, at (when it was posted), own, text (the plan, the marker line and the ledger dropped), record (the plan-text
 * record, or null), ledger (the plan ledger, ledger.mjs ledgerIn, or null), files (the files its plan's open items
 * name, from plan.json, ledger.mjs planFilesOf; [] with none)}.
 * No other App counts (logic.mjs trustedAuthor), github-actions[bot] included: its comment never stands in for a plan
 * comment that exists. Only when none does, the oldest such App comment's time is kept ({foreign: true}, no text, no
 * record), so a stage decides on GitHub's edit times rather than on no plan at all: never laxer than without it. A record
 * no stage can read leaves the stage to decide on those times too (objective-trust.mjs planTextState). Null when none.
 */
export function planOf(comments, issue) {
  const mark = marker(issue, "plan");
  // A plan comment from before the Objective's last restart is no plan of the restarted run, whoever wrote it.
  const marked = sinceRestart(comments).filter((x) => (x.body || "").startsWith(mark));
  const c = planHomeIn(comments, issue);
  if (!c) {
    // Keep only the earliest unverified bot's time.
    const posted = (x) => Date.parse(x.created_at) || 0;
    const app = marked.filter((x) => x.user?.type === "Bot").sort((a, b) => posted(a) - posted(b))[0];
    return app ? { id: app.id, at: app.created_at ?? null, own: false, foreign: true, text: null, record: null, ledger: null, files: [] } : null;
  }
  const nl = c.body.indexOf("\n");
  // GitHub's web editor saves a comment with CRLF line ends: the marker line's `\r` is no part of the record.
  const first = (nl < 0 ? c.body : c.body.slice(0, nl)).replace(/\r$/, "");
  const after = nl < 0 ? "" : c.body.slice(nl + 1);
  return { id: c.id, at: c.created_at ?? null, own: ownRecord(c), text: planTextIn(after), record: planTextOf(first.slice(mark.length)), ledger: ledgerIn(after), files: planFilesOf(after) ?? [] };
}

/** The comments made after the Objective's last restart (logic.mjs restartedAt), or all of them when it has none. */
export function sinceRestart(comments) {
  const since = Date.parse(restartedAt(comments || []));
  return Number.isFinite(since) ? (comments || []).filter((x) => !(Date.parse(x.created_at) <= since)) : comments || [];
}

/** The plan comment as planOf reads it; a failed read throws (a stage's gate must not take it for no plan). */
export async function planComment(repo, issue, opts) {
  return planOf(await listComments(repo, issue, opts), issue);
}

/**
 * The plan comment's text a stage hands its harness as $PENDULUM_IN/plan.md: only a plan recorded from the stage's text
 * (`record`, or neither recorded), so a plan made from other text is made again from the new one; never another App's.
 */
export const planHanded = (posted, record) => (posted && posted.text !== null && (posted.record?.sha256 ?? null) === (record?.sha256 ?? null) ? posted.text : null);

/**
 * A stage's plan and its files from the plan comment (planOf `posted`): the text it hands (planHanded) and the files the
 * comment records (ledger.mjs planFilesOf), the fix-pass fence's part from the plan; [] when it hands no plan.
 */
export const planScope = (posted, record) => {
  const plan = planHanded(posted, record);
  return { plan, planFiles: plan === null ? [] : (posted?.files ?? []) };
};

/** The plan comment's text as the harness wrote it last (Pendulum's marker line dropped), or null when there is none. */
export async function currentPlan(repo, issue, opts) {
  return (await planComment(repo, issue, opts).catch(() => null))?.text ?? null;
}

// ------------------------------------------------------------- what Pendulum posts

/** The plan comment's text for the harness's plan.md `text`: trimmed and sanitised, or null when it holds no plan. */
export const planBody = (text) => (typeof text !== "string" || !text.trim() ? null : sanitize(unwrapMarkdown(text.trim())));

/**
 * The plan comment's head (after the marker on its first line) for plan text `body`, given `now`, the head the comment
 * has now (null with no comment): `record`'s (recordHead), or with no record the one it has, so a stage that knows no
 * record never erases it.
 */
export const planHead = (issue, body, record, now) => (record ? recordHead(issue, body, record)(now) : (now ?? ""));

/**
 * Post plan.md as the issue's plan comment when it or the files of plan.json (`planJson`, its text, or null for none;
 * ledger.mjs planJsonFiles) changed since the last post, the ledger the comment holds kept below it (planWrite). A
 * plan.json that does not read keeps the files the comment has. `record` (planTextMarker) goes on the marker line: the
 * text this stage works from, or null when the stage knows none. Returns a function to call per read.
 */
export function planSync(repo, issue, opts, record = null) {
  let last = null;
  return async (text, planJson = null) => {
    const body = planBody(text);
    const files = typeof planJson === "string" ? planJsonFiles(planJson) : null;
    const now = JSON.stringify([body, files]);
    if (body === null || now === last) return false;
    await writePlan(repo, issue, await listComments(repo, issue, opts), planEdits.sync(body, record, files), opts);
    last = now;
    return true;
  };
}

/** Write `record` on the plan comment (planWrite), its text and ledger unchanged; `plan` (planOf) gives the text when there is none. */
export async function stampPlan(repo, issue, plan, record, opts) {
  await writePlan(repo, issue, await listComments(repo, issue, opts), planEdits.stamp(plan, record), opts);
}

/**
 * Where a write to the plan comment goes and what it says, over one listing of the issue's `comments`: the plan comment
 * every route reads the plan and its ledger from (ledger.mjs planHomeIn), patched by its id whichever trusted login
 * wrote it, so a route never posts a second plan comment beside it; a new one only when there is none. `change` gets
 * the comment as it stands, `{text, ledger, files, head}` (each null with none; `head` the marker line after the
 * marker), and returns the `{text, ledger, files, record}` to write, or null to write nothing; `files` (ledger.mjs
 * planFilesLine) left out and `record` (planTextMarker) null keep the comment's own. Returns `{id, body}` (`id` null: post it), or null when nothing changes. Throws, with its `fix`, when
 * it must not post one beside an App's it cannot verify (ledger.mjs planRefusal). Pure.
 */
export function planWrite(comments, issue, change) {
  const refused = planRefusal(comments, issue);
  if (refused) throw Object.assign(new Error(refused.reason), { fix: refused.fix });
  const mark = marker(issue, "plan");
  const home = planHomeIn(comments, issue);
  const nl = home ? home.body.indexOf("\n") : -1;
  const head = home ? (nl < 0 ? home.body : home.body.slice(0, nl)).replace(/\r$/, "").slice(mark.length) : null;
  const after = nl < 0 ? "" : home.body.slice(nl + 1);
  const files = home ? planFilesOf(after) : null;
  const next = change({ text: home ? planTextIn(after) : null, ledger: home ? ledgerIn(after) : null, files, head });
  if (!next) return null;
  const body = withLedger(next.text ?? "", next.ledger ?? null, next.files === undefined || next.files === null ? files : next.files);
  const record = next.record ?? (head === null ? null : planTextOf(head));
  const text = `${mark}${record ? recordHead(issue, body, record)(head) : (head ?? "")}\n${body}`;
  return home && text === home.body ? null : { id: home?.id ?? null, body: text };
}

/**
 * The writes to the plan comment, each a `change` for planWrite: `sync`, the harness's plan text with `record` and
 * plan.json's `files` (planSync; null keeps the comment's);
 * `stamp`, `record` alone (stampPlan; `plan`'s text when there is no comment); `ledger`, the ledger alone (writeLedger);
 * `book`, merged PR `pr`'s claim booked (bookLedger), which throws when there is no ledger to book it on. Every one
 * keeps what it does not write: the comment's text, its ledger, its record.
 */
export const planEdits = {
  sync: (text, record, files = null) => (now) => ({ text, ledger: now.ledger, files, record }),
  stamp: (plan, record) => (now) => ({ text: now.text ?? plan?.text ?? "", ledger: now.ledger, record }),
  ledger: (ledger) => (now) => ({ text: now.text ?? "", ledger }),
  book: (pr, claim) => (now) => {
    if (!now.ledger) throw new Error(`PR #${pr}'s claim cannot be booked: ${NO_LEDGER}`);
    const booked = book(now.ledger, pr, claim);
    return JSON.stringify(booked) === JSON.stringify(now.ledger) ? null : { text: now.text, ledger: booked };
  },
};

/** Make planWrite's write on GitHub. Returns whether it wrote. */
async function writePlan(repo, issue, comments, change, opts) {
  const w = planWrite(comments, issue, change);
  if (!w) return false;
  if (w.id) await rest(`repos/${repo.full}/issues/comments/${w.id}`, { ...opts, method: "PATCH", body: { body: w.body } });
  else await rest(`repos/${repo.full}/issues/${issue}/comments`, { ...opts, method: "POST", body: { body: w.body } });
  return true;
}

/** The plan text of a plan comment's body (after its marker line): what comes before its files line and its ledger. */
export const planTextIn = (body) => {
  const at = [planFilesAt(body), ledgerAt(body)].filter((n) => n >= 0);
  return at.length ? String(body).slice(0, Math.min(...at)).trimEnd() : String(body ?? "");
};

/** The most characters of an item's text, its entries or a drop's reason the plan comment's table shows; the hidden line keeps them whole. */
const CELL_MAX = 120;

/**
 * The plan ledger as the issue shows it, under its hidden line (ledger.mjs ledgerLine): each item with the PR that
 * delivered it, open (with the part that delivers it, when the plan gives one), or dropped with the reason, and the plan's revisions. `table` false: the hidden line and a note
 * alone, for a ledger whose table would not fit the comment.
 */
export function ledgerSection(ledger, { table = true } = {}) {
  const cell = (t) => sanitize(String(t), { max: CELL_MAX }).replace(/\s+/g, " ").replace(/[\\|]/g, (c) => `\\${c}`);
  const row = (i) => `| ${i.dropped ? `~~${cell(i.id)}~~` : cell(i.id)} | ${cell(i.text)} | ${cell(i.acceptance.join(", "))} | ${i.pr ? `#${i.pr}` : i.dropped ? `dropped: ${cell(i.dropped)}` : i.part ? `open: part ${i.part}` : "open"} |`;
  const rev = (r, n) => `${n + 1}. ${cell(String(r.at ?? "").slice(0, 10))}: ${[r.added?.length ? `added ${cell(r.added.join(", "))}` : "", r.changed?.length ? `changed ${cell(r.changed.join(", "))}` : "", r.done?.length ? `found done ${cell(r.done.join(", "))}` : "", ...(r.dropped || []).map((d) => `dropped ${cell(d.id)} (${cell(d.reason)})`)].filter(Boolean).join("; ")}${r.pr ? ` (PR #${r.pr})` : ""}`;
  const intro = "Pendulum's record of the plan: each item, the acceptance entries it serves, and the merged PR that delivered it. Only a merge books an item; what is open is what is left.";
  if (!table) return [ledgerLine(ledger), "### Plan ledger", "", `${intro} The table is left out: it would not fit this comment.`].join("\n");
  return [ledgerLine(ledger), "### Plan ledger", "", intro, "", "| Item | What | Serves | Delivered by |", "| --- | --- | --- | --- |", ...ledger.items.map(row), "", "Revisions:", ...(ledger.revisions || []).map(rev)].join("\n");
}

/**
 * A plan comment's body (after its marker line): the plan text, then the line of its plan's `files` when it names any
 * (ledger.mjs planFilesLine), then the ledger when there is one, never past GitHub's
 * limit on a comment (with 1024 bytes left for the marker line: recordRoom fits the record into what is left). The
 * ledger is the record: the plan text is cut first, then the ledger's table; a ledger whose hidden line alone would
 * not fit throws (ledger.mjs ITEMS_MAX keeps a plan well below that).
 */
export function withLedger(text, ledger, files = null) {
  const room = COMMENT_MAX - 1024;
  const bytes = (x) => Buffer.byteLength(x);
  const listed = files?.length ? planFilesLine(files) : "";
  const withFiles = (ledgerPart) => [listed, ledgerPart].filter(Boolean).join("\n");
  let section = withFiles(ledger ? ledgerSection(ledger) : "");
  if (bytes(section) > room && ledger) section = withFiles(ledgerSection(ledger, { table: false }));
  if (bytes(section) > room) throw new Error("the plan ledger does not fit the plan comment");
  const left = room - bytes(section) - (section ? 2 : 0);
  let t = String(text ?? "");
  if (bytes(t) > left) {
    const note = "\n\n(the plan is cut here to leave room for the ledger)";
    t = left > bytes(note) ? `${Buffer.from(t).subarray(0, left - bytes(note)).toString().replace(/\uFFFD+$/, "")}${note}` : "";
  }
  return t && section ? `${t}\n\n${section}` : t || section;
}

/**
 * Write `ledger` on the plan comment it was read from, in `comments` (the listing the stage read it in: planWrite),
 * below the plan text that comment holds.
 */
export async function writeLedger(repo, issue, ledger, opts, comments) {
  await writePlan(repo, issue, comments, planEdits.ledger(ledger), opts);
}

/**
 * Book merged PR `pr`'s claim (item ids) on the plan ledger (ledger.mjs book), on the plan comment it is read from:
 * written only when an open item gets its PR, so a merge followed twice writes once. Returns whether it wrote. Throws
 * when no ledger can be read, so the merge is not recorded as followed with its claim unbooked (reconcile decided it
 * from one); the next pass decides again.
 */
export async function bookLedger(repo, issue, pr, claim, opts) {
  return writePlan(repo, issue, await listComments(repo, issue, opts), planEdits.book(pr, claim), opts);
}

/** Post note.md, the harness's account of what blocked it, as one comment on the issue. */
export async function postNote(repo, issue, text, opts) {
  if (typeof text !== "string" || !text.trim()) return false;
  await upsertComment(repo, issue, marker(issue, "note"), sanitize(text.trim()), opts);
  return true;
}

/**
 * A refused push leaves the pass's text and hand-over off GitHub. Keep the existing PR's managed lines in sync
 * without acknowledging the pass's patch or withdrawal, and never open a PR for work that did not land.
 */
export function prPublication(fields) {
  if (!fields.outbox?.failed) return fields;
  const { pr, branch, base, issue, splitPart } = fields;
  return pr ? { pr, branch, base, issue, splitPart } : null;
}

/**
 * Open or update the branch's one PR from pr.md. A new PR opens as a draft (Pendulum marks it ready once its own
 * validation is green); its body ends with Pendulum's closing line. Without pr.md an existing PR is left as it is, and
 * a new one gets the issue's title and `fallbackBody`, sanitised. Returns the PR, or null when there is nothing to open.
 * `handover`: the hand-over as Pendulum publishes it ({patch, files}: git's own patch and the files it checked,
 * outbox.mjs checkHandover); "" for none; undefined keeps the one Pendulum's comment on the issue carries (handoverPosted),
 * unlabelled once a person has applied it (handoverApplied). With one, that comment holds it
 * (handoverText), the issue carries the pendulum:handover label, and the PR body's first line is Pendulum's, pointing to
 * the comment (handoverLine); with none, the label comes off and a notice there says the PR carries none. The label and
 * the comment are put right on every publish, so a write GitHub refused is made again on the next. The harness's text
 * is held to closedHarnessText, so nothing it leaves open runs into Pendulum's text after it.
 */
export async function publishPr(repo, fields, opts) {
  // A stopped stage opens no PR and rewrites none from a half-written pr.md (stop.mjs holdIfStopped).
  await holdIfStopped();
  const publication = prPublication(fields);
  if (!publication) return null;
  const { branch, issue, pr, handover } = publication;
  const existing = pr || (await findPr(repo, branch, opts));
  const posted = await handoverPosted(repo, issue, opts);
  const applied = handover === undefined && posted?.patch ? await handoverApplied(repo, issue, opts) : false;
  return drive(prSteps(repo, { ...publication, pr: existing }, posted, applied), handoverStep(repo, opts));
}

/** The writes a publish makes once the PR and the issue's current hand-over are known. */
function* prSteps(repo, { branch, base, issue, issueTitle, prText, fallbackBody = "", splitPart = false, pr: existing, handover, written = () => {} }, posted, applied = false) {
  const parsed = prText ? parsePrText(prText) : null;
  const current = carriedHandover(handover, posted);
  const patch = current?.patch ?? null;
  const label = handoverLabel({ handover, current, applied, posted });
  // The hand-over's comment first, so the PR's line can point to it.
  let comment = posted;
  let line = "";
  // `written` hears what the comment holds once a write of it succeeds (handoverChecker written), never before.
  const wrote = () => written(patch ?? "");
  if (!patch && !posted) wrote();
  if (patch) {
    comment = yield* syncHandover({ issue, posted, text: handoverText({ issue, pr: existing?.number ?? true, patch, files: current.files, defaultBranch: base, validation: current.validation }), label, onWritten: wrote });
    line = handoverLine({ issue, url: comment?.html_url || `https://github.com/${repo.full}/issues/${issue}`, files: current.files, applied: label === null });
  }
  const footer = prFooter(issue, splitPart);
  // The path checks' line the PR carries (pathChecksOnPr) and its built-on line (builtOnPr), kept.
  const checks = [pathChecksLineMarker(issue), builtOnLineMarker(issue)].map((mark) => markedLine(existing?.body, mark)).filter(Boolean).join("\n\n");
  const { title, body, harnessBody, head } = prTextOf({ issue, issueTitle, fallbackBody, parsed, existing, line, checks, footer });
  const out = yield { write: "pr", existing, branch, base, title, body, closing: { issue, splitPart, harnessBody, footer, head } };
  // Now the PR's number is known: a new PR's comment names it; with no hand-over, an earlier notice or hand-over there
  // is put right (the PR carries none).
  if (patch && !existing) yield* syncHandover({ issue, posted: comment, text: handoverText({ issue, pr: out.number, patch, files: current.files, defaultBranch: base, validation: current.validation }), label, onWritten: wrote });
  else if (!patch && posted) yield* syncHandover({ issue, posted, text: handoverText({ issue, pr: out.number }), label, onWritten: wrote });
  return out;
}

/** Run the issue and PR steps shared by ordinary publishes and stage exits. */
export const handoverStep = (repo, opts) => async (step) => {
  const { issue, write } = step;
  if (step.read === "handover") return handoverPosted(repo, issue, opts);
  if (write === "label") return step.label ? addLabels(repo, issue, [HANDOVER_LABEL], opts) : removeLabel(repo, issue, HANDOVER_LABEL, opts);
  if (write === "comment") return upsertComment(repo, issue, handoverMarker(issue), step.text, opts);
  const { existing, branch, base, title, body, closing } = step;
  let out;
  if (existing) out = title === existing.title && body === existing.body ? existing : await updatePr(repo, existing.number, { title, body }, opts);
  else out = await createPr(repo, { head: branch, base, title, body, draft: true }, opts);
  activePr(out);
  return closingChecked(repo, out, closing, opts);
};

/**
 * The hand-over a publish carries (publishPr `handover`): the stage's checked one, none (""), or (undefined) the one
 * Pendulum's comment holds (`posted`, handoverPosted), its files read back from Pendulum's own text (patchFiles) and
 * its validation record kept when it was made for that patch (handover.mjs validationOf). Null for none.
 */
export const carriedHandover = (handover, posted) => (handover === undefined ? (posted?.patch ? { patch: posted.patch, files: patchFiles(posted.patch), validation: validationOf(posted.text, posted.patch) } : null) : handover || null);

/**
 * The pendulum:handover label a publish leaves (syncHandover `label`): on (true) while the PR carries a hand-over
 * (`current`, carriedHandover), off (false) when it carries none and Pendulum's comment (`posted`) is there to put right.
 * A kept one (`handover` undefined) a person has applied (`applied`, handoverApplied: they took the label off) is left
 * as they left it (null): the label is the person's step, and it is done. A new patch is labelled whatever was applied.
 */
export const handoverLabel = ({ handover, current, applied, posted }) => (current?.patch ? (handover === undefined && applied ? null : true) : posted ? false : undefined);

/**
 * A publish's PR title and body (publishPr): Pendulum's hand-over line (`line`, "" for none) and path checks' line
 * (`checks`, path-checks.mjs pathChecksBodyLine, "" for none) first, then the harness's text, held to closedHarnessText
 * (pr.md's, `parsed`; else the PR's own, `existing`; else, for a new PR, `fallbackBody` sanitised), then Pendulum's
 * closing `footer`. A new PR without pr.md takes the issue's title.
 */
export function prTextOf({ issue, issueTitle = "", fallbackBody = "", parsed = null, existing = null, line = "", checks = "", footer }) {
  const head = [line, checks].filter(Boolean).map((l) => `${l}\n\n`).join("");
  const text = existing ? (parsed ? parsed.body : stripFooter(existing.body || "", issue)) : parsed?.body || sanitize(fallbackBody || "Opened by Pendulum; the harness left no pr.md.");
  const harnessBody = closedHarnessText(withoutMarkedLine(withoutMarkedLine(withoutHandoverLine(text, issue), pathChecksLineMarker(issue)), builtOnLineMarker(issue)));
  const title = parsed?.title || (existing ? existing.title : sanitize(String(issueTitle || ""), { max: 100 }).replace(/\s+/g, " "));
  return { title, body: withFooter(`${head}${harnessBody}`, footer), harnessBody, head };
}

/**
 * A PR body with Pendulum's path-checks line set to `line` (openPathChecks line), in the place prTextOf gives it: after
 * Pendulum's hand-over line, if any, before everything else, which stays as it was.
 */
export function withPathChecksLine(body, issue, line) {
  const handover = markedLine(body, handoverLineMarker(issue));
  const others = withoutMarkedLine(withoutMarkedLine(body, handoverLineMarker(issue)), pathChecksLineMarker(issue));
  return `${[handover, pathChecksBodyLine(issue, line)].filter(Boolean).join("\n\n")}\n\n${others}`;
}

/**
 * The PR (`pr`) with its body naming the path checks the stage's validation ended green with (`line`, session.mjs
 * workValidation `pathChecks`): written only when it changes; every later publish keeps it (publishPr).
 * A refused write is logged and leaves the PR as it was.
 */
export async function pathChecksOnPr(repo, pr, { issue, line }, opts) {
  if (!pr || !line) return pr;
  const body = withPathChecksLine(pr.body || "", issue, line);
  if (body === pr.body) return pr;
  return updatePr(repo, pr.number, { body }, opts).catch((e) => {
    log(`path checks in PR #${pr.number}'s body: ${String(e?.message || e).slice(0, 160)}`);
    return pr;
  });
}

/**
 * A PR body with Pendulum's built-on line (#1729) set to `line`, or taken off with none: after Pendulum's hand-over and
 * path-checks lines, if any, before everything else, which stays as it was.
 */
export function withBuiltOnLine(body, issue, line) {
  const marks = [handoverLineMarker(issue), pathChecksLineMarker(issue)];
  const others = [...marks, builtOnLineMarker(issue)].reduce((text, mark) => withoutMarkedLine(text, mark), body);
  return `${[...marks.map((mark) => markedLine(body, mark)), line].filter(Boolean).map((l) => `${l}\n\n`).join("")}${others}`;
}

/**
 * The PR (`pr`) of an Objective built ahead (#1729) with its body saying what it is built on and what it waits for
 * while its record is still `built` (`record`, ahead.mjs), and no longer once it is not (null: its own commits are on
 * the default branch, or nothing was built on that head). Written only when it changes; every publish keeps it
 * (publishPr). A refused write is logged and leaves the PR as it was.
 */
export async function builtOnPr(repo, pr, { issue, record }, opts) {
  if (!pr) return pr;
  const body = withBuiltOnLine(pr.body || "", issue, record ? builtOnBodyLine(issue, record) : "");
  if (body === (pr.body || "")) return pr;
  return updatePr(repo, pr.number, { body }, opts).catch((e) => {
    log(`built-on line in PR #${pr.number}'s body: ${String(e?.message || e).slice(0, 160)}`);
    return pr;
  });
}

/**
 * Pendulum's hand-over comment on the issue (handoverMarker on its first line): {id,
 * html_url, text (after the marker line), patch (handoverOf)}, or null.
 */
export async function handoverPosted(repo, issue, opts) {
  return postedOf((await listComments(repo, issue, opts)).find((x) => ownRecord(x) && (x.body || "").startsWith(`${handoverMarker(issue)}\n`)), issue);
}

/** A hand-over comment as handoverPosted gives it, from GitHub's comment object; null for none. */
const postedOf = (c, issue) => {
  if (!c?.body) return null;
  const text = c.body.slice(handoverMarker(issue).length + 1);
  return { id: c.id, html_url: c.html_url ?? null, text, patch: handoverOf(text) };
};

/**
 * The issue's hand-over comment and label as `text` and `label` say: the label added (true) or removed (false), both
 * safe to repeat, or left as a person left it (null: they took it off once they applied the hand-over);
 * the comment written when it differs. A refused write is logged, but an outage propagates. The next publish
 * puts it right. Returns the comment (GitHub's answer, or the one there), or null.
 */
function* syncHandover({ issue, posted, text, label, onWritten }) {
  try {
    if (label === true || label === false) yield { write: "label", issue, label };
  } catch (e) {
    if (outageMet(e)) throw e;
    log(`hand-over label on #${issue}: ${String(e?.message || e).slice(0, 120)}`);
  }
  if (posted?.text === text) {
    onWritten();
    return posted;
  }
  let comment;
  try {
    comment = yield { write: "comment", issue, text };
  } catch (e) {
    if (outageMet(e)) throw e;
    log(`hand-over comment on #${issue}: ${String(e?.message || e).slice(0, 120)}`);
    return posted;
  }
  onWritten();
  return postedOf(comment, issue) ?? posted;
}

/**
 * The stage's hand-over (handover.mjs), from `read()`: the patch Pendulum built from the hand-over directory
 * (handoverOutcome), checked in Pendulum's mirror against the branch as GitHub has it (outbox.mjs handover), once per
 * text and head. `now()`: undefined when there is nothing to decide (the one Pendulum published stands), "" when the published
 * one is dropped, or when the branch already has every change (none), else {patch, files, validation}: git's own
 * regenerated patch, the files git read back and what the stage's validation said with it applied (#1105,
 * handover.mjs handoverValidated; null before it ran); undefined too for one that cannot go out, which `refused()` then
 * names (handoverRefusedReason): its stage Blocks. `now({hold: true})`, a publish before the stage's validation: a new
 * hand-over not yet validated is held back. With `end`, a pass that ended before validation can instead give its
 * reason for skipping it. `built()`: the hand-over the directory holds now as text (git's diff from its base), or null.
 * `carrier()`: the issue's open hand-over PR ({number, branch}: `pendulum-handover/<issue>`), or null; one whose change
 * is the hand-over as just regenerated (outbox.mjs handoverCarries) carries it (#1181): nothing is posted again (undefined), and `carried()` names that PR
 * until the next now(), so a hand-over-only stage's Block names it. `references` (uses.mjs referenceReader) looks up the
 * `uses:` references the hand-over adds or changes (#1580): toValidate() names those that do not resolve, and its
 * record those that could not be read.
 */
export function handoverChecker(read, outbox, keeper = () => null, built = async () => null, carrier = async () => null, references = null) {
  // The tree outbox.handover regenerates against. Even identical bytes need a new run after a merge.
  const head = () => outbox.expected?.() || outbox.base;
  const seen = new Map();
  let refused = "";
  // The open hand-over PR the last now() found carrying the hand-over (carrier's {number, branch}), or null.
  let carriedPr = null;
  const carriedBy = async (checked) => {
    const pr = await Promise.resolve().then(carrier).catch(() => null);
    if (!pr || !(await Promise.resolve().then(() => outbox.handoverCarries(pr.branch, checked)).catch(() => false))) return false;
    log(`the hand-over is carried by open PR #${pr.number} (${pr.branch}): its change is the hand-over regenerated now, so it is not posted again`);
    carriedPr = pr;
    return true;
  };
  // What the last now() gave to go out (`sent`: the patch, or "" for none) and what makes it S (handoverKept).
  let last = null;
  // Each hand-over text's validation record (handoverValidated, of the patch checked as it would go out), the one last
  // written to the comment, and the text a publish held back for want of one (`held`).
  const validated = new Map();
  const result = (text, at = head()) => {
    const v = validated.get(text);
    return !at || v?.at.includes(at) ? v?.record : null;
  };
  // Each hand-over text's references that could not be looked up, for its record.
  const unchecked = new Map();
  let shown = null;
  let held = null;
  const settle = (out) => {
    const sent = out === "" ? "" : out?.patch;
    last = sent === undefined ? null : { sent, commit: keeper(), validation: out?.validation ?? null };
    return out;
  };
  const check = async (text) => {
    const at = head();
    if (!seen.has(text) || seen.get(text).at !== at) {
      const checked = await outbox.handover(text).catch((e) => ({ ok: false, problem: `could not be checked: ${String(e?.message || e).slice(0, 120)}` }));
      seen.set(text, { at, checked });
    }
    return seen.get(text).checked;
  };
  return {
    refused: () => refused,
    /** Whether a session may discard its directory: unchanged, or its last patch or withdrawal acknowledged. */
    settled: () => !refused && !held && (!last || last.written === true),
    /** The open hand-over PR ({number, branch}) the last now() found carrying the hand-over (undefined then), or null. */
    carried: () => carriedPr,
    /**
     * For the publish carrying what `now()` last gave (publishPr `written`): a function it calls with what Pendulum's
     * comment holds once written (the patch, or "" for none). Only that write makes it S; a write that failed, or a
     * publish that ended before it, leaves S, so the next publish sends it again.
     */
    written: () => {
      const l = last;
      return (carried) => {
        if (!l || carried !== l.sent) return;
        l.written = true;
        shown = l.validation;
        l.commit?.();
      };
    },
    /**
     * The hand-over the stage's validation applies (session.mjs validationPasses `handoverLeg`): the directory's text,
     * checked as it would go out with its files' bytes (outbox.mjs checkHandover `keep`): {text, patch, files, kept,
     * faults: each reference that does not resolve, with why}; null with none to validate.
     */
    async toValidate() {
      const text = await Promise.resolve().then(built).catch(() => null);
      if (!text) return null;
      const c = await outbox.handover(text, { keep: true }).catch(() => null);
      if (!c?.ok || !c.patch) return null;
      const looked = references && c.references ? await references(c.references) : { faults: [], unchecked: [] };
      unchecked.set(text, looked.unchecked);
      return { text, patch: c.patch, files: c.files, kept: c.kept, faults: looked.faults };
    },
    /**
     * What the validation said of hand-over `text` (handoverValidated's fields), validated as `patch` (toValidate's):
     * its record, which the next publish carries. Skipping a run cannot erase a result for the same patch.
     */
    record(text, fields, patch = text) {
      // Local commands may validate the checkout's new commit before its push.
      const at = fields.head || head();
      const had = result(text, at);
      if (fields.skipped && (had?.passed.length || had?.failed) && had.patch === patchId(patch)) return;
      // A pass can validate a checkout older than the branch, and the push after it can merge that branch in.
      validated.set(text, { at: [at, head()], record: handoverValidated(patch, { ...fields, unchecked: unchecked.get(text) ?? [] }) });
    },
    /** Whether the newest hand-over was held back from a publish and has no record of the patch it goes out as yet. */
    held: () => !!held && !(seen.get(held)?.at === head() && result(held)?.patch === patchId(seen.get(held).checked.patch)),
    async now({ hold = false, end = null } = {}) {
      refused = "";
      last = null;
      held = null;
      carriedPr = null;
      // resolveMerge can block the outbox without attempting a push. Its draft never replaced the pushed head.
      if (end && (end.failed || (outbox.failed && !end.validation?.unresolved))) return undefined;
      const skipped = end && handoverSkipped(end);
      const failed = end && handoverFailed(end, skipped);
      const text = await Promise.resolve()
        .then(read)
        .catch((e) => ({ problem: `could not be read: ${String(e?.message || e).slice(0, 120)}` }));
      if (text?.problem) {
        refused = handoverRefusedReason(text.problem);
        log(refused);
        return undefined;
      }
      if (typeof text !== "string") {
        // The published one stands; once validated here, it goes out again with that record.
        const now = validated.size ? await Promise.resolve().then(built).catch(() => null) : null;
        const v = now && result(now);
        if (!v || v === shown) return undefined;
        const checked = await check(now);
        return checked.ok && checked.patch && v.patch === patchId(checked.patch) && !(await carriedBy(checked)) ? settle({ patch: checked.patch, files: checked.files, validation: v }) : undefined;
      }
      if (!text) return failed ? undefined : settle("");
      const checked = await check(text);
      if (checked.ok) {
        if (!checked.patch) return failed ? undefined : settle("");
        if (await carriedBy(checked)) return undefined;
        // A record of another patch than the one going out (the branch moved under it) is no record of this one.
        // A pass that ended green stands for its own patch, whatever its push merged in.
        const passed = !skipped && (end?.validation?.green || end?.validation?.handedOff);
        const had = result(text) ?? (passed ? validated.get(text)?.record : null);
        const v = had && had.patch === patchId(checked.patch) ? had : null;
        if (failed && !v) return undefined;
        if (hold && !v) {
          if (skipped) return settle({ patch: checked.patch, files: checked.files, validation: handoverValidated(checked.patch, { skipped, unchecked: unchecked.get(text) }) });
          held = text;
          return undefined;
        }
        return settle({ patch: checked.patch, files: checked.files, validation: v });
      }
      refused = handoverRefusedReason(checked.problem);
      log(refused);
      return undefined;
    },
  };
}

/** A failed pass can leave a checked patch with its own record, but cannot withdraw one or invent a skip. */
function handoverFailed({ harness, validation, planHeld }, skipped) {
  if (validation?.died || validation?.aborted || validation?.pushRefused || validation?.stuck) return true;
  if (validation?.green === false && !validation.handedOff && !skipped) return true;
  const failedPass = (pass) => pass?.refusal || (pass?.ok === false && !pass.budgetExceeded && !pass.timedOut && !(planHeld && pass.stopped));
  return failedPass(harness) || failedPass(validation?.harness);
}

/** Only a validation deliberately left for later gets a skip. A red or missing result of a run stays held. */
function handoverSkipped({ validation, harness, question, applyingDecisions, planHeld, overBudget, late }) {
  if (late) return "the hand-over changed after the stage's validation";
  if (validation?.moved) return "the branch moved before validation finished";
  if (validation?.owed) return "the hand-over's validation was deferred until after review";
  if (validation?.green || validation?.handedOff) return null;
  if (validation?.question || question) return "the stage stopped for a Question before validating this change";
  if (applyingDecisions) return "the next review validates the commits applying the maintainer's decisions";
  if (planHeld) return "the stage stopped at the plan";
  if (validation?.harness?.budgetExceeded || harness?.budgetExceeded || overBudget) return "the stage reached its dollar cap before validating this change";
  if (validation?.harness?.timedOut || harness?.timedOut) return "the stage reached its time cap before validating this change";
  if (validation?.conflict) return "the branch needs a rebase before validation can finish";
  if (validation?.mergeStopped) return "the stage stopped during the update before validation could run again";
  if (validation?.baseWait) return "validation is waiting for the default branch";
  return validation ? null : "the stage ended before the validation step";
}

/**
 * Check the last pass's files for the exit decision. Capture the matching acknowledgement now, then post after
 * the stop check and before the exit. Keep any warning until a later publish succeeds in this stage.
 */
export async function finishHandover(repo, { checker, end, issue, branch, base, splitPart }) {
  const handover = await checker.now({ hold: true, end });
  const written = checker.written();
  return {
    handover,
    carried: checker.carried()?.number ?? null,
    refused: checker.refused() || heldRefusal(checker, { validated: end.validation?.green || end.validation?.handedOff }),
    *post(st) {
      if (handover === undefined) return;
      yield { await: holdIfStopped() };
      let outage;
      try {
        const posted = yield { read: "handover", issue };
        // A red may explain what stopped this pass, but never displace a patch that passed, even in an earlier stage.
        if (handover.validation?.failed && posted?.patch && validationOf(posted.text, posted.patch)?.passed.length) return;
        if (st.pr) st.pr = yield* prSteps(repo, { issue, branch, base, splitPart, pr: st.pr, handover, written }, posted);
        else yield* issueSteps({ issue, handover, defaultBranch: base, written }, posted);
      } catch (e) {
        if (e?.code === "closing-refs") st.publishRefused = e.message;
        outage = outageMet(e);
        st.pr = e?.pr ?? st.pr;
        log(`hand-over publish on #${issue}: ${String(e?.message || e).slice(0, 160)}`);
      }
      // The comment can be up to date when only the PR's edit after it failed.
      st.handoverWarning = checker.settled() ? "" : `The hand-over comment on #${issue} is out of date.`;
      if (st.handoverWarning) log(st.handoverWarning);
      if (outage) throw outage;
    },
  };
}

/** A PR GitHub would read as closing anything but this Objective's issue (closingChecked) Blocks the stage, whichever edit found it. */
export function refusedExit({ publishRefused }, decision) {
  if (publishRefused && decision.exit !== "blocked") Object.assign(decision, { exit: "blocked", reason: publishRefused, cause: "work" });
}

/** Add the warning when recording the exit, after the review or merge may have changed its reason. */
export function handoverExit({ handoverWarning }, fields) {
  if (!handoverWarning) return fields;
  const warn = (text) => [handoverWarning, text].filter(Boolean).join(" ");
  return { ...fields, reason: warn(fields.reason), ...(fields.question ? { question: warn(fields.question) } : {}) };
}

/** handoverChecker's `carrier` for `issue` on GitHub: its open PR from `pendulum-handover/<issue>` (#1181), or null. */
export const handoverCarrier = (repo, issue, opts) => async () => {
  const branch = handoverBranch(issue);
  const pr = await findPr(repo, branch, opts);
  return pr ? { number: pr.number, branch } : null;
};

/** A stage whose validation passed with a hand-over it never validated (handoverChecker `held`): it never went out. */
export const HANDOVER_HELD = handoverRefusedReason("could not be validated with its change applied (its files could not be read as they would go out)");
/**
 * The Block a held-back hand-over (handoverChecker `handover`) makes: HANDOVER_HELD only when this stage's validation
 * ran and passed (`validated`) and the hand-over still has no record; else "". A deliberate skip carries its reason.
 */
export const heldRefusal = (handover, { validated }) => (validated && handover.held() ? HANDOVER_HELD : "");

/**
 * Before any code, the issue's hand-over notice when the plan's Needs-Handover lines name protected paths (handover.mjs
 * plannedHandovers). Written only when the Objective has no hand-over notice yet: a PR's notice stands. Returns whether
 * it was written.
 */
export async function handoverUpFront(repo, issue, { named }, opts) {
  if (!named.length) return false;
  const text = upFrontText({ issue, named }, await handoverPosted(repo, issue, opts));
  if (!text) return false;
  await upsertComment(repo, issue, handoverMarker(issue), text, opts);
  return true;
}

/**
 * The hand-over notice for a merge that conflicts in protected paths (#928, handover.mjs rebaseHandoverText), on the
 * issue: written unless a hand-over patch is posted there, which stands.
 */
export async function handoverRebase(repo, issue, { paths, defaultBranch }, opts) {
  if ((await handoverPosted(repo, issue, opts))?.patch) return false;
  await upsertComment(repo, issue, handoverMarker(issue), sanitize(rebaseHandoverText({ issue, paths, defaultBranch })), opts);
  return true;
}

/** The up-front notice's text (handoverUpFront), sanitised; null when nothing is named or Pendulum's notice (`posted`) stands. */
export const upFrontText = ({ issue, named }, posted) => (named.length && !posted ? sanitize(handoverText({ issue, named })) : null);

/**
 * With no PR, Pendulum's comment on the issue carries the change, even if work is still to come. It has the
 * pendulum:handover label.
 */
export async function handoverOnIssue(repo, fields, opts) {
  const posted = await handoverPosted(repo, fields.issue, opts);
  return drive(issueSteps(fields, posted), handoverStep(repo, opts));
}

function* issueSteps({ issue, handover, defaultBranch, written = () => {} }, posted) {
  // "": the worker withdrew the hand-over Pendulum published, with no PR to say so: the comment says so, the label goes.
  if (!handover) {
    if (posted?.patch) yield* syncHandover({ issue, posted, text: handoverWithdrawnText(issue), label: false, onWritten: () => written("") });
    else written("");
    return;
  }
  yield* syncHandover({ issue, posted, text: handoverText({ issue, patch: handover.patch, files: handover.files, defaultBranch, validation: handover.validation ?? null }), label: true, onWritten: () => written(handover.patch) });
}

/** The hand-over comment once a stage with no PR has withdrawn it: no patch, nothing to apply. */
export const handoverWithdrawnText = (issue) => `Pendulum: the hand-over for #${issue} was withdrawn; there is nothing to apply.`;

/** Repository permissions whose holders may hand a change to a protected path over, or mark one applied: they could push it themselves. */
export const HANDOVER_WRITERS = new Set(["admin", "maintain", "write"]);

/**
 * Whether the hand-over has been applied: after Pendulum last applied the pendulum:handover label, it was taken off by
 * Pendulum's own login (in local mode that is the operator, who applies it; Pendulum itself takes it off only when it drops
 * the hand-over, and then its comment holds none, so this is not asked) or by someone whose repository permission, read
 * now, is write, maintain or admin. A triager's or another bot's removal never counts, and neither does one whose
 * permission cannot be read. A timeline that cannot be read reads as not applied: the label goes on again, which a
 * person can take off again.
 */
export async function handoverApplied(repo, issue, opts) {
  const self = String(selfLogin() || "").toLowerCase();
  const events = await rest(`repos/${repo.full}/issues/${issue}/timeline?per_page=100`, { ...opts, paginate: true }).catch(() => null);
  if (!Array.isArray(events) || !self) return false;
  // The permission, read now, of each person (no bot) other than Pendulum's login who took the label off; null unread.
  const takers = new Set(events.filter((e) => e.event === "unlabeled" && e.label?.name === HANDOVER_LABEL && e.actor?.type !== "Bot").map((e) => String(e.actor?.login || "")).filter((l) => l.toLowerCase() !== self));
  const permissions = new Map();
  for (const login of takers) permissions.set(login, await collaboratorPermission(repo, login, opts).catch(() => null));
  return appliedFrom(events, self, permissions);
}

/**
 * handoverApplied's reading of the issue's timeline (`events`): whether, after Pendulum's login (`self`, lower case)
 * last applied the label, it was taken off by that login or by someone whose permission (`permissions`, login to
 * permission, null unread) is a writer's (HANDOVER_WRITERS). A bot's removal (its actor's `type` Bot) never counts.
 */
export function appliedFrom(events, self, permissions) {
  let applied = false;
  for (const e of [...events].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
    if (e.label?.name !== HANDOVER_LABEL) continue;
    const login = String(e.actor?.login || "");
    const mine = login.toLowerCase() === self;
    if (e.event === "labeled" && mine) applied = false;
    if (e.event === "unlabeled" && (mine || (e.actor?.type !== "Bot" && HANDOVER_WRITERS.has(permissions.get(login))))) applied = true;
  }
  return applied;
}

/** Every issue reference made inert: `#12`, `o/r#12` and issue links keep their text and link nothing. */
export const inertRefs = (text) => String(text).replace(/#(?=\d)/g, "#\u200b").replace(/(\/(?:issues|pull)\/)(?=\d)/g, "$1\u200b");

/** How long closingChecked's reading waits between reads while GitHub has not yet read the footer: about 80 s in all. */
const CLOSING_WAITS_MS = [2000, 3000, 5000, 8000, 13000, 20000, 30000];
/** The failed reads in a row after which closingChecked stops reading (GitHub's API is failing, not lagging). */
const CLOSING_SURE = 3;

/**
 * GitHub's reading of a PR's closing references (`got`, sorted and comma-joined; null unread) against `want` (the
 * issue number, or "" for a split part that closes nothing): "exact"; "other" when it names an issue that is not
 * `want` (the description links it, and only a rewrite helps); "missing" when it names nothing else but lacks `want`
 * (GitHub has not read the footer yet); "unread".
 */
export function closingVerdict(got, want) {
  if (got === null || got === undefined) return "unread";
  if (got === want) return "exact";
  return String(got).split(",").filter(Boolean).some((n) => n !== want) ? "other" : "missing";
}

/**
 * GitHub's own reading of the PR must close exactly this Objective's issue (nothing, for a split part that leaves
 * work). When the harness's text still makes it close something else, its references are made inert; failing that, the
 * body becomes Pendulum's alone; failing that, it throws (code "closing-refs") and the stage Blocks.
 */
async function closingChecked(repo, pr, { issue, splitPart, harnessBody, footer, head = "" }, opts) {
  const want = splitPart ? "" : String(issue);
  // GitHub's reading, retried; an API error is "unknown", never a pass. GitHub indexes a PR's references late (20 s and
  // more seen) after it is opened and after each edit, and until then reads nothing or the old body's references. So any
  // reading but the exact one is read again over the whole schedule (a reading right after an edit waits its first
  // slot), except no reading at all, believed on CLOSING_SURE in a row. Only another issue ("other") is worth a rewrite.
  const read = async ({ edited = false } = {}) => {
    let got;
    let unread = 0;
    if (edited) await new Promise((r) => setTimeout(r, CLOSING_WAITS_MS[0]));
    for (let i = 0; ; i += 1) {
      got = await closingIssues(repo, pr.number, opts).then((n) => n.sort((a, b) => a - b).join(","), () => null);
      if (got === want) return got;
      unread = got === null ? unread + 1 : 0;
      if (unread >= CLOSING_SURE || i >= CLOSING_WAITS_MS.length) return got;
      await new Promise((r) => setTimeout(r, CLOSING_WAITS_MS[i]));
    }
  };
  let got = await read();
  if (got === want) return pr;
  for (const body of [withFooter(`${head}${inertRefs(harnessBody)}`, footer), withFooter(`${head}Pendulum could not publish the harness's description here without it linking other issues; see the plan comment and the commits.`, footer)]) {
    if (closingVerdict(got, want) !== "other") break;
    pr = (await updatePr(repo, pr.number, { body }, opts).catch(() => null)) || pr;
    got = await read({ edited: true });
    if (got === want) return pr;
  }
  // Failing closed: the stage Blocks, and the PR (new or not) still goes back to the caller to be recorded.
  const e = new Error(got === null ? `PR #${pr.number}'s closing references could not be read, so Pendulum cannot tell what it would close on merge` : closingVerdict(got, want) === "missing" ? `GitHub still read PR #${pr.number} as closing nothing after ${Math.round(CLOSING_WAITS_MS.reduce((a, b) => a + b, 0) / 1000)} s of reading, not #${want}` : `PR #${pr.number} would close issue(s) ${got || "none"} on merge, not ${want ? `#${want}` : "none"}`);
  e.code = "closing-refs";
  e.pr = pr;
  throw e;
}

const FOOTER = (issue) => new RegExp(`\\n*(?:Closes|Refs) #${issue}\\s*$`);
const stripFooter = (body, issue) => String(body || "").replace(FOOTER(issue), "");
const withFooter = (body, footer) => `${String(body || "").trimEnd()}\n\n${footer}\n`;

// ------------------------------------------------------------------ split parts

/**
 * At most this many sequential PRs per Objective by default; a split that needs more Blocks. The repository's max_parts
 * (inputs.mjs resolveInputs `maxParts`): a count of PRs, not a spend bound (each part's jobs have their own max_usd).
 */
export const MAX_PARTS = 6;
/** The merged PRs of the Objective's earlier parts, oldest first, for $PENDULUM_IN/parts.md (partsText): the PRs whose merge its exit records follow or its plan ledger books (reconcile.mjs mergedPartsOf). */
export async function mergedParts(repo, issue, opts) {
  const comments = await listComments(repo, issue, opts).catch(() => []);
  const out = [];
  for (const n of mergedPartsOf(exitsOf(comments, issue).records ?? [], ledgerOf(comments, issue))) {
    const p = await getPr(repo, n, opts).catch(() => null);
    if (p?.merged_at) out.push(p);
  }
  return out;
}

/**
 * What GitHub says of each PR plan.json's text marks `done` on an item `ledger` has not booked (ledger.mjs doneIn), for revise to check: `{[n]: {merged,
 * head}}`. A read that fails throws (the exit step's failure), so no PR counts as unmerged on a failed read.
 */
export async function donePrs(repo, planText, ledger, opts) {
  const out = {};
  for (const n of doneIn(planText, ledger)) {
    const p = await getPr(repo, n, opts);
    out[n] = { merged: !!p?.merged_at, head: p?.head?.ref ?? null };
  }
  return out;
}

/** Read the exit record from exit.json's text; null when it is absent or not a record. */
export const exitFromOut = (files) => (typeof files?.["exit.json"] === "string" ? parseExitRecord(files["exit.json"]) : null);


// ------------------------------------------------------------------ one stage

/**
 * A stage's tick (openHandoff `tick`, #1203), run once per harness tool call that ends (session.mjs liveActivity), never
 * on a clock: `tick(onPlan)` reads $PENDULUM_OUT once (`read`, its files), hands the plan.md there to `seen` and, with
 * the plan.json beside it (null for none), to `onPlan`, then `sync`s the plan comment to both. At most one read is in
 * flight; a tick asked meanwhile runs one more once it ends (the last asked `onPlan`), so the read after the call that
 * wrote plan.json is never dropped. Returns the promise of the read that serves it, which never rejects.
 */
export function planTicker({ read, seen = () => {}, sync = async () => {} }) {
  let running = null;
  let queued = null;
  const once = (onPlan) =>
    read()
      .then((files) => {
        if (typeof files["plan.md"] === "string") {
          seen(files["plan.md"]);
          onPlan?.(files["plan.md"], typeof files[PLAN_FILE] === "string" ? files[PLAN_FILE] : null);
        }
        return sync(files["plan.md"], typeof files[PLAN_FILE] === "string" ? files[PLAN_FILE] : null);
      })
      .catch(() => {});
  const tick = (onPlan = null) => {
    if (!running) {
      running = once(onPlan).finally(() => {
        running = null;
      });
      return running;
    }
    if (queued) {
      queued.onPlan = onPlan;
      return queued.done;
    }
    const q = { onPlan };
    queued = q;
    q.done = running.then(() => {
      queued = null;
      return tick(q.onPlan);
    });
    return q.done;
  };
  return tick;
}

/**
 * A stage's hand-off: its directories, the harness's env additions, and the reads and renders a stage makes.
 * `render()` hands the checkout the default branch and writes $PENDULUM_IN from GitHub as it stands (call it
 * before every harness pass); `collect()` reads $PENDULUM_OUT after one and keeps the plan comment current; `tick()`
 * (planTicker) does the plan part once per harness tool call while a harness runs, handing the plan.md and plan.json it
 * read to `onPlan`; `beforeFix()` renders with a validation pass's failures. `record` (planTextMarker): the Objective text this stage works from, written
 * with the plan comment; a plan comment recorded from other text is not handed to the harness (the plan is made again).
 */
export async function openHandoff({ repo, issue, issueData, env, opts, outbox, branch, record = null }) {
  const dirs = await handoffDirs(env);
  const syncPlan = planSync(repo, issue, opts, record);
  const parts = await mergedParts(repo, issue, opts);
  let files = {};
  let times = {};
  let decisions = [];
  let reviewComments = [];
  // The earlier review's findings and their answers a reviewer call reads (earlierReview), or null.
  let earlier = null;
  // The default branch's rule files a reviewer call reads (review.mjs ruleFilesAt), or null.
  let ruleFiles = null;
  let prNumber = null;
  let plan = null;
  // The files the plan comment records (ledger.mjs planFilesOf), as of the last render.
  let planFiles = [];
  // plan.md as last read from $PENDULUM_OUT (the drift advisory's plan, before the plan comment catches up).
  let planOut = null;
  // $PENDULUM_HANDOVER as laid at the stage's first render (layHandover): its base B, and the published hand-over's fate.
  let laid = null;
  const render = async ({ checks = [], diff = null, known } = {}) => {
    // The default branch as GitHub has it, handed to the checkout as a bundle (outbox.mjs feed): Pendulum runs no git there.
    const base = await outbox.feed({}, { known });
    const pr = prNumber ? await getPr(repo, prNumber, opts).catch(() => null) : await findPr(repo, branch, opts).catch(() => null);
    const comments = await listComments(repo, issue, opts).catch(() => null);
    const posted = comments ? planOf(comments, issue) : null;
    ({ plan, planFiles } = planScope(posted, record));
    const handover = (await handoverPosted(repo, issue, opts).catch(() => null))?.patch ?? null;
    // Once a stage: the branch's protected files, the published hand-over laid onto them; a later pass keeps its edits.
    // Pending only while unapplied: one a person has applied (took the label off) is history, laid no more.
    const inputs = (laid) => inFiles({ issue, issueTitle: issueData.title, issueBody: issueData.body, decisions, plan, ledger: posted?.ledger ?? null, pr, handover: laid.applied ? null : handover, handoverConflict: laid.conflict, reviewComments, checks, diff, parts, base });
    if (!laid) laid = await prepareHandover(outbox, dirs.handover, handover, env, { applied: !!handover && (await handoverApplied(repo, issue, opts)), input: { dirs, files: inputs } });
    else await writeIn(dirs, inputs(laid), env);
  };
  const collect = async () => {
    const r = await readOut(dirs, env);
    if (r.refused.length) log(`hand-off files refused: ${r.refused.join(", ")}`);
    files = r.files;
    times = r.times;
    if (typeof files["plan.md"] === "string") planOut = files["plan.md"];
    await syncPlan(files["plan.md"], files[PLAN_FILE] ?? null).catch((e) => log(`plan comment: ${e.message.slice(0, 120)}`));
    return files;
  };
  const tick = planTicker({
    read: async () => (await readOut(dirs, env)).files,
    seen: (text) => {
      planOut = text;
    },
    sync: syncPlan,
  });
  return {
    dirs,
    env: dirs.env,
    files: () => files,
    /** exit.json's text when $PENDULUM_OUT holds an exit record now, read afresh, else null (harness.mjs SETTLE); the stage's `files` stay as collected. */
    exitText: async () => {
      const out = (await readOut(dirs, env)).files;
      return exitFromOut(out) ? out["exit.json"] : null;
    },
    /** When each of those files was last written (ms), as last read. */
    times: () => times,
    /**
     * When exit.json was last written (ms), read afresh (an exit-record pass after the last collect included), else as
     * last read; null with none. Where a stage's idle time starts (#686).
     */
    exitWritten: async () => {
      const read = await readOut(dirs, env).catch(() => null);
      return (read ? read.times["exit.json"] : times["exit.json"]) ?? null;
    },
    /** The plan's text as it stands (the drift advisory's plan items), or null. */
    plan: () => planOut ?? plan,
    /** The hand-over $PENDULUM_HANDOVER holds now (handoverOutcome); undefined before it is laid (no pass ran). */
    handover: async () => (laid ? handoverIn(outbox, dirs.handover, laid, env) : undefined),
    /**
     * The hand-over $PENDULUM_HANDOVER holds now as text (outbox.mjs handoverBuild: git's diff from the base it was laid
     * on), whatever was published; null before it is laid, or when it holds none or cannot be read.
     */
    handoverBuilt: async () => {
      if (!laid) return null;
      const read = await readHandover(dirs.handover, env, laid);
      if (read.gone) return null;
      const b = await outbox.handoverBuild(laid.base, read);
      return b.ok && b.patch ? b.patch : null;
    },
    /** What makes the hand-over `handover()` last gave S, for the publish that writes it (handoverKept). */
    handoverKept: () => handoverKept(laid),
    /** What this stage feeds the harness: the maintainers' decisions, the review comments to answer, the PR. */
    set({ decisions: d, reviewComments: c, prNumber: n, earlier: e, ruleFiles: rf } = {}) {
      if (d) decisions = d;
      if (c) reviewComments = c;
      if (n) prNumber = n;
      if (e !== undefined) earlier = e;
      if (rf !== undefined) ruleFiles = rf;
    },
    render,
    /** $PENDULUM_IN as a reviewer call reads it (reviewerIn): written from what this stage holds, with no read of GitHub. */
    reviewer: () => writeIn(dirs, reviewerIn({ issue, issueTitle: issueData.title, issueBody: issueData.body, decisions, earlier, ruleFiles, parts }), env),
    reviewerParts: () => parts.length ? partsText(parts) : null,
    collect,
    /**
     * The plan a fix pass's scope is read from (outbox.mjs fence), as of the last render: the plan comment, Pendulum's
     * own read from GitHub, never a file the harness could have edited during the pass; `planFiles`, the files it
     * records from plan.json (ledger.mjs planFilesOf), the plan's part of the scope; and the maintainers' decisions,
     * data for the fence check's question only (outbox.mjs fenceJudged), never scope.
     */
    scope: () => ({ plan: plan || "", planFiles, decisions }),
    // The output as Pendulum holds it in memory; never a file a command could have swapped.
    beforeFix: (failures, { diff = null } = {}) => render({ checks: failures.map((f) => ({ name: f.command, output: f.full || f.output })), diff }),
    tick,
    clear: (names) => clearOut(dirs, names, env),
  };
}
