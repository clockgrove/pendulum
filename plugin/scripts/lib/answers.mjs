// The answer summary: Pendulum's answers to a PR's review findings, in one PR comment per head they were pushed as
// (answersMark), edited in place. Each answer is a record line (logic.mjs recordLine) that code reads back, a line a
// person reads, and the answer's text, quoted: every line of it starts with `>`, so no text can pass for a record.
// An answer goes through three states, each written before the next step acts on it: no verdict (the finding check is
// still to judge it), a verdict with its evidence, and settled (its thread resolved, or its outcome told in the thread
// of the person who opened it). A stage that dies between two of them leaves the next one what is still owed (answerDue).
import { listComments, listReviewComments, ownComment, githubNow, upsertComment } from "./github.mjs";
import { namedTest, parseReplies, sanitize } from "./handoff.mjs";
import { FINDING_OUTCOMES, findingPath, isBodyFindingId, marker, markerRecord, recordLine, trustedAuthor } from "./logic.mjs";
import { ITEM_ID } from "./ledger.mjs";
import { sameMoment } from "./moment.mjs";
import { holdIfStopped } from "./stop.mjs";

/** The verdicts that settle a finding: its fix or its answer holds (logic.mjs FINDING_OUTCOMES). */
const SETTLING = new Set(["fixed-test", "fixed-verdict", "answered", "deferred"]);
export const settling = (answer) => SETTLING.has(answer?.verdict);

/** GitHub's limit on a comment's body, in characters, less room for the summary's own marker and heading. */
const PAGE_ROOM = 65_536 - 500;

/** The marker of the summary of the answers pushed as `head`; `page` from 2 on, a comment that goes on where one was full. */
export const answersMark = (issue, head, page = 1) => marker(issue, "answers", page > 1 ? `${head}:${page}` : head);
const MARK = /^<!-- pendulum:(\d+):answers:([^\s:]+)(?::(\d+))? -->/;
const markOf = (c) => {
  const m = MARK.exec(String(c?.body ?? ""));
  return m ? { issue: Number(m[1]), head: m[2], page: Number(m[3] ?? 1) } : null;
};

const isId = (id) => (Number.isSafeInteger(id) && id > 0) || isBodyFindingId(id);
/** An answer as its record line `r` holds it, on the summary of `head`: null when it is none. */
function answerFrom(r, head) {
  if (!isId(r?.id) || !Number.isFinite(Date.parse(r.at))) return null;
  const test = namedTest(r.test);
  return {
    id: r.id,
    at: r.at,
    head,
    path: typeof r.path === "string" ? r.path : null,
    line: Number.isInteger(r.line) ? r.line : null,
    ...(r.fixed === true ? { fixed: true } : {}),
    ...(test ? { test } : {}),
    ...(r.prBody === true ? { prBody: true } : {}),
    ...(typeof r.later === "string" && ITEM_ID.test(r.later) ? { later: r.later } : {}),
    verdict: FINDING_OUTCOMES.includes(r.verdict) ? r.verdict : null,
    evidence: typeof r.evidence === "string" ? r.evidence : "",
    settled: r.settled === true,
    ...(r.inThread === true ? { inThread: true } : {}),
  };
}

/** The answers in summary comment `c`, in order, each with its text (`body`) and the comment's link (`url`); [] when it is no summary. */
export function answersIn(c) {
  const mark = markOf(c);
  const out = [];
  let quoted = [];
  for (const raw of mark ? String(c.body).split("\n") : []) {
    const line = raw.replace(/\r$/, "");
    const record = markerRecord(line, "answer");
    if (record) {
      const answer = answerFrom(record, mark.head);
      quoted = [];
      if (answer) out.push({ answer, quoted });
    } else if (line.startsWith(">")) quoted.push(line.replace(/^> ?/, ""));
  }
  return out.map((x) => ({ ...x.answer, body: x.quoted.join("\n"), ...(c.html_url ? { url: c.html_url } : {}) }));
}

const OLD_REPLY = /^<!-- pendulum:\d+:reply:(\d+|r\d+-\d+)(?::(pr_body)|:later:(\S+))? -->\n?(?:On review finding r\d+-\d+ \(in the review body\):\n+)?/;
const OLD_RESOLVED = /^<!-- pendulum:\d+:resolved:(\d+|r\d+-\d+) -->/;
/**
 * The answers a PR carries as one reply each (`comments`: its line comments and its own, oldest first): a reply is an
 * answer with no verdict, and the finding check's evidence after it (`resolved`) settles it. `inThread`: its text is in
 * the finding's thread already, which its record goes on saying once it is in a summary.
 */
