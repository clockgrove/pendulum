// A Question answered by marking its PR ready (#339): the Question comment says "answer, then mark the PR ready", and
// on the local route that mark starts the review too, as the Action's ready_for_review event does: serve's tick takes a
// Question's PR out of draft as a review (local.mjs pendingReview), and the review reads the state as the person's
// ready mark. A Question whose PR GitHub will not draft Blocks instead (session.mjs undraftedBlock).
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedLine, undraftedBlock } from "../scripts/lib/session.mjs";
import { blockMarker } from "../scripts/lib/logic.mjs";
import { DRAFT_REMOVAL_UNREAD, draftActivationHold } from "../scripts/lib/stop.mjs";
import { pendingReview, readyAfter, readyIssue } from "../scripts/local.mjs";
import { inOrder, stepsOf } from "./fixtures/steps.mjs";

const OBJ = "pendulum:objective";
const issue = (labels, number) => ({ number, state: "open", labels: labels.map((name) => ({ name })), body: "", updated_at: "2026-11-15T09:00:00Z", user: { login: "maintainer" } });
const pull = (n, { draft = false, labels = [] } = {}) => ({ number: n * 10, state: "open", draft, head: { ref: `pendulum/${n}` }, labels: labels.map((name) => ({ name })) });
const labeled = (name, at) => ({ event: "labeled", label: { name }, created_at: at });
const ready = (at, login = "maintainer") => ({ event: "ready_for_review", actor: { login, type: "User" }, created_at: at });
const maintainer = async (actor) => actor?.login === "maintainer";

/** serve's pendingReview of `pr` (the Question `asked`, or null) with GitHub's timelines by number and no claim. */
const pending = (pr, asked, timelines) =>
  stepsOf(pendingReview(pr, asked, { label: OBJ, env: { PENDULUM_LOCAL_ALL: "1" }, trusted: { hold: maintainer, go: maintainer } }), inOrder({ timeline: (s) => timelines[s.number] ?? [], claim: null }, (s) => s.read));

test("serve reviews a Question's PR a person marked ready, as the Action's ready_for_review event does", async () => {
  const Q = [labeled("pendulum:question", "2026-11-15T10:00:00Z")];
  // Out of draft, then drafted by the Question and marked ready again after it.
  const marked = await pending(pull(7), issue([OBJ, "pendulum:question"], 7), { 7: Q, 70: [ready("2026-11-15T09:00:00Z"), { event: "convert_to_draft", created_at: "2026-11-15T09:59:59Z" }, ready("2026-11-15T10:04:00Z")] });
  assert.deepEqual(marked.value, { issue: 7, pr: 70, labels: issue([OBJ, "pendulum:question"], 7).labels, updatedAt: "2026-11-15T09:00:00Z" });
  // A Question whose PR GitHub kept out of draft: its only ready mark is from before the Question.
  assert.equal((await pending(pull(8), issue([OBJ, "pendulum:question"], 8), { 8: Q, 80: [ready("2026-11-15T09:00:00Z")] })).value, null);
  assert.equal(readyAfter([ready("2026-11-15T10:00:00Z")], "2026-11-15T10:00:00Z"), false, "a mark in the Question's second is not after it");
  assert.equal(readyAfter([ready("2026-11-15T10:04:00Z")], null), false, "no Question: no answer");
  // In review (not a Question, no review label on its PR): nothing to review, nothing read.
  const inReview = await pending(pull(9), null, {});
  assert.deepEqual([inReview.value, inReview.asked], [null, []]);
  assert.equal(readyIssue(pull(6, { draft: true })), 0, "a draft PR is no ready mark");
  assert.equal(readyIssue(pull(6, { labels: ["pendulum:review"] })), 0, "a PR labelled for review is the review label's");
  assert.equal(readyIssue({ ...pull(6), state: "closed" }), 0);
  assert.equal(readyIssue(pull(6)), 6);
});

test("serve waits when a ready PR's Objective timeline still shows Draft held", async () => {
  const events = [labeled("pendulum:question", "2026-11-15T10:00:00Z"), labeled("pendulum:draft", "2026-11-15T10:01:00Z")];
  assert.equal(await draftActivationHold(events, 7, OBJ, maintainer), DRAFT_REMOVAL_UNREAD);
  const held = await pending(pull(7), issue([OBJ, "pendulum:question"], 7), { 7: events, 70: [ready("2026-11-15T10:02:00Z")] });
  assert.equal(held.value, null);
  assert.deepEqual(held.asked, [{ read: "timeline", number: 7 }], "held at the Objective's timeline: no ready mark or claim read");
  // A PR labelled for review (no Question) is held the same way, by the Draft fence alone.
  const review = (events) => stepsOf(pendingReview(pull(7, { labels: ["pendulum:review"] }), null, { label: OBJ, env: { PENDULUM_LOCAL_ALL: "1" }, trusted: { hold: maintainer, go: maintainer } }), inOrder({ issue: issue([OBJ, "pendulum:in-review"], 7), timeline: [events], claim: null }, (s) => s.read));
  assert.equal((await review([labeled("pendulum:draft", "2026-11-15T10:01:00Z")])).value, null);
  assert.equal((await review([])).value?.issue, 7);
});

test("a Question whose PR GitHub will not draft Blocks once, naming it, rather than leaving a ready PR serve would ask again each tick", () => {
  const pr = { number: 70 };
  const block = undraftedBlock(pr, new Error("graphql: Resource not accessible by integration"), "question: which name?");
  assert.equal(block.reason, "PR #70 could not be made a draft for its Question (graphql: Resource not accessible by integration), so the Question is not asked; the question was: which name?");
  assert.match(undraftedBlock(pr, Object.assign(new Error("Forbidden"), { status: 403 }), "which name?").reason, /\(HTTP 403\)/);
  assert.match(undraftedBlock(pr, Object.assign(new Error("socket hang up"), { transport: true }), "which name?").reason, /\(network\)/);
  // The Block names no PR, so its notice never says the PR is a draft.
  const notice = `${blockedLine({ issue: 7, pr: null, stage: "review", ...block, cause: "pendulum" })}\n${blockMarker("pendulum")}`;
  assert.match(notice, /^Blocked \(review\): PR #70 could not be made a draft/);
  assert.match(notice, /Fix by letting Pendulum's token convert PR #70 to a draft, or by making it one by hand/);
  assert.match(notice, /"cause":"pendulum"/);
  assert.ok(!/was delivered|is a draft/.test(notice), "the notice never says the PR is a draft");
});
