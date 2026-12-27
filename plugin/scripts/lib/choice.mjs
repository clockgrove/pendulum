// An Objective's harness and models (#224). The workflow's PENDULUM_HARNESS, PENDULUM_MODEL, PENDULUM_SUBAGENT_MODEL and
// PENDULUM_REVIEWER_MODEL are the repository's defaults; a label on the issue overrides the matching one for that
// Objective only, and an issue with none runs on the defaults. Labels, not the body: who applied each one is on the
// issue's timeline (objective-trust.mjs choiceTrusted), and the plan's record covers them (objective-trust.mjs
// objectiveSha), so one added, removed or changed after the plan stops the Objective like an edit.
// A `pendulum:host:<host>` label (#278) opens one more network host to that Objective's sandboxes alone, under the same
// rule: it counts once a person who can push applied it, and the plan's record covers it.
import { CLAUDE_EFFORTS, DEFAULTS, MODEL_DEFAULTS, resolveInputs, reviewerEffortOf } from "./inputs.mjs";
import { CODEX_PRICES, bareModel, codexRow } from "./usage.mjs";
import { isSandboxHost, wildcardRefusal } from "./local.mjs";

export const HARNESSES = ["claude", "codex", "copilot"];
/** Each choice's label prefix, keyed by the input it overrides; the rest of the name is the harness or the model id. */
export const CHOICE_PREFIXES = Object.freeze({ harness: "pendulum:harness:", model: "pendulum:model:", subagent_model: "pendulum:subagent-model:", reviewer_model: "pendulum:reviewer-model:", reviewer_harness: "pendulum:reviewer-harness:" });
/**
 * GitHub's limit on a label name's length, which it enforces itself when the label is made: an id fits in 50 less its
 * prefix (33 for a harness, 35 for a worker model, 26 for a sub-agent or reviewer model). USAGE.md says so.
 */
export const LABEL_MAX = 50;
/**
 * The label that marks an Objective as a foundation (#275): later work builds on what it adds, so its review gets a
 * second pass that checks the shared contracts the diff changes against their callers (review.mjs foundationPrompt).
 * Trusted as the choice labels are (objective-trust.mjs choiceTrusted); not in the plan's record, since it changes only
 * the review, which reads it when it starts.
 */
export const FOUNDATION_LABEL = "pendulum:foundation";
/** The foundation label's own name among `names` (names, or GitHub's label objects), or null. */
export const foundationLabel = (names = []) => (names || []).map((n) => (typeof n === "string" ? n : n?.name)).find((n) => typeof n === "string" && n.trim().toLowerCase() === FOUNDATION_LABEL) ?? null;

/**
 * The prefix of an experiment label (#545): `pendulum:experiment:<name>` tags an Objective as one of a named experiment's
 * arms, for `pendulum report --compare`. It changes nothing Pendulum runs (it is no choice label and not in the plan's
 * record); the report counts it only when the person who last applied it can push (objective-trust.mjs labelsVouched).
 * A name is letters, digits, `.`, `_` and `-`, and fits in LABEL_MAX less the prefix (30 characters).
 */
export const EXPERIMENT_PREFIX = "pendulum:experiment:";
export const EXPERIMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,29}$/;
/** Whether a label name is an experiment label. */
export const isExperimentLabel = (name) => typeof name === "string" && name.toLowerCase().startsWith(EXPERIMENT_PREFIX) && EXPERIMENT_NAME.test(name.slice(EXPERIMENT_PREFIX.length));

/** The words a reason uses for each choice. */
const WHAT = { harness: "harness", model: "worker model", subagent_model: "sub-agent model", reviewer_model: "reviewer model", reviewer_harness: "reviewer harness" };
const tick = (s) => `\`${s}\``;

/**
 * The prefix of a host label: `pendulum:host:huggingface.co` lets this Objective's sandboxes reach huggingface.co, and
 * `pendulum:host:*.hf.co` its subdomains. A host fits in LABEL_MAX less the prefix (36 characters).
 */
export const HOST_PREFIX = "pendulum:host:";
const kindOf = (name) => Object.entries(CHOICE_PREFIXES).find(([, p]) => String(name ?? "").toLowerCase().startsWith(p))?.[0] ?? null;
const isHostLabel = (name) => String(name ?? "").toLowerCase().startsWith(HOST_PREFIX);
/** Whether a label name is one of the four choice labels or a host label: what the plan's record and the trust check cover. */
export const isChoiceLabel = (name) => kindOf(name) !== null || isHostLabel(name);
/** The choice and host labels among `names` (names, or GitHub's label objects), sorted: the set the plan's record covers. */
export const choiceLabels = (names = []) => [...new Set((names || []).map((n) => (typeof n === "string" ? n : n?.name)).filter((n) => typeof n === "string" && isChoiceLabel(n)))].sort();

/**
 * The choice the issue's labels make: {ok: true, choice, labels}, `choice` holding `harness`, `model`, `subagent_model` and
 * `reviewer_model` as the labels set them (an input name each, as a flag sets it), or {ok: false, labels, reason, fix} for
 * two labels of one kind, a harness Pendulum does not run, or a label naming nothing. Decided on the names alone.
 */
