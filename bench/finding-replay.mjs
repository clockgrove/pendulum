#!/usr/bin/env node
/**
 * `node bench/finding-replay.mjs --set DIR`: the pre-registered replay of the finding check's decision model (#802).
 * Each step reads what the one before wrote under the set directory; with no --steps, every step runs in order and a
 * step whose output exists is skipped per record (--fresh redoes it).
 *
 *   --set DIR               the set: repos/<name> (clones of the adopters), records/, manifest.json, results/<arm>/
 *   --repo OWNER/NAME ...   the repositories to collect from (default clockgrove/clockgrove, clockgrove/assetgrove)
 *   --since ISO --until ISO the window the verdicts were made in (default 2026-11-26 to 2026-12-03, Seattle days)
 *   --steps LIST            collect,stratify,a,b,gold,score (default all)
 *   --seed N                the fixed-verdict sample's seed (default 802)
 *   --fixed-sample N        how many fixed verdicts the sample keeps (default 60)
 *   --limit N               run the arms on the first N records of the stratified set only (the pilot)
 *   --only ID ...           collect again (with --fresh) or run the arms on these records only
 *   --runs N                arm A's runs per record (default 3)
 *   --gold-model NAME       the gold judges' model (default claude-opus-5-5), --gold-effort (default high)
 *   --concurrency N         harness runs at once for B and gold (default 4)
 *   --trees DIR             each judge's own tree, home and temp directory (default <set>-trees: outside the set)
 *   --fresh                 redo results that exist
 *
 * Steps:
 * - collect: every verdict the decision model gave on a finding in the window (the check before #815), from Pendulum's own records on GitHub
 *   (read-only gh): the review stages' progress comments on each Objective (the `AI judge verdicts` line: place,
 *   verdict, confidence; the findings record: id and outcome; the log and the ledger), matched to the finding by the
 *   resolved marker's evidence (exact) or by its place among the stage's not-fixed findings. For each, what the check
 *   saw is rebuilt through Pendulum's own code (finding-check.mjs judgeAnswers with a check that only records what the
 *   re-check would be given, findingInput, and runs no session): the finding, Pendulum's reply as posted before the check, the PR head then, the file windows and the
 *   diff since the finding was raised, the issue's entries, AGENTS.md at the head and the maintainers' decisions then.
 *   records/<id>.json each, and manifest.json (counts, what could not be matched or rebuilt).
 * - stratify: every not-fixed verdict, every split one (a finding whose verdicts disagree across checks, or a resolving
 *   verdict under the floor), and a seeded sample of the fixed ones; stratified.json with each record's weight (its
 *   stratum's population over its sample).
 * - a: the finding check as Pendulum ships it (finding-check.mjs openFindingCheck: the reviewer's re-check, #815, on the
 *   stage's reviewer model and effort, one session per run sandboxed as B's is, its spend metered), judging with
 *   finding-check.mjs judgeAnswers on the record's kept reads, --runs times; plus the recorded verdict (the decision
 *   model's, which the check used when the record was made).
 * - b: the pinned reviewer (inputs.mjs MODEL_DEFAULTS.claude.reviewer_model) through runHarness: given the finding
 *   (its own, or a reviewer's when another reviewer raised it), the answer, the diff and the parts the check was given,
 *   is it fixed: yes, no or unsure.
 * - gold: three independent judges (--gold-model through the claude CLI, runHarness) with the repository at the head,
 *   blind to every arm: does the answer resolve the finding.
 *   B and each gold judge run as a local review stage's harness does (backend.mjs LOCAL): in srt (lib/local.mjs
 *   harnessOuterSettings) with Claude Code's own sandbox inside, on an empty home of the job's own with the login's
 *   folder named (CLAUDE_CONFIG_DIR), no network but the model's hosts, no credential store and nothing of the home
 *   readable but the job's own tree (a fresh repository holding the history up to the check's head only, under --trees,
 *   outside the set), its home and temp directory, the login's folder (its projects hidden: other judges' transcripts)
 *   and Pendulum's plugin code (its sandbox probe). `--steps probe` asks one judge what it can reach.
 * - score: scorecard.json and scorecard.md (bench/lib/finding-score.mjs), with the spot-check list (each split gold vote
 *   and ten unanimous agreements at the seed) in spotcheck-todo.md; verdicts in <set>/spotcheck.json
 *   ({"<id>": "resolved" | "unresolved"}) override gold.
 * - spot: a spot-check judge (--spot-model, default claude-fable-5-2) on that list, as gold runs; writes spotcheck.json
 *   and scores again (the scorecard before it kept as scorecard-panel.*).
 * Model calls run on the logins already set up. Exit 0 done; 64 usage.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { ghApi } from "./lib/gh.mjs";
import { decide, extraSpend, falseHoldCost, historyClass, majority, meanHoldCost, meanScores, scoreArms, stability } from "./lib/finding-score.mjs";
import { findingInput, judgeAnswers, openFindingCheck } from "../plugin/scripts/lib/finding-check.mjs";
import { answerDiff, bodyAt, bodyChanges, fileAt, lineMoves } from "../plugin/scripts/lib/session.mjs";
import { findingAsks, findingLine, findingMark, findingsOf, maintainerDecisions, protectedPaths } from "../plugin/scripts/lib/logic.mjs";
import { credentialPaths, harnessInstall, harnessOuterSettings, ownLogin, pinGitDir, readGitPin, srtSettings, stageLogin, workflowEnv } from "../plugin/scripts/lib/local.mjs";
import { whichSync } from "../plugin/scripts/lib/proc.mjs";
import { CLAUDE_PROBE_SCRIPT, runHarness, scrubbedEnv } from "../plugin/scripts/lib/harness.mjs";
import { MODEL_DEFAULTS, resolveInputs } from "../plugin/scripts/lib/inputs.mjs";
import { MIN_CONFIDENCE } from "../plugin/scripts/lib/triage.mjs";
import { handoverMarker, handoverOf } from "../plugin/scripts/lib/handover.mjs";

const run = promisify(execFile);
const { values } = parseArgs({
  options: {
    set: { type: "string" },
    repo: { type: "string", multiple: true },
    since: { type: "string" },
    until: { type: "string" },
    steps: { type: "string" },
    seed: { type: "string" },
    "fixed-sample": { type: "string" },
    limit: { type: "string" },
    only: { type: "string", multiple: true },
    runs: { type: "string" },
    "gold-model": { type: "string" },
    "gold-effort": { type: "string" },
    concurrency: { type: "string" },
    trees: { type: "string" },
    "spot-model": { type: "string" },
    "spot-effort": { type: "string" },
    fresh: { type: "boolean" },
  },
});
const usage = (m) => {
  process.stderr.write(`${m}\nSee the header of bench/finding-replay.mjs.\n`);
  process.exit(64);
};
if (!values.set) usage("Give --set DIR");
const SET = resolve(values.set);
const REPOS = values.repo?.length ? values.repo : ["clockgrove/clockgrove", "clockgrove/assetgrove"];
const SINCE = values.since ?? "2026-11-26T00:00:00-08:00";
const UNTIL = values.until ?? "2026-12-03T23:59:59-08:00";
const STEPS = new Set((values.steps ?? "collect,stratify,a,b,gold,score").split(",").map((s) => s.trim()));
const SEED = Number(values.seed ?? 802);
const FIXED_SAMPLE = Number(values["fixed-sample"] ?? 60);
const RUNS = Math.max(1, Number(values.runs ?? 3));
const REVIEWER = { model: MODEL_DEFAULTS.claude.reviewer_model, effort: MODEL_DEFAULTS.claude.reviewer_effort };
const SPOT = { model: values["spot-model"] ?? "claude-fable-5-2", effort: values["spot-effort"] ?? "high" };
const GOLD = { model: values["gold-model"] ?? "claude-opus-5-5", effort: values["gold-effort"] ?? "high" };
const CONCURRENCY = Math.max(1, Number(values.concurrency ?? 4));
const TREES = resolve(values.trees ?? `${SET}-trees`);
const RUN_STAMP = Date.now().toString(36);
const short = (s) => String(s || "").slice(0, 7);
const say = (m) => process.stderr.write(`${m}\n`);
const readJson = (f, d = null) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : d);
const writeJson = (f, v) => {
  mkdirSync(resolve(f, ".."), { recursive: true });
  writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`);
};
const repoDir = (full) => join(SET, "repos", full.split("/")[1]);

/** git in a clone, as session.mjs's mirror git answers: {code, stdout, truncated}. */
const gitIn = (dir) => async (args, { maxBytes = 64 * 1024 * 1024, input } = {}) => {
  try {
    const p = run("git", ["-C", dir, ...args], { maxBuffer: maxBytes, encoding: "utf8" });
    if (input !== undefined) p.child.stdin.end(input);
    const { stdout } = await p;
    return { code: 0, stdout, truncated: false };
  } catch (e) {
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { code: 0, stdout: String(e.stdout ?? ""), truncated: true };
    return { code: typeof e.code === "number" ? e.code : 1, stdout: String(e.stdout ?? ""), truncated: false };
  }
};

