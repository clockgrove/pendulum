import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// Several accounts on GitHub Actions and the cloud sandbox (#267). GitHub's data is given as plain values through the
// readers' own seams (stageAccount `read`, objective-trust.mjs `gh`); every secret value here is a fake.
import { NO_ACCOUNT, accountLabelNote, accountPin, validAccountName, chatgptLogin, routeAccounts, routeAccountsText, routeCredentialRef, routeSecretSuffix, routeTwoLine } from "../scripts/lib/accounts.mjs";
import { stageAccount } from "../scripts/objective-account.mjs";
import { accountGate, routeAccountCheck, trustedRoutePin } from "../scripts/lib/objective-trust.mjs";
import { Evaluator, Lexer, Parser, data as exprData } from "../vendor/@actions/expressions/dist/index.js";
import { parseYaml } from "../scripts/lib/yaml.mjs";
import { missingCredential, stageEnvironment } from "../scripts/launch.mjs";
import { credentialEnv } from "../scripts/lib/harness.mjs";
import { accountRow, credentialChecks, neededSecrets, routeAccountChecks, secretReferences, secretsVerdict, workflowSecretChecks } from "../scripts/doctor.mjs";
import { narrowPermissions } from "../scripts/lib/app-token.mjs";
import { twoAccountsHold } from "../scripts/dispatch.mjs";
import { accountWaitBody, accountWaitMark, accountWaitOf, accountWaitVerdict } from "../scripts/lib/account-wait.mjs";
import { commentChange } from "../scripts/lib/github.mjs";
import { setSelf } from "../scripts/lib/logic.mjs";

const { keptArgs, pickRunner, workflowSettings, workflowText } = await import("../scripts/setup.mjs");
const { resolveInputs } = await import("../scripts/lib/inputs.mjs");
const ROOT = join(import.meta.dirname, "..", "..");
const REPO = { owner: "acme", name: "app", full: "acme/app" };
const ACCOUNTS = JSON.stringify({ claude: ["claude", "claude-2"], codex: ["codex-2"] });

/**
 * GitHub's answers for Objective #8 as objective-trust.mjs's `gh` takes them: each label's labeler (`by[label]`, kirk
 * unless named), the timeline's account-label `events`, and each login's permission (kirk can push, anyone else reads).
 */
const ghOf = ({ by = {}, events = [] } = {}) => ({
  labelers: async (_repo, _issue, names) => Object.fromEntries(names.map((name) => [name, { at: "2026-11-15T00:00:00Z", actor: { login: by[name] || "kirk", type: "User", id: 7 } }])),
  permission: async (_repo, login) => (login === "kirk" ? "write" : "read"),
  timeline: async () => events,
});

/** The account step's pick (stageAccount) for Objective #8 with `labels` on it, its reads answered as above. */
const pickFor = ({ labels, by, events, accounts = ACCOUNTS, rendered = routeAccountsText(accounts), harness = "claude", issue = "8", branch = "none" }) =>
  stageAccount({ repo: REPO, issue, branch, harness, accounts, rendered, opts: { token: "t" }, read: { issue: async (_repo, n) => (assert.equal(n, 8), { number: 8, labels: labels.map((name) => ({ name })) }), gh: ghOf({ by, events }) } });

test("the accounts declaration is a JSON object of each harness's account names; anything else is refused naming why, never echoing it (#267)", () => {
  assert.deepEqual(routeAccounts(""), { ok: true, declared: false, accounts: { claude: [], codex: [], copilot: [] } });
  assert.deepEqual(routeAccounts(undefined).declared, false);
  assert.deepEqual(routeAccounts(ACCOUNTS), { ok: true, declared: true, accounts: { claude: ["claude", "claude-2"], codex: ["codex-2"], copilot: [] } });
  for (const [text, why] of [
    ["claude-2", /not valid JSON/],
    ['["claude-2"]', /not a JSON object/],
    ['{"gemini": ["g"]}', /harness Pendulum does not run/],
    ['{"claude": "claude-2"}', /not a list/],
    ['{"claude": ["Claude_2"]}', /lowercase letters, digits and hyphens/],
    ['{"claude": ["a"], "codex": ["a"]}', /declares `a` twice/],
    ['{"claude": ["codex"]}', /another harness's name/],
    ['{"claude": ["claude-2"], "claude": ["claude-3"]}', /names a harness twice/],
    ['{"claude": ["claude-2"], "\\u0063laude": ["claude-3"]}', /names a harness twice/],
  ]) {
    const r = routeAccounts(text);
    assert.equal(r.ok, false, text);
    assert.match(r.problem, why, text);
    assert.ok(!r.problem.includes("Claude_2") && !r.problem.includes("gemini"), "the value is not echoed");
  }
});

test("each account's secrets carry its own suffix, the account named after its harness today's secrets, each named by its fixed name in the workflow (#267, #351)", () => {
  assert.equal(routeSecretSuffix("claude", "claude"), "");
  assert.equal(routeSecretSuffix("claude-2", "claude"), "_CLAUDE_2");
  assert.equal(routeSecretSuffix("work-a-1", "codex"), "_WORK_A_1");
  const declared = routeAccounts(ACCOUNTS);
  // The account step's pick for the stage, or for a review's reviewer on another harness (#1077).
  const pick = (a) => `(steps.account.outputs.account == '${a}' || steps.account.outputs.reviewer_account == '${a}')`;
  assert.equal(routeCredentialRef("anthropic_api_key", declared), `\${{ (${pick("claude")} && secrets.ANTHROPIC_API_KEY) || (${pick("claude-2")} && secrets.ANTHROPIC_API_KEY_CLAUDE_2) || '' }}`);
  assert.equal(routeCredentialRef("codex_vercel_ai_gateway_key", declared), `\${{ (${pick("codex-2")} && secrets.PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY_CODEX_2) || '' }}`);
  assert.equal(routeCredentialRef("copilot_github_token", declared), `\${{ (${pick("copilot")} && secrets.COPILOT_GITHUB_TOKEN) || '' }}`, "a harness with none declared: its one account");
  assert.ok(!validAccountName(NO_ACCOUNT), "the step's no-account output is no account's name");
  assert.equal(routeAccountsText(ACCOUNTS), '{"claude":["claude","claude-2"],"codex":["codex-2"]}');
  assert.equal(routeAccountsText(' {"codex": ["codex-2"],  "claude": ["claude", "claude-2"]} '), routeAccountsText(ACCOUNTS), "the same accounts, written otherwise");
  assert.equal(routeAccountsText(""), "");
  assert.equal(routeAccountsText("{"), "");
});

test("the account step picks the trusted label's account, else the harness's default, and names no account for a label it cannot act on (#267)", async () => {
  // A trusted pin: that account.
  assert.equal((await pickFor({ labels: ["pendulum:objective", "pendulum:account:claude-2"] })).account, "claude-2");
  // The step's token is read-only: issues and metadata, nothing more (narrowPermissions narrows it).
  assert.match(readFileSync(join(ROOT, "plugin", "scripts", "objective-account.mjs"), "utf8"), /mintInstallationToken\(\{[^}]*narrowTo: \{ issues: "read", metadata: "read" \} \}\)/);
  // No label: the harness's first declared account, on today's secrets (it is named after the harness).
  assert.equal((await pickFor({ labels: ["pendulum:objective"] })).account, "claude");
  // A pin removed by someone who cannot push still stands; removed by someone who can, the default again.
  const removal = (login) => [{ event: "labeled", label: { name: "pendulum:account:claude-2" }, created_at: "2026-11-15T01:00:00Z", actor: { login: "kirk", type: "User", id: 7 } }, { event: "unlabeled", label: { name: "pendulum:account:claude-2" }, created_at: "2026-11-15T02:00:00Z", actor: { login, type: "User", id: 9 } }];
  assert.equal((await pickFor({ labels: ["pendulum:objective"], events: removal("stranger") })).account, "claude-2");
  assert.equal((await pickFor({ labels: ["pendulum:objective"], events: removal("kirk") })).account, "claude");
  // A harness label: that harness's default account.
  assert.equal((await pickFor({ labels: ["pendulum:objective", "pendulum:harness:codex"] })).account, "codex-2");
  // A review job names its PR's branch, not the issue.
  assert.equal((await pickFor({ labels: ["pendulum:objective", "pendulum:account:claude-2"], issue: "0", branch: "pendulum/8" })).account, "claude-2");
  // No account: a labeler who cannot push, a name no account of the harness has, another harness's account, two labels.
  for (const [labels, by] of [
    [["pendulum:objective", "pendulum:account:claude-2"], { "pendulum:account:claude-2": "stranger" }],
    [["pendulum:objective", "pendulum:account:claude-9"], {}],
    [["pendulum:objective", "pendulum:account:codex-2"], {}],
    [["pendulum:objective", "pendulum:account:claude", "pendulum:account:claude-2"], {}],
  ]) {
    assert.equal((await pickFor({ labels, by })).account, NO_ACCOUNT, labels.join(" "));
  }
});

