// #1050: a review stage's reviewer calls on their own harness (by default Codex), its fix and answer passes on the work's.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEWER_HARNESS_DEFAULT, REVIEWER_STAGE_ENV, chosenInputs, choiceOf, preparedHarnesses, ranWith, reviewerHarnessOf, reviewerOverlay, reviewerStageEnv, routeProblem } from "../scripts/lib/choice.mjs";
import { choiceGate } from "../scripts/lib/objective-trust.mjs";
import { installReviewer } from "../scripts/objective-harness.mjs";
import { meterPass, scrubbedEnv, setStageBilling, subscriptionCredential } from "../scripts/lib/harness.mjs";
import { routeLimits } from "../scripts/lib/route-holds.mjs";
import { defaultsCheck, reviewerCredentialChecks } from "../scripts/doctor.mjs";
import { MODEL_DEFAULTS, resolveInputs } from "../scripts/lib/inputs.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessCell } from "../../bench/lib/objective.mjs";
import { stageModels } from "../scripts/local.mjs";

const repo = { owner: "acme", name: "app", full: "acme/app" };
const ENV = { GITHUB_REPOSITORY: "acme/app", PENDULUM_HARNESS: "claude" };
const reviewer = (i) => ({ harness: i.harness, reviewerHarness: i.reviewerHarness, reviewerFrom: i.reviewerFrom, reviewerModel: i.reviewerModel, reviewerEffort: i.reviewerEffort, workReviewerModel: i.workReviewerModel });

test("#1050 reviewerHarnessOf: a label, else the repository's setting, else Codex where it can run, else the work's harness", () => {
  const never = () => assert.fail("a label or a setting is never weighed against the route");
  assert.equal(REVIEWER_HARNESS_DEFAULT, "codex");
  assert.deepEqual([reviewerHarnessOf({ label: "copilot", setting: "codex", workHarness: "claude", ready: never })].map((r) => [r.harness, r.from]), [["copilot", "label"]]);
  assert.deepEqual([reviewerHarnessOf({ setting: "claude", workHarness: "codex", ready: never })].map((r) => [r.harness, r.from]), [["claude", "setting"]]);
  const split = reviewerHarnessOf({ workHarness: "claude", ready: (h) => h === "codex" });
  assert.deepEqual([split.harness, split.from, split.note], ["codex", "default", ""]);
  const back = reviewerHarnessOf({ workHarness: "claude", ready: () => false });
  assert.deepEqual([back.harness, back.from, !!back.note], ["claude", "work", true], "the default gives way, and the log says so");
  assert.deepEqual([reviewerHarnessOf({ workHarness: "codex", ready: never }).harness], ["codex"], "Codex work: no split to weigh");
});

test("#1700 an Opus reviewer runs at the fallback reviewer's effort however it is chosen; reviewer_effort wins, and the harness is picked as before", () => {
  const run = (env, choice, ready = () => true) => {
    const { inputs: i } = chosenInputs({ env: { ...ENV, ...env }, choice, ready });
    return [i.reviewerHarness, i.reviewerModel, i.reviewerEffort];
  };
  assert.deepEqual(run({ PENDULUM_HARNESS: "codex" }, { reviewer_harness: "claude", reviewer_model: "claude-opus-5-6" }), ["claude", "claude-opus-5-6", "xhigh"], "labels, on another harness than the work's");
  assert.deepEqual(run({}, { reviewer_harness: "claude", reviewer_model: "claude-opus-5-5" }), ["claude", "claude-opus-5-5", "xhigh"], "another Opus");
  assert.deepEqual(run({ PENDULUM_REVIEWER_MODEL: "opus" }, {}), ["claude", "opus", "xhigh"], "the repository's reviewer_model");
  assert.deepEqual(run({ PENDULUM_REVIEWER_MODEL: "claude-opus-5-6", PENDULUM_REVIEWER_EFFORT: "high" }, {}), ["claude", "claude-opus-5-6", "high"], "the owner's effort");
  assert.equal(resolveInputs({ env: { ...ENV, PENDULUM_REVIEWER_MODEL: "claude-opus-5-6" } }).reviewerEffort, "xhigh");
  assert.deepEqual(run({}, {}), ["codex", "gpt-6.3-astra", "high"]);
  assert.deepEqual(run({}, {}, () => false), ["claude", "claude-fable-5-2", ""], "Fable keeps the CLI's default");
});

