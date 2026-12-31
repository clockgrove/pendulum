#!/usr/bin/env node
// Pendulum doctor: whether a repository, its GitHub settings, its credential and its runner
// are ready for unattended runs, each check PASS, WARN or FAIL with the fix. Changes nothing.
//   node scripts/doctor.mjs [--repo OWNER/NAME] [--checkout CLONE] [--json] [--probe] [--run-setup] [--local] [--verbose]
//   (`pendulum doctor` runs it with --local; without --repo, the repository is the clone's origin remote)
// --probe in local mode also runs the repository's setup, install and validation once in the worker's sandbox and
// names each refused host, socket and missing secret with its fix (lib/probe.mjs).
// Runs from the plugin (`/pendulum doctor`) and, through jobChecks(), as the first
// step of every worker job, where a FAIL Blocks the Objective with that line.
import { parseArgs } from "node:util";
import { homedir, platform } from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { appPermissionsText, mintInstallationToken, noticeAppExtra } from "./lib/app-token.mjs";
import { CLAUDE_EFFORTS, PLUGIN_ROOT, installChoice, installCommand } from "./lib/checkout.mjs";
import { cloneManager, fillManager, layManager } from "./lib/pm-cache.mjs";
import { CLI, VERCEL_GATEWAY_CODEX_URL, MODEL_SECRET_KEYS, claudeLocalCheck, codexGatewayOf, codexRunner, copilotRunner, copilotSandboxCheck, credentialEnv, harnessCommand, hasApiCredential, scrubbedEnv, subscriptionCredential } from "./lib/harness.mjs";
import { TOOLCHAIN_RULE, claudeEnvText, localNode, localPackageManager, localTools, nodeVersion, packageManagerOf, pinnedVersion, prepareCopilotHome, repositoryTools, stageCommands } from "./lib/copilot-runner.mjs";
import { tarAsAgent, untarAsAgent } from "./lib/untar.mjs";
import { preparePendulumHome, realRoots, runnerLaunch } from "./lib/claude-runner.mjs";
import { CODEX_RUNNER_HOME, CONFINEMENT_PROBE, DECOY_LAUNCH, PROBE_MARKER, offListHost, resetCodexState } from "./lib/codex-runner.mjs";
import { randomBytes } from "node:crypto";
import { graphqlRefused, COLUMNS, actionsRefused, activeBranchRulesets, blockedByRelations, commitChecks, permissionRefused, requiredChecks, rulesOn, tokenLacks, unseenWhy, collaboratorPermission, findProject, getRepo, ghLoginToken, githubNow, jobLogRead, listComments, primeWriters, repoOf, rest, organizationVariableNames, repositoryVariables } from "./lib/github.mjs";
import { settingList, APP_ID_VARIABLE, GATE_SETTINGS, UNION_LOCAL_SETTINGS, localRoute, unionList, valueProblem, appIdVariable, PENDULUM_VERSION, splitValidation, validationRun, GUESS_MAX_HOURS, guessHoursMs, timeZoneName, localLimits, machineSettings, input, mask, logTo, readFlags, resolveInputs, workflowDriftLines, workflowSettings, appliedLayers, ignoredLines, layerLines, organizationVariablesLine, settingLayers, workflowHarness } from "./lib/inputs.mjs";
import { machineZone } from "./lib/clock.mjs";
import { RELEASE_TAG, REVIEW_LABEL, olderRelease, commandRefs, commandText, dependenciesRefused, parseMaintainer, protectedPaths, refusalReason, selfLogin, setupGuard, unprotectedFiles, jsonObject, workspaceDeclarations, workspaceMember } from "./lib/logic.mjs";
import { SAFE_PATH, agentUser, exec, onPath, whichSync } from "./lib/proc.mjs";
import { RELAYED_LABEL, RELAYED_NAMES, RELAY_PROVIDERS } from "./lib/gateway-relay.mjs";
import { crossOs, workflowProblem } from "./lib/cross-os.mjs";
import { CHECK_ATTR, namesOf, pathChecks } from "./lib/path-checks.mjs";
import { doctorBlock } from "./lib/session.mjs";
import { fixedSelection } from "./lib/test-scope.mjs";
import { repeatedChecks, warningLine } from "./lib/repeated-checks.mjs";
import { unprefixedGatewayKey, unrelayedGatewayKeys } from "./lib/worker-relay.mjs";
import { backend } from "./lib/backend.mjs";
import { LFS_FETCH_WARN_BYTES, defaultFetch, lfsVersion, usesLfs } from "./lib/lfs.mjs";
import { ROUTE_CREDENTIAL_INPUTS, ROUTE_SECRETS, accountEnv, accountSecretText, accountToken, chatgptLogin, defaultAccount, jobLevelCredentials, loadAccounts, routeAccounts, routeAccountsText, routeAutoSetting, routeCredentialEnv, routeCredentialSecrets, routeInputs, routeSecretSuffix, routeStageAccount, sandboxRoots } from "./lib/accounts.mjs";
import { LOCAL_DOMAINS, LOCAL_CREDENTIAL, LOCAL_LABEL, LOCAL_TOKEN_PERMISSIONS, NOT_FINE_GRAINED, SRT_FIX, fineGrainedToken, SRT_FLOOR, TOKEN_LINK_FIX, repoCheckout, codexLocalConfig, tokenLinkDetail, codexWrapper, credentialPaths, committedWorkflowEnv, droppedDomains, gitGuardScript, hasLocalLabel, harnessInstall, harnessHiddenLinks, harnessLinks, harnessLogins, harnessOuterSettings, realish, stageReads, stageLogin, localBaseEnv, localEnvNames, localEnvRefusedLine, localEnvFix, workerSecretSources, localToken, loginsExposedBy, ownLogin, ownLoginProblems, outerProbe, sandboxDroppedHosts, readWorkflowEnv, srtAtFloor, srtVersion, stageTemp, stageTmpBase, workflowEnv, writeOuterBwrap } from "./lib/local.mjs";
import { workflowFiles } from "./lib/workflows.mjs";
import { parseYaml, workflowEvents, writeGrants } from "./lib/yaml.mjs";
import { appIdOf, appIdSetLine, appIdWhyText, learnAppId } from "./lib/app-id.mjs";
import { AGENT_HOME, AGENT_USER, agentHomeProblem, agentLauncher } from "./lib/agent.mjs";
import { parseUsage, promoCodex, unpricedCodex } from "./lib/usage.mjs";
import { CHOICE_PREFIXES, HOST_PREFIX, REVIEWER_HARNESS_DEFAULT, hostsOf, rebaseEffortProblem, rebaseEffortSet, repositoryReviewer, resolveHarnessVersion, reviewerNamed } from "./lib/choice.mjs";
import { drive } from "./lib/steps.mjs";
import { noServeOf } from "./lib/attention.mjs";
import { PROJECTION, leaseOf } from "./lib/reconcile.mjs";
import { objectiveState } from "./lib/status.mjs";
import { TRIAGE_MODEL, checkSources, jobCheckName, pendulumKeys, reportingJobs, unseenChecks } from "./lib/triage.mjs";
import { DRIFT_MODEL } from "./lib/drift.mjs";
import { deciderKeyState, deciderKind, providerKeyState } from "./lib/decider.mjs";
import { GATEWAY, HOSTED, hostedOf } from "./lib/adapters/decider.mjs";
import { OPENROUTER, OPENROUTER_KEY_SHAPE, readKeyLimits } from "./lib/adapters/openrouter.mjs";
import { declaredGenerated, GENERATED_ATTR, MERGE_BASE_GIT, gitAtLeast, gitVersion } from "./lib/outbox.mjs";
import { HOLDS_LABEL, HOLDS_TITLE } from "./lib/route-holds.mjs";
import { openRedIssues } from "./lib/red-hold.mjs";
import { readAlerts } from "./lib/red-fix.mjs";
import { publishOn, sealKey, sealKeyProblem, transcriptPolicy } from "./lib/seal.mjs";
import { Lexer, Parser } from "../vendor/@actions/expressions/dist/index.js";
import { forEachChild, parse as parseShell } from "../vendor/unbash/dist/parser.js";
import { Binary, ContextAccess, FunctionCall, Grouping, IndexAccess, Literal, Logical, Unary } from "../vendor/@actions/expressions/dist/ast.js";
import { renderWorkflow, usesTag } from "./setup.mjs";
import { TokenType } from "../vendor/@actions/expressions/dist/lexer.js";
import { dropOwned } from "./lib/fsafe.mjs";
import { sdkCommand, vercelSdk } from "./lib/adapters/vercel-sdk.mjs";
import { scopeProblem } from "./lib/stage-memory.mjs";
import { CPU_WINDOW_MS, cpuLine, gb, cpuWindow, limitsLine, loopCap, machineBudget, machineEnv, machineFile, machineLimits, pressureLine, readCpuNote, readPressure, saturation, slotHolders, slotsDir, working as notIdle } from "./lib/machine.mjs";
import { probeRows } from "./lib/probe.mjs";
import { REFUSAL_TEXT, nameLabel, parseWorkerSecrets, refusedEntry, secretLabel, parseSecretValues, workerSecrets } from "./lib/worker-secrets.mjs";

const check = (name, status, detail = "", fix = "") => ({ name, status, detail, fix });
const PASS = (n, d) => check(n, "PASS", d);
const WARN = (n, d, f) => check(n, "WARN", d, f);
const FAIL = (n, d, f) => check(n, "FAIL", d, f);
/** A harness's credential row (`<harness> credential`): its `kind`, `credential`, is what accountRow names an account's secret on. */
const credential = (h, status, detail = "", fix = "") => ({ ...check(`${h} credential`, status, detail, fix), kind: "credential" });
/**
 * Doctor row `c` as a stage on an account sees it (`env`: the stage's environment, lib/accounts.mjs routeStageAccount;
 * `h`: its harness): a credential row's (`kind` credential) FAIL line and any fix name the account's own secret
 * (accountSecretText), so a fix never sets the default account's; a PASS or WARN row says what is there, as it is
 * named. Any other row, or no account, is `c` as it is.
 */
export const accountRow = (c, env, h) => (routeStageAccount(env) && c?.kind === "credential" ? { ...c, detail: c.status === "FAIL" ? accountSecretText(c.detail, env, h) : c.detail, fix: c.fix ? accountSecretText(c.fix, env, h) : c.fix } : c);

/** The one-page cap for a SKILL.md; the only place the number lives. */
export const SKILL_PAGE = { lines: 60, words: 700 };

const HOSTED_CEILING = 360;
const SELF_HOSTED_CEILING = 5 * 24 * 60;

// ------------------------------------------------------------ credentials

/** The `codex tier` row of a repository whose Codex runs on CODEX_API_KEY (OpenAI's pricing page, read 2026-11-16). */
const CODEX_TIER_ROW = {
  detail: "Codex's dollars are its tokens at OpenAI's Standard rates: they assume the OpenAI project's Service Tier is Standard. Codex reports no tier, so a project set to Fast is billed 2× those rates (2.5× on gpt-5.5, 1.8× on gpt-5-mini) and Pendulum cannot see it",
  fix: "keep the key's OpenAI project on the Standard Service Tier (platform.openai.com, Settings, Project, General); Pendulum's Codex runs never ask for Fast",
};

/** The `claude credential` row of a repository on `credential: plan` (docs/INSTALL.md, Claude on your subscription). */
const PLAN_ROW = {
  detail: "credential: plan: Claude stages run on your subscription's CLAUDE_CODE_OAUTH_TOKEN secret",
  fix: "plan limits assume ordinary individual use: use it only on your own repository, never for a product; Pendulum does not check whose repository it is (docs/INSTALL.md, Claude on your subscription)",
};

/** Use the stage's credential for both the rows and the probe. Secret checks still need the workflow's inputs. */
const credentialInputs = (inputs, env, local) => local && !env.GITHUB_ACTIONS ? { ...inputs, credential: LOCAL_CREDENTIAL } : inputs;

export async function credentialChecks({ inputs: asked, env: given = process.env, probe = false, local = backend(given).name === "local", now = Date.now() }) {
  // On an account its credential is the step's own input alone (lib/accounts.mjs routeInputs), as the stage runs it.
  const inputs = credentialInputs(routeInputs(asked, given), given, local);
  const out = [];
  const h = inputs.harness;
  if (!CLI[h]) return [FAIL("harness", `unknown harness ${h}`, "set harness to claude, codex or copilot")];
  // On an account (#267, lib/accounts.mjs routeStageAccount): only its step-scoped input counts, as harness.mjs
  // credentialEnv reads it, and every credential line names that account's own secret (accountSecretText), so a fix
  // never sets the default account's.
  const account = routeStageAccount(given);
  const env = routeCredentialEnv(given);
  // Job-level credential variables (the default account's, or a gateway key) a stage on an account never uses: named.
  const jobLevel = account ? jobLevelCredentials(given) : [];
  if (jobLevel.length) out.push(credential(h, "WARN", `${jobLevel.join(", ")} ${jobLevel.length === 1 ? "is a job-level variable" : "are job-level variables"}, which a stage on account \`${account}\` never uses`, "remove them from the workflow's env block: each account's credential is its own secret, passed to the stage's step as its input"));
  // A developer's run: the job's credential is a secret (checked by name under secrets); here the CLI's own login runs.
  const planToken = h === "claude" && (inputs.claudeCodeOauthToken || env.CLAUDE_CODE_OAUTH_TOKEN);
  // A person's shell checking a repository on the Actions route with `credential: plan`: the stages run on the
  // CLAUDE_CODE_OAUTH_TOKEN secret (secretChecks checks it by name), which this shell never holds.
  if (h === "claude" && inputs.credential === "plan" && !planToken && !env.GITHUB_ACTIONS && !local) {
    out.push(credential("claude", "WARN", PLAN_ROW.detail, PLAN_ROW.fix));
    if (probe) out.push(await probeHarness({ inputs: { ...inputs, credential: LOCAL_CREDENTIAL }, env }));
    return out;
  }
  const localFallback = !env.GITHUB_ACTIONS && ((inputs.credential === "api" && !hasApiCredential({ harness: h, inputs, env })) || (inputs.credential === "plan" && !planToken));
  const login = inputs.credential === "login" || localFallback;
  if (login) out.push(env.GITHUB_ACTIONS ? credential(h, "FAIL", "credential: login inside Actions", "use api (ANTHROPIC_API_KEY, CODEX_API_KEY or the job token) or plan on your own repository") : credential(h, "WARN", `the ${CLI[h].bin} CLI's own login on this machine${localFallback ? " (no API credential present; local fallback)" : ""}`, "a developer's run; unattended runs bill an API credential"));
  const copilotToken = h === "copilot" && (inputs.copilotGithubToken || env.COPILOT_GITHUB_TOKEN);
  if (copilotToken) out.push(await copilotWriteProbe({ repo: inputs.repo, token: copilotToken }));
  else if (h === "copilot" && !login) out.push(credential("copilot", "FAIL", "no token for Copilot", "gh secret set COPILOT_GITHUB_TOKEN to a fine-grained token with only the Copilot Requests permission (the job's own token can write, so it is never used)"));
  if (login) {
    if (probe) out.push(await probeHarness({ inputs, env }));
    return out;
  }
  if (h === "claude") {
    const key = inputs.anthropicApiKey || env.ANTHROPIC_API_KEY;
    const oauth = inputs.claudeCodeOauthToken || env.CLAUDE_CODE_OAUTH_TOKEN;
    const fed = !!(env.ACTIONS_ID_TOKEN_REQUEST_URL && inputs.anthropicOidcExchangeUrl);
    if (inputs.credential === "plan") {
      if (!oauth) out.push(credential("claude", "FAIL", "credential: plan but CLAUDE_CODE_OAUTH_TOKEN is absent", "claude setup-token, then gh secret set CLAUDE_CODE_OAUTH_TOKEN; or credential: api"));
      else out.push(credential("claude", "WARN", PLAN_ROW.detail, PLAN_ROW.fix));
      // credentialEnv gives the harness the plan token alone, so a key beside it is never used.
      if (key) out.push(credential("claude", "WARN", "ANTHROPIC_API_KEY is also set and goes unused: credential: plan runs on CLAUDE_CODE_OAUTH_TOKEN alone", "delete the ANTHROPIC_API_KEY secret, or set credential: api to bill it instead"));
    } else if (key) out.push(credential("claude", "PASS", "ANTHROPIC_API_KEY present"));
    else if (fed) out.push(credential("claude", "PASS", "workload identity federation configured (id-token: write, exchange URL set)"));
    else if (account) out.push(credential("claude", "FAIL", "no ANTHROPIC_API_KEY for this account", "gh secret set ANTHROPIC_API_KEY (or CLAUDE_CODE_OAUTH_TOKEN with credential: plan); an account takes no federation"));
    else out.push(credential("claude", "FAIL", "no ANTHROPIC_API_KEY and no federation", "gh secret set ANTHROPIC_API_KEY, or add id-token: write and anthropic_oidc_exchange_url"));
    if (inputs.credential !== "plan" && oauth) out.push(credential("claude", "WARN", "CLAUDE_CODE_OAUTH_TOKEN is set on an api run", "remove it; a present API key silently wins, but a plan token must never reach unattended runs"));
  }
  if (h === "codex") {
    // Codex's JSONL names no model, so the worker prices tokens by the `model` input; without it the row is of unknown cost.
    if (!inputs.model) out.push(WARN("codex model", "no model input", "set model (for example gpt-6.1-sol) so Codex tokens are priced; the CLI's default is not reported in its output"));
    for (const m of new Set([inputs.model, inputs.reviewerModel, inputs.subagentModel].filter(Boolean))) {
      // A promotional rate: WARN in the week before it ends, FAIL once it has (its runs are then of unknown cost).
      const promo = promoCodex("codex", m, { at: now });
      const unpriced = unpricedCodex("codex", m, { gateway: !!inputs.codexVercelAiGatewayKey, at: now });
      if (promo) out.push(check("codex model", promo.status, promo.detail, "upgrade Pendulum to a release whose plugin/scripts/lib/codex-prices.json has OpenAI's current rate for it, or use another model with a row there"));
      else if (unpriced) out.push(WARN("codex model", unpriced, "use a model with a row in plugin/scripts/lib/codex-prices.json, or set a budget on the provider key"));
    }
    const key = inputs.codexApiKey || env.CODEX_API_KEY;
    const gateway = inputs.codexVercelAiGatewayKey;
    // A ChatGPT login never runs on GitHub Actions or the cloud sandbox (harness.mjs CODEX_LOGIN_REFUSED, #267).
    if (env.GITHUB_ACTIONS && [gateway, key].some(chatgptLogin)) out.push(credential("codex", "FAIL", "the Codex credential is a ChatGPT login (an auth.json or its access token), not an API key", "OpenAI advises an API key for CI: set CODEX_API_KEY or PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY to one, or run that account in local mode"));
    else if (gateway) {
      if (env.PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY && env.GITHUB_ACTIONS && !env.PENDULUM_INPUT_CODEX_VERCEL_AI_GATEWAY_KEY) out.push(credential("codex", "WARN", "PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY is a job-level variable", "pass it as the codex_vercel_ai_gateway_key input so only the harness child sees it"));
      else out.push(credential("codex", "PASS", `PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY present, step-scoped: Codex runs through the Vercel AI Gateway${key ? "; CODEX_API_KEY is set too and goes unused (the gateway key wins)" : ""}`));
      // Unused, but a job-level CODEX_API_KEY is still in the job's environment for every step.
      if (env.CODEX_API_KEY && env.GITHUB_ACTIONS && !env.PENDULUM_INPUT_CODEX_API_KEY) out.push(credential("codex", "WARN", "CODEX_API_KEY is a job-level variable (unused: the gateway key wins)", "remove it from the job's env, or pass it as the codex_api_key input"));
      if (probe) out.push(await gatewayKeyProbe(gateway));
    } else if (!key) out.push(credential("codex", "FAIL", "no Codex credential: PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY and CODEX_API_KEY absent", "gh secret set PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY (a Vercel AI Gateway key with a budget) or CODEX_API_KEY; the action passes it to the harness step only"));
    else if (env.CODEX_API_KEY && env.GITHUB_ACTIONS && !env.PENDULUM_INPUT_CODEX_API_KEY) out.push(credential("codex", "WARN", "CODEX_API_KEY is a job-level variable", "pass it as the codex_api_key input so only the harness child sees it"));
    else out.push(credential("codex", "PASS", "CODEX_API_KEY present, step-scoped"));
    // Codex reports no service tier, and an OpenAI project can make Fast its default for every request that names none
    // (Pendulum's never do): the Codex price table's dollars assume Standard (codex-prices.json).
    if (key && !gateway && !(env.GITHUB_ACTIONS && chatgptLogin(key))) out.push(WARN("codex tier", CODEX_TIER_ROW.detail, CODEX_TIER_ROW.fix));
  }
  if (probe) out.push(await probeHarness({ inputs, env: given }));
  return out.map((c) => accountRow(c, given, h));
}

/**
 * The reviewer's harness's credential (#1050) when it is another than the work's, checked as the work harness's is
 * (`checks`, credentialChecks; a test's own). One the repository's reviewer_harness names keeps its rows and its FAIL:
 * those reviews Block. Pendulum's default reviewer harness runs only on a subscription login (harness.mjs
 * subscriptionCredential): with none (no credential, or only an API or gateway key) that is no fault, one PASS row says
 * reviews stay on the work harness, and its credential is neither checked nor probed (`probe` spends a call on it);
 * with one, its rows, a failing check a WARN, since its reviews run on the work harness then.
 */
export async function reviewerCredentialChecks({ inputs: asked, probe = false, env = process.env, local = backend(env).name === "local", checks = credentialChecks }) {
  const inputs = credentialInputs(asked, env, local);
  const reviewer = repositoryReviewer(inputs);
  const rh = reviewer.harness;
  if (rh === inputs.harness) return [];
  // Checked with the models the reviewer runs there, not the work harness's.
  const rows = async () => (await checks({ inputs: { ...inputs, harness: rh, model: reviewer.model, subagentModel: "", reviewerModel: reviewer.model }, env, probe, local })).map((c) => ({ ...c, name: `reviewer ${c.name}` }));
  if (reviewer.from === "setting") return rows();
  const subscription = await credentialEnv({ harness: rh, credential: inputs.credential, inputs, env }).then((c) => subscriptionCredential(rh, { ...scrubbedEnv(env), ...c.env }), () => false);
  if (!subscription) return [PASS("reviewer harness", `Pendulum's default reviewer harness (${rh}) runs only on a ${rh} subscription login, and none is here (an API key never carries the default review), so reviews stay on ${inputs.harness}; set PENDULUM_REVIEWER_HARNESS to ${rh} to review there on any credential`)];
  return (await rows()).map((c) => (c.status === "FAIL" ? WARN(c.name, `${c.detail}: Pendulum's default reviewer harness (${rh}) cannot run, so reviews stay on ${inputs.harness}`, c.fix) : c));
}

/**
 * The repository's harness and models (the workflow's env block, or this shell's in local mode): its defaults, which an
 * Objective's harness and model labels override for that Objective alone (lib/choice.mjs).
 */
export function defaultsCheck(inputs) {
  // #1238: Claude Code takes only its own efforts for an agent; any other is left out, so the sub-agents run at the session's.
  if (inputs.harness === "claude" && inputs.subagentEffort && !CLAUDE_EFFORTS.includes(inputs.subagentEffort)) return WARN("defaults", `subagent_effort ${JSON.stringify(inputs.subagentEffort)} is not one Claude Code takes, so the sub-agents run at the session's effort`, `set subagent_effort to one of ${CLAUDE_EFFORTS.join(", ")}, or leave it empty`);
  // The rebase passes' effort (choice.mjs rebaseEffortOf): one Claude Code does not take is left out, so they run at the worker's.
  const rebaseProblem = rebaseEffortProblem(inputs);
  if (rebaseProblem) return WARN("defaults", `${rebaseProblem}, so the rebase and conflict passes run at the worker's effort${inputs.effort ? ` (${inputs.effort})` : ""}`, `set rebase_effort to one of ${CLAUDE_EFFORTS.join(", ")}, or leave it empty for the worker's effort`);
  const m = (v) => v || `${inputs.harness}'s own default`;
  // The reviewer's harness and model (#1050, choice.mjs repositoryReviewer): the repository's reviewer_harness, else the
  // work harness where its reviewer_model or reviewer_effort is set, else Pendulum's default where a subscription login
  // for it reaches the review stage. A reviewer_model the reviewer_harness cannot run Blocks every review: a FAIL.
  const r = repositoryReviewer(inputs);
  if (r.problem) return FAIL("defaults", `PENDULUM_REVIEWER_MODEL ${JSON.stringify(inputs.reviewerSet.model)} is set for the reviewer harness PENDULUM_REVIEWER_HARNESS names (${r.harness}), which cannot run it: ${r.problem.reason}; every review Blocks before it starts`, `set PENDULUM_REVIEWER_MODEL to a model ${r.harness} runs, or empty for ${r.harness}'s own default; or set PENDULUM_REVIEWER_HARNESS to the harness that runs it`);
  const at = r.effort ? ` at ${r.effort}` : "";
  const reviewer =
    r.harness !== inputs.harness
      ? `reviewer on ${r.harness}${r.from === "setting" ? "" : ` (Pendulum's default; on ${inputs.harness} where no ${r.harness} subscription login reaches the review)`} with ${r.model || `${r.harness}'s own default`}${at}, its fix and answer passes on ${inputs.harness}`
      : `reviewer ${m(r.model)}${at}${r.from === "named" && inputs.harness !== REVIEWER_HARNESS_DEFAULT ? ` on ${inputs.harness}, not on Pendulum's default reviewer harness (${REVIEWER_HARNESS_DEFAULT}), since ${reviewerNamed(inputs.reviewerSet)} names it (leave PENDULUM_REVIEWER_MODEL and PENDULUM_REVIEWER_EFFORT empty to review on ${REVIEWER_HARNESS_DEFAULT} where its subscription login reaches the review)` : ""}`;
  return PASS("defaults", `harness ${inputs.harness}, worker ${m(inputs.model)}, sub-agents ${m(inputs.subagentModel)}${inputs.subagentEffort ? ` at ${inputs.subagentEffort}` : ""}, ${rebaseEffortSet(inputs) ? `rebase and conflict passes at ${inputs.rebaseEffort}, ` : ""}${reviewer}: the repository's defaults; an Objective overrides any of them for itself with a ${Object.values(CHOICE_PREFIXES).map((p) => `${p}<${p === CHOICE_PREFIXES.harness ? "name" : "id"}>`).join(", ")} label (docs/USAGE.md); one on another harness needs that harness's credential too, and Blocks naming it when it is missing`);
}

/**
 * Which `review_validation` is in force (#1222, review.mjs reviewChecksProof), and what it means for a review round's
 * validation given the required checks (`ci_checks`): a PASS either way, since both are the owner's choice.
 */
export function reviewValidationCheck(inputs) {
  const setting = `PENDULUM_REVIEW_VALIDATION is ${inputs.reviewValidation}${inputs.reviewValidation === "checks" ? " (the default)" : ""}`;
  if (!inputs.ciChecks.length) return PASS("review validation", `${setting}; with no required checks (ci_checks) a review round validates as the work stage does`);
  if (inputs.reviewValidation === "local") return PASS("review validation", `${setting}: every review round runs the validation commands on the machine where the work stage would (local mode), beside the required checks`);
  return PASS("review validation", `${setting}: a review round takes the required checks' result as its validation; a head they are green on runs nothing, and one they have not reported on waits for them with no validation command run on the machine (set it to local to run them every round)`);
}

/**
 * The red labels (`red_labels`, #1242, lib/red-hold.mjs) and the open issues carrying one (`red`, openRedIssues; `error`
 * when they could not be read): a PASS naming the setting when none is open (or none is set), a WARN naming each open
 * one, which holds every merge whose PR does not close or cite it, or naming the failed read.
 */
export function redLabelsVerdict({ labels = [], red = [], error = null }) {
  if (!labels.length) return PASS("red labels", "PENDULUM_RED_LABELS is empty: merges never wait on an issue that says the default branch is red");
  const set = `PENDULUM_RED_LABELS is ${labels.map((l) => `\`${l}\``).join(", ")}`;
  if (error) return WARN("red labels", `${set}, but the open issues carrying them could not be read (${error}), and a merge pass that cannot read them merges nothing`, "give the token Issues read on the repository");
  if (!red.length) return PASS("red labels", `${set}; no open issue carries one, so merges go on`);
  const one = red.length === 1;
  const named = red.map((r) => `#${r.number} (${r.labels.join(", ")})`).join(", ");
  return WARN("red labels", `${set}; ${named} ${one ? "is" : "are"} open and ${one ? "holds" : "hold"} every merge whose PR does not close or cite ${one ? "it" : "them"}`, `fix the default branch and close ${red.map((r) => `#${r.number}`).join(", ")}: the waiting PRs enqueue on the next tick`);
}

/**
 * The labels whose alert starts a fix (`red_fix_labels`, #1751, lib/red-fix.mjs) and the open alerts (`alerts`,
 * readAlerts; `error` when they could not be read): a PASS naming the setting, a WARN naming each open alert that starts
 * none and why: somebody Pendulum does not trust opened, last edited or labelled it, or its one Objective has ended.
 */
export function redFixVerdict({ labels = [], alerts = [], error = null }) {
  if (!labels.length) return PASS("red fixes", "PENDULUM_RED_FIX_LABELS is empty: an issue that says the default branch is red starts no work by itself");
  const set = `PENDULUM_RED_FIX_LABELS is ${labels.map((l) => `\`${l}\``).join(", ")}`;
  if (error) return WARN("red fixes", `${set}, but the open issues carrying them could not be read (${error}), so none starts its fix`, "give the token Issues read on the repository");
  const free = alerts.filter((a) => !a.taken);
  const refused = free.filter((a) => !a.vetted).map((a) => `#${a.number}`);
  const tried = free.filter((a) => a.vetted && a.tried).map((a) => `#${a.number}`);
  if (!refused.length && !tried.length) return PASS("red fixes", `${set}: an open issue with one gets one Objective that fixes the default branch`);
  const why = [...(refused.length ? [`${refused.join(", ")}: opened, last edited or labelled by somebody who cannot push`] : []), ...(tried.length ? [`${tried.join(", ")}: still open after the Objective filed for it ended`] : [])];
  return WARN("red fixes", `${set}; no fix starts for ${why.join("; ")}`, "take each over (assign it, or file an Objective that cites it); closing and reopening one whose Objective ended starts another");
}

/**
 * The zone visible times are written in (#586, lib/clock.mjs timeZone), from the repository's settings as a stage reads
 * them (`settings`): a PASS naming it and where each route takes it when no Objective's own zone line names one; a WARN
 * when PENDULUM_TIME_ZONE names no IANA zone, which every route then ignores.
 */
export function timeZoneCheck(settings = {}) {
  const given = input("time_zone", { env: settings }).trim();
  const named = given ? timeZoneName(given) : null;
  const objective = "an Objective whose body starts with the zone line pendulum-file writes (`pendulum zone`) uses that zone instead";
  const fallback = `this machine's zone (${machineZone()}) in local mode, UTC on Actions and in the cloud sandbox`;
  if (named) return PASS("time zone", `visible times are written in ${named} (PENDULUM_TIME_ZONE); ${objective}`);
  if (!given) return PASS("time zone", `PENDULUM_TIME_ZONE is not set: visible times are written in ${fallback}; ${objective}`);
  return WARN("time zone", `PENDULUM_TIME_ZONE ${JSON.stringify(given.slice(0, 60))} is no IANA time zone name, so it is ignored: visible times are written in ${fallback}`, "set it to a zone name such as America/Los_Angeles (the tz database's), or remove it");
}

/**
 * The limits a person owns in force (#423, inputs.mjs OWNER_LIMITS), from the settings as a stage reads them (`inputs`,
 * resolveInputs): one PASS; in local mode with the local stage's settings (`stage`, local.mjs baseEnv's) the two local
 * ones as well, and a WARN when the outage bound (PENDULUM_LOCAL_OUTAGE_HOURS) is not under the claim pause
 * (claim_pause_hours), so the dispatcher's Block would come first and name a quiet claim rather than the outage, or when
 * the in-place wait (PENDULUM_LOCAL_WAIT_MINUTES) is not under the outage bound, so a stage that waits it out ends paused
 * already past the bound and is Blocked at once. The wait's own maximum keeps it under the least claim pause.
 */
export function ownerLimitChecks({ inputs, local = false, stage = {} }) {
  const h = (ms) => `${Number((ms / 3600_000).toFixed(2))} h`;
  const min = (ms) => `${Number((ms / 60_000).toFixed(2))} min`;
  const { stall } = inputs;
  const lines = [
    `a usage limit waited out in place ${inputs.usageLimitWaits} time(s) per pass, and on Actions and the cloud sandbox a reset over ${min(inputs.usageLimitMoveMs)} away moves to a free account`,
    `a quiet local claim Blocked after ${h(inputs.claimPauseMs)}`,
    `${inputs.maxParts} part(s) per Objective at most`,
    `a queue check's step hung past ${stall.factor} x its normal duration and at least ${min(stall.floorMs)} over it, a queue commit with no CI begun stalled after ${min(stall.queueMs)}`,
  ];
  const own = local ? localLimits(stage) : null;
  if (own) lines.push(`a local stage waits in place ${min(own.waitMs)}, and an Objective paused on one outage Blocks after ${h(own.outageMs)}`);
  const rows = [PASS("owner limits", `${lines.join("; ")} (the settings in docs/INSTALL.md and docs/LOCAL.md)`)];
  if (own && own.waitMs >= own.outageMs) rows.push(WARN("owner limits", `PENDULUM_LOCAL_WAIT_MINUTES (${min(own.waitMs)}) is not under PENDULUM_LOCAL_OUTAGE_HOURS (${h(own.outageMs)}), so a stage that waits out an outage in place ends paused past the outage bound and is Blocked at once`, "lower PENDULUM_LOCAL_WAIT_MINUTES under PENDULUM_LOCAL_OUTAGE_HOURS, or raise PENDULUM_LOCAL_OUTAGE_HOURS"));
  if (own && own.outageMs >= inputs.claimPauseMs) rows.push(WARN("owner limits", `PENDULUM_LOCAL_OUTAGE_HOURS (${h(own.outageMs)}) is not under claim_pause_hours (${h(inputs.claimPauseMs)}), so a long outage meets the dispatcher's Block for a quiet claim first, which does not name the outage`, "lower PENDULUM_LOCAL_OUTAGE_HOURS under claim_pause_hours, or raise claim_pause_hours"));
  return rows;
}

/**
 * How doctor reads a worker secret's SOURCE: `worker_secret_values` (a job, a stage), else, off Actions, this shell,
 * where local mode reads only the SOURCEs machine.json's `secrets` lists (`allowed`; null: no such gate). `barred(s)`:
 * a SOURCE this shell holds but serve would not hand the worker (localEnvChecks names it), so no row reads it.
 */
export function secretLookup({ inputs, env = process.env, allowed = null }) {
  const values = parseSecretValues(inputs.workerSecretValues);
  const barred = (s) => !!allowed && !allowed.includes(s) && !values.has(s);
  return { values, barred, lookup: (s) => values.get(s) ?? (env.GITHUB_ACTIONS || barred(s) ? undefined : env[s]) };
}