export function choiceOf(names = []) {
  const labels = choiceLabels(names);
  const by = {};
  for (const l of labels) if (kindOf(l)) (by[kindOf(l)] ||= []).push(l);
  const choice = {};
  for (const kind of Object.keys(CHOICE_PREFIXES)) {
    const list = by[kind];
    if (!list) continue;
    if (list.length > 1) return { ok: false, labels, reason: `the issue has ${list.length} ${WHAT[kind]} labels (${list.map(tick).join(", ")}), so Pendulum cannot tell which one this Objective runs on`, fix: "Keep one of them, then resume." };
    const value = list[0].slice(CHOICE_PREFIXES[kind].length).trim();
    if (!value) return { ok: false, labels, reason: `${tick(list[0])} names no ${WHAT[kind]}`, fix: `Name one after the prefix (${tick(`${CHOICE_PREFIXES[kind]}<${kind === "harness" ? "name" : "id"}>`)}) or remove the label, then resume.` };
    if (kind === "harness" || kind === "reviewer_harness") {
      const h = value.toLowerCase();
      if (!HARNESSES.includes(h)) return { ok: false, labels, reason: `${tick(list[0])} names no harness Pendulum runs (${HARNESSES.join(", ")})`, fix: `Use ${HARNESSES.map((x) => tick(`${CHOICE_PREFIXES[kind]}${x}`)).join(", ")}, then resume.` };
      choice[kind] = h;
    } else choice[kind] = value;
  }
  return { ok: true, choice, labels };
}

/**
 * The hosts the issue's host labels open for this Objective: {ok: true, hosts, labels} (`hosts` lower case, sorted, once
 * each; `labels` the host labels), or {ok: false, labels, reason, fix} for a label that names no host a sandbox enforces as
 * written (local.mjs isSandboxHost: a host name or `*.` and one; never an IP address, a port, a scheme or path,
 * `localhost`, or `*.` over a public suffix). Decided on the names alone; who applied each is objective-trust.mjs choiceTrusted's check.
 */
export function hostsOf(names = []) {
  const labels = choiceLabels(names).filter(isHostLabel);
  const hosts = new Set();
  for (const l of labels) {
    const host = l.slice(HOST_PREFIX.length).trim().toLowerCase();
    const refusal = host.startsWith("*.") && isSandboxHost(host.slice(2)) ? wildcardRefusal(host.slice(2)) : null;
    if (refusal) return { ok: false, labels, reason: `${tick(l)} opens every site under \`${host.slice(2)}\`, and the Public Suffix List names \`${refusal.rule}\` there a public suffix anyone can register a name under`, fix: `Name each host it needs, as \`pendulum:host:app.${host.slice(2)}\`, or remove the label, then resume.` };
    if (!isSandboxHost(host)) return { ok: false, labels, reason: `${tick(l)} names no host Pendulum's sandboxes can allow`, fix: `Name one host after the prefix, as \`pendulum:host:example.com\` or \`pendulum:host:*.example.com\` (no scheme, port, path, IP address or localhost), or remove the label, then resume.` };
    hosts.add(host);
  }
  return { ok: true, hosts: [...hosts].sort(), labels };
}

/**
 * Why `harness` cannot run `model` within Pendulum's caps, {reason, fix}, or null when it can: decided before any spend.
 * Claude Code takes any id and reports its dollars itself: whether its login serves the model is the API's answer. For the
 * worker and reviewer model that is a refusal before any token is billed, which the stage Blocks on (usage.mjs
 * providerRefusal); for a sub-agent's, the sub-agent's refusal, at which the stage stops the run and Blocks naming the
 * label (usage.mjs subAgentRefusal). Codex runs a model Pendulum
 * prices (codex-prices.json): with no price row max_usd could not stop its runs; a provider prefix (`openai/`) is the
 * Vercel AI Gateway's form only. Copilot takes its own catalog's names,
 * which vary by account and which Pendulum cannot read before a run: only the form is checked here (no provider prefix or spaces).
 */
export function modelProblem(harness, model, { gateway = false } = {}) {
  const m = String(model ?? "").trim();
  const other = (h) => HARNESSES.filter((x) => x !== h).map((x) => tick(`pendulum:harness:${x}`)).join(" or ");
  if (harness === "claude") return null;
  if (harness === "codex") {
    if (m.includes("/") && !gateway) return { reason: `${tick(m)} has a provider prefix, which only the Vercel AI Gateway takes, and this repository runs Codex on CODEX_API_KEY`, fix: `Name the model without its prefix (${tick(bareModel(m))}).` };
    const row = codexRow(CODEX_PRICES, m);
    if (row.rate) return null;
    const some = Object.keys(CODEX_PRICES.perMillion).slice(0, 3).map(tick).join(", ");
    const what = row.why === "price-ended" ? `${tick(bareModel(m))} is priced in Pendulum's Codex price table at OpenAI's promotional rate for ${tick(row.id)}, which ended ${CODEX_PRICES.perMillion[row.id].until}` : `${tick(bareModel(m))} has no row in Pendulum's Codex price table`;
    return { reason: `${what}, so max_usd could not stop its runs`, fix: `Name a model the table prices (${some}, …: plugin/scripts/lib/codex-prices.json), or choose the harness that runs ${tick(m)} with ${other("codex")}.` };
  }
  if (harness === "copilot") {
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(m)) return null;
    return { reason: `Copilot names its models without a provider prefix or spaces, and ${tick(m)} is not such a name`, fix: "Name the model as `copilot --model` takes it, or `auto`." };
  }
  return { reason: `no harness ${tick(harness)}`, fix: `Use one of ${HARNESSES.join(", ")}.` };
}

