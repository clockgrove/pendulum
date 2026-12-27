import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checksReadCheck } from "../scripts/doctor.mjs";
import { answerError, checkRunSteps, checkWaitSteps } from "../scripts/lib/github.mjs";
import { ACTIONS_APP_ID } from "../scripts/lib/logic.mjs";
import { nowOf } from "../scripts/lib/status.mjs";
import { checksNotStarted, sourceSteps } from "../scripts/lib/triage.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

// #1732: GitHub lets no fine-grained token read a private repository's check runs, so its Actions checks are read from
// the commit's workflow runs, and a required check the token can't see is never one that did not report.

const SHA = "a".repeat(40);
/** GitHub's 403 for a permission the token lacks, as the client reads it from the answer's headers. */
const lacking = (permission, headers = {}) => answerError("GET x", 403, new Headers({ "x-accepted-github-permissions": `${permission}=read`, ...headers }), '{"message":"Resource not accessible by personal access token"}');
const list = function* (path) {
  return yield { path };
};
const read = (lacks, answers, all = false) => stepsOf(checkRunSteps({ full: "o/r" }, SHA, { list, lacks, all }), inOrder(answers, (s) => s.path.replace("repos/o/r/", "").replace(SHA, "SHA")));

test("#1732 check runs refused for lack of Checks: read are the jobs of the commit's workflow runs, and the refusal is paid for once", async () => {
  const lacks = { checks: false, statuses: false };
  const times = { started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:01:00Z" };
  const job = { id: 7, name: "quality", status: "completed", conclusion: "cancelled", head_sha: SHA, html_url: "https://github.com/o/r/actions/runs/1/job/7", ...times };
  const queued = { id: 8, name: "lint", status: "queued", conclusion: null, started_at: null, completed_at: null };
  const answers = { "commits/SHA/check-runs": lacking("checks"), "actions/runs?head_sha=SHA": [[{ id: 1, check_suite_id: 11 }, { id: 2, check_suite_id: 12 }]], "actions/runs/1/jobs?filter=latest": [[job]], "actions/runs/2/jobs?filter=latest": [[queued]] };
  const first = await read(lacks, answers);
  const app = { id: ACTIONS_APP_ID, slug: "github-actions" };
  assert.deepEqual(first.value.map(({ id, name, status, conclusion, started_at, completed_at, check_suite, app }) => ({ id, name, status, conclusion, started_at, completed_at, check_suite, app })), [
    { id: 7, name: "quality", status: "completed", conclusion: "cancelled", ...times, check_suite: { id: 11 }, app },
    { id: 8, name: "lint", status: "queued", conclusion: null, started_at: null, completed_at: null, check_suite: { id: 12 }, app },
  ]);
  const again = await read(lacks, { "actions/runs?head_sha=SHA": [[{ id: 1, check_suite_id: 11 }]], "actions/runs/1/jobs?filter=all": [[job, { ...job, id: 6 }]] }, true);
  assert.deepEqual(again.value.map((r) => r.id), [7, 6], "every attempt, with no second try at the check runs");
});

test("#1732 only that refusal is read around: a rate limit, a 404 and an outage are thrown, and readable check runs take one read", async () => {
  for (const e of [lacking("checks", { "x-ratelimit-remaining": "0" }), refusal(404), refusal(502)]) {
    const lacks = { checks: false, statuses: false };
    const r = await read(lacks, { "commits/SHA/check-runs": e });
    assert.deepEqual([r.error, r.asked.length, lacks.checks], [e, 1, false]);
  }
  const r = await read({ checks: false, statuses: false }, { "commits/SHA/check-runs?filter=all": [[{ id: 1, name: "quality", status: "completed" }]] }, true);
  assert.deepEqual([r.value.length, r.asked.length], [1, 1]);
});

test("#1732 a wait ends at its first read on a required check the token can't see, and where it may read no workflow run either", async () => {
  const wait = (answers) => stepsOf(checkWaitSteps(["quality"], { unseen: true }), inOrder(answers, (s) => s.read ?? s.check ?? "sleep"));
  const unseen = await wait({ checkRuns: [[]], statuses: [[]], unseen: true });
  assert.deepEqual([unseen.value.timedOut, unseen.value.checks.missing, unseen.asked.length], [true, ["quality"], 3]);
  const refused = await wait({ checkRuns: lacking("actions") });
  assert.deepEqual([refused.value.timedOut, refused.asked.length], [true, 1]);
});

test("#1732 a missing check no workflow makes is unseen, the repository's to set up, only where the token lacks a permission", async () => {
  const kind = (more) => {
    const c = checksNotStarted({ sha: SHA, names: ["coverage"], workflowRuns: [{ id: 1, status: "completed", conclusion: "success", workflow_id: 5 }], ...more });
    return [c.kind, c.waits, c.cause];
  };
  const lacks = { checks: true, statuses: false };
  assert.deepEqual(kind({ lacks }), ["unseen", false, "setup"]);
  assert.equal(kind({ lacks: { checks: false, statuses: false } })[0], "unreported");
  assert.equal(kind({ lacks, producers: new Map([["coverage", new Set([6])]]) })[0], "not-started", "a workflow makes it");
  assert.equal(kind({ lacks, posted: new Set(["coverage"]) })[0], "not-started", "a commit status the token reads");
  // A producer's read that failed for now leaves it open.
  const sources = await stepsOf(sourceSteps({ names: ["coverage"] }), inOrder({ workflowRuns: [[]], workflows: refusal(502), history: [[]] }, (s) => s.read));
  assert.equal(sources.value.unsure, true);
});

test("#1732 status says a check it can't see is unknown, not that it has no run", () => {
  const f = { state: "In review", number: 3, wait: null, pr: { number: 4, sha: SHA }, required: ["coverage"], checks: [], runs: [] };
  assert.equal(nowOf(f).kind, "check-no-run");
  assert.equal(nowOf({ ...f, lacks: { checks: true, statuses: false } }).kind, "unknown");
});

test("#1732 doctor: a required check the token can't see fails; commit statuses it can't read warn", () => {
  const status = (read) => checksReadCheck(read).status;
  assert.equal(status({ lacks: { checks: true, statuses: false }, unseen: ["coverage"] }), "FAIL");
  assert.equal(status({ lacks: { checks: true, statuses: true }, unseen: [] }), "WARN");
  assert.equal(status({ lacks: { checks: true, statuses: false }, unseen: [] }), "PASS");
  assert.equal(status({ error: { status: 502 } }), "WARN");
});
