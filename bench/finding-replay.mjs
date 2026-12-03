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
 *   --fresh                 redo results that exist
 *
 * Steps:
 * - collect: every verdict the decision model gave on a finding in the window, from Pendulum's own records on GitHub
 *   (read-only gh): the review stages' progress comments on each Objective (the `AI judge verdicts` line: place,
 *   verdict, confidence; the findings record: id and outcome; the log and the ledger), matched to the finding by the
 *   resolved marker's evidence (exact) or by its place among the stage's not-fixed findings. For each, what the check
 *   saw is rebuilt through Pendulum's own code (finding-check.mjs judgeAnswers with a decider that only records the
 *   question): the finding, Pendulum's reply as posted before the check, the PR head then, the file windows and the
 *   diff since the finding was raised, the issue's entries, AGENTS.md at the head and the maintainers' decisions then.
 *   records/<id>.json each, and manifest.json (counts, what could not be matched or rebuilt).
 * - stratify: every not-fixed verdict, every split one (a finding whose verdicts disagree across checks, or a resolving
 *   verdict under the floor), and a seeded sample of the fixed ones; stratified.json with each record's weight (its
 *   stratum's population over its sample).
 * - a: the recorded question asked again of the shipped decision model (openVendor's ai-gateway adapter, the key as
 *   decider.mjs deciderKeyState reads it, the model the verdict named), --runs times; plus the recorded verdict.
 * - b: the pinned reviewer (inputs.mjs MODEL_DEFAULTS.claude.reviewer_model) through runHarness, in a worktree at the
 *   head: given its finding, the answer and the diff, is it fixed: yes, no or unsure.
 * - gold: three independent judges (--gold-model through the claude CLI, runHarness) with the repository at the head,
 *   blind to every arm: does the answer resolve the finding.
 * - score: scorecard.json and scorecard.md (bench/lib/finding-score.mjs), with Kirk's spot-check list.
 * Model calls run on the logins already set up (real HOME). Exit 0 done; 64 usage.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { ghApi } from "./lib/gh.mjs";
import { decide, extraSpend, falseHoldCost, majority, scoreArms, stability } from "./lib/finding-score.mjs";
import { FINDING_QUESTION, BODY_FINDING_QUESTION, judgeAnswers, openFindingCheck, resolves } from "../plugin/scripts/lib/finding-check.mjs";
import { answerDiff, fileAt, lineMoves } from "../plugin/scripts/lib/session.mjs";
import { findingsOf, maintainerDecisions } from "../plugin/scripts/lib/logic.mjs";
import { deciderKeyState } from "../plugin/scripts/lib/decider.mjs";
import { openVendor } from "../plugin/scripts/lib/adapters/decider.mjs";
import { runHarness, scrubbedEnv } from "../plugin/scripts/lib/harness.mjs";
import { MODEL_DEFAULTS } from "../plugin/scripts/lib/inputs.mjs";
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
const GOLD = { model: values["gold-model"] ?? "claude-opus-5-5", effort: values["gold-effort"] ?? "high" };
const CONCURRENCY = Math.max(1, Number(values.concurrency ?? 4));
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
        const settled = resolves({ verdict: v.verdict, confidence: v.confidence }, floorOf(floor));
        out.push({ repo: full, issue, pr: rec.pr, stage: c.id, findingId: Number(id), place: v.place, verdict: v.verdict, confidence: v.confidence, floor, settled, matched: how, checkAt: new Date(checkAt).toISOString(), resolvedAt: exact?.created_at ?? null, logShas: before, stageLedger: stage.ledger });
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