/** The workflow setup renders on the runner or the cloud sandbox route, re-rendered with `accounts` (PENDULUM_ACCOUNTS) in its env block when given. */
function rendered({ accounts = "", sandbox = false } = {}) {
  const template = readFileSync(join(ROOT, "plugin", "workflow-template.yml"), "utf8");
  const render = (text) => {
    const before = text ? workflowSettings(text) : null;
    const args = { ...keptArgs(before, {}, template), ...(sandbox ? { sandbox: "vercel" } : {}) };
    return workflowText({ template, inputs: resolveInputs({ args, env: {} }), args, explicit: {}, before, latest: "v0.9.99", notify: "", runsOn: pickRunner(undefined, {}, {}).runsOn, ciWorkflow: "CI", defaultBranch: "main" });
  };
  const first = render(null);
  return accounts ? render(first.replace(/^env:\n/m, `env:\n  PENDULUM_ACCOUNTS: '${accounts}'\n`)) : first;
}

/** The rendered workflow's jobs whose stage step takes a harness credential: [name, job, the stage step]. */
const stageJobs = (text) =>
  Object.entries(parseYaml(text).jobs)
    .map(([n, j]) => [n, j, (j.steps || []).find((st) => st?.with?.anthropic_api_key !== undefined)])
    .filter(([, , st]) => st);

/** A `with:` value as GitHub evaluates it, with its own expression library, over the `secrets` and `steps` contexts. */
function evaluate(value, context) {
  const m = /^\$\{\{([\s\S]*)\}\}$/.exec(String(value).trim());
  if (!m) return String(value);
  const expr = new Parser(new Lexer(m[1]).lex().tokens, ["secrets", "steps"], []).parse();
  return new Evaluator(expr, JSON.parse(JSON.stringify(context), exprData.reviver)).evaluate().coerceString();
}

/** action.yml's run step: each PENDULUM_INPUT_<NAME> it sets from an input, by the input's name. */
function actionInputEnv() {
  const action = parseYaml(readFileSync(join(ROOT, "action.yml"), "utf8"));
  const run = action.runs.steps.find((st) => st.id === "run");
  const out = {};
  for (const [k, v] of Object.entries(run.env)) {
    const m = /^\$\{\{ inputs\.([a-z_]+) \}\}$/.exec(String(v));
    if (m) out[m[1]] = k;
  }
  return out;
}

const CREDENTIALS = ["anthropic_api_key", "claude_code_oauth_token", "codex_api_key", "codex_vercel_ai_gateway_key", "copilot_github_token"];
const ALL_ACCOUNTS = JSON.stringify({ claude: ["claude", "claude-2"], codex: ["codex", "codex-2"], copilot: ["copilot-2"] });
// The secrets each job names, on each route, with no accounts declared (#267), plus OpenRouter's decision key (#1318).
const BASELINE_RUNNER = { dispatch: ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"], "cross-wake": ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"], "queue-watch": ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"], work: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "COPILOT_GITHUB_TOKEN", "PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY", "PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY", "PENDULUM_OPENROUTER_API_KEY", "PENDULUM_VERCEL_AI_GATEWAY_KEY", "PENDULUM_WORKER_SECRET_VALUES"] };
BASELINE_RUNNER.review = BASELINE_RUNNER.work;
const VERCEL = ["VERCEL_PROJECT_ID", "VERCEL_TEAM_ID", "VERCEL_TOKEN"];
const BASELINE_SANDBOX = { dispatch: BASELINE_RUNNER.dispatch, "cross-wake": BASELINE_RUNNER.dispatch, "queue-watch": BASELINE_RUNNER.dispatch, launch: [...BASELINE_RUNNER.work, ...VERCEL].sort(), "launch-gate": BASELINE_RUNNER.dispatch, "launch-event": [...BASELINE_RUNNER.work, ...VERCEL].sort(), image: [...BASELINE_RUNNER.dispatch, ...VERCEL].sort(), sweep: [...BASELINE_RUNNER.dispatch, ...VERCEL].sort() };