test("#1050 chosenInputs: the reviewer's model, effort and fallback are its own harness's; the work's reviewer model is kept for the decision calls", () => {
  const split = chosenInputs({ env: ENV, ready: () => true });
  assert.deepEqual(reviewer(split.inputs), { harness: "claude", reviewerHarness: "codex", reviewerFrom: "default", reviewerModel: "gpt-6.3-astra", reviewerEffort: "high", workReviewerModel: "claude-fable-5-2" });
  assert.equal(split.inputs.reviewerFallback, null, "Codex has no fallback reviewer");
  assert.equal(split.inputs.model, MODEL_DEFAULTS.claude.model, "the fix and answer passes keep the work harness's model");
  const back = chosenInputs({ env: ENV, ready: () => false });
  assert.deepEqual(reviewer(back.inputs), { harness: "claude", reviewerHarness: "claude", reviewerFrom: "work", reviewerModel: "claude-fable-5-2", reviewerEffort: "", workReviewerModel: "claude-fable-5-2" });
  assert.equal(back.inputs.reviewerFallback.model, MODEL_DEFAULTS.claude.reviewer_fallback);
  // A stage that runs no reviewer: the work harness's reviewer, the reviewer's own choice still checked.
  assert.deepEqual(reviewer(chosenInputs({ env: ENV, reviewing: false }).inputs), { harness: "claude", reviewerHarness: "claude", reviewerFrom: "work", reviewerModel: "claude-fable-5-2", reviewerEffort: "", workReviewerModel: "claude-fable-5-2" });
  // A reviewer model label on a named reviewer harness is checked against that harness, not the work's.
  const named = chosenInputs({ env: ENV, choice: { reviewer_model: "claude-fable-5-2", reviewer_harness: "codex" } });
  assert.equal(named.ok, false);
  assert.equal(chosenInputs({ env: ENV, choice: { reviewer_model: "claude-fable-5-2", reviewer_harness: "codex" }, reviewing: false }).ok, false, "the work stage Blocks on it too, before any spend");
  const onClaude = chosenInputs({ env: ENV, choice: { reviewer_model: "claude-fable-5-2", reviewer_harness: "claude" } });
  assert.deepEqual([onClaude.ok, onClaude.inputs.reviewerHarness, onClaude.inputs.reviewerModel], [true, "claude", "claude-fable-5-2"]);
  assert.equal(chosenInputs({ env: { ...ENV, PENDULUM_REVIEWER_HARNESS: "gemini" } }).ok, false, "a setting naming no harness Pendulum runs");
});

test("#1050 choiceOf reads the reviewer harness label; two of them or an unknown harness refuse", () => {
  assert.deepEqual(choiceOf(["pendulum:reviewer-harness:Codex"]).choice, { reviewer_harness: "codex" });
  assert.equal(choiceOf(["pendulum:reviewer-harness:codex", "pendulum:reviewer-harness:claude"]).ok, false);
  assert.equal(choiceOf(["pendulum:reviewer-harness:gemini"]).ok, false);
});

test("#1050 routeProblem: a review stage needs both its harnesses prepared; a work stage its own", () => {
  assert.deepEqual(preparedHarnesses(" Claude , codex,claude"), ["claude", "codex"]);
  assert.equal(routeProblem("claude,codex", "claude", "codex"), null);
  assert.equal(routeProblem("claude", "claude"), null);
  assert.equal(routeProblem("", "claude", "codex"), null, "a route that prepares every harness alike");
  assert.notEqual(routeProblem("claude", "claude", "codex"), null);
  assert.notEqual(routeProblem("claude,codex", "copilot", "codex"), null);
});