/**
 * The gateway relay (lib/gateway-relay.mjs), when the worker secrets carry a Vercel AI Gateway or OpenRouter key: it is relayed, never handed
 * over, so a harness the relay does not reach yet, or a machine without its forwarder's tools, Blocks every stage.
 */
export function gatewayRelayChecks({ inputs, env = process.env, which = whichSync, allowed = null }) {
  // Such a key under any other name (another case, or such a key's value): withheld from the worker.
  const ws = workerSecrets({ spec: inputs.workerSecrets, lookup: secretLookup({ inputs, env, allowed }).lookup, pendulumKey: "" });
  const odd = unrelayedGatewayKeys(ws.env);
  const out = odd.length ? [WARN("gateway relay", `${odd.map(nameLabel).join(", ")}: a Vercel AI Gateway or OpenRouter key under a name other than ${RELAYED_LABEL}, so the worker never gets it (such a key is only ever relayed)`, `opt the key in as ${Object.values(RELAY_PROVIDERS).map((p) => `${p.names[0]}=SOURCE`).join(" or ")}, the names Pendulum relays`)] : [];
  const relayed = parseWorkerSecrets(inputs.workerSecrets).entries.filter((e) => RELAYED_NAMES.includes(e.name)).map((e) => e.name);
  if (!relayed.length) return out;
  const relayedAs = relayed.join(" and ");
  const missing = ["bwrap", "socat"].filter((b) => !which(b, { PATH: SAFE_PATH }) && !(env.GITHUB_ACTIONS ? null : which(b, env)));
  return [...out, missing.length ? WARN("gateway relay", `${relayedAs} is relayed through a forwarder in each command's sandbox, which needs ${missing.join(" and ")} here: every stage Blocks before its run`, `install ${missing.map((b) => (b === "bwrap" ? "bubblewrap" : b)).join(" ")} (the Action does on GitHub's hosted runners)`) : PASS("gateway relay", `${relayedAs} stays in Pendulum's process; the worker's shell gets a relay token and PENDULUM_GATEWAY_URL, and each call counts against max_usd`)];
}

/**
 * The worker secrets (lib/worker-secrets.mjs), when `worker_secrets` names any: each refused entry, each SOURCE with no
 * value here and each value equal to Pendulum's own decision key (Vercel AI Gateway or OpenRouter) (compared in constant time, in this process; the worker
 * withholds it) is a WARN, and a gateway key under the unprefixed name (worker-relay.mjs unprefixedGatewayKey) a FAIL;
 * else one PASS naming what reaches the worker's shell. Values: `worker_secret_values` (a job,
 * a stage), else, off Actions, this shell's variables (a developer's doctor run for local mode). Names only, never a value.
 */
/** The PENDULUM_LOCAL_ENV names that are a worker secret's NAME or SOURCE (`spec`, worker_secrets). */
export function localEnvWorkerNames(spec, localEnv) {
  const named = new Set(parseWorkerSecrets(spec).entries.flatMap((e) => [e.name, e.source]));
  return String(localEnv || "").split(/[\s,]+/).filter((n) => n && named.has(n));
}

export function workerSecretChecks({ inputs, env = process.env, pendulumKey = () => pendulumKeys({ inputs, env }), allowed = null }) {
  if (!String(inputs.workerSecrets || "").trim()) return [];
  // A SOURCE machine.json's `secrets` does not list is localEnvChecks's to name, not missing here (secretLookup).
  const { barred, lookup } = secretLookup({ inputs, env, allowed });
  const ws = workerSecrets({ spec: inputs.workerSecrets, lookup, pendulumKey: pendulumKey() });
  ws.missing = ws.missing.filter((n) => !ws.entries.some((e) => e.name === n && barred(e.source)));
  const out = [];
  for (const r of ws.refused) out.push(WARN("worker secrets", `refused ${refusedEntry(r)}: ${REFUSAL_TEXT[r.code]}`, "remove it from worker_secrets (PENDULUM_WORKER_SECRETS); pass a key of its own as NAME=SOURCE"));
  // A gateway key under the unprefixed name: a FAIL, so the work stage's job checks Block before any run.
  const renamed = unprefixedGatewayKey(ws.env);
  if (renamed) out.push(FAIL("worker secrets", renamed.reason, `in worker_secrets (PENDULUM_WORKER_SECRETS) rename ${renamed.name}=SOURCE to ${renamed.to}=SOURCE`));
  if (ws.missing.length) out.push(WARN("worker secrets", `no value here for ${ws.missing.map(nameLabel).join(", ")}`, "on Actions and in a cloud sandbox add a SOURCE=value line for each to the repository secret PENDULUM_WORKER_SECRET_VALUES (the workflow passes it as worker_secret_values); in local mode export each in the shell that runs pendulum serve"));
  if (ws.pendulumKey.length) out.push(WARN("worker secrets", `${ws.pendulumKey.map(nameLabel).join(", ")}: the same value as Pendulum's own decision key (Vercel AI Gateway or OpenRouter), so the worker does not get it`, "give the worker a dedicated key with a budget of its own; Pendulum's PENDULUM_VERCEL_AI_GATEWAY_KEY and PENDULUM_OPENROUTER_API_KEY stay Pendulum's"));
  const given = ws.entries.filter((e) => ws.env[e.name] !== undefined && e.name !== renamed?.name);
  // PENDULUM_LOCAL_ENV naming a worker secret would hand it to every local stage's every command (lib/local.mjs
  // localBaseEnv leaves such names out; the warning says why the stage does not get it).
  const shared = localEnvWorkerNames(inputs.workerSecrets, env.PENDULUM_LOCAL_ENV);
  if (shared.length) out.push(WARN("worker secrets", `PENDULUM_LOCAL_ENV names ${shared.map(nameLabel).join(", ")}, a worker secret: local mode leaves it out of every stage's environment, so only the worker's shell gets it`, "remove it from PENDULUM_LOCAL_ENV; worker_secrets alone opts it in"));
  // Pendulum redacts and masks only values of eight characters or more (inputs.mjs secretForms): a shorter one would mask
  // ordinary text, so it goes unprotected.
  const short = given.filter((e) => ws.env[e.name].length < 8);
  if (short.length) out.push(WARN("worker secrets", `${short.map((e) => nameLabel(e.name)).join(", ")}: a value under 8 characters, which Pendulum cannot redact or mask in what it posts, stores or pushes`, "use a real key: a gateway key is far longer"));
  if (given.length && !out.length) out.push(PASS("worker secrets", `${given.map(secretLabel).join(", ")} reach the worker's shell; any code it runs can spend them, so each must be a dedicated key with a budget`));
  return out;
}

/**
 * The Copilot token must not write to the repository: Copilot runs as the harness, which holds no GitHub write access,
 * and adopters often supply a classic token. Three requests no token can complete (each body is invalid) are refused
 * with 422 where the token may write issues, pull requests or contents, and 403 or 404 where it may not. Any other
 * answer FAILs: the token is not shown to be read-only.
 */
export async function copilotWriteProbe({ repo, token }) {
  if (!repo) return FAIL("copilot token", "no repository to probe", "run doctor with --repo");
  // Each is checked for permission before its body (git/refs, for one, validates the body first: not a probe).
  const probe = (path, method = "POST") => rest(`repos/${repo}/${path}`, { token, method, body: {} }).then(() => 201, (e) => e.status || 0);
  const got = { issues: await probe("issues"), "pull requests": await probe("pulls"), contents: await probe("contents/.pendulum-write-probe", "PUT") };
  const writes = Object.entries(got).filter(([, st]) => st === 422 || st === 201).map(([k]) => k);
  if (writes.length) return FAIL("copilot token", `the Copilot token can write ${writes.join(", ")} in ${repo}`, "use a fine-grained token with only the Copilot Requests permission and no repository access");
  const unclear = Object.entries(got).filter(([, st]) => st !== 403 && st !== 404);
  if (unclear.length) return FAIL("copilot token", `the write probes answered ${unclear.map(([k, st]) => `${k} HTTP ${st || "nothing"}`).join(", ")}`, "check the token: it must be refused (403 or 404) on every repository write");
  return PASS("copilot token", `cannot write issues, pull requests or contents in ${repo}`);
}

/**
 * The Codex gateway key, checked for free: the gateway's Codex model list (`GET /codex/v1/models`, which Codex itself
 * reads at start) with the key bills nothing. 401 or 403 FAIL (the key is rejected); any other non-200 or no answer WARN.
 */
