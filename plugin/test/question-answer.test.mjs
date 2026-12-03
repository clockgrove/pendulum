// A Question asked on the issue (no PR, or the plan-time Question) says "answer in a comment on the issue" (#344). On
// every route a trusted answer there puts it back in the queue at the next tick: the dispatcher's answered pass
// (dispatch.mjs answerSteps), which only the sandbox route ran. Which form a Question has is the one decision applyExit
// makes (logic.mjs questionForm): its notice's text and marker, and so whether a comment alone resumes it. Whether the
// answer gives a decision is the answer check's (answer-check.mjs judgeAnswer), on a decider given here; who may give a
// label's go is labelVouches' (stop.mjs), and the newest go decides (requeuedIn). GitHub's data is given as plain values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answerSteps, refusalNote, requeueWait, stopStep } from "../scripts/dispatch.mjs";
import { launchTrust } from "../scripts/launch.mjs";
import { pendingReview } from "../scripts/local.mjs";
import { readyOwnerSteps, workOwnsBranch } from "../scripts/review.mjs";
import { DRAFT_LABEL } from "../scripts/lib/activation.mjs";
import { answeredMarker, judgeAnswer, openAnswerCheck, questionResumedAt, unansweredMarker, unansweredNotice } from "../scripts/lib/answer-check.mjs";
import { decisionSpendText, decisionsWriteSteps } from "../scripts/lib/decision-spend.mjs";
import { localSpendOf } from "../scripts/lib/github.mjs";
import { stopHold } from "../scripts/lib/local.mjs";
import { decisionSpendEntries, launchDecision, launchEvent, maintainerDecisions, questionMarker, setMaintainers, setSelf, setVerified, setWriters } from "../scripts/lib/logic.mjs";
import { startsOf } from "../scripts/lib/objective-trust.mjs";
import { decisionWriter } from "../scripts/lib/session.mjs";
import { DRAFT_REMOVAL_UNREAD, STOP_GRACE_MS, goNoted, goTrust, labelVouches, refusedMarker, requeuedIn } from "../scripts/lib/stop.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

const BOT = { login: "pendulum-app[bot]", type: "Bot" };
const PERSON = { login: "maintainer", type: "User" };
const STRANGER = { login: "passer-by", type: "User" };
// GitHub lets anyone with triage access, and an App installed with issue write, apply labels: neither can push.
const TRIAGER = { login: "triager", type: "User" };
const APP = { login: "helper-app[bot]", type: "Bot" };
// A writer GitHub's collaborators list does not name (org-derived access): only a permission read shows it.
const UNLISTED = { login: "org-owner", type: "User" };
// A maintainer the workflow pins by id (PENDULUM_MAINTAINERS `pinned#4242`), whose permission reads as read.
const PINNED = { login: "pinned", id: 4242, type: "User" };
const REPO = { owner: "acme", name: "app", full: "acme/app" };
const OBJ = "pendulum:objective";
// What GitHub reads as each login's permission (anyone else: read). The App's says write: its type alone refuses it.
const PERMISSIONS = { [PERSON.login]: "write", [TRIAGER.login]: "triage", [APP.login]: "write", [UNLISTED.login]: "admin" };
/** The go check (stop.mjs labelTrust) on GitHub's permissions above. */
const vouch = async (actor) => labelVouches(actor, PERMISSIONS[actor?.login] ?? "read");