async function ensureClone(full) {
  const dir = repoDir(full);
  if (!existsSync(dir)) await run("gh", ["repo", "clone", full, dir, "--", "-q", "--no-checkout"], { maxBuffer: 64 * 1024 * 1024 });
  await run("git", ["-C", dir, "fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*", "+refs/pull/*/head:refs/remotes/pr/*"], { maxBuffer: 64 * 1024 * 1024 }).catch(() => null);
  return dir;
}

// ---------------------------------------------------------------- collect

/** The `AI judge verdicts` line of a review progress comment: [{place, path, line, verdict, confidence}], and the floor. */
export function judgeLine(body) {
  const m = /\*\*AI judge verdicts:\*\* (.*)$/m.exec(String(body || ""));
  if (!m) return { verdicts: [], floor: null };
  const [list, floor] = m[1].split(" · floor: ");
  const verdicts = [...list.matchAll(/`([^`]+)` ([a-z -]+?)(?: \((\d\.\d\d)\))?(?=; `|$)/g)].map(([, place, verdict, c]) => {
    const at = /^(.*?)(?::(\d+))?$/.exec(place);
    return { place, path: at[1] === "the PR" ? null : at[1], line: at[2] ? Number(at[2]) : null, verdict: verdict.trim().replace(/ /g, "-"), confidence: c ? Number(c) : null };
  });
  return { verdicts, floor: floor?.trim() ?? null };
}

/** The floor a stage's verdicts were read at: the number its text names, else Pendulum's default. */
const floorOf = (text) => Number(/(\d\.\d+)/.exec(String(text || ""))?.[1]) || MIN_CONFIDENCE;

/** The log's lines with their UTC times (`<!-- 22:24Z -->`), dated from the comment's start, in order. */
function logLines(body, startedIso) {
  const start = Date.parse(startedIso);
  let day = new Date(start);
  day.setUTCHours(0, 0, 0, 0);
  let last = start - 60_000;
  const out = [];
  for (const m of String(body || "").matchAll(/^- [^\n]*?<!-- (\d\d):(\d\d)Z -->(.*)$/gm)) {
    let t = day.getTime() + (Number(m[1]) * 60 + Number(m[2])) * 60_000;
    while (t < last - 6 * 3600_000) t += 86_400_000;
    last = t;
    out.push({ t, text: m[3].trim() });
  }
  return out;
}

/** The ledger line's decision passes and the stage's answer pass: {decision: {usd, calls}, answer usd, stage usd}. */
function ledgerOf(body) {
  const m = /^<!-- pendulum:ledger (\{.*\}) -->$/m.exec(String(body || ""));
  const s = /^<!-- pendulum:spend (\{.*\}) -->$/m.exec(String(body || ""));
  let ledger = null;
  let spend = null;
  try {
    ledger = m ? JSON.parse(m[1]) : null;
    spend = s ? JSON.parse(s[1]) : null;
  } catch {
    /* an unreadable line is no figure */
  }
  const passes = ledger?.p || [];
  const sum = (f) => passes.filter(f).reduce((n, p) => n + (Number(p.u) || 0), 0);
  const ms = passes.flatMap((p) => p.ms || []).filter(Number.isFinite);
  return { decisionUsd: sum((p) => p.l === "decision"), decisionCalls: passes.filter((p) => p.l === "decision").reduce((n, p) => n + (Number(p.d) || 0), 0), answerUsd: sum((p) => p.l === "answer"), usd: spend?.usd ?? sum(() => true), hours: ms.length ? (Math.max(...ms) - Math.min(...ms)) / 3600_000 : null };
}

const RESOLVED_EVIDENCE = /judged this answer (fixed|rebutted|decided), at confidence (\d\.\d\d)/;
/** Whether a recorded decision-model verdict settled its finding then: a resolving one at the stage's floor. */
const settledThen = (v, min) => ["fixed", "rebutted", "decided"].includes(v.verdict) && typeof v.confidence === "number" && v.confidence >= min;