function repliedAnswers(comments) {
  const byId = new Map();
  for (const c of comments) {
    const body = String(c.body ?? "");
    const said = OLD_REPLY.exec(body);
    const settled = OLD_RESOLVED.exec(body)?.[1];
    if (said) byId.set(said[1], { id: isBodyFindingId(said[1]) ? said[1] : Number(said[1]), at: c.created_at ?? null, head: null, path: null, line: null, ...(said[2] ? { fixed: true, prBody: true } : {}), ...(said[3] ? { later: said[3] } : {}), verdict: null, evidence: "", settled: false, inThread: true, body: body.slice(said[0].length).trim(), ...(c.html_url ? { url: c.html_url } : {}) });
    else if (byId.has(settled)) byId.set(settled, { ...byId.get(settled), settled: true });
  }
  return [...byId.values()];
}

const timeOf = (t) => Date.parse(t) || 0;
const progressOf = (a) => (a.settled ? 2 : a.verdict ? 1 : 0);
/** Whether answer `b` replaces `a` on one finding: given later, or the same answer no less far on (one two comments hold). */
const replaces = (b, a) => (timeOf(b.at) - timeOf(a.at) || progressOf(b) - progressOf(a)) >= 0;

/**
 * Pendulum's newest answer to each finding of a PR, by finding id (a string): from the summaries among its own comments
 * (`comments`) and the replies older answers were given as (`lineComments` too), each only by an author `trusted` takes
 * (logic.mjs trustedAuthor): anyone can paste a marker.
 */
export function answersOf({ comments = [], lineComments = [], trusted = trustedAuthor }) {
  const own = comments.filter(trusted);
  const newest = new Map();
  for (const a of [...repliedAnswers([...lineComments.filter(trusted), ...own]), ...own.flatMap(answersIn)]) {
    const had = newest.get(String(a.id));
    if (!had || replaces(a, had)) newest.set(String(a.id), a);
  }
  return newest;
}

/**
 * What the review stage owes open finding `f`, by its newest `answer` and the people's replies in its thread (`replied`):
 * - `answer`, a worker's answer: it has none, the check judged it as not settling the finding, a person replied since it
 *   was given, or it was settled and the thread is open all the same, which only a person does;
 * - `judge`, the finding check alone: the answer has no verdict;
 * - `settle`, no model at all: the verdict settles it, and its thread is still to be resolved.
 */
export function answerDue({ answer = null, replied = [] }) {
  if (!answer || answer.settled || replied.some((r) => timeOf(r.at) && timeOf(r.at) >= timeOf(answer.at))) return "answer";
  if (!answer.verdict) return "judge";
  return settling(answer) ? "settle" : "answer";
}

/** The answers the findings in `list` carry, as the replies.json the finding check reads (handoff.mjs parseReplies). */
export const repliesOf = (list) => JSON.stringify(list.map(({ answer: a }) => ({ id: a.id, body: a.body, ...(a.fixed ? { fixed: true } : {}), ...(a.test ? { test: a.test } : {}), ...(a.prBody ? { pr_body: true } : {}), ...(a.later ? { later: a.later } : {}) })));

/** The answers `replies` (handoff.mjs parseReplies) give `findings`, pushed as `head` at `at`: no verdict yet. */
export function newAnswers(replies, findings, { head, at }) {
  const byId = new Map(findings.map((f) => [String(f.id), f]));
  return replies.map((r) => {
    const f = byId.get(String(r.id));
    return { ...r, at, head, path: findingPath(f), line: f.line ?? f.original_line ?? null, verdict: null, evidence: "", settled: false };
  });
}

// What a person reads of a verdict (logic.mjs FINDING_OUTCOMES); none yet reads as still to be checked.
const SAID = { "fixed-test": "fixed, as its test shows", "fixed-verdict": "fixed", answered: "answered", deferred: "left to a later part", "not-fixed": "not settled" };
const oneLine = (s) => sanitize(s).replace(/\s+/g, " ").trim();
const quote = (s) => s.split("\n").map((l) => `> ${l}`.trimEnd()).join("\n");
/** Answer `a` as its summary shows it, its finding linked on the PR at `pullUrl`. */
function answerBlock({ body, url, head, ...record }, pullUrl) {
  const place = record.path ? `\`${oneLine(record.path).replace(/`/g, "'")}${record.line === null ? "" : `:${record.line}`}\`` : "the pull request";
  const anchor = isBodyFindingId(record.id) ? `pullrequestreview-${record.id.slice(1).split("-")[0]}` : `discussion_r${record.id}`;
  return `${recordLine("answer", record)}\n**[${place}](${pullUrl}#${anchor})**: ${SAID[record.verdict] ?? "answered, still to be checked"}.${record.evidence ? ` ${oneLine(record.evidence)}` : ""}\n\n${quote(body)}`;
}