const T0 = Date.parse("2026-11-15T10:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
let ids = 0;
const comment = (user, body, s) => ({ id: (ids += 1), user, body, created_at: at(s), updated_at: at(s) });
const ev = (event, name, s, actor, more = {}) => ({ event, label: { name }, actor, created_at: at(s), ...more });
/** Pendulum's issue-form Question notice on #n, `s` seconds in. */
const notice = (n, s, form = "issue") => comment(BOT, `${questionMarker(n, { stage: "work", runId: "1", form })}\nQuestion (work): which one?`, s);
/** The writers' decisions among `comments` (session.mjs objectiveDecisions: maintainerDecisions, kept for who can push). */
const decisionsOf = (comments) => {
  const candidates = maintainerDecisions(comments);
  return candidates.filter((d) => decisionWriter(d.author, candidates));
};
const repo = () => {
  setWriters(REPO.full, [PERSON.login]);
  setVerified(REPO.full, STRANGER.login, false);
};

/** The answered pass on Question #7 (asked at 0 s): `pr` its PR (null: none), `comments` its issue's. */
const answerOf = (comments, { pr = null, sandbox = false, held = false, state = "Question" } = {}) =>
  stepsOf(answerSteps({ issue: 7, state, held, sandbox, now: T0 + 3600_000 }), inOrder({ asked: at(0), pr, comments: [comments], decisions: [decisionsOf(comments)] }, (s) => s.read));

test("Actions without a sandbox: a maintainer's comment after an issue Question requeues it at the next tick; Pendulum's own, a stranger's or an earlier one does not", async () => {
  repo();
  setSelf(BOT.login);
  try {
    const before = [comment(PERSON, "an earlier thought, before the Question", -2400), notice(7, 0), comment(STRANGER, "use the second one", 60), comment(BOT, "<!-- pendulum:7:progress:1 -->\nPendulum's progress", 61)];
    const none = await answerOf(before);
    assert.equal(none.value, null, "no trusted answer since the Question");
    assert.deepEqual(none.asked.map((s) => s.read), ["asked", "pr", "decisions"], "no PR: no comments read for its form");
    const answered = [...before, comment(PERSON, "use the second one", 120)];
    const r = await answerOf(answered);
    assert.equal(r.value.asked, at(0));
    assert.equal(r.value.decisions.at(-1).body, "use the second one", "the maintainer's, after the Question, for the screen");
    // A Question its PR asks waits for the PR's ready mark; one the PR's notice says was asked on the issue does not.
    const pr = { number: 70 };
    const onPr = await answerOf([notice(7, 0, "pr"), comment(PERSON, "use the second one", 120)], { pr });
    assert.deepEqual([onPr.value, onPr.asked.map((s) => s.read)], [null, ["asked", "pr", "comments"]]);
    assert.ok((await answerOf([notice(7, 0, "issue"), comment(PERSON, "use the second one", 120)], { pr })).value.decisions.length);
    // A PR that could not be read is unread off the sandbox route, and no PR on it.
    const unread = await stepsOf(answerSteps({ issue: 7, state: "Question" }), inOrder({ asked: at(0), pr: refusal(502) }, (s) => s.read));
    assert.deepEqual(unread.value, { retry: "PR" });
  } finally {
    setSelf(null);
  }
});

test("local loop: Pendulum's own comments, posted as the person's login, never answer; the person's answer releases the stop and requeues it", async () => {
  repo();
  setSelf(PERSON.login);
  try {
    const own = [notice(7, 0), comment(PERSON, "<!-- pendulum:7:progress:1 -->\nPendulum's progress, as the person's login", 60)];
    assert.deepEqual(decisionsOf(own), [], "a marked comment is Pendulum's, whoever's login posted it");
    assert.equal((await answerOf(own)).value, null);
    const answered = [...own, comment(PERSON, "use the second one", 120)];
    const reviewing = await answerOf(answered, { held: true });
    assert.deepEqual([reviewing.value, reviewing.asked], [null, []], "a stage of it running on this box decides first, with no read");
    assert.ok((await answerOf(answered)).value.decisions.length, "answered");
    assert.equal(stopStep({ listed: true, cleared: true, state: "Queued" }), "release", "the loop's stop is released by the answer");
    assert.equal(stopStep({ listed: true, cleared: false, state: "Question" }), null, "and held while it is unanswered");
  } finally {
    setSelf(null);
  }
});

test("review: a person's ready mark while the Objective is Queued or Running starts no review; a Question's, an In-review one's or Pendulum's own does", () => {
  const issue = (...labels) => ({ number: 7, labels: [OBJ, ...labels].map((name) => ({ name })) });
  const ready = { action: "ready_for_review", sender: PERSON };
  assert.match(workOwnsBranch({ ...ready, issue: issue("pendulum:running") }), /Running: its work stage owns pendulum\/7/);
  assert.match(workOwnsBranch({ ...ready, issue: issue() }), /Queued/);
  assert.equal(workOwnsBranch({ ...ready, issue: issue("pendulum:question") }), null, "the answer to a Question");
  assert.equal(workOwnsBranch({ ...ready, issue: issue("pendulum:in-review") }), null);
  assert.equal(workOwnsBranch({ action: "ready_for_review", sender: BOT, issue: issue("pendulum:running") }), null, "Pendulum's own mark");
  assert.equal(workOwnsBranch({ action: null, issue: issue("pendulum:running") }), null, "the review label the worker applies while it is still Running");
});

// The answer check (#398): whether the writer comments since a Question give a decision on it is a decision call, on a
// decider given here (`verdicts` by comment text), each call's input kept.
const NO = { verdict: "no_decision", confidence: 0.92 };
const YES = { verdict: "decision", confidence: 0.9 };
function deciding(verdicts) {
  const calls = [];
  const check = openAnswerCheck({
    decider: {
      name: "fake",
      decide: async (input, question) => {
        calls.push({ input, question });
        for (const [text, v] of Object.entries(verdicts)) if (input.includes(text)) return v;
        return YES;
      },
    },
  });
  return { calls, check };
}

test("dispatcher with an AI Gateway key: a comment that gives no decision keeps the Question open, said once; a decision requeues it and is recorded", async () => {
  repo();
  setSelf(BOT.login);
  try {
    const { calls, check } = deciding({ "use the second one": YES, "back tomorrow": NO });
    const comments = [notice(7, 0), comment(PERSON, "thanks, I'll look at this when I'm back tomorrow", 60)];
    const judge = (list) => judgeAnswer({ check, repo: REPO, issue: 7, comments: list, decisions: decisionsOf(list), since: at(0) });
    const held = await judge(comments);
    assert.equal(held.resume, false, "no decision: the Question stays open");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].question.name, "question_answered");
    assert.match(calls[0].input, /Question \(work\): which one\?/, "given the Question as Pendulum's notice asked it");
    assert.match(calls[0].input, /back tomorrow/, "and the comment");
    assert.match(unansweredNotice(held.open), /does not give a decision on the Question/);

    // Its notice on the issue: the comment it judged is not asked about again.
    const said = [...comments, comment(BOT, `${unansweredMarker(7, held.open)}\n${unansweredNotice(held.open)}`, 61)];
    const again = await judge(said);
    assert.deepEqual([again.resume, again.judged, calls.length], [false, true, 1], "a comment judged once is not asked about again");

    const answered = [...said, comment(PERSON, "use the second one", 120)];
    const r = await judge(answered);
    assert.equal(r.resume, true, "a decision resumes the work");
    assert.equal(calls.length, 2);
    assert.match(calls[1].input, /Comment 1 of 2[^]*back tomorrow[^]*Comment 2 of 2[^]*use the second one/, "each writer comment since the Question, oldest first");
    // Its record: the work stage it resumes finds it and asks nothing.
    const recorded = [...answered, comment(BOT, `${answeredMarker(7, r.answered.key)}\nThe comment gives a decision`, 121)];
    const stage = await judge(recorded);
    assert.deepEqual([stage.resume, stage.judged, calls.length], [true, true, 2], "no second call for the same comment");
  } finally {
    setSelf(null);
  }
});

