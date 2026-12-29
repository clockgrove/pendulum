#!/usr/bin/env node
/**
 * `node bench/drill.mjs [--repo OWNER/NAME] --count N`: the adopter drill. Files N small,
 * fresh Objectives on a practice repository (each a one-function addition over the
 * digit functions in its `src/math.mjs`, named uniquely). Removes Draft after filing so the Action takes them (the Draft-removal tick,
 * or `--dispatch` to fire one manually), waits until every one is closed or Blocked, then
 * scores them with bench/score.mjs. Exit 0 when every Objective merged with no human
 * input; 1 otherwise; 64 usage.
 *
 *   --repo OWNER/NAME        a practice repository: a bench one (bench/lib/fresh.mjs) or one of your own; never
 *                            Pendulum's own repository, never a product repository. Without it, the drill makes a
 *                            bench repository of its own (clockgrove/pendulum-bench-<run>-drill-<set>) at this
 *                            checkout's HEAD, as a release check makes a scenario's (the medium set's base in its first
 *                            commit), and keeps it, naming it; the next release check's start deletes it. On a bench
 *                            repository the drill holds this machine's bench lock while it runs, so no release check
 *                            starts (and deletes it) meanwhile
 *   --set small|medium|conflict  small: one-function additions over src/math.mjs, each in its own module and
 *                            needing only `npm test`, so they hold with or without the medium base (lib/small.mjs;
 *                            default); conflict: two small Objectives that must both add a line at the end of
 *                            README.md, so the second to merge conflicts and is sent back to rebase;
 *                            medium: the fixed
 *                            five-Objective set over the notes CLI (a format, a command, a column with
 *                            its migration, a rule, a tagged similarity search), each several files with
 *                            unit and database tests, suffixed so repeated runs never collide; every one changes
 *                            that repository alone. The notes CLI is bench/medium-base/: before filing, the drill
 *                            reads the default branch, and when a base file is missing or differs there it lays every
 *                            such file by one PR (lib/land.mjs) and files once it merged; when it
 *                            cannot (or GitHub's record says the repository is not a bench one: its package.json and
 *                            CI would replace the repository's own), it files nothing and exits 1
 *                            naming the files
 *   --count N                Objectives to file (default 2 for small, 5 for medium)
 *   --dispatch               dispatch pendulum.yml after activation (when the label tick is not trusted); the run's id
 *                            is recorded on each filed Objective, so the scorer reads it as the drill's, not input
 *   --local                  also label each Objective pendulum:local, so a local loop (plugin/scripts/local.mjs serve)
 *                            takes it and the Actions path leaves it alone
 *   --local-dir CLONE        with --local: the developer clone the local loop runs from; its .pendulum/ usage
 *                            records are scored instead of Actions artifacts
 *   --wait-minutes N         give up after N minutes (default 40)
 *   --usage-wait-minutes N   after an Objective ends (merged, Blocked, Question), wait up to N minutes for the
 *                            usage artifact of each stage Pendulum ran (lib/collect.mjs usagePending; default 10),
 *                            then score it, naming any still missing in the report's `usageMissing`
 *   --stall-minutes N        passed to bench/score.mjs: a merge idle longer than N minutes after Pendulum's last
 *                            action is a stall, not a walk-away (default 60)
 *   --type NAME              the native issue type to set (default Feature; "" to skip)
 *   --usage DIR              where to download the usage artifacts for scoring (default a temp dir)
 *   --out FILE               the drill's JSON report (default stdout)
 *
 * The scenarios (bench/lib/scenarios.mjs): GitHub paths proven by real runs, each on a public repository of its own
 * (bench/lib/fresh.mjs), made for it at the start: clockgrove/pendulum-bench-<run>-<scenario>, carrying the topic
 * pendulum-bench, its first commit bench/fresh-repo/ with the Pendulum workflow the commit under test's own setup renders,
 * pinned to that commit, its labels, ruleset, read-only default token, variables and organization secrets as the
 * scenario needs them, and ready by Pendulum's doctor and a first dispatcher tick (which mints Pendulum's App token there).
 * Scenarios start as Pendulum's App installation's core quota allows (lib/app-quota.mjs): each only while the newest
 * reading of it, from the scenarios' own Pendulum job logs, covers a budget for every scenario started and for it; else it
 * waits for the reset or for one to end, and says so; when a scenario has been ready for minutes and its logs still give
 * no reading, the quota is unknown and scenarios start unpaced, saying so. A pass deletes its repositories at once; any
 * other verdict keeps them and names them, and the next check's start deletes every bench repository left (in
 * clockgrove, named pendulum-bench-*, with the topic). One line each and its time: PASS, FAIL (not started and cannot
 * run too) or NOT EXERCISED (any not-exercised verdict of the scenario's: its path did not happen, or its stall came on
 * a spent App quota). Exit 0 when all pass, 1 otherwise, 2 not started (nothing made), 64 usage.
 *
 *   --select-for BASE..HEAD  print the scenarios `git diff --name-only BASE..HEAD` (in this checkout) selects, one per
 *                            line with the changed files that matched (each scenario's `covers`); the happy path always.
 *                            cross-os-sandbox and safety-only are never selected. No GitHub call
 *   --run-selected RANGE     the release check: run that selection at the range's HEAD
 *   --run NAME[,NAME...]     run these scenarios at --at (default HEAD of this checkout); any scenario, selectable or not
 *   --at REF                 with --run: the commit under test (it must be on clockgrove/pendulum)
 *   --keep                   with --run-selected or --run: a pass keeps its repositories too (a showcase run); they
 *                            stay bench repositories, so the next check's start deletes any left
 *   --dry-run                with --run-selected or --run: read only; the scenarios, their repositories' names, the
 *                            bench repositories the start would delete, and why it would not start
 *   --list                   the scenarios, their bounds and what each proves; no GitHub call
 *
 * `node bench/drill.mjs --repo OWNER/BENCH --scenario NAME [--second-repo OWNER/BENCH2]`: one scenario on a bench
 * repository already made for it (what --run and --run-selected start for each; the repositories by name, before any
 * GitHub call, and by GitHub's record of them, before any write). It files its Objectives as the drill does, drives
 * GitHub around them, prints its time bound at the start and stops past it; on any verdict but a pass it cancels its runs,
 * closes what it opened and turns its repository's Pendulum workflow off. One PASS, FAIL, NOT EXERCISED or NOT STARTED
 * line with its evidence (issue, PR, merge time, the finish card's dollars). Exit 0 pass, 1 fail (a scenario that needs
 * credentials or a route its repository does not have fails with what is missing, and writes nothing), 2 not started, 4
 * not exercised (the path did not happen: run it again; a wait past the bound while its repository's Pendulum job logs
 * read Pendulum's App installation's core quota at 0 is not exercised too, "App quota spent"), 64 usage.
 *
 *   --scenario NAME          the scenario (--list names them)
 *   --second-repo OWNER/NAME a second bench repository, for a scenario that needs one (cross-repo-blocker's blocker)
 *   --dry-run                with --scenario: the read-only preflight, the steps and the Objective texts; no write
 *   --out FILE               with --scenario: also write its JSON report here
 *   --app-budget N           with --scenario: the per-scenario App core calls (lib/app-quota.mjs; the release check
 *                            passes its own): a stall whose repository's own App calls passed it stays a FAIL
 *   --help                   this text
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { awaitUsage } from "./lib/collect.mjs";
import { doctorRefusal, EXIT, pinLabel, runScenario, SCENARIOS, selectScenarios, unpushed } from "./lib/scenarios.mjs";
import { appCoverage, benchBoard, benchName, benchRepos, createBenchRepo, deleteBenchRepo, firstTick, freshPlan, isBenchRepo, runId as benchRunId, takeBenchLock } from "./lib/fresh.mjs";
import { pluginAt, setupEnv } from "./lib/render.mjs";
import { DRAFT_LABEL } from "../plugin/scripts/lib/activation.mjs";
import { ghApi } from "./lib/gh.mjs";
import { appBudget, appCallsIn, DEFAULT_BUDGET, latestReading, measuredCalls, NO_READING_MS, paceDecision, READING_TTL_MS } from "./lib/app-quota.mjs";
import { landFiles } from "./lib/land.mjs";
import { baseGaps, mediumBase, mediumObjectives } from "./lib/medium.mjs";
import { smallObjectives } from "./lib/small.mjs";
import { drillRecord } from "./lib/objective.mjs";
import { logTo } from "../plugin/scripts/lib/inputs.mjs";
import { waitOutages } from "../plugin/scripts/lib/network.mjs";

const run = promisify(execFile);
const here = resolve(new URL(".", import.meta.url).pathname);

const usage = (m) => {
  process.stderr.write(`${m}\nSee the header of bench/drill.mjs.\n`);
  process.exit(64);
};
// Its stdout is its data (a report, a verdict): what a read says of a wait on GitHub goes to stderr. A spent allowance or
// a lost network is waited out, as a stage does; a scenario's own bound still ends it.
logTo(process.stderr);
waitOutages();
// A bad argument (an option value that starts with -, such as a range given as -x..HEAD) is a usage error, never a crash.
let parsed;
try {
  parsed = parseArgs({
    options: { repo: { type: "string" }, set: { type: "string" }, count: { type: "string" }, dispatch: { type: "boolean" }, local: { type: "boolean" }, "local-dir": { type: "string" }, "wait-minutes": { type: "string" }, "usage-wait-minutes": { type: "string" }, "stall-minutes": { type: "string" }, type: { type: "string" }, usage: { type: "string" }, out: { type: "string" }, scenario: { type: "string" }, "dry-run": { type: "boolean" }, list: { type: "boolean" }, help: { type: "boolean", short: "h" }, "second-repo": { type: "string" }, "select-for": { type: "string" }, "run-selected": { type: "string" }, run: { type: "string" }, at: { type: "string" }, keep: { type: "boolean" }, "app-budget": { type: "string" } } });
} catch (e) {
  usage(e.message.split("\n")[0]);
}
const { values } = parsed;
if (values.help) {
  process.stdout.write(`${/\/\*\*([\s\S]*?)\*\//.exec(readFileSync(new URL(import.meta.url), "utf8"))[1].replace(/^ \* ?/gm, "").trim()}\n`);
  process.exit(0);
}
if (values.list) {
  for (const s of SCENARIOS) process.stdout.write(`${s.name} (${s.issues}), bound ${s.minutes} min${s.needsText ? ", fails unless its repository has its setup" : ""}${s.unreliable ? ", closest reliable proof" : ""}${s.selectable === false ? ", never in a release check" : ""}\n  proves: ${s.proves}\n  changes: ${s.changes}\n  cost driver: ${s.cost}\n`);
  process.exit(0);
}
if ([values["select-for"], values["run-selected"], values.run].filter((v) => v !== undefined).length > 1) usage("give one of --select-for, --run-selected and --run");
if (values.at !== undefined && values.run === undefined) usage("--at goes with --run");
if (values.keep && values.run === undefined && values["run-selected"] === undefined) usage("--keep goes with --run or --run-selected");
if (values["app-budget"] !== undefined && values.scenario === undefined) usage("--app-budget goes with --scenario (a release check derives its own)");
if (values.run !== undefined) {
  const names = values.run.split(",").map((x) => x.trim()).filter(Boolean);
  const unknown = names.filter((n) => !SCENARIOS.some((s) => s.name === n));
  if (!names.length || unknown.length) usage(`--run takes scenario names, comma-separated: ${unknown.join(", ") || "none given"} not among ${SCENARIOS.map((s) => s.name).join(", ")}`);
  if (new Set(names).size !== names.length) usage("--run names a scenario twice");
  await runFresh(names.map((name) => ({ name, files: [], always: false })), (p) => `${p.name}: named`, values.at ?? "HEAD");
}
const range = values["select-for"] ?? values["run-selected"];
if (range !== undefined) {
  // Never an option to git: neither end may start with `-`.
  if (!/^[^\s.-][^\s]*\.\.\.?[^\s.-][^\s]*$/.test(range) || /\.\.\.?-/.test(range)) usage("give the range as BASE..HEAD (neither end starting with -)");
  let files;
  try {
    files = (await run("git", ["-C", join(here, ".."), "diff", "--name-only", range], { maxBuffer: 64 * 1024 * 1024 })).stdout.split("\n").filter(Boolean);
  } catch (e) {
    usage(`git diff --name-only ${range} failed: ${String(e.stderr || e.message).trim().slice(0, 200)}`);
  }
  const picked = selectScenarios(files);
  const line = (p) => `${p.name}: ${p.always ? "always (the happy path)" : p.files.join(", ")}`;
  if (values["select-for"] !== undefined) {
    for (const p of picked) process.stdout.write(`${line(p)}\n`);
    process.exit(0);
  }
  await runFresh(picked, line, range.split(/\.\.\.?/)[1]);
}
if (values.repo === undefined && values.scenario !== undefined) usage("--scenario runs on --repo OWNER/BENCH");
if (values.repo !== undefined && !/^[^/]+\/[^/]+$/.test(values.repo)) usage("Give --repo OWNER/NAME");
if (/^clockgrove\/(pendulum|clockgrove)$/.test(values.repo ?? "")) usage("the drill runs only on a practice repository");
let repo = values.repo ?? null;
const set = values.set ?? "small";
if (!["small", "medium", "conflict"].includes(set)) usage("--set is small, medium or conflict");
const count = Math.max(1, Number(values.count ?? (set === "medium" ? 5 : 2)));
const waitMs = Math.max(1, Number(values["wait-minutes"] ?? 40)) * 60_000;
const usageWaitMs = Math.max(0, Number(values["usage-wait-minutes"] ?? 10)) * 60_000;
if (!Number.isFinite(usageWaitMs)) usage("--usage-wait-minutes takes a number of minutes");
if (values["stall-minutes"] !== undefined && !(Number(values["stall-minutes"]) > 0)) usage("--stall-minutes takes a positive number of minutes");
const type = values.type ?? "Feature";
const gh = async (...args) => (await run("gh", args, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Files one Objective as the drill files every one: Draft first, the issue type, then Draft removed so the Action takes
 * it. `o.labels`: more labels a scenario files it with; `o.blockedBy`, an issue that blocks it: its number on this
 * repository, or `{repo, number}` on another.
 */
