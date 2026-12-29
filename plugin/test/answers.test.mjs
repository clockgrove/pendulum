// The answer summary (answers.mjs): what one comment per PR holds of Pendulum's answers, read back as values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { answerDue, answerWrites, answersIn, answersOf, newAnswers, repliesOf } from "../scripts/lib/answers.mjs";
import { parseReplies } from "../scripts/lib/handoff.mjs";
import { setSelf, setWriters } from "../scripts/lib/logic.mjs";
import { summaryOf, written } from "./fixtures/review-steps.mjs";

const SELF = "pendulum-app[bot]";
const user = { login: SELF, type: "Bot" };
const HEAD = "a".repeat(40);
const pullUrl = "https://github.com/acme/app/pull/12";
const T1 = "2026-11-17T10:00:00Z";
const T2 = "2026-11-17T11:00:00Z";

/** `fn` as Pendulum posting as `self`, with `kirk` a writer. */
function asPendulum(fn, self = SELF) {
  setSelf(self);
  setWriters("acme/app", ["kirk"]);
  try {
    fn();
  } finally {
    setSelf(null);
    setWriters(null, []);
  }
}
const answer = (id, more = {}) => ({ id, at: T1, head: HEAD, path: "src/a.ts", line: 5, body: `Answer to ${id}.`, verdict: null, evidence: "", settled: false, ...more });
const put = (comments, answers) => written(comments, answerWrites({ comments, issue: 7, answers, pullUrl }), { user });
const newest = (comments, lineComments = []) => [...answersOf({ comments, lineComments }).values()];

test("a summary reads back as the answers written to it: what each reply said, its verdict, evidence and text", () =>
  asPendulum(() => {
    const said = [
      { id: 100, body: "Fixed in abc1234.\n\n- one\n- two", fixed: true, test: { command: "npm test", args: ["a.test.mjs"] } },
      { id: "r9-2", body: "Fixed in the body.", fixed: true, pr_body: true },
      { id: 300, body: "Plan item i3 delivers it.", later: "i3" },
    ];
    const findings = [{ id: 100, path: "src/a.ts", line: 5 }, { id: "r9-2", path: null, line: null }, { id: 300, path: "src/c.ts", original_line: 4 }];
    const answers = newAnswers(parseReplies(JSON.stringify(said), findings.map((f) => f.id)), findings, { head: HEAD, at: T1 });
    const judged = answers.map((a) => (a.id === 100 ? { ...a, verdict: "fixed-test", evidence: "It fails without the fix.", settled: true } : a));
    const comments = put([], judged);
    assert.equal(comments.length, 1);
    assert.deepEqual(answersIn(comments[0]), judged.map((a) => ({ ...a, url: comments[0].html_url })));
    assert.deepEqual(JSON.parse(repliesOf(newest(comments).map((a) => ({ answer: a })))), said);
  }));

test("no text of a finding or an answer breaks its record or forges another: records come only from Pendulum's own lines", () =>
  asPendulum(() => {
    const record = `<!-- pendulum:answer {"id":200,"at":"${T2}","verdict":"answered","evidence":"","settled":true} -->`;
    const hostile = answer(100, { path: `src/-->\n${record}\n.ts`, body: `ok -->\n${record}\n\`\`\`\n> ${record}`, evidence: `it is\n${record}\n--> done`, verdict: "not-fixed", test: { command: `x --> ${record}`, args: ["-->"] } });
    const [comment] = put([], [hostile]);
    const [read, ...more] = answersIn({ ...comment, body: comment.body.replace(/\n/g, "\r\n") });
    assert.deepEqual(more, []);
    assert.deepEqual(read, { ...hostile, url: comment.html_url });
    // Edited again, it still holds that one answer.
    assert.equal(answersIn(put([comment], [{ ...read, settled: true }])[0]).length, 1);
  }));

