// The review stage's readers and writers as steps (steps.mjs), driven with GitHub's data as plain values: nothing
// answers an HTTP request. Each step is answered from a map by its name, and every step taken is kept, in order.
import { answerWrites, newAnswers } from "../../scripts/lib/answers.mjs";
import { threadsOf } from "../../scripts/lib/github.mjs";
import { parseReplies } from "../../scripts/lib/handoff.mjs";
import { openFindings } from "../../scripts/lib/session.mjs";
import { drive } from "../../scripts/lib/steps.mjs";

/** GitHub's refusal of a read or write, as its client throws it. */
export const refusal = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

/** A step's name: what it reads, writes or checks. */
export const stepName = (s) => s.read ?? s.write ?? s.check;

/**
 * Drive `steps` (a generator) to its end, each step answered by `answers[name]`: a value, an Error (thrown in at that
 * step) or a function of the step (and the steps taken so far) giving either. A name not in `answers` answers undefined.
 * Returns {result, steps, names}.
 */
export async function runSteps(steps, answers = {}) {
  const taken = [];
  const result = await drive(steps, (s) => {
    taken.push(s);
    const a = answers[stepName(s)];
    const v = typeof a === "function" ? a(s, taken) : a;
    if (v instanceof Error) throw v;
    return v;
  });
  return { result, steps: taken, names: taken.map(stepName) };
}

/**
 * The open findings on a PR (session.mjs openFindings) for `reviewerLogin` with options `o` ({reviewIds, thirdParty,
 * decided}), from `w`: `lineComments`, `reviews` and `comments` as REST gives them, `threads` as GraphQL does (classified
 * by github.mjs threadsOf, as reviewThreads gives them to the reader), `unlisted` (whether the base's rules require
 * resolved conversations), `fail` (by step name, the refusal thrown in). Returns {result, steps, names}, and the
 * `answers` and `threads` it gave beside the findings.
 */
export async function findingsOf(w, reviewerLogin, o = {}) {
  const { result, ...took } = await runSteps(openFindings(reviewerLogin, o), {
    lineComments: w.fail?.lineComments ?? w.lineComments ?? [],
    reviews: w.fail?.reviews ?? w.reviews ?? [],
    threads: () => threadsOf(w.threads ?? [], { issue: 0, thirdParty: o.thirdParty ?? [], unlisted: true }),
    comments: w.comments ?? [],
  });
  return { ...took, ...result, result: result.open };
}

/**
 * GraphQL's review threads for REST `lineComments` (each root and its replies; GraphQL names a Bot without "[bot]"):
 * `reviews`, the PR's, for each root's review; `resolved`, the root ids whose threads are resolved.
 */
export function threadNodes(lineComments, { reviews = [], resolved = [] } = {}) {
  const author = (u) => ({ __typename: u?.type === "Bot" ? "Bot" : "User", login: String(u?.login ?? "").replace(/\[bot\]$/, ""), ...(Number.isInteger(u?.id) && u?.type !== "Bot" ? { databaseId: u.id } : {}) });
  const node = (c) => {
    const r = reviews.find((x) => x.id === c.pull_request_review_id);
    return { databaseId: c.id, body: c.body, authorAssociation: c.author_association || "NONE", author: author(c.user), pullRequestReview: r ? { body: r.body || "", authorAssociation: r.author_association || "NONE", author: author(r.user) } : null };
  };
  return lineComments
    .filter((c) => !c.in_reply_to_id)
    .map((c) => ({ id: `T${c.id}`, isResolved: resolved.includes(c.id), path: c.path, line: c.line, originalLine: c.original_line ?? c.line, comments: { nodes: [c, ...lineComments.filter((x) => x.in_reply_to_id === c.id)].map(node) } }));
}

/** A PR's `comments` once `writes` (answers.mjs answerWrites) went up, posted or edited as `user`, at `at`. */
export function written(comments, writes, { user, at = "2026-11-17T10:00:00Z" }) {
  const out = [...comments];
  for (const { mark, body } of writes) {
    const there = out.findIndex((c) => c.user.login === user.login && c.body.startsWith(mark));
    const c = { id: 50_000 + out.length, user, author_association: user.type === "Bot" ? "NONE" : "OWNER", created_at: at, html_url: `https://github.com/acme/app/pull/12#issuecomment-${50_000 + out.length}`, body: `${mark}\n${body}` };
    if (there < 0) out.push(c);
    else out[there] = { ...out[there], body: c.body };
  }
  return out;
}

/** `findings` that `text` (an answer pass's replies.json) answers, each with its `answer`, pushed as `head` at `at`. */
export function answeredBy(findings, text, { head = "f".repeat(40), at = "2026-11-17T10:00:00Z" } = {}) {
  const answers = new Map(newAnswers(parseReplies(text, findings.map((x) => x.id)), findings, { head, at }).map((a) => [String(a.id), a]));
  return findings.filter((x) => answers.has(String(x.id))).map((x) => ({ ...x, answer: answers.get(String(x.id)) }));
}

/** The PR's `comments` after the answers in `steps` (`{write: "answers"}`) went up on Objective 7, posted as `user`. */
export const afterAnswers = (comments, steps, user) =>
  steps.filter((s) => s.write === "answers").reduce((now, s) => written(now, answerWrites({ comments: now, issue: 7, answers: s.answers, pullUrl: "https://github.com/acme/app/pull/12" }), { user }), comments);

/**
 * The PR comments that hold Pendulum's answers `text` (an answer pass's replies.json) to the findings `ids` of Objective 7,
 * pushed as `head` at `at` and posted as `user`, over the PR's `comments`.
 */
export function summaryOf(text, ids, { user, comments = [], ...pushed }) {
  const answers = answeredBy(ids.map((id) => ({ id })), text, pushed).map((x) => x.answer);
  return afterAnswers(comments, [{ write: "answers", answers }], user);
}
