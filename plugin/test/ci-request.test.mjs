import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CI_HELPER, CI_HELPER_NAME, ciCardNote, ciServe, logAnswer, logText, parseCiRequest } from "../scripts/lib/ci-request.mjs";
import { PLUGIN_ROOT } from "../scripts/lib/checkout.mjs";
import { GitHubError, actionsReadError } from "../scripts/lib/github.mjs";
import { handoffDirs } from "../scripts/lib/handoff.mjs";
import { dropHeldSecrets, holdSecrets } from "../scripts/lib/inputs.mjs";
import { buildPrompt } from "../scripts/lib/session.mjs";
import { openStageRequests } from "../scripts/lib/stage-requests.mjs";
import { reviewerPrompt } from "../scripts/review.mjs";

const ID = "0123456789abcdef";

test("#1384 a CI request asks for the check runs on a commit (the branch's head by default) or one job's log, and is refused whole otherwise", () => {
  assert.deepEqual(parseCiRequest(`1 ${ID} checks -\n`, `req-${ID}`), { id: ID, ask: "checks", commit: null });
  assert.deepEqual(parseCiRequest(`1 ${ID} checks abc1234\n`), { id: ID, ask: "checks", commit: "abc1234" });
  assert.deepEqual(parseCiRequest(`1 ${ID} log 154928655315\n`), { id: ID, ask: "log", job: "154928655315" });
  // A file whose name and id disagree, or that is no request's, has no id to answer.
  assert.equal(parseCiRequest(`1 ${ID} log 1\n`, "req-ffffffffffffffff").id, null);
  assert.equal(parseCiRequest("1 x log 1\n").id, null);
  for (const [ask, arg] of [["checks", "abc"], ["checks", "../x"], ["log", "0"], ["log", "12a"], ["logs", "1"]]) {
    const r = parseCiRequest(`1 ${ID} ${ask} ${arg}\n`);
    assert.equal(r.id, ID, `${ask} ${arg}`);
    assert.equal(typeof r.refused, "string", `${ask} ${arg}`);
    assert.equal(r.ask, undefined);
  }
});

/** GitHub's job (GET actions/jobs/<id>) as a plain value, `status` as given. */
const job = (status) => ({ id: 7, name: "tests", workflow_name: "CI", run_id: 70, run_attempt: 2, status, conclusion: status === "completed" ? "success" : null, started_at: "2026-12-17T10:00:00Z", completed_at: status === "completed" ? "2026-12-17T10:01:30Z" : null, steps: [{ number: 1, name: "test", status, conclusion: null, started_at: "2026-12-17T10:00:00Z", completed_at: status === "completed" ? "2026-12-17T10:00:09Z" : null }] });

test("#1384 a refused log read is told apart by GitHub's job: still running, no such job, or a token without Actions read", () => {
  const refused = (status) => actionsReadError(new GitHubError("refused", status, ""), "a read");
  // GitHub has no whole log before the job completes: the agent is told to ask again once `checks` shows it done.
  assert.equal(logAnswer({ id: "7", logError: refused(404), job: job("in_progress") }).why, "running");
  // A completed job whose log is refused: the permission, as actionsReadError names it.
  assert.deepEqual(logAnswer({ id: "7", logError: refused(403), job: job("completed") }), { refused: refused(403).message, why: "permission" });
  assert.equal(logAnswer({ id: "7", logError: refused(403), jobError: refused(403) }).why, "permission");
  // The job read 404s too: no such job, or none the token may see.
  assert.equal(logAnswer({ id: "7", logError: refused(404), jobError: refused(404) }).why, "no job");
  // Any other error keeps its own words, whatever the job says.
  assert.deepEqual(logAnswer({ id: "7", logError: new GitHubError("GitHub is down", 502, ""), job: job("in_progress") }), { refused: "GitHub is down", why: "error" });
  // Read: the log, and the job's workflow, run attempt and step timings beside it; a completed job's is kept for a repeat.
  const got = logAnswer({ id: "7", log: { text: "\uFEFFline\n", cut: 12 }, job: job("completed") });
  assert.deepEqual({ file: got.file, cut: got.cut, facts: got.facts, completed: got.completed, log: got.files["job-7.log"] }, { file: "job-7.log", cut: 12, facts: "job-7.json", completed: true, log: "line\n" });
  const facts = JSON.parse(got.files["job-7.json"]);
  assert.deepEqual([facts.workflow, facts.run_attempt, facts.seconds, facts.steps[0].seconds], ["CI", 2, 90, 9]);
  assert.equal(logAnswer({ id: "7", log: { text: "x", cut: 0 }, jobError: refused(403) }).facts, null);
});

