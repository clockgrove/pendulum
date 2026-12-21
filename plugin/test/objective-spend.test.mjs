// #517: an Objective's spend broken down on the finish card per part and per kind of stage and pass, with the churn
// Pendulum caused apart, every item from a stage's own record; and the Objective-wide dollar cap (max_objective_usd), an
// exact check on the known dollars at every stage's start that Blocks naming the cap and the total, never on unknown
// spend, and never on a record a fork's run uploaded. GitHub's data (comments, PRs, timelines, artifacts) is given as
// plain values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { artifactsToRead, cardStages, finishCardBody, finishData, modellessStages, pendulumOwn, renderFinishCard, spendBreakdown, stageRuns, unlinedStages } from "../scripts/lib/finish-card.mjs";
import { CAP_FIX, capGate, rerunAfter } from "../scripts/lib/objective-cap.mjs";
import { decisionSpendMarker, harnessMarker, setSelf, spendMarker, spendParts, stageSpendLine } from "../scripts/lib/logic.mjs";
import { writeUsage } from "../scripts/lib/session.mjs";
import { passKind, passRead } from "../scripts/lib/usage.mjs";

const SELF = "pendulum-app[bot]";
const bot = { login: SELF, type: "Bot" };
const REPO = { owner: "acme", name: "app", full: "acme/app" };
const spend = (v) => `\n${spendMarker(v.usd, (({ usd, ...parts }) => parts)(v))}`;
const progress = (n, stage, key, at, end, v, extra = "") => ({ id: Number(key), user: bot, created_at: at, updated_at: end, body: `<!-- pendulum:${n}:progress:${stage}:${key} -->\nPendulum ${stage} run ${key}${spend(v)}${extra}` });
const blockedNotice = (n, key, at) => ({ id: 7000 + Number(key), user: bot, created_at: at, updated_at: at, body: `<!-- pendulum:${n}:blocked:work:${key} -->\n@kirk Blocked (work): validation red.\n<!-- pendulum:block {"cause":"work"} -->` });

/** `fn` with Pendulum's login set. */
async function asSelf(fn) {
  setSelf(SELF);
  try {
    return await fn();
  } finally {
    setSelf(null);
  }
}
/** A PR as the finish card reads it (postFinishCard: the PR, its timeline, reviews and review comments). */
const pull = (pr) => ({ pr, timeline: [], reviews: [], reviewComments: [] });

test("a stage's spend record carries its dollars by pass kind, from the pass labels only, and what it ran again; its spend line keeps both", () => {
  assert.deepEqual(["work-1", "conflict", "review", "review-retry", "review-foundation-fallback", "answer", "answer-scope", "validation-fix-2", "pre-review-validation-fresh-1", "review-validation-scope-3", "validation-fresh-scope-1", "exit", "decision", "question-check", "fix"].map(passKind), ["work", "conflict", "review", "review", "review", "answer", "answer", "fix", "fix", null, null, null, null, null, null]);
  const dir = mkdtempSync(join(tmpdir(), "by-pass-"));
  const records = [
    { harness: "claude", model: "m", label: "work-1", usd: 2, billing: "subscription", tokens: {}, ok: true },
    { harness: "claude", model: "m", label: "validation-fix-1", usd: 0.5, billing: "subscription", tokens: {}, ok: true },
    { harness: "claude", model: "m", label: "validation-fix-2", usd: null, usdUnknown: 1, usdUnknownWhy: ["unreported"], billing: "subscription", tokens: {}, ok: false },
    { harness: "claude", model: "m", label: "decision", decision: true, usd: 0.1, billing: "subscription", tokens: {}, ok: true },
    { harness: null, decider: "vercel-ai-gateway", model: "baseten/elephant-1", label: "decision", decision: true, calls: 3, usd: 0.002, usdUnknown: 1, usdUnknownWhy: ["decision-no-cost"], billing: "api", tokens: {}, ok: true },
    { harness: "claude", model: "m", label: "exit", usd: 0.05, billing: "subscription", tokens: {}, ok: true },
    { harness: "claude", model: "m", label: "work-2", noRun: true, usd: null, tokens: {}, ok: true },
  ];
  const rerun = { afterBlock: "2026-11-16T12:20:00.000Z", repeated: ["work", "bogus"] };
  const usage = writeUsage(dir, { harness: "claude", model: "m", records, passes: 2, exit: "delivered", reason: "", credentialBasis: "test", billing: "subscription", rerun, judgeOnly: true });
  // #565 W7: the stage's decision calls, on either route, under their own key; the exit record stays the stage's own.
  assert.deepEqual(usage.usdByPass, { work: { usd: 2, usdByBilling: { subscription: 2 } }, fix: { usd: 0.5, usdUnknown: 1, usdByBilling: { subscription: 0.5 } }, decision: { usd: 0.102, usdUnknown: 1, usdByBilling: { subscription: 0.1, api: 0.002 } } }, "the decision calls under `decision`; the exit record stays the stage's own; a pass that never ran is in none");
  assert.deepEqual([usage.rerun, usage.judgeOnly], [{ afterBlock: rerun.afterBlock, repeated: ["work"] }, true], "only a pass kind is named as run again");
  const stored = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  assert.deepEqual([stored.usdByPass, stored.rerun, stored.judgeOnly], [usage.usdByPass, usage.rerun, true], "in result.json, the Actions artifact");
  const line = spendParts((({ usd, parts }) => spendMarker(usd, parts))(stageSpendLine(usage)));
  assert.deepEqual([line.usdByPass, line.rerun, line.judgeOnly], [usage.usdByPass, usage.rerun, true], "and in the spend line every stage writes");
  assert.equal(spendParts(spendMarker(1, { usdByPass: { work: { usd: -1 }, bogus: { usd: 1 } } })).usdByPass, undefined, "a broken or foreign kind reads as none");
  assert.equal(spendParts(spendMarker(1, { rerun: { afterBlock: "not a time" } })).rerun, undefined);
});