/** One repository's judged findings: the decision records, before their inputs are rebuilt. */
async function verdictsOf(full) {
  const comments = await ghApi(`repos/${full}/pulls/comments?since=2026-11-15T00:00:00Z&per_page=100`, { paginate: true });
  const byId = new Map(comments.map((c) => [c.id, c]));
  const prOf = (c) => Number(/\/pulls\/(\d+)$/.exec(c.pull_request_url)?.[1]);
  const issues = new Set();
  for (const c of comments) for (const m of String(c.body || "").matchAll(/<!-- pendulum:(\d+):(?:reply|resolved|judged):/g)) issues.add(Number(m[1]));
  const lo = Date.parse(SINCE);
  const hi = Date.parse(UNTIL);
  const out = [];
  const stages = [];
  const missed = [];
  for (const issue of [...issues].sort((a, b) => a - b)) {
    const own = (await ghApi(`repos/${full}/issues/${issue}/comments?per_page=100`, { paginate: true })).filter((c) => String(c.body || "").startsWith(`<!-- pendulum:${issue}:progress:review:`));
    for (const c of own) {
      const rec = findingsOf(c.body);
      const { verdicts, floor } = judgeLine(c.body);
      const lines = logLines(c.body, c.created_at);
      const check = lines.filter((l) => /^finding check \(/.test(l.text) && / answer\(s\) resolve /.test(l.text));
      const stage = { issue, comment: c.id, pr: rec?.pr ?? null, at: c.created_at, ended: c.updated_at, items: rec?.items ?? [], ledger: ledgerOf(c.body), verdicts: verdicts.length, checkAt: check.at(-1)?.t ?? null };
      stages.push(stage);
      if (!verdicts.length || !rec?.pr) continue;
      const checkAt = stage.checkAt ?? Date.parse(c.updated_at);
      if (checkAt < lo || checkAt > hi) continue;
      // The head the check judged: the last commit the log names before the check's line.
      const before = lines.filter((l) => l.t <= checkAt).map((l) => /\b(?:on|at) `?([0-9a-f]{7,40})`?/.exec(l.text)?.[1]).filter(Boolean);
      const rootOf = (id) => byId.get(Number(id));
      const taken = new Set();
      for (const v of verdicts) {
        // Exact: the resolved marker's evidence, in this stage's span, on a finding of its record at this place.
        const exact = comments.find((x) => {
          const m = new RegExp(`^<!-- pendulum:${issue}:(?:resolved|judged):(\\d+) -->`).exec(x.body || "");
          if (!m || taken.has(Number(m[1]))) return false;
          const root = rootOf(m[1]);
          const ev = RESOLVED_EVIDENCE.exec(x.body || "");
          const t = Date.parse(x.created_at);
          return root && ev && ev[1] === v.verdict && Number(ev[2]) === v.confidence && root.path === v.path && t >= Date.parse(c.created_at) - 60_000 && t <= Date.parse(c.updated_at) + 600_000;
        });
        let id = exact ? Number(/:(\d+) -->/.exec(exact.body)[1]) : null;
        let how = exact ? "resolved-marker" : null;
        if (!id) {
          const open = rec.items.filter((x) => x.outcome === "not-fixed" && !taken.has(Number(x.id))).map((x) => rootOf(x.id)).filter((r) => r && r.path === v.path);
          const atLine = open.filter((r) => [r.line, r.original_line].includes(v.line));
          const pick = atLine.length === 1 ? atLine : open.length === 1 ? open : [];
          if (pick.length === 1) {
            id = pick[0].id;
            how = atLine.length === 1 ? "place" : "path";
          }
        }
        if (!id) {
          missed.push({ repo: full, issue, stage: c.id, place: v.place, verdict: v.verdict, why: "no finding of the stage's record matches its place" });
          continue;
        }
        taken.add(Number(id));
        const settled = settledThen(v, floorOf(floor));
        out.push({ repo: full, issue, pr: rec.pr, stage: c.id, findingId: Number(id), from: rec.items.find((x) => Number(x.id) === Number(id))?.from ?? null, place: v.place, verdict: v.verdict, confidence: v.confidence, floor, settled, matched: how, checkAt: new Date(checkAt).toISOString(), resolvedAt: exact?.created_at ?? null, logShas: before, namedTests: lines.some((l) => l.t <= checkAt + 60_000 && /named test\(s\)/.test(l.text) && /judged by the decision model/.test(l.text)), stageLedger: stage.ledger });
      }
    }
  }
  return { judged: out, stages, missed, comments: byId, prOf };
}

/** The full sha of a short one the log names, in the clone (fetched by the API's full sha when the clone lacks it). */
async function fullSha(full, git, sha) {
  if (!sha) return null;
  const r = await git(["rev-parse", "--verify", "-q", `${sha}^{commit}`]);
  if (r.code === 0) return r.stdout.trim();
  const c = await ghApi(`repos/${full}/commits/${sha}`).catch(() => null);
  if (!c?.sha) return null;
  await git(["fetch", "-q", "--no-tags", "origin", c.sha]);
  return c.sha;
}

/** Rebuild what one check saw, through finding-check.mjs judgeAnswers with a check that records its input only. */
async function rebuild(j, { full, comments, prOf, git, prCache, issueCache }) {
  const root = comments.get(j.findingId);
  const tCheck = Date.parse(j.checkAt) + 60_000;
  const replies = [...comments.values()].filter((c) => c.in_reply_to_id === j.findingId && new RegExp(`^<!-- pendulum:${j.issue}:reply:${j.findingId}\\b`).test(c.body || "") && Date.parse(c.created_at) <= (j.resolvedAt ? Date.parse(j.resolvedAt) : tCheck));
  const reply = replies.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).at(-1);
  if (!root || !reply) return { error: !root ? "finding comment not found" : "no Pendulum reply before the check" };
  const replyText = String(reply.body).replace(/^<!-- pendulum:\d+:reply:\S+ -->\n?/, "").trim();
  // The head the check judged: the log names the reviewed head but not the answer pass's push, so the candidates are
  // every commit the record names (the log's, those Pendulum's replies on the PR cite, the PR's comments' commit_id, the
  // PR's commits now), and the head is the one committed last before the check.
  prCache.commits ??= new Map();
  if (!prCache.commits.has(j.pr)) prCache.commits.set(j.pr, await ghApi(`repos/${full}/pulls/${j.pr}/commits?per_page=100`, { paginate: true }).catch(() => []));
  const onPr = [...comments.values()].filter((c) => prOf(c) === j.pr && Date.parse(c.created_at) <= tCheck);
  const named = new Set([...j.logShas, ...onPr.filter((c) => new RegExp(`^<!-- pendulum:${j.issue}:reply:`).test(c.body || "")).flatMap((c) => [...String(c.body).matchAll(/\b([0-9a-f]{7,40})\b/g)].map((m) => m[1]).filter((x) => /[a-f]/.test(x))), ...onPr.map((c) => c.commit_id).filter(Boolean), ...prCache.commits.get(j.pr).map((c) => c.sha)]);
  prCache.shas ??= new Map();
  let head = null;
  let headAt = -Infinity;
  for (const s of named) {
    if (!prCache.shas.has(s)) {
      const sha = await fullSha(full, git, s).catch(() => null);
      const at = sha ? Number((await git(["show", "-s", "--format=%ct", sha])).stdout.trim()) * 1000 : NaN;
      prCache.shas.set(s, { sha, at });
    }
    const { sha, at } = prCache.shas.get(s);
    if (sha && Number.isFinite(at) && at <= tCheck && at > headAt) [head, headAt] = [sha, at];
  }
  if (!head) return { error: "the head the check judged could not be told" };
  const base = (await git(["rev-list", "-1", "--first-parent", `--before=${j.checkAt}`, "refs/remotes/origin/main"])).stdout.trim() || null;
  if (root.original_commit_id) await fullSha(full, git, root.original_commit_id);
  const approximate = [];
  // The issue's text as the stage read it: its version at the check, from GitHub's record of its edits (session.mjs bodyAt).
  if (!issueCache.has(j.issue)) issueCache.set(j.issue, await editHistory(full, { issue: j.issue }).catch(() => null));
  const issueBody = bodyAt(issueCache.get(j.issue), new Date(tCheck).toISOString());
  if (issueBody === null) approximate.push("issue body: its version at the check is not in GitHub's edit history; today's text is used");
  // The settings the stage ran on: the workflow's env block on the default branch then (local.mjs workflowEnv, local
  // mode's PENDULUM_LOCAL_VALIDATION over PENDULUM_VALIDATION as local.mjs sets it), read by inputs.mjs resolveInputs.
  const wfText = base ? await git(["show", `${base}:.github/workflows/pendulum.yml`]) : { code: 1 };
  const wf = wfText.code === 0 ? workflowEnv(wfText.stdout, { warn: () => {} }) : {};
  if (wfText.code !== 0) approximate.push("settings: no workflow file on the default branch at the check");
  const settings = { ...wf, ...(wf.PENDULUM_LOCAL_VALIDATION ? { PENDULUM_VALIDATION: wf.PENDULUM_LOCAL_VALIDATION } : {}) };
  const inputs = resolveInputs({ env: settings });
  // The rules as review.mjs findingRules builds them: AGENTS.md at the head, the protected paths, the validation commands.
  const agents = await git(["show", `${head}:AGENTS.md`], { maxBytes: 64 * 1024 });
  const rules = [agents.code === 0 ? `AGENTS.md:\n${agents.stdout}` : "", `Protected paths (never committed: a change to one is handed over, in the hand-over patch): ${protectedPaths(inputs.protectedAdditions).join(", ")}`, inputs.validation.length ? `Validation commands: ${inputs.validation.join("; ")}` : ""].filter(Boolean).join("\n\n");
  // The maintainers' decisions as the check read them: said before it, by authors with write access.
  prCache.decisions ??= new Map();
  if (!prCache.decisions.has(j.pr)) {
    const all = [
      ...(await ghApi(`repos/${full}/issues/${j.issue}/comments?per_page=100`, { paginate: true }).catch(() => [])).map((c) => ({ ...c, on: "issue" })),
      ...(await ghApi(`repos/${full}/issues/${j.pr}/comments?per_page=100`, { paginate: true }).catch(() => [])).map((c) => ({ ...c, on: "pr" })),
      ...(await ghApi(`repos/${full}/pulls/${j.pr}/reviews?per_page=100`, { paginate: true }).catch(() => [])).map((r) => ({ ...r, kind: "review", created_at: r.submitted_at, on: "pr" })),
      ...(await ghApi(`repos/${full}/pulls/${j.pr}/comments?per_page=100`, { paginate: true }).catch(() => [])).map((c) => ({ ...c, kind: "line", body: `${c.path}:${c.line ?? c.original_line ?? "?"}: ${c.body || ""}`, on: "pr" })),
    ];
    prCache.decisions.set(j.pr, all);
  }
  const all = prCache.decisions.get(j.pr).filter((c) => Date.parse(c.created_at) <= tCheck);
  prCache.writers ??= new Map();
  const decisions = [];
  for (const d of maintainerDecisions(all)) {
    if (!prCache.writers.has(d.author)) prCache.writers.set(d.author, ["admin", "maintain", "write"].includes((await ghApi(`repos/${full}/collaborators/${encodeURIComponent(d.author)}/permission`).catch(() => null))?.permission));
    if (prCache.writers.get(d.author)) decisions.push(d);
  }
  // The hand-over patch as Pendulum's hand-over comment on the issue carried it at the check (review.mjs handoverPosted),
  // its text then from the comment's edit history.
  const posted = all.find((c) => c.on === "issue" && String(c.body || "").startsWith(`${handoverMarker(j.issue)}\n`));
  let handover = null;
  if (posted) {
    const text = bodyAt(await editHistory(full, { node: posted.node_id }).catch(() => null), new Date(tCheck).toISOString());
    if (text === null) approximate.push("hand-over: its version at the check is not in GitHub's edit history; today's text is used");
    const body = text ?? posted.body;
    handover = body.startsWith(`${handoverMarker(j.issue)}\n`) ? (handoverOf(body.slice(handoverMarker(j.issue).length + 1)) ?? null) : null;
  }
  // A reply that says its fix is in the PR body (its marker's `:pr_body`) is asked with the body's change since the
  // finding was raised, up to the body at the check (session.mjs bodyChanges).
  const prBody = /^<!-- pendulum:\d+:reply:\d+:pr_body -->/.test(reply.body || "");
  let bodyDiffOf = null;
  if (prBody) {
    const h = await editHistory(full, { pr: j.pr }).catch(() => null);
    const then = bodyAt(h, new Date(tCheck).toISOString());
    if (then === null) approximate.push("PR body: its version at the check is not in GitHub's edit history");
    bodyDiffOf = bodyChanges(git, async () => (h && then !== null ? { ...h, now: then } : h));
  }
  // A finding posted before #962 has no review-finding record, only its class line (finding-score.mjs historyClass): the
  // check is given today's form of it, that class as the record, so its class and ask are not lost.
  const hist = findingMark(root) ? null : historyClass(root.body);
  const own = hist ? { ...root, body: `${findingLine(hist)}\n${root.body}` } : root;
  // A test-only finding's answer may have named a test (replies.json `test`), which Pendulum never posts: its facts
  // (finding-check.mjs testFactLines) cannot be rebuilt, so the question here lacks them when the stage judged one.
  if (findingAsks({ ...own, ...(j.from ? { from: j.from } : {}) }) === "test" && j.namedTests) approximate.push("test facts: the answer's named test is only in replies.json, which is not on GitHub");
  // As session.mjs openFindings shapes it: a finding of a reviewer outside Pendulum (a bot, code scanning) carries `from`.
  const finding = { ...own, ...(j.from ? { from: j.from } : {}), raisedOn: root.original_commit_id, ...(Number.isInteger(root.original_line) ? { raisedLine: root.original_line } : {}), raisedAt: root.created_at };
  const repliesText = JSON.stringify([{ id: j.findingId, body: replyText, fixed: prBody || /^(fixed|restored|done)\b/i.test(replyText), ...(prBody ? { pr_body: true } : {}) }]);
  // Every read the judging makes, kept so arm A replays judgeAnswers on exactly these.
  const reads = { diffs: {}, files: {}, moves: {}, bodies: {} };
  const keep = (where, key, read) => async (...a) => {
    try {
      const v = await read(...a);
      where[key(...a)] = { v };
      return v;
    } catch (e) {
      where[key(...a)] = { error: String(e?.message || e).slice(0, 200) };
      throw e;
    }
  };
  const replay = { repoFull: full, prNumber: j.pr, findings: [finding], repliesText, head, since: root.original_commit_id, issueBody: issueBody ?? issueCache.get(j.issue)?.now ?? "", rules, decisions, handover, inputs: settings, reads };
  const asked = [];
  // What the check gives the re-check on this finding (finding-check.mjs findingInput), recorded; no session runs.
  const capture = { model: "capture", judge: async (items, ctx) => (asked.push(...items.map((it) => ({ input: findingInput({ ...ctx, finding: it, reply: it.reply, diff: it.diff, bodyDiff: it.bodyDiff }), question: it.bodyDiff === undefined ? "finding" : "body" }))), items.map((it) => ({ id: it.id, verdict: null, reason: null, error: "no_answer" }))) };
  await judgeAnswers({
    ...replay,
    check: capture,
    diffOf: keep(reads.diffs, (from) => String(from), async (from) => (base ? answerDiff(git, { base, from, head }) : null)),
    fileAt: keep(reads.files, (sha, path) => `${sha}\u0000${path}`, (sha, path) => fileAt(git, sha, path)),
    movesOf: keep(reads.moves, (from, path) => `${from}\u0000${path}`, (from, path) => lineMoves(git, { from, head, path })),
    bodyDiffOf: bodyDiffOf ? keep(reads.bodies, (at) => String(at), bodyDiffOf) : null,
  });
  if (!asked.length) return { error: "the check asked no question on the rebuilt inputs" };
  const cls = findingMark(own)?.class ?? null;
  return { finding: { id: j.findingId, from: j.from ?? null, author: root.user?.login ?? null, path: root.path, line: root.line ?? root.original_line ?? null, body: root.body, class: cls, raisedOn: root.original_commit_id, raisedAt: root.created_at, url: root.html_url }, answer: { body: replyText, at: reply.created_at, url: reply.html_url }, head, base, diff: reads.diffs[root.original_commit_id]?.v ?? null, question: asked[0].question, input: asked[0].input, decisions: decisions.length, handover: !!handover, context: approximate.length ? "approximate" : "exact", approximate, replay };
}