/**
 * The harness a review stage's reviewer calls run on when neither a `pendulum:reviewer-harness:` label nor the repository's
 * reviewer_harness names one (#1050): the work on one vendor's model, its review on another's.
 */
export const REVIEWER_HARNESS_DEFAULT = "codex";

/**
 * The harness the reviewer calls run on (#1050): the review pass, the foundation pass, the reviewer's rerun and the
 * finding check. The fix, answer and validation passes and the decision calls stay on the work harness. The label's
 * (`label`, choiceOf's reviewer_harness), else the repository's reviewer_harness (`setting`), else the work harness
 * (`workHarness`) where the reviewer's model or effort is named with no harness (`named`, what names it, for the log: a
 * `pendulum:reviewer-model:` label, the repository's reviewer_model or reviewer_effort), else REVIEWER_HARNESS_DEFAULT;
 * the default alone gives way to the work harness where it cannot run (`ready` false: no subscription login or no CLI
 * for it on this route; the default never moves spend onto an API key, while a label's or setting's harness takes any
 * credential), and `note` says so for the stage's log. {harness, from, note}: `from` is "label", "setting", "named",
 * "default" or "work" (the default gave way).
 */
export function reviewerHarnessOf({ label = "", setting = "", named = "", workHarness, ready = () => true }) {
  if (label) return { harness: label, from: "label", note: "" };
  if (setting) return { harness: setting, from: "setting", note: "" };
  const d = REVIEWER_HARNESS_DEFAULT;
  if (named) return { harness: workHarness, from: "named", note: workHarness === d ? "" : `review: ${named} names the reviewer and no reviewer harness does, so the reviewer runs on ${workHarness}, the work's harness, not on ${d}, Pendulum's default reviewer harness (set PENDULUM_REVIEWER_HARNESS to review on another)` };
  if (d === workHarness || ready(d)) return { harness: d, from: "default", note: "" };
  return { harness: workHarness, from: "work", note: `review: ${d}, Pendulum's default reviewer harness, does not run here (no subscription login for it, or no CLI: the default never moves spend onto an API key), so the reviewer runs on ${workHarness}, the work's harness` };
}

/** What names the repository's reviewer (inputs.mjs reviewerSet: its reviewer_model and reviewer_effort as set), for a log; "" for nothing. */
export const reviewerNamed = (set = {}) =>
  [set?.model && `PENDULUM_REVIEWER_MODEL ${tick(set.model)}`, set?.effort && `PENDULUM_REVIEWER_EFFORT ${tick(set.effort)}`].filter(Boolean).join(" with ");

/**
 * The repository's own reviewer with no label (doctor; `inputs`, inputs.mjs resolveInputs): reviewerHarnessOf over its
 * reviewer_harness and its reviewer settings (reviewerSet), and the model and effort it runs there (reviewerOn), as
 * chosenInputs decides them for an Objective with no choice label. {harness, from, note, model, effort, problem}:
 * `problem` (modelProblem's {reason, fix}) when that harness cannot run the reviewer_model set for it.
 */
export function repositoryReviewer(inputs, ready = () => true) {
  const rh = reviewerHarnessOf({ setting: inputs.reviewerHarness, named: reviewerNamed(inputs.reviewerSet), workHarness: inputs.harness, ready });
  if (rh.harness === inputs.harness) return { ...rh, model: inputs.reviewerModel || "", effort: inputs.reviewerEffort || "", problem: null };
  const own = rh.from === "setting" ? inputs.reviewerSet || {} : {};
  const r = reviewerOn(rh.harness, { own });
  return { ...rh, model: r.reviewerModel, effort: r.reviewerEffort, problem: own.model ? modelProblem(rh.harness, own.model, { gateway: !!inputs.codexVercelAiGatewayKey }) : null };
}

/**
 * Local mode's hand-over of the reviewer's own harness setup to a review stage (#1050): what the env its reviewer calls
 * run on changes from the stage's own (the reviewer harness's sandbox settings, outer sandbox, login folder and account),
 * as {set, unset}. A control variable (inputs.mjs PENDULUM_CONTROL_KEYS): no child ever gets it.
 */
export const REVIEWER_STAGE_ENV = "PENDULUM_REVIEWER_STAGE_ENV";
/** The account the review job's account step picked for a reviewer on its own harness (#1077, action.yml). */
export const REVIEWER_ACCOUNT_ENV = "PENDULUM_STAGE_REVIEWER_ACCOUNT";
const OVERLAY_KEEP = new Set([REVIEWER_STAGE_ENV, "PENDULUM_STAGE_HARNESS"]);

