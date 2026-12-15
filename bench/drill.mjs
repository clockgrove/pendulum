#!/usr/bin/env node
/**
 * `node bench/drill.mjs --repo OWNER/NAME --count N`: the adopter drill. Files N small,
 * fresh Objectives on a scratch repository (each a one-function addition over the
 * digit functions in its `src/math.mjs`, named uniquely). Removes Draft after filing so the Action takes them (the Draft-removal tick,
 * or `--dispatch` to fire one manually), waits until every one is closed or Blocked, then
 * scores them with bench/score.mjs. Exit 0 when every Objective merged with no human
 * input; 1 otherwise; 64 usage.
 *
 *   --repo OWNER/NAME        the scratch adopter (never Pendulum's own repository, never a product repository)
 *   --set small|medium|conflict  small: one-function additions over src/math.mjs, each in its own module and
 *                            needing only `npm test`, so they hold with or without the medium base (lib/small.mjs;
 *                            default); conflict: two small Objectives that must both add a line at the end of
 *                            README.md, so the second to merge conflicts and is sent back to rebase;
 *                            medium: the fixed
 *                            five-Objective set over the notes CLI (a format, a command, a column with
 *                            its migration, a rule, a tagged similarity search), each several files with
 *                            unit and database tests, suffixed so repeated runs never collide; every one changes
 *                            the scratch adopter alone. The notes CLI is bench/medium-base/: before filing, the drill
 *                            reads the default branch, and when a base file is missing or differs there it lays every
 *                            such file by one PR (lib/land.mjs, as bench/repin.mjs lands a pin) and files once it merged; when it
 *                            cannot (or the repository is outside the scratch set), it files nothing and exits 1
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
 * `node bench/drill.mjs --repo OWNER/NAME --scenario NAME`: one scratch scenario (bench/lib/scenarios.mjs), a GitHub
 * path proven by a real run: happy-path, behind-no-queue (#744), merge-race (#760), person-thread (#752), conflict-pass
 * (#740, #763), cross-os-sandbox, split-question (#798), safety-only (#736, #796), hand-over (#691, #705), base-red (#727),
 * unproven-entry (#792, #1107) or stage-proof (#1179). It files its Objectives as the drill does, drives GitHub around them, prints its time bound at
 * the start and stops past it, restores every repository setting it changed and closes what it opened on every exit,
 * and prints one PASS, FAIL or NOT EXERCISED line with its evidence (issue, PR, merge time, the finish card's dollars). It starts only
 * on a scratch repository with no open issue or PR. Exit 0 pass, 1 fail (a scenario that needs credentials or a route
 * scratch does not have fails with what is missing, and writes nothing), 2 not started (the repository guard or the
 * preflight), 4 not exercised (the path did not happen, such as Pendulum merging before merge-race's second caller: run it again), 64 usage.
 *
 *   --scenario NAME          the scenario to run (--list names them)
 *   --dry-run                with --scenario: the read-only preflight, the steps and the Objective texts; no write
 *   --list                   the scenarios, their bounds and what each proves; no GitHub call
 *   --allow-repo OWNER/NAME  with --scenario: run on this exact repository; without it a scenario refuses any
 *                            repository outside the scratch set (clockgrove/pendulum-scratch and -2 to -5), before any
 *                            GitHub call
 *   --out FILE               with --scenario: also write its JSON report here
 *   --shared                 with --scenario: run beside other scenarios (--run-selected starts each so): no idle check,
 *                            and only what this run opened counts as left open
 *
 * The release check: the scenarios that cover what a range of commits changed.
 *
 *   --select-for BASE..HEAD  print the scenarios `git diff --name-only BASE..HEAD` (in this checkout) selects, one per
 *                            line with the changed files that matched (each scenario's `covers`); the happy path always.
 *                            cross-os-sandbox and safety-only are never selected. No GitHub call
 *   --run-selected RANGE     run that selection, every scenario at once, across the scratch set (lib/scenarios.mjs
 *                            releasePlan): those that change nothing shared on clockgrove/pendulum-scratch, each that
 *                            changes settings or main (`shared`) alone on its own spare, -2 to -5, in a fixed order; one
 *                            past the spares waits for the first to come free. It starts only when every repository it
 *                            uses is idle, pins the range's HEAD with the workflow HEAD's own template renders over its
 *                            file (bench/repin.mjs pins and renders them) and is ready by Pendulum's doctor (run on a shallow clone; its WARNs refuse nothing). One PASS or FAIL line
 *                            each (not exercised, not started and cannot run are FAIL). Exit 0 when all pass, 1 otherwise,
 *                            2 not started. Before that, what earlier bench runs left open is closed, each logged with
 *                            the run that left it: an issue or PR carrying the bench's mark (lib/scenarios.mjs benchMark),
 *                            or Pendulum's PR of such an issue, whose run's process has ended. Anything else open (a
 *                            person's, a run still going, a cleanup PR that restores main) refuses it at once, named.
 *                            With --dry-run: the plan and those read-only checks, and what it would close
 *   --help                   this text
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { promisify } from "node:util";
import { awaitUsage } from "./lib/collect.mjs";
import { benchMark, benchProcess, clearLeftovers, doctorRefusal, EXIT, pinLabel, releasePlan, releaseRefusal, runScenario, SCENARIOS, SCRATCH, scenarioRepoAllowed, selectScenarios } from "./lib/scenarios.mjs";
import { firstDifference, pluginAt, rendered, renderedWorkflow } from "./lib/render.mjs";
import { DRAFT_LABEL } from "../plugin/scripts/lib/activation.mjs";
import { ghApi } from "./lib/gh.mjs";
import { landFiles } from "./lib/land.mjs";
import { baseGaps, mediumBase, mediumObjectives } from "./lib/medium.mjs";
import { smallObjectives } from "./lib/small.mjs";
import { drillRecord } from "./lib/objective.mjs";

const run = promisify(execFile);
const here = resolve(new URL(".", import.meta.url).pathname);

const usage = (m) => {
  process.stderr.write(`${m}\nSee the header of bench/drill.mjs.\n`);
  process.exit(64);
};
// A bad argument (an option value that starts with -, such as a range given as -x..HEAD) is a usage error, never a crash.
let parsed;
try {
  parsed = parseArgs({
    options: { repo: { type: "string" }, set: { type: "string" }, count: { type: "string" }, dispatch: { type: "boolean" }, local: { type: "boolean" }, "local-dir": { type: "string" }, "wait-minutes": { type: "string" }, "usage-wait-minutes": { type: "string" }, "stall-minutes": { type: "string" }, type: { type: "string" }, usage: { type: "string" }, out: { type: "string" }, scenario: { type: "string" }, "dry-run": { type: "boolean" }, list: { type: "boolean" }, help: { type: "boolean", short: "h" }, "allow-repo": { type: "string" }, "select-for": { type: "string" }, "run-selected": { type: "string" }, shared: { type: "boolean" } },  });
} catch (e) {
  usage(e.message.split("\n")[0]);
}
const { values } = parsed;
if (values.help) {
  process.stdout.write(`${/\/\*\*([\s\S]*?)\*\//.exec(readFileSync(new URL(import.meta.url), "utf8"))[1].replace(/^ \* ?/gm, "").trim()}\n`);
  process.exit(0);
}
if (values.list) {
  for (const s of SCENARIOS) process.stdout.write(`${s.name} (${s.issues}), bound ${s.minutes} min${s.needsText ? ", fails unless scratch has its setup" : ""}${s.unreliable ? ", closest reliable proof" : ""}${s.selectable === false ? ", never in a release check" : ""}\n  proves: ${s.proves}\n  changes: ${s.changes}\n  cost driver: ${s.cost}\n`);
  process.exit(0);
}
const range = values["select-for"] ?? values["run-selected"];
if (range !== undefined) {
  if (values["select-for"] !== undefined && values["run-selected"] !== undefined) usage("give --select-for or --run-selected, not both");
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
  await runSelected(picked, line, range.split(/\.\.\.?/)[1]);
}
if (!values.repo || !/^[^/]+\/[^/]+$/.test(values.repo)) usage("Give --repo OWNER/NAME");
if (/^clockgrove\/(pendulum|clockgrove)$/.test(values.repo)) usage("the drill runs only on a scratch repository");
const repo = values.repo;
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
  await runScenario(values.scenario, { repo, file: fileObjective, dryRun: !!values["dry-run"], out: values.out ?? null, writeOut, allowRepo: values["allow-repo"] ?? null, shared: !!values.shared });
}

/**
 * --run-selected: every picked scenario at once, each as its own child process (its own bound, restores and sweep), on
 * the repository releasePlan gives it: those that change nothing shared side by side on SCRATCH (`--shared`: only what
 * each opened counts), each settings-changing one alone on its own spare (no `--shared`: everything open there is its
 * own); one past the spares waits for the first spare to come free. Before anything starts, every repository the run
 * uses must be idle, pin the range's HEAD and be ready by doctor. One PASS or FAIL line each; never returns.
 */