export async function gatewayKeyProbe(key, { fetchFn = fetch } = {}) {
  // An OpenRouter key here would go to Vercel: never sent.
  if (OPENROUTER_KEY_SHAPE.test(String(key))) return FAIL("codex gateway key", "PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY holds an OpenRouter key (sk-or-), not sent to the Vercel AI Gateway", "set a Vercel AI Gateway key there (gh secret set PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY)");
  let status;
  try {
    status = (await fetchFn(`${VERCEL_GATEWAY_CODEX_URL}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) })).status;
  } catch {
    status = 0;
  }
  if (status === 200) return PASS("codex gateway key", "the Vercel AI Gateway accepts PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY (its Codex model list, no charge)");
  if (status === 401 || status === 403) return FAIL("codex gateway key", `the Vercel AI Gateway refused PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY (HTTP ${status})`, "make a new Vercel AI Gateway key in the Vercel team that holds the credits, then gh secret set PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY");
  return WARN("codex gateway key", status ? `the gateway's model list answered HTTP ${status}` : "the gateway did not answer", "run doctor --probe again; an Objective would fail the same way if it persists");
}

/** One-call probe: the resolved model and whether usage output is present. */
export async function probeHarness({ inputs, env = process.env }) {
  const h = inputs.harness;
  const bin = await onPath(CLI[h].bin);
  if (!bin) return FAIL(`${h} cli`, `${CLI[h].bin} not on PATH`, `npm install -g ${CLI[h].pkg}`);
  let cred;
  try {
    cred = await credentialEnv({ harness: h, credential: inputs.credential, inputs, env });
  } catch (e) {
    return FAIL(`${h} probe`, e.message, "see the credential line above");
  }
  // Codex where the agent uid exists (a runner, a cloud sandbox): as the agent, in its own sandbox, as a run gets it.
  let runner;
  try {
    runner = h === "codex" ? await probeRunner(env) : null;
  } catch (e) {
    return FAIL(`${h} probe`, `Codex's run sandbox could not be prepared: ${String(e.message).slice(0, 200)}`, "see the codex sandbox lines above");
  }
  const { cmd, args, stdin, env: extra } = harnessCommand({ harness: h, model: inputs.model, prompt: "Reply with the single word ok.", maxUsd: 0.5, gateway: codexGatewayOf(h, cred.env), runner });
  // The job's env with every secret removed, then the one credential the harness runs on (as the worker's run gets it).
  const childEnv = { ...scrubbedEnv(env), ...cred.env, ...extra };
  const [runCmd, runArgs] = runner ? runnerLaunch(runner, cmd, args, childEnv.PATH) : [cmd, args];
  const r = await exec(runCmd, runArgs, { env: childEnv, input: stdin, timeoutMs: 180_000, ...(runner ? { cwd: runner.clone, agentExtra: [...MODEL_SECRET_KEYS, ...Object.keys(extra)] } : {}) });
  const rec = parseUsage(h, r.stdout, inputs.model || null, r.code ?? 1);
  if (rec.refusal) return FAIL(`${h} probe`, refusalReason(rec.refusal), "an Objective would Block on the same refusal: fix the credential's account or the model setting first");
  if (r.code !== 0 && !rec.ok) return FAIL(`${h} probe`, `exit ${r.code}: ${String(r.stderr).slice(-200).trim()}`, "check the credential and the CLI version");
  const usage = rec.usd !== null ? `$${rec.usd}` : rec.tokens.input !== null ? `${rec.tokens.input} input tokens, ${rec.basis}` : "no usage output";
  return (rec.usd !== null || rec.tokens.input !== null || h === "copilot" ? PASS : WARN)(`${h} probe`, `model ${rec.model ?? "default"}, ${usage}`, "usage output missing: update the CLI");
}

// ----------------------------------------------------------------- github

/**
 * The secrets a job needs, by name: the App's two and the harness credentials the workflow names. An entry that is a list
 * is met by any one of its names (Codex: the gateway key or CODEX_API_KEY).
 */
export function neededSecrets(inputs, accounts = "") {
  const app = ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"];
  if (localRoute(inputs.route)) return app; // The local workflow only wakes other repositories.
  const reviewer = repositoryReviewer(inputs);
  const required = new Set([inputs.harness]);
  if (reviewer.from === "setting") required.add(reviewer.harness);
  const declared = routeAccounts(accounts);
  const kind = (h) => (h === "claude" && inputs.credential === "plan" ? "plan" : "api");
  // Each account's own (lib/accounts.mjs routeSecretSuffix, #267): each required harness's declared accounts, else its
  // one account on today's secrets, and every other harness's declared accounts.
  const cred = [];
  for (const h of Object.keys(ROUTE_SECRETS)) {
    const names = declared.ok && declared.accounts[h].length ? declared.accounts[h] : required.has(h) ? [h] : [];
    for (const name of names) for (const n of ROUTE_SECRETS[h][kind(h)]) cred.push(Array.isArray(n) ? n.map((x) => `${x}${routeSecretSuffix(name, h)}`) : `${n}${routeSecretSuffix(name, h)}`);
  }
  return [...app, ...cred];
}

/**
 * The accounts a repository declares for GitHub Actions and the cloud sandbox (PENDULUM_ACCOUNTS in its workflow file,
 * lib/accounts.mjs routeAccounts, #267): none, a FAIL naming why the declaration cannot be used, or a PASS naming each
 * harness's accounts and how a stage's account is picked (`auto`: PENDULUM_AUTO_ACCOUNT, #268; a value that is neither 1
 * nor 0 is a WARN, and leaves it off). Names only; secretChecks checks each one's secret by name.
 */
export function routeAccountChecks(accounts = "", auto = "") {
  const d = routeAccounts(accounts);
  if (!d.ok) return [FAIL("accounts", d.problem, 're-render the workflow with setup\'s --accounts set to a JSON object of each harness\'s account names, such as {"claude": ["claude", "claude-2"]}, and merge it (docs/INSTALL.md, Several accounts)')];
  const setting = routeAutoSetting({ PENDULUM_AUTO_ACCOUNT: auto });
  const warn = setting.problem ? [WARN("automatic account choice", setting.problem, "re-render the workflow with setup's --auto-account on or off and merge it (docs/INSTALL.md, Several accounts)")] : [];
  if (!d.declared) return warn;
  const each = Object.entries(d.accounts).filter(([, l]) => l.length).map(([h, l]) => `${h}: ${l.join(", ")} (default ${l[0]})`);
  const how = setting.on ? "the one a trusted pendulum:account:<name> label pins, else a free one by automatic account choice (PENDULUM_AUTO_ACCOUNT)" : "its harness's default or the one a trusted pendulum:account:<name> label pins";
  return [PASS("accounts", `${each.join("; ")}: on GitHub Actions and the cloud sandbox each stage runs on one, ${how}, and gets only that account's secrets`), ...warn];
}
/**
 * Pendulum's account holds issue (lib/route-holds.mjs, #268), with automatic account choice on and accounts declared: a
 * WARN for more than one (only the oldest locked one is read; Pendulum retires the rest at its next usage limit) or an
 * unlocked one (on GitHub Actions its holds count for nothing), a PASS otherwise. `self`: the App's bot login when known,
 * else any bot's issue with the title counts. One labelled issues query; a failed read is a WARN.
 */
export async function holdsIssueChecks({ repo, opts = {}, accounts = "", auto = "", self = null }) {
  if (!routeAutoSetting({ PENDULUM_AUTO_ACCOUNT: auto }).on || !routeAccounts(accounts).declared) return [];
  let list;
  try {
    list = (await rest(`repos/${repo.full}/issues?labels=${encodeURIComponent(HOLDS_LABEL)}&state=all&sort=created&direction=asc&per_page=100`, opts)) || [];
  } catch (e) {
    return [WARN("account holds", `could not read Pendulum's holds issue (${String(e.message).slice(0, 100)})`, "run doctor with a token that can read the repository's issues")];
  }
  return holdsIssueVerdict(list, { self });
}

/** holdsIssueChecks' rows from the labelled issues `list`: Pendulum's own (by `self`, else any App's), how many, locked. */
export function holdsIssueVerdict(list, { self = null } = {}) {
  const key = (l) => String(l ?? "").toLowerCase();
  const ours = list.filter((i) => !i.pull_request && i.title === HOLDS_TITLE && (self ? key(i.user?.login) === key(self) : i.user?.type === "Bot")).sort((a, b) => a.number - b.number);
  if (!ours.length) return [PASS("account holds", "no holds issue yet: Pendulum opens it, closed and locked, at the first usage limit on an account")];
  const out = [];
  if (ours.length > 1) out.push(WARN("account holds", `${ours.length} holds issues (${ours.map((i) => `#${i.number}`).join(", ")}): only the oldest locked one is read`, "leave them: Pendulum retitles and closes the others at its next usage limit"));
  const open = ours.filter((i) => i.locked !== true);
  if (open.length) out.push(WARN("account holds", `${open.map((i) => `#${i.number}`).join(", ")} is not locked, so on GitHub Actions its holds count for nothing`, `lock it: gh issue lock ${open[0].number} --reason resolved`));
  return out.length ? out : [PASS("account holds", `#${ours[0].number}, Pendulum's own and locked`)];
}
const secretName = (n) => (Array.isArray(n) ? n.join(" or ") : n);

/** The contexts and status functions a workflow's expressions use beside the expression library's own functions. */
const EXPRESSION_CONTEXTS = ["github", "env", "vars", "secrets", "inputs", "steps", "job", "jobs", "runner", "matrix", "strategy", "needs"];
const EXPRESSION_FUNCTIONS = [...["always", "success", "failure", "cancelled"].map((name) => ({ name, minArgs: 0, maxArgs: 0 })), { name: "hashFiles", minArgs: 1, maxArgs: 255 }];

/**
 * How a workflow file's expressions read the `secrets` context, parsed with GitHub's expression library: `names`, each
 * secret named by its fixed name (`secrets.NAME`), and `dynamic`, each expression that reads it any other way (an index
 * such as `secrets[format(...)]`, or the whole context): GitHub then sends the job every repository and organization
 * secret. An expression the library cannot parse counts as dynamic when its text holds `secrets` not followed by `.NAME`.
 */
export function secretReferences(text) {
  const names = new Set();
  const dynamic = [];
  const exprs = [];
  const walk = (v, key) => {
    if (typeof v === "string") exprs.push(...expressionsOf(v, key === "if"));
    else if (Array.isArray(v)) v.forEach((x) => walk(x));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(parseYaml(text));
  const visit = (n, parent) => {
    if (!n || typeof n !== "object") return;
    if (n instanceof ContextAccess && n.name?.lexeme?.toLowerCase() === "secrets") {
      const named = parent instanceof IndexAccess && parent.expr === n && parent.index instanceof Literal && parent.index.token?.type === TokenType.IDENTIFIER;
      if (named) names.add(String(parent.index.literal.coerceString()));
      return named;
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) {
        for (const x of v) if (visit(x, n) === false) return false;
      } else if (v instanceof Object && visit(v, n) === false) return false;
    }
    return true;
  };
  for (const src of exprs) {
    let ok;
    try {
      ok = visit(new Parser(new Lexer(src).lex().tokens, EXPRESSION_CONTEXTS, EXPRESSION_FUNCTIONS).parse(), null) !== false;
    } catch {
      ok = !/\bsecrets\b(?!\s*\.\s*[A-Za-z_])/i.test(src);
      for (const m of src.matchAll(/\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/gi)) names.add(m[1]);
    }
    if (!ok) dynamic.push(src.trim());
  }
  return { names, dynamic };
}

/**
 * The workflow file's secret references (secretReferences): a FAIL for any expression that reads `secrets` by a
 * computed name or whole, since GitHub then sends every repository and organization secret to a job that runs
 * model-written code; with accounts declared (its env block's PENDULUM_ACCOUNTS) or rendered, a FAIL when its jobs were
 * rendered for other accounts (an account step's `rendered_accounts`, accounts.mjs routeAccountsText) or do not name a
 * declared account's secret (routeCredentialSecrets): a re-render is needed after every change to PENDULUM_ACCOUNTS.
 */
export function workflowSecretChecks(text) {
  let doc;
  try {
    doc = parseYaml(text) || {};
  } catch {
    return [];
  }
  const out = [];
  const { names, dynamic } = secretReferences(text);
  const rerender = "re-render the workflow with this release's setup (setup --apply workflow, docs/INSTALL.md, Upgrade), merge it, then run doctor";
  if (dynamic.length) out.push(FAIL("workflow secrets", `${dynamic.length} expression(s) read secrets by a computed name or whole (${dynamic[0].slice(0, 120)}), so GitHub sends every repository and organization secret to the jobs that hold them, model-written code's included`, `${rerender}: it names each secret by its fixed name`));
  else out.push(PASS("workflow secrets", "every secret is named by its fixed name, so a job gets only the secrets it names"));
  const raw = doc.env?.PENDULUM_ACCOUNTS;
  const accounts = raw == null ? "" : typeof raw === "object" ? JSON.stringify(raw) : String(raw);
  const declared = routeAccounts(accounts);
  const steps = Object.values(doc.jobs || {}).flatMap((j) => (Array.isArray(j?.steps) ? j.steps : [])).filter((st) => st?.with?.mode === "account");
  const rendered = [...new Set(steps.map((st) => routeAccountsText(st.with.rendered_accounts)))];
  if (!declared.ok || (!declared.declared && rendered.every((r) => !r))) return out;
  const want = routeAccountsText(accounts);
  const missing = declared.declared ? [...new Set(Object.keys(ROUTE_CREDENTIAL_INPUTS).flatMap((k) => routeCredentialSecrets(k, declared).map((x) => x.secret)))].filter((n) => !names.has(n)) : [];
  const stale = !steps.length || rendered.some((r) => r !== want);
  if (missing.length || stale) out.push(FAIL("workflow accounts", `${declared.declared ? "PENDULUM_ACCOUNTS declares other accounts than" : "PENDULUM_ACCOUNTS declares none, but"} the workflow's jobs were rendered for${missing.length ? `: they do not name ${missing.join(", ")}` : ""}, so a stage on ${declared.declared ? "a declared account" : "any account"} gets no credential and Blocks`, rerender));
  else if (declared.declared) out.push(PASS("workflow accounts", "the jobs name each declared account's secrets by name and pass a stage only its account's"));
  return out;
}

/**
 * The local route's wake row (#1502), from the secret `names` the repository's workflow can read (a Set): the cross-wake
 * job an issue closing runs mints the App's token for each repository whose Objective it blocked from
 * PENDULUM_APP_ID and PENDULUM_APP_PRIVATE_KEY, so without them no such Objective wakes before its own schedule.
 */
export function wakeSecretsVerdict(names) {
  const missing = ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"].filter((n) => !names.has(n));
  if (missing.length) return WARN("wake secrets", `missing ${missing.join(", ")}: an issue closing here wakes no Objective it blocks in another repository, which waits for its own schedule`, "run setup's app step (pendulum-setup), or add them: gh secret set NAME");
  return PASS("wake secrets", "an issue closing here wakes the Objectives it blocks in other repositories where the App is installed");
}

/** The local route's wake row (wakeSecretsVerdict), from the secret names listed with the developer's gh login. */
export async function wakeSecretsCheck({ repo }) {
  const names = await secretNames(repo).catch(() => null);
  if (!names) return WARN("wake secrets", "could not list secret names, so whether an issue closing here can wake Objectives in other repositories is unknown", "run doctor with a gh login that administers the repository");
  return wakeSecretsVerdict(names);
}

/** The secret names the repository's workflows can read: its own and the organization's visible to it. */
async function secretNames(repo) {
  // A repository a user owns has no organization: GitHub answers this list with 422, which means none, not unreadable.
  const own = rest(`repos/${repo.full}/actions/secrets?per_page=100`, {});
  const shared = rest(`repos/${repo.full}/actions/organization-secrets?per_page=100`, {}).catch((e) => {
    if (e?.status === 422) return { secrets: [] };
    throw e;
  });
  const lists = await Promise.all([own, shared]);
  return new Set(lists.flatMap((r) => r?.secrets || []).map((s) => s.name));
}

export async function secretChecks({ inputs, repo, accounts = "" }) {
  let names;
  try {
    names = await secretNames(repo);
  } catch (e) {
    return [WARN("secrets", `could not list secret names (${String(e.message).slice(0, 100)})`, "run doctor with a gh login that administers the repository")];
  }
  return secretsVerdict(names, inputs, accounts);
}

/** secretChecks' row from the secret `names` the repository can read (a Set): FAIL naming each needed one missing, else PASS. */
export function secretsVerdict(names, inputs, accounts = "") {
  const needed = neededSecrets(inputs, accounts);
  const missing = needed.filter((n) => ![].concat(n).some((x) => names.has(x)));
  const present = needed.map((n) => [].concat(n).filter((x) => names.has(x)).join(", "));
  return [missing.length ? FAIL("secrets", `missing ${missing.map(secretName).join(", ")} (repository, or organization secrets visible to it)`, "add them: gh secret set NAME, or at the organization with --repos") : PASS("secrets", `${present.join(", ")} exist; the job mints the App token`)];
}

/**
 * With a cloud sandbox and the vendor's credentials in this run: the snapshot storage now, this repository's and the
 * vendor project's, against the plan's limit when the vendor's API states one (Vercel's does not: its HTTP 402 is the
 * only sign). WARN at 80% of a stated limit. Without the credentials (a developer's run), or before the SDK is installed
 * for the adapter's lockfile (doctor installs nothing), nothing is read; the sweep job's summary shows the same numbers
 * every run.
 */
export async function sandboxStorageChecks({ inputs, repo, token = null, repoId = null, home = homedir(), read = vercelSdk }) {
  if (!inputs.sandbox || !inputs.vercelToken || !inputs.vercelTeamId || !inputs.vercelProjectId) return [];
  // Doctor changes nothing: opening the adapter would install its SDK first (the vercel sdk row says how).
  let installed;
  try {
    installed = read({ home }).installed;
  } catch {
    installed = false;
  }
  if (!installed) return [PASS("sandbox storage", "not read: the Vercel SDK is not installed yet (see the vercel sdk row)")];
  try {
    const { openSandbox } = await import("./lib/adapters/sandbox.mjs");
    const { storageReport, storageLine } = await import("./sweep.mjs");
    const adapter = await openSandbox(inputs.sandbox, { VERCEL_TOKEN: inputs.vercelToken, VERCEL_TEAM_ID: inputs.vercelTeamId, VERCEL_PROJECT_ID: inputs.vercelProjectId });
    const r = await storageReport(adapter, repoId ?? (await getRepo(repo, { token })).id);
    const limit = r.project?.limitBytes;
    if (Number.isFinite(limit) && limit > 0 && r.project.bytes >= 0.8 * limit) return [WARN("sandbox storage", storageLine(r), "run the sweep (workflow_dispatch with sweep: true), or raise the vendor plan")];
    return [PASS("sandbox storage", storageLine(r))];
  } catch (e) {
    return [WARN("sandbox storage", `not read (${e.code ?? e.status ?? "error"})`, "check the vendor's credentials")];
  }
}

/**
 * Whether the Vercel adapter's SDK is installed for its current lockfile (lib/adapters/vercel-sdk.mjs), in Pendulum's
 * cache. Never a FAIL: only the cloud-sandbox route loads it, and its first use there installs it.
 */
export function vercelSdkCheck({ home = homedir(), read = vercelSdk } = {}) {
  let sdk;
  try {
    sdk = read({ home });
  } catch (e) {
    return WARN("vercel sdk", `the adapter's lockfile could not be read (${e.code || e.message})`, "reinstall Pendulum");
  }
  if (sdk.installed) return PASS("vercel sdk", `installed for the adapter's lockfile, in ${sdk.dir}`);
  return PASS("vercel sdk", `not installed for the adapter's lockfile: the cloud-sandbox route's first use installs it into ${sdk.dir}, or run \`${sdkCommand()}\``);
}

/**
 * The App's granted permissions against the one list (app-token.mjs APP_PERMISSIONS): FAIL on a missing one, a read
 * included (checks and statuses: required checks are unreadable without them); WARN on workflows write and on anything
 * else beyond the list. Actions read is optional (cloud-sandbox logs), never extra.
 */
export function appPermissionChecks(app) {
  const out = [];
  // A personal account's App needs no projects (#199), so its list names none.
  const need = appPermissionsText({ userAccount: app.userAccount === true });
  out.push(app.missing?.length ? FAIL("app permissions", `missing ${app.missing.join(", ")}`, `edit the App's repository permissions (${need}) and accept the new permissions on the installation`) : PASS("app permissions", `${app.appSlug}: ${need}`));
  // Workflows write would let a branch change the workflow its own review job runs, including whom Pendulum trusts.
  // A warning, not a Block: an installed App with it keeps working until a person turns it off.
  if (app.extra?.some((p) => /workflow/i.test(p))) out.push(WARN("app permissions", `the App can write workflows (extra: ${app.extra.join(", ")})`, "turn the App's workflows permission off: a worker branch could change the workflow its review runs, and with it whom Pendulum trusts"));
  else if (app.extra?.length) out.push(WARN("app permissions", `extra permissions granted: ${app.extra.join(", ")}`, `remove them; Pendulum needs ${need}`));
  return out;
}

/**
 * Local red-check triage reruns a flaky red's failed jobs, which needs the token's Actions write (LOCAL.md). A
 * fine-grained token's permissions cannot be listed, so doctor makes a dry rerun: it asks GitHub to rerun the failed
 * jobs of workflow run 0, which no repository has, so nothing can rerun. A 403 is the token lacking Actions write: a
 * warning with the fix. A 404, GitHub's usual answer for that run, passes, saying what it saw (it does not prove the
 * permission: a token without it may get one too, and then the first flaky red's rerun is refused, said in its triage
 * line, and goes to the fix pass). Any other answer leaves it not verified, a warning.
 */
export async function rerunProbeCheck({ repo, token }) {
  const name = "triage rerun";
  const grant = "give the local token Actions read and write (LOCAL.md); without it GitHub refuses triage's rerun of a flaky red, which then goes to the fix pass or Blocks";
  let status = "an accepted request";
  try {
    await rest(`repos/${repo.full}/actions/runs/0/rerun-failed-jobs`, { token, method: "POST", body: {} });
  } catch (e) {
    if (e.status === 403 && !e.rateLimited) return WARN(name, "red-check triage is on, but the token cannot rerun CI jobs: GitHub refused a dry rerun (403)", grant);
    status = e.status || "no answer";
  }
  if (status === 404) return PASS(name, "GitHub did not refuse a dry rerun (404); a refusal at a real rerun is named in its triage line");
  return WARN(name, `not verified: GitHub answered a dry rerun with ${status}`, `red-check triage's rerun needs the token's Actions read and write; ${grant}`);
}

/**
 * Whether local mode's token can read what a stage reads with it on Actions (LOCAL.md lists Actions read as needed,
 * #1384): a CI job's log, for red-check triage and for the agent's CI requests (ci-request.mjs). `read` is how
 * probeActionsRead's read went: {ok: true} (a job's log read), {none: true} (no completed run with a job that ran
 * steps), or {error, at: "list" | "log"}. A 403 that is no rate limit, or a 404 to the listing itself, is the token
 * lacking Actions read: FAIL with the fix. A 404 to the log after the listing passed is a log GitHub no longer has
 * (expired, or never written): not verified, as is anything else.
 */
export function actionsReadCheck(read) {
  const name = "actions read";
  if (read?.ok) return PASS(name, "the token read a job's log of the repository's newest completed workflow run");
  if (read?.none) return WARN(name, "not verified: the repository has no completed workflow run with a job that ran steps", "run doctor again once a workflow has run; the token needs Actions read (LOCAL.md)");
  const e = read?.error;
  if (actionsRefused(e) && (e.status === 403 || read.at === "list")) return FAIL(name, `GitHub answered ${e.status} to a read of the repository's Actions: the token lacks Actions: read`, "give the local token Actions read (LOCAL.md); without it no stage can read a CI job's log, for red-check triage or for the agent");
  return WARN(name, `not verified: GitHub answered a read of a job's log with ${e?.status || "no answer"}`, "run doctor again; the token needs Actions read (LOCAL.md)");
}

/** The job a log is read from: one that ran (succeeded or failed) with steps, so GitHub has written its log. */
export const loggedJob = (jobs) => (jobs || []).find((j) => ["success", "failure"].includes(j.conclusion) && j.steps?.length > 0) ?? null;

/**
 * What a stage reads with the token, read once for actionsReadCheck: the newest completed workflow run, a job of it
 * that ran (loggedJob), and that job's log (github.mjs jobLogRead, as the stage reads it). Listing the runs alone
 * proves nothing: on a public repository it passes with no credential at all.
 */
export async function probeActionsRead({ repo, token }) {
  let at = "list";
  try {
    const runs = await rest(`repos/${repo.full}/actions/runs?status=completed&per_page=1`, { token });
    const run = runs?.workflow_runs?.[0];
    if (!run) return { none: true };
    const job = loggedJob((await rest(`repos/${repo.full}/actions/runs/${run.id}/jobs?per_page=100`, { token }))?.jobs);
    if (!job) return { none: true };
    at = "log";
    await jobLogRead(repo, job.id, { token });
    return { ok: true };
  } catch (error) {
    return { error, at };
  }
}

/**
 * What a stage reads of the checks, read with the token the loop uses on the default branch's newest commit
 * (checksReadCheck): its check runs and commit statuses (github.mjs checkRuns, commitStatuses), and for a required check
 * with neither, what makes it (triage.mjs checkSources). `{lacks, unseen}`, the required checks the token can't see
 * (unseenChecks), or `{error}`.
 */
export async function probeChecksRead({ inputs, repo, token }) {
  try {
    const [names, { head, older, runs }] = await Promise.all([inputs.ciChecks?.length ? inputs.ciChecks : requiredChecks(repo, { token }), headChecks(repo, token)]);
    if (!head) return { lacks: { checks: false, statuses: false }, unseen: [] };
    const lacks = tokenLacks(repo, token);
    if (!lacks.checks && !lacks.statuses) return { lacks, unseen: [] };
    const read = await checkSources({ repo, sha: head, names, checkRuns: runs, token, history: async () => older });
    const unseen = unseenChecks({ names, checkRuns: runs, ...read });
    // A producer may have been missed (`unsure`): not verified, never a check called unseen.
    return unseen.length && read.unsure ? { error: {} } : { lacks, unseen };
  } catch (error) {
    return { error };
  }
}

async function headChecks(repo, token) {
  const branch = (await getRepo(repo, { token })).default_branch;
  // As a stage's own look back (session.mjs history): the newest commits, the head first.
  const [head, ...older] = ((await rest(`repos/${repo.full}/commits?sha=${encodeURIComponent(branch)}&per_page=3`, { token })) || []).map((c) => c.sha);
  return { head, older, runs: head ? await commitChecks(repo, head, { token }) : [] };
}

/** Whether local mode's token sees the repository's checks, from probeChecksRead's answer: FAIL on a required check it can't see, WARN where one may come it could not. */
export function checksReadCheck({ lacks, unseen = [], error = null }) {
  const name = "checks read";
  if (error) return WARN(name, `not verified: GitHub answered a read of the default branch's checks with ${error.status || "no answer"}`, "run doctor again; the token needs the permissions LOCAL.md lists");
  if (unseen.length) return FAIL(name, `the token can't see required check(s) ${unseen.join(", ")}, which no workflow of the repository makes, so every Objective would Block after its review`, unseenWhy(lacks));
  if (lacks.statuses) return WARN(name, "the token can't read commit statuses: a required check that is one would Block every Objective", "give the local token Commit statuses: read (LOCAL.md)");
  return PASS(name, lacks.checks ? "the token reads the repository's checks from its workflow runs (GitHub shows a private repository's check runs to no fine-grained token) and its commit statuses" : "the token reads the repository's check runs and commit statuses");
}

/** Where a person grants local mode's token Issues write: GitHub's own page for fine-grained tokens. */
const ISSUES_GRANT = "on https://github.com/settings/personal-access-tokens open this repository's token, then under Repository permissions set Issues to Read and write (docs/LOCAL.md, Set it up, step 2)";

/**
 * Whether local mode's token may write the repository's issues and labels, as `file-plan`, `file-issue` and the local
 * loop do with it (#1485): a fine-grained token's Issues write grants both. GitHub lists no fine-grained token's own
 * permissions, and the repository's `permissions` it answers such a token with are its person's role, not the token's,
 * so doctor takes GitHub's answer to an issue with no title (probeIssuesWrite), which it refuses before anything is
 * created: 422 where the token may write issues, 403 (no rate limit) or 404 where it may not, as copilotWriteProbe
 * reads it. Any other answer leaves it not verified. `answer`: {status, rateLimited}.
 */
export function issuesWriteCheck({ status, rateLimited = false }, repoFull) {
  const name = "issues write";
  if (status === 422) return PASS(name, "the local token may write the repository's issues and labels: GitHub refused an issue with no title as invalid (422), not as forbidden");
  if (permissionRefused({ status, rateLimited }) || status === 404) return FAIL(name, `the local token lacks Issues write on ${repoFull}: GitHub answered ${status} to an issue with no title, so file-plan, file-issue and serve's issue and label writes are refused`, ISSUES_GRANT);
  return WARN(name, `not verified: GitHub answered an issue with no title with ${status || "no answer"}${rateLimited ? " (rate limited)" : ""}`, `run doctor again; the token needs Issues write: ${ISSUES_GRANT}`);
}

/** probeIssuesWrite's one request: an issue with no title, which GitHub refuses before it creates anything. */
export async function probeIssuesWrite({ repo, token }) {
  try {
    await rest(`repos/${repo.full}/issues`, { token, method: "POST", body: {}, noRateWait: true });
    return { status: 201 };
  } catch (e) {
    return { status: e.status || 0, rateLimited: !!e.rateLimited };
  }
}

/**
 * The `local token` row: whether serve can start on local mode's token. FAIL with none, with one that is not
 * fine-grained (lib/local.mjs fineGrainedToken, as serve's checkToken refuses it), or with one GitHub rejects (401 to
 * `answer`, probeIssuesWrite's: expired or revoked); else PASS, saying GitHub accepts it only on an answer that shows
 * it did (422, 201). The reach checkToken also refuses (another repository it can write) is serve's to check, by probes
 * doctor does not make.
 */
export function localTokenRow(repoFull, token, answer = null) {
  const name = "local token";
  const make = `create a fine-grained token for this one repository (${LOCAL_TOKEN_PERMISSIONS}) and save it with \`pendulum token set\` in the clone, or export PENDULUM_LOCAL_TOKEN (docs/LOCAL.md, Set it up, step 2)`;
  if (!token) return FAIL(name, `no token for ${repoFull}, so serve cannot start`, make);
  if (!fineGrainedToken(token)) return FAIL(name, `${NOT_FINE_GRAINED}, so serve refuses it`, make);
  if (answer?.status === 401) return FAIL(name, `GitHub rejected the token for ${repoFull} (401): it has expired or was revoked, so serve cannot start`, `make a new one: ${make}`);
  const took = answer?.status === 422 || answer?.status === 201;
  return PASS(name, took ? `a fine-grained token GitHub accepts for ${repoFull}` : `a fine-grained token for ${repoFull}, not rejected as expired or revoked (GitHub answered ${answer?.status || "nothing"})`);
}

/**
 * Local mode's token, what serve, every local stage, file-plan and file-issue use: localTokenRow, then, once that
 * passes, whether it may read CI job logs (actionsReadCheck) and see the checks (checksReadCheck), write issues and labels (issuesWriteCheck) and, unless no
 * decision call runs (decision_route off, or gateway with no key), rerun flaky reds' failed jobs (rerunProbeCheck).
 */
export async function localTokenChecks({ inputs, env, repo, token, probeRerun = rerunProbeCheck }) {
  const answer = token && fineGrainedToken(token) ? await probeIssuesWrite({ repo, token }) : null;
  const row = localTokenRow(repo.full, token, answer);
  if (row.status === "FAIL") return [row];
  const [rerun, actions, checks] = await Promise.all([
    deciderKind({ inputs, env }).name !== "off" ? probeRerun({ repo, token }) : null,
    probeActionsRead({ repo, token }),
    probeChecksRead({ inputs, repo, token }),
  ]);
  return [row, rerun, actionsReadCheck(actions), checksReadCheck(checks), issuesWriteCheck(answer, repo.full)].filter(Boolean);
}

/**
 * The ref the workflow's first `uses: clockgrove/pendulum@<ref>` calls (a step's, or a job's), read from the parsed YAML,
 * so a commented-out line is not one and a quoted value is; "" when there is none or the file does not parse.
 */
export function pendulumRef(text) {
  let doc;
  try {
    doc = parseYaml(String(text ?? ""));
  } catch {
    return "";
  }
  const jobs = doc && typeof doc.jobs === "object" ? Object.values(doc.jobs || {}) : [];
  for (const job of jobs) {
    for (const node of [job, ...(Array.isArray(job?.steps) ? job.steps : [])]) {
      const ref = /^clockgrove\/pendulum@(\S+)$/.exec(typeof node?.uses === "string" ? node.uses.trim() : "")?.[1];
      if (ref) return ref;
    }
  }
  return "";
}

/** A release tag's version (`vX.Y.Z` or `vX.Y.Z-pre`, logic.mjs RELEASE_TAG) without its v, or null for any other ref (a commit, a floating vX.Y, a branch). */
export const releaseOf = (ref) => (RELEASE_TAG.test(String(ref || "")) ? String(ref).slice(1) : null);

/**
 * The release the workflow's Action pin names (pendulumRef): a release tag's version, or for a commit pin those of the
 * `# vX.Y.Z` setup writes beside it (setup's usesTag); null for a bare commit, a floating tag or a branch.
 */
export function pinnedRelease(text) {
  const ref = pendulumRef(text);
  return releaseOf(ref) ?? (ref ? releaseOf(usesTag(text, `clockgrove/pendulum@${ref}`)) : null);
}

/** Update commands for the plugin, per harness: each marketplace is named `clockgrove` (docs/INSTALL.md, Upgrade). */
export const PLUGIN_UPDATE =
  "update the plugin, then start a new session: Claude Code `claude plugin marketplace update clockgrove && claude plugin update pendulum@clockgrove`; Codex `codex plugin marketplace upgrade clockgrove && codex plugin add pendulum@clockgrove`; Copilot `copilot plugin update pendulum@clockgrove`";

/**
 * The installed plugin (this process's, `version`) against the release the workflow pins: a session's skills and
 * scripts, and local mode's stages, are the plugin's, so one older than the pin follows an older Pendulum than the Action
 * runs. WARN when older, PASS otherwise; null when the workflow pins no release it names (pinnedRelease). A commit pin
 * names its release only in the comment beside it, which anyone may have written: a plugin that runs from that very
 * commit (`commit`, asked only then: release.mjs runningPendulum's) is the pinned release, whatever the comment says.
 */
export function pluginVersionCheck(text, version = PENDULUM_VERSION, commit = () => null) {
  const pin = pinnedRelease(text);
  const have = releaseOf(`v${version}`);
  if (!pin || !have) return null;
  const ref = pendulumRef(text);
  const pinned = releaseOf(ref) ? ref : `${ref.slice(0, 12)} (v${pin})`;
  if (!olderRelease(have, pin) || (!releaseOf(ref) && ref === commit())) return PASS("plugin version", `the installed plugin is v${version}; the workflow pins clockgrove/pendulum@${pinned}`);
  return WARN("plugin version", `the installed plugin is v${version}, older than clockgrove/pendulum@${pinned}, which the workflow pins: a session's skills and local mode's stages run the older release`, PLUGIN_UPDATE);
}

/**
 * Which decider this repository's stages use (lib/decider.mjs): a hosted provider's decision models with a usable key (the
 * Vercel AI Gateway's, else OpenRouter's), else the stage's own harness on its login (decision_route auto), else none. A
 * PASS each way; a local key file Pendulum refuses (any code but no-key) is a WARN, since a hosted provider was meant.
 */
export function deciderCheck({ inputs, env = process.env, home = homedir() }) {
  const kind = deciderKind({ inputs, env, home });
  const keyNames = HOSTED.map((h) => h.label).join(" or ");
  const offText = "every red goes to the fix pass, no drift check runs, every answer commit after the review gets a review pass, a send-back's conflict pass is checked by matching commits, a writer's comment resumes a Question unjudged, a red after a fix pass the exact checks cannot judge Blocks, any edit to an Objective's text after its plan makes it stale, a fix pass's toolchain change outside its scope is refused unjudged, a plan-time Question about another repository is answered by no comment, and a writer's comment no pass has read holds a reviewed PR's merge until the review stage applies it";
  if (kind.name === "off") return PASS("decision calls", kind.route === "off" ? `off (decision_route off): ${offText}` : `off: decision_route gateway and no ${keyNames} key (${kind.code}), so ${offText}`);
  const hosted = hostedOf(kind.name);
  // A key file Pendulum refuses (any code but no-key) is a WARN, even when another provider's key answers.
  const refused = HOSTED.map((p) => ({ p, code: providerKeyState(p, { inputs, env, home }).code })).filter((x) => x.code && x.code !== "no-key");
  const fileFix = (list) => `fix ${list.map((x) => `~/.config/pendulum/${x.p.keyFile}`).join(" and ")} as docs/LOCAL.md says (a regular file, chmod 600, in a ~/.config/pendulum no harness can read), or remove it`;
  if (hosted) {
    const text = `${hosted === GATEWAY ? "the " : ""}${hosted.label}'s decision models (triage ${inputs.triageModel || TRIAGE_MODEL}, drift ${inputs.driftModel || DRIFT_MODEL})${hosted !== GATEWAY ? ", sent with provider.data_collection deny" : ""}`;
    if (refused.length) return WARN("decision calls", `${text}; ${refused.map((x) => `${x.p.keyFile} refused (${x.code})`).join(", ")}`, fileFix(refused));
    return PASS("decision calls", text);
  }
  const harness = inputs.harness ? `the stage's own harness (${inputs.harness})` : "the stage's own harness";
  // On Copilot each such call is a prompt of its own: one premium request, billed to the seat as AI credits (#565).
  const copilot = inputs.harness === "copilot";
  const text = `${harness} on its login, one short call with no tools per question (triage, drift, the answer gate, the answer check, the fix-progress check, the edit check, the fence check, the comment check, the plan-answer check): no ${keyNames} key (${kind.code})${copilot ? "; on Copilot each call costs one premium request, billed to the seat as AI credits" : ""}`;
  if (refused.length) return WARN("decision calls", text, fileFix(refused));
  // Pendulum's own key, never a worker secret: the worker's keys are the worker's.
  const ownKey = env.GITHUB_ACTIONS ? "the workflow's `vercel_ai_gateway_key` or `openrouter_api_key` input (the repository secret PENDULUM_VERCEL_AI_GATEWAY_KEY or PENDULUM_OPENROUTER_API_KEY)" : "~/.config/pendulum/vercel-ai-gateway-key or openrouter-api-key as docs/LOCAL.md says";
  if (copilot) return WARN("decision calls", text, `give Pendulum its own Vercel AI Gateway or OpenRouter key (${ownKey}) so a hosted provider's decision models answer them, or set decision_route off to make none`);
  return PASS("decision calls", text);
}

/** Dollars as a doctor row shows them. */
const usd = (n) => `$${n.toFixed(2)}`;

/**
 * One OpenRouter key's limits (adapters/openrouter.mjs readKeyLimits, `r`) as a row named `row` about `what`: FAIL when
 * OpenRouter refuses the key or its limit (or the first budget that would refuse, a guardrail's or the workspace's) has
 * nothing left, so every call is refused; WARN when they could not be read, or for the worker's key (`worker`) with no
 * limit, since any code the worker runs can spend it; else PASS naming the limit, its period and what is left.
 */
export function openrouterLimitRow(row, what, r, { worker = false } = {}) {
  const keys = "https://openrouter.ai/settings/keys";
  if (r?.error === "auth") return FAIL(row, `OpenRouter refused ${what} (GET /api/v1/key)`, `make a new key at ${keys} and set it where Pendulum reads it`);
  if (!r?.limits) return WARN(row, `${what}: its limits could not be read (${r?.error ?? "no answer"})`, "run doctor again; a call would meet the same answer if it persists");
  const l = r.limits;
  const b = l.budget && l.budget.scope !== "key_limit" ? l.budget : null;
  const left = [l.remaining, b?.remaining].filter((n) => n !== null && n !== undefined);
  const least = left.length ? Math.min(...left) : null;
  const limit = l.limit === null ? "no limit of its own" : `${l.reset ? `a ${l.reset}` : "an all-time"} limit of ${usd(l.limit)}`;
  const text = `${what}: ${limit}, ${usd(l.usage)} used all-time${least !== null ? `, ${usd(least)} left` : ""}${b ? ` (the ${b.scope} budget, ${b.limit === null ? "no limit read" : usd(b.limit)}, refuses first)` : ""}`;
  if (least !== null && least <= 0) return FAIL(row, `${text}: spent, so OpenRouter refuses every call`, `raise the limit at ${keys} (or the budget that refuses), or wait for its reset`);
  if (worker && l.limit === null) return WARN(row, `${text}: any code the worker runs can spend it with no limit OpenRouter enforces`, `set a limit on that key at ${keys}`);
  return PASS(row, text);
}

/**
 * OpenRouter's key limits, read for free (GET /api/v1/key): Pendulum's own key when it answers the decision calls
 * (lib/decider.mjs deciderKeyState), and the worker's relayed OPENROUTER_API_KEY when the worker secrets give it a value.
 */
export async function openrouterLimitChecks({ inputs, env = process.env, home = homedir(), read = readKeyLimits, allowed = null }) {
  const out = [];
  // A key of another provider's shape (a Vercel AI Gateway key) is never sent to OpenRouter: it FAILs unread.
  const checked = async (row, what, key, opts) => {
    const other = Object.values(RELAY_PROVIDERS).find((p) => p.kind !== OPENROUTER.kind && p.keyShape.test(String(key)));
    if (other) return FAIL(row, `${what} holds a ${other.label} key, not sent to OpenRouter`, `put an OpenRouter key (sk-or-) there; a ${other.label} key goes under its own name`);
    return openrouterLimitRow(row, what, await read(key), opts);
  };
  const own = deciderKeyState({ inputs, env, home });
  // The worker's key as serve would hand it: never a SOURCE machine.json's `secrets` bars (`allowed`, secretLookup).
  const ws = workerSecrets({ spec: inputs.workerSecrets, lookup: secretLookup({ inputs, env, allowed }).lookup, pendulumKey: "" });
  const name = RELAY_PROVIDERS[OPENROUTER.kind].names.find((n) => ws.env[n]);
  if (own.key && own.provider === OPENROUTER) out.push(checked("openrouter key", "Pendulum's OpenRouter key (decision calls)", own.key));
  if (name) out.push(checked("openrouter worker key", `the worker's relayed ${name}`, ws.env[name], { worker: true }));
  return Promise.all(out);
}

/**
 * What a `permissions:` value gives the job token on repository contents: "read", "write" or "none" (a mapping without
 * `contents`, `{}` included); null when it is not set, so the level above (or the repository's default) applies; and
 * "unknown" for a value GitHub does not take.
 */
export function contentsAccess(perms) {
  if (perms === undefined || perms === null) return null;
  if (typeof perms === "string") return { "read-all": "read", "write-all": "write" }[perms.trim()] ?? "unknown";
  if (typeof perms !== "object" || Array.isArray(perms)) return "unknown";
  if (!Object.hasOwn(perms, "contents")) return "none";
  const v = typeof perms.contents === "string" ? perms.contents.trim() : "";
  return ["read", "write", "none"].includes(v) ? v : "unknown";
}

/**
 * The job token row: whether every job of pendulum.yml is read-only on repository contents, from the parsed workflow. A
 * job's own `permissions:` replaces the top level's (GitHub's rule); a job with neither gets the repository's default
 * token, which doctor does not count on (the default is a setting outside the file).
 */
export function jobTokenCheck(text) {
  const fix = "set permissions: contents: read (or none) at the top of pendulum.yml and in every job that sets its own; writes go through the App";
  let doc;
  try {
    doc = parseYaml(text);
  } catch (e) {
    return FAIL("job token", `could not read the workflow's permissions: ${e.message}`, "fix pendulum.yml's YAML");
  }
  const top = contentsAccess(doc?.permissions);
  const jobs = doc?.jobs && typeof doc.jobs === "object" && !Array.isArray(doc.jobs) ? Object.entries(doc.jobs) : [];
  const bad = [];
  for (const [id, job] of jobs.length ? jobs : [["(no jobs)", null]]) {
    const own = contentsAccess(job?.permissions);
    const access = own ?? top;
    if (access === "read" || access === "none") continue;
    const where = own === null ? "the top level's" : "its own";
    bad.push(access === null ? `${id} (no permissions here or at the top level, so the repository's default token)` : access === "write" ? `${id} (contents: write, ${where})` : `${id} (${where} permissions are no value GitHub takes)`);
  }
  return bad.length ? FAIL("job token", `a job's token may write repository contents: ${bad.join("; ")}`, fix) : PASS("job token", "every job's token reads repository contents at most");
}

/**
 * A workflow on pull_request (or pull_request_target) starts a job only for the review label the App applies: some job's
 * `if:` compares the event's label with REVIEW_LABEL. Read from the parsed jobs, so a comment naming the label is no guard.
 * Null when the workflow has no such trigger, or its YAML does not parse (the job token row FAILs on that).
 */
export function reviewGuardCheck(text) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch {
    return null;
  }
  if (!workflowEvents(doc).some((e) => e === "pull_request" || e === "pull_request_target")) return null;
  const guard = `github.event.label.name == '${REVIEW_LABEL}'`;
  const jobs = doc?.jobs && typeof doc.jobs === "object" && !Array.isArray(doc.jobs) ? Object.entries(doc.jobs) : [];
  const guarded = jobs.filter(([, job]) => typeof job?.if === "string" && job.if.includes(guard)).map(([id]) => id);
  return guarded.length ? PASS("workflow triggers", `pull_request trigger; the ${REVIEW_LABEL} label guards ${guarded.join(", ")}`) : WARN("workflow triggers", `pull_request trigger without the ${REVIEW_LABEL} label guard`, `the review job must be guarded by the label the App applies: if: ${guard}`);
}

/**
 * Whether the repository variable PENDULUM_APP_ID (APP_ID_VARIABLE, which `pendulum setup` writes beside the secret) names
 * the App the job runs as (`appId`, the app_id input): `pendulum report` reads it to tell Pendulum's App's comments from
 * another App's. On Actions only, where both are in reach without a call (`variable`: the `vars` input's value). A WARN with
 * the one-time write when it is missing or names another App; no row without an App id.
 */
export function appIdVariableCheck({ variable, appId, repo }) {
  const id = String(appId ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  const fix = `gh variable set ${APP_ID_VARIABLE} --repo ${repo.full} --body <the App's numeric id, the ${APP_ID_VARIABLE} secret's value> (setup's app step writes it for a new App)`;
  if (variable === null || variable === undefined || String(variable).trim() === "") return WARN("app id variable", `the repository variable ${APP_ID_VARIABLE} is not set, so \`pendulum report\` cannot tell Pendulum's App's comments from another App's without --app`, fix);
  if (String(variable).trim() !== id) return WARN("app id variable", `the repository variable ${APP_ID_VARIABLE} names another App than the app_id input`, fix);
  return PASS("app id variable", `${APP_ID_VARIABLE} names the App the jobs run as`);
}

/**
 * Local mode (#564): the repository variable PENDULUM_APP_ID, from the variables list doctor read (`listed`), else, the
 * list refused, read alone with the gh login's token (`fallback`, unless it is `token`, the one refused), and its local
 * copy for `pendulum report` saved or brought up to date (lib/app-id.mjs learnAppId). When a local App is configured,
 * the variable must name it so other machines can verify its records.
 */
export async function localAppIdCheck({ repo, listed, token = null, fallback = ghLoginToken, home = homedir(), appId = process.env.PENDULUM_LOCAL_APP_ID }) {
  const name = "app id variable";
  const fix = `${appIdSetLine(repo.full)} (setup's app step writes it for a new App)`;
  let r;
  try {
    r = await learnAppId(repo, { listed, token, fallback, home });
  } catch (e) {
    return WARN(name, `${APP_ID_VARIABLE} was not read (${e.status ? `HTTP ${e.status}` : String(e.message).slice(0, 80)})`, "run doctor again");
  }
  const local = appIdOf(appId);
  if (!listed?.vars && r.from === "unset" && !r.notId) return WARN(name, `${APP_ID_VARIABLE} could not be verified (HTTP 404)`, "give the token Variables: read, then run doctor again");
  if (local && r.from !== "forbidden" && r.id !== local) {
    const found = r.id ? `names App ${r.id}` : appIdWhyText(r);
    return FAIL(name, `${APP_ID_VARIABLE} ${found}. Other machines and \`pendulum report\` need it to verify the local App's records (PENDULUM_LOCAL_APP_ID ${local})`, fix);
  }
  const copy = r.copy ? `; \`pendulum report\` takes the local copy, ${r.copy} (${r.file}), meanwhile` : "";
  if (r.problem) return WARN(name, `the local copy of Pendulum's App id for \`pendulum report\` is not taken: ${r.problem}`, "fix it as said, then run doctor again: it saves the copy");
  if (r.from === "unset") return WARN(name, `the repository variable ${APP_ID_VARIABLE} ${appIdWhyText(r)}, so \`pendulum report\` cannot tell Pendulum's App's comments from another App's without --app${copy}`, fix);
  if (r.from === "forbidden") return r.copy ? PASS(name, `${APP_ID_VARIABLE} could not be read (neither the local token nor a gh login may read the repository's variables); \`pendulum report\` takes the local copy, ${r.copy} (${r.file})`) : WARN(name, `${APP_ID_VARIABLE} could not be read: neither the local token nor a gh login may read the repository's variables, so \`pendulum report\` has no App id (app-unreadable) and no local copy was saved`, "log in with gh (gh auth login) or give the local token Variables: read, then run doctor again");
  return PASS(name, `${APP_ID_VARIABLE} is ${r.id}${r.from === "variable-gh" ? " (read with the gh login: the local token may not read it)" : ""}; its local copy for \`pendulum report\` is ${r.file}${r.saved ? " (saved now)" : ""}`);
}

/**
 * The `issue dependencies` row from one `dependencies/blocked_by` read (`read`: `{}` answered, `{error}` refused or
 * failed, `{none: true}` no issue to read it on). Only GitHub's issue dependencies order Objectives, so a refusal
 * (logic.mjs dependenciesRefused: 404 or 410 unavailable, a 403 that is no rate limit a permission) FAILs with its fix:
 * otherwise every Queued Objective waits unpicked. Any other failure WARNs.
 */
export function dependenciesVerdict(read) {
  const name = "issue dependencies";
  if (read.none) return WARN(name, "the repository has no issue to read them on", "run doctor again once it has one");
  if (!read.error) return PASS(name, "GitHub's blocked_by relations can be read");
  const d = dependenciesRefused(read.error);
  if (d) return FAIL(name, d.cause, d.fix);
  return WARN(name, `could not read them (${read.error.rateLimited ? "rate limited" : `HTTP ${read.error.status || "no answer"}`})`, "run doctor again");
}

/**
 * The `waiting label` row (#1356) from the read of the Waiting label (`label`: GitHub's answer, null when absent). The
 * dispatcher puts it on a Queued Objective with an open Blocked-by dependency; GitHub makes it bare when first applied,
 * so one missing or with no description WARNs: setup creates it, or gives it its description.
 */
export function waitingLabelRow(label) {
  const name = PROJECTION.Waiting.label;
  if (!label) return WARN("waiting label", `${name} missing: GitHub makes it with no description when the dispatcher first applies it`, "setup --apply labels");
  if (!label.description) return WARN("waiting label", `${name} has no description`, "setup --apply labels");
  return PASS("waiting label", `${name}: ${label.description}`);
}

/**
 * The `project board` row from the board found (`project`, its Status options in `field`): a missing column FAILs,
 * every worker job running this row, but one whose cards are drawn in another column while it is missing
 * (reconcile.mjs PROJECTION `fallback`, columnOn: Waiting's, in Queued) WARNs, so a board made before it never Blocks.
 */
export function boardRow(project) {
  const names = (project.field?.options || []).map((o) => o.name);
  const missing = COLUMNS.filter((c) => !names.includes(c));
  const fallback = (c) => Object.values(PROJECTION).find((p) => p.column === c)?.fallback ?? null;
  const fix = "setup --apply project adds the Status options";
  if (missing.some((c) => !fallback(c))) return FAIL("project board", `${project.title} lacks ${missing.join(", ")}`, fix);
  if (missing.length) return WARN("project board", `${project.title} lacks ${missing.map((c) => `${c} (its cards show in ${fallback(c)})`).join(", ")}`, fix);
  return PASS("project board", `${project.title}: ${COLUMNS.join(", ")}`);
}

/** dependenciesVerdict's read: the blocked_by relations of the repository's newest issue, once. */
export async function dependenciesCheck({ repo, token }) {
  const newest = await rest(`repos/${repo.full}/issues?state=all&per_page=1`, { token }).catch((error) => ({ error }));
  if (newest?.error) return dependenciesVerdict({ error: newest.error });
  const n = Array.isArray(newest) ? newest[0]?.number : null;
  if (!n) return dependenciesVerdict({ none: true });
  return dependenciesVerdict(await blockedByRelations(repo, n, { token }).then(() => ({}), (error) => ({ error })));
}

export async function githubChecks(
  { inputs, repo, token, workflows = workflowFiles(repo, { token }), ownToken = null, app, notice = false, env = process.env, job = !!env.GITHUB_ACTIONS, local = backend(env).name === "local", probeRerun = rerunProbeCheck, accounts = env.PENDULUM_ACCOUNTS },
  read = { getRepo, workflowTokenChecks, mergeChecks, labelChecks, dependenciesCheck, findProject },
) {
  if (!token && env.GITHUB_ACTIONS) return [FAIL("app token", "no installation token", "set PENDULUM_APP_ID and PENDULUM_APP_PRIVATE_KEY secrets and pass them as app_id / app_private_key")];

  const decision = job || local ? [deciderCheck({ inputs, env })] : [];
  const allowed = local ? machineEnv().secrets : null;
  const appRows = appChecks({ inputs, repo, token, accounts, app });
  const repository = read.getRepo(repo, { token });
  const workflow = workflowText({ env, read: workflows.text, repository });
  const actions = { token: inputs.githubToken || token };
  // A loop reads its board with its own token (`ownToken`), which may see less than the one doctor runs with (#1980).
  // `hidden`: refused, or found by doctor's token alone. A local stage has only the loop's token to ask with, and a board
  // it can't find never stops it: labels carry the state.
  const board = (as) => read.findProject(repo, { token: as, project: inputs.project }).then((found) => ({ found }), (e) => ({ refused: graphqlRefused(e) }));
  const own = local && !job && ownToken ? ownToken : token;
  const project = board(own).then(async ({ found, refused }) => ({ found, hidden: !found && local && (refused || (own === token ? job : !!(await board(token)).found)) }));
  const groups = await Promise.all([
    appRows,
    local && !job && ownToken !== null ? localTokenChecks({ inputs, env, repo, token: ownToken, probeRerun }) : [],
    decision,
    job || local ? openrouterLimitChecks({ inputs, env, allowed }) : [],
    workflowRows({ inputs, repo, repository, workflow, local, job, env }),
    read.workflowTokenChecks({ repo, ...actions, workflows }),
    redRows({ inputs, repo, token, workflow, job, local }),
    read.mergeChecks({ inputs, repo, token, actions, repository, workflow, workflows, local }),
    read.labelChecks(repo, token, inputs.objectiveLabel),
    read.dependenciesCheck({ repo, token }),
    Promise.all([project, repository]).then(([p, data]) => projectCheck(p, data)),
    peopleChecks({ inputs, repo, token, notice }),
  ]);
  return groups.flat();
}

function appChecks({ inputs, repo, token, accounts, app }) {
  // A developer's run: the job mints the App token, so here the secrets are checked by name (the repository's and the
  // organization's visible to it), and GitHub is read with the developer's own gh login.
  if (!token) return secretChecks({ inputs, repo, accounts });
  if (app?.appSlug) return appPermissionChecks(app);
  return [PASS("app token", backend().name === "local" ? "local mode's token for this repository; permissions not verified" : "PENDULUM_APP_TOKEN supplied; permissions not verified")];
}

async function workflowRows({ inputs, repo, repository, workflow, local, job, env }) {
  const { text, checks } = await workflow;
  const out = [...checks];
  // The job token: read-only on code. Visible only inside Actions, through the workflow file.
  if (text !== null) {
    out.push(jobTokenCheck(text));
    // A session's skills and scripts are the installed plugin's, not the Action's: in a job they are the same tree.
    const plugin = job ? null : pluginVersionCheck(text);
    if (plugin) out.push(plugin);
    const guard = reviewGuardCheck(text);
    if (guard) out.push(guard);
    out.push(mergeTickCheck(text, env, { job }));
    const vars = varsInputCheck(text);
    if (vars) out.push(vars);
    const owned = ownedTickCheck(text, env, { job });
    if (owned) out.push(owned);
    out.push(...workflowSecretChecks(text));
    if (local && !job && localRoute(workflowValue(text, "PENDULUM_ROUTE"))) out.push(await wakeSecretsCheck({ repo }));
  }
  const repoData = await repository;
  const waits = text !== null && longWaitCheck(repoData);
  if (waits) out.push(waits);
  // Local mode uploads no usage artifact; every other route does. In a job its own setting, else the workflow file's.
  if (!local) out.push(transcriptCheck(repoData, job ? inputs.publishTranscripts : publishOn(workflowValue(text, "PENDULUM_PUBLISH_TRANSCRIPTS"))));
  const sealRow = local ? null : sealKeyCheck({ appPrivateKey: inputs.appPrivateKey, repoFull: repo.full });
  if (sealRow) out.push(sealRow);
  return out;
}

async function redRows({ inputs, repo, token, workflow, job, local }) {
  let { redLabels, redFixLabels } = inputs;
  if (!job && !local) {
    const { text } = await workflow;
    ({ redLabels, redFixLabels } = resolveInputs({ env: { PENDULUM_RED_LABELS: workflowValue(text, "PENDULUM_RED_LABELS"), PENDULUM_RED_FIX_LABELS: workflowValue(text, "PENDULUM_RED_FIX_LABELS") } }));
  }
  const failed = (e) => ({ error: e.status ? `HTTP ${e.status}` : "unread" });
  const [red, alerts] = await Promise.all([
    redLabels.length ? openRedIssues(repo, redLabels, { token }).then((list) => ({ list }), failed) : {},
    redFixLabels.length ? readAlerts(repo, { fixLabels: redFixLabels, objectiveLabel: inputs.objectiveLabel }, { token }).then((list) => ({ list }), failed) : {},
  ]);
  return [redLabelsVerdict({ labels: redLabels, red: red.list, error: red.error }), redFixVerdict({ labels: redFixLabels, alerts: alerts.list, error: alerts.error })];
}

async function activeRulesets(repo, token) {
  const ids = await activeBranchRulesets(repo, { token });
  return Promise.all(ids.map((id) => rest(`repos/${repo.full}/rulesets/${id}`, { token }).catch(() => null)));
}

async function protection(repo, token, repository) {
  const [repoData, rulesets] = await Promise.all([repository, activeRulesets(repo, token)]);
  const branch = repoData.default_branch;
  let queue = false;
  const checks = [];
  for (const full of rulesets) {
    for (const rule of rulesOn(full, branch)) {
      if (rule.type === "merge_queue") queue = true;
      if (rule.type === "required_status_checks") checks.push(...(rule.parameters?.required_status_checks || []).map((c) => c.context));
    }
  }
  if (!queue) {
    const bp = await rest(`repos/${repo.full}/branches/${encodeURIComponent(branch)}/protection`, { token }).catch(() => null);
    if (bp?.required_status_checks?.contexts?.length) checks.push(...bp.required_status_checks.contexts);
  }
  return { repoData, branch, queue, checks: [...new Set(checks)] };
}

async function mergeChecks({ inputs, repo, token, actions, repository, workflow, workflows, local }) {
  const memo = new Map();
  const listing = readOnce(memo, `repos/${repo.full}/actions/workflows?per_page=100`, actions).then((r) => r?.workflows || [], () => null);
  const rules = protection(repo, token, repository);
  const cross = crossOsRows({ inputs, workflows, local });
  const paths = pathCheckRows({ inputs, workflows, local });
  const approval = Promise.all([rules, workflow]).then(([{ queue }, { text }]) => {
    if (!queue || localRoute(workflowValue(text, "PENDULUM_ROUTE"))) return [];
    return rest(`repos/${repo.full}/actions/permissions/fork-pr-contributor-approval`, actions).catch((e) => ({ error: e.status || "error" })).then(approvalPolicyCheck);
  });
  const [{ repoData, branch, queue, checks }, { text }, policy, list, crossRows, pathRows] = await Promise.all([rules, workflow, approval, listing, cross, paths]);
  const ci = await ciWorkflowTriggers(repo, actions, { checks, memo, workflows });
  const out = [];
  // Without the queue a single Objective still merges once its required checks are green; what is lost is the integrated
  // re-run that catches a conflict after a sibling merges, so concurrent Objectives need it.
  out.push(queue ? PASS("merge queue", `on for ${branch}`) : checks.length ? WARN("merge queue", `no merge_queue rule on ${branch}; required checks gate merges, but concurrent Objectives are not re-tested on the integrated head`, repoData.owner?.type === "User" ? "GitHub offers no merge queue on a repository a user owns; keep max_concurrent low, or move it to an organization" : "node scripts/setup.mjs --apply protection (or Settings > Rules)") : FAIL("merge queue", `no merge_queue rule on ${branch}`, "node scripts/setup.mjs --apply protection (or Settings > Rules)"));
  out.push(...policy);
  out.push(checks.length ? PASS("required checks", checks.join(", ")) : FAIL("required checks", `none required on ${branch}`, "require the CI workflow's checks: setup --apply protection --ci-checks <names>"));
  // The merge queue squashes with the repository's defaults: the branch's commit messages would land on the default
  // branch, where a closing keyword in one closes that issue. Pendulum's own merge sets its message itself.
  const squash = [repoData.squash_merge_commit_title, repoData.squash_merge_commit_message];
  if (queue && ((squash[0] && squash[0] !== "PR_TITLE") || (squash[1] && !["PR_BODY", "BLANK"].includes(squash[1])))) out.push(FAIL("squash message", `squash commits default to ${squash.join(" and ")}`, "setup --apply protection sets them to the PR's title and body (Settings > General > Pull Requests > Allow squash merging: Default to pull request title and description)"));
  out.push(ciWorkflowCheck(ci, { queue }));
  const split = ciSplitCheck(ci, { queue });
  if (split) out.push(split);
  const runner = text !== null ? runnerMatchCheck(text, ci, { commands: [inputs.setup, ...validationRun(inputs.validation, inputs.budgetCommand)], checks: [...checks, ...inputs.ciChecks] }) : null;
  if (runner) out.push(runner);
  out.push(...crossRows, ...pathRows, ...workflowNameRows(text, list));
  if (ci.pendulumParses === false) out.push(FAIL("workflow file", "GitHub cannot parse .github/workflows/pendulum.yml (it lists the file by its path, not its name) and runs none of it", "fix its YAML; quote a value that holds \": \", such as validation commands marked serial: or named:"));
  return out;
}

function workflowNameRows(text, list) {
  const out = [];
  // Sandbox mode resumes a stage on workflow_run, which filters by workflow name: a name no workflow has never fires.
  const wanted = (() => {
    try {
      const w = text !== null ? parseYaml(text)?.on?.workflow_run?.workflows : null;
      return Array.isArray(w) ? w.map(String) : [];
    } catch {
      return [];
    }
  })();
  if (wanted.length) {
    const names = list?.map((w) => w.name);
    const missing = names ? wanted.filter((n) => !names.includes(n)) : [];
    if (!names) out.push(WARN("ci workflow name", "could not list workflows to check the workflow_run filter", "give the job token actions: read"));
    else out.push(missing.length ? FAIL("ci workflow name", `workflow_run waits for ${missing.join(", ")}, which no workflow is named`, "re-run setup --apply workflow --sandbox <vendor> --ci-workflow <your CI workflow's name>") : PASS("ci workflow name", `workflow_run waits for ${wanted.join(", ")}`));
  }
  return out;
}

async function labelChecks(repo, token, objectiveLabel) {
  const read = (name) => rest(`repos/${repo.full}/labels/${encodeURIComponent(name)}`, { token }).catch(() => null);
  const [label, waiting] = await Promise.all([read(objectiveLabel), read(PROJECTION.Waiting.label)]);
  return [label ? PASS("label", objectiveLabel) : FAIL("label", `${objectiveLabel} missing`, "setup --apply labels"), waitingLabelRow(waiting)];
}

function projectCheck({ found, hidden }, repoData) {
  if (!found && repoData.owner?.type === "User") return WARN("project board", "a repository a user owns has no board Pendulum can move: labels carry each Objective's state", "none needed; move the repository to an organization for the board");
  if (hidden) return WARN("project board", "not visible to the local token; cards will not move and labels carry the state", "grant the token the organisation's Projects read and write permission to move cards");
  if (!found) return FAIL("project board", "no Pendulum project linked to the repository", "setup --apply project");
  return boardRow(found);
}

async function peopleChecks({ inputs, repo, token, notice }) {
  const out = [];
  // Maintainers are trusted by numeric id (logic.mjs setMaintainers): a bare login is trusted for nothing.
  const unpinned = inputs.maintainers.map(parseMaintainer).filter((m) => m && !m.id);
  const users = unpinned.map((m) => rest(`users/${encodeURIComponent(m.login)}`, { token }).catch(() => null));
  const [accounts, perm] = await Promise.all([Promise.all(users), inputs.notify ? collaboratorPermission(repo, inputs.notify, { token }) : null]);
  if (unpinned.length) {
    const pins = accounts.map((u, i) => u?.id ? `${u.login}#${u.id}` : `${unpinned[i].login}#<id>`);
    out.push(WARN("maintainers", `named without a user id, so not trusted: ${unpinned.map((m) => m.login).join(", ")}`, `write each as login#id in PENDULUM_NOTIFY and PENDULUM_MAINTAINERS: ${pins.join(", ")} (an id outlives a rename; a login renamed away could be registered by anyone)`));
  }
  if (inputs.notify) {
    out.push(perm && perm !== "none" ? PASS("notify", `@${inputs.notify} has ${perm}`) : FAIL("notify", `@${inputs.notify} has no access to the repository`, "set notify to a collaborator's handle"));
  } else out.push(WARN("notify", "empty", "set notify so Blocked and Question reach a phone"));
  out.push(...noticeChecks({ inputs, notice }));
  return out;
}

/**
 * Doctor's row for the setting, from the resolved inputs, the named workflow as the default branch has it (`doc`, parsed:
 * null when it could not be read, with `readError`) and the route: off, nothing; a problem, FAIL; a workflow that cannot
 * be dispatched for the legs (cross-os.mjs workflowProblem: no `workflow_dispatch` trigger, or `permissions:` granting
 * write at the top or on any job, named), FAIL; one it could not read, WARN; else a PASS that names the legs, the token
 * that dispatches them (on the cloud sandbox route the launch-event job's, since the launcher dispatches for the stage),
 * the bound and the cost, since macOS and Windows runner minutes bill at a higher rate.
 */
export function crossOsRow(inputs, { doc = null, readError = "", route = "actions" } = {}) {
  const { setting, problem } = crossOs(inputs);
  if (!setting && !problem) return null;
  if (problem) return FAIL("cross-OS CI", problem, "set cross_os_workflow and cross_os_checks together in the workflow's env block (docs/INSTALL.md, Cross-OS CI)");
  if (doc === null) return WARN("cross-OS CI", `could not read .github/workflows/${setting.workflow}${readError ? ` (${readError})` : ""}`, "check cross_os_workflow names a workflow file on the default branch");
  const bad = workflowProblem(doc, setting.workflow);
  if (bad) return FAIL("cross-OS CI", bad, "give the workflow a `workflow_dispatch:` trigger running its macOS and Windows legs, and read-only permissions at the top and on every job: each scope `read` or `none` (contents: read), or `read-all` or `{}`; no scope at `write` and no `write-all`");
  const token = route === "local" ? "the repository token's Actions read and write" : route === "sandbox" ? "the launch-event job's `actions: write`: the launcher dispatches it for the sandbox stage" : "the work job's `actions: write`";
  return PASS("cross-OS CI", `on: the work stage runs ${setting.workflow} on each head it validates (with ${token}) and waits up to ${Math.round(setting.waitMs / 60_000)} min per head for ${setting.checks.join("; ")}; macOS and Windows runner minutes bill at a higher rate than Linux minutes`);
}

/** A dispatched workflow on the default branch. An empty file lacks the trigger, an unreadable one warns. */
async function dispatchDoc(workflows, name) {
  const { doc, error } = await workflows.file(`.github/workflows/${name}`);
  return error ? { doc: null, readError: workflowError(error) } : { doc: doc ?? {} };
}

export async function crossOsRows({ inputs, workflows, local = backend().name === "local" }) {
  const { setting } = crossOs(inputs);
  const route = local ? "local" : inputs.sandbox ? "sandbox" : "actions";
  const file = setting ? await dispatchDoc(workflows, setting.workflow) : {};
  const row = crossOsRow(inputs, { ...file, route });
  return row ? [row] : [];
}

/**
 * Doctor's rows for the path checks' setting (lib/path-checks.mjs), from the resolved inputs, each workflow a check runs
 * as the default branch has it (`docs`: the file name to {doc, readError}, as crossOsRow takes them) and the route: none
 * declared, nothing; a setting that cannot be read, FAIL; a workflow that cannot be dispatched (cross-os.mjs
 * workflowProblem), FAIL; one it could not read, WARN; else a PASS naming each check, and the token that dispatches a
 * workflow. Which paths name them is repositoryChecks' (pathCheckAttrRows).
 */
export function pathCheckRow(inputs, { docs = {}, route = "actions" } = {}) {
  const { checks, problem } = pathChecks(inputs);
  if (!checks.length && !problem) return [];
  if (problem) return [FAIL("path checks", problem, "write path_checks in the workflow's env block as `<name>: <command>` or `<name>: {workflow: <file>, checks: [<check name>]}`, one check per line (docs/INSTALL.md, Path checks)")];
  const workflows = [...new Set(checks.filter((c) => c.workflow).map((c) => c.workflow))];
  const out = [];
  for (const w of workflows) {
    const { doc = null, readError = "" } = docs[w] ?? {};
    const bad = doc === null ? null : workflowProblem(doc, w);
    if (doc === null) out.push(WARN("path checks", `could not read .github/workflows/${w}${readError ? ` (${readError})` : ""}`, "check path_checks names a workflow file on the default branch"));
    else if (bad) out.push(FAIL("path checks", bad, "give the workflow a `workflow_dispatch:` trigger running those checks, and read-only permissions at the top and on every job: each scope `read` or `none`, or `read-all` or `{}`; no scope at `write` and no `write-all`"));
  }
  if (out.length) return out;
  const token = route === "local" ? "the repository token's Actions read and write" : route === "sandbox" ? "the launch-event job's `actions: write`" : "the work job's `actions: write`";
  return [PASS("path checks", `${checks.map((c) => (c.workflow ? `${c.name}: ${c.workflow} (${c.checks.join("; ")})` : `${c.name}: ${c.command}`)).join(", ")}${workflows.length ? `; a workflow is dispatched with ${token}` : ""}`)];
}

export async function pathCheckRows({ inputs, workflows, local = backend().name === "local" }) {
  const route = local ? "local" : inputs.sandbox ? "sandbox" : "actions";
  const docs = {};
  for (const w of new Set(pathChecks(inputs).checks.filter((c) => c.workflow).map((c) => c.workflow))) {
    docs[w] = await dispatchDoc(workflows, w);
  }
  return pathCheckRow(inputs, { docs, route });
}

const workflowError = (e) => e.status ? `HTTP ${e.status}` : String(e.message || e).slice(0, 80);

/** The Actions listing, once per token and pagination mode in githubChecks. */
export const readOnce = (memo, path, opts, read = rest) => {
  if (!memo) return read(path, opts);
  const key = JSON.stringify([path, opts?.token ?? null, opts?.raw ?? null, !!opts?.paginate]);
  if (!memo.has(key)) memo.set(key, read(path, opts));
  return memo.get(key);
};

/**
 * Branch code runs in CI, so CI's own token must not write: the repository's default workflow token is read-only, and no
 * workflow that runs on `pull_request`, `pull_request_target` or `merge_group` grants write at the top or on any job
 * (lib/yaml.mjs writeGrants: anything but `read`, `none`, `read-all` and `{}`), each grant named. Every page of the
 * workflow list is read and each workflow parsed (lib/yaml.mjs); one doctor cannot read, or cannot parse, FAILs. When
 * the default cannot be read with this token, every such workflow must set read-only permissions itself. Pendulum's own
 * workflow is the exception: it runs branch code only as the agent uid, which cannot read the job's env.
 */
export async function workflowTokenChecks({ repo, token, workflows = workflowFiles(repo, { token }) }) {
  const setting = rest(`repos/${repo.full}/actions/permissions/workflow`, { token }).catch((e) => ({ error: e.status || e.message }));
  const listing = rest(`repos/${repo.full}/actions/workflows?per_page=100`, { token, paginate: true }).then(
    (list) => workflows.listed((list || []).filter((w) => !/(^|\/)pendulum\.ya?ml$/.test(w.path))),
    (e) => ({ error: e.status || e.message }),
  );
  const [perms, files] = await Promise.all([setting, listing]);
  const defaultRead = perms?.error ? null : perms?.default_workflow_permissions === "read";
  const ci = "error" in files ? FAIL("ci token", `could not list workflows (${files.error})`, "give the job token actions: read") : ciTokenRow(files, defaultRead);
  return [defaultTokenRow(perms), ci];
}

/** doctor's "default workflow token" row from the repository's setting as read (`{error}` when it could not be). */
export function defaultTokenRow(perms) {
  if (perms?.error) return WARN("default workflow token", `could not read the repository's default (${perms.error}; it needs admin), so every pull_request and merge_group workflow must set read-only permissions itself`, "run doctor with a gh login that administers the repository, or check Settings > Actions > Workflow permissions: read");
  if (perms?.default_workflow_permissions !== "read") return FAIL("default workflow token", `the default GITHUB_TOKEN can write (${perms?.default_workflow_permissions})`, "node scripts/setup.mjs --apply default-token (its dry run names the workflows the change reaches), or Settings > Actions > General > Workflow permissions: Read repository contents and packages permissions");
  return PASS("default workflow token", "read-only by default");
}

/**
 * doctor's "ci token" row from the repository's workflows as read: `files`, each path to `{doc}` (parsed) or `{error}`
 * (its read failed); `defaultRead`, whether the default token is read-only (null when unknown). Each pull_request or
 * merge_group workflow that grants any scope write, or write-all, at the top or on a job, is named with each grant.
 */
export function ciTokenRow(files, defaultRead) {
  const bad = [];
  for (const [path, { doc, error }] of files) {
    if (error) {
      // Listed but not on the default branch (it ran from a branch once): nothing runs from it on the default branch, and
      // a branch Pendulum pushes cannot add one (.github/ is a protected path).
      if (error.status !== 404) bad.push(`${path} (${workflowError(error)})`);
      continue;
    }
    if (!workflowEvents(doc).some((e) => ["pull_request", "pull_request_target", "merge_group"].includes(e))) continue;
    const top = writeGrants(doc?.permissions);
    if (top === null && defaultRead !== true) bad.push(`${path} (no read-only permissions of its own${defaultRead === false ? "; the default can write" : ""})`);
    else if (top?.length) bad.push(`${path} (top-level permissions grant ${top.join(", ")})`);
    for (const [name, job] of Object.entries(doc?.jobs || {})) {
      const g = writeGrants(job?.permissions);
      if (g?.length) bad.push(`${path} job ${name} (permissions grant ${g.join(", ")})`);
    }
  }
  return bad.length ? FAIL("ci token", `branch code would run with a token that can write: ${bad.join("; ")}`, "give every workflow that runs on pull_request or merge_group read-only permissions at the top and on every job: each scope `read` or `none` (contents: read), or `read-all` or `{}`; no scope at `write` and no `write-all`") : PASS("ci token", "no pull_request or merge_group workflow can write");
}

/** A `runs-on` value as one comparable label: the literal runner, or a label list as JSON; null for an expression. */
export function runnerLabel(r) {
  if (typeof r === "string") return r.trim() && !r.includes("${{") ? r.trim() : null;
  if (Array.isArray(r) && r.length && r.every((l) => typeof l === "string" && l.trim() && !l.includes("${{"))) return JSON.stringify(r.map((l) => l.trim()));
  return null;
}

/**
 * A runnerLabel as its labels; null when it cannot be read: a label that starts with `[` but is no JSON list of labels
 * (a quoted `runs-on: "[self-hosted"`). Never throws.
 */
export function runnerLabels(label) {
  if (typeof label !== "string" || !label) return null;
  if (!label.startsWith("[")) return [label];
  try {
    const l = JSON.parse(label);
    return Array.isArray(l) && l.length && l.every((x) => typeof x === "string" && x) ? l : null;
  } catch {
    return null;
  }
}

/** GitHub's container-only runners (ubuntu-slim: one vCPU in a container, no systemd or cgroup v2 of its own). */
export function containerRunner(label) {
  return (runnerLabels(label) || []).some((l) => /^ubuntu-slim($|-)/i.test(l));
}

/**
 * Pendulum's runner jobs need Linux: the agent launcher wants systemd-run, or unshare with cgroup v2 (runnerChecks).
 * Read in GitHub's own label vocabulary (runnerOs): Linux when a label is an ubuntu-* image or the `linux` label GitHub
 * gives a self-hosted runner on Linux; not Linux when a label names another OS that way (a windows-* or macos-* image,
 * the `windows` or `macOS` label). Custom labels alone (a larger runner's `linux-x64-8core`, an ARC scale set's name,
 * `[self-hosted, linux-arm64]`) say nothing GitHub defines, so the runner stays a candidate. Never a container-only
 * runner, nor a label that cannot be read.
 */
export function linuxRunner(label) {
  const labels = runnerLabels(label);
  if (!labels || containerRunner(label)) return false;
  const os = labels.map(runnerOs).filter(Boolean);
  return !os.length || os.includes("linux");
}

/** The OS a runner label names in GitHub's vocabulary: its hosted images' families (ubuntu-, windows-, macos-) and its self-hosted OS labels (Linux, Windows, macOS); null for any other label. */
const runnerOs = (l) => {
  const [, image, own] = /^(?:(ubuntu|windows|macos)-.|(linux|windows|macos)$)/i.exec(l) || [];
  const os = (image || own || "").toLowerCase();
  return os === "ubuntu" ? "linux" : os || null;
};

/** The distinct runner labels among `labels` that cannot be read (runnerLabels). */
export function unreadableRunners(labels) {
  return [...new Set(labels.filter((l) => l && !runnerLabels(l)))];
}

/** A parsed workflow's jobs: `check` (the job's name, else its id), `runner` (runnerLabel) and the text of its `run` steps. */
export function jobsOf(doc) {
  return Object.entries(doc?.jobs || {}).map(([id, job]) => ({
    check: jobCheckName(id, job),
    uses: job?.uses,
    strategy: job?.strategy,
    runner: runnerLabel(job?.["runs-on"]),
    commands: (Array.isArray(job?.steps) ? job.steps : []).map((s) => (typeof s?.run === "string" ? s.run : "")).filter(Boolean),
  }));
}

/**
 * The ids of a workflow's jobs when nothing in it can split by event, so each pull request runs what the merge queue
 * runs: the workflow listens on pull_request and merge_group, its pull_request trigger filters no paths (merge_group
 * cannot), and no job or step carries an `if:`, no job calls a reusable workflow, and no job's `runs-on` or
 * `strategy.matrix` is an expression. Else empty. Still missed: a split inside a script (one reading GITHUB_EVENT_NAME
 * warns), and a workflow whose only `if:` is unrelated (a step's `if: failure()`) does not warn.
 */
export function sameOnPrAndQueue(doc) {
  const events = workflowEvents(doc);
  if (!events.includes("pull_request") || !events.includes("merge_group")) return [];
  const pr = (doc?.on ?? doc?.true)?.pull_request;
  if (pr && typeof pr === "object" && (pr.paths || pr["paths-ignore"])) return [];
  const jobs = Object.entries(doc?.jobs || {}).filter(([, job]) => job && typeof job === "object");
  const splits = (job) =>
    job.if !== undefined ||
    job.uses !== undefined ||
    (job["runs-on"] !== undefined && runnerLabel(job["runs-on"]) === null) ||
    typeof job.strategy?.matrix === "string" ||
    (Array.isArray(job.steps) && job.steps.some((st) => st && typeof st === "object" && st.if !== undefined));
  return jobs.some(([, job]) => splits(job)) ? [] : jobs.map(([id]) => id);
}

/**
 * The ci split row, with a merge queue on (`queue`): each workflow doctor read in which nothing splits by event
 * (sameOnPrAndQueue), so every pull request pays the queue's whole suite. Null without a queue or when none does.
 */
export function ciSplitCheck(ci, { queue = false } = {}) {
  const same = ci?.same || [];
  if (!queue || !same.length) return null;
  return WARN("ci split", `nothing splits by event in ${same.map((w) => `${w.path} (${w.jobs.join(", ")})`).join("; ")}, so each pull request runs what the merge queue runs`, "on pull_request run only the fast checks the change touches; keep the full suite on merge_group (an if: on github.event_name on the heavy job, or separate workflows); set validation: to the commands a worker runs before it pushes");
}

/**
 * The CI runner Pendulum's work and review jobs should use: among the CI workflow's Linux jobs, the one that runs the
 * setup command or a validation command, else a required check's job, else (when the Linux runners differ) one pinned
 * to an image version rather than a `-latest` alias, else the first. Container-only runners and labels that cannot
 * be read are not Linux jobs (linuxRunner). `ci`: ciWorkflowTriggers's result. Null when the CI has no Linux job with
 * a literal runner. `linux`: the distinct Linux runners; `job`: the job picked and why.
 */
export function ciRunner(ci, { commands = [], checks = [] } = {}) {
  const jobs = (ci?.found ? ci.jobs || [] : []).filter((j) => linuxRunner(j.runner));
  const linux = [...new Set(jobs.map((j) => j.runner))];
  if (!linux.length) return null;
  for (const c of commands.map((x) => commandText(x).trim()).filter((x) => x && x !== "none")) {
    const j = jobs.find((job) => job.commands.some((r) => r.includes(c)));
    if (j) return { runner: j.runner, linux, job: `its ${j.check} job, which runs ${c}` };
  }
  const required = new Set(checks.flatMap((c) => checkJobs(ci.jobs, c).hits.map(([, j]) => j)));
  const req = jobs.find((j) => required.has(j));
  if (req) return { runner: req.runner, linux, job: `its ${req.check} job, a required check` };
  const j = (linux.length > 1 && jobs.find((x) => !/-latest"?\]?$/.test(x.runner))) || jobs[0];
  return { runner: j.runner, linux, job: `its ${j.check} job` };
}

/**
 * Pendulum's runner-path jobs (work, review) run the repository's setup command, so they need the runner its CI uses:
 * `ubuntu-latest` moves to a new image under them while a pinned CI keeps passing (#2600). A warning: the owner may
 * pick another runner on purpose. It also warns on a container-only runner and on a runner label it cannot read
 * (either side). Nothing to compare in sandbox mode (no runner jobs) or when the CI has no Linux job with a literal
 * runner. `ci` is the workflow that makes the required checks, else the one on pull_request (githubChecks): a render
 * made with setup's `--ci-workflow NAME` is compared against that workflow, not NAME. `hints`: ciRunner's.
 */
export function runnerMatchCheck(pendulumText, ci, hints = {}) {
  let jobs;
  try {
    jobs = parseYaml(pendulumText)?.jobs || {};
  } catch {
    return null;
  }
  const mine = [...new Set(["work", "review"].map((j) => runnerLabel(jobs[j]?.["runs-on"])).filter(Boolean))];
  if (!mine.length) return null;
  const unread = unreadableRunners([...mine, ...(ci?.found ? (ci.jobs || []).map((j) => j.runner) : [])]);
  const slim = mine.filter(containerRunner);
  const want = ciRunner(ci, hints);
  // A container runner and an unreadable label have their own clause; `off` names the other mismatches only.
  const off = want ? mine.filter((r) => r !== want.runner && !containerRunner(r) && runnerLabels(r)) : [];
  const all = want?.linux.length > 1 ? ` (its Linux jobs use ${want.linux.join(", ")})` : "";
  const fix = want ? `set runs-on of the work and review jobs to ${want.runner} (setup --apply workflow renders it by default)` : "set runs-on of the work and review jobs to a full Linux runner such as ubuntu-latest";
  const warns = [];
  if (unread.length) warns.push(`could not read the runner label ${unread.map((l) => JSON.stringify(l)).join(", ")}`);
  if (slim.length) warns.push(`work and review run on ${slim.join(", ")}, a container runner without systemd or cgroup v2, where the launcher checks fail`);
  if (off.length) warns.push(`work and review run on ${off.join(", ")}; ${ci.name} runs setup on ${want.runner}, ${want.job}${all}`);
  if (warns.length) {
    const keep = off.length && !slim.length && !unread.length ? `, or keep ${off[0]} if setup is known to pass there` : "";
    return WARN("runner", warns.join("; "), `${unread.length ? "write runs-on as one label or a YAML list of labels; " : ""}${fix}${keep}`);
  }
  return want ? PASS("runner", `work and review run on ${want.runner}, as ${ci.name} does (${want.job})`) : null;
}

/**
 * Find a workflow (other than pendulum.yml) with pull_request and merge_group triggers, or with `name`, the workflow of
 * that name, or with `checks` (the required checks' names), each check's makers by event (checkWorkflows). Each
 * workflow's `on:` is read from its parsed YAML (workflowEvents). `jobs`: its jobs (jobsOf).
 * `unread`: the workflows that could not be read or parsed here, whose triggers are unknown (each with its reason).
 */
export async function ciWorkflowTriggers(repo, opts, { name = "", checks = [], memo = null, workflows = workflowFiles(repo, opts) } = {}) {
  let list;
  try {
    list = (await readOnce(memo, `repos/${repo.full}/actions/workflows?per_page=100`, opts))?.workflows || [];
  } catch (e) {
    return { found: false, error: `${e.status || ""} ${e.message.slice(0, 120)}`.trim() };
  }
  if (checks.length && !name) return checkWorkflows(workflows, list, checks);
  let found = null;
  const unread = [];
  // GitHub lists a workflow file it cannot parse under its path instead of its name, and runs nothing from it.
  const pendulum = list.find((w) => /(^|\/)pendulum\.ya?ml$/.test(w.path));
  const pendulumParses = pendulum ? pendulum.name !== pendulum.path : null;
  for (const w of list) {
    if (/pendulum\.ya?ml$/.test(w.path) || w.state !== "active") continue;
    const named = Boolean(name) && w.name === name;
    if (name && !named) continue;
    const { doc, error } = await workflows.file(w.path);
    if (error) {
      if (error.status === 404 && !named) continue;
      unread.push(`${w.path} (${workflowError(error)})`);
    }
    // GitHub lists a workflow it cannot parse by its path, as it also names one with no `name:`: a file that sets a
    // name and is listed by its path is one GitHub runs nothing from.
    if (doc && w.name === w.path && typeof doc.name === "string" && doc.name !== w.path && !named) continue;
    const events = workflowEvents(doc);
    const mg = events.includes("merge_group");
    if (events.includes("pull_request") || named) {
      const jobs = sameOnPrAndQueue(doc);
      found = { found: true, name: w.name, path: w.path, mergeGroup: mg, jobs: doc ? jobsOf(doc) : [], pendulumParses, same: jobs.length ? [{ path: w.path, jobs }] : [] };
      if (mg || named) return { ...found, unread };
    }
  }
  return found ? { ...found, unread } : { found: false, pendulumParses, unread };
}

/**
 * The same job templates and preference for literal names as a stage reading a check run. A job named only by an
 * expression could make any check, an App's too, so it counts as the maker of none.
 */
const checkJobs = (jobs, name) => reportingJobs(jobs.filter((j) => /[\p{L}\p{N}]/u.test(j.check.replace(/\$\{\{[\s\S]*?\}\}/g, ""))).map((j) => [j.check, j]), name);

/** The events on which a check a workflow makes reaches a pull request (its own head) or the merge queue's commit. */
const PR_EVENTS = ["pull_request", "pull_request_target"];

/**
 * ciWorkflowTriggers with the required checks known, decided per check: `byCheck` holds, for each of `checks`, the
 * workflows (other than pendulum.yml) with a job that makes it (checkJobs), split by the events they run on: `pr` (on
 * pull_request or pull_request_target), `mg` (on merge_group) and `other` (neither: a release, a schedule), each a list
 * of {name, path}. A workflow on other events never counts as making a check a pull request or the queue gets. `unread`:
 * the workflows that could not be read or parsed, any of which could make any check. `found`, `name`, `path` and `jobs`
 * are the pull_request makers' (ciRunner's). The reading stops once every check has a literal maker on pull_request and one on
 * merge_group: no later workflow can change the row.
 */
async function checkWorkflows(workflows, list, checks) {
  const pendulum = list.find((w) => /(^|\/)pendulum\.ya?ml$/.test(w.path));
  const pendulumParses = pendulum ? pendulum.name !== pendulum.path : null;
  const unread = [];
  const rows = () => checks.map((check) => ({ check, pr: [], mg: [], other: [] }));
  // A later literal maker replaces an expression-only match, even across workflows and triggers.
  const literal = rows();
  const possible = rows();
  const prMakers = [];
  const same = [];
  for (const w of list) {
    if (literal.every((c) => c.pr.length && c.mg.length)) break;
    if (/pendulum\.ya?ml$/.test(w.path) || w.state !== "active") continue;
    const { doc, error } = await workflows.file(w.path);
    if (error) {
      if (error.status !== 404) unread.push(`${w.path} (${workflowError(error)})`);
      continue;
    }
    // Listed by its path though it sets a name: GitHub could not parse it and runs nothing from it.
    if (w.name === w.path && typeof doc?.name === "string" && doc.name !== w.path) continue;
    const jobs = jobsOf(doc);
    const events = workflowEvents(doc);
    const onPr = events.some((e) => PR_EVENTS.includes(e));
    const onMg = events.includes("merge_group");
    const me = { name: w.name, path: w.path };
    let makes = false;
    for (const [i, check] of checks.entries()) {
      const match = checkJobs(jobs, check);
      if (!match.hits.length) continue;
      const c = match.literal ? literal[i] : possible[i];
      makes = true;
      if (onPr) c.pr.push(me);
      if (onMg) c.mg.push(me);
      if (!onPr && !onMg) c.other.push({ ...me, events });
    }
    if (makes && onPr) prMakers.push({ ...me, jobs });
    const twice = makes ? sameOnPrAndQueue(doc) : [];
    if (twice.length) same.push({ path: w.path, jobs: twice });
  }
  const byCheck = literal.map((c, i) => c.pr.length || c.mg.length || c.other.length ? c : possible[i]);
  const onPr = new Set(byCheck.flatMap((c) => c.pr.map((w) => w.path)));
  const makers = prMakers.filter((w) => onPr.has(w.path));
  return { same: same.filter((w) => onPr.has(w.path)), found: makers.length > 0, name: makers.map((w) => w.name).join(", "), path: makers.map((w) => w.path).join(", "), paths: makers.map((w) => w.path), jobs: makers.flatMap((w) => w.jobs), pendulumParses, unread, checks, byCheck };
}

/**
 * The ci workflow row, from ciWorkflowTriggers's result: a workflow on pull_request and merge_group, the second needed
 * only with a merge queue (`queue`). With the required checks known (`byCheck`), each check on its own: a workflow on
 * pull_request must make it, else a pull request never gets it; with a queue, one on merge_group too, else the queue's
 * commit never does. A check no workflow doctor read makes at all is a WARN naming it, since an App's check or a
 * workflow doctor could not read may make it; and with any workflow unread, no FAIL rests on the rest either. Without
 * required checks, a workflow doctor could not read or parse may be the one listening: its triggers are unknown, so no
 * FAIL rests on it and the WARN names it.
 */
export function ciWorkflowCheck(ci, { queue = false } = {}) {
  const unread = ci.unread?.length ? `; could not read the triggers of ${ci.unread.join(", ")}` : "";
  const readFix = "make each workflow named readable to the token (contents: read) and valid YAML, then run doctor again";
  if (ci.error) return WARN("ci workflow", `could not list workflows (${ci.error})`, "give the job token actions: read (permissions: in the workflow), or run doctor with a gh login that can read Actions");
  if (ci.byCheck?.length) return requiredCheckRow(ci.byCheck, { queue, unread: ci.unread || [], readFix });
  if (!ci.found) return unread ? WARN("ci workflow", `no workflow doctor read listens on pull_request${unread}`, readFix) : FAIL("ci workflow", "no workflow listens on pull_request", "add a CI workflow on pull_request and merge_group; the queue needs checks on its commit");
  if (!ci.mergeGroup) return (queue && !unread ? FAIL : WARN)("ci workflow", `${ci.name} listens on pull_request but not merge_group${queue ? "" : " (needed only with a merge queue)"}${unread}`, `add "merge_group:" under on: in ${ci.path}${unread ? `, or ${readFix}` : ""}`);
  return PASS("ci workflow", `${ci.name} on pull_request and merge_group`);
}

const names = (ws) => [...new Set(ws.map((w) => w.name))].join(", ");
const paths = (ws) => [...new Set(ws.map((w) => w.path))].join(", ");

/** ciWorkflowCheck's row with the required checks known: each check's makers on pull_request and on merge_group. */
function requiredCheckRow(byCheck, { queue, unread, readFix }) {
  const fails = [];
  const warns = [];
  const fixes = [];
  // A check no workflow doctor read makes on any event: an App's, or an unread workflow's.
  const unknown = byCheck.filter((c) => !c.pr.length && !c.mg.length && !c.other.length);
  // Made by a workflow, but by none on pull_request: a pull request never gets it, so it is never enqueued.
  const noPr = byCheck.filter((c) => !c.pr.length && (c.mg.length || c.other.length));
  // Made on pull_request, but by no workflow on merge_group: the queue's commit never gets it.
  const noMg = byCheck.filter((c) => c.pr.length && !c.mg.length);
  const sure = unread.length ? warns : fails;
  for (const c of noPr) {
    const by = [...c.mg.map((w) => ({ ...w, events: ["merge_group"] })), ...c.other];
    sure.push(`${c.check} is made only by ${by.map((w) => `${w.name} (on ${w.events.join(", ")})`).join(", ")}, so a pull request never gets it`);
    fixes.push(c.mg.length ? `add "pull_request:" under on: in ${paths(c.mg)}` : `make ${c.check} in a workflow on pull_request (only ${paths(c.other)} makes it now, on other events)`);
  }
  for (const c of noMg) {
    (queue ? sure : warns).push(`${c.check} is made on pull_request by ${names(c.pr)} but by no workflow on merge_group${queue ? ", so the queue's commit never gets it" : " (needed only with a merge queue)"}`);
    fixes.push(`add "merge_group:" under on: in ${paths(c.pr)}`);
  }
  if (unknown.length) {
    warns.push(`no workflow doctor read makes ${unknown.map((c) => c.check).join(", ")}, so doctor cannot tell what runs ${unknown.length === 1 ? "it" : "them"} (an App's check, or a workflow doctor could not read)`);
    fixes.push(`name each required check after a CI job (its name, else its id), or make sure what makes it (an App's check) runs on${queue ? " pull_request and merge_group" : " pull_request"}`);
  }
  const unreadText = unread.length ? `; could not read the triggers of ${unread.join(", ")}` : "";
  if (unread.length && (warns.length || fails.length)) fixes.push(readFix);
  const made = byCheck.filter((c) => c.pr.length && c.mg.length);
  if (fails.length) return FAIL("ci workflow", [...fails, ...warns].join("; ") + unreadText, fixes.join("; "));
  if (warns.length) return WARN("ci workflow", warns.join("; ") + unreadText, fixes.join("; "));
  return PASS("ci workflow", `the required checks run on pull_request and merge_group: ${made.map((c) => `${c.check} (${names([...c.pr, ...c.mg])})`).join(", ")}`);
}

/**
 * Whether the installed workflow carries the merge pass's event ticks (workflow-template.yml): `dequeued` among the
 * pull_request types (a queue drop), the queue-watch job (a queue commit with no check), CI finishing (workflow_run),
 * and with a sandbox the launch-tick job. A workflow rendered before them leaves a dropped or stalled PR to the cron.
 * FAIL from a person's doctor run; WARN inside a run on any route (Actions, local, sandbox), where a FAIL would Block
 * every Objective until the re-render.
 */
export function mergeTickCheck(text, env = process.env, { job = !!env.GITHUB_ACTIONS } = {}) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch {
    return WARN("merge ticks", "the workflow file could not be parsed here", "re-run setup --apply workflow");
  }
  // The local route (#1227) ticks no dispatcher on events (an issue closing only wakes other repositories): serve runs the merge pass and the queue watch itself, at each tick.
  if (localRoute(doc?.env?.PENDULUM_ROUTE)) return PASS("merge ticks", "the local route: serve's own ticks run the merge pass and watch the queue");
  const on = doc?.on ?? doc?.true ?? {};
  const types = on?.pull_request?.types;
  const jobs = doc?.jobs && typeof doc.jobs === "object" ? doc.jobs : {};
  const sandbox = !!jobs["launch-gate"];
  const missing = [
    ...(Array.isArray(types) && !types.map(String).includes("dequeued") ? ["pull_request dequeued"] : []),
    ...(jobs["queue-watch"] ? [] : ["the queue-watch job"]),
    ...(on?.workflow_run ? [] : ["workflow_run"]),
    ...(sandbox && !jobs["launch-tick"] ? ["the launch-tick job"] : []),
  ];
  if (!missing.length) return PASS("merge ticks", "a queue drop, a stalled queue commit and finished CI tick the merge pass");
  return (job ? WARN : FAIL)("merge ticks", `the workflow lacks ${missing.join(", ")}: a dropped or stalled merge queue PR waits for the cron`, "re-run setup --apply workflow and commit the result");
}

/**
 * Whether every Pendulum step of the installed workflow passes the repository's variables (`vars: ${{ toJSON(vars) }}`,
 * workflow-template.yml): without it the Action's jobs have no variable layer (#284, inputs.mjs applyVariables), and a
 * variable that applies in local mode does not apply there. WARN naming the re-render; null for a file that does not parse.
 */
export function varsInputCheck(text) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch {
    return null;
  }
  const jobs = doc?.jobs && typeof doc.jobs === "object" ? doc.jobs : {};
  const steps = Object.values(jobs).flatMap((j) => (Array.isArray(j?.steps) ? j.steps : [])).filter((st) => /^clockgrove\/pendulum@/.test(String(st?.uses ?? "")));
  if (!steps.length) return null;
  const without = steps.filter((st) => !String(st?.with?.vars ?? "").includes("toJSON(vars)")).length;
  if (!without) return PASS("variables input", "every Pendulum step passes the repository's variables");
  return WARN("variables input", `${without} of the workflow's ${steps.length} Pendulum steps pass${without === 1 ? "es" : ""} no vars, so the repository's PENDULUM_* variables do not apply on Actions there`, "re-run setup --apply workflow and commit the result");
}

/**
 * Whether the installed workflow carries the dispatcher's own ticks (workflow-template.yml): its triggers and jobs as
 * this release's renderWorkflow renders them for the same route (the file's PENDULUM_SANDBOX and PENDULUM_ROUTE: the
 * local route's file has workflow_dispatch and issues closed, #1227), compared on structure by
 * workflowJobDiffs. A workflow rendered before a tick (any issue closing, the wake job, the launch jobs' tick on a failed
 * or deferred launch, the sweep's own wakes, the owed image build, an App's review on a Pendulum PR) leaves that wait to
 * GitHub's cron, which fires late or not at all: FAIL from a person's doctor run, WARN inside a run (as mergeTickCheck)
 * or when the pin names no release (pinnedRelease), so the file may be another release's render. A difference in no
 * tick (a step another release adds, such as a cache step) is a WARN. Null when the installed plugin is older than the
 * release the workflow pins (pluginVersionCheck): its template is not that release's.
 */
export function ownedTickCheck(text, env = process.env, { job = !!env.GITHUB_ACTIONS, template = readFileSync(join(PLUGIN_ROOT, "workflow-template.yml"), "utf8"), version = PENDULUM_VERSION } = {}) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch {
    return WARN("dispatcher ticks", "the workflow file could not be parsed here", "re-run setup --apply workflow");
  }
  if (pluginVersionCheck(text, version)?.status === "WARN") return null;
  const sandbox = String(doc?.env?.PENDULUM_SANDBOX ?? "").trim();
  const route = localRoute(doc?.env?.PENDULUM_ROUTE) ? "local" : "";
  const { ticks, other } = workflowJobDiffs(doc, parseYaml(renderWorkflow(template, { sandbox, route, maintainer_ids: { raw: "" } })));
  const fix = "re-render with pendulum-setup (setup --apply workflow) and commit the result";
  if (ticks.length) {
    const unknown = pinnedRelease(text) ? "" : " (its Action pin names no release, so it may be another release's render)";
    const also = other.length ? `; it also differs in ${other.join(", ")}` : "";
    return (job || unknown ? WARN : FAIL)("dispatcher ticks", `the workflow's ticks differ from this release's render in ${ticks.join(", ")}${unknown}: an Objective whose start failed or was deferred, whose blocker closed, or whose stage died, a review waiting for a third-party reviewer, a sandbox left to sweep or an image build an earlier day left, may stall until GitHub's cron fires, often hours late${also}`, fix);
  }
  if (other.length) return WARN("dispatcher ticks", `every tick is this release's, but the workflow differs from its render in ${other.join(", ")}: rendered by an older or other release`, fix);
  if (route) return PASS("dispatcher ticks", "the triggers and jobs are this release's render for the local route: workflow_dispatch, an issue closing that wakes other repositories' Objectives, and serve's own ticks run every wait");
  return PASS("dispatcher ticks", `the triggers and jobs are this release's render${sandbox ? " (sandbox route)" : ""}: a closed issue, a failed launch and the waits only time ends tick the dispatcher on time`);
}

/**
 * A workflow value's expressions: each `${{ … }}` a string holds; for an `if:` (`cond`) that holds none, the whole
 * condition, which GitHub reads as one expression.
 */
const expressionsOf = (v, cond = false) => {
  if (typeof v !== "string") return [];
  const wrapped = [...v.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]);
  return wrapped.length || !cond || !v.trim() ? wrapped : [v];
};

/** An expression's syntax tree from GitHub's expression library; throws when the library cannot parse it. */
const parseExpression = (src) => new Parser(new Lexer(String(src)).lex().tokens, EXPRESSION_CONTEXTS, EXPRESSION_FUNCTIONS).parse();

/**
 * A workflow `if:` as GitHub's expression library parses it (bare, or wrapped in `${{ }}`: expressionsOf), in a form
 * two files compare by: parentheses and a chain's grouping dropped, context and function names lower-cased, and a
 * `fromJSON` list of numbers (the launch gate's maintainer ids, the adopter's own) as one placeholder. An expression the
 * library cannot parse stays as its text.
 */
export function expressionShape(cond) {
  const shape = (n) => {
    if (n instanceof Grouping) return shape(n.group);
    if (n instanceof Logical) return [n.operator.lexeme, ...n.args.flatMap((a) => (a instanceof Logical && a.operator.lexeme === n.operator.lexeme ? shape(a).slice(1) : [shape(a)]))];
    if (n instanceof Unary) return [n.operator.lexeme, shape(n.expr)];
    if (n instanceof Binary) return [n.operator.lexeme, shape(n.left), shape(n.right)];
    if (n instanceof ContextAccess) return ["context", n.name.lexeme.toLowerCase()];
    if (n instanceof IndexAccess) return ["index", shape(n.expr), shape(n.index)];
    if (n instanceof Literal) return ["literal", n.literal.kind, n.literal.coerceString()];
    if (n instanceof FunctionCall) {
      const name = n.functionName.lexeme.toLowerCase();
      const ids = name === "fromjson" && n.args.length === 1 && n.args[0] instanceof Literal && numberList(n.args[0].literal.coerceString());
      return ids ? ["maintainer ids"] : ["call", name, ...n.args.map(shape)];
    }
    return ["star"];
  };
  const shapeOf = (src) => {
    try {
      return shape(parseExpression(src));
    } catch {
      return String(src);
    }
  };
  return JSON.stringify(expressionsOf(cond, true).map(shapeOf));
}

/** Whether `text` is a JSON list of numbers only (an empty one included). */
const numberList = (text) => {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) && v.every((x) => typeof x === "number");
  } catch {
    return false;
  }
};

/** The step ids the expressions in `values` (`[value, isIf]` pairs, expressionsOf) read as `steps.<id>`, from their syntax trees. */
function stepsRead(values) {
  const ids = new Set();
  const visit = (n) => {
    if (n instanceof IndexAccess && n.expr instanceof ContextAccess && n.expr.name.lexeme.toLowerCase() === "steps" && n.index instanceof Literal) ids.add(String(n.index.literal.coerceString()));
    for (const v of Object.values(n)) for (const x of [v].flat()) if (x instanceof Object) visit(x);
  };
  for (const src of values.flatMap(([v, cond]) => expressionsOf(v, cond))) {
    try {
      visit(parseExpression(src));
    } catch {
      // an expression the library cannot parse reads no step
    }
  }
  return ids;
}

/** Whether a step's `run` dispatches this workflow (`gh workflow run pendulum.yml …`), read from its bash syntax tree. */
function dispatchesTick(run) {
  if (typeof run !== "string") return false;
  const want = JSON.stringify(["gh", "workflow", "run", "pendulum.yml"]);
  let found = false;
  const visit = (n) => {
    if (found) return;
    const words = n.type === "Command" && n.name ? [n.name, ...(n.suffix || []).filter((w) => w.type === "Word")].slice(0, 4) : [];
    if (words.length === 4 && words.every(fixedWord) && JSON.stringify(words.map((w) => w.value)) === want) found = true;
    else forEachChild(n, visit);
  };
  visit(parseShell(run));
  return found;
}

/**
 * A job's steps keyed so that a step added or removed around them does not move the key: `step <id>` for a step with an
 * id, else the nth `tick step` (one that dispatchesTick), the nth `<action> step` of an action (its ref, which the
 * adopter's Dependabot may move, left out), or the nth `run step`.
 */
function keyedSteps(jobDef) {
  const seen = {};
  const nth = (kind) => `${kind} ${(seen[kind] = (seen[kind] || 0) + 1)}`;
  const key = (st) => (st?.id ? `step ${st.id}` : dispatchesTick(st?.run) ? nth("tick step") : typeof st?.uses === "string" ? nth(`${st.uses.split("@")[0]} step`) : nth("run step"));
  return new Map((Array.isArray(jobDef?.steps) ? jobDef.steps : []).map((st) => [key(st), st]));
}

/**
 * How the installed workflow `doc` (parsed) differs from `want` (this release's render for the same route), one phrase
 * per difference. `ticks`, what makes its ticks: each rendered event's presence, `types`, crons and manual inputs; each
 * rendered job's presence (one that ticks, has outputs or another job needs), `needs`, `if:` (expressionShape) and
 * outputs; the presence, `if:` and `run` of each step that dispatches the workflow (dispatchesTick) or whose outputs the
 * job's outputs or such a step's `if:` or `env` read. `other`, the rest: any other rendered step's presence, `if:` and
 * `run`, and a step the render lacks. Steps match by keyedSteps, not by position. The adopter's own values (the Action
 * pin, runners, secrets, the CI workflow's and the branch's names, maintainer ids) are not compared.
 */
export function workflowJobDiffs(doc, want) {
  const ticks = [];
  const other = [];
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const onOf = (d) => d?.on ?? d?.true ?? {};
  const have = onOf(doc);
  for (const [event, w] of Object.entries(onOf(want))) {
    const h = have?.[event];
    if (h === undefined) ticks.push(`the ${event} trigger`);
    else if (event === "schedule") {
      if (!same([h].flat().map((c) => c?.cron), [w].flat().map((c) => c?.cron))) ticks.push("the schedule's crons");
    } else if (!same(h?.types, w?.types)) ticks.push(`the ${event} trigger's types`);
    else {
      const missing = Object.keys(w?.inputs || {}).filter((k) => !Object.hasOwn(h?.inputs || {}, k));
      if (missing.length) ticks.push(`the ${event} input${missing.length === 1 ? "" : "s"} ${missing.join(", ")}`);
    }
  }
  const jobs = doc?.jobs && typeof doc.jobs === "object" ? doc.jobs : {};
  const needed = new Set(Object.values(want?.jobs || {}).flatMap((w) => [w?.needs ?? []].flat()));
  for (const [id, w] of Object.entries(want?.jobs || {})) {
    const ws = keyedSteps(w);
    const dispatching = [...ws.values()].filter((st) => dispatchesTick(st?.run));
    const read = stepsRead([...Object.values(w?.outputs || {}).map((v) => [v, false]), ...dispatching.flatMap((st) => [[st.if, true], ...Object.values(st.env || {}).map((v) => [v, false])])]);
    const j = jobs[id];
    if (!j || typeof j !== "object") {
      (dispatching.length || w?.outputs || needed.has(id) ? ticks : other).push(`the ${id} job`);
      continue;
    }
    if (!same([j.needs ?? []].flat(), [w.needs ?? []].flat())) ticks.push(`the ${id} job's needs`);
    if (expressionShape(j.if ?? "") !== expressionShape(w.if ?? "")) ticks.push(`the ${id} job's if condition`);
    if (!same(j.outputs, w.outputs)) ticks.push(`the ${id} job's outputs`);
    const hs = keyedSteps(j);
    for (const [key, st] of ws) {
      const to = dispatching.includes(st) || (st?.id && read.has(String(st.id))) ? ticks : other;
      const h = hs.get(key);
      if (!h) to.push(`the ${id} job's ${key} (missing)`);
      else {
        if (expressionShape(h.if ?? "") !== expressionShape(st.if ?? "")) to.push(`the ${id} job's ${key} if condition`);
        if (!same(h.run, st.run)) to.push(`the ${id} job's ${key} run`);
      }
    }
    for (const key of hs.keys()) if (!ws.has(key)) other.push(`the ${id} job's ${key} (not in the render)`);
  }
  return { ticks, other };
}

/**
 * On a private repository the wake jobs sleep only to the short waits (a quota retry, a read retry, the sweep's minutes):
 * each sleeper bills its runner minutes there. A sandbox stage's lease end and the UTC day's turn fall back to events
 * and GitHub's cron, which can run hours late. Null on a public repository, where every wait has its wake.
 */
export function longWaitCheck(repoData) {
  if (repoData?.private !== true) return null;
  return PASS("long waits", "private repository: a sandbox stage's lease end, the UTC day's turn after daily_usd and a third-party wait's bound fall back to events and GitHub's cron (often hours late); the wake jobs sleep only to quota, read and start retries and the sweep's minutes, so no long sleeper bills runner minutes");
}

/** One setting of the workflow file's env block (`text`), or "" when the file is unread, does not parse or has none. */
function workflowValue(text, key) {
  try {
    return String(parseYaml(text ?? "")?.env?.[key] ?? "");
  } catch {
    return "";
  }
}

/**
 * What the usage artifacts publish of the agent's work (lib/seal.mjs transcriptPolicy): on a public repository (or one
 * whose visibility is unread) the event stream and the saved sessions are sealed unless publish_transcripts is on, which
 * WARNs, since anyone signed in to GitHub can then download them; a private repository's need read access to it.
 */
export function transcriptCheck(repoData, publish) {
  const isPrivate = repoData?.private === true;
  const policy = transcriptPolicy({ isPrivate, publish });
  if (policy === "published" && !isPrivate) return WARN("transcripts", "publish_transcripts is on for a public repository: anyone signed in to GitHub can download the agent's event stream and saved sessions (the files it read, the commands it ran and their output) from the usage artifacts for 90 days", "set PENDULUM_PUBLISH_TRANSCRIPTS: false in .github/workflows/pendulum.yml (setup --publish-transcripts false) unless publishing them is intended");
  if (isPrivate) return PASS("transcripts", `private repository: the usage artifacts carry the agent's event stream and saved sessions readable, to those who can read the repository${publish ? " (publish_transcripts is on: they would be readable to anyone if it turned public)" : ""}`);
  return PASS("transcripts", "public repository: the usage artifacts carry the agent's event stream and saved sessions sealed (AES-256-GCM, a key derived from the App's private key, which only this workflow's jobs hold); the usage record stays readable");
}

/**
 * Whether the usage artifacts' seal key derives from the App's private key (lib/seal.mjs sealKey): a key given that
 * does not parse FAILs (a public repository's stages would then upload their usage without the transcript and the
 * stream, and no resume could open one). Null with no key to try: a laptop, a job given an App token, a sandbox stage
 * (handed the derived key, never the App's).
 */
export function sealKeyCheck({ appPrivateKey, repoFull }) {
  if (!appPrivateKey) return null;
  const key = sealKey(appPrivateKey, repoFull);
  if (key) return PASS("seal key", "the usage artifacts' seal key derives from the App's private key");
  return FAIL("seal key", `${sealKeyProblem(appPrivateKey, key)}: a public repository's usage artifacts go up without the agent's event stream and sessions, and no fix-passes resume opens one`, "save the App's private key, the whole PEM file, as PENDULUM_APP_PRIVATE_KEY (gh secret set PENDULUM_APP_PRIVATE_KEY < key.pem)");
}

/** The approval policies under which GitHub can hold a run whose actor is the merge queue's bot (#2683: all_external_contributors did). */
const HOLDS_QUEUE_BOT = new Set(["all_external_contributors", "first_time_contributors"]);

/**
 * The repository's approval policy for outside contributors' runs (`approval_policy` of
 * actions/permissions/fork-pr-contributor-approval), against the `pull_request` `dequeued` run GitHub starts when the
 * merge queue drops a PR: its actor is github-merge-queue[bot], which a strict policy holds for approval, so that run
 * never re-enqueues anything. A WARN, not a FAIL: recovery runs from the queue-watch job's own workflow_dispatch, which
 * nothing holds. Unread (`{error}`: it needs admin) is a WARN that says so.
 */
export function approvalPolicyCheck(read) {
  const policy = read?.approval_policy;
  if (typeof policy !== "string" || !policy) return [WARN("dequeue approval", `unread (needs admin${Number.isInteger(read?.error) ? `; HTTP ${read.error}` : ""}): the approval policy for outside contributors could hold the run GitHub starts when the merge queue drops a PR`, "nothing to change: recovery runs from the queue-watch job either way; run doctor with a gh login that administers the repository to read the policy")];
  if (HOLDS_QUEUE_BOT.has(policy)) return [WARN("dequeue approval", `the approval policy for outside contributors (${policy}) can hold the run GitHub starts when the merge queue drops a PR (its actor, github-merge-queue[bot], counts as one), and a held run re-enqueues nothing`, "nothing to change: recovery runs from the queue-watch job, which watches each queued PR until it leaves and ticks the dispatcher with workflow_dispatch; keep that job (re-run setup --apply workflow if the merge ticks check names it missing)")];
  return [PASS("dequeue approval", `the approval policy for outside contributors (${policy}) does not hold the merge queue's dequeued run`)];
}

/** The running workflow's path in the repository (Actions names it), else Pendulum's own. */
function workflowPath(env) {
  const m = /\/(\.github\/workflows\/[^@]+)@/.exec(env.GITHUB_WORKFLOW_REF || "");
  return m ? m[1] : ".github/workflows/pendulum.yml";
}

/**
 * The workflow doctor checks: read from the default branch on GitHub, which is what the next run uses. A local copy
 * (the workspace on Actions, the clone otherwise) is read only when GitHub's cannot be: one that differs from GitHub's
 * is no check, since nothing reads it while GitHub's reads (local mode takes its settings from the default branch as
 * committed, and doctor --local's `workflow source` row names a working tree whose settings differ).
 * Returns {text (null when there is none), checks}.
 */
export async function workflowText({ repository, read, env = process.env, root = env.GITHUB_WORKSPACE || process.cwd() }) {
  const path = workflowPath(env);
  const file = join(root, path);
  const local = existsSync(file) ? readFileSync(file, "utf8") : null;
  let remote = null;
  let status = 0;
  try {
    remote = await read(path);
  } catch (e) {
    status = e.status || 0;
  }
  if (remote === null) {
    const branch = (await repository).default_branch;
    if (status === 404) return { text: null, checks: local !== null ? [WARN("workflow file", `${path} is in this copy but not on ${branch} on GitHub`, `merge it to ${branch}; runs use the default branch's workflow`)] : [] };
    return { text: local, checks: [WARN("workflow file", `${path} could not be read from ${branch} on GitHub (${status ? `HTTP ${status}` : "error"})${local !== null ? "; the checks read the local copy" : ""}`, "give the token contents: read, or run doctor with a gh login that can read the repository")] };
  }
  return { text: remote, checks: [] };
}

// ------------------------------------------------------------- repository

/**
 * The bash doctor starts: the first `bash` among the absolute PATH entries outside the checkout (the system's newest,
 * such as Homebrew's on macOS, whose /bin/bash is 3.2), else SAFE_PATH's. Never a relative entry (`.`, an empty one,
 * `node_modules/.bin`) or one in the checkout, where the repository's own file named `bash` would run. Null when there
 * is none. With the agent set up on Actions, SAFE_PATH's alone.
 */
export function systemBash(env = process.env, checkout = null) {
  const real = (d) => {
    try {
      return realpathSync(d);
    } catch {
      return resolve(d);
    }
  };
  const root = checkout ? real(checkout) : null;
  const inside = (d) => root !== null && (real(d) === root || real(d).startsWith(`${root}${sep}`));
  // On Actions with the agent set up, only the system directories, as proc.mjs runnerCommand pins every bare command.
  const dirs = agentUser() ? [] : String(env.PATH || "").split(delimiter).filter((d) => isAbsolute(d) && !inside(d));
  return whichSync("bash", { PATH: [...dirs, SAFE_PATH].join(delimiter) });
}

/**
 * Bash's own parse of `command` with the flags Pendulum runs it with (`bash -n`: read, never executed), from `/`, with
 * extglob on (a command may turn it on before the line that uses it, which a parse never runs). Null when it parses;
 * else {refused: true, message: bash's error} when bash refused it, or {refused: false, message} when bash could not
 * parse it here (none found, it did not start, or it ran out of time).
 */
export async function shellSyntax(command, { env = process.env, checkout = null } = {}) {
  const bash = systemBash(env, checkout);
  if (!bash) return { refused: false, message: "no bash found" };
  let r;
  try {
    r = await exec(bash, ["-n", "-O", "extglob", "-eo", "pipefail", "-c", command], { cwd: "/", env: { PATH: SAFE_PATH }, timeoutMs: 30_000 });
  } catch (e) {
    return { refused: false, message: `bash could not start: ${e.code || e.message}` };
  }
  if (r.code === 0) return null;
  if (r.code === null) return { refused: false, message: r.timedOut ? "bash -n timed out" : `bash -n ended on ${r.signal}` };
  return { refused: true, message: r.stderr.trim().split("\n").join("; ").slice(0, 300) || `bash -n exited ${r.code}` };
}

/** Whether a bash word is one fixed string: no expansion, substitution, glob or brace. */
const fixedWord = (w) => !w?.parts || w.parts.every((p) => p.type === "Literal" || p.type === "SingleQuoted" || p.type === "AnsiCQuoted" || (p.type === "DoubleQuoted" && (p.parts || []).every((c) => c.type === "Literal")));

/**
 * The first simple command `command` runs at its own level, read from its bash syntax tree (unbash): {first: that
 * Command node (null when it has none), functions: the functions defined before it, failing: failingFirst}, or {error}
 * when unbash reports one. A function's body runs only when called, so it is no first command.
 */
export function firstCommand(command) {
  const tree = parseShell(command);
  if (tree.errors?.length) return { error: tree.errors[0].message };
  const functions = new Set();
  let first = null;
  const visit = (n) => {
    if (first) return;
    if (n.type === "Function") return void functions.add(n.name.value);
    if (n.type === "Command" && n.name) return void (first = n);
    forEachChild(n, visit);
  };
  visit(tree);
  return { first, functions, failing: failingFirst(tree) };
}

/**
 * The simple command `bash -eo pipefail` runs first whose failure ends the shell, or null: the lead of the first
 * statement (past function definitions and bare assignments), through a subshell or brace group, never one in a `&&`
 * or `||` list, behind `!`, sent to the background or in a condition, whose failure the shell goes on past.
 */
export function failingFirst(tree) {
  const lead = (n) => {
    switch (n?.type) {
      case "Script":
      case "CompoundList": {
        const s = n.commands.find((c) => c.command?.type !== "Function" && !(c.command?.type === "Command" && !c.command.name));
        return s ? lead(s) : null;
      }
      case "Statement":
        return n.background ? null : lead(n.command);
      case "AndOr":
        return n.commands.length === 1 ? lead(n.commands[0]) : null;
      case "Pipeline":
        return n.prefixes.some((p) => p.type === "Negation") ? null : lead(n.commands[0]);
      case "Subshell":
      case "BraceGroup":
        return lead(n.body);
      case "Redirected":
        return lead(n.command);
      case "Command":
        return n.name ? n : null;
      default:
        return null;
    }
  };
  return lead(tree);
}

/** Whether the repository's .npmrc sets `if-present` to anything but false (npm and pnpm then skip a missing script). */
function ifPresent(text) {
  return (text ?? "")
    .split(/\r?\n/)
    .some((line) => {
      const at = line.indexOf("=");
      return at > 0 && line.slice(0, at).trim() === "if-present" && line.slice(at + 1).trim() !== "false";
    });
}

/** A required, literal npm or pnpm run, optionally in one named workspace or directory. Other options
 * (including --if-present), computed words and commands whose failure bash can ignore prove nothing. */
function scriptRun({ first, failing, functions }) {
  if (!first || first !== failing || first.prefix.length || !fixedWord(first.name)) return null;
  const pm = first.name.value;
  if (!["npm", "pnpm"].includes(pm) || functions.has(pm)) return null;
  const words = first.suffix.filter((w) => w.type === "Word");
  const args = [];
  for (const word of words) {
    if (!fixedWord(word)) return null;
    if (word.value === "--") break;
    args.push(word.value);
    // pnpm passes everything after the script name to that script.
    if (pm === "pnpm" && args.at(-2) === "run") break;
  }
  const option = { type: "string", multiple: true };
  const options = pm === "npm"
    ? { workspace: { ...option, short: "w" }, prefix: option }
    : { filter: { ...option, short: "F" }, dir: { ...option, short: "C" } };
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true });
  } catch {
    return null;
  }
  const { values, positionals: [run, script] } = parsed;
  if (run !== "run" || !script || script.startsWith("-") || Object.values(values).flat().length > 1) return null;
  if ((pm === "npm" && script === "env") || (pm === "pnpm" && script.length > 1 && script.startsWith("/") && script.endsWith("/"))) return null;
  const [workspace] = values.workspace ?? values.filter ?? [];
  const [dir] = values.prefix ?? values.dir ?? [];
  // A filter for a set of packages is not a single package name.
  if (workspace !== undefined && (!workspace || /[*!^{}[\]]|\.\.\./.test(workspace))) return null;
  if (dir !== undefined && (!dir || posix.isAbsolute(dir) || posix.normalize(dir).split("/")[0] === "..")) return null;
  return { pm, script, workspace, dir };
}

