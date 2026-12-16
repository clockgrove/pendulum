// Pendulum's App installation's core REST quota, as the release check reads it: every bench repository is covered by the
// organization's one installation, which live adopters on the Actions route share, and this machine has no App key to
// ask GitHub for it. Each controller process of a Pendulum job logs, as it exits, one line of its GitHub responses by
// token role (plugin/scripts/lib/hosted-calls.mjs): the `app` role's call counts per route family and its last quota
// headers. Read through the operator's gh login (its own quota), from the job logs of the bench repositories. Pure
// parsing and decisions first; the reads after. bench/README.md, Release check.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ghApi } from "./gh.mjs";

const run = promisify(execFile);

/** What starts the line hosted-calls.mjs writes; the JSON object of its summary follows it. */
export const QUOTA_LINE = "[pendulum] Hosted GitHub HTTP responses ";
/**
 * A scenario's App core calls before any scenario of this check has finished to measure one (appBudget). Measured
 * 2026-12-16: a plan-release scenario's jobs had made 276 eight minutes in (appCallsIn), and the 24 scenarios of the
 * v0.10.109 check spent the installation's 5,050 in their first ten minutes, about 210 each; a scenario runs past that
 * on further ticks, so twice the larger, rounded up.
 */
export const DEFAULT_BUDGET = 600;
/** How long one quota reading serves every start that asks: one log read for a burst of starts, not one each. */
export const READING_TTL_MS = 60_000;
/**
 * How long a started scenario may be ready (its first dispatcher tick green, so its log is there) with no App reading
 * found before the check takes the quota as unknown and starts without pacing, saying so: three reads after that tick.
 */
export const NO_READING_MS = 3 * READING_TTL_MS;
/**
 * The dispatcher's backstop tick, every ten minutes (plugin/workflow-template.yml's `*\/10` schedule): after the App
 * quota's reset, a stalled Objective moves again by the next tick at the latest.
 */
export const TICK_MS = 10 * 60_000;

/**
 * Each quota line of a job log (`text`, as GitHub serves it: each line after the runner's ISO timestamp): `{at, summary}`,
 * `at` the line's time in ms (null when the line has none) and `summary` its parsed JSON object. A line whose JSON does
 * not parse is skipped.
 */
export function quotaLines(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const i = line.indexOf(QUOTA_LINE);
    if (i < 0) continue;
    let summary;
    try {
      summary = JSON.parse(line.slice(i + QUOTA_LINE.length));
    } catch {
      continue;
    }
    if (!summary || typeof summary !== "object") continue;
    const at = Date.parse(line.slice(0, i).trim());
    out.push({ at: Number.isFinite(at) ? at : null, summary });
  }
  return out;
}

/**
 * The App installation's core quota on quota line `l` (quotaLines): `{at, limit, used, remaining, reset}`, `reset` in ms
 * (GitHub's header is epoch seconds), or null when the line carries no App core reading.
 */
export function appCore(l) {
  const q = l?.summary?.app?.quotas?.core;
  if (!q || ![q.limit, q.remaining, q.reset].every(Number.isFinite)) return null;
  return { at: l.at, limit: q.limit, used: q.used ?? q.limit - q.remaining, remaining: q.remaining, reset: q.reset * 1000 };
}

/** The newest App core reading among quota lines `lines` (by the line's time), or null. */
export function newestReading(lines) {
  let best = null;
  for (const l of lines) {
    const r = appCore(l);
    if (r && r.at !== null && (!best || r.at > best.at)) best = r;
  }
  return best;
}

/**
 * The App's core REST calls on quota lines `lines`: each line's `app` route counts (`n`: responses that are not a free 304)
 * summed, but for the `graphql` route family, which GraphQL's own quota counts. Every line counts, refusals included.
 */
export function appCalls(lines) {
  let n = 0;
  for (const l of lines)
    for (const [route, counts] of Object.entries(l.summary?.app?.routes ?? {})) {
      const family = route.split(" ")[1];
      if (family !== "graphql" && Number.isFinite(counts?.n)) n += counts.n;
    }
  return n;
}

/**
 * The App calls on quota lines `lines` a budget may take (`calls`), and the lines it may not (`spent`). The line counts no
 * status, so the 403s of a spent quota are told by the line's own reading: a process whose last App core reading is 0
 * left ran into the limit, and its counts hold refusals. Such a line is not summed but counted in `spent`, and a
 * measurement with any (measuredCalls) sets no budget.
 */
