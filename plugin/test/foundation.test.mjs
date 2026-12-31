// A PR's first review and the extra checks a trusted foundation label adds to its bug pass.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FOUNDATION_LABEL, foundationLabel } from "../scripts/lib/choice.mjs";
import { CHOICE_FIX, choiceGate, choiceTrusted, foundationTrusted } from "../scripts/lib/objective-trust.mjs";
import { reviewPost } from "../scripts/lib/handoff.mjs";
import { lastRecord, marker } from "../scripts/lib/logic.mjs";
import { besidePass, bugRequest, bugReview, reviewBudget } from "../scripts/review.mjs";
import { agentModel } from "../scripts/lib/checkout.mjs";
import { reviewPostFor } from "../scripts/local.mjs";
import { finishData } from "../scripts/lib/finish-card.mjs";
import { canKeepReview, reviewGuards } from "../scripts/lib/kept-review.mjs";
import { clearTurn, UsageLimitReached } from "../scripts/lib/harness.mjs";
import { NetworkDown } from "../scripts/lib/network.mjs";
import { BACKENDS } from "../scripts/lib/backend.mjs";

const repo = { owner: "acme", name: "app", full: "acme/app" };
const ENV = { GITHUB_REPOSITORY: "acme/app", PENDULUM_HARNESS: "claude", PENDULUM_MODEL: "claude-opus-5-5" };
const person = (login, id = 1) => ({ login, id, type: "User" });
const perms = { kirk: "admin", reader: "read" };
const timeline = (by, asked = []) => ({ labelers: async (_, n, names) => (asked.push(...names), Object.fromEntries(names.filter((l) => by[l]).map((l) => [l, { at: "2026-11-14T10:00:00Z", actor: by[l] }]))), permission: async (_, login) => perms[login] ?? null });

test("the foundation label is trusted as the choice labels are: only from a person who can push", async () => {
  assert.equal(foundationLabel([{ name: "pendulum:objective" }, { name: "Pendulum:Foundation" }]), "Pendulum:Foundation");
  assert.equal(foundationLabel(["pendulum:objective"]), null);
  const asked = [];
  const ok = await choiceTrusted(repo, 7, ["pendulum:objective", FOUNDATION_LABEL], {}, timeline({ [FOUNDATION_LABEL]: person("kirk") }, asked));
  assert.deepEqual([ok.ok, ok.foundation, ok.labels, ok.choice], [true, true, [], {}], "a foundation, no harness or model choice");
  assert.deepEqual(asked, [FOUNDATION_LABEL], "its labeler read from the timeline");
  const stranger = await choiceTrusted(repo, 7, [FOUNDATION_LABEL], {}, timeline({ [FOUNDATION_LABEL]: person("reader") }));
  assert.equal(stranger.ok, false);
  assert.match(stranger.reason, /^`pendulum:foundation` was applied by `reader`, who cannot push to acme\/app/);
  assert.equal(stranger.fix, CHOICE_FIX);
  assert.match((await choiceTrusted(repo, 7, [FOUNDATION_LABEL], {}, timeline({}))).reason, /who applied `pendulum:foundation` could not be read/);
  const none = await choiceTrusted(repo, 7, ["pendulum:objective"], {}, { labelers: async () => assert.fail("no label to vouch for: no timeline read") });
  assert.equal(none.foundation, false);
  // With a model label too: both are vouched for in one timeline read.
  const both = [];
  const mixed = await choiceTrusted(repo, 7, [FOUNDATION_LABEL, "pendulum:model:claude-sonnet-5-5"], {}, timeline({ [FOUNDATION_LABEL]: person("reader"), "pendulum:model:claude-sonnet-5-5": person("kirk") }, both));
  assert.deepEqual([mixed.ok, both], [false, ["pendulum:model:claude-sonnet-5-5", FOUNDATION_LABEL]]);
});

