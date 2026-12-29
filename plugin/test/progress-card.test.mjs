// The progress comment's card (#589): the stage's real reporter, each body to its writer, writes the card over its log,
// the log and every hidden line byte-identical to the comment a stage wrote before the card, and every reader reads the
// new comment as the old one: the scorecard's phases, cost-join, the report's stage reads and the finish card.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_COMMENT_MAX, LIVE_EVERY_MS, endStep, latestCommit, liveActivity, progressReporter } from "../scripts/lib/session.mjs";
import { commentEditRoute, commentPosted, editedComment, repoOf } from "../scripts/lib/github.mjs";
import { processRecord } from "../scripts/lib/proc.mjs";
import { STAGE_RECORD, localStageStatus } from "../scripts/local.mjs";
import { commandWords } from "../scripts/lib/shell.mjs";
import { RESUME_REASONS, WHOLE_ANSWER, decisionsReadOf, findingsOf, firstPostedAt, harnessActivity, harnessMarker, ledgerOfComment, marker, rebaseCostOf, setSelf, spendOf, spendParts } from "../scripts/lib/logic.mjs";
import { stageHarnessOf } from "../scripts/lib/cost-join.mjs";
import { finishData, modellessStages, objectiveSpend, renderFinishCard, summaryMarker, unlinedStages } from "../scripts/lib/finish-card.mjs";
import { progressCard, progressData } from "../scripts/lib/progress-card.mjs";
import { RESUME_CAUSES } from "../scripts/lib/reconcile.mjs";
import { isFix, passLabel } from "../scripts/lib/pass-figures.mjs";
import { passKind } from "../scripts/lib/usage.mjs";
import { answerPass, reviewOverlap } from "../scripts/review.mjs";
import { lastWrite, phaseMinutes } from "../../bench/lib/phases.mjs";
import { newForm, newForms } from "./fixtures/progress-new-form.mjs";

const at = (iso) => Date.parse(iso);
const ZONE = { GITHUB_ACTIONS: "true", PENDULUM_TIME_ZONE: "America/Los_Angeles" };

/** Runs `fn` with these env vars set (undefined: unset), restored once its promise settles. */
async function withEnv(vars, fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (v) => {
    for (const [k, x] of Object.entries(v)) if (x === undefined) delete process.env[k];
    else process.env[k] = x;
  };
  set(vars);
  try {
    return await fn();
  } finally {
    set(before);
  }
}

/**
 * The stage's real reporter with a fake clock, each body it writes to its `writer`: `drive(p, clock)` writes its lines.
 * Returns every body written, under the comment's key line as upsertComment writes it, in the order they landed.
 * `delayMs`: how long a write takes (a number, or a function asked for each write); `posted`: given the list of bodies as
 * it fills; `stats`: filled with the writes in flight now (`now`) and at most at once (`max`); `opts`: the reporter's own
 * options (its spend so far, its passes).
 */
async function reporter(stage, drive, { start = "2026-11-18T04:41:10Z", runId = "1794976879130", env = {}, delayMs = 0, posted: seen = null, stats = {}, opts = {} } = {}) {
  const realNow = Date.now;
  const posted = [];
  seen?.(posted);
  const key = marker(433, "progress", `${stage}:${runId}`);
  const writer = {
    write: async (body) => {
      stats.now = (stats.now ?? 0) + 1;
      stats.max = Math.max(stats.max ?? 0, stats.now);
      const ms = typeof delayMs === "function" ? delayMs() : delayMs;
      if (ms) await new Promise((r) => setTimeout(r, ms));
      posted.push(`${key}\n${body}`);
      stats.now -= 1;
      return 9;
    },
    writeNow: (id, body) => (posted.push(`${key}\n${body}`), { ok: true }),
  };
  let t = at(start);
  Date.now = () => t;
  const clock = (iso) => {
    t = at(iso);
  };
  try {
    await withEnv(ZONE, async () => {
      // The stage's own environment, given: an Actions stage of no workflow run, whatever runner runs this test.
      const p = progressReporter(repoOf("acme/app"), 433, { token: () => "t" }, { stage, runId, harness: "claude", model: stage === "review" ? "claude-fable-5-2" : "claude-opus-5-5", soFar: null, env: { ...ZONE, ...env }, writer, batch: false, ...opts });
      await drive(p, clock);
    });
  } finally {
    Date.now = realNow;
  }
  return posted;
}

const LEDGER = '<!-- pendulum:ledger {"v":"0.10.2","m":"claude-fable-5-2","b":"subscription","p":[{"l":"review","ms":[1794976905000,1794977257000],"u":1.592051},{"l":"decision","d":7,"m":null,"b":"api","ms":[1794977386000,1794978436000],"q":7,"w":["decision"]},{"l":"answer","m":"claude-opus-5-5","e":"medium","ms":[1794977266000,1794977940000],"u":1.511129}]} -->';
const SPEND = { usdByBilling: { subscription: 3.10318, api: 0 }, billing: "subscription", usdUnknown: 7, usdUnknownWhy: ["decision"] };
const FINDINGS = { pr: 435, reviews: [5950949242], items: [{ id: 4609309105, outcome: "fixed-test", review: 5950949242 }, { id: 4609248794, outcome: "fixed-verdict", from: "github-advanced-security[bot]" }] };
const RAN = { harness: "claude", worker: "claude-opus-5-5", subagent: "claude-sonnet-5-5", reviewer: "claude-fable-5-2", labels: [] };

/** PR #435's review stage (clockgrove's #433, Kirk's mockup), through the real reporter. `stop`: where it stops writing. */
const review435 = (stop = null) =>
  reporter("review", async (p, clock) => {
    p.link("PR #435", "https://github.com/acme/app/pull/435");
    p.ran(RAN);
    await p("install", { step: "setup", end: at("2026-11-18T04:41:30Z") });
    await p("re-entry: fresh (resume policy is fresh)", { step: "setup", session: "fresh (resume policy is fresh)" });
    await p("pre-review-validation pass 1 (required checks)", { step: "ci", begin: true });
    await p("waiting for required checks (ci) on 95d326b", { step: "ci", sha: "95d326b", wait: true, end: at("2026-11-18T04:47:20Z"), outcome: "passed" });
    await p("reviewer claude-fable-5-2", { step: "review", model: "claude-fable-5-2" });
    clock("2026-11-18T04:47:30Z");
    await p("answer pass: 3 comment(s) (1 from third-party reviewers)", { step: "answer", comments: 3, thirdParty: 1 });
    clock("2026-11-18T04:59:30Z");
    await p("review-validation pass 1 (required checks)", { step: "ci", begin: true });
    clock("2026-11-18T05:05:30Z");
    const last = { step: "ci", sha: "e755fde", wait: true };
    await p("waiting for required checks (ci) on e755fde", last);
    if (stop === "running") {
      clock("2026-11-18T05:07:00Z");
      p.live("claude (claude-opus-5-5) working: 3 min, 12 turns", { force: true });
      await new Promise((r) => setTimeout(r, 20));
      return;
    }
    clock("2026-11-18T05:07:30Z");
    Object.assign(last, { end: at("2026-11-18T05:07:00Z"), outcome: "passed" });
    await p.findings(FINDINGS);
    await p("finding check: 2 of 2 named test(s) fail without the fix and pass with it", { step: "check", tests: { proven: 2, of: 2 }, start: at("2026-11-18T05:07:05Z"), end: at("2026-11-18T05:07:20Z") });
    await p("finding check, the reviewer's re-check (claude-fable-5-2): 1 of 1 answer(s) resolve their findings", { step: "check", judged: { resolved: 1, of: 1 }, start: at("2026-11-18T05:07:20Z"), end: at("2026-11-18T05:07:30Z") });
    p.spend(3.10318, SPEND, LEDGER);
    await p.decisionsRead({});
    await p("exit: delivered; usd 3.10318 (review 1.59, answer 1.51)", endStep({ issue: 433, exit: "delivered" }));
  });