test("#1050 choiceGate: the default reviewer harness only where the route prepared it; a label naming one it did not Blocks", async () => {
  const gate = async (prepared, labels = ["pendulum:objective"], gh = {}) => {
    const applied = [];
    const g = await choiceGate({ repo, issue: 7, labels, env: { ...ENV, PENDULUM_STAGE_HARNESS: prepared }, pr: null, notify: "boss", opts: {}, apply: async (_, e) => applied.push(e), stage: "review", gh });
    return { g, applied };
  };
  assert.equal((await gate("claude,codex")).g.inputs.reviewerHarness, "codex");
  const back = await gate("claude");
  assert.deepEqual([back.g.ok, back.g.inputs.reviewerHarness, back.g.inputs.reviewerFrom], [true, "claude", "work"]);
  const by = { labelers: async (_, __, names) => Object.fromEntries(names.map((l) => [l, { at: "2026-12-11T10:00:00Z", actor: { login: "kirk", id: 1, type: "User" } }])), permission: async () => "admin" };
  const named = await gate("claude", ["pendulum:objective", "pendulum:reviewer-harness:codex"], by);
  assert.equal(named.g.ok, false);
  assert.deepEqual([named.applied[0].exit, named.applied[0].cause], ["blocked", "setup"]);
  // The work stage never weighs the reviewer against its route.
  const work = await choiceGate({ repo, issue: 7, labels: ["pendulum:objective"], env: { ...ENV, PENDULUM_STAGE_HARNESS: "claude" }, pr: null, notify: "boss", opts: {}, apply: async () => assert.fail("no Block"), stage: "work", gh: {} });
  assert.equal(work.ok, true);
});

test("#1050 the Action installs the reviewer's harness from the label, the setting, or Codex where a subscription login reached the job", () => {
  const creds = (codex) => ({ PENDULUM_STAGE_SUBSCRIPTIONS: `claude=true,codex=${codex},copilot=false` });
  assert.deepEqual([installReviewer({ work: "claude", env: creds(true) })].map((r) => [r.harness, r.from]), [["codex", "default"]]);
  assert.deepEqual([installReviewer({ work: "claude", env: creds(false) })].map((r) => [r.harness, r.from]), [["claude", "work"]]);
  assert.deepEqual([installReviewer({ work: "claude", label: "Copilot", env: creds(false) })].map((r) => [r.harness, r.from]), [["copilot", "label"]]);
  // with: over the repository variable over the env block, each only when it names a harness.
  const set = { ...creds(false), PENDULUM_INPUT_REVIEWER_HARNESS: "", PENDULUM_VARIABLE_REVIEWER_HARNESS: "nope", PENDULUM_REVIEWER_HARNESS: "copilot" };
  assert.deepEqual([installReviewer({ work: "claude", env: set })].map((r) => [r.harness, r.from]), [["copilot", "setting"]]);
  assert.equal(installReviewer({ work: "claude", env: { ...set, PENDULUM_VARIABLE_REVIEWER_HARNESS: "codex" } }).harness, "codex");
});

test("#1050 local mode hands the reviewer's own setup over as an overlay no child gets", () => {
  const stage = { PATH: "/bin", CLAUDE_CONFIG_DIR: "/h/.claude-a", PENDULUM_LOCAL_SANDBOX: "{\"a\":1}", PENDULUM_STAGE_HARNESS: "claude" };
  const mine = { PATH: "/bin", CODEX_HOME: "/h/.codex-b", PENDULUM_LOCAL_SANDBOX: "{\"b\":2}", PENDULUM_STAGE_HARNESS: "codex" };
  const overlay = reviewerOverlay(stage, mine);
  assert.deepEqual(overlay, { set: { CODEX_HOME: "/h/.codex-b", PENDULUM_LOCAL_SANDBOX: "{\"b\":2}" }, unset: ["CLAUDE_CONFIG_DIR"] });
  const env = { ...stage, [REVIEWER_STAGE_ENV]: JSON.stringify(overlay) };
  const on = reviewerStageEnv(env);
  assert.deepEqual([on.CODEX_HOME, on.CLAUDE_CONFIG_DIR, on.PENDULUM_LOCAL_SANDBOX, on.PATH, REVIEWER_STAGE_ENV in on], ["/h/.codex-b", undefined, "{\"b\":2}", "/bin", false]);
  // A child's env made from the stage's: the overlay comes from the stage's own env, and never reaches the child.
  const child = scrubbedEnv(env);
  assert.equal(REVIEWER_STAGE_ENV in child, false);
  assert.equal(reviewerStageEnv(child, env).CODEX_HOME, "/h/.codex-b");
  assert.deepEqual(reviewerStageEnv({ A: "1" }), { A: "1" }, "no overlay (a runner): the env as it is");
  // The work account's quota is ranked on what the work harness runs in the review stage.
  assert.deepEqual(stageModels(chosenInputs({ env: ENV, ready: () => true }).inputs, "review"), ["claude-fable-5-2", MODEL_DEFAULTS.claude.reviewer_fallback]);
});