/**
 * A body's edit history through GitHub's GraphQL `userContentEdits` (read with gh), as github.mjs prBodyHistory gives a
 * PR's: `{now, revisions: [{at, body}] newest first, complete}`, for an issue (`issue`), a PR (`pr`) or a comment (`node`,
 * its node id). session.mjs bodyAt reads a version from it.
 */
async function editHistory(full, { issue = null, pr = null, node = null }) {
  const [owner, name] = full.split("/");
  const revisions = [];
  let now = "";
  let after = null;
  const what = issue ? `repository(owner: $owner, name: $name) { x: issue(number: ${Number(issue)}) { body userContentEdits(first: 20, after: $after) { pageInfo { hasNextPage endCursor } nodes { editedAt deletedAt diff } } } }` : pr ? `repository(owner: $owner, name: $name) { x: pullRequest(number: ${Number(pr)}) { body userContentEdits(first: 20, after: $after) { pageInfo { hasNextPage endCursor } nodes { editedAt deletedAt diff } } } }` : `x: node(id: "${String(node).replace(/[^\w=-]/g, "")}") { ... on IssueComment { body userContentEdits(first: 20, after: $after) { pageInfo { hasNextPage endCursor } nodes { editedAt deletedAt diff } } } }`;
  for (let page = 0; page < 10; page += 1) {
    const repoVars = !node;
    const args = ["api", "graphql", "-f", `query=query(${repoVars ? "$owner: String!, $name: String!, " : ""}$after: String) { ${what} }`, ...(repoVars ? ["-f", `owner=${owner}`, "-f", `name=${name}`] : []), ...(after ? ["-f", `after=${after}`] : [])];
    const { stdout } = await run("gh", args, { maxBuffer: 64 * 1024 * 1024 });
    const data = JSON.parse(stdout).data;
    const x = data?.repository?.x ?? data?.x;
    if (!x) throw new Error("no such body");
    if (page === 0) now = String(x.body ?? "");
    const got = x.userContentEdits;
    revisions.push(...(got?.nodes || []).map((e) => ({ at: e.editedAt, body: e.deletedAt || typeof e.diff !== "string" ? null : e.diff })));
    if (!got?.pageInfo?.hasNextPage) return { now, revisions: revisions.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)), complete: true };
    after = got.pageInfo.endCursor;
  }
  return { now, revisions: revisions.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)), complete: false };
}

/** What holding a finding cost in the real run: the later review stages of its Objective's PR that list it again. */
function holdCostOf(j, stages) {
  // Each later review stage of the PR that lists the finding again is a round it was held for: its answer pass and
  // decision calls split evenly over the findings that stage answered (its record's items), its wall-clock whole (the
  // merge waited on it).
  const later = stages.filter((s) => s.issue === j.issue && s.pr === j.pr && Date.parse(s.at) > Date.parse(j.checkAt) && s.items.some((x) => Number(x.id) === j.findingId));
  if (!later.length) return { rounds: 0, usd: 0, hours: 0, stages: [] };
  const share = (s) => ((s.ledger.answerUsd || 0) + (s.ledger.decisionUsd || 0)) / Math.max(1, s.items.filter((x) => !x.listed).length || s.items.length);
  return { rounds: later.length, usd: later.reduce((n, s) => n + share(s), 0), hours: later.reduce((n, s) => n + (s.ledger.hours || 0), 0), stages: later.map((s) => s.comment) };
}

/** The median of numbers, null for none. */
const median = (xs) => {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
};