/** The comment this stage wrote before the card (#586's lines), key removed: what every reader read, byte for byte. */
const OLD_LOG = [
  "Pendulum review run 1794976879130 · [PR #435](https://github.com/acme/app/pull/435): started 8:41:10 PM PST<!-- 04:41Z -->, 26 min at the last line.",
  "- 8:41:10 PM PST<!-- 04:41Z --> install",
  "- 8:41:10 PM PST<!-- 04:41Z --> re-entry: fresh (resume policy is fresh)",
  "- 8:41:10 PM PST<!-- 04:41Z --> pre-review-validation pass 1 (required checks)",
  "- 8:41:10 PM PST<!-- 04:41Z --> waiting for required checks (ci) on 95d326b",
  "- 8:41:10 PM PST<!-- 04:41Z --> reviewer claude-fable-5-2",
  "- 8:47:30 PM PST<!-- 04:47Z --> answer pass: 3 comment(s) (1 from third-party reviewers)",
  "- 8:59:30 PM PST<!-- 04:59Z --> review-validation pass 1 (required checks)",
  "- 9:05:30 PM PST<!-- 05:05Z --> waiting for required checks (ci) on e755fde",
  "- 9:07:30 PM PST<!-- 05:07Z --> finding check: 2 of 2 named test(s) fail without the fix and pass with it",
  "- 9:07:30 PM PST<!-- 05:07Z --> finding check, the reviewer's re-check (claude-fable-5-2): 1 of 1 answer(s) resolve their findings",
  "- 9:07:30 PM PST<!-- 05:07Z --> exit: delivered; usd 3.10318 (review 1.59, answer 1.51)",
].join("\n");
/** Its marker lines, after the Full log, unchanged, then the steps line the stage now writes last. */
const OLD_TAIL = [
  '<!-- pendulum:harness {"harness":"claude","model":"claude-fable-5-2","models":{"worker":"claude-opus-5-5","subagent":"claude-sonnet-5-5","reviewer":"claude-fable-5-2"},"labels":[]} -->',
  `<!-- pendulum:spend ${JSON.stringify({ usd: 3.10318, ...SPEND })} -->`,
  LEDGER,
  "<!-- pendulum:decisions-read {} -->",
  `<!-- pendulum:findings ${JSON.stringify(FINDINGS)} -->`,
  // The steps line (#1224): its two waits on CI, each from its line to its end.
  '<!-- pendulum:steps {"commands":[],"waits":[[1794976870000,1794977240000],[1794978330000,1794978420000]],"fixes":[]} -->',
].join("\n");
const OLD_435 = `${OLD_LOG}\n${OLD_TAIL}`;
const KEY = "<!-- pendulum:433:progress:review:1794976879130 -->";

/** The hidden lines and stamps of a body: every line that starts a marker, and each line's UTC stamp. */
const hidden = (body) => body.split("\n").filter((l) => l.startsWith("<!--")).concat([...body.matchAll(/<!-- (\d\d:\d\dZ) -->/g)].map((m) => m[1]));


test("the Full log is the header and lines every reader read before the card, byte for byte; the marker lines follow it unchanged", async () => {
  const now = (await review435()).at(-1);
  assert.ok(now.startsWith(`${KEY}\n**✅ Review delivered**`), "the headline first, under the key");
  assert.ok(now.endsWith(`**Full log**\n\n${OLD_LOG}\n\n</details>\n${OLD_TAIL}`), "the Full log in Run details, then the markers");
  assert.deepEqual(hidden(now), hidden(`${KEY}\n${OLD_435}`));
  // Outside the Full log the card writes no `- <clock>` line and never "min at the last line".
  const card = now.slice(0, now.indexOf("**Full log**"));
  assert.doesNotMatch(card, /^- [^\n]*\d{1,2}:\d\d/m);
  assert.doesNotMatch(card, /min at the last line/);
});

test("#962: a stage's harness is its harness record's; the progress line that names one is no record", () => {
  const line = "- 10:02 AM<!-- 18:02Z --> harness claude (claude-opus-5-5) attempt 1";
  assert.deepEqual([stageHarnessOf(line), stageHarnessOf(`${line}\n${harnessMarker("codex", "gpt-6.1-sol")}`)], [null, { harness: "codex", model: "gpt-6.1-sol" }]);
});

test("every reader reads the new comment as the old one: phases, cost-join, spend, ledger, findings, decisions read", async () => {
  const now = (await review435()).at(-1);
  const old = `${KEY}\n${OLD_435}`;
  const comment = (body) => ({ body, user: { login: "me", type: "User" }, created_at: "2026-11-18T04:41:10Z", updated_at: "2026-11-18T05:07:31Z" });
  assert.deepEqual(phaseMinutes([comment(now)], 433), phaseMinutes([comment(old)], 433));
  assert.equal(phaseMinutes([comment(now)], 433).modelMinutes, 11.5, "read from the ledger line, not the Full log or the table");
  assert.equal(lastWrite(comment(now)), lastWrite(comment(old)));
  for (const read of [stageHarnessOf, spendParts, spendOf, ledgerOfComment, findingsOf, rebaseCostOf]) assert.deepEqual(read(now), read(old), read.name);
  assert.deepEqual(decisionsReadOf([comment(now)], { issue: 433, self: "me" }), decisionsReadOf([comment(old)], { issue: 433, self: "me" }));
});

test("the finish card, its summary and the Objective's spend read the new comments as the old ones", () => {
  const real = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "finish-scratch-3.json"), "utf8"));
  const data = (comments) => {
    setSelf("clockgrove-pendulum[bot]");
    try {
      return finishData({ repo: "clockgrove/pendulum-scratch", issue: real.issue, timeline: real.timeline, comments, pulls: [{ pr: real.pr, timeline: real.prTimeline, reviews: real.reviews, reviewComments: real.reviewComments }], checks: real.checks, records: real.records });
    } finally {
      setSelf(null);
    }
  };
  const fresh = newForms(real.comments);
  assert.ok(fresh.some((c, i) => c.body !== real.comments[i].body && c.body.includes("**Full log**")), "the fixture has progress comments, now in the new form");
  const [a, b] = [data(real.comments), data(fresh)];
  assert.equal(summaryMarker(b), summaryMarker(a));
  assert.equal(renderFinishCard(b), renderFinishCard(a));
  const mine = (c) => c.user?.login === "clockgrove-pendulum[bot]";
  assert.deepEqual(objectiveSpend({ issue: 3, comments: fresh, mine }), objectiveSpend({ issue: 3, comments: real.comments, mine }));
  assert.deepEqual(unlinedStages(fresh, 3, mine), unlinedStages(real.comments, 3, mine));
  assert.deepEqual(modellessStages(fresh, 3, mine), modellessStages(real.comments, 3, mine));
});

