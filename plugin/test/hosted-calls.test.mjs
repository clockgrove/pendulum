import "./temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hostedCalls } from "../scripts/lib/hosted-calls.mjs";

test("hosted responses separate the default job token, each minted App token and unverified credentials", () => {
  const job = "synthetic-job", app = "synthetic-app", renewed = "synthetic-renewal";
  const counter = hostedCalls(job);
  counter.minted(app);
  counter.minted(renewed);
  const headers = new Headers({
    "x-ratelimit-resource": "core", "x-ratelimit-limit": "1000", "x-ratelimit-used": "17",
    "x-ratelimit-remaining": "983", "x-ratelimit-reset": "1800000000", "x-unrelated": "sensitive",
  });
  counter.response("actions/runs/#/jobs", "GET", 200, headers, job);
  counter.response("actions/runs/#/jobs", "GET", 304, headers, job);
  counter.response("POST issues/#/comments", "POST", 201, new Headers(), app);
  counter.response("POST issues/#/comments", "POST", 403, new Headers(), renewed);
  counter.response("repository-private-route/sensitive", "GET", 429,
    new Headers({ "x-ratelimit-resource": "sensitive", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "sensitive" }), "synthetic-override");
  assert.deepEqual(counter.summary(), {
    job: { routes: { "GET actions/runs/#/jobs": { n: 1, free: 1 } }, quotas: { core: { limit: 1000, used: 17, remaining: 983, reset: 1800000000 } } },
    app: { routes: { "POST issues": { n: 2, free: 0 } }, quotas: {} },
    other: { routes: { "GET other": { n: 1, free: 0 } }, quotas: { other: { remaining: 0 } } },
  });
});

test("controller exit prints one summary on success and failure and leaves ordinary local commands quiet", () => {
  const launch = (script, args, source) => spawnSync(process.execPath,
    [fileURLToPath(new URL("../scripts/" + script, import.meta.url)), ...args],
    { encoding: "utf8", env: { HOME: process.env.HOME, ...(source ? { PENDULUM_HOSTED_TOKEN_SOURCE: source } : {}) } });
  const count = (r) => (r.stderr.match(/Hosted GitHub HTTP responses \{\}/g) ?? []).length;
  const success = launch("objective-harness.mjs", ["--repo", "example/project", "--issue", "0"], "job");
  const failure = launch("dispatch.mjs", [], "override");
  const local = launch("objective-harness.mjs", ["--repo", "example/project", "--issue", "0"], "");
  assert.deepEqual([success.status, count(success), failure.status, count(failure), local.status, count(local)], [0, 1, 1, 1, 0, 0]);
});

test("the hosted step's declared source is authoritative when a job token input was overridden", () => {
  const program = `
    const { countCall, takeCalls } = await import(new URL("./lib/github.mjs", (await import("node:url")).pathToFileURL(process.argv[1])));
    const response = (url) => ({ url, status: 200, headers: new Headers() });
    countCall(process.env.GITHUB_GRAPHQL_URL, "POST", response(process.env.GITHUB_GRAPHQL_URL), "input-marker");
    countCall(process.env.GITHUB_API_URL + "/repos/a/b/actions/artifacts/10/zip", "GET", response("https://storage.invalid/private"), "input-marker");
    if (!takeCalls().by.has("graphql")) process.exitCode = 2;
  `;
  const script = fileURLToPath(new URL("../scripts/dispatch.mjs", import.meta.url));
  for (const [source, expected] of [["job", "job"], ["job-env", "other"], ["override", "other"]]) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", program, script],
      { encoding: "utf8", env: { HOME: process.env.HOME, PENDULUM_HOSTED_TOKEN_SOURCE: source, GITHUB_API_URL: "https://enterprise.invalid/api/v3", GITHUB_GRAPHQL_URL: "https://enterprise.invalid/api/graphql", PENDULUM_INPUT_GITHUB_TOKEN: "input-marker", GITHUB_TOKEN: "env-marker" } });
    assert.equal(child.status, 0, child.stderr);
    const line = child.stderr.match(/^\[pendulum\] Hosted GitHub HTTP responses (.*)$/m);
    assert.deepEqual(JSON.parse(line[1]), { [expected]: { routes: { "POST graphql": { n: 1, free: 0 } }, quotas: {} } });
  }
});