test("#479 dispatcher: an answer check's gateway call outside any stage is carried by the notice or record it writes, where daily_usd reads it; one the gateway gives no cost for is unknown", () => {
  repo();
  setSelf(BOT.login);
  try {
    const today = "2026-11-15";
    const known = decisionSpendText([{ date: today, calls: 1, usd: 0.0031 }]);
    assert.deepEqual(decisionSpendEntries(`Question still open${known}`), [{ date: today, calls: 1, usd: 0.0031 }], "the unanswered notice carries the call");
    const unknown = decisionSpendText([{ date: today, calls: 1, usd: 0, usdUnknown: 1, usdUnknownWhy: ["decision-no-cost"] }]);
    assert.deepEqual(decisionSpendEntries(unknown), [{ date: today, calls: 1, usd: 0, usdUnknown: 1, usdUnknownWhy: ["decision-no-cost"] }], "its line says why (#565)");
    assert.equal(decisionSpendText([]), "", "no calls: nothing carried");
    const record = (user, text) => ({ ...comment(user, `<!-- pendulum:47:question:unanswered:x.1:issue -->\nQuestion still open${text}`, 60), updated_at: `${today}T10:01:00Z` });
    const spent = localSpendOf([record(BOT, known), record(BOT, unknown)], today);
    assert.ok(Math.abs(spent.usd - 0.0031) < 1e-9);
    assert.equal(spent.unknown, 1);
    assert.deepEqual(spent.byBilling, { api: 0.0031 }, "billed to the gateway key: `api`");
    // A stranger's paste of a decision-spend line counts nothing.
    const pasted = { ...comment(STRANGER, `<!-- pendulum:48:decisions:dispatcher -->\n<!-- pendulum:decision-spend {"date":"${today}","calls":1,"usd":100} -->`, 60), updated_at: `${today}T10:01:00Z` };
    assert.equal(localSpendOf([pasted], today).usd, 0);
  } finally {
    setSelf(null);
  }
});

