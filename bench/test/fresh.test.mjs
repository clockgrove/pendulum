// The release check's own repositories (bench/lib/fresh.mjs): which repository is a bench one (the only test a deletion
// passes), their names, a rate limit's wait, and what each scenario starts from. Plain values; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseYaml } from "../../plugin/scripts/lib/yaml.mjs";
import { benchName, benchNamed, freshPlan, isBenchRepo, MAX_CONCURRENT, rateWaitMs, runId, SECONDARY_WAIT_MS, startingFiles } from "../lib/fresh.mjs";
import { SCENARIOS } from "../lib/scenarios.mjs";

test("a bench repository is in clockgrove, named pendulum-bench-*, and carries the topic; lacking any one, it is not", () => {
  const bench = { owner: { login: "clockgrove" }, name: "pendulum-bench-1214-0330-a1f-happy-path", topics: ["pendulum-bench"] };
  assert.equal(isBenchRepo(bench), true);
  assert.equal(isBenchRepo({ ...bench, owner: { login: "Clockgrove" } }), true);
  assert.equal(isBenchRepo({ ...bench, owner: { login: "acme" } }), false);
  assert.equal(isBenchRepo({ ...bench, name: "pendulum-scratch-5" }), false);
  assert.equal(isBenchRepo({ ...bench, topics: [] }), false);
  assert.equal(isBenchRepo({ ...bench, topics: undefined }), false);
  assert.equal(isBenchRepo(null), false);
});

test("a bench repository's name: the run and the scenario (and a second one's role), within GitHub's 100 characters", () => {
  const run = runId(new Date("2026-12-14T03:30:59Z"), "a1f");
  assert.equal(run, "1214-0330-a1f");
  assert.equal(benchName(run, "cross-repo-blocker", "blocker"), "clockgrove/pendulum-bench-1214-0330-a1f-cross-repo-blocker-blocker");
  assert.equal(benchNamed(benchName(run, "happy-path")), true);
  assert.equal(benchNamed("clockgrove/pendulum-scratch-5"), false);
  assert.equal(benchNamed("acme/pendulum-bench-1214-0330-a1f-happy-path"), false);
  assert.throws(() => benchName(run, "x".repeat(90)));
  for (const s of SCENARIOS) assert.doesNotThrow(() => benchName(run, s.name, s.fresh?.second ?? ""), s.name);
});

test("a rate limit waits what GitHub's headers ask, else until the quota's reset, else GitHub's minute; any other failure is no wait", () => {
  const now = 1_000_000;
  assert.equal(rateWaitMs({ rateLimited: true, waitMs: 7_000 }, now), 7_000);
  assert.equal(rateWaitMs({ rateLimited: true, resetAt: now + 30_000 }, now), 30_000);
  assert.equal(rateWaitMs({ rateLimited: true }, now), SECONDARY_WAIT_MS);
  assert.equal(rateWaitMs({ status: 403 }, now), null);
});

test("each scenario starts from its own fresh plan: the queue, settings, env lines and files it states over the defaults", () => {
  const plan = (name) => freshPlan(SCENARIOS.find((s) => s.name === name));
  const happy = plan("happy-path");
  assert.equal(happy.queue, true);
  assert.equal(happy.settings.allow_auto_merge, false);
  assert.equal(happy.variables.PENDULUM_MAX_CONCURRENT, String(MAX_CONCURRENT));
  assert.equal(happy.second, null);
  assert.deepEqual([plan("merge-turns").queue, plan("merge-turns").settings.allow_auto_merge], [false, true]);
  assert.equal(plan("cross-repo-blocker").second, "blocker");
  const env = (name) => parseYaml(startingFiles(plan(name))[".github/workflows/pendulum.yml"]).env;
  assert.equal(env("happy-path").PENDULUM_CI_CHECKS, "test");
  assert.equal(env("checks-wait").PENDULUM_CI_CHECKS, "test, bench-hold");
  assert.equal(env("safety-only").PENDULUM_REVIEW_POLICY, "safety-only");
  assert.equal(env("store-cache").PENDULUM_INSTALL, "auto");
  const store = startingFiles(plan("store-cache"));
  assert.ok(Object.keys(JSON.parse(store["package.json"]).devDependencies ?? {}).length > 0);
  assert.deepEqual(Object.keys(startingFiles(happy)).sort(), [".github/workflows/ci.yml", ".github/workflows/pendulum.yml", ".gitignore", "AGENTS.md", "README.md", "package-lock.json", "package.json", "src/math.mjs", "test/math.test.mjs"]);
});
