import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CI_HELPER, CI_HELPER_NAME, ciCardNote, ciServe, issueAnswer, issueText, jobGate, logAnswer, logText, parseCiRequest } from "../scripts/lib/ci-request.mjs";
import { PLUGIN_ROOT } from "../scripts/lib/checkout.mjs";
import { GitHubError, actionsReadError } from "../scripts/lib/github.mjs";
import { handoffDirs } from "../scripts/lib/handoff.mjs";
import { dropHeldSecrets, holdSecrets } from "../scripts/lib/inputs.mjs";
import { setVerified } from "../scripts/lib/logic.mjs";
import { buildPrompt } from "../scripts/lib/session.mjs";
import { openStageRequests } from "../scripts/lib/stage-requests.mjs";
import { reviewerPrompt } from "../scripts/review.mjs";

const ID = "0123456789abcdef";

test("#1384 a CI request asks for the check runs on a commit (the branch's head by default) or one job's log, and is refused whole otherwise", () => {
  assert.deepEqual(parseCiRequest(`1 ${ID} checks -\n`, `req-${ID}`), { id: ID, ask: "checks", commit: null });
  assert.deepEqual(parseCiRequest(`1 ${ID} checks abc1234\n`), { id: ID, ask: "checks", commit: "abc1234" });
  assert.deepEqual(parseCiRequest(`1 ${ID} log 154928655315\n`), { id: ID, ask: "log", job: "154928655315" });
  // A file whose name and id disagree has no id to answer; a bad argument is refused with its id.
  assert.equal(parseCiRequest(`1 ${ID} log 1\n`, "req-ffffffffffffffff").id, null);
  const bad = parseCiRequest(`1 ${ID} log 12a\n`);
  assert.deepEqual([bad.id, typeof bad.refused, bad.ask], [ID, "string", undefined]);
});

/** GitHub's issue (GET issues/<n>) as a plain value, by a member no permission read has verified. */
const ISSUE = { number: 412, state: "closed", state_reason: "completed", closed_at: "2026-12-20T09:00:00Z", user: { login: "ada" }, author_association: "MEMBER", labels: [{ name: "P1" }], title: "Export cancelled orders", body: "Lists them with key stage-only-key-1731.", html_url: "https://github.com/o/r/issues/412" };

test("#1731 a request for an issue of the repository gives whether it is open, who wrote it, whether that is a maintainer, and its text with the stage's secrets masked", () => {
  assert.deepEqual(parseCiRequest(`1 ${ID} issue 412\n`), { id: ID, ask: "issue", issue: "412" });
  const bad = parseCiRequest(`1 ${ID} issue 4x\n`);
  assert.deepEqual([bad.id, typeof bad.refused, bad.ask], [ID, "string", undefined]);
  const issue = ISSUE;
  const read = JSON.parse(issueText(issue, ["stage-only-key-1731"]));
  // A member's association alone makes no maintainer: only a permission read that found push access does.
  assert.deepEqual(read, { number: 412, pull_request: false, state: "closed", state_reason: "completed", closed_at: "2026-12-20T09:00:00Z", author: "ada", maintainer: false, labels: ["P1"], title: "Export cancelled orders", body: "Lists them with key ***.", url: "https://github.com/o/r/issues/412" });
  setVerified("o/r", "ada", true);
  assert.equal(JSON.parse(issueText(issue)).maintainer, true);
  setVerified("o/r", "ada", false);
  assert.equal(JSON.parse(issueText({ ...issue, pull_request: { url: "x" } })).pull_request, true);
  assert.equal(issueAnswer({ id: "9", issue: null }).why, "no issue");
});

/** GitHub's job (GET actions/jobs/<id>) as a plain value, `status` as given, run on commit `sha`. */
const job = (status, sha = "a".repeat(40)) => ({ id: 7, name: "tests", workflow_name: "CI", run_id: 70, run_attempt: 2, head_sha: sha, status, conclusion: status === "completed" ? "success" : null, started_at: "2026-12-17T10:00:00Z", completed_at: status === "completed" ? "2026-12-17T10:01:30Z" : null, steps: [{ number: 1, name: "test", status, conclusion: null, started_at: "2026-12-17T10:00:00Z", completed_at: status === "completed" ? "2026-12-17T10:00:09Z" : null }] });
const OURS = new Set(["a".repeat(40)]);

test("#1384 a job's log is read only for a completed job on this stage's commits; else GitHub's job says why not", () => {
  const refused = (status) => actionsReadError(new GitHubError("refused", status, ""), "a read");
  assert.equal(jobGate({ id: "7", job: job("completed"), ours: OURS }), null);
  // GitHub has no whole log before the job completes: the agent is told to ask again once `checks` shows it done.
  assert.equal(jobGate({ id: "7", job: job("in_progress"), ours: OURS }).why, "running");
  // A job on a commit that is neither the branch's nor the default branch's head is not this stage's evidence.
  assert.equal(jobGate({ id: "7", job: job("completed", "b".repeat(40)), ours: OURS }).why, "not ours");
  assert.equal(jobGate({ id: "7", jobError: refused(404), ours: OURS }).why, "no job");
  assert.deepEqual(jobGate({ id: "7", jobError: refused(403), ours: OURS }), { refused: refused(403).message, why: "permission" });
});

