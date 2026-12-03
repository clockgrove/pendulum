// Restarting an Objective from its issue's current text (#206): the `pendulum:restart` label, in any state. A running
// stage stops first (the stop of #207); then the dispatcher closes the earlier PR with a comment, deletes the branch,
// retires the plan and split records, forgets the comments from before the restart, and queues the Objective again.
// restartObjective's reads and writes are restartSteps', and the restart pass's wait is mayRunSteps': both driven with
// GitHub's answers as plain values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RESTART_LABEL, STOP_GRACE_MS, labelVouches, restartMarker, restartRecord, restartSteps, stopCause, stopText } from "../scripts/lib/stop.mjs";
import { maintainerDecisions, restartedAt, selectReady, setSelf } from "../scripts/lib/logic.mjs";
import { planOf } from "../scripts/lib/handoff.mjs";
import { mayRunSteps, restartRefusedNote, restartWaits } from "../scripts/dispatch.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

const REPO = { owner: "acme", name: "app", full: "acme/app" };
const BOT = { login: "pendulum-app[bot]", type: "Bot" };
const issue = (labels, state = "open", number = 7) => ({ number, state, labels: labels.map((name) => ({ name })), body: "", updated_at: new Date().toISOString(), user: { login: "maintainer" } });
const AT = "2031-03-02T02:00:00Z";
const recordComment = (n = 7, at = AT) => ({ id: 900, user: BOT, created_at: "2031-03-02T02:01:00Z", body: `${restartMarker(n, at)}\n${restartRecord({ at, pr: 70 })}` });

test("stopCause: pendulum:restart stops a running stage first; a closed or unlabelled issue stays what it was", () => {
  assert.equal(stopCause(issue(["pendulum:objective", RESTART_LABEL]), "pendulum:objective"), "restart");
  assert.equal(stopCause(issue([RESTART_LABEL]), "pendulum:objective"), "unlabeled", "a stopped Objective restarts only once its label is back");
  assert.equal(stopCause(issue(["pendulum:objective", RESTART_LABEL], "closed"), "pendulum:objective"), "closed");
  assert.equal(stopText("restart"), "`pendulum:restart` was applied");
});

test("restartedAt and the decisions: a comment from before the restart feeds no run after it; a stranger's record counts for nothing", () => {
  setSelf(BOT.login);
  try {
    const before = { id: 1, user: { login: "maintainer", type: "User" }, created_at: "2031-03-02T01:00:00Z", body: "Use the old API." };
    const after = { id: 2, user: { login: "maintainer", type: "User" }, created_at: "2031-03-02T02:30:00Z", body: "Use the new API." };
    assert.equal(restartedAt([before, after]), null);
    assert.deepEqual(maintainerDecisions([before, after]).map((d) => d.body), ["Use the old API.", "Use the new API."]);
    const comments = [before, recordComment(), after];
    assert.equal(restartedAt(comments), "2031-03-02T02:00:00.000Z");
    assert.deepEqual(maintainerDecisions(comments).map((d) => d.body), ["Use the new API."]);
    // The newest restart counts; a record by someone Pendulum does not trust is no restart.
    const later = recordComment(7, "2031-03-02T03:00:00Z");
    assert.equal(restartedAt([...comments, later]), "2031-03-02T03:00:00.000Z");
    assert.deepEqual(maintainerDecisions([...comments, later]), []);
    const forged = { ...recordComment(7, "2031-03-02T03:00:00Z"), user: { login: "stranger", type: "User" } };
    assert.equal(restartedAt([before, forged, after]), null);
  } finally {
    setSelf(null);
  }
});

const HEAD7 = "7".repeat(40);
const PLAN = { id: 11, user: BOT, created_at: "2031-03-02T01:05:00Z", body: "<!-- pendulum:7:plan -->\n## Plan\n- [ ] old item" };
const PARTS = { id: 12, user: BOT, created_at: "2031-03-02T01:40:00Z", body: '<!-- pendulum:7:parts {"prs":[70],"remaining":2} -->\nparts' };
const kind = (s) => s.read ?? s.write;
const show = (s) => [kind(s), s.number ?? s.issue ?? s.pr ?? s.id, s.label].filter((x) => x != null).join(" ");

/**
 * restartSteps on #7 (restart applied at AT by the maintainer, no board), answered by kind: the issue still labelled
 * for the restart, its plan and parts comments, its open PR #70 in the merge queue, its branch at HEAD7 (`head`: the
 * reads of the branch in turn), the record posted as comment 100; `more` replaces any of them.
 */
function restart(more = {}) {
  setSelf(BOT.login);
  const answers = { issue: issue(["pendulum:objective", RESTART_LABEL, "pendulum:in-review"]), comments: [[PLAN, PARTS]], pr: { number: 70, node_id: "PR_70", state: "open" }, head: [{ object: { sha: HEAD7 } }, refusal(404)], comment: (s) => ({ id: s.number === 7 ? 100 : 101, html_url: "https://github.test/acme/app/issues/7#issuecomment-100", user: BOT, created_at: "2031-03-02T02:01:00Z", body: s.body }), queue: { state: "QUEUED" }, pull: { number: 70, state: "open" }, dequeue: {}, unlabel: {}, "delete-branch": {}, close: {}, edit: {}, state: {}, card: {}, ...more };
  return stepsOf(restartSteps(7, { at: AT, by: "maintainer", project: null }), inOrder(answers, kind)).finally(() => setSelf(null));
}