test("#1384 a job's log reaches the agent with its byte-order mark and colour codes gone, its timestamps kept, and every secret the stage holds masked", () => {
  holdSecrets(["s3cret-value-1384"]);
  try {
    assert.equal(logText("\uFEFF2026-12-17T10:00:00Z \x1b[32mok\x1b[0m token s3cret-value-1384 key stage-only-key-1384\n", ["stage-only-key-1384", undefined]), "2026-12-17T10:00:00Z ok token *** key ***\n");
  } finally {
    dropHeldSecrets();
  }
});

test("#1384 a completed job's log asked for again is answered from the file already written; a running one's is read again", async () => {
  const reads = [];
  const serve = ciServe(async (req) => {
    reads.push(req.job);
    return logAnswer({ id: req.job, log: { text: "x\n", cut: 0 }, job: job(req.job === "7" ? "completed" : "in_progress") });
  });
  const said = [];
  const ctx = { answer: async (id, line) => said.push(line), put: async () => {} };
  for (const j of ["7", "7", "8", "8"]) await serve(`req-${ID}`, `1 ${ID} log ${j}\n`, ctx);
  assert.deepEqual(reads, ["7", "8", "8"]);
  const done = said.filter((l) => l.startsWith("done "));
  assert.equal(done[0], "done job-7.log 2 0 job-7.json");
  assert.equal(done[1], done[0]);
});

test("#1384 the agent's helper asks through the hand-off directory, blocks on its answer pipe, and says where the log is and that its head was cut", async () => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const dirs = await handoffDirs(env, mkdtempSync(join(tmpdir(), "pendulum-ci-handoff-")));
  const read = async (req) => logAnswer({ id: req.job, log: { text: "2026-12-17T10:00:00.0000000Z journey.test.ts 9.18s\n", cut: 4096 }, job: job("completed") });
  const route = { dir: dirs.ci, helper: { name: CI_HELPER_NAME, text: CI_HELPER }, serve: ciServe(read), what: "CI requests" };
  const listener = await openStageRequests({ env, routes: [route] });
  try {
    assert.equal(listener.has(route), true);
    const got = await new Promise((res) => {
      const child = spawn("sh", [join(dirs.ci, CI_HELPER_NAME), "log", "7"], { env: { ...env, ...dirs.env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => res({ code, out, err }));
    });
    assert.equal(got.code, 0, got.err);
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
  assert.ok(card(true).includes(note));
  assert.ok(!card(false).includes(CI_HELPER_NAME));
  assert.ok(review(true).includes(note));
  assert.ok(!review(false).includes(CI_HELPER_NAME));
});

test("#1384 GitHub refusing an Actions read (403 that is no rate limit, or 404) becomes an error naming the permission, its status kept; anything else stays as it was", () => {
  for (const status of [403, 404]) {
    const e = new GitHubError("refused", status, "");
    const named = actionsReadError(e, "a read");
    assert.notEqual(named, e);
    assert.equal(named.status, status);
  }
  for (const e of [new GitHubError("limit", 403, "", { rateLimited: true }), new GitHubError("down", 502, ""), new Error("network")]) assert.equal(actionsReadError(e, "a read"), e);
});
