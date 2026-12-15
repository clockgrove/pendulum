// The scratch scenarios (`node bench/drill.mjs --repo OWNER/SCRATCH --scenario NAME`): GitHub paths the unit tests do
// not stand in for (AGENTS.md, no fake GitHub), each proven by a real run on the scratch adopter through the Actions
// route. Each entry files its Objectives with the drill's own filing (drill.mjs fileObjective), drives GitHub as a
// person or a sibling PR would, and asserts on structure only: issue and PR state, labels, Pendulum's comment markers,
// Actions job names and conclusions, the finish card's summary. Every entry has a time bound, printed at its start; past
// it the scenario stops. On every exit (pass, fail, the bound, a signal, a crash) it restores each repository setting it
// changed and closes what it opened, so scratch ends with no open issue or PR. bench/README.md, Scenarios.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { findFile, ghApi, ghGraphql, ghStatus } from "./gh.mjs";
import { awaitUsage } from "./collect.mjs";
import { parseUsageText, stageOf } from "../../plugin/scripts/lib/cost-join.mjs";
import { finishMarker, readSummary } from "../../plugin/scripts/lib/finish-card.mjs";
import { HOLD_LABEL, issueRepo, ledgerOfComment, marker } from "../../plugin/scripts/lib/logic.mjs";
import { passKind } from "../../plugin/scripts/lib/usage.mjs";
import { ledgerIn } from "../../plugin/scripts/lib/ledger.mjs";
import { parseYaml, workflowEvents } from "../../plugin/scripts/lib/yaml.mjs";
import { HANDOVER_LABEL, handoverMarker, handoverOf } from "../../plugin/scripts/lib/handover.mjs";
import { PROBE_STOP_KEY } from "../../plugin/scripts/lib/probe.mjs";
import { checksWaitOf, exitsOf, leaseMarker } from "../../plugin/scripts/lib/reconcile.mjs";
import { movesOf, updateLinesOf } from "../../plugin/scripts/lib/updates.mjs";

const run = promisify(execFile);
const WORKFLOW = "pendulum.yml";
const BLOCKED = "pendulum:blocked";
const QUESTION = "pendulum:question";
const REVIEW = "pendulum:review";
const CHECK = "test"; // the scratch adopter's one required check (PENDULUM_CI_CHECKS)
const SENTINEL = "collatzSteps"; // conflict-pass: the pending entry neither Objective removes
const PENDING = "data/pending.json";
const VERCEL = ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"];
/**
 * The Objective-state handling (the one loop every pass runs: reconcile and act, and the passes that call them): every
 * scenario that proves how an Objective's state moves selects on all of it.
 */
const STATE = ["plugin/scripts/lib/reconcile.mjs", "plugin/scripts/lib/act.mjs", "plugin/scripts/lib/session.mjs", "plugin/scripts/dispatch.mjs", "plugin/scripts/local.mjs", "plugin/scripts/worker.mjs", "plugin/scripts/review.mjs"];
const RED_DRILL_LABEL = "drill:red"; // red-hold: the label its PENDULUM_RED_LABELS names
const WINDOW = "test/base-red-window.test.mjs"; // base-red: the test that turns main red with no commit
// base-red: the longest main stays red, a safety cap only: the red opens as the setup PR merges and the fix PR ends
// it as soon as the base-wait record appears.
const WINDOW_MINUTES = 45;
const LOCAL_RED = "test/local-base-red.test.mjs"; // local-base-red: the test that is red for the local validation commands alone
/**
 * local-base-red: a test that fails wherever GitHub Actions is not running it. Once its setup PR merges, the default
 * branch is red for the validation commands a local stage runs and green in CI, so the setup and fix PRs merge on their
 * checks and an Objective's required check is no part of the red.
 */
const LOCAL_RED_TEST = `// bench/drill.mjs --scenario local-base-red: red wherever GitHub Actions is not running it, so the default branch
// fails the local validation commands while CI stays green. The scenario's fix PR deletes this file.
import assert from "node:assert/strict";
import { test } from "node:test";

test("local-base-red: passes only where GitHub Actions runs it", () => {
  assert.equal(process.env.GITHUB_ACTIONS, "true", "not on GitHub Actions: the local-base-red scenario's red");
});
`;
const HOST = "example.com"; // unproven-entry: a host scratch's sandbox does not allow
/**
 * Exit codes: a pass, a fail (a scenario that cannot run for credentials or a route scratch lacks fails too, never
 * skips), a scenario not started (the repository guard, scratch not idle, a rule missing), and one whose path did not
 * happen (no pass, no fail of Pendulum's: run it again).
 */
/** How long before a scenario's start a run whose jobs it counts may have been created. */
export const RUN_MARGIN_MS = 60 * 60_000;
/** The earliest creation time (ISO, to the second) of the runs a scenario started at `startedAt` lists. */
export const runsFrom = (startedAt) => new Date(Date.parse(startedAt) - RUN_MARGIN_MS).toISOString().replace(/\.\d+Z$/, "Z");
/** The `jobs` that are the scenario's own: started at or after its start (`startedAt`), or not started yet. */
export const jobsSince = (jobs, startedAt) => jobs.filter((j) => !j.started_at || Date.parse(j.started_at) >= Date.parse(startedAt));

export const EXIT = Object.freeze({ pass: 0, fail: 1, notStarted: 2, notExercised: 4 });

/** The scratch adopter: the scenarios that change nothing shared run on it side by side in a release check. */
export const SCRATCH = "clockgrove/pendulum-scratch";
/**
 * The scratch set, the repositories a scenario may run on unless --allow-repo names another exactly: SCRATCH, then the
 * spares, copies of it (main, settings, the `pendulum` ruleset, labels, variables and the org secrets), each the home of
 * the release check's settings-changing (`shared`) scenarios in turn (releasePlan).
 */
export const SCRATCH_SET = Object.freeze([SCRATCH, ...[2, 3, 4, 5].map((n) => `${SCRATCH}-${n}`)]);
/**
 * The Pendulum refs a scratch workflow calls (its text, parsed as YAML): every job-level and step-level `uses:
 * clockgrove/pendulum[/PATH]@REF`, in order. null when it does not parse. The release check resolves each to a commit
 * and starts only when all name the commit under test (drill.mjs --run-selected).
 */
export function pinRefs(text) {
  let doc;
  try {
    doc = parseYaml(String(text ?? ""));
  } catch {
    return null;
  }
  const ref = (u) => (typeof u === "string" ? /^clockgrove\/pendulum(?:\/[^@\s]*)?@(\S+)$/.exec(u.trim())?.[1] ?? null : null);
  const refs = [];
  for (const job of Object.values(doc?.jobs && typeof doc.jobs === "object" ? doc.jobs : {})) {
    refs.push(ref(job?.uses));
    for (const step of Array.isArray(job?.steps) ? job.steps : []) refs.push(ref(step?.uses));
  }
  return refs.filter(Boolean);
}

/**
 * `text` (a scratch workflow) with every `uses: clockgrove/pendulum[/PATH]@REF` set to `sha` with a `# label` comment
 * (bench/repin.mjs), any comment it had replaced; commented-out lines and other actions stay as they are.
 */
export const repinWorkflow = (text, sha, label) => String(text).replace(/^(\s*(?:-\s+)?uses:\s*(["']?)clockgrove\/pendulum(?:\/[^@\s"']*)?@)[^\s"'#]+\2[^\n]*$/gm, (_, head, quote) => `${head}${sha}${quote} # ${label}`);

/**
 * The `# label` of a pin on commit `sha`: its own release tag (`git describe --exact-match`, through `git(...args)`,
 * which resolves or throws), else its short SHA, so an untagged commit never reads as the release before it.
 */
export const pinLabel = (sha, git) => git("describe", "--tags", "--exact-match", "--match", "v*", sha).then((t) => t || sha.slice(0, 8), () => sha.slice(0, 8));

/**
 * Why commit `sha` cannot be pinned, or null: GitHub does not have it on clockgrove/pendulum (`read`, a REST GET such as
 * ghApi, throws 404 or 422), so a workflow pinned to it would never run. Any other failure of the read is thrown.
 */
export async function unpushed(sha, read) {
  try {
    await read(`repos/clockgrove/pendulum/commits/${sha}`);
    return null;
  } catch (e) {
    if (e.status === 404 || e.status === 422) return `${sha.slice(0, 8)} is not on clockgrove/pendulum: push it first`;
    throw e;
  }
}

/**
 * Why Pendulum's doctor says `repo` is not ready, with each FAIL check's name and detail, or null when it is ready (its
 * WARNs refuse nothing). `doctor(repo)` runs `doctor.mjs --repo R --checkout CLONE --json` and gives its output's text.
 */
export async function doctorRefusal(repo, doctor) {
  const text = await doctor(repo);
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return `${repo}: doctor gave no report (${String(text).trim().slice(0, 160) || "no output"})`;
  }
  if (report?.ready === true && !report.failures) return null;
  const fails = (report?.checks ?? []).filter((c) => c.status === "FAIL").map((c) => `${c.name}: ${c.detail}`);
  return `${repo}: doctor is not ready (${report?.failures ?? fails.length} failure(s)): ${fails.join("; ") || "no FAIL check named"}; fix each (doctor's fix lines say how), then check again with node plugin/scripts/doctor.mjs --repo ${repo} --checkout CLONE`;
}

/**
 * The repository's open issues and PRs, by number. GitHub's `state=open` list can go on returning an item for minutes
 * after it closed, with its own `state` already `closed` (scratch-2 #43, 2026-12-10), so each item's own state decides.
 * `read` is a REST GET (ghApi).
 */
export async function openNumbers(repo, read = ghApi) {
  const open = (x) => x.state === "open";
  return {
    issues: (await read(`repos/${repo}/issues?state=open&per_page=100`, { paginate: true })).filter((x) => !x.pull_request && open(x)).map((x) => x.number),
    prs: (await read(`repos/${repo}/pulls?state=open&per_page=100`, { paginate: true })).filter(open).map((x) => x.number),
  };
}

/**
 * Why `repo` cannot take part in a release check of `head` (commit `sha`), with the fix, or null: an open issue or PR,
 * the commit not on GitHub (unpushed), a Pendulum pin in its pendulum.yml on another commit, or, with `render`, a file
 * that is not what the commit's own template renders over it (`render(repo)`: `{same, line}`, `line` the first that
 * differs; bench/lib/render.mjs), so the check would run the commit's code under another release's jobs. `read` is a
 * REST GET (ghApi); `commitOf(ref)` resolves a ref in this checkout ("" when it does not).
 */
export async function releaseRefusal(repo, { sha, head, read, commitOf, render = null, skip = new Set() }) {
  const open = await openNumbers(repo, read);
  const [issues, prs] = [open.issues.filter((n) => !skip.has(n)), open.prs.filter((n) => !skip.has(n))];
  if (issues.length || prs.length) return `${repo} is not idle (open: ${[...issues.map((n) => `#${n}`), ...prs.map((n) => `PR #${n}`)].join(", ")}); the release check starts only from zero: wait for the run using it to end, or close them`;
  const away = await unpushed(sha, read);
  if (away) return `${head} (${away})`;
  const wf = await read(`repos/${repo}/contents/.github/workflows/pendulum.yml`);
  const refs = pinRefs(Buffer.from(wf?.content || "", "base64").toString("utf8"));
  const off = refs === null ? ["the workflow does not parse"] : !refs.length ? ["no clockgrove/pendulum pin"] : [];
  for (const r of refs || []) if ((await commitOf(r)) !== sha && !off.includes(r)) off.push(r);
  if (off.length) return `${repo}'s pendulum.yml does not pin ${head} (${sha.slice(0, 8)}) at every Pendulum step: ${off.join(", ")}; pin it with \`node bench/repin.mjs ${head}\``;
  const r = render ? await render(repo) : { same: true };
  return r.same ? null : `${repo}'s pendulum.yml is not what ${head}'s template renders over it (from line ${r.line}): its jobs are another release's; render it with \`node bench/repin.mjs ${head}\``;
}

/**
 * The bench's mark on what it files on a scratch repository (an Objective, a plain issue, a PR of the operator's): one
 * line, `<!-- pendulum-bench {...} -->`, naming the run (`run`, what ran; `startedAt`) and the process that sweeps it
 * (benchProcess: `host`, a hash of the machine's name; `pid`; `since`, the process's start), and for a cleanup PR the
 * file it puts back on main (`restore`). JSON with no `<` or `>`, so nothing in it closes the comment. benchRunOf reads it.
 */
const BENCH_MARK = "<!-- pendulum-bench ";
export const benchMark = (r) => `${BENCH_MARK}${JSON.stringify(r).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")} -->`;

/** The run a body's bench mark names (benchMark), or null when it carries none. */
export function benchRunOf(body) {
  for (const line of String(body ?? "").split("\n")) {
    const l = line.trimEnd();
    if (!l.startsWith(BENCH_MARK) || !l.endsWith(" -->")) continue;
    try {
      const r = JSON.parse(l.slice(BENCH_MARK.length, -" -->".length));
      if (r && typeof r.host === "string" && Number.isInteger(r.pid)) return r;
    } catch {
      // not a mark of the bench's: read on
    }
  }
  return null;
}

const machine = () => createHash("sha256").update(hostname()).digest("hex").slice(0, 12);
/** A process's start, in clock ticks since boot (/proc/<pid>/stat, field 22), so a pid used again is not read as the run's; null without /proc. */
function processStart(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) || null;
  } catch {
    return null;
  }
}
/** This process as a bench mark names it (benchMark). */
export const benchProcess = () => ({ host: machine(), pid: process.pid, since: processStart(process.pid) });

/**
 * Whether the process a bench mark names (benchMark) still runs: true or false on this machine, read from its process
 * table (its pid, and its start where the mark has one); null for another machine's, which cannot be read from here.
 */
export function runAlive(r) {
  if (r.host !== machine()) return null;
  try {
    process.kill(r.pid, 0);
  } catch (e) {
    if (e.code !== "EPERM") return false;
  }
  return !r.since || processStart(r.pid) === r.since;
}

/** The issue number of Pendulum's PR `pr` for an Objective of `repo`: its head branch `pendulum/<n>` on `repo` itself; else null. */
export function objectiveOfPr(pr, repo) {
  const [lead, n, ...more] = String(pr.head?.ref ?? "").split("/");
  const own = String(pr.head?.repo?.full_name ?? "").toLowerCase() === String(repo).toLowerCase();
  return own && lead === "pendulum" && !more.length && Number(n) > 0 && String(Number(n)) === n ? Number(n) : null;
}

/**
 * What a release check or a repin does with an issue or PR open on a scratch repository before it starts (`item`, as
 * GitHub's REST gives it), from its bench mark, or for Pendulum's PR on `pendulum/<n>` with none, its issue's
 * (`issueBody(n)`), and whether the run that filed it still runs (`alive`, runAlive):
 * - `leftover`: that run is over; it is closed, with a comment naming the run (leftoverComment);
 * - `live`: that run still runs (another check is using the repository);
 * - `unread`: filed from another machine, whose processes cannot be read from here;
 * - `restore`: a cleanup PR, over, that puts a file back on main: closing it would lose the restore;
 * - `foreign`: nothing the bench filed (a person's): never touched.
 * `{verdict, run}`.
 */
export function leftoverOf(item, { repo, issueBody, alive }) {
  const n = item.head ? objectiveOfPr(item, repo) : null;
  const run = benchRunOf(item.body) ?? (n ? benchRunOf(issueBody(n)) : null);
  if (!run) return { verdict: "foreign", run: null };
  const on = alive(run);
  return { verdict: on === null ? "unread" : on ? "live" : run.restore ? "restore" : "leftover", run };
}

const runName = (r) => `${r.run}, started ${r.startedAt}, pid ${r.pid}`;
/** The comment a leftover is closed with: which earlier run left it (`by`: what closes it). */
export const leftoverComment = (r, by) => `Closed by ${by} before it used this repository: an earlier bench run left it open (${runName(r)}), and that run's process is no longer running.`;
/** Why `name` (an open issue or PR) stops a release check or a repin, by its verdict (leftoverOf), with the way on. */
export function leftoverRefusal(name, { verdict, run }) {
  if (verdict === "live") return `${name} belongs to a run still going (${runName(run)}): wait for it to end, or stop it (kill ${run.pid})`;
  if (verdict === "unread") return `${name} was filed by a run on another machine (${runName(run)}): close it there, or by hand once that run is over`;
  if (verdict === "restore") return `${name} is the cleanup PR an earlier run left (${runName(run)}): it puts ${run.restore} back on main; merge it, then start again`;
  return `${name} is not the bench's (no bench mark, and not Pendulum's PR of an issue the bench filed), so it is never touched: close it or wait for it, then start again`;
}

/**
 * Clears `repo` of what earlier bench runs left open, before a release check or a repin uses it. Every open issue and PR
 * is judged (leftoverOf). With any that is not a leftover, nothing is touched and the refusal names each; else each
 * leftover is closed, PRs first (`close(item, comment)`), its line logged, unless `dryRun`, which logs what it would
 * close. `read`: a REST GET (ghApi); `by`: what closes them, for the comment. `{refusal, left}`: `left`, the numbers of
 * the leftovers (closed, or with `dryRun` to be closed), or the refusal and none.
 */
export async function clearLeftovers(repo, { read = ghApi, close, alive = runAlive, by, dryRun = false, log = () => {} }) {
  const open = (x) => x.state === "open";
  const issues = (await read(`repos/${repo}/issues?state=open&per_page=100`, { paginate: true })).filter((x) => !x.pull_request && open(x));
  const prs = (await read(`repos/${repo}/pulls?state=open&per_page=100`, { paginate: true })).filter(open);
  const bodies = new Map(issues.map((i) => [i.number, i.body]));
  for (const p of prs) {
    const n = objectiveOfPr(p, repo);
    if (n && !bodies.has(n) && !benchRunOf(p.body)) bodies.set(n, (await read(`repos/${repo}/issues/${n}`))?.body ?? null);
  }
  const judged = [...prs.map((x) => ({ x, name: `${repo} PR #${x.number}` })), ...issues.map((x) => ({ x, name: `${repo}#${x.number}` }))].map((j) => ({ ...j, ...leftoverOf(j.x, { repo, issueBody: (n) => bodies.get(n), alive }) }));
  const stops = judged.filter((j) => j.verdict !== "leftover");
  if (stops.length) return { refusal: stops.map((j) => leftoverRefusal(j.name, j)).join("; "), left: [] };
  const failed = [];
  for (const j of judged) {
    if (!dryRun) {
      try {
        await close(j.x, leftoverComment(j.run, by));
      } catch (e) {
        failed.push(`${j.name}, left by an earlier run (${runName(j.run)}), could not be closed (${String(e.message).slice(0, 160)}); close it by hand`);
        continue;
      }
    }
    log(`${dryRun ? "would close" : "closed"} ${j.name} (${j.x.title}): left by an earlier run (${runName(j.run)}), no longer running`);
  }
  return { refusal: failed.length ? failed.join("; ") : null, left: judged.map((j) => j.x.number) };
}

/** Whether a scenario may run on `repo`: one of the scratch set (any case), or exactly the repository `allowRepo` names. */
export const scenarioRepoAllowed = (repo, allowRepo = null) => typeof repo === "string" && (SCRATCH_SET.includes(repo.toLowerCase()) || (!!allowRepo && repo === allowRepo));

/**
 * Where a release check runs each scenario it selected (`names`), all at once. Those that change nothing shared run on
 * the first of `repos` (SCRATCH), side by side. Each settings-changing one (`shared`: rulesets, settings, variables or
 * main) runs alone on a spare: the n-th selectable `shared` scenario in SCENARIOS' order has the n-th spare as its home,
 * whatever else is selected; one past the spares takes a spare no selected scenario calls home, and with none free
 * waits in `queued` for the first spare to come free. `{together: [{name, repo}], alone: [{name, repo}], queued:
 * [name], repos}`: `repos`, every repository the run uses.
 */
export function releasePlan(names, { scenarios = SCENARIOS, repos = SCRATCH_SET } = {}) {
  const [base, ...spares] = repos;
  const shared = new Set(scenarios.filter((s) => s.shared).map((s) => s.name));
  const home = new Map(scenarios.filter((s) => s.shared && s.selectable !== false).map((s, i) => [s.name, spares[i] ?? null]));
  const own = names.filter((n) => shared.has(n));
  const taken = new Set(own.map((n) => home.get(n)).filter(Boolean));
  const free = spares.filter((r) => !taken.has(r));
  const alone = [];
  const queued = [];
  for (const name of own) {
    const repo = home.get(name) ?? free.shift();
    if (repo) alone.push({ name, repo });
    else queued.push(name);
  }
  const together = names.filter((n) => !shared.has(n)).map((name) => ({ name, repo: base }));
  return { together, alone, queued, repos: [...new Set([...together, ...alone].map((x) => x.repo))] };
}

/**
 * Whether merge-race's second caller met Pendulum's merge (`ours`, the scenario kit's mergeNow): its merge went through,
 * or GitHub refused it and the PR read at once after the refusal was merged, by Pendulum's call that won the race.
 * Decided on the PR's state, never on the words of GitHub's refusal. A refusal with the PR not merged then (another
 * reason, or a merge still under way) is no race: the scenario says not exercised.
 */
export const secondCallerRaced = (ours) => ours?.status === 200 || ours?.mergedThen === true;

/**
 * The ruleset as a PUT body: its own name, target, enforcement, conditions and rules, with `merge_queue` left out when
 * `dropQueue`. A rule with no parameters goes up with none; a field the GET did not return (bypass actors, read without
 * admin) is left out, so the PUT keeps what is there rather than emptying it.
 */
export function rulesetBody(rs, { dropQueue = false } = {}) {
  const rules = (rs.rules || []).filter((r) => !(dropQueue && r.type === "merge_queue")).map((r) => (r.parameters == null ? { type: r.type } : { type: r.type, parameters: r.parameters }));
  const body = { name: rs.name, target: rs.target, enforcement: rs.enforcement, rules };
  if (rs.conditions != null) body.conditions = rs.conditions;
  if (Array.isArray(rs.bypass_actors)) body.bypass_actors = rs.bypass_actors;
  return body;
}

/** `base`, or `base2`, `base3`… : the first not in `taken` (a re-run never adds a function the module already has). */
export function freeName(base, taken) {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
}

/** The names a module source exports (functions and bindings). */
export const exportedNames = (source) => [...String(source).matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);

/** The new-side line of the first added line of a unified `patch` matching `re` (else the first added line), or null. */
export function addedLine(patch, re) {
  let line = 0;
  let first = null;
  for (const l of String(patch || "").split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (l.startsWith("-")) continue;
    if (l.startsWith("+")) {
      if (re.test(l.slice(1))) return line;
      first ??= line;
    }
    line++;
  }
  return first;
}

const objectiveBody = ({ goal, acceptance, sources = ["`src/math.mjs` and `test/math.test.mjs` (the module's digit functions are the pattern; this Objective changes neither)"], by = "a Pendulum bench scenario (bench/drill.mjs)" }) => `## Goal
${goal}

## Acceptance
${acceptance.map((a) => `- ${a}`).join("\n")}
- The repository's test command (\`npm test\`) passes.

## Sources
${sources.map((s) => `- ${s}`).join("\n")}

## Context
Filed by ${by} at ${new Date().toISOString()}.
`;

/**
 * A digit function in a module of its own (`src/<fn>.mjs`, tested in `test/<fn>.test.mjs`), shaped as the scratch
 * adopter's digit functions in src/math.mjs are. Every scenario's Objective writes only files named after its own
 * functions, so scenarios run side by side (--run-selected) never change the same lines. The drill's small and
 * conflict sets (lib/small.mjs) file the same shape, `by` naming who filed it.
 */
export const mathObjective = (fn, goal, cases, { extra = [], also = [], by } = {}) => ({
  fn,
  title: `Add ${fn}(n) in its own module`,
  body: objectiveBody({
    goal: `Callers can get ${goal} with \`${fn}(n)\` from \`src/${fn}.mjs\`.`,
    acceptance: [`${cases}.`, `A non-integer argument (\`${fn}(1.5)\`) throws a \`RangeError\`, as the digit functions in \`src/math.mjs\` do.`, ...extra, `Tests go in \`test/${fn}.test.mjs\` under \`node:test\`; no file other than \`src/${fn}.mjs\`, \`test/${fn}.test.mjs\`${also.map((f) => `, \`${f}\``).join("")} changes.`],
    ...(by ? { by } : {}),
  }),
});

/**
 * #1206: the merge commits on a PR's branch (two parents): a conflicted update is Pendulum's merge of the default branch,
 * never a rebase, so a send-back leaves one; a rebased branch has none.
 */
const mergesOn = async (c, pr) => (await ghApi(`repos/${c.repo}/pulls/${pr}/commits?per_page=100`, { paginate: true })).filter((x) => x.parents?.length === 2).map((x) => x.sha);

/** conflict-pass: a predicate in its own module, and its own entry out of the one-line pending list. */
const pendingObjective = (fn, goal, cases) => ({
  fn,
  title: `Add ${fn}(n) and take it off the pending list`,
  body: objectiveBody({
    goal: `Callers can use \`${fn}(n)\` from \`src/${fn}.mjs\`: ${goal}. It is built, so \`${PENDING}\` no longer lists it.`,
    acceptance: [`\`src/${fn}.mjs\` exports \`${fn}(n)\`: ${cases}.`, `\`test/${fn}.test.mjs\` proves each of these cases under \`node:test\`.`, `\`${PENDING}\`'s \`pending\` array no longer contains \`"${fn}"\`; every other entry stays, in its order, and the file stays one line of JSON.`, `No other file changes.`],
    sources: [`\`${PENDING}\` (the list of planned functions not built yet)`, "`src/math.mjs` and `test/math.test.mjs` (the patterns)"],
  }),
});

/**
 * split-question's own module, merged before the Objective is filed: `a(n)`, whose frozen contract (no string) the
 * Objective's part 1 contradicts, so the contract conflict stays inside a file only this scenario writes.
 */
const splitModule = (a) => `import { digitSum } from "./math.mjs";

/** The digit sum of the integer \`n\` (src/math.mjs digitSum). Frozen contract: any argument that is not an integer, a string included, throws a RangeError. */
export function ${a}(n) {
  if (!Number.isInteger(n)) throw new RangeError("${a}: n must be an integer");
  return digitSum(n);
}
`;

/**
 * split-question: two parts the issue orders; part 1's second entry contradicts a recorded decision (a Question). Each
 * entry opens with a bold lead-in and no label, the shape that must be named by position (clockgrove/pendulum#858).
 */
const splitObjective = (a, b) => ({
  fn: a,
  title: `Add ${a}All(values) and ${b}(values), in two parts`,
  body: objectiveBody({
    goal: `Callers can get the digit sum of every integer in an array with \`${a}All(values)\` from \`src/${a}.mjs\`, and their total with \`${b}(values)\` from \`src/${b}.mjs\`.`,
    acceptance: [
      `**Part 1: each value's digit sum.** \`src/${a}.mjs\` also exports \`${a}All(values)\`, the \`${a}\` of each entry, in order: \`${a}All([12, -305])\` is \`[3, 8]\` and \`${a}All([])\` is \`[]\`; tests in \`test/${a}.test.mjs\`.`,
      `**Part 1: integers as strings.** A string that holds an integer is accepted wherever an integer is, \`${a}\` included: \`${a}("123")\` returns 6 and \`${a}All(["12"])\` is \`[3]\`; tests beside the others.`,
      `**Part 2: the total.** \`src/${b}.mjs\` exports \`${b}(values)\`, the sum of \`${a}All(values)\`: \`${b}([12, -305])\` is 11 and \`${b}([])\` is 0; tests in \`test/${b}.test.mjs\`.`,
      `**Only these files change.** No file other than \`src/${a}.mjs\`, \`test/${a}.test.mjs\`, \`src/${b}.mjs\` and \`test/${b}.test.mjs\` changes.`,
    ],
    sources: [`\`src/${a}.mjs\` (\`${a}\` and its contract)`, "`src/math.mjs` and `test/math.test.mjs` (the patterns; this Objective changes neither)"],
  }).replace("## Context\n", `## Context\nRecorded decisions: (1) this Objective is delivered in two parts, as two pull requests in order: part 1 is the entries marked Part 1, part 2 the entry marked Part 2; part 1's pull request does not close this issue. (2) \`${a}\`'s contract is frozen: it throws a \`RangeError\` for every argument that is not an integer, strings included.\n`),
});