test("restartObjective: the record first; the earlier PR out of the queue, commented, closed; the branch deleted; the plan and split retired; the labels off, restart last", async () => {
  const { value, asked } = await restart();
  assert.deepEqual(value, { pr: 70, head: HEAD7, finished: true });
  assert.deepEqual(asked.map(show), ["issue 7", "comments 7", "pr 7", "head 7", "comment 7", "queue 70", "dequeue PR_70", "unlabel 70 pendulum:review", "delete-branch 7", "head 7", "comment 70", "pull 70", "close 70", "edit 11", "edit 12", "issue 7", "state 7", "card 7", `unlabel 7 ${RESTART_LABEL}`]);
  // The record names who, the earlier PR and the deleted branch's last commit (to restore it).
  const record = asked.find((s) => s.write === "comment" && s.number === 7);
  assert.equal(record.key, restartMarker(7, AT));
  assert.match(record.body, new RegExp(`"by":"maintainer","pr":70,"head":"${HEAD7}"`));
  assert.match(record.body, new RegExp(`git push origin ${HEAD7}:refs/heads/pendulum/7`));
  // It says first, before anything is discarded, what the restart discards (#274).
  assert.match(record.body, new RegExp(`This restart discards the earlier work and the spend on it: pull request #70, closed with its review \\(its commits and review stay readable there\\), and the commits on \`pendulum/7\`, whose branch is deleted \\(its last commit is ${HEAD7}; \`git push origin ${HEAD7}:refs/heads/pendulum/7\` restores it\\)\\.`));
  assert.match(asked.find((s) => s.write === "comment" && s.number === 70).key, /^<!-- pendulum:7:restarted:20310302T020000Z -->/);
  // The restarted run reads no plan and no split; the old texts are still there to read, under markers no reader takes.
  const edits = asked.filter((s) => s.write === "edit").map((s) => s.body);
  assert.deepEqual(edits, ["<!-- pendulum:7:restarted-plan -->\n## Plan\n- [ ] old item", '<!-- pendulum:7:restarted-parts {"prs":[70],"remaining":2} -->\nparts']);
  setSelf(BOT.login);
  try {
    assert.equal(planOf([{ ...PLAN, body: edits[0] }], 7), null);
  } finally {
    setSelf(null);
  }
  // The label gone already (another loop finished it): nothing is written.
  const gone = await restart({ issue: issue(["pendulum:objective"]) });
  assert.deepEqual(gone.asked.map(show), ["issue 7"]);
  assert.deepEqual(gone.value, { pr: null, head: null, finished: false });
});

test("restartObjective: a PR the merge queue merged before a retry is commented on, never closed (a close would fail every tick)", async () => {
  const { value, asked } = await restart({ pull: { number: 70, state: "closed", merged: true } });
  assert.equal(value.finished, true);
  assert.ok(asked.some((s) => s.write === "comment" && s.number === 70));
  assert.ok(!asked.some((s) => s.write === "close"), asked.map(show).join("\n"));
});

test("the restart pass waits for a stage that may still run, in any state, and only for STOP_GRACE_MS from the label", async () => {
  const jobs = (work = [], review = [], failed = false) => (failed ? { failed } : { work: new Set(work), review: new Set(review) });
  const mayRun = (answers, opt = {}) => stepsOf(mayRunSteps(7, { sandbox: false, leased: false, timeoutMs: 3600_000, ...opt }), inOrder(answers, (s) => s.read));
  // A work job (Running, Blocked), a review's answer pass (on a Question, In review), or jobs that cannot be read: held.
  for (const j of [jobs([7]), jobs([], [7]), jobs([], [], true)]) {
    const r = await mayRun({ jobs: j });
    assert.equal(r.value, true);
    assert.deepEqual(r.asked.map((s) => s.read), ["jobs"], "nothing more is read");
  }
  // No job: a local loop's live or unread claim holds it; none does not.
  assert.equal((await mayRun({ jobs: jobs([8]), hold: { state: "alive" } })).value, true);
  assert.equal((await mayRun({ jobs: jobs(), hold: refusal(502) })).value, true, "an unread claim is a maybe");
  const none = await mayRun({ jobs: jobs(), hold: { state: "none" } });
  assert.equal(none.value, false);
  assert.deepEqual(none.asked.map((s) => s.read), ["jobs", "hold"]);
  // On the sandbox route no Actions job is read; with a sandbox, its comments are: no lease in them, the claim decides,
  // and comments that cannot be read are no absent lease (#430): held.
  const sandboxed = await mayRun({ comments: [[]], hold: { state: "none" } }, { sandbox: true, leased: true });
  assert.deepEqual(sandboxed.asked.map((s) => s.read), ["comments", "hold"]);
  assert.equal(sandboxed.value, false);
  const unread = await mayRun({ comments: refusal(500) }, { sandbox: true, leased: true });
  assert.deepEqual([unread.value, unread.asked.length], [true, 1]);
  // The wait: a stage that has not stopped STOP_GRACE_MS after the label is taken for gone.
  const now = Date.parse("2031-03-02T02:00:00Z");
  assert.equal(restartWaits(new Date(now - 60_000).toISOString(), now), true);
  assert.equal(restartWaits(new Date(now - STOP_GRACE_MS - 1).toISOString(), now), false);
  // Restarted: Queued again, labels off, and picked like any other in the same tick.
  assert.deepEqual(selectReady({ issues: [issue(["pendulum:objective"])], statuses: { 7: "Queued" }, maxConcurrent: 2, dailyUsd: 100 }).ready, [7]);
});