test("#479 a decisions comment's write: one gone by the write (PATCH 404) is posted again; a write that landed but lost its answer is not added twice", async () => {
  const today = "2026-11-15";
  const mark = "<!-- pendulum:50:decisions:serve -->";
  const held = { id: 1, user: PERSON, body: `${mark}\n<!-- pendulum:decision-spend {"date":"${today}","calls":1,"usd":0.001} -->` };
  const write = (answers) => stepsOf(decisionsWriteSteps({ issue: 50, role: "serve", days: [{ date: today, calls: 1, usd: 0.002 }] }), inOrder(answers, (s) => s.read ?? s.write));
  const kinds = (r) => r.asked.map((s) => s.read ?? s.write);
  setSelf(PERSON.login);
  try {
    // Gone between the read and the write: posted again with the days the read held.
    const gone = await write({ comments: [[held]], edit: refusal(404), post: {} });
    assert.deepEqual(kinds(gone), ["comments", "edit", "post"]);
    const posted = gone.asked.at(-1).body;
    assert.ok(posted.startsWith(`${mark}\n`));
    assert.deepEqual(decisionSpendEntries(posted), [{ date: today, calls: 2, usd: 0.003 }]);
    // The edit lands, then its answer is lost (a 502): a fresh read shows the body sent, so it is not tried again.
    let sent = null;
    const lost = await write({ comments: [[held], () => [{ ...held, body: sent }]], edit: (s) => ((sent = s.body), Promise.reject(refusal(502))) });
    assert.deepEqual([kinds(lost), lost.error], [["comments", "edit", "comments"], undefined], "added once");
    // An edit that did not land is tried once more from a fresh read; a second failure is the caller's to book again.
    const flaky = await write({ comments: [[held]], edit: [refusal(502), {}] });
    assert.deepEqual([kinds(flaky), flaky.error], [["comments", "edit", "comments", "comments", "edit"], undefined]);
    assert.equal((await write({ comments: [[held]], edit: refusal(502) })).error.status, 502);
    // Only Pendulum's own comment is its to edit: a stranger's with the marker is not.
    const theirs = await write({ comments: [[{ ...held, user: STRANGER }]], post: {} });
    assert.deepEqual(kinds(theirs), ["comments", "post"]);
  } finally {
    setSelf(null);
  }
});

test("work stage judges a new answer once and skips judging after explicit activation, relaunch, or send-back", async () => {
  repo();
  const asked = [ev("labeled", OBJ, -1200, PERSON), ev("labeled", "pendulum:question", 0, BOT)];
  const since = (events) => questionResumedAt(events, { objectiveLabel: OBJ, trusted: vouch });
  assert.equal(await since(asked), at(0), "the stint resumes the Question");
  // A person re-applying the label is a go; a send-back's stage follows an In review; a trusted Draft removal: none resumes a Question.
  assert.equal(await since([...asked, ev("unlabeled", OBJ, 60, PERSON), ev("labeled", OBJ, 61, PERSON)]), null);
  assert.equal(await since([...asked, ev("labeled", "pendulum:in-review", 60, BOT)]), null);
  assert.equal(await since([...asked, ev("labeled", DRAFT_LABEL, 60, PERSON), ev("unlabeled", DRAFT_LABEL, 61, PERSON)]), null, "trusted Draft removal resumes without judging the comment");
  assert.equal(await since([...asked, ev("unlabeled", OBJ, 60, TRIAGER), ev("labeled", OBJ, 61, TRIAGER)]), at(0), "a triager's re-apply is no go");

  setSelf(BOT.login);
  try {
    const comments = [notice(7, 0), comment(PERSON, "busy this week", 60)];
    const judge = (check) => judgeAnswer({ check, repo: REPO, issue: 7, comments, decisions: decisionsOf(comments), since: at(0) });
    // No decider (an Actions dispatch job has no key; `decision_route` off): a writer's comment resumes it, nothing asked.
    const off = await judge({ off: "route-off", judge: null });
    assert.deepEqual([off.resume, off.why], [true, "answer check off (route-off): a writer's comment resumes the Question"]);
    const { calls, check } = deciding({ busy: NO });
    const open = await judge(check);
    assert.deepEqual([open.resume, calls.length], [false, 1], "the stage ends with a Question");
    assert.ok(stopHold({ exit: "question" }), "which a local loop holds for an answer");
  } finally {
    setSelf(null);
  }
});