/** Look up the selector in this revision's declarations. A fixture or another member's script cannot satisfy it. */
async function scriptManifest({ pm, workspace, dir }, io) {
  if (!workspace) return posix.join(dir || "", "package.json");
  const file = pm === "npm" ? "package.json" : "pnpm-workspace.yaml";
  const declared = workspaceDeclarations("", { [file]: await io.read(file) });
  const byPath = posix.join(workspace, "package.json");
  for (const path of io.list("package.json")) {
    if (!declared.some((w) => workspaceMember(w, path))) continue;
    if (path === byPath || jsonObject(await io.read(path))?.name === workspace) return path;
  }
  return null;
}

/** A problem only for a manifest we can identify and read. An unknown selector or directory
 * (undefined) is neither proof of a missing script nor evidence that an update supplies it. */
async function missingScript(run, io) {
  const { script } = run;
  const file = await scriptManifest(run, io);
  if (!file) return undefined;
  const pkg = jsonObject(await io.read(file));
  if (!pkg) return undefined;
  if (ifPresent(await io.read(".npmrc"))) return null;
  if (script === "start" && io.exists(posix.join(posix.dirname(file), "server.js"))) return null;
  const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  return Object.hasOwn(scripts, script) ? null : `no script "${script}" in ${file}`;
}