/** Closes a leftover (lib/scenarios.mjs clearLeftovers) on `repo` with `comment`: a PR with its branch, an issue as not planned. */
function closeLeftover(repo) {
  return (item, comment) =>
    item.head
      ? run("gh", ["pr", "close", String(item.number), "-R", repo, "--delete-branch", "--comment", comment])
      : run("gh", ["issue", "close", String(item.number), "-R", repo, "--reason", "not planned", "--comment", comment]);
}

async function runSelected(picked, line, head) {
  if (values.repo !== undefined || values["allow-repo"] !== undefined || values.out !== undefined) usage("--run-selected runs on the scratch set (bench/lib/scenarios.mjs SCRATCH_SET) and prints its verdicts; --repo, --allow-repo and --out do not apply");
  const plan = releasePlan(picked.map((p) => p.name));
  for (const p of picked) process.stderr.write(`selected ${line(p)}\n`);
  const names = (list) => list.map((x) => (typeof x === "string" ? x : `${x.name} on ${x.repo}`)).join(", ") || "none";
  process.stderr.write(`at once: on ${SCRATCH} ${plan.together.map((x) => x.name).join(", ") || "none"}; each alone on its own repository ${names(plan.alone)}${plan.queued.length ? `; more settings-changing scenarios than spare repositories, so ${plan.queued.join(", ")} wait(s) for the first to come free` : ""}\n`);
  // Each repository the run uses: idle (no open issue or PR), and its workflow pins the commit under test (the range's
  // HEAD) at every Pendulum `uses:`, by SHA or by a tag of it, and is what that commit's template renders over it: a
  // check on another pin, or under another release's jobs, proves nothing. Read only.
  const commitOf = async (ref) => (await run("git", ["-C", join(here, ".."), "rev-parse", "--verify", "-q", `${ref}^{commit}`]).catch(() => ({ stdout: "" }))).stdout.trim();
  const sha = await commitOf(head);
  const refusals = sha ? [] : [`${head} does not resolve to a commit in this checkout; fetch it first`];
  // Beside them, Pendulum's doctor on each (read only): a repository it finds not ready would refuse the first
  // Objective at runtime, after the check has started. Its clones share one temp directory; a signal meanwhile stops
  // the clones and doctors, removes the directory and exits (the run's own handler comes after).
  const notRead = (repo) => (e) => `${repo}: not read (${String(e.message).slice(0, 160)}); check gh's access to it`;
  const notRun = (repo) => (e) => `${repo}: doctor did not run (${String(e.message).slice(0, 200)}); run node plugin/scripts/doctor.mjs --repo ${repo} --checkout CLONE`;
  const clones = mkdtempSync(join(tmpdir(), "pendulum-doctor-"));
  const abort = new AbortController();
  let at = null;
  const onSignal = (sig) => {
    abort.abort();
    rmSync(clones, { recursive: true, force: true });
    at?.remove();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, onSignal);
  try {
    const doctor = (repo) => doctorOf(repo, { dir: clones, signal: abort.signal });
    if (sha) {
      // Each workflow as the commit's own setup renders it (lib/render.mjs), from the commit's plugin/ taken once.
      at = await pluginAt(join(here, ".."), sha);
      const label = await pinLabel(sha, (...args) => run("git", ["-C", join(here, ".."), ...args]).then((r) => r.stdout.trim()));
      const render = async (repo) => {
        const r = await renderedWorkflow(repo, { plugin: at.plugin, sha, label, signal: abort.signal });
        return { same: rendered(r, sha, label), line: firstDifference(r.before, r.after) };
      };
      // What earlier runs left open (a run killed before its sweep) is closed first, each named; anything else open
      // (a person's, or a run still going) refuses the check at once, named (lib/scenarios.mjs clearLeftovers).
      const idle = async (repo) => {
        const { refusal, left } = await clearLeftovers(repo, { read: ghApi, close: closeLeftover(repo), by: "the bench's release check (bench/drill.mjs --run-selected)", dryRun: !!values["dry-run"], log: (l) => process.stderr.write(`${l}\n`) });
        return refusal ?? releaseRefusal(repo, { sha, head, read: ghApi, commitOf, render, skip: new Set(left) });
      };
      for (const r of (await Promise.all(plan.repos.map((repo) => Promise.all([idle(repo).catch(notRead(repo)), doctorRefusal(repo, doctor).catch(notRun(repo))])))).flat()) if (r) refusals.push(r);
    }
  } catch (e) {
    refusals.push(String(e.message).slice(0, 240));
  } finally {
    for (const sig of ["SIGINT", "SIGTERM"]) process.off(sig, onSignal);
    rmSync(clones, { recursive: true, force: true });
    at?.remove();
  }
  if (refusals.length) {
    process.stdout.write(`${values["dry-run"] ? "would not start" : "NOT STARTED"}: ${refusals.join("; ")}\n`);
    process.exit(values["dry-run"] ? 0 : EXIT.notStarted);
  }
  if (values["dry-run"]) {
    process.stdout.write(`would start: every repository is idle, pins ${head} (${sha.slice(0, 8)}) and is ready by doctor\n`);
    process.exit(0);
  }
  // A signal stops the release check: it goes to every scenario still running (each restores and sweeps as it ends,
  // and its verdict line still prints), no further scenario starts, and the verdicts so far are printed now.
  const live = new Set();
  const results = [];
  let stopping = null;
  for (const sig of ["SIGINT", "SIGTERM"])
    process.on(sig, () => {
      if (stopping) process.exit(1);
      stopping = sig;
      process.stderr.write(`release check stopped by ${sig}: passing it to ${live.size} running scenario(s); none starts now\n`);
      for (const ch of live) ch.kill(sig);
      process.stdout.write(`stopped by ${sig}; verdicts so far:\n${results.map((r) => `  ${r.result}`).join("\n") || "  none"}\n`);
    });
  const one = (name, target, shared) =>
    new Promise((done) => {
      if (stopping) {
        const result = `FAIL ${name}: not started: the release check was stopped by ${stopping}`;
        process.stdout.write(`${result}\n`);
        return done({ name, ok: false, result });
      }
      const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "--repo", target, "--scenario", name, ...(shared ? ["--shared"] : [])], { stdio: ["ignore", "pipe", "pipe"] });
      live.add(child);
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      let partial = "";
      child.stderr.on("data", (d) => {
        const lines = (partial + d).split("\n");
        partial = lines.pop();
        for (const l of lines) process.stderr.write(`[${name}] ${l}\n`);
      });
      child.on("close", (code, signal) => {
        live.delete(child);
        const last = out.split("\n").filter((l) => /^(PASS|FAIL|NOT EXERCISED|NOT STARTED) /.test(l)).at(-1) ?? `no verdict line (exit ${code ?? signal})`;
        const what = last.replace(/^(PASS|FAIL|NOT EXERCISED|NOT STARTED) [^:]*: /, "");
        const ok = code === EXIT.pass && last.startsWith("PASS ");
        const word = /^(NOT EXERCISED|NOT STARTED) /.exec(last)?.[1].toLowerCase();
        // A not-exercised verdict already says so (scenarios.mjs c.notExercised); a not-started one does not.
        const result = `${ok ? "PASS" : "FAIL"} ${name} (${target}): ${word && !ok && !what.startsWith(`${word}:`) ? `${word}: ` : ""}${what}`;
        process.stdout.write(`${result}\n`);
        results.push({ name, ok, result });
        done({ name, ok, result });
      });
    });
  // Each spare runs its scenario, then any queued one, alone: the next starts only once the last has restored and swept.
  const queued = [...plan.queued];
  const lane = async ({ name, repo }) => {
    await one(name, repo, false);
    while (queued.length) await one(queued.shift(), repo, false);
  };
  await Promise.all([...plan.together.map((x) => one(x.name, x.repo, true)), ...plan.alone.map(lane)]);
  process.stderr.write(`release check: ${results.filter((r) => r.ok).length}/${results.length} passed\n`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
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
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PENDULUM_|RUNNER_)/.test(k) && k !== "GITHUB_ACTIONS" && k !== "GITHUB_OUTPUT"));
  const opts = { cwd: clone, env, signal, maxBuffer: 64 * 1024 * 1024 };
  return run(process.execPath, [join(here, "..", "plugin", "scripts", "doctor.mjs"), "--repo", repo, "--checkout", clone, "--json"], opts).then(
    (r) => r.stdout,
    (e) => (e.stdout ? e.stdout : Promise.reject(new Error(String(e.stderr || e.message).trim().split("\n").at(-1).slice(0, 200)))),
  );
}

