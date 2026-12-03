// The review stage's readers and writers as steps (steps.mjs), driven with GitHub's data as plain values: nothing
// answers an HTTP request. Each step is answered from a map by its name, and every step taken is kept, in order.
import { threadsOf } from "../../scripts/lib/github.mjs";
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
 * resolved conversations), `fail` (by step name, the refusal thrown in). Returns {result, steps, names}.
 */
export function findingsOf(w, reviewerLogin, o = {}) {
  return runSteps(openFindings(reviewerLogin, o), {
    lineComments: w.fail?.lineComments ?? w.lineComments ?? [],
    reviews: w.fail?.reviews ?? w.reviews ?? [],
    threads: () => threadsOf(w.threads ?? [], { issue: 0, thirdParty: o.thirdParty ?? [], unlisted: true }),
    unlisted: w.unlisted ?? false,
    comments: w.comments ?? [],
  });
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