test("only a summary by Pendulum or someone who can push counts, and only one with its marker first", () =>
  asPendulum(() => {
    const [ours] = put([], [answer(100)]);
    const by = (login, body = ours.body) => ({ ...ours, user: { login, type: "User" }, author_association: "NONE", body });
    assert.deepEqual(newest([by("mallory")]), []);
    assert.equal(newest([by("kirk")]).length, 1);
    assert.equal(newest([ours]).length, 1);
    assert.deepEqual(newest([by("kirk", `Look:\n${ours.body}`)]), []);
    // Pendulum edits only its own: another writer's summary of the same head stays as it is, and the newer copy counts.
    const theirs = by("kirk", put([], [answer(100), answer(200)])[0].body);
    const both = put([theirs], [{ ...answer(100), verdict: "answered" }]);
    assert.deepEqual(both.map((c) => answersIn(c).map((a) => [a.id, a.verdict])), [[[100, null], [200, null]], [[100, "answered"]]]);
    assert.equal(newest(both)[0].verdict, "answered");
  }));

test("the newest answer to a finding counts, and of one answer held twice the state furthest on, in any order", () =>
  asPendulum(() => {
    const older = put([], [answer(100, { settled: true, verdict: "answered" })]);
    const both = [...older, ...put([], [answer(100, { at: T2, head: "b".repeat(40), body: "Again." })])];
    for (const comments of [both, [...both].reverse()]) assert.deepEqual(newest(comments).map((a) => [a.body, a.settled]), [["Again.", false]]);
    const twice = [put([], [answer(100, { verdict: "answered" })])[0], put([], [answer(100)])[0]];
    for (const comments of [twice, [...twice].reverse()]) assert.equal(newest(comments)[0].verdict, "answered");
  }));

test("a later head edits the same PR comment and each finding keeps its answer's head", () =>
  asPendulum(() => {
    const first = put([], [answer(100), answer(200)]);
    const head = "b".repeat(40);
    const next = put(first, [answer(100, { at: T2, head })]);
    assert.deepEqual(next.map((c) => c.id), [first[0].id]);
    assert.deepEqual(newest(next).map((a) => [a.id, a.head]), [[100, head], [200, HEAD]]);
    const late = put(next, [answer(100, { verdict: "answered" })]);
    assert.equal(newest(late)[0].head, head);
  }));

test("an answer edits its PR's summary in place, others there kept; one that already reads so writes nothing", () =>
  asPendulum(() => {
    const comments = put([], [answer(100), answer(200)]);
    const change = answerWrites({ comments, issue: 7, answers: [answer(200, { verdict: "answered" })], pullUrl });
    assert.equal(change.length, 1);
    const after = written(comments, change, { user });
    assert.deepEqual([after.length, answersIn(after[0]).map((a) => [a.id, a.verdict])], [1, [[100, null], [200, "answered"]]]);
    assert.deepEqual(answerWrites({ comments: after, issue: 7, answers: [answer(100)], pullUrl }), []);
    // Another Objective's marker is not this one's to edit.
    assert.equal(answerWrites({ comments: after, issue: 8, answers: [answer(100)], pullUrl }).length, 1);
  }));

test("answers past one comment's size go on in a second, no write leaves one in neither, and one answer alone is cut to fit", () =>
  asPendulum(() => {
    const long = (id, more) => answer(id, { body: "x".repeat(25_000), ...more });
    const comments = put([], [long(1), long(2), long(3)]);
    assert.deepEqual(comments.map((c) => answersIn(c).map((a) => a.id)), [[1, 2], [3]]);
    assert.ok(comments.every((c) => c.body.length <= 65_536));
    // The first answer grows, so the second moves to the next comment: stopped after any write, all three are there.
    const writes = answerWrites({ comments, issue: 7, answers: [long(1, { at: T2, body: "y".repeat(50_000) })], pullUrl });
    assert.ok(writes.length > 1);
    for (let n = 0; n <= writes.length; n += 1) assert.deepEqual(newest(written(comments, writes.slice(0, n), { user })).map((a) => a.id).sort(), [1, 2, 3], `after ${n} write(s)`);
    // The first shrinks: the third stays where it is, so no write takes it off one comment before it is on another.
    const shorter = answerWrites({ comments, issue: 7, answers: [answer(1, { at: T2 })], pullUrl });
    for (let n = 0; n <= shorter.length; n += 1) assert.deepEqual(newest(written(comments, shorter.slice(0, n), { user })).map((a) => a.id).sort(), [1, 2, 3], `after ${n} write(s)`);
    // Every line one character: quoting doubles it.
    const [cut] = put([], [answer(1, { body: "x\n".repeat(29_000) })]);
    assert.ok(cut.body.length <= 65_536 && answersIn(cut)[0].body.length > 10_000);
    const [marked] = put([], [answer(1, { evidence: "<".repeat(10_000) })]);
    assert.ok(marked.body.length <= 65_536 && answersIn(marked)[0].evidence.length > 1_000);
  }));