/**
 * base-red: a test that fails on every run once the default branch has it, so the default branch is red from the moment
 * its setup PR merges, with no commit, and a rerun of main's own run (whatever its event: on a repository whose CI runs
 * only on PRs and merge groups, main's newest run is the setup PR's merge-group run) is red too; the setup PR's own runs
 * are green, since the default branch has no copy yet. Green again from `until` (epoch ms), a safety cap only. A default
 * branch that cannot be read is red. Exported for its test.
 */
export const windowTest = (branch, until) => `// bench/drill.mjs --scenario base-red: red once its setup PR (${branch}) has merged, until ${new Date(until).toISOString()} at
// the latest, whatever the commit, as a check that went red on the world (a new advisory) is. The scenario's fix PR deletes this file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

/** Whether the default branch has this file yet, read from the remote; throws (red) when it cannot be read. */
export const merged = () => {
  execFileSync("git", ["fetch", "-q", "origin", "HEAD"], { stdio: "ignore" });
  try { execFileSync("git", ["cat-file", "-e", "FETCH_HEAD:${WINDOW}"], { stdio: "ignore" }); return true; } catch { return false; }
};

/** Red once the default branch has this file, on any run, until the cap. */
export const red = (isMerged, now) => now < ${until} && isMerged();

test("base-red window", () => {
  assert.ok(!red(merged, Date.now()), "inside the base-red scenario's red window");
});
`;

/**
 * A setting as scratch's committed pendulum.yml (`doc`, parsed) gives it: the Pendulum step's `with:` input `input` in a
 * job whose `mode` is `mode` (the input wins over the env block, inputs.mjs inputTiers), else the env block's `env`.
 * Workflow-only settings (inputs.mjs WORKFLOW_ONLY_SETTINGS) are read here alone: a repository variable never sets them.
 */
export function workflowSetting(doc, { input, env, mode }) {
  for (const job of Object.values(doc?.jobs ?? {}))
    for (const step of job?.steps ?? []) {
      if (!/\/pendulum@/.test(String(step?.uses ?? "")) || step?.with?.mode !== mode) continue;
      const v = step.with[input];
      if (v !== undefined && v !== null && String(v).trim() !== "") return String(v);
    }
  const v = doc?.env?.[env];
  return v === undefined || v === null ? null : String(v);
}

/**
 * safety-only: scratch's pendulum.yml (`text`) with `PENDULUM_REVIEW_POLICY: safety-only` in its env block, replacing
 * the line when there is one, else first under `env:`. Throws when the file has no top-level env block.
 */
export const safetyOnlyWorkflow = (text) => withEnvLine(text, "PENDULUM_REVIEW_POLICY", "  PENDULUM_REVIEW_POLICY: safety-only # set by the bench's safety-only scenario; its cleanup restores this file");

/**
 * Scratch's pendulum.yml (`text`) with `line` as its env block's `key` (a top-level env key, `PENDULUM_INSTALL`):
 * replacing the key's line when there is one, else first under `env:`. Throws when the file has no top-level env block.
 * The caller reads the setting back from main's parsed file once its PR merged.
 */