/** What `reviewer` (the reviewer harness's stage env) changes from `stage` (the stage's own): {set, unset}. */
export function reviewerOverlay(stage, reviewer) {
  const set = Object.fromEntries(Object.entries(reviewer).filter(([k, v]) => !OVERLAY_KEEP.has(k) && stage[k] !== v));
  const unset = Object.keys(stage).filter((k) => !OVERLAY_KEEP.has(k) && !(k in reviewer));
  return { set, unset };
}

/**
 * The env a review stage reads its reviewer's credential from and starts its reviewer calls from (#1050): `base` (the
 * stage's process env, or a child's env made from it) with the overlay local mode handed the stage in `from`
 * (REVIEWER_STAGE_ENV, reviewerOverlay) applied, or a copy of `base` where none was handed (a runner, where each
 * harness's setup is the call's own: harness.mjs claudeRunner, codexRunner, copilotRunner). Never the overlay itself.
 */
export function reviewerStageEnv(base, from = base) {
  const out = { ...base };
  delete out[REVIEWER_STAGE_ENV];
  delete out[REVIEWER_ACCOUNT_ENV];
  const raw = from[REVIEWER_STAGE_ENV];
  // On GitHub Actions the review job's account step's pick for the reviewer (#1077): its calls' account, so its
  // credential is that account's step input alone (accounts.mjs routeStageAccount, routeInputs).
  const account = stageAccountName(from[REVIEWER_ACCOUNT_ENV] ?? null);
  if (!raw) return account ? { ...out, PENDULUM_STAGE_ACCOUNT: account } : out;
  const { set = {}, unset = [] } = JSON.parse(raw);
  for (const k of unset) delete out[k];
  return { ...out, ...set };
}

/** The inputs an Objective's choice sets (inputs.mjs resolveInputs): its harness, and the models and efforts that go with it. */
export const CHOSEN_FIELDS = ["harness", "model", "effort", "rebaseEffort", "subagentModel", "subagentEffort", "reviewerModel", "reviewerEffort", "reviewerFallback", "reviewerHarness", "reviewerFrom", "workReviewerModel"];

/** The settings that belong to a harness: a switch of harness takes the new one's own defaults for each. */
const HARNESS_BOUND = ["model", "subagent_model", "subagent_effort", "reviewer_model", "reviewer_effort", "effort", "rebase_effort"];
const FIELD = { model: "model", subagent_model: "subagentModel", reviewer_model: "reviewerModel" };

/**
 * The harness and models this Objective runs on: the repository's defaults (`env`, the workflow's env block; `args`, a
 * stage's flags) with the labels' `choice` as the strongest input. A harness label naming another harness than the run's
 * takes that harness's own defaults for the models and efforts no label names, whatever a flag, `with:` or the env block
 * set for the run's; one naming the workflow's own harness (PENDULUM_HARNESS) keeps the env block's. Returns {ok, inputs} (the CHOSEN_FIELDS only), or {ok: false, reason, fix} naming the label,
 * or the harness label whose defaults these are, when the harness cannot run a model (modelProblem). `gateway`: whether
 * Codex has the Vercel AI Gateway key, when `env` no longer holds it (the launcher).
 * The reviewer's harness (#1050, reviewerHarnessOf over `ready`, whether a harness can run on this route) goes in
 * `reviewerHarness`, with `reviewerFrom`. The repository's own reviewer model and effort (inputs.mjs reviewerSet, never a
 * default) are the reviewer's on the harness they are for: its reviewer_harness, else the work harness. Either one set,
 * or a `pendulum:reviewer-model:` label, with no reviewer harness named (no label, no setting) keeps the reviewer on the
 * work harness: Pendulum's default reviewer harness never runs another model than the one named. To review on another
 * harness's model, name the harness. A reviewer on a harness the repository's reviewer settings are not for (a label's)
 * takes that harness's own defaults (reviewerOn). On another harness than the work's, the reviewer's model is checked
 * against that harness, so a reviewer_model the reviewer_harness cannot run Blocks before any spend, and
 * `workReviewerModel` keeps the work harness's reviewer model (never a model written for the other harness), which the
 * stage's decision calls and its own reviewer agent file run on. `note`: why the reviewer runs where it does, for the log.
 * `reviewing` false (a stage that runs no reviewer: the work stage) checks the reviewer's choice the same, so a bad one
 * Blocks before any spend, but hands back the work harness's reviewer fields: that stage's agent files and record.
 */