test("choiceGate hands the stage the foundation mark, or Blocks before any harness on an untrusted one", async () => {
  const applied = [];
  const gate = (by) => choiceGate({ repo, issue: 7, labels: ["pendulum:objective", FOUNDATION_LABEL], env: ENV, pr: { number: 9 }, notify: "boss", opts: {}, apply: async (_, e) => applied.push(e), stage: "review", gh: timeline(by) });
  const good = await gate({ [FOUNDATION_LABEL]: person("kirk") });
  assert.deepEqual([good.ok, good.foundation, good.inputs.harness, good.inputs.reviewerHarness, good.inputs.reviewerModel], [true, true, "claude", "codex", "gpt-6.3-astra"], "the repository's defaults (the reviewer on Codex, #1050), foundation on");
  assert.equal(applied.length, 0);
  const bad = await gate({ [FOUNDATION_LABEL]: person("reader") });
  assert.equal(bad.ok, false);
  assert.deepEqual([applied[0].exit, applied[0].cause, applied[0].stage, applied[0].fix], ["blocked", "setup", "review", CHOICE_FIX]);
});

const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
const brief = { issue: 7, issueTitle: "T", issueBody: "", prBody: "", diff, ruleBase: "a".repeat(40) };
const inputs = { reviewerHarness: "claude", reviewerModel: "claude-fable-5-2", reviewerEffort: "low" };
const prior = { id: 1, body: marker(7, "review"), author_association: "OWNER", user: person("kirk") };
const finding = { path: "src/new.ts", line: 2, entry: null, decision: null, body: "x" };
const review = { comments: [finding], acceptance: [{ entry: "A", met: true }] };
const money = (usd, records = [], floor = 0) => reviewBudget({ passCap: () => usd, records, floor });
const ask = (run, options) => bugReview({ run, budget: money(0), timeout: () => 60_000, ...options });

test("an unlabelled PR gets the bug pass despite a stranger's marker", () => {
  const request = bugRequest(brief, inputs, [{ ...prior, author_association: "NONE" }]);
  assert.equal(request?.agent, "bug-reviewer");
});

test("a foundation label cannot add a pass after an earlier Pendulum review", () => {
  assert.equal(bugRequest({ ...brief, foundation: true }, inputs, [prior]), null);
});

test("the bug prompt identifies the base commit the first pass reads", () => {
  assert.ok(bugRequest(brief, inputs).prompt.includes(brief.ruleBase));
});

test("safety-only leaves the bug request unchanged", () => {
  assert.equal(bugRequest({ ...brief, policy: "safety-only" }, inputs).prompt, bugRequest(brief, inputs).prompt);
});

test("a trusted label changes the instructions of the same call", () => {
  assert.notEqual(bugRequest({ ...brief, foundation: true }, inputs).prompt, bugRequest(brief, inputs).prompt);
});

test("Claude uses the bug model and effort even with another reviewer selected", () => {
  const { model, effort } = bugRequest(brief, inputs);
  assert.deepEqual([model, effort], ["claude-opus-5-6", "xhigh"]);
});

test("a checkout cannot overwrite Claude's bug model with the first pass's", () => {
  assert.equal(agentModel("bug-reviewer", { reviewer: inputs.reviewerModel }, "claude"), "claude-opus-5-6");
});

test("Codex takes the resolved reviewer settings without an agent flag", () => {
  const { model, effort, agent } = bugRequest(brief, { reviewerHarness: "codex", reviewerModel: "gpt-6.1-sol", reviewerEffort: "medium" });
  assert.deepEqual([model, effort, agent], ["gpt-6.1-sol", "medium", undefined]);
});

test("Copilot uses the bug agent with its reviewer's model and effort", () => {
  const { model, effort, agent } = bugRequest(brief, { reviewerHarness: "copilot", reviewerModel: "m", reviewerEffort: "high" });
  assert.deepEqual([model, effort, agent], ["m", "high", "bug-reviewer"]);
});

test("a kept bug pass checks its own settings independently of the first pass", () => {
  const request = bugRequest(brief, inputs);
  const guards = reviewGuards({ inputs: { ...inputs, reviewPolicy: "safety-only" }, issueData: { title: "T", body: "" }, decisions: [], read: { scope: {} } }, request, true);
  assert.deepEqual([guards.model, guards.effort, guards.policy, guards.fallback], [request.model, request.effort, null, null]);
});

test("a kept bug answer requires a comments list", () => {
  assert.equal(canKeepReview({ acceptance: [] }, null), false);
});