/**
 * Split Objective #5, two parts: PR #11 (merged 11:00) and PR #12 (merged 13:00), each stage's spend line naming its
 * dollars by pass kind and what it ran again: the build's catch-up pass after the default branch changed a workflow; a
 * send-back rebase after a sibling merged (its rebase line, a conflict pass); a review started only to judge answers
 * already made (its `judgeOnly`), with a fix pass; and, after a Block, a work stage that records its prompt as run
 * again over the PR. The answer-rounds record and the Blocked notice are on the issue too: the card reads neither.
 * Returns the card's data as postFinishCard reads it: the issue, its comments and timeline, its merged PRs oldest first
 * and the checks on the last one's head.
 */
function splitObjective() {
  const n = 5;
  const api = (usd) => ({ api: usd });
  const comments = [
    { id: 1, user: bot, created_at: "2026-11-16T10:01:00Z", updated_at: "2026-11-16T10:01:00Z", body: `<!-- pendulum:${n}:plan -->\n## Plan` },
    progress(n, "work", "101", "2026-11-16T10:05:00Z", "2026-11-16T10:20:00Z", { usd: 3.2, usdByBilling: api(3.2), usdByPass: { work: { usd: 2.5, usdByBilling: api(2.5) }, fix: { usd: 0.5, usdByBilling: api(0.5) }, conflict: { usd: 0.2, usdByBilling: api(0.2) } } }),
    progress(n, "review", "102", "2026-11-16T10:25:00Z", "2026-11-16T10:40:00Z", { usd: 1, usdByBilling: api(1), usdByPass: { review: { usd: 0.6, usdByBilling: api(0.6) }, answer: { usd: 0.3, usdByBilling: api(0.3) } } }),
    // Part 2, on a subscription: its work is API-equivalent.
    progress(n, "work", "103", "2026-11-16T11:05:00Z", "2026-11-16T11:25:00Z", { usd: 2, usdByBilling: { subscription: 2 }, usdByPass: { work: { usd: 2, usdByBilling: { subscription: 2 } } } }),
    progress(n, "review", "104", "2026-11-16T11:35:00Z", "2026-11-16T11:45:00Z", { usd: 0.8, usdByBilling: api(0.8), usdByPass: { review: { usd: 0.8, usdByBilling: api(0.8) } } }),
    // A sibling merged and #12 conflicted: the send-back's rebase stage, its conflict pass and a fix pass.
    progress(n, "work", "105", "2026-11-16T11:50:00Z", "2026-11-16T11:58:00Z", { usd: 1.2, usdByBilling: api(1.2), usdByPass: { conflict: { usd: 1, usdByBilling: api(1) }, fix: { usd: 0.2, usdByBilling: api(0.2) } } }, `\n<!-- pendulum:rebase-cost {"usd":1.2,"conflict":true} -->`),
    progress(n, "review", "106", "2026-11-16T12:00:00Z", "2026-11-16T12:09:00Z", { usd: 0.4, usdByBilling: api(0.4), usdByPass: { answer: { usd: 0.4, usdByBilling: api(0.4) } } }),
    { id: 2, user: bot, created_at: "2026-11-16T12:10:00Z", updated_at: "2026-11-16T12:10:00Z", body: `<!-- pendulum:${n}:answer-rounds -->\n<!-- pendulum:${n}:answer-rounds-record {"pr":12,"rounds":[],"checks":[{"at":"2026-11-16T12:10:00Z","ids":[55],"error":"unavailable"}]} -->\nPendulum: PR #12 had review findings still open after its answer pass.` },
    // The review started only to judge the answers: its decision calls are churn, its fix pass the work.
    progress(n, "review", "107", "2026-11-16T12:15:00Z", "2026-11-16T12:18:00Z", { usd: 0.35, usdByBilling: api(0.35), usdByPass: { fix: { usd: 0.1, usdByBilling: api(0.1) } }, judgeOnly: true }),
    blockedNotice(n, 107, "2026-11-16T12:20:00Z"),
    // The first stage after the Block: its record says its prompt ran again (one pass of unknown cost beside its dollars).
    progress(n, "work", "108", "2026-11-16T12:30:00Z", "2026-11-16T12:40:00Z", { usd: 0.5, usdByBilling: api(0.5), usdUnknown: 1, usdUnknownWhy: ["unreported"], usdByPass: { work: { usd: 0.5, usdUnknown: 1, usdByBilling: api(0.5) } }, rerun: { afterBlock: "2026-11-16T12:20:00.000Z", repeated: ["work"] } }),
    // A stranger's paste of Pendulum's markers counts nothing.
    { id: 4, user: { login: "stranger", type: "User" }, author_association: "NONE", created_at: "2026-11-16T12:50:00Z", updated_at: "2026-11-16T12:50:00Z", body: `<!-- pendulum:${n}:blocked:x:1 -->\n<!-- pendulum:${n}:progress:work:999 -->${spend({ usd: 100, judgeOnly: true })}` },
  ];
  const pr = (number, created, merged, sha) => ({ number, state: "closed", user: bot, created_at: created, merged_at: merged, html_url: `https://github.com/acme/app/pull/${number}`, head: { sha, ref: `pendulum/${n}` }, base: { ref: "main" }, merge_commit_sha: null, commits: 2, additions: 10, deletions: 1, changed_files: 2, body: `Refs #${n}` });
  const prs = [pr(12, "2026-11-16T11:30:00Z", "2026-11-16T13:00:00Z", "b".repeat(40)), pr(11, "2026-11-16T10:20:00Z", "2026-11-16T11:00:00Z", "a".repeat(40))];
  const issue = { number: n, state: "closed", labels: [{ name: "pendulum:objective" }, { name: "pendulum:in-review" }], user: { login: "kirk", type: "User" } };
  const timeline = [{ event: "labeled", label: { name: "pendulum:objective" }, actor: { login: "kirk" }, created_at: "2026-11-16T10:00:00Z" }];
  const checks = [{ id: 1, name: "ci", status: "completed", conclusion: "success", completed_at: "2026-11-16T12:55:00Z", app: { id: 15368 } }];
  return { issue, comments, timeline, prs: [...prs].reverse(), checks };
}