/** The headline, action line and table of a card (the part above its charts and Run details). */
const cardOf = (body) => body.split("\n\n<details>")[0];

test("render (spec 4.3): delivered, each step's Took and cents on its row, AI judge calls in their own row, the Total", async () => {
  const body = (await review435()).at(-1);
  assert.equal(
    cardOf(body),
    [
      KEY,
      "**✅ Review delivered** · PR #435 · 26 min · **$3.10 + unknown**",
      "8:41:10 PM – 9:07:30 PM PST · on your subscription; the dollars are what the API would charge · plus 7 AI runs of unknown cost (AI judge calls)",
      "",
      "| Time | Step | Took | Cost |",
      "| :-- | :-- | --: | --: |",
      "| 8:41:10 PM | Set up | 20 s | — |",
      "| 8:41:10 PM | Waited for CI · passed on `95d326b` | 6 min 10 s | — |",
      "| 8:41:10 PM | Reviewed the change · Fable 5.2 | 5 min 52 s | $1.59 |",
      "| 8:47:30 PM | Answered 3 review comments (1 from an outside reviewer) · Opus 5.5 | 11 min 14 s | $1.51 |",
      "| 8:49:46 PM | AI judge calls ×7 | — | unknown |",
      "| 8:59:30 PM | Waited for CI · passed on `e755fde` | 7 min 30 s | — |",
      "| 9:07:30 PM | Checked the answers · 2 of 2 fixes proven by tests, 1 of 1 judged resolved | 25 s | — |",
      // The time no step's own span covers has its own row; the CI waits overlap the review and the answers.
      "| | Other time · start-up and steps with no Took | 44 s | — |",
      "| | **Total** | **26 min 20 s** | **$3.10 + unknown** |",
    ].join("\n"),
  );
  // The timeline chart, collapsed, at the end: one section per row, one bar per recorded span.
  assert.match(body, /<details><summary>Timeline chart<\/summary>\n\n```mermaid\n%%\{init: [^\n]*\}%%\ngantt\n/);
  assert.match(body, /section CI 1 · passed\n    6m 10s :done, 2026-11-17T20:41:10, 2026-11-17T20:47:20\n    section Reviewed the change · Fable 5\.2\n/);
  assert.match(body, /Every bar's figures are in the table above\./);
  const details = body.split("<details><summary>Run details</summary>\n\n")[1].split("\n\n**Full log**")[0];
  assert.equal(
    details,
    [
      "- **Run:** 1794976879130 on GitHub Actions · agent Claude Code",
      "- **Models:** worker Opus 5.5 · sub-agents Sonnet 5.5 · reviewer Fable 5.2",
      "- **Session:** new (resume policy is fresh)",
      "- **Unknown cost:** 7 AI judge calls went through the Vercel AI Gateway or OpenRouter, which did not report their cost. They are counted as unknown, never as $0.",
      "- **Cost notes:** This usage ran on your subscription, which is not billed per token: its dollars are what the same tokens would cost at the API's list prices.",
      "- In Took, — means no recorded start and end; in Cost, — means no AI ran in that step or it cost nothing, and AI judge calls are counted in their own row. Other time is the stage's time no step's recorded start and end covers. Steps can overlap, so the Took column can add up to more than the total; the full log below is in time order.",
    ].join("\n"),
  );
});

// The states of spec 4.2 and 4.4–4.6, each through the pure renderer over the steps and AI runs a stage records.
const Z = "America/Los_Angeles";
const iso = (t) => new Date(t).toISOString();
const render = (args) => progressCard({ zone: Z, runId: "1794979777859", harness: "claude", ...args });

test("#642: the queue row reports uncertainty while fixing and when blocked", () => {
  const started = at("2026-11-18T04:41:10Z");
  const queueRow = (state, unsure) =>
    render({
      stage: "review",
      issue: 432,
      started,
      now: started + 1000,
      lines: [[started, "merge queue run red", { step: "queue", state, unsure }]],
      exit: state === "blocked" ? "blocked" : "delivered",
    }).card.split("\n").find((line) => line.includes("Merge queue failure"));

  const fixing = queueRow("fixing", true);
  const blocked = queueRow("blocked", true);
  assert.match(fixing, /Pendulum could not tell whose failure it was; one fix/);
  assert.match(blocked, /Pendulum could not tell whose failure it was; Blocked/);
  assert.doesNotMatch(fixing + blocked, /the PR's own change/);
  assert.match(queueRow("fixing"), /the PR's own change; one fix/);
});

test("#1238: Run details name each role's model with its reasoning effort; a role at its harness's own effort names none", () => {
  const started = at("2026-11-18T04:41:10Z");
  const ran = { ...RAN, effort: "medium", subagentEffort: "high", reviewerEffort: null };
  const { details } = render({ stage: "work", issue: 1, started, now: started + 1000, lines: [[started, "install", { step: "setup", end: started + 1000 }]], exit: "delivered", ran });
  assert.equal(details.split("\n")[1], "- **Models:** worker Opus 5.5 at medium · sub-agents Sonnet 5.5 at high · reviewer Fable 5.2");
});

test("Run details name the reviewer's models as its calls ran them: a fallback rerun on another model is named, with its effort", async () => {
  const { writeUsage } = await import("../scripts/lib/session.mjs");
  const call = (label, model, effort) => ({ harness: "claude", label, model, effort, usd: 1, tokens: {}, ok: true });
  const records = [call("review", "claude-fable-5-2", null), call("review-fallback", "claude-opus-5-5", "xhigh"), call("answer", "claude-opus-5-5", "medium")];
  const recorded = writeUsage(mkdtempSync(join(tmpdir(), "ran-")), { harness: "claude", model: "claude-fable-5-2", records, passes: 1, exit: "delivered", reason: "", credentialBasis: null, ran: RAN }).ran;
  assert.deepEqual([recorded.reviewer, recorded.reviewers], ["claude-fable-5-2", [{ model: "claude-fable-5-2", effort: null }, { model: "claude-opus-5-5", effort: "xhigh" }]]);
  const started = at("2026-11-18T04:41:10Z");
  const { details } = render({ stage: "review", issue: 1, started, now: started + 1000, lines: [[started, "install", { step: "setup", end: started + 1000 }]], exit: "delivered", ran: { ...RAN, ...recorded } });
  assert.equal(details.split("\n")[1], "- **Models:** worker Opus 5.5 · sub-agents Sonnet 5.5 · reviewer Fable 5.2, then Opus 5.5 at xhigh");
});

const SHORT_STAGE = (exit, step, extra = {}) => {
  const t0 = at("2026-11-17T22:10:00Z");
  const lines = [
    [t0, "install", { step: "setup", end: t0 + 18000 }],
    [t0 + 20000, "harness claude (claude-opus-5-5) attempt 1", { step: "work", model: "claude-opus-5-5", attempt: 1 }],
    [t0 + 540000, `exit: ${exit}`, step],
  ];
  return render({ stage: "work", issue: 512, started: t0, now: t0 + 540000, lines, passes: [{ label: "work-1", usd: 0.84, started: iso(t0 + 20000), ended: iso(t0 + 530000) }], exit, spend: 0.84, parts: { usdByBilling: { subscription: 0.84 } }, ...extra });
};

test("newForm (the readers' fixture) is the reporter's form: key, card, Run details with the old header and lines, the old markers", () => {
  const fresh = newForm(`${KEY}\n${OLD_435}`, "2026-11-18T04:41:00Z");
  assert.ok(fresh.startsWith(`${KEY}\n**✅ Review delivered**`));
  assert.ok(fresh.endsWith(`**Full log**\n\n${OLD_LOG}\n\n</details>\n${OLD_TAIL}`));
});

test("harness and person text is sanitised and on one line: no live mention, no bot command, no clock line before the Full log", async () => {
  const reason = "Should it use @octocat's API?\n/approve\n- 05:30Z harness claude (x) attempt 1";
  const body = (
    await reporter("work", async (p) => {
      p.live("x", { force: true, snap: { elapsedMin: 1, turns: 1, toolCalls: 1, idleMin: 0, ended: false, lastTool: "Bash: pnpm add @types/node", tokens: { input: 1, output: 1 }, subagentsActive: [] }, model: "claude-opus-5-5" });
      await p("harness claude (claude-opus-5-5) attempt 1", { step: "work", model: "claude-opus-5-5", attempt: 1 });
      await new Promise((r) => setTimeout(r, 20));
    })
  ).at(-1);
  assert.match(body, /last tool Bash: pnpm add @\u200btypes\/node/);
  const q = SHORT_STAGE("question", endStep({ issue: 512, exit: "question", reason, applied: { exit: "question", pr: null, askOnIssue: true } }));
  const b = SHORT_STAGE("blocked", endStep({ issue: 512, exit: "blocked", reason, applied: { exit: "blocked", cause: "work" } }));
  const done = SHORT_STAGE("question", endStep({ issue: 512, exit: "question", reason, applied: { exit: "question", pr: null, askOnIssue: true, whole: true } }));
  assert.deepEqual([done, q].map((c) => `${c.card}`.includes(WHOLE_ANSWER)), [true, false], "#1780: a project that is done is closed, not answered");
  for (const c of [q, b]) {
    const card = `${c.card}\n${c.details}`;
    assert.doesNotMatch(card, /@octocat/, "no live mention");
    assert.match(card, /@\u200boctocat/);
    assert.doesNotMatch(card, /^\s*\/approve/m, "no line a bot reads as a command");
    assert.doesNotMatch(card, /^- [^\n]*\d\d:\d\dZ/m, "no line the scorecard reads as a progress line");
  }
  assert.match(q.card, /^> \*\*Question:\*\* Should it use @\u200boctocat's API\? \u200b\/approve - 05:30Z harness claude \(x\) attempt 1 /m);
  // The scorecard's phases come from records alone: a card's quoted text that looks like a progress line times nothing.
  const comment = (x) => ({ body: x, created_at: "2026-11-18T04:41:10Z", updated_at: "2026-11-18T05:07:31Z" });
  assert.deepEqual(phaseMinutes([comment(`${KEY}\n${q.card}`)], 433).runs, 1);
  assert.equal(phaseMinutes([comment(`${KEY}\n${q.card}`)], 433).modelMinutes, null);
});

test("#617: one CI wait is one row: the Now row while it runs, its finished row after, never both", () => {
  // pendulum-scratch #38's rebase stage: the round's first line, then its wait.
  const t0 = at("2026-11-18T19:31:36Z");
  const wait = { step: "ci", sha: "21ae7e1", wait: true };
  const lines = [
    [t0 + 4_000, "re-entry: fresh (resume policy is fresh)", { step: "setup", session: "fresh (resume policy is fresh)" }],
    [t0 + 5_000, "harness copilot attempt 1", { step: "work", model: "claude-sonnet-5.5", attempt: 1, rebase: true }],
    [t0 + 44_000, "validation pass 1 (required checks)", { step: "ci", begin: true }],
    [t0 + 44_000, "waiting for required checks (test) on 21ae7e1", wait],
  ];
  const passes = [{ label: "work-1", model: "claude-sonnet-5.5", usd: 0.085139, started: iso(t0 + 5_000), ended: iso(t0 + 21_000) }];
  const ci = (c) => c.card.split("\n").filter((l) => /\bCI\b/.test(l));
  const args = { stage: "work", issue: 38, started: t0, lines, passes, spend: 0.085139, parts: { usdByBilling: { credits: 0.085139 }, running: true } };
  assert.deepEqual(ci(render({ ...args, now: t0 + 104_000 })), ["| 11:32:20 AM | **Now:** waiting for CI on `21ae7e1` · 1 min | running | — |"]);
  // The wait over (its step's end and outcome set, as the stage sets them), the stage still running: its finished row alone.
  Object.assign(wait, { end: t0 + 106_000, outcome: "passed" });
  assert.deepEqual(ci(render({ ...args, now: t0 + 107_000 })), ["| 11:32:20 AM | Waited for CI · passed on `21ae7e1` | 1 min 2 s | — |"]);

  // A second round is a second wait: the first one's finished row, and the Now row for the one in progress, whose own
  // first line is not counted into the finished row.
  const again = { step: "ci", sha: "0c0ffee", wait: true };
  Object.assign(wait, { outcome: "failed" });
  const two = [...lines, [t0 + 108_000, "validation pass 1 red: test; fix run", { step: "fix", check: "test" }], [t0 + 200_000, "validation pass 2 (required checks)", { step: "ci", begin: true }], [t0 + 260_000, "waiting for required checks (test) on 0c0ffee", again]];
  const fixed = [...passes, { label: "validation-fix-1", model: "claude-sonnet-5.5", usd: 0.05, started: iso(t0 + 109_000), ended: iso(t0 + 199_000) }];
  const second = render({ ...args, lines: two, passes: fixed, now: t0 + 300_000 });
  assert.deepEqual(ci(second), ["| 11:32:20 AM | Waited for CI · failed: `test` | 1 min 2 s | — |", "| 11:33:24 AM | Fixed CI · last failure: `test` | 1 min 30 s | $0.05 |", "| 11:34:56 AM | **Now:** waiting for CI on `0c0ffee` · 2 min | running | — |"]);
  // Both over: the wait after the fix is a row of its own, from its round's first line.
  Object.assign(again, { end: t0 + 290_000, outcome: "passed" });
  assert.match(render({ ...args, lines: two, passes: fixed, now: t0 + 300_000 }).card, /^\| 11:34:56 AM \| Waited for CI · passed on `0c0ffee` \| 1 min 30 s \| — \|$/m);
  // A cross-OS round's first line is its own wait's too.
  const cross = [[t0, "cross-os-validation pass 1 (cross-OS legs)", { step: "ci", begin: true, crossOs: true }], [t0 + 1_000, "waiting for cross-OS legs", { step: "ci", sha: "21ae7e1", wait: true, crossOs: true }]];
  assert.deepEqual(ci(render({ stage: "work", issue: 38, started: t0, now: t0 + 61_000, lines: cross })), ["| 11:31:36 AM | **Now:** waiting for cross-OS CI on `21ae7e1` · 1 min | running | — |"]);
});

// assetgrove#432's review stage (PR #455): a wait, the merge queue's fix, a wait again.
test("#635: steps fold only while consecutive: a CI loop is a row per wait and per fix, in time order, and the chart's sections are the rows", () => {
  const t0 = at("2026-11-18T23:31:45Z");
  const wait = (t, sha, end, outcome, more = {}) => [t, `waiting for required checks (ci) on ${sha}`, { step: "ci", sha, wait: true, end, outcome, ...more }];
  const fix = (n, from, to) => ({ label: `pre-review-validation-fix-${n}`, model: "claude-opus-5-5", usd: 0.43, started: iso(from), ended: iso(to) });
  const lines = [
    [t0, "install", { step: "setup", span: true, end: t0 + 3_000 }],
    [t0 + 3_000, "pre-review-validation pass 1 (required checks)", { step: "ci", begin: true }],
    wait(t0 + 324_000, "a374821", t0 + 326_000, "failed"),
    [t0 + 348_000, "fix run", { step: "fix", check: "ci" }],
    [t0 + 762_000, "pre-review-validation pass 2 (required checks)", { step: "ci", begin: true }],
    wait(t0 + 763_000, "b485932", t0 + 800_000, "failed"),
    [t0 + 801_000, "fix run", { step: "fix", check: "ci" }],
    [t0 + 900_000, "pre-review-validation pass 3 (required checks)", { step: "ci", begin: true }],
    wait(t0 + 1_088_000, "8028093", t0 + 1_100_000, "failed"),
    wait(t0 + 1_101_000, "8028093", t0 + 1_457_000, "passed", { again: true }),
  ];
  const args = { stage: "review", issue: 432, started: t0, now: t0 + 1_457_000, lines, passes: [fix(1, t0 + 348_000, t0 + 762_000), fix(2, t0 + 801_000, t0 + 900_000)], exit: "delivered", zone: Z };
  assert.deepEqual(progressData(args).rows.map((r) => [r.kind, r.t, r.count]), [["setup", t0, 0], ["ci", t0 + 3_000, 1], ["fix", t0 + 348_000, 1], ["ci", t0 + 762_000, 1], ["fix", t0 + 801_000, 1], ["ci", t0 + 900_000, 2]]);
  assert.deepEqual(render(args).chart.split("\n").filter((l) => /^ {4}(?:section|\d)/.test(l)).map((l) => l.trim()), [
    "section Set up",
    "3s :done, 2026-11-18T15:31:45, 2026-11-18T15:31:48",
    "section CI 1 · red",
    "5m 23s :crit, 2026-11-18T15:31:48, 2026-11-18T15:37:11",
    "section Fixed CI 1 · Opus 5.5",
    "6m 54s · $0.43 :active, 2026-11-18T15:37:33, 2026-11-18T15:44:27",
    "section CI 2 · red",
    "38s :crit, 2026-11-18T15:44:27, 2026-11-18T15:45:05",
    "section Fixed CI 2 · Opus 5.5",
    "1m 39s · $0.43 :active, 2026-11-18T15:45:06, 2026-11-18T15:46:45",
    "section CI · passed",
    "3m 20s :crit, 2026-11-18T15:46:45, 2026-11-18T15:50:05",
    "5m 56s :done, 2026-11-18T15:50:06, 2026-11-18T15:56:02",
  ]);
});

test("#635: a CI wait keeps its own start, end and outcome through an overlapping review and rerun", async () => {
  const t0 = at("2026-11-18T23:31:45Z");
  const m = 60_000;
  const wait = { step: "ci", sha: "a374821", wait: true };
  const lines = [
    [t0, "pre-review-validation pass 1 (required checks)", { step: "ci", begin: true }],
    [t0 + 30_000, "waiting for required checks (ci) on a374821", wait],
    [t0 + m, "reviewer beside the required checks on a374821", { step: "review" }],
  ];
  const pending = Promise.withResolvers();
  const overlap = reviewOverlap({
    run: ({ onRead }) => {
      onRead({ failed: [] }, [{ id: 1 }]);
      return pending.promise;
    },
    progress: async (line, step) => lines.push([t0 + 6 * m, line, step]),
    head: () => "a374821",
  });
  assert.equal(await overlap.beside(), true);
  const settling = overlap.reviewerDone();
  const args = { stage: "review", issue: 432, started: t0, now: t0 + 7 * m, lines, zone: Z, passes: [{ label: "review", started: iso(t0 + m), ended: iso(t0 + 6 * m) }] };
  const ciRows = (data) => data.rows.filter((r) => r.kind === "ci").map((r) => [r.count, r.spans]);
  const active = progressData(args);
  assert.equal(active.current.since, t0);
  assert.deepEqual(ciRows(active), []);

  Object.assign(wait, { end: t0 + 8 * m, outcome: "failed" });
  const again = { step: "ci", sha: "a374821", wait: true, again: true };
  lines.push(
    [t0 + 9 * m, "triage chose a rerun", { step: "triage" }],
    [t0 + 10 * m, "waiting for required checks again on a374821 after the triage rerun", again],
  );
  const rerun = progressData({ ...args, now: t0 + 12 * m });
  assert.equal(rerun.current.since, t0 + 10 * m);
  assert.deepEqual(ciRows(rerun), [[1, [[t0, t0 + 8 * m]]]]);
  Object.assign(again, { end: t0 + 14 * m, outcome: "passed" });
  pending.resolve({ green: true });
  await settling;
  const done = { ...args, now: again.end, exit: "delivered" };
  assert.deepEqual(ciRows(progressData(done)), [[1, [[t0, t0 + 8 * m]]], [1, [[t0 + 10 * m, again.end]]]]);
  assert.match(render(done).chart, /section CI · red\n    8m 00s :crit,[\s\S]+section CI · passed\n    4m 00s :done,/);
  Object.assign(again, { outcome: "failed" });
  lines.push([again.end, "checks cancelled", { step: "ci", red: "stuck", outcome: "cancelled" }]);
  assert.match(render(done).chart, /section CI · cancelled\n    4m 00s :done,/);
  again.crossOs = true;
  lines.at(-1)[2].crossOs = true;
  assert.match(render(done).chart, /section Cross-OS CI · cancelled\n    4m 00s :done,/);
});

test("#635: the review stage's pass for a red required check alone is a fix pass: its label, its row and the report's count", () => {
  const t0 = at("2026-11-18T23:37:33Z");
  const pass = answerPass({ red: { sha: "90276c9".padEnd(40, "0"), queue: true, failures: [{ command: "ci" }] }, passes: 1 });
  assert.deepEqual([passKind(pass.label), isFix(passLabel(pass.label))], ["fix", true]);
  const rows = progressData({ stage: "review", issue: 432, started: t0, now: t0 + 500_000, lines: [[t0, "fix run", pass.step]], passes: [{ label: pass.label, usd: 0.43, started: iso(t0), ended: iso(t0 + 414_000) }], exit: "delivered", zone: Z }).rows;
  assert.deepEqual(rows.map((r) => [r.kind, r.usd, r.took]), [["fix", 0.43, 414_000]]);
});

test("#617: a send-back's rebase stage names itself from its first write; a line a stage notes before it knows goes out with that write", async () => {
  const head = (body) => body.split("\n")[1];
  const posted = await reporter("work", async (p, clock) => {
    // What the stage says before it has read its PR: no write of its own.
    p.note("`pendulum:account:beta` does nothing on this route", { step: "setup", account: "`pendulum:account:beta` does nothing on this route" });
    clock("2026-11-18T04:41:20Z");
    // worker.mjs, once its own rebase says the branch is behind: before the stage's first progress write.
    p.rebaseStage();
    await p("re-entry: fresh (resume policy is fresh)", { step: "setup", session: "fresh (resume policy is fresh)" });
    clock("2026-11-18T04:41:30Z");
    await p("harness claude (claude-opus-5-5) attempt 1", { step: "work", model: "claude-opus-5-5", attempt: 1, rebase: true });
  });
  assert.equal(posted.length, 2, "the note made no write");
  assert.deepEqual(posted.map((b) => /^\*\*⏳ (\w+) running\*\*/.exec(head(b))?.[1]), ["Rebase", "Rebase"]);
  // The first write carries the noted line, in the Full log and in Run details, in the order written.
  assert.match(posted[0], /\n- 8:41:10 PM PST<!-- 04:41Z --> `pendulum:account:beta` does nothing on this route\n- 8:41:20 PM PST<!-- 04:41Z --> re-entry: fresh \(resume policy is fresh\)\n/);
  assert.match(posted[0], /^- \*\*Account:\*\* /m);
  // A work stage that is no rebase is Work, as before.
  const work = await reporter("work", async (p) => p("re-entry: fresh (resume policy is fresh)", { step: "setup", session: "fresh (resume policy is fresh)" }));
  assert.match(head(work[0]), /^\*\*⏳ Work running\*\*/);

  // worker.mjs says so where it learns it is a send-back's rebase, and notes the account line it writes before it can
  // know. Its card is posted before that (#1072, the checkout step), naming no kind for a stage that has a PR.
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "worker.mjs"), "utf8");
  const [before, after] = src.split("\n      st.rebaseStage = { conflict: rebase.conflict };\n");
  assert.match(after, /^ {6}\/\/[^\n]*\n {6}st\.progress\.rebaseStage\(\);\n/);
  const start = before.indexOf("export async function workBranch(");
  assert.ok(start > 0 && before.indexOf("export async function workSendBack(") > start);
  assert.match(before.slice(start), /\n {2}if \(prNow\) st\.progress\.kindPending\(\);\n {2}const \[preparing, [^\n]*\] = await Promise\.all\(\[on\.checkoutStep\(st\.progress\), [^\n]*\]\);\n(?![^]*await st\.progress\()/, "no write names the stage before it knows");
  const run = src.indexOf("\n  async function run() {\n");
  const branch = src.indexOf("await workBranch(", run);
  const sendBack = src.indexOf("await workSendBack(", branch);
  assert.ok(run > 0 && branch > run && sendBack > branch);
  assert.doesNotMatch(src.slice(branch, sendBack), /await st\.progress\(/);
  assert.match(before, /\n {2}if \(acct\.note\) st\.progress\.note\(acct\.note, \{ step: "setup", account: acct\.note \}\);\n/);
  assert.match(before, /\n {2}const planned = await on\.planGate\(\{[^\n]*, check: editCheck, progress: st\.progress\.note \}\);\n/);
});

test("every write goes through one queue: the exit write lands last, after the forced writes queued before it, however slow the write ahead of them", async () => {
  const snap = { elapsedMin: 1, turns: 1, toolCalls: 1, idleMin: 0, ended: false, tokens: { input: 1, output: 1 }, subagentsActive: [] };
  const stats = {};
  // The first write is the slow one: every later write is queued behind it, and none may pass it or another.
  let first = true;
  const posted = await reporter(
    "work",
    async (p) => {
      const line = p("harness claude (claude-opus-5-5) attempt 1", { step: "work", model: "claude-opus-5-5", attempt: 1 });
      p.live("claude working", { force: true, snap, model: "claude-opus-5-5" });
      p.live("claude working", { force: true, snap: { ...snap, turns: 2 }, model: "claude-opus-5-5" });
      p.spend(1.25, null);
      await p("exit: delivered", endStep({ issue: 433, exit: "delivered" }));
      await line;
      for (const until = performance.now() + 5_000; stats.now && performance.now() < until; ) await new Promise((r) => setImmediate(r));
    },
    {
      stats,
      delayMs: () => {
        const ms = first ? 20 : 0;
        first = false;
        return ms;
      },
    },
  );
  assert.equal(stats.max, 1, "one write at a time");
  assert.match(posted.at(-1), /- [^\n]* exit: delivered\n/, "the exit write is the last to land");
  assert.deepEqual(spendOf(posted.at(-1)), { usd: 1.25, unknown: 0 });
});

test("near GitHub's limit: a log of 80 lines of 2,000 characters stays under the comment limit, its first and last lines, exit line and spend line kept", async () => {
  const huge = (
    await reporter("work", async (p) => {
      for (let i = 0; i < 80; i++) await p(`${"y".repeat(1990)} ${i}`, { step: "note" });
      p.spend(1, { usdByBilling: { api: 1 } }, LEDGER);
      await p("exit: delivered", endStep({ issue: 433, exit: "delivered" }));
    })
  ).at(-1);
  assert.ok(huge.length < GITHUB_COMMENT_MAX, `${huge.length}`);
  assert.match(huge, /y+ 0\n/, "the first lines kept");
  assert.match(huge, /exit: delivered\n\n<\/details>/, "the last lines kept");
  assert.deepEqual(spendOf(huge), { usd: 1, unknown: 0, byBilling: { api: 1 } });
});

test("#920: a turn that ends on its own background command keeps the comment moving, naming the command, until the pass ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-10T05:40:00Z") });
  const bodies = [];
  let keyUsd = 0.5;
  const soFar = async () => ({ usd: keyUsd, keyUsd, byBilling: { api: keyUsd }, unknown: 1, running: 1, commit: () => {} });
  const p = progressReporter(repoOf("acme/app"), 886, { token: () => "t" }, { stage: "work", runId: "1", harness: "claude", model: "claude-opus-5-5", soFar, env: {}, batch: false, writer: { write: async (b) => (bodies.push(b), 1), writeNow: () => ({ ok: true }) } });
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };
  const live = liveActivity(p, { harness: "claude", model: "claude-opus-5-5" });
  const feed = (e) => live.onLine(JSON.stringify({ session_id: "s", ...e }));
  // Claude Code's stream: the bench started in the background, then the turn's result while it runs.
  feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "npx tsx scripts/style-references-bench.ts", description: "the live bench", run_in_background: true } }] } });
  feed({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "tu1", description: "npx tsx scripts/style-references-bench.ts", is_backgrounded: true, task_type: "local_bash" });
  feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "started" }] } });
  feed({ type: "result", subtype: "success", total_cost_usd: 1.2, result: "the live bench is running in the background" });
  await settle();
  const before = bodies.length;
  // Sixteen minutes with no line: the comment moves at every renewal, with the relay's spend, naming the command.
  keyUsd = 3.4;
  t.mock.timers.tick(16 * 60_000);
  await settle();
  assert.ok(bodies.length > before, "written again while it waits");
  assert.equal(spendOf(bodies.at(-1))?.usd, 3.4);
  assert.match(bodies.at(-1), /waiting on the live bench · 16 min/);
  // The pass's end: the heartbeat stops.
  await live.finish();
  await settle();
  const after = bodies.length;
  t.mock.timers.tick(3 * LIVE_EVERY_MS);
  await settle();
  assert.equal(bodies.length, after);
});

test("#891: a pass that streams nothing (waiting on a background command) has its progress comment written again each lease renewal, with the relay's spend so far", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-09T20:00:00Z") });
  const bodies = [];
  let keyUsd = 0.01;
  const soFar = async () => ({ usd: keyUsd, keyUsd, byBilling: { api: keyUsd }, unknown: 1, running: 1, commit: () => {} });
  const p = progressReporter(repoOf("acme/app"), 867, { token: () => "t" }, { stage: "work", runId: "1", harness: "claude", model: "claude-opus-5-5", soFar, env: {}, batch: false, writer: { write: async (b) => (bodies.push(b), 1), writeNow: () => ({ ok: true }) } });
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };
  const live = liveActivity(p, { harness: "claude", model: "claude-opus-5-5" });
  await settle();
  assert.equal(bodies.length, 1, "the pass's first line");
  // No line from the harness: the relay spends meanwhile, and the lease renews.
  keyUsd = 9.05;
  t.mock.timers.tick(LIVE_EVERY_MS);
  await settle();
  assert.deepEqual([bodies.length, spendOf(bodies.at(-1))?.usd], [2, 9.05]);
  // The pass's end: the heartbeat stops.
  await live.finish();
  await settle();
  const after = bodies.length;
  t.mock.timers.tick(3 * LIVE_EVERY_MS);
  await settle();
  assert.equal(bodies.length, after);
});

test("#899 a progress write whose rendered comment equals the last one that landed sends nothing", async () => {
  const bodies = [];
  const progress = progressReporter(repoOf("owner/repo"), 7, { token: "t" }, { stage: "work", runId: "1", soFar: null, batch: false, writer: { write: async (b) => (bodies.push(b), 1), writeNow: (id, b) => (bodies.push(b), { ok: true }) } });
  await progress("planning");
  // A status with no run snapshot is not on the card: the comment these writes render is the one already written.
  await progress.live("reading the issue", { force: true });
  await progress.live("reading the issue", { force: true });
  assert.equal(bodies.length, 1);
});

test("#911 progress lines do not wait for their write; lines asked while one waits go in it, and later writes PATCH the comment by its id", { timeout: 5_000 }, async () => {
  const calls = [];
  let release;
  const held = new Promise((r) => (release = r));
  const writer = { write: async (b) => (calls.push(["write", b]), await held, 7), patch: async (id, b) => (calls.push(["patch", id, b]), id), writeNow: () => ({ ok: true }) };
  const progress = progressReporter(repoOf("owner/repo"), 7, { token: "t" }, { stage: "work", runId: "1", soFar: null, writer });
  await progress("planning");
  // The first write is still in flight: the stage goes on, and these three wait their turn as one write.
  await progress("implementing");
  await progress("validating");
  await progress("pushing");
  release();
  await progress.settled();
  assert.deepEqual(calls.map((c) => c[0]), ["write", "patch"]);
  assert.equal(calls[1][1], 7);
  assert.match(calls[1][2], /implementing[\s\S]*validating[\s\S]*pushing/);
});

test("#1018: the running card is posted again below each newer comment of Pendulum's, says what runs in plain words, and names the latest commit", async () => {
  // A background command with no description of its own (assetgrove#915): its words, never its command line or a path.
  const tracker = harnessActivity();
  const command = "cd /home/kirk/work/assetgrove/.pendulum/915/repo; pnpm -s test test/release/concurrent.test.ts > $PENDULUM_STATE_DIR/concurrent.log 2>&1; grep -E pass $PENDULUM_STATE_DIR/concurrent.log";
  tracker.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command, run_in_background: true } }] } }));
  tracker.feed(JSON.stringify({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "tu1", description: command, task_type: "local_bash" }));
  tracker.feed(JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: command }] }));
  tracker.feed(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 1 }));
  assert.deepEqual(tracker.snapshot().waitingOn.map((b) => b.description), ["running tests: concurrent.test.ts"]);
  assert.equal(commandWords("for part in a b; do pnpm -s test $(cat $PENDULUM_STATE_DIR/$part.txt) > x.log; done"), "running tests");
  assert.equal(commandWords("pnpm -s exec biome format --write test/real/image-output.real.ts"), "running biome: image-output.real.ts");
  assert.equal(commandWords("constructor x"), "running constructor", "a name Object.prototype has is no wrapper (it looped)");

  // The latest commit in the stage's checkout since it began, read from the clone.
  const dir = mkdtempSync(join(tmpdir(), "commits-"));
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  git("init", "-q");
  const before = Date.now() - 5_000;
  git("commit", "-q", "--allow-empty", "-m", "i5: adapters report image settings");
  assert.deepEqual(latestCommit(dir, before), { sha: git("rev-parse", "--short", "HEAD"), at: Number(git("log", "-1", "--format=%ct")) * 1000, subject: "i5: adapters report image settings" });
  assert.equal(latestCommit(dir, Date.now() + 60_000), null, "a commit from before the stage is none of its own");

  // The card's moves: posted anew below a comment of Pendulum's, then the one above deleted (a stop between them never
  // leaves the issue with no card), never below its own post, and not once ended.
  const posts = [];
  const ops = [];
  const made = (b) => (posts.push(b), { id: 100 + posts.length, created_at: `2026-12-11T03:1${posts.length}:00Z` });
  const writer = { write: async (b) => (ops.push("write"), made(b)), post: async (b) => (ops.push("post"), made(b)), patch: async (id) => id, remove: async (id) => ops.push(`remove ${id}`), writeNow: () => ({ ok: true }) };
  const p = progressReporter(repoOf("acme/app"), 1018, { token: () => "t" }, { stage: "work", runId: "1", soFar: null, env: {}, writer });
  await p("harness claude (claude-opus-5-5) attempt 1", { step: "work", model: "claude-opus-5-5", attempt: 1 });
  await p.settled();
  commentPosted("repos/acme/app/issues/1018/comments", { body: "<!-- pendulum:1018:plan -->\nthe plan" });
  await p.settled();
  assert.deepEqual(ops, ["write", "post", "remove 101"]);
  assert.equal(firstPostedAt({ body: posts.at(-1), created_at: "2026-12-11T03:12:00Z" }), "2026-12-11T03:11:00Z", "every reader's stage start is the first post");
  commentPosted("repos/acme/app/issues/1018/comments", { body: `${marker(1018, "progress", "work:1")}\nits own` });
  commentPosted("repos/acme/app/issues/7/comments", { body: "another issue's" });
  // Comments that hold records only: the exits, the merge-order note, the answer rounds.
  for (const mark of [marker(1018, "exits"), marker(1018, "overlap", "merging-1018-1-2-3"), marker(1018, "answer-rounds")]) commentPosted("repos/acme/app/issues/1018/comments", { body: `${mark}\nkept` });
  await p("the next line", { step: "work" });
  await p.settled();
  assert.deepEqual(ops, ["write", "post", "remove 101"]);
  await p("exit: delivered", { step: "exit", exit: "delivered" });
  commentPosted("repos/acme/app/issues/1018/comments", { body: "<!-- pendulum:1018:note -->\nafter the end" });
  await p.settled();
  assert.deepEqual(ops, ["write", "post", "remove 101"]);
});

test("#1019: with the core REST quota spent, comment edits go through GraphQL, a held card says so at once, and a local stage reads from its own files", async (t) => {
  // A card's or a lease's edit while the core quota is spent goes through GraphQL, once its node id is known.
  assert.equal(editedComment("PATCH", "repos/acme/app/issues/comments/42"), 42);
  assert.equal(editedComment("PATCH", "repos/acme/app/issues/7"), null);
  assert.equal(editedComment("GET", "repos/acme/app/issues/comments/42"), null);
  assert.equal(commentEditRoute({ id: 42, spent: true, node: "IC_kwDO" }), "graphql");
  assert.equal(commentEditRoute({ id: 42, spent: false, node: "IC_kwDO" }), "rest");
  assert.equal(commentEditRoute({ id: 42, spent: true, node: undefined }), "rest");
  // With neither spent, the quota with more left takes the edit (#1893); one not known yet leaves it with REST.
  const left = (core, graphql, more = {}) => commentEditRoute({ id: 42, spent: false, node: "IC_kwDO", core, graphql, ...more });
  assert.deepEqual([left(900, 4100), left(4100, 900), left(900, 900)], ["graphql", "rest", "rest"]);
  assert.deepEqual([left(null, 4100), left(900, null), left(900, 4100, { node: undefined }), left(900, 4100, { id: null })], ["rest", "rest", "rest", "rest"]);

  // `pendulum status <issue>`: the stage's step, last activity and latest commit from its own files, no GitHub call.
  const checkout = mkdtempSync(join(tmpdir(), "status-"));
  const usage = join(checkout, ".pendulum", "77", "usage-work-2026-12-11T05-30-00-000Z");
  mkdirSync(usage, { recursive: true });
  writeFileSync(join(usage, STAGE_RECORD), JSON.stringify(processRecord()));
  const command = "pnpm -s test test/release/concurrent.test.ts > $PENDULUM_STATE_DIR/c.log 2>&1";
  const stream = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command, run_in_background: true } }] }, timestamp: "2026-12-11T05:31:00.000Z" },
    { type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "tu1", description: command, task_type: "local_bash", written_at: "2026-12-11T05:31:00.000Z" },
    { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: command }], written_at: "2026-12-11T05:31:01.000Z" },
    { type: "result", subtype: "success", total_cost_usd: 1, written_at: "2026-12-11T05:32:00.000Z" },
  ];
  writeFileSync(join(usage, "events.jsonl"), `${stream.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const repo = join(checkout, ".pendulum", "77", "repo");
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_COMMITTER_DATE: "2026-12-11T05:40:00Z", GIT_AUTHOR_DATE: "2026-12-11T05:40:00Z" } }).trim();
  mkdirSync(repo);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "i5: done");
  const v = localStageStatus(checkout, 77, { now: Date.parse("2026-12-11T05:54:00Z") });
  assert.deepEqual(v, { issue: 77, stage: "work", running: true, pid: process.pid, release: null, started: Date.parse("2026-12-11T05:30:00Z"), now: "waiting on running tests: concurrent.test.ts · 23 min", lastActivity: Date.parse("2026-12-11T05:32:00Z"), commit: { sha: git("rev-parse", "--short", "HEAD"), at: Date.parse("2026-12-11T05:40:00Z"), subject: "i5: done" } });

  // Card writes GitHub held 11 minutes (one refused): the card is written again as soon as one lands, naming the span.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-11T05:30:00Z") });
  const bodies = [];
  let refuse = true;
  const writer = { write: async (b) => (bodies.push(b), { id: 1, created_at: "2026-12-11T05:30:00Z" }), patch: async (id, b) => (refuse ? Promise.reject(new Error("API rate limit exceeded")) : (bodies.push(b), id)), writeNow: () => ({ ok: true }) };
  const p = progressReporter(repoOf("acme/app"), 1019, { token: () => "t" }, { stage: "work", runId: "1", soFar: null, env: {}, writer });
  await p("harness claude (claude-opus-5-5) attempt 1", { step: "work", model: "claude-opus-5-5", attempt: 1 });
  await p.settled();
  await p("implement-split: i2 finished", { step: "note" });
  await p.settled();
  t.mock.timers.tick(11 * 60_000);
  refuse = false;
  await p("implement-split: i3 finished", { step: "note" });
  await p.settled();
  await p.settled();
  assert.equal(bodies.length, 3, "the first write, the one that landed after the hold, then one at once that names it");
  assert.notEqual(bodies[2], bodies[1]);
});