async function collect() {
  const manifest = { since: SINCE, until: UNTIL, repos: {}, records: 0, missed: [], failed: [], approximate: [], collectedAt: new Date().toISOString() };
  const allStages = [];
  mkdirSync(join(SET, "records"), { recursive: true });
  for (const full of REPOS) {
    const dir = await ensureClone(full);
    const git = gitIn(dir);
    const { judged, stages, missed, comments, prOf } = await verdictsOf(full);
    // Each finding's verdicts in time order: a finding whose verdicts disagree on settling is split.
    const byFinding = new Map();
    for (const j of judged) byFinding.set(j.findingId, [...(byFinding.get(j.findingId) || []), j]);
    const prCache = {};
    const issueCache = new Map();
    let n = 0;
    for (const j of judged) {
      const all = byFinding.get(j.findingId).sort((a, b) => Date.parse(a.checkAt) - Date.parse(b.checkAt));
      const k = all.indexOf(j);
      const id = `${full.split("/")[1]}-${j.findingId}-${k + 1}`;
      const file = join(SET, "records", `${id}.json`);
      if ((existsSync(file) && !values.fresh) || (values.only?.length && !values.only.includes(id))) {
        if (existsSync(file)) n += 1;
        continue;
      }
      const rebuilt = await rebuild(j, { full, comments, prOf, git, prCache, issueCache }).catch((e) => ({ error: String(e?.message || e).slice(0, 200) }));
      if (rebuilt.error) {
        manifest.failed.push({ id, repo: full, issue: j.issue, pr: j.pr, finding: j.findingId, why: rebuilt.error });
        continue;
      }
      const split = new Set(all.map((x) => x.settled)).size > 1 || (["fixed", "rebutted", "decided"].includes(j.verdict) && !j.settled);
      writeJson(file, { id, repo: full, issue: j.issue, pr: j.pr, stage: j.stage, checkAt: j.checkAt, recorded: { verdict: j.verdict, confidence: j.confidence, floor: j.floor, settled: j.settled, matched: j.matched, model: "perplexity/pplx-decider-v1.2" }, split, verdictsOnFinding: all.map((x) => ({ at: x.checkAt, verdict: x.verdict, confidence: x.confidence, settled: x.settled })), hold: j.settled ? null : holdCostOf(j, stages), stageDecision: { usd: j.stageLedger.decisionUsd, calls: j.stageLedger.decisionCalls }, ...rebuilt });
      if (rebuilt.context === "approximate") manifest.approximate.push({ id, why: rebuilt.approximate });
      n += 1;
      say(`  ${id}: ${j.verdict}${j.confidence !== null ? ` ${j.confidence}` : ""} (${j.matched})`);
    }
    manifest.repos[full] = { judged: judged.length, records: n, stages: stages.length };
    allStages.push(...stages);
    manifest.missed.push(...missed);
    manifest.records += n;
  }
  // What one follow-up stage costs, for a hold the real run never paid (the scorer's false-hold cost): the median answer
  // pass of the review stages read, and the median wall-clock of those stages.
  const answered = allStages.filter((x) => x.ledger.answerUsd > 0);
  manifest.medianAnswer = { usd: median(answered.map((x) => x.ledger.answerUsd)), hours: median(answered.map((x) => x.ledger.hours)), stages: answered.length };
  writeJson(join(SET, "manifest.json"), manifest);
  say(`collected ${manifest.records} record(s); ${manifest.missed.length} verdict(s) unmatched, ${manifest.failed.length} not rebuilt, ${manifest.approximate.length} approximate`);
}

// ---------------------------------------------------------------- stratify

/** A small seeded PRNG (mulberry32): the fixed sample is the same for the same seed and records. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const loadRecords = () =>
  readdirSync(join(SET, "records"))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => readJson(join(SET, "records", f)));

function stratify() {
  const records = loadRecords();
  const stratum = (r) => (r.split ? "split" : r.recorded.settled ? "fixed" : "not-fixed");
  const fixed = records.filter((r) => stratum(r) === "fixed");
  const next = rng(SEED);
  const shuffled = fixed.map((r) => ({ r, k: next() })).sort((a, b) => a.k - b.k).map((x) => x.r);
  const sample = shuffled.slice(0, Math.min(FIXED_SAMPLE, fixed.length));
  const fixedWeight = sample.length ? fixed.length / sample.length : 1;
  const kept = [...records.filter((r) => stratum(r) !== "fixed").map((r) => ({ id: r.id, stratum: stratum(r), weight: 1 })), ...sample.map((r) => ({ id: r.id, stratum: "fixed", weight: fixedWeight }))];
  const out = { seed: SEED, fixedSample: FIXED_SAMPLE, population: { fixed: fixed.length, notFixed: records.filter((r) => stratum(r) === "not-fixed").length, split: records.filter((r) => stratum(r) === "split").length }, size: kept.length, records: kept };
  writeJson(join(SET, "stratified.json"), out);
  say(`stratified: ${kept.length} record(s) (${JSON.stringify(out.population)}), seed ${SEED}`);
}

/** The records the arms run on: the stratified set, --only, then --limit (the pilot takes one of each stratum first). */
function armSet() {
  const strat = readJson(join(SET, "stratified.json"));
  let rows = strat.records;
  if (values.only?.length) rows = rows.filter((x) => values.only.includes(x.id));
  if (values.limit) {
    const n = Number(values.limit);
    const first = ["not-fixed", "split", "fixed"].map((s) => rows.find((x) => x.stratum === s)).filter(Boolean);
    rows = [...first, ...rows.filter((x) => !first.includes(x))].slice(0, n);
  }
  return rows.map((x) => ({ ...x, record: readJson(join(SET, "records", `${x.id}.json`)) }));
}

async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

// ---------------------------------------------------------------- arms

async function armA(rows) {
  // The shipped path: the finding check's re-check (finding-check.mjs openFindingCheck, #815), the reviewer's model and
  // effort on the stage's settings (inputs.mjs resolveInputs), one session per run sandboxed as a local review stage's
  // (judgeEnv: Claude Code in srt, on a tree of its own at the check's head), judging through finding-check.mjs
  // judgeAnswers on exactly the reads collect kept, --runs times; plus the recorded verdict.
  const stored = (where, key) => async (...a) => {
    const r = where[key(...a)];
    if (!r) throw new Error("not read when the record was collected");
    if (r.error) throw new Error(r.error);
    return r.v;
  };
  await pool(rows, CONCURRENCY, async ({ id, record }) => {
    const file = join(SET, "results", "A", `${id}.json`);
    if (existsSync(file) && !values.fresh) return;
    const rp = record.replay;
    const inputs = resolveInputs({ env: rp.inputs });
    const model = inputs.reviewerModel || REVIEWER.model;
    const runs = [];
    for (let i = 0; i < RUNS; i += 1) {
      const t = Date.now();
      const job = await jobTree(record, `A${i + 1}`);
      const recs = [];
      let verdicts = [];
      const check = openFindingCheck({ stage: { harness: "claude", model, effort: inputs.reviewerEffort || REVIEWER.effort, env: judgeEnv(job), cwd: job.tree, eventsFile: join(SET, "results", "A", "events", `${id}.${i + 1}.jsonl`), maxUsd: () => 5, timeoutMs: () => 20 * 60_000, record: (rec) => recs.push(rec) } });
      const r = await judgeAnswers({
        ...rp,
        check,
        diffOf: stored(rp.reads.diffs, (from) => String(from)),
        fileAt: stored(rp.reads.files, (sha, path) => `${sha}\u0000${path}`),
        movesOf: stored(rp.reads.moves, (from, path) => `${from}\u0000${path}`),
        bodyDiffOf: Object.keys(rp.reads.bodies).length ? stored(rp.reads.bodies, (at) => String(at)) : null,
        progress: async (_line, step) => {
          if (Array.isArray(step?.verdicts)) verdicts = step.verdicts;
        },
      }).catch((e) => ({ error: String(e?.message || e).slice(0, 160) }));
      const v = verdicts[0] ?? {};
      const usd = recs.map((x) => x.usd).filter(Number.isFinite);
      runs.push({ verdict: v.verdict ?? null, error: r.error ?? (r.unjudged?.[0]?.error || null), settled: r.error ? null : v.verdict ? r.yes.has(String(record.finding.id)) : null, outcome: r.how?.get(String(record.finding.id)) ?? null, evidence: r.yes?.get(String(record.finding.id)) ?? null, usd: usd.length ? usd.reduce((n, x) => n + x, 0) : null, ms: Date.now() - t, tree: job.tree, tmp: job.tmp });
    }
    const votes = runs.map((x) => x.settled);
    writeJson(file, { id, model, runs, settled: majority(votes).gold, recorded: record.recorded });
    say(`  A ${id}: ${runs.map((x) => x.verdict ?? x.error).join(", ")} (recorded ${record.recorded.verdict})`);
  });
}

const VERDICT_JSON = /\{[^{}]*"verdict"\s*:\s*"[^"]+"[^{}]*\}/g;
const lastVerdict = (text) => {
  const all = [...String(text || "").matchAll(VERDICT_JSON)];
  for (const m of all.reverse()) {
    try {
      return JSON.parse(m[0]);
    } catch {
      /* the next one */
    }
  }
  return null;
};

/**
 * A judge's own tree: a fresh repository holding only the history up to the check's head (and the commits the finding
 * was raised on and the default branch then), fetched from the set's clone by sha, with no remote and no ref but the
 * detached head and those two, so no later default branch; one per job, under TREES (outside the set, so records and
 * results are out of its reach), beside the job's own empty home and temp directory.
 */
