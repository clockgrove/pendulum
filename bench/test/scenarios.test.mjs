// The scratch scenarios' ruleset round trip (bench/lib/scenarios.mjs rulesetBody): the run's PUT drops only the merge
// queue rule, and the restore PUT carries every rule back as it was read. Plain values; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { benchMark, benchProcess, benchRunOf, clearLeftovers, doctorRefusal, jobsSince, leftOpenCounts, leftoverComment, leftoverOf, openNumbers, pinLabel, pinRefs, releasePlan, releaseRefusal, repinWorkflow, rulesetBody, runAlive, runsFrom, scenarioRepoAllowed, SCRATCH_SET, secondCallerRaced, stopsWait, storeFiles, unpushed, windowTest } from "../lib/scenarios.mjs";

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

test("the drill's own scenarios: the happy path is selected for any diff, cross-os-sandbox and safety-only never, and every covered path exists", async () => {
  const { existsSync } = await import("node:fs");
  const { SCENARIOS, selectScenarios } = await import("../lib/scenarios.mjs");
  const root = new URL("../../", import.meta.url).pathname;
  for (const s of SCENARIOS) for (const p of s.covers ?? []) assert.ok(existsSync(`${root}${p}`), `${s.name} covers ${p}, which does not exist`);
  const every = SCENARIOS.flatMap((s) => s.covers ?? []);
  const names = selectScenarios(every).map((s) => s.name);
  assert.equal(names[0], "happy-path");
  assert.ok(!names.includes("cross-os-sandbox") && !names.includes("safety-only"));
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/base-wait.mjs"]).map((s) => s.name), ["happy-path", "base-red"]);
  // The reconcile module (lib/reconcile.mjs): every scenario that proves an Objective's state moves selects on it.
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/reconcile.mjs"]).map((s) => s.name), ["happy-path", "checks-wait", "behind-no-queue", "merge-race", "person-thread", "maintainer-hold", "late-app-thread", "conflict-pass", "split-question"]);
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

test("the release check reads every Pendulum pin from the parsed workflow", () => {
  const wf = `on: push
jobs:
  call:
    uses: clockgrove/pendulum/.github/workflows/x.yml@v0.10.48
  run:
    runs-on: ubuntu-latest
    steps:
      # - uses: clockgrove/pendulum@old
      - uses: "clockgrove/pendulum@545dc873e346582d6cdec5436b3241bd64c7a4b2" # v0.10.48
      - uses: actions/checkout@v5
`;
  assert.deepEqual(pinRefs(wf), ["v0.10.48", "545dc873e346582d6cdec5436b3241bd64c7a4b2"]);
  assert.equal(pinRefs("jobs: [unclosed"), null);
  // The repin sets every pin the guard reads, and nothing else.
  const sha = "59f092f0000000000000000000000000000000aa";
  const next = repinWorkflow(wf, sha, "v0.10.49");
  assert.deepEqual(pinRefs(next), [sha, sha]);
  assert.match(next, new RegExp(`uses: "clockgrove/pendulum@${sha}" # v0\\.10\\.49\n`));
  assert.match(next, /# - uses: clockgrove\/pendulum@old\n {6}- uses: "/);
  assert.match(next, /- uses: actions\/checkout@v5\n$/);
  assert.match(repinWorkflow(wf, sha, "v$1 $& $'"), /# v\$1 \$& \$'\n/, "a $ in the label is literal");
});

test("the repin's label is the commit's own release tag, else its short SHA, never the release before it", async () => {
  const sha = "59f092f0000000000000000000000000000000aa";
  const asked = [];
  const tagged = (...args) => (asked.push(args), Promise.resolve("v0.10.49"));
  assert.equal(await pinLabel(sha, tagged), "v0.10.49");
  assert.deepEqual(asked, [["describe", "--tags", "--exact-match", "--match", "v*", sha]]);
  assert.equal(await pinLabel(sha, () => Promise.reject(new Error("fatal: no tag exactly matches"))), "59f092f0");
});

test("a commit GitHub does not have is refused by the repin and by the release check's pin check; a failed read is no refusal", async () => {
  const sha = "59f092f0000000000000000000000000000000aa";
  const missing = (status) => (path) => (path.startsWith("repos/clockgrove/pendulum/commits/") ? Promise.reject(Object.assign(new Error("gh api"), { status })) : null);
  assert.equal(await unpushed(sha, missing(404)), "59f092f0 is not on clockgrove/pendulum: push it first");
  assert.equal(await unpushed(sha, missing(422)), "59f092f0 is not on clockgrove/pendulum: push it first");
  await assert.rejects(unpushed(sha, missing(502)));
  assert.equal(await unpushed(sha, async () => ({ sha })), null);
  // The pin check, on an idle repository whose pin is that very commit.
  const wf = { content: Buffer.from(`jobs:\n  run:\n    steps:\n      - uses: clockgrove/pendulum@${sha}\n`).toString("base64") };
  const on = (commit) => (path) => (path.includes("/issues?") || path.includes("/pulls?") ? Promise.resolve([]) : path.includes("/commits/") ? commit(path) : Promise.resolve(wf));
  const check = (commit) => releaseRefusal("clockgrove/pendulum-scratch-2", { sha, head: "v0.10.49", read: on(commit), commitOf: async (r) => r });
  assert.equal(await check(missing(404)), "v0.10.49 (59f092f0 is not on clockgrove/pendulum: push it first)");
  assert.equal(await check(async () => ({ sha })), null);
});

test("scenarios run on any of the scratch set, whatever its case, or the exact --allow-repo; nothing else", () => {
  assert.equal(SCRATCH_SET.length, 5);
  for (const r of SCRATCH_SET) assert.ok(scenarioRepoAllowed(r) && scenarioRepoAllowed(r.toUpperCase()), r);
  assert.ok(!scenarioRepoAllowed("clockgrove/pendulum-scratch-6"));
  assert.ok(!scenarioRepoAllowed("clockgrove/pendulum"));
  assert.ok(scenarioRepoAllowed("acme/sandbox", "acme/sandbox"));
  assert.ok(!scenarioRepoAllowed("acme/Sandbox", "acme/sandbox"));
});

test("a release check: the rest side by side on scratch, each settings-changing scenario on its own spare in a fixed order, the extras queued", () => {
  const [scratch, s2, s3, s4, s5] = SCRATCH_SET;
  const all = releasePlan(["happy-path", "behind-no-queue", "merge-race", "person-thread", "conflict-pass", "base-red"]);
  assert.deepEqual(all.together, [{ name: "happy-path", repo: scratch }, { name: "person-thread", repo: scratch }]);
  assert.deepEqual(all.alone, [{ name: "behind-no-queue", repo: s2 }, { name: "merge-race", repo: s3 }, { name: "conflict-pass", repo: s4 }, { name: "base-red", repo: s5 }]);
  assert.deepEqual([all.queued, all.repos], [[], [scratch, s2, s3, s4, s5]]);
  // Its home whatever else is selected.
  assert.deepEqual(releasePlan(["happy-path", "base-red"]), { together: [{ name: "happy-path", repo: scratch }], alone: [{ name: "base-red", repo: s5 }], queued: [], repos: [scratch, s5] });
  // Six settings-changing scenarios on four spares: the fifth takes the spare no selected one calls home, the sixth waits.
  const scenarios = ["a", "b", "c", "d", "e", "f"].map((name) => ({ name, shared: true })).concat({ name: "z" });
  assert.deepEqual(releasePlan(["z", "a", "c", "d", "e", "f"], { scenarios }), { together: [{ name: "z", repo: scratch }], alone: [{ name: "a", repo: s2 }, { name: "c", repo: s4 }, { name: "d", repo: s5 }, { name: "e", repo: s3 }], queued: ["f"], repos: [scratch, s2, s4, s5, s3] });
  assert.deepEqual(releasePlan(["a", "b", "c", "d", "e", "f"], { scenarios }).queued, ["e", "f"]);
});

test("a release check refuses a repository doctor finds not ready, naming each FAIL check; WARNs refuse nothing", async () => {
  const repo = "clockgrove/pendulum-scratch-4";
  const report = (ready, checks) => async (r) => (assert.equal(r, repo), JSON.stringify({ ready, failures: checks.filter((c) => c.status === "FAIL").length, checks }));
  const warn = { name: "codex tier", status: "WARN", detail: "Standard assumed", fix: "x" };
  const fail = { name: "merge commit message", status: "FAIL", detail: "squash merges default to the PR title", fix: "set it" };
  assert.match(await doctorRefusal(repo, report(false, [warn, fail])), /^clockgrove\/pendulum-scratch-4: doctor is not ready \(1 failure\(s\)\): merge commit message: squash merges default to the PR title; /);
  assert.equal(await doctorRefusal(repo, report(true, [warn, { name: "app token", status: "PASS", detail: "" }])), null);
  assert.match(await doctorRefusal(repo, async () => "doctor: usage"), /doctor gave no report/);
});

test("a run's own issue it just closed is not left open, though the open list still names it", () => {
  const opened = { issues: new Set([455]), prs: new Set([456]) };
  assert.deepEqual(leftOpenCounts({ opened, ownOpen: { issues: [], prs: [] }, listed: { issues: [455, 12], prs: [] } }), { issues: 1, prs: 0 });
});

test("an item GitHub's open list still returns after it closed is not open: its own state decides", async () => {
  const listed = { issues: [{ number: 43, state: "closed" }, { number: 44, state: "open" }, { number: 45, state: "open", pull_request: {} }], pulls: [{ number: 45, state: "open" }, { number: 46, state: "closed" }] };
  const read = async (path) => (path.includes("/pulls?") ? listed.pulls : listed.issues);
  assert.deepEqual(await openNumbers("clockgrove/pendulum-scratch-2", read), { issues: [44], prs: [45] });
});

test("#1021: a stage over its GitHub calls bar is named from its own usage record, GraphQL apart, the bar per ten minutes of its process", async () => {
  const { stageCallsOver } = await import("../lib/scenarios.mjs");
  const rec = (artifact, counted, graphql, minutes) => ({ artifact, githubCalls: { counted, byPurpose: { graphql }, ms: minutes * 60_000 } });
  const records = [rec("pendulum-usage-7-review", 121, 22, 10), rec("pendulum-usage-7-review", 80, 22, 10), rec("pendulum-usage-7", 120, 10, 14), rec("pendulum-usage-7", 60, 0, 3)];
  assert.deepEqual(stageCallsOver(records), { over: [{ stage: "review", core: 99, bar: 60 }, { stage: "work", core: 110, bar: 98 }], unchecked: [] });
  // Nothing checked is no pass: a record missing, or a stage with no calls recorded.
  assert.deepEqual(stageCallsOver([rec("pendulum-usage-7", 60, 0, 3), { artifact: "pendulum-usage-7-review" }], { missing: ["pendulum-usage-7-review"] }).unchecked.length, 2);
});

test("#1146: a merge wait ends on GitHub's facts: merged, or a PR that will not merge (closed, removed by the queue since the enqueue, conflicting)", async () => {
  const { mergeOutcome } = await import("../lib/scenarios.mjs");
  const facts = (more) => ({ merged: false, closed: false, queued: true, conflicting: false, removals: [], ...more });
  assert.deepEqual(mergeOutcome(facts({ merged: true, queued: false, removals: ["merged"] }), { removedBefore: 0 }), { merged: true });
  assert.equal(mergeOutcome(facts()), null, "queued, on its way");
  // The queue's removal for its own merge, read before `merged` flips, is no stop.
  assert.equal(mergeOutcome(facts({ queued: false, removals: ["merged"] })), null);
  assert.ok(mergeOutcome(facts({ queued: false, removals: ["merge_conflict"] }), { removedBefore: 0 }).stuck);
  // A removal before this enqueue (an earlier try) is not this one's.
  assert.equal(mergeOutcome(facts({ removals: ["merge_conflict"] }), { removedBefore: 1 }), null);
  assert.ok(mergeOutcome(facts({ queued: false, conflicting: true })).stuck);
  assert.ok(mergeOutcome(facts({ closed: true })).stuck);
});

test("#1146: store-cache runs only on a workflow with the template's store cache steps, and sets its own install in the env block", async () => {
  const { readFileSync } = await import("node:fs");
  const { storeCacheGaps, withEnvLine, workflowSetting } = await import("../lib/scenarios.mjs");
  const { renderWorkflow } = await import("../../plugin/scripts/setup.mjs");
  const { parseYaml } = await import("../../plugin/scripts/lib/yaml.mjs");
  const template = readFileSync(new URL("../../plugin/workflow-template.yml", import.meta.url), "utf8");
  const text = renderWorkflow(template, { action: "clockgrove/pendulum@v0.0.0", install: "none" });
  assert.deepEqual(storeCacheGaps(parseYaml(text)), []);
  // A file rendered before the cache steps came: every gap named.
  const old = parseYaml(text);
  for (const job of ["work", "review"]) old.jobs[job].steps = old.jobs[job].steps.filter((st) => !String(st.uses).startsWith("actions/cache/"));
  assert.equal(storeCacheGaps(old).length, 3);
  // The sandbox route has no work or review job.
  assert.equal(storeCacheGaps(parseYaml(renderWorkflow(template, { action: "clockgrove/pendulum@v0.0.0", sandbox: "vercel" }))).length, 3);
  const install = (t) => workflowSetting(parseYaml(t), { input: "install", env: "PENDULUM_INSTALL", mode: "work" });
  assert.equal(install(text), "none");
  const set = withEnvLine(text, "PENDULUM_INSTALL", "  PENDULUM_INSTALL: auto # the scenario's");
  assert.equal(install(set), "auto");
  assert.deepEqual(Object.keys(parseYaml(set).env), Object.keys(parseYaml(text).env), "the key's own line, nothing added");
  assert.equal(install(withEnvLine("name: x\nenv:\n  A: 1\n", "PENDULUM_INSTALL", "  PENDULUM_INSTALL: auto")), "auto");
  assert.throws(() => withEnvLine("name: x\n", "PENDULUM_INSTALL", "  PENDULUM_INSTALL: auto"));
});

test("#1146: a scratch workflow is its commit's render only when every pin is that commit and the rest is the render, the pin's label aside; the release check refuses one that is not", async () => {
  const { firstDifference, rendered } = await import("../lib/render.mjs");
  const sha = "59f092f0000000000000000000000000000000aa";
  const other = "e8b0f07bc55685963bb342fbb53f179fd1dbbb36";
  const wf = (pin, label, extra = "") => `jobs:\n  work:\n    steps:\n      - uses: clockgrove/pendulum@${pin} # ${label}\n${extra}`;
  const after = wf(sha, "v0.10.87");
  assert.equal(rendered({ before: after, after }, sha, "v0.10.87"), true);
  assert.equal(rendered({ before: wf(sha, "59f092f0"), after }, sha, "v0.10.87"), true, "a short-SHA label written before the tag");
  assert.equal(rendered({ before: wf(other, "v0.10.86"), after }, sha, "v0.10.87"), false, "pinned elsewhere");
  const stale = wf(sha, "v0.10.87", "      - uses: actions/cache/save@v6\n");
  assert.equal(rendered({ before: after, after: stale }, sha, "v0.10.87"), false, "another template's jobs");
  assert.equal(firstDifference(after, stale), 5);
  assert.equal(firstDifference(after, after), 0);
  const read = (path) => (path.includes("/issues?") || path.includes("/pulls?") ? Promise.resolve([]) : path.includes("/commits/") ? Promise.resolve({ sha }) : Promise.resolve({ content: Buffer.from(after).toString("base64") }));
  const check = (same) => releaseRefusal("clockgrove/pendulum-scratch-2", { sha, head: "v0.10.87", read, commitOf: async (r) => r, render: async () => ({ same, line: 5 }) });
  assert.equal(await check(true), null);
  assert.notEqual(await check(false), null);
});

test("merge-race: the second caller met Pendulum's merge when its own went through or the PR read merged right after GitHub refused it, whatever the refusal's words", () => {
  assert.equal(secondCallerRaced({ status: 200, message: "merged", mergedThen: true }), true);
  assert.equal(secondCallerRaced({ status: 405, message: "Pull Request is not mergeable", mergedThen: true }), true);
  assert.equal(secondCallerRaced({ status: 405, message: "Pull Request is already merged", mergedThen: false }), false);
  assert.equal(secondCallerRaced({ status: 405, message: "Merge already in progress", mergedThen: null }), false);
});

test("store-cache adds its dev dependency to the repository's own package.json and lockfile, keeping theirs", () => {
  const pkg = `${JSON.stringify({ name: "s", private: true, dependencies: { pg: "8.23.1" } }, null, 2)}\n`;
  const pgEntry = { version: "8.23.1", resolved: "https://registry.npmjs.org/pg/-/pg-8.23.1.tgz" };
  const lock = `${JSON.stringify({ name: "s", lockfileVersion: 3, requires: true, packages: { "": { name: "s", dependencies: { pg: "8.23.1" } }, "node_modules/pg": pgEntry } }, null, 2)}\n`;
  const out = storeFiles(pkg, lock);
  const [p, l] = [JSON.parse(out.pkg), JSON.parse(out.lock)];
  assert.deepEqual(p.dependencies, { pg: "8.23.1" });
  assert.deepEqual(l.packages[""].dependencies, p.dependencies);
  assert.deepEqual(l.packages[""].devDependencies, p.devDependencies);
  assert.deepEqual(l.packages["node_modules/pg"], pgEntry);
  assert.equal(l.packages["node_modules/is-number"].version, p.devDependencies["is-number"]);
  assert.deepEqual(storeFiles(out.pkg, out.lock), out, "a second run changes nothing");
  assert.deepEqual(Object.keys(JSON.parse(storeFiles(pkg, null).lock).packages), ["", "node_modules/is-number"], "no lockfile: one with only the dev dependency");
});

test("v0.10.100 #901: a wait on an Objective's progress ends when it is closed, Blocked or asks a Question, unless the scenario waits through that end", () => {
  const issue = (state, ...labels) => ({ state, labels: ["pendulum:objective", ...labels] });
  assert.equal(stopsWait(issue("OPEN", "pendulum:running")), null);
  assert.equal(stopsWait(issue("OPEN", "pendulum:blocked")), "blocked");
  assert.equal(stopsWait(issue("OPEN", "pendulum:question")), "question");
  assert.equal(stopsWait(issue("CLOSED")), "closed");
  // split-question's part 1: its answered Question stays labelled until the answer pass reads it; a Block still ends it.
  assert.equal(stopsWait(issue("OPEN", "pendulum:question"), ["question"]), null);
  assert.equal(stopsWait(issue("OPEN", "pendulum:blocked"), ["question"]), "blocked");
});

test("the bench's mark reads back as the run it names, its JSON unable to close the comment; a body without one, or with Pendulum's own markers, names none", () => {
  const run = { run: "scenario late-app-thread", startedAt: "2026-12-14T22:31:00Z", ...benchProcess(), restore: "a/-->b.yml" };
  const body = `## Goal\nx\n\n${benchMark(run)}\r\n`;
  assert.equal(body.split("-->").length, 2);
  assert.deepEqual(benchRunOf(body), run);
  assert.equal(benchRunOf("<!-- pendulum:901:blocked:crash:1 -->\nBlocked (crash)"), null);
  assert.equal(benchRunOf("<!-- pendulum-bench not json -->"), null);
  assert.equal(benchRunOf(null), null);
});

test("a run's process reads alive while it runs on this machine; once it exits, or its pid is another process's, not; another machine's cannot be read", () => {
  const me = benchProcess();
  assert.equal(runAlive(me), true);
  assert.equal(runAlive({ ...me, since: me.since + 1 }), false);
  assert.equal(runAlive({ ...me, pid: spawnSync(process.execPath, ["-e", ""]).pid, since: null }), false);
  assert.equal(runAlive({ ...me, host: "0123456789ab" }), null);
});

test("a leftover is what the bench filed (its mark, or Pendulum's PR of an issue that has it) for a run that is over; a person's, a live run's, another machine's and a cleanup PR are not", () => {
  const repo = "clockgrove/pendulum-scratch";
  const run = { run: "scenario late-app-thread", startedAt: "2026-12-14T22:31:00Z", host: "0123456789ab", pid: 41 };
  const marked = (r = run) => `Filed by the bench.\n\n${benchMark(r)}\n`;
  const pr = (ref, body = "Pendulum's PR", from = repo) => ({ number: 902, body, head: { ref, repo: { full_name: from } } });
  const judge = (item, alive = false) => leftoverOf(item, { repo, issueBody: (n) => (n === 901 ? marked() : "A person's issue."), alive: () => alive });
  assert.deepEqual(judge({ number: 901, body: marked() }), { verdict: "leftover", run });
  assert.deepEqual(judge(pr("pendulum/901")), { verdict: "leftover", run });
  assert.equal(judge(pr("scenario/behind-1214", marked())).verdict, "leftover");
  // Not the bench's: a person's issue, Pendulum's PR of a person's Objective, a branch only named like one, a fork's.
  for (const item of [{ number: 7, body: "A person's issue." }, pr("pendulum/7"), pr("pendulum/901/x"), pr("pendulum/0901"), pr("pendulum/901", "x", "someone/pendulum-scratch")]) assert.deepEqual(judge(item), { verdict: "foreign", run: null });
  assert.equal(judge({ number: 901, body: marked() }, true).verdict, "live");
  assert.equal(judge({ number: 901, body: marked() }, null).verdict, "unread");
  assert.equal(judge(pr("scenario/restore-1214-2", marked({ ...run, restore: ".github/workflows/pendulum.yml" }))).verdict, "restore");
  assert.equal(judge(pr("scenario/restore-1214-2", marked({ ...run, restore: ".github/workflows/pendulum.yml" })), true).verdict, "live");
});

test("before a release check, leftovers are closed, PRs first, each with a comment naming its run; with anything else open nothing is touched and the refusal names it", async () => {
  const repo = "clockgrove/pendulum-scratch";
  const run = { run: "scenario late-app-thread", startedAt: "2026-12-14T22:31:00Z", host: "0123456789ab", pid: 41 };
  const left = { number: 901, state: "open", title: "Add digitProductOf21(n)", body: `x\n\n${benchMark(run)}\n` };
  const prOf = { number: 902, state: "open", title: "digitProductOf21", body: "Pendulum's PR", head: { ref: "pendulum/901", repo: { full_name: repo } } };
  const person = { number: 903, state: "open", title: "A person's bug", body: "It breaks." };
  const read = (issues) => async (path) => (path.includes("/pulls?") ? [prOf] : path.includes("/issues?") ? [...issues, { ...prOf, pull_request: {} }] : null);
  const closed = [];
  const close = async (item, comment) => closed.push([item.number, comment]);
  const by = "the bench's release check";
  const refused = await clearLeftovers(repo, { read: read([left, person]), close, alive: () => false, by });
  assert.deepEqual([refused.left, closed, typeof refused.refusal], [[], [], "string"]);
  assert.deepEqual(await clearLeftovers(repo, { read: read([left]), close, alive: () => false, by }), { refusal: null, left: [902, 901] });
  assert.deepEqual(closed, [[902, leftoverComment(run, by)], [901, leftoverComment(run, by)]]);
  // The idle check after it leaves out what was just closed (or, in a dry run, would be); anything else open refuses.
  const sha = "59f092f0000000000000000000000000000000aa";
  const wf = { content: Buffer.from(`jobs:\n  run:\n    steps:\n      - uses: clockgrove/pendulum@${sha}\n`).toString("base64") };
  const idle = (issues) => async (path) => (path.includes("/issues?") ? issues : path.includes("/pulls?") ? [prOf] : path.includes("/commits/") ? { sha } : wf);
  const check = (issues) => releaseRefusal(repo, { sha, head: "v0.10.101", read: idle(issues), commitOf: async (r) => r, skip: new Set([901, 902]) });
  assert.equal(await check([left]), null);
  assert.equal(typeof (await check([left, person])), "string");
});