test("#1021: the lines a stage says between two waits go out in one card write, at its next wait or its end", async () => {
  const { goingQuiet } = await import("../scripts/lib/github.mjs");
  const writes = [];
  const writer = { write: async (b) => (writes.push(b), 7), patch: async (id, b) => (writes.push(b), id), writeNow: () => ({ ok: true }) };
  const p = progressReporter(repoOf("acme/app"), 962, { token: () => "t" }, { stage: "review", runId: "1", soFar: null, env: {}, writer });
  await p("reviewer", { step: "review" });
  await p.settled();
  // A pass's end, its next step and a record: nothing until the stage waits on GitHub, then one write.
  await p("answer pass: 1 comment(s)", { step: "answer" });
  await p("review-validation pass 1 (required checks)", { step: "validation" });
  await p.settled();
  const before = writes.length;
  await p("merge", { step: "merge" });
  await p("queued", { step: "merge" });
  assert.equal(writes.length, before);
  goingQuiet();
  await p.settled();
  assert.deepEqual([before, writes.length], [2, 3]);
});

test("#1021: lines a stage said and never wrote are written at once as its process exits, a crash included", async () => {
  const { flushCards } = await import("../scripts/lib/session.mjs");
  const now = [];
  const writer = { write: async () => 7, patch: async (id) => id, writeNow: (id) => (now.push(id), { ok: true }) };
  const p = progressReporter(repoOf("acme/app"), 963, { token: () => "t" }, { stage: "work", runId: "1", soFar: null, env: {}, writer });
  await p("planner", { step: "plan" });
  await p.settled();
  await p("integrate", { step: "integrate" });
  flushCards();
  flushCards();
  assert.deepEqual(now, [7]);
});

