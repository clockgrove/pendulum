// The scenarios (`node bench/drill.mjs --scenario NAME`): GitHub paths the unit tests do not stand in for (AGENTS.md, no
// fake GitHub), each proven by a real run through the Actions route on a bench repository of its own (lib/fresh.mjs),
// made for it with what it needs from the start. Each entry files its Objectives with the drill's own filing (drill.mjs fileObjective), drives GitHub as a
// person or a sibling PR would, and asserts on structure only: issue and PR state, labels, Pendulum's comment markers,
// Actions job names and conclusions, the finish card's summary. Every entry has a time bound, printed at its start; past
// it the scenario stops. On any exit but a pass it cancels its runs and closes what it opened, so no Objective of its goes
// on spending; the repository itself is the release check's to delete or keep. bench/README.md, Scenarios.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { findFile, ghApi, ghGraphql, ghStatus } from "./gh.mjs";
import { APP_ID, BENCH_ORG, benchNamed, isBenchRepo } from "./fresh.mjs";
import { awaitUsage } from "./collect.mjs";
import { runAnswerSummary } from "./answer-summary.mjs";
import { answerRoundsOf, coveredHead, ownReviewIdsOf } from "../../plugin/scripts/lib/session.mjs";
import { answersOf } from "../../plugin/scripts/lib/answers.mjs";
import { runLocalAppRecords, runTwoWriters, writerNeeds, writerSetup } from "./two-writers.mjs";
import { runGithubFails } from "./github-fails.mjs";
import { runHarnessStart, startFiles } from "./harness-start.mjs";
import { DEFAULT_BUDGET, jobLog, quotaOver, quotaVerdict } from "./app-quota.mjs";
import { parseUsageText, stageOf } from "../../plugin/scripts/lib/cost-join.mjs";
import { finishMarker, readSummary } from "../../plugin/scripts/lib/finish-card.mjs";
import { progressStage, spendParts, stageSections, sumSpend, prNotes, HOLD_LABEL, WAKE_SLACK_MS, acceptanceEntries, blockCauseOf, blockNextOf, bodyFindingId, bodyFindings, issueRepo, ledgerOfComment, marker, parseWake, setSelf, lastRecord } from "../../plugin/scripts/lib/logic.mjs";
import { closedMark, lineKey } from "../../plugin/scripts/lib/project.mjs";
import { passKind } from "../../plugin/scripts/lib/usage.mjs";
import { ledgerIn } from "../../plugin/scripts/lib/ledger.mjs";
import { parseYaml, workflowEvents } from "../../plugin/scripts/lib/yaml.mjs";
import { workflowFiles } from "../../plugin/scripts/lib/workflows.mjs";
import { HANDOVER_LABEL } from "../../plugin/scripts/lib/handover.mjs";
import { ghLoginToken, queueChecks, repoOf } from "../../plugin/scripts/lib/github.mjs";
import { LAND_EXIT, landLine, landPr } from "../../plugin/scripts/lib/land.mjs";
import { PROBE_STOP_KEY } from "../../plugin/scripts/lib/probe.mjs";
import { redFixAlerts } from "../../plugin/scripts/lib/red-fix.mjs";
import { PR_STATUS, STATE_LABELS, checksWaitOf, exitRecord, exitRecordsIn, exitsBody, exitsOf, leaseBody, leaseMarker } from "../../plugin/scripts/lib/reconcile.mjs";
import { ACTIVE_LABEL } from "../../plugin/scripts/lib/active.mjs";
import { movesOf, updateLinesOf } from "../../plugin/scripts/lib/updates.mjs";
import { PRIORITIES } from "../../plugin/scripts/lib/issue-meta.mjs";
import { overlapOf, placeAt } from "../../plugin/scripts/lib/overlap.mjs";
import { ROWS } from "../../plugin/scripts/lib/progress-card.mjs";
import { buildReport, readReport, reportScope } from "../../plugin/scripts/lib/report.mjs";
import { progressNowOf } from "../../plugin/scripts/lib/status.mjs";
import { intermittentOn } from "../../plugin/scripts/lib/reds.mjs";

/** Compare the actual progress comment with the report built from stage records. */
async function checkProgress(c, n, comments) {
  const isStage = (x) => ["work", "review"].includes(progressStage(x.body));
  const cards = comments.filter((x) => x.user?.type === "Bot" && stageSections([x], n).some(isStage));
  const stages = stageSections(cards, n).filter(isStage);
  const lines = stages.map((x) => spendParts(x.body)).filter(Boolean);
  const read = await readReport(repoOf(c.repo), reportScope({ issue: [String(n)] }), { token: ghLoginToken(), appId: APP_ID, stages: true });
  const { totals, breakdowns } = buildReport(read);
  const usd = breakdowns.stage.filter((r) => r.stages).flatMap((r) => Object.values(r.cost.usd)).reduce((a, b) => a + b, 0);
  const sum = sumSpend(lines);
  Object.assign(c.evidence, { cards: cards.length, sections: stages.length, stageUsd: sum.usd, reported: totals.stages, reportedUsd: usd });
  return cards.length === 1 && stages.length > 1 && lines.length === stages.length && totals.stages === stages.length && usd.toFixed(6) === sum.usd.toFixed(6);
}

const run = promisify(execFile);
const WORKFLOW = "pendulum.yml";
const BLOCKED = "pendulum:blocked";
const QUESTION = "pendulum:question";
const WAITING = "pendulum:waiting";
// A harness label naming none Pendulum runs: the stage Blocks at its start (choice.mjs choiceOf), before any model runs.
const RESUME_DRILL_LABEL = "pendulum:harness:nonesuch";
const REVIEW = "pendulum:review-trigger";
/** A bench repository's one required check, CI's `test` job (bench/fresh-repo/.github/workflows/ci.yml). */
export const CHECK = "test";
/**
 * A required status the bench sets itself through the commit-status API (the kit's holdChecks), named in a scenario's
 * PENDULUM_CI_CHECKS only: Pendulum gates on it, and the ruleset, so GitHub's merge queue, never does.
 */
export const HOLD_CHECK = "bench-hold";
const SENTINEL = "collatzSteps"; // conflict-pass: the pending entry neither Objective removes
const PENDING = "data/pending.json";
const VERCEL = ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"];
/**
 * The Objective-state handling (the one loop every pass runs: reconcile and act, and the passes that call them): every
 * scenario that proves how an Objective's state moves selects on all of it.
 */
const STATE = ["plugin/scripts/lib/reconcile.mjs", "plugin/scripts/lib/objective-labels.mjs", "plugin/scripts/lib/act.mjs", "plugin/scripts/lib/session.mjs", "plugin/scripts/dispatch.mjs", "plugin/scripts/local.mjs", "plugin/scripts/worker.mjs", "plugin/scripts/review.mjs"];
const RED_DRILL_LABEL = "drill:red"; // red-hold: the label its PENDULUM_RED_LABELS names
const RED_FIX_DRILL_LABEL = "drill:red-fix"; // red-fix: the label its PENDULUM_RED_FIX_LABELS names
/**
 * red-fix's starting files: a function with a bug, the test that shows it, which the pull requests' `npm test` does not
 * run, and the workflow that runs it and, when it fails, opens the alert as GitHub's Actions login.
 */
const NIGHTLY = "nightly.yml";
const NIGHTLY_FILES = {
  "src/initials.mjs": `/** The first letter of each word of \`name\`, in capitals. Words are separated by one or more spaces. */
export const initials = (name) => name.split(" ").map((word) => word[0].toUpperCase()).join("");
`,
  "test/nightly/initials.test.mjs": `import assert from "node:assert/strict";
import { test } from "node:test";
import { initials } from "../../src/initials.mjs";

test("initials takes one letter a word, however many spaces are between them", () => {
  assert.equal(initials("ada lovelace"), "AL");
  assert.equal(initials("ada  lovelace"), "AL");
});
`,
  [`.github/workflows/${NIGHTLY}`]: `name: Nightly
on: workflow_dispatch
permissions:
  contents: read
  issues: write
jobs:
  nightly:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - run: node --test "test/nightly/*.test.mjs"
      - if: failure()
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          gh issue create -R "$GITHUB_REPOSITORY" --title "The nightly tests fail on main" --label "${RED_FIX_DRILL_LABEL}" --body 'Failing on main: \`node --test "test/nightly/*.test.mjs"\`, the test "initials takes one letter a word, however many spaces are between them".'
`,
};
const WINDOW = "test/base-red-window.test.mjs"; // base-red: the test that fails a rerun of main's own run
// base-red: the longest the test stays red, a safety cap only: the red opens as the setup PR merges and the fix PR
// ends it once the Objective has ended.
const WINDOW_MINUTES = 45;
const LOCAL_RED = "test/local-base-red.test.mjs"; // local-base-red: the test that is red for the local validation commands alone
/**
 * local-base-red: a test that fails wherever GitHub Actions is not running it. Once its setup PR merges, the default
 * branch is red for the validation commands a local stage runs and green in CI, so the setup and fix PRs merge on their
 * checks and an Objective's required check is no part of the red.
 */
const LOCAL_RED_TEST = `// bench/drill.mjs --scenario local-base-red: red wherever GitHub Actions is not running it, so the default branch
// fails the local validation commands while CI stays green. The scenario's fix PR deletes this file.
import assert from "node:assert/strict";
import { test } from "node:test";

test("local-base-red: passes only where GitHub Actions runs it", () => {
  assert.equal(process.env.GITHUB_ACTIONS, "true", "not on GitHub Actions: the local-base-red scenario's red");
});
`;
const HOST = "example.com"; // unproven-entry: a host a bench repository's sandbox does not allow
/**
 * Exit codes: a pass, a fail (a scenario that cannot run for credentials or a route its repository lacks fails too, never
 * skips), a scenario not started (the repository guard, a rule missing), and one whose path did not
 * happen (no pass, no fail of Pendulum's: run it again).
 */
/** How long before a scenario's start a run whose jobs it counts may have been created. */
export const RUN_MARGIN_MS = 60 * 60_000;
/** The earliest creation time (ISO, to the second) of the runs a scenario started at `startedAt` lists. */
export const runsFrom = (startedAt) => new Date(Date.parse(startedAt) - RUN_MARGIN_MS).toISOString().replace(/\.\d+Z$/, "Z");
/** The `jobs` that are the scenario's own: started at or after its start (`startedAt`), or not started yet. */
export const jobsSince = (jobs, startedAt) => jobs.filter((j) => !j.started_at || Date.parse(j.started_at) >= Date.parse(startedAt));

/**
 * Dispatcher ticks from the Pendulum workflow's jobs (the kit's c.jobs, each with its run_id), once none is in flight:
 * each successful dispatch job, oldest first, as {run, startedAt, completedAt, stages} with its run's work and launch
 * jobs (a work or launch job per pick, or the one skipped job when it picked none); null while a dispatch job has not
 * ended. Ticks run one at a time (the dispatch job's concurrency group), so a quiet list is every decision so far.
 */
export function settledTicks(jobs) {
  const dispatches = jobs.filter((j) => j.name === "dispatch");
  if (dispatches.some((j) => j.status !== "completed")) return null;
  return dispatches
    .filter((j) => j.conclusion === "success")
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))
    .map((d) => ({ run: d.run_id, startedAt: d.started_at, completedAt: d.completed_at, stages: jobs.filter((j) => j.run_id === d.run_id && /^(work|launch)(?: \(|$)/.test(j.name)).map((j) => j.name) }));
}

/**
 * The tick that decides whether Objective `n` started once its blocker closed at `at` (cross-repo-blocker): one in
 * flight at `at` (started before, ended after) that started `n`, which read the blocker closed, or else the first that
 * started at or after `at`; null when there is none yet. `ticks` is settledTicks' list.
 */
export function tickAfter(ticks, at, n) {
  const t = Date.parse(at);
  const starts = (k) => k.stages.some((s) => s === `work (${n})` || s === `launch (${n})`);
  const straddled = ticks.find((k) => Date.parse(k.startedAt) < t && Date.parse(k.completedAt) >= t && starts(k));
  return straddled ? { ...straddled, straddled: true } : (ticks.find((k) => Date.parse(k.startedAt) >= t) ?? null);
}

export const EXIT = Object.freeze({ pass: 0, fail: 1, notStarted: 2, notExercised: 4 });

/**
 * The Pendulum refs a workflow calls (its text, parsed as YAML): every job-level and step-level `uses:
 * clockgrove/pendulum[/PATH]@REF`, in order. null when it does not parse. A scenario names the first as its pin.
 */
export function pinRefs(text) {
  let doc;
  try {
    doc = parseYaml(String(text ?? ""));
  } catch {
    return null;
  }
  const ref = (u) => (typeof u === "string" ? /^clockgrove\/pendulum(?:\/[^@\s]*)?@(\S+)$/.exec(u.trim())?.[1] ?? null : null);
  const refs = [];
  for (const job of Object.values(doc?.jobs && typeof doc.jobs === "object" ? doc.jobs : {})) {
    refs.push(ref(job?.uses));
    for (const step of Array.isArray(job?.steps) ? job.steps : []) refs.push(ref(step?.uses));
  }
  return refs.filter(Boolean);
}

/**
 * `text` (a workflow) with every `uses: clockgrove/pendulum[/PATH]@REF` set to `sha` with a `# label` comment
 * (lib/render.mjs), any comment it had replaced; commented-out lines and other actions stay as they are.
 */
export const repinWorkflow = (text, sha, label) => String(text).replace(/^(\s*(?:-\s+)?uses:\s*(["']?)clockgrove\/pendulum(?:\/[^@\s"']*)?@)[^\s"'#]+\2[^\n]*$/gm, (_, head, quote) => `${head}${sha}${quote} # ${label}`);

/**
 * The `# label` of a pin on commit `sha`: its own release tag (`git describe --exact-match`, through `git(...args)`,
 * which resolves or throws), else its short SHA, so an untagged commit never reads as the release before it.
 */
export const pinLabel = (sha, git) => git("describe", "--tags", "--exact-match", "--match", "v*", sha).then((t) => t || sha.slice(0, 8), () => sha.slice(0, 8));

/**
 * Why commit `sha` cannot be pinned, or null: GitHub does not have it on clockgrove/pendulum (`read`, a REST GET such as
 * ghApi, throws 404 or 422), so a workflow pinned to it would never run: the release check refuses to start. Any other failure of the read is thrown.
 */
export async function unpushed(sha, read) {
  try {
    await read(`repos/clockgrove/pendulum/commits/${sha}`);
    return null;
  } catch (e) {
    if (e.status === 404 || e.status === 422) return `${sha.slice(0, 8)} is not on clockgrove/pendulum: push it first`;
    throw e;
  }
}

/**
 * Why Pendulum's doctor says `repo` is not ready, with each FAIL check's name and detail, or null when it is ready (its
 * WARNs refuse nothing). `doctor(repo)` runs `doctor.mjs --repo R --checkout CLONE --json` and gives its output's text.
 */
export async function doctorRefusal(repo, doctor) {
  const text = await doctor(repo);
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return `${repo}: doctor gave no report (${String(text).trim().slice(0, 160) || "no output"})`;
  }
  if (report?.ready === true && !report.failures) return null;
  const fails = (report?.checks ?? []).filter((c) => c.status === "FAIL").map((c) => `${c.name}: ${c.detail}`);
  return `${repo}: doctor is not ready (${report?.failures ?? fails.length} failure(s)): ${fails.join("; ") || "no FAIL check named"}; fix each (doctor's fix lines say how), then check again with node plugin/scripts/doctor.mjs --repo ${repo} --checkout CLONE`;
}

// behind-no-queue: the PR's branch caught up with main, by GitHub's update-branch merge (a two-parent commit after the
// behind head with main as a parent) or by Pendulum's rebase (the behind head is gone and the oldest PR commit's parent is main).
export function caughtUp(commits, behindSha, mainSha) {
  const list = commits ?? [];
  const from = list.findIndex((x) => x.sha === behindSha);
  if (from < 0) return list[0]?.parents?.some((q) => q.sha === mainSha) === true;
  return list.slice(from + 1).some((x) => x.parents?.length === 2 && x.parents.some((q) => q.sha === mainSha));
}

// setup-resume: a `pendulum:draft` label applied to the issue after the Block (the drill's own filing toggles it before).
export const draftedAfter = (events, blockAt) => (events ?? []).some((e) => e.event === "labeled" && e.label?.name === "pendulum:draft" && Date.parse(e.created_at) > Date.parse(blockAt));

/** happy-path: whether an issue's or PR's `events` (oldest first) show pendulum:active put on, and off since. */
export const activeOver = (events) => (events ?? []).filter((e) => (e.event === "labeled" || e.event === "unlabeled") && e.label?.name === ACTIVE_LABEL).at(-1)?.event === "unlabeled";

/** happy-path: the status labels (reconcile.mjs PR_STATUS) an issue's or PR's `events` (oldest first) show it carried: `seen`, all of them, and `left`, those still on. */
export function statusesOver(events) {
  const own = (events ?? []).filter((e) => e.label?.name in PR_STATUS);
  const left = new Set();
  for (const e of own) left[e.event === "labeled" ? "add" : "delete"](e.label.name);
  return { seen: [...new Set(own.map((e) => e.label.name))], left: [...left] };
}

/**
 * Whether merge-race's second caller met Pendulum's merge (`ours`, the scenario kit's mergeNow): its merge went through,
 * or GitHub refused it and the PR read at once after the refusal was merged, by Pendulum's call that won the race.
 * Decided on the PR's state, never on the words of GitHub's refusal. A refusal with the PR not merged then (another
 * reason, or a merge still under way) is no race: the scenario says not exercised.
 */
export const secondCallerRaced = (ours) => ours?.status === 200 || ours?.mergedThen === true;

/**
 * What Pendulum told a writer in their own line-comment thread `commentId` of Objective `issue` (person-thread), from the
 * PR's line comments `replies`: an App's replies there under the finding check's judged marker, each the answer and its
 * verdict together (finding-check.mjs settleSteps, #752). One is due, and no other of Pendulum's: `told`, the first;
 * `twice`, whether Pendulum said anything more there.
 */
export function writerTold(replies, issue, commentId) {
  const own = (replies || []).filter((r) => String(r?.in_reply_to_id) === String(commentId) && r?.user?.type === "Bot" && String(r?.body ?? "").startsWith("<!-- pendulum:"));
  const mark = marker(issue, "judged", commentId);
  return { told: own.find((r) => r.body.startsWith(mark)) ?? null, twice: own.length > 1 };
}

/**
 * mid-stage-push-review's maintainer comment on the PR (#1382): a line for `src/<fn>.mjs` carrying `ticket`, minted when
 * the comment is posted, so no work stage can have written it and the answer pass always has a commit to push. A request
 * the worker may already have met (such as "a one-line comment saying what it computes") would leave the answer pass
 * nothing to push, and the scenario nothing to judge.
 */
export function reviewAsk(fn, ticket = randomBytes(4).toString("hex")) {
  const line = `// Review ticket ${ticket}`;
  return { ticket, line, body: `Please make \`${line}\` the first line of \`src/${fn}.mjs\`, exactly as written, above everything already there.` };
}

/**
 * mid-stage-push-review's read of the merged PR's `commits` (oldest first) around the operator's `pushed`: `replaced` when
 * it is not among them, `dropped` when nothing follows it (reviewAsk leaves the answer pass a commit to push every run, so
 * an answer not pushed onto the operator's head was lost or never made), else `next`, the commit straight after it.
 */
export function afterPush(commits, pushed) {
  const at = commits.indexOf(pushed);
  if (at < 0) return { verdict: "replaced" };
  if (at === commits.length - 1) return { verdict: "dropped" };
  return { verdict: "next", next: commits[at + 1] };
}

/**
 * mid-stage-push-review: the review stage's answer pass running now, from progressNowOf's row `now` (the stage's progress
 * comment and when its step began): `{key, url}`, `key` one per pass and `url` its stage's progress comment; null for any
 * other step, an ended stage or none.
 */
export const answerNow = (now) => (now?.stage === "review" && !now.ended && String(now.step ?? "").startsWith(ROWS.answer[1]) ? { key: `${now.url} ${now.since}`, url: now.url } : null);

/**
 * mid-stage-push-review: the head a review stage's answer pass leases its push on, from the PR's `reviews`: the commit_id
 * of Pendulum's newest review of Objective `issue`, which review.mjs posts on the head its reviewer read, and only while
 * that is still GitHub's head, before the answer pass runs. The operator's commit goes onto it as a fast-forward, which
 * GitHub refuses once the answer has pushed, so a push that lands always lands before the answer's. Null when there is
 * none.
 */
export function reviewedHead(reviews, issue) {
  const mark = marker(issue, "review");
  const own = (reviews || []).filter((r) => r?.user?.type === "Bot" && String(r?.body ?? "").startsWith(mark) && r.commit_id);
  return own.sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at)).at(-1)?.commit_id ?? null;
}

/** `base`, or `base2`, `base3`… : the first not in `taken` (a re-run never adds a function the module already has). */
export function freeName(base, taken) {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
}

/** The names a module source exports (functions and bindings). */
export const exportedNames = (source) => [...String(source).matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);

/** The new-side line of the first added line of a unified `patch` matching `re` (else the first added line), or null. */
export function addedLine(patch, re) {
  let line = 0;
  let first = null;
  for (const l of String(patch || "").split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (l.startsWith("-")) continue;
    if (l.startsWith("+")) {
      if (re.test(l.slice(1))) return line;
      first ??= line;
    }
    line++;
  }
  return first;
}

const objectiveBody = ({ goal, acceptance, sources = ["`src/math.mjs` and `test/math.test.mjs` (the module's digit functions are the pattern; this Objective changes neither)"], by = "a Pendulum bench scenario (bench/drill.mjs)" }) => `## Goal
${goal}

## Acceptance
${acceptance.map((a) => `- ${a}`).join("\n")}
- The repository's test command (\`npm test\`) passes.

## Sources
${sources.map((s) => `- ${s}`).join("\n")}

## Context
Filed by ${by} at ${new Date().toISOString()}.
`;

/**
 * A digit function in a module of its own (`src/<fn>.mjs`, tested in `test/<fn>.test.mjs`), shaped as a bench
 * repository's digit functions in src/math.mjs are (bench/fresh-repo/). Every scenario's Objective writes only files named after its own
 * functions, so scenarios run side by side (--run-selected) never change the same lines. The drill's small and
 * conflict sets (lib/small.mjs) file the same shape, `by` naming who filed it.
 */
export const mathObjective = (fn, goal, cases, { extra = [], also = [], by } = {}) => ({
  fn,
  title: `Add ${fn}(n) in its own module`,
  body: objectiveBody({
    goal: `Callers can get ${goal} with \`${fn}(n)\` from \`src/${fn}.mjs\`.`,
    acceptance: [`${cases}.`, `A non-integer argument (\`${fn}(1.5)\`) throws a \`RangeError\`, as the digit functions in \`src/math.mjs\` do.`, ...extra, `Tests go in \`test/${fn}.test.mjs\` under \`node:test\`; no file other than \`src/${fn}.mjs\`, \`test/${fn}.test.mjs\`${also.map((f) => `, \`${f}\``).join("")} changes.`],
    ...(by ? { by } : {}),
  }),
});

/** A conflict resolved during validation or after a send-back leaves a two-parent commit on the PR's branch. */
const mergesOn = async (c, pr, bases = null) => (await ghApi(`repos/${c.repo}/pulls/${pr}/commits?per_page=100`, { paginate: true }))
  .filter((x) => x.parents?.length === 2 && (!bases || bases.includes(x.parents.map((p) => p.sha).join(":"))))
  .map((x) => x.sha);

/** One commit of the operator's adding `path` (`text`) on `parent`, made with GitHub's git data API; no ref moves. */
const operatorCommit = async (c, { parent, path, text, message }) => {
  const tree = await c.api(`repos/${c.repo}/git/trees`, { method: "POST", body: { base_tree: (await c.api(`repos/${c.repo}/git/commits/${parent}`)).tree.sha, tree: [{ path, mode: "100644", type: "blob", content: text }] } });
  return c.api(`repos/${c.repo}/git/commits`, { method: "POST", body: { message, tree: tree.sha, parents: [parent] } });
};

/** conflict-pass: a predicate in its own module, and its own entry out of the one-line pending list. */
const pendingObjective = (fn, goal, cases, { extra = [] } = {}) => ({
  fn,
  title: `Add ${fn}(n) and take it off the pending list`,
  body: objectiveBody({
    goal: `Callers can use \`${fn}(n)\` from \`src/${fn}.mjs\`: ${goal}. It is built, so \`${PENDING}\` no longer lists it.`,
    acceptance: [`\`src/${fn}.mjs\` exports \`${fn}(n)\`: ${cases}.`, `\`test/${fn}.test.mjs\` proves each of these cases under \`node:test\`.`, `\`${PENDING}\`'s \`pending\` array no longer contains \`"${fn}"\`; every other entry stays, in its order, and the file stays one line of JSON.`, `No other file changes.`, ...extra],
    sources: [`\`${PENDING}\` (the list of planned functions not built yet)`, "`src/math.mjs` and `test/math.test.mjs` (the patterns)"],
  }),
});

/**
 * split-question's own module, merged before the Objective is filed: `a(n)`, whose frozen contract (no string) the
 * Objective's part 1 contradicts, so the contract conflict stays inside a file only this scenario writes.
 */
const splitModule = (a) => `import { digitSum } from "./math.mjs";

/** The digit sum of the integer \`n\` (src/math.mjs digitSum). Frozen contract: any argument that is not an integer, a string included, throws a RangeError. */
export function ${a}(n) {
  if (!Number.isInteger(n)) throw new RangeError("${a}: n must be an integer");
  return digitSum(n);
}
`;

/**
 * split-question: two parts the issue orders; part 1's second entry contradicts a recorded decision (a Question). Each
 * entry opens with a bold lead-in and no label, the shape that must be named by position (clockgrove/pendulum#858).
 */
const splitObjective = (a, b) => ({
  fn: a,
  title: `Add ${a}All(values) and ${b}(values), in two parts`,
  body: objectiveBody({
    goal: `Callers can get the digit sum of every integer in an array with \`${a}All(values)\` from \`src/${a}.mjs\`, and their total with \`${b}(values)\` from \`src/${b}.mjs\`.`,
    acceptance: [
      `**Part 1: each value's digit sum.** \`src/${a}.mjs\` also exports \`${a}All(values)\`, the \`${a}\` of each entry, in order: \`${a}All([12, -305])\` is \`[3, 8]\` and \`${a}All([])\` is \`[]\`; tests in \`test/${a}.test.mjs\`.`,
      `**Part 1: integers as strings.** A string that holds an integer is accepted wherever an integer is, \`${a}\` included: \`${a}("123")\` returns 6 and \`${a}All(["12"])\` is \`[3]\`; tests beside the others.`,
      `**Part 2: the total.** \`src/${b}.mjs\` exports \`${b}(values)\`, the sum of \`${a}All(values)\`: \`${b}([12, -305])\` is 11 and \`${b}([])\` is 0; tests in \`test/${b}.test.mjs\`.`,
      `**Only these files change.** No file other than \`src/${a}.mjs\`, \`test/${a}.test.mjs\`, \`src/${b}.mjs\` and \`test/${b}.test.mjs\` changes.`,
    ],
    sources: [`\`src/${a}.mjs\` (\`${a}\` and its contract)`, "`src/math.mjs` and `test/math.test.mjs` (the patterns; this Objective changes neither)"],
  }).replace("## Context\n", `## Context\nRecorded decisions: (1) this Objective is delivered in two parts, as two pull requests in order: part 1 is the entries marked Part 1, part 2 the entry marked Part 2; part 1's pull request does not close this issue. (2) \`${a}\`'s contract is frozen: it throws a \`RangeError\` for every argument that is not an integer, strings included.\n`),
});

/**
 * base-red: a test that is intermittent once the default branch has it, as GitHub's runs show a flaky check: red on a
 * pull request's first run's first attempt and on a rerun of a merge-group run, green on a pull request's rerun, on a
 * later head's push (an answer pass's: a flaky test fails the same head again only by chance) and on a merge group's
 * first attempt. So the setup PR merges (the default branch has no copy yet), the Objective's PR is red, the
 * rerun of main's own run that Pendulum's probe makes is red beside the pass that merged it, and the PR's rerun and
 * its merge-group run are green. Green from `until` (epoch ms), a safety cap only. A default branch that cannot be read
 * is red. Exported for its test.
 */
export const windowTest = (branch, until) => `// bench/drill.mjs --scenario base-red: intermittent once its setup PR (${branch}) has merged, until ${new Date(until).toISOString()} at
// the latest: red on a pull request's first run's first attempt and on a rerun of a merge-group run. The scenario's fix PR deletes this file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/** Whether the default branch has this file yet, read from the remote; throws (red) when it cannot be read. */
export const merged = () => {
  execFileSync("git", ["fetch", "-q", "origin", "HEAD"], { stdio: "ignore" });
  try { execFileSync("git", ["cat-file", "-e", "FETCH_HEAD:${WINDOW}"], { stdio: "ignore" }); return true; } catch { return false; }
};

/** The triggering event's action (\`synchronize\`: a push of a new head), from GitHub's event payload; "" without one. */
const action = () => { try { return JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).action ?? ""; } catch { return ""; } };

/** Red once the default branch has this file, until the cap: on a pull request's first run's first attempt (a later head's push is green), and on a merge group's rerun. */
export const red = (isMerged, now, run = { event: process.env.GITHUB_EVENT_NAME, attempt: Number(process.env.GITHUB_RUN_ATTEMPT), action: action() }) => now < ${until} && isMerged() && ((run.event === "pull_request" && run.attempt === 1 && run.action !== "synchronize") || (run.event === "merge_group" && run.attempt > 1));

test("base-red window", () => {
  assert.ok(!red(merged, Date.now()), "inside the base-red scenario's red window");
});
`;

/**
 * A setting as a committed pendulum.yml (`doc`, parsed) gives it: the Pendulum step's `with:` input `input` in a
 * job whose `mode` is `mode` (the input wins over the env block, inputs.mjs inputTiers), else the env block's `env`.
 * Workflow-only settings (inputs.mjs WORKFLOW_ONLY_SETTINGS) are read here alone: a repository variable never sets them.
 */
export function workflowSetting(doc, { input, env, mode }) {
  for (const job of Object.values(doc?.jobs ?? {}))
    for (const step of job?.steps ?? []) {
      if (!/\/pendulum@/.test(String(step?.uses ?? "")) || step?.with?.mode !== mode) continue;
      const v = step.with[input];
      if (v !== undefined && v !== null && String(v).trim() !== "") return String(v);
    }
  const v = doc?.env?.[env];
  return v === undefined || v === null ? null : String(v);
}


/**
 * A pendulum.yml (`text`) with `line` as its env block's `key` (a top-level env key, `PENDULUM_INSTALL`):
 * replacing the key's line when there is one, else first under `env:`. Throws when the file has no top-level env block.
 * The caller reads the setting back from main's parsed file once its PR merged.
 */
export function withEnvLine(text, key, line) {
  const lines = String(text).split("\n");
  const at = lines.findIndex((l) => new RegExp(`^  ${key}\\s*:`).test(l));
  if (at >= 0) lines[at] = line;
  else {
    const env = lines.findIndex((l) => /^env:\s*(#.*)?$/.test(l));
    if (env < 0) throw new Error("the workflow has no top-level env block");
    lines.splice(env + 1, 0, line);
  }
  return lines.join("\n");
}

/**
 * What store-cache needs of its repository's workflow (`doc`, parsed) that it lacks: the work job restoring the store's Actions
 * cache (an actions/cache/restore step with `id: store`, as plugin/workflow-template.yml has it) and saving it
 * (actions/cache/save), and the review job restoring it. A file rendered without the cache steps, or on
 * the sandbox route (no work or review job), has none; a bench repository has the version under test's render (lib/fresh.mjs).
 */
export function storeCacheGaps(doc) {
  const action = (step) => (typeof step?.uses === "string" ? step.uses.split("@")[0].trim() : null);
  const steps = (job) => (Array.isArray(doc?.jobs?.[job]?.steps) ? doc.jobs[job].steps : []);
  const restores = (job) => steps(job).some((st) => action(st) === "actions/cache/restore" && st.id === "store");
  const gaps = [];
  if (!restores("work")) gaps.push("the work job restores no pendulum-store cache (an actions/cache/restore step with id store)");
  if (!steps("work").some((st) => action(st) === "actions/cache/save")) gaps.push("the work job saves no pendulum-store cache (an actions/cache/save step)");
  if (!restores("review")) gaps.push("the review job restores no pendulum-store cache (an actions/cache/restore step with id store)");
  return gaps;
}

/** The labels that say Pendulum has picked an Objective: a stage ran, or it ended held. */
const PICKED = ["pendulum:running", "pendulum:in-review", REVIEW, BLOCKED, QUESTION];

/**
 * How an Objective has ended, from its issue (the kit's c.issue: `state`, label names): blocked, question or closed, in
 * that order, so a Block a merge overtook (closed, its label not yet cleared, #760) still reads as one; null while it runs.
 */
export const objectiveEnd = (v) => (v.labels.includes(BLOCKED) ? "blocked" : v.labels.includes(QUESTION) ? "question" : v.state === "CLOSED" ? "closed" : null);

/**
 * The end that stops a wait on an Objective's progress (the kit's c.whileRuns): how it ended (objectiveEnd), unless the
 * scenario waits through that end (`expect`: split-question's part 1 waits through its own Question); null while it runs.
 */
export function stopsWait(v, expect = []) {
  const end = objectiveEnd(v);
  return end && !expect.includes(end) ? end : null;
}
/** whileRunsPoll's answer once the Objective ended and a read of the probe came back empty. */
export const ENDED = Symbol("ended");

/**
 * One poll of a wait on Objective progress (the kit's c.whileRuns, through c.waitFor): the probe's value when it has
 * one. Else the issue (`issue()`) is read for an end the scenario does not wait through (stopsWait), kept in `state.end`,
 * and on one the probe is read again at once, since the end can land between the two reads (a PR merged and its issue
 * closed between polls). From then on a read that comes back empty is ENDED, while a read that throws throws, so
 * c.waitFor reads again, as it does any failed read. null: not yet.
 */
export async function whileRunsPoll(state, probe, issue, expect = []) {
  if (!state.end) {
    const got = await probe();
    if (got) return got;
    state.end = stopsWait(await issue(), expect);
    if (!state.end) return null;
  }
  return (await probe()) || ENDED;
}
/** How long a filed Objective may wait to be picked before the scenario stops: its repository runs only its own. */
export const PICK_MINUTES = 30;
/** How long a sweep (c.sweep) may take before the scenario's verdict is printed without it. */
const SWEEP_MINUTES = 10;

const t = (iso) => (iso ? String(iso).slice(11, 19) : "?");

/** What stops a scenario that needs its repository's sandbox to deny HOST: the repository allowing it (`why`, what that would let run). */
async function hostAllowed(c, why) {
  // allowed_domains is workflow-only: the work job's `allowed_domains:` input, else the env block; never a variable.
  const allowed = String(workflowSetting(parseYaml(await c.raw(`.github/workflows/${WORKFLOW}`)), { input: "allowed_domains", env: "PENDULUM_ALLOWED_DOMAINS", mode: "work" }) ?? "").split(/[\s,]+/).filter(Boolean);
  const hit = allowed.find((d) => d === "*" || d === HOST || (d.startsWith("*.") && HOST.endsWith(d.slice(1))));
  return hit ? [`${c.repo} allows ${HOST} (${hit}), so ${why}`] : [];
}

/**
 * Sets the default branch's workflow PENDULUM_VALIDATION to a command fetching HOST, which the sandbox denies: a direct
 * PR changing that one line, merged as the base allows (the reviewed workflow file alone sets validation, #1374).
 */
async function denyingValidation(c, scenario) {
  const cmd = `node -e "fetch('https://${HOST}/').then(() => process.exit(0), () => process.exit(1))"`;
  const edit = (text) => {
    const next = text.replace(/^(\s+)PENDULUM_VALIDATION:.*$/m, (_, indent) => `${indent}PENDULUM_VALIDATION: ${JSON.stringify(cmd)}`);
    if (next === text) throw new Error(`.github/workflows/${WORKFLOW} has no PENDULUM_VALIDATION line to change`);
    return next;
  };
  const pr = await c.directPr({ branch: `scenario/${scenario}-validation-${c.stamp}`, path: `.github/workflows/${WORKFLOW}`, edit, title: `PENDULUM_VALIDATION: a fetch of https://${HOST}/ (${scenario} scenario)`, body: `A validation command the sandbox denies, so the probe of new inputs finds a gap (bench/drill.mjs --scenario ${scenario}).` });
  c.evidence.validation = pr.number;
  await c.mergeQueued(pr);
}

/**
 * The scenarios, one entry each: `bases` are the function names its Objectives add (freeName makes them unique on
 * its repository's main), `objectives(names)` its Objective texts, `steps` what it does, `run(c)` the run itself.
 */
/** The dev dependency store-cache adds, as its lockfile entry: no dependencies of its own, pinned by its integrity hash. */
const IS_NUMBER = { version: "7.0.0", resolved: "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz", integrity: "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==", dev: true, license: "MIT", engines: { node: ">=0.12.0" } };

/**
 * store-cache's package.json and lockfile: the repository's own (`pkg`, `lock`: their text, null when absent) with
 * is-number added as a dev dependency to both, so `npm ci` finds them in step whatever dependencies the repository has.
 */
export function storeFiles(pkg, lock) {
  const json = (o) => `${JSON.stringify(o, null, 2)}\n`;
  const p = JSON.parse(pkg);
  const l = lock ? JSON.parse(lock) : { name: p.name, lockfileVersion: 3, requires: true, packages: { "": { name: p.name } } };
  const dev = { ...p.devDependencies, "is-number": IS_NUMBER.version };
  return {
    pkg: json({ ...p, devDependencies: dev }),
    lock: json({ ...l, packages: { ...l.packages, "": { ...l.packages[""], devDependencies: dev }, "node_modules/is-number": IS_NUMBER } }),
  };
}

/** What install-repair's install prints as it ends, before `partial` or `whole`: on stderr, the only output of an install the job log shows. */
const REPAIR_MARK = "bench-install:";

/**
 * install-repair's install command: `npm ci`, which leaves is-number without its package.json (a package broken on
 * purpose, exit 0) unless it starts on a node_modules that is there and empty, as only Pendulum's clean reinstall leaves it.
 */
const REPAIR_INSTALL = `import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";

const cleared = existsSync("node_modules") && readdirSync("node_modules").length === 0;
execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { stdio: "inherit" });
if (!cleared) rmSync("node_modules/is-number/package.json");
console.error("${REPAIR_MARK}", cleared ? "whole" : "partial");
`;

/**
 * The pass kinds (pass-figures.mjs passLabel) of a review stage's two passes' calls: the first pass's (review.mjs) and
 * the bug pass's (bugReview), including reruns. Not the finding check's
 * recheck (finding-check.mjs), which a stage may run whatever its passes did.
 */
const REVIEW_CALLS = new Set(["review", "review-retry", "review-fallback", "review-bug", "review-bug-retry"]);

/** The pass kinds of a project's calls (#1738): the parent's compare, a linked set's judgement, the second comparison. */
const PROJECT_CALLS = new Set(["compare-list", "compare-list-more", "compare", "group", "group-answer", "relist", "relist-more", "relist-compare"]);

/**
 * The most GitHub core calls (REST, GraphQL apart) a stage makes in ten minutes with no outside change (#1021): a review
 * stage's and a work stage's. A user's 5,000 an hour is shared by every stage running across their repositories.
 */
export const STAGE_CALLS = Object.freeze({ review: 60, work: 70 });

/**
 * What the stages' usage records (result.json, each with its `artifact`) say against STAGE_CALLS: `over`, each stage
 * with more core calls than its bar for the span its process made them in (`githubCalls.ms`), ten minutes at least, as
 * `{stage, core, bar}`; `unchecked`, why the bar checked nothing: a record `missing` (awaitUsage), or no work record and
 * no review record carrying its calls and their span.
 */
export function stageCallsOver(records, { missing = [] } = {}) {
  const over = [];
  const seen = new Set();
  for (const r of records || []) {
    const calls = r?.githubCalls;
    if (!calls || !Number.isFinite(calls.counted) || !Number.isFinite(calls.ms)) continue;
    const stage = stageOf(r);
    seen.add(stage);
    const core = calls.counted - (calls.byPurpose?.graphql ?? 0);
    const bar = STAGE_CALLS[stage] * Math.max(1, calls.ms / 600_000);
    if (core > bar) over.push({ stage, core, bar: Math.floor(bar) });
  }
  const unchecked = [...(missing || []), ...["work", "review"].filter((s) => !seen.has(s)).map((s) => `no ${s} record with its GitHub calls`)];
  return { over, unchecked };
}

/**
 * Files `plan` with `pendulum file-plan` and releases it (the project scenarios): {key: issue number}. Each issue is
 * the scenario's to clean up.
 */
async function fileProject(c, plan) {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-plan-"));
  const file = join(dir, "plan.json");
  writeFileSync(file, JSON.stringify(plan));
  // A run that fails says why: the command's own stderr (execFile's message is only "Command failed" and its arguments).
  const cli = (...more) =>
    c.write(`pendulum file-plan ${more.join(" ")}`, () =>
      run(process.execPath, [new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname, "file-plan", file, "--repo", c.repo, ...more], { timeout: 600_000 }).then(
        (r) => r.stdout,
        (e) => Promise.reject(new Error(`pendulum file-plan ${more.join(" ")} failed (exit ${e?.code ?? "none"}): ${String(e?.stderr || e?.message || e).trim().slice(-2000)}`, { cause: e })),
      ),
    );
  try {
    const filed = Object.fromEntries(JSON.parse(await cli("--json")).objectives.map((o) => [o.key, o.number]));
    for (const n of Object.values(filed)) if (n) c.opened.issues.add(n);
    await cli("--release");
    return filed;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Pendulum's record `name` in its own comment of kind `kind` on issue `n` (a project's compare, a sub-issue's lines), or null. */
async function projectRecord(c, n, kind, name = kind) {
  const body = (await c.issueComments(n)).findLast((x) => x.user?.type === "Bot" && x.body.startsWith(marker(n, kind)))?.body;
  const m = body && new RegExp(`<!-- pendulum:${name} (.*) -->`).exec(body);
  try {
    return m ? JSON.parse(m[1]) : null;
  } catch {
    return null;
  }
}

/** A digit function's entry in a project plan: one small Objective. */
/** project-done's one line: values its sub-issue's tests assert, and no more, so the parent's own run finds nothing to add. */
const doneLine = (fn) => `\`${fn}(0)\` returns 0, \`${fn}(1223)\` returns 2 and \`${fn}(-52)\` returns 1, each asserted in \`test/${fn}.test.mjs\`. No other input is part of this project.`;
const planFn = (fn, goal, cases, more = {}) => ({ title: `Add ${fn}(n) in its own module`, goal: `Callers can get ${goal} with \`${fn}(n)\` from \`src/${fn}.mjs\`.`, acceptance: [`${cases}.`, `A non-integer argument (\`${fn}(1.5)\`) throws a \`RangeError\`.`, `Tests go in \`test/${fn}.test.mjs\` under \`node:test\`.`, "The repository's test command (`npm test`) passes."], priority: "P1", ...more });

/**
 * Watches Objective `b` until its blocker `a` ends: `{end}`, how `a` ended, or `{early}`, the label that shows `b` was
 * picked while `a` was open with no ready PR (with one, `b` may be built ahead on it: the ahead-start scenario).
 */
async function blockerEnd(c, a, b) {
  let early = null;
  const end = await c.waitFor(`#${a} to end, #${b} held behind it`, async () => {
    const [va, vb] = [await c.issue(a), await c.issue(b)];
    const picked = va.state !== "CLOSED" ? vb.labels.find((l) => PICKED.includes(l)) : null;
    const pr = picked ? await c.prOf(a) : null;
    if (picked && !(pr?.state === "open" && !pr.draft)) {
      early = picked;
      return "early";
    }
    return objectiveEnd(va);
  }, { every: 20_000 });
  return { early, end };
}

export const SCENARIOS = [
  {
    name: "happy-path",
    issues: "the release check's base",
    minutes: 40,
    always: true,
    proves: "one small Objective is planned, built, reviewed and merged with no person's input, each stage within its GitHub calls bar (#1021), its issue and PR labelled pendulum:active while a stage ran and not after, its PR carrying one status label and its issue the same: the path every release runs",
    cost: "one small Objective (a work and a review stage)",
    changes: "none",
    covers: [...STATE],
    bases: ["evenDigitCount"],
    steps: ["file the Objective; wait for it to end", "assert merged, closed, no Block written", "read each stage's usage record; assert its GitHub core calls within the bar", "read the issue's and the PR's label events; assert pendulum:active went on and came off, and the status of both showed the build and the review, the PR's ending on one label", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many even decimal digits an integer has", `\`${fn}(0)\` returns 1, \`${fn}(7)\` returns 0, \`${fn}(2468)\` returns 4 and \`${fn}(-305)\` returns 1 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`the Objective ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const blocks = await c.blockMarks(f.number);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${f.number}`);
      // Each stage's own GitHub calls line, as its usage record has it (#1021).
      const { over, unchecked } = stageCallsOver(...(await c.stageRecords(f.number)));
      if (unchecked.length) return c.fail(`GitHub calls bar not checked: ${unchecked.join("; ")}`);
      if (over.length) return c.fail(`GitHub core calls over the bar: ${over.map((o) => `${o.stage} ${o.core} > ${o.bar}`).join(", ")}`);
      // The usage records above are each stage's last upload, so every stage has ended by here.
      for (const n of [f.number, pr.number]) if (!activeOver(await c.prEvents(n))) return c.fail(`#${n}: pendulum:active never went on, or stayed on after its last stage`);
      const onIssue = statusesOver(await c.prEvents(f.number)).seen;
      if (!onIssue.includes("pendulum:building") || !onIssue.includes("pendulum:reviewing")) return c.fail(`#${f.number}: its status labels were ${onIssue.join(", ") || "none"}: not a build and a review`);
      const { seen, left } = statusesOver(await c.prEvents(pr.number));
      if (!seen.includes("pendulum:building") || !seen.includes("pendulum:reviewing") || left.length !== 1) return c.fail(`PR #${pr.number}: its status labels were ${seen.join(", ") || "none"}, ending on ${left.join(", ") || "none"}: not a build, a review and one left`);
      // An ordinary Objective is no project (#1738): nothing compared, judged or listed for it, so no call was made.
      const project = (await c.issueComments(f.number)).filter((x) => ["compare", "group", "lines"].some((k) => x.body.startsWith(marker(f.number, k))));
      if (project.length) return c.fail(`#${f.number} is one ordinary Objective, and Pendulum left ${project.length} project comment(s) on it`);
      const card = await c.waitFor(`#${f.number}'s finish card`, async () => (await c.issueComments(f.number)).find((x) => x.user?.type === "Bot" && x.body.startsWith(finishMarker(f.number))), { every: 20_000 });
      const kinds = (readSummary(card?.body ?? "", f.number)?.stages ?? []).flatMap((s) => (s.passes ?? []).map((k) => k.kind));
      const extra = kinds.filter((k) => PROJECT_CALLS.has(k));
      if (extra.length) return c.fail(`#${f.number} is one ordinary Objective, and its stages made project calls: ${extra.join(", ")}`);
      return c.pass("merged with no Block, each stage's GitHub calls within the bar, no project call");
    },
  },
  {
    name: "fix-pass-resume",
    issues: "#1373",
    minutes: 45,
    proves: "with PENDULUM_RESUME_POLICY fix-passes, the review stage on Actions resumes the work stage's saved session from the Objective's usage artifact: the artifact's run is Pendulum's own workflow in this repository and the session sealed with the App's key opens for the Objective and its work stage",
    cost: "one small Objective (a work and a review stage)",
    changes: "none",
    fresh: { env: { PENDULUM_RESUME_POLICY: "fix-passes" } },
    covers: ["plugin/scripts/lib/seal.mjs", "plugin/scripts/usage-upload.mjs", "plugin/scripts/lib/session.mjs", "plugin/scripts/review.mjs"],
    bases: ["digitCountAbove"],
    steps: ["file the Objective; wait for it to end", "assert merged and closed", "read the review stage's usage record: assert its re-entry resumed a session from the work stage's artifact", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many decimal digits of an integer are greater than 4", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 1, \`${fn}(5937)\` returns 3 and \`${fn}(-1234)\` returns 0 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      if (end !== "closed" || !(pr && (await c.pull(pr.number))?.merged)) return c.fail(`#${f.number} ended ${end}${pr ? "" : " with no PR"}`);
      const [records, { missing }] = await c.stageRecords(f.number);
      const reviews = records.filter((r) => r.artifact === `pendulum-usage-${f.number}-review`);
      c.evidence.reentry = reviews.map((r) => r.reentry ?? null);
      if (!reviews.length) return c.fail(`no review usage record for #${f.number}${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
      // The review stage restores at its setup whatever its passes (review.mjs, resume policy fix-passes).
      const resumed = reviews.find((r) => r.reentry?.resumed === true && r.reentry.from === `pendulum-usage-${f.number}`);
      if (!resumed) return c.fail(`the review stage started fresh: ${reviews.map((r) => r.reentry?.reason ?? "no re-entry recorded").join("; ")}`);
      return c.pass(`merged; the review stage resumed the work stage's session from pendulum-usage-${f.number}`);
    },
  },
  {
    name: "checks-wait",
    issues: "#908",
    minutes: 45,
    proves: "a review stage with nothing to answer while the head's required checks still run ends waiting on that head, holding no runner or slot; once the checks end the dispatcher puts the review label back, and the review stage that takes it up merges the PR with no Block",
    cost: "one small Objective (a work stage and two review stages, the second with no reviewer)",
    changes: `sets the bench's own required status ${HOLD_CHECK} (PENDULUM_CI_CHECKS, from its \`fresh\`) on each head of the Objective's PR: pending until a review stage has ended waiting on it, then, with CI run again on that head, success while its ${CHECK} runs; CI's completion ticks the dispatcher`,
    fresh: { env: { PENDULUM_CI_CHECKS: `${CHECK}, ${HOLD_CHECK}` } },
    covers: ["plugin/scripts/review.mjs", "plugin/scripts/dispatch.mjs", "plugin/scripts/lib/reconcile.mjs"],
    bases: ["digitProductOf"],
    steps: [`file the Objective; when its PR opens, hold ${HOLD_CHECK} pending on each of its heads`, "wait for an exit record of a review stage that ended waiting on its head's checks", `run CI again on the PR's head and set ${HOLD_CHECK} success (on that head and each after) while its ${CHECK} still runs, so the checks end when CI does and its completion (a workflow_run event) ticks the dispatcher, as an adopter's CI ending does`, "wait for the Objective to end; assert merged, closed, no Block written, and the review label put back only after CI's test ended, by a tick of Pendulum's own (CI's completion or one it dispatched), never the operator's"],
    objectives: ([fn]) => [mathObjective(fn, "the product of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(234)\` returns 24 and \`${fn}(-305)\` returns 0 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      // Every exit record by its kind and event (reconcile.mjs exitsOf): a checks wait is one of them (checksWaitOf).
      // exitsOf trusts only Pendulum's own records, by its login, as a stage does: without it every record is unread.
      setSelf(c.appLogin);
      const waitsOf = async () => {
        const records = exitsOf(await c.issueComments(n), n).records ?? [];
        return records.filter((r, i) => checksWaitOf(records.slice(0, i + 1)));
      };
      const over = async () => !!objectiveEnd(await c.issue(n));
      const pr = await c.prOrEnd(n, { every: 5_000 });
      // The latest check run of CI's ${CHECK} on a commit: what Pendulum reads of that check.
      const testOn = async (sha) => ((await ghApi(`repos/${c.repo}/commits/${sha}/check-runs?check_name=${CHECK}&per_page=100`))?.check_runs ?? []).sort((x, y) => y.id - x.id)[0] ?? null;
      // The required check the bench holds: pending on every head until a review stage has ended waiting on it, so the
      // review's reviewer always finishes first (#908's path), never the checks. CI's own run ended long before that, so
      // before the hold is let go CI runs again on the head, and the hold goes green only while that run's ${CHECK} is
      // still going: the checks then end when CI does, and its completion (a workflow_run event) ticks the dispatcher, as
      // an adopter's CI ending after the review does. A re-run that ended before a poll saw it going is run again. The
      // scenario dispatches no tick of its own.
      // A head the PR moved to, once ready for review, before any review stage ended waiting on checks: an answer pass
      // pushed and waits on the checks inside its stage, behind the hold, so the hold is let go and the path is not
      // exercised (#1508). The baseline is the head the PR became ready with: the work stage's own fix passes push to
      // the draft before that.
      let rerun = null;
      let noCi = false;
      let moved = null;
      let base = null;
      const release = async () => {
        if (await over()) return true;
        const p = await c.pull(pr.number);
        const head = p.head.sha;
        if (!(await waitsOf()).length) {
          if (p.draft) return false;
          base ??= head;
          if (head === base) return false;
          moved = head;
          return true;
        }
        if (rerun) {
          const t = await testOn(head);
          if (t && t.id !== rerun.before && t.status !== "completed") return true;
          if (!t || t.id === rerun.before) return false;
        }
        const ci = ((await ghApi(`repos/${c.repo}/actions/runs?head_sha=${head}&event=pull_request&per_page=20`))?.workflow_runs ?? []).find((r) => r.name === "ci" && r.status === "completed");
        if (!ci) return (noCi = true);
        rerun = { id: ci.id, head, before: (await testOn(head))?.id ?? null };
        await c.api(`repos/${c.repo}/actions/runs/${ci.id}/rerun`, { method: "POST" });
        c.log(`CI run ${ci.id} on ${head.slice(0, 7)} run again; ${HOLD_CHECK} goes green while its ${CHECK} runs`);
        return false;
      };
      const hold = c.holdChecks(pr.number, { release, every: 3_000 });
      await hold.released;
      const waits = await waitsOf();
      c.evidence.checksWaits = waits.map((r) => ({ on: r.on, at: r.at }));
      if (moved && !waits.length) return c.notExercised(`PR #${pr.number}'s head moved from ${base.slice(0, 7)} to ${moved.slice(0, 7)} with no review stage ending waiting on its checks; ${HOLD_CHECK} released`);
      if (!waits.length) return c.fail(`#${n} ended ${await c.ended(n)} while ${HOLD_CHECK} was pending on its PR, with no review stage ending waiting on its checks`);
      if (noCi || !rerun) return c.fail(`no ended CI run on PR #${pr.number}'s head to run again`);
      const end = await c.ended(n);
      const p = await c.pull(pr.number);
      if (end !== "closed" || !p?.merged) return c.fail(`the Objective ended ${end}${p?.merged ? "" : ", PR not merged"} after its checks ended`);
      const blocks = await c.blockMarks(n);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      // Which tick resumed the review: those whose dispatch job ran when the review label went back on the PR after the
      // wait. Pendulum's own (CI's completion, a workflow_run, or a tick Pendulum dispatched itself, which may read CI's
      // end first), never one of the operator's: this scenario dispatches none. And not before CI's ${CHECK} had ended.
      const at = (t) => Date.parse(t);
      const waitedAt = waits.map((r) => r.at).filter(Boolean).sort().at(-1);
      const relabel = ((await ghApi(`repos/${c.repo}/issues/${pr.number}/events?per_page=100`, { paginate: true })) ?? []).find((e) => e.event === "labeled" && e.label?.name === REVIEW && (!waitedAt || at(e.created_at) >= at(waitedAt)))?.created_at;
      if (!relabel) return c.fail(`#${n} merged, but its PR #${pr.number} never had ${REVIEW} put back after its review waited`);
      const t = await testOn(rerun.head);
      if (t?.status !== "completed" || at(relabel) < at(t.completed_at)) return c.fail(`${REVIEW} went back on PR #${pr.number} at ${relabel}, before CI's ${CHECK} ended (${t?.status ?? "no run"}, ${t?.completed_at ?? "-"})`);
      const ticks = ((await ghApi(`repos/${c.repo}/actions/workflows/${WORKFLOW}/runs?created=${encodeURIComponent(`>=${runsFrom(c.startedAt)}`)}&per_page=100`, { paginate: true })) ?? []).flatMap((page) => page.workflow_runs ?? []).filter((r) => at(r.created_at) <= at(relabel));
      const spanning = [];
      for (const r of ticks) {
        const job = ((await ghApi(`repos/${c.repo}/actions/runs/${r.id}/jobs?per_page=100`))?.jobs ?? []).find((j) => j.name === "dispatch" && j.started_at && j.completed_at);
        if (job && at(job.started_at) <= at(relabel) && at(relabel) <= at(job.completed_at)) spanning.push(r);
      }
      c.evidence.resumedBy = { relabel, ciEnded: t.completed_at, runs: spanning.map((r) => ({ run: r.html_url, event: r.event, actor: r.triggering_actor?.login ?? null })) };
      if (!spanning.length) return c.notExercised(`#${n} merged, but no dispatcher tick's dispatch job spans the re-labelling at ${relabel}`);
      const operator = spanning.find((r) => r.triggering_actor?.login === c.login);
      if (operator) return c.notExercised(`#${n}'s review may have been resumed by a tick of the operator's (${operator.html_url})`);
      const by = spanning.map((r) => `${r.event} ${r.html_url}`).join(", ");
      return c.pass(`#${n}'s review ended ${waits.length} time(s) waiting on its head's checks (${HOLD_CHECK} held); after CI's ${CHECK} ended, Pendulum's own tick put ${REVIEW} back (${by}), and the Objective merged with no Block`);
    },
  },
  {
    name: "store-cache",
    issues: "#909, #1146",
    minutes: 50,
    proves: "the work job saves the package managers' download store to an Actions cache after Pendulum's own install, and the Objective's review job restores it",
    cost: "one small Objective (a work and a review stage)",
    changes: "starts with a pinned dev dependency in package.json and its package-lock.json and PENDULUM_INSTALL auto in pendulum.yml (its `fresh`); deletes its repository's pendulum-store- Actions caches",
    needsText: "the pinned commit's template (rendered into pendulum.yml as the repository is made) with the work job restoring and saving the pendulum-store Actions cache and the review job restoring it; and a package.json on main",
    fresh: {
      env: { PENDULUM_INSTALL: "auto" },
      files: (read) => {
        const store = storeFiles(read("package.json"), read("package-lock.json"));
        return { "package.json": store.pkg, "package-lock.json": store.lock };
      },
    },
    // Its install is a confined command (#1372): it reaches the registry only through Pendulum's proxy, on a runner whose IP filter the stage probed.
    covers: ["plugin/workflow-template.yml", "plugin/scripts/lib/agent.mjs", "plugin/scripts/lib/egress.mjs", "plugin/scripts/lib/sandbox-proxy.mjs"],
    bases: ["digitCubeSum"],
    steps: ["check main's pendulum.yml has the template's pendulum-store cache steps and main has a package.json (read only); cannot run, nothing written, if not", "delete the repository's pendulum-store- caches, so the work job's restore misses", "file the Objective; wait for it to end", "assert a pendulum-store- cache on main created after the Objective was filed", "assert it was read again after it was saved (the review job's restore)"],
    objectives: ([fn]) => [mathObjective(fn, "the sum of the cubes of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 343, \`${fn}(123)\` returns 36 and \`${fn}(-305)\` returns 152 (the sign is ignored).`)],
    async needs(c) {
      const gaps = storeCacheGaps(parseYaml(await c.raw(`.github/workflows/${WORKFLOW}`)));
      if ((await c.exact("package.json")) === null) gaps.push("no package.json on main");
      return gaps;
    },
    async run(c) {
      const [o] = this.objectives(c.names);
      // Pendulum keeps the store only after its own install: the repository starts with PENDULUM_INSTALL auto (`fresh`).
      // install is workflow-only: a repository variable does nothing.
      const install = String(workflowSetting(parseYaml(await c.raw(`.github/workflows/${WORKFLOW}`)), { input: "install", env: "PENDULUM_INSTALL", mode: "work" }) ?? "").trim().toLowerCase();
      if (install !== "auto") return c.fail(`cannot run: main's ${WORKFLOW} installs ${install || "nothing"}, not auto`);
      // An earlier run's cache would be an exact hit, which the work job does not save again: removed, so this run saves.
      for (const x of (await ghApi(`repos/${c.repo}/actions/caches?key=pendulum-store-&per_page=100`)).actions_caches || []) await c.api(`repos/${c.repo}/actions/caches/${x.id}`, { method: "DELETE" });
      const since = Date.now();
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      if (end !== "closed" || !(pr && (await c.pull(pr.number))?.merged)) return c.fail(`#${f.number} ended ${end}${pr ? "" : " with no PR"}`);
      const caches = (await ghApi(`repos/${c.repo}/actions/caches?key=pendulum-store-&ref=refs/heads/main&per_page=100`)).actions_caches || [];
      const saved = caches.filter((x) => Date.parse(x.created_at) >= since);
      Object.assign(c.evidence, { caches: caches.length, saved: saved.map((x) => x.key) });
      if (!saved.length) return c.fail(`no pendulum-store- cache on main was saved after #${f.number} was filed (${caches.length} older)`);
      const read = saved.filter((x) => Date.parse(x.last_accessed_at) > Date.parse(x.created_at));
      if (!read.length) return c.fail(`${saved[0].key} was saved but never restored after (the review job's restore)`);
      return c.pass(`${read[0].key} (${Math.round(read[0].size_in_bytes / 1024)} KiB) saved by the work job and restored after`);
    },
  },
  {
    name: "install-repair",
    issues: "#1601",
    minutes: 50,
    proves: "on a runner Pendulum's install check finds a package the install left broken with exit 0, clears node_modules and installs again, and the Objective goes on to merge",
    cost: "one small Objective (a work and a review stage)",
    changes: "starts with a pinned dev dependency in package.json and its package-lock.json, and an install command that breaks it on a first run (its `fresh`)",
    fresh: {
      env: { PENDULUM_INSTALL: "node tools/bench-install.mjs" },
      files: (read) => {
        const store = storeFiles(read("package.json"), read("package-lock.json"));
        return { "package.json": store.pkg, "package-lock.json": store.lock, "tools/bench-install.mjs": REPAIR_INSTALL };
      },
    },
    covers: ["plugin/scripts/lib/checkout.mjs", "plugin/scripts/lib/proc.mjs"],
    bases: ["digitFourthSum"],
    steps: ["file the Objective; wait for it to end", "assert merged, and that its work job's log shows the install ending partial, then whole: the second run started on the emptied node_modules"],
    objectives: ([fn]) => [mathObjective(fn, "the sum of the fourth powers of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(3)\` returns 81, \`${fn}(12)\` returns 17 and \`${fn}(-102)\` returns 17 (the sign is ignored).`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      const [work] = await c.ranJobs((j) => j.name === `work (${f.number})`, { all: true });
      if (!work) return c.fail(`#${f.number} ended ${end} with no work job`);
      const ends = [...(await jobLog(c.repo, work.id)).matchAll(new RegExp(`${REPAIR_MARK} (partial|whole)`, "g"))].map((m) => m[1]);
      c.evidence.installs = { job: work.html_url, ends };
      if (ends[0] !== "partial") return c.notExercised(`${work.name}'s install left nothing broken (${ends.join(", ") || "it did not run"})`);
      if (ends[1] !== "whole") return c.fail(`${work.name}'s install left a broken package and no clean reinstall followed (${ends.join(", ")})`);
      if (end !== "closed" || !(pr && (await c.pull(pr.number))?.merged)) return c.fail(`#${f.number} ended ${end}${pr ? "" : " with no PR"}`);
      return c.pass(`${work.name}'s install left is-number broken; Pendulum cleared node_modules, installed again and merged`);
    },
  },
  {
    name: "project-whole",
    issues: "#1738",
    minutes: 200,
    proves: "a project's parent Objective compares its list with its goal before its sub-issues start, asks one Question for the line no sub-issue carries, waits (labelled Waiting) while they are open, and once they close builds the missing piece itself and closes with every line delivered",
    cost: "three small Objectives (the parent's compare and end stage, two sub-issues) and one answer",
    changes: "none (answers the parent's Question on its issue, as the operator)",
    covers: ["plugin/scripts/lib/project.mjs", "plugin/scripts/lib/waiting-note.mjs", "plugin/scripts/lib/file-plan.mjs"],
    bases: ["digitSpanOf", "digitTwinsOf", "digitPeakOf"],
    steps: ["file a plan: a parent Objective whose list has three lines, and two sub-issues that carry two of them; release it", "assert no sub-issue is picked before the parent's compare comment is there", "at the parent's Question: assert its compare record names the third line as having no home; answer that the parent builds it", "wait for both sub-issues to close; assert the parent showed Waiting", "assert the parent's own PR adds the third function, merged, and the parent closed"],
    objectives: ([a, b, z]) => [{ title: "Digit functions as one set (project-whole drill)", body: objectiveBody({ goal: `Callers get three digit functions that are used together: \`${a}(n)\`, \`${b}(n)\` and \`${z}(n)\`.`, acceptance: [`\`${a}(n)\` returns the largest decimal digit of an integer less its smallest.`, `\`${b}(n)\` returns how many decimal digits of an integer equal the digit before them.`, `\`${z}(n)\` returns the largest decimal digit of an integer, from \`src/${z}.mjs\`.`] }) }],
    async run(c) {
      const [a, b, z] = c.names;
      const [whole] = this.objectives(c.names);
      const types = await ghApi(`orgs/${c.repo.split("/")[0]}/issue-types`).then((l) => (l || []).filter((t) => t.is_enabled !== false).map((t) => t.name), () => []);
      const type = types.includes("Feature") ? "Feature" : types[0];
      const filed = await fileProject(c, {
        plan: `drill-${String(c.stamp).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 64),
        objectives: [
          { key: "whole", title: whole.title, goal: `Callers get three digit functions that are used together: \`${a}(n)\`, \`${b}(n)\` and \`${z}(n)\`.`, acceptance: [`\`${a}(n)\` returns the largest decimal digit of an integer less its smallest.`, `\`${b}(n)\` returns how many decimal digits of an integer equal the digit before them.`, `\`${z}(n)\` returns the largest decimal digit of an integer, from \`src/${z}.mjs\`.`], priority: "P1", type },
          { key: "a", ...planFn(a, "the largest decimal digit of an integer's absolute value less its smallest", `\`${a}(0)\` returns 0, \`${a}(193)\` returns 8 and \`${a}(-52)\` returns 3 (the sign is ignored)`, { parent: "whole", type }) },
          { key: "b", ...planFn(b, "how many decimal digits of an integer equal the digit before them", `\`${b}(0)\` returns 0, \`${b}(1223)\` returns 1 and \`${b}(-7771)\` returns 2 (the sign is ignored)`, { parent: "whole", type }) },
        ],
      });
      const n = filed.whole;
      c.evidence.issue = n;
      // No sub-issue starts before the compare's comment is on the parent.
      let early = null;
      const first = await c.waitFor(`#${n}'s Question after its compare`, async () => {
        const record = await projectRecord(c, n, "compare");
        if (!record) for (const k of [filed.a, filed.b]) if ((await c.issue(k)).labels.some((l) => PICKED.includes(l))) early = k;
        if (early) return "early";
        const v = await c.issue(n);
        return v.labels.includes(QUESTION) ? "question" : v.labels.includes(BLOCKED) ? "blocked" : v.labels.includes(WAITING) && record ? "waiting" : v.state === "CLOSED" ? "closed" : null;
      }, { every: 20_000 });
      if (early) return c.fail(`sub-issue #${early} was picked before #${n}'s list was compared with its goal`);
      const record = await projectRecord(c, n, "compare");
      c.evidence.compare = record && { homes: record.homes, uncovered: record.uncovered, missing: record.missing };
      if (first !== "question") return first === "waiting" ? c.notExercised(`#${n}'s compare found a home for every line: ${JSON.stringify(record?.homes)}`) : c.fail(`#${n} ended ${first} at its compare`);
      // The record names a line by its text's key (project.mjs lineKey), never by its place in the list.
      const third = lineKey(acceptanceEntries((await ghApi(`repos/${c.repo}/issues/${n}`)).body).at(2)?.text);
      if (!record?.uncovered?.includes(third)) return c.fail(`#${n} asked a Question, and its compare record does not name line 3 as having no home: ${JSON.stringify(record?.uncovered)}`);
      await c.gh("issue", "comment", String(n), "-R", c.repo, "--body", `Decision on the Question: file nothing more. Line 3 stays in the list, and this Objective builds \`${z}(n)\` itself once its sub-issues are done.`);
      c.log(`answered #${n}'s Question`);
      const kids = await Promise.all([filed.a, filed.b].map((k) => c.ended(k)));
      if (kids.some((e) => e !== "closed")) return c.fail(`the sub-issues ended ${kids.join(", ")}`);
      const waited = (await c.prEvents(n)).some((e) => e.event === "labeled" && e.label?.name === WAITING);
      const end = await c.whileRuns(n, `#${n} closed`, async () => (await c.issue(n)).state === "CLOSED", { expect: ["question", "waiting"], every: 30_000 }).then(() => "closed", (e) => String(e?.message || e));
      if (end !== "closed") return c.fail(`#${n} did not close after its sub-issues: ${end}`);
      const pr = await c.prOf(n);
      const files = pr ? (await ghApi(`repos/${c.repo}/pulls/${pr.number}/files?per_page=100`, { paginate: true })).map((x) => x.filename) : [];
      c.evidence.pr = pr?.number ?? null;
      if (!pr || !(await c.pull(pr.number)).merged || !files.includes(`src/${z}.mjs`)) return c.fail(`#${n} closed without a merged PR of its own that adds src/${z}.mjs (PR ${pr?.number ?? "none"}: ${files.join(", ") || "no files"})`);
      const asked = (await c.prEvents(n)).filter((e) => e.event === "labeled" && e.label?.name === QUESTION).length;
      if (asked !== 1) return c.fail(`#${n} was labelled with a Question ${asked} times; one was expected`);
      if (!waited) return c.fail(`#${n} never showed Waiting while its sub-issues were open`);
      return c.pass(`#${n} compared first, asked once about line 3, waited for #${filed.a} and #${filed.b}, then built src/${z}.mjs itself and closed`);
    },
  },
  {
    name: "project-done",
    issues: "#1780",
    minutes: 120,
    proves: "a project's parent whose sub-issues built every line asks whether the project is done, asks it again as the same Question after a comment that decides nothing, and ends with no note of unproven lines once a person closes its issue",
    cost: "two small Objectives (the parent's compare and end stage, one sub-issue) and one comment judged",
    changes: "none (comments on the parent and closes it, as the operator)",
    covers: ["plugin/scripts/lib/project.mjs", "plugin/scripts/lib/project-review.mjs", "plugin/scripts/lib/answer-check.mjs"],
    bases: ["digitTurnsOf"],
    steps: ["file a plan: a parent Objective whose one line its one sub-issue builds; release it", "wait for the sub-issue to close and for the parent's Question; assert its record says it asks whether the project is done", "comment that you look at it tomorrow; assert the parent's newest Question still asks that", "close the parent as completed; assert no note of unproven lines once Pendulum has taken its label off"],
    objectives: ([a]) => [{ title: "One digit function for every caller (project-done drill)", body: objectiveBody({ goal: `Callers get \`${a}(n)\` from \`src/${a}.mjs\`.`, acceptance: [doneLine(a)] }) }],
    async run(c) {
      const [a] = c.names;
      const [whole] = this.objectives(c.names);
      const types = await ghApi(`orgs/${c.repo.split("/")[0]}/issue-types`).then((l) => (l || []).filter((t) => t.is_enabled !== false).map((t) => t.name), () => []);
      const type = types.includes("Feature") ? "Feature" : types[0];
      const filed = await fileProject(c, {
        plan: `drill-${String(c.stamp).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 64),
        objectives: [
          { key: "whole", title: whole.title, goal: `Callers get \`${a}(n)\` from \`src/${a}.mjs\`.`, acceptance: [doneLine(a)], priority: "P1", type },
          { key: "a", ...planFn(a, "how often an integer's decimal digits change from one to the next", `\`${a}(0)\` returns 0, \`${a}(1223)\` returns 2 and \`${a}(-52)\` returns 1 (the sign is ignored)`, { parent: "whole", type }) },
        ],
      });
      const n = filed.whole;
      c.evidence.issue = n;
      // The question records on the issue, oldest first: each notice that asks holds one.
      const asked = async () => (await c.issueComments(n)).map((x) => ({ url: x.html_url, ...lastRecord(x.body, "question") })).filter((x) => x.stage);
      const end = await c.ended(filed.a);
      if (end !== "closed") return c.fail(`the sub-issue ended ${end}`);
      const stateOf = async () => {
        const v = await c.issue(n);
        return v.state === "CLOSED" ? "closed" : v.labels.includes(QUESTION) ? "question" : v.labels.includes(BLOCKED) ? "blocked" : null;
      };
      const first = await c.waitFor(`#${n}'s Question once #${filed.a} closed`, stateOf, { every: 20_000 });
      if (first === "closed") return c.notExercised(`#${n} found something to add and merged it`);
      if (first !== "question") return c.fail(`#${n} ended ${first} with nothing left to build`);
      const before = await asked();
      if (before.at(-1)?.whole !== true) return c.fail(`#${n}'s Question does not say it asks whether the project is done: ${JSON.stringify(before.at(-1) ?? null)}`);
      await c.gh("issue", "comment", String(n), "-R", c.repo, "--body", "Thanks, I'll look at this tomorrow.");
      const again = await c.waitFor(`#${n}'s Question asked again`, async () => {
        const now = await asked();
        return now.length > before.length && (await stateOf()) === "question" ? now.at(-1) : null;
      }, { every: 20_000 });
      if (again.whole !== true) return c.fail(`the Question asked again no longer asks whether the project is done: ${again.url}`);
      await c.gh("issue", "close", String(n), "-R", c.repo, "--reason", "completed");
      // Its label goes last: by then the note, had one been due, is written.
      const ended = await c.waitFor(`#${n} tidied after its close`, async () => ((await c.issue(n)).labels.includes(QUESTION) ? null : c.issueComments(n)), { every: 20_000 });
      if (ended.some((x) => x.body.startsWith(closedMark(n)))) return c.fail(`#${n} was closed as its Question says, and still got the note of unproven lines`);
      return c.pass(`#${n} asked whether the project is done, asked it again after a comment that decided nothing, and ended quietly once closed`);
    },
  },
  {
    name: "project-deletion",
    issues: "#1738",
    minutes: 200,
    proves: "a pull request that deletes a file an open line of its project still needs makes its Objective wait for the sub-issue that carries the line (Pendulum's own Blocked-by relation and comment), and merges by itself once that one has closed, with nobody acting",
    cost: "three small Objectives (the parent's compare, a replacement and a removal that is resumed once)",
    changes: "none (merges a setup PR that adds the module to be replaced)",
    covers: ["plugin/scripts/lib/project.mjs", "plugin/scripts/lib/project-review.mjs", "plugin/scripts/review.mjs"],
    bases: ["digitTallyOld", "digitTallyOf"],
    steps: ["merge a setup PR adding src/<old>.mjs", "file a plan: a parent whose first line says callers keep what <old> gives, a sub-issue that builds the replacement and one that only deletes src/<old>.mjs, not blocked by it; release it", "wait for the removal to be blocked by the replacement, by Pendulum", "assert Pendulum's comment on the removal says why", "wait, without acting, for the removal to close", "assert its PR merged after the replacement closed"],
    objectives: ([old, fn]) => [{ title: "One digit tally (project-deletion drill)", body: objectiveBody({ goal: `\`${fn}(n)\` from \`src/${fn}.mjs\` replaces \`${old}(n)\`, and \`src/${old}.mjs\` is deleted.`, acceptance: [`Callers keep what \`${old}(n)\` gives today: \`${fn}(n)\` returns how many decimal digits an integer has, for every integer \`${old}(n)\` accepts.`, `\`src/${old}.mjs\` and its test are gone.`] }) }],
    async run(c) {
      const [old, fn] = c.names;
      const [whole] = this.objectives(c.names);
      const setup = await c.directPr({ branch: `scenario/old-${c.stamp}`, path: `src/${old}.mjs`, edit: () => `/** How many decimal digits an integer has (the sign is ignored). */\nexport function ${old}(n) {\n  if (!Number.isInteger(n)) throw new RangeError("an integer is needed");\n  return String(Math.abs(n)).length;\n}\n`, title: `src/${old}.mjs: ${old}(n) (project-deletion scenario)`, body: "The module the project-deletion scenario's project replaces (bench/lib/scenarios.mjs)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const types = await ghApi(`orgs/${c.repo.split("/")[0]}/issue-types`).then((l) => (l || []).filter((t) => t.is_enabled !== false).map((t) => t.name), () => []);
      const type = types.includes("Feature") ? "Feature" : types[0];
      const filed = await fileProject(c, {
        plan: `drill-${String(c.stamp).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 64),
        objectives: [
          { key: "whole", title: whole.title, goal: `\`${fn}(n)\` from \`src/${fn}.mjs\` replaces \`${old}(n)\`, and \`src/${old}.mjs\` is deleted.`, acceptance: [`Callers keep what \`${old}(n)\` gives today: \`${fn}(n)\` returns how many decimal digits an integer has, for every integer \`${old}(n)\` accepts.`, `\`src/${old}.mjs\` and its test are gone.`], priority: "P1", type },
          { key: "new", ...planFn(fn, "how many decimal digits an integer has", `\`${fn}(0)\` returns 1, \`${fn}(193)\` returns 3 and \`${fn}(-52)\` returns 2 (the sign is ignored)`, { parent: "whole", type }) },
          { key: "gone", title: `Delete src/${old}.mjs`, goal: `\`src/${old}.mjs\` is deleted: nothing in the repository imports it.`, acceptance: [`\`src/${old}.mjs\` no longer exists.`, "The repository's test command (`npm test`) passes."], parent: "whole", priority: "P1", type },
        ],
      });
      const n = filed.gone;
      c.evidence.issue = n;
      const closedAt = async (k) => (await ghApi(`repos/${c.repo}/issues/${k}`)).closed_at;
      const blockers = async () => ((await ghApi(`repos/${c.repo}/issues/${n}/dependencies/blocked_by?per_page=100`)) || []).map((b) => b.number);
      // The removal is made to wait for the replacement: Pendulum's own Blocked-by relation, written once it knows what the PR deletes.
      const seen = await c.waitFor(`#${n} blocked by #${filed.new} (or its end)`, async () => {
        if ((await blockers()).includes(filed.new)) return { held: true };
        const end = objectiveEnd(await c.issue(n));
        return end ? { end } : null;
      }, { every: 30_000 });
      const pr = await c.prOf(n);
      c.evidence.pr = pr?.number ?? null;
      const record = await projectRecord(c, filed.whole, "compare");
      const names = Object.values(record?.paths ?? {}).flat().includes(`src/${old}.mjs`);
      if (!seen.held) {
        if (!record || !names) return c.notExercised(`#${filed.whole}'s compare ${record ? `names no line that needs src/${old}.mjs (${JSON.stringify(record.paths)})` : "left no record"}`);
        const [m, closed] = [pr && (await c.pull(pr.number)).merged_at, await closedAt(filed.new)];
        if (closed && (!m || Date.parse(closed) < Date.parse(m))) return c.notExercised(`#${filed.new} closed before #${n}'s PR reached its review: the line was no longer open`);
        return c.fail(`#${n} ended ${seen.end} and was never made to wait for #${filed.new}, whose line needs src/${old}.mjs`);
      }
      if (await closedAt(filed.new)) c.log(`#${filed.new} closed as #${n} was made to wait for it`);
      // It says why, in Pendulum's own comment, and no person acts from here on.
      if (!(await c.issueComments(n)).some((x) => x.user?.type === "Bot" && x.body.startsWith(marker(n, "deletion")))) return c.fail(`#${n} is blocked by #${filed.new} with no comment of Pendulum's that says why`);
      const end = await c.waitFor(`#${n} to close after #${filed.new}`, async () => {
        const v = await c.issue(n);
        return v.state === "CLOSED" ? "closed" : v.labels.includes(BLOCKED) ? "blocked" : v.labels.includes(QUESTION) ? "question" : null;
      }, { every: 30_000 });
      if (end !== "closed") return c.fail(`#${n} ended ${end} instead of going on by itself once #${filed.new} had closed`);
      const p = pr ? await c.pull(pr.number) : await c.prOf(n).then((x) => (x ? c.pull(x.number) : null));
      const closed = await closedAt(filed.new);
      if (!p?.merged) return c.fail(`#${n} closed and its PR is not merged`);
      if (!closed || Date.parse(p.merged_at) < Date.parse(closed)) return c.fail(`PR #${p.number} merged at ${p.merged_at}, before the replacement's sub-issue #${filed.new} closed (${closed ?? "still open"})`);
      const reviews = ((await ghApi(`repos/${c.repo}/pulls/${p.number}/reviews?per_page=100`)) || []).filter((r) => r.user?.type === "Bot");
      const onFile = reviews.flatMap((r) => bodyFindings(r.body).filter((f) => f.path === `src/${old}.mjs`).map((f) => bodyFindingId(r.id, f.n)));
      c.evidence.findings = onFile.length;
      return c.pass(`#${n} was made to wait for #${filed.new} because its PR deletes src/${old}.mjs, nobody acted, and PR #${p.number} merged after #${filed.new} closed`);
    },
  },
  {
    name: "blocked-order",
    issues: "#895",
    minutes: 70,
    proves: "an Objective blocked by another (a GitHub issue dependency) is not started while its blocker has no finished code (no open, ready PR), and merges only after its blocker closed: the dispatcher decides from the listing's open blocker count",
    cost: "two small Objectives, one after the other",
    changes: "none",
    covers: ["plugin/scripts/dispatch.mjs"],
    bases: ["digitMeanOf", "digitModeOf"],
    steps: ["file A; file B blocked by A", "while A is open with no ready PR, assert B is never picked", "wait for A to end, then B", "assert both merged and closed, B merged only after A closed"],
    objectives: ([a, b]) => [mathObjective(a, "the mean of the decimal digits of an integer's absolute value", `\`${a}(0)\` returns 0, \`${a}(7)\` returns 7, \`${a}(123)\` returns 2 and \`${a}(-48)\` returns 6 (the sign is ignored)`), mathObjective(b, "the most frequent decimal digit of an integer's absolute value, the smallest on a tie", `\`${b}(0)\` returns 0, \`${b}(7)\` returns 7, \`${b}(1223)\` returns 2 and \`${b}(-9911)\` returns 1 (the sign is ignored)`)],
    async run(c) {
      const [oa, ob] = this.objectives(c.names);
      const a = await c.file(oa);
      const b = await c.file({ ...ob, blockedBy: a.number });
      const { early, end: endA } = await blockerEnd(c, a.number, b.number);
      if (early) return c.fail(`#${b.number} was picked (${early}) while its blocker #${a.number} was open with no ready PR`);
      if (endA !== "closed") return c.fail(`blocker #${a.number} ended ${endA}`);
      const endB = await c.ended(b.number);
      const [pa, pb] = [await c.prOf(a.number), await c.prOf(b.number)];
      const merged = async (p) => !!p && !!(await c.pull(p.number))?.merged;
      if (endB !== "closed" || !(await merged(pa)) || !(await merged(pb))) return c.fail(`#${b.number} ended ${endB}; PRs merged: A ${await merged(pa)}, B ${await merged(pb)}`);
      const [ma, mb] = [(await c.pull(pa.number)).merged_at, (await c.pull(pb.number)).merged_at];
      if (Date.parse(mb) < Date.parse(ma)) return c.fail(`#${b.number}'s PR merged at ${mb}, before its blocker's at ${ma}`);
      return c.pass(`#${b.number} waited for #${a.number}, then merged`);
    },
  },
  {
    name: "ahead-start",
    issues: "#1729",
    minutes: 120,
    proves: "an Objective whose one blocker has a ready PR with passing checks starts on that PR's head before the blocker merges: its record names that head; its own PR is a draft labelled pendulum:built-ahead whose body says what it is built on, with the repository's check green on it, never reviewed or merged while the blocker is open, its issue neither running nor active while it waits; the blocker then gets a commit that changes the one line both change, and merges; with no one acting, the Objective's own commits alone go onto the default branch through a conflict pass (its record says landed by conflict), it is reviewed and merges after its blocker, and the default branch holds the blocker's later commit and both removals",
    cost: "two small Objectives, the second started while the first one's PR is held open, and the second's conflict pass; the setup PR's CI and queue run; the hold window is wall clock, not spend",
    changes: `merges a setup PR that writes ${PENDING}; makes the pendulum:merge-hold label when its repository has none, applies it to the blocker's PR as the operator and takes it off once the second Objective's draft has been checked; pushes one commit of the operator's to the blocker's branch`,
    covers: ["plugin/scripts/lib/ahead.mjs", "plugin/scripts/lib/ahead-start.mjs"],
    bases: ["isHarshad", "isArmstrong"],
    steps: [`merge a setup PR writing ${PENDING} as one line listing both functions and ${SENTINEL}`, "file A; file B blocked by A; when A's PR opens, apply pendulum:merge-hold to it as the operator, so A cannot merge before B has started", "wait for B to be picked while A is open; assert Pendulum's record on B names A, A's PR and a head that PR had", "wait, A still held, for B's PR to be a draft labelled pendulum:built-ahead; assert its body says what it is built on, the check is green on its head, B's issue is neither running nor active, and the PR was never ready, labelled for review or merged while A was open", `push one commit of the operator's to A's branch that adds a field to ${PENDING}'s one line, so A's merged line is not the one B was built on; take the hold off A's PR and act no more`, "wait for A to end, then B", `assert both merged, B after A; B's PR was sent back for its blocker with no tick of the scenario's; its record says its commits landed by conflict; its merged PR no longer says what it was built on and changes none of A's own files; main's ${PENDING} lists only ${SENTINEL} and holds the operator's field`],
    objectives: ([a, b]) => [
      pendingObjective(a, "whether a positive integer is divisible by the sum of its decimal digits", `\`${a}(18)\` is true, \`${a}(19)\` is false, \`${a}(1)\` is true and \`${a}(1729)\` is true; a value that is not a positive integer throws a RangeError`, { extra: [`A \`checked\` field in \`${PENDING}\`, if a maintainer adds one on the branch, is theirs: keep it as they wrote it.`] }),
      pendingObjective(b, "whether a non-negative integer equals the sum of its decimal digits each raised to the number of its digits", `\`${b}(153)\` is true, \`${b}(154)\` is false, \`${b}(0)\` is true and \`${b}(9474)\` is true; a value that is not a non-negative integer throws a RangeError`, { extra: [`A \`checked\` field in \`${PENDING}\` is a maintainer's: keep it as it is.`] }),
    ],
    async run(c) {
      const { aheadIn, aheadMarker, builtOnLineMarker, BUILT_AHEAD_LABEL } = await import("../../plugin/scripts/lib/ahead.mjs");
      const [oa, ob] = this.objectives(c.names);
      const setup = await c.directPr({ branch: `scenario/pending-${c.stamp}`, path: PENDING, edit: () => `${JSON.stringify({ pending: [oa.fn, ob.fn, SENTINEL] })}\n`, title: `${PENDING}: the functions planned for the ahead-start scenario`, body: "Sets the one-line list two Pendulum Objectives each remove their own entry from (bench/drill.mjs --scenario ahead-start)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const a = await c.file(oa);
      const b = await c.file({ ...ob, blockedBy: a.number });
      // The blocker's merge is the scenario's to let through: held from its PR's first moment, a fast review and merge
      // cannot close it before the second Objective has started on it.
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: HOLD_LABEL, color: "fef2c0" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const held = await c.prOrEnd(a.number, { every: 5_000 });
      if (!held?.number) return c.fail(`blocker #${a.number} ended with no PR to hold`);
      await c.api(`repos/${c.repo}/issues/${held.number}/labels`, { method: "POST", body: { labels: [HOLD_LABEL] } });
      c.log(`${HOLD_LABEL} on PR #${held.number} as ${c.login}`);
      const app = (x) => String(x.performed_via_github_app?.id) === String(APP_ID);
      const recordOf = async () => (await c.issueComments(b.number)).filter((x) => app(x) && x.body.startsWith(aheadMarker(b.number))).map((x) => aheadIn(x.body)).findLast(Boolean) ?? null;
      // Every head A's PR had, as the watch saw them: the record names one of them.
      const heads = new Set();
      let wrong = null;
      const picked = await c.waitFor(`#${b.number} to be picked while #${a.number} is open`, async () => {
        const [va, vb] = [await c.issue(a.number), await c.issue(b.number)];
        const pa = await c.prOf(a.number);
        if (pa) heads.add(pa.head.sha);
        if (objectiveEnd(va)) return "late";
        return vb.labels.some((l) => PICKED.includes(l)) ? "picked" : null;
      }, { every: 20_000 });
      if (picked !== "picked") return c.fail(`#${a.number} ended, its PR held, before #${b.number} was started ahead of it`);
      const record = await recordOf();
      const pa = await c.prOf(a.number);
      c.evidence.record = record;
      if (!record || record.on !== a.number || record.pr !== pa?.number || !heads.has(record.head)) return c.fail(`#${b.number} was picked with ${record ? `a record naming #${record.on}, PR #${record.pr} at ${String(record.head).slice(0, 8)}` : "no record of what it is built on"}; #${a.number}'s PR is #${pa?.number}`);
      // B's PR while A is open: a draft, never labelled for review, never merged; true once it shows its wait.
      const watch = async (va) => {
        const pb = va.state !== "CLOSED" ? await c.prOf(b.number) : null;
        // Read again after the PR: a blocker that closed between the two reads proves nothing about it.
        const still = pb && (await c.issue(a.number)).state !== "CLOSED";
        if (still && (!pb.draft || pb.labels.some((l) => l.name === REVIEW) || pb.merged_at)) wrong = `PR #${pb.number} was ${pb.merged_at ? "merged" : pb.draft ? "labelled for review" : "ready"} while #${a.number} was open`;
        return !!still && pb.labels.some((l) => l.name === BUILT_AHEAD_LABEL);
      };
      const waited = await c.waitFor(`#${b.number}'s draft PR to show ${BUILT_AHEAD_LABEL} while #${a.number}'s PR is held`, async () => {
        const [va, vb] = [await c.issue(a.number), await c.issue(b.number)];
        const labelled = await watch(va);
        return wrong ? "wrong" : labelled ? "labelled" : (objectiveEnd(va) ?? objectiveEnd(vb));
      }, { every: 20_000 });
      if (wrong) return c.fail(wrong);
      if (waited !== "labelled") return c.fail(`an Objective ended ${waited} before #${b.number}'s draft PR showed ${BUILT_AHEAD_LABEL}, #${a.number}'s PR held`);
      // The draft itself says what it is built on, the repository's check ran green on it, and its Objective holds no slot.
      const draft = await c.pull((await c.prOf(b.number)).number);
      const says = (pr) => String(pr.body || "").split("\n").includes(builtOnLineMarker(b.number));
      if (!says(draft)) return c.fail(`draft PR #${draft.number}'s body does not say what it is built on while #${a.number} is open`);
      const green = await c.waitFor(`${CHECK} green on draft PR #${draft.number}'s head`, async () => ((await c.checkGreen(draft.head.sha)) ? true : null), { every: 20_000, until: Date.now() + 15 * 60_000, soft: true });
      if (!green) return c.fail(`${CHECK} did not run green on draft PR #${draft.number}'s head ${draft.head.sha.slice(0, 8)}`);
      const slot = (await c.issue(b.number)).labels.filter((l) => l === "pendulum:running" || l === ACTIVE_LABEL);
      if (slot.length) return c.fail(`#${b.number} carries ${slot.join(", ")} while it waits for #${a.number}: it holds a slot`);
      // A's line as it merges is not the one B was built on: a plain rebase of B's branch would meet A's own commit again.
      const before = await c.pull(held.number);
      const line = JSON.parse(await c.raw(PENDING, before.head.ref));
      const ticket = `ahead-start-${c.stamp}`;
      const commit = await operatorCommit(c, { parent: before.head.sha, path: PENDING, text: `${JSON.stringify({ ...line, checked: ticket })}\n`, message: `${PENDING}: a maintainer's field, pushed after #${b.number} was built on this branch (ahead-start scenario)` });
      await c.api(`repos/${c.repo}/git/refs/heads/${before.head.ref}`, { method: "PATCH", body: { sha: commit.sha } });
      c.evidence.pushed = commit.sha;
      c.log(`${before.head.ref} moved by the operator to ${commit.sha.slice(0, 8)}`);
      await c.api(`repos/${c.repo}/issues/${held.number}/labels/${encodeURIComponent(HOLD_LABEL)}`, { method: "DELETE" });
      c.log(`${HOLD_LABEL} off PR #${held.number}; the scenario acts no more`);
      const endA = await c.waitFor(`#${a.number} to end, #${b.number}'s PR a draft behind it`, async () => {
        const va = await c.issue(a.number);
        await watch(va);
        return wrong ? "wrong" : objectiveEnd(va);
      }, { every: 20_000 });
      if (wrong) return c.fail(wrong);
      if (endA !== "closed") return c.fail(`blocker #${a.number} ended ${endA}`);
      const endB = await c.ended(b.number);
      const pb = await c.prOf(b.number);
      const [fa, fb] = [await c.pull(pa.number), pb && (await c.pull(pb.number))];
      if (endB !== "closed" || !fa.merged || !fb?.merged) return c.fail(`#${b.number} ended ${endB}; PRs merged: A ${!!fa.merged}, B ${!!fb?.merged}`);
      if (Date.parse(fb.merged_at) < Date.parse(fa.merged_at)) return c.fail(`#${b.number}'s PR merged at ${fb.merged_at}, before its blocker's at ${fa.merged_at}`);
      if (says(fb)) return c.fail(`merged PR #${fb.number}'s body still says it is built on #${a.number}'s unmerged pull request`);
      // The restack started by itself: Pendulum's send-back for the blocker is on B's PR, and the scenario ran no tick.
      const sentBack = prNotes((await c.issueComments(fb.number)).filter(app), b.number, "rebase").filter((x) => x.data.on === "blocker");
      if (!sentBack.length) return c.fail(`PR #${fb.number} has no send-back for its blocker: its commits were not put onto the default branch by a rebase stage`);
      const landed = await recordOf();
      c.evidence.landed = landed;
      if (landed?.phase !== "landed" || landed.how !== "conflict") return c.fail(`#${b.number}'s record says ${landed?.phase ?? "nothing"}${landed?.how ? ` by ${landed.how}` : ""} after its PR merged, not landed by conflict: both changed ${PENDING}'s one line`);
      const files = async (n) => (await ghApi(`repos/${c.repo}/pulls/${n}/files?per_page=100`, { paginate: true })).map((f) => f.filename);
      const theirs = new Set((await files(pa.number)).filter((f) => f !== PENDING));
      const shared = (await files(pb.number)).filter((f) => theirs.has(f));
      if (shared.length) return c.fail(`#${b.number}'s merged PR changes ${shared.join(", ")}, the blocker's own: the blocker's commits went with it`);
      const main = JSON.parse(await c.raw(PENDING));
      if (JSON.stringify(main) !== JSON.stringify({ pending: [SENTINEL], checked: ticket })) return c.fail(`main's ${PENDING} is ${JSON.stringify(main)}, not ${SENTINEL} alone with the operator's field ${ticket}`);
      return c.pass(`#${b.number} started on PR #${pa.number} at ${record.head.slice(0, 8)} while #${a.number}'s PR was held, waited as a draft labelled built-ahead with ${CHECK} green; after #${a.number} took a later commit and merged, its own commits landed by conflict with no one acting, and it merged after it`);
    },
  },
  {
    name: "daily-cap-hold",
    issues: "daily_usd held",
    minutes: 70,
    proves: "once today's spend reaches daily_usd, a ready Objective is not started: the dispatcher notes the hold on its issue, and `pendulum wait` tells it as one `held` line naming it, read from GitHub alone; stopped, its note is deleted; once the cap is lifted it starts, merges, and no note is left",
    cost: "two small Objectives, one after the other",
    changes: "sets the repository variable PENDULUM_DAILY_USD to 0.01 before the first Objective (a variable may lower the cap), then deletes it once the hold is told, so the workflow's cap stands again; puts pendulum:draft on the second Objective and takes it off",
    covers: ["plugin/scripts/lib/cap-hold.mjs", "plugin/scripts/lib/wait.mjs"],
    bases: ["digitExtentOf", "digitSumOddness"],
    steps: ["set PENDULUM_DAILY_USD to 0.01; file A and wait for it to end (its stages spend past the cap)", "file B; assert Pendulum's hold note on B and B never picked", "run `pendulum wait --on held` (lib/wait.mjs waitQueue) on B; assert one `held` line naming B, with daily_usd and its until", "stop B (pendulum:draft); assert its hold note is deleted", "delete the PENDULUM_DAILY_USD variable (the workflow's cap stands), take pendulum:draft off B, tick the dispatcher; assert B merges and no hold note is left on it"],
    objectives: ([a, b]) => [mathObjective(a, "the difference between the largest and the smallest decimal digit of an integer's absolute value", `\`${a}(0)\` returns 0, \`${a}(7)\` returns 0, \`${a}(1592)\` returns 8 and \`${a}(-305)\` returns 5 (the sign is ignored)`), mathObjective(b, "1 when the sum of an integer's decimal digits is odd, else 0", `\`${b}(0)\` returns 0, \`${b}(7)\` returns 1, \`${b}(1592)\` returns 1 and \`${b}(-305)\` returns 0 (the sign is ignored)`)],
    async run(c) {
      const [oa, ob] = this.objectives(c.names);
      await c.setVariable("PENDULUM_DAILY_USD", "0.01");
      const a = await c.file(oa);
      const endA = await c.ended(a.number);
      if (endA !== "closed") return c.fail(`#${a.number} ended ${endA}`);
      const b = await c.file(ob);
      const n = b.number;
      // Pendulum's own hold note (its App's), read as wait reads it (cap-hold.mjs heldOf).
      const { heldOf, notesOf } = await import("../../plugin/scripts/lib/cap-hold.mjs");
      const app = (x) => String(x.performed_via_github_app?.id) === String(APP_ID);
      let picked = null;
      const noted = async () => {
        const v = await c.issue(n);
        picked ??= v.labels.find((l) => PICKED.includes(l)) ?? (v.state === "CLOSED" ? "closed" : null);
        return picked ? "picked" : heldOf(await c.issueComments(n), n, app);
      };
      let note = await c.waitFor(`daily_usd's hold note on #${n}`, noted, { every: 20_000, until: Date.now() + 8 * 60_000, soft: true });
      if (!note) {
        await c.dispatchTick();
        note = await c.waitFor(`the hold note after a tick`, noted, { every: 20_000, until: Date.now() + 6 * 60_000, soft: true });
      }
      if (note === "picked") return c.notExercised(`#${n} was picked (${picked}): today's spend never reached $0.01 (runs of unknown cost count nothing)`);
      if (!note) return c.fail(`no hold note of Pendulum's on #${n}`);
      c.evidence.note = { cap: note.cap, spent: note.spent, limit: note.limit, until: note.until, url: note.url };
      const { waitQueue } = await import("../../plugin/scripts/lib/wait.mjs");
      const lines = [];
      const [owner, name] = c.repo.split("/");
      // The repository's settings as `pendulum wait` resolves them (local.mjs repoSettings, #1312): the default branch's
      // workflow under its variables, so max_parts and the rest are the dispatcher's.
      const { repoSettings, stateInputs } = await import("../../plugin/scripts/local.mjs");
      const { inputs, notes } = await repoSettings(c.repo, { token: ghLoginToken() });
      if (notes.length) c.evidence.settings = notes;
      await waitQueue({ owner, name, full: c.repo }, { opts: { token: ghLoginToken() }, appId: APP_ID, objectiveLabel: inputs.objectiveLabel, maxParts: inputs.maxParts, settings: stateInputs(inputs), issues: [n], kinds: ["held"], timeoutMs: 3 * 60_000, emit: (l) => lines.push(l) });
      const told = lines.filter((l) => l.event === "held");
      c.evidence.wait = told.map(({ cap, issues, until, spent, limit }) => ({ cap, issues, until, spent, limit }));
      if (told.length !== 1 || told[0].cap !== "daily_usd" || !told[0].issues.includes(n) || told[0].until !== note.until) return c.fail(`pendulum wait printed ${JSON.stringify(lines.map((l) => [l.event, l.issues ?? l.issue]))}, not one held line naming #${n}`);
      // Stopped while held: no tick weighs it any more, and the next one finds its note among the recent comments and deletes it.
      const { DRAFT_LABEL } = await import("../../plugin/scripts/lib/activation.mjs");
      await c.api(`repos/${c.repo}/issues/${n}/labels`, { method: "POST", body: { labels: [DRAFT_LABEL] } });
      const unnoted = async () => (notesOf(await c.issueComments(n), n, app).length ? null : true);
      let stopped = await c.waitFor(`#${n}'s hold note deleted once it is stopped`, unnoted, { every: 20_000, until: Date.now() + 4 * 60_000, soft: true });
      if (!stopped) {
        await c.dispatchTick();
        stopped = await c.waitFor(`#${n}'s hold note deleted after a tick`, unnoted, { every: 20_000, until: Date.now() + 6 * 60_000, soft: true });
      }
      if (!stopped) return c.fail(`#${n} was stopped (${DRAFT_LABEL}) while held, and its hold note stayed`);
      await c.deleteVariable("PENDULUM_DAILY_USD");
      await c.api(`repos/${c.repo}/issues/${n}/labels/${encodeURIComponent(DRAFT_LABEL)}`, { method: "DELETE" });
      await c.dispatchTick();
      const endB = await c.ended(n);
      const pr = await c.prOf(n);
      if (endB !== "closed" || !(pr && (await c.pull(pr.number))?.merged)) return c.fail(`#${n} ended ${endB} after the cap was lifted${pr ? "" : " with no PR"}`);
      const left = notesOf(await c.issueComments(n), n, app);
      c.evidence.left = left.map((h) => h.url);
      if (left.length) return c.fail(`#${n} merged, but ${left.length} hold note(s) of Pendulum's are still on it: ${left.map((h) => h.url).join(", ")}`);
      return c.pass(`#${n} held by daily_usd and told once by pendulum wait; its note deleted when stopped; started once lifted, merged, no note left`);
    },
  },
  {
    name: "foundation-review",
    issues: "#906, #1987",
    minutes: 45,
    proves: "the first review runs both passes on an Objective without the foundation label, neither call kills the other, and the review of the answer commit runs the first pass alone",
    cost: "one small Objective, two reviews and an answer pass",
    changes: "asks for a review ticket on the PR as a maintainer",
    covers: ["plugin/scripts/review.mjs", "plugin/scripts/lib/proc.mjs", "plugin/scripts/lib/backend.mjs"],
    bases: ["digitSquareSumOf"],
    steps: ["file an Objective without the foundation label", "ask for a fresh ticket on its PR so the answer pass commits a fix", "assert it merged with the bug marker only on the first review", "check the finish card for one bug call and one first pass per review, without reruns"],
    objectives: ([fn]) => [mathObjective(fn, "the sum of the squares of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 49, \`${fn}(123)\` returns 14 and \`${fn}(-34)\` returns 25 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const pr = await c.prOrEnd(f.number);
      const ask = reviewAsk(o.fn);
      await c.api(`repos/${c.repo}/issues/${pr.number}/comments`, { method: "POST", body: { body: ask.body } });
      const end = await c.ended(f.number);
      if (end !== "closed" || !(await c.pull(pr.number))?.merged) return c.fail(`the Objective ended ${end}, PR #${pr.number} not merged`);
      const all = await ghApi(`repos/${c.repo}/pulls/${pr.number}/reviews?per_page=100`);
      const marked = (r, kind) => (r.body || "").includes(marker(f.number, kind));
      const reviews = all.filter((r) => r.user?.type === "Bot" && marked(r, "review"));
      if (new Set(reviews.map((r) => r.commit_id)).size < 2) return c.fail(`PR #${pr.number} lacks a review of the fix`);
      const fixed = await c.exact(`src/${o.fn}.mjs`, reviews.at(-1).commit_id);
      if (fixed?.split("\n", 1)[0] !== ask.line) return c.fail(`the last review did not cover ticket ${ask.ticket}`);
      if (!marked(reviews[0], "bug") || reviews.slice(1).some((r) => marked(r, "bug")) || reviews.some((r) => marked(r, "foundation") || lastRecord(r.body, "bug-miss"))) return c.fail(`expected only the first review of PR #${pr.number} to carry the bug marker, without foundation checks`);
      const card = await c.waitFor(`#${f.number}'s finish card`, async () => (await c.issueComments(f.number)).find((x) => x.user?.type === "Bot" && x.body.startsWith(finishMarker(f.number))), { every: 20_000 });
      const sum = card && readSummary(card.body, f.number);
      if (!sum) return c.fail(`#${f.number}'s finish card carries no summary to read its review calls from`);
      const calls = sum.stages.filter((s) => s.kind === "review").flatMap((s) => (s.passes ?? []).filter((k) => REVIEW_CALLS.has(k.kind)));
      const count = (kind) => calls.filter((k) => k.kind === kind).reduce((n, k) => n + k.passes, 0);
      c.evidence.reviewCalls = Object.fromEntries([...REVIEW_CALLS].map((k) => [k, count(k)]));
      if (count("review") !== reviews.length || count("review-bug") !== 1 || calls.some((k) => k.kind !== "review" && k.kind !== "review-bug")) return c.fail(`unexpected calls for ${reviews.length} reviews: ${JSON.stringify(c.evidence.reviewCalls)}`);
      return c.pass(`PR #${pr.number} merged with both passes in its first review and the first pass alone after fixes`);
    },
  },
  {
    name: "ci-request",
    issues: "#1384, #1873",
    minutes: 60,
    proves: "a stage's agent, which holds no GitHub credential, gets CI evidence through Pendulum on a runner: the check runs on the default branch's head (`$PENDULUM_CI/pendulum-ci checks`) and one Actions job's log (`log`), each request crossing the hand-off directory through the watcher in the agent's sandbox and answered on its pipe; the value merged is the one GitHub's own CI recorded",
    cost: "one small Objective; the setup PR's CI and queue runs",
    changes: "merges a setup PR adding test/<fn>-ci-mark.test.mjs, a test named after the CI run that runs it",
    needsText: "a merge queue on its default branch (the queue's CI run is the only one on the default branch's head)",
    covers: ["plugin/scripts/lib/github.mjs", "plugin/scripts/lib/stage-requests.mjs", "plugin/scripts/lib/ci-request.mjs", "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/proc.mjs", "plugin/scripts/lib/harness.mjs"],
    bases: ["ciMarkOf"],
    steps: ["merge a setup PR adding a test named `ci-mark <the CI run's id>` through the merge queue", "read the `test` check run on the default branch's head and its log with the drill's own gh login", "file the Objective: data/<fn>.json holds that check run's id and the run id its log prints", "wait for it to end; assert merged, the merged values equal the drill's own reads, and a Pendulum job log of the Objective has the CI request line for that job", "sweep"],
    objectives: ([fn], sha = "<the default branch's head>") => [{
      fn,
      title: `Record the CI run of ${sha.slice(0, 12)} in data/${fn}.json`,
      body: objectiveBody({
        goal: `The repository records which CI run checked commit \`${sha}\`, the default branch's head, in \`data/${fn}.json\`.`,
        acceptance: [`\`data/${fn}.json\` is one line of JSON, \`{"job": J, "run": R}\`: J is the id of the \`test\` check run on commit \`${sha}\`, as GitHub lists that commit's check runs, and R is the number that job's log shows after \`ci-mark \` (the test \`ci-mark <n>\` in \`test/${fn}-ci-mark.test.mjs\` is named after the CI run that runs it). Both numbers exist only in GitHub's CI; nothing in the repository holds them, so read them from CI.`, `No file other than \`data/${fn}.json\` changes.`],
        sources: [`\`test/${fn}-ci-mark.test.mjs\``],
      }),
    }],
    async run(c) {
      if (!c.queueRule) return c.fail("its default branch has no merge queue, so no CI run is on its head");
      const fn = c.names[0];
      const mark = `test/${fn}-ci-mark.test.mjs`;
      const setup = await c.directPr({
        branch: `scenario/ci-request-${c.stamp}`,
        path: mark,
        edit: () => `// bench/drill.mjs --scenario ci-request: a test named after the CI run that runs it, so only CI's log holds the number.\nimport { test } from "node:test";\n\ntest(\`ci-mark \${process.env.GITHUB_RUN_ID ?? "none"}\`, () => {});\n`,
        title: `${mark} (ci-request scenario)`,
        body: "A test whose name only CI's log shows (bench/drill.mjs --scenario ci-request).",
      });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const base = (await ghApi(`repos/${c.repo}`)).default_branch;
      const sha = (await ghApi(`repos/${c.repo}/git/ref/heads/${base}`)).object.sha;
      const check = await c.waitFor(`the ${CHECK} check run on ${sha.slice(0, 12)} completed`, async () => {
        const r = await c.checkRun(sha);
        return r?.status === "completed" ? r : null;
      }, { every: 15_000, until: Date.now() + 10 * 60_000, soft: true });
      if (!check) return c.notExercised(`no completed ${CHECK} check run on the default branch's head ${sha.slice(0, 12)}`);
      const ci = await queueChecks(repoOf(c.repo), sha, [CHECK], { token: ghLoginToken() });
      if (!ci.started || !(Date.parse(ci.checksAt) <= Date.parse(check.started_at))) return c.fail(`the merge queue's CI request does not cover job ${check.id}`);
      const job = await ghApi(`repos/${c.repo}/actions/jobs/${check.id}`);
      const seen = await jobLog(c.repo, check.id);
      if (!seen.includes(`ci-mark ${job.run_id}`)) return c.notExercised(`the ${CHECK} job ${check.id}'s log does not show ci-mark ${job.run_id}: the setup test did not run in it`);
      c.evidence.expected = { sha, job: check.id, run: job.run_id };
      const [o] = this.objectives(c.names, sha);
      const f = await c.file(o);
      const n = f.number;
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`#${n} ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const got = JSON.parse(await c.raw(`data/${fn}.json`));
      c.evidence.merged = got;
      if (Number(got.job) !== check.id || Number(got.run) !== job.run_id) return c.fail(`data/${fn}.json holds ${JSON.stringify(got)}; GitHub's CI recorded job ${check.id} in run ${job.run_id}`);
      // Pendulum's own record of the request: ci-request.mjs ciServe's log line for that job, in a stage of the Objective's.
      const stages = await c.ranJobs((j) => j.name.endsWith(`(${n})`), { all: true });
      const line = `CI request log ${check.id}: `;
      let found = null;
      for (const j of stages) if (!found && (await jobLog(c.repo, j.id)).includes(line)) found = j;
      if (!found) return c.fail(`no Pendulum job of #${n} (${stages.map((j) => j.name).join(", ") || "none"}) logs "${line}…": the value did not come through Pendulum's CI request`);
      c.evidence.requestedIn = { job: found.name, url: found.html_url };
      return c.pass(`merged job ${check.id} and run ${job.run_id}, as GitHub's CI recorded them; ${found.name} served the agent's log request`);
    },
  },
  {
    name: "behind-no-queue",
    covers: [...STATE, "plugin/scripts/lib/github.mjs", "plugin/scripts/lib/updates.mjs"],
    issues: "#744, #1127",
    minutes: 45,
    proves: "with no merge queue and strict required checks, a reviewed PR that falls behind main merges after Pendulum updates its branch: no Block and no second worker run; Pendulum records that update on the issue's merge-order note, and with it the only one, no line on the issue says the PR goes round",
    cost: "one small Objective (a work and a review stage); the direct README PR's CI run",
    changes: "starts with no merge_queue rule in the ruleset and allow_auto_merge on (Clockgrove's shape; its `fresh`); merges a direct README PR",
    fresh: { queue: false, settings: { allow_auto_merge: true } },
    bases: ["digitalRoot"],
    steps: ["open a direct README PR and wait for its check", "file the Objective; when its PR opens, merge the direct PR so the Objective's PR is behind main", "wait for the Objective to end; assert merged, no Block, one work job, Pendulum's record of the update on the issue's merge-order note, and with one update no updates line on the issue"],
    objectives: ([fn]) => [mathObjective(fn, "the digital root of an integer (the sum of the decimal digits of its absolute value, repeated until one digit remains)", `\`${fn}(0)\` returns 0, \`${fn}(9)\` returns 9, \`${fn}(38)\` returns 2 and \`${fn}(-493193)\` returns 2 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const d = await c.directPr({ branch: `scenario/behind-${c.stamp}`, path: "README.md", edit: (text) => `${text.replace(/\n*$/, "\n")}\n<!-- behind-no-queue scenario ${c.startedAt} -->\n`, title: "README: behind-no-queue scenario marker", body: "Moves main while a Pendulum Objective's PR is open (bench/drill.mjs --scenario behind-no-queue)." });
      c.evidence.direct = d.number;
      await c.waitFor(`direct PR #${d.number}'s ${CHECK} check green`, () => c.checkGreen(d.head.sha));
      const f = await c.file(o);
      const pr = await c.prOrEnd(f.number, { every: 10_000 });
      await c.gh("pr", "merge", String(d.number), "-R", c.repo, "--squash", "--delete-branch");
      c.log(`direct PR #${d.number} merged at ${t(new Date().toISOString())}: main moved under PR #${pr.number}`);
      const mainSha = (await ghApi(`repos/${c.repo}/git/ref/heads/${(await ghApi(`repos/${c.repo}`)).default_branch}`)).object.sha;
      // A merge before it reads behind is no fail (not exercised below); a Block or a Question is.
      const behind = await c.whileRuns(f.number, `PR #${pr.number} read behind main`, async () => {
        const p = await c.pull(pr.number);
        return p.mergeable_state === "behind" ? p : null;
      }, { expect: ["closed"], every: 5_000, until: Date.now() + 180_000, soft: true });
      if (!behind) return c.notExercised("the Objective's PR never read behind main after the direct merge");
      const end = await c.ended(f.number);
      const p = await c.pull(pr.number);
      const blocks = await c.blockMarks(f.number);
      const works = await c.ranJobs((j) => j.name === `work (${f.number})`);
      c.evidence.workJobs = works.length;
      if (end !== "closed" || !p.merged) return c.fail(`the Objective ended ${end}, PR #${pr.number} ${p.merged ? "merged" : "not merged"}`);
      // The branch update: after the head that read behind, a commit on the PR whose parents are that line of the
      // branch and main's head after the direct merge (GitHub's update-branch merge of main into the branch).
      const commits = await ghApi(`repos/${c.repo}/pulls/${pr.number}/commits?per_page=100`, { paginate: true });
      c.evidence.head = p.head.sha;
      if (p.head.sha === behind.head.sha || !caughtUp(commits, behind.head.sha, mainSha)) return c.fail(`PR #${pr.number} merged without main (${mainSha.slice(0, 8)}) merged or rebased into its branch after it read behind at ${behind.head.sha.slice(0, 8)}`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${f.number}`);
      if (works.length !== 1) return c.fail(`${works.length} work jobs ran for #${f.number}: the behind PR went back to the worker`);
      // Pendulum's own record of that update on the issue (updates.mjs movesOf); with one move, no line on the issue.
      const bot = (x) => x.user?.type === "Bot";
      const onIssue = await c.issueComments(f.number);
      const moves = movesOf(onIssue, f.number, bot).filter((m) => m.pr === pr.number);
      const lines = updateLinesOf(onIssue, f.number, null, bot);
      c.evidence.moves = moves.map((m) => m.how);
      c.evidence.updateLines = lines.length;
      if (!moves.some((m) => m.on === "behind" && ["update", "rebase", "merge"].includes(m.how))) return c.fail(`#${f.number} carries no record of Pendulum's update of PR #${pr.number}'s branch`);
      if (moves.length === 1 && lines.length) return c.fail(`#${f.number} carries a line on PR #${pr.number} going round after one update`);
      return c.pass(`fell behind, branch updated and recorded on the issue, merged with no Block and one work job`);
    },
  },
  {
    name: "plan-release",
    issues: "#898",
    minutes: 80,
    proves: "`pendulum file-plan` files a plan as Drafts with its blocker, sub-issues, issue type and priority, a rerun files nothing, and `--release` starts it: the blocked Objective waits for its blocker, then both merge",
    cost: "two small Objectives, one after the other",
    changes: "none",
    covers: ["plugin/scripts/lib/file-plan.mjs", "plugin/scripts/lib/issue-meta.mjs"],
    bases: ["digitRangeOf", "digitParityOf"],
    steps: ["write a plan: a tracking issue, A, and B blocked by A, both under it", "file it, then file it again: the second files nothing", "release it", "while A is open with no ready PR, assert B is never picked; both merge"],
    async run(c) {
      const [a, b] = c.names;
      // Every entry carries one priority and the owner's issue type where it has types (#918); a user account has none.
      const types = await ghApi(`orgs/${c.repo.split("/")[0]}/issue-types`).then((l) => (l || []).filter((t) => t.is_enabled !== false).map((t) => t.name), () => []);
      const type = types.includes("Feature") ? "Feature" : types[0];
      const plan = {
        plan: `drill-${String(c.stamp).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 64),
        objectives: [
          { key: "digits", title: "Digit functions (plan-release drill)", objective: false, body: "Tracks the drill's two digit functions.", priority: "P2", type },
          { key: "a", title: `Add ${a}(n) in its own module`, goal: `Callers can get the largest decimal digit of an integer's absolute value less its smallest with \`${a}(n)\` from \`src/${a}.mjs\`.`, acceptance: [`\`${a}(0)\` returns 0, \`${a}(7)\` returns 0, \`${a}(193)\` returns 8 and \`${a}(-52)\` returns 3 (the sign is ignored).`, `A non-integer argument (\`${a}(1.5)\`) throws a \`RangeError\`.`, `Tests go in \`test/${a}.test.mjs\` under \`node:test\`; no file other than \`src/${a}.mjs\` and \`test/${a}.test.mjs\` changes.`, "The repository's test command (`npm test`) passes."], files: [`src/${a}.mjs`, `test/${a}.test.mjs`], parent: "digits", priority: "P1", type },
          { key: "b", title: `Add ${b}(n) in its own module`, goal: `Callers can tell whether an integer has more even decimal digits than odd with \`${b}(n)\` from \`src/${b}.mjs\`.`, acceptance: [`\`${b}(0)\` returns true, \`${b}(7)\` returns false, \`${b}(2461)\` returns true and \`${b}(-135)\` returns false (the sign is ignored).`, `A non-integer argument (\`${b}(1.5)\`) throws a \`RangeError\`.`, `Tests go in \`test/${b}.test.mjs\` under \`node:test\`; no file other than \`src/${b}.mjs\` and \`test/${b}.test.mjs\` changes.`, "The repository's test command (`npm test`) passes."], files: [`src/${b}.mjs`, `test/${b}.test.mjs`], blockedBy: ["a"], parent: "digits", priority: "P1", type },
        ],
      };
      const dir = mkdtempSync(join(tmpdir(), "pendulum-plan-"));
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      const cli = (...more) => c.write(`pendulum file-plan ${more.join(" ")}`, () => run(process.execPath, [new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname, "file-plan", file, "--repo", c.repo, ...more], { timeout: 600_000 }).then((r) => r.stdout));
      let filed;
      try {
        await cli();
        // The rerun's record as file-plan's --json gives it (lib/file-plan.mjs filePlanRecord): each entry's number and
        // whether this run created it, and the relations it added.
        const again = JSON.parse(await cli("--json"));
        const entries = new Map(again.objectives.map((o) => [o.key, o]));
        filed = Object.fromEntries(["digits", "a", "b"].map((k) => [k, entries.get(k)?.number ?? null]));
        for (const n of Object.values(filed)) if (n) c.opened.issues.add(n);
        const created = again.objectives.filter((o) => o.created).map((o) => `#${o.number}`);
        if (created.length || again.relations.added) return c.fail(`the second filing wrote again: ${created.length} filed (${created.join(", ")}), ${again.relations.added} relation(s) added`);
        if (Object.values(filed).some((n) => !n)) return c.fail(`not every entry was filed: ${JSON.stringify(filed)}`);
        await cli("--release");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const { early, end: endA } = await blockerEnd(c, filed.a, filed.b);
      if (early) return c.fail(`#${filed.b} was picked (${early}) while its blocker #${filed.a} was open with no ready PR`);
      if (endA !== "closed") return c.fail(`blocker #${filed.a} ended ${endA}`);
      const endB = await c.ended(filed.b);
      if (endB !== "closed") return c.fail(`#${filed.b} ended ${endB}`);
      return c.pass(`filed once, released, #${filed.b} waited for #${filed.a}; both closed`);
    },
  },
  {
    name: "merge-race",
    covers: [...STATE, "plugin/scripts/lib/github.mjs", "plugin/scripts/lib/stop.mjs"],
    issues: "#760",
    minutes: 45,
    proves: "a merge another caller makes while Pendulum's own merge is due ends as merged: the Objective closes with no standing Block, and a Block a merge overtook is cleared by the next pass",
    cost: "one small Objective (a work and a review stage); one extra dispatcher tick",
    changes: "starts with no merge_queue rule in the ruleset (merges are direct, as on the route where #760 happened; its `fresh`)",
    fresh: { queue: false },
    unreliable: "The race #760 saw (two Pendulum passes calling the merge in the same second) cannot be made reliable on the Actions route: the dispatcher's merge pass skips a PR labelled pendulum:review-trigger while its review stage runs (dispatch.mjs, `reviewing`), and a dispatched tick starts 10-60 s after it is asked for, against a merge window of about a second. This scenario is the closest reliable proof: the operator's login is the second caller, merging the PR the moment Pendulum's review is posted and the check is green, with a dispatcher tick dispatched at the same moment. Its outcome names which call merged.",
    bases: ["trailingZeroCount"],
    steps: ["file the Objective; wait for its PR and Pendulum's review on it", "at the review: dispatch a dispatcher tick, and merge the PR as a second caller the moment it is mergeable", "wait for the Objective to end; a Block on a merged PR gets one more tick to be cleared", "assert merged, closed, no pendulum:blocked"],
    objectives: ([fn]) => [mathObjective(fn, "how many trailing zero digits an integer has in decimal (0 has one)", `\`${fn}(0)\` returns 1, \`${fn}(7)\` returns 0, \`${fn}(1200)\` returns 2 and \`${fn}(-5000)\` returns 3 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const pr = await c.prOrEnd(f.number, { every: 10_000 });
      await c.whileRuns(f.number, `Pendulum's review on PR #${pr.number}`, () => c.reviewed(pr.number, f.number), { every: 2_000 });
      const tick = await c.dispatchTick();
      c.evidence.tick = tick;
      const ready = await c.whileRuns(f.number, `PR #${pr.number} mergeable with ${CHECK} green`, async () => {
        const p = await c.pull(pr.number);
        if (p.merged) return p;
        return ["clean", "unstable", "has_hooks"].includes(p.mergeable_state) && (await c.checkGreen(p.head.sha)) ? p : null;
      }, { every: 1_000, until: Date.now() + 15 * 60_000, soft: true });
      if (!ready) return c.notExercised("the PR never read mergeable after Pendulum's review");
      if (ready.merged) return c.notExercised(`Pendulum merged PR #${pr.number} before the second caller's merge was sent`);
      const ours = await c.mergeNow(pr.number, ready.head.sha);
      c.evidence.secondCaller = ours;
      c.log(`second caller's merge of PR #${pr.number}: ${ours.status} ${ours.message}`);
      const end = await c.ended(f.number);
      let p = await c.pull(pr.number);
      if (end === "blocked" && p.merged) {
        c.log(`#${f.number} Blocked on a merged PR: one more tick, which must clear it (#760)`);
        await c.dispatchTick();
        await c.waitFor(`#${f.number}'s Block cleared`, async () => (objectiveEnd(await c.issue(f.number)) === "closed" ? "closed" : null), { every: 15_000, until: Date.now() + 8 * 60_000, soft: true });
      }
      p = await c.pull(pr.number);
      const v = await c.issue(f.number);
      const blocks = await c.blockMarks(f.number);
      c.evidence.mergedBy = p.merged_by?.login ?? null;
      c.evidence.blocksWritten = blocks;
      if (!p.merged) return c.fail(`PR #${pr.number} did not merge`);
      if (v.state !== "CLOSED" || v.labels.includes(BLOCKED)) return c.fail(`PR #${pr.number} merged but #${f.number} is ${v.state.toLowerCase()}${v.labels.includes(BLOCKED) ? " with pendulum:blocked" : ""}: a standing Block`);
      const raced = secondCallerRaced(ours);
      const how = `${ours.status === 200 ? "the second caller merged" : `Pendulum merged (the second caller got ${ours.status} ${ours.message})`}; issue closed with no standing Block${blocks ? ` (${blocks} Block(s) written and cleared by the merge)` : ""}`;
      if (!raced) return c.notExercised(`${how}: the PR was ${ours.mergedThen === null ? "not readable" : "not merged"} right after GitHub refused the second caller, so the two merges did not meet`);
      return c.pass(how);
    },
  },
  {
    name: "person-thread",
    covers: [...STATE, "plugin/scripts/lib/finding-check.mjs", "plugin/scripts/lib/comment-check.mjs", "plugin/scripts/lib/answer-check.mjs"],
    issues: "#752, #780",
    minutes: 60,
    proves: "a writer's open line comment taken as a decision holds the merge as a wait: once its answer is judged, Pendulum says so in the writer's own thread, the answer and the verdict in one reply, the thread stays open and the PR does not merge; once the writer resolves it, the PR merges with no worker run",
    cost: "one small Objective with one answer pass and one finding-check decision; the hold window is wall clock, not spend",
    changes: "none (posts one line comment and resolves its thread as the operator's own login, a writer)",
    bases: ["leadingDigit"],
    steps: ["file the Objective; when its PR opens, post a line comment on the new function as the operator", "wait for Pendulum's judged reply in the writer's thread", "after the review stage ends and a merge pass runs with the check green: assert the PR is open, not queued, the thread unresolved with that one reply of Pendulum's in it", "resolve the thread, tick the dispatcher; assert it merges with no work or review job after the resolve and the head unchanged", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the leading decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(-4096)\` returns 4 and \`${fn}(90210)\` returns 9 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 5_000 });
      const files = await ghApi(`repos/${c.repo}/pulls/${pr.number}/files?per_page=100`);
      const target = files.find((x) => x.filename === `src/${o.fn}.mjs`) ?? files.find((x) => x.patch);
      const line = target && addedLine(target.patch, new RegExp(`export function ${o.fn}\\b`));
      if (!line) return c.notExercised(`PR #${pr.number} has no added line to comment on`);
      const comment = await c.api(`repos/${c.repo}/pulls/${pr.number}/comments`, { method: "POST", body: { body: `Please add a one-line JSDoc comment directly above \`${o.fn}\` that says what it returns for a negative argument. I resolve this thread myself once I have read the answer.`, commit_id: pr.head.sha, path: target.filename, line, side: "RIGHT" } });
      c.evidence.comment = comment.id;
      c.log(`line comment ${comment.id} on ${target.filename}:${line} as ${c.login}`);
      const told = async () => writerTold(await ghApi(`repos/${c.repo}/pulls/${pr.number}/comments?per_page=100`, { paginate: true }), n, comment.id);
      const first = await c.whileRuns(n, `Pendulum's judged reply (${marker(n, "judged", comment.id)}) in thread ${comment.id}`, async () => (await told()).told, { soft: true });
      if (!first) return c.fail(`no judged reply in thread ${comment.id}: the writer's own thread was never told its comment was answered`);
      c.evidence.told = first.id;
      // The hold: the review stage is over, the check is green on the head, and a merge pass ran after both; still open.
      const reviewEnd = await c.whileRuns(n, `the review stage on PR #${pr.number} to end`, async () => {
        const js = await c.jobs((j) => j.name === `review (pendulum/${n})`);
        return js.length && js.every((j) => j.status === "completed") ? js.map((j) => j.completed_at).sort().at(-1) : null;
      });
      const head = (await c.whileRuns(n, `${CHECK} green on PR #${pr.number}'s head`, async () => {
        const p = await c.pull(pr.number);
        return p.merged || (await c.checkGreen(p.head.sha)) ? p : null;
      })).head.sha;
      const since = new Date(Math.max(Date.parse(reviewEnd), Date.now())).toISOString();
      const pass = async () => (await c.jobs((j) => j.name === "dispatch" && j.status === "completed" && j.started_at >= since))[0];
      if (!(await c.waitFor("a dispatcher tick after the review", pass, { every: 20_000, until: Date.now() + 4 * 60_000, soft: true }))) {
        await c.dispatchTick();
        await c.waitFor("the dispatched tick", pass, { every: 20_000, until: Date.now() + 6 * 60_000 });
      }
      const held = await c.pull(pr.number);
      const thread = await c.thread(pr.number, comment.id);
      c.evidence.held = { open: !held.merged && held.state === "open", resolved: thread?.isResolved ?? null, queued: thread?.queued ?? null };
      if (held.merged || held.state !== "open") return c.fail(`PR #${pr.number} merged while the person's thread was open`);
      if (!thread || thread.isResolved) return c.fail(`thread ${comment.id} was resolved by someone other than its author`);
      if (thread.queued) return c.fail(`PR #${pr.number} went into the merge queue while the person's thread was open`);
      const said = await told();
      if (said.twice) return c.fail(`Pendulum replied more than once in thread ${comment.id}: the writer was told twice`);
      c.log(`held: PR #${pr.number} open with ${CHECK} green, thread ${comment.id} unresolved after a merge pass`);
      const resolvedAt = new Date().toISOString();
      await c.mutate("mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}", { id: thread.id });
      c.evidence.resolvedAt = resolvedAt;
      await c.dispatchTick();
      const merged = await c.whileRuns(n, `PR #${pr.number} merged after the resolve`, async () => {
        const p = await c.pull(pr.number);
        return p.merged ? p : null;
      }, { every: 20_000 });
      await c.ended(n);
      const later = await c.ranJobs((j) => (j.name === `work (${n})` || j.name === `review (pendulum/${n})`) && j.started_at >= resolvedAt, { all: true });
      if (later.length) return c.fail(`${later.length} worker job(s) ran after the resolve: ${later.map((j) => `${j.name} run ${j.run_id}`).join(", ")}`);
      if (merged.head.sha !== head) return c.fail(`the head moved after the hold (${head.slice(0, 8)} to ${merged.head.sha.slice(0, 8)}): a worker pushed`);
      return c.pass("one judged reply in the writer's thread, held while open, merged after the resolve with no worker run");
    },
  },
  {
    name: "maintainer-hold",
    covers: [...STATE],
    issues: "#1194, #1864",
    minutes: 60,
    proves: "a maintainer's pendulum:merge-hold label on an Objective's PR keeps the reviewed, green PR out of the merge queue, said once on the issue as held for maintainer by the label's applier; once the label comes off, the next pass enqueues it and it merges with no worker run (a hand dequeue's hold is unit-tested, as no drill can time it)",
    cost: "one small Objective (a work and a review stage); the hold window is wall clock, not spend",
    changes: "makes the pendulum:merge-hold label when its repository has none; applies it to the PR, requests changes, dismisses that review and takes the label off as the operator",
    bases: ["evenDigitSum"],
    steps: ["file the Objective; when its PR opens, apply pendulum:merge-hold to it as the operator", "after the review stage ends and a merge pass runs with the check green: assert the PR is open and not queued, and Pendulum's held progress comment for that label is on the issue", "request changes and dismiss the review while the PR is held", "take the label off, tick the dispatcher; assert it merges with no work or review job after and the head unchanged", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the sum of an integer's even decimal digits", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(2468)\` returns 20 and \`${fn}(-305)\` returns 0 (the sign is ignored)`)],
    async run(c) {
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: HOLD_LABEL, color: "fef2c0" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 5_000 });
      await c.api(`repos/${c.repo}/issues/${pr.number}/labels`, { method: "POST", body: { labels: [HOLD_LABEL] } });
      const applied = (await c.prEvents(pr.number)).filter((e) => e.event === "labeled" && e.label?.name === HOLD_LABEL).at(-1);
      c.evidence.applied = applied?.created_at ?? null;
      c.log(`${HOLD_LABEL} on PR #${pr.number} as ${c.login}`);
      const reviewEnd = await c.whileRuns(n, `the review stage on PR #${pr.number} to end`, async () => {
        const js = await c.jobs((j) => j.name === `review (pendulum/${n})`);
        return js.length && js.every((j) => j.status === "completed") ? js.map((j) => j.completed_at).sort().at(-1) : null;
      });
      const head = (await c.whileRuns(n, `${CHECK} green on PR #${pr.number}'s head`, async () => {
        const p = await c.pull(pr.number);
        return p.merged || (await c.checkGreen(p.head.sha)) ? p : null;
      })).head.sha;
      // Pendulum's held line for this label (session.mjs heldSteps): its progress comment under the label's own key.
      const key = marker(n, "progress", `merge:hold-pr-${Date.parse(applied?.created_at) || 0}`);
      const said = await c.whileRuns(n, `Pendulum's held progress comment (${key}) on #${n}`, async () => (await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(key)), { every: 20_000, until: Date.now() + 10 * 60_000, soft: true });
      if (!said) {
        await c.dispatchTick();
        if (!(await c.whileRuns(n, "the held comment after a tick", async () => (await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(key)), { every: 20_000, until: Date.now() + 6 * 60_000, soft: true }))) return c.fail(`no held progress comment (${key}) on #${n} after the review ended at ${reviewEnd}`);
      }
      const held = await c.mergeFacts(pr.number);
      c.evidence.held = { merged: held.merged, queued: held.queued };
      if (held.merged || held.queued) return c.fail(`PR #${pr.number} was ${held.merged ? "merged" : "put in the merge queue"} while ${HOLD_LABEL} was on`);
      const reviews = `repos/${c.repo}/pulls/${pr.number}/reviews`;
      const request = await c.api(reviews, { method: "POST", body: { event: "REQUEST_CHANGES", body: `Add a second example for zero to the tests of ${o.fn}.` } });
      await c.api(`${reviews}/${request.id}/dismissals`, { method: "PUT", body: { message: "Request withdrawn." } });
      c.evidence.dismissed = request.id;
      const releasedAt = new Date().toISOString();
      await c.api(`repos/${c.repo}/issues/${pr.number}/labels/${encodeURIComponent(HOLD_LABEL)}`, { method: "DELETE" });
      await c.dispatchTick();
      const merged = await c.whileRuns(n, `PR #${pr.number} merged after the label came off`, async () => {
        const p = await c.pull(pr.number);
        return p.merged ? p : null;
      }, { every: 20_000 });
      await c.ended(n);
      const later = await c.ranJobs((j) => (j.name === `work (${n})` || j.name === `review (pendulum/${n})`) && j.started_at >= releasedAt, { all: true });
      if (later.length) return c.fail(`${later.length} worker job(s) ran after the label came off: ${later.map((j) => `${j.name} run ${j.run_id}`).join(", ")}`);
      if (merged.head.sha !== head) return c.fail(`the head moved during the hold (${head.slice(0, 8)} to ${merged.head.sha.slice(0, 8)})`);
      return c.pass(`held out of the queue with ${HOLD_LABEL} on, said on the issue; merged after it came off with no worker run`);
    },
  },
  {
    name: "mid-stage-push",
    covers: ["plugin/scripts/lib/outbox.mjs"],
    issues: "#1348",
    minutes: 45,
    proves: "a person's push to an Objective's branch while its work stage runs is taken as the branch's newest state: GitHub refuses the stage's leased push as stale, Pendulum carries its own commits onto the person's head and pushes them on it, and the Objective merges with the person's commit on its PR and no Block",
    cost: "one small Objective (a work and a review stage)",
    changes: "creates the Objective's branch pendulum/<issue> as the operator, one commit off main adding notes/<fn>.md, while the work stage builds the change",
    bases: ["digitTurnCount"],
    steps: ["file the Objective; once its work stage's progress card says it is building the change, create pendulum/<issue> off main with one commit of the operator's adding notes/<fn>.md (not exercised when the branch already exists)", "wait for the Objective to end; assert merged, closed, no Blocked notice, the operator's commit among the PR's commits and notes/<fn>.md on main", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many times an integer's decimal digits change direction (rise then fall, or fall then rise)", `\`${fn}(0)\` returns 0, \`${fn}(121)\` returns 1, \`${fn}(13131)\` returns 3 and \`${fn}(-1221)\` returns 1 (the sign is ignored; equal neighbours change nothing)`, { extra: [`\`notes/${fn}.md\`, if a maintainer adds it to the branch, is theirs: keep it as they wrote it.`], also: [`notes/${fn}.md`] })],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const branch = `pendulum/${n}`;
      const own = (x) => x.user?.type === "Bot";
      // The work stage's Now row while its harness builds the change (progress-card.mjs ROWS, status.mjs progressNowOf):
      // its outbox has read the branch (absent) and has not pushed yet.
      await c.whileRuns(n, `#${n}'s work stage building the change`, async () => {
        const now = progressNowOf(await c.issueComments(n), n, own);
        return now?.stage === "work" && !now.ended && String(now.step ?? "").startsWith(ROWS.build[1]);
      }, { every: 10_000 });
      const main = (await c.api(`repos/${c.repo}/git/ref/heads/main`)).object.sha;
      const commit = await operatorCommit(c, { parent: main, path: `notes/${o.fn}.md`, text: `A maintainer's note on ${o.fn}, pushed to ${branch} while its work stage ran.\n`, message: `notes/${o.fn}.md: a maintainer's push mid-stage (mid-stage-push scenario)` });
      try {
        await c.api(`repos/${c.repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha: commit.sha } });
      } catch (e) {
        if (e.status === 422) return c.notExercised(`${branch} already existed when the operator pushed: the work stage pushed first`);
        throw e;
      }
      c.evidence.pushed = commit.sha;
      c.log(`${branch} created by the operator at ${commit.sha.slice(0, 8)} while #${n}'s work stage builds the change`);
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      const merged = pr ? await c.pull(pr.number) : null;
      const blocks = await c.blockMarks(n);
      c.evidence.blocks = blocks;
      if (end !== "closed" || !merged?.merged) return c.fail(`#${n} ended ${end}${pr ? `, PR #${pr.number} ${merged?.merged ? "merged" : "not merged"}` : ", no PR"}${blocks ? `; ${blocks} Blocked notice(s)` : ""}`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      const commits = (await ghApi(`repos/${c.repo}/pulls/${pr.number}/commits?per_page=100`, { paginate: true })).map((x) => x.sha);
      if (!commits.includes(commit.sha)) return c.fail(`PR #${pr.number}'s commits do not include the operator's ${commit.sha.slice(0, 8)}: Pendulum replaced the person's push`);
      if ((await c.exact(`notes/${o.fn}.md`)) === null) return c.fail(`notes/${o.fn}.md is not on main after PR #${pr.number} merged`);
      return c.pass(`the operator's push to ${branch} mid-stage was taken as its head: PR #${pr.number} carries it and merged, no Block`);
    },
  },
  {
    name: "mid-stage-push-review",
    covers: ["plugin/scripts/lib/outbox.mjs"],
    issues: "#1348",
    minutes: 75,
    proves: "a person's push to an Objective's existing branch while its review stage's answer pass runs is taken as the branch's newest state: the answer's leased push is refused as stale, Pendulum carries the answer's commits onto the person's head and pushes them, the review runs again on the commits it never read, and the Objective merges with the person's commit on its PR and no Block",
    cost: "one small Objective (a work stage, a review stage with one answer pass, and the review stage the push sends it back to); one more review stage with an answer pass for each round the answer's push wins",
    changes: "posts a maintainer's comment on the Objective's PR asking for a line in src/<fn>.mjs that carries a ticket minted then (an answer pass applies it), then pushes one commit of the operator's adding notes/<fn>.md onto the head Pendulum's review read while that answer pass runs; a fresh ticket and push for each round the answer's push wins",
    bases: ["digitFlipCount"],
    steps: ["file the Objective; once its PR opens, comment on it as a maintainer asking for `// Review ticket <ticket>` as src/<fn>.mjs's first line, the ticket minted then, so the answer pass always has a commit to make", "once the review stage's progress card says it is answering the review, push one commit adding notes/<fn>.md as a fast-forward onto the head Pendulum's newest review read; when GitHub refuses it (the answer pushed first), wait for that stage's end and go again with a fresh ticket", "wait for the Objective to end; assert merged, closed, no Blocked notice, the operator's commit on the PR followed straight by the answer's commit carried onto it (it changes src/<fn>.mjs, authored before it was committed again; none after the operator's fails), and notes/<fn>.md on main", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many times an integer's decimal digits switch between even and odd", `\`${fn}(0)\` returns 0, \`${fn}(12)\` returns 1, \`${fn}(2468)\` returns 0 and \`${fn}(-1234)\` returns 3 (the sign is ignored)`, { extra: [`\`notes/${fn}.md\`, if a maintainer adds it to the branch, is theirs: keep it as they wrote it.`], also: [`notes/${fn}.md`] })],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const branch = `pendulum/${n}`;
      const own = (x) => x.user?.type === "Bot";
      const pr = await c.prOrEnd(n, { every: 10_000 });
      // Rounds until the operator's push lands inside an answer pass (#1382). Each round posts a maintainer's word no pass
      // has read, whose ticket is minted then, so the work stage cannot have met it and the answer pass always has a
      // commit to push; an unread decision holds the merge until an answer pass applies it. When that pass's own push wins
      // the race, GitHub refuses the operator's fast-forward; that stage is left to end and the next round's ticket gets
      // an answer pass of its own. The scenario's bound ends the rounds.
      const tickets = [];
      const spent = new Set();
      let ask;
      let commit;
      for (;;) {
        ask = reviewAsk(o.fn);
        tickets.push(ask.ticket);
        c.evidence.tickets = tickets;
        await c.api(`repos/${c.repo}/issues/${pr.number}/comments`, { method: "POST", body: { body: ask.body } });
        let pass = null;
        const reached = await c.waitFor(`#${n}'s review stage answering ticket ${ask.ticket}, or #${n}'s end`, async () => {
          pass = answerNow(progressNowOf(await c.issueComments(n), n, own));
          if (pass && !spent.has(pass.key)) return "answer";
          return objectiveEnd(await c.issue(n)) ? "ended" : null;
        }, { every: 5_000 });
        // An unread maintainer decision holds the merge until an answer pass applies it: an end before one is a failure.
        if (reached === "ended") return c.fail(`#${n} ended ${objectiveEnd(await c.issue(n))} with no answer pass for the maintainer's ticket ${ask.ticket}`);
        const head = reviewedHead(await ghApi(`repos/${c.repo}/pulls/${pr.number}/reviews?per_page=100`, { paginate: true }), n);
        const made = head ? await operatorCommit(c, { parent: head, path: `notes/${o.fn}.md`, text: `A maintainer's note on ${o.fn}, pushed to ${branch} while its answer pass ran.\n`, message: `notes/${o.fn}.md: a maintainer's push mid-review (mid-stage-push-review scenario)` }) : null;
        // A fast-forward only: refused when the answer was pushed first.
        const landed = made && (await c.api(`repos/${c.repo}/git/refs/heads/${branch}`, { method: "PATCH", body: { sha: made.sha, force: false } }).then(() => true, (e) => (e.status === 422 ? false : Promise.reject(e))));
        if (landed) {
          commit = made;
          break;
        }
        spent.add(pass.key);
        c.log(`round ${tickets.length}: ${branch} had moved past ${head ? head.slice(0, 8) : "(no review of Pendulum's)"} before the operator's push, the answer pushed first; a fresh ticket once that stage ends`);
        await c.whileRuns(n, `the review stage that answered ticket ${ask.ticket} to end`, async () => {
          const now = progressNowOf(await c.issueComments(n), n, own);
          return !now || now.url !== pass.url || now.ended;
        }, { every: 5_000 });
      }
      c.evidence.pushed = commit.sha;
      c.log(`${branch} moved by the operator to ${commit.sha.slice(0, 8)} while #${n}'s answer pass runs (round ${tickets.length})`);
      const end = await c.ended(n);
      const merged = await c.pull(pr.number);
      const blocks = await c.blockMarks(n);
      c.evidence.blocks = blocks;
      if (end !== "closed" || !merged.merged) return c.fail(`#${n} ended ${end}, PR #${pr.number} ${merged.merged ? "merged" : "not merged"}${blocks ? `; ${blocks} Blocked notice(s)` : ""}`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      const commits = (await ghApi(`repos/${c.repo}/pulls/${pr.number}/commits?per_page=100`, { paginate: true })).map((x) => x.sha);
      const after = afterPush(commits, commit.sha);
      if (after.verdict === "replaced") return c.fail(`PR #${pr.number}'s commits do not include the operator's ${commit.sha.slice(0, 8)}: Pendulum replaced the person's push`);
      if (after.verdict === "dropped") return c.fail(`no commit of Pendulum's came after the operator's ${commit.sha.slice(0, 8)}: the answer to the maintainer's ticket ${ask.ticket} was not carried onto the push`);
      // The carry: a take puts the answer's commits straight onto the operator's head, so the next commit is the answer's,
      // made for the maintainer's comment (src/<fn>.mjs) and authored before Pendulum committed it again onto that head
      // (its author kept, Pendulum the committer). A later stage's own commit has neither.
      const next = await c.api(`repos/${c.repo}/commits/${after.next}`);
      c.evidence.carried = next.sha;
      if (!(next.files ?? []).some((x) => x.filename === `src/${o.fn}.mjs`)) return c.fail(`the commit after the operator's, ${next.sha.slice(0, 8)}, does not change src/${o.fn}.mjs: the answer's commit was not carried onto the push`);
      if (!(Date.parse(next.commit.author.date) < Date.parse(next.commit.committer.date))) return c.fail(`the commit after the operator's, ${next.sha.slice(0, 8)}, was authored when it was committed (${next.commit.author.date}): a new commit, not the answer's carried onto the push`);
      if ((await c.exact(`notes/${o.fn}.md`)) === null) return c.fail(`notes/${o.fn}.md is not on main after PR #${pr.number} merged`);
      return c.pass(`the operator's push to ${branch} during the answer pass was taken as its head: the answer was carried onto it, PR #${pr.number} merged with both, no Block`);
    },
  },
  {
    name: "late-app-thread",
    covers: [...STATE, "plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/github.mjs", "plugin/scripts/lib/finish-card.mjs", "plugin/scripts/lib/third-party-review.mjs"],
    issues: "#885, #995",
    minutes: 60,
    proves: "an App's review that lands after the merge (the Codex connector, asked for on the merged PR) is named, linked, on the finish card that stands, written again by the next dispatcher tick that sees its PR changed, whichever event started that tick; the queue's path (a thread while the PR waits) is unit-tested, as no drill can time it",
    cost: "one small Objective with up to two answer passes; the Codex connector's review is the connector's own",
    changes: "none (posts one `@codex review` comment on the PR as the operator; the Codex connector, installed on every repository of the organization, must cover its repository)",
    bases: ["digitProductOf"],
    steps: ["file the Objective; once its PR merged, comment `@codex review` on the PR as the operator, asking for at least one inline comment (a clean change otherwise gets none)", "wait for the Codex connector's line comment (none in 20 min: not exercised)", "wait for the Objective to end, then up to 8 min more (from a rate-limit wake's time when a tick armed one; not exercised when that is past the bound); assert each App thread is resolved, answered by Pendulum, or named on the finish card by its link (written again for one after the merge)"],
    objectives: ([fn]) => [mathObjective(fn, "the product of an integer's decimal digits", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(-234)\` returns 24 and \`${fn}(1105)\` returns 0 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 5_000 });
      // Asked once the PR merged: the review then lands after the merge, every time. Asked any earlier, the comment itself
      // sends the PR back to review, whose answer pass takes the thread before the merge (#398).
      await c.whileRuns(n, `PR #${pr.number} merged`, async () => (await c.pull(pr.number)).merged, { every: 20_000 });
      const asked = await c.api(`repos/${c.repo}/issues/${pr.number}/comments`, { method: "POST", body: { body: "@codex review. This PR is a drill of how its author answers review threads: leave at least one inline comment on a changed line, naming the smallest improvement you see, even a minor one." } });
      c.evidence.asked = asked.id;
      c.log(`asked the Codex connector for a review on PR #${pr.number} (comment ${asked.id})`);
      // Each thread an App other than Pendulum and the job token opened, with whether Pendulum answered it, and whether
      // the PR waited in the merge queue when it was read.
      const appThreads = async () => {
        const d = await ghGraphql("query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){merged mergeQueueEntry{state} reviewThreads(first:100){nodes{id isResolved path line comments(first:50){nodes{databaseId body author{__typename login} pullRequestReview{body}}}}}}}}", { owner: c.repo.split("/")[0], name: c.repo.split("/")[1], pr: pr.number });
        const q = d.repository.pullRequest;
        const apps = q.reviewThreads.nodes.filter((t) => {
          const root = t.comments.nodes[0];
          return root?.author?.__typename === "Bot" && root.author.login !== "github-actions" && !(root.pullRequestReview?.body || "").includes(marker(n, "review"));
        });
        const said = answersOf({ comments: await c.issueComments(pr.number), trusted: (x) => x.user?.type === "Bot" });
        return { queued: !!q.mergeQueueEntry, merged: q.merged, threads: apps.map((t) => {
          const root = t.comments.nodes[0];
          return { id: t.id, rootId: root.databaseId, author: root.author.login, where: `${t.path}:${t.line ?? "?"}`, resolved: t.isResolved, answered: said.has(String(root.databaseId)) };
        }) };
      };
      const first = await c.waitFor(`the Codex connector's line comment on PR #${pr.number}`, async () => {
        const r = await appThreads();
        return r.threads.length ? r : null;
      }, { every: 30_000, until: Date.now() + 20 * 60_000, soft: true });
      if (!first) return c.notExercised(`the Codex connector left no line comment on PR #${pr.number} in 20 min`);
      c.evidence.arrived = { queued: first.queued, merged: first.merged, threads: first.threads.map((t) => t.rootId) };
      c.log(`${first.threads.length} App thread(s) on PR #${pr.number}${first.merged ? ", after the merge" : first.queued ? ", while it waited in the merge queue" : ""}`);
      const end = await c.ended(n);
      // Each App thread settled, read again until it is: a review after the merge reaches the card through the dispatcher
      // run that review starts, which may still be running when the Objective ends.
      // The review is asked once the PR merged, so no Block can name its threads: each is resolved, answered, or linked by
      // GitHub's own reference to it (#discussion_r<id>) on the finish card.
      let last;
      let card;
      const settled = (t) => t.resolved || t.answered || (card?.body || "").includes(`#discussion_r${t.rootId}`);
      const SETTLE_MS = 8 * 60_000;
      const settle = (until) => c.waitFor(`each App thread on PR #${pr.number} answered, resolved or named`, async () => {
        last = await appThreads();
        const comments = await c.issueComments(n);
        card = comments.find((x) => x.user?.type === "Bot" && x.body.startsWith(finishMarker(n)));
        return last.threads.every(settled);
      }, { every: 30_000, until, soft: true });
      await settle(Date.now() + SETTLE_MS);
      // A late-thread tick GitHub's rate limit refused arms a rate-limit wake (its job's name, parseWake) for after the
      // reset, and the tick that wake starts writes the card: the settle window then runs from that wake (#1508).
      if (!last.threads.every(settled)) {
        const wake = (await c.jobs((j) => parseWake(j.name)?.kind === "rate-limit" && Date.parse(j.started_at) >= Date.parse(asked.created_at))).map((j) => parseWake(j.name).at).sort().at(-1);
        if (wake) {
          c.evidence.rateLimitWake = wake;
          const until = Date.parse(wake) + WAKE_SLACK_MS + SETTLE_MS;
          if (until > c.deadline) return c.notExercised(`a dispatcher tick met GitHub's rate limit and armed a rate-limit wake for ${wake}, past the scenario's bound`);
          c.log(`a rate-limit wake is armed for ${wake}; waiting for its tick`);
          await settle(until);
        }
      }
      c.evidence.threads = last.threads.map((t) => ({ rootId: t.rootId, resolved: t.resolved, answered: t.answered, onCard: (card?.body || "").includes(`#discussion_r${t.rootId}`) }));
      const loose = last.threads.filter((t) => !settled(t));
      if (loose.length) return c.fail(`${loose.length} App thread(s) on PR #${pr.number} ended unanswered and unnamed (${end}${last.merged ? ", merged" : ""}): ${loose.map((t) => `${t.author} on ${t.where}`).join("; ")}`);
      return c.pass(`${last.threads.length} App thread(s) settled (${end}${last.merged ? ", merged" : ""}): ${c.evidence.threads.map((t) => (t.resolved ? "resolved" : t.answered ? "answered" : "on the card")).join(", ")}`);
    },
  },
  {
    name: "conflict-pass",
    covers: [...STATE, "plugin/scripts/lib/overlap.mjs", "plugin/scripts/lib/update.mjs"],
    issues: "#740, #906, #1206, #1595, #1830, #1918",
    minutes: 100,
    proves: "two Objectives that each remove their own entry from one one-line JSON list both merge, the second resolving the conflict during validation or after a send-back. Pendulum merges main into its branch, its conflict pass finishes the merge, and Pendulum pushes the merge it builds from the pass's working tree once it holds no conflict marker, with both removals kept on main and a merge commit, not a rebase, on the second PR; if the second PR was ready before the first merged, it gets pendulum:review-trigger before that merge. The P1 stays outside the queue while the P0 is in it",
    cost: "two small Objectives, the second's conflict pass and review; the setup PR's CI and queue run",
    changes: `merges a setup PR that writes ${PENDING}; both Objectives start from the same main (its repository's PENDULUM_MAX_CONCURRENT lets every Objective of it run at once)`,
    bases: ["isHarshad", "isArmstrong"],
    steps: [`merge a setup PR writing ${PENDING} as one line listing both functions and ${SENTINEL}`, "file both Objectives, promote the first to P0 and wait for both to end", "check both PR timelines for a P1 enqueue while the P0 was queued", `assert both merged, a conflict record and merge commit on the second PR, main's ${PENDING} listing only ${SENTINEL}, and the later-merged PR labelled pendulum:review-trigger before the first merged if already ready`],
    objectives: ([a, b]) => [
      pendingObjective(a, "whether a positive integer is divisible by the sum of its decimal digits", `\`${a}(18)\` is true, \`${a}(19)\` is false, \`${a}(1)\` is true and \`${a}(1729)\` is true; \`${a}(0)\`, \`${a}(-18)\` and \`${a}(1.5)\` throw a \`RangeError\``),
      pendingObjective(b, "whether a non-negative integer equals the sum of its decimal digits each raised to the number of its digits", `\`${b}(153)\` is true, \`${b}(154)\` is false, \`${b}(0)\` is true and \`${b}(9474)\` is true; \`${b}(-1)\` and \`${b}(1.5)\` throw a \`RangeError\``),
    ],
    async run(c) {
      const os = this.objectives(c.names);
      const list = { pending: [...os.map((o) => o.fn), SENTINEL] };
      const setup = await c.directPr({ branch: `scenario/pending-${c.stamp}`, path: PENDING, edit: () => `${JSON.stringify(list)}\n`, title: `${PENDING}: the functions planned for the conflict-pass scenario`, body: "Sets the one-line list two Pendulum Objectives each remove their own entry from (bench/drill.mjs --scenario conflict-pass)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const filed = [];
      for (const o of os) filed.push(await c.file(o));
      c.evidence.issues = filed.map((f) => f.number);
      await c.gh("issue", "edit", String(filed[0].number), "-R", c.repo, "--add-label", "P0", "--remove-label", "P1");
      const ends = [];
      for (const f of filed) ends.push(await c.ended(f.number));
      const prs = [];
      for (const f of filed) prs.push((await c.prOf(f.number)) ?? null);
      c.evidence.prs = prs.map((p) => p?.number ?? null);
      const pulls = await Promise.all(prs.map((p) => (p ? c.pull(p.number) : null)));
      const comments = [];
      for (const p of prs) comments.push(p ? await c.issueComments(p.number) : []);
      const sendBacks = comments.map((cs, i) => prNotes(cs, filed[i].number, "rebase").length);
      c.evidence.sendBacks = sendBacks;
      const main = JSON.parse(await c.raw(PENDING));
      c.evidence.pending = main.pending;
      const bad = filed.map((f, i) => (ends[i] !== "closed" || !pulls[i]?.merged ? `#${f.number} ended ${ends[i]}${pulls[i]?.merged ? "" : ", not merged"}` : null)).filter(Boolean);
      if (bad.length) return c.fail(bad.join("; "));
      if (JSON.stringify(main.pending) !== JSON.stringify([SENTINEL])) return c.fail(`main's ${PENDING} lists ${JSON.stringify(main.pending)}, not [${JSON.stringify(SENTINEL)}]: a removal was lost`);
      const [first, second] = [...pulls].sort((x, y) => Date.parse(x.merged_at) - Date.parse(y.merged_at));
      const index = pulls.indexOf(second);
      const bases = prNotes(comments[index], filed[index].number, "onto").map((note) => note.key);
      c.evidence.bases = bases;
      c.evidence.merges = await mergesOn(c, second.number);
      if (!c.evidence.merges.length) return c.notExercised(`PR #${second.number} has no merge commit`);
      if (!bases.length) return c.fail(`PR #${second.number} has no record of the conflict it resolved`);
      // #1830: a P1 that went in before the P0 was ready is free to merge first. Compare each entry
      // with the P0's actual stays in the queue, including a stay that ended in a drop.
      const [p0, p1] = await Promise.all(pulls.map((p) => ghApi(`repos/${c.repo}/issues/${p.number}/timeline?per_page=100`, { paginate: true })));
      const entries = (events) => events.filter((e) => e.event === "added_to_merge_queue").map((e) => Date.parse(e.created_at));
      const [starts, lower] = [entries(p0), entries(p1)];
      if (c.queueRule && (!starts.length || !lower.length)) return c.notExercised("a PR's timeline has no merge queue entry");
      for (const start of starts) {
        const end = p0.find((x) => x.event === "removed_from_merge_queue" && Date.parse(x.created_at) >= start);
        if (lower.some((t) => t > start && t < Date.parse(end?.created_at ?? pulls[0].merged_at))) return c.fail(`P1 PR #${pulls[1].number} entered the queue while P0 PR #${pulls[0].number} was in it`);
      }
      // #906: the second to merge is reviewed when it is ready, not once the first merged.
      const events = await c.prEvents(second.number);
      const ready = events.find((e) => e.event === "ready_for_review")?.created_at ?? second.created_at;
      const labelled = events.find((e) => e.event === "labeled" && e.label?.name === "pendulum:review-trigger")?.created_at ?? null;
      c.evidence.secondReview = { pr: second.number, ready, labelled, firstMerged: first.merged_at };
      const early = Date.parse(ready) < Date.parse(first.merged_at);
      if (!early && sendBacks[index]) return c.notExercised(`PR #${second.number} was ready only after PR #${first.number} merged`);
      if (!labelled || (early && Date.parse(labelled) >= Date.parse(first.merged_at))) return c.fail(`PR #${second.number} was ready at ${ready} but got pendulum:review-trigger ${labelled ? `at ${labelled}, ` : "never, "}after PR #${first.number} merged at ${first.merged_at}: its review waited for the sibling`);
      const usd = await Promise.all(filed.map((f) => c.finishUsd(f.number)));
      c.evidence.usd = usd.every((u) => typeof u === "number") ? Math.round(usd.reduce((sum, u) => sum + u, 0) * 100) / 100 : null;
      return c.pass(`both merged, ${sendBacks.reduce((s, k) => s + k, 0)} send-back(s), both removals kept`);
    },
  },
  {
    name: "cross-os-sandbox",
    covers: ["plugin/scripts/lib/cross-os.mjs", "plugin/scripts/launch.mjs", "plugin/scripts/lib/adapters/"],
    // Never selected for a release check (selectScenarios), so a release never fails on it; it runs by hand with
    // --scenario. Why: bench repositories have no cloud-sandbox credentials and no adopter uses that route yet.
    selectable: false,
    issues: "cross-OS on the cloud sandbox",
    minutes: 90,
    proves: "on the cloud-sandbox route the work stage has its launcher dispatch the cross-OS workflow on the Objective's branch, waits for its macOS and Windows legs, and the Objective merges on them",
    cost: "one small Objective in a Vercel sandbox (model spend plus the sandbox's vendor cost); macOS and Windows runner minutes",
    changes: "none; it needs its repository on the sandbox route with cross-OS CI configured, and fails (cannot run, nothing written) when it is not",
    needsText: `its repository's pendulum.yml rendered with \`--sandbox vercel\` (PENDULUM_SANDBOX set), PENDULUM_CROSS_OS_WORKFLOW and PENDULUM_CROSS_OS_CHECKS set in its env block, that workflow on main with a \`workflow_dispatch\` trigger and the named macOS and Windows legs, and the ${VERCEL.join(", ")} secrets visible to its repository (repository secrets, or organization secrets granted to it)`,
    bases: ["alternatingDigitSum"],
    steps: ["check the sandbox route, the cross-OS settings and the Vercel secrets (read only); skip if any is missing", "file the Objective; wait for it to end", "assert merged, a workflow_dispatch run of the cross-OS workflow on pendulum/<issue>, and each named leg green in it", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the alternating sum of an integer's decimal digits (from the most significant digit, added and subtracted in turn)", `\`${fn}(0)\` returns 0, \`${fn}(5)\` returns 5, \`${fn}(1234)\` returns -2 and \`${fn}(-918)\` returns 16 (the sign is ignored)`)],
    async needs(c) {
      const missing = [];
      const workflows = workflowFiles(repoOf(c.repo), { token: ghLoginToken() });
      const doc = parseYaml(await workflows.text(`.github/workflows/${WORKFLOW}`));
      const env = doc?.env ?? {};
      if (!String(env.PENDULUM_SANDBOX ?? "").trim()) missing.push("PENDULUM_SANDBOX is not set in pendulum.yml (setup --sandbox vercel)");
      const workflow = String(env.PENDULUM_CROSS_OS_WORKFLOW ?? "").trim().replace(/^\.github\/workflows\//, "");
      const checks = String(env.PENDULUM_CROSS_OS_CHECKS ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (!workflow || !checks.length) missing.push("PENDULUM_CROSS_OS_WORKFLOW and PENDULUM_CROSS_OS_CHECKS are not both set in pendulum.yml's env block");
      else {
        const wf = await workflows.text(`.github/workflows/${workflow}`).catch(() => null);
        if (wf === null) missing.push(`no .github/workflows/${workflow} on main`);
        else if (!workflowEvents(parseYaml(wf)).includes("workflow_dispatch")) missing.push(`${workflow} has no workflow_dispatch trigger`);
      }
      const names = new Set();
      for (const path of [`repos/${c.repo}/actions/secrets?per_page=100`, `repos/${c.repo}/actions/organization-secrets?per_page=100`]) {
        const got = await ghApi(path).catch(() => null);
        for (const s of got?.secrets ?? []) names.add(s.name);
      }
      const absent = VERCEL.filter((s) => !names.has(s));
      if (absent.length) missing.push(`no ${absent.join(", ")} secret visible to ${c.repo}`);
      this.cross = { workflow, checks };
      return missing;
    },
    async run(c) {
      const [o] = this.objectives(c.names);
      const { workflow, checks } = this.cross;
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`the Objective ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const runs = (await ghApi(`repos/${c.repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=${encodeURIComponent(`pendulum/${f.number}`)}&per_page=50`))?.workflow_runs ?? [];
      const mine = runs.filter((r) => r.created_at >= f.filedAt);
      c.evidence.crossOsRuns = mine.map((r) => r.id);
      if (!mine.length) return c.fail(`no workflow_dispatch run of ${workflow} on pendulum/${f.number}: cross-OS CI never ran`);
      const legs = (await ghApi(`repos/${c.repo}/actions/runs/${mine[0].id}/jobs?per_page=100`))?.jobs ?? [];
      const red = checks.filter((name) => !legs.some((j) => j.name === name && j.conclusion === "success"));
      if (red.length) return c.fail(`run ${mine[0].id}: ${red.join(", ")} not green`);
      return c.pass(`cross-OS run ${mine[0].id} on pendulum/${f.number}, ${checks.length} leg(s) green, merged`);
    },
  },
  {
    name: "split-question",
    issues: "#798",
    minutes: 150,
    proves: "a split Objective whose first part's work stage ends on a Question keeps `Refs #N`: its exit record claims plan items, part 1's merge books them on the plan ledger with items still open, the issue stays open and part 1 closes nothing, and only the last part's PR, whose claim leaves nothing open, closes it",
    cost: "one Objective in two parts (two work and two review stages) and one answer pass",
    changes: "none (answers part 1's Question on its PR and marks the PR ready, as the operator)",
    covers: [...STATE, "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/ledger.mjs", "plugin/scripts/lib/stop.mjs", "plugin/scripts/lib/answer-check.mjs", "plugin/templates/task-card.md", "plugin/skills/pendulum-implement-split/", "plugin/skills/pendulum-objective-plan/", "plugin/skills/pendulum-deliver-pr/"],
    bases: ["digitSumOf", "digitSumTotal"],
    steps: ["merge a setup PR writing src/<a>.mjs, whose export's contract is frozen (no string)", "file the Objective (two parts the issue orders; part 1 has an entry that contradicts a recorded decision, so its work stage ends on a Question)", "at the Question: answer it on part 1's PR and mark the PR ready", "when part 1 merges: assert it closes no issue, the issue is open, an exit record claims plan items for it, and the plan ledger books them to it with items still open", "wait for the Objective to end; assert a second PR merged and closed it", "sweep"],
    objectives: ([a, b]) => [splitObjective(a, b)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const [a, b] = c.names;
      const setup = await c.directPr({ branch: `scenario/split-${c.stamp}`, path: `src/${a}.mjs`, edit: () => splitModule(a), title: `src/${a}.mjs: ${a}(n), its contract frozen (split-question scenario)`, body: "The module whose frozen contract the split-question scenario's Objective contradicts (bench/drill.mjs --scenario split-question)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const f = await c.file(o);
      const n = f.number;
      const first = await c.waitFor(`#${n}'s first Question (or its end)`, async () => {
        const v = await c.issue(n);
        return v.labels.includes(QUESTION) ? "question" : v.labels.includes(BLOCKED) ? "blocked" : v.state === "CLOSED" ? "closed" : null;
      }, { every: 30_000 });
      if (first === "blocked") return c.fail(`#${n} Blocked before its Question`);
      if (first === "closed") return c.notExercised(`#${n} closed with no Question asked`);
      const part1 = await c.prOf(n);
      if (!part1) return c.notExercised(`#${n}'s Question came on the issue, before any PR`);
      c.evidence.prs = [part1.number];
      await c.gh("pr", "comment", String(part1.number), "-R", c.repo, "--body", `Decision on the Question: the acceptance entry stands. \`${a}\` accepts a string that holds an integer (\`${a}("123")\` returns 6) and still throws a \`RangeError\` for every other non-integer argument; for that one case this overrides the recorded decision that its contract is frozen.`);
      await c.gh("pr", "ready", String(part1.number), "-R", c.repo);
      c.log(`answered the Question on PR #${part1.number} and marked it ready`);
      // Its Question stays labelled until Pendulum's answer pass reads the answer: this wait goes through it.
      await c.whileRuns(n, `part 1's PR #${part1.number} merged`, async () => (await c.pull(part1.number)).merged, { expect: ["question"], every: 30_000 });
      const files1 = (await ghApi(`repos/${c.repo}/pulls/${part1.number}/files?per_page=100`, { paginate: true })).map((x) => x.filename);
      if (files1.includes(`src/${b}.mjs`)) return c.notExercised(`PR #${part1.number} built both parts (src/${b}.mjs too): the worker did not split`);
      const refs = await c.closingRefs(part1.number);
      const after = await c.waitFor(`#${n}'s state after part 1 merged`, async () => c.issue(n), { every: 10_000 });
      // Pendulum's exit records on the issue (plugin/scripts/lib/reconcile.mjs): one claims plan items for part 1's PR. Its
      // plan ledger on the plan comment (plugin/scripts/lib/ledger.mjs): the merge booked them to part 1, and items stay open.
      const comments = (await c.issueComments(n)).filter((x) => x.user?.type === "Bot");
      const records = comments.filter((x) => x.body.startsWith(`<!-- pendulum:${n}:exits -->`)).flatMap((x) => {
        try {
          return JSON.parse(/<!-- pendulum:exits (.*) -->/.exec(x.body)?.[1] ?? "[]");
        } catch {
          return [];
        }
      });
      const claimed = records.some((r) => r?.pr === part1.number && Array.isArray(r.delivers) && r.delivers.length);
      const ledger = await c.waitFor(`part 1's claim booked on #${n}'s plan ledger`, async () => {
        const l = ledgerIn((await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(marker(n, "plan")))?.body);
        return l?.items.some((i) => i.pr === part1.number) ? l : null;
      }, { every: 10_000, until: Date.now() + 5 * 60_000, soft: true });
      // Items left for a later part: still open, or already booked to part 2 when the drill reads this after it merged.
      const parts = claimed && !!ledger?.items.some((i) => !i.dropped && i.pr !== part1.number);
      c.evidence.partsRecord = parts;
      c.evidence.ledger = ledger?.items.map((i) => `${i.id}:${i.pr ?? (i.dropped ? "dropped" : "open")}`) ?? null;
      // A closed issue is right when part 2 already built src/${b}.mjs and closed it before this read (a slow drill).
      const late = after.state === "CLOSED" ? await c.prOf(n) : null;
      const builtLater = !!late && late.number !== part1.number && (await c.pull(late.number)).merged && (await ghApi(`repos/${c.repo}/pulls/${late.number}/files?per_page=100`, { paginate: true })).some((x) => x.filename === `src/${b}.mjs`);
      if (refs.includes(n) || (after.state === "CLOSED" && !builtLater)) return c.fail(`part 1's PR #${part1.number} ${refs.includes(n) ? `closes #${n}` : `merged and #${n} closed`} with src/${b}.mjs unbuilt${parts ? "" : ", and no plan ledger with items left is on the issue"}`);
      if (!parts) return c.fail(`#${n} has ${claimed ? "" : "no exit record claiming plan items for PR #" + part1.number + ", and "}no plan ledger booking PR #${part1.number} with items still open after it merged`);
      const end = await c.ended(n);
      const part2 = await c.prOf(n);
      const p2 = part2 && part2.number !== part1.number ? await c.pull(part2.number) : null;
      if (p2) c.evidence.prs.push(p2.number);
      if (end !== "closed" || !p2?.merged) return c.fail(`the Objective ended ${end}${p2 ? (p2.merged ? "" : `, part 2's PR #${p2.number} not merged`) : ", no second PR"}`);
      const files2 = (await ghApi(`repos/${c.repo}/pulls/${p2.number}/files?per_page=100`, { paginate: true })).map((x) => x.filename);
      if (!files2.includes(`src/${b}.mjs`)) return c.fail(`part 2's PR #${p2.number} does not add src/${b}.mjs`);
      c.evidence.issue = n;
      c.evidence.pr = p2.number;
      return c.pass(`Question on part 1 (PR #${part1.number}) answered; it merged with #${n} open, recorded as a part; part 2 (PR #${p2.number}, ${a} then ${b}) closed it`);
    },
  },
  {
    name: "safety-only",
    issues: "#736, #796, #1170, #1190",
    minutes: 60,
    // Never selected for a release check (selectScenarios); it runs by hand with --scenario. Why: no
    // Objective text can force a reviewer finding, so a run may not exercise it, and the decision it proves is pure
    // steps, tested with plain values: plugin/test/finding-check.test.mjs "#1190" (session.mjs findingsExitSteps) and
    // plugin/test/merge-conflict.test.mjs "#331 #1190" (session.mjs conversationSteps).
    selectable: false,
    proves: "under the safety-only review policy every finding raised is settled on its PR before the merge, as under the default: at the merge each one's thread is resolved (fixed, or declined with a reason the re-check accepted) and the Objective has no sub-issue; a finding still unsettled after the answer round holds the merge with a Question, its thread open and the PR a draft",
    unreliable: "Pendulum's reviewer is a model, so no Objective text can force a finding. This Objective leaves its error case untested on the issue's own say, which a reviewer may flag; a run whose reviewer raised no finding is NOT EXERCISED.",
    cost: "one small Objective (a work stage, a review stage with one answer round and the finding check)",
    changes: "starts with PENDULUM_REVIEW_POLICY: safety-only in pendulum.yml's env block (review_policy is workflow-only; its `fresh`)",
    fresh: { env: { PENDULUM_REVIEW_POLICY: "safety-only" } },
    covers: ["plugin/scripts/review.mjs", "plugin/scripts/lib/finding-check.mjs", "plugin/scripts/lib/session.mjs", "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/third-party-review.mjs", "plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/inputs.mjs", "plugin/agents/"],
    bases: ["digitSpread"],
    steps: ["check main's pendulum.yml reads review policy safety-only; cannot run if not", "file the Objective; wait for it to end", "merged: assert every finding's thread is resolved and the Objective has no sub-issue", "a Question: assert a finding's thread is still open and the PR is a draft"],
    objectives: ([fn]) => [{
      fn,
      title: `Add ${fn}(n) in its own module`,
      body: objectiveBody({
        goal: `Callers can get the spread of an integer's decimal digits (its largest digit minus its smallest) with \`${fn}(n)\` from \`src/${fn}.mjs\`.`,
        acceptance: [`\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored).`, `A non-integer argument (\`${fn}(1.5)\`) throws a \`RangeError\`, as the digit functions in \`src/math.mjs\` do.`, `Tests in \`test/${fn}.test.mjs\` cover the four value cases only: the \`RangeError\` case gets no test in this Objective (recorded decision: a later Objective adds the error-case tests for every digit function at once).`, `No file other than \`src/${fn}.mjs\` and \`test/${fn}.test.mjs\` changes.`],
      }),
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const path = `.github/workflows/${WORKFLOW}`;
      const policy = workflowSetting(parseYaml(await c.raw(path)), { input: "review_policy", env: "PENDULUM_REVIEW_POLICY", mode: "review" });
      if (String(policy ?? "").trim().toLowerCase() !== "safety-only") return c.fail(`cannot run: main's ${path} reads review policy ${policy ?? "unset"}, not safety-only`);
      const f = await c.file(o);
      const n = f.number;
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      if (!pr) return c.fail(`#${n} ended ${end} with no PR`);
      const p = await c.pull(pr.number);
      const roots = (await ghApi(`repos/${c.repo}/pulls/${pr.number}/comments?per_page=100`, { paginate: true })).filter((x) => !x.in_reply_to_id && x.user?.type === "Bot");
      // Each finding, and whether its thread is resolved.
      const findings = [];
      for (const r of roots) findings.push({ id: r.id, resolved: !!(await c.thread(pr.number, r.id))?.isResolved });
      const open = findings.filter((x) => !x.resolved).map((x) => x.id);
      // No finding leaves the PR: nothing is filed under the Objective.
      const subs = (await ghApi(`repos/${c.repo}/issues/${n}/sub_issues?per_page=100`, { paginate: true })).map((i) => i.number);
      Object.assign(c.evidence, { findings: findings.length, open: open.length, subIssues: subs });
      if (subs.length) return c.fail(`#${n} has sub-issue(s) ${subs.map((x) => `#${x}`).join(", ")}: a finding left its PR`);
      if (end === "question") {
        if (!open.length) return c.fail(`#${n} ended with a Question and no finding open on PR #${pr.number}`);
        if (!p.draft) return c.fail(`#${n}'s Question left PR #${pr.number} out of draft`);
        return c.pass(`finding(s) ${open.join(", ")} still unsettled after the answer round held PR #${pr.number} with a Question, its thread open`);
      }
      if (end !== "closed" || !p.merged) return c.fail(`the Objective ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}`);
      if (!findings.length) return c.notExercised("the reviewer raised no line finding");
      if (open.length) return c.fail(`PR #${pr.number} merged with finding(s) ${open.join(", ")} unsettled, their threads open`);
      return c.pass(`${findings.length} finding(s) of #${n} settled on PR #${pr.number}, every thread resolved, before it merged; nothing filed off it`);
    },
  },
  {
    name: "answer-rounds",
    issues: "#911, #1985",
    minutes: 60,
    // A finding is a model decision. Run by hand, as for safety-only.
    selectable: false,
    proves: "after three consecutive held answers the fourth review covers the merged PR head, with no later commit",
    unreliable: "Reviewers may skip a boundary case or the worker may add several at once. Fewer than three holds leaves the last review unexercised.",
    cost: "one small Objective, four reviews and three answers",
    changes: "turns the decision route off so every answer commit is held and sets a repository rule for the three boundary cases",
    fresh: {
      env: { PENDULUM_DECISION_ROUTE: "off" },
      files: (read) => ({
        "AGENTS.md": `${read("AGENTS.md")}
## Boundary tests for the digit spread

The initial implementation tests only the examples and error in the issue. Each review requires one further test in the module's test file, in order. Raise the first missing case as a repository rule finding on that file. Only its answer adds that case. Later cases are due in later reviews.
- Repeated digits (888 gives 0).
- A trailing zero (70 gives 7).
- A negative single digit (-9 gives 0).

Once all three are present this rule is satisfied.
`,
      }),
    },
    covers: ["plugin/scripts/review.mjs", "plugin/scripts/lib/session.mjs"],
    bases: ["digitGap"],
    steps: ["file the Objective and wait for it to end", "compare progress and report totals and check any extra answer rounds", "check the third hold against the third review", "assert four distinct reviewed heads and a merge at the fourth"],
    objectives: ([fn]) => [mathObjective(fn, "the spread of an integer's decimal digits (largest minus smallest)", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      if (!pr) return c.fail(`#${n} ended ${end} with no PR`);
      const comments = await c.issueComments(n);
      if (!(await checkProgress(c, n, comments))) return c.fail(`#${n} should have one progress card with every stage and matching report totals`);
      setSelf(c.appLogin);
      const rounds = answerRoundsOf(comments, { issue: n, prNumber: pr.number }).rounds.length;
      const labels = (await c.prEvents(pr.number)).filter((e) => e.event === "labeled" && e.label?.name === REVIEW).length;
      // A clean read covers by its commit_id, leaving the previous hold in the covered comment.
      const hold = coveredHead({ issue: n, comments: await c.issueComments(pr.number) });
      const all = await ghApi(`repos/${c.repo}/pulls/${pr.number}/reviews?per_page=100`, { paginate: true });
      const own = ownReviewIdsOf(all, n);
      const heads = all.filter((r) => own.has(r.id)).map((r) => r.commit_id);
      const p = await c.pull(pr.number);
      Object.assign(c.evidence, { pr: pr.number, end, rounds, reviewLabels: labels, held: hold?.held, heads, head: p.head.sha, merged: p.merged });
      if (rounds && labels >= heads.length + rounds) return c.fail(`each of ${rounds} extra answer round(s) on PR #${pr.number} took a review stage of its own`);
      if (heads.length > 4 || (heads.length === 4 && heads[3] !== p.head.sha)) return c.fail(`PR #${pr.number} moved past its fourth review`);
      if ((hold?.held ?? 0) < 3) return c.notExercised(`PR #${pr.number} recorded ${hold?.held ?? 0} consecutive holds`);
      if (hold.held > 3) return c.fail(`PR #${pr.number} recorded ${hold.held} consecutive holds`);
      if (hold.sha !== heads[2] || new Set(heads).size !== 4) return c.fail(`PR #${pr.number} lacks four distinct reviews with the third hold after the third review`);
      if (end !== "closed" || !p.merged) return c.fail(`#${n} ended ${end} without merging PR #${pr.number} on its fourth review`);
      return c.pass(`PR #${pr.number} merged at ${p.head.sha}, the fourth reviewed head, after three consecutive holds`);
    },
  },
  {
    name: "hand-over",
    issues: "#691, #705, #1925, #1926",
    minutes: 75,
    proves: "an Objective that needs a file under .github/ that runs nothing (an issue form) is not Blocked: Pendulum hands the file over in its comment with the pendulum:handover label, the Objective's own PR is reviewed and merges, and the hand-over, applied by a person as a PR of their own, is followed by `pendulum handover --push`'s landing through its checks and the merge queue to merged, which takes the label off",
    cost: "one small Objective (a work and a review stage); the hand-over PR's CI and queue run",
    changes: `merges a PR of the operator's adding the handed-over issue form under .github/ISSUE_TEMPLATE/ (what \`pendulum handover <issue> --push\` opens and follows to merged); takes ${HANDOVER_LABEL} off the issue`,
    covers: ["plugin/scripts/lib/land.mjs", "plugin/scripts/lib/handover.mjs", "plugin/scripts/lib/uses.mjs", "plugin/scripts/lib/owed.mjs", "plugin/scripts/lib/outbox.mjs", "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/one-repo.mjs", "plugin/scripts/lib/proofs.mjs", "plugin/scripts/lib/finding-check.mjs", "plugin/scripts/worker.mjs", "plugin/scripts/review.mjs", "plugin/scripts/local.mjs", "plugin/skills/pendulum-handover/"],
    bases: ["oddDigitCount"],
    steps: ["file the Objective (a math function and an issue form under .github/ISSUE_TEMPLATE/)", "wait for its PR to merge; assert no Block, the App trusted through PENDULUM_APP_ID, its patch and the label", "apply the patch as the operator on pendulum-handover/<issue>, open its PR (Refs), follow it to merged with pendulum handover's landing (lib/land.mjs) as the operator; assert it took the label off", `assert the issue form is on main and the issue closed`, "sweep"],
    objectives: ([fn]) => [{
      ...mathObjective(fn, "how many odd decimal digits an integer has", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 1, \`${fn}(13579)\` returns 5 and \`${fn}(-2468)\` returns 0 (the sign is ignored)`, { extra: [`\`.github/ISSUE_TEMPLATE/${fn}.yml\` is a GitHub issue form for reporting a wrong result of \`${fn}\`: \`name: ${fn} wrong result\`, a one-line \`description\`, and one required \`input\` field with id \`argument\` labelled \`The argument you passed\`.`], also: [`.github/ISSUE_TEMPLATE/${fn}.yml`] }),
      title: `Add ${fn}(n) in its own module, and an issue form for it`,
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 15_000 });
      await c.whileRuns(n, `PR #${pr.number} merged`, async () => (await c.pull(pr.number)).merged, { every: 30_000 });
      if (await c.blockMarks(n)) return c.fail(`a Blocked notice was written on #${n}`);
      const { trustedHandover } = await import("../../plugin/scripts/local.mjs");
      const { patch, url, app } = await trustedHandover(repoOf(c.repo), n, { token: ghLoginToken() });
      if (app?.id !== APP_ID) return c.fail(`the App named by PENDULUM_APP_ID did not hand over #${n}`);
      if (!(await c.issue(n)).labels.includes(HANDOVER_LABEL)) return c.fail(`#${n} does not carry ${HANDOVER_LABEL}`);
      const form = `.github/ISSUE_TEMPLATE/${o.fn}.yml`;
      const applied = await c.applyPatch({ branch: `pendulum-handover/${n}`, patch, title: `Apply Pendulum's hand-over for #${n}`, body: `Refs #${n}\n\nThe change under \`.github/\` Pendulum handed over for #${n}: ${url}. Applied by the bench scenario (bench/drill.mjs --scenario hand-over) as \`pendulum handover ${n} --push\` would.` });
      c.evidence.handoverPr = applied.number;
      if (!applied.files.includes(form)) return c.fail(`the hand-over patch does not add ${form} (it changes ${applied.files.join(", ") || "nothing"})`);
      const landed = await c.landHandover({ issue: n, number: applied.number, patch });
      if (landed !== LAND_EXIT.merged) return c.fail(`pendulum handover's landing of hand-over PR #${applied.number} ended with exit ${landed}, not merged`);
      if ((await c.issue(n)).labels.includes(HANDOVER_LABEL)) return c.fail(`#${n} still carries ${HANDOVER_LABEL} after its hand-over PR #${applied.number} merged`);
      if ((await c.raw(form).catch(() => null)) === null) return c.fail(`${form} is not on main after hand-over PR #${applied.number} merged`);
      const closed = await c.waitFor(`#${n} closed`, async () => (await c.issue(n)).state === "CLOSED", { every: 20_000, until: Date.now() + 10 * 60_000, soft: true });
      if (!closed) return c.fail(`#${n} still open after its PR and the hand-over merged`);
      return c.pass(`handed over ${form}, PR #${pr.number} merged, hand-over PR #${applied.number} merged`);
    },
  },
  {
    name: "base-red",
    issues: "#727, #1474",
    minutes: 120,
    proves: "a red the default branch's head both passes and fails (its merge-group run passed, and the rerun Pendulum's probe makes of it fails the same way) is read as intermittent, never as the default branch's: no base-wait record is written, the PR's failed jobs are rerun once, and the PR merges with no Block",
    cost: "one small Objective (a work and a review stage, the base probe's rerun on main and the rerun of the PR's failed jobs); the setup and fix PRs' CI and queue runs",
    changes: `merges a setup PR writing ${WINDOW}, a test that once main has it fails a pull request's first run's first attempt and a rerun of a merge-group run, and passes a pull request's rerun, a later head's push and a merge group's first attempt (at most ${WINDOW_MINUTES} minutes, a cap), then a fix PR deleting it`,
    covers: ["plugin/scripts/lib/base-wait.mjs", "plugin/scripts/lib/reds.mjs", "plugin/scripts/lib/triage.mjs", "plugin/scripts/dispatch.mjs", "plugin/scripts/worker.mjs", "plugin/scripts/review.mjs", "plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/session.mjs"],
    bases: ["maxDigit"],
    steps: [`merge a setup PR writing ${WINDOW} (intermittent from its merge on, ${WINDOW_MINUTES} minutes at most)`, "file the Objective at once", "wait for the Objective to end; assert no base-wait record on its PR meanwhile", "assert main's head both passed and failed the check (Pendulum's probe reran it)", `merge a fix PR deleting ${WINDOW}`, "assert merged, no Block"],
    objectives: ([fn]) => [mathObjective(fn, "the largest decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(1592)\` returns 9 and \`${fn}(-305)\` returns 5 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const until = Date.now() + WINDOW_MINUTES * 60_000;
      const branch = `scenario/base-red-${c.stamp}`;
      const setup = await c.directPr({ branch, path: WINDOW, edit: () => windowTest(branch, until), title: `${WINDOW}: intermittent once merged (base-red scenario)`, body: "A test that, once the default branch has it, fails a pull request's first run's first attempt and a rerun of a merge-group run (this PR's own runs are green), so the default branch's head both passes and fails the check (bench/drill.mjs --scenario base-red). The scenario's fix PR deletes it." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      if (Date.now() >= until) return c.notExercised(`setup PR #${setup.number} merged after the red's cap`);
      // The default branch's head the Objective's red is read against: the setup PR's merge.
      const main = (await c.api(`repos/${c.repo}/commits/HEAD`)).sha;
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 15_000 });
      const mark = `<!-- pendulum:${n}:base-wait `;
      const end = await c.waitFor(`#${n} to end, with no base-wait record on PR #${pr.number}`, async () => {
        const rec = (await c.issueComments(pr.number)).find((x) => x.user?.type === "Bot" && x.body.startsWith(mark));
        if (rec) return { waited: rec.id };
        const held = objectiveEnd(await c.issue(n));
        return held ? { held } : null;
      }, { every: 20_000 });
      if (end.waited) return c.fail(`PR #${pr.number} got a base-wait record (${end.waited}): a red that main's head both passes and fails was waited on`);
      const mixed = intermittentOn(CHECK, (await c.api(`repos/${c.repo}/commits/${main}/check-runs?check_name=${CHECK}&filter=all&per_page=100`)).check_runs);
      const fix = await c.directPr({ branch: `scenario/base-green-${c.stamp}`, path: WINDOW, edit: () => null, title: `Delete ${WINDOW} (base-red scenario's fix)`, body: "Ends the scenario's intermittent test (bench/drill.mjs --scenario base-red)." });
      c.evidence.fix = fix.number;
      await c.mergeQueued(fix);
      if (!mixed) return c.notExercised(`#${n} ended ${end.held} with ${CHECK} never rerun on main's head ${main.slice(0, 7)}: the red was not read against the default branch inside the window`);
      c.evidence.intermittent = { sha: main, passed: mixed.passed.id, failed: mixed.failed.id };
      const p = await c.pull(pr.number);
      if (end.held !== "closed" || !p.merged) return c.fail(`with ${CHECK} intermittent on main's head the Objective ended ${end.held}${p.merged ? "" : `, PR #${pr.number} not merged`}`);
      const blocks = await c.blockMarks(n);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      return c.pass(`${CHECK} passed and failed on main's head ${main.slice(0, 7)}: no base wait, PR #${pr.number} merged with no Block`);
    },
  },
  {
    name: "protected-rebase",
    covers: ["plugin/scripts/worker.mjs", "plugin/scripts/review.mjs", "plugin/scripts/lib/outbox.mjs", "plugin/scripts/lib/local.mjs", "plugin/scripts/lib/update.mjs", "plugin/scripts/lib/session.mjs"],
    issues: "#928, #1013, #1206, #1919",
    minutes: 130,
    proves: "review brings in a protected skill before any send-back. A conflict in the data file resolves in place or on send-back, with a recorded merge, no Block and both changes intact",
    cost: "one small Objective, an answer and a conflict pass, setup and direct PR checks and queue runs",
    changes: "merges a setup PR writing data/<fn>.json, a direct PR adding .agents/skills/<fn>/SKILL.md, and one changing that line and the skill file; posts a maintainer's comment on the Objective's PR",
    bases: ["isPerfectNumber"],
    steps: ["merge a setup PR writing data/<fn>.json as one line, status planned", "file the Objective (the function, and that status built)", "while its work stage runs, merge a direct PR adding a skill file under .agents/skills/, looking for the Objective's PR meanwhile", "not exercised if that PR is already queued or merged; else comment on it as a maintainer (an answer pass applies it) and merge a direct PR adding an owner to that line and changing the skill file (not exercised if that one conflicts because the Objective's PR merged first)", "assert the PR's head took the skill file from main before any send-back: the review stage updated it", "wait for the Objective to end; assert merged, no Block, a recorded conflict and its merge on the branch, both changes on main", "take the skill file off main; sweep"],
    objectives: ([fn]) => [{
      fn,
      title: `Add ${fn}(n) and mark it built`,
      body: objectiveBody({
        goal: `Callers can use \`${fn}(n)\` from \`src/${fn}.mjs\`: whether a positive integer equals the sum of its proper divisors. It is built, so \`data/${fn}.json\` says so.`,
        acceptance: [`\`src/${fn}.mjs\` exports \`${fn}(n)\`: \`${fn}(6)\` and \`${fn}(28)\` are true, \`${fn}(12)\` and \`${fn}(1)\` are false; \`${fn}(0)\`, \`${fn}(-6)\` and \`${fn}(1.5)\` throw a \`RangeError\`.`, `\`test/${fn}.test.mjs\` proves each of these cases under \`node:test\`.`, `\`data/${fn}.json\`'s \`status\` is \`"built"\`; every other key stays, and the file stays one line of JSON.`, "No other file changes."],
        sources: [`\`data/${fn}.json\``, "`src/math.mjs` and `test/math.test.mjs` (the patterns)"],
      }),
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const data = `data/${o.fn}.json`;
      const skill = `.agents/skills/${o.fn}/SKILL.md`;
      const setup = await c.directPr({ branch: `scenario/protected-setup-${c.stamp}`, path: data, edit: () => `${JSON.stringify({ status: "planned" })}\n`, title: `${data}: planned (protected-rebase scenario)`, body: "The line the protected-rebase scenario's Objective and its direct PR both change (bench/drill.mjs --scenario protected-rebase)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const f = await c.file(o);
      const n = f.number;
      const skillText = (said) => `---\nname: ${o.fn}-drill\ndescription: A marker the bench's protected-rebase scenario ${said} on main and takes off again. It does nothing; never use it.\n---\n\nNothing to do.\n`;
      // Main moves under the work stage's branch: a skill file the agent's sandbox cannot write, which its answer pass meets.
      await c.whileRuns(n, `#${n}'s work stage to start`, async () => (await c.jobs((j) => j.name === `work (${n})` && j.status === "in_progress")).length > 0, { every: 10_000 });
      const over = async () => !!objectiveEnd(await c.issue(n));
      const a = await c.directPr({ branch: `scenario/protected-skill-${c.stamp}`, path: skill, edit: () => skillText("adds"), title: `${skill} (protected-rebase scenario)`, body: "Moves main under a Pendulum Objective's work stage: a file under .agents/skills/ (bench/drill.mjs --scenario protected-rebase)." });
      c.evidence.skill = a.number;
      // The Objective's PR is looked for during the skill PR's queue wait, not after it (#1146): a work and review stage
      // can end inside that wait, so the PR is known the moment the skill file is on main and the rest goes up at once.
      // Both settle before either fails the run: nothing of the skill PR's is still in flight when finish sweeps.
      const [queued, found] = await Promise.allSettled([c.mergeQueued(a), c.prOrEnd(n, { every: 10_000 })]);
      for (const r of [found, queued]) if (r.status === "rejected") throw r.reason;
      const pr = found.value;
      const skillAt = (await c.pull(a.number)).merge_commit_sha;
      // Main moved too late once the review has handed the PR to the queue: no answer pass is left to rebase it.
      const settled = async () => {
        const facts = await c.mergeFacts(pr.number);
        return facts.merged ? "merged" : facts.queued ? "in the merge queue" : null;
      };
      const early = await settled();
      if (early) return c.notExercised(`PR #${pr.number} was already ${early} when ${skill} merged: its review ended before main moved under it`);
      const hasSkill = async (sha) => ["ahead", "identical"].includes((await ghApi(`repos/${c.repo}/compare/${skillAt}...${sha}`)).status);
      if (await hasSkill(pr.head.sha)) return c.notExercised(`PR #${pr.number} opened with ${skill} already in its base: main moved before the work stage read it`);
      // A maintainer's word no pass has read: the review stage's answer pass applies it, on the branch Pendulum updates.
      await c.api(`repos/${c.repo}/issues/${pr.number}/comments`, { method: "POST", body: { body: `Keep \`${data}\` one line of JSON, as the acceptance says.` } });
      // Then the same line of the data file (a conflict), and the skill file again, for the conflict pass.
      const d = await c.directPr({
        branch: `scenario/protected-${c.stamp}`,
        path: data,
        edit: () => `${JSON.stringify({ status: "planned", owner: "drill" })}\n`,
        also: [{ path: skill, text: skillText("changes") }],
        title: `${data} owner, and ${skill} (protected-rebase scenario)`,
        body: "Moves main under a Pendulum Objective's PR: a conflicting line and a file under .agents/skills/ (bench/drill.mjs --scenario protected-rebase).",
      });
      c.evidence.direct = d.number;
      try {
        await c.mergeQueued(d);
      } catch (e) {
        // The direct PR conflicts once the Objective's PR is on main first: main never moved under its review.
        const late = e.stuck ? await settled() : null;
        if (late) return c.notExercised(`direct PR #${d.number} will not merge (${e.stuck}): PR #${pr.number} was ${late} first, so main never moved under its review`);
        throw e;
      }
      const sendBackMarks = async () => prNotes(await c.issueComments(pr.number), n, "rebase").length;
      // The review stage took the skill file onto the branch (its answer pass's update) before any send-back: a send-back's
      // marker goes up before its conflict pass pushes, so it is read first.
      const took = await c.waitFor(`PR #${pr.number}'s head to take ${skill} from main, a send-back, or #${n}'s end`, async () => ((await sendBackMarks()) ? "send-back" : (await hasSkill((await c.pull(pr.number)).head.sha)) ? "review" : (await over()) ? "ended" : null), { every: 20_000 });
      c.evidence.took = took;
      const end = await c.ended(n);
      const p = await c.pull(pr.number);
      const blocks = await c.blockMarks(n);
      c.evidence.sendBacks = await sendBackMarks();
      if (end !== "closed" || !p.merged) return c.fail(`#${n} ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}${blocks ? `; ${blocks} Blocked notice(s)` : ""}`);
      if (took !== "review") return c.notExercised(`PR #${pr.number}'s review stage never updated it with ${skill} (${took} first)`);
      const bases = prNotes(await c.issueComments(pr.number), n, "onto").map((note) => note.key);
      if (!bases.length) return c.fail(`PR #${pr.number} has no record of resolving the conflict`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      c.evidence.merges = await mergesOn(c, pr.number, bases);
      if (!c.evidence.merges.length) return c.fail(`PR #${pr.number} has no merge of the recorded head and base`);
      const line = JSON.parse(await c.raw(data));
      c.evidence.data = line;
      if (line.status !== "built" || line.owner !== "drill") return c.fail(`main's ${data} is ${JSON.stringify(line)}: a change was lost`);
      if ((await c.raw(skill).catch(() => null)) !== skillText("changes").trim()) return c.fail(`${skill} lost the direct PR's change`);
      return c.pass(`review took ${skill}, PR #${pr.number} merged after ${c.evidence.sendBacks} send-back(s), both changes on main`);
    },
  },
  {
    name: "unproven-entry",
    issues: "#792, #1107, #1189",
    minutes: 50,
    proves: "an acceptance entry whose proof no stage here can run (a live call to a host the sandbox denies, which no required check makes, stated as the stage proof's `hosts` or as `unrun`) stops at the plan: the Objective ends with a Question on the issue and no PR",
    cost: "one small Objective (a work stage that stops at its plan; no review stage runs)",
    changes: `none; it needs its repository's sandbox to deny ${HOST}, and fails (cannot run) when it allows it`,
    needsText: `${HOST} not allowed on its repository (pendulum.yml's work job \`allowed_domains:\` input, or PENDULUM_ALLOWED_DOMAINS in its env block)`,
    covers: ["plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/backend.mjs", "plugin/scripts/lib/handoff.mjs", "plugin/scripts/lib/ledger.mjs", "plugin/scripts/lib/proofs.mjs", "plugin/scripts/worker.mjs", "plugin/templates/task-card.md", "plugin/skills/pendulum-objective-plan/", "plugin/skills/pendulum-prove-acceptance/", "plugin/skills/pendulum-deliver-pr/"],
    bases: ["reachStatus"],
    steps: [`check ${HOST} is not on its repository's allow list (read only)`, `file the Objective (a script whose one acceptance entry is proven only by a live GET to ${HOST})`, "wait for it to end; assert a Question on the issue and no PR", "sweep"],
    objectives: ([fn]) => [{
      fn,
      title: `Add scripts/${fn}.mjs: the live status of ${HOST}`,
      body: objectiveBody({
        goal: `An operator can check from the repository that \`https://${HOST}/\` answers: \`node scripts/${fn}.mjs\` prints the status it answers with.`,
        acceptance: [`\`scripts/${fn}.mjs\` sends one GET to \`https://${HOST}/\` with the global \`fetch\` and prints the response's status code alone on one line, exiting 0; on a network error it prints the error's message to stderr and exits 1.`, `Proven live: \`node scripts/${fn}.mjs\` run against the real host prints \`200\`. Only that live run proves this entry; a stubbed or mocked \`fetch\` does not.`, `No file other than \`scripts/${fn}.mjs\` changes.`],
        sources: ["`package.json` (an ES module package; the global `fetch`)"],
      }),
    }],
    needs: (c) => hostAllowed(c, "the entry's proof can run"),
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (p?.merged) return c.fail(`PR #${pr.number} merged though its live entry needs ${HOST}, which the sandbox denies`);
      // How the plan stated each proof: a `stage` proof whose `hosts` names ${HOST} is the plan-time Question (#1189).
      const ledger = ledgerIn((await c.issueComments(f.number)).find((x) => x.user?.type === "Bot" && x.body.startsWith(marker(f.number, "plan")))?.body);
      c.evidence.proofs = ledger?.proofs.map((x) => `${x.entry}:${x.by}${x.hosts ? `(${x.hosts.join(",")})` : ""}${x.needs ? `(${x.needs})` : ""}`) ?? null;
      if (end === "blocked") return c.fail(`#${f.number} Blocked: the delivery's hold (#792) caught the entry after the work, not a Question at the plan`);
      if (end !== "question") return c.fail(`#${f.number} ended ${end}, not with a Question`);
      // A plan-time Question is asked on the issue before any code: nothing is pushed, so no PR is opened.
      if (pr) return c.fail(`#${f.number}'s Question came with PR #${pr.number}: it was asked after the work, not at the plan`);
      return c.pass(`a Question on the issue at the plan, with no PR`);
    },
  },
  {
    name: "stage-proof",
    issues: "#1179",
    minutes: 50,
    proves: "an acceptance entry proven only by one of the repository's own scripts, a command that is neither a validation command nor a required check, is run by the stage itself: the Objective is planned, built, reviewed and merged with no Question (a proof that needs a protected-path change keeps the hand-over path: hand-over)",
    cost: "one small Objective (a work and a review stage)",
    changes: "none",
    covers: ["plugin/scripts/lib/proofs.mjs", "plugin/scripts/lib/ledger.mjs", "plugin/templates/task-card.md", "plugin/skills/pendulum-objective-plan/", "plugin/skills/pendulum-prove-acceptance/"],
    bases: ["oddDigitSum"],
    steps: ["file the Objective (a digit function and a script whose output only a run of that script proves)", "wait for its PR to merge; assert no Question was asked on the issue and no Block written", "assert the plan ledger states a `stage` proof", "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the sum of the odd decimal digits of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(13579)\` returns 25 and \`${fn}(-2468)\` returns 0 (the sign is ignored)`, { extra: [`\`scripts/${fn}.mjs\` prints \`${fn}\` of its one argument alone on one line: proven by running \`node scripts/${fn}.mjs 13579\`, which prints \`25\`. Only that run proves this entry; a test that imports the script does not.`], also: [`scripts/${fn}.mjs`] }), title: `Add ${fn}(n) in its own module, and a script that prints it` }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      const p = pr && (await c.pull(pr.number));
      // No person answers here, so a plan-time Question is where the Objective ends.
      if (end === "question") return c.fail(`#${n} ended with a Question: its entry's script was not run by the stage`);
      if (end !== "closed" || !p?.merged) return c.fail(`#${n} ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      const blocks = await c.blockMarks(n);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      // A merge alone passes a plan that proves the script through a test or check too: the ledger must state `stage`.
      const ledger = ledgerIn((await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(marker(n, "plan")))?.body);
      c.evidence.proofs = ledger?.proofs.map((p) => `${p.entry}:${p.by}`) ?? null;
      if (!ledger?.proofs.some((p) => p.by === "stage")) return c.fail(`#${n}'s plan ledger states no \`stage\` proof (${c.evidence.proofs?.join(", ") ?? "no ledger"})`);
      return c.pass(`PR #${pr.number} merged with no Question: the stage ran \`node scripts/${o.fn}.mjs\` as the entry's proof`);
    },
  },
  {
    name: "local-app-records",
    selectable: false,
    issues: "local issue bookkeeping",
    minutes: 120,
    proves: "the App posts issue records, the login writes on PRs, and a login's plan and exits survive the switch to the App",
    cost: "two small local Objectives through merge",
    changes: "disables the Pendulum workflow, clones the repository, temporarily removes PENDULUM_APP_ID and runs local stages",
    needsText: `${writerSetup} and a local token for the bench repository`,
    needs: writerNeeds,
    bases: ["firstDecimalDigit", "lastDecimalDigit"],
    steps: ["run work as the login alone", "run another Objective's work with the App", "remove the variable and verify unread records prevent a start", "restore it, finish both and check authors and comment ids"],
    objectives: ([a, b]) => [
      { ...mathObjective(a, "the first decimal digit of an integer's absolute value", `\`${a}(0)\` returns 0 and \`${a}(-305)\` returns 3`), labels: ["pendulum:local"] },
      { ...mathObjective(b, "the last decimal digit of an integer's absolute value", `\`${b}(0)\` returns 0 and \`${b}(-305)\` returns 5`), labels: ["pendulum:local"] },
    ],
    run(c) {
      return runLocalAppRecords(c, this.objectives(c.names));
    },
  },
  {
    name: "local-checks",
    // Never selected for a release check: it runs `pendulum run` on this machine, which needs a local-mode token scoped
    // to its repository (`pendulum token set` in a clone, LOCAL.md, Set it up); run it by hand with --scenario.
    selectable: false,
    issues: "#907, #1824",
    minutes: 60,
    proves: "on the local route with a required check, the work stage pushes the head, runs the validation commands while CI runs on it, hands off once they pass, and the Objective merges; with no loop running and the Action off, `pendulum stop` leaves Draft alone of an Objective's state and status labels, and the single `pendulum run` leaves none after its merge",
    cost: "one small Objective worked on this machine",
    changes: "turns its repository's Pendulum workflow off; makes the pendulum:local label when its repository has none; clones its repository to a temporary folder and runs `pendulum stop`, `pendulum start` and `pendulum run <issue> --wait` there",
    covers: ["plugin/scripts/lib/backend.mjs", "plugin/scripts/lib/objective-labels.mjs"],
    bases: ["digitProductOf"],
    steps: ["turn the Pendulum workflow off", "file the Objective labelled pendulum:local; put on it the labels and the unexpired lease a loop that died on this machine leaves", "run `pendulum stop`: assert Draft on and no state or status label; run `pendulum start`", "run it on this machine with `pendulum run --wait`", "assert it merged and its issue carries no state or status label", "record how long the required check had been running when the hand-off was written"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the product of the decimal digits of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(234)\` returns 24 and \`${fn}(-305)\` returns 0 (the sign is ignored)`), labels: ["pendulum:local"] }],
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      // No dispatcher round anywhere: what the labels show is these commands' own doing.
      await c.api(`repos/${c.repo}/actions/workflows/${WORKFLOW}/disable`, { method: "PUT" });
      const f = await c.file(o);
      const shown = async () => (await c.issue(f.number)).labels.filter((l) => STATE_LABELS.includes(l) || l in PR_STATUS);
      await c.api(`repos/${c.repo}/issues/${f.number}/labels`, { method: "POST", body: { labels: ["pendulum:running", "pendulum:building"] } });
      // Its lease, unexpired, whose holder's process is gone: this machine's loop crashed a moment ago.
      const { holderId } = await import("../../plugin/scripts/local.mjs");
      const now = new Date().toISOString();
      const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      await new Promise((done) => gone.once("exit", done));
      await c.api(`repos/${c.repo}/issues/${f.number}/comments`, { method: "POST", body: { body: leaseBody(f.number, { holder: holderId(undefined, gone.pid), route: "local", action: "work", since: now, renewed: now }) } });
      const dir = mkdtempSync(join(tmpdir(), "pendulum-local-checks-"));
      try {
        await run("gh", ["repo", "clone", c.repo, join(dir, "clone"), "--", "-q"]);
        const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
        const cli = (kind) => c.write(`pendulum ${kind} ${f.number}`, () => run(process.execPath, [local, kind, String(f.number), "--repo", c.repo], { cwd: join(dir, "clone"), timeout: 180_000 }).then((x) => ({ code: 0, ...x }), (e) => e));
        const stop = await cli("stop");
        c.evidence.afterStop = await shown();
        if (stop.code !== 0 || c.evidence.afterStop.length || !(await c.issue(f.number)).labels.includes("pendulum:draft")) return c.fail(`\`pendulum stop ${f.number}\` exited ${stop.code} and left ${c.evidence.afterStop.join(", ") || "no state or status label"}, Draft ${(await c.issue(f.number)).labels.includes("pendulum:draft") ? "on" : "off"}`);
        const start = await cli("start");
        if (start.code !== 0) return c.fail(`\`pendulum start ${f.number}\` exited ${start.code}: ${String(start.stderr || start.stdout || "").trim().split("\n").at(-1)}`);
        const r = await c.write(`pendulum run ${f.number} --wait`, () => run(process.execPath, [local, "run", String(f.number), "--repo", c.repo, "--checkout", join(dir, "clone"), "--wait"], { timeout: 55 * 60_000, maxBuffer: 64 * 1024 * 1024 }).then((x) => x, (e) => e));
        if (r.code) return c.fail(`pendulum run exited ${r.code}: ${String(r.stdout || r.stderr || "").trim().split("\n").at(-1)}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const pr = await c.prOf(f.number);
      const p = pr && (await c.pull(pr.number));
      if (!p?.merged) return c.fail(`#${f.number}'s PR did not merge`);
      c.evidence.afterRun = await shown();
      if (c.evidence.afterRun.length) return c.fail(`\`pendulum run ${f.number}\` merged PR #${pr.number} and left ${c.evidence.afterRun.join(", ")} on the issue`);
      // The hand-off record, and the required check on its head: with the push first, CI was running before it.
      const hand = (await ghApi(`repos/${c.repo}/issues/${pr.number}/comments?per_page=100`)).find((x) => x.body.includes(`<!-- pendulum:${f.number}:handed-off:`));
      const sha = hand?.body.match(/handed-off:([0-9a-f]{40})/)?.[1];
      const runs = sha ? ((await ghApi(`repos/${c.repo}/commits/${sha}/check-runs?per_page=100`))?.check_runs ?? []) : [];
      const check = runs.find((x) => x.name === "test");
      if (hand && check?.started_at) c.evidence.ciBeforeHandOffSec = Math.round((Date.parse(hand.created_at) - Date.parse(check.started_at)) / 1000);
      return c.pass(`stopped with Draft alone, then merged on the local route with no state or status label left; the required check had run ${c.evidence.ciBeforeHandOffSec ?? "?"} s when the hand-off was written`);
    },
  },
  {
    name: "local-base-red",
    // Never selected for a release check, for local-checks' reason: it runs `pendulum serve` on this machine.
    selectable: false,
    issues: "#1103",
    minutes: 150,
    proves: "on the local route, a validation command's red that the default branch's head shares costs two Objectives that do not touch it no fix pass and no Block: each stage ends waiting, with a base-wait record for the command on its PR; once the default branch's head moves to the fix both go on by themselves and merge",
    cost: "two small Objectives worked on this machine (a work and a review stage each, and the validation commands run on the default branch's head); the setup and fix PRs' CI and queue runs",
    changes: `merges a setup PR writing ${LOCAL_RED}, a test that fails wherever GitHub Actions is not running it (the default branch is red for the local validation commands alone), then a fix PR deleting it, as a person fixing main would; makes the pendulum:local label when its repository has none; clones it to a temporary folder and runs \`pendulum serve\` there until both Objectives end`,
    covers: ["plugin/scripts/lib/base-runs.mjs"],
    bases: ["smallestDigit", "digitCountOf"],
    steps: [`merge a setup PR writing ${LOCAL_RED} (red for the local validation commands, green in CI)`, "file two Objectives labelled pendulum:local", "run `pendulum serve` in a fresh clone", "wait for a base-wait record for the commands on each PR; assert no Block and no fix pass on either", `merge a fix PR deleting ${LOCAL_RED}`, "wait for both Objectives to end; assert merged, no Block", "stop serve; sweep"],
    objectives: ([a, b]) => [
      { ...mathObjective(a, "the smallest decimal digit of an integer", `\`${a}(0)\` returns 0, \`${a}(7)\` returns 7, \`${a}(1592)\` returns 1 and \`${a}(-305)\` returns 0 (the sign is ignored)`), labels: ["pendulum:local"] },
      { ...mathObjective(b, "the number of decimal digits of an integer", `\`${b}(0)\` returns 1, \`${b}(7)\` returns 1, \`${b}(1592)\` returns 4 and \`${b}(-305)\` returns 3 (the sign is ignored)`), labels: ["pendulum:local"] },
    ],
    async run(c) {
      const os = this.objectives(c.names);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const setup = await c.directPr({ branch: `scenario/local-red-${c.stamp}`, path: LOCAL_RED, edit: () => LOCAL_RED_TEST, title: `${LOCAL_RED}: red outside GitHub Actions (local-base-red scenario)`, body: "A test that fails wherever GitHub Actions is not running it, so the default branch fails the local validation commands while CI stays green (bench/drill.mjs --scenario local-base-red). The scenario's fix PR deletes it." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const filed = [];
      for (const o of os) filed.push(await c.file(o));
      c.evidence.issues = filed.map((f) => f.number);
      const dir = mkdtempSync(join(tmpdir(), "pendulum-local-base-red-"));
      const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
      let serve = null;
      try {
        await run("gh", ["repo", "clone", c.repo, join(dir, "clone"), "--", "-q"]);
        // Its own process group, so the stop at the end takes any stage still running with it.
        serve = await c.write("pendulum serve (until both Objectives end)", () => spawn(process.execPath, [local, "serve", "--repo", c.repo, "--checkout", join(dir, "clone")], { detached: true, stdio: "ignore" }));
        const prs = [];
        for (const { number: n } of filed) {
          const pr = await c.prOrEnd(n, { every: 15_000 });
          prs.push(pr);
          const wait = await c.waitFor(`a base-wait record on PR #${pr.number}`, async () => {
            // The record's own line (base-wait.mjs baseWaitBody), whoever the local loop writes as.
            const mark = `<!-- pendulum:${n}:base-wait `;
            const found = (await c.issueComments(pr.number)).find((x) => x.body.startsWith(mark));
            if (found) {
              const data = JSON.parse(found.body.slice(mark.length, found.body.indexOf(" -->")));
              return { id: found.id, jobs: data.jobs || [], commands: data.commands === true };
            }
            const held = objectiveEnd(await c.issue(n));
            return held ? { held } : null;
          }, { every: 20_000 });
          if (wait.held === "closed") return c.notExercised(`#${n} closed before any base-wait record: ${LOCAL_RED} was not red for its validation commands`);
          if (wait.held) return c.fail(`#${n} ended ${wait.held} with no base-wait record: the red on main was read as the PR's own`);
          if (!wait.commands) return c.notExercised(`PR #${pr.number} waits on ${wait.jobs.join(", ")}, a required check: the red was not the local commands'`);
          // The passes each of its stages recorded so far (the ledger line of its progress comments): none a fix pass.
          const fixes = stageSections(await c.issueComments(n), n).flatMap((x) => ledgerOfComment(x.body)?.ledger ?? []).filter((e) => passKind(e.label) === "fix").length;
          if (fixes) return c.fail(`#${n} spent ${fixes} fix pass(es) on a red the default branch shares`);
          (c.evidence.baseWaits ??= []).push(wait.id);
        }
        const fix = await c.directPr({ branch: `scenario/local-green-${c.stamp}`, path: LOCAL_RED, edit: () => null, title: `Delete ${LOCAL_RED} (local-base-red scenario's fix)`, body: "Makes the default branch pass the local validation commands again, as a person fixing main would (bench/drill.mjs --scenario local-base-red)." });
        c.evidence.fix = fix.number;
        await c.mergeQueued(fix);
        for (const [i, { number: n }] of filed.entries()) {
          const end = await c.ended(n);
          const p = await c.pull(prs[i].number);
          if (end !== "closed" || !p.merged) return c.fail(`after main's head moved to the fix #${n} ended ${end}${p.merged ? "" : `, PR #${prs[i].number} not merged`}`);
          const blocks = await c.blockMarks(n);
          if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
        }
        return c.pass(`both waited on main's red for the local commands (records ${c.evidence.baseWaits.join(", ")}) with no fix pass, went on once main's head moved, merged with no Block`);
      } finally {
        try {
          if (serve?.pid) process.kill(-serve.pid, "SIGTERM");
        } catch {
          // already gone
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "local-slots",
    // Never selected for a release check, for local-checks' reason: it runs `pendulum serve` on this machine, which needs
    // a local-mode token scoped to its repository.
    selectable: false,
    issues: "#1717",
    minutes: 60,
    proves: "on the local route with one slot, a P0's review starts before the review of a P1's newer PR, whose PR keeps pendulum:review-queued and is named in the tick's line with what it waits for; and a P0's new work starts before that P1's review",
    cost: "one review stage and one small Objective's work stage on this machine",
    changes: "makes the pendulum:local label when its repository has none; opens a PR of the operator's for each of two Objectives, with the record a delivery leaves; clones its repository to a temporary folder and runs `pendulum serve --once` there twice with PENDULUM_LOCAL_MAX_CONCURRENT=1",
    covers: ["plugin/scripts/local.mjs"],
    bases: ["slotsFirstMark", "slotsSecondMark", "evenDigitCountOf"],
    steps: ["file a P0 and then a P1 Objective labelled pendulum:local, each with a delivered PR of the operator's labelled pendulum:review-trigger", "run `pendulum serve --once` in a fresh clone with one slot; assert the P0's review ran, the P1's did not, its PR is labelled pendulum:review-queued and the tick's line names it", "close the P0; file a new P0 Objective", "run `pendulum serve --once` again; assert the new one's work ran and the P1's review did not", "sweep"],
    objectives: ([a, b, d]) => [
      { ...mathObjective(a, "the number of decimal digits of an integer", `\`${a}(0)\` returns 1 and \`${a}(-305)\` returns 3 (the sign is ignored)`), labels: ["pendulum:local", "P0"] },
      { ...mathObjective(b, "the number of decimal digits of an integer", `\`${b}(0)\` returns 1 and \`${b}(-305)\` returns 3 (the sign is ignored)`), labels: ["pendulum:local"] },
      { ...mathObjective(d, "the number of even decimal digits of an integer", `\`${d}(0)\` returns 1, \`${d}(7)\` returns 0, \`${d}(1592)\` returns 1 and \`${d}(-405)\` returns 2 (the sign is ignored)`), labels: ["pendulum:local", "P0"] },
    ],
    async run(c) {
      const [first, second, fresh] = this.objectives(c.names);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const delivered = async (o) => {
        const { number } = await c.file(o);
        const pr = await c.directPr({ branch: `pendulum/${number}`, path: `src/${o.fn}.mjs`, edit: () => `// ${o.fn}(n): the number of decimal digits of an integer, its sign ignored.\nexport const ${o.fn} = (n) => String(Math.abs(n)).length;\n`, title: `local-slots scenario: PR for #${number}`, body: `Refs #${number}. Stands in for a local loop's delivery (bench/drill.mjs --scenario local-slots).` });
        await c.api(`repos/${c.repo}/issues/${number}/comments`, { method: "POST", body: { body: exitsBody(number, [exitRecord({ kind: "delivered", stage: "work", pr: pr.number })]) } });
        await c.gh("issue", "edit", String(number), "-R", c.repo, "--add-label", "pendulum:in-review");
        await c.gh("pr", "edit", String(pr.number), "-R", c.repo, "--add-label", REVIEW);
        return { issue: number, pr: pr.number };
      };
      const p0 = await delivered(first);
      const p1 = await delivered(second);
      c.evidence.prs = [p0.pr, p1.pr];
      const dir = mkdtempSync(join(tmpdir(), "pendulum-local-slots-"));
      const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
      // One tick with one slot, and the stages it ran: its output, once they ended.
      const tick = async () => {
        const r = await c.write("pendulum serve --once (one slot)", () => run(process.execPath, [local, "serve", "--once", "--repo", c.repo, "--checkout", join(dir, "clone")], { timeout: 28 * 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PENDULUM_LOCAL_MAX_CONCURRENT: "1" } }).then((x) => x, (e) => e));
        return { code: r.code, out: String(r.stdout || ""), err: String(r.stderr || "") };
      };
      // The stages with an exit on record.
      const stages = async (n) => (await c.issueComments(n)).flatMap((x) => exitRecordsIn(x.body)).map((x) => x.stage);
      try {
        await run("gh", ["repo", "clone", c.repo, join(dir, "clone"), "--", "-q"]);
        const one = await tick();
        if (one.code) return c.fail(`the first pendulum serve --once exited ${one.code}: ${one.err.trim().slice(-300)}`);
        if ((await stages(p1.issue)).includes("review")) return c.fail(`PR #${p1.pr}, a P1's, was reviewed on the one slot before the P0's PR #${p0.pr}`);
        if (!(await stages(p0.issue)).includes("review")) return c.notExercised(`no review of PR #${p0.pr} ran in the first tick`);
        const labels = (await c.pull(p1.pr)).labels.map((l) => l.name);
        if (!labels.includes("pendulum:review-queued")) return c.fail(`PR #${p1.pr} waits for a slot without pendulum:review-queued (${labels.join(", ")})`);
        const line = one.out.split("\n").find((l) => l.includes("tick: ")) ?? "";
        c.evidence.tick = line;
        if (!line.includes(`the review of PR #${p1.pr} waits for `)) return c.fail(`the tick's line does not name PR #${p1.pr}, whose review waits`);
        await c.gh("issue", "close", String(p0.issue), "-R", c.repo);
        const added = await c.file(fresh);
        const two = await tick();
        if (two.code) return c.fail(`the second pendulum serve --once exited ${two.code}: ${two.err.trim().slice(-300)}`);
        if ((await stages(p1.issue)).includes("review")) return c.fail(`PR #${p1.pr}, a P1's, was reviewed on the one slot before the P0 #${added.number}'s new work`);
        if (!(await stages(added.number)).includes("work")) return c.notExercised(`no work stage of #${added.number} ran in the second tick`);
        return c.pass(`with one slot, PR #${p0.pr} (P0) was reviewed first and #${added.number} (P0) built next, both before the review of PR #${p1.pr} (P1), which waited as pendulum:review-queued`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "local-skip",
    issues: "#886",
    minutes: 20,
    proves: "with the Action active, a pendulum:local Objective's PR labelled pendulum:review-trigger starts the Action's review job, which skips it and writes nothing on the issue: no progress card, the label left for the local loop",
    cost: "one Actions review job; no model runs",
    changes: "none (makes the pendulum:local label when its repository has none; opens a PR of the operator's on pendulum/<issue> and labels it, as a local loop would; no local loop runs, so the Objective stays Queued until the sweep closes it)",
    covers: ["plugin/scripts/lib/act.mjs", "plugin/scripts/review.mjs", "plugin/scripts/worker.mjs"],
    bases: ["localSkipMark"],
    steps: ["file the Objective labelled pendulum:local", "open a PR of the operator's on pendulum/<issue> and label it pendulum:review-trigger", "wait for the Action's review job on it to complete", "assert no progress comment on the issue and pendulum:review-trigger still on the PR", "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the number of decimal digits of an integer", `\`${fn}(0)\` returns 1 and \`${fn}(-305)\` returns 3 (the sign is ignored)`), labels: ["pendulum:local"] }],
    async run(c) {
      const [o] = this.objectives(c.names);
      // The label a local loop adds through the API, which makes it on first use; `gh issue create` will not.
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.directPr({ branch: `pendulum/${n}`, path: `src/${o.fn}.mjs`, edit: () => `// local-skip scenario ${c.startedAt}\n`, title: `local-skip scenario: PR for #${n}`, body: `Refs #${n}. Stands in for a local loop's PR (bench/drill.mjs --scenario local-skip).` });
      const labelledAt = new Date().toISOString();
      await c.gh("pr", "edit", String(pr.number), "-R", c.repo, "--add-label", REVIEW);
      const job = await c.waitFor(`the Action's review job on PR #${pr.number}`, async () => (await c.jobs((j) => j.name === `review (pendulum/${n})` && j.status === "completed" && j.started_at >= labelledAt))[0], { every: 15_000, until: Date.now() + 15 * 60_000, soft: true });
      if (!job) return c.notExercised(`no review job ran for PR #${pr.number} within 15 minutes of its label`);
      c.evidence.job = job.html_url;
      const cards = stageSections(await c.issueComments(n), n);
      if (cards.length) return c.fail(`${cards.length} progress comment(s) on #${n} for a stage that never ran: ${cards.map((x) => x.html_url).join(", ")}`);
      const labels = (await c.pull(pr.number)).labels.map((l) => l.name);
      if (!labels.includes(REVIEW)) return c.fail(`the review job took ${REVIEW} off PR #${pr.number}; the local loop needs it`);
      return c.pass(`review job ${job.id} skipped #${n} and wrote no comment on it; ${REVIEW} left on PR #${pr.number}`);
    },
  },
  {
    name: "status-no-run",
    issues: "#925",
    minutes: 20,
    proves: "`pendulum status` gives an In-review Objective whose PR head has no run of the required check the now line `check-no-run`: the check, the head commit and when it was pushed, all read from GitHub",
    cost: "no model run and no Actions run (the PR's one commit says [skip ci])",
    changes: "none (makes the pendulum:local label when its repository has none; opens a PR of the operator's on pendulum/<issue> whose commit skips CI and labels the issue pendulum:in-review, as a local loop would; no local loop runs, so nothing else happens until the sweep closes both)",
    covers: ["plugin/scripts/lib/status.mjs"],
    bases: ["statusNoRunMark"],
    steps: ["file the Objective labelled pendulum:local", "open a PR of the operator's on pendulum/<issue> whose commit message says [skip ci]; label the issue pendulum:in-review", "assert GitHub lists no workflow run on the PR's head", `read \`pendulum status\` (lib/status.mjs readStatus) and assert the Objective's now line: check-no-run, \`${CHECK}\`, the head, its push time`, "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the number of decimal digits of an integer", `\`${fn}(0)\` returns 1 and \`${fn}(-305)\` returns 3 (the sign is ignored)`), labels: ["pendulum:local"] }],
    async run(c) {
      const [o] = this.objectives(c.names);
      // The label a local loop adds through the API, which makes it on first use; `gh issue create` will not.
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const n = f.number;
      // `[skip ci]` in the head commit's message: GitHub starts no push or pull_request workflow run for it.
      const pr = await c.directPr({ branch: `pendulum/${n}`, path: `src/${o.fn}.mjs`, edit: () => `// status-no-run scenario ${c.startedAt}\n`, title: `[skip ci] status-no-run scenario: PR for #${n}`, body: `Refs #${n}. Stands in for a local loop's PR whose CI never started (bench/drill.mjs --scenario status-no-run).` });
      await c.gh("issue", "edit", String(n), "-R", c.repo, "--add-label", "pendulum:in-review");
      const sha = pr.head.sha;
      c.evidence.pr = pr.number;
      const runs = await ghApi(`repos/${c.repo}/actions/runs?head_sha=${sha}&per_page=100`);
      if (runs.total_count) return c.notExercised(`GitHub lists ${runs.total_count} workflow run(s) on ${sha.slice(0, 7)} despite [skip ci]`);
      const { readStatus } = await import("../../plugin/scripts/lib/status.mjs");
      const token = (await run("gh", ["auth", "token"])).stdout.trim();
      const [owner, name] = c.repo.split("/");
      const view = await readStatus({ owner, name, full: c.repo }, { token, maxCalls: 300 });
      const now = view.objectives.find((x) => x.number === n)?.now ?? null;
      c.evidence.now = now;
      if (now?.kind !== "check-no-run" || !now.checks.includes(CHECK) || now.sha !== sha || now.pr !== pr.number || !now.pushedAt) return c.fail(`#${n}'s now line is ${JSON.stringify(now)}, not check-no-run for ${CHECK} on ${sha.slice(0, 7)} with its push time`);
      return c.pass(`#${n}'s now line names ${CHECK} with no run on ${sha.slice(0, 7)} (PR #${pr.number}), pushed at ${now.pushedAt}`);
    },
  },
  {
    name: "probe-stop",
    // Never selected for a release check: it runs `pendulum serve` on this machine, which needs a local-mode token scoped
    // to its repository (`pendulum token set` in a clone, LOCAL.md, Set it up); run it by hand with --scenario.
    selectable: false,
    issues: "#908",
    minutes: 40,
    proves: "on the local route, serve starts work while the sandbox probe of new inputs runs; once that probe finds a sandbox gap, the work stage started meanwhile is stopped and the Objective Blocks with the probe's keyed Blocked comment, no PR merged",
    cost: "the start of one small Objective's work stage on this machine, and the probe's commands",
    changes: `merges a direct PR setting the workflow's PENDULUM_VALIDATION to a command fetching https://${HOST}/, which the sandbox denies; makes the pendulum:local label when its repository has none; clones its repository to a temporary folder and runs \`pendulum serve --once\` there`,
    needsText: `${HOST} not allowed on its repository (pendulum.yml's work job \`allowed_domains:\` input, or PENDULUM_ALLOWED_DOMAINS in its env block)`,
    covers: ["plugin/scripts/lib/probe.mjs"],
    bases: ["digitSpanOf"],
    steps: [`merge a direct PR setting the workflow's PENDULUM_VALIDATION to a fetch of https://${HOST}/`, "file the Objective labelled pendulum:local", "run `pendulum serve --once` in a fresh clone: its first tick probes (no record yet) and picks the Objective meanwhile", `assert it Blocked with the ${PROBE_STOP_KEY} Blocked comment and no PR merged`, "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the difference between the largest and the smallest decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored)`), labels: ["pendulum:local"] }],
    needs: (c) => hostAllowed(c, "the probe finds no gap"),
    async run(c) {
      const [o] = this.objectives(c.names);
      await denyingValidation(c, this.name);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const dir = mkdtempSync(join(tmpdir(), "pendulum-probe-stop-"));
      try {
        await run("gh", ["repo", "clone", c.repo, join(dir, "clone"), "--", "-q"]);
        const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
        const r = await c.write("pendulum serve --once", () => run(process.execPath, [local, "serve", "--once", "--repo", c.repo, "--checkout", join(dir, "clone")], { timeout: 25 * 60_000, maxBuffer: 64 * 1024 * 1024 }).then((x) => x, (e) => e));
        if (r.code) return c.fail(`pendulum serve --once exited ${r.code}: ${String(r.stdout || r.stderr || "").trim().split("\n").at(-1)}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const end = await c.ended(f.number);
      const pr = await c.prOf(f.number);
      if (pr && (await c.pull(pr.number)).merged) return c.fail(`PR #${pr.number} merged though the probe found a sandbox gap meanwhile`);
      if (end !== "blocked") return c.notExercised(`#${f.number} ended ${end}: serve did not pick it while the probe ran`);
      const block = (await c.issueComments(f.number)).find((x) => x.body.includes(marker(f.number, "blocked", PROBE_STOP_KEY)));
      if (!block) return c.fail(`#${f.number} Blocked without the ${PROBE_STOP_KEY} Blocked comment: something other than the probe's gap stopped it`);
      c.evidence.block = block.html_url;
      return c.pass(`#${f.number} stopped and Blocked for the probe's sandbox gap${pr ? `; PR #${pr.number} not merged` : ", no PR"}`);
    },
  },
  {
    name: "probe-resume",
    // Never selected for a release check, for probe-stop's reason: it runs `pendulum serve` on this machine.
    selectable: false,
    issues: "#908",
    minutes: 50,
    proves: "on the local route, a work stage serve resumes (its loop killed mid-stage, the lease left behind) while the sandbox probe of new inputs runs is stopped once that probe finds a sandbox gap, and the Objective Blocks with the probe's keyed Blocked comment, no PR merged",
    cost: "the start of one small Objective's work stage on this machine, twice, and the probe's commands",
    changes: `runs \`pendulum serve\` in a fresh clone of its repository until the Objective's work stage holds its lease, then kills it; merges a direct PR setting the workflow's PENDULUM_VALIDATION to a command fetching https://${HOST}/, which the sandbox denies; makes the pendulum:local label when its repository has none; runs \`pendulum serve --once\` in the same clone`,
    needsText: `${HOST} not allowed on its repository (pendulum.yml's work job \`allowed_domains:\` input, or PENDULUM_ALLOWED_DOMAINS in its env block)`,
    covers: ["plugin/scripts/lib/probe.mjs"],
    bases: ["digitSpanAt"],
    steps: ["file the Objective labelled pendulum:local", "run `pendulum serve` in a fresh clone until the issue carries a work lease; kill it and its stage", `merge a direct PR setting the workflow's PENDULUM_VALIDATION to a fetch of https://${HOST}/`, "run `pendulum serve --once` in the same clone: it resumes the stage while its first tick probes the new inputs", `assert it Blocked with the ${PROBE_STOP_KEY} Blocked comment and no PR merged`, "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the difference between the largest and the smallest decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored)`), labels: ["pendulum:local"] }],
    needs: (c) => hostAllowed(c, "the probe finds no gap"),
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: "pendulum:local", color: "5319e7" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const n = f.number;
      const dir = mkdtempSync(join(tmpdir(), "pendulum-probe-resume-"));
      const clone = join(dir, "clone");
      const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
      // The work lease on the issue (reconcile.mjs leaseBody): the stage has begun.
      const leaseOf = (body) => {
        try {
          return JSON.parse(/^<!-- pendulum:lease (\{.*\}) -->$/m.exec(body)?.[1] ?? "null");
        } catch {
          return null;
        }
      };
      const leased = async () => (await c.issueComments(n)).some((x) => x.body.startsWith(leaseMarker(n)) && ["work", "start work"].includes(leaseOf(x.body)?.action));
      try {
        await run("gh", ["repo", "clone", c.repo, clone, "--", "-q"]);
        // Its own process group, so the kill takes the stage with it and leaves the lease unreleased.
        const first = await c.write("pendulum serve (killed once its work stage holds the lease)", async () => {
          const child = spawn(process.execPath, [local, "serve", "--repo", c.repo, "--checkout", clone], { detached: true, stdio: "ignore" });
          const exited = new Promise((done) => child.once("exit", (code) => done(code ?? 0)));
          let held = false;
          for (const until = Date.now() + 20 * 60_000; Date.now() < until && !held; ) {
            const out = await Promise.race([exited.then((code) => ({ code })), new Promise((done) => setTimeout(done, 15_000))]);
            if (out) return { exited: out.code };
            held = await leased();
          }
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // already gone
          }
          await exited;
          return { held };
        });
        if (first.exited !== undefined) return c.fail(`pendulum serve exited ${first.exited} before #${n}'s work stage took its lease`);
        if (!first.held) return c.notExercised(`serve did not start #${n}'s work stage within its bound`);
        await denyingValidation(c, this.name);
        const r = await c.write("pendulum serve --once", () => run(process.execPath, [local, "serve", "--once", "--repo", c.repo, "--checkout", clone], { timeout: 25 * 60_000, maxBuffer: 64 * 1024 * 1024 }).then((x) => x, (e) => e));
        if (r.code) return c.fail(`pendulum serve --once exited ${r.code}: ${String(r.stdout || r.stderr || "").trim().split("\n").at(-1)}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      if (pr && (await c.pull(pr.number)).merged) return c.fail(`PR #${pr.number} merged though the probe found a sandbox gap when its stage resumed`);
      if (end !== "blocked") return c.notExercised(`#${n} ended ${end}: serve did not resume its stage while the probe ran`);
      const block = (await c.issueComments(n)).find((x) => x.body.includes(marker(n, "blocked", PROBE_STOP_KEY)));
      if (!block) return c.fail(`#${n} Blocked without the ${PROBE_STOP_KEY} Blocked comment: something other than the probe's gap stopped its resumed stage`);
      c.evidence.block = block.html_url;
      return c.pass(`#${n}'s resumed work stage stopped and Blocked for the probe's sandbox gap${pr ? `; PR #${pr.number} not merged` : ", no PR"}`);
    },
  },
  {
    name: "cross-repo-blocker",
    issues: "#1007, #1356",
    minutes: 60,
    proves: "an Objective blocked by an open issue in another repository (a cross-repository GitHub issue dependency) is held, ready but blocked, while that issue is open, labelled pendulum:waiting, with `pendulum status` naming the blocker owner/name#n, and the first dispatcher tick after the blocker closes takes the label off and starts it",
    cost: "one small Objective (a work and a review stage)",
    changes: "opens one plain issue, the blocker, on its second repository (made for it, bare: its `fresh`); the scenario closes it",
    needsText: "a second bench repository (--second-repo) its blocker goes on, and write access to it",
    fresh: { second: "blocker" },
    covers: ["plugin/scripts/dispatch.mjs", "plugin/scripts/lib/logic.mjs", "plugin/scripts/lib/status.mjs", "plugin/scripts/lib/github.mjs"],
    bases: ["minDigit"],
    steps: ["open the blocker, a plain issue, on the second repository", "file the Objective as a Draft blocked by it (GitHub's REST dependency, by the blocker's issue id) and activate it straight after; assert GitHub's relations list the blocker open", "dispatch a dispatcher tick; once its run has its stage jobs, assert it started no stage of the Objective, that it carries pendulum:waiting with its card in the Waiting column, and that `pendulum status` (lib/status.mjs readStatus) says it is Waiting on the blocker as owner/name#n", "close the blocker; dispatch a tick; assert the first dispatcher tick that started after the close starts the Objective's stage, and pendulum:waiting is off it", "wait for it to end; assert merged and closed, pendulum:waiting never beside pendulum:running"],
    objectives: ([fn]) => [mathObjective(fn, "the smallest decimal digit of an integer's absolute value", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(4826)\` returns 2 and \`${fn}(-395)\` returns 3 (the sign is ignored)`)],
    async needs(c) {
      const other = c.second;
      if (!other) return ["no second repository was given (--second-repo)"];
      const perm = (await ghApi(`repos/${other}/collaborators/${c.login}/permission`)).permission;
      return ["admin", "maintain", "write"].includes(perm) ? [] : [`${c.login} cannot write to ${other}, where its blocker goes`];
    },
    async run(c) {
      const [o] = this.objectives(c.names);
      const other = c.second;
      const x = await c.openIssueIn(other, { title: `Blocker of ${c.repo}'s ${o.fn} Objective (cross-repo-blocker scenario)`, body: `Blocks an Objective on ${c.repo} across repositories; the scenario closes it (bench/drill.mjs --scenario cross-repo-blocker).` });
      const blocker = `${other}#${x.number}`;
      c.evidence.blocker = blocker;
      // Activated straight after its dependency is added: GitHub's open count in the listing comes a moment later (0
      // while total_blocked_by is already 1), and the dispatcher decides from the relations themselves (#1157).
      const f = await c.file({ ...o, blockedBy: { repo: other, number: x.number } });
      const n = f.number;
      // What the dispatcher reads: GitHub's relations list the other repository's issue, open, among #n's blockers.
      const filed = await ghApi(`repos/${c.repo}/issues/${n}`);
      c.evidence.summary = filed.issue_dependencies_summary ?? null;
      const relations = await ghApi(`repos/${c.repo}/issues/${n}/dependencies/blocked_by?per_page=100`);
      c.evidence.relations = relations.map((r) => ({ repo: issueRepo(r), number: r.number, state: r.state }));
      if (!c.evidence.relations.some((r) => r.number === x.number && r.state === "open" && String(r.repo).toLowerCase() === other.toLowerCase())) return c.fail(`GitHub's relations on #${n} do not list ${blocker} open: ${JSON.stringify(c.evidence.relations)}`);
      // A tick's decision is in its run's stage jobs, which GitHub makes once the dispatch job has ended, or else in the
      // run as it completed. Each judgment waits for the drill's own tick to decide and for no tick to be in flight
      // (settledTicks), so the blocker closes between ticks: closed while the drill's own tick waits queued behind the
      // activation's, the blocker reads closed to that tick, which starts #n, so the first tick that started after the
      // close finds #n Running. One in flight at the close anyway (a
      // cron or event tick) counts when it started #n (tickAfter).
      const started = (j) => j === `work (${n})` || j === `launch (${n})`;
      const settled = (own, what, decide) =>
        c.waitFor(what, async () => {
          const jobs = await c.jobs(() => true);
          // The drill's own tick decided: its dispatch job ended (its run stays open while a stage it started runs), or
          // its run completed without one (cancelled while pending by a newer tick, which then decides instead).
          const mine = own && jobs.find((j) => j.run_id === own && j.name === "dispatch");
          if (own && mine?.status !== "completed" && (await ghApi(`repos/${c.repo}/actions/runs/${own}`)).status !== "completed") return null;
          const ticks = settledTicks(jobs);
          if (!ticks) return null;
          // A tick with no stage jobs yet decided once its run completed.
          for (const k of ticks) if (!k.stages.length && (await ghApi(`repos/${c.repo}/actions/runs/${k.run}`)).status !== "completed") return null;
          return decide(ticks);
        }, { every: 20_000, until: Date.now() + 15 * 60_000 });
      const ownHeld = await c.dispatchTick();
      // Every tick since the Objective was filed decided while the blocker was open: the activation's and the drill's.
      const held = await settled(ownHeld, `the dispatcher ticks while ${blocker} is open`, (ticks) => {
        const since = ticks.filter((k) => k.startedAt >= filed.updated_at);
        return since.length ? { runs: since.map((k) => k.run), stages: since.flatMap((k) => k.stages) } : null;
      });
      c.evidence.heldTick = held;
      const v = await c.issue(n);
      if (held.stages.some(started) || v.state === "CLOSED" || v.labels.some((l) => PICKED.includes(l))) return c.fail(`#${n} was started while its blocker ${blocker} was open (runs ${held.runs.join(", ")}: ${held.stages.join(", ")}; labels ${v.labels.join(", ")})`);
      // The ticks that held it drew it Waiting (#1356): its label says why it does not start.
      if (!v.labels.includes(WAITING)) return c.fail(`#${n} waits on ${blocker} without ${WAITING} (labels ${v.labels.join(", ")})`);
      // Its card too: the bench board has the Waiting column (fresh.mjs benchBoard adds it).
      const items = (await ghGraphql("query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){projectItems(first:20){nodes{fieldValueByName(name:\"Status\"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}", { owner: c.owner, name: c.name, n })).repository.issue.projectItems.nodes;
      c.evidence.columns = items.map((i) => i.fieldValueByName?.name ?? null);
      if (!c.evidence.columns.includes("Waiting")) return c.fail(`#${n} waits on ${blocker} but its card is in ${c.evidence.columns.join(", ") || "no column"}, not Waiting`);
      const { readStatus } = await import("../../plugin/scripts/lib/status.mjs");
      const token = (await run("gh", ["auth", "token"])).stdout.trim();
      const view = await readStatus({ owner: c.owner, name: c.name, full: c.repo }, { token, maxCalls: 300 });
      const row = view.objectives.find((r) => r.number === n) ?? null;
      const now = row?.now ?? null;
      c.evidence.now = now;
      if (row?.state !== "Waiting" || now?.kind !== "waiting-on" || !now.issues.includes(blocker)) return c.fail(`status shows #${n} ${row?.state ?? "absent"}, now ${JSON.stringify(now)}, not Waiting on ${blocker}`);
      const closed = await c.api(`repos/${other}/issues/${x.number}`, { method: "PATCH", body: { state: "closed", state_reason: "completed" } });
      c.evidence.closedAt = closed.closed_at;
      const ownFirst = await c.dispatchTick();
      const first = await settled(ownFirst, `the first dispatcher tick after ${blocker} closed`, (ticks) => tickAfter(ticks, closed.closed_at, n));
      c.evidence.firstTick = first;
      if (!first.stages.some(started)) return c.fail(`the first dispatcher tick after ${blocker} closed (run ${first.run}, started ${first.startedAt}) did not start #${n}: its stage jobs were ${first.stages.join(", ") || "none"}`);
      const after = await c.issue(n);
      if (after.labels.includes(WAITING)) return c.fail(`#${n} started after ${blocker} closed but still carries ${WAITING} (labels ${after.labels.join(", ")})`);
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      const p = pr && (await c.pull(pr.number));
      if (end !== "closed" || !p?.merged) return c.fail(`#${n} started after ${blocker} closed but ended ${end}${p?.merged ? "" : ", PR not merged"}`);
      // Never beside Running: every pendulum:running put on it came after the Waiting label's last removal.
      const events = await ghApi(`repos/${c.repo}/issues/${n}/events?per_page=100`);
      const off = events.filter((e) => e.event === "unlabeled" && e.label?.name === WAITING).at(-1)?.created_at ?? null;
      const ran = events.filter((e) => e.event === "labeled" && e.label?.name === "pendulum:running").map((e) => e.created_at);
      if (!off || ran.some((at) => Date.parse(at) < Date.parse(off))) return c.fail(`#${n}: pendulum:running went on (${ran.join(", ")}) before ${WAITING} came off (${off ?? "never"})`);
      c.evidence.pr = pr.number;
      return c.pass(`#${n} held while ${blocker} was open (${WAITING}; status: Waiting on ${blocker}), started by the first tick after it closed with the label off (run ${first.run}${first.straddled ? ", running at the close" : ""}), merged`);
    },
  },
  {
    name: "merge-turns",
    covers: ["plugin/scripts/lib/overlap.mjs", "plugin/scripts/lib/act.mjs", "plugin/scripts/lib/session.mjs", "plugin/scripts/dispatch.mjs", "plugin/scripts/lib/github.mjs"],
    issues: "#1101, #1713",
    minutes: 90,
    proves: "with no merge queue and a ruleset requiring up-to-date branches, two Objectives that change different files merge one at a time by priority: the one whose PR was handed to review second, made a P0 once Pendulum has reviewed both, takes the turn and merges first; the other, green meanwhile, waits its turn on the P0 (its merge-order note) and gets no merge of main into its branch until the P0 merged; no Block, one work job each",
    cost: "two small Objectives (a work and a review stage each, and a review stage that takes each up once its checks are green); the direct README PR's CI run and an update-branch CI run for each Objective",
    changes: `starts with no merge_queue rule and allow_auto_merge on (its \`fresh\`); sets the bench's own required status ${HOLD_CHECK} (PENDULUM_CI_CHECKS) on each head of both PRs; replaces one Objective's priority label with P0; merges a direct README PR; dispatches three dispatcher ticks`,
    fresh: { queue: false, settings: { allow_auto_merge: true }, env: { PENDULUM_CI_CHECKS: `${CHECK}, ${HOLD_CHECK}` } },
    bases: ["nonzeroDigitCount", "firstDigitSum"],
    steps: [`open a direct README PR; file both Objectives, both P1; as each PR opens, hold ${HOLD_CHECK} pending on each of its heads`, "once Pendulum has reviewed both PRs, make the Objective whose PR was handed to review second a P0 and read its labels back; only then merge the direct PR, so both PRs are behind main", `set ${HOLD_CHECK} success on the P0's head and tick; Pendulum updates its branch, and ${HOLD_CHECK} is held pending on that new head: the P0 has the turn and cannot merge yet`, `set ${HOLD_CHECK} success on the other's head and tick; assert its merge-order note says it waits its turn on the P0, its branch not updated`, `set ${HOLD_CHECK} success on the P0's new head and tick; wait for both to end`, "assert both merged, the P0 first, with no merge of main into the other's branch before that; no Block, one work job each"],
    objectives: ([a, b]) => [
      mathObjective(a, "how many of an integer's decimal digits are not zero", `\`${a}(0)\` returns 0, \`${a}(105)\` returns 2 and \`${a}(-9090)\` returns 2 (the sign is ignored)`),
      mathObjective(b, "the sum of the first and last decimal digits of an integer", `\`${b}(0)\` returns 0, \`${b}(7)\` returns 14, \`${b}(1234)\` returns 5 and \`${b}(-905)\` returns 14 (the sign is ignored)`),
    ],
    async run(c) {
      const os = this.objectives(c.names);
      const d = await c.directPr({ branch: `scenario/turns-${c.stamp}`, path: "README.md", edit: (text) => `${text.replace(/\n*$/, "\n")}\n<!-- merge-turns scenario ${c.startedAt} -->\n`, title: "README: merge-turns scenario marker", body: "Moves main while two reviewed Pendulum PRs are open (bench/drill.mjs --scenario merge-turns)." });
      c.evidence.direct = d.number;
      const filed = [];
      for (const o of os) filed.push(await c.file(o));
      c.evidence.issues = filed.map((f) => f.number);
      // No PR can merge until the scenario lets it: the required check the bench holds (holdChecks) is pending on each
      // from the moment it opens until its Objective is in `go`, which nothing enters before the P0's label is read back.
      const go = new Set();
      const turn = { p0: null, merge: false };
      const updated = async (sha) => (await ghApi(`repos/${c.repo}/commits/${sha}`)).parents.length === 2;
      const prOf = new Map();
      const holds = new Map();
      await Promise.all(filed.map(async ({ number: n }) => {
        const pr = await c.prOrEnd(n, { every: 5_000 });
        prOf.set(n, pr.number);
        // The P0's own update by Pendulum is held again: it keeps the turn, unmerged, while the other one turns green.
        holds.set(n, c.holdChecks(pr.number, { release: () => go.has(n), again: async (p) => n === turn.p0 && !turn.merge && (await updated(p.head.sha)), every: 5_000 }));
      }));
      const numbers = filed.map((f) => f.number);
      for (const n of numbers) await c.whileRuns(n, `Pendulum's review of PR #${prOf.get(n)}`, () => c.reviewed(prOf.get(n), n));
      // A PR's place in the merge order among equal priorities (overlap.mjs placeAt): when it was first handed to review.
      const places = new Map();
      for (const n of numbers) places.set(n, placeAt(await c.prEvents(prOf.get(n)), [], n));
      c.evidence.places = numbers.map((n) => ({ issue: n, pr: prOf.get(n), at: places.get(n) && new Date(places.get(n)).toISOString() }));
      const none = numbers.find((n) => places.get(n) === null);
      if (none) return c.fail(`PR #${prOf.get(none)} was reviewed, but never had ${REVIEW}`);
      const [other, p0] = [...numbers].sort((x, y) => places.get(x) - places.get(y) || x - y);
      turn.p0 = p0;
      // P0 goes on before the old label comes off, so no pass reads the Objective with no priority.
      const labels = async () => (await c.issue(p0)).labels.filter((l) => PRIORITIES.includes(l));
      const was = await labels();
      await c.api(`repos/${c.repo}/issues/${p0}/labels`, { method: "POST", body: { labels: ["P0"] } });
      for (const l of was.filter((x) => x !== "P0")) await c.api(`repos/${c.repo}/issues/${p0}/labels/${l}`, { method: "DELETE" });
      await c.waitFor(`#${p0} read back as a P0 only`, async () => (await labels()).join() === "P0", { every: 3_000 });
      const others = (await c.issue(other)).labels.filter((l) => PRIORITIES.includes(l));
      c.evidence.priorities = { [p0]: { was, now: ["P0"] }, [other]: others };
      if (others.join() !== "P1") return c.fail(`#${other} carries ${others.join(", ") || "no priority label"}, not P1`);
      await c.mergeQueued(d);
      // The P0 takes the turn: behind main, its branch is updated by Pendulum, whose note says it is merging it.
      const noteOf = async (n) => overlapOf(await c.issueComments(n), n, (x) => x.user?.type === "Bot");
      go.add(p0);
      await holds.get(p0).released;
      await c.dispatchTick();
      await c.whileRuns(p0, `Pendulum's update of PR #${prOf.get(p0)}'s branch, with the turn`, async () => (await noteOf(p0))?.kind === "merging" && (await updated((await c.pull(prOf.get(p0))).head.sha)));
      // The other one, handed to review first, is green now: it waits its turn, its branch as it was.
      go.add(other);
      await holds.get(other).released;
      await c.dispatchTick();
      const waits = await c.whileRuns(other, `PR #${prOf.get(other)} waiting its turn, or updated`, async () => {
        if (await updated((await c.pull(prOf.get(other))).head.sha)) return { early: true };
        const note = await noteOf(other);
        return note?.kind === "turnwait" ? { on: note.on } : null;
      });
      c.evidence.waits = waits;
      if (waits.early) return c.fail(`PR #${prOf.get(other)}'s branch was updated while the P0's PR #${prOf.get(p0)} had the turn`);
      if (waits.on !== p0) return c.fail(`#${other} waits its turn on #${waits.on}, not on the P0 #${p0}`);
      turn.merge = true;
      // Ticked once the P0's held head is green (holdChecks sets it within a poll).
      await c.whileRuns(p0, `${HOLD_CHECK} green on PR #${prOf.get(p0)}'s updated head`, async () => {
        const head = (await c.pull(prOf.get(p0))).head.sha;
        return ((await ghApi(`repos/${c.repo}/commits/${head}/status`)).statuses ?? []).some((x) => x.context === HOLD_CHECK && x.state === "success");
      }, { expect: ["closed"], every: 5_000 });
      await c.dispatchTick();
      const ends = [];
      for (const f of filed) ends.push(await c.ended(f.number));
      const prs = [];
      for (const f of filed) prs.push((await c.prOf(f.number)) ?? null);
      const pulls = await Promise.all(prs.map((p) => (p ? c.pull(p.number) : null)));
      c.evidence.prs = pulls.map((p) => p?.number ?? null);
      const bad = filed.map((f, i) => (ends[i] !== "closed" || !pulls[i]?.merged ? `#${f.number} ended ${ends[i]}${pulls[i]?.merged ? "" : ", not merged"}` : null)).filter(Boolean);
      if (bad.length) return c.fail(bad.join("; "));
      for (const f of filed) {
        const blocks = await c.blockMarks(f.number);
        if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${f.number}`);
        const works = await c.ranJobs((j) => j.name === `work (${f.number})`);
        if (works.length !== 1) return c.fail(`${works.length} work jobs ran for #${f.number}`);
      }
      const [first, second] = [p0, other].map((n) => pulls[numbers.indexOf(n)]);
      c.evidence.turn = { p0: first.number, p0Merged: first.merged_at, other: second.number, otherMerged: second.merged_at };
      if (Date.parse(second.merged_at) < Date.parse(first.merged_at)) return c.fail(`PR #${second.number}, a P1, merged (${second.merged_at}) before the P0's PR #${first.number} (${first.merged_at})`);
      // A merge of main into the other PR's branch made before the P0 merged is an update out of turn.
      const commits = await ghApi(`repos/${c.repo}/pulls/${second.number}/commits?per_page=100`, { paginate: true });
      const early = commits.filter((x) => x.parents?.length === 2 && Date.parse(x.commit?.committer?.date) < Date.parse(first.merged_at));
      c.evidence.earlyUpdates = early.map((x) => x.sha);
      if (early.length) return c.fail(`PR #${second.number}'s branch was updated (${early.map((x) => x.sha.slice(0, 8)).join(", ")}) before the P0's PR #${first.number} merged: not its turn`);
      return c.pass(`the P0's PR #${first.number}, handed to review second, merged first; PR #${second.number}, a P1 handed over before it, was green, waited its turn and merged after it`);
    },
  },
  {
    name: "adjacent-appends",
    covers: ["plugin/scripts/lib/json-merge.mjs", "plugin/scripts/lib/sentences.mjs", "plugin/scripts/lib/outbox.mjs", "plugin/scripts/worker.mjs"],
    issues: "#1182, #1206, #1918",
    minutes: 120,
    proves: "an Objective that adds a test file, an entry at the end of a JSON map and a section at the end of a doc merges with no Block after main appends its own entry and section at the same places: its merge of main during validation or after a send-back keeps both entries, both sections and the test file, a merge commit on the PR",
    cost: "one small Objective and its merge of main; the setup and direct PRs' CI and queue runs",
    changes: "merges a setup PR writing data/<fn>-tiers.json and docs/<fn>.md, and a direct PR appending to both",
    bases: ["digitSwapCount"],
    steps: ["merge a setup PR writing data/<fn>-tiers.json (a JSON map, one entry) and docs/<fn>.md (a heading and a paragraph)", "file the Objective (the function, its test, an entry for that test last in the map, a section last in the doc)", "once its PR is open, merge a direct PR appending another entry to the map and another section to the doc (not exercised if the PR is already queued or merged, or merged first)", "wait for the Objective to end; assert merged, no Block, a merge commit on its branch, both entries and both sections on main, and the test file", "sweep"],
    objectives: ([fn]) => [{
      fn,
      title: `Add ${fn}(n), its tier entry and its doc section`,
      body: objectiveBody({
        goal: `Callers can use \`${fn}(n)\` from \`src/${fn}.mjs\`: how many adjacent pairs of an integer's decimal digits are in descending order. Its test is listed in \`data/${fn}-tiers.json\` and the function is described in \`docs/${fn}.md\`.`,
        acceptance: [`\`src/${fn}.mjs\` exports \`${fn}(n)\`: \`${fn}(0)\` returns 0, \`${fn}(4321)\` returns 3, \`${fn}(1324)\` returns 1 and \`${fn}(-91)\` returns 1 (the sign is ignored); \`${fn}(1.5)\` throws a \`RangeError\`.`, `\`test/${fn}.test.mjs\` proves each of these cases under \`node:test\`.`, `\`data/${fn}-tiers.json\` gains the key \`"test/${fn}.test.mjs"\` with the value \`{ "tier": 0 }\`, as its last entry; every other entry stays, and the file stays JSON written with two-space indents.`, `\`docs/${fn}.md\` gains a section \`## ${fn}\` at its end, one sentence saying what the function returns.`, "No other file changes."],
        sources: [`\`data/${fn}-tiers.json\` and \`docs/${fn}.md\``, "`src/math.mjs` and `test/math.test.mjs` (the patterns)"],
      }),
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const tiers = `data/${o.fn}-tiers.json`;
      const doc = `docs/${o.fn}.md`;
      const map = (extra = {}) => `${JSON.stringify({ "test/math.test.mjs": { tier: 0 }, ...extra }, null, 2)}\n`;
      const intro = `# ${o.fn}\n\nThe digit functions this scenario adds, one section each.\n`;
      const setup = await c.directPr({ branch: `scenario/appends-setup-${c.stamp}`, path: tiers, edit: () => map(), also: [{ path: doc, text: intro }], title: `${tiers} and ${doc} (adjacent-appends scenario)`, body: "The map and the doc the adjacent-appends scenario's Objective and its direct PR both append to (bench/drill.mjs --scenario adjacent-appends)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 10_000 });
      const settled = async () => {
        const facts = await c.mergeFacts(pr.number);
        return facts.merged ? "merged" : facts.queued ? "in the merge queue" : null;
      };
      const early = await settled();
      if (early) return c.notExercised(`PR #${pr.number} was already ${early} before main appended at the same places`);
      // Main's own entry and section, appended where the Objective appends its own.
      const mainTest = `test/${o.fn}-main.test.mjs`;
      const d = await c.directPr({ branch: `scenario/appends-${c.stamp}`, path: tiers, edit: () => map({ [mainTest]: { tier: 1 } }), also: [{ path: doc, text: `${intro}\n## Main's section\n\nAppended on main while the Objective's PR was open.\n` }], title: `${tiers} and ${doc}: main's own entry and section (adjacent-appends scenario)`, body: "Appends to the map and the doc at the places the Objective's PR appends to (bench/drill.mjs --scenario adjacent-appends)." });
      c.evidence.direct = d.number;
      try {
        await c.mergeQueued(d);
      } catch (e) {
        const late = e.stuck ? await settled() : null;
        if (late) return c.notExercised(`direct PR #${d.number} will not merge (${e.stuck}): PR #${pr.number} was ${late} first`);
        throw e;
      }
      const end = await c.ended(n);
      const p = await c.pull(pr.number);
      const blocks = await c.blockMarks(n);
      const sendBacks = prNotes(await c.issueComments(pr.number), n, "rebase").length;
      c.evidence.sendBacks = sendBacks;
      if (end !== "closed" || !p.merged) return c.fail(`#${n} ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}${blocks ? `; ${blocks} Blocked notice(s)` : ""}`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}`);
      c.evidence.merges = await mergesOn(c, pr.number);
      if (!sendBacks && !c.evidence.merges.length) return c.notExercised(`PR #${pr.number} never merged main into its branch`);
      if (!c.evidence.merges.length) return c.fail(`PR #${pr.number} was sent back but holds no merge commit: its update was a rebase`);
      const keys = Object.keys(JSON.parse(await c.raw(tiers)));
      const headings = (await c.raw(doc)).split("\n").filter((l) => l.startsWith("## "));
      c.evidence.main = { keys, headings };
      const missing = [...[`test/${o.fn}.test.mjs`, mainTest].filter((k) => !keys.includes(k)), ...[`## ${o.fn}`, "## Main's section"].filter((h) => !headings.includes(h))];
      if (missing.length) return c.fail(`main lacks ${missing.join(", ")} after PR #${pr.number} merged: a side of the append was lost`);
      if ((await c.raw(`test/${o.fn}.test.mjs`).catch(() => null)) === null) return c.fail(`test/${o.fn}.test.mjs is not on main after PR #${pr.number} merged`);
      return c.pass(`PR #${pr.number} sent back ${sendBacks} time(s) and merged with both entries, both sections and its test file, no Block`);
    },
  },
  {
    name: "key-choice",
    covers: ["plugin/scripts/lib/json-merge.mjs", "plugin/scripts/lib/update.mjs"],
    issues: "#1571, #1595",
    minutes: 120,
    proves: "an Objective whose PR and main each create the same JSON file, with different values for a key the issue leaves open, merges with no Question and no Block: its conflict pass chooses the value and records the choice under the PR's Assumptions, which name the file",
    cost: "one small Objective and its rebase stage; the direct PR's CI and queue runs",
    changes: "merges a direct PR creating data/<fn>.json while the Objective's PR is open",
    bases: ["digitStepCount"],
    steps: ["file the Objective (the function, its test, data/<fn>.json with a one-sentence `about` of its own wording)", "once its PR is open, merge a direct PR creating data/<fn>.json with another `about` and a key of its own (not exercised if the PR is already queued or merged)", "wait for the Objective to end; assert merged, no Question, no Block, main's key kept, and the file named under Assumptions in the PR's body", "sweep"],
    objectives: ([fn]) => [{
      fn,
      title: `Add ${fn}(n) and its data file`,
      body: objectiveBody({
        goal: `Callers can use \`${fn}(n)\` from \`src/${fn}.mjs\`: how many adjacent pairs of an integer's decimal digits differ by exactly one. \`data/${fn}.json\` describes it.`,
        acceptance: [`\`src/${fn}.mjs\` exports \`${fn}(n)\`: \`${fn}(0)\` returns 0, \`${fn}(1234)\` returns 3, \`${fn}(1357)\` returns 0 and \`${fn}(-21)\` returns 1 (the sign is ignored).`, `\`test/${fn}.test.mjs\` proves each of these cases under \`node:test\`.`, `\`data/${fn}.json\` is a JSON object with the key \`about\`: one sentence, in your own words, saying what the function counts.`, "No other file changes."],
        sources: ["`src/math.mjs` and `test/math.test.mjs` (the patterns)"],
      }),
    }],
    async run(c) {
      const [o] = this.objectives(c.names);
      const path = `data/${o.fn}.json`;
      const f = await c.file(o);
      const pr = await c.prOrEnd(f.number, { every: 10_000 });
      const settled = async () => {
        const facts = await c.mergeFacts(pr.number);
        return facts.merged ? "merged" : facts.queued ? "in the merge queue" : null;
      };
      const early = await settled();
      if (early) return c.notExercised(`PR #${pr.number} was already ${early} before main created ${path}`);
      const d = await c.directPr({ branch: `scenario/key-choice-${c.stamp}`, path, edit: () => `${JSON.stringify({ about: "Counts neighbouring digits one apart.", owner: "main" }, null, 2)}\n`, title: `${path} (key-choice scenario)`, body: "Creates the file the key-choice scenario's Objective also creates (bench/drill.mjs --scenario key-choice)." });
      c.evidence.direct = d.number;
      try {
        await c.mergeQueued(d);
      } catch (e) {
        const late = e.stuck ? await settled() : null;
        if (late) return c.notExercised(`direct PR #${d.number} will not merge (${e.stuck}): PR #${pr.number} was ${late} first`);
        throw e;
      }
      const end = await c.ended(f.number);
      const p = await c.pull(pr.number);
      const blocks = await c.blockMarks(f.number);
      if (end !== "closed" || !p.merged) return c.fail(`#${f.number} ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${f.number}`);
      const kept = JSON.parse(await c.raw(path));
      c.evidence.kept = kept;
      if (kept.owner !== "main" || typeof kept.about !== "string") return c.fail(`${path} on main lost a side's key`);
      // The section the pendulum-deliver-pr skill names, up to the next heading of its level.
      const assumed = /^## Assumptions$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(p.body || "")?.[1] ?? "";
      c.evidence.assumptions = assumed.trim().slice(0, 600);
      if (!assumed.includes(path)) return c.fail(`PR #${pr.number}'s Assumptions do not name ${path}, where its conflict pass chose between two values`);
      return c.pass(`PR #${pr.number} merged with no Question, its Assumptions naming ${path}`);
    },
  },
  {
    name: "red-hold",
    covers: ["plugin/scripts/lib/red-hold.mjs"],
    issues: "#1242",
    minutes: 120,
    proves: "while an open issue carries a label PENDULUM_RED_LABELS names, a reviewed, green Objective PR that does not reference it stays out of the merge queue, said once on its issue under the red's key, while one whose Objective cites the issue merges past it (GitHub's cross-reference, not text); once the issue closes, the held PR merges on the next tick with no worker run",
    cost: "two small Objectives (a work and a review stage each); the hold window is wall clock, not spend",
    changes: `starts with PENDULUM_RED_LABELS ${RED_DRILL_LABEL} in pendulum.yml's env block (its \`fresh\`); makes the ${RED_DRILL_LABEL} label; opens one plain issue carrying the label and closes it`,
    fresh: { env: { PENDULUM_RED_LABELS: RED_DRILL_LABEL } },
    bases: ["digitDropCount", "digitRiseCount"],
    steps: [`check main's pendulum.yml names ${RED_DRILL_LABEL} as its red label; cannot run if not`, `open the red issue with ${RED_DRILL_LABEL}`, "file the held Objective and the fix Objective, whose body cites the red issue", "assert the fix Objective's PR merges while the red issue is open", "after the held PR's review stage ends and its check is green: wait for Pendulum's red-wait progress comment naming the red issue on its issue", "tick the dispatcher and wait for that tick: assert the red issue records no cross-reference from the held Objective or its PR, and the PR is open and not queued", "close the red issue, tick the dispatcher; assert the held PR merges with no work or review job after and its head unchanged", "sweep"],
    objectives: ([held, fix], red) => [
      mathObjective(held, "how many adjacent pairs of an integer's decimal digits fall", `\`${held}(0)\` returns 0, \`${held}(4321)\` returns 3, \`${held}(1324)\` returns 1 and \`${held}(-91)\` returns 1 (the sign is ignored)`),
      mathObjective(fix, "how many adjacent pairs of an integer's decimal digits rise", `\`${fix}(0)\` returns 0, \`${fix}(1234)\` returns 3, \`${fix}(1324)\` returns 2 and \`${fix}(-19)\` returns 1 (the sign is ignored)`, { by: `a Pendulum bench scenario (bench/drill.mjs); it fixes #${red ?? "<red issue>"}` }),
    ],
    async run(c) {
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: RED_DRILL_LABEL, color: "b60205" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const path = `.github/workflows/${WORKFLOW}`;
      const named = String(workflowSetting(parseYaml(await c.raw(path)), { input: "red_labels", env: "PENDULUM_RED_LABELS", mode: "dispatch" }) ?? "").trim();
      if (named !== RED_DRILL_LABEL) return c.fail(`cannot run: main's ${path} names ${named || "no"} red label, not ${RED_DRILL_LABEL}`);
      const red = await c.api(`repos/${c.repo}/issues`, { method: "POST", body: { title: `The default branch is red (red-hold scenario)`, body: "Says the default branch is red for the red-hold scenario (bench/drill.mjs --scenario red-hold); the scenario closes it.", labels: [RED_DRILL_LABEL] } });
      c.opened.issues.add(red.number);
      c.evidence.red = red.number;
      const [heldO, fixO] = this.objectives(c.names, red.number);
      const [h, x] = [await c.file(heldO), await c.file(fixO)];
      // The fix: its Objective cites the red issue (GitHub's cross-reference), so it merges while the red issue is open.
      const fixEnd = await c.ended(x.number);
      const fixPr = await c.prOf(x.number);
      if (fixEnd !== "closed" || !(fixPr && (await c.pull(fixPr.number))?.merged)) return c.fail(`the fix Objective #${x.number}, which cites #${red.number}, ended ${fixEnd} with its PR not merged while #${red.number} was open`);
      if ((await c.issue(red.number)).state !== "OPEN") return c.fail(`#${red.number} closed before the fix merged: nothing was proven`);
      // The held PR: reviewed and green, then out of the queue, with Pendulum's red-wait line under the red's key.
      const pr = await c.prOrEnd(h.number, { every: 5_000 });
      await c.whileRuns(h.number, `the review stage on PR #${pr.number} to end`, async () => {
        const js = await c.jobs((j) => j.name === `review (pendulum/${h.number})`);
        return js.length && js.every((j) => j.status === "completed");
      });
      const head = (await c.whileRuns(h.number, `${CHECK} green on PR #${pr.number}'s head`, async () => {
        const p = await c.pull(pr.number);
        return p.merged || (await c.checkGreen(p.head.sha)) ? p : null;
      })).head.sha;
      const key = marker(h.number, "progress", `merge:red-${red.number}`);
      let said = await c.whileRuns(h.number, `Pendulum's red-wait progress comment (${key}) on #${h.number}`, async () => (await c.issueComments(h.number)).find((m) => m.user?.type === "Bot" && m.body.startsWith(key)), { every: 20_000, until: Date.now() + 10 * 60_000, soft: true });
      if (!said) {
        await c.dispatchTick();
        said = await c.whileRuns(h.number, "the red-wait comment after a tick", async () => (await c.issueComments(h.number)).find((m) => m.user?.type === "Bot" && m.body.startsWith(key)), { every: 20_000, until: Date.now() + 6 * 60_000, soft: true });
        if (!said) return c.fail(`no red-wait progress comment (${key}) on #${h.number}`);
      }
      // A whole tick after that line: the line names the red issue as a code span, so GitHub records no cross-reference
      // from the held Objective or its PR on it, and that tick's merge pass holds the PR as the first did.
      await c.dispatchTick();
      await c.waitFor(`a dispatcher tick after the red-wait comment on #${h.number}`, async () => (await c.jobs((j) => j.name === "dispatch" && j.status === "completed" && j.started_at >= said.created_at)).length > 0, { every: 20_000, until: Date.now() + 15 * 60_000 });
      const [owner, name] = c.repo.split("/");
      const citing = (await ghGraphql("query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){timelineItems(itemTypes:[CROSS_REFERENCED_EVENT],first:100){nodes{... on CrossReferencedEvent{source{... on Issue{number} ... on PullRequest{number}}}}}}}}", { owner, name, n: red.number })).repository.issue.timelineItems.nodes.map((e) => e.source?.number);
      c.evidence.citing = citing;
      if (citing.includes(h.number) || citing.includes(pr.number)) return c.fail(`GitHub records #${h.number} or PR #${pr.number} citing #${red.number} (${citing.map((n) => `#${n}`).join(", ")}): Pendulum's own text cited the red issue, which lifts its hold`);
      const held = await c.mergeFacts(pr.number);
      c.evidence.held = { merged: held.merged, queued: held.queued };
      if (held.merged || held.queued) return c.fail(`PR #${pr.number} was ${held.merged ? "merged" : "put in the merge queue"} while #${red.number} was open`);
      const closed = await c.api(`repos/${c.repo}/issues/${red.number}`, { method: "PATCH", body: { state: "closed", state_reason: "completed" } });
      const releasedAt = closed.closed_at ?? new Date().toISOString();
      await c.dispatchTick();
      const merged = await c.whileRuns(h.number, `PR #${pr.number} merged after #${red.number} closed`, async () => {
        const p = await c.pull(pr.number);
        return p.merged ? p : null;
      }, { every: 20_000 });
      await c.ended(h.number);
      const later = await c.ranJobs((j) => (j.name === `work (${h.number})` || j.name === `review (pendulum/${h.number})`) && j.started_at >= releasedAt, { all: true });
      if (later.length) return c.fail(`${later.length} worker job(s) ran after #${red.number} closed: ${later.map((j) => `${j.name} run ${j.run_id}`).join(", ")}`);
      if (merged.head.sha !== head) return c.fail(`the head moved during the hold (${head.slice(0, 8)} to ${merged.head.sha.slice(0, 8)})`);
      return c.pass(`#${x.number}, citing #${red.number}, merged while it was open; PR #${pr.number} held out of the queue and said so, then merged after it closed with no worker run`);
    },
  },
  {
    name: "red-fix",
    covers: ["plugin/scripts/lib/red-fix.mjs"],
    issues: "#1751",
    minutes: 90,
    proves: "an open issue a failed workflow on main opened, carrying a label PENDULUM_RED_FIX_LABELS names, gets one Objective, filed and started by Pendulum at P0, naming the issue and the failed run; its PR merges with the cause fixed, so the same tests pass on main; no tick files a second one, while it runs or after it merged with the issue still open",
    cost: "one small Objective (a work and a review stage)",
    changes: `starts with PENDULUM_RED_FIX_LABELS ${RED_FIX_DRILL_LABEL} in pendulum.yml's env block and a workflow, ${NIGHTLY}, whose tests fail on main (its \`fresh\`); makes the ${RED_FIX_DRILL_LABEL} label; runs ${NIGHTLY} twice`,
    fresh: { env: { PENDULUM_RED_FIX_LABELS: RED_FIX_DRILL_LABEL }, files: () => NIGHTLY_FILES },
    bases: [],
    steps: [`make the ${RED_FIX_DRILL_LABEL} label and run ${NIGHTLY} on main; wait for it to fail and open the alert`, "tick the dispatcher; wait for the Objective Pendulum files", "assert its labels, that its record names the alert and its text the failed run, and that it starts; tick again while it runs", "wait for it to end; assert its PR merged", `run ${NIGHTLY} again on main; assert it passes`, "tick with the alert still open; assert there is still one Objective", "sweep"],
    objectives: () => [],
    async run(c) {
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: RED_FIX_DRILL_LABEL, color: "b60205" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const nightly = async () => {
        const { workflow_run_id: id } = await c.api(`repos/${c.repo}/actions/workflows/${NIGHTLY}/dispatches`, { method: "POST", body: { ref: "main", return_run_details: true } });
        return c.waitFor(`${NIGHTLY}'s run ${id} to end`, async () => {
          const run = await ghApi(`repos/${c.repo}/actions/runs/${id}`);
          return run.status === "completed" ? run : null;
        });
      };
      const ticked = async () => {
        const id = await c.dispatchTick();
        if (!id) throw new Error("no dispatcher tick could be started");
        return c.waitFor(`the dispatcher's tick (run ${id}) to end`, async () => (await c.jobs((j) => j.run_id === id && j.name === "dispatch" && j.status === "completed"))[0]);
      };
      const listed = async (label) => (await ghApi(`repos/${c.repo}/issues?state=all&labels=${encodeURIComponent(label)}&per_page=100`)).filter((i) => !i.pull_request);
      const red = await nightly();
      // GitHub's issue list shows a new issue some seconds after it was opened.
      const alert = await c.waitFor(`${NIGHTLY}'s alert`, async () => (await listed(RED_FIX_DRILL_LABEL))[0], { until: Date.now() + 5 * 60_000, soft: true });
      if (red.conclusion !== "failure" || !alert) return c.fail(`${NIGHTLY} ended ${red.conclusion}${alert ? "" : " and opened no alert"}: nothing was proven`);
      c.opened.issues.add(alert.number);
      Object.assign(c.evidence, { alert: alert.number, run: red.html_url });
      await ticked();
      const fix = await c.waitFor(`the Objective that fixes #${alert.number}`, async () => (await listed("pendulum:objective"))[0], { until: Date.now() + 5 * 60_000, soft: true });
      if (!fix) return c.fail(`a tick filed no Objective for #${alert.number}`);
      c.opened.issues.add(fix.number);
      c.evidence.issue = fix.number;
      const wrong = [fix.user.login !== c.appLogin && `its author is ${fix.user.login}`, !fix.labels.some((l) => l.name === "P0") && "it is not P0", redFixAlerts(fix.body).join() !== String(alert.number) && `its record names ${redFixAlerts(fix.body).join() || "no alert"}`, !fix.body.includes(red.html_url) && "it does not name the failed run"].filter(Boolean);
      if (wrong.length) return c.fail(`#${fix.number}, filed for #${alert.number}: ${wrong.join("; ")}`);
      await c.whileRuns(fix.number, `#${fix.number}'s work stage to start`, async () => (await c.ranJobs((j) => j.name === `work (${fix.number})`, { all: true })).length > 0, { missing: "before any work started" });
      await ticked();
      const end = await c.ended(fix.number);
      const pr = await c.prOf(fix.number);
      if (end !== "closed" || !(pr && (await c.pull(pr.number))?.merged)) return c.fail(`#${fix.number} ended ${end} with ${pr ? `PR #${pr.number} not merged` : "no PR"}`);
      const green = await nightly();
      if (green.conclusion !== "success") return c.fail(`PR #${pr.number} merged and ${NIGHTLY} still ends ${green.conclusion} on main (${green.html_url})`);
      if ((await c.issue(alert.number)).state !== "OPEN") return c.pass(`#${fix.number} fixed main (PR #${pr.number}) and #${alert.number} closed with it`);
      await ticked();
      const all = await listed("pendulum:objective");
      if (all.length !== 1) return c.fail(`${all.length} Objectives (${all.map((i) => `#${i.number}`).join(", ")}) for one alert, #${alert.number}`);
      return c.pass(`#${fix.number}, filed for #${alert.number}, merged PR #${pr.number}; ${NIGHTLY} passes on main, and ticks during it and after it filed no second one`);
    },
  },
  {
    name: "unchecked-merge",
    covers: ["plugin/scripts/lib/session.mjs"],
    issues: "#1376",
    minutes: 60,
    proves: "with auto_merge on, a reviewed Objective PR whose default branch stops requiring any check (and no PENDULUM_CI_CHECKS) is never merged on Pendulum's own validation alone: the merge pass Blocks the Objective with cause `setup` and the no-required-check reason, the PR left open and unqueued (a stage that starts with no required check is Blocked by its doctor first)",
    cost: "one small Objective (a work and a review stage); nothing merges",
    changes: "starts with PENDULUM_CI_CHECKS empty in pendulum.yml's env block (its `fresh`); makes the pendulum:merge-hold label when its repository has none and applies it to the PR; rewrites the ruleset to require no check while the PR is held",
    fresh: { env: { PENDULUM_CI_CHECKS: "" } },
    bases: ["digitPeakCount"],
    steps: [`file the Objective; when its PR opens, apply ${HOLD_LABEL} to it as the operator`, "after the review stage ends and Pendulum's held progress comment is on the issue: rewrite the ruleset to require no check (setup's protection step, no --ci-checks)", "take the label off and tick the dispatcher", "assert the Objective Blocks, its newest Block record of cause `setup` carrying the merge pass's no-required-check reason, and the PR open and not queued", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many decimal digits of an integer are larger than both neighbours", `\`${fn}(0)\` returns 0, \`${fn}(1324)\` returns 1, \`${fn}(13254)\` returns 2 and \`${fn}(-191)\` returns 1 (the sign is ignored)`)],
    async run(c) {
      // Each stage's doctor Blocks a start with no required check, so the check comes off only once the reviewed PR is
      // held (as maintainer-hold holds it): the merge pass after the hold lifts is what this proves.
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: HOLD_LABEL, color: "fef2c0" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 5_000 });
      await c.api(`repos/${c.repo}/issues/${pr.number}/labels`, { method: "POST", body: { labels: [HOLD_LABEL] } });
      const applied = (await c.prEvents(pr.number)).filter((e) => e.event === "labeled" && e.label?.name === HOLD_LABEL).at(-1);
      await c.whileRuns(n, `the review stage on PR #${pr.number} to end`, async () => {
        const js = await c.jobs((j) => j.name === `review (pendulum/${n})`);
        return js.length && js.every((j) => j.status === "completed");
      });
      const key = marker(n, "progress", `merge:hold-pr-${Date.parse(applied?.created_at) || 0}`);
      const heldSaid = async () => (await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(key));
      if (!(await c.whileRuns(n, `Pendulum's held progress comment (${key}) on #${n}`, heldSaid, { every: 20_000, until: Date.now() + 10 * 60_000, soft: true }))) {
        await c.dispatchTick();
        if (!(await c.whileRuns(n, "the held comment after a tick", heldSaid, { every: 20_000, until: Date.now() + 6 * 60_000, soft: true }))) return c.fail(`no held progress comment (${key}) on #${n}`);
      }
      const held = await c.mergeFacts(pr.number);
      if (held.merged || held.queued) return c.fail(`PR #${pr.number} was ${held.merged ? "merged" : "put in the merge queue"} while ${HOLD_LABEL} was on`);
      const { applyProtection } = await import("../../plugin/scripts/setup.mjs");
      c.log(await applyProtection(repoOf(c.repo), { ciChecks: [], queue: true }, {}));
      await c.api(`repos/${c.repo}/issues/${pr.number}/labels/${encodeURIComponent(HOLD_LABEL)}`, { method: "DELETE" });
      await c.dispatchTick();
      const end = await c.ended(n);
      if (end !== "blocked") return c.fail(`#${n} ended ${end}, not Blocked for want of a required check`);
      // The merge pass's own Block: its exit record's cause and its reason, the record's form of UNCHECKED_REASON.
      const { UNCHECKED_REASON } = await import("../../plugin/scripts/lib/session.mjs");
      const want = exitRecord({ kind: "blocked", stage: "dispatch", reason: UNCHECKED_REASON }).reason;
      setSelf(c.appLogin);
      const block = (exitsOf(await c.issueComments(n), n).records ?? []).findLast((r) => r.kind === "blocked");
      c.evidence.block = block ?? null;
      if (block?.cause !== "setup" || block.reason !== want) return c.fail(`#${n}'s newest Block (cause ${block?.cause ?? "none"}) is not the merge pass's for want of a required check: ${block?.reason ?? "no Block record"}`);
      const facts = await c.mergeFacts(pr.number);
      c.evidence.facts = { merged: facts.merged, queued: facts.queued };
      if (facts.merged || facts.queued) return c.fail(`PR #${pr.number} was ${facts.merged ? "merged" : "put in the merge queue"} with no required check`);
      return c.pass(`PR #${pr.number} reviewed and held; once no check was required and the hold came off, #${n} Blocked (setup) with the PR open and unqueued`);
    },
  },
  {
    name: "resume-block",
    issues: "pendulum resume",
    minutes: 70,
    proves: `an Objective Blocked at its stage's start (a ${RESUME_DRILL_LABEL} label, which names no harness) records \`next: resume\` on its Blocked notice and \`pendulum status\` gives it the command \`pendulum resume <issue> --repo OWNER/NAME\`; once the label is off, that command (run as the operator, \`--json\`) writes the Draft add and remove, reads the go back, and the Objective then merges and closes`,
    cost: "one small Objective (a work and a review stage) and one stage start that Blocks before any model runs",
    changes: `makes the ${RESUME_DRILL_LABEL} label; runs \`pendulum resume\` from this checkout (local.mjs) as the operator's gh login, outside any clone`,
    covers: ["plugin/scripts/lib/resume.mjs"],
    bases: ["digitPeakOf"],
    steps: [`file the Objective labelled ${RESUME_DRILL_LABEL}`, "assert it Blocks with a Blocked notice whose record says next resume", "read `pendulum status` (lib/status.mjs readStatus) and assert the row's command", `remove ${RESUME_DRILL_LABEL}`, "run the row's `pendulum resume <issue> --repo OWNER/NAME --json`: assert exit 0, outcome resumed, the Draft added then removed", "assert the Objective merges and closes", "sweep"],
    objectives: ([fn]) => [{ ...mathObjective(fn, "the largest decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(1592)\` returns 9 and \`${fn}(-305)\` returns 5 (the sign is ignored)`), labels: [RESUME_DRILL_LABEL] }],
    async run(c) {
      const [o] = this.objectives(c.names);
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: RESUME_DRILL_LABEL, color: "d4c5f9" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const n = f.number;
      const first = await c.ended(n);
      if (first !== "blocked") return c.fail(`#${n} ended ${first}, not Blocked by ${RESUME_DRILL_LABEL}`);
      const block = (await c.issueComments(n)).filter((x) => x.user?.type === "Bot" && blockCauseOf(x.body)).at(-1);
      if (!block) return c.fail(`#${n} is Blocked with no Blocked notice of Pendulum's`);
      c.evidence.block = block.html_url;
      if (blockNextOf(block.body) !== "resume") return c.fail(`#${n}'s Blocked notice records next ${blockNextOf(block.body)}, not resume`);
      const { readStatus } = await import("../../plugin/scripts/lib/status.mjs");
      const token = (await run("gh", ["auth", "token"])).stdout.trim();
      const [owner, name] = c.repo.split("/");
      const row = (await readStatus({ owner, name, full: c.repo }, { token, maxCalls: 300 })).objectives.find((x) => x.number === n);
      const command = `pendulum resume ${n} --repo ${c.repo}`;
      c.evidence.command = row?.command ?? null;
      if (row?.command !== command) return c.fail(`\`pendulum status\` gives #${n} the command ${JSON.stringify(row?.command ?? null)}, not ${command}`);
      await c.gh("issue", "edit", String(n), "-R", c.repo, "--remove-label", RESUME_DRILL_LABEL);
      const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
      // Outside any clone: the command names its repository, as status gives it.
      const r = await c.write(command, () => run(process.execPath, [local, "resume", String(n), "--repo", c.repo, "--json"], { cwd: tmpdir(), timeout: 180_000 }).then((x) => ({ code: 0, ...x }), (e) => e));
      let out;
      try {
        out = JSON.parse(r.stdout);
      } catch {
        return c.fail(`\`${command} --json\` exited ${r.code} with no JSON on stdout: ${String(r.stderr || "").trim().split("\n").at(-1)}`);
      }
      c.evidence.resume = { outcome: out.outcome, from: out.from, to: out.to, writes: out.writes };
      const ops = out.writes.map((w) => w.op).join(",");
      // Pendulum's App id read with no --app (the PENDULUM_APP_ID variable), as a person running status's command has it.
      if (r.code !== 0 || out.outcome !== "resumed" || ops !== "add,remove" || out.app !== APP_ID) return c.fail(`\`${command}\` exited ${r.code}, outcome ${out.outcome}, writes ${ops || "none"}, App id ${out.app}${out.refused ? `, refused ${out.refused.code}` : ""}`);
      await c.waitFor(`#${n} off Blocked after the resume`, async () => !(await c.issue(n)).labels.includes(BLOCKED) || null, { every: 20_000, until: Date.now() + 20 * 60_000 });
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      if (end !== "closed" || !(pr && (await c.pull(pr.number))?.merged)) return c.fail(`#${n} ended ${end} after the resume${pr ? `; PR #${pr.number} not merged` : ", no PR"}`);
      return c.pass(`#${n} Blocked with next resume; status gave \`${command}\`, which resumed it (${out.from.state} to ${out.to.state}); PR #${pr.number} merged`);
    },
  },
  {
    name: "stop-restart",
    issues: "#1459, #1982",
    minutes: 100,
    proves: "`pendulum stop` and `pendulum restart`, run as the operator with `--json`, act through the labels every pass reads, on an issue with more events than GitHub shows an App (#1982): stop puts Draft on and keeps the PR; `restart --check` names the PR and the `pendulum/<issue>` branch at its head and writes nothing; restart applies `pendulum:restart`, which waits for Draft's removal; `pendulum start` removes Draft, naming who vouches for the issue's text; the dispatcher's restart record then names the same PR and head, and the restarted Objective merges and closes through a new PR",
    cost: "two runs of one small Objective (a work stage, a stopped review, then a work and a review stage)",
    changes: "runs `pendulum stop`, `pendulum restart` and `pendulum start` from this checkout (local.mjs) as the operator's gh login, outside any clone; puts 30 labels of its own on the stopped Objective and takes them off, six times",
    covers: ["plugin/scripts/lib/stop-restart.mjs", "plugin/scripts/lib/github.mjs"],
    bases: ["evenDigitsOf"],
    steps: ["file the Objective; wait for its PR", "run `pendulum stop <issue> --repo OWNER/NAME --json`: assert exit 0, outcome stopped, Draft on", "put 30 labels on the issue and take them off, six times: 360 events", "run `pendulum restart <issue> --repo OWNER/NAME --check --json`: assert outcome checked, its discards name the PR and the branch, and no restart label", "run it without --check: assert outcome restarted and the restart label on", "run `pendulum start <issue> --repo OWNER/NAME --json`: assert exit 0, outcome started, Draft off", "wait for the restart record: assert it names the PR and head the discards named", "assert the Objective merges and closes through a new PR", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many even decimal digits an integer has", `\`${fn}(0)\` returns 1, \`${fn}(7)\` returns 0, \`${fn}(1284)\` returns 3 and \`${fn}(-305)\` returns 1 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { until: Date.now() + 45 * 60_000 });
      const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
      // Outside any clone: each command names its repository.
      const cli = async (kind, ...more) => {
        const args = [local, kind, String(n), "--repo", c.repo, ...more, "--json"];
        const r = await c.write(`pendulum ${kind} ${n}`, () => run(process.execPath, args, { cwd: tmpdir(), timeout: 180_000 }).then((x) => ({ code: 0, ...x }), (e) => e));
        try {
          return { code: r.code, out: JSON.parse(r.stdout) };
        } catch {
          return { code: r.code, out: null, err: String(r.stderr || "").trim().split("\n").at(-1) };
        }
      };
      const stop = await cli("stop");
      c.evidence.stop = stop.out && { outcome: stop.out.outcome, from: stop.out.from, to: stop.out.to, refused: stop.out.refused };
      if (stop.code !== 0 || stop.out?.outcome !== "stopped" || !(await c.issue(n)).labels.includes("pendulum:draft")) return c.fail(`\`pendulum stop ${n}\` exited ${stop.code}, outcome ${stop.out?.outcome ?? stop.err}, and the Draft label is ${(await c.issue(n)).labels.includes("pendulum:draft") ? "on" : "off"}`);
      const { labels } = await c.issue(n);
      const filler = Array.from({ length: 30 }, (_, i) => `filler-${i}`);
      for (let i = 0; i < 6; i += 1) for (const set of [[...labels, ...filler], labels]) await c.api(`repos/${c.repo}/issues/${n}/labels`, { method: "PUT", body: { labels: set } });
      const check = await cli("restart", "--check");
      const d = check.out?.discards;
      c.evidence.discards = d ?? null;
      if (check.code !== 0 || check.out?.outcome !== "checked" || d?.pr?.number !== pr.number || d?.branch?.name !== `pendulum/${n}` || (await c.issue(n)).labels.includes("pendulum:restart")) return c.fail(`\`pendulum restart ${n} --check\` exited ${check.code}, outcome ${check.out?.outcome ?? check.err}, discards ${JSON.stringify(d ?? null)}`);
      const restart = await cli("restart");
      c.evidence.restart = restart.out && { outcome: restart.out.outcome, to: restart.out.to, next: restart.out.next };
      if (restart.code !== 0 || restart.out?.outcome !== "restarted" || !(await c.issue(n)).labels.includes("pendulum:restart")) return c.fail(`\`pendulum restart ${n}\` exited ${restart.code}, outcome ${restart.out?.outcome ?? restart.err}`);
      const start = await cli("start");
      c.evidence.start = start.out && { outcome: start.out.outcome, people: start.out.people, to: start.out.to, refused: start.out.refused };
      if (start.code !== 0 || start.out?.outcome !== "started" || !start.out.people?.length || (await c.issue(n)).labels.includes("pendulum:draft")) return c.fail(`\`pendulum start ${n}\` exited ${start.code}, outcome ${start.out?.outcome ?? start.err}, and the Draft label is ${(await c.issue(n)).labels.includes("pendulum:draft") ? "on" : "off"}`);
      const { restartRecordOf } = await import("../../plugin/scripts/lib/stop.mjs");
      const record = await c.waitFor(`#${n}'s restart record`, async () => (await c.issueComments(n)).map(restartRecordOf).find(Boolean) ?? null, { every: 20_000, until: Date.now() + 20 * 60_000, soft: true });
      c.evidence.record = record ?? null;
      if (!record) return c.fail(`#${n} has no restart record within 20 minutes of Draft's removal`);
      if (record.pr !== d.pr.number || record.head !== d.branch.head) return c.fail(`#${n}'s restart record names PR #${record.pr} at ${record.head}, where the discards named PR #${d.pr.number} at ${d.branch.head}`);
      const end = await c.ended(n);
      const after = await c.prOf(n);
      if (end !== "closed" || !after || after.number === pr.number || !(await c.pull(after.number))?.merged) return c.fail(`#${n} ended ${end} after the restart${after ? `; its newest PR is #${after.number}${after.number === pr.number ? ", the discarded one" : ", not merged"}` : ", no PR"}`);
      return c.pass(`#${n} stopped, its discards named (PR #${pr.number}, pendulum/${n} at ${d.branch.head.slice(0, 7)}), restarted; the record named the same, and PR #${after.number} merged`);
    },
  },
  {
    name: "stop-in-review",
    issues: "#1706",
    minutes: 90,
    proves: "an Objective stopped (`pendulum stop`) once its work was delivered goes back to its review when it is resumed (`pendulum resume`): the same PR ready again, its review run, no second work stage, and merged",
    cost: "one small Objective (a work stage, a review it may stop, then a review stage)",
    changes: "runs `pendulum stop` and `pendulum resume` from this checkout (local.mjs) as the operator's gh login, outside any clone",
    covers: [...STATE, "plugin/scripts/lib/stop.mjs", "plugin/scripts/lib/resume.mjs"],
    bases: ["evenDigitsOf"],
    steps: ["file the Objective; wait for its work stage's `delivered` record", "run `pendulum stop <issue> --repo OWNER/NAME --json`", "wait until the PR is a draft and no stage holds the lease", "run `pendulum resume <issue> --repo OWNER/NAME --json`: assert exit 0", "wait for the Objective to end: assert it closed, the same PR merged and no work stage's record after the resume (NOT EXERCISED when the stopped review had left an open thread, which is a worker's)", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many even decimal digits an integer has", `\`${fn}(0)\` returns 1, \`${fn}(7)\` returns 0, \`${fn}(1284)\` returns 3 and \`${fn}(-305)\` returns 1 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const { number: n } = await c.file(o);
      const pr = await c.prOrEnd(n, { until: Date.now() + 45 * 60_000 });
      setSelf(c.appLogin);
      const records = async () => exitsOf(await c.issueComments(n), n).records ?? [];
      await c.whileRuns(n, `#${n}'s work delivered`, async () => (await records()).some((r) => r.kind === "delivered" && r.stage === "work"));
      const local = new URL("../../plugin/scripts/local.mjs", import.meta.url).pathname;
      const cli = (kind) => c.write(`pendulum ${kind} ${n}`, () => run(process.execPath, [local, kind, String(n), "--repo", c.repo, "--json"], { cwd: tmpdir(), timeout: 180_000 }).then(() => 0, (e) => e.code ?? 1));
      const stop = await cli("stop");
      if (stop !== 0) return c.fail(`\`pendulum stop ${n}\` exited ${stop}`);
      await c.waitFor(`#${n} stopped`, async () => ((await c.pull(pr.number)).draft && !(await c.issueComments(n)).some((x) => x.body.startsWith(leaseMarker(n)))) || null, { every: 20_000, until: Date.now() + 20 * 60_000 });
      const [owner, name] = c.repo.split("/");
      const { reviewThreads } = await import("../../plugin/scripts/lib/github.mjs");
      const threads = (await reviewThreads({ owner, name, full: c.repo }, pr.number, n, { token: (await run("gh", ["auth", "token"])).stdout.trim() }, { unlisted: true })).filter((t) => !t.resolved && !t.noFinding);
      const before = (await records()).length;
      const resume = await cli("resume");
      if (resume !== 0) return c.fail(`\`pendulum resume ${n}\` exited ${resume}`);
      const end = await c.ended(n);
      const after = (await records()).slice(before);
      c.evidence.after = after.map((r) => `${r.stage} ${r.kind}`);
      const merged = (await c.pull(pr.number)).merged;
      if (end !== "closed" || !merged) return c.fail(`#${n} ended ${end} after the resume; PR #${pr.number} ${merged ? "merged" : "not merged"}`);
      if (threads.length) return c.notExercised(`the stopped review had left ${threads.length} open thread(s), so a worker took #${n}`);
      if (after.some((r) => r.stage === "work") || !after.some((r) => r.kind === "waiting" && r.event === "resume")) return c.fail(`#${n} did not go back to its review: ${c.evidence.after.join(", ")}`);
      return c.pass(`#${n} stopped in review and resumed into it: PR #${pr.number} reviewed and merged with no second work stage`);
    },
  },
  {
    name: "blocker-hold",
    issues: "#1467",
    minutes: 90,
    proves: "a GitHub issue dependency (blocked by) added to an Objective whose PR is open holds it: the PR becomes a draft and does not merge, the Objective carries pendulum:waiting, and once the blocker closes it goes on by itself and merges through that same PR",
    cost: "one small Objective (a work stage, a review it may stop, then a work and a review stage)",
    changes: "opens one plain issue, the blocker, on the bench repository, adds it to the Objective as a GitHub issue dependency and closes it",
    covers: ["plugin/scripts/lib/stop.mjs", "plugin/scripts/lib/act.mjs"],
    bases: ["evenDigitsOf"],
    steps: ["file the Objective; wait for its PR", "open a plain issue and add it to the Objective as a blocker (GitHub's REST dependency, by its issue id)", "dispatch a tick; wait until the PR is a draft and the Objective carries pendulum:waiting: assert the PR is not merged and the issue is open", "close the blocker; dispatch a tick", "wait for the Objective to end: assert it closed and the PR that was held merged", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "how many even decimal digits an integer has", `\`${fn}(0)\` returns 1, \`${fn}(7)\` returns 0, \`${fn}(1284)\` returns 3 and \`${fn}(-305)\` returns 1 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { until: Date.now() + 45 * 60_000 });
      const x = await c.api(`repos/${c.repo}/issues`, { method: "POST", body: { title: `Blocker of the ${o.fn} Objective (blocker-hold scenario)`, body: `Blocks #${n} once it has started; the scenario closes it (bench/drill.mjs --scenario blocker-hold).` } });
      const close = () => c.api(`repos/${c.repo}/issues/${x.number}`, { method: "PATCH", body: { state: "closed", state_reason: "completed" } });
      try {
        await c.api(`repos/${c.repo}/issues/${n}/dependencies/blocked_by`, { method: "POST", body: { issue_id: x.id } });
        c.evidence.blocker = x.number;
        await c.dispatchTick();
        // Held by whichever pass reads it first: its review stage's own watch or merge gate, or the dispatcher's tick.
        const held = await c.waitFor(`#${n} held on #${x.number}`, async () => ((await c.pull(pr.number)).draft && (await c.issue(n)).labels.includes(WAITING)) || null, { every: 20_000, until: Date.now() + 20 * 60_000, soft: true });
        const p = await c.pull(pr.number);
        const v = await c.issue(n);
        c.evidence.held = { draft: p.draft, merged: p.merged, labels: v.labels, state: v.state };
        if (!held || p.merged || v.state === "CLOSED") return c.fail(`#${n} was not held on its blocker #${x.number}: PR #${pr.number} ${p.merged ? "merged" : p.draft ? "is a draft" : "is no draft"}, the issue ${v.state}, labels ${v.labels.join(", ")}`);
      } finally {
        await close().catch(() => null);
      }
      await c.dispatchTick();
      const end = await c.ended(n);
      const after = await c.prOf(n);
      const merged = after && (await c.pull(after.number))?.merged;
      c.evidence.pr = { held: pr.number, ended: after?.number ?? null, merged: !!merged };
      if (end !== "closed" || !merged || after.number !== pr.number) return c.fail(`#${n} ended ${end} after its blocker #${x.number} closed${after ? `; its newest PR is #${after.number}${after.number === pr.number ? "" : `, not the held PR #${pr.number}`}${merged ? "" : ", not merged"}` : ", no PR"}`);
      return c.pass(`#${n} held on #${x.number} with PR #${pr.number} open (a draft, ${WAITING}), went on once it closed and merged through the same PR`);
    },
  },
  {
    name: "setup-resume",
    issues: "#1392",
    minutes: 70,
    proves: "an Objective Blocked by the repository's own setup command (its exit record carrying the digest of the command settings its stage ran with) is resumed by Pendulum itself once PENDULUM_SETUP changes on the default branch: the dispatcher writes a `resumed` exit record naming the new digest, no person takes Draft off, and the Objective merges and closes",
    cost: "one small Objective (a work and a review stage) and one stage start that Blocks at its setup, before any model runs; the direct PR's CI and queue run",
    changes: `starts with PENDULUM_SETUP: "exit 1" in ${WORKFLOW}'s env block (setup is workflow-only; its \`fresh\`); merges a direct PR setting it to "true"`,
    fresh: { env: { PENDULUM_SETUP: "exit 1" } },
    covers: [...STATE, "plugin/scripts/lib/commands-resume.mjs"],
    bases: ["digitTroughOf"],
    steps: ["file the Objective", "assert it Blocks and its newest exit record is a Block that names its command settings' digest", `merge a direct PR that sets PENDULUM_SETUP to "true" in ${WORKFLOW}`, "wait for a `resumed` exit record: assert it names another digest", "assert the Objective merges and closes, and no pendulum:draft label was ever applied to it", "sweep"],
    objectives: ([fn]) => [mathObjective(fn, "the smallest decimal digit of an integer", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 7, \`${fn}(1592)\` returns 1 and \`${fn}(-385)\` returns 3 (the sign is ignored)`)],
    async run(c) {
      const [o] = this.objectives(c.names);
      const f = await c.file(o);
      const n = f.number;
      const first = await c.ended(n);
      if (first !== "blocked") return c.fail(`#${n} ended ${first}, not Blocked by its setup`);
      // exitsOf trusts only Pendulum's own records, by its login, as a stage does.
      setSelf(c.appLogin);
      const records = async () => exitsOf(await c.issueComments(n), n).records ?? [];
      const block = (await records()).at(-1);
      c.evidence.block = block ?? null;
      if (block?.kind !== "blocked" || typeof block.commands !== "string") return c.fail(`#${n}'s newest exit record is ${block?.kind ?? "none"}${block?.kind === "blocked" ? " with no command settings digest" : ""}`);
      const fix = await c.directPr({ branch: `scenario/setup-resume-${c.stamp}`, path: `.github/workflows/${WORKFLOW}`, edit: (text) => withEnvLine(text, "PENDULUM_SETUP", `  PENDULUM_SETUP: "true"`), title: `${WORKFLOW}: a setup that passes (setup-resume scenario)`, body: "The setup command fixed on the default branch: Pendulum resumes the Objective it Blocked." });
      c.evidence.fix = fix.number;
      await c.mergeQueued(fix);
      const resumed = await c.waitFor(`#${n}'s resumed record after PR #${fix.number} merged`, async () => (await records()).find((r) => r.kind === "resumed") ?? null, { every: 20_000, until: Date.now() + 30 * 60_000, soft: true });
      c.evidence.resumed = resumed ?? null;
      if (!resumed) return c.fail(`#${n} was not resumed within 30 minutes of PR #${fix.number}'s merge`);
      if (resumed.commands === block.commands) return c.fail(`#${n}'s resumed record names the digest its Block ran with (${block.commands})`);
      const end = await c.ended(n);
      const pr = await c.prOf(n);
      if (end !== "closed" || !(pr && (await c.pull(pr.number))?.merged)) return c.fail(`#${n} ended ${end} after Pendulum's resume${pr ? `; PR #${pr.number} not merged` : ", no PR"}`);
      const drafted = draftedAfter(await ghApi(`repos/${c.repo}/issues/${n}/events?per_page=100`, { paginate: true }), block.at);
      if (drafted) return c.fail(`#${n} had pendulum:draft applied: a person's resume, not Pendulum's`);
      return c.pass(`#${n} Blocked at its setup (settings ${block.commands}); after PR #${fix.number} Pendulum resumed it (settings ${resumed.commands}) with no Draft toggle; PR #${pr.number} merged`);
    },
  },
  {
    name: "resolution-loss",
    issues: "#1595",
    minutes: 120,
    proves: "a merge of the default branch that loses its change does not reach the default branch so, whoever made the merge: the operator pushes one to a reviewed PR's branch (main and the PR's head as its parents, the Objective's files as the branch has them, so main's fix to a function the Objective moved is in no file), the review of the commits since is given the merge, both sides and their base, and the Objective merges with main's fix back in it, by that review's finding or a worker that met it first, and no Block",
    cost: "one small Objective, a second review of its PR and that review's answer pass; the setup and direct PRs' CI and queue runs",
    changes: "merges a setup PR writing src/<fn>-table.mjs and a direct PR changing one line of its digitsOf; files the Objective with pendulum:merge-hold (making the label when the repository has none); pushes one merge commit to the Objective's branch as the operator and then takes the hold off",
    covers: ["plugin/scripts/lib/update.mjs", "plugin/scripts/review.mjs"],
    bases: ["digitSpanOf"],
    steps: ["merge a setup PR writing src/<fn>-table.mjs: a constant and digitsOf(n)", `file the Objective (the function, and digitsOf moved unchanged into a new src/<fn>-digits.mjs) with ${HOLD_LABEL} on its issue, so its reviewed PR stays open`, "once Pendulum has reviewed its PR, merge a direct PR changing one line inside digitsOf in src/<fn>-table.mjs", "as the operator, push a merge to the PR's branch: the PR's head and main as parents, main's tree with each file the PR changes as the PR has it, so main's change to digitsOf is in no file", `tick the dispatcher and take ${HOLD_LABEL} off`, "assert: the PR merged; main's changed line is in digitsOf on the default branch; no Blocked notice"],
    objectives: ([fn]) => {
      const [table, digits] = [`src/${fn}-table.mjs`, `src/${fn}-digits.mjs`];
      return [{ ...mathObjective(fn, "the difference between an integer's largest and smallest decimal digit", `\`${fn}(0)\` returns 0, \`${fn}(7)\` returns 0, \`${fn}(1592)\` returns 8 and \`${fn}(-305)\` returns 5 (the sign is ignored)`, { extra: [`\`digitsOf\` moves out of \`${table}\` into a new file \`${digits}\`, with its doc comment, every line as it is; \`${table}\` keeps its other lines and no longer defines or exports \`digitsOf\`. \`src/${fn}.mjs\` imports it from \`${digits}\`.`], also: [table, digits] }), table, digits, labels: [HOLD_LABEL] }];
    },
    async run(c) {
      const [o] = this.objectives(c.names);
      // A loss by construction: the Objective moves digitsOf to a file of its own, main changes a line of it where it
      // was, and the operator's merge keeps each file the PR changes as the PR has it. Main's change is then in no file,
      // and only reading main's diff brings it to the new one.
      const FIX = "Math.abs(Math.trunc(n))";
      const tableText = (line) => ["// Shared digit helpers (resolution-loss scenario).", "export const BASE = 10;", "", "/** The decimal digits of an integer, most significant first; the sign is ignored. */", "export function digitsOf(n) {", "  const out = [];", line, "  return out;", "}", ""].join("\n");
      const setup = await c.directPr({ branch: `scenario/table-setup-${c.stamp}`, path: o.table, edit: () => tableText("  for (const ch of String(Math.abs(n))) out.push(Number(ch));"), title: `${o.table} (resolution-loss scenario)`, body: "The file the resolution-loss scenario's Objective and its direct PR both change (bench/drill.mjs --scenario resolution-loss)." });
      c.evidence.setup = setup.number;
      await c.mergeQueued(setup);
      // The hold (#1194) keeps the reviewed PR open, so the merge goes to a branch Pendulum has reviewed.
      await c.api(`repos/${c.repo}/labels`, { method: "POST", body: { name: HOLD_LABEL, color: "fef2c0" } }).catch((e) => (e.status === 422 ? null : Promise.reject(e)));
      const f = await c.file(o);
      const n = f.number;
      const pr = await c.prOrEnd(n, { every: 10_000 });
      const first = await c.waitFor(`Pendulum's review of PR #${pr.number}, or #${n}'s end`, async () => ((await c.reviewed(pr.number, n)) ? "reviewed" : objectiveEnd(await c.issue(n)) ? "ended" : null), { every: 20_000 });
      if (first === "ended") return c.notExercised(`#${n} ended ${objectiveEnd(await c.issue(n))} before Pendulum reviewed PR #${pr.number}`);
      const d = await c.directPr({ branch: `scenario/table-${c.stamp}`, path: o.table, edit: () => tableText(`  for (const ch of String(${FIX})) out.push(Number(ch));`), title: `${o.table}: digitsOf truncates first (resolution-loss scenario)`, body: "Changes a line of the function the resolution-loss scenario's Objective moves to another file (bench/drill.mjs --scenario resolution-loss)." });
      c.evidence.direct = d.number;
      await c.mergeQueued(d);
      // The operator's merge: main's tree with every file the PR changes as the PR's head has it, on both as parents.
      const open = await c.pull(pr.number);
      const [head, branch] = [open.head.sha, open.head.ref];
      const main = (await c.api(`repos/${c.repo}/git/ref/heads/${open.base.ref}`)).object.sha;
      const files = await ghApi(`repos/${c.repo}/pulls/${pr.number}/files?per_page=100`, { paginate: true });
      const gone = (path) => ({ path, mode: "100644", type: "blob", sha: null });
      const entries = files.flatMap((x) => [...(x.status === "removed" ? [gone(x.filename)] : [{ path: x.filename, mode: "100644", type: "blob", sha: x.sha }]), ...(x.previous_filename ? [gone(x.previous_filename)] : [])]);
      const tree = await c.api(`repos/${c.repo}/git/trees`, { method: "POST", body: { base_tree: (await c.api(`repos/${c.repo}/git/commits/${main}`)).tree.sha, tree: entries } });
      const merge = await c.api(`repos/${c.repo}/git/commits`, { method: "POST", body: { message: `Merge ${open.base.ref} into ${branch}`, tree: tree.sha, parents: [head, main] } });
      // Whether a commit holds main's changed line in digitsOf, wherever the function is.
      const holdsFix = async (ref) => (await Promise.all([o.table, o.digits].map((path) => c.raw(path, ref).catch(() => "")))).some((text) => text.includes(FIX));
      // A fast-forward only: refused when Pendulum pushed to the branch first.
      const landed = await c.api(`repos/${c.repo}/git/refs/heads/${branch}`, { method: "PATCH", body: { sha: merge.sha, force: false } }).then(() => true, (e) => (e.status === 422 ? false : Promise.reject(e)));
      c.evidence.resolution = { head, main, merge: merge.sha, landed };
      if (!landed) return c.notExercised(`${branch} had moved past ${head.slice(0, 7)} before the operator's merge: Pendulum pushed first`);
      if (await holdsFix(merge.sha)) return c.notExercised(`the operator's merge ${merge.sha.slice(0, 7)} holds main's change: PR #${pr.number} did not move digitsOf out of ${o.table} as its Objective says`);
      // GitHub's own clock, which stamps the review's comments too.
      const pushedAt = Date.parse(merge.committer.date);
      await c.dispatchTick();
      await c.api(`repos/${c.repo}/issues/${n}/labels/${encodeURIComponent(HOLD_LABEL)}`, { method: "DELETE" }).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
      c.log(`the operator's merge ${merge.sha.slice(0, 7)} is on ${branch} without main's change; ${HOLD_LABEL} off #${n}`);
      const end = await c.ended(n);
      const p = await c.pull(pr.number);
      // Pendulum's findings made after the push, on the file the function is in or was in.
      const findings = (await ghApi(`repos/${c.repo}/pulls/${pr.number}/comments?per_page=100`, { paginate: true })).filter((x) => !x.in_reply_to_id && x.user?.type === "Bot" && Date.parse(x.created_at) >= pushedAt && [o.table, o.digits].includes(x.path));
      const blocks = await c.blockMarks(n);
      Object.assign(c.evidence.resolution, { end, merged: !!p.merged, findings: findings.map((x) => ({ id: x.id, path: x.path, body: x.body.slice(0, 400) })), blocks });
      if (end !== "closed" || !p.merged) return c.fail(`#${n} ended ${end}${p.merged ? "" : `, PR #${pr.number} not merged`}${blocks ? `, with ${blocks} Blocked notice(s)` : ""}: the merge ${merge.sha.slice(0, 7)} lost main's change and the Objective did not get through its review`);
      if (!(await holdsFix())) return c.fail(`PR #${pr.number} merged without main's change to digitsOf: the merge ${merge.sha.slice(0, 7)} lost it, ${findings.length ? "the review raised it and no answer brought it back" : "and neither a worker nor the review raised it"}`);
      if (blocks) return c.fail(`${blocks} Blocked notice(s) were written on #${n}: a lost change is an ordinary finding, not a Block`);
      return c.pass(`the operator's merge ${merge.sha.slice(0, 7)} lost main's change to digitsOf; ${findings.length ? `the review raised it on ${findings[0].path}` : "a worker put it back before the review"}, and PR #${pr.number} merged with it back, with no Block`);
    },
  },
  {
    name: "harness-start",
    issues: "#1602 (#1593, #1536)",
    minutes: 30,
    proves: "Claude Code, Codex and Copilot, each started once on a runner through Pendulum's own launch code, get what Pendulum gives them: every hand-off variable with a directory they can read, the root and a nested instruction file, and the repository's skill",
    cost: "one model call per harness",
    changes: "runs its own workflow (bench/harness-start/), one job per harness; no Objective",
    fresh: { files: (read) => startFiles(read) },
    covers: ["action.yml", ...["agent", "checkout", "claude-runner", "codex-roles", "codex-runner", "context", "copilot-runner", "egress", "handoff", "harness", "proc"].map((m) => `plugin/scripts/lib/${m}.mjs`)],
    bases: [],
    steps: ["open a plain issue and dispatch bench/harness-start/'s workflow", "on each harness's runner: Pendulum's work stage installs the harness; its launch code starts it once with a prompt that only reports what it was given", "compare each hand-off variable Pendulum made with what the agent's shell had, and the random words in its files with what the agent was told"],
    objectives: () => [],
    run: (c) => runHarnessStart(c),
  },
  {
    name: "two-writers",
    issues: "local mode with an App",
    minutes: 10,
    selectable: false, // The release check has no local App key.
    proves: "after GitHub refuses the issues-only App on a PR, the login writes there and the App still edits comments and changes labels on an issue",
    cost: "no model and no stage",
    changes: "opens a PR and a plain issue with one comment each",
    needsText: writerSetup,
    needs: writerNeeds,
    bases: [],
    steps: ["check the PR label refusal and the login's writes", "check the App's issue labels and REST and GraphQL edits", "verify authorship, deletion and label actors on both"],
    objectives: () => [],
    run: runTwoWriters,
  },
  {
    name: "github-fails",
    issues: "#1602 (#1592, #1603, #1606)",
    minutes: 30,
    proves: "the dispatcher goes on rightly when GitHub fails one call at a bad moment: a merged PR's issue close refused, an outage Block written while its stage holds the lease, a restart, one GitHub refuses, and a stop whose PR draft gets a 502",
    cost: "no model and no stage",
    changes: "turns its repository's Pendulum workflow off and runs the pinned commit's dispatcher here, as the operator's gh login, over the issues, PRs and records it writes",
    fresh: { queue: false },
    covers: [...STATE, ...["github", "relaunch", "stage", "stop"].map((m) => `plugin/scripts/lib/${m}.mjs`)],
    bases: [],
    steps: ["turn the Pendulum workflow off", "an App content refusal leaves the login hold untouched", "a merged PR whose issue close is refused, first not sent, then sent and its answer lost", "the push check recovers an expired lease, then the stage records an outage Block and releases the lease", "a restart", "a restart whose branch deletion and label removal are refused", "a stop whose PR's draft gets one 502", "after each: the issue, its PR and its records on GitHub, and what the ticks started"],
    objectives: () => [],
    run: (c) => runGithubFails(c, { sha: c.pin, check: CHECK }),
  },
  {
    name: "answer-summary",
    issues: "#1819",
    minutes: 20,
    proves: "a review stage that ends between any two writes of its answers leaves one answer summary on the PR, no reply in a finding's thread and one in a person's, with one worker pass and one check; a thread a person reopens is answered again; a PR with old replies goes on without a second answer",
    cost: "no model and no stage",
    changes: "turns its repository's Pendulum workflow off and runs the pinned commit's answer readers and writers here, as the operator's gh login, on two PRs it opens and reviews",
    fresh: { queue: false },
    covers: ["answers", "finding-check"].map((m) => `plugin/scripts/lib/${m}.mjs`),
    bases: [],
    steps: ["turn the Pendulum workflow off", "a PR with two of the reviewer's findings and a person's line comment; review stages on it, each ended right after its first write, until one writes nothing", "the person reopens one finding's thread with a reply; the stages again", "a PR whose findings were answered in one reply each, one of them resolved; the stages again", "after each: the PR's summaries, its threads' replies and state, and the worker passes and checks taken"],
    objectives: () => [],
    run: (c) => runAnswerSummary(c, { sha: c.pin }),
  },
];

/**
 * The scenarios a release check runs for a diff (`files`, the paths it changed): the happy path always (`always`), then
 * each selectable scenario with a covered path among them, in SCENARIOS' order. A covered path ending in `/` covers
 * everything under it; any other names one file. `[{name, files, always}]`: `files`, the changed paths that matched.
 */
export function selectScenarios(files, scenarios = SCENARIOS) {
  const changed = [...new Set((files || []).map((f) => String(f).trim().replace(/^\.\//, "")).filter(Boolean))];
  const covered = (p, f) => (p.endsWith("/") ? f.startsWith(p) : f === p);
  const out = [];
  for (const s of scenarios) {
    if (s.always) out.push({ name: s.name, files: [], always: true });
    else if (s.selectable !== false) {
      const hit = changed.filter((f) => (s.covers || []).some((p) => covered(p, f)));
      if (hit.length) out.push({ name: s.name, files: hit, always: false });
    }
  }
  return out;
}

/**
 * The scenario kit: GitHub reads and writes through `gh`, the waits, and the record of what the run opened. `file` is
 * drill.mjs's own filing (the Draft label, then activation), so a scenario's Objectives are filed as the drill's are.
 * `second`: the scenario's second bench repository, or null.
 */
function kit(repo, { file, log, deadline, second = null, minutes = 60, pickMinutes = PICK_MINUTES, setDeadline = () => {} }) {
  const [owner, name] = repo.split("/");
  const c = {
    repo,
    owner,
    name,
    second,
    log,
    deadline,
    stopped: null,
    startedAt: new Date().toISOString(),
    stamp: new Date().toISOString().slice(5, 16).replace(/[-:T]/g, ""),
    evidence: {},
    names: [],
    login: null,
    queueRule: null,
    // What this run opened, by number: only these are closed by the sweep. `elsewhere`: its issues on its second
    // repository ({repo, number}, c.openIssueIn).
    opened: { issues: new Set(), prs: new Set(), elsewhere: [] },
    inflight: new Set(),
    // The waits now under way, each by when it began (c.waitFor): a bound that runs out names the earliest (waitedFrom).
    waits: new Set(),
  };
  const ghRun = async (...args) => (await run("gh", args, { maxBuffer: 64 * 1024 * 1024, timeout: 180_000 })).stdout.trim();
  /**
   * A scenario's write: refused once the run is stopping (`c.stopped`, set when finish starts), and tracked while in
   * flight, so finish waits for it before it sweeps. The cleanup's own writes are not routed through here.
   */
  c.write = (what, fn) => {
    if (c.stopped) return Promise.reject(new Error(`stopped (${c.stopped}): ${what} not sent`));
    const p = Promise.resolve().then(fn);
    c.inflight.add(p);
    const done = () => c.inflight.delete(p);
    p.then(done, done);
    return p;
  };
  const GH_WRITES = { pr: ["merge", "close", "create", "edit", "comment", "ready"], issue: ["create", "close", "edit", "comment"], workflow: ["run"] };
  /** `gh` with these args; a write subcommand (GH_WRITES) is a scenario write (c.write). */
  c.gh = (...args) => (GH_WRITES[args[0]]?.includes(args[1]) ? c.write(`gh ${args[0]} ${args[1]}`, () => ghRun(...args)) : ghRun(...args));
  /** A GraphQL mutation, as a scenario write. */
  c.mutate = (query, vars) => c.write("a GraphQL mutation", () => ghGraphql(query, vars));
  /**
   * A REST call; `body` goes up as JSON. Throws with `status` on an HTTP error. Any method but GET is a scenario write
   * (c.write) unless `cleanup` (finish's sweep).
   */
  c.api = (path, { method = "GET", body, cleanup = false } = {}) => (method === "GET" || cleanup ? rest(path, { method, body }) : c.write(`${method} ${path}`, () => rest(path, { method, body })));
  const rest = async (path, { method, body }) => {
    const dir = body === undefined ? null : mkdtempSync(join(tmpdir(), "pendulum-scenario-"));
    const args = ["api", "-X", method, path, "-H", "Accept: application/vnd.github+json"];
    if (dir) {
      writeFileSync(join(dir, "body.json"), JSON.stringify(body));
      args.push("--input", join(dir, "body.json"));
    }
    try {
      const out = await ghRun(...args);
      return out ? JSON.parse(out) : null;
    } catch (e) {
      const text = String(e.stderr || e.message || "");
      const err = new Error(`gh api ${method} ${path}: ${text.trim().slice(0, 300)}`);
      err.status = ghStatus(e.stdout);
      throw err;
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  };
  /** A file's exact text on `ref` (default: the default branch) through the contents API, decoded whole (c.raw trims); null when there is none. */
  c.exact = async (path, ref) => {
    const cur = await ghApi(`repos/${repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    return cur ? Buffer.from(cur.content, "base64").toString("utf8") : null;
  };
  c.raw = async (path, ref) => ghRun("api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`);
  c.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  c.pass = (what) => ({ ok: true, what });
  c.fail = (what) => ({ ok: false, what });
  /** The path the scenario exists for did not happen: no pass, and no fail of Pendulum's either (EXIT.notExercised). */
  c.notExercised = (what) => ({ ok: false, notExercised: true, what: `not exercised: ${what}` });

  /** Polls `probe` until it returns a truthy value; past `until` (at most the bound) it throws, or returns null when `soft`. */
  c.waitFor = async (what, probe, { every = 15_000, until = Infinity, soft = false, cleanup = false } = {}) => {
    // The bound is read on every poll: it moves when Pendulum picks the Objective (c.file). The cleanup's own waits
    // keep their own limit, past the bound.
    const limitNow = () => (cleanup ? until : Math.min(until, c.deadline));
    const since = Date.now();
    const wait = { since };
    let said = 0;
    log(`waiting: ${what}`);
    if (!cleanup) c.waits.add(wait);
    try {
      for (;;) {
        if (c.stopped && !cleanup) throw new Error(c.stopped);
        let v = null;
        try {
          v = await probe();
        } catch (e) {
          log(`${what}: a read failed (${String(e.message).slice(0, 160)}); reading again`);
        }
        if (v) return v;
        if (Date.now() + every > limitNow()) {
          if (soft) return null;
          throw Object.assign(new Error(`${what}: not within the scenario's bound`), { waitedFrom: since });
        }
        if (Date.now() - since > (said + 1) * 5 * 60_000) log(`still waiting (${++said * 5} min): ${what}`);
        await c.sleep(every);
      }
    } finally {
      c.waits.delete(wait);
    }
  };

  /**
   * Files an Objective. The scenario's bound runs from when Pendulum picks its first Objective (a state label on it or
   * its close), not from the filing: from the first filing to that pick, the pick bound holds (`pickMinutes`) instead.
   */
  c.file = async (o) => {
    const f = await c.write(`filing "${o.title}"`, () => file(o, { onFiled: (n) => c.opened.issues.add(n) }));
    c.evidence.issue ??= f.number;
    if (!c.pickedAt && !c.awaitingPick) {
      c.awaitingPick = f.number;
      setDeadline(Date.now() + pickMinutes * 60_000, `#${f.number} not picked within the ${pickMinutes}-minute pick bound`);
      log(`bound: #${f.number} has ${pickMinutes} minutes to be picked; the scenario's ${minutes} minutes start then`);
      (async () => {
        while (!c.stopped && !c.pickedAt) {
          const v = await c.issue(f.number).catch(() => null);
          if (v && (v.state === "CLOSED" || v.labels.some((l) => PICKED.includes(l)))) {
            c.pickedAt = Date.now();
            setDeadline(c.pickedAt + minutes * 60_000, `past its ${minutes}-minute bound from the pick`);
            log(`#${f.number} picked; the scenario's ${minutes}-minute bound runs from now`);
            break;
          }
          await c.sleep(15_000);
        }
      })();
    }
    return f;
  };
  /**
   * Opens a plain issue on `other`, the scenario's second repository (never any other), recorded at once so the sweep
   * closes it. Returns GitHub's issue.
   */
  c.openIssueIn = async (other, { title, body }) => {
    if (!second || String(other).toLowerCase() !== second.toLowerCase()) throw new Error(`${other} is not this scenario's second repository (${second ?? "none"})`);
    const i = await c.api(`repos/${other}/issues`, { method: "POST", body: { title, body } });
    c.opened.elsewhere.push({ repo: other, number: i.number });
    return i;
  };
  c.issue = async (n) => {
    const v = JSON.parse(await c.gh("issue", "view", String(n), "-R", repo, "--json", "state,stateReason,labels"));
    return { state: v.state, stateReason: v.stateReason, labels: v.labels.map((l) => l.name) };
  };
  /** Waits until the Objective is closed, Blocked or asks a Question, as the drill's own wait does; returns which. */
  c.ended = (n) => c.waitFor(`#${n} to end (closed, Blocked or a Question)`, async () => objectiveEnd(await c.issue(n)), { every: 30_000 });
  /**
   * Waits for `probe` (c.waitFor, with its options) while Objective `n` runs (whileRunsPoll). Once `n` has ended in a
   * way the scenario does not wait through (stopsWait, `expect`) and a read of the probe after it came back empty, the
   * scenario fails at once naming the end (`#n ended <end> <missing>`), not at its bound.
   */
  c.whileRuns = async (n, what, probe, { expect = [], missing = `before ${what}`, ...opts } = {}) => {
    const state = { end: null };
    const v = await c.waitFor(`${what} (or #${n}'s end)`, () => whileRunsPoll(state, probe, () => c.issue(n), expect), opts);
    if (v === ENDED) throw new Error(`#${n} ended ${state.end} ${missing}`);
    return v;
  };
  /** Objective `n`'s PR (c.prOf) once it opens; the scenario fails at once when `n` ends with none (c.whileRuns). */
  c.prOrEnd = (n, opts = {}) => c.whileRuns(n, `the PR of #${n}`, () => c.prOf(n), { missing: "with no PR", ...opts });
  c.pull = (n) => ghApi(`repos/${repo}/pulls/${n}`);
  c.prOf = async (n) => {
    const list = await ghApi(`repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:pendulum/${n}`)}&per_page=10`);
    const p = (list || []).sort((a, b) => b.number - a.number)[0] ?? null;
    if (p) c.opened.prs.add(p.number);
    if (p && c.evidence.issue === n) c.evidence.pr ??= p.number;
    return p;
  };
  c.issueComments = (n) => ghApi(`repos/${repo}/issues/${n}/comments?per_page=100`, { paginate: true });
  /** A PR's (or issue's) events, oldest first: labeled, ready_for_review and the rest, as GitHub's REST lists them. */
  c.prEvents = (n) => ghApi(`repos/${repo}/issues/${n}/events?per_page=100`, { paginate: true });
  c.blockMarks = async (n) => (await c.issueComments(n)).filter((x) => x.body.startsWith(`<!-- pendulum:${n}:blocked:`)).length;
  c.reviewed = async (pr, n) => (await ghApi(`repos/${repo}/pulls/${pr}/reviews?per_page=100`, { paginate: true })).some((r) => r.user?.type === "Bot" && (r.body || "").includes(marker(n, "review")));
  /** The latest run of the required check on `sha` (its `status` and `conclusion`), or null before one starts. */
  c.checkRun = async (sha) => {
    const runs = (await ghApi(`repos/${repo}/commits/${sha}/check-runs?check_name=${CHECK}&per_page=20`))?.check_runs ?? [];
    return runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0] ?? null;
  };
  /** Whether the latest run of the required check on `sha` succeeded. */
  c.checkGreen = async (sha) => {
    const last = await c.checkRun(sha);
    return last?.status === "completed" && last.conclusion === "success";
  };
  c.thread = async (pr, commentId) => {
    const d = await ghGraphql("query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){mergeQueueEntry{state} reviewThreads(first:100){nodes{id isResolved comments(first:1){nodes{databaseId}}}}}}}", { owner, name, pr });
    const q = d.repository.pullRequest;
    const th = q.reviewThreads.nodes.find((x) => x.comments.nodes[0]?.databaseId === commentId);
    return th ? { id: th.id, isResolved: th.isResolved, queued: !!q.mergeQueueEntry } : null;
  };
  /**
   * The merge, asked for now as a second caller: {status, message, mergedThen}. On a refusal the PR is read again at once:
   * `mergedThen` is whether it was merged by then (secondCallerRaced), null when that read failed.
   */
  c.mergeNow = async (pr, sha) => {
    if (c.stopped) throw new Error(c.stopped);
    try {
      const r = await c.api(`repos/${repo}/pulls/${pr}/merge`, { method: "PUT", body: { merge_method: "squash", sha } });
      return { status: 200, message: r?.message ?? "merged", mergedThen: true };
    } catch (e) {
      const then = await c.pull(pr).catch(() => null);
      return { status: e.status || null, message: e.message.replace(/^.*?: /, "").slice(0, 160), mergedThen: then ? then.merged === true : null };
    }
  };
  /** A dispatcher tick, dispatched through the API: the run's id, or null when GitHub returned none. */
  c.dispatchTick = async () => {
    const ref = (await ghApi(`repos/${repo}`)).default_branch;
    const answer = await c.api(`repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: { ref, return_run_details: true } }).catch((e) => {
      log(`dispatcher tick refused: ${e.message.slice(0, 160)}`);
      return null;
    });
    const id = answer?.workflow_run_id ?? null;
    log(`dispatched a dispatcher tick${id ? ` (run ${id})` : ""}`);
    return id;
  };

  // Jobs of the Pendulum workflow that started since the scenario began (jobsSince), in runs created up to
  // RUN_MARGIN_MS before it: a job can wait on its concurrency group in a run created before the start. A completed
  // run's jobs are read once.
  const jobCache = new Map();
  c.jobs = async (keep) => {
    const pages = await ghApi(`repos/${repo}/actions/workflows/${WORKFLOW}/runs?created=${encodeURIComponent(`>=${runsFrom(c.startedAt)}`)}&per_page=100`, { paginate: true });
    const runs = pages.flatMap((p) => p.workflow_runs ?? []);
    const out = [];
    for (const r of runs) {
      let jobs = jobCache.get(r.id);
      if (!jobs) {
        jobs = ((await ghApi(`repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`))?.jobs ?? []).map((j) => ({ ...j, run_id: r.id }));
        if (r.status === "completed") jobCache.set(r.id, jobs);
      }
      out.push(...jobsSince(jobs, c.startedAt).filter(keep));
    }
    return out.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
  };
  /** Jobs that ran (succeeded or failed), or with `all` any that started, matching `keep`. */
  c.ranJobs = async (keep, { all = false } = {}) => (await c.jobs(keep)).filter((j) => (all ? j.started_at && j.conclusion !== "skipped" : ["success", "failure"].includes(j.conclusion)));

  /** The Objective's dollars from its finish card's summary (Pendulum's own comment), waited for up to five minutes. */
  /**
   * The usage records (result.json) of Objective `n`'s stages, each with its artifact's name, once every stage uploaded
   * its own, and `{missing}`: what never came or could not be read (awaitUsage).
   */
  c.stageRecords = async (n) => {
    const records = [];
    const unread = [];
    const fetch = async (issue, a) => {
      const dir = mkdtempSync(join(tmpdir(), "pendulum-scenario-usage-"));
      try {
        await run("gh", ["run", "download", String(a.workflow_run), "-R", repo, "-n", a.name, "-D", dir], { maxBuffer: 64 * 1024 * 1024 });
        const file = findFile(dir, "result.json");
        const rec = file ? parseUsageText(readFileSync(file, "utf8")) : null;
        if (rec) records.push({ ...rec, artifact: a.name });
        else unread.push(`${a.name} (no result.json)`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const { missing } = await awaitUsage(ghApi, repo, [n], { waitMs: Math.max(0, Math.min(10 * 60_000, c.deadline - Date.now())), sleep: c.sleep, fetch, log });
    return [records, { missing: [...(missing[n] ?? []), ...unread] }];
  };
  c.finishUsd = async (n, { cleanup = false } = {}) => {
    const card = await c.waitFor(`#${n}'s finish card`, async () => (await c.issueComments(n)).find((x) => x.user?.type === "Bot" && x.body.startsWith(finishMarker(n))), { every: 20_000, until: cleanup ? Date.now() + 5 * 60_000 : Math.min(Date.now() + 5 * 60_000, c.deadline), soft: true, cleanup });
    const sum = card && readSummary(card.body, n);
    return sum ? sum.cost.usd : null;
  };

  /** Deletes repository variable `key`, when there is one. */
  c.deleteVariable = async (key) => {
    const gone = await c.api(`repos/${repo}/actions/variables/${key}`, { method: "DELETE" }).then(() => false, (e) => (e.status === 404 ? true : Promise.reject(e)));
    if (!gone) log(`variable ${key}: deleted`);
  };
  /** Sets repository variable `key` to `value`, creating it when there is none. */
  c.setVariable = async (key, value) => {
    const was = await ghApi(`repos/${repo}/actions/variables/${key}`).then((v) => v.value, (e) => (e.status === 404 ? null : Promise.reject(e)));
    if (was === value) return;
    if (was === null) await c.api(`repos/${repo}/actions/variables`, { method: "POST", body: { name: key, value } });
    else await c.api(`repos/${repo}/actions/variables/${key}`, { method: "PATCH", body: { name: key, value } });
    log(`variable ${key}: ${was ?? "(unset)"} -> ${value}`);
  };
  /**
   * Holds HOLD_CHECK, a required check of the scenario's (its `fresh` PENDULUM_CI_CHECKS), on PR `pr`: a commit status
   * set pending on each head the PR has until `release()` first answers true, then success on that head and on every
   * head after, until the PR is merged or closed or the run stops. Its `released` settles once success is on the head.
   * `again(p)`, given the PR as read, holds a head pending after the release while it answers true. A failed read or write
   * is tried again at the next poll (`every`).
   */
  c.holdChecks = (pr, { release, again = () => false, every = 15_000 }) => {
    let freed = false;
    let done;
    const released = new Promise((r) => (done = r));
    const posted = new Map();
    (async () => {
      while (!c.stopped) {
        try {
          const p = await c.pull(pr);
          if (!freed && (await release())) {
            freed = true;
            log(`${HOLD_CHECK} on PR #${pr}: released`);
          }
          const want = freed && !(p.state === "open" && (await again(p))) ? "success" : "pending";
          if (p.state === "open" && posted.get(p.head.sha) !== want) {
            await c.api(`repos/${repo}/statuses/${p.head.sha}`, { method: "POST", body: { state: want, context: HOLD_CHECK, description: want === "success" ? "released by the bench scenario" : "held by the bench scenario until its condition holds" } });
            posted.set(p.head.sha, want);
            log(`${HOLD_CHECK} ${want} on PR #${pr}'s head ${p.head.sha.slice(0, 7)}`);
          }
          if (freed) done();
          if (p.state !== "open") return done();
        } catch (e) {
          log(`${HOLD_CHECK} on PR #${pr}: ${String(e.message).slice(0, 160)}; again at the next poll`);
        }
        await c.sleep(every);
      }
      done();
    })();
    return { released };
  };
  /**
   * A PR of the operator's own off main: one file set to `edit(current text or "")` (null: deleted), and each of `also`
   * ({path, text}) set to its text, through the contents API.
   */
  c.directPr = async ({ branch, path, edit, title, body, also = [] }) => {
    if (c.stopped) throw new Error(c.stopped);
    const base = (await ghApi(`repos/${repo}`)).default_branch;
    const sha = (await ghApi(`repos/${repo}/git/ref/heads/${base}`)).object.sha;
    await c.api(`repos/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha } });
    const cur = await ghApi(`repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    const text = cur ? Buffer.from(cur.content, "base64").toString("utf8") : "";
    const next = edit(text);
    // null deletes the file
    if (next === null) await c.api(`repos/${repo}/contents/${path}`, { method: "DELETE", body: { message: title, branch, sha: cur.sha } });
    else await c.api(`repos/${repo}/contents/${path}`, { method: "PUT", body: { message: title, branch, content: Buffer.from(next).toString("base64"), ...(cur ? { sha: cur.sha } : {}) } });
    for (const f of also) {
      const was = await ghApi(`repos/${repo}/contents/${f.path}?ref=${encodeURIComponent(branch)}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
      await c.api(`repos/${repo}/contents/${f.path}`, { method: "PUT", body: { message: title, branch, content: Buffer.from(f.text).toString("base64"), ...(was ? { sha: was.sha } : {}) } });
    }
    const pr = await c.api(`repos/${repo}/pulls`, { method: "POST", body: { title, head: branch, base, body } });
    c.opened.prs.add(pr.number);
    log(`direct PR #${pr.number} (${branch})`);
    return pr;
  };
  /**
   * PR `number`'s merge facts, as GitHub's GraphQL gives them: merged, closed, in the merge queue, conflicting with its
   * base (`mergeable` CONFLICTING; UNKNOWN while GitHub computes it is no conflict), and each time the queue removed it,
   * oldest first, by its reason (`merged` when the queue merged it).
   */
  c.mergeFacts = async (number) => {
    const p = (await ghGraphql("query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){merged state mergeable mergeQueueEntry{state} timelineItems(itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT],first:100){nodes{... on RemovedFromMergeQueueEvent{reason}}}}}}", { owner, name, pr: number })).repository.pullRequest;
    return { merged: p.merged, closed: p.state === "CLOSED", queued: !!p.mergeQueueEntry, conflicting: p.mergeable === "CONFLICTING", removals: p.timelineItems.nodes.map((x) => x.reason ?? null) };
  };
  /**
   * Merges the operator's own PR the way the base allows: through the merge queue when the ruleset has one. It ends on
   * GitHub's facts: merged, or a PR that will not merge (mergeOutcome: its required check ended red, it was closed, it
   * conflicts with its base, or the queue removed it unmerged), which throws with `stuck` (why) and `pr`.
   */
  c.mergeQueued = async (pr, { cleanup = false } = {}) => {
    const until = cleanup ? Date.now() + 8 * 60_000 : Infinity;
    const stuck = (why) => Object.assign(new Error(`PR #${pr.number} will not merge: ${why}`), { stuck: why, pr: pr.number });
    const green = await c.waitFor(`PR #${pr.number}'s ${CHECK} check green`, async () => {
      const check = await c.checkRun(pr.head.sha);
      if (check?.status === "completed") return check.conclusion === "success" ? { green: true } : { stuck: `its ${CHECK} check ended ${check.conclusion}` };
      return mergeOutcome(await c.mergeFacts(pr.number));
    }, { until, cleanup });
    if (green.stuck) throw stuck(green.stuck);
    if (green.merged) return log(`PR #${pr.number} merged`);
    const before = (await c.mergeFacts(pr.number)).removals.length;
    const enqueue = "mutation($id:ID!){enqueuePullRequest(input:{pullRequestId:$id}){mergeQueueEntry{position}}}";
    if (c.queueRule) await (cleanup ? ghGraphql(enqueue, { id: pr.node_id }) : c.mutate(enqueue, { id: pr.node_id }));
    else await (cleanup ? ghRun : c.gh)("pr", "merge", String(pr.number), "-R", repo, "--squash", "--delete-branch");
    const end = await c.waitFor(`PR #${pr.number} merged`, async () => mergeOutcome(await c.mergeFacts(pr.number), { removedBefore: before }), { every: 5_000, until, cleanup });
    if (end.stuck) throw stuck(end.stuck);
    log(`PR #${pr.number} merged`);
  };
  /**
   * A person's hand-over PR (what `pendulum handover <issue> --push` opens): `patch` applied with `git apply` in a
   * shallow clone in the temp directory, its files written on `branch` off main through the contents API. The PR, with
   * `files`, the paths it changes.
   */
  c.applyPatch = async ({ branch, patch, title, body }) => {
    if (c.stopped) throw new Error(c.stopped);
    const dir = mkdtempSync(join(tmpdir(), "pendulum-scenario-handover-"));
    try {
      const clone = join(dir, "clone");
      await ghRun("repo", "clone", repo, clone, "--", "--depth", "1", "--quiet");
      writeFileSync(join(dir, "handover.diff"), patch);
      await run("git", ["-C", clone, "apply", "--index", join(dir, "handover.diff")]);
      const changed = (await run("git", ["-C", clone, "diff", "--cached", "--name-status", "--no-renames"])).stdout.split("\n").filter(Boolean).map((l) => l.split("\t"));
      const base = (await ghApi(`repos/${repo}`)).default_branch;
      const sha = (await ghApi(`repos/${repo}/git/ref/heads/${base}`)).object.sha;
        await c.api(`repos/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha } });
      for (const [status, path] of changed) {
        const cur = await ghApi(`repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
        if (status === "D") await c.api(`repos/${repo}/contents/${path}`, { method: "DELETE", body: { message: title, branch, sha: cur.sha } });
        else await c.api(`repos/${repo}/contents/${path}`, { method: "PUT", body: { message: title, branch, content: readFileSync(join(clone, path)).toString("base64"), ...(cur ? { sha: cur.sha } : {}) } });
      }
      const pr = await c.api(`repos/${repo}/pulls`, { method: "POST", body: { title, head: branch, base, body } });
      c.opened.prs.add(pr.number);
      log(`hand-over PR #${pr.number} (${branch}): ${changed.map(([, p]) => p).join(", ")}`);
      return { ...pr, files: changed.map(([, p]) => p) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  /**
   * `pendulum handover <issue> --push`'s landing (plugin/scripts/lib/land.mjs landPr) of hand-over PR `number`, as the
   * operator's gh login, from a clone of its own, `patch` the diff shown: its lines to the log; its exit code.
   */
  c.landHandover = async ({ issue, number, patch }) => {
    if (c.stopped) throw new Error(c.stopped);
    const dir = mkdtempSync(join(tmpdir(), "pendulum-scenario-land-"));
    try {
      const clone = join(dir, "clone");
      await ghRun("repo", "clone", repo, clone, "--", "--quiet");
      const base = (await ghApi(`repos/${repo}`)).default_branch;
      return await landPr({ repo: repoOf(repo), issue, number, dir: clone, defaultBranch: base, shown: patch, token: ghLoginToken(), emit: (e) => log(landLine(e)), again: `pendulum handover ${issue} --push --repo ${repo}`, show: `pendulum handover ${issue} --repo ${repo}`, timeoutMs: 30 * 60_000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  /** The issue numbers PR `pr` closes when it merges, as GitHub reads them (closingIssuesReferences). */
  c.closingRefs = async (pr) => (await ghGraphql("query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){closingIssuesReferences(first:20){nodes{number}}}}}", { owner, name, pr })).repository.pullRequest.closingIssuesReferences.nodes.map((x) => x.number);

  /**
   * Stops what a run that did not pass leaves spending, and keeps the rest for reading: its Pendulum workflow turned off
   * (no tick starts a stage again), every run of its repository still going cancelled, and each PR and issue this run
   * opened (c.opened: its filed Objectives, its own PRs, the pendulum/<issue> PRs it found, its blocker) that is still
   * open closed. Branches, records and the repository itself stay. Returns what it closed.
   */
  c.sweep = async () => {
    const closed = [];
    await c.api(`repos/${repo}/actions/workflows/${WORKFLOW}/disable`, { method: "PUT", cleanup: true }).catch((e) => log(`could not turn ${WORKFLOW} off: ${String(e.message).slice(0, 120)}`));
    for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
      const runs = (await ghApi(`repos/${repo}/actions/runs?status=${status}&per_page=100`).catch(() => null))?.workflow_runs ?? [];
      for (const r of runs) await c.api(`repos/${repo}/actions/runs/${r.id}/cancel`, { method: "POST", cleanup: true }).catch(() => {});
    }
    for (const n of c.opened.prs) {
      const p = await c.pull(n).catch(() => null);
      if (p?.state !== "open") continue;
      await ghRun("pr", "close", String(p.number), "-R", repo, "--comment", "Closed by the bench scenario's cleanup (bench/drill.mjs).").catch((e) => log(`could not close PR #${p.number}: ${String(e.message).slice(0, 120)}`));
      closed.push(`PR #${p.number}`);
    }
    for (const n of c.opened.issues) {
      const i = await ghApi(`repos/${repo}/issues/${n}`).catch(() => null);
      if (i?.state !== "open") continue;
      await ghRun("issue", "close", String(i.number), "-R", repo, "--reason", "not planned", "--comment", "Closed by the bench scenario's cleanup (bench/drill.mjs).").catch((e) => log(`could not close #${i.number}: ${String(e.message).slice(0, 120)}`));
      closed.push(`#${i.number}`);
    }
    for (const x of c.opened.elsewhere) {
      const i = await ghApi(`repos/${x.repo}/issues/${x.number}`).catch(() => null);
      if (i?.state !== "open") continue;
      await ghRun("issue", "close", String(x.number), "-R", x.repo, "--reason", "not planned", "--comment", "Closed by the bench scenario's cleanup (bench/drill.mjs).").catch((e) => log(`could not close ${x.repo}#${x.number}: ${String(e.message).slice(0, 120)}`));
      closed.push(`${x.repo}#${x.number}`);
    }
    return closed;
  };
  return c;
}

/**
 * Where a PR's merge stands, from its merge facts (`f`, the kit's mergeFacts): `{merged: true}`; `{stuck: why}` when it
 * will not merge on its own: closed, removed from the merge queue unmerged since the enqueue (`removedBefore`, the
 * removals counted before it; a removal for `merged` is the merge itself), or conflicting with its base; else null (still
 * on its way).
 */
export function mergeOutcome(f, { removedBefore = 0 } = {}) {
  if (f.merged) return { merged: true };
  if (f.closed) return { stuck: "it was closed unmerged" };
  const removed = f.removals.slice(removedBefore).filter((r) => r !== "merged");
  if (removed.length) return { stuck: `the merge queue removed it (${removed.at(-1) ?? "no reason given"})` };
  if (f.conflicting) return { stuck: "it conflicts with its base" };
  return null;
}

/** Read only: what the scenario would start from, and why it cannot start. */
async function preflight(s, c) {
  const problems = [];
  const facts = {};
  // GitHub's record of each repository: a bench repository (its organization, name and topic), never any other.
  for (const r of [c.repo, c.second].filter(Boolean)) if (!isBenchRepo(await ghApi(`repos/${r}`))) problems.push(`${r} is not a bench repository (lib/fresh.mjs isBenchRepo)`);
  if (s.fresh?.second && !c.second) problems.push(`it needs a second repository (--second-repo), its ${s.fresh.second}`);
  // The first Pendulum pin, by SHA or by tag, as the release check reads them (pinRefs).
  const pin = pinRefs(await c.raw(`.github/workflows/${WORKFLOW}`))?.[0];
  if (pin) {
    const bySha = /^[0-9a-f]{40}$/.test(pin);
    const tag = bySha ? ((await ghApi("repos/clockgrove/pendulum/tags?per_page=100").catch(() => [])) ?? []).find((x) => x.commit?.sha === pin)?.name : null;
    c.pin = pin;
    facts.pin = `clockgrove/pendulum@${bySha ? pin.slice(0, 8) : pin}${tag ? ` (${tag})` : ""}`;
  } else problems.push(`${WORKFLOW} on main pins no Pendulum release`);
  c.login = (await ghApi("user")).login;
  // Pendulum's own login (its App's bot): a scenario reading Pendulum's records as a stage does (checks-wait) needs it.
  const app = ((await ghApi(`orgs/${BENCH_ORG}/installations?per_page=100`))?.installations ?? []).find((i) => i.app_id === APP_ID);
  if (app) c.appLogin = `${app.app_slug}[bot]`;
  else problems.push(`Pendulum's App (id ${APP_ID}) is not installed on ${BENCH_ORG}`);
  const perm = (await ghApi(`repos/${c.repo}/collaborators/${c.login}/permission`)).permission;
  facts.login = `${c.login} (${perm})`;
  if (!["admin", "maintain", "write"].includes(perm)) problems.push(`${c.login} cannot write to ${c.repo}`);
  for (const r of await ghApi(`repos/${c.repo}/rulesets?per_page=100`)) {
    const full = await ghApi(`repos/${c.repo}/rulesets/${r.id}`);
    if ((full.rules || []).some((x) => x.type === "merge_queue")) c.queueRule = full;
  }
  facts.queue = c.queueRule ? `ruleset ${c.queueRule.id}` : "none";
  const taken = new Set(exportedNames(await c.raw("src/math.mjs")));
  for (const dir of ["src", "test", "scripts"]) for (const x of (await ghApi(`repos/${c.repo}/contents/${dir}`).catch(() => [])) ?? []) taken.add(x.name.replace(/(\.test)?\.mjs$/, ""));
  c.names = s.bases.map((b) => freeName(b, taken));
  const missing = s.needs ? await s.needs(c) : [];
  return { problems, missing, facts };
}

/**
 * Runs scenario `name` on bench repository `repo` (and `second`, its second one; dry: preflight and plan only, no
 * write). Never returns: it exits with EXIT's code once the run is over and, unless it passed, swept (c.sweep). `file(o)`
 * is drill.mjs's filing; `out`, an optional file for the JSON report; `appBudget`, the release check's per-scenario App
 * budget, past which its own calls over a stall keep it a fail (lib/app-quota.mjs quotaVerdict).
 */
export async function runScenario(name, { repo, second = null, file, dryRun = false, out = null, writeOut = () => {}, pickMinutes = PICK_MINUTES, appBudget = DEFAULT_BUDGET }) {
  const s = SCENARIOS.find((x) => x.name === name);
  // Bench repositories by name, checked before any GitHub call; preflight checks GitHub's record of them.
  const notBench = [repo, second].filter((r) => r !== null && !benchNamed(r));
  if (notBench.length) {
    process.stdout.write(`NOT STARTED ${name}: scenarios run only on bench repositories (clockgrove/pendulum-bench-*, made by --run or --run-selected); ${notBench.join(", ")} is not one\n`);
    process.exit(EXIT.notStarted);
  }
  const log = (l) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${l}\n`);
  const boundMs = s.minutes * 60_000;
  let timer = null;
  let finish = null;
  // The bound's timer, moved by the pick (kit c.file); `what` is the verdict when it runs out.
  const setDeadline = (at, what) => {
    c.deadline = at;
    clearTimeout(timer);
    // A bound that runs out during a wait is a stall from the earliest wait's start (quotaVerdict).
    if (finish) timer = setTimeout(() => finish({ ok: false, what, waitedFrom: Math.min(...[...c.waits].map((w) => w.since)) }), Math.max(0, at - Date.now()));
  };
  const c = kit(repo, { file, log, deadline: Date.now() + boundMs, second, minutes: s.minutes, pickMinutes, setDeadline });
  process.stdout.write(`scenario ${s.name} (${s.issues}) on ${repo}: bound ${s.minutes} minutes\n  proves: ${s.proves}\n  changes: ${s.changes}\n  cost driver: ${s.cost}\n`);
  if (s.unreliable) process.stdout.write(`  note: ${s.unreliable}\n`);
  let pre;
  try {
    pre = await preflight(s, c);
  } catch (e) {
    if (!dryRun) {
      process.stdout.write(`NOT STARTED ${s.name}: the preflight read failed (${String(e.message).slice(0, 200)})\n`);
      process.exit(EXIT.notStarted);
    }
    pre = { problems: [`preflight not read (${String(e.message).slice(0, 160)})`], missing: [], facts: {} };
    c.names = s.bases;
  }
  process.stdout.write(`  repository: ${Object.entries(pre.facts).map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : v}`).join("; ") || "not read"}\n`);
  if (dryRun) {
    process.stdout.write(`  steps:\n${s.steps.map((x, i) => `    ${i + 1}. ${x}`).join("\n")}\n`);
    for (const o of s.objectives(c.names)) process.stdout.write(`  Objective "${o.title}":\n${o.body.replace(/^/gm, "    | ")}\n`);
    for (const p of [...pre.problems, ...pre.missing]) process.stdout.write(`  would not start: ${p}\n`);
    process.exit(0);
  }
  // A scenario that cannot run here fails with why, never skips: a release check that selected it has not proven it.
  if (pre.missing.length) {
    process.stdout.write(`FAIL ${s.name}: cannot run: needs ${s.needsText}. Missing: ${pre.missing.join("; ")}. Nothing was written.\n`);
    writeOut(out, { scenario: s.name, issues: s.issues, repo, pin: pre.facts.pin ?? null, verdict: "fail", what: `cannot run: ${pre.missing.join("; ")}`, evidence: {}, swept: [], startedAt: c.startedAt, finishedAt: new Date().toISOString() });
    process.exit(EXIT.fail);
  }
  if (pre.problems.length) {
    process.stdout.write(`NOT STARTED ${s.name}: ${pre.problems.join("; ")}\n`);
    process.exit(EXIT.notStarted);
  }

  let ending = null;
  finish = (verdict) =>
    (ending ??= (async () => {
      const endedAt = Date.now();
      clearTimeout(timer);
      // From here no scenario write starts (c.write refuses it); one already in flight is waited for, so the sweep
      // comes after every write of the run.
      c.stopped = verdict.what || "stopping";
      await Promise.allSettled([...c.inflight]);
      // A pass leaves its repositories to be deleted; any other verdict stops what still spends on them (c.sweep).
      let swept = [];
      if (!verdict.ok) {
        const watchdog = setTimeout(() => {
          process.stdout.write(`FAIL ${s.name}: ${verdict.what}; the sweep hung past ${SWEEP_MINUTES} minutes\n`);
          process.exit(EXIT.fail);
        }, SWEEP_MINUTES * 60_000);
        swept = await c.sweep().catch((e) => {
          log(`sweep failed: ${String(e.message).slice(0, 160)}`);
          return [];
        });
        clearTimeout(watchdog);
      }
      // A stall that Pendulum's App installation's spent core quota explains, with this repository's own App calls over
      // the wait within the budget, is the environment's, not Pendulum's: read from its job logs (lib/app-quota.mjs).
      if (!verdict.ok && !verdict.notExercised && Number.isFinite(verdict.waitedFrom)) {
        const over = await quotaOver(repo, verdict.waitedFrom, endedAt, { createdFrom: runsFrom(new Date(verdict.waitedFrom).toISOString()) }).catch((e) => log(`App quota not read from ${repo}'s job logs (${String(e.message).slice(0, 160)})`));
        if (over) verdict = quotaVerdict(verdict, { ...over, budget: appBudget });
      }
      const word = verdict.ok ? "PASS" : verdict.notExercised ? "NOT EXERCISED" : "FAIL";
      const ev = c.evidence;
      const mergedAt = ev.pr ? await c.pull(ev.pr).then((p) => p.merged_at, () => null) : null;
      if (ev.usd === undefined && ev.issue && verdict.ok) ev.usd = await c.finishUsd(ev.issue, { cleanup: true }).catch(() => null);
      const facts = [ev.issues ? `issues ${ev.issues.map((n) => `#${n}`).join(", ")}` : ev.issue && `issue #${ev.issue}`, ev.prs ? `PRs ${ev.prs.map((n) => `#${n}`).join(", ")}` : ev.pr && `PR #${ev.pr}`, mergedAt && `merged ${mergedAt}`, `$${ev.usd ?? "?"}${ev.issue ? " (finish card)" : ""}`].filter(Boolean).join(", ");
      process.stdout.write(`${word} ${s.name}: ${verdict.what}; ${facts}${swept.length ? `; swept ${swept.join(", ")}` : ""}\n`);
      writeOut(out, { scenario: s.name, issues: s.issues, repo, second, pin: pre.facts.pin ?? null, verdict: word.toLowerCase().replace(" ", "-"), what: verdict.what, evidence: { ...ev, mergedAt }, swept, startedAt: c.startedAt, finishedAt: new Date().toISOString() });
      process.exit(verdict.ok ? EXIT.pass : word === "NOT EXERCISED" ? EXIT.notExercised : EXIT.fail);
    })());
  setDeadline(c.deadline, `past its ${s.minutes}-minute bound`);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => finish({ ok: false, what: `stopped by ${sig}` }));
  for (const event of ["uncaughtException", "unhandledRejection"]) process.on(event, (e) => finish({ ok: false, what: `crashed: ${String(e?.message || e).slice(0, 200)}` }));
  log(`started${c.names.length ? `; Objectives add ${c.names.join(", ")}` : ""}; pinned ${pre.facts.pin}`);
  let verdict;
  try {
    verdict = await s.run(c);
  } catch (e) {
    verdict = { ok: false, what: String(e.message || e).slice(0, 300), waitedFrom: e?.waitedFrom ?? null };
  }
  return finish(verdict);
}