/**
 * `a`'s block within one comment: past its room the test it names goes first (the reviewer judges it then), then the end
 * of its text, of its evidence and of its path, each only as far as it must. A cut always leaves less, so it ends.
 */
function fittedBlock(a, pullUrl) {
  let block = answerBlock(a, pullUrl);
  if (block.length <= PAGE_ROOM) return block;
  const { test, ...now } = a;
  block = answerBlock(now, pullUrl);
  for (const part of ["body", "evidence", "path"]) {
    const whole = now[part] ?? "";
    for (let keep = whole.length; keep > 0 && block.length > PAGE_ROOM; block = answerBlock(now, pullUrl)) {
      keep = Math.max(0, Math.floor((keep * PAGE_ROOM) / block.length) - 40);
      now[part] = `${whole.slice(0, keep)}\n\n(cut to fit)`;
    }
  }
  return block;
}

/** `blocks`, `{text, page}` each, in order over as few comments as hold them, none before the comment it is on (`page`). */
function paged(blocks) {
  const pages = [[]];
  let size = 0;
  for (const { text: b, page } of blocks) {
    while (pages.length < page || (size && size + b.length + 2 > PAGE_ROOM)) {
      pages.push([]);
      size = 0;
    }
    pages.at(-1).push(b);
    size += b.length + 2;
  }
  return pages;
}

/**
 * The comments to write, `{mark, body}` each, so the summaries among the PR's `comments` hold `answers`: each on the
 * summary of its `head`, in place of an earlier answer to its finding there. A comment that already reads so is left out. Of those already up the last comes first: an answer only ever moves
 * to a later comment, and is in both for a moment, never in none.
 */
export function answerWrites({ comments, issue, answers, pullUrl }) {
  const writes = [];
  for (const h of new Set(answers.map((a) => a.head))) {
    const there = comments.filter((c) => ownComment(c) && markOf(c)?.head === h && markOf(c).issue === Number(issue)).sort((a, b) => markOf(a).page - markOf(b).page);
    const kept = answersOf({ comments: there, trusted: () => true });
    const pageOf = new Map(there.flatMap((c) => answersIn(c).map((a) => [String(a.id), markOf(c).page])));
    for (const a of answers.filter((x) => x.head === h)) kept.set(String(a.id), a);
    const pages = paged([...kept].map(([id, a]) => ({ text: fittedBlock(a, pullUrl), page: pageOf.get(id) ?? 1 })));
    while (pages.length < Math.max(0, ...there.map((c) => markOf(c).page))) pages.push([]);
    const of = pages.map((blocks, i) => ({ mark: answersMark(issue, h, i + 1), body: [`Pendulum's answers to the review findings, on \`${h.slice(0, 7)}\`${i ? ", continued" : ""}.`, ...blocks].join("\n\n") }));
    const reads = new Set(there.map((c) => c.body.replace(/\r\n/g, "\n").trimEnd()));
    const due = of.filter((w) => !reads.has(`${w.mark}\n${w.body}`.trimEnd()));
    writes.push(...(there.length ? due.reverse() : due));
  }
  return writes;
}

/** Pendulum's newest answers on PR `prNumber`, by finding id (answersOf). */
export const readAnswers = (repo, prNumber, opts) => sameMoment(async () => answersOf({ comments: await listComments(repo, prNumber, opts), lineComments: await listReviewComments(repo, prNumber, opts) }));

/** Write `answers` to their summaries on PR `prNumber` (answerWrites). */
export const putAnswers = (repo, { prNumber, issue }, answers, opts) =>
  sameMoment(async () => {
    if (!answers.length) return;
    const comments = await listComments(repo, prNumber, opts);
    for (const w of answerWrites({ comments, issue, answers, pullUrl: `https://github.com/${repo.full}/pull/${prNumber}` })) await upsertComment(repo, prNumber, w.mark, w.body, opts);
  });

/**
 * Post a pass's replies (`text`, its replies.json) as answers with no verdict yet, pushed as `head`: only to `findings`
 * (the ones the pass was given), one each. Returns the findings answered, each with its `answer`.
 */
export async function postAnswers(repo, { prNumber, issue, head, text, findings }, opts) {
  await holdIfStopped();
  const answers = newAnswers(parseReplies(text, findings.map((f) => f.id)), findings, { head, at: `${new Date(githubNow()).toISOString().slice(0, 19)}Z` });
  await putAnswers(repo, { prNumber, issue }, answers, opts);
  return answers.map((answer) => ({ ...findings.find((f) => String(f.id) === String(answer.id)), answer }));
}