test("#1050 each harness's passes are billed by their own credential", () => {
  setStageBilling("subscription");
  setStageBilling("api", "codex");
  const work = { harness: "claude", usd: 1 };
  const review = { harness: "codex", usd: 2 };
  meterPass({ harness: "claude" }).end(work);
  meterPass({ harness: "codex" }).end(review);
  assert.deepEqual([work.billing, review.billing], ["subscription", "api"]);
});

test("#1050 what ran names the reviewer's harness where it is not the work's", () => {
  const split = chosenInputs({ env: ENV, ready: () => true }).inputs;
  assert.equal(ranWith(split).reviewerHarness, "codex");
  assert.equal("reviewerHarness" in ranWith(chosenInputs({ env: ENV, ready: () => false }).inputs), false);
  const cell = (reviewerHarness) => harnessCell({ harness: "claude", models: { worker: "claude-opus-5-5", reviewer: "gpt-6.3-astra", reviewerHarness } });
  assert.notEqual(cell("codex"), cell(null));
  assert.equal(cell("claude"), cell(null), "the work's own harness is not named twice");
});

test("#1050 Pendulum's default reviewer runs only on a subscription login, never moving spend onto an API key; a named one on any", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  const login = (mode) => {
    const dir = mkdtempSync(join(home, "c-"));
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ auth_mode: mode, tokens: { access_token: "x" } }));
    return dir;
  };
  // Codex: its ChatGPT login is a subscription; an API key, a gateway key, an API-key login or no login is not.
  assert.equal(subscriptionCredential("codex", { CODEX_HOME: login("chatgpt") }, home), true);
  assert.equal(subscriptionCredential("codex", { CODEX_HOME: login("apikey") }, home), false);
  assert.equal(subscriptionCredential("codex", { CODEX_HOME: login("chatgpt"), CODEX_API_KEY: "sk-test" }, home), false, "a key in the env is what the CLI runs on");
  assert.equal(subscriptionCredential("codex", { PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY: "vck-test" }, home), false);
  assert.equal(subscriptionCredential("codex", {}, home), false);
  // Claude: its plan token is a subscription; an API key is not. Copilot's credits are not.
  assert.equal(subscriptionCredential("claude", { CLAUDE_CODE_OAUTH_TOKEN: "t" }), true);
  assert.equal(subscriptionCredential("claude", { ANTHROPIC_API_KEY: "k" }), false);
  assert.equal(subscriptionCredential("copilot", { COPILOT_GITHUB_TOKEN: "t" }), false);
  // Actions: no Codex subscription login reaches a job, so the default stays on the work harness; a label still moves it.
  const actions = { PENDULUM_STAGE_SUBSCRIPTIONS: "claude=true,codex=false,copilot=false", PENDULUM_INPUT_CODEX_API_KEY: "sk-test" };
  assert.deepEqual([installReviewer({ work: "claude", env: actions })].map((r) => [r.harness, r.from]), [["claude", "work"]]);
  assert.equal(installReviewer({ work: "claude", label: "codex", env: actions }).harness, "codex");
  assert.equal(installReviewer({ work: "claude", env: { ...actions, PENDULUM_REVIEWER_HARNESS: "codex" } }).harness, "codex");
  // Doctor: an API key alone for the default reviewer is no fault, only where reviews run.
  const env = { GITHUB_ACTIONS: "true", PENDULUM_HARNESS: "claude", CODEX_API_KEY: "sk-test", ANTHROPIC_API_KEY: "k" };
  // Its credential is neither checked nor probed (a probe spends a call on the key) once it is no subscription login.
  const never = async () => assert.fail("no check of a default reviewer's API key");
  const rows = await reviewerCredentialChecks({ inputs: resolveInputs({ env }), env, local: false, probe: true, checks: never });
  assert.deepEqual(rows.map((r) => r.status), ["PASS"]);
  // On a subscription login it is checked as asked, a failing check a WARN: reviews stay on the work harness then.
  const asked = [];
  const signedIn = { PENDULUM_HARNESS: "claude", CLAUDE_CODE_OAUTH_TOKEN: "t", PENDULUM_CREDENTIAL: "plan", CODEX_HOME: login("chatgpt") };
  const onLogin = await reviewerCredentialChecks({ inputs: resolveInputs({ env: signedIn }), env: signedIn, local: true, probe: true, checks: async (a) => (asked.push([a.inputs.harness, a.probe]), [{ name: "credential", status: "FAIL", detail: "d", fix: "f" }]) });
  assert.deepEqual([asked, onLogin.map((r) => [r.name, r.status])], [[["codex", true]], [["reviewer credential", "WARN"]]]);
  const named = await reviewerCredentialChecks({ inputs: resolveInputs({ env: { ...env, PENDULUM_REVIEWER_HARNESS: "codex" } }), env, local: false });
  assert.ok(named.length > 0 && named.every((r) => r.name.startsWith("reviewer ")), "a named reviewer harness gets its credential's own rows");
});