/** Rebuild what one check saw, through finding-check.mjs judgeAnswers with a decider that records the question only. */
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
  if (!issueCache.has(j.issue)) issueCache.set(j.issue, await ghApi(`repos/${full}/issues/${j.issue}`).catch(() => null));
  const issueBody = issueCache.get(j.issue)?.body ?? "";
  const agents = await git(["show", `${head}:AGENTS.md`], { maxBytes: 64 * 1024 });
  const rules = agents.code === 0 ? `AGENTS.md:\n${agents.stdout}` : "";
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
  // The hand-over patch, as Pendulum's hand-over comment on the issue carries it now (its text then is not kept).
  const posted = prCache.decisions.get(j.pr).find((c) => c.on === "issue" && String(c.body || "").startsWith(`${handoverMarker(j.issue)}\n`));
  const handover = posted ? (handoverOf(posted.body.slice(handoverMarker(j.issue).length + 1)) ?? null) : null;
  const finding = { ...root, raisedOn: root.original_commit_id, ...(Number.isInteger(root.original_line) ? { raisedLine: root.original_line } : {}), raisedAt: root.created_at };
  const asked = [];
  const capture = { name: "capture", decide: async (input, question) => (asked.push({ input, question: question === BODY_FINDING_QUESTION ? "body" : question === FINDING_QUESTION ? "finding" : question?.name }), { verdict: null, confidence: null, error: "no_answer" }) };
  const check = openFindingCheck({ decider: capture });
  const diffs = new Map();
  await judgeAnswers({
    repoFull: full,
    prNumber: j.pr,
    findings: [finding],
    repliesText: JSON.stringify([{ id: j.findingId, body: replyText, fixed: /^(fixed|restored|done)\b/i.test(replyText) }]),
    check,
    diffOf: async (from) => {
      if (!diffs.has(from)) diffs.set(from, base ? await answerDiff(git, { base, from, head }) : null);
      return diffs.get(from);
    },
    head,
    fileAt: (sha, path) => fileAt(git, sha, path),
    movesOf: (from, path) => lineMoves(git, { from, head, path }),
    since: root.original_commit_id,
    issueBody,
    rules,
    decisions,
    handover,
  });
  if (!asked.length) return { error: "the check asked no question on the rebuilt inputs" };
  const cls = /\*\*Class: (blocking|follow-up)/.exec(root.body || "")?.[1] ?? null;
  return { finding: { id: j.findingId, path: root.path, line: root.line ?? root.original_line ?? null, body: root.body, class: cls, raisedOn: root.original_commit_id, raisedAt: root.created_at, url: root.html_url }, answer: { body: replyText, at: reply.created_at, url: reply.html_url }, head, base, diff: diffs.get(root.original_commit_id) ?? null, question: asked[0].question, input: asked[0].input, decisions: decisions.length, handover: !!handover };
}

/** What holding a finding cost in the real run: the later review stages of its Objective's PR that list it again. */
function holdCostOf(j, stages) {
  const later = stages.filter((s) => s.issue === j.issue && s.pr === j.pr && Date.parse(s.at) > Date.parse(j.checkAt) && s.items.some((x) => Number(x.id) === j.findingId));
  if (!later.length) return { rounds: 0, usd: 0, hours: 0, stages: [] };
  return { rounds: later.length, usd: later.reduce((n, s) => n + (s.ledger.answerUsd || 0) + (s.ledger.decisionUsd || 0), 0), hours: later.reduce((n, s) => n + (s.ledger.hours || 0), 0), stages: later.map((s) => s.comment) };
}

