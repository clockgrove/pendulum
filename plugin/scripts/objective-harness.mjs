#!/usr/bin/env node
// The harness a work or review job installs (action.yml): the one the Objective's `pendulum:harness:<name>` label names,
// read with the job's own token before the install, so the job installs that CLI rather than the repository's default.
// Only the label's name is read here: the stage checks who applied it and Blocks when the harness it runs on is not the
// one this job installed (objective-trust.mjs choiceGate, PENDULUM_STAGE_HARNESS).
//   node scripts/objective-harness.mjs --repo OWNER/NAME (--issue N | --branch pendulum/N)
// Writes `harness=<name>` and `reviewer_harness=<name>` (#1050) to $GITHUB_OUTPUT: each empty when no single label of
// its kind names one, or the read failed. The review job names its PR's branch (GITHUB_HEAD_REF, from the event): no
// pull request read, which its token may not be allowed.
//   node scripts/objective-harness.mjs --resolve <harness> --workflow-harness <name>
// The exact CLI version the install step installs for <harness> (choice.mjs resolveHarnessVersion), printed alone on
// stdout, its reason in the job log; when none can be chosen, nothing on stdout and `version_problem` ({reason, fix}) in
// $GITHUB_OUTPUT, which the stage Blocks on (objective-trust.mjs choiceGate) before any harness runs. With --optional
// nothing is written there: the caller drops that harness instead (Pendulum's default reviewer harness, #1050).
//   node scripts/objective-harness.mjs --reviewer --work <harness> [--label <harness>]
// The harness a review job's reviewer calls run on (#1050, choice.mjs reviewerHarnessOf), printed with where it came
// from (`codex default`) on stdout: the Objective's reviewer harness label's (`--label`, the choice step's output), else
// the repository's reviewer_harness (`with:`, the repository variable, the workflow's env block), else Pendulum's default
// where a subscription login for it reached the job (PENDULUM_STAGE_SUBSCRIPTIONS: `claude=true,codex=false,...`, which
// the action fills from which inputs are set, never their values), else the work harness's: the default never moves
// spend onto an API key.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { HARNESSES, choiceOf, resolveHarnessVersion, reviewerHarnessOf } from "./lib/choice.mjs";
import { getIssue, repoOf } from "./lib/github.mjs";
import { CLI } from "./lib/harness.mjs";
import { harnessMinAgeDays, input, log, logTo, parseArgs, setOutput } from "./lib/inputs.mjs";

/**
 * The harness the Objective's labels name, or "" for the repository's default: its issue (`issue`, or the one a
 * pendulum/<issue> `branch` is for) through choice.mjs choiceOf. `read` (issue) is a test's own.
 */
export async function labelHarness({ repo, issue = null, branch = "", opts, read = {} }) {
  return (await labelHarnesses({ repo, issue, branch, opts, read })).harness;
}

/** The harnesses the Objective's labels name, {harness, reviewerHarness}, each "" for the repository's default (labelHarness). */
export async function labelHarnesses({ repo, issue = null, branch = "", opts, read = {} }) {
  const n = Number(issue) || Number(/^pendulum\/(\d+)$/.exec(String(branch || ""))?.[1]) || null;
  if (!n) return { harness: "", reviewerHarness: "" };
  const c = choiceOf((await (read.issue ?? getIssue)(repo, n, opts))?.labels || []);
  return c.ok ? { harness: c.choice.harness || "", reviewerHarness: c.choice.reviewer_harness || "" } : { harness: "", reviewerHarness: "" };
}

/** A harness name as the install step reads one: trimmed, lower case, and only one Pendulum runs; else "". */
const harnessName = (v) => {
  const h = String(v ?? "").trim().toLowerCase();
  return HARNESSES.includes(h) ? h : "";
};

/**
 * The harness a review job's reviewer calls run on (#1050): reviewerHarnessOf over the label (`label`), the repository's
 * reviewer_harness (`with:` PENDULUM_INPUT_REVIEWER_HARNESS, the repository variable PENDULUM_VARIABLE_REVIEWER_HARNESS,
 * the env block's PENDULUM_REVIEWER_HARNESS, in that order, as lib/inputs.mjs reads them) and which harnesses a
 * subscription login reached the job for (`PENDULUM_STAGE_SUBSCRIPTIONS`). {harness, from, note}.
 */
export function installReviewer({ work, label = "", env = process.env }) {
  const setting = harnessName(env.PENDULUM_INPUT_REVIEWER_HARNESS) || harnessName(env.PENDULUM_VARIABLE_REVIEWER_HARNESS) || harnessName(env.PENDULUM_REVIEWER_HARNESS);
  const held = new Set(String(env.PENDULUM_STAGE_SUBSCRIPTIONS ?? "").split(",").map((e) => e.trim().split("=")).filter(([, v]) => v === "true").map(([h]) => h));
  return reviewerHarnessOf({ label: harnessName(label), setting, workHarness: work, ready: (h) => held.has(h) });
}

/**
 * The version a job installs for `harness` (resolveHarnessVersion over the job's harness_version and
 * harness_min_age_days, as `input` reads them: the action's `with:`, else the workflow's env block), logged with why.
 */
export async function installVersion({ harness, workflowHarness, env = process.env, registry, now }) {
  const pkg = CLI[harness]?.pkg;
  if (!pkg) return { problem: { reason: `unknown harness ${harness}`, fix: "Set PENDULUM_HARNESS to claude, codex or copilot." } };
  const r = await resolveHarnessVersion({ harness, pkg, spec: input("harness_version", { env }), workflowHarness, minAgeDays: harnessMinAgeDays(input("harness_min_age_days", { env })), registry, now });
  log(r.problem ? `harness ${harness}: no version installed: ${r.problem.reason}` : `harness ${harness}: ${pkg}@${r.version}, ${r.why}`);
  return r;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if ("reviewer" in args) {
    logTo(process.stderr);
    const r = installReviewer({ work: harnessName(args.work), label: String(args.label || "") });
    if (r.note) log(r.note);
    if (r.harness) process.stdout.write(`${r.harness} ${r.from}\n`);
    return;
  }
  if ("resolve" in args) {
    logTo(process.stderr);
    const r = await installVersion({ harness: String(args.resolve), workflowHarness: String(args.workflow_harness || "") });
    if (r.problem && process.env.GITHUB_OUTPUT && !("optional" in args)) appendFileSync(process.env.GITHUB_OUTPUT, `version_problem=${JSON.stringify(r.problem)}\n`);
    if (r.version) process.stdout.write(`${r.version}\n`);
    return;
  }
  let chosen = { harness: "", reviewerHarness: "" };
  try {
    chosen = await labelHarnesses({ repo: repoOf(args.repo || process.env.GITHUB_REPOSITORY), issue: args.issue, branch: args.branch, opts: { token: process.env.GITHUB_TOKEN } });
  } catch (e) {
    log(`warning: the Objective's harness labels could not be read (${String(e?.message || e).slice(0, 160)}); installing the repository's default, and the stage Blocks if its labels name another`);
  }
  setOutput("harness", chosen.harness);
  setOutput("reviewer_harness", chosen.reviewerHarness);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