export function budgetCalls(lines) {
  const spent = lines.filter((l) => appCore(l)?.remaining === 0);
  return { calls: appCalls(lines.filter((l) => !spent.includes(l))), spent: spent.length };
}

/**
 * The App's core calls (appCalls) on the quota lines `lines` logged within [from, to] (ms): every line, a process that
 * ended on a spent quota included, so a flood of the repository's own is counted (quotaVerdict).
 */
export const callsWithin = (lines, from, to) => appCalls(lines.filter((l) => l.at !== null && l.at >= from && l.at <= to));

/**
 * One scenario's App calls from its repositories' reads (`settled`: Promise.allSettled over appCallsIn, one per
 * repository): `{calls, jobs, unread, spent}` summed, a repository with no Pendulum workflow (a 404, such as a scenario's
 * bare second repository) counting none. Null when any other read failed or any line was left out as spent
 * (budgetCalls): a partial sum never becomes a budget.
 */
export function measuredCalls(settled) {
  const sum = { calls: 0, jobs: 0, unread: 0, spent: 0 };
  for (const r of settled) {
    if (r.status === "rejected") {
      if (r.reason?.status === 404) continue;
      return null;
    }
    for (const k of Object.keys(sum)) sum[k] += r.value[k];
  }
  return sum.spent ? null : sum;
}

/**
 * The per-scenario App budget: the most App core calls any finished scenario of this check made, else DEFAULT_BUDGET. A
 * total of none measured nothing: it never sets a budget of 0, which would pace nothing.
 */
export const appBudget = (totals) => {
  const measured = totals.filter((n) => n > 0);
  return measured.length ? Math.max(...measured) : DEFAULT_BUDGET;
};

/**
 * Whether the next scenario may start, given the newest App core `reading` (newestReading, or null), the per-scenario
 * `budget` (appBudget) and the scenarios `running` (started and not yet ended). Each running scenario may still spend a
 * whole budget, so the quota must cover the next one's and theirs; after the reading's reset GitHub has refilled it to its
 * limit. The budget is capped below the limit, so a scenario always fits a whole hour's quota (`each`, the one used).
 * `{start: true}`, or `{start: false, until, left, need, each}`: wait until `until` (the reset, in ms), or with `until`
 * null for a running scenario to end or a first reading. With none running, nothing else frees quota: it starts once
 * the reset has passed. `unknown`: the started scenarios' logs gave no reading (NO_READING_MS), so it starts unpaced.
 */
export function paceDecision({ reading, budget, running, now, unknown = false }) {
  if (!reading) return running && !unknown ? { start: false, until: null, left: null, need: budget * (running + 1), each: budget } : { start: true, unknown: !!running };
  const each = Math.min(budget, reading.limit - 1);
  const fresh = reading.reset > now;
  const left = fresh ? reading.remaining : reading.limit;
  const need = each * (running + 1);
  if (left >= need || (!running && !fresh)) return { start: true, left, need, each };
  return { start: false, until: fresh ? reading.reset : null, left, need, each };
}

/**
 * The App core reading of quota lines `lines` that shows the quota still spent as a wait over [from, to] (ms) ended: one
 * at 0 remaining, taken within the wait, whose reset is no earlier than one dispatcher tick (`tick`, TICK_MS) before the
 * wait's end. Until its reset the installation answers nothing; by a tick after it Pendulum moves again, so a wait that
 * ended later had the quota back and is not explained by it. The latest such reset, or null.
 */
export function spentAtEnd(lines, from, to, tick = TICK_MS) {
  let best = null;
  for (const l of lines) {
    const r = appCore(l);
    if (r && r.remaining === 0 && r.at !== null && r.at >= from && r.at <= to && r.reset >= to - tick && (!best || r.reset > best.reset)) best = r;
  }
  return best;
}

/**
 * A scenario's verdict (`{ok, what, notExercised?, waitedFrom?}`) once the App quota over its wait is known: a fail that
 * is a wait past the scenario's bound (`waitedFrom`, when that wait began), with `spent` (spentAtEnd over that wait, or
 * null) and its own repository's App `calls` over the wait (callsWithin) within the per-scenario `budget`, is not
 * exercised, for "App quota spent". Any other verdict stands; so does one whose own calls passed the budget: a version
 * under test that floods the App spent the quota itself.
 */