async function collect() {
  const manifest = { since: SINCE, until: UNTIL, repos: {}, records: 0, missed: [], failed: [], collectedAt: new Date().toISOString() };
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
      n += 1;
      say(`  ${id}: ${j.verdict}${j.confidence !== null ? ` ${j.confidence}` : ""} (${j.matched})`);
    }
    manifest.repos[full] = { judged: judged.length, records: n, stages: stages.length };
    manifest.missed.push(...missed);
    manifest.records += n;
  }
  writeJson(join(SET, "manifest.json"), manifest);
  say(`collected ${manifest.records} record(s); ${manifest.missed.length} verdict(s) unmatched, ${manifest.failed.length} not rebuilt`);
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
  const { key, code } = deciderKeyState({ inputs: {}, env: process.env, home: homedir() });
  if (!key) usage(`arm A: no AI Gateway key for the decision model (${code}); stopped before any call`);
  const vendors = new Map();
  await pool(rows, 4, async ({ id, record }) => {
    const file = join(SET, "results", "A", `${id}.json`);
    if (existsSync(file) && !values.fresh) return;
    const model = record.recorded.model;
    if (!vendors.has(model)) vendors.set(model, openVendor({ vendor: "ai-gateway", key, model }));
    const vendor = await vendors.get(model);
    const question = record.question === "body" ? BODY_FINDING_QUESTION : FINDING_QUESTION;
    const runs = [];
    for (let i = 0; i < RUNS; i += 1) {
      const t = Date.now();
      const a = await vendor.decide(record.input, question).catch((e) => ({ verdict: null, confidence: null, error: String(e?.message || "vendor").slice(0, 80) }));
      const price = a?.spend ? await Promise.race([Promise.resolve(a.spend.settled), new Promise((r) => setTimeout(() => r(null), 120_000).unref())]) : null;
      const verdict = FINDING_QUESTION.choices.some((c) => c.value === a?.verdict) ? a.verdict : null;
      runs.push({ verdict, confidence: verdict ? (a.confidence ?? null) : null, error: verdict ? null : a?.error || "no_answer", settled: verdict ? resolves({ verdict, confidence: a.confidence }, floorOf(record.recorded.floor)) : null, usd: typeof price?.usd === "number" ? price.usd : null, ms: Date.now() - t });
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

async function worktree(record) {
  const dir = repoDir(record.repo);
  const wt = join(SET, "trees", record.id);
  if (!existsSync(wt)) await run("git", ["-C", dir, "worktree", "add", "-q", "--detach", wt, record.head], { maxBuffer: 16 * 1024 * 1024 });
  return wt;
}

const fence = (t) => `\`\`\`\`text\n${String(t ?? "").trimEnd()}\n\`\`\`\``;

function reviewerPromptB(r) {
  return [
    `You reviewed pull request #${r.pr} of ${r.repo} and raised the finding below at ${r.finding.path ?? "the PR"}${r.finding.line ? `:${r.finding.line}` : ""}, on commit ${short(r.finding.raisedOn)}.`,
    `The author answered it. The working directory is the repository at the pull request's head as it was then, ${r.head}; read any file you need (read only: change nothing). The diff below is what the pull request changed from the commit you raised the finding on to that head.`,
    "",
    "Your finding:",
    fence(r.finding.body),
    "The author's answer:",
    fence(r.answer.body),
    `The diff from ${short(r.finding.raisedOn)} to ${short(r.head)}:`,
    fence(r.diff === null ? "(the diff could not be made)" : String(r.diff).slice(0, 60_000)),
    "Re-check your own finding against the answer and the code at the head. Is it fixed (the defect is gone, or the answer shows the finding does not apply)? Answer yes, no or unsure.",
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
  const env = scrubbedEnv(process.env, { CI: "true" });
  await pool(jobs, CONCURRENCY, async ({ id, record, k }) => {
    const file = join(SET, "results", arm, judges > 1 ? `${id}.${k + 1}.json` : `${id}.json`);
    if (existsSync(file) && !values.fresh && !readJson(file)?.error) return;
    const cwd = await worktree(record);
    const started = Date.now();
    const rec = await runHarness({ harness: "claude", model, effort, prompt: prompt(record), maxUsd: 5, cwd, env, timeoutMs: 20 * 60_000, eventsFile: join(SET, "results", arm, "events", `${id}.${k + 1}.jsonl`), label: `${arm}-${id}` }).catch((e) => ({ ok: false, error: String(e?.message || e).slice(0, 200) }));
    const v = rec.ok ? lastVerdict(rec.finalText) : null;
    writeJson(file, { id, judge: k + 1, model, effort, ok: !!rec.ok, error: rec.ok ? (v ? null : "no verdict line") : (rec.error ?? "failed"), verdict: v?.verdict ?? null, reason: v?.reason ?? null, settled: v ? read(v.verdict) : null, usd: rec.usd ?? null, ms: Date.now() - started });
    say(`  ${arm} ${id}${judges > 1 ? ` #${k + 1}` : ""}: ${v?.verdict ?? rec.error ?? "no verdict"} ($${rec.usd ?? "?"})`);
  });
}

// ---------------------------------------------------------------- score

function score(rows) {
  const out = [];
  const spot = [];
  const cost = { A: [], B: [], gold: [] };
  const ms = { A: [], B: [], gold: [] };
  for (const { id, record, weight, stratum } of rows) {
    const a = readJson(join(SET, "results", "A", `${id}.json`));
    const b = readJson(join(SET, "results", "B", `${id}.json`));
    const g = [1, 2, 3].map((k) => readJson(join(SET, "results", "gold", `${id}.${k}.json`)));
    const panel = majority(g.map((x) => x?.settled ?? null));
    for (const x of a?.runs ?? []) if (Number.isFinite(x.usd)) cost.A.push(x.usd), ms.A.push(x.ms);
    if (Number.isFinite(b?.usd)) cost.B.push(b.usd), ms.B.push(b.ms);
    for (const x of g) if (Number.isFinite(x?.usd)) cost.gold.push(x.usd), ms.gold.push(x.ms);
    const aUsd = (a?.runs ?? []).map((x) => x.usd).filter(Number.isFinite);
    const row = { id, stratum, blocking: record.finding.class !== "follow-up", weight, gold: panel.gold, split: panel.split, arms: { A: a?.settled ?? null, A0: record.recorded.settled, B: b?.settled ?? null, C: true }, runs: (a?.runs ?? []).map((x) => x.settled), hold: record.hold, cost: { A: aUsd.length ? aUsd.reduce((s, x) => s + x, 0) / aUsd.length : null, B: b?.usd ?? null } };
    out.push(row);
    if (panel.split) spot.push({ id, why: "split gold vote", url: record.finding.url, votes: g.map((x) => x?.verdict ?? null) });
  }
  const agreements = out.filter((x) => typeof x.gold === "boolean" && !x.split && x.arms.A === x.gold && x.arms.B === x.gold);
  const next = rng(SEED + 1);
  for (const x of agreements.map((r) => ({ r, k: next() })).sort((p, q) => p.k - q.k).slice(0, 10).map((p) => p.r)) spot.push({ id: x.id, why: "random agreement", url: rows.find((r) => r.id === x.id).record.finding.url });
  const scores = scoreArms(out, ["A", "A0", "B", "C"]);
  const holdCost = falseHoldCost(out, "A");
  const extra = extraSpend(out, "B", "A");
  const per = (xs) => (xs.length ? Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 1e6) / 1e6 : null);
  const card = { records: out.length, pilot: !!values.limit || !!values.only?.length, seed: SEED, scores, stability: stability(out), perDecision: { A: { usd: per(cost.A), seconds: per(ms.A) && per(ms.A) / 1000 }, B: { usd: per(cost.B), seconds: per(ms.B) && per(ms.B) / 1000 }, gold: { usd: per(cost.gold), seconds: per(ms.gold) && per(ms.gold) / 1000 } }, benchCost: { A: per(cost.A) && cost.A.reduce((s, x) => s + x, 0), B: cost.B.reduce((s, x) => s + x, 0), gold: cost.gold.reduce((s, x) => s + x, 0) }, falseHoldCostA: holdCost, extraSpendB: extra, falseHoldsA: out.filter((x) => x.gold === true && x.arms.A === false).map((x) => ({ id: x.id, ...x.hold })), decision: decide({ scores, holdCost, extra }), spotCheck: spot, rows: out, scoredAt: new Date().toISOString() };
  writeJson(join(SET, "scorecard.json"), card);
  const pct = (x) => (x === null || x === undefined ? "n/a" : `${(x * 100).toFixed(1)}%`);
  const line = (arm, name) => `| ${name} | ${pct(scores[arm].overall.falseSettleRate)} (${scores[arm].overall.falseSettles}) | ${pct(scores[arm].blocking.falseSettleRate)} (${scores[arm].blocking.falseSettles}) | ${pct(scores[arm].overall.falseHoldRate)} (${scores[arm].overall.falseHolds}) | ${pct(scores[arm].blocking.falseHoldRate)} | ${scores[arm].overall.n} |`;
  const md = [
    `# Finding-check replay (#802)${card.pilot ? ": PILOT, not the result" : ""}`,
    "",
    `${out.length} decision(s), stratified (seed ${SEED}); rates weighted to the population. Gold: three ${GOLD.model} judges, majority. Blocking: the \`blocking\` class and findings from before classes (every finding then held the merge).`,
    "",
    "| Arm | False settle | Blocking | False hold | Blocking | n |",
    "| :-- | --: | --: | --: | --: | --: |",
    line("A", "A, replayed (majority of runs)"),
    line("A0", "A, recorded verdict"),
    line("B", "B, reviewer re-check"),
    line("C", "C, answer settles"),
    "",
    `A's stability: ${card.stability.agree} of ${card.stability.rows} agree across runs (${pct(card.stability.rate)}).`,
    `Per decision: A $${card.perDecision.A.usd ?? "?"} in ${card.perDecision.A.seconds ?? "?"} s; B $${card.perDecision.B.usd ?? "?"} in ${card.perDecision.B.seconds ?? "?"} s (API-equivalent).`,
    `A's false holds in the real runs: ${holdCost.holds} (weighted ${holdCost.rounds} extra round(s), $${holdCost.usd}, ${holdCost.hours} h). B's extra spend over A: $${extra.usd}.`,
    "",
    `**Decision: rule ${card.decision.rule}, ${card.decision.verdict}.**${card.decision.why ? ` ${card.decision.why}.` : ""}`,
    ...card.decision.rules.map((x) => `- Rule ${x.rule} (${x.says}): ${x.holds ? "holds" : "does not hold"}; ${x.why}.`),
    "",
    `Spot-check list for Kirk: ${spot.length} (${spot.filter((x) => x.why === "split gold vote").length} split vote(s), ${spot.filter((x) => x.why === "random agreement").length} random agreement(s)); in scorecard.json.`,
    "",
  ].join("\n");
  writeFileSync(join(SET, "scorecard.md"), md);
  process.stdout.write(md);
}

// ---------------------------------------------------------------- main

if (STEPS.has("collect")) await collect();
if (STEPS.has("stratify")) stratify();
const rows = STEPS.has("a") || STEPS.has("b") || STEPS.has("gold") || STEPS.has("score") ? armSet() : [];
if (rows.length) say(`${rows.length} record(s) for the arms: ${rows.map((x) => x.id).join(", ")}`);
if (STEPS.has("a")) await armA(rows);
if (STEPS.has("b")) await harnessArm(rows, { arm: "B", ...REVIEWER, prompt: reviewerPromptB, read: (v) => (v === "yes" ? true : v === "no" || v === "unsure" ? false : null) });
if (STEPS.has("gold")) await harnessArm(rows, { arm: "gold", ...GOLD, judges: 3, prompt: goldPrompt, read: (v) => (v === "resolved" ? true : v === "unresolved" ? false : null) });
if (STEPS.has("score")) score(rows);