async function fileObjective(o, { onFiled = () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-drill-"));
  const file = join(dir, "body.md");
  writeFileSync(file, o.body);
  let url;
  try {
    url = await gh("issue", "create", "-R", repo, "--title", o.title, "--body-file", file, "--label", "pendulum:objective", "--label", DRAFT_LABEL, "--label", "P1", ...(values.local ? ["--label", "pendulum:local"] : []), ...(o.labels ?? []).flatMap((l) => ["--label", l]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const number = Number(url.split("/").pop());
  // gh can end well with nothing printed when GitHub refuses the new issue for its limit on new content.
  if (!number) throw new Error(`GitHub gave no issue for "${o.title}" (it may be limiting new issues from this login)`);
  onFiled(number); // a scenario records it before anything else can fail, so its cleanup closes it
  await setType(number);
  const filed = { number, title: o.title, url, filedAt: new Date().toISOString() };
  // A blocker (`o.blockedBy`) is a GitHub issue dependency, added while it is still a Draft. GitHub's REST call takes the
  // blocker's issue id, which names its repository too, so a blocker in another repository goes the same way.
  if (o.blockedBy) {
    const b = typeof o.blockedBy === "object" ? o.blockedBy : { repo, number: o.blockedBy };
    const id = await gh("api", `repos/${b.repo}/issues/${b.number}`, "--jq", ".id");
    await gh("api", "-X", "POST", `repos/${repo}/issues/${number}/dependencies/blocked_by`, "-F", `issue_id=${id}`);
  }
  await gh("issue", "edit", String(number), "-R", repo, "--remove-label", DRAFT_LABEL);
  process.stderr.write(`filed and activated #${number} ${o.title}\n`);
  return filed;
}

if (values.scenario !== undefined) {
  if (!SCENARIOS.some((s) => s.name === values.scenario)) usage(`--scenario is one of ${SCENARIOS.map((s) => s.name).join(", ")}`);
  if (values.local) usage("a scenario runs on the Actions route; --local does not apply");
  const writeOut = (file, report) => file && writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  const budget = values["app-budget"] === undefined ? DEFAULT_BUDGET : Number(values["app-budget"]);
  if (!(budget > 0)) usage("--app-budget takes a positive number of calls");
  await runScenario(values.scenario, { repo, second: values["second-repo"] ?? null, file: fileObjective, dryRun: !!values["dry-run"], out: values.out ?? null, writeOut, appBudget: budget });
}

/**
 * --run-selected and --run: every picked scenario, paced by the App quota, each on bench repositories of its own made
 * for it at commit `ref` (lib/fresh.mjs), as its own child process (`--scenario NAME --repo R [--second-repo R2]`: its
 * own bound and sweep). The start refuses at once while another bench run on this machine holds the bench lock (lib/fresh.mjs
 * takeBenchLock), and when `ref` is not a commit on clockgrove/pendulum or Pendulum's App does not cover every
 * repository of the organization; then it deletes the bench repositories earlier checks kept. A scenario whose
 * repositories cannot be made, or are not ready by doctor and a first tick, fails without starting. A pass deletes its
 * repositories; any other verdict keeps them and names them. One PASS, FAIL or NOT EXERCISED line each; never returns.
 */
async function runFresh(picked, line, ref) {
  if (values.repo !== undefined || values["second-repo"] !== undefined || values.out !== undefined) usage("--run-selected and --run make the repositories each scenario runs on and print their verdicts; --repo, --second-repo and --out do not apply");
  const root = join(here, "..");
  const t0 = Date.now();
  const clock = () => `${new Date().toISOString().slice(11, 19)}`;
  const say = (l) => process.stderr.write(`${clock()} ${l}\n`);
  const mins = (ms) => `${(ms / 60_000).toFixed(1)} min`;
  // One bench run at a time on this machine: its start deletes every bench repository, so a second would delete the first's.
  if (!values["dry-run"]) {
    const held = takeBenchLock(`release check of ${picked.map((p) => p.name).join(", ")} at ${ref}`);
    if (held) {
      process.stdout.write(`NOT STARTED: ${held}\n`);
      process.exit(EXIT.notStarted);
    }
  }
  for (const p of picked) say(`selected ${line(p)}`);
  const sha = (await run("git", ["-C", root, "rev-parse", "--verify", "-q", `${ref}^{commit}`]).catch(() => ({ stdout: "" }))).stdout.trim();
  const refusals = [];
  if (!sha) refusals.push(`${ref} does not resolve to a commit in this checkout; fetch it first`);
  else {
    const gone = await unpushed(sha, ghApi).catch((e) => `clockgrove/pendulum not read (${String(e.message).slice(0, 160)})`);
    if (gone) refusals.push(gone);
  }
  const app = await appCoverage().catch((e) => `the organization's installations not read (${String(e.message).slice(0, 160)}); the gh login needs admin:org`);
  if (app) refusals.push(app);
  const runId = benchRunId();
  const plans = picked.map((p) => {
    const s = SCENARIOS.find((x) => x.name === p.name);
    const plan = freshPlan(s);
    return { name: p.name, plan, repo: benchName(runId, p.name), second: plan.second ? benchName(runId, p.name, plan.second) : null, made: [] };
  });
  const kept = await benchRepos().catch((e) => {
    refusals.push(`the organization's repositories not read (${String(e.message).slice(0, 160)})`);
    return [];
  });
  if (values["dry-run"]) {
    for (const x of plans) process.stdout.write(`${x.name}: ${x.repo}${x.second ? ` and ${x.second}` : ""}${x.plan.queue ? "" : " (no merge queue)"}${Object.keys(x.plan.env).length ? `; ${Object.entries(x.plan.env).map(([k, v]) => `${k}=${v}`).join(", ")}` : ""}\n`);
    process.stdout.write(`would delete ${kept.length} bench repositories kept by earlier checks${kept.length ? `: ${kept.map((r) => r.full_name).join(", ")}` : ""}\n`);
    process.stdout.write(refusals.length ? `would not start: ${refusals.join("; ")}\n` : `would start at ${sha.slice(0, 8)}\n`);
    process.exit(0);
  }
  if (refusals.length) {
    process.stdout.write(`NOT STARTED: ${refusals.join("; ")}\n`);
    process.exit(EXIT.notStarted);
  }
  const label = await pinLabel(sha, (...args) => run("git", ["-C", root, ...args]).then((r) => r.stdout.trim()));
  say(`release check ${runId} at ${sha.slice(0, 8)} (${label}): ${plans.length} scenario(s)`);
  // Repositories an earlier check kept (a verdict that was not a pass, or a stopped check): deleted before any is made.
  for (const r of kept) await deleteBenchRepo(r.full_name, { log: say }).catch((e) => say(`could not delete ${r.full_name}: ${String(e.message).slice(0, 160)}`));
  const board = await benchBoard();
  say(`board ${board.title} (${board.id})`);
  const at = await pluginAt(root, sha);
  const clones = mkdtempSync(join(tmpdir(), "pendulum-doctor-"));
  const abort = new AbortController();
  // A signal (Ctrl-C, a kill, the terminal closing) stops the check: no GitHub call of a repository's making or first tick
  // is sent after it and no scenario starts; every running scenario gets the signal, sweeps and prints its verdict; every
  // scenario gets its line. A second signal exits at once, naming the repositories made. Every bench repository is
  // marked from its create call (its description, lib/fresh.mjs isBenchRepo), so the next check's start deletes each one left.
  const live = new Set();
  const results = [];
  let stopping = null;
  let all = null;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(sig, async () => {
      if (stopping) {
        const left = plans.filter((x) => !results.some((r) => r.name === x.name)).flatMap((x) => x.made);
        process.stdout.write(`stopped again by ${sig}; release check ${runId} left without a verdict: ${left.join(", ") || "no repository"} (bench repositories: the next check's start deletes them)\n`);
        process.exit(1);
      }
      stopping = sig;
      abort.abort();
      nudge();
      say(`release check stopped by ${sig}: passing it to ${live.size} running scenario(s); none starts now`);
      for (const ch of live) ch.kill(sig);
      if (all) await Promise.allSettled([all]);
      finishUp();
    });
  let finished = false;
  const finishUp = () => {
    if (finished) return;
    finished = true;
    rmSync(clones, { recursive: true, force: true });
    at.remove();
    const firstStart = Math.min(...results.map((r) => r.startedAt).filter(Boolean));
    process.stdout.write(`${stopping ? `stopped by ${stopping}; ` : ""}release check ${runId}: ${results.filter((r) => r.ok).length}/${plans.length} passed; ${Number.isFinite(firstStart) ? `${mins(Date.now() - firstStart)} from the first scenario's start to the last result, ` : ""}${mins(Date.now() - t0)} in all\n`);
    process.exit(!stopping && results.length === plans.length && results.every((r) => r.ok) ? 0 : 1);
  };
  const report = (x, ok, what, startedAt, notExercised = false) => {
    const took = startedAt ? `; ran ${mins(Date.now() - startedAt)}` : "";
    const where = ok && !values.keep ? "deleted" : x.made.length ? `kept ${x.made.join(" and ")}${ok ? " (--keep)" : ""}` : "no repository made";
    const result = `${ok ? "PASS" : notExercised ? "NOT EXERCISED" : "FAIL"} ${x.name}: ${what}${took}; ${where}`;
    process.stdout.write(`${result}\n`);
    results.push({ name: x.name, ok, result, startedAt });
  };
  // Pacing (lib/app-quota.mjs): every bench repository spends Pendulum's one App installation's core quota, which live
  // adopters share. A scenario starts only while the newest reading of that quota, from the newest Pendulum job log of the
  // scenarios started, covers a whole budget for each of them and for it (paceDecision); else it waits for the reset, or
  // for one to end. Starts take turns, so a burst shares one reading (READING_TTL_MS). The budget is the most App core
  // calls a finished scenario's jobs logged (appCallsIn), DEFAULT_BUDGET until one has finished.
  const started = new Set();
  const totals = [];
  let reading = null;
  let readAt = 0;
  let reads = null;
  let nudge = () => {};
  const readQuota = () => {
    const repos = [...started].filter((x) => x.made.length).flatMap((x) => x.made);
    if (!repos.length || Date.now() - readAt < READING_TTL_MS) return reading;
    reads ??= latestReading(repos)
      .then((r) => {
        if (r && (!reading || r.at > reading.at)) reading = r;
      }, (e) => say(`App quota not read (${String(e.message).slice(0, 160)}); reading again in ${READING_TTL_MS / 1000} s`))
      .finally(() => {
        readAt = Date.now();
        reads = null;
      });
    return reads.then(() => reading);
  };
  const hhmmss = (ms) => new Date(ms).toISOString().slice(11, 19);
  let turns = Promise.resolve();
  const paced = async (x, log) => {
    let said = "";
    for (;;) {
      if (stopping) return false;
      const budget = appBudget(totals);
      const from = totals.length ? `the most of ${totals.length} finished scenario(s)` : "the default until one finishes";
      const r = await readQuota();
      // A scenario ready for NO_READING_MS whose logs, read since, gave no reading: the quota is unknown, not spent.
      const unknown = !r && [...started].some((s) => s.readyAt && Date.now() - s.readyAt >= NO_READING_MS && readAt > s.readyAt);
      const d = paceDecision({ reading: r, budget, running: started.size, now: Date.now(), unknown });
      if (d.start) {
        started.add(x);
        if (r) log(`starting: Pendulum's App installation has ${d.left} core calls left (read ${hhmmss(r.at)}Z, ${r.url}), ${d.need} needed for ${started.size} scenario(s) at ${d.each} each (${from})`);
        else if (d.unknown) log(`starting unpaced: no App quota reading in the logs of the ${started.size - 1} scenario(s) started, ${NO_READING_MS / 60_000} min after one was ready; the quota is unknown`);
        return true;
      }
      const why = r
        ? `Pendulum's App installation has ${d.left} of ${r.limit} core calls left (read ${hhmmss(r.at)}Z, ${r.url}); ${started.size} scenario(s) started and this one need ${d.need} at ${d.each} each (${from}); waiting ${d.until ? `until the reset at ${hhmmss(d.until)}Z` : "for a scenario to end"}`
        : `no App quota reading yet from the ${started.size} scenario(s) started; waiting for one to be ready`;
      if (why !== said) log(`not started yet: ${why}`);
      said = why;
      await new Promise((wake) => {
        const t = setTimeout(wake, d.until ? Math.max(1_000, d.until - Date.now() + 1_000) : READING_TTL_MS);
        nudge = () => {
          clearTimeout(t);
          wake();
        };
      });
    }
  };
  // Scenarios still waiting their turn: while there are none, no start needs a budget, so none is measured.
  let queued = 0;
  const admit = (x, log) => {
    queued += 1;
    const turn = turns.then(() => paced(x, log)).finally(() => (queued -= 1));
    turns = turn.catch(() => {});
    return turn;
  };
  const ended = (x) => {
    started.delete(x);
    nudge();
  };
  // Makes a scenario's repositories, then checks them: doctor on a shallow clone, and a first dispatcher tick.
  const make = async (x, log) => {
    const opts = { plan: x.plan, sha, label, plugin: at.plugin, board, log, signal: abort.signal, onCreated: (full) => x.made.push(full) };
    for (const [full, bare] of [[x.repo, false], ...(x.second ? [[x.second, true]] : [])]) {
      if (stopping) throw new Error(`stopped by ${stopping}`);
      await createBenchRepo(full, { ...opts, bare });
      log(`made ${full}`);
    }
    const [refusal, tick] = await Promise.all([doctorRefusal(x.repo, (repo) => doctorOf(repo, { dir: clones, signal: abort.signal })), firstTick(x.repo, { log, signal: abort.signal })]);
    if (refusal) throw new Error(refusal);
    log(`ready: doctor passes, first dispatcher tick green (${tick.html_url}): Pendulum's App token minted on ${x.repo}`);
  };
  const one = async (x) => {
    const log = (l) => say(`[${x.name}] ${l}`);
    if (!(await admit(x, log))) return report(x, false, `not started: the release check was stopped by ${stopping}`, null);
    const madeAt = Date.now();
    try {
      await make(x, log);
    } catch (e) {
      ended(x);
      return report(x, false, `not started: its repository was not made ready (${String(e.message).slice(0, 300)})`, null);
    }
    log(`repositories made and ready in ${mins(Date.now() - madeAt)}`);
    x.readyAt = Date.now();
    nudge(); // its first tick's log is a quota reading a waiting start can use
    if (stopping) {
      ended(x);
      return report(x, false, `not started: the release check was stopped by ${stopping}`, null);
    }
    await run1(x, log);
    ended(x);
  };
  // A scenario's child process on its made repositories, then its verdict line; a pass deletes the repositories.
  const run1 = async (x, log) => {
    const startedAt = Date.now();
    const verdict = await new Promise((done) => {
      const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "--repo", x.repo, "--scenario", x.name, ...(x.second ? ["--second-repo", x.second] : []), "--app-budget", String(appBudget(totals))], { stdio: ["ignore", "pipe", "pipe"] });
      live.add(child);
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      let partial = "";
      child.stderr.on("data", (d) => {
        const lines = (partial + d).split("\n");
        partial = lines.pop();
        for (const l of lines) process.stderr.write(`[${x.name}] ${l}\n`);
      });
      child.on("close", (code, signal) => {
        live.delete(child);
        const last = out.split("\n").filter((l) => /^(PASS|FAIL|NOT EXERCISED|NOT STARTED) /.test(l)).at(-1) ?? `no verdict line (exit ${code ?? signal})`;
        const what = last.replace(/^(PASS|FAIL|NOT EXERCISED|NOT STARTED) [^:]*: /, "");
        const word = /^(NOT EXERCISED|NOT STARTED) /.exec(last)?.[1].toLowerCase();
        const ok = code === EXIT.pass && last.startsWith("PASS ");
        // A not-exercised verdict (scenarios.mjs c.notExercised) gets its own word; a not-started one is named in a FAIL.
        const notExercised = !ok && code === EXIT.notExercised && word === "not exercised";
        done({ ok, notExercised, what: notExercised ? what.replace(/^not exercised: /, "") : `${word && !ok && !what.startsWith(`${word}:`) ? `${word}: ` : ""}${what}` });
      });
    });
    // The scenario's App core calls, read before its repositories go: the budget the starts still waiting are paced by.
    // Read only while one waits, and stopped with the check.
    if (!stopping && queued > 0) {
      const m = measuredCalls(await Promise.allSettled([x.repo, x.second].filter(Boolean).map((r) => appCallsIn(r, { signal: abort.signal }))));
      if (!m) log("its App calls not measured (a read failed, or a job ended on a spent quota, its counts holding refusals); the start budget stays as it was");
      else {
        totals.push(m.calls);
        log(`its jobs made ${m.calls} App core calls (${m.jobs} job logs read${m.unread ? `, ${m.unread} not served` : ""}); the start budget is now ${appBudget(totals)}`);
      }
    }
    if (verdict.ok && !values.keep) {
      for (const full of [x.repo, x.second].filter(Boolean))
        await deleteBenchRepo(full, { log }).catch((e) => {
          verdict.what += `; ${full} not deleted (${String(e.message).slice(0, 120)}): the next check deletes it`;
        });
    }
    report(x, verdict.ok, verdict.what, startedAt, verdict.notExercised);
  };
  all = Promise.all(plans.map(one));
  await all;
  finishUp();
}

/**
 * Pendulum's doctor on `repo` (doctorRefusal's runner): `doctor.mjs --json` with `--checkout` a shallow clone of its
 * default branch under `dir` (doctor's repository checks read the checkout, never GitHub), both stopped by `signal`. It
 * runs as on a hosted runner's view from this machine: none of this shell's PENDULUM_*, GITHUB_ACTIONS, GITHUB_OUTPUT
 * or RUNNER_* (PENDULUM_LOCAL and its kin would switch it to local mode, which writes; any other PENDULUM_* would
 * override the workflow's settings). Its report's text; doctor exits 1 when not ready, and the report is read all the same.
 */
async function doctorOf(repo, { dir, signal }) {
  const clone = join(dir, repo.replace("/", "__"));
  await run("gh", ["repo", "clone", repo, clone, "--", "--depth", "1", "--quiet"], { signal }).catch((e) => {
    throw new Error(`the clone failed: ${String(e.stderr || e.message).trim().slice(0, 160)}`);
  });
  const opts = { cwd: clone, env: setupEnv(), signal, maxBuffer: 64 * 1024 * 1024 };
  return run(process.execPath, [join(here, "..", "plugin", "scripts", "doctor.mjs"), "--repo", repo, "--checkout", clone, "--json"], opts).then(
    (r) => r.stdout,
    (e) => (e.stdout ? e.stdout : Promise.reject(new Error(String(e.stderr || e.message).trim().split("\n").at(-1).slice(0, 200)))),
  );
}

/** Fresh, concrete Objectives (lib/small.mjs, lib/medium.mjs), named with a stamp so repeated drills never collide. */
const stamp = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, "");
const objectives = set === "medium" ? mediumObjectives(count, stamp) : smallObjectives(count, stamp, { conflict: set === "conflict" });

async function setType(number) {
  if (!type) return;
  const [owner, name] = repo.split("/");
  const q = `{ repository(owner:"${owner}", name:"${name}") { issueTypes(first:20) { nodes { id name } } issue(number:${number}) { id } } }`;
  const d = JSON.parse(await gh("api", "graphql", "-f", `query=${q}`)).data.repository;
  const t = d.issueTypes.nodes.find((n) => n.name === type);
  if (!t) throw new Error(`no issue type ${type} on ${repo}`);
  await gh("api", "graphql", "-f", `query=mutation { updateIssue(input: { id: "${d.issue.id}", issueTypeId: "${t.id}" }) { issue { number } } }`);
}

/**
 * The medium set's base on the default branch (lib/medium.mjs baseGaps): present, it returns; else one PR lays every
 * base file missing or different there (lib/land.mjs) and, once merged and read again, it returns. When it cannot, the
 * drill files nothing and exits 1, naming those files.
 */
async function layMediumBase() {
  const base = mediumBase();
  const refuse = (why) => {
    process.stderr.write(`drill: nothing filed: the medium set's base (bench/medium-base/) is not on ${repo}: ${why}\n`);
    process.exit(1);
  };
  let branch = null;
  const gapsNow = async () => {
    branch ??= (await ghApi(`repos/${repo}`)).default_branch;
    const listed = await ghApi(`repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    if (listed.truncated) throw new Error(`${branch}'s tree is too large to list in one read`);
    const gaps = baseGaps(base, listed.tree);
    const named = [gaps.missing.length ? `missing ${gaps.missing.join(", ")}` : "", gaps.differs.length ? `different ${gaps.differs.join(", ")}` : ""].filter(Boolean).join("; ");
    return { paths: [...gaps.missing, ...gaps.differs], named };
  };
  const gaps = await gapsNow().catch((e) => refuse(`its default branch could not be read (${String(e.message).slice(0, 200)})`));
  if (!gaps.paths.length) {
    process.stderr.write(`the medium set's base is on ${repo}'s ${branch}\n`);
    return;
  }
  // Its package.json and CI workflow replace the repository's own: laid only on a bench repository, by GitHub's record.
  const record = await ghApi(`repos/${repo}`).catch(() => null);
  if (!isBenchRepo(record)) refuse(`${gaps.named}; the drill lays it only on a bench repository (clockgrove/pendulum-bench-*, with the bench topic or description), and GitHub's record of ${repo} is not one`);
  process.stderr.write(`the medium set's base is not on ${repo}'s ${branch} (${gaps.named}): laying it by PR\n`);
  try {
    const files = base.filter((f) => gaps.paths.includes(f.path));
    const body = "Lays the notes CLI that `bench/drill.mjs --set medium` files its Objectives over: `bench/medium-base/` from clockgrove/pendulum, with its tests and the CI job's Postgres with pgvector.";
    const landed = await landFiles(repo, { base: branch, branch: `bench/medium-base-${stamp}`, title: "The notes CLI the medium drill set builds on", body, files, say: (l) => process.stderr.write(`${l}\n`) });
    process.stderr.write(`laid the medium set's base by PR #${landed.number}${landed.branchLeft ? `; its branch ${landed.branchLeft} is left: delete it by hand` : ""}\n`);
  } catch (e) {
    refuse(`${gaps.named}, and the PR laying it did not land: ${String(e.message).slice(0, 240)}${e.after ? `; ${e.after}` : ""}`);
  }
  const after = await gapsNow().catch((e) => refuse(`its default branch could not be read after the merge (${String(e.message).slice(0, 200)})`));
  if (after.paths.length) refuse(`still ${after.named} after the PR merged`);
}

/**
 * The drill's own bench repository, made at this checkout's HEAD as a release check makes a scenario's (lib/fresh.mjs):
 * the template, with the medium set's base in its first commit for that set, then ready by a first dispatcher tick. Kept
 * at the end and named. When it cannot be made, the drill files nothing and exits 1.
 */
async function makeDrillRepo() {
  const root = join(here, "..");
  const refuse = (why) => {
    process.stderr.write(`drill: nothing filed: ${why}\n`);
    process.exit(1);
  };
  const sha = (await run("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
  const gone = await unpushed(sha, ghApi).catch((e) => `clockgrove/pendulum not read (${String(e.message).slice(0, 160)})`);
  if (gone) refuse(gone);
  const app = await appCoverage().catch((e) => `the organization's installations not read (${String(e.message).slice(0, 160)}); the gh login needs admin:org`);
  if (app) refuse(app);
  const full = benchName(benchRunId(), `drill-${set}`);
  const held = takeBenchLock(`drill --set ${set} on ${full}`);
  if (held) refuse(held);
  const log = (l) => process.stderr.write(`${l}\n`);
  const label = await pinLabel(sha, (...args) => run("git", ["-C", root, ...args]).then((r) => r.stdout.trim()));
  const board = await benchBoard();
  const at = await pluginAt(root, sha);
  const base = set === "medium" ? Object.fromEntries(mediumBase().map((f) => [f.path, f.content.toString("utf8")])) : {};
  let made = false;
  try {
    await createBenchRepo(full, { plan: freshPlan({ fresh: { files: () => base } }), sha, label, plugin: at.plugin, board, log, onCreated: () => (made = true) });
    await firstTick(full, { log });
  } catch (e) {
    refuse(`the drill's bench repository ${full} was not made ready (${String(e.message).slice(0, 300)})${made ? "; it is kept, and the next release check's start deletes it" : ""}`);
  } finally {
    at.remove();
  }
  process.stderr.write(`made the drill's bench repository ${full} at ${label}; it is kept, and the next release check's start deletes it\n`);
  return full;
}

if (repo === null) repo = await makeDrillRepo();
else {
  // On a bench repository (GitHub's record of it), the drill holds the bench lock: a release check's start would delete it.
  const record = await ghApi(`repos/${repo}`).catch(() => null);
  if (isBenchRepo(record)) {
    const held = takeBenchLock(`drill --set ${set} on ${repo}`);
    if (held) {
      process.stderr.write(`drill: nothing filed: ${held}\n`);
      process.exit(1);
    }
  }
}
if (set === "medium") await layMediumBase();
const filed = [];
for (const o of objectives) filed.push(await fileObjective(o));
// The drill's own tick: dispatched through the API, which returns the run's id, recorded on each Objective it filed
// (objective.mjs drillRecord) so the scorer reads that run as the drill's and not as operator input. A dispatch whose
// id GitHub did not return has no record: it counts as input, as a person's would.
let dispatched = null;
if (values.dispatch) {
  const ref = await gh("api", `repos/${repo}`, "--jq", ".default_branch");
  const answer = await gh("api", "-X", "POST", `repos/${repo}/actions/workflows/pendulum.yml/dispatches`, "-f", `ref=${ref}`, "-F", "return_run_details=true");
  let runId;
  try {
    runId = JSON.parse(answer || "{}").workflow_run_id ?? null;
  } catch {
    runId = null;
  }
  dispatched = { run: Number.isSafeInteger(runId) ? runId : null, at: new Date().toISOString() };
  if (dispatched.run) {
    for (const f of filed) await gh("issue", "comment", String(f.number), "-R", repo, "--body", drillRecord(f.number, dispatched.run));
    process.stderr.write(`dispatched run ${dispatched.run}\n`);
  } else process.stderr.write("dispatched, but GitHub returned no run id: the dispatch scores as operator input\n");
}

/** Wait until each issue is closed (merged) or Blocked (label) or the deadline passes. */
const deadline = Date.now() + waitMs;
const state = new Map(filed.map((f) => [f.number, "open"]));
while (Date.now() < deadline && [...state.values()].some((s) => s === "open")) {
  await sleep(30_000);
  for (const f of filed) {
    if (state.get(f.number) !== "open") continue;
    const v = JSON.parse(await gh("issue", "view", String(f.number), "-R", repo, "--json", "state,labels"));
    const labels = v.labels.map((l) => l.name);
    if (v.state === "CLOSED") state.set(f.number, "closed");
    else if (labels.includes("pendulum:blocked")) state.set(f.number, "blocked");
    else if (labels.includes("pendulum:question")) state.set(f.number, "question");
  }
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${filed.map((f) => `#${f.number}:${state.get(f.number)}`).join(" ")}\n`);
}

/** Score with bench/score.mjs from the uploaded artifacts, or, for a local loop, from its usage records on the box. */
const usageDir = values.usage ? resolve(values.usage) : mkdtempSync(join(tmpdir(), "pendulum-drill-usage-"));
mkdirSync(usageDir, { recursive: true });
// A local loop uploads no artifacts: its records sit in <clone>/.pendulum/<issue>/usage-*/ (plugin/scripts/local.mjs).
const localDir = values.local && values["local-dir"] ? join(resolve(values["local-dir"]), ".pendulum") : null;
const localUsage = localDir && existsSync(localDir) ? localDir : localDir ? usageDir : null;
const usageMissing = {};
if (!localDir) {
  // An Objective that ended (merged, Blocked, Question) may still be uploading its last stage's usage: the label lands
  // first and the artifact seconds later (on the sandbox path, from a launcher run). Wait for every stage's artifact,
  // up to --usage-wait-minutes, then download what exists; what never came is named, and its row says it is missing.
  // An Objective still running at the deadline is not waited for, but what its finished stages uploaded is downloaded
  // and scored, and its running stage is named in usageMissing (`(still running)`): its dollars are a floor.
  const ended = filed.filter((f) => state.get(f.number) !== "open").map((f) => f.number);
  // Each artifact in its own directory (`<id>-<name>`), so two runs' artifacts of one name are both read.
  const fetch = async (issue, a) => {
    const dir = join(usageDir, String(issue), `${a.id}-${a.name}`);
    try {
      await run("gh", ["run", "download", String(a.workflow_run), "-R", repo, "-n", a.name, "-D", dir], { maxBuffer: 64 * 1024 * 1024 });
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  };
  Object.assign(usageMissing, (await awaitUsage(ghApi, repo, filed.map((f) => f.number), { ended, waitMs: usageWaitMs, sleep, fetch, log: (l) => process.stderr.write(`${l}\n`) })).missing);
}
const scoreArgs = ["--repo", repo, ...filed.flatMap((f) => ["--issue", String(f.number)]), "--usage", localUsage ?? usageDir, "--out", join(usageDir, "score.json"), ...(values["stall-minutes"] !== undefined ? ["--stall-minutes", values["stall-minutes"]] : [])];
let rows = [];
let scoring = null;
try {
  await run("node", [join(here, "score.mjs"), ...scoreArgs], { maxBuffer: 64 * 1024 * 1024 });
  rows = JSON.parse(readFileSync(join(usageDir, "score.json"), "utf8")).rows;
} catch (e) {
  scoring = `score.mjs failed: exit ${e.code ?? "?"}`;
  process.stderr.write(`scoring failed: ${String(e.stderr || e.message).slice(0, 300)}\n`);
}
const report = {
  repo,
  filed,
  dispatched,
  outcome: filed.map((f) => ({ number: f.number, state: state.get(f.number), row: rows.find((r) => r.issue === f.number) ?? null })),
  merged: filed.filter((f) => state.get(f.number) === "closed").length,
  walkAway: rows.filter((r) => r.walkAway?.value).length,
  stalled: rows.filter((r) => r.walkAway?.stall).map((r) => ({ issue: r.issue, ...r.walkAway.stall })),
  usageMissing,
  scoring,
  usd: Math.round(rows.reduce((s, r) => s + (r.cost?.usd || 0), 0) * 100) / 100,
  wallMinutes: rows.map((r) => r.wallMinutes),
  finishedAt: new Date().toISOString(),
};
const text = `${JSON.stringify(report, null, 2)}\n`;
if (values.out) writeFileSync(values.out, text);
else process.stdout.write(text);
process.stderr.write(`drill: ${report.merged}/${filed.length} merged, ${report.walkAway} walk-away, ${report.stalled.length} stalled, $${report.usd}${Object.keys(usageMissing).length ? `; usage missing for ${Object.keys(usageMissing).map((n) => `#${n}`).join(", ")}` : ""}\n`);
process.exit(report.merged === filed.length && report.walkAway === filed.length ? 0 : 1);