const scriptFailure = (row, command, why) => FAIL(row, `${command}: ${why}`, `fix the ${row} command or add the script`);

/** Work and review use the effective commands after branchSettings, including single-test runners. */
function validationCommands(inputs) {
  const rows = (inputs.validation ?? []).map((cmd) => ["validation", commandText(cmd)]);
  const budget = String(inputs.budgetCommand || "").trim();
  if (budget) rows.push(["budget command", budget]);
  return rows;
}

/** A plain run needs no walk of the repository. For workspace names, read each manifest at most once. */
async function scriptFindings(outbox, rev, commands) {
  const paths = new Set([".npmrc"]);
  for (const { run } of commands) {
    paths.add(posix.join(run.dir || "", "package.json"));
    if (run.script === "start") paths.add(posix.join(run.dir || "", "server.js"));
  }
  const io = await outbox.treeIo(rev, commands.some((c) => c.run.workspace) ? [] : [...paths]);
  const files = new Map();
  const read = (path) => {
    if (!files.has(path)) files.set(path, io.read(path));
    return files.get(path);
  };
  const tree = { ...io, read };
  const findings = [];
  for (const c of commands) findings.push({ ...c, why: await missingScript(c.run, tree) });
  return findings;
}

/** The attributes used for regeneration and path checks come from the fetched base, even when
 * the saved clone still names an earlier set of checks. */
async function fetchedAttributes(outbox) {
  const rev = outbox.base;
  const files = await outbox.git(["ls-tree", "-r", "-z", "--name-only", rev]);
  if (files.code !== 0 || files.truncated) return { generated: null, checks: null };
  if (!files.stdout.split("\0").some((p) => posix.basename(p) === ".gitattributes")) return { generated: new Map(), checks: new Map() };
  const attrs = await outbox.git(["check-attr", `--source=${rev}`, "-z", "--stdin", GENERATED_ATTR, CHECK_ATTR], { input: files.stdout });
  return readAttributes(attrs);
}

/** Collect script runs from the same commands doctor checks. Only the fetched files decide
 * which commands apply and what the setup command runs. */
async function stageCommandsToCheck(inputs, outbox, checkout) {
  const commands = validationCommands(inputs);
  const check = (row, command, options) => {
    commands.push([row, command]);
    return commandCheck(row, command, { ...options, job: true });
  };
  const options = { inputs, checkout, attributes: await fetchedAttributes(outbox), check };
  if (inputs.regenerate && inputs.regenerateFromWorkflow) {
    const { command } = await outbox.regenerateAt(outbox.base);
    if (command) options.inputs = { ...inputs, regenerate: command };
  }
  const rows = [...(await regenerateChecks(options)), ...(await pathCheckAttrRows(options))];
  if (inputs.setup) {
    commands.push(["setup", inputs.setup, true]);
    rows.push(...await setupFilesCheck({ inputs, checkout, io: await outbox.treeIo(outbox.trunk) }));
  }
  return { commands, failed: rows.filter((r) => r.status === "FAIL") };
}

/** #1933: check the effective commands after branchSettings and after a merge. The base a
 * built-ahead branch can take is its blocker. A deletion on an up-to-date branch is validation's. */
export async function stageScripts(inputs, outbox, on, checkout) {
  const block = async (rows) => {
    const problem = doctorBlock(rows);
    await on.block(problem);
    await on.finish("blocked", problem.reason);
    return null;
  };
  const { commands, failed } = await stageCommandsToCheck(inputs, outbox, checkout);
  if (failed.length) return block(failed);
  const runs = commands.map(([row, command, setup]) => ({ row, command, setup, run: scriptRun(firstCommand(command)) })).filter((c) => c.run);
  const scripts = { behind: false, setup: false, recheck };
  async function recheck() {
    const head = outbox.expected() || outbox.base;
    const absent = (await scriptFindings(outbox, head, runs)).filter((c) => c.why !== null);
    const base = !absent.length || head === outbox.base ? absent : await scriptFindings(outbox, outbox.base, absent);
    const failures = base.filter((c) => c.why);
    if (failures.length) {
      const onTrunk = outbox.trunk && outbox.trunk !== outbox.base ? await scriptFindings(outbox, outbox.trunk, failures) : [];
      const late = new Set(onTrunk.filter((c) => c.why === null).map((c) => c.command));
      return block(failures.map(({ row, command, why }) => late.has(command)
        ? FAIL(row, `${command}: ${why}`, "bring the branch this one is built on up to date with the default branch, which has the script")
        : scriptFailure(row, command, why)));
    }
    const supplied = base.filter((c) => c.why === null);
    scripts.behind = supplied.length > 0 && await outbox.updateOwed();
    scripts.setup = scripts.behind && supplied.some((c) => c.setup);
    return true;
  }
  if (runs.length && !(await recheck())) return null;
  return scripts;
}

/** What bash takes `name` for in `cwd` (`type -t`: file, builtin, function…), or "" when it finds nothing. */
async function commandType(name, { cwd, env }) {
  const bash = systemBash(env, cwd);
  if (!bash) return "";
  // `type` reads PATH and the files there and runs none of them; the PATH is the command's own, as it runs in `cwd`.
  const r = await exec(bash, ["-c", 'type -t -- "$1"', "_", name], { cwd, env: { PATH: env.PATH || SAFE_PATH }, timeoutMs: 30_000 }).catch(() => null);
  return r?.code === 0 ? r.stdout.trim() : "";
}

/**
 * One command's row (setup or validation), never running it: bash parses it (`bash -n`, a refusal FAILs), a
 * `npm|pnpm run X` first command names a script package.json has (missingScript, a FAIL), and bash finds its first
 * simple command here (`type -t`; not found is a WARN, as `missing` says why it may still run). A first command that
 * is no fixed word, or that unbash cannot read, cannot be looked up: a WARN saying so.
 */
export async function commandCheck(row, command, { checkout, env = process.env, missing, pass = "", job = false }) {
  const syntax = await shellSyntax(command, { env, checkout });
  if (syntax?.refused) return FAIL(row, `${command}: bash cannot parse it (${syntax.message})`, `fix the ${row} command: Pendulum runs it with bash -eo pipefail -c`);
  if (syntax) return WARN(row, `${command}: not parsed here (${syntax.message})`, "run doctor where bash runs");
  const read = firstCommand(command);
  if (read.error) return WARN(row, `${command}: bash parses it but doctor's parser does not (${read.error}), so its first command is not looked up`, "nothing to fix if it runs; report it to Pendulum");
  if (!read.first) return PASS(row, `${command}${pass}`);
  const name = read.first.name;
  if (!fixedWord(name)) return WARN(row, `${command}: its first command, ${name.text}, is not a fixed word, so doctor cannot look it up`, `nothing to fix if it runs; a fixed command name lets doctor check it`);
  // A job has not fetched the branch yet. stageScripts checks every script after the fetch.
  const run = !job && scriptRun(read);
  if (run) {
    const why = await missingScript(run, checkoutIo(checkout));
    if (why) return scriptFailure(row, command, why);
  }
  const type = read.functions.has(name.value) ? "function" : await commandType(name.value, { cwd: checkout, env });
  if (!type) return WARN(row, `${command}: ${name.value} is not found here; ${missing}`, `install ${name.value}, or fix the ${row} command`);
  return PASS(row, `${command}${pass}`);
}

/**
 * Generated files (docs/INSTALL.md): the `regenerate` command and the paths the default branch gives the
 * `pendulum-generated` attribute go together. The paths are the default branch's commit's as the checkout has it
 * (`origin/HEAD`, else HEAD), its tree listed and its attributes read by git (`git ls-tree`, `git check-attr --source`)
 * in the agent's sandbox with no secret, as Pendulum's other git on a checkout runs (checkout.mjs runValidation). The
 * command gets a command's row, never run; one without the other is a WARN, since then no conflict on a generated file
 * is regenerated. Neither: no row.
 */