export function quotaVerdict(verdict, { spent, calls, budget }, { at = (ms) => new Date(ms).toISOString().slice(11, 19) } = {}) {
  if (verdict.ok || verdict.notExercised || !verdict.waitedFrom || !spent || !(calls <= budget)) return verdict;
  return { ok: false, notExercised: true, what: `not exercised: App quota spent (Pendulum's App installation had 0 of ${spent.limit} core calls left at ${at(spent.at)}Z, until ${at(spent.reset)}Z${spent.url ? `, ${spent.url}` : ""}; this repository's jobs made ${calls} App calls over the wait, within the budget ${budget}) while waiting: ${verdict.what}` };
}

// The reads, through the operator's gh login.

/** A job's log text; GitHub serves it with the runner's escape sequences, which gh passes through only when asked. */
export const jobLog = async (repo, id, { signal = null } = {}) => (await run("gh", ["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${id}/logs`], { maxBuffer: 256 * 1024 * 1024, timeout: 120_000, ...(signal ? { signal } : {}) })).stdout;

const WORKFLOW = "pendulum.yml";
const ran = (x) => x.status === "completed" && x.conclusion !== "skipped";

/** The completed Pendulum runs of `repo` that ran a job, newest first (at most a page of `per` when given). */
async function runsOf(repo, { per = 0, created = "" } = {}) {
  const q = `${created ? `created=${encodeURIComponent(created)}&` : ""}status=completed&per_page=${per || 100}`;
  const path = `repos/${repo}/actions/workflows/${WORKFLOW}/runs?${q}`;
  const runs = per ? ((await ghApi(path))?.workflow_runs ?? []) : (await ghApi(path, { paginate: true })).flatMap((p) => p.workflow_runs ?? []);
  return runs.filter(ran).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
}

/** The jobs of run `id` that ran, newest end first. */
const jobsOf = async (repo, id) => ((await ghApi(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`))?.jobs ?? []).filter(ran).sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)));

/**
 * The newest App core reading in the newest Pendulum run among `repos` that logged one, with that job's URL: the
 * newest run of each repository listed, then logs read newest first until one holds a reading. Null when none does.
 */
export async function latestReading(repos) {
  const runs = (await Promise.all(repos.map((r) => runsOf(r, { per: 30 }).then((xs) => xs.map((x) => ({ ...x, repo: r })), () => [])))).flat();
  runs.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  for (const r of runs)
    for (const j of await jobsOf(r.repo, r.id)) {
      const reading = newestReading(quotaLines(await jobLog(r.repo, j.id).catch(() => "")));
      if (reading) return { ...reading, url: j.html_url };
    }
  return null;
}

/**
 * The App core calls every Pendulum job of `repo` logged that a budget may take (budgetCalls over each job log), the
 * jobs read, those whose log GitHub did not serve (a job cancelled before it wrote one), and the lines left out as
 * spent. Rejects with `status` 404 when `repo` has no Pendulum
 * workflow (measuredCalls), and as soon as `signal` aborts.
 */
export async function appCallsIn(repo, { signal = null } = {}) {
  let calls = 0;
  let jobs = 0;
  let unread = 0;
  let spent = 0;
  signal?.throwIfAborted();
  for (const r of await runsOf(repo))
    for (const j of await jobsOf(repo, r.id)) {
      signal?.throwIfAborted();
      const text = await jobLog(repo, j.id, { signal }).catch((e) => (signal?.aborted ? Promise.reject(e) : null));
      if (text === null) unread += 1;
      else {
        const b = budgetCalls(quotaLines(text));
        calls += b.calls;
        spent += b.spent;
      }
      jobs += 1;
    }
  return { calls, jobs, unread, spent };
}

/**
 * The App quota over a wait of [from, to] (ms) in `repo`'s Pendulum job logs: `spent`, spentAtEnd's reading with its
 * job's URL, or null; and `calls`, the repository's own App calls logged within the wait (callsWithin). Reads the runs
 * created from `createdFrom` (ISO; a run can wait on its concurrency group, so the caller's margin before `from`) and
 * only the jobs that ran inside the window.
 */
export async function quotaOver(repo, from, to, { createdFrom }) {
  const created = `>=${createdFrom}`;
  let spent = null;
  let calls = 0;
  for (const r of await runsOf(repo, { created }))
    for (const j of await jobsOf(repo, r.id)) {
      if (Date.parse(j.started_at) > to || Date.parse(j.completed_at) < from) continue;
      const lines = quotaLines(await jobLog(repo, j.id).catch(() => ""));
      calls += callsWithin(lines, from, to);
      const s = spentAtEnd(lines, from, to);
      if (s && (!spent || s.reset > spent.reset)) spent = { ...s, url: j.html_url };
    }
  return { spent, calls };
}