test("#605: on the launcher, a MEMBER's comment wakes a Question only when their permission reads as write: a read- or triage-role member's does not", () => {
  repo();
  setVerified(REPO.full, TRIAGER.login, false);
  setVerified(REPO.full, UNLISTED.login, true);
  setSelf(BOT.login);
  try {
    // The association GitHub shows any organization member; only TRIAGER's and UNLISTED's permission reads tell them apart.
    const launch = (user) => {
      const e = launchEvent("issue_comment", { action: "created", issue: { number: 7 }, comment: { ...comment(user, "go with the second one", 60), author_association: "MEMBER" } });
      return launchDecision({ ev: e, state: "Question", trusted: launchTrust(e) });
    };
    assert.match(launch(TRIAGER).skip, /not a maintainer/);
    assert.ok(launch(UNLISTED).requeue, "the writer's answer requeues it");
    assert.match(launch(BOT).skip ?? "", /bot|maintainer/, "Pendulum's own comment never wakes it");
    // Trust itself: a writer's comment only, never Pendulum's own, even where its login reads as a writer.
    const ev = (user) => launchEvent("issue_comment", { action: "created", issue: { number: 7 }, comment: { ...comment(user, "go with the second one", 60), author_association: "MEMBER" } });
    assert.equal(launchTrust(ev(UNLISTED)), true);
    assert.equal(launchTrust({ ...ev(UNLISTED), kind: "label" }), false, "a writer's label event is no comment: not this trust");
    setVerified(REPO.full, BOT.login, true);
    assert.equal(launchTrust(ev(BOT)), false, "Pendulum's own comment, though its login can push");
    setVerified(REPO.full, BOT.login, false);
    // That permission is read for a comment's author before the launcher decides: readContext's only read of it.
    assert.match(readFileSync(new URL("../scripts/launch.mjs", import.meta.url), "utf8"), /ev\.kind === "comment" \? primeWriters\(repo, opts, \{ maintainers: inputs\.maintainers \}\)\.then\(\(\) => verifyAuthors\(repo, \[ev\.author\], opts\)\)/);
  } finally {
    setSelf(null);
  }
});

/** A Question asked 36 s ago on a PR: its Objective label taken off by Pendulum, `then` after it. */
const reapplied = (...then) => [ev("labeled", OBJ, -1200, PERSON), ev("labeled", "pendulum:question", 0, BOT), ev("unlabeled", OBJ, 30, BOT), ...then];
const question = (n) => ({ number: n, state: "open", labels: [OBJ, "pendulum:question"].map((name) => ({ name })), body: "", updated_at: at(0) });
const marked = [{ event: "ready_for_review", actor: PERSON, created_at: at(40) }];

test("#446 local loop: a review-stage Question answered, its PR marked ready and its label re-applied 36 s later runs its work stage at the next tick, its Question label off; no review beside it", async () => {
  repo();
  const review = (events) =>
    stepsOf(pendingReview({ number: 70, state: "open", draft: false, head: { ref: "pendulum/7" }, labels: [] }, question(7), { label: OBJ, env: { PENDULUM_LOCAL_ALL: "1" }, trusted: { hold: vouch, go: vouch } }), inOrder({ timeline: (s) => (s.number === 7 ? events : marked), claim: null }, (s) => s.read));
  const events = reapplied(ev("labeled", OBJ, 36, PERSON));
  assert.equal((await requeuedIn(events, OBJ, vouch)).requeued, true, "the work stage reruns: the dispatcher requeues it");
  assert.equal((await review(events)).value, null, "and no review of the ready mark holds it");
  // A ready mark with the writer's answer and no re-applied label is the review's to answer (#339), as before.
  const plain = [ev("labeled", OBJ, -1200, PERSON), ev("labeled", "pendulum:question", 0, BOT)];
  assert.deepEqual((await review(plain)).value?.issue, 7);
});

