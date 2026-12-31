#!/usr/bin/env node
/**
 * `node bench/review-replay.mjs`: replay a review set with the selected reviewer
 * (the pendulum-review-pr skill as the pinned reviewer agent) and score its comments against the
 * set's labels: the measure of a change to the reviewer's skill (bench/README.md, Drill).
 *
 *   --set DIR               the replay set (records/, labels.json, seeded/, inputs/, plans/)
 *   --repo DIR              a clone of the reviewed repository holding every record's commits
 *                           (git fetch <set>/objects.bundle 'refs/*:refs/bundle/*')
 *   --plugin DIR            the plugin whose prompt, skills and agents are reviewed (default: ../plugin);
 *                           the scoring is always this checkout's, so an older plugin is a fair baseline,
 *                           as far back as the reviewer's answer schema (its harness exports answerSchemaFile)
 *   --bug                   replay only the bug pass with the plugin's own prompt, model and effort
 *   --model NAME            the reviewer model (default: the plugin's pinned reviewer)
 *   --effort LEVEL          --effort for Claude (default: the reviewer_effort Pendulum passes)
 *   --seeded                add the seeded records (one planted defect each)
 *   --only ID ...           only these records
 *   --concurrency N         reviews at once (default 2)
 *   --timeout-minutes N     each review's bound (default 20)
 *   --label NAME            the results' name (default: 06-<model>)
 *   --fresh                 review again what earlier results hold
 *
 * A record is one Work Item's candidate (base..commit) with its acceptance criteria. The
 * reviewer gets the Objective's goal, the criteria as numbered acceptance entries, a minimal
 * PR body (validation results from the record) and the diff; it reads the candidate tree.
 * It runs as a local review stage runs it (lib/stage-env.mjs: srt, a home of its own, the login's folder), on a clone at
 * the candidate, with only the plugin under test loaded.
 * Scoring per record (lib/replay-issue.mjs replayScore): a labelled defect is HIT when a
 * comment's record names one of its criteria as its entry (1-based) or the comment sits on a
 * file its evidence names; every other comment is NOISE. The scorecard reports recall over defects, noise per record, cost and time.
 * Results: <set>/results/<label>/<id>.json and scorecard.json. Exit 0 scored; 64 usage, or a --plugin from before
 * the answer schema (its runs carry no answer, so every record would score as no review).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { execFile } from "node:child_process";
import { replayIssueBody, replayScore } from "./lib/replay-issue.mjs";
import { stageEnv } from "./lib/stage-env.mjs";

const run = promisify(execFile);
const here = resolve(new URL(".", import.meta.url).pathname);

const { values } = parseArgs({
  options: {
    set: { type: "string" },
    repo: { type: "string" },
    plugin: { type: "string" },
    bug: { type: "boolean" },
    model: { type: "string" },
    effort: { type: "string" },
    seeded: { type: "boolean" },
    only: { type: "string", multiple: true },
    concurrency: { type: "string" },
    "timeout-minutes": { type: "string" },
    label: { type: "string" },
    fresh: { type: "boolean" },
  },
});
const usage = (m) => {
  process.stderr.write(`${m}\nSee the header of bench/review-replay.mjs.\n`);
  process.exit(64);
};
if (!values.set || !values.repo) usage("Give --set DIR and --repo DIR");
const set = resolve(values.set);
const repo = resolve(values.repo);
const plugin = resolve(values.plugin ?? join(here, "..", "plugin"));
const scripts = join(plugin, "scripts", "lib");
const { installPlugin } = await import(pathToFileURL(join(scripts, "checkout.mjs")).href);
const { runHarness, answerSchemaFile } = await import(pathToFileURL(join(scripts, "harness.mjs")).href);
// A plugin whose runHarness predates the answer schema ignores it: no run would carry an answer to score.
if (!answerSchemaFile) usage(`${plugin} predates the reviewer's answer schema (its harness has no answerSchemaFile); its runs carry no answer to score`);
// Scoring (what Pendulum would post from an answer) comes from this checkout, never --plugin: both sides of an A/B are
// scored by the same code, and a plugin without these exports (but with the answer schema) still runs as a baseline.
const own = join(here, "..", "plugin", "scripts", "lib");
const { acceptanceEntries, bugAnswer, diffPaths, reviewOfValue, reviewSchema } = await import(pathToFileURL(join(own, "logic.mjs")).href);
const { reviewPost, reviewerIn } = await import(pathToFileURL(join(own, "handoff.mjs")).href);
const { ruleFilesAt } = await import(pathToFileURL(join(here, "..", "plugin", "scripts", "review.mjs")).href);
const { reviewerPrompt, bugRequest } = await import(pathToFileURL(join(plugin, "scripts", "review.mjs")).href);
const { MODEL_DEFAULTS, bugReviewer } = await import(pathToFileURL(join(scripts, "inputs.mjs")).href);

if (values.bug && (!bugRequest || !bugReviewer)) usage(`${plugin} has no bug pass`);
if (values.bug && (values.model || values.effort)) usage("--bug gets its model and effort from --plugin");
const inputs = { reviewerHarness: "claude", reviewerModel: values.model ?? MODEL_DEFAULTS.claude.reviewer_model, reviewerEffort: values.effort ?? MODEL_DEFAULTS.claude.reviewer_effort };
const { model, effort } = values.bug ? bugReviewer(inputs) : { model: inputs.reviewerModel, effort: inputs.reviewerEffort };
const label = values.label ?? `${values.bug ? "bug" : "06"}-${model}${effort ? `-${effort}` : ""}`;
const concurrency = Math.max(1, Number(values.concurrency ?? 2));
const timeoutMs = Math.max(1, Number(values["timeout-minutes"] ?? 20)) * 60_000;
const out = join(set, "results", label);
mkdirSync(out, { recursive: true });

/** The set's records, each with its labels (labels.json for recorded reviews; inline for seeded). */
function loadSet() {
  const labels = JSON.parse(readFileSync(join(set, "labels.json"), "utf8"));
  const records = [];
  for (const f of readdirSync(join(set, "records")).filter((n) => n.endsWith(".json")).sort()) {
    const r = JSON.parse(readFileSync(join(set, "records", f), "utf8"));
    if (r.replay === false) continue;
    records.push({ ...r, labels: labels[r.id] ?? { refusals: [], defects: [] }, seeded: null });
  }
  if (values.seeded && existsSync(join(set, "seeded", "records"))) {
    for (const f of readdirSync(join(set, "seeded", "records")).filter((n) => n.endsWith(".json")).sort()) {
      const r = JSON.parse(readFileSync(join(set, "seeded", "records", f), "utf8"));
      records.push({ ...r, labels: r.labels ?? { refusals: [], defects: [] } });
    }
  }
  return values.only?.length ? records.filter((r) => values.only.includes(r.id)) : records;
}