test("#1050 a reviewer model label with no reviewer harness named keeps the reviewer on the work harness, as before the split", () => {
  // Every label a repository used before #1050 runs as it did, on every stage and whatever the route can run.
  for (const [harness, model] of [["claude", "claude-sonnet-5-5"], ["claude", "claude-fable-5-2"], ["copilot", "gpt-6.1-sol"], ["codex", "gpt-6.3-astra"]]) {
    for (const extra of [{}, { reviewing: false }, { ready: () => false }, { ready: () => true }]) {
      const c = chosenInputs({ env: { ...ENV, PENDULUM_HARNESS: harness }, choice: { reviewer_model: model }, ...extra });
      assert.deepEqual([c.ok, c.inputs?.harness, c.inputs?.reviewerHarness, c.inputs?.reviewerModel], [true, harness, harness, model], `${harness} ${model} ${Object.keys(extra)}`);
    }
  }
  // The work harness checks it, as before: Codex refuses a model it has no price for.
  assert.equal(chosenInputs({ env: { ...ENV, PENDULUM_HARNESS: "codex" }, choice: { reviewer_model: "claude-sonnet-5-5" } }).ok, false);
  // The repository's reviewer_harness, like a label, is a named harness: the model label is checked against it.
  assert.equal(chosenInputs({ env: { ...ENV, PENDULUM_REVIEWER_HARNESS: "codex" }, choice: { reviewer_model: "claude-sonnet-5-5" } }).ok, false);
  assert.equal(chosenInputs({ env: { ...ENV, PENDULUM_REVIEWER_HARNESS: "codex" }, choice: { reviewer_model: "gpt-6.3-astra" } }).inputs.reviewerHarness, "codex");
});

