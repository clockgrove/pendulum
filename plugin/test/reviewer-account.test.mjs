// A review's reviewer on its own harness (#1077): its sessions, quota reading, usage limits, account and CLI version
// follow the reviewer, not the work harness's account. GitHub's data is given through the readers' own seams.
import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readUsageDir, emptySource } from "../scripts/lib/context-report.mjs";
import { recordsOf, reviewerSilent, saveTranscript, servedSilent, stageThreads, writeUsage } from "../scripts/lib/session.mjs";
import { copilotRan } from "../scripts/lib/usage.mjs";
import { LIMIT, limitMoves } from "../scripts/lib/harness.mjs";
import { harnessLimits } from "../scripts/lib/route-holds.mjs";
import { REVIEWER_ACCOUNT_ENV, reviewerStageEnv } from "../scripts/lib/choice.mjs";
import { routeInputs, routeStageAccount } from "../scripts/lib/accounts.mjs";
import { stageAccount } from "../scripts/objective-account.mjs";
import { accountHolds } from "../scripts/lib/holds.mjs";
import { Local } from "../scripts/local.mjs";

const line = (o) => JSON.stringify(o);
const THREAD = "01a26847-6bf7-72d1-a4a3-f0ed8cd824a9";
const CLAUDE = "5f0c1c2e-1b7a-4d55-9a1e-3c0c7a1d2b44";
/** A Codex fix pass's rollout (the work harness), one call. */
const rollout = [
  line({ timestamp: "2026-12-11T10:00:00Z", type: "session_meta", payload: { id: THREAD, source: "exec" } }),
  line({ timestamp: "2026-12-11T10:00:00Z", type: "turn_context", payload: { model: "gpt-6.1-sol" } }),
  line({ timestamp: "2026-12-11T10:00:02Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 30_000, output_tokens: 100 }, last_token_usage: { input_tokens: 30_000, cached_input_tokens: 10_000, output_tokens: 100, reasoning_output_tokens: 0 } } } }),
].join("\n");
/** The reviewer's Claude Code session, one call. */
const transcript = line({ type: "assistant", sessionId: CLAUDE, timestamp: "2026-12-11T11:00:00Z", message: { id: "m1", model: "claude-opus-5-5", usage: { input_tokens: 10, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0, output_tokens: 200 }, content: [{ type: "text", text: "findings" }] } });

const reset = Date.now() + 3_600_000;
const codexQuota = { harness: "codex", windows: { "codex/primary": { used: 0.4, resetsAt: reset } } };
const claudeQuota = { harness: "claude", windows: { seven_day: { used: 0.75, resetsAt: reset } } };
const fix = { harness: "codex", model: "gpt-6.1-sol", usd: 0.05, tokens: { input: 30_000, output: 100, cached: 10_000, written: null }, sessionId: THREAD, label: "validation-fix-1", quota: codexQuota };
const review = { harness: "claude", model: "claude-opus-5-5", usd: 0.2, tokens: { input: 20_010, output: 200, cached: 20_000, written: 0 }, sessionId: CLAUDE, label: "review", quota: claudeQuota };

const bug = { ...review, label: "review-bug", model: "claude-opus-5-6", effort: "xhigh" };
const ran = { reviewer: "claude-fable-5-2", reviewerEffort: "low" };

test("the first pass gets review credit even when the bug call is booked first", () => {
  const first = { ...review, model: ran.reviewer, effort: ran.reviewerEffort };
  const usage = writeUsage(mkdtempSync(join(tmpdir(), "credit-")), { harness: "claude", ran, records: [bug, first] });
  assert.deepEqual([usage.model, usage.ran.reviewer, usage.ran.reviewerEffort], [first.model, first.model, first.effort]);
});

test("Copilot takes its reviewer from the first pass's model events", () => {
  const records = [{ label: "review-bug", agentModels: { main: ["other"] } }, { label: "review", agentModels: { main: ["primary"] } }];
  assert.equal(copilotRan(records).reviewer, "primary");
});

test("a kept first review keeps its credit when only the bug pass runs", () => {
  const usage = writeUsage(mkdtempSync(join(tmpdir(), "kept-")), { harness: "claude", ran, records: [bug], reentry: { keptReview: { review: "earlier" } } });
  assert.equal(usage.ran.reviewer, ran.reviewer);
});

test("a Block elsewhere cannot turn a bug model's refusal into an account hold", () => {
  const refusal = { harness: "claude", type: "usage_limit_reached", modelScoped: true };
  const records = [{ ...bug, label: "review-bug-retry", refusal, ok: false }];
  const usage = writeUsage(mkdtempSync(join(tmpdir(), "hold-")), { harness: "claude", records, exit: "blocked" });
  assert.equal(usage.limitRefused, undefined);
});

test("#1077 a reviewer on its own harness: its session is saved from its own login beside the work's, and the context report reads each with its own harness", () => {
  const root = mkdtempSync(join(tmpdir(), "reviewer-sess-"));
  const saved = { CODEX_HOME: process.env.CODEX_HOME };
  process.env.CODEX_HOME = join(root, "codex");
  try {
    const codexRel = join("2026", "12", "11", `rollout-2026-12-11T10-00-00-${THREAD}.jsonl`);
    mkdirSync(join(root, "codex", "sessions", "2026", "12", "11"), { recursive: true });
    writeFileSync(join(root, "codex", "sessions", codexRel), rollout);
    // The reviewer's login folder, as local mode hands it over (choice.mjs reviewerStageEnv): another root.
    const reviewerEnv = { CLAUDE_CONFIG_DIR: join(root, "claude-reviewer") };
    mkdirSync(join(root, "claude-reviewer", "projects", "-c"), { recursive: true });
    writeFileSync(join(root, "claude-reviewer", "projects", "-c", `${CLAUDE}.jsonl`), `${transcript}\n`);
    const records = [fix, review];
    // Each harness's runs apart: the reviewer's session is never looked for under the work harness's root.
    assert.deepEqual([stageThreads(recordsOf(records, "codex")), stageThreads(recordsOf(records, "claude"))], [[THREAD], [CLAUDE]]);
    const usageDir = join(root, "ws", "usage-review-2026-12-11T10-00-00-000Z");
    mkdirSync(usageDir, { recursive: true });
    const session = saveTranscript({ harness: "codex", sessionId: THREAD, also: stageThreads(recordsOf(records, "codex")), usageDir, checkout: "/c", reviewer: { harness: "claude", env: reviewerEnv, also: stageThreads(recordsOf(records, "claude")) } });
    assert.deepEqual(session, { harness: "codex", id: THREAD, files: [codexRel], checkout: "/c", others: [{ id: CLAUDE, files: [join("-c", `${CLAUDE}.jsonl`)], harness: "claude" }] });
    writeUsage(usageDir, { harness: "codex", model: "claude-opus-5-5", records, passes: 1, exit: "delivered", reason: null, credentialBasis: "test", session, reviewer: { harness: "claude", account: "claude-2", harnessVersion: "2.1.346 (Claude Code)" } });
    const into = { sessions: [], source: emptySource() };
    readUsageDir(usageDir, "usage-review-1", {}, into, { stage: "review" });
    assert.deepEqual(into.sessions.map((s) => [s.harness, s.calls.length]).sort(), [["claude", 1], ["codex", 1]]);
    assert.equal(into.source.unreadable.length, 0);
    // What Claude Code reported is the reviewer's dollars alone, not the Codex fix pass's in the stage's `usd`.
    assert.deepEqual([into.source.reported.claudeUsd, into.source.reported.claudeRecords], [0.2, 1]);
  } finally {
    if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved.CODEX_HOME;
  }
});

test("#1077 the usage record keeps each harness's quota reading apart and names the reviewer's account, CLI version and served passes", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "reviewer-usage-")), "u");
  const usage = writeUsage(dir, { harness: "codex", model: null, records: [fix, review], passes: 1, exit: "delivered", reason: null, credentialBasis: "test", reviewer: { harness: "claude", account: "claude-2", harnessVersion: "2.1.346 (Claude Code)", billing: "subscription" } });
  assert.deepEqual(usage.quota, codexQuota, "the work account's reading is the work harness's alone");
  assert.deepEqual(usage.reviewer, { harness: "claude", account: "claude-2", harnessVersion: "2.1.346 (Claude Code)", billing: "subscription", usd: 0.2, quota: claudeQuota, servedPasses: 1 });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).reviewer, usage.reviewer);
  // The reviewer's served passes are no reading of the work account's.
  const quiet = writeUsage(dir, { harness: "codex", model: null, records: [{ ...fix, quota: undefined, tokens: { input: 1, output: 0, cached: 0 } }, { ...review, quota: undefined }], passes: 1, exit: "delivered", reason: null, credentialBasis: "test", reviewer: { harness: "claude", account: "claude-2" } });
  assert.deepEqual([servedSilent(quiet), reviewerSilent(quiet)], [false, true]);
  // A usage limit the reviewer met is no limit of the work account's: its served pass still reads as silent.
  assert.equal(servedSilent({ ...quiet, servedPasses: 2, reviewer: { ...quiet.reviewer, servedPasses: 1 }, usageLimit: { harness: "claude" } }), true);
  assert.equal(servedSilent({ ...quiet, servedPasses: 2, reviewer: { ...quiet.reviewer, servedPasses: 1 }, usageLimit: { harness: "codex" } }), false);
  // No reviewer of its own: one reading, as before.
  assert.equal(writeUsage(dir, { harness: "codex", model: null, records: [fix], passes: 1, exit: "delivered", reason: null, credentialBasis: "test" }).reviewer, undefined);
});