export async function regenerateChecks({ inputs, checkout, env = process.env, attributes, check = commandCheck }) {
  const attrs = (attributes ?? await defaultBranchAttributes(checkout, env)).generated;
  const declared = declaredGenerated(attrs).length;
  const command = inputs.regenerate || "";
  if (!command) return declared ? [WARN("regenerate", `${declared} path(s) of the default branch carry the \`${GENERATED_ATTR}\` attribute and no regeneration command is set, so a conflict on one is judged like any file`, "set PENDULUM_REGENERATE in the workflow's env block to the command that writes them (docs/INSTALL.md, Generated files)")] : [];
  if (!attrs) return [WARN("regenerate", `${command}: the default branch's attributes could not be read (git check-attr --source, git 2.40 or later)`, "run doctor from a clone of the repository")];
  if (!declared) return [WARN("regenerate", `${command}: no path of the default branch carries the \`${GENERATED_ATTR}\` attribute, so the command never runs`, `declare the generated paths in .gitattributes on the default branch (\`<pattern> ${GENERATED_ATTR}\`; docs/INSTALL.md, Generated files)`)];
  return [await check("regenerate", command, { checkout, env, missing: "setup may install it", pass: ` (${declared} declared generated path(s); doctor did not run it)` })];
}

/**
 * One tree and check-attr pass for both declarations, from origin/HEAD or HEAD.
 */
async function defaultBranchAttributes(checkout, env) {
  const gitEnv = scrubbedEnv(env);
  const script = 'r="$(git -C "$1" rev-parse -q --verify "refs/remotes/origin/HEAD^{commit}" || git -C "$1" rev-parse -q --verify "HEAD^{commit}")" || exit 3; git -C "$1" ls-tree -r -z --name-only "$r" | git -C "$1" check-attr --source="$r" -z --stdin "$2" "$3"';
  const attrs = [GENERATED_ATTR, CHECK_ATTR];
  const r = await exec(...backend(gitEnv).sandbox.git(["bash", "-o", "pipefail", "-c", script, "bash", checkout, ...attrs], gitEnv), { env: gitEnv, maxBytes: attrs.length * 64 * 1024 * 1024 }).catch(() => null);
  return readAttributes(r);
}

function readAttributes(r) {
  if (r?.code !== 0 || r.truncated) return { generated: null, checks: null };
  const f = r.stdout.split("\0");
  const generated = new Map(), checks = new Map();
  for (let i = 0; i + 2 < f.length; i += 3) {
    if (f[i + 2] !== "unspecified") (f[i + 1] === GENERATED_ATTR ? generated : checks).set(f[i], f[i + 2]);
  }
  return { generated, checks };
}

/**
 * Path checks (docs/INSTALL.md): the checks path_checks declares and the names the default branch's paths give them
 * (CHECK_ATTR, defaultBranchAttributes) go together. A name a path gives that no check declares FAILs, since a change to
 * that path Blocks, as does a value that names no check (namesOf); a declared check no path names, which never runs,
 * WARNs; each command check gets a command's row, never run. Neither declared nor named: no row.
 */
export async function pathCheckAttrRows({ inputs, checkout, env = process.env, attributes, check = commandCheck }) {
  const { checks, problem } = pathChecks(inputs);
  const attrs = (attributes ?? await defaultBranchAttributes(checkout, env)).checks;
  if (!attrs) return checks.length ? [WARN("path checks", "the default branch's attributes could not be read (git check-attr --source, git 2.40 or later)", "run doctor from a clone of the repository")] : [];
  const named = new Set();
  const bare = [];
  for (const [path, value] of attrs) {
    const names = namesOf(value);
    if (!names) bare.push(`${path} (${value || "empty"})`);
    for (const n of names ?? []) named.add(n);
  }
  const out = [];
  const declared = new Set(checks.map((c) => c.name));
  const undeclared = [...named].filter((n) => !declared.has(n));
  if (undeclared.length && !problem) out.push(FAIL("path checks", `the default branch's .gitattributes names ${undeclared.join(", ")} (\`${CHECK_ATTR}\`), which path_checks does not declare, so a change to those paths Blocks`, "declare each in path_checks in the workflow's env block, or fix the attribute (docs/INSTALL.md, Path checks)"));
  if (bare.length) out.push(FAIL("path checks", `${bare.length} path(s) of the default branch give \`${CHECK_ATTR}\` a value that names no check, so a change to them Blocks: ${bare.slice(0, 3).join(", ")}`, `write \`<pattern> ${CHECK_ATTR}=<name>\`, or \`!${CHECK_ATTR}\` to clear it (docs/INSTALL.md, Path checks)`));
  const unnamed = checks.filter((c) => !named.has(c.name)).map((c) => c.name);
  if (unnamed.length) out.push(WARN("path checks", `no path of the default branch names ${unnamed.join(", ")} (\`${CHECK_ATTR}=<name>\` in .gitattributes), so ${unnamed.length > 1 ? "they never run" : "it never runs"}`, "give the paths each one covers the attribute in .gitattributes on the default branch (docs/INSTALL.md, Path checks)"));
  for (const c of checks.filter((x) => x.command)) out.push(await check(`path check ${c.name}`, c.command, { checkout, env, missing: "setup may install it" }));
  return out;
}

/** What a finding's named test would run, including local mode's override. Never start a validation command here. */
export async function namedTestChecks(validation, read, override) {
  const commands = override ? settingList(override) : validation;
  const out = [];
  if (commands.length && !splitValidation(commands).whole.length) {
    const setting = override ? "PENDULUM_LOCAL_VALIDATION" : "validation";
    out.push(FAIL("validation", `${setting} lists only single-test runners, leaving nothing for the validation pass`, `add a command without the named: mark to ${setting}`));
  }
  for (const cmd of commands.map(commandText)) {
    const scope = await fixedSelection(cmd, read);
    if (scope?.tests) out.push(WARN("named test", `${cmd} cannot run one test for a review finding because ${scope.why}`, scope.fix));
  }
  return out;
}

export async function repositoryChecks({ inputs, checkout, env = process.env, runSetup = false, local = false, job = false, wf = readWorkflowEnv(checkout) }) {
  const out = [];
  if (!checkout || !existsSync(join(checkout, ".git"))) return [WARN("repository", "no checkout to inspect", "run from a clone or pass --checkout")];
  const { source, command: install, installs: auto } = installChoice(checkout, inputs.install);
  // Each program the automatic install runs, looked up where doctor runs (a stage's install needs it on PATH).
  const noTool = [];
  for (const i of auto) if (!(await commandType(i.tool, { cwd: checkout, env }))) noTool.push(i);
  const lockfiles = auto.map((i) => `${i.lockfile}: ${i.command}`).join("; ");
  if (source === "off") out.push(PASS("lockfile", "installation is turned off by choice (install: none)"));
  else if (source === "unrecognised") out.push(WARN("lockfile", "no lockfile recognised", "set install: <command> or install: none"));
  else if (noTool.length) out.push(WARN("lockfile", `${lockfiles}; ${noTool.map((i) => `${i.tool} is not found here`).join(", ")}, so every stage's install fails unless setup installs it`, `install ${noTool.map((i) => i.tool).join(" and ")} in the setup command, or set install: to the command this repository needs (install: none skips)`));
  else out.push(PASS("lockfile", auto.length ? lockfiles : install));
  const validation = validationCommands(inputs);
  for (const [row, cmd] of validation) out.push(await commandCheck(row, cmd, { checkout, env, job, missing: "setup may install it" }));
  out.push(...(await namedTestChecks(inputs.validation, checkoutIo(checkout).read, local && (env.PENDULUM_LOCAL_VALIDATION || wf.PENDULUM_LOCAL_VALIDATION))));
  if (!inputs.validation.length) out.push(WARN("validation", "no validation commands", "set validation: so Pendulum has a feedback loop"));
  if (inputs.setup) {
    if (runSetup) {
      const r = await exec("bash", ["-eo", "pipefail", "-c", inputs.setup], { cwd: checkout, env, timeoutMs: 20 * 60_000 });
      out.push(r.code === 0 ? PASS("setup", inputs.setup) : FAIL("setup", `${inputs.setup} exited ${r.code}`, "fix the setup command"));
    } else {
      out.push(await commandCheck("setup", inputs.setup, { checkout, env, job, missing: "the runner may have it", pass: " (parsed and looked up; doctor did not run it: --run-setup does)" }));
    }
  }
  if (!job) {
    const options = { inputs, checkout, env, attributes: await defaultBranchAttributes(checkout, env) };
    out.push(...(await regenerateChecks(options)), ...(await pathCheckAttrRows(options)));
  }
  // `local`: the developer's own checkout in local mode (doctor --local). A worker job's checkout in local mode is the
  // agent's clone, which local.mjs init() has already covered from the developer's checkout.
  if (local) out.push(...localDatabaseChecks({ checkout, env, wf }));
  const list = protectedPaths(inputs.protectedAdditions);
  const absent = list.filter((p) => !existsSync(join(checkout, p.replace(/\/$/, ""))));
  out.push(absent.length ? WARN("protected paths", `absent: ${absent.join(", ")}`, "the list still applies; absent paths cannot be touched") : PASS("protected paths", list.join(", ")));
  if (!job) out.push(...(await setupFilesCheck({ inputs, checkout, list, env })));
  out.push(...(await installScriptsCheck({ inputs, checkout, install, env })));
  const skillsDir = join(checkout, ".agents", "skills");
  if (existsSync(skillsDir)) {
    for (const name of readdirSync(skillsDir)) {
      const f = join(skillsDir, name, "SKILL.md");
      if (!existsSync(f)) continue;
      const text = readFileSync(f, "utf8");
      const fm = /^---\n([\s\S]*?)\n---/.exec(text);
      const okFm = fm && /^name:\s*\S/m.test(fm[1]) && /^description:\s*\S/m.test(fm[1]);
      const lines = text.split("\n").length;
      const words = text.split(/\s+/).filter(Boolean).length;
      if (!okFm) out.push(FAIL("repository skill", `${name}: frontmatter needs name and description`, `edit ${f}`));
      else if (lines > SKILL_PAGE.lines || words > SKILL_PAGE.words) out.push(WARN("repository skill", `${name}: ${lines} lines, ${words} words`, `one page per skill: at most ${SKILL_PAGE.lines} lines and ${SKILL_PAGE.words} words`));
      else out.push(PASS("repository skill", `${name} (${lines} lines)`));
    }
  }
  // Git LFS: a repository whose .gitattributes routes files through LFS needs git-lfs where the worker runs, or its
  // media would be committed as plain blobs (the commit hook refuses them) and nothing would upload on push.
  if (await usesLfs(checkout)) {
    const v = await lfsVersion(env);
    out.push(v ? PASS("git lfs", v) : FAIL("git lfs", ".gitattributes uses Git LFS and git-lfs is not installed", "install git-lfs on the runner or machine (apt-get install git-lfs; GitHub-hosted runners ship it)"));
    // What a default fetch of the default branch brings (lfsFetchCheck), read from its tree with nothing downloaded.
    if (v) {
      const gitEnv = scrubbedEnv(env);
      const at = await exec("git", ["-C", checkout, "rev-parse", "-q", "--verify", "refs/remotes/origin/HEAD^{commit}"], { env: gitEnv }).catch(() => ({ code: 1 }));
      out.push(lfsFetchCheck(await defaultFetch(checkout, at.code === 0 ? String(at.stdout).trim() : "HEAD", { env: gitEnv })));
    }
  }
  return out;
}

export { LFS_FETCH_WARN_BYTES };

const count = (n) => n.toLocaleString("en-US");
const megabytes = (bytes) => (bytes < 5e5 ? "under 1 MB" : `${count(Math.round(bytes / 1e6))} MB`);

/**
 * The `git lfs fetch` row (#1074), from lfs.mjs defaultFetch (null: git-lfs could not list the files): the files and
 * megabytes a default Git LFS fetch of the default branch's commit brings, as its `.lfsconfig` declares it, beside
 * what the declaration leaves out. Over LFS_FETCH_WARN_BYTES it is a WARN naming the declaration as the fix.
 */
export function lfsFetchCheck(fetch) {
  if (!fetch) return WARN("git lfs fetch", "the size of the default Git LFS fetch could not be read (git lfs ls-files --json)", "update git-lfs to 3.2 or later");
  const size = `${count(fetch.files)} file(s), ${megabytes(fetch.bytes)}`;
  const out = fetch.all.files - fetch.files;
  const left = fetch.include || fetch.exclude ? `; .lfsconfig leaves out ${count(out)} file(s), ${megabytes(fetch.all.bytes - fetch.bytes)}` : "";
  if (fetch.bytes <= LFS_FETCH_WARN_BYTES) return PASS("git lfs fetch", `the default fetch brings ${size}${left}`);
  return WARN("git lfs fetch", `the default fetch brings ${size}, downloaded before a stage starts${left}`, "declare what a default fetch brings in .lfsconfig on the default branch: lfs.fetchexclude names the folders few tasks read, which then stay pointer files");
}

/**
 * The setup guard's view of a checkout (logic.mjs setupGuard `io`): files read from it, its package.json files found
 * by walking it (`.git` and `node_modules` left out), its symlinks read, absolute paths into it read as its own.
 */
export function checkoutIo(checkout, env = process.env) {
  const at = (p) => join(checkout, p);
  return {
    env,
    roots: [checkout],
    read: (p) => {
      try {
        return readFileSync(at(p), "utf8");
      } catch (e) {
        return e.code === "ENOENT" || e.code === "ENOTDIR" ? null : undefined;
      }
    },
    exists: (p) => existsSync(at(p)),
    link: (p) => {
      try {
        return lstatSync(at(p)).isSymbolicLink() ? readlinkSync(at(p)) : null;
      } catch {
        return null;
      }
    },
    list: (name) => {
      const found = [];
      const walk = (dir) => {
        let entries;
        try {
          entries = readdirSync(join(checkout, dir), { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const p = dir ? `${dir}/${e.name}` : e.name;
          if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules") walk(p);
          else if (e.name === name && e.isFile()) found.push(p);
        }
      };
      walk("");
      return found;
    },
  };
}

/**
 * What the setup command runs from the repository (logic.mjs setupGuard, read in `checkout`): {files, guard}, `files`
 * the regular files the command itself names (`scripts/ci/setup.sh`, `bash -e ./x.sh && scripts/ci/toolchain.sh`),
 * each to be a protected path. Setup runs as the runner beside the App's key on every route (as root into the image
 * every stage starts from, with a sandbox), so a worker's commit must not change any of it.
 */
export async function setupRuns(setup, checkout, env = process.env) {
  const guard = await setupGuard(setup, checkoutIo(checkout, env));
  const files = guard.named.filter((p) => {
    try {
      return statSync(join(checkout, p)).isFile();
    } catch {
      return false;
    }
  });
  return { files, guard };
}

/** What the setup guard does not follow, said on doctor's setup-files row whatever the command. */
export const SETUP_NOT_FOLLOWED = "Not followed, so protect them yourself: what a program reads by its own convention (a Makefile, docker compose files, the pyproject.toml uv or poetry read), what a file setup runs reads in turn (a script's own source), python -c imports and PYTHONPATH";
const listed = (xs, n = 6) => `${xs.slice(0, n).join(", ")}${xs.length > n ? ` and ${xs.length - n} more` : ""}`;

/**
 * Setup runs as the runner beside the App's key on every route (with sudo on Actions, as root into a sandbox's image), so
 * every repository file its command names must be a protected path: otherwise a worker's change to it, once merged, runs
 * there. What it may run that cannot be named (a variable, a substitution's output, a glob, a shell reading a pipe, remote
 * code), in the command or a package.json script it runs, cannot be protected at all. FAIL on either, in a job too: the
 * run Blocks before such a setup runs. The rest of what it runs (setupGuard `files` and `scripts`) needs no entry:
 * Pendulum refuses a push that changes any of it (outbox.mjs). What the `install` command may run that cannot be named
 * is a WARN: every file then counts as toolchain to a fix pass (logic.mjs fixScopeRefused).
 */
export async function setupFilesCheck({ inputs, checkout, list = protectedPaths(inputs.protectedAdditions), env = process.env, io }) {
  const out = [];
  const install = inputs.install && inputs.install !== "auto" && inputs.install !== "none" ? commandRefs(inputs.install, { env, roots: [checkout] }).unresolved : [];
  if (install.length) out.push(WARN("install files", `the install command runs ${listed(install)}, which Pendulum cannot resolve to repository files, so a fix pass may change no file its scope does not name`, "name each file literally in the install command, or move the command into a script file"));
  if (!inputs.setup) return out;
  const guard = io && await setupGuard(inputs.setup, io);
  const runs = guard ? { guard, files: guard.named.filter(io.isFile) } : await setupRuns(inputs.setup, checkout, env);
  return setupFileRows(runs, list, out);
}

function setupFileRows({ files, guard }, list, out) {
  if (guard.unresolved.length) return [FAIL("setup files", `the setup command runs ${listed(guard.unresolved, 4)}, which Pendulum cannot resolve to repository files, so it cannot keep a worker from changing what runs as the runner beside the App's key`, "name each file the setup runs literally (bash scripts/ci/setup.sh), or move the command into a script file in the repository; setup --apply workflow then protects it"), ...out];
  const bare = unprotectedFiles(files, list);
  if (bare.length) return [FAIL("setup files", `the setup command runs ${bare.join(", ")} as the runner, beside the App's key, and no protected path covers it: a worker's merged change to it would run there`, `add ${bare.map((f) => `/${f}`).join(", ")} to protected_paths (PENDULUM_PROTECTED_PATHS in .github/workflows/pendulum.yml; a leading / protects it at the root only); setup --apply workflow adds it`), ...out];
  const guarded = guard.files.filter((f) => !files.includes(f));
  const scripts = guard.scripts.map((x) => `${x.pkg === "*" ? "any package.json" : x.pkg} scripts.${x.name}`);
  const parts = [...(files.length ? [`${files.join(", ")} protected`] : []), ...(guarded.length ? [`a push changing ${listed(guarded)} is refused`] : []), ...(scripts.length ? [`and one changing ${listed(scripts)}`] : [])];
  out.unshift(PASS("setup files", `${parts.length ? `${parts.join("; ")}: what the command names or runs by name (a PATH entry, a package.json script and what it runs, an install's lifecycle scripts, a package manager's own files)` : "the command names no repository file it runs"}. ${SETUP_NOT_FOLLOWED}`));
  return out;
}

/**
 * What installScriptsCheck decides on, for one command: `made`, the installs it makes with install scripts on
 * (setupGuard `installs`), and `unread`, what was not read for installs: the `files` the command runs and what it runs
 * that cannot be named (`unresolved`).
 */
export async function installsMade(command, checkout, env = process.env) {
  const { files, guard } = await setupRuns(command, checkout, env);
  return { made: guard.installs, unread: { files, unresolved: guard.unresolved } };
}

/**
 * The package installs a setup or install command makes with install scripts on (#1371): one row for each setting set,
 * WARN when it makes one, else PASS. Decided on the command as bash parses it and the package manager's own settings
 * (logic.mjs setupGuard `installs`: any install or build subcommand of npm, pnpm, yarn or bun, a global one too, in
 * the command or a package.json script it runs; off by `--ignore-scripts`, then `npm_config_ignore_scripts`, then the
 * `ignore-scripts` key of the .npmrc the manager reads), never on the command's text. What it says of each manager is
 * what that manager does: npm and Yarn run every dependency's install scripts; pnpm from version 10 and Bun run the
 * repository's own and those of the dependencies it allows (`onlyBuiltDependencies`, `trustedDependencies`), neither of
 * which is read here, so theirs "may run". Every row names what was not read, and claims nothing of it: the files the
 * command runs (a shell script's own installs) and any other program it starts. `install`: the command the setting
 * resolves to (checkout.mjs installCommand), null for none.
 */
export async function installScriptsCheck({ inputs, checkout, install = installCommand(checkout, inputs.install), env = process.env }) {
  const at = (x) => (x.global ? "global" : x.workspace ? "every workspace package" : !x.dirs.length ? "a directory doctor cannot follow" : x.dirs.map((d) => d || "the root package").join(", "));
  const fix = "turn scripts off on that install (--ignore-scripts; for npm and pnpm also ignore-scripts=true in the .npmrc beside its package.json), then build by name only the packages that need it";
  const out = [];
  for (const [name, command, as] of [["setup", inputs.setup, "as the runner, with its sudo"], ["install", install, "in every stage, as the agent user"]]) {
    if (!command) continue;
    const { made: installs, unread: { files, unresolved } } = await installsMade(command, checkout, env);
    const guard = { installs, unresolved };
    const unread = `Not read: installs made inside ${files.length ? `the files it runs (${listed(files, 4)}) or ` : ""}another program it starts${guard.unresolved.length ? `, and what it runs that doctor cannot name (${listed(guard.unresolved, 2)})` : ""}`;
    const made = [...new Set(guard.installs.map((x) => `${x.manager} ${x.sub} (${at(x)})`))];
    if (!made.length) {
      out.push(PASS(`${name} scripts`, `the ${name} command itself makes no package install with install scripts on. ${unread}`));
      continue;
    }
    const all = guard.installs.some((x) => x.manager === "npm" || x.manager === "yarn");
    out.push(WARN(`${name} scripts`, `the ${name} command installs packages with install scripts on: ${listed(made, 4)}. ${all ? "npm and Yarn run every dependency's install scripts" : "pnpm from version 10 and Bun run the install scripts of the dependencies the repository allows, older pnpm every dependency's, so they may run"} ${as}. ${unread}`, fix));
  }
  return out;
}

/**
 * The harness CLI version each harness installs off local mode, and why (choice.mjs resolveHarnessVersion over
 * harness_version and harness_min_age_days, `registry` the npm registry's documents): one row per harness. None chosen
 * is a FAIL for the workflow's harness (`workflowHarness`) and the repository's reviewer_harness (#1050), whose stages
 * Block on it, and a WARN for the others, which Block only an Objective whose label or override picks them (Pendulum's
 * default reviewer harness gives way to the work's). Local mode runs this machine's own CLIs and installs none.
 */
export async function harnessVersionChecks({ inputs, workflowHarness: own = workflowHarness(), registry, now } = {}) {
  const rows = [];
  for (const [h, c] of Object.entries(CLI)) {
    const r = await resolveHarnessVersion({ harness: h, pkg: c.pkg, spec: inputs.harnessVersion, workflowHarness: own, minAgeDays: inputs.harnessMinAgeDays, ...(registry ? { registry } : {}), ...(now ? { now } : {}) });
    const name = `harness version (${h})`;
    if (r.version) rows.push(PASS(name, `${c.pkg}@${r.version}: ${r.why}`));
    else rows.push((h === own || h === inputs.reviewerHarness ? FAIL : WARN)(name, r.problem.reason, r.problem.fix));
  }
  return rows;
}

// ------------------------------------------------------------------ runner

const resolvConf = () => {
  try {
    return readFileSync("/etc/resolv.conf", "utf8");
  } catch {
    return "";
  }
};
/** The `nameserver` addresses in resolv.conf `text` that a confined unit still reaches (proc.mjs CONFINED_PROPS): 127.0.0.1 and ::1. */
export const loopbackResolvers = (text) =>
  String(text || "")
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f[0] === "nameserver" && ["127.0.0.1", "::1"].includes(f[1]))
    .map((f) => f[1]);

/** Where the job or loop runs: harness CLI, timeout, gh, node, git, the sandbox; with `srt` (local mode's doctor), srt's floor. */
export async function runnerChecks({ inputs, env = process.env, srt = false }) {
  const out = [];
  const bin = await onPath(CLI[inputs.harness]?.bin || "");
  out.push(bin ? PASS("harness cli", bin) : FAIL("harness cli", `${CLI[inputs.harness]?.bin} not installed`, `the action installs ${CLI[inputs.harness]?.pkg}; on a laptop: npm install -g ${CLI[inputs.harness]?.pkg}`));
  const selfHosted = env.RUNNER_ENVIRONMENT === "self-hosted";
  const ceiling = selfHosted ? SELF_HOSTED_CEILING : HOSTED_CEILING;
  out.push(inputs.timeoutMinutes <= ceiling ? PASS("timeout", `${inputs.timeoutMinutes} min under the ${ceiling} min ceiling`) : FAIL("timeout", `${inputs.timeoutMinutes} min exceeds the ${selfHosted ? "self-hosted" : "hosted"} ceiling of ${ceiling}`, "lower timeout_minutes or move to a self-hosted runner"));
  // A sandbox vendor's session cap is not checked here: it is the vendor plan's, which only the vendor's answer at a
  // stage's start shows. The launcher fits each stage to the session granted (launch.mjs createSession).
  out.push((await onPath("gh")) ? PASS("gh", "present") : FAIL("gh", "gh not on PATH", "install the GitHub CLI"));
  // On Actions the harness runs as its own uid in a transient systemd unit (lib/agent.mjs): passwordless sudo and
  // systemd-run, which GitHub's hosted runners have.
  if (env.GITHUB_ACTIONS) {
    const s = await exec("/usr/bin/sudo", ["-n", "/usr/bin/true"], { env: { PATH: "/usr/bin:/bin" } }).catch(() => ({ code: 1 }));
    out.push(s.code === 0 ? PASS("sudo", "passwordless sudo for the agent uid") : FAIL("sudo", `sudo -n fails on this ${selfHosted ? "self-hosted " : ""}runner`, "give the runner's user passwordless sudo (Pendulum creates the pendulum-agent user and runs the harness as it)"));
    const launcher = await agentLauncher();
    out.push(launcher ? PASS("agent launcher", launcher === "systemd" ? "systemd-run (a transient unit per command)" : "unshare, setpriv and a cgroup v2 group (no systemd here)") : FAIL("agent launcher", "neither systemd-run nor unshare with a cgroup v2 hierarchy", "run on a runner with systemd, or a Linux machine with util-linux and cgroup v2"));
    // The install and validation keep loopback (lib/egress.mjs): a name server there still answers their lookups.
    if (launcher === "systemd") {
      const at = loopbackResolvers(resolvConf());
      if (at.length) out.push(WARN("egress boundary: resolver", `/etc/resolv.conf names a name server on loopback (${at.join(", ")}): the install and validation keep loopback, so they can still look names up through it, and a lookup carries data out`, "point the runner at a name server off 127.0.0.1 and ::1 (systemd-resolved's 127.0.0.53 is already out of their reach), or accept that lookups leave the runner"));
    }
    const home = await agentHomeProblem();
    out.push(home ? FAIL("agent home", home, `remove that user or give it the home ${AGENT_HOME}: Pendulum wipes that path before each job`) : PASS("agent home", `${AGENT_USER} at ${AGENT_HOME}`));
  }
  out.push(nodeCheck());
  out.push(gitCheck(await onPath("git"), await gitVersion()));
  if (srt) out.push(srtCheck(!!(await onPath("srt")), srtVersion()));
  out.push(...(await claudeSandboxChecks({ inputs, env })));
  return out;
}

/** The least Node.js Pendulum runs on: the line the runner and the sandbox image support (Node.js 24 is LTS). */
export const NODE_FLOOR = [24, 0, 0];

/** The Node.js running Pendulum here (`version`, process.versions.node): FAIL below NODE_FLOOR, naming the fix. */
export function nodeCheck(version = process.versions.node) {
  const v = String(version).split(".").map(Number);
  const min = NODE_FLOOR.join(".");
  if (gitAtLeast(v, NODE_FLOOR)) return PASS("node", version);
  return FAIL("node", `Node.js ${version} is older than ${min}, the least Pendulum runs on`, `set node_version (or PENDULUM_NODE_VERSION) to ${NODE_FLOOR.slice(0, 2).join(".")} or newer, or update the runner's or this machine's Node.js`);
}

/**
 * git where Pendulum runs: present, and at least MERGE_BASE_GIT, which `git merge-tree --merge-base` needs (the rebase
 * check of a send-back's conflict pass, and what a review reads after a rebase). `version` from outbox.mjs gitVersion.
 */
export function gitCheck(present, version) {
  if (!present) return FAIL("git", "git not on PATH", "install git");
  const min = MERGE_BASE_GIT.join(".");
  if (!version) return WARN("git", "present; its version could not be read", `use git ${min} or later`);
  const v = version.join(".");
  if (gitAtLeast(version, MERGE_BASE_GIT)) return PASS("git", v);
  return WARN("git", `git ${v} is older than ${min} and has no \`git merge-tree --merge-base\`: with a decider (a hosted provider's model, or the stage's harness) every send-back's conflict pass Blocks (with decision_route off its commits are matched), and a review after a rebase reads the whole PR again`, `install git ${min} or later`);
}

export { srtVersion };

/** srt where local mode runs (`version` from srtVersion): FAIL below SRT_FLOOR or unreadable, naming the fix. */
export function srtCheck(present, version) {
  const fix = SRT_FIX;
  if (!present) return FAIL("srt", "srt not on PATH; Pendulum's own commands run in it", fix);
  const min = SRT_FLOOR.join(".");
  if (!version) return FAIL("srt", `present; its version could not be read (srt --version), and local mode needs ${min} or later`, fix);
  if (srtAtFloor(version)) return PASS("srt", version.join("."));
  return FAIL("srt", `srt ${version.join(".")} is older than ${min}, the least local mode runs on`, fix);
}

/** Per harness with a sandbox on a runner: its name in the checks, and the binaries it needs where the job runs. */
const RUNNER_SANDBOX = {
  claude: { name: "Claude Code", bins: [["bwrap", "bubblewrap"], ["socat", "socat"], ["rg", "ripgrep"]], refuses: "refuses to start without it" },
  codex: { name: "Codex", bins: [["bwrap", "bubblewrap"]], refuses: "the stage Blocks before it starts without it" },
  copilot: { name: "Copilot", bins: [["bwrap", "bubblewrap"], ["slirp4netns", "slirp4netns"], ["socat", "socat"]], refuses: "the stage Blocks before it starts without it" },
};

/** The one-time admin step a self-hosted Ubuntu runner needs for Claude Code's sandbox (the Action applies it only on GitHub's hosted runners). */
export const APPARMOR_ADMIN_STEP = "once, as an admin on the runner host: printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile pendulum-bwrap /usr/bin/bwrap flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/pendulum-bwrap && sudo apparmor_parser -r /etc/apparmor.d/pendulum-bwrap; where `sudo grep unpriv_bwrap /sys/kernel/security/apparmor/profiles` finds Ubuntu's bwrap-userns-restrict profile, also: sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict && sudo ln -s /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/ (the profile the Action loads on GitHub's hosted runners)";
/** Copilot's sandbox makes its namespaces with util-linux unshare, which its bwrap joins: the grant is unshare's. */
export const APPARMOR_UNSHARE_STEP = "once, as an admin on the runner host: printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile pendulum-unshare /usr/bin/unshare flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/pendulum-unshare && sudo apparmor_parser -r /etc/apparmor.d/pendulum-unshare; where `sudo grep -E 'unpriv_(bwrap|unshare)' /sys/kernel/security/apparmor/profiles` finds Ubuntu's bwrap-userns-restrict or unshare-userns-restrict profile, also unload and disable it: sudo apparmor_parser -R /etc/apparmor.d/<name> && sudo ln -s /etc/apparmor.d/<name> /etc/apparmor.d/disable/ (the profile the Action loads on GitHub's hosted runners)";

/**
 * Every harness on Actions and in a cloud sandbox runs its commands in its own bubblewrap sandbox (harness.mjs
 * claudeRunner, codexRunner, copilotRunner). Wherever their settings are checked: each `allowed_domains` entry they would
 * drop is a WARN. Where the job runs (a runner job, a sandbox stage): the binaries each needs, which the Action and the
 * stage's start install on Ubuntu; on a self-hosted runner, AppArmor letting bwrap (and for Copilot unshare) make user
 * namespaces, which the Action does not change there; for Codex and Copilot, the confinement probe their stage runs
 * before every start, run once (`start`), which fails where the sandbox cannot start or does not confine. Not in local
 * mode, whose own checks name them (local.mjs). `has`, `read`, `profiles` and `start` are seams for the tests.
 */
export async function claudeSandboxChecks({ inputs, env = process.env, local = backend(env).name === "local", has = onPath, read = (p) => readFileSync(p, "utf8"), profiles = apparmorProfiles, start = null, restore = sessionRestoreStart }) {
  const h = inputs.harness;
  const sb = RUNNER_SANDBOX[h];
  if (!sb || local) return [];
  const out = [];
  const dropped = droppedDomains(input("allowed_domains", { env }));
  if (dropped.length) out.push(WARN("allowed_domains", `not host names, so ${sb.name}'s sandbox does not allow them: ${dropped.map((d) => JSON.stringify(d)).join(", ")}`, "write each as a host name (example.com) or *. and one (*.example.com), comma or space separated; no scheme, port, path or IP address"));
  if (!(env.GITHUB_ACTIONS || env.PENDULUM_STAGE_SANDBOX === "1")) return out;
  const pkgs = sb.bins.map(([, pkg]) => pkg).join(" ");
  const missing = [];
  for (const [bin, pkg] of sb.bins) {
    const ok = await has(bin);
    if (!ok) missing.push(bin);
    out.push(ok ? PASS(`${h} sandbox: ${bin}`, "present") : FAIL(`${h} sandbox: ${bin}`, `${bin} not on PATH; ${sb.name} runs every command in its bubblewrap sandbox here and ${sb.refuses}`, `install ${pkg} on the runner (sudo apt-get install -y ${pkgs}; the Action does this on GitHub's hosted runners)`));
  }
  if (env.RUNNER_ENVIRONMENT === "self-hosted") {
    let restricted = false;
    try {
      restricted = read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").trim() === "1";
    } catch {
      // no such restriction on this kernel
    }
    const loaded = restricted || (await has("apparmor_parser")) ? await profiles() : "";
    // Copilot's sandbox makes its namespaces with unshare and bubblewrap joins them: the grant is unshare's, and Ubuntu's
    // restricting profiles (bwrap-userns-restrict, unshare-userns-restrict from 25.04) must not be loaded.
    const copilot = h === "copilot";
    const granted = copilot ? /^pendulum-unshare /m.test(loaded) : /^pendulum-bwrap /m.test(loaded);
    const blocks = (restricted && !granted) || /^unpriv_bwrap /m.test(loaded) || (copilot && /^unpriv_unshare /m.test(loaded));
    const step = copilot ? APPARMOR_UNSHARE_STEP : APPARMOR_ADMIN_STEP;
    out.push(blocks ? FAIL(`${h} sandbox: apparmor`, `AppArmor keeps ${copilot ? "unshare" : "bwrap"} from making the user namespaces ${sb.name}'s sandbox needs on this self-hosted runner, and the Action changes no host-wide setting off GitHub's hosted runners`, step) : PASS(`${h} sandbox: apparmor`, restricted ? `the ${copilot ? "pendulum-unshare profile lets unshare" : "pendulum-bwrap profile lets bwrap"} make user namespaces` : "no user-namespace restriction"));
  }
  // Codex's and Copilot's sandboxes, started once where the job runs (the stage checks again as the agent before every start).
  const starter = start ?? (h === "codex" ? codexSandboxStart : h === "copilot" ? copilotSandboxStart : null);
  const r = starter && (h === "codex" || h === "copilot") && !missing.length ? await starter(env) : null;
  if (r) {
    const fix = env.RUNNER_ENVIRONMENT === "self-hosted" ? (h === "copilot" ? APPARMOR_UNSHARE_STEP : APPARMOR_ADMIN_STEP) : h === "copilot" ? "give unshare unprivileged user and network namespaces (on Ubuntu the pendulum-unshare AppArmor profile, which the Action loads on GitHub's hosted runners), and slirp4netns /dev/net/tun and an iptables that can add an IPv6 table (the cloud sandbox's start sees to both)" : "give bwrap unprivileged user and network namespaces (on Ubuntu the pendulum-bwrap AppArmor profile, which the Action loads on GitHub's hosted runners)";
    out.push(r.ok ? PASS(`${h} sandbox: start`, `${sb.name}'s sandbox starts and confines here`) : FAIL(`${h} sandbox: start`, `${sb.name}'s sandbox does not start here: ${r.reason}`, fix));
  }
  // A held session put back as the agent, as every resumed stage does (lib/untar.mjs), where the agent exists.
  const back = await restore(env);
  if (back) out.push(back.ok ? PASS("session restore", "a held session is put back as the agent here") : FAIL("session restore", `a held session cannot be put back as the agent here, so a resumed stage Blocks (git-clear): ${back.reason}`, "report it as a bug (CONTRIBUTING.md, Reporting a bug) with this line and the runner's OS: the agent's confinement refuses what the unpacker needs"));
  return out;
}

/**
 * A held session's round trip where the job runs, as the agent in its temp directory: a nested directory archived with
 * tar, as Pendulum captures a session (claude-runner.mjs archiveSession), and unpacked into a fresh directory, as every
 * reset puts one back (untar.mjs). {ok, reason}, or null before the agent exists.
 */
async function sessionRestoreStart(env = process.env) {
  const agent = agentUser();
  if (!agent) return null;
  const dir = `${agent.tmp}/session-restore-check`;
  const opts = { cwd: agent.tmp, env: scrubbedEnv(env) };
  try {
    const made = await exec("/bin/sh", ["-c", 'set -e; rm -rf -- "$1"; mkdir -p -- "$1/from/s1/checkpoints" "$1/to"; echo pendulum > "$1/from/s1/checkpoints/index.md"', "sh", dir], opts);
    if (made.code !== 0) return { ok: false, reason: `the check could not be set up: ${String(made.stderr).trim().split("\n").at(-1)?.slice(0, 200) || ""}` };
    const tar = await tarAsAgent(`${dir}/from`, ["s1/checkpoints/index.md"], opts);
    if (tar.code !== 0) return { ok: false, reason: `a session could not be archived as the agent: ${String(tar.stderr).trim().split("\n").at(-1)?.slice(0, 200) || `exit ${tar.code}`}` };
    const put = await untarAsAgent(tar.stdout, `${dir}/to`, opts);
    if (put.code !== 0) return { ok: false, reason: String(put.stderr).trim().split("\n").at(-1)?.slice(0, 200) || `exit ${put.code}` };
    const got = await exec("/bin/cat", [`${dir}/to/s1/checkpoints/index.md`], opts);
    return got.code === 0 && String(got.stdout).trim() === "pendulum" ? { ok: true } : { ok: false, reason: "the unpacked session is not what was archived" };
  } finally {
    await exec("/bin/rm", ["-rf", "--", dir], opts).catch(() => {});
  }
}

/**
 * Codex's sandbox where the job runs, as the agent in its temp directory (on Actions the CLI is the agent's to run, never
 * the runner's), with the runner's profile around a throwaway directory, running the confinement probe the stage runs
 * before every start: no process may show the marker Codex's process holds, the agent's home must refuse a write, its
 * temp directory take one, and a host off the allow-list be refused. {ok, reason}, or null before the agent exists.
 */
async function codexSandboxStart(env = process.env) {
  const agent = agentUser();
  if (!agent) return null;
  const home = `${agent.tmp}/codex-sandbox-check`;
  const marker = randomBytes(16).toString("hex");
  const args = ["sandbox", ...codexLocalConfig({ clone: null, addDirs: [agent.tmp], home: agent.home, secrets: [], secretEnv: [PROBE_MARKER], denyProc: false }), "--", "/bin/sh", "-c", CONFINEMENT_PROBE, "sh", agent.home, "", agent.tmp, offListHost(LOCAL_DOMAINS), marker];
  await exec("/bin/mkdir", ["-p", home], { cwd: agent.tmp });
  const r = await exec("/bin/sh", ["-c", DECOY_LAUNCH, "sh", ...args], { cwd: agent.tmp, env: { PATH: env.PATH || "/usr/bin:/bin", CODEX_HOME: home, [PROBE_MARKER]: marker }, agentExtra: [PROBE_MARKER, "CODEX_HOME"], timeoutMs: 120_000 }).catch((e) => ({ code: 1, stderr: e.message }));
  await exec("/bin/rm", ["-rf", "--", home], { cwd: agent.tmp }).catch(() => {});
  if (r.code === 4) return { ok: false, reason: `it starts but does not confine: ${String(r.stdout).trim().split("\n").at(-1)?.slice(0, 200)}` };
  return r.code === 0 ? { ok: true } : { ok: false, reason: String(r.stderr).trim().split("\n").at(-1)?.slice(0, 200) || `exit ${r.code}` };
}

/**
 * Copilot's sandbox where the job runs, as the agent, launched as a run's Copilot is, around a throwaway directory in the
 * agent's temp directory: the confinement probe the stage runs before every start (harness.mjs copilotSandboxCheck).
 * {ok, reason}, or null before the agent exists.
 */
async function copilotSandboxStart(env = process.env) {
  const agent = agentUser();
  if (!agent) return null;
  const clone = `${agent.tmp}/copilot-sandbox-check`;
  await exec("/bin/mkdir", ["-p", clone], { cwd: agent.tmp });
  try {
    const runner = copilotRunner({ harness: "copilot", agent, clone, env });
    await prepareCopilotHome(runner, { env });
    // As before a run: a link planted at a writable root is a real directory first (claude-runner.mjs realRoots).
    await realRoots({ fix: [runner.agentTmp, ...runner.caches], check: [clone] }, runner.agentHome, scrubbedEnv(env));
    await copilotSandboxCheck(runner, scrubbedEnv(env));
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e.message).replace(/^refusing to start the harness: /, "").slice(0, 300) };
  } finally {
    await exec("/bin/rm", ["-rf", "--", clone], { cwd: agent.tmp }).catch(() => {});
  }
}