export function chosenInputs({ args = {}, env = process.env, choice = {}, gateway, ready = () => true, reviewing = true } = {}) {
  const base = resolveInputs({ args, env });
  const switched = !!choice.harness && choice.harness !== base.harness;
  // The run's harness's models and efforts are not the chosen harness's: a run's own (a flag, `with:`) always go; the
  // workflow's env block's go unless the label names the workflow's own harness (a manual run that overrode it).
  const workflowHarness = String(env.PENDULUM_HARNESS || DEFAULTS.harness).trim().toLowerCase();
  const keepWorkflow = choice.harness === workflowHarness;
  const bound = (name) => switched && HARNESS_BOUND.some((n) => name === n || name === `PENDULUM_INPUT_${n.toUpperCase()}` || (!keepWorkflow && name === `PENDULUM_${n.toUpperCase()}`));
  const keep = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !bound(k)));
  const r = resolveInputs({ args: { ...keep(args), ...choice }, env: keep(env) });
  const viaGateway = gateway ?? !!r.codexVercelAiGatewayKey;
  const setting = base.reviewerHarness;
  if (setting && !HARNESSES.includes(setting)) return { ok: false, reason: `reviewer_harness ${tick(setting)} names no harness Pendulum runs (${HARNESSES.join(", ")})`, fix: "Set PENDULUM_REVIEWER_HARNESS in .github/workflows/pendulum.yml (or the repository variable of that name) to claude, codex or copilot, or remove it; then resume." };
  // The Objective's inputs without a reviewer-model label: the repository's own reviewer settings and the work harness's reviewer model.
  const bare = choice.reviewer_model ? resolveInputs({ args: { ...keep(args), ...Object.fromEntries(Object.entries(choice).filter(([k]) => k !== "reviewer_model")) }, env: keep(env) }) : r;
  // The harness the repository's reviewer settings are for, and those settings: with no reviewer_harness, the work
  // harness's, which a harness label's switch drops like its other models (`keep`).
  const repoHarness = setting || r.harness;
  const repoSet = setting ? base.reviewerSet : bare.reviewerSet;
  const named = choice.reviewer_model ? tick(`${CHOICE_PREFIXES.reviewer_model}${choice.reviewer_model}`) : reviewerNamed(repoSet);
  const rh = reviewerHarnessOf({ label: choice.reviewer_harness, setting, named, workHarness: r.harness, ready });
  const split = rh.harness !== r.harness;
  const own = rh.harness === repoHarness ? repoSet : {};
  const reviewer = reviewerOn(rh.harness, { label: choice.reviewer_model, own, worker: split ? "" : r.model });
  // The work harness's own reviewer model: a reviewer-model label or a reviewer_model on a reviewer of another harness
  // names that harness's model, so the work harness's is read without it.
  const workReviewerModel = !split ? reviewer.reviewerModel : repoHarness === r.harness ? bare.reviewerModel : MODEL_DEFAULTS[r.harness]?.reviewer_model || r.model || "";
  for (const kind of Object.keys(FIELD)) {
    // A reviewer on its own harness: its model label is checked against that harness, below.
    if (split && kind === "reviewer_model") continue;
    const m = choice[kind] || (switched ? r[FIELD[kind]] : "");
    if (!m) continue;
    const p = modelProblem(r.harness, m, { gateway: viaGateway });
    const label = choice[kind] ? `${CHOICE_PREFIXES[kind]}${m}` : `${CHOICE_PREFIXES.harness}${choice.harness}`;
    if (p) return { ok: false, reason: `${tick(label)} asks ${r.harness} for a model it cannot run here${choice[kind] ? "" : ` (its ${WHAT[kind]}, ${tick(m)})`}: ${p.reason}`, fix: `${p.fix} Then resume.` };
  }
  if (split && reviewer.reviewerModel) {
    const p = modelProblem(rh.harness, reviewer.reviewerModel, { gateway: viaGateway });
    const set = !choice.reviewer_model && own.model;
    const label = choice.reviewer_model ? `${CHOICE_PREFIXES.reviewer_model}${choice.reviewer_model}` : rh.from === "label" ? `${CHOICE_PREFIXES.reviewer_harness}${rh.harness}` : "";
    const who = set ? `PENDULUM_REVIEWER_MODEL ${tick(own.model)} on the reviewer harness PENDULUM_REVIEWER_HARNESS names (${tick(rh.harness)})` : label ? tick(label) : `The reviewer harness ${tick(rh.harness)} (${rh.from === "setting" ? "reviewer_harness" : "Pendulum's default"})`;
    const fix = set ? `Set PENDULUM_REVIEWER_MODEL in .github/workflows/pendulum.yml (or the repository variable of that name) to a model ${rh.harness} runs, or empty for ${rh.harness}'s own default; or set PENDULUM_REVIEWER_HARNESS to the harness that runs ${tick(own.model)}.` : p?.fix;
    if (p) return { ok: false, reason: `${who} asks ${rh.harness} for a reviewer model it cannot run here (${tick(reviewer.reviewerModel)}): ${p.reason}`, fix: `${fix} Then resume.` };
  }
  const work = { ...Object.fromEntries(CHOSEN_FIELDS.map((k) => [k, r[k]])), reviewerModel: workReviewerModel, workReviewerModel };
  if (!reviewing) return { ok: true, inputs: { ...work, reviewerHarness: r.harness, reviewerFrom: "work" }, note: "" };
  return { ok: true, inputs: { ...work, ...reviewer, reviewerHarness: rh.harness, reviewerFrom: rh.from }, note: rh.note };
}

/**
 * Who reads a project's compare in a work stage (#1738): the reviewer's harness, model and effort as a review stage of
 * this Objective would choose them (chosenInputs), where this stage's route prepared that harness (`env`'s
 * PENDULUM_STAGE_HARNESS; a route that names none prepares every harness alike). `{harness, model, effort}`, or null:
 * the reviewer's harness is not prepared here, or its choice does not stand, and the work harness reads.
 */