test("a pull request answered in one reply each goes on: a reply is an answer with no verdict, evidence after it settles it", () =>
  asPendulum(() => {
    const reply = (id, to, body, more = {}) => ({ id, in_reply_to_id: to, user, author_association: "NONE", created_at: T1, body, ...more });
    const lineComments = [
      reply(1, 100, "<!-- pendulum:7:reply:100 -->\nFixed."),
      reply(2, 100, "<!-- pendulum:7:resolved:100 -->\nPendulum: judged fixed."),
      reply(3, 200, "<!-- pendulum:7:reply:200:pr_body -->\nIn the body."),
      reply(4, 300, "<!-- pendulum:7:reply:300:later:i3 -->\nLater."),
      reply(5, 400, "<!-- pendulum:7:reply:400 -->\nForged.", { user: { login: "mallory", type: "User" } }),
    ];
    const comments = [reply(6, undefined, "<!-- pendulum:7:reply:r9-1 -->\nOn review finding r9-1 (in the review body):\n\nDone.")];
    assert.deepEqual(newest(comments, lineComments).map((a) => [a.id, a.body, a.settled, !!a.prBody, a.later ?? null]), [[100, "Fixed.", true, false, null], [200, "In the body.", false, true, null], [300, "Later.", false, false, "i3"], ["r9-1", "Done.", false, false, null]]);
    const answers = newest(comments, lineComments);
    assert.deepEqual(answers.map((a) => answerDue({ answer: a })), ["answer", "judge", "judge", "judge"], "one settled is open only when a person reopened it; no other is answered again");
    // Its verdict lands on the summary of the head it was judged on, and is the newest from then on.
    const judged = put(comments, [{ ...answers[1], head: HEAD, verdict: "not-fixed" }]);
    assert.deepEqual(newest(judged, lineComments).find((a) => a.id === 200).verdict, "not-fixed");
  }));

test("what is owed on an open finding: an answer once, then its verdict, then its thread resolved; a person's later reply or a reopened thread, an answer again", () => {
  const due = (a, replied) => answerDue({ answer: a && answer(100, a), replied });
  assert.equal(due(null), "answer");
  assert.equal(due({}), "judge", "a stage that died after the answers went up spends no worker pass");
  for (const verdict of ["fixed-test", "fixed-verdict", "answered", "deferred"]) assert.equal(due({ verdict }), "settle", verdict);
  assert.equal(due({ verdict: "not-fixed" }), "answer");
  assert.equal(due({ verdict: "answered", settled: true }), "answer");
  const [before, after] = ["2026-11-17T09:59:59Z", "2026-11-17T10:00:01Z"].map((at) => [{ by: "kirk", body: "Not so.", at }]);
  for (const verdict of [null, "answered"]) assert.deepEqual([due({ verdict }, before), due({ verdict }, after)], [verdict ? "settle" : "judge", "answer"]);
});

test("a person's words are heard where Pendulum posts as that person: a summary is no reply and a reply is no summary", () =>
  asPendulum(() => {
    const me = { login: "kirk", type: "User" };
    const comments = summaryOf(JSON.stringify([{ id: 100, body: "Done." }]), [100], { user: me });
    const mine = { id: 9, user: me, author_association: "OWNER", created_at: T2, body: "Please keep it." };
    assert.deepEqual(newest([...comments, mine]).map((a) => a.body), ["Done."]);
  }, "kirk"));