test("the repository's reviewer_model names the reviewer: it runs that model, never Pendulum's default reviewer harness's", () => {
  // Set with no reviewer harness named: the reviewer stays on the work harness, on every route, with the effort set too.
  for (const ready of [() => true, () => false]) {
    const own = chosenInputs({ env: { ...ENV, PENDULUM_REVIEWER_MODEL: "claude-fable-5-2", PENDULUM_REVIEWER_EFFORT: "max" }, ready });
    assert.deepEqual(reviewer(own.inputs), { harness: "claude", reviewerHarness: "claude", reviewerFrom: "named", reviewerModel: "claude-fable-5-2", reviewerEffort: "max", workReviewerModel: "claude-fable-5-2" });
    assert.ok(own.note, "the review stage's log says why it is not on the default");
  }
  // On the repository's reviewer_harness: that harness's model, and the work harness keeps its own for the decision calls.
  const named = chosenInputs({ env: { ...ENV, PENDULUM_REVIEWER_HARNESS: "codex", PENDULUM_REVIEWER_MODEL: "gpt-6.1-sol", PENDULUM_REVIEWER_EFFORT: "medium" } });
  assert.deepEqual(reviewer(named.inputs), { harness: "claude", reviewerHarness: "codex", reviewerFrom: "setting", reviewerModel: "gpt-6.1-sol", reviewerEffort: "medium", workReviewerModel: "claude-fable-5-2" });
  // One that harness cannot run Blocks before any spend, on the work stage too; never another model in its place.
  const clash = { ...ENV, PENDULUM_REVIEWER_HARNESS: "codex", PENDULUM_REVIEWER_MODEL: "claude-fable-5-2" };
  assert.deepEqual([chosenInputs({ env: clash }).ok, chosenInputs({ env: clash, reviewing: false }).ok], [false, false]);
  // A reviewer-harness label naming another harness than the setting's takes that harness's defaults, not the setting's model.
  const label = chosenInputs({ env: clash, choice: { reviewer_harness: "copilot" } }).inputs;
  assert.deepEqual([label.reviewerHarness, label.reviewerModel], ["copilot", ""]);
  // Doctor says the same of the repository's own reviewer, and FAILs the clash.
  assert.deepEqual([defaultsCheck(resolveInputs({ env: { ...ENV, PENDULUM_REVIEWER_MODEL: "claude-opus-5-5" } })).status, defaultsCheck(resolveInputs({ env: clash })).status], ["PASS", "FAIL"]);
  // Setup and the sandbox launcher write it only as set: a default written there would name the reviewer.
  assert.deepEqual(resolveInputs({ env: ENV }).reviewerSet, { model: "", effort: "" });
});

test("a work stage records no reviewer, since it runs none: its card names only the models that ran", () => {
  const inputs = chosenInputs({ env: ENV, ready: () => true, reviewing: false }).inputs;
  assert.deepEqual([ranWith(inputs, [], null, "work").reviewer, ranWith(inputs, [], null, "work").reviewerEffort], [null, null]);
  const review = chosenInputs({ env: ENV, ready: () => true }).inputs;
  assert.deepEqual([ranWith(review).reviewer, ranWith(review).reviewerHarness], ["gpt-6.3-astra", "codex"]);
});

test("#1050 the work harness's reviewer model is never a model label written for the reviewer's other harness", () => {
  const choice = { reviewer_harness: "codex", reviewer_model: "gpt-6.3-astra" };
  const review = chosenInputs({ env: ENV, choice }).inputs;
  assert.deepEqual([review.reviewerHarness, review.reviewerModel, review.workReviewerModel], ["codex", "gpt-6.3-astra", "claude-fable-5-2"]);
  // The repository's own reviewer_model is the work harness's.
  assert.equal(chosenInputs({ env: { ...ENV, PENDULUM_REVIEWER_MODEL: "claude-opus-5-5" }, choice }).inputs.workReviewerModel, "claude-opus-5-5");
  // The work stage's reviewer agent file and the review's decision calls: the work harness's model.
  const work = chosenInputs({ env: ENV, choice, reviewing: false }).inputs;
  assert.deepEqual([work.reviewerHarness, work.reviewerModel, work.workReviewerModel], ["claude", "claude-fable-5-2", "claude-fable-5-2"]);
  // Local mode ranks the work account's quota on it, not on the other harness's id.
  assert.deepEqual(stageModels(review, "review"), ["claude-fable-5-2", MODEL_DEFAULTS.claude.reviewer_fallback]);
});

test("#1050 the work harness's route limits pass a refusal of the reviewer's harness over", async () => {
  const limits = routeLimits({ repo, issue: 8, stage: "review", pr: 9, harness: "claude", account: "claude", env: { PENDULUM_ACCOUNTS: JSON.stringify({ claude: ["claude", "claude-2"] }), PENDULUM_AUTO_ACCOUNT: "1" }, opts: {} });
  const refusal = { harness: "codex", resetAt: Date.now() + 3_600_000, limitType: "primary" };
  // Decided before any read or write of the holds issue (`opts` holds no token to make one with).
  assert.equal(await limits.elsewhere(refusal), false);
  assert.deepEqual(await limits.limit({ refusal, resetAt: refusal.resetAt }), {});
  assert.equal(await limits.hold(refusal), undefined);
  assert.equal(await limits.spent({ harness: "codex" }), undefined);
});