test("#448 Actions: a Question's PR marked ready and its label re-applied by a writer in one tick: the review job stands down, the dispatcher waits for it, then only the worker starts", async () => {
  repo();
  const check = (events, issue = question(7)) => stepsOf(readyOwnerSteps({ action: "ready_for_review", sender: PERSON, issue, label: OBJ, trusted: vouch }), inOrder({ timeline: [events] }, (s) => s.read));
  const events = reapplied(ev("labeled", OBJ, 36, PERSON));
  assert.match((await check(events)).value, /activation since the Question: its work stage runs again on pendulum\/7/, "the review job ends at once");
  const goAt = at(36);
  assert.equal(requeueWait({ jobs: { review: new Set([7]) }, n: 7, goAt, now: T0 }), "review", "no worker while its review job still runs");
  assert.equal(requeueWait({ jobs: { review: new Set([8]) }, n: 7, goAt, now: T0 }), null, "the worker gets it once the review job has ended");
  assert.equal(requeueWait({ jobs: { failed: true }, n: 7, goAt, now: Date.parse(goAt) + STOP_GRACE_MS - 1 }), "unread", "unread jobs: waited out for a stop's grace");
  assert.equal(requeueWait({ jobs: { failed: true }, n: 7, goAt, now: Date.parse(goAt) + STOP_GRACE_MS }), "unread-past", "then the go is taken");
  assert.equal(requeueWait({ jobs: { failed: true }, n: 7, goAt: null, now: T0 }), "unread-past");
  // A ready mark with no re-applied label is the review's to answer (#339): the check lets it run.
  assert.equal((await check([ev("labeled", OBJ, -1200, PERSON), ev("labeled", "pendulum:question", 0, BOT)])).value, null);
  assert.match((await check(null)).value, /timeline could not be read/, "an unread timeline stands the review down too");
});

test("Actions stands down a Question's PR-ready review while Draft removal is unread and when a trusted removal requeues work", async () => {
  repo();
  const check = (events) => stepsOf(readyOwnerSteps({ action: "ready_for_review", sender: PERSON, issue: question(7), label: OBJ, trusted: vouch }), inOrder({ timeline: [events] }, (s) => s.read));
  const drafted = [ev("labeled", OBJ, -1200, PERSON), ev("labeled", "pendulum:question", 0, BOT), ev("labeled", DRAFT_LABEL, 30, BOT)];
  assert.equal((await check(drafted)).value, DRAFT_REMOVAL_UNREAD);
  assert.match((await check([...drafted, ev("unlabeled", DRAFT_LABEL, 31, PERSON)])).value, /activation since the Question/);
});

test("a refusal belongs to its GitHub activation event even when a maintainer activates in the same second", async () => {
  repo();
  setSelf(BOT.login);
  try {
    const base = [ev("labeled", OBJ, -1200, PERSON), ev("labeled", "pendulum:question", 0, BOT), ev("labeled", DRAFT_LABEL, 30, BOT)];
    const refused = ev("unlabeled", DRAFT_LABEL, 36, TRIAGER, { id: 1001 });
    const first = await requeuedIn([...base, refused], OBJ, vouch);
    assert.deepEqual([first.requeued, first.refused.map((r) => r.id)], [false, [1001]]);
    const r = first.refused[0];
    assert.match(refusedMarker(7, r), /relabel-refused:id-1001/);
    const note = { event: "commented", id: 5, user: BOT, actor: BOT, body: `${refusedMarker(7, r)}\n${refusalNote(r, { label: OBJ, stays: "Question" }).body}`, created_at: at(37) };
    const events = [...base, refused, note, ev("labeled", DRAFT_LABEL, 36, BOT, { id: 1002 }), ev("unlabeled", DRAFT_LABEL, 36, PERSON, { id: 1003 })];
    assert.ok(goNoted(events, 7, r), "the triager's refusal is said");
    assert.ok(!goNoted(events, 7, { at: at(36), id: 1003 }), "the maintainer's activation in the same second is another event");
    assert.ok(goNoted([{ ...note, body: refusedMarker(7, { at: at(36) }) }], 7, r), "a note marked by time alone (before event ids) still refuses its go");
    assert.equal((await requeuedIn(events, OBJ, goTrust(events, 7, vouch))).requeued, true);
  } finally {
    setSelf(null);
  }
});