/** The Objective's goal text from inputs/<n>.json's shown blocks, for the issue text. */
function issueBody(r) {
  const f = join(set, "inputs", `${r.objective}.json`);
  const blocks = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")).shown?.blocks ?? []) : [];
  return replayIssueBody({ blocks, item: r.item, criteria: r.criteria });
}

function prBody(r) {
  const results = (r.validation?.results ?? []).map((v) => `- \`${v.command}\`: ${v.passed ? "passed" : `failed (exit ${v.exitCode})`}`).join("\n");
  return `## Acceptance\n${r.criteria.map((c, i) => `| ${i + 1} | ${c.slice(0, 120)} | see diff | see diff |`).join("\n")}\n\n## Validation\n${results || "- (not recorded)"}\n\n## Fake-only proofs\nnone recorded\n\n## Design checklist\nNot recorded in this replay (the candidate predates this PR form); do not comment on its absence.\n\n## Assumptions\nNot recorded in this replay; comment only on assumptions visible in the diff.\n\n## Undone\nnone\n`;
}

async function git(args, cwd = repo) {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

/** git in the repository as Pendulum's mirror answers (`{code, stdout, stderr}`), for review.mjs ruleFilesAt. */
const gitResult = (args) =>
  run("git", args, { cwd: repo, maxBuffer: 256 * 1024 * 1024 }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (e) => ({ code: typeof e.code === "number" ? e.code : 1, stdout: "", stderr: String(e.stderr || e.message) }),
  );

async function reviewOne(r) {
  const resultFile = join(out, `${r.id}.json`);
  if (!values.fresh && existsSync(resultFile)) {
    const prev = JSON.parse(readFileSync(resultFile, "utf8"));
    if (!prev.error && prev.bug === !!values.bug && prev.model === model && prev.effort === effort) return prev;
  }
  // The reviewer runs as a local review stage runs it (lib/stage-env.mjs): sandboxed, on a clone of its own at the
  // candidate, with the plugin under test loaded from the copy installPlugin makes for that env, so nothing of the
  // developer's own Claude Code settings or installed plugins reaches it (#1388). Each arm (`out`) has its own clones.
  const root = join(out, "trees", r.id);
  const wt = join(root, "tree");
  const home = join(root, "home");
  if (!existsSync(join(wt, ".git"))) {
    mkdirSync(root, { recursive: true });
    await run("git", ["clone", "-q", "--no-checkout", repo, wt]);
  }
  // A clone an earlier run left holds that run's files: forced to the candidate and cleaned.
  await git(["checkout", "-q", "-f", "--detach", r.candidate.commit], wt);
  await git(["clean", "-q", "-fdx"], wt);
  mkdirSync(home, { recursive: true });
  // Short, under /tmp: srt makes its bridge sockets in the temp directory, and a unix socket's path is short.
  const tmp = mkdtempSync("/tmp/rrp-");
  try {
    const env = stageEnv({ root, tree: wt, home, tmp }, { plugin });
    await installPlugin(wt, plugin, { harness: "claude", env });
    const diff = await git(["diff", `${r.candidate.base}..${r.candidate.commit}`]);
    // The rule files the review stage gives the reviewer (review.mjs ruleFilesAt): the base's, never the candidate's, in
    // $PENDULUM_IN as handoff.mjs reviewerIn writes it.
    const ruleFiles = await ruleFilesAt(gitResult, r.candidate.base, diffPaths(diff));
    const inDir = join(tmp, "in");
    mkdirSync(inDir);
    for (const [name, text] of Object.entries(reviewerIn({ issue: r.objective, issueTitle: r.item, issueBody: issueBody(r), ruleFiles }))) writeFileSync(join(inDir, name), text);
    env.PENDULUM_IN = inDir;
    const brief = { issue: r.objective, issueTitle: `${r.item} (Objective #${r.objective})`, issueBody: issueBody(r), prBody: prBody(r), diff, harness: "claude", ruleFiles, ruleBase: r.candidate.base };
    const started = Date.now();
    const entries = acceptanceEntries(issueBody(r));
    const request = values.bug ? bugRequest(brief, inputs) : { harness: "claude", model, effort, prompt: reviewerPrompt(brief), agent: "reviewer", reviewer: true, schema: reviewSchema({ entries }) };
    const rec = await runHarness({ ...request, maxUsd: 5, cwd: wt, env, timeoutMs, eventsFile: join(out, "events", `${r.id}.jsonl`), label: r.id });
    // Score what the job would post, with no judgments or findings from the other pass.
    const review = values.bug ? bugAnswer(rec.structured) : reviewOfValue(rec.structured, entries.map((e) => e.id));
    const ok = rec.ok && review.parsed;
    const post = ok ? reviewPost({ issue: r.objective, diff, entries, ...(values.bug ? { review: { comments: [] }, bug: review } : { review }) }) : null;
    const comments = post && !post.placeholder ? post.comments : [];
    const result = { id: r.id, model, effort, bug: !!values.bug, ok, error: rec.error ?? (ok ? null : "no review"), usd: rec.usd, tokens: rec.tokens, turns: rec.turns, durationMs: Date.now() - started, comments, acceptance: review.acceptance, diffBytes: diff.length };
    writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const records = loadSet();
if (!records.length) usage("no records selected");
process.stderr.write(`${records.length} record(s) on ${model}${effort ? ` at ${effort}` : ""}, ${concurrency} at once → ${out}\n`);
const results = [];
let next = 0;
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < records.length) {
      const r = records[next++];
      try {
        const res = await reviewOne(r);
        results.push({ record: r, result: res });
        process.stderr.write(`  ${r.id}: ${res.ok ? `${res.comments.length} comment(s), $${res.usd ?? "?"}` : `FAILED ${res.error}`}\n`);
      } catch (e) {
        results.push({ record: r, result: { id: r.id, ok: false, error: e.message, comments: [], usd: null } });
        process.stderr.write(`  ${r.id}: ERROR ${e.message.slice(0, 160)}\n`);
      }
    }
  }),
);
const rows = results.map(({ record, result }) => ({ id: record.id, seeded: !!record.seeded, ok: result.ok, usd: result.usd, durationMs: result.durationMs, ...replayScore(record, result) }));
const sum = (k) => rows.reduce((s, x) => s + (Number(x[k]) || 0), 0);
const recorded = rows.filter((x) => !x.seeded);
const seeded = rows.filter((x) => x.seeded);
const summary = {
  label,
  bug: !!values.bug,
  model,
  effort,
  records: rows.length,
  reviewed: rows.filter((x) => x.ok).length,
  errors: rows.filter((x) => !x.ok).length,
  defects: sum("defects"),
  hits: sum("hits"),
  recall: sum("defects") ? Math.round((sum("hits") / sum("defects")) * 100) / 100 : null,
  seededRecall: seeded.reduce((s, x) => s + x.defects, 0) ? Math.round((seeded.reduce((s, x) => s + x.hits, 0) / seeded.reduce((s, x) => s + x.defects, 0)) * 100) / 100 : null,
  comments: sum("comments"),
  noise: sum("noise"),
  noisePerRecord: rows.length ? Math.round((sum("noise") / rows.length) * 100) / 100 : null,
  cleanRecordsWithNoise: recorded.filter((x) => x.defects === 0 && x.noise > 0).length,
  usd: Math.round(sum("usd") * 100) / 100,
  minutes: Math.round(sum("durationMs") / 6000) / 10,
  scoredAt: new Date().toISOString(),
};
writeFileSync(join(out, "scorecard.json"), `${JSON.stringify({ summary, rows }, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