test("#1077 each refusal goes to the account of the harness it names: holds, moves, guesses and readings", async () => {
  const seen = [];
  const route = (who) => ({
    elsewhere: async (r) => (seen.push([who, "elsewhere", r.harness ?? null]), who === "reviewer"),
    limit: async (e) => (seen.push([who, "limit", e.refusal?.harness ?? null]), { note: who }),
    hold: async (r) => void seen.push([who, "hold", r.harness]),
    spent: async (r) => void seen.push([who, "spent", r.harness]),
    reading: async (q) => (seen.push([who, "reading", q.harness]), q.harness),
  });
  const limits = harnessLimits({ harness: "codex", work: route("work"), reviewerHarness: "claude", reviewer: route("reviewer") });
  assert.deepEqual([await limits.elsewhere({ harness: "claude" }), await limits.elsewhere({ harness: "codex" }), await limits.elsewhere({ harness: "copilot" })], [true, false, false]);
  assert.deepEqual(await limits.limit({ refusal: { harness: "claude" } }), { note: "reviewer" });
  assert.deepEqual(await limits.limit({ refusal: {} }), { note: "work" }, "a refusal naming no harness is the stage's own");
  await limits.hold({ harness: "claude" });
  await limits.spent({ harness: "codex" });
  assert.equal(await limits.reading(claudeQuota), "claude");
  assert.deepEqual(seen, [
    ["reviewer", "elsewhere", "claude"],
    ["work", "elsewhere", "codex"],
    ["reviewer", "limit", "claude"],
    ["work", "limit", null],
    ["reviewer", "hold", "claude"],
    ["work", "spent", "codex"],
    ["reviewer", "reading", "claude"],
  ]);
  // Only the reviewer's account on a route: the work harness's refusals write nothing.
  const only = harnessLimits({ harness: "codex", reviewerHarness: "claude", reviewer: route("reviewer") });
  assert.deepEqual([await only.elsewhere({ harness: "codex" }), await only.limit({ refusal: { harness: "codex" } })], [false, {}]);
  assert.equal(harnessLimits({ harness: "codex", reviewerHarness: "claude" }), null);
  // A no-reset limit ends the stage at once where that harness's account was chosen automatically.
  const before = LIMIT.moves;
  try {
    LIMIT.moves = (r) => (!r?.harness || r.harness === "codex" ? false : r.harness === "claude");
    assert.deepEqual([limitMoves({ harness: "codex" }), limitMoves({ harness: "claude" }), limitMoves({})], [false, true, false]);
  } finally {
    LIMIT.moves = before;
  }
});