/**
 * The runner `doctor --probe` runs Codex with where the agent uid exists: the run's own sandbox and start-up (a fresh
 * CODEX_HOME, Pendulum's HOME), around a throwaway directory in the agent's temp directory. Null elsewhere.
 */
async function probeRunner(env = process.env) {
  const agent = agentUser();
  if (!agent || backend(env).name === "local") return null;
  const clone = `${agent.tmp}/codex-probe`;
  await exec("/bin/mkdir", ["-p", clone], { cwd: agent.tmp });
  const runner = { ...codexRunner({ harness: "codex", agent, clone, env }), present: new Set() };
  await preparePendulumHome(CODEX_RUNNER_HOME, "Codex");
  await resetCodexState(runner, scrubbedEnv(env));
  await realRoots({ fix: [runner.agentTmp, ...runner.caches], check: [clone] }, runner.agentHome, scrubbedEnv(env));
  return runner;
}

/** The AppArmor profiles loaded (root's to read), or "" when they cannot be read. */
async function apparmorProfiles() {
  const r = await exec("/usr/bin/sudo", ["-n", "/bin/cat", "/sys/kernel/security/apparmor/profiles"], { env: { PATH: "/usr/bin:/bin" } }).catch(() => ({ code: 1 }));
  return r.code === 0 ? String(r.stdout) : "";
}

/**
 * Local mode writes as the operator, and GitHub notifies no one of their own @mention: when that login is the notify
 * user, a Blocked or Question reaches no one unless the Pendulum App posts it (#2522). `notice`: an App is configured.
 */
export function noticeChecks({ inputs, notice, local = backend().name === "local", self = selfLogin() }) {
  if (!local || !inputs.notify) return [];
  if (notice) return [PASS("notices", "posted as the Pendulum App, so the @mention notifies")];
  if (self && self === inputs.notify.toLowerCase()) return [WARN("notices", `local notices post as @${inputs.notify}, the notify user, and GitHub notifies no one of their own @mention`, "set PENDULUM_LOCAL_APP_ID and PENDULUM_LOCAL_APP_KEY (the Pendulum App's id and the path of its private key under ~/.config/pendulum) so notices post as the App")];
  return [];
}

/** npm packages that are Postgres clients: a package that depends on one talks to a Postgres server. */
const PG_CLIENTS = new Set(["pg", "pg-native", "pg-promise", "postgres", "slonik"]);
/** The last path segment of a container image that runs a Postgres server. */
const PG_IMAGES = new Set(["postgres", "postgresql", "pgvector", "postgis", "timescaledb", "timescaledb-ha"]);
/** At most this many workspace package directories are read. */
const WORKSPACE_CAP = 500;

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
/** The real subdirectories of `dir` (no symlinks, no dot directories, no node_modules), by name. */
const subdirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules").map((d) => d.name);
  } catch {
    return [];
  }
};

/**
 * The package directories a checkout declares, relative to it: the root, and each npm or Yarn `workspaces` entry and
 * pnpm-workspace.yaml `packages` entry, with `*` matched one level and `**` any depth. A plain directory walk with no
 * git and no symlink followed; a package.json elsewhere (a test fixture, a vendored copy) is not a package of this one.
 */
