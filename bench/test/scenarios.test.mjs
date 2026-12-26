// The bench scenarios' pure parts (bench/lib/scenarios.mjs): selection, pins, waits and merge facts. Plain values; no
// network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { activeOver, statusesOver, afterPush, caughtUp, draftedAfter, answerNow, doctorRefusal, ENDED, jobsSince, pinLabel, pinRefs, repinWorkflow, reviewedHead, runsFrom, secondCallerRaced, settledTicks, stopsWait, storeFiles, tickAfter, unpushed, whileRunsPoll, reviewAsk, windowTest, writerTold } from "../lib/scenarios.mjs";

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
  assert.deepEqual(selectScenarios(["plugin/scripts/lib/reconcile.mjs"]).map((s) => s.name), ["happy-path", "checks-wait", "behind-no-queue", "merge-race", "person-thread", "maintainer-hold", "late-app-thread", "conflict-pass", "split-question", "stop-in-review", "setup-resume", "github-fails"]);
});

test("a scenario counts the jobs that started since it began, in runs created up to an hour before: a job that waited on its group in an earlier run is its own", () => {
  const start = "2026-12-04T05:26:21Z";
  assert.equal(runsFrom(start), "2026-12-04T04:26:21Z");
  // `work (182)` started at 05:27:20 in a run created at 05:26:05, before the start.
  const jobs = [{ name: "work (182)", started_at: "2026-12-04T05:27:20Z" }, { name: "work (170)", started_at: "2026-12-04T05:20:00Z" }, { name: "review (pendulum/182)", started_at: null }];
  assert.deepEqual(jobsSince(jobs, start).map((j) => j.name), ["work (182)", "review (pendulum/182)"]);
});

test("cross-repo-blocker judges settled ticks: none while one is in flight, and a tick running at the blocker's close that started the Objective decides", () => {
  const job = (run_id, name, started_at, completed_at, conclusion = "success", status = "completed") => ({ run_id, name, started_at, completed_at, conclusion, status });
  // A release check's ticks: the activation's tick, the drill's held tick (queued behind it, running at the close,
  // 09:18:21) that started #1, and the drill's tick after the close, which found #1 Running.
  const jobs = [
    job(45742, "dispatch", "2026-12-16T09:17:51Z", "2026-12-16T09:18:11Z"),
    job(45742, "work", "2026-12-16T09:18:11Z", "2026-12-16T09:18:11Z", "skipped"),
    job(45993, "dispatch", null, null, "cancelled"),
    job(55283, "dispatch", "2026-12-16T09:18:13Z", "2026-12-16T09:18:30Z"),
    job(55283, "work (1)", "2026-12-16T09:18:33Z", null, null, "in_progress"),
    job(48537, "dispatch", "2026-12-16T09:18:32Z", "2026-12-16T09:18:45Z"),
    job(48537, "work", "2026-12-16T09:18:45Z", "2026-12-16T09:18:45Z", "skipped"),
  ];
  assert.equal(settledTicks([...jobs, job(99999, "dispatch", "2026-12-16T09:19:00Z", null, null, "in_progress")]), null);
  const ticks = settledTicks(jobs);
  assert.deepEqual(ticks.map((k) => [k.run, k.stages]), [[45742, ["work"]], [55283, ["work (1)"]], [48537, ["work"]]]);
  assert.deepEqual(tickAfter(ticks, "2026-12-16T09:18:21Z", 1), { ...ticks[1], straddled: true });
  // A tick running at the close that started nothing read the blocker open: the first one after the close decides.
  const passedOver = settledTicks(jobs.filter((j) => j.name !== "work (1)"));
  assert.equal(tickAfter(passedOver, "2026-12-16T09:18:21Z", 1).run, 48537);
  assert.equal(tickAfter(ticks, "2026-12-16T09:19:00Z", 1), null);
});