test("no workflow Pendulum renders reads a secret by a computed name, so GitHub sends a job only the secrets it names (#351)", () => {
  const template = readFileSync(join(ROOT, "plugin", "workflow-template.yml"), "utf8");
  assert.doesNotMatch(template, /secrets\s*\[/, "the template indexes no secret");
  for (const accounts of ["", ACCOUNTS, ALL_ACCOUNTS]) {
    for (const sandbox of [false, true]) {
      const text = rendered({ accounts, sandbox });
      const at = `${accounts || "no accounts"}, ${sandbox ? "sandbox" : "runner"}`;
      assert.doesNotMatch(text, /secrets\s*\[/, at);
      assert.doesNotMatch(text, /toJSON\(\s*secrets\s*\)/i, at);
      assert.deepEqual(secretReferences(text).dynamic, [], at);
      assert.deepEqual(workflowSecretChecks(text).filter((c) => c.status !== "PASS"), [], at);
    }
  }
});

test("with no accounts declared, the rendered workflow names exactly the baseline secrets, each stage's credentials by their usual names (#351)", () => {
  for (const sandbox of [false, true]) {
    const text = rendered({ sandbox });
    const wf = parseYaml(text);
    const named = Object.fromEntries(
      Object.entries(wf.jobs)
        .map(([n, j]) => [n, [...new Set([...JSON.stringify(j).matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))].sort()])
        .filter(([, l]) => l.length),
    );
    assert.deepEqual(named, sandbox ? BASELINE_SANDBOX : BASELINE_RUNNER);
    const usual = { anthropic_api_key: "ANTHROPIC_API_KEY", claude_code_oauth_token: "CLAUDE_CODE_OAUTH_TOKEN", codex_api_key: "CODEX_API_KEY", codex_vercel_ai_gateway_key: "PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY", copilot_github_token: "COPILOT_GITHUB_TOKEN" };
    for (const [name, , step] of stageJobs(text)) for (const k of CREDENTIALS) assert.equal(step.with[k], `\${{ secrets.${usual[k]} }}`, `${name} ${k}`);
  }
});

test("with accounts declared, each stage job picks its account first and its step's environment holds that account's credential alone (#267, #351)", async () => {
  // Every secret of every account, fake values.
  const secrets = { ANTHROPIC_API_KEY: "fake-claude-default", CLAUDE_CODE_OAUTH_TOKEN: "fake-claude-plan", ANTHROPIC_API_KEY_CLAUDE_2: "fake-claude-2", CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2: "fake-claude-2-plan", CODEX_API_KEY: "fake-codex-default", CODEX_API_KEY_CODEX_2: "fake-codex-2", PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY_CODEX_2: "fake-codex-2-gw", COPILOT_GITHUB_TOKEN: "fake-copilot" };
  // The account step's outputs (its picks: a pin, a label it cannot act on, a harness label).
  const pinned = { account: "claude-2" };
  const none = { account: NO_ACCOUNT };
  const codex = { account: "codex-2" };
  const toEnv = actionInputEnv();
  assert.equal(toEnv.anthropic_api_key, "PENDULUM_INPUT_ANTHROPIC_API_KEY");
  for (const sandbox of [false, true]) {
    const text = rendered({ accounts: ACCOUNTS, sandbox });
    const jobs = stageJobs(text);
    assert.deepEqual(jobs.map(([n]) => n).sort(), sandbox ? ["launch", "launch-event"] : ["review", "work"]);
    for (const [name, job, step] of jobs) {
      const pick = job.steps.findIndex((st) => st?.id === "account");
      assert.ok(pick >= 0 && pick < job.steps.indexOf(step), `${name}: the account step comes first`);
      assert.equal(job.steps[pick].if, "env.PENDULUM_ACCOUNTS != ''", `${name}: it runs only with accounts declared`);
      assert.equal(job.steps[pick].with.mode, "account");
      assert.equal(job.steps[pick].with.rendered_accounts, routeAccountsText(ACCOUNTS), `${name}: it knows the accounts the step below was rendered for`);
      assert.deepEqual(Object.keys(job.steps[pick].with).filter((k) => CREDENTIALS.includes(k)), [], `${name}: the account step gets no credential`);
      assert.equal(step.with.account, "${{ steps.account.outputs.account }}", `${name}: the stage is told its account`);
      // The step's environment as action.yml builds it from the evaluated inputs, then the inputs the stage resolves.
      const stepEnv = (outputs) => {
        const ctx = { secrets, steps: { account: { outputs } } };
        const env = { GITHUB_ACTIONS: "true", PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: evaluate(step.with.account, ctx) };
        for (const k of CREDENTIALS) env[toEnv[k]] = evaluate(step.with[k], ctx);
        return env;
      };
      const held = (env) => Object.values(env).filter((v) => Object.values(secrets).includes(v));
      // Pinned to claude-2: claude-2's secrets alone, in the step and in the harness's environment.
      const env = stepEnv(pinned);
      assert.deepEqual(held(env).sort(), ["fake-claude-2", "fake-claude-2-plan"], name);
      const inputs = resolveInputs({ args: {}, env });
      assert.deepEqual((await credentialEnv({ harness: "claude", credential: "api", inputs, env })).env, { ANTHROPIC_API_KEY: "fake-claude-2" }, name);
      assert.deepEqual((await credentialEnv({ harness: "claude", credential: "plan", inputs, env })).env, { CLAUDE_CODE_OAUTH_TOKEN: "fake-claude-2-plan" }, name);
      // A Codex stage on codex-2: its two secrets alone; no account could be picked: none at all.
      assert.deepEqual(held(stepEnv(codex)).sort(), ["fake-codex-2", "fake-codex-2-gw"], name);
      assert.deepEqual(held(stepEnv(none)), [], name);
      // The default account, named after its harness: today's secret alone.
      assert.deepEqual(held(stepEnv({ account: "claude" })).sort(), ["fake-claude-default", "fake-claude-plan"], name);
    }
  }
  // The Action's account mode runs before any install and records the picked account for the stage.
  const action = readFileSync(join(ROOT, "action.yml"), "utf8");
  assert.match(action, /inputs\.mode != 'watch' && inputs\.mode != 'account'/, "no harness install in account mode");
  assert.match(action, /PENDULUM_STAGE_ACCOUNT: \$\{\{ inputs\.account \}\}/);
  assert.match(action, /account\)\s+run objective-account\.mjs /);
});

test("a workflow rendered for other accounts than PENDULUM_ACCOUNTS declares passes no credential: the account step picks none and the stage asks for a re-render (#351)", async () => {
  // A third account added to the env block without a re-render: its secret is named nowhere in the jobs.
  const more = JSON.stringify({ claude: ["claude", "claude-2", "claude-3"], codex: ["codex-2"] });
  const unread = { issue: async () => assert.fail("decided before any read of the Objective") };
  const stale = await stageAccount({ repo: REPO, issue: "8", harness: "claude", accounts: more, rendered: routeAccountsText(ACCOUNTS), opts: { token: "t" }, read: unread });
  assert.equal(stale.account, "");
  // Declared by hand in a workflow rendered with none.
  assert.equal((await stageAccount({ repo: REPO, issue: "8", harness: "claude", accounts: ACCOUNTS, rendered: "", opts: { token: "t" }, read: unread })).account, "");
  // The same accounts written otherwise still match.
  assert.equal((await pickFor({ labels: ["pendulum:objective"], rendered: '{"codex":["codex-2"],"claude":["claude","claude-2"]}' })).account, "claude");
  const applied = [];
  await accountGate({ repo: REPO, issue: 8, harness: "claude", labels: ["pendulum:objective"], env: { PENDULUM_ACCOUNTS: more, PENDULUM_STAGE_ACCOUNT: "" }, opts: { token: "t" }, apply: async (_r, e) => applied.push(e), stage: "work", gh: ghOf() });
  assert.match(applied[0].reason, /declares accounts \(PENDULUM_ACCOUNTS\), but its workflow was not rendered for them/);
  assert.match(applied[0].fix, /Re-render the workflow .* after every change to PENDULUM_ACCOUNTS/);
  // Doctor: the re-render it needs, and the exposure of a workflow that reads secrets by a computed name.
  const text = rendered({ accounts: ACCOUNTS }).replace(`PENDULUM_ACCOUNTS: '${ACCOUNTS}'`, `PENDULUM_ACCOUNTS: '${more}'`);
  const [, accounts] = workflowSecretChecks(text);
  assert.equal(accounts.status, "FAIL");
  assert.match(accounts.detail, /do not name ANTHROPIC_API_KEY_CLAUDE_3, CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_3/);
  assert.match(accounts.fix, /re-render the workflow/);
  const removed = rendered({ accounts: ACCOUNTS }).replace(`  PENDULUM_ACCOUNTS: '${ACCOUNTS}'\n`, "");
  assert.match(workflowSecretChecks(removed).find((c) => c.name === "workflow accounts").detail, /PENDULUM_ACCOUNTS declares none, but the workflow's jobs were rendered for/);
  const handAdded = rendered({}).replace(/^env:\n/m, `env:\n  PENDULUM_ACCOUNTS: '${ACCOUNTS}'\n`);
  assert.equal(workflowSecretChecks(handAdded).find((c) => c.name === "workflow accounts").status, "FAIL");
  assert.equal(workflowSecretChecks(rendered({ accounts: ACCOUNTS })).find((c) => c.name === "workflow accounts").status, "PASS");
  assert.equal(workflowSecretChecks(rendered({})).find((c) => c.name === "workflow accounts"), undefined, "none declared or rendered: no row");
  const exposed = rendered({}).replace("${{ secrets.ANTHROPIC_API_KEY }}", "${{ secrets[format('ANTHROPIC_API_KEY{0}', steps.account.outputs.suffix_claude)] }}");
  const [fail] = workflowSecretChecks(exposed);
  assert.equal(fail.status, "FAIL");
  assert.match(fail.detail, /^1 expression\(s\) read secrets by a computed name or whole .*every repository and organization secret/);
  assert.equal(workflowSecretChecks(rendered({}).replace("${{ secrets.ANTHROPIC_API_KEY }}", "${{ toJSON(secrets) }}"))[0].status, "FAIL", "the whole context");
  assert.equal(workflowSecretChecks(rendered({}).replace("${{ secrets.ANTHROPIC_API_KEY }}", "${{ secrets['ANTHROPIC_API_KEY'] }}"))[0].status, "FAIL", "any index, even a fixed one");
});

test("the stage runs only on the account it was prepared with: a changed or unusable pin Blocks before any harness; none declared is today's route (#267)", async () => {
  const gate = async (labels, env, by = {}) => {
    const applied = [];
    const r = await accountGate({ repo: REPO, issue: 8, harness: "claude", labels, env, opts: { token: "t" }, apply: async (_repo, e) => applied.push(e), stage: "work", gh: ghOf({ by }) });
    return { r, applied };
  };
  const pin = ["pendulum:objective", "pendulum:account:claude-2"];
  const ok = await gate(pin, { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: "claude-2" });
  assert.deepEqual(ok.r, { ok: true, account: "claude-2", note: "", pinned: true });
  assert.deepEqual(ok.applied, []);
  const moved = await gate(pin, { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: "claude" });
  assert.equal(moved.r.ok, false);
  assert.match(moved.applied[0].reason, /prepared with account `claude`'s credential, but the Objective's labels now pick `claude-2`/);
  assert.deepEqual([moved.applied[0].exit, moved.applied[0].cause], ["blocked", "setup"]);
  const old = await gate(["pendulum:objective"], { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: "" });
  assert.match(old.applied[0].reason, /its workflow was not rendered for them/);
  assert.match(old.applied[0].fix, /Re-render the workflow/);
  const stranger = await gate(pin, { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: "" }, { "pendulum:account:claude-2": "stranger" });
  assert.match(stranger.applied[0].reason, /`pendulum:account:claude-2` was applied by `stranger`, who cannot push/);
  // The step ran and picked none: named so, not as a workflow with no account step.
  const none = await gate(pin, { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: NO_ACCOUNT });
  assert.match(none.applied[0].reason, /the job's account step picked no account/);
  assert.doesNotMatch(none.applied[0].reason, /not rendered/);
  const bad = await gate(["pendulum:objective"], { PENDULUM_ACCOUNTS: "{", PENDULUM_STAGE_ACCOUNT: "" });
  assert.match(bad.applied[0].reason, /PENDULUM_ACCOUNTS is not valid JSON/);
  // None declared: today's single credential, the label only noted.
  const today = await gate(pin, { PENDULUM_STAGE_ACCOUNT: "" });
  assert.equal(today.r.ok, true);
  assert.equal(today.r.account, null);
  assert.match(today.r.note, /declares no accounts for GitHub Actions and the cloud sandbox/);
  assert.equal((await gate(["pendulum:objective"], {})).r.note, "");
  // Local mode's loop picks its own.
  assert.deepEqual(await accountGate({ local: true, labels: pin, env: { PENDULUM_ACCOUNTS: ACCOUNTS } }), { ok: true, account: null, note: "" });
  assert.equal(accountLabelNote(pin, false, true), "", "accounts declared: the label pins, no note");
});

test("the launcher checks the account before any sandbox spend, names that account's secret when its credential is missing, and hands the stage its account (#267)", async () => {
  const pin = ["pendulum:objective", "pendulum:account:claude-2"];
  const c = await routeAccountCheck({ repo: REPO, issue: 8, harness: "claude", labels: pin, env: { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: "claude" }, opts: { token: "t" }, gh: ghOf() });
  assert.match(c.refusal.reason, /labels now pick `claude-2`/);
  const miss = missingCredential({ harness: "claude" }, "claude-2");
  assert.match(miss.reason, /no claude credential of account `claude-2` reached the launch job/);
  assert.match(miss.fix, /ANTHROPIC_API_KEY_CLAUDE_2 \(CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2 with credential: plan\)/);
  assert.match(missingCredential({ harness: "codex" }, "codex").fix, /PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY or CODEX_API_KEY \(gh/, "the account named after its harness: today's names");
  const env = stageEnvironment({ inputs: { harness: "claude", claudeCodeOauthToken: "fake-claude-2-plan" }, env: { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: "claude-2", PENDULUM_INPUT_ACCOUNT: "claude-2" }, stage: "work", issue: 8, claim: "c1", tokens: { write: "ghs_w" } });
  assert.equal(env.PENDULUM_STAGE_ACCOUNT, "claude-2");
  assert.equal(env.PENDULUM_ACCOUNTS, ACCOUNTS);
  assert.equal(env.PENDULUM_ACCOUNT, undefined, "the account step's input is no setting the stage takes");
  assert.equal(env.PENDULUM_INPUT_CLAUDE_CODE_OAUTH_TOKEN, "fake-claude-2-plan");
  assert.deepEqual(Object.keys(env).filter((k) => /API_KEY|OAUTH|GITHUB_TOKEN|GATEWAY_KEY/.test(k)), ["PENDULUM_INPUT_CLAUDE_CODE_OAUTH_TOKEN"], "one credential");
});

test("a ChatGPT-login Codex credential is refused on GitHub Actions and the cloud sandbox; an API key, a plan token and a Copilot token run (#267)", async () => {
  const jwt = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from("{}").toString("base64url")}.c2ln`;
  const authJson = JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: "x", refresh_token: "y" } });
  assert.equal(chatgptLogin(jwt), true);
  assert.equal(chatgptLogin(authJson), true);
  assert.equal(chatgptLogin("sk-proj-fakefakefake"), false);
  assert.equal(chatgptLogin("vck_fakefakefake"), false);
  const actions = { GITHUB_ACTIONS: "true" };
  for (const v of [jwt, authJson]) {
    await assert.rejects(credentialEnv({ harness: "codex", credential: "api", inputs: { codexApiKey: v }, env: actions }), /ChatGPT login/);
    await assert.rejects(credentialEnv({ harness: "codex", credential: "api", inputs: { codexVercelAiGatewayKey: v }, env: actions }), /ChatGPT login/);
    const checks = await credentialChecks({ inputs: { harness: "codex", model: "gpt-6.1-sol", codexApiKey: v }, env: actions, local: false });
    assert.ok(checks.some((c) => c.status === "FAIL" && /ChatGPT login/.test(c.detail) && !c.detail.includes(v)), "doctor fails it, never printing it");
  }
  assert.deepEqual((await credentialEnv({ harness: "codex", credential: "api", inputs: { codexApiKey: "sk-proj-fakefakefake" }, env: actions })).env, { CODEX_API_KEY: "sk-proj-fakefakefake" });
  assert.deepEqual((await credentialEnv({ harness: "claude", credential: "plan", inputs: { claudeCodeOauthToken: "sk-ant-oat-fake" }, env: actions })).env, { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-fake" });
  assert.deepEqual((await credentialEnv({ harness: "copilot", credential: "api", inputs: { copilotGithubToken: "github_pat_fake" }, env: actions })).env, { COPILOT_GITHUB_TOKEN: "github_pat_fake" });
});

test("#1851: a named reviewer needs its own credential while the default can give way", () => {
  const work = { harness: "claude", credential: "api" };
  const names = new Set(neededSecrets(work));
  const inputs = { ...work, reviewerHarness: "codex" };
  assert.equal(secretsVerdict(names, inputs)[0].status, "FAIL");
  assert.deepEqual(neededSecrets(inputs).at(-1), ["PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY", "CODEX_API_KEY"]);
  names.add("CODEX_API_KEY");
  assert.equal(secretsVerdict(names, inputs)[0].status, "PASS");
});

test("doctor checks each declared account's secret by name, and the declaration itself (#267)", async () => {
  const inputs = { harness: "claude", credential: "plan" };
  assert.deepEqual(neededSecrets(inputs), ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN"], "none declared: today's");
  assert.deepEqual(neededSecrets(inputs, ACCOUNTS), ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2", ["PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY_CODEX_2", "CODEX_API_KEY_CODEX_2"]]);
  const [fail] = secretsVerdict(new Set(["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY_CODEX_2"]), inputs, ACCOUNTS);
  assert.equal(fail.status, "FAIL");
  assert.match(fail.detail, /^missing CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2 /);
  const [pass] = secretsVerdict(new Set(["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2", "CODEX_API_KEY_CODEX_2"]), inputs, ACCOUNTS);
  assert.equal(pass.status, "PASS");
  assert.deepEqual(routeAccountChecks(""), []);
  assert.equal(routeAccountChecks("{").at(0).status, "FAIL");
  assert.match(routeAccountChecks(ACCOUNTS)[0].detail, /claude: claude, claude-2 \(default claude\); codex: codex-2 \(default codex-2\)/);
});

test("the dispatcher holds an Objective with two account labels Queued on these routes, never Blocking it (#267)", () => {
  const two = ["pendulum:objective", "pendulum:account:claude", "pendulum:account:claude-2"].map((name) => ({ name }));
  assert.equal(twoAccountsHold(two, { accounts: ACCOUNTS, local: false }), true);
  assert.match(routeTwoLine(accountPin(two).two), /both pin this Objective to an account, so no stage of it starts until one is left/);
  assert.equal(twoAccountsHold([{ name: "pendulum:objective" }, { name: "pendulum:account:claude" }], { accounts: ACCOUNTS, local: false }), false, "one label: picked");
  // None declared: the labels do nothing here, and it is picked as ever; local mode's loop holds its own.
  assert.equal(twoAccountsHold(two, { accounts: undefined, local: false }), false);
  assert.equal(twoAccountsHold(two, { accounts: ACCOUNTS, local: true }), false);
});

test("the accounts are the workflow file's alone: no repository variable or local setting takes them, and a re-render keeps them (#267)", async () => {
  const { OTHER_ROUTE_SETTINGS, WORKFLOW_SETTINGS, resolveInputs } = await import("../scripts/lib/inputs.mjs");
  const { keptArgs, pickRunner, workflowSettings, workflowText } = await import("../scripts/setup.mjs");
  assert.ok(!WORKFLOW_SETTINGS.has("PENDULUM_ACCOUNTS"), "no setting a variable layer or local mode takes");
  assert.ok(OTHER_ROUTE_SETTINGS.has("PENDULUM_ACCOUNTS"), "local mode drops it without a warning");
  const template = readFileSync(join(ROOT, "plugin", "workflow-template.yml"), "utf8");
  const render = (text) => {
    const before = text ? workflowSettings(text) : null;
    const args = keptArgs(before, {}, template);
    const inputs = resolveInputs({ args, env: {} });
    return workflowText({ template, inputs, args, explicit: {}, before, latest: "v0.9.99", notify: "", runsOn: pickRunner(undefined, {}, {}).runsOn, ciWorkflow: "CI", defaultBranch: "main" });
  };
  const declared = render(null).replace(/^env:\n/m, `env:\n  PENDULUM_ACCOUNTS: '${ACCOUNTS}'\n`);
  assert.equal(workflowSettings(render(declared)).env.PENDULUM_ACCOUNTS, ACCOUNTS);
});

test("#962: on an account, a doctor row of kind credential names the account's own secret, whatever its label; a row of no kind is as it is", () => {
  const env = { GITHUB_ACTIONS: "true", PENDULUM_ACCOUNTS: JSON.stringify({ claude: ["claude", "claude-2"] }), PENDULUM_STAGE_ACCOUNT: "claude-2" };
  const row = { name: "model key", status: "FAIL", detail: "no ANTHROPIC_API_KEY", fix: "gh secret set ANTHROPIC_API_KEY" };
  assert.deepEqual([accountRow({ ...row, kind: "credential" }, env, "claude").fix, accountRow({ ...row, name: "claude credential" }, env, "claude").fix], ["gh secret set ANTHROPIC_API_KEY_CLAUDE_2", "gh secret set ANTHROPIC_API_KEY"]);
});

test("on an account, a missing or unusable credential is named as that account's secret on every harness, and only the step's input counts (#267)", async () => {
  const on = (account) => ({ GITHUB_ACTIONS: "true", PENDULUM_ACCOUNTS: JSON.stringify({ claude: ["claude", "claude-2"], codex: ["codex", "codex-2"], copilot: ["copilot", "copilot-2"] }), PENDULUM_STAGE_ACCOUNT: account });
  // A job-level variable of the default account's, and federation, never stand in for the account's own input.
  const dflt = { ANTHROPIC_API_KEY: "fake-default", CLAUDE_CODE_OAUTH_TOKEN: "fake-default-plan", CODEX_API_KEY: "sk-fake-default", COPILOT_GITHUB_TOKEN: "github_pat_default", ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.test" };
  await assert.rejects(credentialEnv({ harness: "claude", credential: "api", inputs: { anthropicOidcExchangeUrl: "https://x.test" }, env: { ...on("claude-2"), ...dflt } }), /set ANTHROPIC_API_KEY_CLAUDE_2 \(or CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2 with credential: plan\)$/);
  await assert.rejects(credentialEnv({ harness: "claude", credential: "plan", inputs: {}, env: { ...on("claude-2"), ...dflt } }), /CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2/);
  await assert.rejects(credentialEnv({ harness: "codex", credential: "api", inputs: {}, env: { ...on("codex-2"), ...dflt } }), /CODEX_API_KEY_CODEX_2 \(or PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY_CODEX_2\)/);
  await assert.rejects(credentialEnv({ harness: "copilot", credential: "api", inputs: {}, env: { ...on("copilot-2"), ...dflt } }), /COPILOT_GITHUB_TOKEN_COPILOT_2/);
  assert.deepEqual((await credentialEnv({ harness: "claude", credential: "plan", inputs: { claudeCodeOauthToken: "fake-claude-2-plan" }, env: { ...on("claude-2"), ...dflt, PENDULUM_INPUT_CLAUDE_CODE_OAUTH_TOKEN: "fake-claude-2-plan" } })).env, { CLAUDE_CODE_OAUTH_TOKEN: "fake-claude-2-plan" });
  // The env block's PENDULUM_<NAME> (a job-level variable resolveInputs falls back to) never stands in for the step's input.
  const { resolveInputs } = await import("../scripts/lib/inputs.mjs");
  const { routeInputs } = await import("../scripts/lib/accounts.mjs");
  const gw = { ...on("codex-2"), PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY: "vck_fake_default_gateway", PENDULUM_INPUT_CODEX_API_KEY: "sk-fake-codex-2", PENDULUM_HARNESS: "codex" };
  const gwInputs = routeInputs(resolveInputs({ args: {}, env: gw }), gw);
  assert.equal(gwInputs.codexVercelAiGatewayKey, "", "a job-level gateway key does not beat the account's own key");
  assert.deepEqual((await credentialEnv({ harness: "codex", credential: "api", inputs: resolveInputs({ args: {}, env: gw }), env: gw })).env, { CODEX_API_KEY: "sk-fake-codex-2" });
  const dfltKey = { ...on("claude-2"), PENDULUM_ANTHROPIC_API_KEY: "fake-default-in-env-block" };
  assert.equal(resolveInputs({ args: {}, env: dfltKey }).anthropicApiKey, "fake-default-in-env-block", "resolveInputs alone would take it");
  await assert.rejects(credentialEnv({ harness: "claude", credential: "api", inputs: resolveInputs({ args: {}, env: dfltKey }), env: dfltKey }), /ANTHROPIC_API_KEY_CLAUDE_2/, "the account's secret missing: it Blocks, never runs on the default's");
  const blocked = (await credentialChecks({ inputs: resolveInputs({ args: {}, env: dfltKey }), env: dfltKey, local: false })).filter((c) => c.status === "FAIL");
  assert.match(blocked[0].fix, /ANTHROPIC_API_KEY_CLAUDE_2/);
  // Doctor still names a job-level gateway key on an account, and its PASS row says what is there, unrenamed.
  const gwChecks = await credentialChecks({ inputs: { ...resolveInputs({ args: {}, env: gw }), model: "gpt-6.1-sol" }, env: gw, local: false });
  assert.ok(gwChecks.some((c) => c.status === "WARN" && /PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY is a job-level variable, which a stage on account `codex-2` never uses/.test(c.detail)));
  assert.ok(gwChecks.some((c) => c.status === "PASS" && c.detail === "CODEX_API_KEY present, step-scoped"), "a PASS row is not renamed");
  // The account named after its harness: today's names, still its own input alone.
  await assert.rejects(credentialEnv({ harness: "codex", credential: "api", inputs: {}, env: { ...on("codex"), ...dflt } }), /set CODEX_API_KEY \(or PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY\)/);
  // No accounts declared: today's fallbacks.
  assert.deepEqual((await credentialEnv({ harness: "claude", credential: "api", inputs: {}, env: { GITHUB_ACTIONS: "true", ANTHROPIC_API_KEY: "fake-default" } })).env, { ANTHROPIC_API_KEY: "fake-default" });
  // Doctor's lines (the job checks, the review stage's credential check) name the account's secret too.
  const fails = async (harness, credential, account) => (await credentialChecks({ inputs: { harness, credential, model: "gpt-6.1-sol" }, env: { ...on(account), ...dflt }, local: false })).filter((c) => c.status === "FAIL");
  const [plan] = await fails("claude", "plan", "claude-2");
  assert.match(plan.fix, /gh secret set CLAUDE_CODE_OAUTH_TOKEN_CLAUDE_2/);
  assert.doesNotMatch(`${plan.detail} ${plan.fix}`, /CLAUDE_CODE_OAUTH_TOKEN(?!_CLAUDE_2)/);
  const [api] = await fails("claude", "api", "claude-2");
  assert.match(api.fix, /gh secret set ANTHROPIC_API_KEY_CLAUDE_2/);
  assert.doesNotMatch(api.fix, /id-token/, "an account takes no federation");
  const [codex] = await fails("codex", "api", "codex-2");
  assert.match(codex.fix, /PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY_CODEX_2 .* or CODEX_API_KEY_CODEX_2/);
  const [copilot] = await fails("copilot", "api", "copilot-2");
  assert.match(copilot.fix, /gh secret set COPILOT_GITHUB_TOKEN_COPILOT_2/);
});

test("the launcher refuses a ChatGPT-login Codex credential before any sandbox is started (#267)", async () => {
  const { refusedCredential } = await import("../scripts/launch.mjs");
  const jwt = `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from("{}").toString("base64url")}.c2ln`;
  assert.match(refusedCredential({ harness: "codex", codexApiKey: jwt }).reason, /ChatGPT login/);
  assert.match(refusedCredential({ harness: "codex", codexVercelAiGatewayKey: '{"tokens":{}}' }).reason, /ChatGPT login/);
  assert.equal(refusedCredential({ harness: "codex", codexApiKey: "sk-proj-fake" }), null);
  assert.equal(refusedCredential({ harness: "claude", claudeCodeOauthToken: jwt }), null, "only Codex logins are refused");
  // Checked beside the missing credential, before the claim and any sandbox call.
  const src = readFileSync(join(ROOT, "plugin", "scripts", "launch.mjs"), "utf8");
  const check = src.indexOf("missingCredential(inputs, acct.account) || refusedCredential(inputs)");
  assert.ok(check > 0 && check < src.indexOf("const claim = randomBytes(6)"), "before the claim and the sandbox");
});

test("a narrowed App token that would hold none of the asked permissions is not minted (#267)", () => {
  const granted = { issues: "write", metadata: "read", contents: "write", pull_requests: "write", checks: "none" };
  assert.throws(() => narrowPermissions({ checks: "read" }, granted), /grants none of checks/);
  assert.deepEqual(narrowPermissions({ issues: "read", metadata: "read" }, granted), { issues: "read", metadata: "read" });
  assert.deepEqual(narrowPermissions({ metadata: "write", actions: "read" }, granted), { metadata: "read" }, "no higher than the grant, none it lacks");
  assert.deepEqual(narrowPermissions({ contents: "write" }, { contents: "admin" }), { contents: "write" }, "write asked of an admin grant stays write");
  assert.deepEqual(narrowPermissions({ administration: "admin" }, { administration: "write" }), { administration: "write" }, "admin asked of a write grant is write");
});

test("a review waiting again on the same two accounts edits its wait record", () => {
  const mark = accountWaitMark(8);
  const line = routeTwoLine(["pendulum:account:claude", "pendulum:account:claude-2"]);
  const body = (at) => accountWaitBody(line, null, new Date(at));
  const first = commentChange(null, mark, body("2026-11-15T03:00:00Z"));
  assert.notEqual(commentChange({ body: first }, mark, body("2026-11-15T04:00:00Z")), null);
});

test("the dispatcher's tick puts a waiting review's label back once one account label is left, and not before (#267)", () => {
  setSelf("pendulum-test[bot]");
  const at = "2026-11-15T03:00:00Z";
  const comments = [{ id: 76, user: { login: "stranger", type: "User" }, body: "<!-- pendulum:8:account-wait -->\nnot ours", created_at: at }, { id: 77, user: { login: "pendulum-test[bot]", type: "Bot" }, body: "<!-- pendulum:8:account-wait -->\nPendulum: waiting", created_at: at }];
  const wait = accountWaitOf(comments, 8);
  assert.deepEqual(wait, { id: 77, at });
  const labels = (...names) => ["pendulum:objective", "pendulum:in-review", ...names].map((name) => ({ name }));
  assert.equal(accountWaitVerdict({ wait, labels: labels("pendulum:account:claude", "pendulum:account:claude-2") }), "waiting", "two left: the label stays off");
  assert.equal(accountWaitVerdict({ wait, labels: labels("pendulum:account:claude-2") }), "resume", "the review label goes back on, the wait record goes");
  assert.equal(accountWaitVerdict({ wait, labels: labels() }), "resume");
  assert.equal(accountWaitVerdict({ wait: null, labels: labels() }), "waiting", "no record: nothing to resume");
  assert.equal(accountWaitVerdict({ wait, labels: labels("pendulum:account:claude", "pendulum:account:claude-2"), labelledAt: "2026-11-15T04:00:00Z" }), "stale", "a label put back since: the record is stale");
  assert.equal(accountWaitVerdict({ wait, labels: labels("pendulum:account:claude-2"), labelledAt: "2026-11-15T02:00:00Z" }), "resume");
  assert.equal(accountWaitVerdict({ wait, labels: labels("pendulum:account:claude-2"), labelledAt: at }), "resume", "labelled at the record's own time: not stale");
});

test("with no account label on, the pin is the pusher's newest still standing, a replaced one never back; a non-pusher neither moves nor wedges it, and the stage reads no timeline when the step prepared the default (#267)", async () => {
  const ev = (event, name, login, min) => ({ event, label: { name }, created_at: new Date(Date.UTC(2026, 10, 15, 1, min)).toISOString(), actor: { login, type: "User", id: login === "kirk" ? 7 : 9 } });
  // A is not the default account, so a pin kept is told apart from the default.
  const A = "pendulum:account:claude-2";
  const B = "pendulum:account:claude";
  const pinOf = (events) => trustedRoutePin(REPO, 8, { token: "t" }, ghOf({ events }));
  // (b) A pusher applies A, then B, then removes B; a stranger removes A: A.
  const kept = [ev("labeled", A, "kirk", 1), ev("labeled", B, "kirk", 2), ev("unlabeled", B, "kirk", 3), ev("unlabeled", A, "stranger", 4)];
  assert.equal(await pinOf(kept), A);
  // (a) A pusher pins A, a stranger removes it, the pusher pins B, the stranger removes B: B, never two (no wedge, no loop).
  const probed = [ev("labeled", A, "kirk", 1), ev("unlabeled", A, "stranger", 2), ev("labeled", B, "kirk", 3), ev("unlabeled", B, "stranger", 4)];
  assert.equal(await pinOf(probed), B);
  // (c) A pin the pusher replaced never comes back: A off by a stranger, B on and off by the pusher: the default.
  assert.equal(await pinOf([ev("labeled", A, "kirk", 1), ev("unlabeled", A, "stranger", 2), ev("labeled", B, "kirk", 3), ev("unlabeled", B, "kirk", 4)]), null);
  // (d) A and B both on by the pusher, a stranger removes both: B, the newest, not a wait.
  assert.equal(await pinOf([ev("labeled", A, "kirk", 1), ev("labeled", B, "kirk", 2), ev("unlabeled", A, "stranger", 3), ev("unlabeled", B, "stranger", 4)]), B);
  // (e) A stranger's application or removal alone changes nothing.
  assert.equal(await pinOf([ev("labeled", A, "kirk", 1), ev("labeled", B, "stranger", 2), ev("unlabeled", B, "stranger", 3), ev("unlabeled", A, "stranger", 4)]), A);
  assert.equal(await pinOf([ev("labeled", A, "stranger", 1), ev("unlabeled", A, "stranger", 2)]), null);
  assert.equal(await pinOf([ev("labeled", A, "kirk", 1), ev("unlabeled", A, "kirk", 2)]), null);
  const c = await routeAccountCheck({ repo: REPO, issue: 8, harness: "claude", labels: ["pendulum:objective"], env: { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: NO_ACCOUNT }, opts: { token: "t" }, gh: ghOf({ events: probed }) });
  assert.equal(c.wait, undefined, "the history never makes it wait");
  // The step prepared the harness's default: the stage and the launcher take its answer, with no timeline read.
  const none = async () => assert.fail("no read at all");
  const ok = await routeAccountCheck({ repo: REPO, issue: 8, harness: "claude", labels: ["pendulum:objective"], env: { PENDULUM_ACCOUNTS: ACCOUNTS, PENDULUM_STAGE_ACCOUNT: "claude" }, opts: { token: "t" }, gh: { labelers: none, permission: none, timeline: none } });
  assert.equal(ok.account, "claude");
});