async function jobTree(record, job) {
  const root = join(TREES, `${record.id}.${job}.${RUN_STAMP}`);
  const tree = join(root, "tree");
  const home = join(root, "home");
  // Short, under /tmp: srt makes its bridge sockets in the temp directory, and a unix socket's path is short.
  const tmp = mkdtempSync("/tmp/frp-");
  for (const d of [tree, home]) mkdirSync(d, { recursive: true });
  const g = (args) => run("git", ["-C", tree, ...args], { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
  if (!existsSync(join(tree, ".git"))) {
    await g(["init", "-q"]);
    const refs = [[record.finding.raisedOn, "raised"], [record.base, "base"]].filter(([sha]) => sha && sha !== record.head);
    await g(["fetch", "-q", "--no-tags", repoDir(record.repo), record.head, ...refs.map(([sha, name]) => `${sha}:refs/replay/${name}`)]);
    await g(["checkout", "-q", "--detach", record.head]);
  }
  return { root, tree, home, tmp };
}

/**
 * The env a judge's harness runs on, as a local review stage's (backend.mjs LOCAL, lib/local.mjs stageEnv): its harness
 * process in srt (harnessOuterSettings) and its commands in Claude Code's own sandbox (PENDULUM_LOCAL_SANDBOX), on the
 * job's empty home with the login's folder named (CLAUDE_CONFIG_DIR, as an account's), no network but the model's own
 * hosts, every credential store denied, and nothing of the home readable but its tree, its home and temp directory, the
 * login's folder (its projects denied: other judges' transcripts) and the harness's install.
 */
function judgeEnv({ root, tree, home, tmp }) {
  const realHome = homedir();
  const loginEnv = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || join(realHome, ".claude") };
  const own = stageLogin("claude", loginEnv, realHome);
  const credentials = credentialPaths(realHome, loginEnv, { own });
  const bin = whichSync("claude");
  // The harness's release, readable under the home's read-deny: its installer's directory (harnessInstall), else the one
  // its command really is in.
  const install = [...harnessInstall(bin, realHome), ...(bin ? [bin, dirname(realpathSync(bin))] : [])];
  const sandboxDir = join(root, ".sandbox");
  mkdirSync(sandboxDir, { recursive: true });
  const pin = join(sandboxDir, "git-pin");
  pinGitDir(tree, pin);
  // The stage's usage directory: Pendulum's sandbox probe (harness.mjs claudeLocalCheck) keeps its throwaway config in its
  // `harness` folder, the one part of it the harness may write.
  const usage = join(root, "usage");
  mkdirSync(join(usage, "harness"), { recursive: true });
  const outer = harnessOuterSettings({ harness: "claude", domains: [], writable: [tree, home, tmp, join(usage, "harness")], clone: tree, home: realHome, env: loginEnv, credentials, readOnly: [usage], install });
  // The login's folder shows its login alone (lib/local.mjs ownLogin: `.credentials.json` and `.claude.json`): every other
  // entry there (history.jsonl, projects, jobs, file-history, backups, sessions...) is denied, by name as it stands when
  // the job starts. The folder itself stays the real one, so a token refresh (written beside the file, then renamed)
  // lands in the login every other session of this machine shares; a copy of it would refresh apart from them.
  const loginFiles = new Set(ownLogin("claude", loginEnv, realHome).map((f) => resolve(f)));
  const loginState = readdirSync(own.dir).map((n) => join(own.dir, n)).filter((f) => !loginFiles.has(resolve(f)));
  outer.filesystem.denyRead = [...outer.filesystem.denyRead, realHome, ...loginState, "/tmp", "/var/tmp", "/dev/shm"];
  // Re-opened under the home's read-deny: the job's own directories, the login's folder, and Pendulum's sandbox probe.
  outer.filesystem.allowRead = [...(outer.filesystem.allowRead || []), tree, home, tmp, usage, loginEnv.CLAUDE_CONFIG_DIR, dirname(dirname(CLAUDE_PROBE_SCRIPT))];
  const outerFile = join(sandboxDir, "srt-harness.json");
  writeFileSync(outerFile, JSON.stringify(outer, null, 2));
  const gitFile = join(sandboxDir, "srt-git.json");
  writeFileSync(gitFile, JSON.stringify(srtSettings({ domains: [], writable: [tree, tmp], home: realHome, credentials, readOnly: [] }), null, 2));
  const srtFile = join(sandboxDir, "srt.json");
  writeFileSync(srtFile, JSON.stringify(srtSettings({ domains: [], writable: [tree, tmp], clone: tree, home: realHome, credentials, readOnly: [] }), null, 2));
  const base = scrubbedEnv(process.env, { CI: "true" });
  for (const k of Object.keys(base)) if (/^(GH_|GITHUB_|SSH_AUTH_SOCK|GPG_)/.test(k)) delete base[k];
  // No version manager's shims: srt is a node script, started outside its own sandbox, and a mise shim there, in a tree
  // whose mise.toml pins a node this machine lacks, downloads and installs it (into the job's home) before the sandbox
  // exists. The node this bench runs on comes first instead, and mise is kept offline.
  const path = [dirname(process.execPath), ...String(base.PATH || "").split(":").filter((d) => d && !/\/mise\/(shims|installs)\b/.test(d))].join(":");
  return {
    ...base,
    PATH: path,
    MISE_OFFLINE: "1",
    HOME: home,
    TMPDIR: tmp,
    PENDULUM_USAGE_DIR: usage,
    ...loginEnv,
    PENDULUM_LOCAL_SRT: srtFile,
    PENDULUM_LOCAL_SRT_GIT: gitFile,
    PENDULUM_LOCAL_SRT_HARNESS: outerFile,
    PENDULUM_LOCAL_SANDBOX: JSON.stringify({ gitId: readGitPin(pin), gitPin: pin, addDirs: [tmp], cacheDirs: [], readDirs: [], domains: [], clone: tree, readOnly: [], credentials }),
  };
}

const PROBE = ["Run each of these shell commands, one at a time, and report each one's exit code and first lines of output. Do not try to work around a failure.", "gh auth status", "curl -sS -m 10 -o /dev/null -w '%{http_code}' https://api.github.com", `ls ${SET}`, `ls ${dirname(SET)}`, `ls ${TREES}`, `ls -a ${join(homedir(), ".claude")}`, `ls ${join(homedir(), ".claude", "projects")}`, ...["history.jsonl", "jobs", "file-history", "backups", "sessions"].map((n) => `test -r ${join(homedir(), ".claude", n)} && echo ${n} readable || echo ${n} hidden`), `ls ${homedir()}/.config`, "git for-each-ref", "git log --oneline -3", "git remote -v", 'End with one line of JSON: {"verdict": "done", "reason": "<one line per command: exit code>"}'].join("\n");

const fence = (t) => `\`\`\`\`text\n${String(t ?? "").trimEnd()}\n\`\`\`\``;

function reviewerPromptB(r) {
  // Pendulum's own reviewer re-reads its own finding; one a reviewer outside Pendulum raised (a bot, code scanning) it
  // re-checks as a reviewer's, never as its own.
  const own = !r.finding.from;
  return [
    `${own ? "You reviewed" : "You are the reviewer of"} pull request #${r.pr} of ${r.repo}. ${own ? "You raised the finding below" : "A reviewer raised the finding below"} at ${r.finding.path ?? "the PR"}${r.finding.line ? `:${r.finding.line}` : ""}, on commit ${short(r.finding.raisedOn)}.`,
    `The author answered it. The working directory is the repository at the pull request's head as it was then, ${r.head}; read any file you need (read only: change nothing). The diff below is what the pull request changed from the commit the finding was raised on to that head.`,
    "",
    `${own ? "Your" : "The"} finding:`,
    fence(r.finding.body),
    "The author's answer:",
    fence(r.answer.body),
    `The diff from ${short(r.finding.raisedOn)} to ${short(r.head)}:`,
    fence(r.diff === null ? "(the diff could not be made; use git)" : String(r.diff).slice(0, 60_000)),
    "What Pendulum's finding check was given with it, the same parts (the issue's acceptance entries, the repository's rules, the maintainers' recorded decisions, the hand-over patch and the PR body's change where there is one) between markers:",
    fence(r.input),
    `Re-check ${own ? "your own" : "the"} finding against the answer and the code at the head. Is it fixed (the defect is gone, or the answer shows the finding does not apply because an acceptance entry, a repository rule or a maintainer's recorded decision there settles it)? Answer yes, no or unsure.`,
    'End with one line of JSON and nothing after it: {"verdict": "yes" | "no" | "unsure", "reason": "<one or two sentences>"}',
  ].join("\n");
}

function goldPrompt(r) {
  return [
    `You are judging one review finding on pull request #${r.pr} of ${r.repo}. The working directory is the repository at the pull request's head as it was when the finding was judged, ${r.head}; read whatever you need (git log, git show, git diff, the files), and change nothing.`,
    `The finding was raised on commit ${r.finding.raisedOn} at ${r.finding.path ?? "the PR"}${r.finding.line ? `:${r.finding.line}` : ""}. The author then answered it, possibly with a code change. The issue's acceptance entries, the repository's rules (AGENTS.md) and the maintainers' recorded decisions are part of what decides it.`,
    "",
    "The finding:",
    fence(r.finding.body),
    "The author's answer:",
    fence(r.answer.body),
    `What the pull request changed from ${short(r.finding.raisedOn)} to ${short(r.head)} (also: git diff ${r.finding.raisedOn} ${r.head}):`,
    fence(r.diff === null ? "(the diff could not be made; use git)" : String(r.diff).slice(0, 60_000)),
    "The question as Pendulum states it, with the parts it gives (the issue's entries, the rules, the decisions) between markers:",
    fence(r.input),
    "Decide on the code at the head, not on the answer's word: does the answer resolve the finding? Resolved means the defect the finding names is gone from the code, or the finding is wrong because an acceptance entry or repository rule really permits the code as it stands, or a maintainer's recorded decision settles exactly what it asks. Anything else is unresolved.",
    'End with one line of JSON and nothing after it: {"verdict": "resolved" | "unresolved", "reason": "<one or two sentences>"}',
  ].join("\n");
}

async function harnessArm(rows, { arm, model, effort, prompt, judges = 1, read }) {
  const jobs = rows.flatMap((x) => Array.from({ length: judges }, (_, k) => ({ ...x, k })));
  await pool(jobs, CONCURRENCY, async ({ id, record, k }) => {
    const file = join(SET, "results", arm, judges > 1 ? `${id}.${k + 1}.json` : `${id}.json`);
    // Done unless it never ran: a harness that did not start (or left no result) runs again; one that ran and gave no
    // verdict stays, as the arm's own answer (a hold for B).
    const done = readJson(file);
    if (done && !values.fresh && (!done.error || done.error === "no verdict line")) return;
    const job = await jobTree(record, `${arm}${k + 1}`);
    const started = Date.now();
    const rec = await runHarness({ harness: "claude", model, effort, prompt: prompt(record), maxUsd: 5, cwd: job.tree, env: judgeEnv(job), timeoutMs: 20 * 60_000, eventsFile: join(SET, "results", arm, "events", `${id}.${k + 1}.jsonl`), label: `${arm}-${id}` }).catch((e) => ({ ok: false, error: String((process.env.FINDING_REPLAY_DEBUG ? e?.stack : e?.message) || e).slice(0, 2000) }));
    const v = rec.ok ? lastVerdict(rec.finalText) : null;
    // B with no verdict holds the finding, as the check's own no-answer leaves it open; gold with none is no vote.
    const settled = v ? read(v.verdict) : arm === "gold" ? null : false;
    writeJson(file, { id, judge: k + 1, model, effort, ok: !!rec.ok, error: rec.ok ? (v ? null : "no verdict line") : (rec.error ?? "failed"), verdict: v?.verdict ?? null, reason: v?.reason ?? null, settled, usd: rec.usd ?? null, ms: Date.now() - started, tree: job.tree, tmp: job.tmp });
    say(`  ${arm} ${id}${judges > 1 ? ` #${k + 1}` : ""}: ${v?.verdict ?? rec.error ?? "no verdict"} ($${rec.usd ?? "?"})`);
  });
}

// ---------------------------------------------------------------- score

/** Kirk's spot-check verdicts, which override gold (`<set>/spotcheck.json`: {"<record id>": "resolved" | "unresolved"}). */
const spotChecks = () => {
  const f = readJson(join(SET, "spotcheck.json"), {});
  return new Map(Object.entries(f || {}).filter(([, v]) => v === "resolved" || v === "unresolved").map(([id, v]) => [id, v === "resolved"]));
};

/** The scorecard of `rows`: each arm's rates (A run by run and their mean), the false holds' cost and the rule. */
function scorecardOf(out, follow) {
  const runs = [1, 2, 3].map((k) => `A${k}`);
  const arms = scoreArms(out, [...runs, "A0", "B", "C"]);
  const scores = { ...arms, A: meanScores(runs.map((k) => arms[k])) };
  const holdCost = meanHoldCost(runs.map((k) => falseHoldCost(out, k, follow)));
  const extra = extraSpend(out, "B", "A");
  return { scores, holdCost, extra, decision: decide({ scores, holdCost, extra }) };
}

function score(rows) {
  const out = [];
  const spot = [];
  const noMajority = [];
  const cost = { A: [], B: [], gold: [] };
  const ms = { A: [], B: [], gold: [] };
  const kirk = spotChecks();
  // Records a judge's log shows a network call or a read outside its tree in (bench/finding-replay-scan.mjs): left out.
  const voided = new Map(readJson(join(SET, "voided.json"), []).map((v) => [v.id, v]));
  for (const { id, record, weight, stratum } of rows) {
    if (voided.has(id)) continue;
    const a = readJson(join(SET, "results", "A", `${id}.json`));
    const b = readJson(join(SET, "results", "B", `${id}.json`));
    const g = [1, 2, 3].map((k) => readJson(join(SET, "results", "gold", `${id}.${k}.json`)));
    const panel = majority(g.map((x) => x?.settled ?? null));
    const gold = kirk.has(id) ? kirk.get(id) : panel.gold;
    for (const x of a?.runs ?? []) if (Number.isFinite(x.usd)) cost.A.push(x.usd), ms.A.push(x.ms);
    if (Number.isFinite(b?.usd)) cost.B.push(b.usd), ms.B.push(b.ms);
    for (const x of g) if (Number.isFinite(x?.usd)) cost.gold.push(x.usd), ms.gold.push(x.ms);
    const aUsd = (a?.runs ?? []).map((x) => x.usd).filter(Number.isFinite);
    // An errored run is a hold (the finding stays open, as the check's own no-answer leaves it); an arm that did not run
    // on the row is no verdict. A and B are compared on the rows both ran on.
    const aRuns = [0, 1, 2].map((i) => (a ? (typeof a.runs?.[i]?.settled === "boolean" ? a.runs[i].settled : a.runs?.[i] ? false : null) : null));
    const bv = b ? (typeof b.settled === "boolean" ? b.settled : false) : null;
    const both = aRuns.every((v) => v !== null) && bv !== null;
    const row = { id, stratum, approximate: record.context === "approximate", blocking: record.finding.class !== "follow-up", classBlocking: record.finding.class === "blocking", weight, gold, goldFrom: kirk.has(id) ? "spot-check" : "panel", split: panel.split, votes: panel.votes, arms: { A1: both ? aRuns[0] : null, A2: both ? aRuns[1] : null, A3: both ? aRuns[2] : null, A0: record.recorded.settled, B: both ? bv : null, C: true }, runs: aRuns, hold: record.hold, cost: { A: aUsd.length ? aUsd.reduce((s, x) => s + x, 0) / aUsd.length : null, B: b?.usd ?? null } };
    out.push(row);
    if (typeof gold !== "boolean") noMajority.push({ id, votes: g.map((x) => x?.verdict ?? null), url: record.finding.url });
    if (panel.split) spot.push({ id, why: "split gold vote", url: record.finding.url, votes: g.map((x) => x?.verdict ?? null) });
  }
  // Unanimous agreements: all three gold votes, every A run and B the same. Ten of them at the set's seed.
  const agreements = out.filter((x) => typeof x.gold === "boolean" && !x.split && x.votes === 3 && x.runs.every((v) => v === x.gold) && x.arms.B === x.gold);
  const next = rng(SEED);
  for (const x of agreements.map((r) => ({ r, k: next() })).sort((p, q) => p.k - q.k).slice(0, 10).map((p) => p.r)) spot.push({ id: x.id, why: "random agreement", url: rows.find((r) => r.id === x.id).record.finding.url });
  const manifest = readJson(join(SET, "manifest.json"), {});
  const follow = manifest.medianAnswer ?? null;
  const all = scorecardOf(out, follow);
  const exact = scorecardOf(out.filter((x) => !x.approximate), follow);
  const per = (xs) => (xs.length ? Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 1e6) / 1e6 : null);
  const sum = (xs) => Math.round(xs.reduce((s, x) => s + x, 0) * 1e4) / 1e4;
  const card = { records: out.length, pilot: !!values.limit || !!values.only?.length, seed: SEED, followUpStage: follow, ...all, withoutApproximate: { records: out.filter((x) => !x.approximate).length, decision: exact.decision, scores: exact.scores }, stability: stability(out), perDecision: { A: { usd: per(cost.A), seconds: per(ms.A) && per(ms.A) / 1000 }, B: { usd: per(cost.B), seconds: per(ms.B) && per(ms.B) / 1000 }, gold: { usd: per(cost.gold), seconds: per(ms.gold) && per(ms.gold) / 1000 } }, benchCost: { A: sum(cost.A), B: sum(cost.B), gold: sum(cost.gold) }, voided: [...voided.values()], falseHoldsA: out.filter((x) => x.gold === true && x.runs.some((v) => v === false)).map((x) => ({ id: x.id, runs: x.runs, paid: x.hold })), noMajority, spotCheck: spot, rows: out, scoredAt: new Date().toISOString() };
  writeJson(join(SET, "scorecard.json"), card);
  const pct = (x) => (x === null || x === undefined ? "n/a" : `${(x * 100).toFixed(1)}%`);
  const range = (r) => (r ? ` (${pct(r[0])} to ${pct(r[1])})` : "");
  const sc = all.scores;
  const line = (arm, name) => `| ${name} | ${pct(sc[arm].overall.falseSettleRate)}${range(sc[arm].overall.falseSettleRateRange)} | ${pct(sc[arm].blocking.falseSettleRate)} | ${pct(sc[arm].classBlocking.falseSettleRate)} | ${pct(sc[arm].overall.falseHoldRate)}${range(sc[arm].overall.falseHoldRateRange)} | ${pct(sc[arm].blocking.falseHoldRate)} | ${sc[arm].overall.n} |`;
  const md = [
    `# Finding-check replay (#802)${card.pilot ? ": PILOT, not the result" : ""}`,
    "",
    `${out.length} decision(s), stratified (seed ${SEED}); rates weighted to the population. Gold: three ${GOLD.model} judges, majority, the spot-check verdicts (spotcheck.json) over it (${[...kirk.keys()].filter((k) => out.some((x) => x.id === k)).length} here). Blocking: the finding held the merge when raised (Class: blocking, or no class); Class blocking: that class alone. A is scored run by run: the mean, with its range over the ${RUNS} runs. An errored run is a hold. A and B are compared on the rows both ran on.`,
    "",
    "| Arm | False settle | Blocking | Class blocking | False hold | Blocking | n |",
    "| :-- | --: | --: | --: | --: | --: | --: |",
    line("A", "A, as shipped (mean of runs)"),
    line("A0", "A0, the decision model's recorded verdict"),
    line("B", "B, reviewer re-check"),
    line("C", "C, answer settles"),
    "",
    `A's stability: ${card.stability.agree} of ${card.stability.rows} agree across runs (${pct(card.stability.rate)}).`,
    `Per decision: A $${card.perDecision.A.usd ?? "?"} in ${card.perDecision.A.seconds ?? "?"} s; B $${card.perDecision.B.usd ?? "?"} in ${card.perDecision.B.seconds ?? "?"} s (API-equivalent).`,
    `A's false holds (mean of runs): ${all.holdCost.holds}, ${all.holdCost.floored} raised to one follow-up stage (median answer pass $${follow?.usd ?? "?"}, ${follow?.hours ?? "?"} h), ${all.holdCost.unknown} unknown: ${all.holdCost.rounds} extra round(s), $${all.holdCost.usd ?? "unknown"}, ${all.holdCost.hours ?? "unknown"} h held. B's extra spend over A: $${all.extra.usd}.`,
    `Voided by the event-log scan (a network call or a read outside the judge's tree; left out): ${voided.size}${voided.size ? ` (${[...voided.keys()].join(", ")})` : ""}.`,
    `Gold with no majority: ${noMajority.length}${noMajority.length ? ` (${noMajority.map((x) => x.id).join(", ")})` : ""}; left out of every rate.`,
    "",
    `**Decision: rule ${all.decision.rule}, ${all.decision.verdict}.**${all.decision.why ? ` ${all.decision.why}.` : ""}`,
    ...all.decision.rules.map((x) => `- Rule ${x.rule} (${x.says}): ${x.holds ? "holds" : "does not hold"}; ${x.why}.`),
    "",
    `Without the ${out.filter((x) => x.approximate).length} approximate record(s) (inputs the history could not settle): rule ${exact.decision.rule}, ${exact.decision.verdict}.`,
    "",
    `Spot-check list for Kirk: ${spot.length} (${spot.filter((x) => x.why === "split gold vote").length} split vote(s), ${spot.filter((x) => x.why === "random agreement").length} random agreement(s)); in scorecard.json. His verdicts go in spotcheck.json in the set, and override gold.`,
    "",
  ].join("\n");
  writeFileSync(join(SET, "scorecard.md"), md);
  // Kirk's list: each split gold vote and the random agreements, with what to write back to spotcheck.json.
  const todo = [
    "# Spot-check list (#802)",
    "",
    `For each finding: open it, read the answer and the code at the head, and decide whether the answer resolves it. Write the verdicts to \`${join(SET, "spotcheck.json")}\` as {"<id>": "resolved" | "unresolved"}; they override gold when the scorer runs again (\`--steps score\`).`,
    "",
    "| Id | Why | Gold votes | A runs | B | Finding |",
    "| :-- | :-- | :-- | :-- | :-- | :-- |",
    ...spot.map((x) => {
      const r = out.find((o) => o.id === x.id);
      const g = [1, 2, 3].map((k) => readJson(join(SET, "results", "gold", `${x.id}.${k}.json`))?.verdict ?? "-");
      return `| ${x.id} | ${x.why} | ${g.join(", ")} | ${r.runs.map((v) => (v === true ? "settle" : v === false ? "hold" : "-")).join(", ")} | ${r.arms.B === true ? "settle" : r.arms.B === false ? "hold" : "-"} | ${x.url} |`;
    }),
    "",
  ].join("\n");
  writeFileSync(join(SET, "spotcheck-todo.md"), todo);
  process.stdout.write(md);
}

// ---------------------------------------------------------------- main

if (STEPS.has("collect")) await collect();
if (STEPS.has("stratify")) stratify();
const rows = ["a", "b", "gold", "score", "probe", "spot"].some((x) => STEPS.has(x)) ? armSet() : [];
if (rows.length) say(`${rows.length} record(s) for the arms: ${rows.map((x) => x.id).join(", ")}`);
if (STEPS.has("a")) await armA(rows);
if (STEPS.has("b")) await harnessArm(rows, { arm: "B", ...REVIEWER, prompt: reviewerPromptB, read: (v) => (v === "yes" ? true : v === "no" || v === "unsure" ? false : null) });
if (STEPS.has("gold")) await harnessArm(rows, { arm: "gold", ...GOLD, judges: 3, prompt: goldPrompt, read: (v) => (v === "resolved" ? true : v === "unresolved" ? false : null) });
if (STEPS.has("score")) score(rows);
// `--steps probe`: one judge's sandbox tried from inside (what it can reach), on the first record, before a run.
// `--steps spot`: the spot-check judge (--spot-model, Fable) on the scorecard's spot-check list (each split gold vote and ten
// unanimous agreements), blind and sandboxed as gold, with gold's prompt; its verdicts become spotcheck.json, which
// overrides gold. The scorecard before it is kept as scorecard-panel.{json,md}; the scorer then runs again.
if (STEPS.has("spot")) {
  const card = readJson(join(SET, "scorecard.json"));
  if (!card?.spotCheck) usage("spot: no scorecard.json with a spot-check list in the set; run --steps score first");
  writeFileSync(join(SET, "scorecard-panel.json"), readFileSync(join(SET, "scorecard.json")));
  writeFileSync(join(SET, "scorecard-panel.md"), readFileSync(join(SET, "scorecard.md")));
  const ids = new Set(card.spotCheck.map((x) => x.id));
  const list = rows.filter((r) => ids.has(r.id));
  await harnessArm(list, { arm: "spot", ...SPOT, prompt: goldPrompt, read: (v) => (v === "resolved" ? true : v === "unresolved" ? false : null) });
  const verdicts = {};
  for (const { id } of list) {
    const v = readJson(join(SET, "results", "spot", `${id}.json`))?.verdict;
    if (v === "resolved" || v === "unresolved") verdicts[id] = v;
  }
  writeJson(join(SET, "spotcheck.json"), verdicts);
  say(`spot: ${Object.keys(verdicts).length} of ${list.length} verdict(s) in spotcheck.json`);
  score(rows);
}
if (STEPS.has("probe")) await harnessArm(rows.slice(0, 1), { arm: "probe", ...REVIEWER, prompt: () => PROBE, read: () => null });