export function compareReader({ args = {}, env = process.env, choice = {} } = {}) {
  const prepared = preparedHarnesses(env.PENDULUM_STAGE_HARNESS);
  const c = chosenInputs({ args, env, choice, ready: (h) => !prepared.length || prepared.includes(h), reviewing: true });
  if (!c.ok || (prepared.length && !prepared.includes(c.inputs.reviewerHarness))) return null;
  return { harness: c.inputs.reviewerHarness, model: c.inputs.reviewerModel || "", effort: c.inputs.reviewerEffort || "" };
}

/**
 * The reader a compare's stage runs (#1738), on plain values: `chosen` (compareReader's, or null), `work` the stage's
 * own `{harness, model, effort}` with the work harness's reviewer model as its model, and `cred`, the credential read
 * for the reviewer's harness where it is another than the work's (`{env}`, or `{failed}` when it could not be read).
 * `{harness, model, effort, stoodIn, cred}`: the reviewer's harness, unless it is not prepared here or its credential
 * could not be read (`stoodIn` says which; the work harness reads then). A harness signed in by its own login file has
 * an empty credential env, and reads all the same.
 */
export function readerPick({ chosen = null, work, cred = null }) {
  if (!chosen) return { ...work, stoodIn: "the reviewer's harness is not set up in this stage", cred: null };
  if (chosen.harness === work.harness) return { ...chosen, stoodIn: "", cred: null };
  if (!cred || cred.failed) return { ...work, stoodIn: `the reviewer's harness has no credential in this stage (${cred?.failed || "none read"})`, cred: null };
  return { ...chosen, stoodIn: "", cred: cred.env ?? {} };
}

/**
 * The reviewer's model, effort and fallback on `harness`: a `pendulum:reviewer-model:` label's model (`label`), else the
 * repository's reviewer_model where it is for that harness (`own`, inputs.mjs reviewerSet), else that harness's own
 * defaults (MODEL_DEFAULTS), and on the work harness its worker's model (`worker`) before a default worker model; the
 * effort the repository's reviewer_effort where it is for that harness, else that model's (inputs.mjs reviewerEffortOf).
 */