test("a bug pass without a usable answer reruns once", async () => {
  const result = await ask(async ({ label }) => ({ ok: true, label, structured: { acceptance: [] } }));
  assert.deepEqual(result.recs.map((r) => r.label), ["review-bug", "review-bug-retry"]);
  assert.equal(result.stop, "missed");
});

test("a bug pass can recover from a call error", async () => {
  let calls = 0;
  const result = await ask(async () => {
    if (!calls++) throw new Error("failed");
    return { ok: true, structured: { comments: [finding] } };
  });
  assert.deepEqual(result.review.comments, [finding]);
});

test("the bug pass does not retry a provider refusal", async () => {
  const result = await ask(async () => ({ ok: false, refusal: { status: 403 } }));
  assert.deepEqual([result.stop, result.recs.length], ["refused", 1]);
});

test("a quota refusal without a reset is a bug pass limit", async () => {
  const result = await ask(async () => ({ ok: false, refusal: { type: "insufficient_quota" } }));
  assert.equal(result.stop, "limit");
});

test("a usage limit ends only the bug pass", async () => {
  const limit = new UsageLimitReached({ harness: "claude", type: "usage_limit_reached", modelScoped: true }, { since: 0, label: "review-bug" });
  const result = await ask(async () => { throw limit; });
  assert.equal(result.stop, "limit");
});

test("a busy provider ends the bug pass without a retry", async () => {
  const result = await ask(async () => ({ ok: false, busy: { status: 503 } }));
  assert.deepEqual([result.stop, result.recs.length], ["outage", 1]);
});

test("a bug call cut by its cap never retries", async () => {
  const result = await ask(async () => ({ ok: false, budgetExceeded: true }));
  assert.deepEqual([result.stop, result.recs.length], ["cap", 1]);
});

test("a repeated crash is recorded as a bug pass error", async () => {
  const result = await ask(async () => ({ ok: false, signal: "SIGKILL" }));
  assert.equal(result.stop, "error");
});

test("a provider outage is a bug miss on the first call", async () => {
  const result = await ask(async () => ({ ok: false, providerOutage: { type: "server_error" } }));
  assert.deepEqual([result.stop, result.recs.length], ["outage", 1]);
});

test("too little time for a bug rerun is a time miss", async () => {
  let left = 60_000;
  const result = await ask(async () => { left = null; return { ok: false }; }, { timeout: () => left });
  assert.deepEqual([result.stop, result.recs.length], ["time", 1]);
});

test("the first call keeps two thirds while the bug pass runs beside it", () => {
  const budget = money(22.5);
  budget.reserve();
  assert.equal(budget.review(), 15);
});

test("a serial bug pass reserves a third of what the first pass left", () => {
  const records = [];
  const budget = money(12, records);
  records.push({ usd: 3 });
  budget.reserve();
  assert.equal(budget.bug(), 3);
});

test("a bug retry gets only what its first call left of the third", async () => {
  const budget = money(4.5);
  budget.reserve();
  const result = await ask(async ({ maxUsd }) => ({ ok: false, usd: Math.min(1, maxUsd), maxUsd }), { budget });
  assert.deepEqual(result.recs.map((r) => r.maxUsd), [1.5, 0.5]);
});

test("a retry below the harness floor records a cap miss", async () => {
  const budget = money(1.5, [], 0.3);
  budget.reserve();
  const result = await ask(async () => ({ ok: false, usd: 0.25 }), { budget });
  assert.deepEqual([result.stop, result.recs.length], ["cap", 1]);
});

test("booking bug spend does not subtract it again from a first-pass rerun", () => {
  const records = [];
  const budget = money(12, records);
  budget.reserve();
  records.push({ usd: 3 });
  budget.book({ usd: 1 });
  assert.equal(budget.review(), 5);
});

test("a first-pass rerun recovers the unused reservation when the bug pass ends", async () => {
  const records = [];
  const budget = money(12, records);
  const bug = besidePass(budget, async () => budget.book({ usd: 1 }));
  records.push({ usd: 3 });
  await bug.run;
  assert.equal(budget.review(), 8);
});