test("#449 dispatcher: a re-applied pendulum:objective requeues a Question only from a person who can push; a triager's or an App's changes nothing and is said once", async () => {
  repo();
  assert.equal(labelVouches(TRIAGER, "triage"), false, "triage can label, not push");
  assert.equal(labelVouches(APP, "write"), false, "an App never vouches, whatever its permission");
  assert.equal(labelVouches(UNLISTED, "admin"), true);
  assert.equal(labelVouches(STRANGER), null, "only a permission read can tell");
  assert.equal(labelVouches(PERSON), true, "the writer list needs no read");
  setSelf(BOT.login);
  try {
    for (const who of [TRIAGER, APP]) {
      const events = reapplied(ev("labeled", OBJ, 36, who, { id: 9 }));
      const go = await requeuedIn(events, OBJ, goTrust(events, 7, vouch));
      assert.deepEqual([go.requeued, go.refused.map((r) => r.actor.login)], [false, [who.login]]);
      const note = refusalNote(go.refused[0], { label: OBJ, stays: "Question" });
      assert.ok(note.body.includes(`\`pendulum:objective\` re-applied by ${who.login} was not taken, so the Objective stays Question`), note.body);
      // The next tick reads the note on the timeline: said once, and refused again with no permission read.
      const later = [...events, { event: "commented", user: BOT, body: `${refusedMarker(7, go.refused[0])}\n${note.body}`, created_at: at(37) }];
      assert.ok(goNoted(later, 7, go.refused[0]));
      const reads = [];
      const again = await requeuedIn(later, OBJ, goTrust(later, 7, async (a) => (reads.push(a.login), vouch(a))));
      assert.deepEqual([again.requeued, reads], [false, []]);
    }
    assert.equal((await requeuedIn(reapplied(ev("labeled", OBJ, 36, PERSON)), OBJ, vouch)).requeued, true, "the writer's re-apply requeues it");
  } finally {
    setSelf(null);
  }
});

test("#449 a maintainer pinned by id re-applies pendulum:objective", async () => {
  setMaintainers(REPO.full, ["pinned#4242"]);
  try {
    assert.equal(labelVouches(PINNED, "read"), true);
    assert.equal(labelVouches({ ...PINNED, id: 4243 }, "read"), false, "the login alone is not the pin");
    assert.equal((await requeuedIn(reapplied(ev("labeled", OBJ, 36, PINNED)), OBJ, vouch)).requeued, true);
  } finally {
    setMaintainers(REPO.full, []);
  }
});

test("#449 the newest start decides, in the pick and in requeuedIn alike: a writer's go, then a triager's remove and re-apply, is refused", async () => {
  repo();
  const events = [ev("labeled", OBJ, 0, PERSON), ev("labeled", "pendulum:question", 60, BOT), ev("unlabeled", OBJ, 120, PERSON), ev("labeled", OBJ, 120, PERSON), ev("unlabeled", OBJ, 180, TRIAGER), ev("labeled", OBJ, 240, TRIAGER)];
  const go = await requeuedIn(events, OBJ, vouch);
  assert.deepEqual([go.requeued, go.refused.map((r) => r.actor.login)], [false, ["triager"]], "the triager's re-apply is the go that decides");
  assert.equal((await requeuedIn(events.slice(0, 4), OBJ, vouch)).requeued, true, "the writer's alone requeues");
  // A Queued one the writer labelled, then the triager took off and on again: held at its pick, the same way.
  const picked = [ev("labeled", OBJ, 0, PERSON), ev("unlabeled", OBJ, 60, TRIAGER), ev("labeled", OBJ, 120, TRIAGER)];
  const start = startsOf(picked, OBJ)[0];
  assert.equal(await vouch(start.actor), false);
  assert.equal(refusalNote({ actor: start.actor }, { label: OBJ, stays: "Queued" }).body.split(". ")[0], "Pendulum: `pendulum:objective` applied by triager was not taken, so the Objective stays Queued and does not run");
});