function reviewerOn(harness, { label = "", own = {}, worker = "" }) {
  const md = MODEL_DEFAULTS[harness] || {};
  const reviewerModel = label || own.model || md.reviewer_model || worker || md.model || "";
  return {
    reviewerModel,
    reviewerEffort: own.effort || reviewerEffortOf(harness, reviewerModel),
    reviewerFallback: md.reviewer_fallback ? { model: md.reviewer_fallback, effort: md.reviewer_fallback_effort } : null,
  };
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const STABLE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const DAY_MS = 86_400_000;
const daysText = (n) => `${n} day${n === 1 ? "" : "s"}`;
const PIN_FIX = (h = "<harness>") => `Pin a version: set harness_version (PENDULUM_HARNESS_VERSION) in .github/workflows/pendulum.yml to ${h}=<version>, an exact version from npm, and merge it; then resume.`;

/**
 * The harness CLI pins `harness_version` sets (the reviewed workflow file only, inputs.mjs WORKFLOW_ONLY_SETTINGS):
 * `claude=2.1.331,codex=0.172.0` (comma or space separated) pins each harness it names; one value pins the harness the
 * workflow's env block names (`workflowHarness`, inputs.mjs workflowHarness). A value is an exact npm version or
 * `latest`, which pins nothing. {ok, pins: {harness: version}}, or {ok: false, reason, fix} for any other value.
 */
export function harnessPins(spec, workflowHarness) {
  const s = String(spec ?? "").trim();
  const entries = s.includes("=") ? s.split(/[\s,]+/).filter(Boolean).map((e) => e.split("=")) : s ? [[workflowHarness, s]] : [];
  const pins = {};
  for (const [h, v, ...rest] of entries) {
    const name = String(h ?? "").trim().toLowerCase();
    const value = String(v ?? "").trim();
    if (rest.length || !HARNESSES.includes(name) || name in pins || !(value === "latest" || EXACT_VERSION.test(value))) {
      return { ok: false, reason: `harness_version ${tick(s)} is not a harness CLI version Pendulum installs: each entry is ${tick("<harness>=<version>")} (claude, codex or copilot, once each), or one value for the workflow's harness, and each version an exact one (${tick("2.1.331")}) or ${tick("latest")}`, fix: PIN_FIX() };
    }
    if (value !== "latest") pins[name] = value;
  }
  return { ok: true, pins };
}

/**
 * The npm registry's document for `pkg` (its `time` map, `versions` and `dist-tags`), read once more after `retryMs` when
 * the first read fails, so one blip does not Block a stage; throws when neither read answers.
 */
export async function npmPackument(pkg, { fetchFn = fetch, retryMs = 3000 } = {}) {
  const read = async () => {
    const r = await fetchFn(`https://registry.npmjs.org/${String(pkg).replaceAll("/", "%2f")}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  try {
    return await read();
  } catch {
    await new Promise((done) => setTimeout(done, retryMs));
    return read();
  }
}

const newer = (a, b) => {
  for (let i = 1; i <= 3; i++) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  return false;
};

/**
 * The exact version of `harness`'s CLI (npm package `pkg`) to install, and why: its pin in `spec` (harnessPins), else
 * the newest release published at least `minAgeDays` before `now`, by the registry's `time` map (`registry`,
 * npmPackument): a stable version still published and not deprecated, no newer than the `latest` dist-tag. Fails
 * closed: {problem: {reason, fix}} when the spec is not one Pendulum takes, the registry cannot be read or names no such
 * release, and never the newest release in its place. Else {version, why}.
 */
export async function resolveHarnessVersion({ harness, pkg, spec, workflowHarness, minAgeDays, now = Date.now(), registry = npmPackument }) {
  const p = harnessPins(spec, workflowHarness);
  if (!p.ok) return { problem: { reason: p.reason, fix: p.fix } };
  if (p.pins[harness]) return { version: p.pins[harness], why: "pinned by harness_version" };
  const unread = (what) => ({ problem: { reason: `${harness}'s CLI version could not be chosen: ${what}, and Pendulum never installs a release younger than ${daysText(minAgeDays)} (harness_min_age_days)`, fix: `${PIN_FIX(harness)} Or resume once the npm registry answers.` } });
  let doc;
  try {
    doc = await registry(pkg);
  } catch (e) {
    return unread(`the npm registry could not be read for ${pkg} (${String(e?.message || e).slice(0, 120)})`);
  }
  const time = doc?.time;
  const latest = STABLE_VERSION.exec(String(doc?.["dist-tags"]?.latest ?? ""));
  if (!time || typeof time !== "object" || !latest || !doc.versions || typeof doc.versions !== "object") return unread(`the npm registry's document for ${pkg} has no release times`);
  const cutoff = now - minAgeDays * DAY_MS;
  let best = null;
  for (const [v, at] of Object.entries(time)) {
    const m = STABLE_VERSION.exec(v);
    const t = Date.parse(at);
    if (!m || !(t <= cutoff) || !doc.versions[v] || doc.versions[v].deprecated || newer(m, latest)) continue;
    if (!best || newer(m, best.m)) best = { m, v, at: new Date(t).toISOString() };
  }
  if (!best) return unread(`${pkg} has no release at least ${daysText(minAgeDays)} old`);
  return { version: best.v, why: `the newest release at least ${daysText(minAgeDays)} old (published ${best.at.slice(0, 10)}${best.v === latest[0] ? "" : `; latest is ${latest[0]}`})` };
}

/**
 * Why the Action's install step chose no harness CLI version (PENDULUM_STAGE_VERSION_PROBLEM, its `version_problem`
 * output: resolveHarnessVersion's {reason, fix}), so none is installed and the stage Blocks; null when it chose one.
 */
export function versionProblem(raw) {
  if (!String(raw ?? "").trim()) return null;
  try {
    const p = JSON.parse(raw);
    if (typeof p?.reason === "string" && p.reason) return { reason: p.reason, fix: typeof p.fix === "string" && p.fix ? p.fix : PIN_FIX() };
  } catch {
    // Not the step's JSON: Blocked all the same, as no version was installed.
  }
  return { reason: "the install step chose no harness CLI version", fix: PIN_FIX() };
}

/**
 * Why a stage cannot run on `harness` where its route prepared another (`prepared`: PENDULUM_STAGE_HARNESS, the harness the
 * Action installed, the launcher gave the sandbox the credential of, or the local loop set the sandbox up for), or null.
 * A review stage names its reviewer's harness too (`reviewerHarness`, #1050): both must be among those prepared.
 */
export function routeProblem(prepared, harness, reviewerHarness = null) {
  const have = preparedHarnesses(prepared);
  if (!have.length) return null;
  const missing = [...new Set([harness, reviewerHarness].filter(Boolean))].filter((h) => !have.includes(h));
  if (!missing.length) return null;
  return { reason: `this stage was prepared for ${have.join(" and ")} (its CLI, credential and sandbox) but the Objective now runs on ${missing.join(" and ")}: its harness label changed while the stage started`, fix: "Resume: the next stage is prepared for the harness the labels name." };
}

/**
 * The harnesses a stage's route prepared (PENDULUM_STAGE_HARNESS: one, or for a review stage whose reviewer runs on
 * another harness, #1050, both, comma separated), lower case; none on a route that prepares every harness alike.
 */
export const preparedHarnesses = (prepared) => [...new Set(String(prepared ?? "").toLowerCase().split(",").map((h) => h.trim()).filter(Boolean))];

/**
 * What a stage records of the harness, models and reasoning efforts it ran and the hosts its labels opened (the usage
 * record's `ran`, the progress comment's harness line), the reviewer's harness where it is not the work's
 * (`reviewerHarness`, #1050), and in local mode the account it ran on (`account`:
 * PENDULUM_STAGE_ACCOUNT, accounts.mjs), by name only. A work stage (`stage` "work") runs no reviewer, so it records
 * none: the review stage's record names the one that ran.
 */
export const ranWith = (inputs, labels = [], account = null, stage = "review") => {
  const h = hostsOf(labels);
  const reviews = stage !== "work";
  return { harness: inputs.harness, ...(reviews && inputs.reviewerHarness && inputs.reviewerHarness !== inputs.harness ? { reviewerHarness: inputs.reviewerHarness } : {}), worker: inputs.model || null, subagent: inputs.subagentModel || null, reviewer: (reviews && inputs.reviewerModel) || null, labels: choiceLabels(labels), hosts: h.ok ? h.hosts : [], effort: inputs.effort || null, subagentEffort: inputs.subagentEffort || null, reviewerEffort: (reviews && inputs.reviewerEffort) || null, ...(rebaseEffortSet(inputs) ? { rebaseEffort: rebaseEffortOf(inputs) } : {}), ...(stageAccountName(account) ? { account } : {}) };
};
/**
 * The reasoning effort of every pass that brings a PR up to date with its base (`rebase_effort`): a send-back's conflict
 * pass and its reruns (worker.mjs), the fix passes of a send-back's rebase stage, the catch-up conflict pass a work stage
 * runs when the default branch changed a workflow file, the regeneration fix passes after a conflict, and the conflict
 * pass before a review stage's answer pass (review.mjs). The repository's rebase_effort where set and one the harness
 * takes (Claude Code: CLAUDE_EFFORTS; doctor.mjs defaultsCheck warns of any other), else the worker's effort.
 */
export const rebaseEffortOf = (inputs) => (rebaseEffortSet(inputs) ? inputs.rebaseEffort : inputs?.effort || "");
/**
 * The reasoning effort of each kind of worker pass a work stage runs (worker.mjs), the stage's facts given: `rebaseMode`,
 * a send-back's rebase stage; `rebaseConflict`, its update conflicted. `work`: the work loop's passes, a send-back's
 * conflict pass where it conflicted; `conflict`: a conflict pass's reruns and the catch-up conflict pass; `regeneration`:
 * the regeneration check's fix passes after a conflict; `fix`: the validation fix passes, rebase work in a send-back's
 * rebase stage (its head was green before the default branch moved). Every other pass is the worker's (`inputs.effort`).
 */
export const stageEfforts = (inputs, { rebaseMode = false, rebaseConflict = false } = {}) => {
  const rebase = rebaseEffortOf(inputs);
  const worker = inputs?.effort || "";
  return { work: rebaseMode && rebaseConflict ? rebase : worker, conflict: rebase, regeneration: rebase, fix: rebaseMode ? rebase : worker };
};
/** Whether the repository's rebase_effort applies (rebaseEffortOf): set, not the worker's own, and one the harness takes. */
export const rebaseEffortSet = (inputs) => !!inputs?.rebaseEffort && inputs.rebaseEffort !== inputs.effort && !rebaseEffortProblem(inputs);
/** Why the harness cannot take the repository's rebase_effort (Claude Code takes CLAUDE_EFFORTS only), or "" for none. */
export const rebaseEffortProblem = (inputs) => (inputs?.harness === "claude" && inputs.rebaseEffort && !CLAUDE_EFFORTS.includes(inputs.rebaseEffort) ? `rebase_effort ${tick(inputs.rebaseEffort)} is not one Claude Code takes (${CLAUDE_EFFORTS.join(", ")})` : "");
/**
 * The three models of a stage's `ran` (ranWith), each as `seen` has it where `seen` has the role (usage.mjs copilotRan:
 * the one model Copilot's own stream names, or null for more than one), else as `ran` has it, null for none.
 */
export const ranModels = (ran, seen = null) => Object.fromEntries(["worker", "subagent", "reviewer"].map((k) => [k, seen && Object.hasOwn(seen, k) ? seen[k] : (ran?.[k] ?? null)]));
/** An account name as accounts.mjs allows one (a harness's own name included), else null: nothing else is recorded. */
export const stageAccountName = (name) => (typeof name === "string" && name.length <= LABEL_MAX - "pendulum:account:".length && /^[a-z0-9][a-z0-9-]*$/.test(name) ? name : null);

/**
 * Why a stage cannot run with the hosts its labels now open where its route prepared its sandboxes for others
 * (`prepared`: PENDULUM_STAGE_HOSTS, the hosts local mode's loop opened for this stage, comma separated; undefined on a
 * route whose stage opens its own), or null. A host label added or removed while the stage started.
 */
export function hostsProblem(prepared, hosts = []) {
  if (prepared === undefined || prepared === null) return null;
  const was = [...new Set(String(prepared).split(",").map((h) => h.trim()).filter(Boolean))].sort();
  if (was.join(",") === [...hosts].sort().join(",")) return null;
  return { reason: `this stage's sandboxes were set up for the hosts ${was.length ? was.map(tick).join(", ") : "of no host label"} but the Objective's host labels now name ${hosts.length ? hosts.map(tick).join(", ") : "none"}: a \`pendulum:host:\` label changed while the stage started`, fix: "Resume: the next stage's sandboxes are set up for the hosts the labels name." };
}
