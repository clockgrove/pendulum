// The scratch scenarios' ruleset round trip (bench/lib/scenarios.mjs rulesetBody): the run's PUT drops only the merge
// queue rule, and the restore PUT carries every rule back as it was read. Plain values; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { jobsSince, pinsOff, rulesetBody, runsFrom, windowTest } from "../lib/scenarios.mjs";

test("the ruleset body drops only merge_queue, keeps the rest as read, and never empties a field the read left out", () => {
  const queue = { type: "merge_queue", parameters: { merge_method: "SQUASH", min_entries_to_merge_wait_minutes: 5 } };
  const checks = { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "test" }] } };
  const read = { id: 27425147, name: "pendulum", target: "branch", enforcement: "active", conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } }, rules: [{ type: "deletion", parameters: null }, queue, checks], _links: {} };
  const without = rulesetBody(read, { dropQueue: true });
  assert.deepEqual(without.rules, [{ type: "deletion" }, checks]);
  assert.equal("bypass_actors" in without, false);
  const restore = rulesetBody({ ...read, bypass_actors: [] });
  assert.deepEqual(restore, { name: "pendulum", target: "branch", enforcement: "active", conditions: read.conditions, bypass_actors: [], rules: [{ type: "deletion" }, queue, checks] });
});

test("a release check selects the happy path always, and each scenario whose covered paths the diff changed, with the files that matched", async () => {
  const { selectScenarios } = await import("../lib/scenarios.mjs");
  const scenarios = [
    { name: "happy", always: true, covers: [] },
    { name: "one-file", covers: ["plugin/scripts/lib/reds.mjs"] },
    { name: "a-dir", covers: ["plugin/skills/pendulum-handover/", "plugin/scripts/lib/handover.mjs"] },
    { name: "never", selectable: false, covers: ["plugin/scripts/lib/reds.mjs"] },
  ];
  assert.deepEqual(selectScenarios(["README.md"], scenarios), [{ name: "happy", files: [], always: true }]);
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/reds.mjs", "./plugin/skills/pendulum-handover/SKILL.md", "plugin/scripts/lib/reds.mjs.bak", "plugin/skills/pendulum-handover-x/SKILL.md", ""], scenarios), [
    { name: "happy", files: [], always: true },
    { name: "one-file", files: ["plugin/scripts/lib/reds.mjs"], always: false },
    { name: "a-dir", files: ["plugin/skills/pendulum-handover/SKILL.md"], always: false },
  ]);
  assert.deepEqual(selectScenarios([], scenarios).map((s) => s.name), ["happy"]);
});

test("the drill's own scenarios: the happy path is selected for any diff, cross-os-sandbox never, and every covered path exists", async () => {
  const { existsSync } = await import("node:fs");
  const { SCENARIOS, selectScenarios } = await import("../lib/scenarios.mjs");
  const root = new URL("../../", import.meta.url).pathname;
  for (const s of SCENARIOS) for (const p of s.covers ?? []) assert.ok(existsSync(`${root}${p}`), `${s.name} covers ${p}, which does not exist`);
  const every = SCENARIOS.flatMap((s) => s.covers ?? []);
  const names = selectScenarios(every).map((s) => s.name);
  assert.equal(names[0], "happy-path");
  assert.ok(!names.includes("cross-os-sandbox"));
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/base-wait.mjs"]).map((s) => s.name), ["happy-path", "base-red"]);
  // The reconcile module (lib/reconcile.mjs): every scenario that proves an Objective's state moves selects on it.
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/reconcile.mjs"]).map((s) => s.name), ["happy-path", "behind-no-queue", "merge-race", "person-thread", "conflict-pass", "split-question"]);
});

test("a scenario counts the jobs that started since it began, in runs created up to an hour before: a job that waited on its group in an earlier run is its own", () => {
  const start = "2026-12-04T05:26:21Z";
  assert.equal(runsFrom(start), "2026-12-04T04:26:21Z");
  // `work (182)` started at 05:27:20 in a run created at 05:26:05, before the start.
  const jobs = [{ name: "work (182)", started_at: "2026-12-04T05:27:20Z" }, { name: "work (170)", started_at: "2026-12-04T05:20:00Z" }, { name: "review (pendulum/182)", started_at: null }];
  assert.deepEqual(jobsSince(jobs, start).map((j) => j.name), ["work (182)", "review (pendulum/182)"]);
});

test("base-red: the test is red on every run once the default branch has it, main's own rerun included whatever its event, and green before; the cap ends it", async () => {
  const until = Date.parse("2026-12-04T07:00:00Z");
  const src = windowTest("scenario/base-red-1", until);
  const body = /export const red = ([^\n]+);/.exec(src)[1];
  const red = new Function(`return ${body}`)();
  const now = until - 60_000;
  const yes = () => true, no = () => false;
  assert.equal(red(no, now), false, "the setup PR's own runs, before main has the file");
  assert.equal(red(yes, now), true, "any run once main has it: the Objective's PR, a rerun of main's merge-group run, a worker's own run");
  assert.throws(() => red(() => { throw new Error("offline"); }, now), /offline/, "an unreadable default branch fails the test");
  assert.equal(red(yes, until), false, "past the cap");
  assert.match(src, /cat-file", "-e", "FETCH_HEAD:test\/base-red-window\.test\.mjs"/, "checks the default branch for this very file");
});

test("the release check starts only on a workflow that pins the commit under test", () => {
  const sha = "545dc873e346582d6cdec5436b3241bd64c7a4b2";
  const wf = (ref) => `      - uses: clockgrove/pendulum@${ref} # v0.10.48\n      - uses: clockgrove/pendulum@${ref}\n`;
  assert.deepEqual(pinsOff(wf(sha), sha), []);
  assert.deepEqual(pinsOff(wf("a1871631d98b62b64087bcaa8706c3beb47c954d"), sha), ["a1871631d98b62b64087bcaa8706c3beb47c954d", "a1871631d98b62b64087bcaa8706c3beb47c954d"]);
  assert.deepEqual(pinsOff("name: x\n", sha), ["no clockgrove/pendulum pin"]);
});