test("finish card: a split Objective's spend per part and per kind, and the churn its stages' own records name apart: a sibling-merge rebase, a catch-up pass, a judge-only repeat round and a prompt run again after a Block", async () => {
  const o = splitObjective();
  const card = await asSelf(() => {
    // Every stage has a spend line and a harness line naming its model: no usage artifact is read.
    assert.deepEqual([unlinedStages(o.comments, 5), modellessStages(o.comments, 5)], [[], []]);
    return finishCardBody(finishData({ repo: "acme/app", issue: o.issue, timeline: o.timeline, comments: o.comments, pulls: o.prs.map(pull), checks: o.checks }));
  });
  // The total is every stage's: $9.45 known, the re-run's pass of unknown cost beside it; what the dollars are, once.
  assert.match(card, /^### ✅ Merged · 2 h 50 min working, 10 min waiting · \$9\.45 \+ unknown\nIssue #5 → PRs #11, #12 · merged at 1:00:00 PM UTC · \$9\.45: \$7\.45 billed to your API key, \$2\.00 on your subscription \(what the API would charge\) · plus 1 AI run of unknown cost\n/m);
  // The work the issue asked for, per part and per kind: each stage's dollars by pass kind, the rest (here the part 1
  // review's $0.10 of decision calls) under its stage's own kind; the judge-only review's fix pass is work.
  assert.match(card, /\| What the issue asked for \| Cost \|\n\| :-- \| --: \|\n\| Part 1: work \| \$2\.50 \|\n\| Part 1: review \| \$0\.70 \|\n\| Part 1: answering the review \| \$0\.30 \|\n\| Part 1: fixing CI \| \$0\.50 \|\n\| Part 2: work \| \$2\.00 \|\n\| Part 2: review \| \$0\.80 \|\n\| Part 2: answering the review \| \$0\.40 \|\n\| Part 2: fixing CI \| \$0\.10 \|\n\n/);
  // The overhead apart, each from its stage's own record; the unknown pass stays unknown, never $0.
  assert.match(card, /\| Overhead Pendulum caused \| Stages \| Cost \|\n\| :-- \| --: \| --: \|\n\| Rebases after other PRs merged \(conflict\) \| 1 \| \$1\.20 \|\n\| Catch-up runs on a conflict with the default branch \| 1 \| \$0\.20 \|\n\| Reviews run again only to judge answers \| 1 \| \$0\.25 \|\n\| Runs repeated after a Block \| 1 \| \$0\.50 \+ unknown \|\n/);
  // The cost chart: one amber series, each bar a recorded figure with its dollars in its label; the unknown is not drawn.
  assert.match(card, /xychart-beta horizontal\n {4}title "Recorded cost \(USD\)"\n {4}x-axis \["Part 1: work \$2\.50", [^\n]*"Overhead: after a Block \$0\.50 \+ unknown"\]\n {4}y-axis "USD" 0 --> 5\n {4}bar \[2\.50, 0\.70, 0\.30, 0\.50, 2\.00, 0\.80, 0\.40, 0\.10, 1\.20, 0\.20, 0\.25, 0\.50\]/);
  assert.match(card, /^Bars show recorded dollars only; 1 AI run of unknown cost is not drawn\. CI minutes are not included\.$/m);
  assert.doesNotMatch(card, /pie showData|<img|<h3/, "no pie, no image, no centred heading");
  // The Blocked notice after review 4, until the next stage: time on hold, grey in the timeline and a row of the table.
  assert.match(card, /section On hold\n {4}10m 00s :done, 2026-11-16T12:20:00, 2026-11-16T12:30:00/);
  assert.match(card, /\| 12:20:00 PM \| On hold · waiting for you \| 10 min \| — \|/);
  assert.match(card, /^Waited 10 min for you; 3 h from the label to the merge\.$/m);
  assert.doesNotMatch(card, /100\.00/, "a stranger's paste counts nothing");
  assert.match(card, /\| 11:50:00 AM \| Rebase \| 8 min \| \$1\.20 \|/, "the stage table still shows each stage");
  assert.match(card, /section Review 1\n[^\n]*\n {4}section Part 2\n[^\n]*\n {4}section Review 2\n/, "a repeated section name is numbered");
});

/**
 * Objective #9 on GitHub Actions: its work and review stages each wrote a spend line and a harness line on `harness` at
 * `model` (none: Copilot's default), with `ledger[stage]` beside it. Returns the stages whose usage artifacts the card
 * reads (cardStages, as postFinishCard asks objectiveRecords), and the card made with `records` (those stages' usage
 * records).
 */
function actionsCard(harness, model, { ledger = {}, records = [] } = {}) {
  const n = 9;
  const ran = { worker: model, subagent: null, reviewer: model, labels: [] };
  const stage = (stageName, key, at, end, usd) => ({ id: Number(key), user: bot, created_at: at, updated_at: end, body: `<!-- pendulum:${n}:progress:${stageName}:${key} -->\nPendulum ${stageName}: started.\n- ${at.slice(11, 16)}Z harness ${harness}${model ? ` (${model})` : ""} attempt 1\n${harnessMarker(harness, model, ran)}${spend({ usd, usdByBilling: { credits: usd }, billing: "credits" })}${ledger[stageName] ? `\n${ledger[stageName]}` : ""}` });
  const comments = [stage("work", "4401", "2026-11-16T10:05:00Z", "2026-11-16T10:20:00Z", 0.4), stage("review", "4402", "2026-11-16T10:25:00Z", "2026-11-16T10:30:00Z", 0.2)];
  const pr = { number: 20, state: "closed", user: bot, created_at: "2026-11-16T10:20:00Z", merged_at: "2026-11-16T10:40:00Z", html_url: "https://github.com/acme/app/pull/20", head: { sha: "c".repeat(40), ref: `pendulum/${n}` }, base: { ref: "main" }, merge_commit_sha: null, commits: 1, additions: 1, deletions: 0, changed_files: 1, body: `Refs #${n}` };
  const issue = { number: n, state: "closed", labels: [{ name: "pendulum:objective" }, { name: "pendulum:in-review" }], user: { login: "kirk", type: "User" } };
  const timeline = [{ event: "labeled", label: { name: "pendulum:objective" }, actor: { login: "kirk" }, created_at: "2026-11-16T10:00:00Z" }];
  const checks = [{ id: 1, name: "ci", status: "completed", conclusion: "success", completed_at: "2026-11-16T10:35:00Z", app: { id: 15368 } }];
  setSelf(SELF);
  try {
    return { want: cardStages(comments, n), card: renderFinishCard(finishData({ repo: "acme/app", issue, timeline, comments, pulls: [pull(pr)], checks, records })) };
  } finally {
    setSelf(null);
  }
}
/** The usage record of the stage keyed `run`, from its artifact `artifact` (objectiveRecords): Copilot names its model there. */
const copilotRecord = (artifact, run) => ({ harness: "copilot", model: "claude-sonnet-5.5", progressRun: run, usd: 7, runs: 1, artifact });
const artifact = (id, name, run, head = 10) => ({ id, name, expired: false, workflow_run: { id: run, repository_id: 10, head_repository_id: head } });

test("finish card (#539): a Copilot stage with a spend line takes its model from its own run's usage artifact; a Claude stage reads none", async () => {
  const copilot = actionsCard("copilot", null);
  assert.deepEqual(copilot.want, [{ stage: "work", key: "4401" }, { stage: "review", key: "4402" }]);
  // A stage with no spend line is read for its dollars (4403, 4404), one whose harness line names no model for its model
  // (4403, 4405); 4403, both, once.
  const lineless = (key, harness, model) => ({ id: Number(key), user: bot, created_at: "2026-11-16T11:00:00Z", updated_at: "2026-11-16T11:00:00Z", body: `<!-- pendulum:9:progress:work:${key} -->\nPendulum work.\n${harnessMarker(harness, model, { worker: model, subagent: null, reviewer: model, labels: [] })}${key === "4405" ? spend({ usd: 1 }) : ""}` });
  const read = await asSelf(() => cardStages([lineless("4403", "copilot", null), lineless("4404", "claude", "claude-opus-5-5"), lineless("4405", "copilot", null)], 9));
  assert.deepEqual(read, [{ stage: "work", key: "4403" }, { stage: "work", key: "4404" }, { stage: "work", key: "4405" }]);
  // Each stage's own run's artifact, once: the work stage's under its name, the review's under its own.
  const listed = [artifact(1, "pendulum-usage-9", 4401), artifact(2, "pendulum-usage-9-review", 4402), artifact(3, "pendulum-usage-9", 4402)];
  assert.deepEqual([artifactsToRead(listed, "pendulum-usage-9", stageRuns(copilot.want, "work")), artifactsToRead(listed, "pendulum-usage-9-review", stageRuns(copilot.want, "review"))].map((l) => l.map((a) => a.id)), [[1], [2]]);
  const withRecords = actionsCard("copilot", null, { records: [copilotRecord("pendulum-usage-9", "4401"), copilotRecord("pendulum-usage-9-review", "4402")] });
  assert.match(withRecords.card, /\| 10:05:00 AM \| Build · Sonnet 5\.5 \| 15 min \| \$0\.40 \|\n\| 10:25:00 AM \| Review · Sonnet 5\.5 \| 5 min \| \$0\.20 \|/, "the model from the record, the dollars from the spend lines");
  assert.doesNotMatch(withRecords.card, /\$7/, "the record's dollars are never counted beside the line's");
  const claude = actionsCard("claude", "claude-opus-5-5");
  assert.deepEqual(claude.want, [], "a harness line that names its model: nothing more is read");
  assert.match(claude.card, /\| 10:05:00 AM \| Build · Opus 5\.5 \| 15 min \| \$0\.40 \|\n\| 10:25:00 AM \| Review · Opus 5\.5 \| 5 min \| \$0\.20 \|/);
});

test("finish card (#543): a Copilot stage whose ledger line names its model reads no usage artifact; its dollars stay the spend line's", () => {
  // Each stage's end as worker.mjs writes it: its usage record (the real writer), and the ledger line beside its spend line.
  const lineOf = (key, usd) => {
    const dir = mkdtempSync(join(tmpdir(), "card-ledger-"));
    const usage = writeUsage(dir, { harness: "copilot", model: null, records: [{ harness: "copilot", model: "claude-sonnet-5.5", label: key === "4401" ? "work-1" : "review", usd, tokens: { input: 1000, output: 100, cached: 0, written: null }, started: "2026-11-16T10:06:00Z", ended: "2026-11-16T10:19:00Z", billing: "credits", ok: true }], passes: 1, exit: "delivered", reason: "", credentialBasis: "COPILOT_GITHUB_TOKEN", billing: "credits", progressRun: key, ran: { worker: null, subagent: null, reviewer: null, labels: [], hosts: [] } });
    return stageSpendLine(usage).ledger;
  };
  const ledgered = actionsCard("copilot", null, { ledger: { work: lineOf("4401", 0.4), review: lineOf("4402", 0.2) } });
  assert.deepEqual(ledgered.want, [], "the ledger lines name the model: nothing more is read");
  assert.match(ledgered.card, /\| 10:05:00 AM \| Build · Sonnet 5\.5 \| 15 min \| \$0\.40 \|\n\| 10:25:00 AM \| Review · Sonnet 5\.5 \| 5 min \| \$0\.20 \|/);
  // A ledger line that did not fit names no model: that stage's own run's artifact is read for it, as before.
  const cutLedger = { work: lineOf("4401", 0.4), review: 'Per-pass ledger: 80 passes, over the 6000-character bound of its line; the stage\'s usage record holds it.\n<!-- pendulum:ledger {"cut":80} -->' };
  assert.deepEqual(actionsCard("copilot", null, { ledger: cutLedger }).want, [{ stage: "review", key: "4402" }]);
  const cut = actionsCard("copilot", null, { ledger: cutLedger, records: [copilotRecord("pendulum-usage-9-review", "4402")] });
  assert.match(cut.card, /\| 10:05:00 AM \| Build · Sonnet 5\.5 \| 15 min \| \$0\.40 \|\n\| 10:25:00 AM \| Review · Sonnet 5\.5 \| 5 min \| \$0\.20 \|/);
});

test("finish card: a stage whose kinds do not fit inside its own figure stays whole in its stage; a Blocked notice or an answer-rounds record names no churn, only a stage's own record does; a plain run shows no breakdown", () => {
  const at = (h) => `2026-11-16T${h}:00Z`;
  const pr = { number: 4, user: bot, created_at: at("10:10"), merged_at: at("11:00"), html_url: "https://github.com/acme/app/pull/4", head: { sha: "c".repeat(40) } };
  const issue = { number: 3, user: { login: "kirk" } };
  const timeline = [{ event: "labeled", label: { name: "pendulum:objective" }, actor: { login: "kirk" }, created_at: at("10:00") }];
  const card = (comments) => finishData({ repo: "acme/app", issue, timeline, comments, pulls: [{ pr }] });
  setSelf(SELF);
  try {
    const plain = card([progress(3, "work", "1", at("10:01"), at("10:09"), { usd: 2 }), progress(3, "review", "2", at("10:15"), at("10:20"), { usd: 1, usdByPass: { review: { usd: 1 } } })]);
    assert.equal(spendBreakdown(plain).shown, false);
    assert.doesNotMatch(renderFinishCard(plain), /Where the dollars went/);
    // Kinds that add up past the stage's own figure (a broken record): the stage stays whole as work.
    const odd = card([progress(3, "work", "1", at("10:01"), at("10:09"), { usd: 2, usdByPass: { work: { usd: 1.5 }, fix: { usd: 1 } } })]);
    assert.deepEqual(spendBreakdown(odd).asked.map((r) => [r.name, r.usd]), [["Work", 2]]);
    // A Blocked notice between two stages that record nothing run again: no churn.
    const blocked = card([progress(3, "work", "1", at("10:01"), at("10:05"), { usd: 1, usdByPass: { work: { usd: 1 } } }), blockedNotice(3, 1, at("10:06")), progress(3, "work", "2", at("10:07"), at("10:09"), { usd: 2, usdByPass: { work: { usd: 2 } }, rerun: { afterBlock: at("10:06"), repeated: [] } }), progress(3, "review", "3", at("10:15"), at("10:20"), { usd: 1, usdByPass: { review: { usd: 1 }, fix: { usd: 0 } } })]);
    assert.deepEqual(blocked.stages.map((s) => [s.kind, s.churn.length]), [["build", 0], ["work", 0], ["review", 0]]);
    assert.deepEqual(spendBreakdown(blocked).churn, []);
    // A judge-only review whose figure is unknown and names no kind is churn whole; one with an answer pass of unknown
    // cost cannot be split, so it stays a review.
    const judged = card([progress(3, "review", "1", at("10:15"), at("10:20"), { usd: 0, usdUnknown: 1, judgeOnly: true }), progress(3, "review", "2", at("10:25"), at("10:30"), { usd: 0, usdUnknown: 1, usdByPass: { answer: { usd: 0, usdUnknown: 1 } }, judgeOnly: true })]);
    const b = spendBreakdown(judged);
    assert.deepEqual(b.churn.map((r) => [r.name, r.stages, r.usd, r.unknown]), [["Reviews run again only to judge answers", 1, null, 1]]);
    assert.deepEqual(b.asked.map((r) => [r.name, r.usd, r.unknown]), [["Review", null, 1]]);
  } finally {
    setSelf(null);
  }
});

const earlier = (key, stageName, at, v) => ({ id: Number(key), user: bot, created_at: at, updated_at: at, body: `<!-- pendulum:7:progress:${stageName}:${key} -->\nPendulum ${stageName} run ${key}${v ? spend(v) : ""}` });

test("max_objective_usd: unknown spend never counts toward it, so a stage with only unknown spend past the cap goes on; the first stage after a Block records it", async () => {
  // $4 known under a $5 cap, beside 3 runs of unknown cost on a spend line and a stage that left no spend line at all;
  // then a Block: the stage asking is the first after it.
  const prior = [earlier("1", "work", "2026-11-15T09:10:00Z", { usd: 4, usdUnknown: 3, usdUnknownWhy: ["unreported"] }), earlier("2", "review", "2026-11-15T09:40:00Z", null), blockedNotice(7, 2, "2026-11-15T09:50:00Z")];
  setSelf(SELF);
  try {
    const goes = await capGate({ repo: REPO, issue: 7, cap: 5, opts: { token: "t" }, apply: async () => assert.fail("no Block"), stage: "work", self: "work:1763200000000", comments: prior, timeline: [], records: async () => [] });
    assert.deepEqual([goes.ok, goes.spent.usd, goes.spent.unknown], [true, 4, 4], "$4 known; the line's 3 runs and the stage with no line, unknown");
    // The stage is the first after the Block: its record and spend line carry that (writeUsage `rerun`).
    assert.equal(rerunAfter(prior, 7, { self: "work:1763200000000", mine: pendulumOwn() }), "2026-11-15T09:50:00.000Z");
  } finally {
    setSelf(null);
  }
  // On the Actions route: a stage's dollars from its usage artifact; one whose record reported nothing is unknown.
  const recorded = [earlier("41", "work", "2026-11-15T09:10:00Z", null), earlier("42", "review", "2026-11-15T09:40:00Z", null)];
  const records = async (n, want) => {
    assert.deepEqual(want, [{ stage: "work", key: "41" }, { stage: "review", key: "42" }].filter((w) => recorded.some((c) => c.body.includes(`${w.stage}:${w.key} `))));
    return [{ artifact: "pendulum-usage-7", progressRun: "41", usd: 4.5, runs: 1 }, { artifact: "pendulum-usage-7-review", progressRun: "42", usd: null, usdUnknown: 2, runs: 2 }].filter((r) => want.some((w) => w.key === r.progressRun));
  };
  const applied = [];
  const order = [];
  await asSelf(async () => {
    const gate = (cap, extra = {}) => capGate({ repo: REPO, issue: 7, cap, opts: { token: "t" }, apply: async (...a) => (applied.push(a), order.push("apply")), stage: "work", comments: recorded, timeline: [], records, ...extra });
    const under = await gate(5);
    assert.deepEqual([under.ok, under.spent.usd, under.spent.unknown], [true, 4.5, 2]);
    // A review stage's label comes off (`before`) ahead of the Block.
    const over = await gate(4.5, { before: async () => order.push("before") });
    assert.equal(over.ok, false, "known dollars at the cap Block");
    assert.deepEqual([applied.length, order], [1, ["before", "apply"]]);
    assert.deepEqual([applied[0][1].cause, applied[0][1].fix, applied[0][1].exit], ["max-objective-usd", CAP_FIX, "blocked"]);
    assert.match(applied[0][1].reason, /is \$4\.50, which has reached max_objective_usd \(\$4\.50\); 2 runs of unknown cost count nothing toward it\. No further stage starts$/);
    // A record counts only for the comment of its own stage: the work stage's record named as the review's is none.
    const swapped = await capGate({ repo: REPO, issue: 7, cap: 1, opts: { token: "t" }, apply: async () => assert.fail("no Block"), stage: "work", comments: recorded, timeline: [], records: async () => [{ artifact: "pendulum-usage-7-review", progressRun: "41", usd: 99, runs: 1 }] });
    assert.deepEqual([swapped.ok, swapped.spent.usd], [true, 0]);
  });
});

test("max_objective_usd: it counts from the run's last restart or reopening, adds the decision calls made outside a stage, leaves out the asking stage's own comments and counts another route's stages as unknown", async () => {
  const restart = (at) => ({ id: 500, user: bot, created_at: at, updated_at: at, body: `<!-- pendulum:7:restart:${at.replace(/[-:.]/g, "")} -->\n<!-- pendulum:restart ${JSON.stringify({ at })} -->\nPendulum: restarted.` });
  const decisions = { id: 501, user: bot, created_at: "2026-11-14T09:00:00Z", updated_at: "2026-11-15T12:00:00Z", body: `<!-- pendulum:7:decisions:merge -->\n${decisionSpendMarker({ date: "2026-11-14", calls: 1, usd: 7 })}\n${decisionSpendMarker({ date: "2026-11-16", calls: 2, usd: 0.75 })}` };
  // Another route's App (no App id to match it by here): its stage is a run of unknown cost, never its $50.
  const otherApp = { id: 502, user: { login: "pendulum-local[bot]", type: "Bot" }, performed_via_github_app: { id: 77, slug: "pendulum-local" }, created_at: "2026-11-16T09:00:00Z", updated_at: "2026-11-16T09:00:00Z", body: `<!-- pendulum:7:progress:work:61 -->\nx${spend({ usd: 50 })}` };
  // The asking stage's own progress and vendor comments: it has spent nothing yet.
  const self = [earlier("70", "review", "2026-11-16T11:00:00Z", { usd: 9 }), { id: 503, user: bot, created_at: "2026-11-16T11:05:00Z", updated_at: "2026-11-16T11:05:00Z", body: `<!-- pendulum:7:vendor:review:70 -->\nsandbox${spend({ usd: 9, modelUsd: 0, vendorUsd: 9 })}` }];
  const comments = [earlier("1", "work", "2026-11-14T09:10:00Z", { usd: 30 }), restart("2026-11-15T08:00:00Z"), earlier("2", "work", "2026-11-15T09:10:00Z", { usd: 2 }), decisions, otherApp, ...self];
  const gate = (cap, extra = {}) => capGate({ repo: REPO, issue: 7, cap, opts: { token: "t" }, apply: async (...a) => applied.push(a), stage: "review", self: "review:70", comments, timeline: [], records: async () => [], ...extra });
  const applied = [];
  await asSelf(async () => {
    const r = await gate(3);
    // $2 since the restart, and of the decision lines only the one dated after the restart's day ($0.75): $2.75.
    assert.deepEqual([r.ok, r.since, r.spent.usd, r.spent.stagesUsd, r.spent.decisionsUsd, r.spent.unknown, r.spent.stages], [true, "2026-11-15T08:00:00.000Z", 2.75, 2, 0.75, 1, 2]);
    const over = await gate(2.75);
    assert.equal(over.ok, false);
    assert.match(applied[0][1].reason, /across its 2 stages is \$2\.75 \(\$0\.75 of it decision calls made outside a stage\), which has reached max_objective_usd \(\$2\.75\); 1 run of unknown cost counts nothing toward it/);
    // A reopening later than the restart starts the count over again.
    const reopened = await gate(3, { timeline: [{ event: "reopened", created_at: "2026-11-15T10:00:00Z" }] });
    assert.deepEqual([reopened.since, reopened.spent.stagesUsd, reopened.spent.decisionsUsd], ["2026-11-15T10:00:00.000Z", 0, 0.75]);
  });
});

test("max_objective_usd: a fork's run's artifact is never read, so its record cannot reach the cap", () => {
  // The stage keyed by run 4401's second attempt; its own run's artifact, a fork's pull request run's of the same name,
  // and one naming no repository.
  const listed = [artifact(1, "pendulum-usage-7-review", 4401), artifact(2, "pendulum-usage-7-review", 4401, 99), { id: 3, name: "pendulum-usage-7-review", expired: false, workflow_run: { id: 4401 } }];
  const runs = stageRuns([{ stage: "review", key: "4401-2" }, { stage: "work", key: "4500" }], "review");
  assert.deepEqual([...runs], [4401]);
  assert.deepEqual(artifactsToRead(listed, "pendulum-usage-7-review", runs).map((a) => a.id), [1], "one download: the stage's own run's artifact");
});

test("#565 W7: a stage's decision dollars are a row of their own in the card's breakdown, out of its work", () => {
  const stage = { kind: "work", part: 1, usd: 1.25, unknown: 1, byBilling: { subscription: 1.2, api: 0.05 }, byPass: passRead({ work: { usd: 1.2, usdByBilling: { subscription: 1.2 } }, decision: { usd: 0.05, usdUnknown: 1, usdByBilling: { api: 0.05 } } }), churn: [] };
  const b = spendBreakdown({ stages: [stage], prs: [{ number: 1 }], sandbox: null });
  assert.deepEqual(b.asked.map((r) => [r.name, r.usd, r.unknown]), [["Work", 1.2, 0], ["AI judge calls", 0.05, 1]]);
});

test("#565 W5: a stage that ran no pass of a kind records it, in result.json and its spend line, so it is no review round; one that ran one does not", () => {
  const write = (records) => writeUsage(mkdtempSync(join(tmpdir(), "no-pass-")), { harness: "claude", model: "m", records, passes: 0, exit: "delivered", reason: "", credentialBasis: "test", billing: "subscription" });
  const line = (usage) => spendParts((({ usd, parts }) => spendMarker(usd, parts))(stageSpendLine(usage)));
  // The review stage of a real run that did nothing for 33 s: {"usd":0}.
  const idle = write([]);
  assert.equal(idle.noPass, true);
  assert.deepEqual(line(idle), { usd: 0, modelUsd: null, vendorUsd: null, noPass: true, exit: "delivered" });
  // Only decision calls (a finding check) and a pass that never ran: no round either.
  const judged = write([{ harness: null, decider: "vercel-ai-gateway", model: "perplexity/pplx-decider-v1.2", label: "decision", decision: true, calls: 2, usd: 0.0001, billing: "api", tokens: {}, ok: true }, { harness: "claude", model: "m", label: "review", noRun: true, usd: null, tokens: {}, ok: true }]);
  assert.equal(judged.noPass, true);
  assert.equal(line(judged).noPass, true);
  const reviewed = write([{ harness: "claude", model: "m", label: "review", usd: 0.4, billing: "subscription", tokens: {}, ok: true }]);
  assert.equal(reviewed.noPass, undefined);
  assert.equal(line(reviewed).noPass, undefined);
});
