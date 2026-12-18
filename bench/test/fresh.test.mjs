// The release check's own repositories (bench/lib/fresh.mjs): which repository is a bench one (the only test a deletion
// passes), their names, a rate limit's wait, and what each scenario starts from. Plain values; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseYaml } from "../../plugin/scripts/lib/yaml.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BENCH_DESCRIPTION, benchName, benchNamed, freshPlan, grantState, isBenchRepo, lockVerdict, MAX_CONCURRENT, rateWaitMs, runId, SECONDARY_WAIT_MS, startingFiles, takeBenchLock } from "../lib/fresh.mjs";
import { SCENARIOS } from "../lib/scenarios.mjs";

test("a bench repository is in clockgrove, named pendulum-bench-*, and carries the topic or the bench description; lacking any one, it is not", () => {
  const bench = { owner: { login: "clockgrove" }, name: "pendulum-bench-1214-0330-a1f-happy-path", topics: ["pendulum-bench"] };
  assert.equal(isBenchRepo(bench), true);
  assert.equal(isBenchRepo({ ...bench, owner: { login: "Clockgrove" } }), true);
  assert.equal(isBenchRepo({ ...bench, owner: { login: "acme" } }), false);
  assert.equal(isBenchRepo({ ...bench, name: "pendulum-practice" }), false);
  assert.equal(isBenchRepo({ ...bench, topics: [] }), false);
  assert.equal(isBenchRepo({ ...bench, topics: undefined }), false);
  // One whose topic call never landed: its create call's description marks it.
  const untagged = { ...bench, topics: [], description: BENCH_DESCRIPTION };
  assert.equal(isBenchRepo(untagged), true);
  assert.equal(isBenchRepo({ ...untagged, description: `${BENCH_DESCRIPTION}.` }), false);
  assert.equal(isBenchRepo({ ...untagged, owner: { login: "acme" } }), false);
  assert.equal(isBenchRepo({ ...untagged, name: "pendulum-practice" }), false);
  assert.equal(isBenchRepo(null), false);
});

test("a bench repository's name: the run and the scenario (and a second one's role), within GitHub's 100 characters", () => {
  const run = runId(new Date("2026-12-14T03:30:59Z"), "a1f");
  assert.equal(run, "1214-0330-a1f");
  assert.equal(benchName(run, "cross-repo-blocker", "blocker"), "clockgrove/pendulum-bench-1214-0330-a1f-cross-repo-blocker-blocker");
  assert.equal(benchNamed(benchName(run, "happy-path")), true);
  assert.equal(benchNamed("clockgrove/pendulum"), false);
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
  assert.deepEqual([happy.checks, plan("unchecked-merge").checks], [["test"], []]);
  const env = (name) => parseYaml(startingFiles(plan(name))[".github/workflows/pendulum.yml"]).env;
  assert.equal(env("happy-path").PENDULUM_CI_CHECKS, "test");
  assert.equal(env("checks-wait").PENDULUM_CI_CHECKS, "test, bench-hold");
  assert.equal(env("safety-only").PENDULUM_REVIEW_POLICY, "safety-only");
  assert.equal(env("store-cache").PENDULUM_INSTALL, "auto");
  const store = startingFiles(plan("store-cache"));
  assert.ok(Object.keys(JSON.parse(store["package.json"]).devDependencies ?? {}).length > 0);
  assert.deepEqual(Object.keys(startingFiles(happy)).sort(), [".github/workflows/ci.yml", ".github/workflows/pendulum.yml", ".gitignore", "AGENTS.md", "README.md", "package-lock.json", "package.json", "src/math.mjs", "test/math.test.mjs"]);
});

test("the bench lock: taken when free or its holder is gone, refused while its holder runs", () => {
  assert.equal(lockVerdict(null, false), "take");
  assert.equal(lockVerdict({ pid: 42 }, true), "refuse");
  assert.equal(lockVerdict({ pid: 42 }, false), "take over");
  const path = join(mkdtempSync(join(tmpdir(), "bench-lock-")), "bench.lock");
  assert.equal(takeBenchLock("first", { path }), null);
  assert.equal(typeof takeBenchLock("second", { path }), "string"); // refused: the holder runs (this process)
  writeFileSync(path, JSON.stringify({ pid: 42, at: "then", what: "a killed check" }));
  assert.equal(takeBenchLock("third", { path, alive: () => false }), null);
});

test("a secret's grant: listed once its repository list names the repository, else again until the make's deadline", () => {
  const page = { repositories: [{ id: 1 }, { id: 2 }] };
  assert.equal(grantState([page], 2, 0, 10), "listed");
  assert.equal(grantState(page, 2, 0, 10), "listed");
  assert.equal(grantState([page], 3, 5, 10), "again");
  assert.equal(grantState([page], 3, 11, 10), "expired");
});