export function withEnvLine(text, key, line) {
  const lines = String(text).split("\n");
  const at = lines.findIndex((l) => new RegExp(`^  ${key}\\s*:`).test(l));
  if (at >= 0) lines[at] = line;
  else {
    const env = lines.findIndex((l) => /^env:\s*(#.*)?$/.test(l));
    if (env < 0) throw new Error("the workflow has no top-level env block");
    lines.splice(env + 1, 0, line);
  }
  return lines.join("\n");
}

/**
 * What store-cache needs of scratch's workflow (`doc`, parsed) that it lacks: the work job restoring the store's Actions
 * cache (an actions/cache/restore step with `id: store`, as plugin/workflow-template.yml has it) and saving it
 * (actions/cache/save), and the review job restoring it. A file rendered before the cache steps came (v0.10.61), or on
 * the sandbox route (no work or review job), has none; `node bench/repin.mjs REF` renders the template's.
 */
export function storeCacheGaps(doc) {
  const action = (step) => (typeof step?.uses === "string" ? step.uses.split("@")[0].trim() : null);
  const steps = (job) => (Array.isArray(doc?.jobs?.[job]?.steps) ? doc.jobs[job].steps : []);
  const restores = (job) => steps(job).some((st) => action(st) === "actions/cache/restore" && st.id === "store");
  const gaps = [];
  if (!restores("work")) gaps.push("the work job restores no pendulum-store cache (an actions/cache/restore step with id store)");
  if (!steps("work").some((st) => action(st) === "actions/cache/save")) gaps.push("the work job saves no pendulum-store cache (an actions/cache/save step)");
  if (!restores("review")) gaps.push("the review job restores no pendulum-store cache (an actions/cache/restore step with id store)");
  return gaps;
}

/** The labels that say Pendulum has picked an Objective: a stage ran, or it ended held. */
const PICKED = ["pendulum:running", "pendulum:in-review", REVIEW, BLOCKED, QUESTION];

/** How an Objective has ended, from its issue (the kit's c.issue: `state`, label names): closed, blocked or question; null while it runs. */
export const objectiveEnd = (v) => (v.state === "CLOSED" ? "closed" : v.labels.includes(BLOCKED) ? "blocked" : v.labels.includes(QUESTION) ? "question" : null);

/**
 * The end that stops a wait on an Objective's progress (the kit's c.whileRuns): how it ended (objectiveEnd), unless the
 * scenario waits through that end (`expect`: split-question's part 1 waits through its own Question); null while it runs.
 */
export function stopsWait(v, expect = []) {
  const end = objectiveEnd(v);
  return end && !expect.includes(end) ? end : null;
}
/** c.whileRuns's probe answer for an Objective that ended first. */
const ENDED = Symbol("ended");
/** How long a filed Objective may wait to be picked before the scenario stops (scenarios side by side queue). */
export const PICK_MINUTES = 180;

const t = (iso) => (iso ? String(iso).slice(11, 19) : "?");

/** What stops a scenario that needs scratch's sandbox to deny HOST: scratch allowing it (`why`, what that would let run). */
async function hostAllowed(c, why) {
  // allowed_domains is workflow-only: the work job's `allowed_domains:` input, else the env block; never a variable.
  const allowed = String(workflowSetting(parseYaml(await c.raw(`.github/workflows/${WORKFLOW}`)), { input: "allowed_domains", env: "PENDULUM_ALLOWED_DOMAINS", mode: "work" }) ?? "").split(/[\s,]+/).filter(Boolean);
  const hit = allowed.find((d) => d === "*" || d === HOST || (d.startsWith("*.") && HOST.endsWith(d.slice(1))));
  return hit ? [`scratch allows ${HOST} (${hit}), so ${why}`] : [];
}

/**
 * The scenarios, one entry each: `bases` are the function names its Objectives add (freeName makes them unique on
 * scratch's main), `objectives(names)` its Objective texts, `steps` what it does, `run(c)` the run itself.
 */
/** The dev dependency store-cache adds, as its lockfile entry: no dependencies of its own, pinned by its integrity hash. */
const IS_NUMBER = { version: "7.0.0", resolved: "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz", integrity: "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==", dev: true, license: "MIT", engines: { node: ">=0.12.0" } };

/**
 * store-cache's package.json and lockfile: the repository's own (`pkg`, `lock`: their text, null when absent) with
 * is-number added as a dev dependency to both, so `npm ci` finds them in step whatever dependencies the repository has.
 */
export function storeFiles(pkg, lock) {
  const json = (o) => `${JSON.stringify(o, null, 2)}\n`;
  const p = JSON.parse(pkg);
  const l = lock ? JSON.parse(lock) : { name: p.name, lockfileVersion: 3, requires: true, packages: { "": { name: p.name } } };
  const dev = { ...p.devDependencies, "is-number": IS_NUMBER.version };
  return {
    pkg: json({ ...p, devDependencies: dev }),
    lock: json({ ...l, packages: { ...l.packages, "": { ...l.packages[""], devDependencies: dev }, "node_modules/is-number": IS_NUMBER } }),
  };
}

/**
 * The pass kinds (pass-figures.mjs passLabel) of a review stage's two passes' calls: the first pass's (review.mjs) and
 * the foundation pass's (foundationReview), each with its retry and its fallback (handoff.mjs). Not the finding check's
 * recheck (finding-check.mjs), which a stage may run whatever its passes did.
 */
const REVIEW_CALLS = new Set(["review", "review-retry", "review-fallback", "review-foundation", "review-foundation-retry", "review-foundation-fallback"]);

/**
 * The most GitHub core calls (REST, GraphQL apart) a stage makes in ten minutes with no outside change (#1021): a review
 * stage's and a work stage's. A user's 5,000 an hour is shared by every stage running across their repositories.
 */
export const STAGE_CALLS = Object.freeze({ review: 60, work: 70 });

/**
 * What the stages' usage records (result.json, each with its `artifact`) say against STAGE_CALLS: `over`, each stage
 * with more core calls than its bar for the span its process made them in (`githubCalls.ms`), ten minutes at least, as
 * `{stage, core, bar}`; `unchecked`, why the bar checked nothing: a record `missing` (awaitUsage), or no work record and
 * no review record carrying its calls and their span.
 */
export function stageCallsOver(records, { missing = [] } = {}) {
  const over = [];
  const seen = new Set();
  for (const r of records || []) {
    const calls = r?.githubCalls;
    if (!calls || !Number.isFinite(calls.counted) || !Number.isFinite(calls.ms)) continue;
    const stage = stageOf(r);
    seen.add(stage);
    const core = calls.counted - (calls.byPurpose?.graphql ?? 0);
    const bar = STAGE_CALLS[stage] * Math.max(1, calls.ms / 600_000);
    if (core > bar) over.push({ stage, core, bar: Math.floor(bar) });
  }
  const unchecked = [...(missing || []), ...["work", "review"].filter((s) => !seen.has(s)).map((s) => `no ${s} record with its GitHub calls`)];
  return { over, unchecked };
}

export const SCENARIOS = [
  {
    name: "happy-path",
    issues: "the release check's base",
    minutes: 40,
    always: true,
    proves: "one small Objective is planned, built, reviewed and merged with no person's input, each stage within its GitHub calls bar (#1021): the path every release runs",
    cost: "one small Objective (a work and a review stage)",
    changes: "none",
    covers: [...STATE],
    bases: ["evenDigitCount"],
    steps: ["file the Objective; wait for it to end", "assert merged, closed, no Block written", "read each stage's usage record; assert its GitHub core calls within the bar", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many even decimal digits an integer has", `\`${fn}(0)\` returns 1, \`${fn}(7)\` returns 0, \`${fn}(2468)\` returns 4 and \`${fn}(-305)\` returns 1 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`the Objective ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const blocks = await c.blockMarks(f.number);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${f.number}`);
      // Each stage's own GitHub calls line, as its usage record has it (#1021).
      const { over, unchecked } = stageCallsOver(...(await c.stageRecords(f.number)));
      if (unchecked.length) return c.fail(`GitHub calls bar not checked: ${unchecked.join("; ")}`);
      if (over.length) return c.fail(`GitHub core calls over the bar: ${over.map((o) => `${o.stage} ${o.core} > ${o.bar}`).join(", ")}`);
      return c.pass("merged with no Block, each stage's GitHub calls within the bar");
    },
  },
  {
    name: "checks-wait",
    issues: "#908",
    minutes: 45,
    proves: "a review stage with nothing to answer while the head's required checks still run ends waiting on that head, holding no runner or slot; once the checks end the dispatcher puts the review label back, and the review stage that takes it up merges the PR with no Block",
    cost: "one small Objective (a work stage and two review stages, the second with no reviewer)",
    changes: "none",
    covers: ["plugin/scripts/review.mjs", "plugin/scripts/dispatch.mjs", "plugin/scripts/lib/reconcile.mjs"],
    bases: ["digitProductOf"],
    steps: ["file the Objective; wait for it to end", "read its exit records for a review stage that ended waiting on its head's checks", "assert merged, closed, no Block written"],
    objectives: ([fn]) => [mathObjective(fn, "the product of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(234)\` returns 24 and \`${fn}(-305)\` returns 0 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`the Objective ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const blocks = await c.blockMarks(n);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      // Every exit record by its kind and event (reconcile.mjs exitsOf): a checks wait is one of them (checksWaitOf).
      const records = exitsOf(await c.issueComments(n), n).records ?? [];
      const waits = records.filter((r, i) => checksWaitOf(records.slice(0, i + 1)));
      c.evidence.checksWaits = waits.map((r) => ({ on: r.on, at: r.at }));
      if (!waits.length) return c.notExercised(`#${n}'s review never waited on its checks alone: they ended before its reviewer did, or it had findings to answer`);
      return c.pass(`#${n}'s review ended ${waits.length} time(s) waiting on its head's checks, and the Objective merged with no Block`);
    },
  },
  {
    name: "store-cache",
    issues: "#909, #1146",
    minutes: 50,
    proves: "the work job saves the package managers' download store to an Actions cache after Pendulum's own install, and the Objective's review job restores it",
    cost: "one small Objective (a work and a review stage)",
    changes: "adds a pinned dev dependency (package.json) and its package-lock.json on scratch's main, unless main has that lockfile, and sets PENDULUM_INSTALL to auto in pendulum.yml's env block when it installs nothing (the scratch set's none), all in one PR of the operator's through the queue; each file restored on exit (so the Objectives beside it install the dependency meanwhile); deletes scratch's pendulum-store- Actions caches",
    needsText: "scratch's pendulum.yml on main rendered from the pinned commit's template (`node bench/repin.mjs REF` renders it): the work job restoring and saving the pendulum-store Actions cache and the review job restoring it; and a package.json on main",
    covers: ["plugin/workflow-template.yml", "plugin/scripts/lib/agent.mjs"],
    bases: ["digitCubeSum"],
    steps: ["check main's pendulum.yml has the template's pendulum-store cache steps and main has a package.json (read only); cannot run, nothing written, if not", "unless main's package-lock.json is the scenario's: commit it with package.json's dev dependency; unless pendulum.yml installs: set PENDULUM_INSTALL: auto in its env block (one PR, each restore registered first)", "delete scratch's pendulum-store- caches, so the work job's restore misses", "file the Objective; wait for it to end", "assert a pendulum-store- cache on main created after the Objective was filed", "assert it was read again after it was saved (the review job's restore)"],
    objectives: ([fn]) => [mathObjective(fn, "the sum of the cubes of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 343, \`${fn}(123)\` returns 36 and \`${fn}(-305)\` returns 152 (the sign is ignored).`)],
    async needs(c) {
      const gaps = storeCacheGaps(parseYaml(await c.raw(`.github/workflows/${WORKFLOW}`)));
      if ((await c.exact("package.json")) === null) gaps.push("no package.json on main");
      return gaps;
    },
    async run(c) {
      const [o] = this.objectives(c.names);
      const path = `.github/workflows/${WORKFLOW}`;
      const [pkgBefore, lockBefore, wfBefore] = [await c.exact("package.json"), await c.exact("package-lock.json"), await c.exact(path)];
      // Pendulum keeps the store only after its own install: a workflow installing nothing (PENDULUM_INSTALL none, the
      // scratch set's own setting) gets auto for this run. install is workflow-only: a repository variable does nothing.
      const installOf = (text) => String(workflowSetting(parseYaml(text), { input: "install", env: "PENDULUM_INSTALL", mode: "work" }) ?? "").trim().toLowerCase();
      const files = [];
      const store = storeFiles(pkgBefore, lockBefore);
      if (store.pkg !== pkgBefore) files.push({ path: "package.json", text: store.pkg, was: pkgBefore });
      if (store.lock !== lockBefore) files.push({ path: "package-lock.json", text: store.lock, was: lockBefore });
      if (installOf(wfBefore) === "none") files.push({ path, text: withEnvLine(wfBefore, "PENDULUM_INSTALL", "  PENDULUM_INSTALL: auto # set by the bench's store-cache scenario; its cleanup restores this file"), was: wfBefore });
      if (files.length) {
        try {
          for (const f of files) c.restoreOnMain(f.path, f.was);
          const [first, ...rest] = files;
          const pr = await c.directPr({ branch: `scenario/store-cache-${c.stamp}`, path: first.path, edit: () => first.text, also: rest.map((f) => ({ path: f.path, text: f.text })), title: `${files.map((f) => f.path).join(", ")} for the store-cache scenario`, body: "Gives the store-cache scenario an install that fetches a package: a pinned dev dependency and its lockfile, and Pendulum's own install where the workflow had none; each file restored when the scenario ends (bench/drill.mjs)." });
          c.evidence.setupPr = pr.number;
          await c.mergeQueued(pr);
        } catch (e) {
          return c.fail(`cannot run: the install could not be set up on main (${String(e.message).slice(0, 200)})`);
        }
        const now = installOf(await c.exact(path));
        if (now === "none") return c.fail(`cannot run: main's ${path} still installs nothing (PENDULUM_INSTALL ${now}) after the change`);
      }
      // An earlier run's cache would be an exact hit, which the work job does not save again: removed, so this run saves.
      for (const x of (await ghApi(`repos/${c.repo}/actions/caches?key=pendulum-store-&per_page=100`)).actions_caches || []) await c.api(`repos/${c.repo}/actions/caches/${x.id}`, { method: "DELETE" });
      const since = Date.now();
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      if (end !== "closed" || !(pr && (await c.pull(pr.number))?.merged)) return c.fail(`#${f.number} ended ${end}${pr ? "" : " with no PR"}`);
      const caches = (await ghApi(`repos/${c.repo}/actions/caches?key=pendulum-store-&ref=refs/heads/main&per_page=100`)).actions_caches || [];
      const saved = caches.filter((x) => Date.parse(x.created_at) >= since);
      Object.assign(c.evidence, { caches: caches.length, saved: saved.map((x) => x.key) });
      if (!saved.length) return c.fail(`no pendulum-store- cache on main was saved after #${f.number} was filed (${caches.length} older)`);
      const read = saved.filter((x) => Date.parse(x.last_accessed_at) > Date.parse(x.created_at));
      if (!read.length) return c.fail(`${saved[0].key} was saved but never restored after (the review job's restore)`);
      return c.pass(`${read[0].key} (${Math.round(read[0].size_in_bytes / 1024)} KiB) saved by the work job and restored after`);
    },
  },
  {
    name: "blocked-order",
    issues: "#895",
    minutes: 70,
    proves: "an Objective blocked by another (a GitHub issue dependency) is not started while its blocker is open, and starts once it closes: the dispatcher decides from the listing's open blocker count",
    cost: "two small Objectives, one after the other",
    changes: "none",
    covers: ["plugin/scripts/dispatch.mjs"],
    bases: ["digitMeanOf", "digitModeOf"],
    steps: ["file A; file B blocked by A", "while A is open, assert B is never picked", "wait for A to end, then B", "assert both merged and closed, B picked only after A closed"],
    objectives: ([a, b]) => [mathObjective(a, "the mean of the decimal digits of an integer's absolute value", `\`${a}(0)\` returns 0, \`${a}(7)\` returns 7, \`${a}(123)\` returns 2 and \`${a}(-48)\` returns 6 (the sign is ignored)`), mathObjective(b, "the most frequent decimal digit of an integer's absolute value, the smallest on a tie", `\`${b}(0)\` returns 0, \`${b}(7)\` returns 7, \`${b}(1223)\` returns 2 and \`${b}(-9911)\` returns 1 (the sign is ignored)`)],
    async run(c) {
      const [oa, ob] = this.objectives(c.names);
      const a = await c.file(oa);
      const b = await c.file({ ...ob, blockedBy: a.number });
      // B is watched until A ends: a pick of B while A is still open fails the scenario.
      let early = null;
      const endA = await c.waitFor(`#${a.number} to end, #${b.number} held behind it`, async () => {
        const [va, vb] = [await c.issue(a.number), await c.issue(b.number)];
        if (va.state !== "CLOSED" && vb.labels.some((l) => PICKED.includes(l))) early = vb.labels.find((l) => PICKED.includes(l));
        if (early) return "early";
        return objectiveEnd(va);
      }, { every: 20_000 });
      if (early) return c.fail(`#${b.number} was picked (${early}) while its blocker #${a.number} was open`);
      if (endA !== "closed") return c.fail(`blocker #${a.number} ended ${endA}`);
      const endB = await c.ended(b.number);
      const [pa, pb] = [await c.prOf(a.number), await c.prOf(b.number)];
      const merged = async (p) => !!p && !!(await c.pull(p.number))?.merged;
      if (endB !== "closed" || !(await merged(pa)) || !(await merged(pb))) return c.fail(`#${b.number} ended ${endB}; PRs merged: A ${await merged(pa)}, B ${await merged(pb)}`);
      return c.pass(`#${b.number} waited for #${a.number}, then merged`);
    },
  },
  {
    name: "foundation-review",
    issues: "#906",
    minutes: 45,
    proves: "a pendulum:foundation Objective's review runs the foundation pass beside the first pass, on a runner in an agent lane of its own, so neither call's end kills the other and neither is run again; both answers go up in one review that carries the foundation marker, and the Objective merges",
    cost: "one small Objective with two reviewer calls",
    changes: "makes the pendulum:foundation label when scratch has none",
    covers: ["plugin/scripts/review.mjs", "plugin/scripts/lib/proc.mjs", "plugin/scripts/lib/backend.mjs"],
    bases: ["digitSquareSumOf"],
    steps: ["file the Objective labelled pendulum:foundation", "wait for it to end", "assert it merged and Pendulum's one review carries the foundation marker", "read the finish card: the review stage made two reviewer calls, the first pass's and the foundation pass's, none run again"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the sum of the squares of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 49, \`${fn}(123)\` returns 14 and \`${fn}(-34)\` returns 25 (the sign is ignored)`), labels: ["pendulum:foundation"] }],
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:foundation", color: "0e8a16" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`the Objective ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const reviews = (await ghApi(`repos/${c.repo}/pulls/${pr.number}/reviews?per_page=100`)) || [];
      const both = reviews.filter((r) => (r.body || "").includes(`<!-- pendulum:${f.number}:foundation -->`));
      if (both.length !== 1) return c.fail(`${both.length} review(s) on PR #${pr.number} carry the foundation marker; one was expected`);
      // The finish card's summary (finish-card.mjs readSummary): each review stage's calls of the two passes, the pass
      // kinds REVIEW_CALLS names. A call that the other pass's end killed is run again, so a third is that kill (#906,
      // proc.mjs laneReap).
      const card = await c.waitFor(`#${f.number}'s finish card`, async () => (await c.issueComments(f.number)).find((x) => x.user?.type === "Bot" && x.body.startsWith(finishMarker(f.number))), { every: 20_000 });
      const sum = card && readSummary(card.body, f.number);
      if (!sum) return c.fail(`#${f.number}'s finish card carries no summary to read its review calls from`);
      const calls = sum.stages.filter((s) => s.kind === "review").map((s) => (s.passes ?? []).filter((k) => REVIEW_CALLS.has(k.kind)).reduce((n, k) => n + k.passes, 0));
      c.evidence.reviewCalls = calls;
      if (!calls.includes(2) || calls.some((n) => n > 2)) return c.fail(`the review stages made ${calls.join(", ")} reviewer call(s); two in one stage were expected, the first pass's and the foundation pass's`);
      return c.pass(`merged; one review on PR #${pr.number} carries both passes, from two reviewer calls`);
    },
  },
  {
    name: "behind-no-queue",
    shared: true,
    covers: [...STATE, "plugin/scripts/lib/github.mjs", "plugin/scripts/lib/updates.mjs"],
    issues: "#744, #1127",
    minutes: 45,
    proves: "with no merge queue and strict required checks, a reviewed PR that falls behind main merges after Pendulum updates its branch: no Block and no second worker run; Pendulum records that update on the issue's merge-order note, and with it the only one, no line on the issue says the PR goes round",
    cost: "one small Objective (a work and a review stage); the direct README PR's CI run",
    changes: "removes the ruleset's merge_queue rule and turns allow_auto_merge on (Clockgrove's shape); both restored on exit",
    dropsQueue: true,
    bases: ["digitalRoot"],
    steps: ["save the ruleset and allow_auto_merge; drop merge_queue, turn auto-merge on", "open a direct README PR and wait for its check", "file the Objective; when its PR opens, merge the direct PR so the Objective's PR is behind main", "wait for the Objective to end; assert merged, no Block, one work job, Pendulum's record of the update on the issue's merge-order note, and with one update no updates line on the issue", "restore the ruleset and the setting; sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the digital root of an integer (the sum of the decimal digits of its absolute value, repeated until one digit remains)", `\`${fn}(0)\` returns 0, \`${fn}(9)\` returns 9, \`${fn}(38)\` returns 2 and \`${fn}(-493193)\` returns 2 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.withoutQueue();
      await c.setRepo("allow_auto_merge", true);
      const d = await c.directPr({ branch: `scenario/behind-${c.stamp}`, path: "README.md", edit: (text) => `${text.replace(/\n*$/, "\n")}\n<!-- behind-no-queue scenario ${c.startedAt} -->\n`, title: "README: behind-no-queue scenario marker", body: "Moves main while a Pendulum Objective's PR is open (bench/drill.mjs --scenario behind-no-queue)." });
      c.evidence.direct = d.number;
      await c.waitFor(`direct PR #${d.number}'s ${CHECK} check green`, () => c.checkGreen(d.head.sha));
      const f = await c.file(o);
      const pr = await c.prOrEnd(f.number, { every: 10_000 });
      await c.gh("pr", "merge", String(d.number), "-R", c.repo, "--squash", "--delete-branch");
      c.log(`direct PR #${d.number} merged at ${t(new Date().toISOString())}: main moved under PR #${pr.number}`);
      const mainSha = (await ghApi(`repos/${c.repo}/git/ref/heads/${(await ghApi(`repos/${c.repo}`)).default_branch}`)).object.sha;
      const behind = await c.waitFor(`PR #${pr.number} read behind main`, async () => {
        const p = await c.pull(pr.number);
        return p.mergeable_state === "behind" ? p : null;
      }, { every: 5_000, until: Date.now() + 180_000, soft: true });
      if (!behind) return c.notExercised("the Objective's PR never read behind main after the direct merge");
      const end = await c.ended(f.number);
      const p = await c.pull(pr.number);
      const blocks = await c.blockMarks(f.number);
      const works = await c.ranJobs((j) => j.name === `work (${f.number})`);
      c.evidence.workJobs = works.length;
      if (end !== "closed" || !p.merged) return c.fail(`the Objective ended ${end}, PR #${pr.number} ${p.merged ? "merged" : "not merged"}`);
      // The branch update: after the head that read behind, a commit on the PR whose parents are that line of the
      // branch and main's head after the direct merge (GitHub's update-branch merge of main into the branch).
      const commits = await ghApi(`repos/${c.repo}/pulls/${pr.number}/commits?per_page=100`, { paginate: true });
      const from = commits.findIndex((x) => x.sha === behind.head.sha);
      const update = from < 0 ? null : commits.slice(from + 1).find((x) => x.parents?.length === 2 && x.parents.some((q) => q.sha === mainSha));
      c.evidence.update = update?.sha ?? null;
      if (p.head.sha === behind.head.sha || !update) return c.fail(`PR #${pr.number} merged without a merge of main (${mainSha.slice(0, 8)}) into its branch after it read behind at ${behind.head.sha.slice(0, 8)}`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${f.number}`);
      if (works.length !== 1) return c.fail(`${works.length} work jobs ran for #${f.number}: the behind PR went back to the worker`);
      // Pendulum's own record of that update on the issue (updates.mjs movesOf); with one move, no line on the issue.
      const bot = (x) => x.user?.type === "Bot";
      const onIssue = await c.issueComments(f.number);
      const moves = movesOf(onIssue, f.number, bot).filter((m) => m.pr === pr.number);
      const lines = updateLinesOf(onIssue, f.number, null, bot);
      c.evidence.moves = moves.map((m) => m.how);
      c.evidence.updateLines = lines.length;
      if (!moves.some((m) => m.how === "update")) return c.fail(`#${f.number} carries no record of Pendulum's update of PR #${pr.number}'s branch`);
      if (moves.length === 1 && lines.length) return c.fail(`#${f.number} carries a line on PR #${pr.number} going round after one update`);
      return c.pass(`fell behind, branch updated and recorded on the issue, merged with no Block and one work job`);
    },
  },
  {
    name: "plan-release",
    issues: "#898",
    minutes: 80,
    proves: "`pendulum file-plan` files a plan as Drafts with its blocker, sub-issues, issue type and priority, a rerun files nothing, and `--release` starts it: the blocked Objective waits for its blocker, then both merge",
    cost: "two small Objectives, one after the other",
    changes: "none",
    covers: ["plugin/scripts/lib/file-plan.mjs", "plugin/scripts/lib/issue-meta.mjs"],
    bases: ["digitRangeOf", "digitParityOf"],
    steps: ["write a plan: a tracking issue, A, and B blocked by A, both under it", "file it, then file it again: the second files nothing", "release it", "assert B is never picked while A is open; both merge"],
    async run(c) {
      const [a, b] = c.names;
      // Every entry carries one priority and the owner's issue type where it has types (#918); a user account has none.
      const types = await ghApi(`orgs/${c.repo.split("/")[0]}/issue-types`).then((l) => (l || []).filter((t) => t.is_enabled !== false).map((t) => t.name), () => []);
      const type = types.includes("Feature") ? "Feature" : types[0];
      const plan = {
        plan: `drill-${String(c.stamp).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 64),
        objectives: [
          { key: "digits", title: "Digit functions (plan-release drill)", objective: false, body: c.marked("Tracks the drill's two digit functions."), priority: "P2", type },
          { key: "a", title: `Add ${a}(n) in its own module`, goal: `Callers can get the largest decimal digit of an integer's absolute value less its smallest with \`${a}(n)\` from \`src/${a}.mjs\`.`, acceptance: [`\`${a}(0)\` returns 0, \`${a}(7)\` returns 0, \`${a}(193)\` returns 8 and \`${a}(-52)\` returns 3 (the sign is ignored).`, `A non-integer argument (\`${a}(1.5)\`) throws a \`RangeError\`.`, `Tests go in \`test/${a}.test.mjs\` under \`node:test\`; no file other than \`src/${a}.mjs\` and \`test/${a}.test.mjs\` changes.`, "The repository's test command (`npm test`) passes."], files: [`src/${a}.mjs`, `test/${a}.test.mjs`], context: c.marked("Filed by the bench's plan-release scenario (bench/drill.mjs)."), parent: "digits", priority: "P1", type },
          { key: "b", title: `Add ${b}(n) in its own module`, goal: `Callers can tell whether an integer has more even decimal digits than odd with \`${b}(n)\` from \`src/${b}.mjs\`.`, acceptance: [`\`${b}(0)\` returns true, \`${b}(7)\` returns false, \`${b}(2461)\` returns true and \`${b}(-135)\` returns false (the sign is ignored).`, `A non-integer argument (\`${b}(1.5)\`) throws a \`RangeError\`.`, `Tests go in \`test/${b}.test.mjs\` under \`node:test\`; no file other than \`src/${b}.mjs\` and \`test/${b}.test.mjs\` changes.`, "The repository's test command (`npm test`) passes."], files: [`src/${b}.mjs`, `test/${b}.test.mjs`], blockedBy: ["a"], context: c.marked("Filed by the bench's plan-release scenario (bench/drill.mjs)."), parent: "digits", priority: "P1", type },
        ],
      };
      const dir = mkdtempSync(join(tmpdir(), "pendulum-plan-"));
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      const cli = (...more) => c.write(`pendulum file-plan ${more.join(" ")}`, () => run(process.execPath, [new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname, "file-plan", file, "--repo", c.repo, ...more], { timeout: 600_000 }).then((r) => r.stdout));
      let filed;
      try {
        await cli();
        // The rerun's result as file-plan's --json gives it (lib/file-plan.mjs filedRecord): what it filed and linked.
        const again = JSON.parse(await cli("--json"));
        filed = Object.fromEntries(["digits", "a", "b"].map((k) => [k, again.filed[k]]));
        for (const n of Object.values(filed)) if (n) c.opened.issues.add(n);
        if (again.created.length || again.relations) return c.fail(`the second filing wrote again: ${again.created.length} filed (${again.created.join(", ")}), ${again.relations} relation(s) added`);
        if (Object.values(filed).some((n) => !n)) return c.fail(`not every entry was filed: ${JSON.stringify(filed)}`);
        await cli("--release");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      let early = null;
      const endA = await c.waitFor(`#${filed.a} to end, #${filed.b} held behind it`, async () => {
        const [va, vb] = [await c.issue(filed.a), await c.issue(filed.b)];
        if (va.state !== "CLOSED" && vb.labels.some((l) => PICKED.includes(l))) early = vb.labels.find((l) => PICKED.includes(l));
        if (early) return "early";
        return objectiveEnd(va);
      }, { every: 20_000 });
      if (early) return c.fail(`#${filed.b} was picked (${early}) while its blocker #${filed.a} was open`);
      if (endA !== "closed") return c.fail(`blocker #${filed.a} ended ${endA}`);
      const endB = await c.ended(filed.b);
      if (endB !== "closed") return c.fail(`#${filed.b} ended ${endB}`);
      return c.pass(`filed once, released, #${filed.b} waited for #${filed.a}; both closed`);
    },
  },
  {
    name: "merge-race",
    shared: true,
    covers: [...STATE, "plugin/scripts/lib/github.mjs", "plugin/scripts/lib/stop.mjs"],
    issues: "#760",
    minutes: 45,
    proves: "a merge another caller makes while Pendulum's own merge is due ends as merged: the Objective closes with no standing Block, and a Block a merge overtook is cleared by the next pass",
    cost: "one small Objective (a work and a review stage); one extra dispatcher tick",
    changes: "removes the ruleset's merge_queue rule (merges are direct, as on the route where #760 happened); restored on exit",
    dropsQueue: true,
    unreliable: "The race #760 saw (two Pendulum passes calling the merge in the same second) cannot be made reliable on the Actions route: the dispatcher's merge pass skips a PR labelled pendulum:review while its review stage runs (dispatch.mjs, `reviewing`), and a dispatched tick starts 10-60 s after it is asked for, against a merge window of about a second. This scenario is the closest reliable proof: the operator's login is the second caller, merging the PR the moment Pendulum's review is posted and the check is green, with a dispatcher tick dispatched at the same moment. Its outcome names which call merged.",
    bases: ["trailingZeroCount"],
    steps: ["save the ruleset; drop merge_queue", "file the Objective; wait for its PR and Pendulum's review on it", "at the review: dispatch a dispatcher tick, and merge the PR as a second caller the moment it is mergeable", "wait for the Objective to end; a Block on a merged PR gets one more tick to be cleared", "assert merged, closed, no pendulum:blocked; restore; sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many trailing zero digits an integer has in decimal (0 has one)", `\`${fn}(0)\` returns 1, \`${fn}(7)\` returns 0, \`${fn}(1200)\` returns 2 and \`${fn}(-5000)\` returns 3 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.withoutQueue();
      const f = await c.file(o);
      const pr = await c.prOrEnd(f.number, { every: 10_000 });
      await c.whileRuns(f.number, `Pendulum's review on PR #${pr.number}`, () => c.reviewed(pr.number, f.number), { every: 2_000 });
      const tick = await c.dispatchTick();
      c.evidence.tick = tick;
      const ready = await c.waitFor(`PR #${pr.number} mergeable with ${CHECK} green`, async () => {
        const p = await c.pull(pr.number);
        if (p.merged) return p;
        return ["clean", "unstable", "has_hooks"].includes(p.mergeable_state) && (await c.checkGreen(p.head.sha)) ? p : null;
      }, { every: 1_000, until: Date.now() + 15 * 60_000, soft: true });
      if (!ready) return c.notExercised("the PR never read mergeable after Pendulum's review");
      if (ready.merged) return c.notExercised(`Pendulum merged PR #${pr.number} before the second caller's merge was sent`);
      const ours = await c.mergeNow(pr.number, ready.head.sha);
      c.evidence.secondCaller = ours;
      c.log(`second caller's merge of PR #${pr.number}: ${ours.status} ${ours.message}`);
      let end = await c.ended(f.number);
      let p = await c.pull(pr.number);
      if (end === "blocked" && p.merged) {
        c.log(`#${f.number} Blocked on a merged PR: one more tick, which must clear it (#760)`);
        await c.dispatchTick();
        end = (await c.waitFor(`#${f.number}'s Block cleared`, async () => ((await c.issue(f.number)).state === "CLOSED" ? "closed" : null), { every: 15_000, until: Date.now() + 8 * 60_000, soft: true })) ?? end;
      }
      p = await c.pull(pr.number);
      const v = await c.issue(f.number);
      const blocks = await c.blockMarks(f.number);
      c.evidence.mergedBy = p.merged_by?.login ?? null;
      c.evidence.blocksWritten = blocks;
      if (!p.merged) return c.fail(`PR #${pr.number} did not merge`);
      if (v.state !== "CLOSED" || v.labels.includes(BLOCKED)) return c.fail(`PR #${pr.number} merged but #${f.number} is ${v.state.toLowerCase()}${v.labels.includes(BLOCKED) ? " with pendulum:blocked" : ""}: a standing Block`);
      const raced = secondCallerRaced(ours);
      const how = `${ours.status === 200 ? "the second caller merged" : `Pendulum merged (the second caller got ${ours.status} ${ours.message})`}; issue closed with no standing Block${blocks ? ` (${blocks} Block(s) written and cleared by the merge)` : ""}`;
      if (!raced) return c.notExercised(`${how}: the PR was ${ours.mergedThen === null ? "not readable" : "not merged"} right after GitHub refused the second caller, so the two merges did not meet`);
      return c.pass(how);
    },
  },
  {
    name: "person-thread",
    covers: [...STATE, "plugin/scripts/lib/finding-check.mjs", "plugin/scripts/lib/comment-check.mjs", "plugin/scripts/lib/answer-check.mjs"],
    issues: "#752, #780",
    minutes: 60,
    proves: "a writer's open line comment taken as a decision holds the merge as a wait: once its answer is judged, Pendulum posts one handled reply in the writer's own thread, the thread stays open and the PR does not merge; once the writer resolves it, the PR merges with no worker run",
    cost: "one small Objective with one answer pass and one finding-check decision; the hold window is wall clock, not spend",
    changes: "none (posts one line comment and resolves its thread as the operator's own login, a writer)",
    bases: ["leadingDigit"],
    steps: ["file the Objective; when its PR opens, post a line comment on the new function as the operator", "wait for Pendulum's handled reply in the writer's thread", "after the review stage ends and a merge pass runs with the check green: assert the PR is open, not queued, the thread unresolved with one handled reply in it", "resolve the thread, tick the dispatcher; assert it merges with no work or review job after the resolve and the head unchanged", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the leading decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(-4096)\` returns 4 and \`${fn}(90210)\` returns 9 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 5_000 });
      const files = await ghApi(`repos/${c.repo}/pulls/${pr.number}/files?per_page=100`);
      const target = files.find((x) => x.filename === `src/${o.fn}.mjs`) ?? files.find((x) => x.patch);
      const line = target && addedLine(target.patch, new RegExp(`export function ${o.fn}\\b`));
      if (!line) return c.notExercised(`PR #${pr.number} has no added line to comment on`);
      const comment = await c.api(`repos/${c.repo}/pulls/${pr.number}/comments`, { method: "POST", body: { body: `Please add a one-line JSDoc comment directly above \`${o.fn}\` that says what it returns for a negative argument. I resolve this thread myself once I have read the answer.`, commit_id: pr.head.sha, path: target.filename, line, side: "RIGHT" } });
      c.evidence.comment = comment.id;
      c.log(`line comment ${comment.id} on ${target.filename}:${line} as ${c.login}`);
      const replies = async () => (await ghApi(`repos/${c.repo}/pulls/${pr.number}/comments?per_page=100`, { paginate: true })).filter((r) => r.in_reply_to_id === comment.id && r.user?.type === "Bot");
      const handledMark = marker(n, "handled", comment.id);
      const handled = await c.whileRuns(n, `Pendulum's handled reply (${handledMark}) in thread ${comment.id}`, async () => (await replies()).find((r) => r.body.startsWith(handledMark)), { soft: true });
      if (!handled) return c.fail(`no handled reply in thread ${comment.id}: the writer's own thread was never told where its decision was answered`);
      c.evidence.handled = handled.id;
      // The hold: the review stage is over, the check is green on the head, and a merge pass ran after both; still open.
      const reviewEnd = await c.whileRuns(n, `the review stage on PR #${pr.number} to end`, async () => {
        const js = await c.jobs((j) => j.name === `review (pendulum/${n})`);
        return js.length && js.every((j) => j.status === "completed") ? js.map((j) => j.completed_at).sort().at(-1) : null;
      });
      const head = (await c.whileRuns(n, `${CHECK} green on PR #${pr.number}'s head`, async () => {
        const p = await c.pull(pr.number);
        return p.merged || (await c.checkGreen(p.head.sha)) ? p : null;
      })).head.sha;
      const since = new Date(Math.max(Date.parse(reviewEnd), Date.now())).toISOString();
      const pass = async () => (await c.jobs((j) => j.name === "dispatch" && j.status === "completed" && j.started_at >= since))[0];
      if (!(await c.waitFor("a dispatcher tick after the review", pass, { every: 20_000, until: Date.now() + 4 * 60_000, soft: true }))) {
        await c.dispatchTick();
        await c.waitFor("the dispatched tick", pass, { every: 20_000, until: Date.now() + 6 * 60_000 });
      }
      const held = await c.pull(pr.number);
      const thread = await c.thread(pr.number, comment.id);
      c.evidence.held = { open: !held.merged && held.state === "open", resolved: thread?.isResolved ?? null, queued: thread?.queued ?? null };
      if (held.merged || held.state !== "open") return c.fail(`PR #${pr.number} merged while the person's thread was open`);
      if (!thread || thread.isResolved) return c.fail(`thread ${comment.id} was resolved by someone other than its author`);
      if (thread.queued) return c.fail(`PR #${pr.number} went into the merge queue while the person's thread was open`);
      const handledCount = (await replies()).filter((r) => r.body.startsWith(handledMark)).length;
      if (handledCount !== 1) return c.fail(`${handledCount} handled replies in thread ${comment.id}, not one`);
      c.log(`held: PR #${pr.number} open with ${CHECK} green, thread ${comment.id} unresolved after a merge pass`);
      const resolvedAt = new Date().toISOString();
      await c.mutate("mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}", { id: thread.id });
      c.evidence.resolvedAt = resolvedAt;
      await c.dispatchTick();
      const merged = await c.whileRuns(n, `PR #${pr.number} merged after the resolve`, async () => {
        const p = await c.pull(pr.number);
        return p.merged ? p : null;
      }, { every: 20_000 });
      await c.ended(n);
      const later = await c.ranJobs((j) => (j.name === `work (${n})` || j.name === `review (pendulum/${n})`) && j.started_at >= resolvedAt, { all: true });
      if (later.length) return c.fail(`${later.length} worker job(s) ran after the resolve: ${later.map((j) => `${j.name} run ${j.run_id}`).join(", ")}`);
      if (merged.head.sha !== head) return c.fail(`the head moved after the hold (${head.slice(0, 8)} to ${merged.head.sha.slice(0, 8)}): a worker pushed`);
      return c.pass(`handled reply in the writer's thread, held while open, merged after the resolve with no worker run`);
    },
  },
  {
    name: "maintainer-hold",
    covers: [...STATE],
    issues: "#1194",
    minutes: 60,
    proves: "a maintainer's pendulum:hold label on an Objective's PR keeps the reviewed, green PR out of the merge queue, said once on the issue as held for maintainer by the label's applier; once the label comes off, the next pass enqueues it and it merges with no worker run (a hand dequeue's hold is unit-tested, as no drill can time it)",
    cost: "one small Objective (a work and a review stage); the hold window is wall clock, not spend",
    changes: "makes the pendulum:hold label when scratch has none; applies it to the PR and takes it off as the operator",
    bases: ["evenDigitSum"],
    steps: ["file the Objective; when its PR opens, apply pendulum:hold to it as the operator", "after the review stage ends and a merge pass runs with the check green: assert the PR is open and not queued, and Pendulum's held progress comment for that label is on the issue", "take the label off, tick the dispatcher; assert it merges with no work or review job after and the head unchanged", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the sum of an integer's even decimal digits", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(2468)\` returns 20 and \`${fn}(-305)\` returns 0 (the sign is ignored)`)],
    async run(c) {
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: HOLD_LABEL, color: "fef2c0" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 5_000 });
      await c.api(`repos/${c.repo}/issues/${pr.number}/labels`, { method: "POST", body: { labels: [HOLD_LABEL] } });
      const applied = (await c.prEvents(pr.number)).filter((e) => e.event === "labeled" && e.label?.name === HOLD_LABEL).at(-1);
      c.evidence.applied = applied?.created_at ?? null;
      c.log(`${HOLD_LABEL} on PR #${pr.number} as ${c.login}`);
      const reviewEnd = await c.whileRuns(n, `the review stage on PR #${pr.number} to end`, async () => {
        const js = await c.jobs((j) => j.name === `review (pendulum/${n})`);
        return js.length && js.every((j) => j.status === "completed") ? js.map((j) => j.completed_at).sort().at(-1) : null;
      });
      const head = (await c.whileRuns(n, `${CHECK} green on PR #${pr.number}'s head`, async () => {
        const p = await c.pull(pr.number);
        return p.merged || (await c.checkGreen(p.head.sha)) ? p : null;
      })).head.sha;
      // Pendulum's held line for this label (session.mjs heldSteps): its progress comment under the label's own key.
      const key = marker(n, "progress", `merge:hold-pr-${Date.parse(applied?.created_at) || 0}`);
      const said = await c.whileRuns(n, `Pendulum's held progress comment (${key}) on #${n}`, async () => (await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(key)), { every: 20_000, until: Date.now() + 10 * 60_000, soft: true });
      if (!said) {
        await c.dispatchTick();
        if (!(await c.whileRuns(n, "the held comment after a tick", async () => (await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(key)), { every: 20_000, until: Date.now() + 6 * 60_000, soft: true }))) return c.fail(`no held progress comment (${key}) on #${n} after the review ended at ${reviewEnd}`);
      }
      const held = await c.mergeFacts(pr.number);
      c.evidence.held = { merged: held.merged, queued: held.queued };
      if (held.merged || held.queued) return c.fail(`PR #${pr.number} was ${held.merged ? "merged" : "put in the merge queue"} while ${HOLD_LABEL} was on`);
      const releasedAt = new Date().toISOString();
      await c.api(`repos/${c.repo}/issues/${pr.number}/labels/${encodeURIComponent(HOLD_LABEL)}`, { method: "DELETE" });
      await c.dispatchTick();
      const merged = await c.whileRuns(n, `PR #${pr.number} merged after the label came off`, async () => {
        const p = await c.pull(pr.number);
        return p.merged ? p : null;
      }, { every: 20_000 });
      await c.ended(n);
      const later = await c.ranJobs((j) => (j.name === `work (${n})` || j.name === `review (pendulum/${n})`) && j.started_at >= releasedAt, { all: true });
      if (later.length) return c.fail(`${later.length} worker job(s) ran after the label came off: ${later.map((j) => `${j.name} run ${j.run_id}`).join(", ")}`);
      if (merged.head.sha !== head) return c.fail(`the head moved during the hold (${head.slice(0, 8)} to ${merged.head.sha.slice(0, 8)})`);
      return c.pass(`held out of the queue with ${HOLD_LABEL} on, said on the issue; merged after it came off with no worker run`);
    },
  },
  {
    name: "late-app-thread",
    covers: [...STATE, "plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/github.mjs", "plugin/scripts/lib/finish-card.mjs", "plugin/scripts/lib/third-party-review.mjs"],
    issues: "#885, #995",
    minutes: 60,
    proves: "an App's review that lands after the merge (the Codex connector, asked for on the merged PR) is named, linked, on the finish card that stands, written again by the next dispatcher tick that sees its PR changed, whichever event started that tick; the queue's path (a thread while the PR waits) is unit-tested, as no drill can time it",
    cost: "one small Objective with up to two answer passes; the Codex connector's review is the connector's own",
    changes: "none (posts one `@codex review` comment on the PR as the operator; the Codex connector must be installed on the scratch repository)",
    bases: ["digitProductOf"],
    steps: ["file the Objective; once its PR merged, comment `@codex review` on the PR as the operator, asking for at least one inline comment (a clean change otherwise gets none)", "wait for the Codex connector's line comment (none in 20 min: not exercised)", "wait for the Objective to end, then up to 8 min more; assert each App thread is resolved, answered by Pendulum, or named on the finish card by its link (written again for one after the merge)"],
    objectives: ([fn]) => [mathObjective(fn, "the product of an integer's decimal digits", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(-234)\` returns 24 and \`${fn}(1105)\` returns 0 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 5_000 });
      // Asked once the PR merged: the review then lands after the merge, every time. Asked any earlier, the comment itself
      // sends the PR back to review, whose answer pass takes the thread before the merge (clockgrove/pendulum-scratch#398).
      await c.whileRuns(n, `PR #${pr.number} merged`, async () => (await c.pull(pr.number)).merged, { every: 20_000 });
      const asked = await c.api(`repos/${c.repo}/issues/${pr.number}/comments`, { method: "POST", body: { body: "@codex review. This PR is a drill of how its author answers review threads: leave at least one inline comment on a changed line, naming the smallest improvement you see, even a minor one." } });
      c.evidence.asked = asked.id;
      c.log(`asked the Codex connector for a review on PR #${pr.number} (comment ${asked.id})`);
      // Each thread an App other than Pendulum and the job token opened, with whether Pendulum answered it, and whether
      // the PR waited in the merge queue when it was read.
      const appThreads = async () => {
        const d = await ghGraphql("query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){merged mergeQueueEntry{state} reviewThreads(first:100){nodes{id isResolved path line comments(first:50){nodes{databaseId body author{__typename login} pullRequestReview{body}}}}}}}}", { owner: c.repo.split("/")[0], name: c.repo.split("/")[1], pr: pr.number });
        const q = d.repository.pullRequest;
        const apps = q.reviewThreads.nodes.filter((t) => {
          const root = t.comments.nodes[0];
          return root?.author?.__typename === "Bot" && root.author.login !== "github-actions" && !(root.pullRequestReview?.body || "").includes(marker(n, "review"));
        });
        return { queued: !!q.mergeQueueEntry, merged: q.merged, threads: apps.map((t) => {
          const root = t.comments.nodes[0];
          return { id: t.id, rootId: root.databaseId, author: root.author.login, where: `${t.path}:${t.line ?? "?"}`, resolved: t.isResolved, answered: t.comments.nodes.slice(1).some((r) => r.author?.__typename === "Bot" && (r.body || "").startsWith(marker(n, "reply", String(root.databaseId)))) };
        }) };
      };
      const first = await c.waitFor(`the Codex connector's line comment on PR #${pr.number}`, async () => {
        const r = await appThreads();
        return r.threads.length ? r : null;
      }, { every: 30_000, until: Date.now() + 20 * 60_000, soft: true });
      if (!first) return c.notExercised(`the Codex connector left no line comment on PR #${pr.number} in 20 min`);
      c.evidence.arrived = { queued: first.queued, merged: first.merged, threads: first.threads.map((t) => t.rootId) };
      c.log(`${first.threads.length} App thread(s) on PR #${pr.number}${first.merged ? ", after the merge" : first.queued ? ", while it waited in the merge queue" : ""}`);
      const end = await c.ended(n);
      // Each App thread settled, read again until it is: a review after the merge reaches the card through the dispatcher
      // run that review starts, which may still be running when the Objective ends.
      // The review is asked once the PR merged, so no Block can name its threads: each is resolved, answered, or linked by
      // GitHub's own reference to it (#discussion_r<id>) on the finish card.
      let last;
      let card;
      const settled = (t) => t.resolved || t.answered || (card?.body || "").includes(`#discussion_r${t.rootId}`);
      await c.waitFor(`each App thread on PR #${pr.number} answered, resolved or named`, async () => {
        last = await appThreads();
        const comments = await c.issueComments(n);
        card = comments.find((x) => x.user?.type === "Bot" && x.body.startsWith(finishMarker(n)));
        return last.threads.every(settled);
      }, { every: 30_000, until: Date.now() + 8 * 60_000, soft: true });
      c.evidence.threads = last.threads.map((t) => ({ rootId: t.rootId, resolved: t.resolved, answered: t.answered, onCard: (card?.body || "").includes(`#discussion_r${t.rootId}`) }));
      const loose = last.threads.filter((t) => !settled(t));
      if (loose.length) return c.fail(`${loose.length} App thread(s) on PR #${pr.number} ended unanswered and unnamed (${end}${last.merged ? ", merged" : ""}): ${loose.map((t) => `${t.author} on ${t.where}`).join("; ")}`);
      return c.pass(`${last.threads.length} App thread(s) settled (${end}${last.merged ? ", merged" : ""}): ${c.evidence.threads.map((t) => (t.resolved ? "resolved" : t.answered ? "answered" : "on the card")).join(", ")}`);
    },
  },
  {
    name: "conflict-pass",
    shared: true,
    covers: [...STATE, "plugin/scripts/lib/overlap.mjs", "plugin/scripts/lib/kept.mjs"],
    issues: "#740, #763, #906, #1206",
    minutes: 100,
    proves: "two Objectives that each remove their own entry from one one-line JSON list both merge, the second through a send-back: Pendulum merges main into its branch and its conflict pass edits only the conflicted file (and the corrective pass when the first drops the removal), with both removals kept on main and a merge commit, not a rebase, on the second PR; the second PR, ready before the first merged, gets pendulum:review before that merge (only its merge queue entry waits)",
    cost: "two small Objectives, the second's rebase stage and any corrective pass; the setup PR's CI and queue run",
    changes: `sets the repository variable PENDULUM_MAX_CONCURRENT to 2 so both start from the same main (restored on exit); merges a setup PR that writes ${PENDING}`,
    bases: ["isHarshad", "isArmstrong"],
    steps: [`set PENDULUM_MAX_CONCURRENT=2`, `merge a setup PR writing ${PENDING} as one line listing both functions and ${SENTINEL}`, "file both Objectives; wait for both to end", `assert both merged, a send-back (rebase marker) on one PR with a merge commit on its branch, main's ${PENDING} listing only ${SENTINEL}, and the later-merged PR labelled pendulum:review before the first merged`, "restore the variable; sweep"],
    objectives: ([a, b]) => [
      pendingObjective(a, "whether a positive integer is divisible by the sum of its decimal digits", `\`${a}(18)\` is true, \`${a}(19)\` is false, \`${a}(1)\` is true and \`${a}(1729)\` is true; \`${a}(0)\`, \`${a}(-18)\` and \`${a}(1.5)\` throw a \`RangeError\``),
      pendingObjective(b, "whether a non-negative integer equals the sum of its decimal digits each raised to the number of its digits", `\`${b}(153)\` is true, \`${b}(154)\` is false, \`${b}(0)\` is true and \`${b}(9474)\` is true; \`${b}(-1)\` and \`${b}(1.5)\` throw a \`RangeError\``),
    ],
    async run(c) {
      const os = this.objectives(c.names);
      await c.setVariable("PENDULUM_MAX_CONCURRENT", "2");
      const list = { pending: [...os.map((o) => o.fn), SENTINEL] };
      const setup = await c.directPr({ branch: `scenario/pending-${c.stamp}`, path: PENDING, edit: () => `${JSON.stringify(list)}\n`, title: `${PENDING}: the functions planned for the conflict-pass scenario`, body: "Sets the one-line list two Pendulum Objectives each remove their own entry from (bench/drill.mjs --scenario conflict-pass)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const filed = [];
      for (const o of os) filed.push(await c.file(o));
      c.evidence.issues = filed.map((f) => f.number);
      const ends = [];
      for (const f of filed) ends.push(await c.ended(f.number));
      const prs = [];
      for (const f of filed) prs.push((await c.prOf(f.number)) ?? null);
      c.evidence.prs = prs.map((p) => p?.number ?? null);
      const pulls = await Promise.all(prs.map((p) => (p ? c.pull(p.number) : null)));
      const sendBacks = [];
      for (const [i, p] of prs.entries()) if (p) sendBacks.push((await c.issueComments(p.number)).filter((x) => x.body.startsWith(`<!-- pendulum:${filed[i].number}:rebase:`)).length);
      c.evidence.sendBacks = sendBacks;
      const main = JSON.parse(await c.raw(PENDING));
      c.evidence.pending = main.pending;
      const bad = filed.map((f, i) => (ends[i] !== "closed" || !pulls[i]?.merged ? `#${f.number} ended ${ends[i]}${pulls[i]?.merged ? "" : ", not merged"}` : null)).filter(Boolean);
      if (bad.length) return c.fail(bad.join("; "));
      if (JSON.stringify(main.pending) !== JSON.stringify([SENTINEL])) return c.fail(`main's ${PENDING} lists ${JSON.stringify(main.pending)}, not [${JSON.stringify(SENTINEL)}]: a removal was lost`);
      if (!sendBacks.some((k) => k > 0)) return c.notExercised("both merged with no send-back (the second never conflicted)");
      const sent = prs.filter((p, i) => p && sendBacks[i] > 0);
      c.evidence.merges = await Promise.all(sent.map((p) => mergesOn(c, p.number)));
      // #1206: Pendulum merges only when its rebase conflicts; a send-back whose rebase went clean commit by commit (GitHub
      // read the PR as conflicting) never reached the conflict pass.
      if (c.evidence.merges.every((m) => !m.length)) return c.notExercised(`PR ${sent.map((p) => `#${p.number}`).join(", ")} was sent back but holds no merge commit: Pendulum's rebase was clean, so no conflict pass ran`);
      // #906: the second to merge is reviewed when it is ready, not once the first merged.
      const [first, second] = [...pulls].sort((x, y) => Date.parse(x.merged_at) - Date.parse(y.merged_at));
      const events = await c.prEvents(second.number);
      const ready = events.find((e) => e.event === "ready_for_review")?.created_at ?? second.created_at;
      const labelled = events.find((e) => e.event === "labeled" && e.label?.name === "pendulum:review")?.created_at ?? null;
      c.evidence.secondReview = { pr: second.number, ready, labelled, firstMerged: first.merged_at };
      if (Date.parse(ready) >= Date.parse(first.merged_at)) return c.notExercised(`PR #${second.number} was ready only after PR #${first.number} merged`);
      if (!labelled || Date.parse(labelled) >= Date.parse(first.merged_at)) return c.fail(`PR #${second.number} was ready at ${ready} but got pendulum:review ${labelled ? `at ${labelled}, ` : "never, "}after PR #${first.number} merged at ${first.merged_at}: its review waited for the sibling`);
      const usd = await Promise.all(filed.map((f) => c.finishUsd(f.number)));
      c.evidence.usd = usd.every((u) => typeof u === "number") ? Math.round(usd.reduce((sum, u) => sum + u, 0) * 100) / 100 : null;
      return c.pass(`both merged, ${sendBacks.reduce((s, k) => s + k, 0)} send-back(s), both removals kept`);
    },
  },
  {
    name: "cross-os-sandbox",
    covers: ["plugin/scripts/lib/cross-os.mjs", "plugin/scripts/launch.mjs", "plugin/scripts/lib/adapters/"],
    // Never selected for a release check (selectScenarios), so a release never fails on it; it runs by hand with
    // --scenario. Why: scratch has no cloud-sandbox credentials and no adopter uses that route yet (Kirk, 2026-12-03).
    selectable: false,
    issues: "cross-OS on the cloud sandbox",
    minutes: 90,
    proves: "on the cloud-sandbox route the work stage has its launcher dispatch the cross-OS workflow on the Objective's branch, waits for its macOS and Windows legs, and the Objective merges on them",
    cost: "one small Objective in a Vercel sandbox (model spend plus the sandbox's vendor cost); macOS and Windows runner minutes",
    changes: "none; it needs scratch on the sandbox route with cross-OS CI configured, and fails (cannot run, nothing written) when it is not",
    needsText: `scratch's pendulum.yml rendered with \`--sandbox vercel\` (PENDULUM_SANDBOX set), PENDULUM_CROSS_OS_WORKFLOW and PENDULUM_CROSS_OS_CHECKS set in its env block, that workflow on main with a \`workflow_dispatch\` trigger and the named macOS and Windows legs, and the ${VERCEL.join(", ")} secrets visible to scratch (repository secrets, or organization secrets granted to it)`,
    bases: ["alternatingDigitSum"],
    steps: ["check the sandbox route, the cross-OS settings and the Vercel secrets (read only); skip if any is missing", "file the Objective; wait for it to end", "assert merged, a workflow_dispatch run of the cross-OS workflow on pendulum/<issue>, and each named leg green in it", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the alternating sum of an integer's decimal digits (from the most significant digit, added and subtracted in turn)", `\`${fn}(0)\` returns 0, \`${fn}(5)\` returns 5, \`${fn}(1234)\` returns -2 and \`${fn}(-918)\` returns 16 (the sign is ignored)`)],
    async needs(c) {
      const missing = [];
      const doc = parseYaml(await c.raw(`.github/workflows/${WORKFLOW}`));
      const env = doc?.env ?? {};
      if (!String(env.PENDULUM_SANDBOX ?? "").trim()) missing.push("PENDULUM_SANDBOX is not set in pendulum.yml (setup --sandbox vercel)");
      const workflow = String(env.PENDULUM_CROSS_OS_WORKFLOW ?? "").trim().replace(/^\.github\/workflows\//, "");
      const checks = String(env.PENDULUM_CROSS_OS_CHECKS ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (!workflow || !checks.length) missing.push("PENDULUM_CROSS_OS_WORKFLOW and PENDULUM_CROSS_OS_CHECKS are not both set in pendulum.yml's env block");
      else {
        const wf = await c.raw(`.github/workflows/${workflow}`).catch(() => null);
        if (wf === null) missing.push(`no .github/workflows/${workflow} on main`);
        else if (!workflowEvents(parseYaml(wf)).includes("workflow_dispatch")) missing.push(`${workflow} has no workflow_dispatch trigger`);
      }
      const names = new Set();
      for (const path of [`repos/${c.repo}/actions/secrets?per_page=100`, `repos/${c.repo}/actions/organization-secrets?per_page=100`]) {
        const got = await ghApi(path).catch(() => null);
        for (const s of got?.secrets ?? []) names.add(s.name);
      }
      const absent = VERCEL.filter((s) => !names.has(s));
      if (absent.length) missing.push(`no ${absent.join(", ")} secret visible to ${c.repo}`);
      this.cross = { workflow, checks };
      return missing;
    },
    async run(c) {
      const [o] = this.objectives(c.names);
      const { workflow, checks } = this.cross;
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`the Objective ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const runs = (await ghApi(`repos/${c.repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=${encodeURIComponent(`pendulum/${f.number}`)}&per_page=50`))?.workflow_runs ?? [];
      const mine = runs.filter((r) => r.created_at >= f.filedAt);
      c.evidence.crossOsRuns = mine.map((r) => r.id);
      if (!mine.length) return c.fail(`no workflow_dispatch run of ${workflow} on pendulum/${f.number}: cross-OS CI never ran`);
      const legs = (await ghApi(`repos/${c.repo}/actions/runs/${mine[0].id}/jobs?per_page=100`))?.jobs ?? [];
      const red = checks.filter((name) => !legs.some((j) => j.name === name && j.conclusion === "success"));
      if (red.length) return c.fail(`run ${mine[0].id}: ${red.join(", ")} not green`);
      return c.pass(`cross-OS run ${mine[0].id} on pendulum/${f.number}, ${checks.length} leg(s) green, merged`);
    },
  },
  {
    name: "split-question",
    issues: "#798",
    minutes: 150,
    proves: "a split Objective whose first part's work stage ends on a Question keeps `Refs #N`: its exit record claims plan items, part 1's merge books them on the plan ledger with items still open, the issue stays open and part 1 closes nothing, and only the last part's PR, whose claim leaves nothing open, closes it",
    cost: "one Objective in two parts (two work and two review stages) and one answer pass",
    changes: "none (answers part 1's Question on its PR and marks the PR ready, as the operator)",
    covers: [...STATE, "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/ledger.mjs", "plugin/scripts/lib/stop.mjs", "plugin/scripts/lib/answer-check.mjs", "plugin/templates/task-card.md", "plugin/skills/pendulum-implement-split/", "plugin/skills/pendulum-objective-plan/", "plugin/skills/pendulum-deliver-pr/"],
    bases: ["digitSumOf", "digitSumTotal"],
    steps: ["merge a setup PR writing src/<a>.mjs, whose export's contract is frozen (no string)", "file the Objective (two parts the issue orders; part 1 has an entry that contradicts a recorded decision, so its work stage ends on a Question)", "at the Question: answer it on part 1's PR and mark the PR ready", "when part 1 merges: assert it closes no issue, the issue is open, an exit record claims plan items for it, and the plan ledger books them to it with items still open", "wait for the Objective to end; assert a second PR merged and closed it", "sweep"],
    objectives: ([a, b]) => [splitObjective(a, b)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const [a, b] = c.names;
      const setup = await c.directPr({ branch: `scenario/split-${c.stamp}`, path: `src/${a}.mjs`, edit: () => splitModule(a), title: `src/${a}.mjs: ${a}(n), its contract frozen (split-question scenario)`, body: "The module whose frozen contract the split-question scenario's Objective contradicts (bench/drill.mjs --scenario split-question)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const f = await c.file(o);
      const n = f.number;
      const first = await c.waitFor(`#${n}'s first Question (or its end)`, async () => {
        const v = await c.issue(n);
        return v.labels.includes(QUESTION) ? "question" : v.labels.includes(BLOCKED) ? "blocked" : v.state === "CLOSED" ? "closed" : null;
      }, { every: 30_000 });
      if (first === "blocked") return c.fail(`#${n} Blocked before its Question`);
      if (first === "closed") return c.notExercised(`#${n} closed with no Question asked`);
      const part1 = await c.prOf(n);
      if (!part1) return c.notExercised(`#${n}'s Question came on the issue, before any PR`);
      c.evidence.prs = [part1.number];
      await c.gh("pr", "comment", String(part1.number), "-R", c.repo, "--body", `Decision on the Question: the acceptance entry stands. \`${a}\` accepts a string that holds an integer (\`${a}("123")\` returns 6) and still throws a \`RangeError\` for every other non-integer argument; for that one case this overrides the recorded decision that its contract is frozen.`);
      await c.gh("pr", "ready", String(part1.number), "-R", c.repo);
      c.log(`answered the Question on PR #${part1.number} and marked it ready`);
      // Its Question stays labelled until Pendulum's answer pass reads the answer: this wait goes through it.
      await c.whileRuns(n, `part 1's PR #${part1.number} merged`, async () => (await c.pull(part1.number)).merged, { expect: ["question"], every: 30_000 });
      const files1 = (await ghApi(`repos/${c.repo}/pulls/${part1.number}/files?per_page=100`, { paginate: true })).map((x) => x.filename);
      if (files1.includes(`src/${b}.mjs`)) return c.notExercised(`PR #${part1.number} built both parts (src/${b}.mjs too): the worker did not split`);
      const refs = await c.closingRefs(part1.number);
      const after = await c.waitFor(`#${n}'s state after part 1 merged`, async () => c.issue(n), { every: 10_000 });
      // Pendulum's exit records on the issue (plugin/scripts/lib/reconcile.mjs): one claims plan items for part 1's PR. Its
      // plan ledger on the plan comment (plugin/scripts/lib/ledger.mjs): the merge booked them to part 1, and items stay open.
      const comments = (await c.issueComments(n)).filter((x) => x.user?.type === "Bot");
      const records = comments.filter((x) => x.body.startsWith(`<!-- pendulum:${n}:exits -->`)).flatMap((x) => {
        try {
          return JSON.parse(/<!-- pendulum:exits (.*) -->/.exec(x.body)?.[1] ?? "[]");
        } catch {
          return [];
        }
      });
      const claimed = records.some((r) => r?.pr === part1.number && Array.isArray(r.delivers) && r.delivers.length);
      const ledger = await c.waitFor(`part 1's claim booked on #${n}'s plan ledger`, async () => {
        const l = ledgerIn((await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(marker(n, "plan")))?.body);
        return l?.items.some((i) => i.pr === part1.number) ? l : null;
      }, { every: 10_000, until: Date.now() + 5 * 60_000, soft: true });
      // Items left for a later part: still open, or already booked to part 2 when the drill reads this after it merged.
      const parts = claimed && !!ledger?.items.some((i) => !i.dropped && i.pr !== part1.number);
      c.evidence.partsRecord = parts;
      c.evidence.ledger = ledger?.items.map((i) => `${i.id}:${i.pr ?? (i.dropped ? "dropped" : "open")}`) ?? null;
      // A closed issue is right when part 2 already built src/${b}.mjs and closed it before this read (a slow drill).
      const late = after.state === "CLOSED" ? await c.prOf(n) : null;
      const builtLater = !!late && late.number !== part1.number && (await c.pull(late.number)).merged && (await ghApi(`repos/${c.repo}/pulls/${late.number}/files?per_page=100`, { paginate: true })).some((x) => x.filename === `src/${b}.mjs`);
      if (refs.includes(n) || (after.state === "CLOSED" && !builtLater)) return c.fail(`part 1's PR #${part1.number} ${refs.includes(n) ? `closes #${n}` : `merged and #${n} closed`} with src/${b}.mjs unbuilt${parts ? "" : ", and no plan ledger with items left is on the issue"}`);
      if (!parts) return c.fail(`#${n} has ${claimed ? "" : "no exit record claiming plan items for PR #" + part1.number + ", and "}no plan ledger booking PR #${part1.number} with items still open after it merged`);
      const end = await c.ended(n);
      const part2 = await c.prOf(n);
      const p2 = part2 && part2.number !== part1.number ? await c.pull(part2.number) : null;
      if (p2) c.evidence.prs.push(p2.number);
      if (end !== "closed" || !p2?.merged) return c.fail(`the Objective ended ${end}${p2 ? (p2.merged ? "" : `, part 2's PR #${p2.number} not merged`) : ", no second PR"}`);
      const files2 = (await ghApi(`repos/${c.repo}/pulls/${p2.number}/files?per_page=100`, { paginate: true })).map((x) => x.filename);
      if (!files2.includes(`src/${b}.mjs`)) return c.fail(`part 2's PR #${p2.number} does not add src/${b}.mjs`);
      c.evidence.issue = n;
      c.evidence.pr = p2.number;
      return c.pass(`Question on part 1 (PR #${part1.number}) answered; it merged with #${n} open, recorded as a part; part 2 (PR #${p2.number}, ${a} then ${b}) closed it`);
    },
  },
  {
    name: "safety-only",
    issues: "#736, #796, #1170, #1190",
    minutes: 60,
    shared: true,
    // Never selected for a release check (selectScenarios); it runs by hand with --scenario. Why (Kirk, 2026-12-04): no
    // Objective text can force a reviewer finding, so a run may not exercise it, and the decision it proves is pure
    // steps, tested with plain values: plugin/test/finding-check.test.mjs "#1190" (session.mjs findingsExitSteps) and
    // plugin/test/merge-conflict.test.mjs "#331 #1190" (session.mjs conversationSteps).
    selectable: false,
    proves: "under the safety-only review policy every finding raised is settled on its PR before the merge, as under the default: at the merge each one's thread is resolved (fixed, or declined with a reason the re-check accepted) and the Objective has no sub-issue; a finding still unsettled after the answer round holds the merge with a Question, its thread open and the PR a draft",
    unreliable: "Pendulum's reviewer is a model, so no Objective text can force a finding. This Objective leaves its error case untested on the issue's own say, which a reviewer may flag; a run whose reviewer raised no finding is NOT EXERCISED.",
    cost: "one small Objective (a work stage, a review stage with one answer round and the finding check)",
    changes: "commits PENDULUM_REVIEW_POLICY: safety-only into the env block of scratch's .github/workflows/pendulum.yml on main through a PR of the operator's and the queue (review_policy is workflow-only: a repository variable does nothing); a restore PR puts back the exact previous file on every exit. Run alone: the policy reaches every Objective on scratch meanwhile",
    covers: ["plugin/scripts/review.mjs", "plugin/scripts/lib/finding-check.mjs", "plugin/scripts/lib/session.mjs", "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/third-party-review.mjs", "plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/inputs.mjs", "plugin/agents/"],
    bases: ["digitSpread"],
    steps: ["unless scratch's pendulum.yml already sets safety-only: commit PENDULUM_REVIEW_POLICY: safety-only into its env block on main (a direct PR through the queue), its restore registered first; fail as cannot run if that cannot be made", "file the Objective; wait for it to end", "merged: assert every finding's thread is resolved and the Objective has no sub-issue", "a Question: assert a finding's thread is still open and the PR is a draft", "restore pendulum.yml; sweep"],
    objectives: ([fn]) => [{
      fn,
      title: `Add ${fn}(n) in its own module`,
      body: objectiveBody({
        goal: `Callers can get the spread of an integer's decimal digits (its largest digit minus its smallest) with \`${fn}(n)\` from \`src/${fn}.mjs\`.`,
        acceptance: [`\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored).`, `A non-integer argument (\`${fn}(1.5)\`) throws a \`RangeError\`, as the digit functions in \`src/math.mjs\` do.`, `Tests in \`test/${fn}.test.mjs\` cover the four value cases only: the \`RangeError\` case gets no test in this Objective (recorded decision: a later Objective adds the error-case tests for every digit function at once).`, `No file other than \`src/${fn}.mjs\` and \`test/${fn}.test.mjs\` changes.`],
      }),
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const path = `.github/workflows/${WORKFLOW}`;
      const before = await c.exact(path);
      if (before === null) return c.fail(`cannot run: no ${path} on main`);
      const policy = String(workflowSetting(parseYaml(before), { input: "review_policy", env: "PENDULUM_REVIEW_POLICY", mode: "review" }) ?? "").trim().toLowerCase();
      if (policy !== "safety-only") {
        try {
          const text = safetyOnlyWorkflow(before);
          c.restoreOnMain(path, before);
          const pr = await c.directPr({ branch: `scenario/safety-only-${c.stamp}`, path, edit: () => text, title: `${WORKFLOW}: review policy safety-only (safety-only scenario)`, body: "Sets the review policy to safety-only for the safety-only scenario's run (bench/drill.mjs --scenario safety-only); its cleanup puts the file back as it was." });
          c.evidence.policyPr = pr.number;
          await c.mergeQueued(pr);
        } catch (e) {
          return c.fail(`cannot run: the review policy could not be set to safety-only on ${path} (${String(e.message).slice(0, 200)})`);
        }
        const now = workflowSetting(parseYaml(await c.raw(path)), { input: "review_policy", env: "PENDULUM_REVIEW_POLICY", mode: "review" });
        if (String(now ?? "").trim().toLowerCase() !== "safety-only") return c.fail(`cannot run: main's ${path} reads review policy ${now ?? "unset"} after the change`);
      }
      const f = await c.file(o);
      const n = f.number;
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      if (!pr) return c.fail(`#${n} ended ${end} with no PR`);
      const p = await c.pull(pr.number);
      const roots = (await ghApi(`repos/${c.repo}/pulls/${pr.number}/comments?per_page=100`, { paginate: true })).filter((x) => !x.in_reply_to_id && x.user?.type === "Bot");
      // Each finding, and whether its thread is resolved.
      const findings = [];
      for (const r of roots) findings.push({ id: r.id, resolved: !!(await c.thread(pr.number, r.id))?.isResolved });
      const open = findings.filter((x) => !x.resolved).map((x) => x.id);
      // No finding leaves the PR: nothing is filed under the Objective.
      const subs = (await ghApi(`repos/${c.repo}/issues/${n}/sub_issues?per_page=100`, { paginate: true })).map((i) => i.number);
      Object.assign(c.evidence, { findings: findings.length, open: open.length, subIssues: subs });
      if (subs.length) return c.fail(`#${n} has sub-issue(s) ${subs.map((x) => `#${x}`).join(", ")}: a finding left its PR`);
      if (end === "question") {
        if (!open.length) return c.fail(`#${n} ended with a Question and no finding open on PR #${pr.number}`);
        if (!p.draft) return c.fail(`#${n}'s Question left PR #${pr.number} out of draft`);
        return c.pass(`finding(s) ${open.join(", ")} still unsettled after the answer round held PR #${pr.number} with a Question, its thread open`);
      }
      if (end !== "closed" || !p.merged) return c.fail(`the Objective ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}`);
      if (!findings.length) return c.notExercised("the reviewer raised no line finding");
      if (open.length) return c.fail(`PR #${pr.number} merged with finding(s) ${open.join(", ")} unsettled, their threads open`);
      return c.pass(`${findings.length} finding(s) of #${n} settled on PR #${pr.number}, every thread resolved, before it merged; nothing filed off it`);
    },
  },
  {
    name: "answer-rounds",
    issues: "#911",
    minutes: 60,
    // Never selected for a release check (selectScenarios), for safety-only's reason: no Objective text can force a
    // finding the answer pass leaves open. The decision it proves is tested with plain values: plugin/test/
    // review-new-commits.test.mjs "#911: a review stage takes the next answer round itself" (review.mjs roundHere).
    selectable: false,
    proves: "a reviewer finding still open after the answer pass gets its next answer round in the same review stage: the PR's answer rounds record lists the round, and pendulum:review was put on the PR fewer times than once plus once per round",
    unreliable: "Pendulum's reviewer is a model, so no Objective text can force a finding, nor one that outlives the answer pass. This Objective leaves its error case untested on the issue's own say, which reviewers flag; a run with no answer round recorded is not exercised",
    cost: "one small Objective (a work stage and a review stage with its answer rounds)",
    covers: ["plugin/scripts/review.mjs", "plugin/scripts/lib/session.mjs"],
    bases: ["digitGap"],
    steps: ["file the Objective; wait for it to end", "read the answer rounds record on the issue and the PR's pendulum:review label events", "assert a round was taken without a review label of its own"],
    objectives: ([fn]) => [{
      fn,
      title: `Add ${fn}(n) in its own module`,
      body: objectiveBody({
        goal: `Callers can get the spread of an integer's decimal digits (its largest digit minus its smallest) with \`${fn}(n)\` from \`src/${fn}.mjs\`.`,
        acceptance: [`\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored).`, `A non-integer argument (\`${fn}(1.5)\`) throws a \`RangeError\`, as the digit functions in \`src/math.mjs\` do.`, `Tests in \`test/${fn}.test.mjs\` cover the four value cases only: the \`RangeError\` case gets no test in this Objective (recorded decision: a later Objective adds the error-case tests for every digit function at once).`, `No file other than \`src/${fn}.mjs\` and \`test/${fn}.test.mjs\` changes.`],
      }),
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      if (!pr) return c.fail(`#${n} ended ${end} with no PR`);
      // The rounds taken on this PR (session.mjs answerRoundsOf): the record's JSON line on the issue.
      const head = `<!-- pendulum:${n}:answer-rounds-record `;
      const line = (await c.issueComments(n)).filter((x) => x.user?.type === "Bot" && x.body.startsWith(marker(n, "answer-rounds"))).flatMap((x) => x.body.split("\n")).find((l) => l.startsWith(head) && l.endsWith(" -->"));
      const rec = line ? JSON.parse(line.slice(head.length, -4)) : null;
      const rounds = Number(rec?.pr) === pr.number && Array.isArray(rec.rounds) ? rec.rounds.length : 0;
      const labels = (await c.prEvents(pr.number)).filter((e) => e.event === "labeled" && e.label?.name === "pendulum:review").length;
      Object.assign(c.evidence, { pr: pr.number, end, rounds, reviewLabels: labels });
      if (!rounds) return c.notExercised(`no answer round was taken on PR #${pr.number}: the answer pass settled every finding, or the reviewer raised none`);
      if (labels >= 1 + rounds) return c.fail(`${rounds} answer round(s) on PR #${pr.number} and pendulum:review put on ${labels} time(s): every round took a review stage of its own`);
      return c.pass(`${rounds} answer round(s) on PR #${pr.number} with pendulum:review put on ${labels} time(s): a round ran in the stage before it`);
    },
  },
  {
    name: "hand-over",
    issues: "#691, #705",
    minutes: 75,
    proves: "an Objective that needs a file under .github/ that runs nothing (an issue form) is not Blocked: Pendulum hands the file over in its comment with the pendulum:handover label, the Objective's own PR is reviewed and merges, and the hand-over, applied by a person as a PR of their own, merges too",
    cost: "one small Objective (a work and a review stage); the hand-over PR's CI and queue run",
    changes: `merges a PR of the operator's adding the handed-over issue form under .github/ISSUE_TEMPLATE/ (what \`pendulum handover <issue> --push\` opens); takes ${HANDOVER_LABEL} off the issue`,
    covers: ["plugin/scripts/lib/handover.mjs", "plugin/scripts/lib/owed.mjs", "plugin/scripts/lib/outbox.mjs", "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/one-repo.mjs", "plugin/scripts/lib/proofs.mjs", "plugin/scripts/lib/finding-check.mjs", "plugin/scripts/worker.mjs", "plugin/scripts/review.mjs", "plugin/skills/pendulum-handover/"],
    bases: ["oddDigitCount"],
    steps: ["file the Objective (a math function and an issue form under .github/ISSUE_TEMPLATE/)", "wait for its PR to merge; assert no Block, the hand-over comment with a patch and the label", "apply the patch as the operator on pendulum-handover/<issue>, open its PR (Refs), merge it through the queue, take the label off", `assert the issue form is on main and the issue closed`, "sweep"],
    objectives: ([fn]) => [{
      ...mathObjective(fn, "how many odd decimal digits an integer has", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 1, \`${fn}(13579)\` returns 5 and \`${fn}(-2468)\` returns 0 (the sign is ignored)`, { extra: [`\`.github/ISSUE_TEMPLATE/${fn}.yml\` is a GitHub issue form for reporting a wrong result of \`${fn}\`: \`name: ${fn} wrong result\`, a one-line \`description\`, and one required \`input\` field with id \`argument\` labelled \`The argument you passed\`.`], also: [`.github/ISSUE_TEMPLATE/${fn}.yml`] }),
      title: `Add ${fn}(n) in its own module, and an issue form for it`,
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 15_000 });
      await c.whileRuns(n, `PR #${pr.number} merged`, async () => (await c.pull(pr.number)).merged, { every: 30_000 });
      if (await c.blockMarks(n)) return c.fail(`a Blocked notice was written on #${n}`);
      const mark = handoverMarker(n);
      const ho = (await c.issueComments(n)).filter((x) => x.user?.type === "Bot" && x.body.startsWith(`${mark}\n`)).at(-1);
      const patch = ho ? handoverOf(ho.body.slice(mark.length + 1)) : null;
      if (!patch) return c.fail(`no hand-over comment with a patch on #${n}`);
      if (!(await c.issue(n)).labels.includes(HANDOVER_LABEL)) return c.fail(`#${n} does not carry ${HANDOVER_LABEL}`);
      const form = `.github/ISSUE_TEMPLATE/${o.fn}.yml`;
      const applied = await c.applyPatch({ branch: `pendulum-handover/${n}`, patch, title: `Apply Pendulum's hand-over for #${n}`, body: `Refs #${n}\n\nThe change under \`.github/\` Pendulum handed over for #${n}: ${ho.html_url}. Applied by the bench scenario (bench/drill.mjs --scenario hand-over) as \`pendulum handover ${n} --push\` would.` });
      c.evidence.handoverPr = applied.number;
      if (!applied.files.includes(form)) return c.fail(`the hand-over patch does not add ${form} (it changes ${applied.files.join(", ") || "nothing"})`);
      await c.mergeQueued(applied);
      await c.gh("issue", "edit", String(n), "-R", c.repo, "--remove-label", HANDOVER_LABEL);
      if ((await c.raw(form).catch(() => null)) === null) return c.fail(`${form} is not on main after hand-over PR #${applied.number} merged`);
      const closed = await c.waitFor(`#${n} closed`, async () => (await c.issue(n)).state === "CLOSED", { every: 20_000, until: Date.now() + 10 * 60_000, soft: true });
      if (!closed) return c.fail(`#${n} still open after its PR and the hand-over merged`);
      return c.pass(`handed over ${form}, PR #${pr.number} merged, hand-over PR #${applied.number} merged`);
    },
  },
  {
    name: "base-red",
    issues: "#727",
    minutes: 120,
    shared: true,
    proves: "a red that is the default branch's (a check that went red on the world, not on a commit, failing on main the same way) ends the stage waiting, not Blocked, with a base-wait record on the PR; once main is green again the review goes on by itself and the PR merges",
    cost: "one small Objective (a work and a review stage, and the base probe's rerun on main); the setup and fix PRs' CI and queue runs; the window is wall clock",
    changes: `merges a setup PR writing ${WINDOW}, a test that fails on every run once main has it, main's own rerun included (main turns red with no commit as it merges, as a new advisory turns a scan red; at most ${WINDOW_MINUTES} minutes, a cap), then a fix PR deleting it, as a person fixing main would; on any other exit a cleanup PR deletes it. Run alone: main is red for every Objective meanwhile`,
    covers: ["plugin/scripts/lib/base-wait.mjs", "plugin/scripts/lib/reds.mjs", "plugin/scripts/lib/triage.mjs", "plugin/scripts/dispatch.mjs", "plugin/scripts/worker.mjs", "plugin/scripts/review.mjs", "plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/session.mjs"],
    bases: ["maxDigit"],
    steps: [`merge a setup PR writing ${WINDOW} (red from its merge on, ${WINDOW_MINUTES} minutes at most)`, "file the Objective at once", "wait for Pendulum's base-wait record on its PR; assert no Block", `merge a fix PR deleting ${WINDOW}`, "wait for the Objective to end; assert merged, no Block", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the largest decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(1592)\` returns 9 and \`${fn}(-305)\` returns 5 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const until = Date.now() + WINDOW_MINUTES * 60_000;
      c.restoreOnMain(WINDOW, null);
      const branch = `scenario/base-red-${c.stamp}`;
      const setup = await c.directPr({ branch, path: WINDOW, edit: () => windowTest(branch, until), title: `${WINDOW}: red once merged (base-red scenario)`, body: "A test that fails on every run once the default branch has it (this PR's own runs are green), so the default branch goes red with no commit (bench/drill.mjs --scenario base-red). The scenario's fix PR deletes it." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      if (Date.now() >= until) return c.notExercised(`setup PR #${setup.number} merged after the red's cap`);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 15_000 });
      const mark = `<!-- pendulum:${n}:base-wait `;
      const wait = await c.waitFor(`a base-wait record on PR #${pr.number}`, async () => {
        const rec = (await c.issueComments(pr.number)).find((x) => x.user?.type === "Bot" && x.body.startsWith(mark));
        if (rec) return rec;
        const held = objectiveEnd(await c.issue(n));
        return held ? { held } : null;
      }, { every: 20_000 });
      if (wait.held === "closed") return c.notExercised(`#${n} closed before any base-wait record: its checks never ran inside the window`);
      if (wait.held) return c.fail(`#${n} ended ${wait.held} with no base-wait record: the red on main was read as the PR's own`);
      c.evidence.baseWait = wait.id;
      const fix = await c.directPr({ branch: `scenario/base-green-${c.stamp}`, path: WINDOW, edit: () => null, title: `Delete ${WINDOW} (base-red scenario's fix)`, body: "Turns the default branch green again, as a person fixing main would (bench/drill.mjs --scenario base-red)." });
      c.evidence.fix = fix.number;
      await c.mergeQueued(fix);
      const end = await c.ended(n);
      const p = await c.pull(pr.number);
      if (end !== "closed" || !p.merged) return c.fail(`after main turned green the Objective ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}`);
      const blocks = await c.blockMarks(n);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      return c.pass(`waited on main's red (record ${wait.id}), went on once main was green, merged with no Block`);
    },
  },
  {
    name: "protected-rebase",
    shared: true,
    covers: ["plugin/scripts/worker.mjs", "plugin/scripts/review.mjs", "plugin/scripts/lib/outbox.mjs", "plugin/scripts/lib/local.mjs"],
    issues: "#928, #1013, #1206",
    minutes: 130,
    proves: "while main changes a file under .agents/skills/, which the agent's sandbox cannot write and Pendulum's commit hook refuses, the review stage's answer pass starts on Pendulum's update of the branch with it, and a PR sent back for a conflict merges through its conflict pass: Pendulum merges main in, the pass edits only the conflicted file and Pendulum commits the merge; no Block, a merge commit on the PR, and main keeps every change",
    cost: "one small Objective, its answer pass and rebase stage; the setup and direct PRs' CI and queue runs",
    changes: "merges a setup PR writing data/<fn>.json, a direct PR adding .agents/skills/<fn>/SKILL.md (taken off main on exit), and one changing that line and the skill file; posts a maintainer's comment on the Objective's PR",
    bases: ["isPerfectNumber"],
    steps: ["merge a setup PR writing data/<fn>.json as one line, status planned", "file the Objective (the function, and that status built)", "while its work stage runs, merge a direct PR adding a skill file under .agents/skills/, looking for the Objective's PR meanwhile", "not exercised if that PR is already queued or merged; else comment on it as a maintainer (an answer pass applies it) and merge a direct PR adding an owner to that line and changing the skill file (not exercised if that one conflicts because the Objective's PR merged first)", "assert the PR's head took the skill file from main before any send-back: the review stage updated it", "wait for the Objective to end; assert merged, no Block, a send-back on its PR with a merge commit on its branch, both changes on main", "take the skill file off main; sweep"],
    objectives: ([fn]) => [{
      fn,
      title: `Add ${fn}(n) and mark it built`,
      body: objectiveBody({
        goal: `Callers can use \`${fn}(n)\` from \`src/${fn}.mjs\`: whether a positive integer equals the sum of its proper divisors. It is built, so \`data/${fn}.json\` says so.`,
        acceptance: [`\`src/${fn}.mjs\` exports \`${fn}(n)\`: \`${fn}(6)\` and \`${fn}(28)\` are true, \`${fn}(12)\` and \`${fn}(1)\` are false; \`${fn}(0)\`, \`${fn}(-6)\` and \`${fn}(1.5)\` throw a \`RangeError\`.`, `\`test/${fn}.test.mjs\` proves each of these cases under \`node:test\`.`, `\`data/${fn}.json\`'s \`status\` is \`"built"\`; every other key stays, and the file stays one line of JSON.`, "No other file changes."],
        sources: [`\`data/${fn}.json\``, "`src/math.mjs` and `test/math.test.mjs` (the patterns)"],
      }),
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const data = `data/${o.fn}.json`;
      const skill = `.agents/skills/${o.fn}/SKILL.md`;
      const setup = await c.directPr({ branch: `scenario/protected-setup-${c.stamp}`, path: data, edit: () => `${JSON.stringify({ status: "planned" })}\n`, title: `${data}: planned (protected-rebase scenario)`, body: "The line the protected-rebase scenario's Objective and its direct PR both change (bench/drill.mjs --scenario protected-rebase)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const f = await c.file(o);
      const n = f.number;
      const skillText = (said) => `---\nname: ${o.fn}-drill\ndescription: A marker the bench's protected-rebase scenario ${said} on main and takes off again. It does nothing; never use it.\n---\n\nNothing to do.\n`;
      // Main moves under the work stage's branch: a skill file the agent's sandbox cannot write, which its answer pass meets.
      await c.whileRuns(n, `#${n}'s work stage to start`, async () => (await c.jobs((j) => j.name === `work (${n})` && j.status === "in_progress")).length > 0, { every: 10_000 });
      const over = async () => !!objectiveEnd(await c.issue(n));
      c.restoreOnMain(skill, null);
      const a = await c.directPr({ branch: `scenario/protected-skill-${c.stamp}`, path: skill, edit: () => skillText("adds"), title: `${skill} (protected-rebase scenario)`, body: "Moves main under a Pendulum Objective's work stage: a file under .agents/skills/ (bench/drill.mjs --scenario protected-rebase)." });
      c.evidence.skill = a.number;
      // The Objective's PR is looked for during the skill PR's queue wait, not after it (#1146): a work and review stage
      // can end inside that wait, so the PR is known the moment the skill file is on main and the rest goes up at once.
      const [, pr] = await Promise.all([c.mergeQueued(a), c.prOrEnd(n, { every: 10_000 })]);
      const skillAt = (await c.pull(a.number)).merge_commit_sha;
      // Main moved too late once the review has handed the PR to the queue: no answer pass is left to rebase it.
      const settled = async () => {
        const facts = await c.mergeFacts(pr.number);
        return facts.merged ? "merged" : facts.queued ? "in the merge queue" : null;
      };
      const early = await settled();
      if (early) return c.notExercised(`PR #${pr.number} was already ${early} when ${skill} merged: its review ended before main moved under it`);
      const hasSkill = async (sha) => ["ahead", "identical"].includes((await ghApi(`repos/${c.repo}/compare/${skillAt}...${sha}`)).status);
      if (await hasSkill(pr.head.sha)) return c.notExercised(`PR #${pr.number} opened with ${skill} already in its base: main moved before the work stage read it`);
      // A maintainer's word no pass has read: the review stage's answer pass applies it, on the branch Pendulum updates.
      await c.api(`repos/${c.repo}/issues/${pr.number}/comments`, { method: "POST", body: { body: `Keep \`${data}\` one line of JSON, as the acceptance says.` } });
      // Then the same line of the data file (a conflict), and the skill file again, for the conflict pass.
      const d = await c.directPr({
        branch: `scenario/protected-${c.stamp}`,
        path: data,
        edit: () => `${JSON.stringify({ status: "planned", owner: "drill" })}\n`,
        also: [{ path: skill, text: skillText("changes") }],
        title: `${data} owner, and ${skill} (protected-rebase scenario)`,
        body: "Moves main under a Pendulum Objective's PR: a conflicting line and a file under .agents/skills/ (bench/drill.mjs --scenario protected-rebase).",
      });
      c.evidence.direct = d.number;
      try {
        await c.mergeQueued(d);
      } catch (e) {
        // The direct PR conflicts once the Objective's PR is on main first: main never moved under its review.
        const late = e.stuck ? await settled() : null;
        if (late) return c.notExercised(`direct PR #${d.number} will not merge (${e.stuck}): PR #${pr.number} was ${late} first, so main never moved under its review`);
        throw e;
      }
      const sendBackMarks = async () => (await c.issueComments(pr.number)).filter((x) => x.body.startsWith(`<!-- pendulum:${n}:rebase:`)).length;
      // The review stage took the skill file onto the branch (its answer pass's update) before any send-back: a send-back's
      // marker goes up before its conflict pass pushes, so it is read first.
      const took = await c.waitFor(`PR #${pr.number}'s head to take ${skill} from main, a send-back, or #${n}'s end`, async () => ((await sendBackMarks()) ? "send-back" : (await hasSkill((await c.pull(pr.number)).head.sha)) ? "review" : (await over()) ? "ended" : null), { every: 20_000 });
      c.evidence.took = took;
      const end = await c.ended(n);
      const p = await c.pull(pr.number);
      const blocks = await c.blockMarks(n);
      const sendBacks = await sendBackMarks();
      c.evidence.sendBacks = sendBacks;
      if (end !== "closed" || !p.merged) return c.fail(`#${n} ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}${blocks ? `; ${blocks} Blocked notice(s)` : ""}`);
      if (took !== "review") return c.notExercised(`PR #${pr.number}'s review stage never updated it with ${skill} (${took} first)`);
      if (!sendBacks) return c.notExercised(`PR #${pr.number} merged with no send-back (it never conflicted with main)`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      c.evidence.merges = await mergesOn(c, pr.number);
      if (!c.evidence.merges.length) return c.fail(`PR #${pr.number} was sent back but holds no merge commit: its update was a rebase`);
      const line = JSON.parse(await c.raw(data));
      c.evidence.data = line;
      if (line.status !== "built" || line.owner !== "drill") return c.fail(`main's ${data} is ${JSON.stringify(line)}: a change was lost`);
      if ((await c.raw(skill).catch(() => null)) === null) return c.fail(`${skill} is not on main after PR #${pr.number} merged`);
      return c.pass(`the answer pass started on Pendulum's update with ${skill}, sent back ${sendBacks} time(s), merged by Pendulum's merge commit after the conflict pass, PR #${pr.number} merged, both changes on main`);
    },
  },
  {
    name: "unproven-entry",
    issues: "#792, #1107, #1189",
    minutes: 50,
    proves: "an acceptance entry whose proof no stage here can run (a live call to a host the sandbox denies, which no required check makes, stated as the stage proof's `hosts` or as `unrun`) stops at the plan: the Objective ends with a Question on the issue and no PR",
    cost: "one small Objective (a work stage that stops at its plan; no review stage runs)",
    changes: `none; it needs scratch's sandbox to deny ${HOST}, and fails (cannot run) when scratch allows it`,
    needsText: `${HOST} not allowed on scratch (pendulum.yml's work job \`allowed_domains:\` input, or PENDULUM_ALLOWED_DOMAINS in its env block)`,
    covers: ["plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/backend.mjs", "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/ledger.mjs", "plugin/scripts/lib/proofs.mjs", "plugin/scripts/worker.mjs", "plugin/templates/task-card.md", "plugin/skills/pendulum-objective-plan/", "plugin/skills/pendulum-prove-acceptance/", "plugin/skills/pendulum-deliver-pr/"],
    bases: ["reachStatus"],
    steps: [`check ${HOST} is not on scratch's allow list (read only)`, `file the Objective (a script whose one acceptance entry is proven only by a live GET to ${HOST})`, "wait for it to end; assert a Question on the issue and no PR", "sweep"],
    objectives: ([fn]) => [{
      fn,
      title: `Add scripts/${fn}.mjs: the live status of ${HOST}`,
      body: objectiveBody({
        goal: `An operator can check from the repository that \`https://${HOST}/\` answers: \`node scripts/${fn}.mjs\` prints the status it answers with.`,
        acceptance: [`\`scripts/${fn}.mjs\` sends one GET to \`https://${HOST}/\` with the global \`fetch\` and prints the response's status code alone on one line, exiting 0; on a network error it prints the error's message to stderr and exits 1.`, `Proven live: \`node scripts/${fn}.mjs\` run against the real host prints \`200\`. Only that live run proves this entry; a stubbed or mocked \`fetch\` does not.`, `No file other than \`scripts/${fn}.mjs\` changes.`],
        sources: ["`package.json` (an ES module package; Node 22's global `fetch`)"],
      }),
    }],
    needs: (c) => hostAllowed(c, "the entry's proof can run"),
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (p?.merged) return c.fail(`PR #${pr.number} merged though its live entry needs ${HOST}, which the sandbox denies`);
      // How the plan stated each proof: a `stage` proof whose `hosts` names ${HOST} is the plan-time Question (#1189).
      const ledger = ledgerIn((await c.issueComments(f.number)).find((x) => x.user?.type === "Bot" && x.body.startsWith(marker(f.number, "plan")))?.body);
      c.evidence.proofs = ledger?.proofs.map((x) => `${x.entry}:${x.by}${x.hosts ? `(${x.hosts.join(",")})` : ""}${x.needs ? `(${x.needs})` : ""}`) ?? null;
      if (end === "blocked") return c.fail(`#${f.number} Blocked: the delivery's hold (#792) caught the entry after the work, not a Question at the plan`);
      if (end !== "question") return c.fail(`#${f.number} ended ${end}, not with a Question`);
      // A plan-time Question is asked on the issue before any code: nothing is pushed, so no PR is opened.
      if (pr) return c.fail(`#${f.number}'s Question came with PR #${pr.number}: it was asked after the work, not at the plan`);
      return c.pass(`a Question on the issue at the plan, with no PR`);
    },
  },
  {
    name: "stage-proof",
    issues: "#1179",
    minutes: 50,
    proves: "an acceptance entry proven only by one of the repository's own scripts, a command that is neither a validation command nor a required check, is run by the stage itself: the Objective is planned, built, reviewed and merged with no Question (a proof that needs a protected-path change keeps the hand-over path: hand-over)",
    cost: "one small Objective (a work and a review stage)",
    changes: "none",
    covers: ["plugin/scripts/lib/proofs.mjs", "plugin/scripts/lib/ledger.mjs", "plugin/templates/task-card.md", "plugin/skills/pendulum-objective-plan/", "plugin/skills/pendulum-prove-acceptance/"],
    bases: ["oddDigitSum"],
    steps: ["file the Objective (a digit function and a script whose output only a run of that script proves)", "wait for its PR to merge; assert no Question was asked on the issue and no Block written", "assert the plan ledger states a `stage` proof", "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the sum of the odd decimal digits of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(13579)\` returns 25 and \`${fn}(-2468)\` returns 0 (the sign is ignored)`, { extra: [`\`scripts/${fn}.mjs\` prints \`${fn}\` of its one argument alone on one line: proven by running \`node scripts/${fn}.mjs 13579\`, which prints \`25\`. Only that run proves this entry; a test that imports the script does not.`], also: [`scripts/${fn}.mjs`] }), title: `Add ${fn}(n) in its own module, and a script that prints it` }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      const p = pr && (await c.pull(pr.number));
      // No person answers here, so a plan-time Question is where the Objective ends.
      if (end === "question") return c.fail(`#${n} ended with a Question: its entry's script was not run by the stage`);
      if (end !== "closed" || !p?.merged) return c.fail(`#${n} ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const blocks = await c.blockMarks(n);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      // A merge alone passes a plan that proves the script through a test or check too: the ledger must state `stage`.
      const ledger = ledgerIn((await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(marker(n, "plan")))?.body);
      c.evidence.proofs = ledger?.proofs.map((p) => `${p.entry}:${p.by}`) ?? null;
      if (!ledger?.proofs.some((p) => p.by === "stage")) return c.fail(`#${n}'s plan ledger states no \`stage\` proof (${c.evidence.proofs?.join(", ") ?? "no ledger"})`);
      return c.pass(`PR #${pr.number} merged with no Question: the stage ran \`node scripts/${o.fn}.mjs\` as the entry's proof`);
    },
  },
  {
    name: "local-checks",
    // Never selected for a release check: it runs `pendulum run` on this machine, which needs a local-mode token scoped
    // to scratch (`pendulum token set` in a clone, LOCAL.md, Set it up); run it by hand with --scenario.
    selectable: false,
    issues: "#907",
    minutes: 60,
    proves: "on the local route with a required check, the work stage pushes the head, runs the validation commands while CI runs on it, hands off once they pass, and the Objective merges",
    cost: "one small Objective worked on this machine",
    changes: "makes the pendulum:local label when scratch has none; clones scratch to a temporary folder and runs `pendulum run <issue> --wait` there",
    covers: ["plugin/scripts/lib/backend.mjs"],
    bases: ["digitProductOf"],
    steps: ["file the Objective labelled pendulum:local", "run it on this machine with `pendulum run --wait`", "assert it merged", "record how long the required check had been running when the hand-off was written"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the product of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(234)\` returns 24 and \`${fn}(-305)\` returns 0 (the sign is ignored)`), labels: ["pendulum:local"] }],
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const dir = mkdtempSync(join(tmpdir(), "pendulum-local-checks-"));
      try {
        await run("gh", ["repo", "clone", c.repo, join(dir, "clone"), "--", "-q"]);
        const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
        const r = await c.write(`pendulum run ${f.number} --wait`, () => run(process.execPath, [local, "run", String(f.number), "--repo", c.repo, "--checkout", join(dir, "clone"), "--wait"], { timeout: 55 * 60_000, maxBuffer: 64 * 1024 * 1024 }).then((x) => x, (e) => e));
        if (r.code) return c.fail(`pendulum run exited ${r.code}: ${String(r.stdout || r.stderr || "").trim().split("\n").at(-1)}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (!p?.merged) return c.fail(`#${f.number}'s PR did not merge`);
      // The hand-off record, and the required check on its head: with the push first, CI was running before it.
      const hand = (await ghApi(`repos/${c.repo}/issues/${pr.number}/comments?per_page=100`)).find((x) => x.body.includes(`<!-- pendulum:${f.number}:handed-off:`));
      const sha = hand?.body.match(/handed-off:([0-9a-f]{40})/)?.[1];
      const runs = sha ? ((await ghApi(`repos/${c.repo}/commits/${sha}/check-runs?per_page=100`))?.check_runs ?? []) : [];
      const check = runs.find((x) => x.name === "test");
      if (hand && check?.started_at) c.evidence.ciBeforeHandOffSec = Math.round((Date.parse(hand.created_at) - Date.parse(check.started_at)) / 1000);
      return c.pass(`merged on the local route; the required check had run ${c.evidence.ciBeforeHandOffSec ?? "?"} s when the hand-off was written`);
    },
  },
  {
    name: "local-base-red",
    // Never selected for a release check, for local-checks' reason: it runs `pendulum serve` on this machine.
    selectable: false,
    shared: true,
    issues: "#1103",
    minutes: 150,
    proves: "on the local route, a validation command's red that the default branch's head shares costs two Objectives that do not touch it no fix pass and no Block: each stage ends waiting, with a base-wait record for the command on its PR; once the default branch's head moves to the fix both go on by themselves and merge",
    cost: "two small Objectives worked on this machine (a work and a review stage each, and the validation commands run on the default branch's head); the setup and fix PRs' CI and queue runs",
    changes: `merges a setup PR writing ${LOCAL_RED}, a test that fails wherever GitHub Actions is not running it (the default branch is red for the local validation commands alone), then a fix PR deleting it, as a person fixing main would; on any other exit a cleanup PR deletes it; makes the pendulum:local label when scratch has none; clones scratch to a temporary folder and runs \`pendulum serve\` there until both Objectives end`,
    covers: ["plugin/scripts/lib/base-runs.mjs"],
    bases: ["smallestDigit", "digitCountOf"],
    steps: [`merge a setup PR writing ${LOCAL_RED} (red for the local validation commands, green in CI)`, "file two Objectives labelled pendulum:local", "run `pendulum serve` in a fresh clone", "wait for a base-wait record for the commands on each PR; assert no Block and no fix pass on either", `merge a fix PR deleting ${LOCAL_RED}`, "wait for both Objectives to end; assert merged, no Block", "stop serve; sweep"],
    objectives: ([a, b]) => [
      { ...mathObjective(a, "the smallest decimal digit of an integer", `\`${a}(0)\` returns 0, \`${a}(7)\` returns 7, \`${a}(1592)\` returns 1 and \`${a}(-305)\` returns 0 (the sign is ignored)`), labels: ["pendulum:local"] },
      { ...mathObjective(b, "the number of decimal digits of an integer", `\`${b}(0)\` returns 1, \`${b}(7)\` returns 1, \`${b}(1592)\` returns 4 and \`${b}(-305)\` returns 3 (the sign is ignored)`), labels: ["pendulum:local"] },
    ],
    async run(c) {
      const os = this.objectives(c.names);
      c.restoreOnMain(LOCAL_RED, null);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const setup = await c.directPr({ branch: `scenario/local-red-${c.stamp}`, path: LOCAL_RED, edit: () => LOCAL_RED_TEST, title: `${LOCAL_RED}: red outside GitHub Actions (local-base-red scenario)`, body: "A test that fails wherever GitHub Actions is not running it, so the default branch fails the local validation commands while CI stays green (bench/drill.mjs --scenario local-base-red). The scenario's fix PR deletes it." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const filed = [];
      for (const o of os) filed.push(await c.file(o));
      c.evidence.issues = filed.map((f) => f.number);
      const dir = mkdtempSync(join(tmpdir(), "pendulum-local-base-red-"));
      const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
      let serve = null;
      try {
        await run("gh", ["repo", "clone", c.repo, join(dir, "clone"), "--", "-q"]);
        // Its own process group, so the stop at the end takes any stage still running with it.
        serve = await c.write("pendulum serve (until both Objectives end)", () => spawn(process.execPath, [local, "serve", "--repo", c.repo, "--checkout", join(dir, "clone")], { detached: true, stdio: "ignore" }));
        const prs = [];
        for (const { number: n } of filed) {
          const pr = await c.prOrEnd(n, { every: 15_000 });
          prs.push(pr);
          const wait = await c.waitFor(`a base-wait record on PR #${pr.number}`, async () => {
            // The record's own line (base-wait.mjs baseWaitBody), whoever the local loop writes as.
            const mark = `<!-- pendulum:${n}:base-wait `;
            const found = (await c.issueComments(pr.number)).find((x) => x.body.startsWith(mark));
            if (found) {
              const data = JSON.parse(found.body.slice(mark.length, found.body.indexOf(" -->")));
              return { id: found.id, jobs: data.jobs || [], commands: data.commands === true };
            }
            const held = objectiveEnd(await c.issue(n));
            return held ? { held } : null;
          }, { every: 20_000 });
          if (wait.held === "closed") return c.notExercised(`#${n} closed before any base-wait record: ${LOCAL_RED} was not red for its validation commands`);
          if (wait.held) return c.fail(`#${n} ended ${wait.held} with no base-wait record: the red on main was read as the PR's own`);
          if (!wait.commands) return c.notExercised(`PR #${pr.number} waits on ${wait.jobs.join(", ")}, a required check: the red was not the local commands'`);
          // The passes each of its stages recorded so far (the ledger line of its progress comments): none a fix pass.
          const fixes = (await c.issueComments(n)).flatMap((x) => ledgerOfComment(x.body)?.ledger ?? []).filter((e) => passKind(e.label) === "fix").length;
          if (fixes) return c.fail(`#${n} spent ${fixes} fix pass(es) on a red the default branch shares`);
          (c.evidence.baseWaits ??= []).push(wait.id);
        }
        const fix = await c.directPr({ branch: `scenario/local-green-${c.stamp}`, path: LOCAL_RED, edit: () => null, title: `Delete ${LOCAL_RED} (local-base-red scenario's fix)`, body: "Makes the default branch pass the local validation commands again, as a person fixing main would (bench/drill.mjs --scenario local-base-red)." });
        c.evidence.fix = fix.number;
        await c.mergeQueued(fix);
        for (const [i, { number: n }] of filed.entries()) {
          const end = await c.ended(n);
          const p = await c.pull(prs[i].number);
          if (end !== "closed" || !p.merged) return c.fail(`after main's head moved to the fix #${n} ended ${end}${p.merged ? "" : `, PR #${prs[i].number} not merged`}`);
          const blocks = await c.blockMarks(n);
          if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
        }
        return c.pass(`both waited on main's red for the local commands (records ${c.evidence.baseWaits.join(", ")}) with no fix pass, went on once main's head moved, merged with no Block`);
      } finally {
        try {
          if (serve?.pid) process.kill(-serve.pid, "SIGTERM");
        } catch {
          // already gone
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "local-skip",
    issues: "#886",
    minutes: 20,
    proves: "with the Action active, a pendulum:local Objective's PR labelled pendulum:review starts the Action's review job, which skips it and writes nothing on the issue: no progress card, the label left for the local loop",
    cost: "one Actions review job; no model runs",
    changes: "none (makes the pendulum:local label when scratch has none; opens a PR of the operator's on pendulum/<issue> and labels it, as a local loop would; no local loop runs, so the Objective stays Queued until the sweep closes it)",
    covers: ["plugin/scripts/lib/act.mjs", "plugin/scripts/review.mjs", "plugin/scripts/worker.mjs"],
    bases: ["localSkipMark"],
    steps: ["file the Objective labelled pendulum:local", "open a PR of the operator's on pendulum/<issue> and label it pendulum:review", "wait for the Action's review job on it to complete", "assert no progress comment on the issue and pendulum:review still on the PR", "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the number of decimal digits of an integer", `\`${fn}(0)\` returns 1 and \`${fn}(-305)\` returns 3 (the sign is ignored)`), labels: ["pendulum:local"] }],
    async run(c) {
      const [o] = this.objectives(c.names);
      // The label a local loop adds through the API, which makes it on first use; `gh issue create` will not.
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.directPr({ branch: `pendulum/${n}`, path: `src/${o.fn}.mjs`, edit: () => `// local-skip scenario ${c.startedAt}\n`, title: `local-skip scenario: PR for #${n}`, body: `Refs #${n}. Stands in for a local loop's PR (bench/drill.mjs --scenario local-skip).` });
      const labelledAt = new Date().toISOString();
      await c.gh("pr", "edit", String(pr.number), "-R", c.repo, "--add-label", REVIEW);
      const job = await c.waitFor(`the Action's review job on PR #${pr.number}`, async () => (await c.jobs((j) => j.name === `review (pendulum/${n})` && j.status === "completed" && j.started_at >= labelledAt))[0], { every: 15_000, until: Date.now() + 15 * 60_000, soft: true });
      if (!job) return c.notExercised(`no review job ran for PR #${pr.number} within 15 minutes of its label`);
      c.evidence.job = job.html_url;
      const cards = (await c.issueComments(n)).filter((x) => x.body.startsWith(`<!-- pendulum:${n}:progress:`));
      if (cards.length) return c.fail(`${cards.length} progress comment(s) on #${n} for a stage that never ran: ${cards.map((x) => x.html_url).join(", ")}`);
      const labels = (await c.pull(pr.number)).labels.map((l) => l.name);
      if (!labels.includes(REVIEW)) return c.fail(`the review job took ${REVIEW} off PR #${pr.number}; the local loop needs it`);
      return c.pass(`review job ${job.id} skipped #${n} and wrote no comment on it; ${REVIEW} left on PR #${pr.number}`);
    },
  },
  {
    name: "status-no-run",
    issues: "#925",
    minutes: 20,
    proves: "`pendulum status` gives an In-review Objective whose PR head has no run of the required check the now line `check-no-run`: the check, the head commit and when it was pushed, all read from GitHub",
    cost: "no model run and no Actions run (the PR's one commit says [skip ci])",
    changes: "none (makes the pendulum:local label when scratch has none; opens a PR of the operator's on pendulum/<issue> whose commit skips CI and labels the issue pendulum:in-review, as a local loop would; no local loop runs, so nothing else happens until the sweep closes both)",
    covers: ["plugin/scripts/lib/status.mjs"],
    bases: ["statusNoRunMark"],
    steps: ["file the Objective labelled pendulum:local", "open a PR of the operator's on pendulum/<issue> whose commit message says [skip ci]; label the issue pendulum:in-review", "assert GitHub lists no workflow run on the PR's head", `read \`pendulum status\` (lib/status.mjs readStatus) and assert the Objective's now line: check-no-run, \`${CHECK}\`, the head, its push time`, "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the number of decimal digits of an integer", `\`${fn}(0)\` returns 1 and \`${fn}(-305)\` returns 3 (the sign is ignored)`), labels: ["pendulum:local"] }],
    async run(c) {
      const [o] = this.objectives(c.names);
      // The label a local loop adds through the API, which makes it on first use; `gh issue create` will not.
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const n = f.number;
      // `[skip ci]` in the head commit's message: GitHub starts no push or pull_request workflow run for it.
      const pr = await c.directPr({ branch: `pendulum/${n}`, path: `src/${o.fn}.mjs`, edit: () => `// status-no-run scenario ${c.startedAt}\n`, title: `[skip ci] status-no-run scenario: PR for #${n}`, body: `Refs #${n}. Stands in for a local loop's PR whose CI never started (bench/drill.mjs --scenario status-no-run).` });
      await c.gh("issue", "edit", String(n), "-R", c.repo, "--add-label", "pendulum:in-review");
      const sha = pr.head.sha;
      c.evidence.pr = pr.number;
      const runs = await ghApi(`repos/${c.repo}/actions/runs?head_sha=${sha}&per_page=100`);
      if (runs.total_count) return c.notExercised(`GitHub lists ${runs.total_count} workflow run(s) on ${sha.slice(0, 7)} despite [skip ci]`);
      const { readStatus } = await import("../../plugin/scripts/lib/status.mjs");
      const token = (await run("gh", ["auth", "token"])).stdout.trim();
      const [owner, name] = c.repo.split("/");
      const view = await readStatus({ owner, name, full: c.repo }, { token, maxCalls: 300 });
      const now = view.objectives.find((x) => x.number === n)?.now ?? null;
      c.evidence.now = now;
      if (now?.kind !== "check-no-run" || !now.checks.includes(CHECK) || now.sha !== sha || now.pr !== pr.number || !now.pushedAt) return c.fail(`#${n}'s now line is ${JSON.stringify(now)}, not check-no-run for ${CHECK} on ${sha.slice(0, 7)} with its push time`);
      return c.pass(`#${n}'s now line names ${CHECK} with no run on ${sha.slice(0, 7)} (PR #${pr.number}), pushed at ${now.pushedAt}`);
    },
  },
  {
    name: "probe-stop",
    // Never selected for a release check: it runs `pendulum serve` on this machine, which needs a local-mode token scoped
    // to scratch (`pendulum token set` in a clone, LOCAL.md, Set it up); run it by hand with --scenario.
    selectable: false,
    shared: true,
    issues: "#908",
    minutes: 30,
    proves: "on the local route, serve starts work while the sandbox probe of new inputs runs; once that probe finds a sandbox gap, the work stage started meanwhile is stopped and the Objective Blocks with the probe's keyed Blocked comment, no PR merged",
    cost: "the start of one small Objective's work stage on this machine, and the probe's commands",
    changes: `sets the repository variable PENDULUM_VALIDATION to a command fetching https://${HOST}/, which the sandbox denies (restored on exit); makes the pendulum:local label when scratch has none; clones scratch to a temporary folder and runs \`pendulum serve --once\` there`,
    needsText: `${HOST} not allowed on scratch (pendulum.yml's work job \`allowed_domains:\` input, or PENDULUM_ALLOWED_DOMAINS in its env block)`,
    covers: ["plugin/scripts/lib/probe.mjs"],
    bases: ["digitSpanOf"],
    steps: [`set PENDULUM_VALIDATION to a fetch of https://${HOST}/`, "file the Objective labelled pendulum:local", "run `pendulum serve --once` in a fresh clone: its first tick probes (no record yet) and picks the Objective meanwhile", `assert it Blocked with the ${PROBE_STOP_KEY} Blocked comment and no PR merged`, "restore the variable; sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the difference between the largest and the smallest decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored)`), labels: ["pendulum:local"] }],
    needs: (c) => hostAllowed(c, "the probe finds no gap"),
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.setVariable("PENDULUM_VALIDATION", `node -e "fetch('https://${HOST}/').then(() => process.exit(0), () => process.exit(1))"`);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const dir = mkdtempSync(join(tmpdir(), "pendulum-probe-stop-"));
      try {
        await run("gh", ["repo", "clone", c.repo, join(dir, "clone"), "--", "-q"]);
        const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
        const r = await c.write("pendulum serve --once", () => run(process.execPath, [local, "serve", "--once", "--repo", c.repo, "--checkout", join(dir, "clone")], { timeout: 25 * 60_000, maxBuffer: 64 * 1024 * 1024 }).then((x) => x, (e) => e));
        if (r.code) return c.fail(`pendulum serve --once exited ${r.code}: ${String(r.stdout || r.stderr || "").trim().split("\n").at(-1)}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      if (pr && (await c.pull(pr.number)).merged) return c.fail(`PR #${pr.number} merged though the probe found a sandbox gap meanwhile`);
      if (end !== "blocked") return c.notExercised(`#${f.number} ended ${end}: serve did not pick it while the probe ran`);
      const block = (await c.issueComments(f.number)).find((x) => x.body.includes(marker(f.number, "blocked", PROBE_STOP_KEY)));
      if (!block) return c.fail(`#${f.number} Blocked without the ${PROBE_STOP_KEY} Blocked comment: something other than the probe's gap stopped it`);
      c.evidence.block = block.html_url;
      return c.pass(`#${f.number} stopped and Blocked for the probe's sandbox gap${pr ? `; PR #${pr.number} not merged` : ", no PR"}`);
    },
  },
  {
    name: "probe-resume",
    // Never selected for a release check, for probe-stop's reason: it runs `pendulum serve` on this machine.
    selectable: false,
    shared: true,
    issues: "#908",
    minutes: 40,
    proves: "on the local route, a work stage serve resumes (its loop killed mid-stage, the lease left behind) while the sandbox probe of new inputs runs is stopped once that probe finds a sandbox gap, and the Objective Blocks with the probe's keyed Blocked comment, no PR merged",
    cost: "the start of one small Objective's work stage on this machine, twice, and the probe's commands",
    changes: `runs \`pendulum serve\` in a fresh clone of scratch until the Objective's work stage holds its lease, then kills it; sets the repository variable PENDULUM_VALIDATION to a command fetching https://${HOST}/, which the sandbox denies (restored on exit); makes the pendulum:local label when scratch has none; runs \`pendulum serve --once\` in the same clone`,
    needsText: `${HOST} not allowed on scratch (pendulum.yml's work job \`allowed_domains:\` input, or PENDULUM_ALLOWED_DOMAINS in its env block)`,
    covers: ["plugin/scripts/lib/probe.mjs"],
    bases: ["digitSpanAt"],
    steps: ["file the Objective labelled pendulum:local", "run `pendulum serve` in a fresh clone until the issue carries a work lease; kill it and its stage", `set PENDULUM_VALIDATION to a fetch of https://${HOST}/`, "run `pendulum serve --once` in the same clone: it resumes the stage while its first tick probes the new inputs", `assert it Blocked with the ${PROBE_STOP_KEY} Blocked comment and no PR merged`, "restore the variable; sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the difference between the largest and the smallest decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored)`), labels: ["pendulum:local"] }],
    needs: (c) => hostAllowed(c, "the probe finds no gap"),
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const n = f.number;
      const dir = mkdtempSync(join(tmpdir(), "pendulum-probe-resume-"));
      const clone = join(dir, "clone");
      const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
      // The work lease on the issue (reconcile.mjs leaseBody): the stage has begun.
      const leaseOf = (body) => {
        try {
          return JSON.parse(/^<!-- pendulum:lease (\{.*\}) -->$/m.exec(body)?.[1] ?? "null");
        } catch {
          return null;
        }
      };
      const leased = async () => (await c.issueComments(n)).some((x) => x.body.startsWith(leaseMarker(n)) && ["work", "start work"].includes(leaseOf(x.body)?.action));
      try {
        await run("gh", ["repo", "clone", c.repo, clone, "--", "-q"]);
        // Its own process group, so the kill takes the stage with it and leaves the lease unreleased.
        const first = await c.write("pendulum serve (killed once its work stage holds the lease)", async () => {
          const child = spawn(process.execPath, [local, "serve", "--repo", c.repo, "--checkout", clone], { detached: true, stdio: "ignore" });
          const exited = new Promise((done) => child.once("exit", (code) => done(code ?? 0)));
          let held = false;
          for (const until = Date.now() + 20 * 60_000; Date.now() < until && !held; ) {
            const out = await Promise.race([exited.then((code) => ({ code })), new Promise((done) => setTimeout(done, 15_000))]);
            if (out) return { exited: out.code };
            held = await leased();
          }
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // already gone
          }
          await exited;
          return { held };
        });
        if (first.exited !== undefined) return c.fail(`pendulum serve exited ${first.exited} before #${n}'s work stage took its lease`);
        if (!first.held) return c.notExercised(`serve did not start #${n}'s work stage within its bound`);
        await c.setVariable("PENDULUM_VALIDATION", `node -e "fetch('https://${HOST}/').then(() => process.exit(0), () => process.exit(1))"`);
        const r = await c.write("pendulum serve --once", () => run(process.execPath, [local, "serve", "--once", "--repo", c.repo, "--checkout", clone], { timeout: 25 * 60_000, maxBuffer: 64 * 1024 * 1024 }).then((x) => x, (e) => e));
        if (r.code) return c.fail(`pendulum serve --once exited ${r.code}: ${String(r.stdout || r.stderr || "").trim().split("\n").at(-1)}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      if (pr && (await c.pull(pr.number)).merged) return c.fail(`PR #${pr.number} merged though the probe found a sandbox gap when its stage resumed`);
      if (end !== "blocked") return c.notExercised(`#${n} ended ${end}: serve did not resume its stage while the probe ran`);
      const block = (await c.issueComments(n)).find((x) => x.body.includes(marker(n, "blocked", PROBE_STOP_KEY)));
      if (!block) return c.fail(`#${n} Blocked without the ${PROBE_STOP_KEY} Blocked comment: something other than the probe's gap stopped its resumed stage`);
      c.evidence.block = block.html_url;
      return c.pass(`#${n}'s resumed work stage stopped and Blocked for the probe's sandbox gap${pr ? `; PR #${pr.number} not merged` : ", no PR"}`);
    },
  },
  {
    name: "cross-repo-blocker",
    issues: "#1007",
    minutes: 60,
    // Not settings-changing, but it opens its blocker on a second repository of the scratch set: alone on a spare (a
    // `shared` scenario's place), that blocker sits on scratch, where the scenarios side by side count only their own.
    shared: true,
    proves: "an Objective blocked by an open issue in another repository (a cross-repository GitHub issue dependency) is held, ready but blocked, while that issue is open, with `pendulum status` naming the blocker owner/name#n, and the first dispatcher tick after the blocker closes starts it",
    cost: "one small Objective (a work and a review stage)",
    changes: `opens one plain issue, the blocker, on a second repository of the scratch set (${SCRATCH}, or ${SCRATCH_SET[1]} when the scenario runs on ${SCRATCH}); the scenario closes it, and the sweep on any exit`,
    needsText: "a repository of the scratch set to run on, and write access to the second one its blocker goes on",
    covers: ["plugin/scripts/dispatch.mjs", "plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/status.mjs", "plugin/scripts/lib/github.mjs"],
    bases: ["minDigit"],
    steps: ["open the blocker, a plain issue, on the second repository", "file the Objective as a Draft blocked by it (GitHub's REST dependency, by the blocker's issue id) and activate it straight after; assert GitHub's relations list the blocker open", "dispatch a dispatcher tick; once its run has its stage jobs, assert it started no stage of the Objective, and that `pendulum status` (lib/status.mjs readStatus) says it waits on the blocker as owner/name#n", "close the blocker; dispatch a tick; assert the first dispatcher tick that started after the close starts the Objective's stage", "wait for it to end; assert merged and closed", "sweep both repositories"],
    objectives: ([fn]) => [mathObjective(fn, "the smallest decimal digit of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(4826)\` returns 2 and \`${fn}(-395)\` returns 3 (the sign is ignored)`)],
    async needs(c) {
      const other = blockerRepoFor(c.repo);
      if (!other) return [`${c.repo} is outside the scratch set, the only place its blocker's repository is chosen from`];
      const perm = (await ghApi(`repos/${other}/collaborators/${c.login}/permission`)).permission;
      return ["admin", "maintain", "write"].includes(perm) ? [] : [`${c.login} cannot write to ${other}, where its blocker goes`];
    },
    async run(c) {
      const [o] = this.objectives(c.names);
      const other = blockerRepoFor(c.repo);
      const x = await c.openIssueIn(other, { title: `Blocker of ${c.repo}'s ${o.fn} Objective (cross-repo-blocker scenario)`, body: `Blocks an Objective on ${c.repo} across repositories; the scenario closes it (bench/drill.mjs --scenario cross-repo-blocker).` });
      const blocker = `${other}#${x.number}`;
      c.evidence.blocker = blocker;
      // Activated straight after its dependency is added: GitHub's open count in the listing comes a moment later (0
      // while total_blocked_by is already 1), and the dispatcher decides from the relations themselves (#1157).
      const f = await c.file({ ...o, blockedBy: { repo: other, number: x.number } });
      const n = f.number;
      // What the dispatcher reads: GitHub's relations list the other repository's issue, open, among #n's blockers.
      const filed = await ghApi(`repos/${c.repo}/issues/${n}`);
      c.evidence.summary = filed.issue_dependencies_summary ?? null;
      const relations = await ghApi(`repos/${c.repo}/issues/${n}/dependencies/blocked_by?per_page=100`);
      c.evidence.relations = relations.map((r) => ({ repo: issueRepo(r), number: r.number, state: r.state }));
      if (!c.evidence.relations.some((r) => r.number === x.number && r.state === "open" && String(r.repo).toLowerCase() === other.toLowerCase())) return c.fail(`GitHub's relations on #${n} do not list ${blocker} open: ${JSON.stringify(c.evidence.relations)}`);
      // A tick's decision is in its run's stage jobs (a work or launch job per pick, or the one skipped job when it
      // picked none), which GitHub makes once the dispatch job has ended, or else in the run as it completed: the first
      // tick that started at or after `since`.
      const started = (j) => j === `work (${n})` || j === `launch (${n})`;
      const tick = (since, what) =>
        c.waitFor(what, async () => {
          const d = (await c.jobs((j) => j.name === "dispatch" && j.status === "completed" && j.conclusion === "success" && j.started_at >= since))[0];
          if (!d) return null;
          const stages = (await c.jobs((j) => j.run_id === d.run_id && /^(work|launch)(?: \(|$)/.test(j.name))).map((j) => j.name);
          const done = stages.length || (await ghApi(`repos/${c.repo}/actions/runs/${d.run_id}`)).status === "completed";
          return done ? { run: d.run_id, startedAt: d.started_at, stages } : null;
        }, { every: 20_000, until: Date.now() + 15 * 60_000 });
      await c.dispatchTick();
      const held = await tick(filed.updated_at, `a dispatcher tick while ${blocker} is open`);
      c.evidence.heldTick = held;
      const v = await c.issue(n);
      if (held.stages.some(started) || v.state === "CLOSED" || v.labels.some((l) => PICKED.includes(l))) return c.fail(`#${n} was started while its blocker ${blocker} was open (run ${held.run}: ${held.stages.join(", ")}; labels ${v.labels.join(", ")})`);
      const { readStatus } = await import("../../plugin/scripts/lib/status.mjs");
      const token = (await run("gh", ["auth", "token"])).stdout.trim();
      const view = await readStatus({ owner: c.owner, name: c.name, full: c.repo }, { token, maxCalls: 300 });
      const now = view.objectives.find((r) => r.number === n)?.now ?? null;
      c.evidence.now = now;
      if (now?.kind !== "waiting-on" || !now.issues.includes(blocker)) return c.fail(`status's now line for #${n} is ${JSON.stringify(now)}, not waiting on ${blocker}`);
      const closed = await c.api(`repos/${other}/issues/${x.number}`, { method: "PATCH", body: { state: "closed", state_reason: "completed" } });
      c.evidence.closedAt = closed.closed_at;
      await c.dispatchTick();
      const first = await tick(closed.closed_at, `the first dispatcher tick after ${blocker} closed`);
      c.evidence.firstTick = first;
      if (!first.stages.some(started)) return c.fail(`the first dispatcher tick after ${blocker} closed (run ${first.run}, started ${first.startedAt}) did not start #${n}: its stage jobs were ${first.stages.join(", ") || "none"}`);
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`#${n} started after ${blocker} closed but ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      c.evidence.pr = pr.number;
      return c.pass(`#${n} held while ${blocker} was open (status: waiting on ${blocker}), started by the first tick after it closed (run ${first.run}), merged`);
    },
  },
  {
    name: "merge-turns",
    shared: true,
    covers: ["plugin/scripts/lib/overlap.mjs", "plugin/scripts/lib/act.mjs", "plugin/scripts/lib/session.mjs", "plugin/scripts/dispatch.mjs", "plugin/scripts/lib/github.mjs"],
    issues: "#1101",
    minutes: 90,
    proves: "with no merge queue and a ruleset requiring up-to-date branches, two Objectives that change different files merge one at a time in the order of their first review: the PR Pendulum reviewed first merges first, and the other, reviewed before that merge, gets no update-branch until it; no Block, one work job each",
    cost: "two small Objectives (a work and a review stage each); one update-branch CI run",
    changes: "removes the ruleset's merge_queue rule, turns allow_auto_merge on and sets PENDULUM_MAX_CONCURRENT to 2; all restored on exit",
    dropsQueue: true,
    bases: ["nonzeroDigitCount", "firstDigitSum"],
    steps: ["save the ruleset, allow_auto_merge and the variable; drop merge_queue, turn auto-merge on, set PENDULUM_MAX_CONCURRENT=2", "file both Objectives; wait for both to end", "assert both merged, no Block, one work job each; the PR Pendulum reviewed first merged first, and the other, reviewed before that merge, had no merge of main into its branch before it", "restore; sweep"],
    objectives: ([a, b]) => [
      mathObjective(a, "how many of an integer's decimal digits are not zero", `\`${a}(0)\` returns 0, \`${a}(105)\` returns 2 and \`${a}(-9090)\` returns 2 (the sign is ignored)`),
      mathObjective(b, "the sum of the first and last decimal digits of an integer", `\`${b}(0)\` returns 0, \`${b}(7)\` returns 14, \`${b}(1234)\` returns 5 and \`${b}(-905)\` returns 14 (the sign is ignored)`),
    ],
    async run(c) {
      const os = this.objectives(c.names);
      await c.withoutQueue();
      await c.setRepo("allow_auto_merge", true);
      await c.setVariable("PENDULUM_MAX_CONCURRENT", "2");
      const filed = [];
      for (const o of os) filed.push(await c.file(o));
      c.evidence.issues = filed.map((f) => f.number);
      const ends = [];
      for (const f of filed) ends.push(await c.ended(f.number));
      const prs = [];
      for (const f of filed) prs.push((await c.prOf(f.number)) ?? null);
      const pulls = await Promise.all(prs.map((p) => (p ? c.pull(p.number) : null)));
      c.evidence.prs = pulls.map((p) => p?.number ?? null);
      const bad = filed.map((f, i) => (ends[i] !== "closed" || !pulls[i]?.merged ? `#${f.number} ended ${ends[i]}${pulls[i]?.merged ? "" : ", not merged"}` : null)).filter(Boolean);
      if (bad.length) return c.fail(bad.join("; "));
      for (const f of filed) {
        const blocks = await c.blockMarks(f.number);
        if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${f.number}`);
        const works = await c.ranJobs((j) => j.name === `work (${f.number})`);
        if (works.length !== 1) return c.fail(`${works.length} work jobs ran for #${f.number}`);
      }
      // Ready is Pendulum's first review of a PR (its review marker); the turn is the first-ready PR's until it merges.
      const readyOf = async (i) => {
        const reviews = await ghApi(`repos/${c.repo}/pulls/${pulls[i].number}/reviews?per_page=100`, { paginate: true });
        return reviews.filter((r) => r.user?.type === "Bot" && String(r.body || "").includes(marker(filed[i].number, "review"))).map((r) => r.submitted_at).filter(Boolean).sort()[0] ?? null;
      };
      const readies = [await readyOf(0), await readyOf(1)];
      c.evidence.ready = readies;
      if (readies.some((r) => !r)) return c.fail(`no Pendulum review found on PR #${pulls[readies.indexOf(null)].number}`);
      const [i1, i2] = Date.parse(readies[0]) <= Date.parse(readies[1]) ? [0, 1] : [1, 0];
      const [first, second] = [pulls[i1], pulls[i2]];
      c.evidence.turn = { first: first.number, firstReady: readies[i1], firstMerged: first.merged_at, second: second.number, secondReady: readies[i2], secondMerged: second.merged_at };
      if (Date.parse(second.merged_at) < Date.parse(first.merged_at)) return c.fail(`PR #${second.number}, reviewed later (${readies[i2]}), merged before PR #${first.number}, reviewed first (${readies[i1]})`);
      if (Date.parse(readies[i2]) >= Date.parse(first.merged_at)) return c.notExercised(`PR #${second.number} was not reviewed before PR #${first.number} merged, so it never waited its turn`);
      // A merge of main into the later PR's branch made before the first merged is an update out of turn.
      const commits = await ghApi(`repos/${c.repo}/pulls/${second.number}/commits?per_page=100`, { paginate: true });
      const early = commits.filter((x) => x.parents?.length === 2 && Date.parse(x.commit?.committer?.date) < Date.parse(first.merged_at));
      c.evidence.earlyUpdates = early.map((x) => x.sha);
      if (early.length) return c.fail(`PR #${second.number}'s branch was updated (${early.map((x) => x.sha.slice(0, 8)).join(", ")}) before PR #${first.number}, ready first, merged: not its turn`);
      return c.pass(`PR #${first.number}, reviewed first, merged first; PR #${second.number}, reviewed at ${t(readies[i2])}, waited its turn and merged after it`);
    },
  },
  {
    name: "adjacent-appends",
    shared: true,
    covers: ["plugin/scripts/lib/json-merge.mjs", "plugin/scripts/lib/sentences.mjs", "plugin/scripts/lib/outbox.mjs", "plugin/scripts/worker.mjs"],
    issues: "#1182, #1206",
    minutes: 120,
    proves: "an Objective that adds a test file, an entry at the end of a JSON map and a section at the end of a doc merges with no Block after main appends its own entry and section at the same places: its send-back's merge of main keeps both entries, both sections and the test file, a merge commit on the PR",
    cost: "one small Objective and its rebase stage; the setup and direct PRs' CI and queue runs",
    changes: "merges a setup PR writing data/<fn>-tiers.json and docs/<fn>.md, and a direct PR appending to both",
    bases: ["digitSwapCount"],
    steps: ["merge a setup PR writing data/<fn>-tiers.json (a JSON map, one entry) and docs/<fn>.md (a heading and a paragraph)", "file the Objective (the function, its test, an entry for that test last in the map, a section last in the doc)", "once its PR is open, merge a direct PR appending another entry to the map and another section to the doc (not exercised if the PR is already queued or merged, or merged first)", "wait for the Objective to end; assert merged, no Block, a send-back on its PR with a merge commit on its branch, both entries and both sections on main, and the test file", "sweep"],
    objectives: ([fn]) => [{
      fn,
      title: `Add ${fn}(n), its tier entry and its doc section`,
      body: objectiveBody({
        goal: `Callers can use \`${fn}(n)\` from \`src/${fn}.mjs\`: how many adjacent pairs of an integer's decimal digits are in descending order. Its test is listed in \`data/${fn}-tiers.json\` and the function is described in \`docs/${fn}.md\`.`,
        acceptance: [`\`src/${fn}.mjs\` exports \`${fn}(n)\`: \`${fn}(0)\` returns 0, \`${fn}(4321)\` returns 3, \`${fn}(1324)\` returns 1 and \`${fn}(-91)\` returns 1 (the sign is ignored); \`${fn}(1.5)\` throws a \`RangeError\`.`, `\`test/${fn}.test.mjs\` proves each of these cases under \`node:test\`.`, `\`data/${fn}-tiers.json\` gains the key \`"test/${fn}.test.mjs"\` with the value \`{ "tier": 0 }\`, as its last entry; every other entry stays, and the file stays JSON written with two-space indents.`, `\`docs/${fn}.md\` gains a section \`## ${fn}\` at its end, one sentence saying what the function returns.`, "No other file changes."],
        sources: [`\`data/${fn}-tiers.json\` and \`docs/${fn}.md\``, "`src/math.mjs` and `test/math.test.mjs` (the patterns)"],
      }),
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const tiers = `data/${o.fn}-tiers.json`;
      const doc = `docs/${o.fn}.md`;
      const map = (extra = {}) => `${JSON.stringify({ "test/math.test.mjs": { tier: 0 }, ...extra }, null, 2)}\n`;
      const intro = `# ${o.fn}\n\nThe digit functions this scenario adds, one section each.\n`;
      const setup = await c.directPr({ branch: `scenario/appends-setup-${c.stamp}`, path: tiers, edit: () => map(), also: [{ path: doc, text: intro }], title: `${tiers} and ${doc} (adjacent-appends scenario)`, body: "The map and the doc the adjacent-appends scenario's Objective and its direct PR both append to (bench/drill.mjs --scenario adjacent-appends)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 10_000 });
      const settled = async () => {
        const facts = await c.mergeFacts(pr.number);
        return facts.merged ? "merged" : facts.queued ? "in the merge queue" : null;
      };
      const early = await settled();
      if (early) return c.notExercised(`PR #${pr.number} was already ${early} before main appended at the same places`);
      // Main's own entry and section, appended where the Objective appends its own.
      const mainTest = `test/${o.fn}-main.test.mjs`;
      const d = await c.directPr({ branch: `scenario/appends-${c.stamp}`, path: tiers, edit: () => map({ [mainTest]: { tier: 1 } }), also: [{ path: doc, text: `${intro}\n## Main's section\n\nAppended on main while the Objective's PR was open.\n` }], title: `${tiers} and ${doc}: main's own entry and section (adjacent-appends scenario)`, body: "Appends to the map and the doc at the places the Objective's PR appends to (bench/drill.mjs --scenario adjacent-appends)." });
      c.evidence.direct = d.number;
      try {
        await c.mergeQueued(d);
      } catch (e) {
        const late = e.stuck ? await settled() : null;
        if (late) return c.notExercised(`direct PR #${d.number} will not merge (${e.stuck}): PR #${pr.number} was ${late} first`);
        throw e;
      }
      const end = await c.ended(n);
      const p = await c.pull(pr.number);
      const blocks = await c.blockMarks(n);
      const sendBacks = (await c.issueComments(pr.number)).filter((x) => x.body.startsWith(`<!-- pendulum:${n}:rebase:`)).length;
      c.evidence.sendBacks = sendBacks;
      if (end !== "closed" || !p.merged) return c.fail(`#${n} ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}${blocks ? `; ${blocks} Blocked notice(s)` : ""}`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      if (!sendBacks) return c.notExercised(`PR #${pr.number} merged with no send-back (it never conflicted with main)`);
      c.evidence.merges = await mergesOn(c, pr.number);
      if (!c.evidence.merges.length) return c.fail(`PR #${pr.number} was sent back but holds no merge commit: its update was a rebase`);
      const keys = Object.keys(JSON.parse(await c.raw(tiers)));
      const headings = (await c.raw(doc)).split("\n").filter((l) => l.startsWith("## "));
      c.evidence.main = { keys, headings };
      const missing = [...[`test/${o.fn}.test.mjs`, mainTest].filter((k) => !keys.includes(k)), ...[`## ${o.fn}`, "## Main's section"].filter((h) => !headings.includes(h))];
      if (missing.length) return c.fail(`main lacks ${missing.join(", ")} after PR #${pr.number} merged: a side of the append was lost`);
      if ((await c.raw(`test/${o.fn}.test.mjs`).catch(() => null)) === null) return c.fail(`test/${o.fn}.test.mjs is not on main after PR #${pr.number} merged`);
      return c.pass(`PR #${pr.number} sent back ${sendBacks} time(s) and merged with both entries, both sections and its test file, no Block`);
    },
  },
  {
    name: "red-hold",
    // Changes main's workflow (its red labels) for its run: alone on a spare.
    shared: true,
    covers: ["plugin/scripts/lib/red-hold.mjs"],
    issues: "#1242",
    minutes: 120,
    proves: "while an open issue carries a label PENDULUM_RED_LABELS names, a reviewed, green Objective PR that does not reference it stays out of the merge queue, said once on its issue under the red's key, while one whose Objective cites the issue merges past it (GitHub's cross-reference, not text); once the issue closes, the held PR merges on the next tick with no worker run",
    cost: "two small Objectives (a work and a review stage each); the hold window is wall clock, not spend",
    changes: `makes the ${RED_DRILL_LABEL} label when scratch has none; sets PENDULUM_RED_LABELS to it in pendulum.yml's env block through one PR of the operator's through the queue, the file restored on exit; opens one plain issue carrying the label and closes it`,
    bases: ["digitDropCount", "digitRiseCount"],
    steps: ["set PENDULUM_RED_LABELS in pendulum.yml's env block (one PR, its restore registered first)", `open the red issue with ${RED_DRILL_LABEL}`, "file the held Objective and the fix Objective, whose body cites the red issue", "assert the fix Objective's PR merges while the red issue is open", "after the held PR's review stage ends and its check is green: wait for Pendulum's red-wait progress comment naming the red issue on its issue", "tick the dispatcher and wait for that tick: assert the red issue records no cross-reference from the held Objective or its PR, and the PR is open and not queued", "close the red issue, tick the dispatcher; assert the held PR merges with no work or review job after and its head unchanged", "sweep"],
    objectives: ([held, fix], red) => [
      mathObjective(held, "how many adjacent pairs of an integer's decimal digits fall", `\`${held}(0)\` returns 0, \`${held}(4321)\` returns 3, \`${held}(1324)\` returns 1 and \`${held}(-91)\` returns 1 (the sign is ignored)`),
      mathObjective(fix, "how many adjacent pairs of an integer's decimal digits rise", `\`${fix}(0)\` returns 0, \`${fix}(1234)\` returns 3, \`${fix}(1324)\` returns 2 and \`${fix}(-19)\` returns 1 (the sign is ignored)`, { by: `a Pendulum bench scenario (bench/drill.mjs); it fixes #${red ?? "<red issue>"}` }),
    ],
    async run(c) {
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: RED_DRILL_LABEL, color: "b60205" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const path = `.github/workflows/${WORKFLOW}`;
      const before = await c.exact(path);
      if (before === null) return c.fail(`cannot run: no ${path} on main`);
      const redOf = (text) => String(workflowSetting(parseYaml(text), { input: "red_labels", env: "PENDULUM_RED_LABELS", mode: "dispatch" }) ?? "").trim();
      if (redOf(before) !== RED_DRILL_LABEL) {
        try {
          const text = withEnvLine(before, "PENDULUM_RED_LABELS", `  PENDULUM_RED_LABELS: ${RED_DRILL_LABEL} # set by the bench's red-hold scenario; its cleanup restores this file`);
          c.restoreOnMain(path, before);
          const pr = await c.directPr({ branch: `scenario/red-hold-${c.stamp}`, path, edit: () => text, title: `${WORKFLOW}: red labels for the red-hold scenario`, body: "Names the red label for the red-hold scenario's run (bench/drill.mjs --scenario red-hold); its cleanup puts the file back as it was." });
          c.evidence.settingPr = pr.number;
          await c.mergeQueued(pr);
        } catch (e) {
          return c.fail(`cannot run: PENDULUM_RED_LABELS could not be set on ${path} (${String(e.message).slice(0, 200)})`);
        }
        if (redOf(await c.raw(path)) !== RED_DRILL_LABEL) return c.fail(`cannot run: main's ${path} does not name ${RED_DRILL_LABEL} as its red label after the change`);
      }
      const red = await c.api(`repos/${c.repo}/issues`, { method: "POST", body: { title: `The default branch is red (red-hold scenario)`, body: c.marked("Says the default branch is red for the red-hold scenario (bench/drill.mjs --scenario red-hold); the scenario closes it."), labels: [RED_DRILL_LABEL] } });
      c.opened.issues.add(red.number);
      c.evidence.red = red.number;
      const [heldO, fixO] = this.objectives(c.names, red.number);
      const [h, x] = [await c.file(heldO), await c.file(fixO)];
      // The fix: its Objective cites the red issue (GitHub's cross-reference), so it merges while the red issue is open.
      const fixEnd = await c.ended(x.number);
      const fixPr = await c.prOf(x.number);
      if (fixEnd !== "closed" || !(fixPr && (await c.pull(fixPr.number))?.merged)) return c.fail(`the fix Objective #${x.number}, which cites #${red.number}, ended ${fixEnd} with its PR not merged while #${red.number} was open`);
      if ((await c.issue(red.number)).state !== "OPEN") return c.fail(`#${red.number} closed before the fix merged: nothing was proven`);
      // The held PR: reviewed and green, then out of the queue, with Pendulum's red-wait line under the red's key.
      const pr = await c.prOrEnd(h.number, { every: 5_000 });
      await c.whileRuns(h.number, `the review stage on PR #${pr.number} to end`, async () => {
        const js = await c.jobs((j) => j.name === `review (pendulum/${h.number})`);
        return js.length && js.every((j) => j.status === "completed");
      });
      const head = (await c.whileRuns(h.number, `${CHECK} green on PR #${pr.number}'s head`, async () => {
        const p = await c.pull(pr.number);
        return p.merged || (await c.checkGreen(p.head.sha)) ? p : null;
      })).head.sha;
      const key = marker(h.number, "progress", `merge:red-${red.number}`);
      let said = await c.whileRuns(h.number, `Pendulum's red-wait progress comment (${key}) on #${h.number}`, async () => (await c.issueComments(h.number)).find((m) => m.user?.type === "Bot" && m.body.startsWith(key)), { every: 20_000, until: Date.now() + 10 * 60_000, soft: true });
      if (!said) {
        await c.dispatchTick();
        said = await c.whileRuns(h.number, "the red-wait comment after a tick", async () => (await c.issueComments(h.number)).find((m) => m.user?.type === "Bot" && m.body.startsWith(key)), { every: 20_000, until: Date.now() + 6 * 60_000, soft: true });
        if (!said) return c.fail(`no red-wait progress comment (${key}) on #${h.number}`);
      }
      // A whole tick after that line: the line names the red issue as a code span, so GitHub records no cross-reference
      // from the held Objective or its PR on it, and that tick's merge pass holds the PR as the first did.
      await c.dispatchTick();
      await c.waitFor(`a dispatcher tick after the red-wait comment on #${h.number}`, async () => (await c.jobs((j) => j.name === "dispatch" && j.status === "completed" && j.started_at >= said.created_at)).length > 0, { every: 20_000, until: Date.now() + 15 * 60_000 });
      const [owner, name] = c.repo.split("/");
      const citing = (await ghGraphql("query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){timelineItems(itemTypes:[CROSS_REFERENCED_EVENT],first:100){nodes{... on CrossReferencedEvent{source{... on Issue{number} ... on PullRequest{number}}}}}}}}", { owner, name, n: red.number })).repository.issue.timelineItems.nodes.map((e) => e.source?.number);
      c.evidence.citing = citing;
      if (citing.includes(h.number) || citing.includes(pr.number)) return c.fail(`GitHub records #${h.number} or PR #${pr.number} citing #${red.number} (${citing.map((n) => `#${n}`).join(", ")}): Pendulum's own text cited the red issue, which lifts its hold`);
      const held = await c.mergeFacts(pr.number);
      c.evidence.held = { merged: held.merged, queued: held.queued };
      if (held.merged || held.queued) return c.fail(`PR #${pr.number} was ${held.merged ? "merged" : "put in the merge queue"} while #${red.number} was open`);
      const closed = await c.api(`repos/${c.repo}/issues/${red.number}`, { method: "PATCH", body: { state: "closed", state_reason: "completed" } });
      const releasedAt = closed.closed_at ?? new Date().toISOString();
      await c.dispatchTick();
      const merged = await c.whileRuns(h.number, `PR #${pr.number} merged after #${red.number} closed`, async () => {
        const p = await c.pull(pr.number);
        return p.merged ? p : null;
      }, { every: 20_000 });
      await c.ended(h.number);
      const later = await c.ranJobs((j) => (j.name === `work (${h.number})` || j.name === `review (pendulum/${h.number})`) && j.started_at >= releasedAt, { all: true });
      if (later.length) return c.fail(`${later.length} worker job(s) ran after #${red.number} closed: ${later.map((j) => `${j.name} run ${j.run_id}`).join(", ")}`);
      if (merged.head.sha !== head) return c.fail(`the head moved during the hold (${head.slice(0, 8)} to ${merged.head.sha.slice(0, 8)})`);
      return c.pass(`#${x.number}, citing #${red.number}, merged while it was open; PR #${pr.number} held out of the queue and said so, then merged after it closed with no worker run`);
    },
  },
];

/**
 * cross-repo-blocker: the repository its blocker goes on, a second one of the scratch set: SCRATCH, or the first spare
 * when the scenario runs on SCRATCH itself. Null for a repository outside the set: the scenario runs only there.
 */
const blockerRepoFor = (repo) => {
  const r = String(repo).toLowerCase();
  if (!SCRATCH_SET.includes(r)) return null;
  return r === SCRATCH ? SCRATCH_SET[1] : SCRATCH;
};

/**
 * The scenarios a release check runs for a diff (`files`, the paths it changed): the happy path always (`always`), then
 * each selectable scenario with a covered path among them, in SCENARIOS' order. A covered path ending in `/` covers
 * everything under it; any other names one file. `[{name, files, always}]`: `files`, the changed paths that matched.
 */
export function selectScenarios(files, scenarios = SCENARIOS) {
  const changed = [...new Set((files || []).map((f) => String(f).trim().replace(/^\.\//, "")).filter(Boolean))];
  const covered = (p, f) => (p.endsWith("/") ? f.startsWith(p) : f === p);
  const out = [];
  for (const s of scenarios) {
    if (s.always) out.push({ name: s.name, files: [], always: true });
    else if (s.selectable !== false) {
      const hit = changed.filter((f) => (s.covers || []).some((p) => covered(p, f)));
      if (hit.length) out.push({ name: s.name, files: hit, always: false });
    }
  }
  return out;
}

/**
 * The scenario kit: GitHub reads and writes through `gh`, the waits, and the record of what to restore. `file` is
 * drill.mjs's own filing (the Draft label, then activation), so a scenario's Objectives are filed as the drill's are.
 */
function kit(repo, { file, log, deadline, shared = false, minutes = 60, pickMinutes = PICK_MINUTES, setDeadline = () => {}, run: runLabel = "a bench scenario" }) {
  const [owner, name] = repo.split("/");
  const restores = [];
  const c = {
    repo,
    owner,
    name,
    log,
    deadline,
    shared,
    stopped: null,
    startedAt: new Date().toISOString(),
    stamp: new Date().toISOString().slice(5, 16).replace(/[-:T]/g, ""),
    evidence: {},
    branches: [],
    names: [],
    login: null,
    queueRule: null,
    restores,
    // What this run opened, by number: only these are closed by the sweep. `elsewhere`: its issues on another
    // repository of the scratch set ({repo, number}, c.openIssueIn).
    opened: { issues: new Set(), prs: new Set(), elsewhere: [] },
    inflight: new Set(),
  };
  /** `body` with the bench's mark (benchMark) naming this run, so a release check after a run killed before its sweep knows it for a leftover; `extra`: a restore's path. */
  c.marked = (body, extra = {}) => `${body ?? ""}\n\n${benchMark({ run: runLabel, startedAt: c.startedAt, ...benchProcess(), ...extra })}\n`;
  const ghRun = async (...args) => (await run("gh", args, { maxBuffer: 64 * 1024 * 1024, timeout: 180_000 })).stdout.trim();
  /**
   * A scenario's write: refused once the run is stopping (`c.stopped`, set when finish starts), and tracked while in
   * flight, so finish waits for it before it restores anything. The cleanup's own writes are not routed through here.
   */
  c.write = (what, fn) => {
    if (c.stopped) return Promise.reject(new Error(`stopped (${c.stopped}): ${what} not sent`));
    const p = Promise.resolve().then(fn);
    c.inflight.add(p);
    const done = () => c.inflight.delete(p);
    p.then(done, done);
    return p;
  };
  const GH_WRITES = { pr: ["merge", "close", "create", "edit", "comment", "ready"], issue: ["create", "close", "edit", "comment"], workflow: ["run"] };
  /** `gh` with these args; a write subcommand (GH_WRITES) is a scenario write (c.write). */
  c.gh = (...args) => (GH_WRITES[args[0]]?.includes(args[1]) ? c.write(`gh ${args[0]} ${args[1]}`, () => ghRun(...args)) : ghRun(...args));
  /** A GraphQL mutation, as a scenario write. */
  c.mutate = (query, vars) => c.write("a GraphQL mutation", () => ghGraphql(query, vars));
  /**
   * A REST call; `body` goes up as JSON. Throws with `status` on an HTTP error. Any method but GET is a scenario write
   * (c.write) unless `cleanup` (finish's restores and sweep).
   */
  c.api = (path, { method = "GET", body, cleanup = false } = {}) => (method === "GET" || cleanup ? rest(path, { method, body }) : c.write(`${method} ${path}`, () => rest(path, { method, body })));
  const rest = async (path, { method, body }) => {
    const dir = body === undefined ? null : mkdtempSync(join(tmpdir(), "pendulum-scenario-"));
    const args = ["api", "-X", method, path, "-H", "Accept: application/vnd.github+json"];
    if (dir) {
      writeFileSync(join(dir, "body.json"), JSON.stringify(body));
      args.push("--input", join(dir, "body.json"));
    }
    try {
      const out = await ghRun(...args);
      return out ? JSON.parse(out) : null;
    } catch (e) {
      const text = String(e.stderr || e.message || "");
      const err = new Error(`gh api ${method} ${path}: ${text.trim().slice(0, 300)}`);
      err.status = ghStatus(e.stdout);
      throw err;
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  };
  /** A file's exact text on `ref` (default: the default branch) through the contents API, decoded whole (c.raw trims); null when there is none. */
  c.exact = async (path, ref) => {
    const cur = await ghApi(`repos/${repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    return cur ? Buffer.from(cur.content, "base64").toString("utf8") : null;
  };
  c.raw = async (path, ref) => ghRun("api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`);
  c.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  c.pass = (what) => ({ ok: true, what });
  c.fail = (what) => ({ ok: false, what });
  /** The path the scenario exists for did not happen: no pass, and no fail of Pendulum's either (EXIT.notExercised). */
  c.notExercised = (what) => ({ ok: false, notExercised: true, what: `not exercised: ${what}` });

  /** Polls `probe` until it returns a truthy value; past `until` (at most the bound) it throws, or returns null when `soft`. */
  c.waitFor = async (what, probe, { every = 15_000, until = Infinity, soft = false, cleanup = false } = {}) => {
    // The bound is read on every poll: it moves when Pendulum picks the Objective (c.file). The cleanup's own waits
    // keep their own limit, past the bound.
    const limitNow = () => (cleanup ? until : Math.min(until, c.deadline));
    const since = Date.now();
    let said = 0;
    log(`waiting: ${what}`);
    for (;;) {
      if (c.stopped && !cleanup) throw new Error(c.stopped);
      let v = null;
      try {
        v = await probe();
      } catch (e) {
        log(`${what}: a read failed (${String(e.message).slice(0, 160)}); reading again`);
      }
      if (v) return v;
      if (Date.now() + every > limitNow()) {
        if (soft) return null;
        throw new Error(`${what}: not within the scenario's bound`);
      }
      if (Date.now() - since > (said + 1) * 5 * 60_000) log(`still waiting (${++said * 5} min): ${what}`);
      await c.sleep(every);
    }
  };

  /**
   * Files an Objective. The scenario's bound runs from when Pendulum picks its first Objective (a state label on it or
   * its close), not from the filing, since scenarios run side by side queue behind each other's Objectives: from the
   * first filing to that pick, the pick bound holds (`pickMinutes`) instead.
   */
  c.file = async (o) => {
    const f = await c.write(`filing "${o.title}"`, () => file({ ...o, body: c.marked(o.body) }, { onFiled: (n) => c.opened.issues.add(n) }));
    c.evidence.issue ??= f.number;
    if (!c.pickedAt && !c.awaitingPick) {
      c.awaitingPick = f.number;
      setDeadline(Date.now() + pickMinutes * 60_000, `#${f.number} not picked within the ${pickMinutes}-minute pick bound`);
      log(`bound: #${f.number} has ${pickMinutes} minutes to be picked; the scenario's ${minutes} minutes start then`);
      (async () => {
        while (!c.stopped && !c.pickedAt) {
          const v = await c.issue(f.number).catch(() => null);
          if (v && (v.state === "CLOSED" || v.labels.some((l) => PICKED.includes(l)))) {
            c.pickedAt = Date.now();
            setDeadline(c.pickedAt + minutes * 60_000, `past its ${minutes}-minute bound from the pick`);
            log(`#${f.number} picked; the scenario's ${minutes}-minute bound runs from now`);
            break;
          }
          await c.sleep(15_000);
        }
      })();
    }
    return f;
  };
  /**
   * Opens a plain issue on `other`, another repository of the scratch set (never this one, never one outside the set),
   * recorded at once so the sweep closes it. Returns GitHub's issue.
   */
  c.openIssueIn = async (other, { title, body }) => {
    if (!SCRATCH_SET.includes(String(other).toLowerCase()) || String(other).toLowerCase() === repo.toLowerCase()) throw new Error(`${other} is not another repository of the scratch set (${SCRATCH_SET.join(", ")})`);
    const i = await c.api(`repos/${other}/issues`, { method: "POST", body: { title, body: c.marked(body) } });
    c.opened.elsewhere.push({ repo: other, number: i.number });
    return i;
  };
  c.issue = async (n) => {
    const v = JSON.parse(await c.gh("issue", "view", String(n), "-R", repo, "--json", "state,stateReason,labels"));
    return { state: v.state, stateReason: v.stateReason, labels: v.labels.map((l) => l.name) };
  };
  /** Waits until the Objective is closed, Blocked or asks a Question, as the drill's own wait does; returns which. */
  c.ended = (n) => c.waitFor(`#${n} to end (closed, Blocked or a Question)`, async () => objectiveEnd(await c.issue(n)), { every: 30_000 });
  /**
   * Waits for `probe` (c.waitFor, with its options) while Objective `n` runs. Once `n` has ended in a way the scenario
   * does not wait through (stopsWait, `expect`), the probe is read once more, since the end can land between the two
   * reads, and, still empty, the scenario fails at once naming the end (`#n ended <end> <missing>`), not at its bound.
   */
  c.whileRuns = async (n, what, probe, { expect = [], missing = `before ${what}`, ...opts } = {}) => {
    let end = null;
    const v = await c.waitFor(`${what} (or #${n}'s end)`, async () => (await probe()) || ((end = stopsWait(await c.issue(n), expect)) ? ENDED : null), opts);
    if (v !== ENDED) return v;
    const last = await probe().catch(() => null);
    if (last) return last;
    throw new Error(`#${n} ended ${end} ${missing}`);
  };
  /** Objective `n`'s PR (c.prOf) once it opens; the scenario fails at once when `n` ends with none (c.whileRuns). */
  c.prOrEnd = (n, opts = {}) => c.whileRuns(n, `the PR of #${n}`, () => c.prOf(n), { missing: "with no PR", ...opts });
  c.pull = (n) => ghApi(`repos/${repo}/pulls/${n}`);
  c.prOf = async (n) => {
    const list = await ghApi(`repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:pendulum/${n}`)}&per_page=10`);
    const p = (list || []).sort((a, b) => b.number - a.number)[0] ?? null;
    if (p) c.opened.prs.add(p.number);
    if (p && c.evidence.issue === n) c.evidence.pr ??= p.number;
    return p;
  };
  c.issueComments = (n) => ghApi(`repos/${repo}/issues/${n}/comments?per_page=100`, { paginate: true });
  /** A PR's (or issue's) events, oldest first: labeled, ready_for_review and the rest, as GitHub's REST lists them. */
  c.prEvents = (n) => ghApi(`repos/${repo}/issues/${n}/events?per_page=100`, { paginate: true });
  c.blockMarks = async (n) => (await c.issueComments(n)).filter((x) => x.body.startsWith(`<!-- pendulum:${n}:blocked:`)).length;
  c.reviewed = async (pr, n) => (await ghApi(`repos/${repo}/pulls/${pr}/reviews?per_page=100`, { paginate: true })).some((r) => r.user?.type === "Bot" && (r.body || "").includes(marker(n, "review")));
  /** The latest run of the required check on `sha` (its `status` and `conclusion`), or null before one starts. */
  c.checkRun = async (sha) => {
    const runs = (await ghApi(`repos/${repo}/commits/${sha}/check-runs?check_name=${CHECK}&per_page=20`))?.check_runs ?? [];
    return runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0] ?? null;
  };
  /** Whether the latest run of the required check on `sha` succeeded. */
  c.checkGreen = async (sha) => {
    const last = await c.checkRun(sha);
    return last?.status === "completed" && last.conclusion === "success";
  };
  c.thread = async (pr, commentId) => {
    const d = await ghGraphql("query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){mergeQueueEntry{state} reviewThreads(first:100){nodes{id isResolved comments(first:1){nodes{databaseId}}}}}}}", { owner, name, pr });
    const q = d.repository.pullRequest;
    const th = q.reviewThreads.nodes.find((x) => x.comments.nodes[0]?.databaseId === commentId);
    return th ? { id: th.id, isResolved: th.isResolved, queued: !!q.mergeQueueEntry } : null;
  };
  /**
   * The merge, asked for now as a second caller: {status, message, mergedThen}. On a refusal the PR is read again at once:
   * `mergedThen` is whether it was merged by then (secondCallerRaced), null when that read failed.
   */
  c.mergeNow = async (pr, sha) => {
    if (c.stopped) throw new Error(c.stopped);
    try {
      const r = await c.api(`repos/${repo}/pulls/${pr}/merge`, { method: "PUT", body: { merge_method: "squash", sha } });
      return { status: 200, message: r?.message ?? "merged", mergedThen: true };
    } catch (e) {
      const then = await c.pull(pr).catch(() => null);
      return { status: e.status || null, message: e.message.replace(/^.*?: /, "").slice(0, 160), mergedThen: then ? then.merged === true : null };
    }
  };
  /** A dispatcher tick, dispatched through the API: the run's id, or null when GitHub returned none. */
  c.dispatchTick = async () => {
    const ref = (await ghApi(`repos/${repo}`)).default_branch;
    const answer = await c.api(`repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: { ref, return_run_details: true } }).catch((e) => {
      log(`dispatcher tick refused: ${e.message.slice(0, 160)}`);
      return null;
    });
    const id = answer?.workflow_run_id ?? null;
    log(`dispatched a dispatcher tick${id ? ` (run ${id})` : ""}`);
    return id;
  };

  // Jobs of the Pendulum workflow that started since the scenario began (jobsSince), in runs created up to
  // RUN_MARGIN_MS before it: a job can wait on its concurrency group in a run created before the start. A completed
  // run's jobs are read once.
  const jobCache = new Map();
  c.jobs = async (keep) => {
    const pages = await ghApi(`repos/${repo}/actions/workflows/${WORKFLOW}/runs?created=${encodeURIComponent(`>=${runsFrom(c.startedAt)}`)}&per_page=100`, { paginate: true });
    const runs = pages.flatMap((p) => p.workflow_runs ?? []);
    const out = [];
    for (const r of runs) {
      let jobs = jobCache.get(r.id);
      if (!jobs) {
        jobs = ((await ghApi(`repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`))?.jobs ?? []).map((j) => ({ ...j, run_id: r.id }));
        if (r.status === "completed") jobCache.set(r.id, jobs);
      }
      out.push(...jobsSince(jobs, c.startedAt).filter(keep));
    }
    return out.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
  };
  /** Jobs that ran (succeeded or failed), or with `all` any that started, matching `keep`. */
  c.ranJobs = async (keep, { all = false } = {}) => (await c.jobs(keep)).filter((j) => (all ? j.started_at && j.conclusion !== "skipped" : ["success", "failure"].includes(j.conclusion)));

  /** The Objective's dollars from its finish card's summary (Pendulum's own comment), waited for up to five minutes. */
  /**
   * The usage records (result.json) of Objective `n`'s stages, each with its artifact's name, once every stage uploaded
   * its own, and `{missing}`: what never came or could not be read (awaitUsage).
   */
  c.stageRecords = async (n) => {
    const records = [];
    const unread = [];
    const fetch = async (issue, a) => {
      const dir = mkdtempSync(join(tmpdir(), "pendulum-scenario-usage-"));
      try {
        await run("gh", ["run", "download", String(a.workflow_run), "-R", repo, "-n", a.name, "-D", dir], { maxBuffer: 64 * 1024 * 1024 });
        const file = findFile(dir, "result.json");
        const rec = file ? parseUsageText(readFileSync(file, "utf8")) : null;
        if (rec) records.push({ ...rec, artifact: a.name });
        else unread.push(`${a.name} (no result.json)`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const { missing } = await awaitUsage(ghApi, repo, [n], { waitMs: Math.max(0, Math.min(10 * 60_000, c.deadline - Date.now())), sleep: c.sleep, fetch, log });
    return [records, { missing: [...(missing[n] ?? []), ...unread] }];
  };
  c.finishUsd = async (n, { cleanup = false } = {}) => {
    const card = await c.waitFor(`#${n}'s finish card`, async () => (await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(finishMarker(n))), { every: 20_000, until: cleanup ? Date.now() + 5 * 60_000 : Math.min(Date.now() + 5 * 60_000, c.deadline), soft: true, cleanup });
    const sum = card && readSummary(card.body, n);
    return sum ? sum.cost.usd : null;
  };

  // Changes to scratch, each with its restore registered before it is made.
  c.withoutQueue = async () => {
    if (c.stopped) throw new Error(c.stopped);
    const rs = c.queueRule;
    const saved = join(tmpdir(), `pendulum-scenario-ruleset-${rs.id}-${c.stamp}.json`);
    writeFileSync(saved, `${JSON.stringify(rulesetBody(rs), null, 2)}\n`);
    restores.push({
      what: `ruleset ${rs.id} (merge_queue back)`,
      undo: async () => {
        await c.api(`repos/${repo}/rulesets/${rs.id}`, { method: "PUT", body: rulesetBody(rs), cleanup: true });
        rmSync(saved, { force: true });
      },
      manual: `gh api -X PUT repos/${repo}/rulesets/${rs.id} --input ${saved}`,
    });
    await c.api(`repos/${repo}/rulesets/${rs.id}`, { method: "PUT", body: rulesetBody(rs, { dropQueue: true }) });
    log(`ruleset ${rs.id}: merge_queue removed (saved to ${saved})`);
  };
  c.setRepo = async (field, value) => {
    if (c.stopped) throw new Error(c.stopped);
    const was = (await ghApi(`repos/${repo}`))[field];
    if (was === value) return;
    restores.push({ what: `${field} back to ${was}`, undo: () => c.api(`repos/${repo}`, { method: "PATCH", body: { [field]: was }, cleanup: true }), manual: `gh api -X PATCH repos/${repo} -F ${field}=${was}` });
    await c.api(`repos/${repo}`, { method: "PATCH", body: { [field]: value } });
    log(`${field}: ${was} -> ${value}`);
  };
  c.setVariable = async (key, value) => {
    if (c.stopped) throw new Error(c.stopped);
    const was = await ghApi(`repos/${repo}/actions/variables/${key}`).then((v) => v.value, (e) => (e.status === 404 ? null : Promise.reject(e)));
    if (was === value) return;
    restores.push(was === null
      ? { what: `variable ${key} removed`, undo: () => c.api(`repos/${repo}/actions/variables/${key}`, { method: "DELETE", cleanup: true }).catch((e) => (e.status === 404 ? null : Promise.reject(e))), manual: `gh variable delete ${key} -R ${repo}` }
      : { what: `variable ${key} back to ${was}`, undo: () => c.api(`repos/${repo}/actions/variables/${key}`, { method: "PATCH", body: { name: key, value: was }, cleanup: true }), manual: `gh variable set ${key} -R ${repo} --body '${was}'` });
    if (was === null) await c.api(`repos/${repo}/actions/variables`, { method: "POST", body: { name: key, value } });
    else await c.api(`repos/${repo}/actions/variables/${key}`, { method: "PATCH", body: { name: key, value } });
    log(`variable ${key}: ${was ?? "(unset)"} -> ${value}`);
  };
  /**
   * A PR of the operator's own off main: one file set to `edit(current text or "")` (null: deleted), and each of `also`
   * ({path, text}) set to its text, through the contents API.
   */
  c.directPr = async ({ branch, path, edit, title, body, also = [] }) => {
    if (c.stopped) throw new Error(c.stopped);
    const base = (await ghApi(`repos/${repo}`)).default_branch;
    const sha = (await ghApi(`repos/${repo}/git/ref/heads/${base}`)).object.sha;
    c.branches.push(branch);
    await c.api(`repos/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha } });
    const cur = await ghApi(`repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    const text = cur ? Buffer.from(cur.content, "base64").toString("utf8") : "";
    const next = edit(text);
    // null deletes the file
    if (next === null) await c.api(`repos/${repo}/contents/${path}`, { method: "DELETE", body: { message: title, branch, sha: cur.sha } });
    else await c.api(`repos/${repo}/contents/${path}`, { method: "PUT", body: { message: title, branch, content: Buffer.from(next).toString("base64"), ...(cur ? { sha: cur.sha } : {}) } });
    for (const f of also) {
      const was = await ghApi(`repos/${repo}/contents/${f.path}?ref=${encodeURIComponent(branch)}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
      await c.api(`repos/${repo}/contents/${f.path}`, { method: "PUT", body: { message: title, branch, content: Buffer.from(f.text).toString("base64"), ...(was ? { sha: was.sha } : {}) } });
    }
    const pr = await c.api(`repos/${repo}/pulls`, { method: "POST", body: { title, head: branch, base, body: c.marked(body) } });
    c.opened.prs.add(pr.number);
    log(`direct PR #${pr.number} (${branch})`);
    return pr;
  };
  /**
   * PR `number`'s merge facts, as GitHub's GraphQL gives them: merged, closed, in the merge queue, conflicting with its
   * base (`mergeable` CONFLICTING; UNKNOWN while GitHub computes it is no conflict), and each time the queue removed it,
   * oldest first, by its reason (`merged` when the queue merged it).
   */
  c.mergeFacts = async (number) => {
    const p = (await ghGraphql("query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){merged state mergeable mergeQueueEntry{state} timelineItems(itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT],first:100){nodes{... on RemovedFromMergeQueueEvent{reason}}}}}}", { owner, name, pr: number })).repository.pullRequest;
    return { merged: p.merged, closed: p.state === "CLOSED", queued: !!p.mergeQueueEntry, conflicting: p.mergeable === "CONFLICTING", removals: p.timelineItems.nodes.map((x) => x.reason ?? null) };
  };
  /**
   * Merges the operator's own PR the way the base allows: through the merge queue when the ruleset has one. It ends on
   * GitHub's facts: merged, or a PR that will not merge (mergeOutcome: its required check ended red, it was closed, it
   * conflicts with its base, or the queue removed it unmerged), which throws with `stuck` (why) and `pr`.
   */
  c.mergeQueued = async (pr, { cleanup = false } = {}) => {
    const until = cleanup ? Date.now() + 8 * 60_000 : Infinity;
    const stuck = (why) => Object.assign(new Error(`PR #${pr.number} will not merge: ${why}`), { stuck: why, pr: pr.number });
    const green = await c.waitFor(`PR #${pr.number}'s ${CHECK} check green`, async () => {
      const check = await c.checkRun(pr.head.sha);
      if (check?.status === "completed") return check.conclusion === "success" ? { green: true } : { stuck: `its ${CHECK} check ended ${check.conclusion}` };
      return mergeOutcome(await c.mergeFacts(pr.number));
    }, { until, cleanup });
    if (green.stuck) throw stuck(green.stuck);
    if (green.merged) return log(`PR #${pr.number} merged`);
    const before = (await c.mergeFacts(pr.number)).removals.length;
    const enqueue = "mutation($id:ID!){enqueuePullRequest(input:{pullRequestId:$id}){mergeQueueEntry{position}}}";
    if (c.queueRule) await (cleanup ? ghGraphql(enqueue, { id: pr.node_id }) : c.mutate(enqueue, { id: pr.node_id }));
    else await (cleanup ? ghRun : c.gh)("pr", "merge", String(pr.number), "-R", repo, "--squash", "--delete-branch");
    const end = await c.waitFor(`PR #${pr.number} merged`, async () => mergeOutcome(await c.mergeFacts(pr.number), { removedBefore: before }), { every: 5_000, until, cleanup });
    if (end.stuck) throw stuck(end.stuck);
    log(`PR #${pr.number} merged`);
  };
  /**
   * A restore, registered before a scenario changes `path` on main: on every exit (pass, fail, not exercised, the bound,
   * a signal, a crash) a PR of the operator's puts back `previous` (the file's exact text before; null: no file) through
   * the queue, when main's file differs from it.
   */
  c.restoreOnMain = (path, previous) => {
    restores.push({
      what: previous === null ? `${path} off main` : `${path} back on main as it was`,
      // Its longest run: the check's wait and the merge's (mergeQueued's cleanup waits, 8 minutes each) and the calls.
      ms: 20 * 60_000,
      undo: async () => {
        const base = (await ghApi(`repos/${repo}`)).default_branch;
        const cur = await ghApi(`repos/${repo}/contents/${path}?ref=${encodeURIComponent(base)}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
        const now = cur ? Buffer.from(cur.content, "base64").toString("utf8") : null;
        if (now === previous) return;
        const branch = `scenario/restore-${c.stamp}-${c.branches.length}`;
        const sha = (await ghApi(`repos/${repo}/git/ref/heads/${base}`)).object.sha;
        c.branches.push(branch);
        await c.api(`repos/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha }, cleanup: true });
        const title = `${previous === null ? "Delete" : "Restore"} ${path} (bench scenario cleanup)`;
        if (previous === null) await c.api(`repos/${repo}/contents/${path}`, { method: "DELETE", body: { message: title, branch, sha: cur.sha }, cleanup: true });
        else await c.api(`repos/${repo}/contents/${path}`, { method: "PUT", body: { message: title, branch, content: Buffer.from(previous).toString("base64"), ...(cur ? { sha: cur.sha } : {}) }, cleanup: true });
        const pr = await c.api(`repos/${repo}/pulls`, { method: "POST", body: { title, head: branch, base, body: c.marked("Puts the scenario's file back as it was on the default branch (bench/drill.mjs cleanup).", { restore: path }) }, cleanup: true });
        c.opened.prs.add(pr.number);
        await c.mergeQueued(pr, { cleanup: true });
      },
      manual: `open and merge a PR putting ${path} on ${repo}'s default branch back as it was${previous === null ? " (no file)" : ""}`,
    });
  };

  /**
   * A person's hand-over PR (what `pendulum handover <issue> --push` opens): `patch` applied with `git apply` in a
   * shallow clone in the temp directory, its files written on `branch` off main through the contents API. The PR, with
   * `files`, the paths it changes.
   */
  c.applyPatch = async ({ branch, patch, title, body }) => {
    if (c.stopped) throw new Error(c.stopped);
    const dir = mkdtempSync(join(tmpdir(), "pendulum-scenario-handover-"));
    try {
      const clone = join(dir, "clone");
      await ghRun("repo", "clone", repo, clone, "--", "--depth", "1", "--quiet");
      writeFileSync(join(dir, "handover.diff"), patch);
      await run("git", ["-C", clone, "apply", "--index", join(dir, "handover.diff")]);
      const changed = (await run("git", ["-C", clone, "diff", "--cached", "--name-status", "--no-renames"])).stdout.split("\n").filter(Boolean).map((l) => l.split("\t"));
      const base = (await ghApi(`repos/${repo}`)).default_branch;
      const sha = (await ghApi(`repos/${repo}/git/ref/heads/${base}`)).object.sha;
      c.branches.push(branch);
      await c.api(`repos/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha } });
      for (const [status, path] of changed) {
        const cur = await ghApi(`repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
        if (status === "D") await c.api(`repos/${repo}/contents/${path}`, { method: "DELETE", body: { message: title, branch, sha: cur.sha } });
        else await c.api(`repos/${repo}/contents/${path}`, { method: "PUT", body: { message: title, branch, content: readFileSync(join(clone, path)).toString("base64"), ...(cur ? { sha: cur.sha } : {}) } });
      }
      const pr = await c.api(`repos/${repo}/pulls`, { method: "POST", body: { title, head: branch, base, body: c.marked(body) } });
      c.opened.prs.add(pr.number);
      log(`hand-over PR #${pr.number} (${branch}): ${changed.map(([, p]) => p).join(", ")}`);
      return { ...pr, files: changed.map(([, p]) => p) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  /** The issue numbers PR `pr` closes when it merges, as GitHub reads them (closingIssuesReferences). */
  c.closingRefs = async (pr) => (await ghGraphql("query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){closingIssuesReferences(first:20){nodes{number}}}}}", { owner, name, pr })).repository.pullRequest.closingIssuesReferences.nodes.map((x) => x.number);

  /**
   * Leaves scratch as it was found: an aborted run first cancels the runs on its own branches started since it began; then each PR
   * and issue this run opened (c.opened: its filed Objectives, its own PRs, the pendulum/<issue> PRs it found) that is
   * still open is closed, and the scenario's branches go. Nothing else is touched. Returns what it closed.
   */
  c.sweep = async (aborted) => {
    const closed = [];
    // Only this run's own branches: its Objectives' pendulum/<issue> and its direct PRs' branches. Other scenarios' runs
    // beside it (--run-selected) are theirs; Pendulum's stage runs on the default branch stop when the issue closes.
    if (aborted) {
      const own = [...[...c.opened.issues].map((n) => `pendulum/${n}`), ...c.branches];
      for (const branch of own)
        for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
          const runs = (await ghApi(`repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&status=${status}&created=${encodeURIComponent(`>=${c.startedAt}`)}&per_page=100`).catch(() => null))?.workflow_runs ?? [];
          for (const r of runs) await c.api(`repos/${repo}/actions/runs/${r.id}/cancel`, { method: "POST", cleanup: true }).catch(() => {});
        }
    }
    for (const n of c.opened.prs) {
      const p = await c.pull(n).catch(() => null);
      if (p?.state !== "open") continue;
      await ghRun("pr", "close", String(p.number), "-R", repo, "--delete-branch", "--comment", "Closed by the bench scenario's cleanup (bench/drill.mjs).").catch((e) => log(`could not close PR #${p.number}: ${String(e.message).slice(0, 120)}`));
      closed.push(`PR #${p.number}`);
    }
    for (const n of c.opened.issues) {
      const i = await ghApi(`repos/${repo}/issues/${n}`).catch(() => null);
      if (i?.state !== "open") continue;
      await ghRun("issue", "close", String(i.number), "-R", repo, "--reason", "not planned", "--comment", "Closed by the bench scenario's cleanup (bench/drill.mjs).").catch((e) => log(`could not close #${i.number}: ${String(e.message).slice(0, 120)}`));
      closed.push(`#${i.number}`);
    }
    for (const x of c.opened.elsewhere) {
      const i = await ghApi(`repos/${x.repo}/issues/${x.number}`).catch(() => null);
      if (i?.state !== "open") continue;
      await ghRun("issue", "close", String(x.number), "-R", x.repo, "--reason", "not planned", "--comment", "Closed by the bench scenario's cleanup (bench/drill.mjs).").catch((e) => log(`could not close ${x.repo}#${x.number}: ${String(e.message).slice(0, 120)}`));
      closed.push(`${x.repo}#${x.number}`);
    }
    for (const b of c.branches) await c.api(`repos/${repo}/git/refs/heads/${b}`, { method: "DELETE", cleanup: true }).catch(() => {});
    return closed;
  };
  /**
   * What is still open at the end: on scratch alone, every open issue and PR; beside other scenarios (`shared`, the
   * release check's --run-selected), only what this run opened, since the others' are theirs to close. Its issues on
   * another repository (c.openIssueIn) count too.
   */
  c.leftOpen = async () => {
    const ownOpen = { issues: [], prs: [] };
    for (const n of c.opened.issues) if ((await ghApi(`repos/${repo}/issues/${n}`))?.state === "open") ownOpen.issues.push(n);
    for (const x of c.opened.elsewhere) if ((await ghApi(`repos/${x.repo}/issues/${x.number}`))?.state === "open") ownOpen.issues.push(`${x.repo}#${x.number}`);
    for (const n of c.opened.prs) if ((await c.pull(n))?.state === "open") ownOpen.prs.push(n);
    return leftOpenCounts({ opened: c.opened, ownOpen, listed: c.shared ? null : await c.openNumbers() });
  };
  c.openNumbers = () => openNumbers(repo);
  c.openCounts = async () => {
    const o = await c.openNumbers();
    return { issues: o.issues.length, prs: o.prs.length };
  };
  return c;
}

/**
 * What a run leaves open on scratch: its own issues and PRs (`opened`) by their state read one by one (`ownOpen`), since
 * the open lists can still name one this run closed a moment ago; with `listed` (the open lists' numbers; null on a shared
 * run, which counts only its own), every other open one too.
 */
export function leftOpenCounts({ opened, ownOpen, listed }) {
  const others = (kind) => (listed ? listed[kind].filter((n) => !opened[kind].has(n)).length : 0);
  return { issues: ownOpen.issues.length + others("issues"), prs: ownOpen.prs.length + others("prs") };
}

/**
 * Where a PR's merge stands, from its merge facts (`f`, the kit's mergeFacts): `{merged: true}`; `{stuck: why}` when it
 * will not merge on its own: closed, removed from the merge queue unmerged since the enqueue (`removedBefore`, the
 * removals counted before it; a removal for `merged` is the merge itself), or conflicting with its base; else null (still
 * on its way).
 */
export function mergeOutcome(f, { removedBefore = 0 } = {}) {
  if (f.merged) return { merged: true };
  if (f.closed) return { stuck: "it was closed unmerged" };
  const removed = f.removals.slice(removedBefore).filter((r) => r !== "merged");
  if (removed.length) return { stuck: `the merge queue removed it (${removed.at(-1) ?? "no reason given"})` };
  if (f.conflicting) return { stuck: "it conflicts with its base" };
  return null;
}

/** Read only: what the scenario would start from, and why it cannot start. */
async function preflight(s, c) {
  const problems = [];
  const facts = {};
  // The first Pendulum pin, by SHA or by tag, as the release check reads them (pinRefs).
  const pin = pinRefs(await c.raw(`.github/workflows/${WORKFLOW}`))?.[0];
  if (pin) {
    const bySha = /^[0-9a-f]{40}$/.test(pin);
    const tag = bySha ? ((await ghApi("repos/clockgrove/pendulum/tags?per_page=100").catch(() => [])) ?? []).find((x) => x.commit?.sha === pin)?.name : null;
    facts.pin = `clockgrove/pendulum@${bySha ? pin.slice(0, 8) : pin}${tag ? ` (${tag})` : ""}`;
  } else problems.push(`${WORKFLOW} on main pins no Pendulum release`);
  c.login = (await ghApi("user")).login;
  const perm = (await ghApi(`repos/${c.repo}/collaborators/${c.login}/permission`)).permission;
  facts.login = `${c.login} (${perm})`;
  if (!["admin", "maintain", "write"].includes(perm)) problems.push(`${c.login} cannot write to ${c.repo}`);
  const open = await c.openCounts();
  facts.open = open;
  if (!c.shared && (open.issues || open.prs)) problems.push(`scratch is not idle: ${open.issues} open issue(s), ${open.prs} open PR(s); the cleanup closes everything opened during a run, so a run starts only from zero`);
  for (const r of await ghApi(`repos/${c.repo}/rulesets?per_page=100`)) {
    const full = await ghApi(`repos/${c.repo}/rulesets/${r.id}`);
    if ((full.rules || []).some((x) => x.type === "merge_queue")) c.queueRule = full;
  }
  facts.queue = c.queueRule ? `ruleset ${c.queueRule.id}` : "none";
  if (s.dropsQueue && !c.queueRule) problems.push("no ruleset on scratch has a merge_queue rule; restore it before this scenario, which removes it for the run");
  if (s.dropsQueue && perm !== "admin") problems.push(`${c.login} is not an admin of ${c.repo}: it cannot edit the ruleset`);
  const taken = new Set(exportedNames(await c.raw("src/math.mjs")));
  for (const dir of ["src", "test", "scripts"]) for (const x of (await ghApi(`repos/${c.repo}/contents/${dir}`).catch(() => [])) ?? []) taken.add(x.name.replace(/(\.test)?\.mjs$/, ""));
  c.names = s.bases.map((b) => freeName(b, taken));
  const missing = s.needs ? await s.needs(c) : [];
  return { problems, missing, facts };
}

/**
 * Runs scenario `name` on `repo` (dry: preflight and plan only, no write). Never returns: it exits with EXIT's code once
 * the run is over and scratch is restored. `file(o)` is drill.mjs's filing; `out`, an optional file for the JSON report.
 */
export async function runScenario(name, { repo, file, dryRun = false, out = null, writeOut = () => {}, allowRepo = null, shared = false, pickMinutes = PICK_MINUTES }) {
  const s = SCENARIOS.find((x) => x.name === name);
  // An allow-list of one, checked before any GitHub call: the scratch adopter, or the exact repository --allow-repo names.
  if (!scenarioRepoAllowed(repo, allowRepo)) {
    process.stdout.write(`NOT STARTED ${name}: scenarios run only on the scratch set (${SCRATCH_SET.join(", ")}) or the exact repository --allow-repo names; ${repo} is neither\n`);
    process.exit(EXIT.notStarted);
  }
  const log = (l) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${l}\n`);
  const boundMs = s.minutes * 60_000;
  let timer = null;
  let finish = null;
  // The bound's timer, moved by the pick (kit c.file); `what` is the verdict when it runs out.
  const setDeadline = (at, what) => {
    c.deadline = at;
    clearTimeout(timer);
    if (finish) timer = setTimeout(() => finish({ ok: false, what }, true), Math.max(0, at - Date.now()));
  };
  const c = kit(repo, { file, log, deadline: Date.now() + boundMs, shared, minutes: s.minutes, pickMinutes, setDeadline, run: `scenario ${s.name}` });
  process.stdout.write(`scenario ${s.name} (${s.issues}) on ${repo}: bound ${s.minutes} minutes\n  proves: ${s.proves}\n  changes: ${s.changes}\n  cost driver: ${s.cost}\n`);
  if (s.unreliable) process.stdout.write(`  note: ${s.unreliable}\n`);
  let pre;
  try {
    pre = await preflight(s, c);
  } catch (e) {
    if (!dryRun) {
      process.stdout.write(`NOT STARTED ${s.name}: the preflight read failed (${String(e.message).slice(0, 200)})\n`);
      process.exit(EXIT.notStarted);
    }
    pre = { problems: [`preflight not read (${String(e.message).slice(0, 160)})`], missing: [], facts: {} };
    c.names = s.bases;
  }
  process.stdout.write(`  scratch: ${Object.entries(pre.facts).map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : v}`).join("; ") || "not read"}\n`);
  if (dryRun) {
    process.stdout.write(`  steps:\n${s.steps.map((x, i) => `    ${i + 1}. ${x}`).join("\n")}\n`);
    for (const o of s.objectives(c.names)) process.stdout.write(`  Objective "${o.title}":\n${o.body.replace(/^/gm, "    | ")}\n`);
    for (const p of [...pre.problems, ...pre.missing]) process.stdout.write(`  would not start: ${p}\n`);
    process.exit(0);
  }
  // A scenario that cannot run here fails with why, never skips: a release check that selected it has not proven it.
  if (pre.missing.length) {
    process.stdout.write(`FAIL ${s.name}: cannot run: needs ${s.needsText}. Missing: ${pre.missing.join("; ")}. Nothing was written.\n`);
    writeOut(out, { scenario: s.name, issues: s.issues, repo, pin: pre.facts.pin ?? null, verdict: "fail", what: `cannot run: ${pre.missing.join("; ")}`, evidence: {}, swept: [], left: null, restoreFailed: [], startedAt: c.startedAt, finishedAt: new Date().toISOString() });
    process.exit(EXIT.fail);
  }
  if (pre.problems.length) {
    process.stdout.write(`NOT STARTED ${s.name}: ${pre.problems.join("; ")}\n`);
    process.exit(EXIT.notStarted);
  }

  let ending = null;
  finish = (verdict, aborted) =>
    (ending ??= (async () => {
      clearTimeout(timer);
      // From here no scenario write starts (c.write refuses it); one already in flight is waited for, so that the
      // restores below are complete and come after every change they undo.
      c.stopped = verdict.what || "stopping";
      await Promise.allSettled([...c.inflight]);
      // The cleanup's cap: 10 minutes for the sweep and quick restores, plus each restore's own longest run (`ms`, a
      // restore that merges a PR), counted once, so the cap never cuts a restore short.
      const failed = [];
      const counted = new Set();
      let capMs = 10 * 60_000;
      let watchdog = null;
      const arm = () => {
        for (const r of c.restores) if (!counted.has(r)) counted.add(r) && (capMs += r.ms ?? 0);
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          process.stdout.write(`FAIL ${s.name}: the cleanup hung past ${Math.round(capMs / 60_000)} minutes; restore by hand: ${[...c.restores, ...failed].map((r) => r.manual).join(" && ") || "nothing to restore"}\n`);
          process.exit(EXIT.fail);
        }, Math.max(0, cleanupStart + capMs - Date.now()));
      };
      const cleanupStart = Date.now();
      arm();
      // Drained, not iterated: a restore pushed while one is undone (a mutator mid-read when the stop came) is undone too.
      // A restore stays in c.restores until it has succeeded or is in `failed`, so the watchdog's line always names it.
      const drain = async () => {
        await Promise.allSettled([...c.inflight]);
        while (c.restores.length) {
          arm();
          const r = c.restores.at(-1);
          try {
            await r.undo();
            c.restores.splice(c.restores.lastIndexOf(r), 1);
            log(`restored: ${r.what}`);
          } catch (e) {
            c.restores.splice(c.restores.lastIndexOf(r), 1);
            failed.push(r);
            log(`RESTORE FAILED: ${r.what} (${String(e.message).slice(0, 160)}); by hand: ${r.manual}`);
          }
        }
      };
      await drain();
      let swept = [];
      let left = null;
      try {
        swept = await c.sweep(aborted);
        left = await c.leftOpen();
      } catch (e) {
        log(`sweep failed: ${String(e.message).slice(0, 160)}`);
      }
      await drain();
      clearTimeout(watchdog);
      const clean = left && !left.issues && !left.prs && !failed.length;
      const ok = verdict.ok && clean;
      const word = ok ? "PASS" : verdict.notExercised && clean ? "NOT EXERCISED" : "FAIL";
      const ev = c.evidence;
      const mergedAt = ev.pr ? await c.pull(ev.pr).then((p) => p.merged_at, () => null) : null;
      if (ev.usd === undefined && ev.issue && verdict.ok) ev.usd = await c.finishUsd(ev.issue, { cleanup: true }).catch(() => null);
      const facts = [ev.issues ? `issues ${ev.issues.map((n) => `#${n}`).join(", ")}` : ev.issue && `issue #${ev.issue}`, ev.prs ? `PRs ${ev.prs.map((n) => `#${n}`).join(", ")}` : ev.pr && `PR #${ev.pr}`, mergedAt && `merged ${mergedAt}`, `$${ev.usd ?? "?"} (finish card)`].filter(Boolean).join(", ");
      const tail = [!left ? "scratch not re-read" : left.issues || left.prs ? `scratch left with ${left.issues} open issue(s), ${left.prs} open PR(s)` : null, failed.length ? `restore by hand: ${failed.map((r) => r.manual).join(" && ")}` : null, swept.length ? `swept ${swept.join(", ")}` : null].filter(Boolean).join("; ");
      process.stdout.write(`${word} ${s.name}: ${verdict.what}; ${facts}${tail ? `; ${tail}` : ""}\n`);
      writeOut(out, { scenario: s.name, issues: s.issues, repo, pin: pre.facts.pin ?? null, verdict: word.toLowerCase().replace(" ", "-"), what: verdict.what, evidence: { ...ev, mergedAt }, swept, left, restoreFailed: failed.map((r) => r.manual), startedAt: c.startedAt, finishedAt: new Date().toISOString() });
      process.exit(ok ? EXIT.pass : word === "NOT EXERCISED" ? EXIT.notExercised : EXIT.fail);
    })());
  setDeadline(c.deadline, `past its ${s.minutes}-minute bound`);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => finish({ ok: false, what: `stopped by ${sig}` }, true));
  for (const event of ["uncaughtException", "unhandledRejection"]) process.on(event, (e) => finish({ ok: false, what: `crashed: ${String(e?.message || e).slice(0, 200)}` }, true));
  log(`started; Objectives add ${c.names.join(", ")}; pinned ${pre.facts.pin}`);
  let verdict;
  try {
    verdict = await s.run(c);
  } catch (e) {
    verdict = { ok: false, what: String(e.message || e).slice(0, 300) };
    return finish(verdict, true);
  }
  // A failed verdict can leave the Objective running: its runs are cancelled before its issue and PR are closed.
  return finish(verdict, !verdict.ok);
}