/** Fresh, concrete Objectives (lib/small.mjs, lib/medium.mjs), named with a stamp so repeated drills never collide. */
const stamp = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, "");
// The bench's mark on what this drill files (lib/scenarios.mjs benchMark): a release check knows it for a leftover once this process is gone.
const mark = benchMark({ run: `drill --set ${set}`, startedAt: new Date().toISOString(), ...benchProcess() });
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
  // Its package.json and CI workflow replace the repository's own: laid only on the scratch set.
  if (!scenarioRepoAllowed(repo)) refuse(`${gaps.named}; the drill lays it only on the scratch set (clockgrove/pendulum-scratch and -2 to -5)`);
  process.stderr.write(`the medium set's base is not on ${repo}'s ${branch} (${gaps.named}): laying it by PR\n`);
  try {
    const files = base.filter((f) => gaps.paths.includes(f.path));
    const body = `Lays the notes CLI that \`bench/drill.mjs --set medium\` files its Objectives over: \`bench/medium-base/\` from clockgrove/pendulum, with its tests and the CI job's Postgres with pgvector.\n\n${mark}\n`;
    const landed = await landFiles(repo, { base: branch, branch: `bench/medium-base-${stamp}`, title: "The notes CLI the medium drill set builds on", body, files, say: (l) => process.stderr.write(`${l}\n`) });
    process.stderr.write(`laid the medium set's base by PR #${landed.number}${landed.branchLeft ? `; its branch ${landed.branchLeft} is left: delete it by hand` : ""}\n`);
  } catch (e) {
    refuse(`${gaps.named}, and the PR laying it did not land: ${String(e.message).slice(0, 240)}${e.after ? `; ${e.after}` : ""}`);
  }
  const after = await gapsNow().catch((e) => refuse(`its default branch could not be read after the merge (${String(e.message).slice(0, 200)})`));
  if (after.paths.length) refuse(`still ${after.named} after the PR merged`);
}

if (set === "medium") await layMediumBase();
const filed = [];
for (const o of objectives) filed.push(await fileObjective({ ...o, body: `${o.body}\n\n${mark}\n` }));
// The drill's own tick: dispatched through the API, which returns the run's id, recorded on each Objective it filed
// (objective.mjs drillRecord) so the scorer reads that run as the drill's and not as operator input. A dispatch whose
// id GitHub did not return has no record: it counts as input, as a person's would.
let dispatched = null;
if (values.dispatch) {
  const ref = await gh("api", `repos/${repo}`, "--jq", ".default_branch");
  const answer = await gh("api", "-X", "POST", `repos/${repo}/actions/workflows/pendulum.yml/dispatches`, "-f", `ref=${ref}`, "-F", "return_run_details=true");
  let runId = null;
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