test("#1396: a stage a `resumed` record started says that record's cause on its card's Set up row", () => {
  const t0 = Date.parse("2026-07-22T03:41:00Z");
  const said = (step) => {
    const { card } = progressCard({ runId: "1", harness: "claude", stage: "work", issue: 7, started: t0, now: t0 + 60_000, lines: [[t0, "resumed", step], [t0 + 1_000, "setup", { step: "setup", span: true, end: t0 + 9_000 }]], zone: "America/Los_Angeles" });
    return Object.keys(RESUME_REASONS).filter((cause) => card.split(RESUME_REASONS[cause]).length > 1);
  };
  assert.deepEqual(RESUME_CAUSES.map((cause) => said({ step: "setup", resumeCause: cause })), [["commands"], ["launch"], ["unjudged"]]);
  assert.deepEqual([said({ step: "setup" }), said({ step: "setup", resumeCause: "toString" })], [[], []]);
});

test("#1518: a stage waiting on anything but an outside reviewer says its own reason", () => {
  const reason = "waiting for the required checks on faa525c after the review";
  const { card } = SHORT_STAGE("waiting", endStep({ issue: 1730, exit: "waiting", reason }));
  const lines = card.split("\n").filter((l) => l.startsWith(">"));
  assert.deepEqual(lines, ["> **What to do:** nothing; Pendulum goes on by itself.", ">", `> **Why:** ${reason}`]);
  // Two account labels wait on a person.
  const two = SHORT_STAGE("waiting", endStep({ issue: 1730, exit: "waiting", reason, event: "account-labels" }));
  assert.equal(two.card.split("\n").find((l) => l.startsWith("> **What to do:**")), "> **What to do:** remove one of the account labels; Pendulum goes on then.");
});