test("#1077 local mode: the reviewer's served pass, reading and no-reset guess are kept for its own account, never the work's", () => {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "reviewer-holds-"))), "holds");
  const holds = accountHolds({ dir });
  const loop = Object.assign(Object.create(Local.prototype), { holds, auto: true, guessSteps: () => [3_600_000] });
  const reviewer = { harness: "claude", account: { name: "claude-2", harness: "claude", declared: true } };
  const hold = { key: "claude-2", shared: true };
  const started = Date.now() - 60_000;
  loop.reviewerHolds(9, reviewer, hold, { exit: "delivered", reviewer: { harness: "claude", quota: claudeQuota, servedPasses: 1 } }, started);
  assert.equal(holds.left("claude-2", Date.now()), 0.25, "the reviewer's reading, on its account");
  assert.equal(holds.left("codex", Date.now()), null);
  loop.reviewerHolds(9, reviewer, hold, { exit: "blocked", limitRefused: { harness: "claude" }, reviewer: { harness: "claude", servedPasses: 0 } }, started);
  assert.ok(holds.avoidUntil("claude-2", Date.now()) > Date.now(), "a no-reset limit of the reviewer's harness: its account is passed over a while");
  assert.equal(holds.avoidUntil("codex", Date.now()), null);
});

test("#1077 GitHub Actions: the review job's account step picks the reviewer's account, and its calls read that account's step input alone", async () => {
  const REPO = { owner: "acme", name: "app", full: "acme/app" };
  const accounts = JSON.stringify({ codex: ["codex", "codex-2"], claude: ["claude", "claude-2"] });
  const read = (labels) => ({ issue: async () => ({ number: 8, labels: labels.map((name) => ({ name })) }), kept: async () => null });
  const pick = (labels, more = {}) => stageAccount({ repo: REPO, issue: "8", harness: "codex", accounts, rendered: accounts, opts: { token: "t" }, read: read(labels), ...more });
  // A label puts the reviewer on Claude: the review job's step picks a Claude account too; a work job's step does not.
  const labelled = ["pendulum:objective", "pendulum:reviewer-harness:claude"];
  assert.deepEqual((await pick(labelled, { review: true })).reviewer, { account: "claude", harness: "claude" });
  assert.equal((await pick(labelled)).reviewer, undefined);
  // The repository's reviewer_harness setting does the same; the reviewer on the work's harness gets none.
  assert.deepEqual((await pick(["pendulum:objective"], { review: true, setting: "claude" })).reviewer, { account: "claude", harness: "claude" });
  assert.equal((await pick(["pendulum:objective"], { review: true, setting: "codex" })).reviewer, undefined);
  // Pendulum's default reviewer harness gets no account here: it gives way on these routes.
  assert.equal((await pick(["pendulum:objective"], { review: true })).reviewer, undefined);
  // The stage: the reviewer's env runs on its account, so its credential is that account's step input, never the work account's.
  const env = { GITHUB_ACTIONS: "true", PENDULUM_ACCOUNTS: accounts, PENDULUM_STAGE_ACCOUNT: "codex-2", [REVIEWER_ACCOUNT_ENV]: "claude-2", PENDULUM_INPUT_CODEX_API_KEY: "fake-codex-2", PENDULUM_INPUT_CLAUDE_CODE_OAUTH_TOKEN: "fake-claude-2-plan", CLAUDE_CODE_OAUTH_TOKEN: "fake-default-claude" };
  const reviewerEnv = reviewerStageEnv(env);
  assert.deepEqual([routeStageAccount(env), routeStageAccount(reviewerEnv), reviewerEnv[REVIEWER_ACCOUNT_ENV]], ["codex-2", "claude-2", undefined]);
  assert.equal(routeInputs({ claudeCodeOauthToken: "fake-default-claude" }, reviewerEnv).claudeCodeOauthToken, "fake-claude-2-plan");
});