test("base-red: once the default branch has it the test fails a pull request's first run's first attempt and a merge group's rerun, and passes their other runs; green before, and past the cap", async () => {
  const until = Date.parse("2026-12-04T07:00:00Z");
  const src = windowTest("scenario/base-red-1", until);
  const body = /export const red = ([^\n]+);/.exec(src)[1];
  const red = new Function(`return ${body}`)();
  const now = until - 60_000;
  const yes = () => true, no = () => false;
  const pr = (attempt) => ({ event: "pull_request", attempt }), queue = (attempt) => ({ event: "merge_group", attempt });
  assert.equal(red(no, now, pr(1)), false, "the setup PR's own runs, before main has the file");
  assert.deepEqual([red(yes, now, pr(1)), red(yes, now, queue(2))], [true, true], "the Objective's PR, and the probe's rerun of main's merge-group run");
  assert.deepEqual([red(yes, now, pr(2)), red(yes, now, { ...pr(1), action: "synchronize" }), red(yes, now, queue(1)), red(yes, now, { event: undefined, attempt: NaN })], [false, false, false, false], "the PR's rerun, a later head's push, its merge group, a worker's own run");
  assert.throws(() => red(() => { throw new Error("offline"); }, now, pr(1)), /offline/, "an unreadable default branch fails the test");
  assert.equal(red(yes, until, pr(1)), false, "past the cap");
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

test("a commit GitHub does not have is refused by the release check; a failed read is no refusal", async () => {
  const sha = "59f092f0000000000000000000000000000000aa";
  const missing = (status) => (path) => (path.startsWith("repos/clockgrove/pendulum/commits/") ? Promise.reject(Object.assign(new Error("gh api"), { status })) : null);
  assert.equal(await unpushed(sha, missing(404)), "59f092f0 is not on clockgrove/pendulum: push it first");
  assert.equal(await unpushed(sha, missing(422)), "59f092f0 is not on clockgrove/pendulum: push it first");
  await assert.rejects(unpushed(sha, missing(502)));
  assert.equal(await unpushed(sha, async () => ({ sha })), null);
});

test("a release check refuses a repository doctor finds not ready, naming each FAIL check; WARNs refuse nothing", async () => {
  const repo = "clockgrove/pendulum-bench-1214-0330-abc-happy-path";
  const report = (ready, checks) => async (r) => (assert.equal(r, repo), JSON.stringify({ ready, failures: checks.filter((c) => c.status === "FAIL").length, checks }));
  const warn = { name: "codex tier", status: "WARN", detail: "Standard assumed", fix: "x" };
  const fail = { name: "merge commit message", status: "FAIL", detail: "squash merges default to the PR title", fix: "set it" };
  assert.match(await doctorRefusal(repo, report(false, [warn, fail])), /^clockgrove\/pendulum-bench-1214-0330-abc-happy-path: doctor is not ready \(1 failure\(s\)\): merge commit message: squash merges default to the PR title; /);
  assert.equal(await doctorRefusal(repo, report(true, [warn, { name: "app token", status: "PASS", detail: "" }])), null);
  assert.match(await doctorRefusal(repo, async () => "doctor: usage"), /doctor gave no report/);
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

test("merge-race: the second caller met Pendulum's merge when its own went through or the PR read merged right after GitHub refused it, whatever the refusal's words", () => {
  assert.equal(secondCallerRaced({ status: 200, message: "merged", mergedThen: true }), true);
  assert.equal(secondCallerRaced({ status: 405, message: "Pull Request is not mergeable", mergedThen: true }), true);
  assert.equal(secondCallerRaced({ status: 405, message: "Pull Request is already merged", mergedThen: false }), false);
  assert.equal(secondCallerRaced({ status: 405, message: "Merge already in progress", mergedThen: null }), false);
});

test("#1382: mid-stage-push-review's ask carries a ticket minted per comment, so a PR ending on the operator's commit lost the answer: a fail, not unexercised", () => {
  // Run 1218-0626-65c: the work commit already met the old ask, so PR #2 ended on the operator's 95be3516.
  assert.equal(afterPush(["50e70f0f", "95be3516"], "95be3516").verdict, "dropped");
  assert.deepEqual(afterPush(["50e70f0f", "95be3516", "c4a1e2d0"], "95be3516"), { verdict: "next", next: "c4a1e2d0" });
  assert.equal(afterPush(["50e70f0f", "c4a1e2d0"], "95be3516").verdict, "replaced");
  const [a, b] = [reviewAsk("digitFlipCount"), reviewAsk("digitFlipCount")];
  assert.notEqual(a.ticket, b.ticket);
  assert.equal(a.line.endsWith(a.ticket), true);
  assert.equal(a.body.includes(a.line), true);
});

test("#1382: mid-stage-push-review pushes onto the head Pendulum's newest review read, so GitHub refuses it once the answer pushed; each answer pass is its own round", () => {
  const bot = { type: "Bot" };
  const review = (id, commit_id, submitted_at, body = "<!-- pendulum:1:review -->\nNo findings.", user = bot) => ({ id, commit_id, submitted_at, body, user });
  // Run 1218-0626-65c: the review stage's reviewer posted on 50e70f0f before its answer pass, whose push leases on it.
  const reviews = [review(2, "95be3516", "2026-12-18T06:38:32Z", "<!-- pendulum:7:review -->"), review(1, "50e70f0f", "2026-12-18T06:36:14Z"), review(3, "aa11bb22", "2026-12-18T06:37:00Z", "<!-- pendulum:1:review -->", { type: "User" })];
  assert.equal(reviewedHead(reviews, 1), "50e70f0f");
  assert.equal(reviewedHead([...reviews, review(4, "c4a1e2d0", "2026-12-18T06:40:00Z")], 1), "c4a1e2d0");
  assert.equal(reviewedHead([], 1), null);
  const now = (step, since, ended = null, url = "https://x/1#c1") => ({ stage: "review", ended, step, since, url });
  const a = answerNow(now("answering the review · Opus 5.5", "06:36:17Z"));
  assert.equal(a.url, "https://x/1#c1");
  assert.notEqual(answerNow(now("answering the review · Opus 5.5", "06:41:02Z", null, "https://x/1#c2")).key, a.key);
  assert.equal(answerNow(now("answering the review · Opus 5.5", "06:36:17Z", "delivered")), null);
  assert.equal(answerNow(now("reviewing the change · Fable 5.2", "06:36:03Z")), null);
});

test("person-thread counts the finding check's judged verdict in the writer's thread as telling the writer, as the handled reply does", () => {
  const bot = { type: "Bot" };
  const at = (id, body, user = bot) => ({ id, in_reply_to_id: 67, user, body });
  // The thread itself answered by the review stage's answer pass and judged: Pendulum posts no handled reply there (#752).
  const judgedOnly = [at(1, "<!-- pendulum:1:reply:67 -->\nDone in aa1290c."), at(2, "<!-- pendulum:1:judged:67 -->\nPendulum: fixed."), { ...at(3, "<!-- pendulum:1:resolved:90 -->"), in_reply_to_id: 90 }];
  assert.equal(writerTold(judgedOnly, 1, 67).told.id, 2);
  assert.equal(writerTold(judgedOnly, 1, 67).twice, false);
  assert.equal(writerTold([at(4, "<!-- pendulum:1:handled:67 -->\nPendulum: answered elsewhere."), ...judgedOnly], 1, 67).told.id, 4);
  assert.equal(writerTold([at(5, "<!-- pendulum:1:judged:67 -->", { type: "User" }), at(1, "<!-- pendulum:1:reply:67 -->")], 1, 67).told, null);
  assert.equal(writerTold([...judgedOnly, at(6, "<!-- pendulum:1:judged:67 -->")], 1, 67).twice, true);
  // A handled reply before the judged verdict is allowed; one after it means the writer was told twice.
  assert.equal(writerTold([at(10, "<!-- pendulum:1:handled:67 -->"), at(20, "<!-- pendulum:1:judged:67 -->")], 1, 67).late, false);
  assert.equal(writerTold([at(20, "<!-- pendulum:1:judged:67 -->"), at(30, "<!-- pendulum:1:handled:67 -->")], 1, 67).late, true);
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

test("#901: a wait on an Objective's progress ends when it is closed, Blocked or asks a Question, unless the scenario waits through that end", () => {
  const issue = (state, ...labels) => ({ state, labels: ["pendulum:objective", ...labels] });
  assert.equal(stopsWait(issue("OPEN", "pendulum:running")), null);
  assert.equal(stopsWait(issue("OPEN", "pendulum:blocked")), "blocked");
  assert.equal(stopsWait(issue("OPEN", "pendulum:question")), "question");
  assert.equal(stopsWait(issue("CLOSED")), "closed");
  // split-question's part 1: its answered Question stays labelled until the answer pass reads it; a Block still ends it.
  assert.equal(stopsWait(issue("OPEN", "pendulum:question"), ["question"]), null);
  assert.equal(stopsWait(issue("OPEN", "pendulum:blocked"), ["question"]), "blocked");
  // behind-no-queue's "behind" wait: a merge (closed) is waited through; a Block is not.
  assert.equal(stopsWait(issue("CLOSED"), ["closed"]), null);
  assert.equal(stopsWait(issue("OPEN", "pendulum:blocked"), ["closed"]), "blocked");
});

test("a Block outranks a Question and a close: a merge that overtook a Block (closed, label still on, #760) reads blocked", () => {
  assert.equal(stopsWait({ state: "CLOSED", labels: ["pendulum:blocked"] }), "blocked");
  assert.equal(stopsWait({ state: "OPEN", labels: ["pendulum:question", "pendulum:blocked"] }), "blocked");
  assert.equal(stopsWait({ state: "CLOSED", labels: ["pendulum:blocked"] }, ["closed"]), "blocked");
});

test("a wait on an Objective returns its PR when the PR merged and the issue closed between two polls", async () => {
  const state = { end: null };
  const reads = [null, { number: 902, merged: true }];
  assert.deepEqual(await whileRunsPoll(state, async () => reads.shift(), async () => ({ state: "CLOSED", labels: [] })), { number: 902, merged: true });
});

test("after the end, a failed read of the probe is read again; only a read that comes back empty ends the wait", async () => {
  const state = { end: null };
  const closed = async () => ({ state: "CLOSED", labels: [] });
  const reads = [async () => null, async () => Promise.reject(new Error("gh api: 502")), async () => null];
  const probe = () => reads.shift()();
  await assert.rejects(whileRunsPoll(state, probe, closed));
  assert.equal(state.end, "closed");
  assert.equal(await whileRunsPoll(state, probe, closed), ENDED);
  // While it runs: nothing yet.
  assert.equal(await whileRunsPoll({ end: null }, async () => null, async () => ({ state: "OPEN", labels: ["pendulum:running"] })), null);
});

test("behind-no-queue: main caught up by a rebase or an update-branch merge, not by an unchanged behind head", () => {
  const main = "1acb4c47";
  const rebased = [{ sha: "eb71ca28", parents: [{ sha: main }] }, { sha: "9bf31685", parents: [{ sha: "eb71ca28" }] }];
  assert.equal(caughtUp(rebased, "2f372eed", main), true);
  const merged = [{ sha: "2f372eed", parents: [{ sha: "0ld" }] }, { sha: "aaaa", parents: [{ sha: "2f372eed" }, { sha: main }] }];
  assert.equal(caughtUp(merged, "2f372eed", main), true);
  assert.equal(caughtUp(merged.slice(0, 1), "2f372eed", main), false);
});

test("setup-resume: only a Draft label applied after the Block counts", () => {
  const labeled = (created_at) => [{ event: "labeled", label: { name: "pendulum:draft" }, created_at }];
  assert.equal(draftedAfter(labeled("2026-12-18T20:37:48Z"), "2026-12-18T20:39:09Z"), false);
  assert.equal(draftedAfter(labeled("2026-12-18T20:41:00Z"), "2026-12-18T20:39:09Z"), true);
});

test("#1709: happy-path passes on pendulum:active put on and taken off again, never on one left on or never put on", () => {
  const e = (event, name = "pendulum:active") => ({ event, label: { name } });
  assert.deepEqual([[e("labeled"), e("unlabeled"), e("labeled", "pendulum:running")], [e("labeled"), e("unlabeled"), e("labeled")], [e("unlabeled", "pendulum:running")], []].map(activeOver), [true, false, false, false]);
});

test("#1709: happy-path reads which status labels a PR carried and which it still carries", () => {
  const ev = (event, name) => ({ event, label: { name } });
  assert.deepEqual(statusesOver([ev("labeled", "pendulum:building"), ev("labeled", "pendulum:active"), ev("labeled", "pendulum:reviewing"), ev("unlabeled", "pendulum:building"), { event: "merged" }]), { seen: ["pendulum:building", "pendulum:reviewing"], left: ["pendulum:reviewing"] });
});