export function packageDirs(checkout) {
  const root = readJson(join(checkout, "package.json"));
  const ws = root?.workspaces;
  const patterns = [...(Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : [])];
  if (existsSync(join(checkout, "pnpm-workspace.yaml"))) {
    try {
      const pk = parseYaml(readFileSync(join(checkout, "pnpm-workspace.yaml"), "utf8"))?.packages;
      if (Array.isArray(pk)) patterns.push(...pk);
    } catch {}
  }
  const out = new Set([""]);
  const deep = (rel, acc) => {
    acc.push(rel);
    for (const d of subdirs(join(checkout, rel))) if (acc.length < WORKSPACE_CAP) deep(rel ? `${rel}/${d}` : d, acc);
    return acc;
  };
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.startsWith("!")) continue;
    let dirs = [""];
    for (const seg of pattern.replace(/^\.\//, "").split("/").filter((s) => s && s !== ".")) {
      if (seg === "..") {
        dirs = [];
        break;
      }
      const glob = new RegExp("^" + seg.replace(/[.+?^$(){}|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$");
      dirs = dirs.flatMap((rel) => (seg === "**" ? deep(rel, []) : subdirs(join(checkout, rel)).filter((d) => glob.test(d)).map((d) => (rel ? `${rel}/${d}` : d)))).slice(0, WORKSPACE_CAP);
    }
    for (const d of dirs) if (out.size < WORKSPACE_CAP) out.add(d);
  }
  return [...out];
}

/**
 * What in a checkout says its checks use a Postgres server, one phrase each. Structure only, never a command's or a
 * script's text: a package.json of the root or a declared workspace (packageDirs) that depends on a Postgres client
 * package (PG_CLIENTS), a CI job under .github/workflows (Pendulum's own workflow aside) with a service container whose
 * image is a Postgres server (PG_IMAGES), and PENDULUM_LOCAL_DB_INIT in Pendulum's workflow env, which is for local
 * mode's database only. Only Node clients and CI service containers are detected. Runs on the developer's own checkout
 * only, never on an agent's clone.
 */
export function databaseSignals(checkout, wf = readWorkflowEnv(checkout)) {
  const out = [];
  for (const dir of packageDirs(checkout)) {
    const rel = dir ? `${dir}/package.json` : "package.json";
    const pkg = readJson(join(checkout, rel));
    const deps = ["dependencies", "devDependencies", "optionalDependencies"].flatMap((k) => Object.keys(pkg?.[k] || {}));
    const hit = [...new Set(deps.filter((d) => PG_CLIENTS.has(d)))];
    if (hit.length) out.push(`${rel} depends on ${hit.join(", ")}`);
  }
  let workflows = [];
  try {
    workflows = readdirSync(join(checkout, ".github", "workflows"), { withFileTypes: true }).filter((d) => d.isFile() && /\.ya?ml$/.test(d.name) && !/^pendulum\.ya?ml$/.test(d.name)).map((d) => d.name).sort();
  } catch {}
  for (const name of workflows) {
    const rel = `.github/workflows/${name}`;
    let doc;
    try {
      doc = parseYaml(readFileSync(join(checkout, rel), "utf8"));
    } catch {
      continue;
    }
    for (const [job, spec] of Object.entries(doc?.jobs || {})) {
      for (const [svc, s] of Object.entries(spec?.services || {})) {
        const image = typeof s === "string" ? s : s?.image;
        // registry/path/name:tag@digest: the name is the last path segment, without its tag or digest.
        const base = String(image || "").split("@")[0].split("/").pop().split(":")[0];
        if (PG_IMAGES.has(base)) out.push(`${rel} job ${job} has a ${svc} service (${base})`);
      }
    }
  }
  if (wf.PENDULUM_LOCAL_DB_INIT) out.push("the workflow sets PENDULUM_LOCAL_DB_INIT");
  return out;
}

/**
 * Local mode's sandboxes have no route to the machine's services, so a validation command that needs Postgres fails
 * there unless PENDULUM_LOCAL_DB=1 gives it a throwaway one (#2601). WARNs when the checkout declares a Postgres server
 * (databaseSignals) and PENDULUM_LOCAL_DB is off; when PENDULUM_LOCAL_VALIDATION is set, the WARN names the commands it
 * still runs locally, since only the owner knows whether one of them needs the database. On macOS PENDULUM_LOCAL_DB=1
 * is not supported, so it WARNs there too. `env` wins over the workflow's env block `wf`, as in the local loop. Nothing to
 * say when the checkout declares no database. For the developer's own checkout (local.mjs init, doctor --local).
 */
export function localDatabaseChecks({ checkout, env = process.env, wf = readWorkflowEnv(checkout), os = platform() }) {
  const pick = (k) => env[k] ?? wf[k];
  const darwin = os === "darwin";
  if (pick("PENDULUM_LOCAL_DB") === "1") {
    if (!darwin) return [PASS("local database", "PENDULUM_LOCAL_DB=1: each validation command gets a throwaway Postgres")];
    return [WARN("local database", "PENDULUM_LOCAL_DB=1 is set, but it is for Linux and WSL2 only: macOS's sandbox shares the box's loopback, so a throwaway database would be reachable from outside it, and a run with it set (in this shell or the workflow env) does not start", "unset PENDULUM_LOCAL_DB on macOS (in this shell and the workflow env) and list only the validation commands that need no database in PENDULUM_LOCAL_VALIDATION")];
  }
  const signals = databaseSignals(checkout, wf);
  if (!signals.length) return [];
  const shown = signals.length > 3 ? [...signals.slice(0, 3), `${signals.length - 3} more`] : signals;
  const uses = `this repository uses Postgres (${shown.join("; ")}) and PENDULUM_LOCAL_DB is off`;
  const db = "set PENDULUM_LOCAL_DB=1 (a throwaway Postgres per validation command; needs the Postgres server binaries, initdb and pg_ctl)";
  const local = splitValidation(settingList(pick("PENDULUM_LOCAL_VALIDATION"))).whole.map(commandText);
  if (local.length) {
    const fix = `confirm none of those needs Postgres, and leave out of PENDULUM_LOCAL_VALIDATION any that does (the required checks run it on GitHub)${darwin ? "" : `, or ${db}`}`;
    return [WARN("local database", `${uses}; PENDULUM_LOCAL_VALIDATION still runs ${local.join(", ")} locally, in sandboxes with no route to this machine's services`, fix)];
  }
  const fix = darwin ? "list only the validation commands that need no database in PENDULUM_LOCAL_VALIDATION (PENDULUM_LOCAL_DB=1, a throwaway Postgres per command, runs on Linux and WSL2 only)" : `${db}, or list only the commands that need no database in PENDULUM_LOCAL_VALIDATION`;
  return [WARN("local database", `${uses}: local mode's sandboxes have no route to this machine's services, so a validation command that needs the database fails and the run Blocks after a fix pass`, fix)];
}

/**
 * The notice App's reach (#2522), from a notice mint, for the record: the key on this box mints whatever its
 * installation grants (Pendulum's own App: contents and pull requests write too), while the notice token Pendulum mints
 * is narrowed to issues write. Informational: using Pendulum's own App for local notices is a supported choice.
 */
export function noticeAppCheck(minted) {
  const extra = noticeAppExtra(minted?.installationPermissions);
  const who = `${minted?.appSlug || "the App"}[bot]`;
  return PASS("notice app", extra.length ? `${who}; the App also has ${extra.join(", ")}; the notice token is narrowed to issues write` : `${who}: issues write only`);
}

/** A saved checkout can predate every command in the job's settings. */
export const jobRepositoryChecks = ({ inputs, checkout }) => repositoryChecks({ inputs, checkout, job: true });

/** The checks a worker job runs before spending anything. Fast: no probe, no setup execution. */
export async function jobChecks({ inputs, repo, token, app, checkout, notice = false }) {
  const secrets = workerSecretChecks({ inputs });
  const relay = gatewayRelayChecks({ inputs });
  const [credentials, github, repository, runner] = await Promise.all([
    credentialChecks({ inputs }),
    githubChecks({ inputs, repo, token, app, notice, job: true }),
    jobRepositoryChecks({ inputs, checkout }),
    runnerChecks({ inputs }),
  ]);
  return [...credentials, ...secrets, ...relay, ...github, ...repository, ...runner];
}

/**
 * Local mode: each PENDULUM_* name the workflow's env block sets that is no setting (inputs.mjs WORKFLOW_SETTINGS) is a
 * WARN. Local mode leaves it out of every stage: the workflow file is repository content, and such a name is Pendulum's
 * own control (#119).
 */
export function workflowEnvChecks(wf = {}) {
  const { dropped } = workflowSettings(wf);
  if (!dropped.length) return [];
  return [WARN("workflow env", `.github/workflows/pendulum.yml sets ${dropped.join(", ")}, which ${dropped.length === 1 ? "is" : "are"} no Pendulum setting: local mode ignores ${dropped.length === 1 ? "it" : "them"}`, "remove them from the workflow's env block; the settings are the Action's inputs as PENDULUM_<INPUT> and the PENDULUM_LOCAL_* ones in docs/LOCAL.md")];
}

/** The commands a local stage runs for the repository in `checkout` (copilot-runner.mjs stageCommands), install resolved. */
const localCommands = (checkout, env) => {
  const c = stageCommands(env);
  return { ...c, install: checkout ? installCommand(checkout, c.install) : null };
};

/**
 * Local mode: the stage's node, the repository's package manager and the tools its own commands run as local mode
 * resolves them for its sandboxed commands (copilot-runner.mjs localNode, localPackageManager, repositoryTools;
 * #111, #137, #371), one row each, so a developer can see the resolution before a run. On Linux a command word of the
 * repository's commands that Claude Code's and Copilot's commands would not find is a WARN naming each (`commands`: the
 * settings' commands, localCommands). node's version is asked of the resolved binary itself, from `/` (no repository in reach);
 * the package manager's is the one `packageManager` pins (nothing is run). A pinned package manager not resolved is a
 * FAIL (the pre-start probe would Block); one resolved but kept out of the sandboxes (it sits in or above what a sandbox
 * may write, or a credential store) a WARN. `os`: on Linux and macOS every sandbox shows them read-only.
 */
export function localToolchainRows({ checkout, env = process.env, commands = localCommands(checkout, env), os = platform(), run = nodeVersion, selection = localNode({ checkout, env, os, run }) }) {
  const out = [];
  const sandboxed = ["linux", "darwin"].includes(os);
  const off = [join(checkout, ".pendulum"), stageTmpBase()];
  const { node, version, problem, path = env.PATH || "" } = selection;
  if (!node) out.push(FAIL("node", "no node on PATH", "install Node.js, or activate your version manager in this shell"));
  else if (problem) out.push(FAIL("engines.node", problem.detail, problem.fix));
  else out.push(PASS("node", `${version ? `${version} ` : ""}→ ${node.toolchain.node}${sandboxed ? (node.dirs.length ? ` (${node.dirs[0]} read-only in the sandboxes)` : " (the system's)") : ""}`));
  const pm = localPackageManager({ clone: checkout, path, off });
  if (pm) {
    const pinned = pinnedVersion(checkout);
    const what = `${pm.name}${pinned ? ` ${pinned}` : ""}`;
    if (!pm.real) out.push(FAIL("package manager", `${what}${pinned ? " (packageManager)" : " (by the lockfile)"} is not resolved from PATH${pm.via ? ` (${pm.via}'s shim: no install of ${pinned || "an unpinned version"} in its install directory)` : ""}; local stages Block before the run`, pm.via ? `install it with ${pm.via}${pinned ? "" : ", and pin it in package.json's packageManager"}` : `put ${pm.name} on PATH (corepack enable, or a version manager)`));
    else if (sandboxed && !pm.dirs.length) out.push(WARN("package manager", `${what} (${pm.via}) → ${pm.real}, but it sits in or above a directory a sandbox may write, the home or a credential store, so a stage's commands cannot read it`, `install ${pm.name} elsewhere (corepack in a Node.js install, or a version manager)`));
    else out.push(PASS("package manager", `${what} (${pm.via}) → ${pm.real}`));
  }
  if (sandboxed) {
    const pmName = packageManagerOf(checkout);
    const { tools, unresolved } = repositoryTools({ clone: checkout, commands, path, off, selection, skip: pmName ? [pmName] : [] });
    const seen = tools.map((t) => `${t.word} → ${t.real}`).join(", ");
    if (unresolved.length) out.push(WARN("repository tools", `${unresolved.map((u) => `${u.word} (${u.from}): ${u.why}`).join("; ")}; a stage's commands cannot run ${unresolved.length === 1 ? "it" : "them"}${seen ? `. Visible: ${seen}` : ""}`, "put each on PATH in the shell that starts serve, or pin its version (.tool-versions, mise.toml) where a version manager has several"));
    else if (tools.length) out.push(PASS("repository tools", `${seen} (read-only in the sandboxes)`));
  }
  return out;
}

/**
 * Local mode: what a stage's commands read under the home directory, which every sandbox hides otherwise (#1370; local.mjs
 * stageReads): the toolchain folders found on this machine and machine.json's `read` entries, named from `~`. The
 * stage's own directories and the node, package manager and tools resolved for it (their own rows) go without saying.
 * WARNs: a `read` that cannot be used or an entry of it that is not opened, with why; and each folder of this shell's
 * PATH inside the home that a stage's commands will not find (a tool there that no command of the repository names is
 * not resolved for it), with the machine.json line that shows it. A FAIL: a `read` entry that names a login or
 * credential. A PASS names the links at the top of the folder `harness` stages run on (`loginEnv`: the account's
 * environment) that lead into the hidden home (local.mjs harnessHiddenLinks), which a stage neither follows nor needs.
 */
export function homeReadRows({ checkout, env = process.env, home = homedir(), local = true, commands = {}, harness = null, loginEnv = env, selection }) {
  if (!local || env.GITHUB_ACTIONS) return [];
  const off = [checkout, stageTmpBase(home)].filter(Boolean);
  const { node, path = env.PATH || "" } = selection ?? localNode({ checkout, env, home });
  const pm = localPackageManager({ clone: checkout, path, off, home });
  const resolved = [...(node?.dirs || []), ...(pm?.dirs || []), ...repositoryTools({ clone: checkout, commands, path, off, home, selection, skip: pm ? [pm.name] : [] }).tools.flatMap((t) => t.dirs)];
  // The credential stores as a stage of this harness has them (its own login apart), which serve fences `read` with.
  const stores = credentialPaths(home, loginEnv, { own: harness ? stageLogin(harness, loginEnv, home) : null });
  const reads = stageReads({ home, env, credentials: stores, off, tools: resolved });
  const short = (p) => (p.startsWith(`${home}/`) ? `~/${p.slice(home.length + 1)}` : p);
  const listed = [...new Set([...reads.toolchain.filter((p) => !resolved.includes(p)), ...reads.named, ...reads.own])].map(short);
  const out = [PASS("home reads", `a stage's commands read its own directories, its resolved tools${listed.length ? ` and ${listed.join(", ")}` : ""}; the rest of your home is hidden, credential stores inside those too`)];
  const file = short(machineFile(home));
  if (reads.problem) out.push(WARN("home reads: machine.json", `${reads.problem}; stages read no path it names`, `make it a list of paths inside your home: {"read": ["~/.cache/ms-playwright"]}`));
  // A login asked for by name is refused, and nothing of it is opened: a FAIL, since the stage gets less than machine.json says.
  const login = reads.dropped.filter((d) => d.why === "inside a credential store");
  const other = reads.dropped.filter((d) => !login.includes(d));
  const names = (list) => list.map((d) => `${JSON.stringify(d.entry)} (${d.why})`).join(", ");
  if (login.length) out.push(FAIL("home reads: machine.json", `"read" names what bears a login or a credential, which no stage reads whatever names it: ${names(login)}`, `remove ${login.length > 1 ? "them" : "it"} from "read" in ${file}`));
  if (other.length) out.push(WARN("home reads: machine.json", `"read" entries not opened to stages: ${names(other)}`, `name paths inside your home in ${file}'s "read" (docs/LOCAL.md, What a stage reads under your home)`));
  // The harness folder's own links into the hidden home: its outer sandbox follows none, and a headless stage needs
  // none (it runs on Pendulum's own settings and plugin folder). Said, never a `read` line: that list reaches every
  // command of the stage, and these lead to an account's settings, transcripts and state.
  const links = harness ? harnessHiddenLinks(harness, loginEnv, home, { reads: [checkout, ...reads.all].filter(Boolean), credentials: stores }) : [];
  if (links.length) out.push(PASS("home reads: links", `${links.length} link${links.length > 1 ? "s" : ""} in the ${harness} folder stages run on lead${links.length > 1 ? "" : "s"} into the hidden home (${links.map((l) => basename(l.link)).join(", ")}); a stage follows none and loads none of them: it runs on Pendulum's own settings`));
  const shown = [checkout, ...reads.all].filter(Boolean).flatMap((p) => [p, realish(p)]);
  const inside = (p, d) => p === d || p.startsWith(`${d}/`);
  const unseen = [...new Set(path.split(":").filter((d) => isAbsolute(d)))].filter((d) => inside(d, home) && d !== home && existsSync(d) && ![d, realish(d)].some((p) => shown.some((s) => inside(p, s))));
  // One inside a credential store (a harness's own folder) is never shown, whatever `read` names.
  const stored = (d) => [d, realish(d)].some((p) => stores.some((c) => inside(p, c)));
  const open = unseen.filter((d) => !stored(d));
  if (unseen.length) out.push(WARN("home reads: PATH", `on your PATH but hidden from a stage's commands: ${unseen.map((d) => `${short(d)}${stored(d) ? " (in a credential store)" : ""}`).join(", ")}. They find a tool there only where a command of the repository names it (repository tools)`, open.length ? `to show a folder whole, add it to "read" in ${file}: {"read": ${JSON.stringify(open.map(short))}}` : "a folder in a credential store is never shown: keep the tool a stage needs elsewhere"));
  return out;
}

/**
 * Local mode with Claude Code on Linux: its sandbox's start and confinement (`claude sandbox: start`), by the probe every
 * local Claude Code stage runs first (harness.mjs claudeLocalCheck), around a throwaway clone (this checkout's package.json
 * only) in a directory of Pendulum's own, with the stage's toolchain and outer sandbox as a stage gets them. It fills
 * this machine's package-manager cache (lib/pm-cache.mjs) as a stage's start does.
 */
export async function claudeLocalStart({ checkout, env = process.env, commands = localCommands(checkout, env), check = claudeLocalCheck, selection }) {
  const ws = mkdtempSync(join(dirname(stageTmpBase()), "doctor-"));
  const tmp = stageTemp("doctor-");
  try {
    const clone = join(ws, "repo");
    const usage = join(ws, "usage");
    const corepack = join(ws, "corepack");
    for (const d of [join(usage, "harness"), corepack]) mkdirSync(d, { recursive: true });
    await exec("git", ["init", "-q", clone], { env: { PATH: env.PATH || SAFE_PATH } });
    // What resolves the stage's tools (package.json's packageManager and scripts, the version pins), nothing else.
    for (const f of ["package.json", ".tool-versions", "mise.toml", ".mise.toml", ".python-version", ".ruby-version"]) if (existsSync(join(checkout, f))) copyFileSync(join(checkout, f), join(clone, f));
    // The package manager it pins, from this machine's cache as a stage gets it (lib/pm-cache.mjs); else its Corepack fetches it.
    const pm = cloneManager(clone);
    if (pm) await fillManager(pm, { env }).then((dir) => layManager(pm, dir, corepack)).catch(() => null);
    const tools = localTools({ harness: "claude", clone, checkout, commands, env, selection, off: [ws, checkout, dirname(tmp)], usageDir: usage });
    const gitBin = join(usage, "gitbin");
    mkdirSync(gitBin);
    writeFileSync(join(gitBin, "git"), gitGuardScript(realpathSync(whichSync("git"))), { mode: 0o755 });
    const claudeEnv = tools.lead.length ? join(usage, "claude-env.sh") : null;
    if (claudeEnv) writeFileSync(claudeEnv, claudeEnvText([gitBin, ...tools.lead]), { mode: 0o644 });
    const domains = [...LOCAL_DOMAINS, ...String(env.PENDULUM_LOCAL_DOMAINS || "").split(/[\s,]+/).filter(Boolean)];
    const outerOn = outerProbe("claude", { domains, env }).on;
    const outer = outerOn ? join(ws, "outer.json") : null;
    // The home hidden as a stage has it (local.mjs stageEnv): Claude Code through its link, and the stage's reads.
    const links = outer ? harnessLinks("claude", join(usage, "harnessbin"), { env }) : null;
    const reads = stageReads({ env, off: [ws, join(checkout, ".pendulum"), dirname(tmp)], tools: tools.readable });
    const shown = [...new Set([...reads.toolchain, ...reads.named])];
    if (outer) writeFileSync(outer, JSON.stringify(harnessOuterSettings({ harness: "claude", domains, writable: [clone, tmp, corepack, join(usage, "harness")], clone, env, install: harnessInstall(whichSync("claude")), bwrapPath: writeOuterBwrap("claude", join(ws, "outer-bin")), readable: [usage, PLUGIN_ROOT, ...(links?.reads || []), ...reads.all], denied: tools.denied })));
    const local = { clone, addDirs: [corepack, tmp], cacheDirs: [corepack], readDirs: [usage], readOnly: [usage], domains, gitBin, toolchain: tools.probe, readable: shown, ...(claudeEnv ? { claudeEnv } : {}) };
    const runEnv = { ...localBaseEnv(env), ...(links ? { PATH: `${links.dir}:${localBaseEnv(env).PATH || ""}` } : {}), TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, PENDULUM_USAGE_DIR: usage, COREPACK_HOME: corepack, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", NODE_USE_ENV_PROXY: "1" };
    await check(local, outer, runEnv);
    return PASS("claude sandbox: start", `its sandbox starts and confines here, and runs ${[tools.probe?.node ? "node" : "", tools.probe?.pm || ""].filter(Boolean).join(" and ") || "its commands"}`);
  } catch (e) {
    return FAIL("claude sandbox: start", String(e.message).replace(/^refusing to start the harness: /, "").slice(0, 300), e.rule === TOOLCHAIN_RULE ? "see the node and package manager rows" : "the probe's output is above; fix the sandbox (bubblewrap, srt) or the setting it names");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    dropOwned(tmp);
  }
}

/**
 * Local mode reads the workflow's settings from the default branch's committed workflow (#122): a WARN when there is
 * none there, or when this working tree's settings differ from it (local mode uses the default branch's).
 */
export function workflowSourceChecks(working, committed) {
  if (committed.noClone) return [WARN("workflow source", "not checked: doctor runs outside a clone of the repository, so it cannot read the default branch's .github/workflows/pendulum.yml (serve reads it from its own clone)", "run doctor --local from the repository's clone to check the settings local mode uses")];
  if (committed.parseError) return [WARN("workflow source", `local mode reads its settings from the default branch's .github/workflows/pendulum.yml: ${committed.error}, so serve, run and review do not start`, `fix the YAML on ${committed.branch} (the error names the line), through a pull request`)];
  if (committed.error) return [WARN("workflow source", `local mode reads its settings from the default branch's .github/workflows/pendulum.yml: ${committed.error}, so it uses none`, "merge the workflow into the default branch (pendulum:setup writes it)")];
  const [line] = workflowDriftLines(working, committed);
  return line ? [WARN("workflow source", line, `commit the change to ${committed.branch}; local mode never reads a working tree's workflow`)] : [];
}

/**
 * Local mode: the harness logins on this machine (local.mjs harnessLogins), each hidden from every sandbox but the one a
 * stage runs on, which only its own harness process reads. A WARN names each other login inside a home of the harness's
 * (loginsExposedBy): its outer sandbox can write there, so a deny by path does not hold; and each login file of the
 * stage's own that leads into another login (ownLoginProblems), for which serve refuses the stage. Paths are named on this machine
 * only, never in an Actions log.
 */
export function localLoginChecks({ inputs, env = process.env, local, home = homedir() }) {
  if (!local || env.GITHUB_ACTIONS) return [];
  const h = inputs.harness;
  // A Copilot stage's home is one Pendulum makes for the Objective, which holds no login.
  const exposed = h === "copilot" ? [] : loginsExposedBy(h, env, home);
  const linked = h === "copilot" ? [] : ownLoginProblems(h, env, home);
  if (exposed.length || linked.length) return [...linked.map((l) => WARN("harness logins", `${l.path}: a login file of the ${h} login stages run on, which leads into another login (${l.real}), so its harness would read that login; serve refuses each stage (login-link)`, "make that login's files its own (no link into another login folder)")), ...exposed.map((e) => WARN("harness logins", `${e.path}: a harness login inside the ${h} harness's home ${e.home}, which its outer sandbox can write, so that sandbox can read it`, "move that login out of the harness's home, or point CLAUDE_CONFIG_DIR or CODEX_HOME at a folder of its own"))];
  const found = harnessLogins(home, env).filter((l) => l.files.some((p) => existsSync(p))).map((l) => l.dir);
  const own = h === "copilot" ? [] : ownLogin(h, env, home);
  const wrapper = h === "codex" ? codexWrapper(env, home) : null;
  return [...(wrapper ? [WARN("codex on PATH", `${wrapper.bin} is a script (${wrapper.real}), not Codex's own binary: if it runs the release in ${join(home, ".codex")}, Codex's sandbox cannot start on CODEX_HOME ${env.CODEX_HOME}, since that folder is hidden from it whole`, `put the link to Codex's release (${join(home, ".local", "bin", "codex")} from its installer) first on PATH`)] : []), PASS("harness logins", `${found.length ? found.join(", ") : "none found"}: hidden from every sandbox${own.length ? `; the ${h} stage's own login (${own.join(", ")}) is readable to its harness process only` : ""}`)];
}

/**
 * Local mode: the machine's stage budget every Pendulum loop here shares (lib/machine.mjs), its limits in force
 * (machineLimits), who holds its slots (pid, repository, issue and stage), and the machine's load now, with whether loops
 * here hold new starts on it. A budget setting or limit that cannot be used, a PENDULUM_LOCAL_MAX_CONCURRENT above the
 * budget (`env`: this shell's over the workflow's) and a saturated machine are WARNs. `settings`: what a local stage
 * reads (doctorSettings `stage`), for the guess when machine.json sets none. Read only: doctor removes no slot. `home`
 * and `proc` are a test's own.
 */
export function machineChecks({ env = process.env, local, home = homedir(), proc = "/proc", settings = env, probe = scopeProblem }) {
  if (!local || env.GITHUB_ACTIONS) return [];
  const budget = machineBudget({ home });
  const holders = slotHolders(slotsDir(home), { reap: false });
  const pressure = readPressure({ root: proc });
  const limits = machineLimits({ home, budget });
  const problem = probe(limits.pressure.stageBytes);
  // Read against the snapshots the loops here left, and kept nowhere: doctor writes none. With no loop running, the last
  // one can be hours old, and an average since then is not the load now: past two windows it is no reading.
  const since = cpuWindow({ home, root: proc, cpus: pressure.cpus })?.cpu;
  const reading = since && since.at - since.from <= 2 * CPU_WINDOW_MS ? since : null;
  const sat = saturation(pressure, limits.pressure, reading);
  const problems = limits.problems.filter((p) => p !== budget.problem);
  // The guess: machine.json's, else the repository's guess_hours, as a local stage reads it (`settings`, serve's baseEnv).
  const repoGuess = guessHoursMs(settings.PENDULUM_GUESS_HOURS) !== null;
  const inForce = { ...limits, guessMs: limits.from.guess === "setting" ? limits.guessMs : resolveInputs({ env: settings }).guessMs };
  const set = `the memory limits from ${limits.from.pressure === "setting" ? limits.file : `Pendulum's defaults (set them in ${limits.file})`}, the guess from ${limits.from.guess === "setting" ? limits.file : repoGuess ? "the repository's PENDULUM_GUESS_HOURS" : "Pendulum's default"}`;
  const what = (h) => (h.idle ? "only waiting for its checks, not counted: " : "") + (h.pid === undefined ? `a holder whose record cannot be read yet (${h.file})` : `pid ${h.pid} ${h.repo || "(no repository)"} ${h.issue ? `#${h.issue}` : h.pr ? `PR #${h.pr}` : "(starting)"}${h.stage ? ` ${h.stage}` : ""}`);
  const from = budget.from === "setting" ? budget.file : `from its ${budget.cpus} CPU threads: one per thread, busy CPU threads and memory holding starts on a loaded machine; set it in ${budget.file}`;
  const cap = loopCap(env.PENDULUM_LOCAL_MAX_CONCURRENT, budget.stages);
  // The CPU reading a loop here last paced its starts by (machine.mjs cpuRoom).
  const note = readCpuNote(home);
  const cpu = note ? `; a loop's last CPU reading (${new Date(note.at).toISOString()}): ${cpuLine(note, budget.cpus)}` : "; no loop here has read this machine's CPU yet";
  return [
    ...(cap > budget.stages ? [WARN("PENDULUM_LOCAL_MAX_CONCURRENT", `${cap} is above this machine's stage budget of ${budget.stages}, which every Pendulum loop here shares, so a loop runs at most ${budget.stages}`, `to run more stages on this machine, raise the budget: write {"stages": ${cap}} to ${budget.file}; else lower PENDULUM_LOCAL_MAX_CONCURRENT to ${budget.stages} or less`)] : []),
    budget.problem ? WARN("machine budget", `${budget.problem}, so local mode uses ${budget.stages} stage(s), from this machine's size`, `write {"stages": N} to ${budget.file}, N a positive whole number`) : PASS("machine budget", `${budget.stages} stage(s) at once on this machine, shared by every Pendulum loop here (${from})`),
    problems.length ? WARN("machine limits", `${problems.join("; ")}, so Pendulum's defaults stand for those; in force: ${limitsLine(inForce)}`, `correct ${limits.file}: "pressure" takes memory_psi, available_gb and stage_gb, and "guess_hours" a list of hours, each a number above 0 and at most ${GUESS_MAX_HOURS}`) : PASS("machine limits", `${limitsLine(inForce)}; ${set}`),
    problem ? WARN("stage memory", `stages have no memory limit of their own (${problem})`, "Lower stages in machine.json or enable user scopes with cgroup v2 memory controls.") : PASS("stage memory", `${gb(limits.pressure.stageBytes)} per stage with no swap, set pressure.stage_gb in ${limits.file} to change it`),
    PASS("machine slots", `${notIdle(holders).length} of ${budget.stages} held${holders.length ? `: ${holders.map(what).join("; ")}` : ""}`),
    sat ? WARN("machine load", `${pressureLine(pressure, reading)}: saturated (${sat.why}), so the loops here hold new starts${sat.code === "memory" ? ", all but those that see only another loop at its own memory limit" : " except one P0 per reading if memory allows"}; an idle loop can start one if memory and the pace allow${cpu}`, "wait for the load to fall, or end work outside Pendulum on this machine") : PASS("machine load", `${pressureLine(pressure, reading)}: loops here start stages as the budget and the pace of starts allow${cpu}`),
  ];
}

/**
 * The hosts the open Objectives' host labels open to their own sandboxes (choice.mjs hostsOf), beyond the hosts every
 * Objective reaches: one PASS naming each Objective with its hosts, or that none has one; a WARN for an Objective whose
 * host label names no host a sandbox can allow (each of its stages Blocks on it). Who applied each label is every
 * stage's own check (objective-trust.mjs choiceTrusted), not read here. `list` (the open Objectives) is a test's own.
 */
export async function objectiveHostChecks({ inputs, repo, token, list = () => rest(`repos/${repo.full}/issues?state=open&labels=${encodeURIComponent(inputs.objectiveLabel)}&per_page=100`, { token, paginate: true }) }) {
  let issues;
  try {
    issues = await list();
  } catch (e) {
    return [WARN("objective hosts", `the open Objectives could not be read (${String(e?.message || e).slice(0, 160)}), so the hosts their ${HOST_PREFIX} labels open are not shown`, "run doctor again once GitHub answers")];
  }
  const shown = [];
  const out = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (issue?.pull_request) continue;
    const h = hostsOf(issue?.labels || []);
    if (!h.labels.length) continue;
    if (h.ok) shown.push(`#${issue.number}: ${h.hosts.join(", ")}`);
    else out.push(WARN("objective hosts", `#${issue.number}: ${h.reason}, so each of its stages Blocks`, h.fix));
  }
  const detail = shown.length ? `${shown.join("; ")}; each opened to that Objective's own sandboxes alone, and only when a person who can push applied the label` : `no open Objective has a ${HOST_PREFIX} label: every Objective's sandboxes reach the repository's hosts alone`;
  return [PASS("objective hosts", detail), ...out];
}

/**
 * The started pendulum:local Objectives no loop holds while no serve of the repository runs on this machine
 * (attention.mjs noServeOf, as `pendulum status` tells them): one WARN naming them with the command that starts one, none
 * when there are none. `serve`: local.mjs repoServe's; `checkout`: the clone, null when it is not this repository's. The
 * open Objectives are read only when no serve runs here, and an Objective's `lease` only when it may wait for one.
 * `list` and `lease` are a test's own.
 */
export async function localServeChecks({ inputs, repo, token, serve, checkout, list = () => rest(`repos/${repo.full}/issues?state=open&labels=${encodeURIComponent(inputs.objectiveLabel)}&per_page=100`, { token, paginate: true }), lease = async (n) => leaseOf(await listComments(repo, n, { token }), n, githubNow(), { writersKnown: await primeWriters(repo, { token }) }) }) {
  const here = { repo: repo.full, serve, checkout };
  if (!noServeOf({ local: true }, here)) return [];
  const waiting = [];
  let none = null;
  try {
    for (const issue of await list()) {
      const started = { local: hasLocalLabel(issue), state: objectiveState(issue) };
      if (issue.pull_request || !noServeOf(started, here)) continue;
      const a = noServeOf({ ...started, lease: await lease(issue.number) }, here);
      if (!a) continue;
      none = a;
      waiting.push(`#${issue.number}`);
    }
  } catch (e) {
    return [WARN("local serve", `whether a started ${LOCAL_LABEL} Objective waits for a serve could not be read (${String(e?.message || e).slice(0, 160)})`, "run doctor again once GitHub answers")];
  }
  return none ? [WARN("local serve", `${waiting.join(", ")} started, held by no loop: ${none.reason}`, none.command)] : [];
}

/**
 * Whether a declared account's login works, by its CLI's own login status (exit code only; its output, which can name the
 * person, is never read): `claude auth status` and `codex login status` on the account's folder. True, false, or null
 * when the CLI is not on PATH or did not answer.
 */
export function cliLoggedIn(account, env = process.env) {
  const bin = account.harness;
  if (!whichSync(bin)) return null;
  const args = bin === "claude" ? ["auth", "status"] : ["login", "status"];
  const r = spawnSync(bin, args, { env: accountEnv(env, account), stdio: "ignore", timeout: 30_000 });
  return r.status === 0 ? true : r.status === 1 ? false : null;
}

/**
 * Whether a declared Copilot account's token is one GitHub takes (GET /user: 200), with no write anywhere; true, false,
 * or null when GitHub did not answer. The token never leaves this process but to GitHub.
 */
export const copilotTokenWorks = (token) => rest("user", { token }).then(() => true, (e) => (e.status === 401 || e.status === 403 ? false : null));

/**
 * Local mode: each account this machine declares (lib/accounts.mjs, ~/.config/pendulum/accounts.json), named by its name
 * alone, never a path. A declaration serve would refuse is a FAIL per account, with why. Else, per account: its folder
 * owner-only (a WARN), its login hidden from every sandbox (credentialPaths covers its login files) and in no home another
 * account's harness may write (loginsExposedBy), and its login working (`loggedIn`, `tokenWorks`: seams for the tests).
 * Nothing declared: one PASS saying each harness runs on its one login.
 */
export async function localAccountChecks({ env = process.env, local, home = homedir(), checkout = null, loggedIn = cliLoggedIn, tokenWorks = copilotTokenWorks }) {
  if (!local || env.GITHUB_ACTIONS) return [];
  const loaded = loadAccounts({ home, env, roots: sandboxRoots(checkout, home) });
  const fix = "fix that entry in ~/.config/pendulum/accounts.json (docs/LOCAL.md, Accounts); serve refuses to start and each stage Blocks until then";
  if (!loaded.ok) return loaded.problems.map((p) => FAIL(`account ${p.account}`, p.why, fix));
  if (!loaded.declared) return [PASS("accounts", "none declared: each harness runs on its one login (claude, codex, copilot)")];
  const all = Object.values(loaded.accounts).flat();
  const denied = credentialPaths(home, env);
  const covered = (p) => denied.some((d) => p === d || p.startsWith(`${d}/`));
  const logins = harnessLogins(home, env);
  const out = [];
  for (const a of all) {
    const name = `account ${a.name}`;
    const rows = [];
    if (a.home && statSync(a.home).mode & 0o077) rows.push(WARN(name, `its ${a.harness === "claude" ? "Claude Code" : "Codex"} folder is open to the group or others`, "chmod 700 that folder"));
    const login = a.home ? logins.find((l) => l.harness === a.harness && l.dir === a.home) : null;
    const files = a.tokenFile ? [a.tokenFile] : (login?.files ?? [a.home]);
    if (!files.every(covered)) rows.push(FAIL(name, "its login is not hidden from every sandbox", "report it: every declared login is on the sandboxes' deny list"));
    const exposer = all.find((b) => b !== a && b.home && loginsExposedBy(b.harness, accountEnv(env, b, home), home).some((x) => x.path === a.home));
    if (exposer) rows.push(FAIL(name, `its folder is inside a home account ${exposer.name}'s harness may write, so that harness's sandbox can reach it`, fix));
    const works = a.tokenFile ? await tokenWorks(accountToken(a)) : loggedIn(a, env);
    if (works === false) rows.push(FAIL(name, a.tokenFile ? "GitHub refuses its token" : `its ${a.harness} login does not work (not logged in)`, a.tokenFile ? "save a new fine-grained token with the Copilot Requests permission to its file" : `log in on that folder: ${a.harness === "claude" ? "CLAUDE_CONFIG_DIR=<its folder> claude" : "CODEX_HOME=<its folder> codex login"}`));
    else if (works === null) rows.push(WARN(name, a.tokenFile ? "GitHub did not answer the token check" : `its login was not checked (${a.harness} is not on PATH or did not answer)`, "run doctor --local again"));
    out.push(...(rows.length ? rows : [PASS(name, `${a.harness}${loaded.accounts[a.harness][0] === a ? ", its default" : ""}: on its own path, hidden from every sandbox, login works`)]));
  }
  return out;
}

/**
 * Local mode with Codex or Copilot: each PENDULUM_LOCAL_DOMAINS entry that is no host name (a loopback name, an IP address,
 * host:port) is a WARN. serve leaves it out of their sandbox policies: Copilot drops its whole network policy for a
 * host:port entry (#106), and Codex's proxy ignores the port and admits every port of the host (#108).
 */
export function localDomainChecks({ inputs, env = process.env, local }) {
  if (!local || !["codex", "copilot"].includes(inputs.harness)) return [];
  const dropped = sandboxDroppedHosts([env.PENDULUM_LOCAL_DOMAINS || ""]);
  if (!dropped.length) return [];
  const why = inputs.harness === "copilot" ? "Copilot drops its whole network policy for such an entry" : "Codex's proxy ignores the port and would admit every port of the host";
  return [WARN("PENDULUM_LOCAL_DOMAINS", `not host names, so ${inputs.harness === "copilot" ? "Copilot's" : "Codex's"} sandbox does not allow them (serve leaves them out: ${why}): ${dropped.map((d) => JSON.stringify(d)).join(", ")}`, "write each as a host name (example.com) or *. and one (*.example.com), comma or space separated; no scheme, port, path, IP address or localhost")];
}

/**
 * Local mode: the shell variables a stage may get against this machine's allow-lists (lib/local.mjs localEnvNames, as
 * serve's localEnv splits them): those PENDULUM_LOCAL_ENV names (`env`'s, this shell's over the repository's) against
 * machine.json's `env`, never one its `secrets` lists, and the worker secrets' SOURCEs (`secretSpec`, the worker_secrets
 * setting) against its `secrets`. A WARN naming each that is not allowed, else a PASS naming those that pass; nothing
 * when neither names any; a WARN's `misplaced`, the refused SOURCEs machine.json lists under `env` (localEnvFix).
 */
export function localEnvChecks({ env = process.env, local, home = homedir(), secretSpec = "" }) {
  const requested = String(env.PENDULUM_LOCAL_ENV || "").split(/[\s,]+/).filter(Boolean);
  const sources = workerSecretSources(secretSpec);
  if (!local || !(requested.length || sources.length)) return [];
  const allowed = machineEnv({ home });
  const shared = localEnvNames(requested, allowed.names, allowed.secrets);
  const secrets = localEnvNames(sources, allowed.secrets);
  const line = localEnvRefusedLine({ refused: shared.refused, secrets: secrets.refused, problem: allowed.problem });
  // `misplaced`: a refused SOURCE machine.json lists under `env`, which the fix says to move to `secrets`.
  const misplaced = secrets.refused.filter((n) => allowed.names.includes(n));
  if (line) return [{ ...WARN("machine.json env and secrets", line, localEnvFix(misplaced)), misplaced }];
  const them = (xs) => (xs.length === 1 ? "it" : "them");
  return [PASS("machine.json env and secrets", [...(shared.passed.length ? [`${shared.passed.join(", ")} reach every local stage from this shell`] : []), ...(secrets.passed.length ? [`worker_secrets' SOURCE ${secrets.passed.join(", ")} reach the worker`] : [])].join("; ") + ` (machine.json allows ${them([...shared.passed, ...secrets.passed])})`)];
}

/**
 * The settings doctor checks with (#236, #284). On Actions they are this process's own: the workflow's env block, with
 * the repository's variables laid over it (inputs.mjs applyVariables). Off Actions the env block is not: with
 * `--checkout`, or in local mode from a clone, it is read as local mode does, from the default branch's committed
 * workflow (#122), else from the checkout; without either, from the default branch's committed workflow through
 * GitHub (`workflows`). Only its settings, as local mode takes them
 * (#119): any other PENDULUM_* name there is repository content. The repository's variables go over it, listed with
 * `varsToken` (local mode's token in local mode, as serve lists them; a token that may not is a WARN with the fix, and
 * the workflow's values stand); this shell wins over both. GitHub's copy unreadable: the checkout's copy if there is
 * one, and one WARN naming the harness that leaves. `committed`: local mode's read of the clone (local.mjs
 * committedWorkflowEnv), or null. Returns {wf, committed, env, stage, inputs, layers, listed, checks}: `listed`, the
 * variables list as read (github.mjs repositoryVariables), or null; `stage`, the settings a local
 * stage reads (local.mjs baseEnv: this shell's own settings only, inputs.mjs machineSettings, over the repository's).
 */
export async function doctorSettings({ args, checkout, repo, workflows, varsToken, committed = null, env = process.env, local = false }) {
  return drive(doctorSettingsSteps({ args, checkout, committed, env, local }), (step) => {
    if (step.read === "variables") return repositoryVariables(repo, { token: varsToken });
    if (step.read === "organization variables") return organizationVariableNames(repo, { token: varsToken });
    return workflows.text(step.path);
  });
}

/**
 * doctorSettings as steps (steps.mjs): `{read: "variables"}` (github.mjs repositoryVariables' {vars} or {refused}),
 * `{read: "organization variables"}` (organizationVariableNames) and `{read: "workflow", path}` (the default branch's
 * file's text).
 */
export function* doctorSettingsSteps({ args, checkout, committed = null, env = process.env, local = false }) {
  const checks = [];
  let variables = {};
  // The list as read ({vars} or {refused: status}), for the App id row (localAppIdCheck); null when it was not read.
  let listed = null;
  if (!env.GITHUB_ACTIONS) {
    const who = local ? "the local token" : "doctor's token";
    const fix = local ? "give the local token Variables: read (docs/LOCAL.md, Set it up)" : "run doctor with a gh login that can read the repository's variables (an admin's), or with --local and local mode's token";
    try {
      const r = yield { read: "variables" };
      listed = r;
      if (r.refused) checks.push(WARN("repository variables", `${who} cannot read the repository's variables (HTTP ${r.refused}), so the checks take the workflow's values${local ? " and so does local mode on this machine" : ""}`, fix));
      else {
        variables = r.vars;
        const org = organizationVariablesLine(yield { read: "organization variables" });
        if (org) checks.push(WARN("organization variables", org, "set Pendulum's variables on the repository (gh variable set PENDULUM_<NAME> --repo OWNER/NAME) and delete the organization's"));
      }
    } catch (e) {
      checks.push(WARN("repository variables", `not read (${e.status ? `HTTP ${e.status}` : String(e.message).slice(0, 80)}), so the checks take the workflow's values`, "run doctor again"));
    }
  }
  const settle = (wf, from, more = []) => {
    const layers = env.GITHUB_ACTIONS ? (appliedLayers() ?? settingLayers({ workflow: workflowSettings(env).kept })) : settingLayers({ workflow: workflowSettings(wf).kept, variables, machine: env });
    const repoLayer = settingLayers({ workflow: workflowSettings(wf).kept, variables }).values;
    const merged = env.GITHUB_ACTIONS ? env : { ...repoLayer, ...env, ...Object.fromEntries(UNION_LOCAL_SETTINGS.filter((k) => repoLayer[k] || env[k]).map((k) => [k, unionList(repoLayer[k], env[k])])) };
    // What a local stage reads, as serve's baseEnv builds it: the repository's settings, under this shell's own
    // (inputs.mjs machineSettings) only.
    const repoValues = settingLayers({ workflow: workflowSettings(wf).kept, variables }).values;
    const stage = env.GITHUB_ACTIONS ? env : { ...repoValues, ...machineSettings(env, repoValues) };
    return { wf, committed: from, env: merged, stage, inputs: resolveInputs({ args, env: merged }), layers, listed, checks: [...more, ...checks] };
  };
  if (env.GITHUB_ACTIONS || args.checkout || (committed && !committed.noClone)) return settle(committed ? committed.wf : readWorkflowEnv(checkout), committed);
  const path = ".github/workflows/pendulum.yml";
  try {
    return settle(workflowEnv(String(yield { read: "workflow", path })), null);
  } catch (e) {
    const here = existsSync(join(checkout, path));
    const s = settle(readWorkflowEnv(checkout), null);
    if (e.code === "WORKFLOW_PARSE") {
      s.checks.unshift(WARN("workflow settings", `the default branch's ${e.message} on GitHub, so the checks take ${here ? `${checkout}'s copy` : "no workflow's settings"} and assume harness ${s.inputs.harness}`, "fix the YAML on the default branch (the error names the line), through a pull request"));
      return s;
    }
    const status = e.status ? `HTTP ${e.status}` : String(e.message).slice(0, 80);
    s.checks.unshift(WARN("workflow settings", `${path} could not be read from the default branch on GitHub (${status}), so the checks take ${here ? `${checkout}'s copy` : "no workflow's settings"} and assume harness ${s.inputs.harness}`, "merge the workflow into the default branch (pendulum:setup writes it) and give the token contents: read, or pass --checkout with a clone of the repository"));
    return s;
  }
}

/** doctor's flags (lib/inputs.mjs readFlags: `--dir` is `--checkout`, as on `pendulum`). */
export const DOCTOR_FLAGS = { repo: { value: "OWNER/NAME" }, checkout: { value: "CLONE" }, json: "bool", probe: "bool", "run-setup": "bool", local: "bool", verbose: "bool" };
const DOCTOR_USAGE = "usage: node scripts/doctor.mjs [--repo OWNER/NAME] [--checkout CLONE] [--json] [--probe] [--run-setup] [--local] [--verbose]\n  without --repo, the repository is the clone's origin remote (the clone in --checkout, else here); --verbose names every setting left at Pendulum's defaults\n";

/**
 * doctor's command line, checked before any check runs: {help} for --help or -h anywhere, else its flags. Throws an
 * error with `usage` set for an unknown flag or an argument, a flag's missing value, or a value given to a flag that
 * takes none. With --json, stdout is the report alone: Pendulum's log lines (a GitHub retry, a setting's note) go to
 * stderr from here on (inputs.mjs logTo).
 */
export function doctorArgs(argv) {
  if (argv.some((a) => a === "--help" || a === "-h")) return { help: true };
  const fail = (why) => Object.assign(new Error(`${why}\n${DOCTOR_USAGE}`), { usage: true });
  const flags = readFlags(argv, DOCTOR_FLAGS, fail);
  if (flags._.length) throw fail(`unexpected argument ${JSON.stringify(flags._[0])}`);
  if (flags.json) logTo(process.stderr);
  return flags;
}

/**
 * Each effective setting and the layer it came from (#284, inputs.mjs settingLayers), as one row, the ones left at
 * Pendulum's defaults named only with `verbose`; a WARN naming the repository variables that are ignored: a setting
 * only the reviewed workflow file sets, no setting at all, or a value Pendulum would not take as given; and a WARN
 * naming a value the workflow or this machine sets that Pendulum would not take as given (inputs.mjs valueProblem),
 * which reads as its default.
 */
export function settingsRows(layers, { verbose = true } = {}) {
  const lines = layerLines({ values: layers.values, from: layers.from }, { defaults: verbose });
  const ignored = ignoredLines(layers);
  const more = verbose ? "" : "; --verbose names the ones left at Pendulum's defaults too";
  const untaken = Object.keys(layers.values || {})
    .filter((k) => layers.from?.[k] !== "variable" && String(layers.values[k] ?? "") !== "" && valueProblem(k, String(layers.values[k])))
    .sort()
    .map((k) => `${k} ${JSON.stringify(String(layers.values[k]).slice(0, 40))} (${layers.from[k] === "machine" ? "this machine" : layers.from[k]}): ${valueProblem(k, String(layers.values[k]))}`);
  // A command or gate a repository variable alone sets (inputs.mjs GATE_SETTINGS): the variable is ignored and the
  // workflow's env block (the layer settingLayers reads) sets none, so the gate the repository meant is not in force.
  const gateless = (layers.excluded || []).filter((k) => GATE_SETTINGS.has(k) && String(layers.values?.[k] ?? "").trim() === "").sort();
  return [
    PASS("settings", lines.length ? `each over the one below (Pendulum's defaults, the workflow, the repository's variables, this machine)${more}:\n       ${lines.join("\n       ")}` : `every one at Pendulum's defaults${more}`),
    ...(gateless.length ? [FAIL("gate settings", `${gateless.join(", ")} ${gateless.length === 1 ? "is" : "are"} set only as a repository variable, which Pendulum ignores, and the workflow's env block sets none: ${gateless.length === 1 ? "that command or gate is" : "those commands or gates are"} not in force`, "move each into .github/workflows/pendulum.yml's env block on the default branch, through a pull request, then delete the variable")] : []),
    ...(ignored.length ? [WARN("repository variables", ignored.join("; "), "delete or correct those variables; a setting only the workflow file sets goes in its env block, through a pull request")] : []),
    ...(untaken.length ? [WARN("setting values", `${untaken.join("; ")}; each reads as its default`, "correct the value in the workflow's env block (or this machine's environment)")] : []),
  ];
}

async function main() {
  let args;
  try {
    args = doctorArgs(process.argv.slice(2));
  } catch (e) {
    if (!e.usage) throw e;
    process.stderr.write(`doctor: ${e.message}`);
    process.exit(64);
  }
  if (args.help) return process.stdout.write(DOCTOR_USAGE);
  const checkout = resolve(args.checkout || process.env.GITHUB_WORKSPACE || process.cwd());
  const local = !!args.local || backend().name === "local";
  const found = !process.env.GITHUB_ACTIONS && local ? committedWorkflowEnv(checkout) : null;
  // The repository and the App's credentials doctorSettings reads GitHub with: this shell's, else the local workflow's.
  const pre = resolveInputs({ args, env: process.env.GITHUB_ACTIONS ? process.env : { ...workflowSettings(found ? found.wf : readWorkflowEnv(checkout)).kept, ...process.env } });
  // No --repo (nor GITHUB_REPOSITORY): the clone's origin, as `pendulum serve` finds it.
  const { repoFull, checkout: own } = repoCheckout({ checkout, repo: pre.repo }, { required: !!found && !found.noClone, command: "doctor" });
  const repo = repoOf(repoFull);
  let token = pre.appToken || null;
  let app = null;
  if (!token && pre.appId && pre.appPrivateKey) {
    try {
      app = await mintInstallationToken({ appId: pre.appId, privateKey: pre.appPrivateKey, owner: repo.owner, repo: repo.name });
      token = app.token;
      mask(token);
    } catch (e) {
      app = { error: e.message };
    }
  }
  // The variables are listed as serve lists them: with local mode's token in local mode.
  // A token file reached through a symbolic link is not read (lib/local.mjs tokenPlaceProblem): a FAIL row with its fix.
  let linked = null;
  let ownToken = "";
  if (local) {
    try {
      ownToken = localToken(repo.full);
    } catch (e) {
      if (!e.link) throw e;
      linked = FAIL("local token", tokenLinkDetail(e.link), TOKEN_LINK_FIX);
    }
  }
  const varsToken = ownToken || token;
  const workflows = workflowFiles(repo, { token });
  const { wf, committed, env, stage, inputs, layers, listed, checks: source } = await doctorSettings({ args, checkout, repo, workflows, varsToken, committed: found, local });
  const repeats = own ? repeatedChecks({ checkout: own, inputs, local, wf, override: stage.PENDULUM_LOCAL_VALIDATION, cacheKnown: !committed?.error }) : [];
  const results = [defaultsCheck(inputs), ...(linked ? [linked] : []), ...source, ...settingsRows(layers, { verbose: !!args.verbose }), timeZoneCheck(stage), reviewValidationCheck(inputs), ...ownerLimitChecks({ inputs, local, stage })];
  results.push(...(await credentialChecks({ inputs, probe: !!args.probe, local })));
  results.push(...(await reviewerCredentialChecks({ inputs, probe: !!args.probe, local })));
  // Local mode reads a worker secret's SOURCE from this shell only when machine.json's `secrets` lists it.
  const secretSources = local ? machineEnv().secrets : null;
  results.push(...workerSecretChecks({ inputs, env, allowed: secretSources }));
  results.push(...gatewayRelayChecks({ inputs, env, allowed: secretSources }));
  results.push(...localDomainChecks({ inputs, env, local }));
  results.push(...localEnvChecks({ env, local, secretSpec: inputs.workerSecrets }));
  // The login a stage of this harness runs on: its default declared account's, else this shell's (lib/accounts.mjs).
  // The clone's directory is a root a sandbox writes under only when doctor runs from one (as serve does from its own).
  const clone = found && !found.noClone ? checkout : null;
  const declared = local ? loadAccounts({ env: process.env, roots: sandboxRoots(clone) }) : null;
  results.push(...localLoginChecks({ inputs, env: declared?.ok ? accountEnv(process.env, defaultAccount(declared, inputs.harness)) : process.env, local }));
  results.push(...(await localAccountChecks({ env: process.env, local, checkout: clone })));
  results.push(...machineChecks({ env, local, settings: stage }));
  if (committed) results.push(...workflowSourceChecks(readWorkflowEnv(checkout), committed));
  const selection = local ? localNode({ checkout, range: committed?.nodeRange, run: nodeVersion }) : null;
  if (local) results.push(...workflowEnvChecks(wf), ...localToolchainRows({ checkout, selection, commands: localCommands(checkout, env) }));
  results.push(...homeReadRows({ checkout, selection, local, commands: local ? localCommands(checkout, env) : {}, harness: inputs.harness, loginEnv: declared?.ok ? accountEnv(process.env, defaultAccount(declared, inputs.harness)) : process.env }));
  if (local && !selection.problem && inputs.harness === "claude" && platform() === "linux") results.push(await claudeLocalStart({ checkout, env, selection }));
  if (app?.error) results.push(FAIL("app token", app.error, "check PENDULUM_APP_ID, the private key, and that the App is installed on this repository"));
  const appVar = process.env.GITHUB_ACTIONS && !local ? appIdVariableCheck({ variable: appIdVariable(), appId: pre.appId, repo }) : null;
  if (appVar) results.push(appVar);
  if (local && !process.env.GITHUB_ACTIONS && listed) results.push(await localAppIdCheck({ repo, listed, token: varsToken }));
  // The accounts for GitHub Actions and the cloud sandbox: the workflow's own env block (never a variable), as its jobs read it.
  const accounts = process.env.GITHUB_ACTIONS ? process.env.PENDULUM_ACCOUNTS : wf.PENDULUM_ACCOUNTS;
  const autoAccount = process.env.GITHUB_ACTIONS ? process.env.PENDULUM_AUTO_ACCOUNT : wf.PENDULUM_AUTO_ACCOUNT;
  if (!local) results.push(...routeAccountChecks(accounts, autoAccount));
  if (!local) results.push(...(await holdsIssueChecks({ repo, opts: token ? { token } : {}, accounts, auto: autoAccount, self: app?.appSlug ? `${app.appSlug}[bot]` : selfLogin() })));
  results.push(...(await githubChecks({ inputs, repo, token, workflows, ownToken: linked ? null : ownToken, app, local, accounts })));
  results.push(...(await objectiveHostChecks({ inputs, repo, token })));
  if (local && !process.env.GITHUB_ACTIONS) {
    const { repoServe } = await import("./local.mjs");
    results.push(...(await localServeChecks({ inputs, repo, token: varsToken, serve: repoServe({ checkout: own, repo: repo.full }), checkout: own })));
  }
  results.push(...(await sandboxStorageChecks({ inputs, repo, token })));
  results.push(vercelSdkCheck());
  results.push(...(await repositoryChecks({ inputs, checkout, env: selection?.path ? { ...process.env, PATH: selection.path } : process.env, runSetup: !!args["run-setup"] && !selection?.problem, local, wf })));
  results.push(...(await runnerChecks({ inputs, srt: local })));
  if (!local) results.push(...(await harnessVersionChecks({ inputs })));
  // The sandbox probe (#805): the repository's own commands once in the local worker's sandbox, each gap with its fix.
  // A runner's install and validation run as the agent uid with no proxy in front, so only local mode has one to probe.
  let probe = null;
  if (args.probe && local && !selection.problem && !process.env.GITHUB_ACTIONS) {
    try {
      const { probeHere } = await import("./local.mjs");
      probe = await probeHere({ checkout, repo: repo.full });
      results.push(...probeRows(probe));
      results.push(...codexExecutorRows((process.env.PENDULUM_HARNESS || wf.PENDULUM_HARNESS || "claude").toLowerCase()));
    } catch (e) {
      results.push(FAIL("probe", `the sandbox probe could not run: ${String(e?.message || e).slice(0, 300)}`, "fix what it names (the sandbox rows above say whether srt starts here), then run doctor --probe again"));
    }
  }
  results.push(...await repeats);
  printResults(results, repo, args.json, probe);
}

function printResults(results, repo, json, probe) {
  const fails = results.filter((r) => r.status === "FAIL").length;
  if (json) process.stdout.write(`${JSON.stringify({ ready: fails === 0, failures: fails, checks: results, ...(probe ? { probe } : {}) }, null, 2)}\n`);
  else {
    for (const r of results) process.stdout.write(r.repeat ? warningLine(r) : `${r.status.padEnd(4)} ${r.name}: ${r.detail}${r.fix && r.status !== "PASS" ? `\n     fix: ${r.fix}` : ""}\n`);
    process.stdout.write(doctorFooter(results, repo));
  }
  process.exit(fails ? 1 : 0);
}

/**
 * doctor --probe, a Codex loop on Linux (#1524): a WARN where Codex runs in the outer sandbox and its executor does not
 * start there (lib/local.mjs outerProbe, lib/codex-executor.mjs). Its stages run as confined, and every pass starts slowly.
 */
export function codexExecutorRows(harness, { outer = outerProbe, env = process.env } = {}) {
  if (harness !== "codex") return [];
  const o = outer("codex", { env });
  return o.on && o.executor === false ? [WARN("codex start", `Codex's executor does not start inside the outer sandbox here (${o.executorWhy}), so Codex reads every file through a sandbox process of its own and each pass waits on them before its first turn (measured: about 90 s with 20 skills in the repository)`, "check that `codex exec-server --help` runs (Codex 0.177 or later) and that bubblewrap is on PATH, then run doctor --probe again")] : [];
}

/**
 * doctor's last line: "ready", or the failures and setup's command for the GitHub fixes, one step at a time. setup's `all` leaves out the
 * default token, a repository-wide setting the repository's other workflows run on, so a FAIL there names its own step.
 */
export function doctorFooter(results, repo) {
  const fails = results.filter((r) => r.status === "FAIL").length;
  if (!fails) return "\nready\n";
  const tokenFix = results.some((r) => r.status === "FAIL" && r.name === "default workflow token") ? `; the default workflow token is previewed only by --apply default-token, whose dry run names the workflows it reaches` : "";
  return `\n${fails} failure(s); run node ${join(PLUGIN_ROOT, "scripts/setup.mjs")} --repo ${repo.full} to preview the GitHub fixes, then with --apply <step> --yes for each one you want${tokenFix}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`[pendulum] doctor failed: ${e.message}\n`);
    process.exit(2);
  });
}
