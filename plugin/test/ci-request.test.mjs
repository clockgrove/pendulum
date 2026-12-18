import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CI_HELPER, CI_HELPER_NAME, checksText, ciServe, logText, parseCiRequest } from "../scripts/lib/ci-request.mjs";
import { GitHubError, actionsReadError } from "../scripts/lib/github.mjs";
import { handoffDirs } from "../scripts/lib/handoff.mjs";
import { dropHeldSecrets, holdSecrets } from "../scripts/lib/inputs.mjs";
import { requestListener } from "../scripts/lib/stage-requests.mjs";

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

/** Run the helper as the agent would, with `env`; resolves {code, out, err}. */
function helper(dir, args, env) {
  return new Promise((res) => {
    const child = spawn("sh", [join(dir, CI_HELPER_NAME), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => res({ code, out, err }));
  });
}

test("#1384 the agent's helper gets the head's check runs and a job's log through the hand-off directory; a refusal and a bad request end it with their own codes", async () => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const dirs = await handoffDirs(env, mkdtempSync(join(tmpdir(), "pendulum-ci-handoff-")));
  const sha = "a".repeat(40);
  const runs = [{ id: 7, name: "tests", status: "completed", conclusion: "success", app: { slug: "github-actions" } }];
  // GitHub's answers as plain values: the head's check runs, job 7's log; any other job refused as GitHub refuses it.
  const read = async (req) => {
    if (req.ask === "checks") return { file: `checks-${sha}.json`, text: checksText(sha, runs) };
    if (req.job === "7") return { file: "job-7.log", text: logText("2026-12-17T10:00:00.0000000Z journey.test.ts 9.18s\n") };
    throw actionsReadError(new GitHubError("refused", 403, ""), "a read");
  };
  const listener = await requestListener({ dir: dirs.ci, env, helper: { name: CI_HELPER_NAME, text: CI_HELPER }, serve: ciServe(read), what: "CI requests", listMs: { host: 50, sandbox: 50 } });
  try {
    const agent = { ...env, ...dirs.env };
    const checks = await helper(dirs.ci, ["checks"], agent);
    assert.equal(checks.code, 0, checks.err);
    assert.deepEqual(JSON.parse(checks.out).checks.map((c) => [c.id, c.actions]), [[7, true]]);
    const got = await helper(dirs.ci, ["log", "7"], agent);
    assert.equal(got.code, 0, got.err);
    assert.equal(readFileSync(join(dirs.ci, "job-7.log"), "utf8"), "2026-12-17T10:00:00.0000000Z journey.test.ts 9.18s\n");
    assert.equal((await helper(dirs.ci, ["log", "8"], agent)).code, 3);
    assert.equal((await helper(dirs.ci, ["log", "x"], agent)).code, 2);
    assert.equal((await helper(dirs.ci, ["checks"], { ...env, PENDULUM_CI: "" })).code, 2);
  } finally {
    listener.stop();
  }
});

test("#1384 a job's log reaches the agent with every held secret masked and its colour codes gone, its timestamps kept", () => {
  holdSecrets(["s3cret-value-1384"]);
  try {
    assert.equal(logText("2026-12-17T10:00:00Z \x1b[32mok\x1b[0m token s3cret-value-1384\n"), "2026-12-17T10:00:00Z ok token ***\n");
  } finally {
    dropHeldSecrets();
  }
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