test("a third below the start floor skips the bug pass and leaves the full first call", () => {
  const budget = money(0.75, [], 0.3);
  assert.deepEqual([besidePass(budget, assert.fail), budget.review()], [null, 0.75]);
});

test("an outage opening the bug lane resolves as a miss", async () => {
  const pass = besidePass(money(12), () => { throw new NetworkDown({ origin: "https://provider.test", code: "EAI_AGAIN", since: 0 }); });
  assert.equal((await pass.run).stop, "outage");
});

test("ending the stage stops and joins the bug pass", async () => {
  let stopped = false;
  const pass = besidePass(money(12), (signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve((stopped = true)))));
  await pass.end();
  assert.equal(stopped, true);
});

test("#906 harness starts take turns at the pre-start clear, and runs overlap only where the backend keeps each apart", async () => {
  const order = [];
  let release;
  const first = clearTurn(() => new Promise((r) => (release = r)).then(() => order.push("first done")));
  const second = clearTurn(() => order.push("second starts"));
  await new Promise((r) => setImmediate(r));
  release();
  await Promise.all([first, second]);
  assert.deepEqual([order, BACKENDS.actions.sandbox.apart, BACKENDS.local.sandbox.apart], [["first done", "second starts"], false, true]);
});

test("a session trusts a foundation label only from a writer", async () => {
  assert.deepEqual(await foundationTrusted(repo, 7, ["pendulum:objective"], {}, { labelers: async () => assert.fail("no label: no timeline read") }), { ok: true, foundation: false });
  assert.deepEqual(await foundationTrusted(repo, 7, [FOUNDATION_LABEL, "pendulum:model:x"], {}, timeline({ [FOUNDATION_LABEL]: person("kirk") })), { ok: true, foundation: true }, "only the foundation label is vouched for");
  const refused = await foundationTrusted(repo, 7, [FOUNDATION_LABEL], {}, timeline({ [FOUNDATION_LABEL]: person("reader") }));
  assert.deepEqual([refused.ok, refused.fix], [false, CHOICE_FIX]);
});

test("a session on an unlabelled PR posts both passes with one review marker", () => {
  const text = JSON.stringify({ ...review, bug: { comments: [{ ...finding, body: "y" }] } });
  const post = reviewPostFor({ issue: 7, text, file: "f.json", diff, entries: [{ id: "A" }] });
  assert.deepEqual(post.body.split("\n").slice(0, 2), [marker(7, "review"), marker(7, "bug")]);
  assert.equal(post.comments.length, 2);
});

test("a session can post its first review without a bug answer", () => {
  const post = reviewPostFor({ issue: 7, text: JSON.stringify(review), file: "f.json", diff, entries: [] });
  assert.equal(lastRecord(post.body, "bug-miss")?.reason, "missing");
});

test("post-review refuses a bug pass on later commits", () => {
  const text = JSON.stringify({ ...review, bug: { comments: [] } });
  assert.throws(() => reviewPostFor({ issue: 7, text, file: "f.json", diff, entries: [], reviews: [prior] }));
});

test("the bug pass cannot post alone", () => {
  assert.throws(() => reviewPost({ issue: 7, review: null, bug: { comments: [] }, diff }));
});

test("the foundation marker identifies extra checks in the bug pass", () => {
  const post = reviewPost({ issue: 7, review, bug: { comments: [] }, foundation: true, diff });
  assert.equal(post.body.split("\n")[2], marker(7, "foundation"));
});

test("a bug miss preserves the first review and records the reason", () => {
  const post = reviewPost({ issue: 7, review, bug: { miss: "cap" }, diff });
  assert.deepEqual([post.comments.length, lastRecord(post.body, "bug-miss")], [1, { reason: "cap" }]);
});

test("the finish card takes the bug miss from the PR's own review", () => {
  const pr = { number: 8, merged_at: "2026-12-18T12:00:00Z" };
  const { body } = reviewPost({ issue: 7, review, bug: { miss: "time" }, diff });
  const card = finishData({ repo: repo.full, issue: { number: 7 }, mine: () => true, pulls: [{ pr, reviews: [{ body }] }] });
  assert.deepEqual(card.bugMisses, [{ pr: 8, reason: "time" }]);
});