test("the restart pass: a stage that may run is waited for before anything is discarded; restarted, it is Queued for the same tick's pick", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "dispatch.mjs"), "utf8");
  const pass = src.slice(src.indexOf("const restarts = wanted.filter"), src.indexOf('watch.mark("restart")'));
  const wait = pass.indexOf("restartWaits(since, Date.now()) && (await mayRun(issue))");
  assert.ok(wait > 0 && wait < pass.indexOf("restartObjective("), "the wait comes before the restart");
  assert.ok(pass.indexOf("restartObjective(") < pass.indexOf('statuses[n] = "Queued"'));
  assert.ok(src.indexOf('watch.mark("restart")') < src.indexOf("let picked = pick()"), "the pick comes after the restart pass");
});

test("who may restart: a person who can push or a pinned maintainer; anyone else's label comes off with a note", () => {
  const user = (login) => ({ login, type: "User" });
  assert.equal(labelVouches(user("stranger"), "read"), false);
  assert.equal(labelVouches(user("triager"), "triage"), false);
  for (const p of ["write", "maintain", "admin"]) assert.equal(labelVouches(user("dev"), p), true, p);
  assert.equal(labelVouches(user("dev")), null, "unread: the restart waits for the next tick");
  assert.equal(labelVouches({ login: "some-app[bot]", type: "Bot" }, "admin"), false, "never a Bot or an App");
  const note = restartRefusedNote(7, { at: "2031-03-02T02:00:00Z", actor: user("stranger") });
  assert.equal(note.key, "<!-- pendulum:7:restart-refused:20310302T020000Z -->");
  assert.match(note.body, /applied by stranger was ignored: only someone who can push/);
});

test("a refused restart (a branch a ruleset keeps) discards nothing: its record is retired, and the plan, the decisions and the edit gate still read as before it", async () => {
  const { error, asked } = await restart({ "delete-branch": refusal(422), head: { object: { sha: HEAD7 } } });
  assert.equal(error?.code, "restart-refused");
  assert.match(error.fix, /delete `pendulum\/7` yourself/);
  assert.ok(!asked.some((s) => ["close", "state", "card"].includes(s.write) || (s.write === "edit" && s.id !== 100) || s.label === RESTART_LABEL), asked.map(show).join("\n"));
  const retired = asked.find((s) => s.write === "edit" && s.id === 100);
  assert.match(retired.body, /^<!-- pendulum:7:restart-undone:20310302T020000Z -->\nPendulum could not restart this Objective/);
  const comments = [PLAN, PARTS, { id: 100, user: BOT, created_at: "2031-03-02T02:01:00Z", body: retired.body }];
  setSelf(BOT.login);
  try {
    assert.equal(restartedAt(comments), null, "no reader takes the refused restart for one");
    const decision = { id: 5, user: { login: "maintainer", type: "User" }, created_at: "2031-03-02T00:30:00Z", body: "Keep the old API." };
    assert.deepEqual(maintainerDecisions([decision, ...comments]).map((d) => d.body), ["Keep the old API."]);
    assert.equal(planOf(comments, 7)?.id, 11, "the plan comment is still the plan");
  } finally {
    setSelf(null);
  }
});

test("a stage that missed the restart's label learns of it from a record newer than the ones it started with, whatever its clock", async () => {
  const { objectiveReader } = await import("../scripts/lib/stop.mjs");
  setSelf(BOT.login);
  try {
    let lists = 0;
    const comments = [recordComment()];
    const own = objectiveReader({ read: async () => ({ ...issue(["pendulum:objective"]), comments: comments.length }), list: async () => (lists++, comments) });
    // The restarted run's own stage: the record is there when it starts, so it is no restart of this stage.
    await own.prime();
    assert.equal(stopCause(await own(), "pendulum:objective"), null);
    const n = lists;
    await own();
    assert.equal(lists, n, "the comments are read again only when their count changes");
    // A later restart, recorded while the stage runs: it stops.
    comments.push(recordComment(7, "2031-03-02T05:00:00Z"));
    assert.equal(stopCause(await own(), "pendulum:objective"), "restart");
  } finally {
    setSelf(null);
  }
});