test("#1384 a log read gives the log, cut and masked, and the job's workflow, run attempt and step timings; a refused read names the permission", () => {
  const got = logAnswer({ id: "7", log: { text: "\uFEFFline\n", cut: 12 }, job: job("completed") });
  assert.deepEqual({ file: got.file, cut: got.cut, facts: got.facts, completed: got.completed, log: got.files["job-7.log"] }, { file: "job-7.log", cut: 12, facts: "job-7.json", completed: true, log: "line\n" });
  const facts = JSON.parse(got.files["job-7.json"]);
  assert.deepEqual([facts.workflow, facts.run_attempt, facts.seconds, facts.steps[0].seconds], ["CI", 2, 90, 9]);
  assert.equal(logAnswer({ id: "7", job: job("completed"), logError: actionsReadError(new GitHubError("refused", 403, ""), "a read") }).why, "permission");
});

test("#1384 a job's log reaches the agent with its byte-order mark and colour codes gone, its timestamps kept, and every secret the stage holds masked", () => {
  holdSecrets(["s3cret-value-1384"]);
  try {
    assert.equal(logText("\uFEFF2026-12-17T10:00:00Z \x1b[32mok\x1b[0m token s3cret-value-1384 key stage-only-key-1384\n", ["stage-only-key-1384", undefined]), "2026-12-17T10:00:00Z ok token *** key ***\n");
  } finally {
    dropHeldSecrets();
  }
});

test("#1384 a completed job's log asked for again is answered from its files while they are there; a running one's, or one whose file went, is read again; a refusal is masked", async () => {
  const reads = [];
  holdSecrets(["s3cret-value-1384"]);
  const serve = ciServe(async (req) => {
    reads.push(req.job);
    if (req.job === "9") return { refused: "GitHub said s3cret-value-1384" };
    return logAnswer({ id: req.job, log: { text: "x\n", cut: 0 }, job: job(req.job === "7" ? "completed" : "in_progress") });
  });
  const said = [];
  let gone = false;
  const ctx = { answer: async (id, line) => said.push(line), put: async () => {}, there: async (names) => (gone ? [] : names) };
  try {
    for (const j of ["7", "7", "8", "8", "9"]) await serve(`req-${ID}`, `1 ${ID} log ${j}\n`, ctx);
    gone = true;
    await serve(`req-${ID}`, `1 ${ID} log 7\n`, ctx);
  } finally {
    dropHeldSecrets();
  }
  assert.deepEqual(reads, ["7", "8", "8", "9", "7"]);
  const done = said.filter((l) => l.startsWith("done "));
  assert.equal(done[0], "done job-7.log 2 0 job-7.json");
  assert.equal(done[1], done[0]);
  assert.equal(said.find((l) => l.startsWith("refused ")), "refused GitHub said ***");
});

test("#1384 the agent's helper asks through the hand-off directory, blocks on its answer pipe, and says where the log is and that its head was cut", async () => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const dirs = await handoffDirs(env, mkdtempSync(join(tmpdir(), "pendulum-ci-handoff-")));
  const read = async (req) => (req.ask === "issue" ? issueAnswer({ id: req.issue, issue: ISSUE }) : logAnswer({ id: req.job, log: { text: "2026-12-17T10:00:00.0000000Z journey.test.ts 9.18s\n", cut: 4096 }, job: job("completed") }));
  const route = { dir: dirs.ci, helper: { name: CI_HELPER_NAME, text: CI_HELPER }, serve: ciServe(read), what: "CI requests" };
  const listener = await openStageRequests({ env, routes: [route] });
  try {
    assert.equal(listener.has(route), true);
    const ask = (...args) => new Promise((res) => {
      const child = spawn("sh", [join(dirs.ci, CI_HELPER_NAME), ...args], { env: { ...env, ...dirs.env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => res({ code, out, err }));
    });
    const got = await ask("log", "7");
    assert.equal(got.code, 0, got.err);
    // #1731: an issue asked for through the same helper is printed whole, as the saved file holds it.
    const issue = await ask("issue", "412");
    assert.equal(issue.code, 0, issue.err);
    assert.deepEqual([JSON.parse(issue.out).number, issue.out], [412, readFileSync(join(dirs.ci, "issue-412.json"), "utf8")]);
    assert.equal(readFileSync(join(dirs.ci, "job-7.log"), "utf8"), "2026-12-17T10:00:00.0000000Z journey.test.ts 9.18s\n");
    assert.equal(JSON.parse(readFileSync(join(dirs.ci, "job-7.json"), "utf8")).workflow, "CI");
    assert.ok(got.out.includes(join(dirs.ci, "job-7.log")) && got.out.includes("4096") && got.out.includes(join(dirs.ci, "job-7.json")), got.out);
  } finally {
    listener.stop();
  }
});

test("#1384 the task card and the reviewer's prompt name the CI helper when the stage listens for it, and not otherwise", () => {
  const card = (ciOpen) => buildPrompt({ templatePath: join(PLUGIN_ROOT, "templates", "task-card.md"), issue: 7, maxUsd: 1, timeoutMinutes: 60, protectedList: [], harness: "claude", ciOpen });
  const review = (ciOpen) => reviewerPrompt({ issue: 7, issueTitle: "t", issueBody: "## Goal\nDo it.", prBody: "", diff: "", harness: "claude", ciOpen });
  const note = ciCardNote(true).trim();
  assert.ok(note.includes(`${CI_HELPER_NAME}" issue `));
  assert.ok(card(true).includes(note));
  assert.ok(!card(false).includes(CI_HELPER_NAME));
  assert.ok(review(true).includes(note));
  assert.ok(!review(false).includes(CI_HELPER_NAME));
});
