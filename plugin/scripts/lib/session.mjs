// What the worker job and the review job share: the App identity in git, the
// protected-path commit guard, the PR, Pendulum's own validation passes with the
// failure sent back to the same harness, the usage record, and the three exits
// applied to GitHub (card, label, draft, comment, review request).
import { ciCardNote } from "./ci-request.mjs";
import { lfsCardNote } from "./lfs-request.mjs";
import { pendulumBuild, runningPendulum } from "./release.mjs";
import { stageReadsApp } from "../stage-host.mjs";
import { appIdOf } from "./app-id.mjs";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { backend, spendInProgress, stageRoute } from "./backend.mjs";
import { carriesWorkflow, checkoutSettings, commandEnd, commandInterrupted, installIntact, runValidation, sandboxStartStuck, scratchRun, withHandover } from "./checkout.mjs";
import { installEnd } from "./continue.mjs";
import { withFailureLines } from "./failure-lines.mjs";
import { planExitAsked } from "./ledger.mjs";
import { projectCardNote } from "./project.mjs";
import { EXIT_ASK_MIN_MS, SESSION_TOTALS_FILE, copilotCreditUsd, decisionSpend, finalText, reservedSpend, openPasses, passesRunning, runHarness, seedSessionTotal, setStageBilling, setStageRan, stagePasses, stageSpendNow, stageSpendSoFar, stageUnstarted, UsageLimitReached } from "./harness.mjs";
import { stopExit, STOP_EXIT_MS, STOP_SETTLE_MS, STOP_TIDY_MS, applyStop, claimExit, exitCommitted, labelTrust, lastLabelChange, pendulumEvent, readDraftActivationHold, readRecoveryEpoch, requestStageStop, blockersOn, blockersUnread, stopCause, stopText, stoppedRecords, withBlockers } from "./stop.mjs";
import {
  githubNow,
  addLabels,
  awaitChecks,
  checkRuns,
  checkSuites,
  jobLog,
  checksOn,
  collaboratorPermission,
  getCommit,
  tokenLacks,
  queueCommitChecks,
  queueChecks,
  stepDurations,
  dequeuePr,
  inMergeQueue,
  mergeQueueEntry,
  mergeQueueHeads,
  strictUpToDate,
  mergeGroupRuns,
  mergeQueueRemovals,
  mergeVerified,
  onDefaultBranch,
  removeLabel,
  requiredCheckSpecs,
  resolutionRule,
  resolveThread,
  reviewThreads,
  requiredChecks,
  findPr,
  getIssue,
  getPr,
  getRepo,
  workflowFile,
  getPrSettled,
  listComments,
  markedComment,
  ownComment,
  listReviewComments,
  listReviews,
  issueTimeline,
  listTimeline,
  branchState,
  prComment,
  primeSelf,
  primeWriters,
  queueCheckTimeout,
  requestReviewers,
  rest,
  contentHeld,
  restSpent,
  setDraft,
  notDone,
  upsertComment,
  onCommentPosted,
  onQuiet,
  transientError,
  RETRY,
  processCalls,
  failedStep,
} from "./github.mjs";
import { checkReds, commandReds, noteRed } from "./faults.mjs";
import { stageCommandRuns, stepsMarker, stepsRecord } from "./objective-time.mjs";
import { input, log, postedError, redactSecrets, secretForms, setOutput } from "./inputs.mjs";
import { resumeHow } from "./activation.mjs";
import { endCard } from "./finish-card.mjs";
import { clockText, lineClock, logTime, timeZone, whenText } from "./clock.mjs";
import { cellCost } from "./card-kit.mjs";
import { SHORT_DETAIL, progressBody, progressCard } from "./progress-card.mjs";
import { carryDecisionSpend } from "./decision-spend.mjs";
import { hostedOf } from "./adapters/decider.mjs";
import { RELAYED_NAMES, relayedProviderOf } from "./gateway-relay.mjs";
import { OPENROUTER } from "./adapters/openrouter.mjs";
import { progressStage, stageRecords, stageSections, lastRecord, spendParts as stageSpend, noteLine, ontoNotes, prNotes, splitFinding, pooled, CUT_OFF_BASIS, reviewPassesRead, EXIT_PROMPT, SAFETY_ONLY, answerPassThread, commandText, conflictFiles, cutOffStop, movedLine, recordLine, activityLine, checksWaitLine, latestRuns, loginKey, blockMarker, personAnswer, answerDuring, bodyFindingId, bodyFindings, decisionsRead, decisionsReadMarker, decisionsReadOf, decisionsSection, harnessActivity, isPlaceholder, knownWriter, maintainerDecisions, pinnedMaintainer, marker, mergeChecked, mergeRead, parseExitRecord, questionCheckPrompt, refusalReason, renderTaskCard, setVerified, setupFilesNote, usageLimitReason, taskCardValues, unreadDecisions, verifiedWriter, UNJUDGED_PROGRESS, EDIT_CODE, HOLD_CODE, HOLD_LABEL, learnPendulumApp, pendulumAppBotKnown, pendulumAppId, quietRef, HUNG_CODE, THREADS_CODE, hungOutcome, QUEUE_CLEARED_MAX, queueDeadline, REVIEW_LABEL, STALL_CODE, STALL_DEFAULTS, freshPassDenied, ACTIONS_APP_ID, jobPosition, jobStall, needsBaseline, queueHangs, queueRedCause, queueTargets, stepBaselineMs, stepKey, QUEUE_HUNG_MS, queueHungMs, queueRetry, queueSince, queueStall, fixScopeReason, REBASE_LIMIT, REBASE_WINDOW_MS, rebaseBlockReason, rebaseCost, rebaseCostMarker, rebaseCostOf, rebaseLine, rebaseTally, harnessMarker, findingsMarker, mergeFindings, isSelf, ownRecord, ledgerCut, ledgerOfComment, planAskedMarker, planDecidedMarker, questionForm, questionMarker, selfLogin, setSelf, spendMarker, sumSpend, trustedAuthor, updateBranchHead, usdText, firstCheckAt, queueBuilding } from "./logic.mjs";
import { REAP_NOW_MS, agentUser, atStop, exec, git, reapAgentNow, runnerCommand, trapStops } from "./proc.mjs";
import { restSync } from "./rest-sync.mjs";
import { CONTENT, OUTAGE, RATE_LIMIT_SPENT, SECONDARY, givenUp, githubWaitText, heldDuring, cardRequest, outageMet, outageOf, outageReason, serverDown, stopWaiting, unreachable } from "./network.mjs";
import { RELAUNCH_MAX } from "./relaunch.mjs";
import { answersOf } from "./answers.mjs";
import { DIFF_FILE, checkFile, handoverPosted, prFooter, putFiles, sanitize } from "./handoff.mjs";
import { proofFacts, proofsNote } from "./proofs.mjs";
import { stageCardOf, blockUnsaid, questionUnsaid, closesWith, exitsOf, lateBlockMark, ledgerOf, partCap, recordAuthor, settle as settleState, writeExit } from "./reconcile.mjs";
import { CODE_SCANNING, answeredReviewers, namedReviewer, thirdPartyComment, waitOf, writerComment } from "./third-party-review.mjs";
import { accountWaitOf } from "./account-wait.mjs";
import { redCloses, redHolds, redIssuesCited, redWaitReason } from "./red-hold.mjs";
import { MERGING_ANSWERS, TrialCap, gateSteps, orderIO, orderWaitReason, orderSettleSteps, siblingTrials } from "./overlap.mjs";
import { EDITED_REASON, editedSincePlan, objectiveNode } from "./objective-trust.mjs";
import { versionKey } from "./answer-check.mjs";
import { conflictNow, redOnUpdate, sameFailedChecks, updateToTested, validationConflict } from "./update.mjs";
import { judgeUnread } from "./comment-check.mjs";
import { TokenKeeper } from "./token-keeper.mjs";
import { noticeFromParent, readerFromParent } from "./app-token.mjs";
import { AppReader, setAppReader } from "./app-reads.mjs";
import { agentPrereqs, prepareAgent, readTokenFiles } from "./agent.mjs";
import { openAgentEgress } from "./egress.mjs";
import { TrialUnread, credentialEnv as gitCredentialEnv, mergeTree, replay } from "./outbox.mjs";
import { writeNew, writeOwn } from "./fsafe.mjs";
import { drive } from "./steps.mjs";
import { askReview, relabelSteps } from "./labels.mjs";
import { noteMoment } from "./tick-reads.mjs";
import { askAhead, sameMoment, waitOut } from "./moment.mjs";
import { lfsHook, noReplace } from "./lfs.mjs";
import { WORKFLOWS_DIR } from "./handover.mjs";
import { RUNNER_SESSION_ROOT, SESSION_CAPTURE_BYTES, SESSION_CAPTURE_MS, capturedSession, holdSession } from "./claude-runner.mjs";
import { CODEX_RUNNER_SESSION_ROOT } from "./codex-runner.mjs";
import { tarAsAgent, untarAsAgent } from "./untar.mjs";
import { artifactRunProblem, artifactStage, markMasked, openSealed } from "./seal.mjs";
import { COPILOT_RUNNER_SESSION_ROOT } from "./copilot-runner.mjs";
import { codexRolloutFiles, codexSessionRoot, plainThread } from "./codex-threads.mjs";
import { ranModels, stageAccountName } from "./choice.mjs";
import { BUG_CALLS, cacheSummary, clampTotal, copilotSessionTotal, cutOffStands, markUnknown, mergeUsage, noResetLimit, passLedger, passMillionths, modelLimited, refusalFields, runningTokens, transcriptTotal, unknownOf, usdByBilling, usdByPass, rerunRead, BILLING, addBilling, stageBilling, passKind, copilotRan, reviewerRuns, decisionRuns } from "./usage.mjs";
import { CANCELLED, ENDED_EARLY, cachedAnnotations, cachedJob, checkCancel, checkSources, checksNotStarted, failedWorkflows, failureSignature, mergeTriage, notStartedJobs, notStartedReason, redCancels, unplacedCancelReason, unplacedCancelText, refusedRerunCause, refusedRerunText, triageMarker } from "./triage.mjs";
import { GOALS } from "./drift.mjs";
import { exactJudge, otherVersionJudges, redNames, sameRed, signed } from "./fix-progress.mjs";
import { baseCheckRecord, baseWaitFor, baseWaitRecord, outsideFailure } from "./base-wait.mjs";
import { BASE_PROBE_MS, allOnBase, baseFailureReason, baseWaitOf, commandNames, commandWindow, commandsDetail, evidenceText, besideRed, flakyRerun, intermittentFact, intermittentOnBase, passedFact, passedText, lastGreenHead, leadJobs, redDetail, sameKeptOut, undecidedOnBase } from "./reds.mjs";

export const TASK_CARD_TEMPLATE = (pluginRoot) => join(pluginRoot, "templates", "task-card.md");

/**
 * A stage's GitHub access. The write token (minted from the App, or local mode's token, handed over on a pipe that is
 * read once and closed) lives in the keeper's memory: github.mjs and Pendulum's own git take it per call, and no env or
 * file the agent can reach holds it. On Actions the harness, the install and the validation run as the agent uid
 * (agent.mjs) in a clone in its own home, with a read-only token; locally they run in the sandboxes with no token, and
 * Pendulum's own git in the clone gets the write token by env config. Returns {keeper, agent, checkout}: `checkout` is
 * where the agent works (the agent's clone on Actions, else `given`).
 */
export async function openAccess({ inputs, repo, args, given }) {
  let fixed = inputs.appToken || null;
  if (args.token_fd !== undefined) {
    const fd = Number(args.token_fd);
    fixed = readFileSync(fd, "utf8").trim() || null;
    closeSync(fd);
  }
  const onActions = backend().name === "actions" && !!process.env.GITHUB_ACTIONS;
  // A cloud sandbox stage's read-only token (stage.mjs): in memory from here on, gone from the environment.
  const fixedRead = process.env.PENDULUM_READ_TOKEN || null;
  delete process.env.PENDULUM_READ_TOKEN;
  // A runner without sudo or systemd: no agent and no harness; the caller Blocks with the reason.
  let agentError = onActions ? await agentPrereqs() : null;
  const agent = onActions && !agentError ? await prepareAgent() : null;
  // The network boundary of the install and validation (egress.mjs, #1372): where it cannot be made, the stage Blocks.
  if (agent) agentError = await openAgentEgress(agent);
  const keeper = await new TokenKeeper({
    appId: inputs.appId,
    privateKey: inputs.appPrivateKey,
    owner: repo.owner,
    repo: repo.name,
    fixedToken: fixed,
    // A fixed token (PENDULUM_APP_TOKEN) cannot mint a narrower one: the agent then gets no token at all and can clone a
    // public repository only, unless the caller minted a read-only one beside it (a cloud sandbox stage's launcher).
    // A private repository needs app_id and app_private_key on Actions, or that pair.
    fixedReadToken: agent && fixed ? fixedRead : null,
    readToken: !!agent && !fixed,
    onRefresh: agent ? (k) => (k.readToken ? putFiles(agent.home, replaceAll(readTokenFiles(agent.home, k.readToken).files), process.env) : Promise.resolve()) : null,
  }).start();
  // A cloud sandbox stage's launcher minted the token and says whose it is: commits and markers are the App's bot's.
  if (fixed && process.env.PENDULUM_APP_SLUG && /^[a-z0-9-]{1,100}$/.test(process.env.PENDULUM_APP_SLUG)) {
    keeper.app = { appSlug: process.env.PENDULUM_APP_SLUG, missing: [], extra: [] };
    setSelf(`${process.env.PENDULUM_APP_SLUG}[bot]`);
  }
  // The stage gets both scoped tokens over IPC. Its stop handler needs the issues token even before the first edit.
  let notice = args.notice === "ipc" ? noticeFromParent({ issued: keeper.issued }) : null;
  // And its reads of the repository go through the App where they can (app-reads.mjs), with a read-only token that comes
  // the same way: this process's alone, never the harness's or a command's.
  const readerToken = args.reader === "ipc" ? readerFromParent({ issued: keeper.issued }) : null;
  if (readerToken) {
    const release = runningPendulum();
    const compatible = (n) => stageReadsApp(join(given, "../..", String(n)), release);
    const reader = new AppReader({ repo: repo.full, login: () => keeper.token, mint: readerToken, notice, appId: appIdOf(process.env.PENDULUM_NOTICE_APP_ID), variable: () => appIdOf(process.env.PENDULUM_APP_ID_CONFIRMED), compatible, cues: () => [inputs.objectiveLabel, ...inputs.redFixLabels] });
    notice = reader.notice;
    await Promise.all([reader.renew(), notice?.().catch(() => null)]);
    setAppReader(reader);
  }
  if (agentError) return { keeper, notice, agent: null, checkout: given, agentError };
  if (!agent) {
    // Pendulum's own git in the local clone (fetch, Git LFS): the token by env config for those processes only;
    // scrubbedEnv strips it from every child.
    Object.assign(process.env, addGitConfig(process.env, gitCredentialEnv(keeper.token)));
    return { keeper, notice, agent, checkout: given };
  }
  const checkout = join(agent.home, "repo");
  // The agent clones for itself, with its read-only token: Pendulum runs no git command in this checkout.
  const r = await exec("git", ["clone", "-q", "--no-tags", `https://github.com/${repo.full}.git`, "repo"], { cwd: agent.home, env: process.env });
  if (r.code !== 0) throw new Error(`the agent could not clone ${repo.full}: ${String(r.stderr).trim().split("\n").at(-1)?.slice(0, 200)}`);
  return { keeper, notice, agent, checkout, readHelper: readTokenFiles(agent.home, "").helper };
}

const replaceAll = (files) => Object.fromEntries(Object.entries(files).map(([k, text]) => [k, { text, replace: true }]));

/** Add `extra`'s GIT_CONFIG_* pairs after any `env` already has (local mode's Git LFS pin). */
export function addGitConfig(env, extra) {
  const out = {};
  let n = Number(env.GIT_CONFIG_COUNT) || 0;
  for (let i = 0; i < (Number(extra.GIT_CONFIG_COUNT) || 0); i += 1) {
    out[`GIT_CONFIG_KEY_${n}`] = extra[`GIT_CONFIG_KEY_${i}`];
    out[`GIT_CONFIG_VALUE_${n}`] = extra[`GIT_CONFIG_VALUE_${i}`];
    n += 1;
  }
  for (const [k, v] of Object.entries(extra)) if (!/^GIT_CONFIG_/.test(k)) out[k] = v;
  out.GIT_CONFIG_COUNT = String(n);
  return out;
}


/**
 * The wall clock: when the job must have finished its own work. The runner kills the
 * job at timeout_minutes counted from the job's start, which is before this script
 * runs (checkout, Node, the harness install) and must also cover the artifact upload;
 * the reserve pays for those and for applying the exit.
 */
export function deadline(startedAt, timeoutMinutes, reserveMinutes = 15) {
  return startedAt + Math.max(5, timeoutMinutes - reserveMinutes) * 60_000;
}

/** Replace every secret the job held with *** in a file that will be uploaded (the raw harness stream). */
export function maskFile(file, secrets) {
  if (!existsSync(file) || !maskValues(secrets).length) return 0;
  return maskBytes(file, secrets).hits;
}

/**
 * Each secret in every form text can carry it (inputs.mjs secretForms: JSON-escaped, URL-encoded, base64), longest
 * first.
 */
const maskValues = (secrets) => [...new Set((secrets || []).filter((s) => typeof s === "string").flatMap(secretForms))].sort((a, b) => b.length - a.length);

/**
 * maskFile's work on an existing `file`: `{hits, bytes}`, `bytes` the file's bytes as it now is (what was written, or
 * the bytes read when nothing was).
 */
function maskBytes(file, secrets) {
  const read = readFileSync(file);
  let text = read.toString("utf8");
  let hits = 0;
  for (const v of maskValues(secrets)) {
    const parts = text.split(v);
    if (parts.length > 1) {
      hits += parts.length - 1;
      text = parts.join("***");
    }
  }
  if (!hits) return { hits, bytes: read };
  const bytes = Buffer.from(text);
  writeOwn(file, bytes);
  return { hits, bytes };
}
/**
 * The file `name` in `usageDir` (the harness's event stream, the gateway relay's call log: seal.mjs MASKED_FILES)
 * masked as maskFile masks it, then marked masked (seal.mjs markMasked): only a marked one is uploaded readable, so a
 * stage killed before this ran leaves it sealed or out (#1373). Returns the occurrences masked.
 */
export function maskMarked(usageDir, name, secrets) {
  if (!lstatSync(join(usageDir, name), { throwIfNoEntry: false })?.isFile()) return 0;
  const { hits, bytes } = maskBytes(join(usageDir, name), secrets);
  // The mark holds the digest of the bytes the masking left, not a second read of the file.
  markMasked(usageDir, name, bytes);
  return hits;
}
/** Where a harness keeps its sessions: Claude Code's projects, Codex's sessions, Copilot's session-state. */
export function sessionRoot(harness, env = process.env) {
  if (harness === "claude") return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  if (harness === "codex") return codexSessionRoot(env);
  if (harness === "copilot") return join(env.COPILOT_HOME || join(homedir(), ".copilot"), "session-state");
  return null;
}

/**
 * One session's files and directories, relative to its root: Claude Code `<project>/<id>.jsonl` and its `<id>/`
 * side directory, Codex `YYYY/MM/DD/rollout-<time>-<id>.jsonl`, Copilot `<id>/`.
 */
export function sessionFiles(harness, root, id) {
  if (!root || !id || !existsSync(root)) return [];
  if (harness === "claude") {
    const dir = readdirSync(root).find((d) => existsSync(join(root, d, `${id}.jsonl`)));
    return dir ? [join(dir, `${id}.jsonl`), ...(existsSync(join(root, dir, id)) ? [join(dir, id)] : [])] : [];
  }
  if (harness === "codex") return codexRolloutFiles(root, id);
  if (harness === "copilot") return existsSync(join(root, id)) ? [id] : [];
  return [];
}

/**
 * Copy the stage's harness sessions into the usage directory, each file masked like the event log before it enters it
 * (maskedTranscript): the work lineage's
 * (`sessionId`), which a later stage of the same Objective can resume, and every other session the stage ran (`also`:
 * the reviewer's own, a fresh retry's), so the stage's spend can be checked request by request. All of them go under
 * `<usageDir>/transcript/`. Returns `{harness, id, files, checkout}` for the lineage (`id` null when it saved none) plus
 * `others: [{id, files}]` when any other session was saved, or null when nothing was. A session is only valid in the
 * same checkout path, which the record's `checkout` lets the restore check; only `id` and `files` are ever restored.
 * `reviewer` ({harness, env, also}, #1077): a review's reviewer on its own harness, its sessions read from that harness's
 * root as its calls ran (`env`: their login folder) and saved beside the others, each named with its `harness`.
 */
export function saveTranscript({ harness, sessionId, also = [], usageDir, checkout, secrets = [], reviewer = null }) {
  const root = sessionRoot(harness);
  const saved = [...stageSessions(sessionId, also).map((id) => ({ id, root, files: sessionFiles(harness, root, id) })), ...reviewerSessions(reviewer)].filter((s) => s.files.length);
  if (!saved.length) return null;
  const { dest, done } = maskedTranscript(usageDir);
  try {
    for (const s of saved) {
      for (const rel of s.files) {
        mkdirSync(join(dest, rel, ".."), { recursive: true });
        cpSync(join(s.root, rel), join(dest, rel), { recursive: true });
      }
    }
    maskTree(dest, secrets);
    done();
  } finally {
    done.cleanup();
  }
  return savedRecord({ harness, sessionId, saved, checkout });
}

/**
 * Where a stage's sessions are copied and masked before they enter `usageDir` (#1373): `dest`, a `transcript` in a
 * directory of Pendulum's own beside the usage directory, moved in as `<usageDir>/transcript` by `done()` only once
 * masked, so a stage killed during the copy or the masking leaves no session in the usage directory, never one
 * unmasked. Any earlier `transcript` there goes first: locally the usage directory is writable from the sandbox, and
 * nothing the model left (a symlink out of it) is written through or restored later (rmSync follows no link).
 * `done.cleanup()` removes the working directory, whatever happened.
 */
function maskedTranscript(usageDir) {
  rmSync(join(usageDir, "transcript"), { recursive: true, force: true });
  const work = mkdtempSync(join(dirname(usageDir), ".pendulum-transcript-"));
  const dest = join(work, "transcript");
  mkdirSync(dest);
  const done = () => {
    rmSync(join(usageDir, "transcript"), { recursive: true, force: true });
    renameSync(dest, join(usageDir, "transcript"));
  };
  done.cleanup = () => rmSync(work, { recursive: true, force: true });
  return { dest, done };
}

/** Every regular file under `dir` masked of `secrets` (maskFile); a link is never followed. */
function maskTree(dir, secrets) {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, name.name);
    if (name.isDirectory()) maskTree(f, secrets);
    else if (name.isFile()) maskFile(f, secrets);
  }
}

/**
 * Every session a stage's runs used, for saveTranscript's `also`: each run's own, and each Codex sub-agent thread it
 * spawned (codex-threads.mjs), so the saved transcript covers the spend the record counts.
 */
export const stageThreads = (records) => (records || []).flatMap((r) => [r?.sessionId, ...(r?.subAgents || []).map((t) => t.id)]);

/** A review's reviewer sessions on its own harness (saveTranscript `reviewer`), each with its harness and root. */
function reviewerSessions(reviewer) {
  if (!reviewer?.harness) return [];
  const root = sessionRoot(reviewer.harness, reviewer.env ?? process.env);
  return stageSessions(null, reviewer.also).map((id) => ({ id, harness: reviewer.harness, root, files: sessionFiles(reviewer.harness, root, id) }));
}

/**
 * The run records of each harness a stage ran (#1077): `harness`'s own and those naming no harness under `harness`, the
 * reviewer harness's apart, so each is saved from its own root and its reading kept for its own account.
 */
export const recordsOf = (records, harness) => (records || []).filter((r) => r && (r.harness ?? harness) === harness);

/** The stage's session ids, the lineage's first, each once; only plain names (they are matched as file names). */
function stageSessions(sessionId, also) {
  return [...new Set([sessionId, ...(also || [])])].filter((id) => /^[A-Za-z0-9._-]+$/.test(String(id || "")));
}

/** The usage record's `session`: the lineage's id and files (what a later stage restores), the stage's other sessions beside it. */
function savedRecord({ harness, sessionId, saved, checkout }) {
  const lineage = saved.find((s) => s.id === sessionId && (s.harness ?? harness) === harness);
  const others = saved.filter((s) => s !== lineage).map((s) => ({ id: s.id, files: s.files, ...(s.harness && s.harness !== harness ? { harness: s.harness } : {}) }));
  return { harness, id: lineage ? sessionId : null, files: lineage ? lineage.files : [], checkout, ...(others.length ? { others } : {}) };
}

/** A plain relative path: letters, digits, `.`, `_`, `-` and `/`, no `..`, no leading `/`. */
const plainRelative = (p) => typeof p === "string" && /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(p) && !p.split("/").includes("..");

/** Every regular file and directory under the saved names in Pendulum's own copy, as relative paths; links never. */
function savedEntries(root, names) {
  const out = [];
  const walk = (rel) => {
    const st = lstatSync(join(root, rel), { throwIfNoEntry: false });
    if (!st || !plainRelative(rel)) return;
    if (st.isFile()) out.push(rel);
    else if (st.isDirectory()) {
      out.push(rel);
      for (const n of readdirSync(join(root, rel))) walk(`${rel}/${n}`);
    }
  };
  for (const n of names) walk(n);
  return out;
}

/** Where each harness keeps its sessions, relative to the agent's home (the agent uid runs with its own HOME). */
// Each is its runner state's (lib/claude-runner.mjs, lib/codex-runner.mjs, lib/copilot-runner.mjs), which Pendulum makes
// afresh before every start.
const AGENT_SESSION_ROOT = { claude: RUNNER_SESSION_ROOT, codex: CODEX_RUNNER_SESSION_ROOT, copilot: COPILOT_RUNNER_SESSION_ROOT };
/** The harnesses whose runner state Pendulum resets before every start, putting back only the sessions it holds. */
const HELD = new Set(["claude", "codex", "copilot"]);

/**
 * saveTranscript for the agent uid (Actions): each session's files are listed and archived by the agent, the archive
 * read through a pipe and unpacked by Pendulum into an empty directory (no owners, no symlinks kept), then masked, and
 * only then moved into the usage directory (maskedTranscript).
 */
export async function saveAgentTranscript({ harness, sessionId, also = [], usageDir, checkout, secrets = [], reviewer = null }) {
  const agent = agentUser();
  // Each session with its harness: the stage's, then a review's reviewer's on its own harness (#1077).
  const ids = [...stageSessions(sessionId, also).map((id) => ({ id, h: harness })), ...(reviewer?.harness ? stageSessions(null, reviewer.also).map((id) => ({ id, h: reviewer.harness })) : [])].filter((x) => AGENT_SESSION_ROOT[x.h]);
  if (!agent || !ids.length) return null;
  const { dest, done } = maskedTranscript(usageDir);
  let work = null;
  const saved = [];
  try {
    for (const { id, h } of ids) {
      const root = AGENT_SESSION_ROOT[h];
      // Listed and archived by the agent, names NUL-separated; Pendulum keeps only plain relative names. The session as
      // Pendulum captured it right after its run (claude-runner.mjs captureSession), never what the agent's home holds
      // by now.
      const held = HELD.has(h) ? capturedSession(id) : null;
      let files = held?.files || [];
      let tar = held ? { code: 0, stdout: held.tar } : null;
      if (!held) {
        const listed = await exec("sh", ["-c", 'cd "$1" 2>/dev/null || exit 0; find . -maxdepth 4 \\( -name "$2.jsonl" -o -name "$2" -o -name "*-$2.jsonl" \\) -print0', "sh", root, id], { cwd: agent.home });
        files = listed.stdout.split("\0").map((l) => l.replace(/^\.\//, "")).filter(plainRelative);
        if (!files.length) continue;
        tar = await tarAsAgent(root, files, { cwd: agent.home, timeoutMs: SESSION_CAPTURE_MS, maxBytes: SESSION_CAPTURE_BYTES, killPastMax: true });
      }
      if (tar.code !== 0) continue;
      work ??= mkdtempSync(join(tmpdir(), "transcript-"));
      const archive = join(work, `t${saved.length}.tar`);
      writeNew(archive, tar.stdout);
      await exec("tar", ["-xf", archive, "-C", dest, "--no-same-owner", "--no-same-permissions"]);
      // Links out after each archive: the next one is never unpacked through a link an earlier one left.
      await exec("find", [dest, "-type", "l", "-delete"]);
      saved.push({ id, files, ...(h !== harness ? { harness: h } : {}) });
    }
    if (!saved.length) return null;
    maskTree(dest, secrets);
    done();
  } finally {
    done.cleanup();
    if (work) rmSync(work, { recursive: true, force: true });
  }
  return savedRecord({ harness, sessionId, saved, checkout });
}

/**
 * The stage's sessions saved at once, with no await, for a stage that is exiting on a stop signal (cancelledEnd): off the
 * agent uid saveTranscript; on it, the sessions Pendulum captured right after each finished pass (claude-runner.mjs
 * captureSession), unpacked as saveAgentTranscript unpacks them, by the system's tar and find alone (runnerCommand: never
 * one the agent could put on PATH). Copied and masked beside the usage directory, in a directory of Pendulum's own, and
 * moved in as `transcript` only once whole: a copy that fails, or a process killed during it, leaves no session in the
 * usage directory, never one unmasked. Returns what saveTranscript returns.
 */
export function savedSessionNow({ harness, sessionId, also = [], usageDir, checkout, secrets = [], reviewer = null }) {
  const agent = !!agentUser();
  if (agent && !HELD.has(harness)) return null;
  const held = agent
    ? [...stageSessions(sessionId, also).map((id) => ({ id, h: harness })), ...(reviewer?.harness && HELD.has(reviewer.harness) ? stageSessions(null, reviewer.also).map((id) => ({ id, h: reviewer.harness })) : [])]
        .map(({ id, h }) => ({ id, h, archive: capturedSession(id) }))
        .filter((s) => s.archive?.tar?.length && s.archive.files?.length)
    : null;
  if (agent && !held.length) return null;
  const stage = mkdtempSync(join(dirname(usageDir), ".pendulum-transcript-"));
  try {
    let saved;
    if (!agent) saved = saveTranscript({ harness, sessionId, also, usageDir: stage, checkout, secrets, reviewer });
    else {
      const dest = join(stage, "transcript");
      mkdirSync(dest);
      const [tar, tarEnv] = runnerCommand("tar", process.env);
      const [find, findEnv] = runnerCommand("find", process.env);
      for (const s of held) {
        execFileSync(tar, ["-xf", "-", "-C", dest, "--no-same-owner", "--no-same-permissions"], { cwd: "/", env: tarEnv, input: s.archive.tar, stdio: ["pipe", "ignore", "ignore"], timeout: 5_000 });
        // Links out after each archive, as saveAgentTranscript does.
        execFileSync(find, [dest, "-type", "l", "-delete"], { cwd: "/", env: findEnv, stdio: "ignore", timeout: 5_000 });
      }
      const mask = (p) => {
        for (const name of readdirSync(p, { withFileTypes: true })) {
          const f = join(p, name.name);
          if (name.isDirectory()) mask(f);
          else if (name.isFile()) maskFile(f, secrets);
        }
      };
      mask(dest);
      saved = savedRecord({ harness, sessionId, saved: held.map((s) => ({ id: s.id, files: s.archive.files, ...(s.h !== harness ? { harness: s.h } : {}) })), checkout });
    }
    if (!saved) return null;
    rmSync(join(usageDir, "transcript"), { recursive: true, force: true });
    renameSync(join(stage, "transcript"), join(usageDir, "transcript"));
    return saved;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** The usage artifacts a restore on Actions downloads at most, newest first: each is a download of up to two minutes. */
export const ARTIFACT_LOOKS = 3;

/**
 * The newest saved session of this harness for this Objective, put back where the harness looks for it, so the next
 * harness call can resume it. Locally the earlier stages' usage directories sit beside this one (`workDir`); on
 * Actions they are the work and review usage artifacts (`token` must read them). A file already in place is left
 * alone: locally the live session is the newer copy. `only`: that stage directory's session alone (local mode; a work
 * stage continuing its pause, continue.mjs). An artifact's session comes under the job's `seal` (seal.mjs usageSeal:
 * the stage's key, the repository's policy and default branch): under every policy it is taken only from a run of this
 * repository's Pendulum workflow, with no key on the default branch or the Objective's own (seal.mjs
 * artifactRunProblem); sealed, it
 * is opened for this Objective, the artifact's stage and the record beside it, and an unsealed one is refused whenever
 * the stage holds a key, and under the sealed policy (seal.mjs openSealed); with no seal given, the sealed policy with
 * no key. `sources`: the earlier stages' sessions, newest first (`{name,
 * error, run(), dir()}`, as artifactSessionSources gives them); by default read here. Returns `{id, from, reason}`: `id`
 * is the session to resume, or null with the reason it is not.
 */
export async function restoreTranscript({ repo, issue, token, checkout, workDir, harness, only = null, seal = null, sources: given = null }) {
  const fromStageDirs = backend().sandbox.sessions === "stage-dirs";
  const sources = (given ?? (fromStageDirs ? localSessionSources(workDir) : await artifactSessionSources({ repo, issue, token, workDir }))).filter((s) => !only || s.name === only);
  if (!sources.length) return { id: null, from: null, reason: fromStageDirs ? "no earlier stage here" : "no earlier usage artifact" };
  // A newer stage that ran no harness (a clean rebase, an already-reviewed PR) saved no session: look past it,
  // newest first, to the most recent one that did. Locally each is a file read: every stage directory is looked at. On
  // Actions each is an artifact download: at most ARTIFACT_LOOKS of them.
  let last = "no earlier run saved a session";
  const policy = () => (seal ? seal.policy() : Promise.resolve("sealed"));
  for (const src of fromStageDirs ? sources : sources.slice(0, ARTIFACT_LOOKS)) {
    // Under every policy its run must be this repository's Pendulum workflow's (with no key, on the default branch or
    // the Objective's own), checked before anything of it is downloaded (#1373).
    if (!fromStageDirs) {
      const keyed = !!seal?.key;
      const problem = artifactRunProblem(await src.run(), { repoFull: repo.full, workflowPath: `${WORKFLOWS_DIR}${workflowFile()}`, issue, keyed, defaultBranch: keyed || !seal?.defaultBranch ? null : await seal.defaultBranch() });
      if (problem) return { id: null, from: src.name, reason: problem };
    }
    const dir = await src.dir();
    if (!dir) {
      last = src.error || last;
      continue;
    }
    let s = null;
    let recorded;
    try {
      recorded = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
      s = recorded.session;
    } catch {
      continue;
    }
    if (!s?.id || !s.files?.length) continue;
    if (s.harness !== harness) return { id: null, from: src.name, reason: `the earlier session is ${s.harness ?? "another harness"}'s; this stage runs ${harness}` };
    if (s.checkout !== checkout) return { id: null, from: src.name, reason: `the checkout path differs (${s.checkout} then, ${checkout} now)` };
    if (!s.files.every(plainRelative)) return { id: null, from: src.name, reason: "the saved session lists a name Pendulum will not use" };
    // An artifact's session: opened from its seal, or refused when the policy is sealed and it is not; then the stage
    // starts fresh (an older artifact's session would be an earlier point of the same lineage, so none is looked for).
    if (!fromStageDirs) {
      const opened = await openSealed(dir, seal?.key ?? null, { policy: await policy(), bind: { issue, stage: artifactStage(src.name) } });
      if (!opened.ok) return { id: null, from: src.name, reason: opened.reason };
    }
    for (const rel of s.files) if (!existsSync(join(dir, "transcript", rel))) return { id: null, from: src.name, reason: `${rel} is missing from the saved session` };
    // Locally the live session is resumed when it is in place, and it may hold passes of a later stage that was killed
    // before it wrote a result.json: that stage's last persisted total for the session is the seed, so the passes its
    // spend line already counts are not counted again here. Pendulum wrote it; it wins over the saved copy's.
    if (fromStageDirs && !agentUser()) {
      const root = sessionRoot(harness);
      if (s.files.every((rel) => existsSync(join(root, rel)))) {
        let later = laterSessionTotal(workDir, { harness, id: s.id, after: src.at });
        // Claude's own running total is its live transcript's last cost-state, as Claude Code reported it. The lower of the
        // two: a seed above the session's own total would make the next pass's total read as no running total (usage.mjs
        // sinceSession), a run of unknown cost where Claude Code reported its share.
        if (later && harness === "claude") {
          const main = s.files.find((rel) => rel.split("/").at(-1) === `${s.id}.jsonl`);
          const own = main && lstatSync(join(root, main)).isFile() ? transcriptTotal(readFileSync(join(root, main), "utf8")) : null;
          if (own && typeof later.usd === "number" && own.usd < later.usd) later = { ...later, usd: own.usd };
        }
        if (later) {
          seedSessionTotal(s.id, later);
          if (later.children && typeof later.children === "object") for (const [id, t] of Object.entries(later.children)) if (plainThread(id) && t?.tokens) seedSessionTotal(id, t);
        }
      }
    }
    // Claude reports a resumed session's cost as its running total: the first pass here counts only its own share.
    if (harness === "claude") {
      const main = s.files.find((rel) => rel.split("/").at(-1) === `${s.id}.jsonl`);
      if (main && lstatSync(join(dir, "transcript", main)).isFile()) seedSessionTotal(s.id, transcriptTotal(readFileSync(join(dir, "transcript", main), "utf8")));
    }
    // Copilot does the same: its saved session's last accounting snapshot is the prior total. The harness wrote that
    // file, so the total is bounded by what Pendulum recorded for the stage (clampTotal).
    if (harness === "copilot" && plainRelative(s.id)) {
      const events = join(dir, "transcript", s.id, "events.jsonl");
      if (existsSync(events) && lstatSync(events).isFile()) seedSessionTotal(s.id, clampTotal(copilotSessionTotal(readFileSync(events, "utf8"), copilotCreditUsd()), recorded));
    }
    // Codex too (its thread's token totals): the prior total is the one Pendulum recorded for the stage.
    if (harness === "codex" && (typeof recorded.sessionTotal?.usd === "number" || runningTokens(recorded.sessionTotal?.tokens))) seedSessionTotal(s.id, recorded.sessionTotal);
    // And each sub-agent thread the session had spawned, at the total that stage counted: a resumed parent's rollout
    // still names them, and they are never counted twice.
    if (harness === "codex" && recorded.sessionTotal?.children && typeof recorded.sessionTotal.children === "object") for (const [id, t] of Object.entries(recorded.sessionTotal.children)) if (plainThread(id) && t?.tokens) seedSessionTotal(id, t);
    const agent = agentUser();
    if (agent) {
      // Pendulum's own saved copy (unpacked into an empty directory, links removed), archived by name and unpacked into
      // the agent's home by the agent, from a pipe; a file already there is kept.
      const tar = await exec("tar", ["-C", join(dir, "transcript"), "--null", "--no-recursion", "-T", "-", "-cf", "-"], { encoding: "buffer", input: `${savedEntries(join(dir, "transcript"), s.files).join("\0")}\0` });
      // The harness's state is made afresh before every start, which puts Pendulum's held copy back.
      if (HELD.has(harness) && tar.code === 0) {
        holdSession(s.id, tar.stdout);
        return { id: s.id, from: src.name, reason: "" };
      }
      const made = tar.code === 0 ? await exec("mkdir", ["-p", "--", AGENT_SESSION_ROOT[harness]], { cwd: agent.home }) : { code: 1 };
      const put = made.code === 0 ? await untarAsAgent(tar.stdout, AGENT_SESSION_ROOT[harness], { cwd: agent.home, keep: true }) : made;
      if (tar.code !== 0 || put.code !== 0) return { id: null, from: src.name, reason: "the saved session could not be put back in the agent's home" };
      return { id: s.id, from: src.name, reason: "" };
    }
    const root = sessionRoot(harness);
    for (const rel of s.files) {
      if (!existsSync(join(root, rel))) {
        mkdirSync(join(root, rel, ".."), { recursive: true });
        cpSync(join(dir, "transcript", rel), join(root, rel), { recursive: true });
      }
    }
    return { id: s.id, from: src.name, reason: "" };
  }
  return { id: null, from: null, reason: last };
}

/**
 * Local mode: session `id`'s running total from the newest stage directory that recorded one after `after` (ms) and
 * has no result.json of its own (a stage killed before its end, harness.mjs SESSION_TOTALS_FILE); null when none.
 */
export function laterSessionTotal(workDir, { harness, id, after }) {
  if (!workDir || !existsSync(workDir)) return null;
  const found = [];
  for (const n of readdirSync(workDir)) {
    if (!/^usage-(work|review)-/.test(n) || existsSync(join(workDir, n, "result.json"))) continue;
    const f = join(workDir, n, SESSION_TOTALS_FILE);
    try {
      if (!lstatSync(f).isFile()) continue;
      const at = statSync(f).mtimeMs;
      if (at <= after) continue;
      const rec = JSON.parse(readFileSync(f, "utf8"));
      const t = rec?.harness === harness ? rec.totals?.[id] : null;
      if (t && typeof t === "object" && (typeof t.usd === "number" || t.tokens)) found.push({ at, t });
    } catch {
      // none here
    }
  }
  return found.sort((a, b) => b.at - a.at)[0]?.t ?? null;
}

/** Local mode: the Objective's earlier stage directories, newest first. */
function localSessionSources(workDir) {
  if (!workDir || !existsSync(workDir)) return [];
  return readdirSync(workDir)
    .filter((n) => /^usage-(work|review)-/.test(n) && existsSync(join(workDir, n, "result.json")))
    .map((n) => ({ name: n, at: statSync(join(workDir, n, "result.json")).mtimeMs, dir: async () => join(workDir, n) }))
    .sort((a, b) => b.at - a.at);
}

/** The names of Objective `issue`'s work and review usage artifacts. */
const artifactNames = (issue) => [`pendulum-usage-${issue}`, `pendulum-usage-${issue}-review`];

/**
 * The artifacts a resume on Actions looks at, from GitHub's artifact lists (`lists`, one per name asked for): only
 * Objective `issue`'s work and review usage artifacts, none expired or without its run, newest first.
 */
export function sessionArtifacts(issue, lists) {
  const names = artifactNames(issue);
  return lists.flat().filter((a) => names.includes(a?.name) && !a.expired && a.workflow_run?.id).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

/** Actions: the Objective's work and review usage artifacts, newest first, each downloaded on demand. */
async function artifactSessionSources({ repo, issue, token, workDir }) {
  const lists = [];
  for (const name of artifactNames(issue)) lists.push((await rest(`repos/${repo.full}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=20`, { token }).catch(() => null))?.artifacts || []);
  return sessionArtifacts(issue, lists).map((a) => {
    const src = {
      name: a.name,
      error: null,
      // The run that uploaded it, as GitHub reads it (its workflow's path, its repository and head repository); null unread.
      run: () => rest(`repos/${repo.full}/actions/runs/${a.workflow_run.id}`, { token }).catch(() => null),
      dir: async () => {
        const dir = join(workDir, `pendulum-restore-${a.id}`);
        const d = await exec("gh", ["run", "download", String(a.workflow_run.id), "-n", a.name, "-D", dir, "-R", repo.full], { env: { ...process.env, GH_TOKEN: typeof token === "function" ? token() : token }, timeoutMs: 120_000 });
        if (d.code === 0) return dir;
        src.error = `artifact download failed (exit ${d.code ?? "timeout"})`;
        return null;
      },
    };
    return src;
  });
}

/** The URL the git credential helper is scoped to: the token goes to GitHub and nowhere else. */
export const GITHUB_HELPER_SCOPE = "https://github.com";

export const remainingMs = (deadlineAt) => Math.max(0, deadlineAt - Date.now());

/** Git in the agent's checkout, in its sandbox: Pendulum's identity, the read-only credential helper (Actions) or none, and the hook. */
export async function configureGit(checkout, { appSlug, botId, login, id, protectedList, credentialHelper, outbox = null, env = process.env }) {
  const name = appSlug ? `${appSlug}[bot]` : login || "pendulum[bot]";
  const email = botId && appSlug ? `${botId}+${appSlug}[bot]@users.noreply.github.com` : login ? `${id ? `${id}+` : ""}${login}@users.noreply.github.com` : "pendulum[bot]@users.noreply.github.com";
  // Reset every inherited helper. Only the scoped one may give GitHub the runner's read-only token.
  const settings = {
    "user.name": [name],
    "user.email": [email],
    "credential.helper": [""],
    [`credential.${GITHUB_HELPER_SCOPE}.helper`]: credentialHelper ? ["", credentialHelper] : [""],
    [`http.${GITHUB_HELPER_SCOPE}/.extraheader`]: [],
  };
  // The job refuses a commit on a protected path; Pendulum's push refuses it again (outbox.mjs).
  // A rule keeps a leading `/` (root-anchored, logic.mjs protectedCovers); `./` is dropped.
  const rules = protectedList.map((p) => p.replace(/^\.\//, "")).filter((p) => p.replace(/^\/+/, ""));
  const script = `#!/usr/bin/env bash
# Written by Pendulum per run. Refuses a commit that touches a protected path.
set -e
protected=(${rules.map((r) => JSON.stringify(r)).join(" ")})
bad=""
while IFS= read -r f; do
  for p in "\${protected[@]}"; do
    r="\${p#\${p%%[!/]*}}"
    case "$p" in
      */) [[ "$f" == "$r"* ]] && bad="$bad $f" ;;
      /*) [[ "$f" == "$r" ]] && bad="$bad $f" ;;
      *) [[ "$f" == "$p" || "$f" == */"$p" ]] && bad="$bad $f" ;;
    esac
  done
done < <(git diff --cached --name-only)
if [ -n "$bad" ]; then
  echo "pendulum: refusing commit on protected path(s):$bad" >&2
  echo "pendulum: Pendulum never pushes a protected path; keep the change out of your commits: make it under \\$PENDULUM_HANDOVER and Pendulum hands it over (pendulum-deliver-pr)" >&2
  exit 1
fi
${lfsHook()}`;
  // #1321: only Pendulum brings the branch up to date with the default branch (its merge and conflict pass), and its push
  // refuses a head that does not contain the branch as it last pushed it: a rebase is refused before it rewrites anything,
  // so the worker learns it at once instead of losing its pass. Pendulum's own git runs with no hooks (outbox.mjs).
  const noRebase = `#!/usr/bin/env bash
# Written by Pendulum per run. Refuses a rebase in the agent's checkout.
echo "pendulum: refusing the rebase: Pendulum alone brings this branch up to date with the default branch (its own merge, and a conflict pass when they conflict), and its push refuses a branch whose history was rewritten; work on the branch as it is: never rebase, amend or reset past a commit" >&2
exit 1
`;
  const files = { ".git/hooks/pre-commit": { text: script, mode: 0o755, replace: true }, ".git/hooks/pre-rebase": { text: noRebase, mode: 0o755, replace: true } };
  if (outbox) return { name, email, known: await outbox.configure(settings, files) };
  await checkoutSettings(checkout, env, { settings, files });
  return { name, email };
}

/** The bot user id of the App, for the commit email; null when it cannot be read. */
export async function botId(appSlug, token) {
  if (!appSlug) return null;
  try {
    const u = await rest(`users/${encodeURIComponent(`${appSlug}[bot]`)}`, { token });
    return u?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * The git identity for the run: the App's `<slug>[bot]` when the token is the App's,
 * else the user the token belongs to (a developer's run on their own login), so commits
 * are attributed to whoever actually pushed and the bench scores them as such.
 */
export async function gitIdentity(app, token) {
  if (app?.appSlug) return { appSlug: app.appSlug, botId: await botId(app.appSlug, token) };
  try {
    const u = await rest("user", { token });
    if (u?.login) return { login: u.login, id: u.id };
  } catch {
    // unknown token owner: the generic bot identity below
  }
  return { appSlug: null, botId: null };
}

/** The name and email of a commit Pendulum makes itself (its rebase, its merge of the default branch), from gitIdentity. */
export const commitAuthor = (identity) =>
  identity?.appSlug ? { name: `${identity.appSlug}[bot]`, email: `${identity.botId}+${identity.appSlug}[bot]@users.noreply.github.com` } : { name: identity?.login || "pendulum[bot]", email: `${identity?.id ? `${identity.id}+` : ""}${identity?.login || "pendulum[bot]"}@users.noreply.github.com` };

/** Render the task card and append the issue verbatim: the prompt the harness gets. */
/**
 * The maintainers' decisions on an Objective: comments on its issue and PR, the PR's review bodies and inline review
 * comments, and the same on every earlier PR of the Objective (partPrs: a split's merged parts, read from its exit
 * records, so an answer given on part 1's PR reaches part 2's stages), by people with write access or more to the repository (checked per author: an author association of
 * COLLABORATOR or MEMBER can be read-only), oldest first, minus Pendulum's own review threads. A failed read keeps
 * nothing from that list or author; with `strict` it throws instead, for a caller that must not merge on a partial read.
 * `quiet` (a dispatcher tick's read, every tick) logs its count line only when a read failed.
 */
/**
 * The PRs whose comments are an Objective's decisions: each PR its exit `records` name (a split's earlier parts, a PR
 * a later one replaced) and the current one (`prNumber`, or null), oldest first, each once.
 */
export const partPrs = (records, prNumber = null) => [...new Set([...(records || []).map((r) => r.pr), prNumber].filter((n) => Number.isInteger(n) && n > 0))];

export async function objectiveDecisions(repo, { issue, prNumber = null }, opts, { strict = false, quiet = false } = {}) {
  const failed = [];
  const read = (what, p) =>
    p.catch((e) => {
      if (strict) throw new Error(`${what} could not be read (${e.status || e.message?.slice(0, 80)})`);
      failed.push(`${what} (${e.status || e.message?.slice(0, 60)})`);
      return [];
    });
  // `on`: where each was said, the Objective's issue or its PR (a reader may put the issue's first).
  const all = (await read(`issue #${issue} comments`, listComments(repo, issue, opts))).map((c) => ({ ...c, on: "issue" }));
  const records = exitsOf(all, issue);
  if (records.unread) {
    if (strict) throw new Error(`issue #${issue}'s exit records could not be read`);
    failed.push(`issue #${issue}'s exit records`);
  }
  const prs = await pooled(partPrs(records.unread ? [] : records.records, prNumber), 2, async (n) => {
    const [comments, reviews, lines] = await Promise.all([read(`PR #${n} comments`, listComments(repo, n, opts)), read(`PR #${n} reviews`, listReviews(repo, n, opts)), read(`PR #${n} review comments`, listReviewComments(repo, n, opts))]);
    const timeline = reviews.some((r) => r.state === "DISMISSED") ? await read(`PR #${n} timeline`, listTimeline(repo, n, opts)) : [];
    return { comments, reviews, lines, timeline };
  });
  for (const { comments, reviews, lines } of prs) {
    all.push(...comments.map((c) => ({ ...c, on: "pr" })));
    for (const r of reviews || []) all.push({ ...r, kind: "review", created_at: r.submitted_at, on: "pr" });
    for (const c of lines) all.push({ ...c, kind: "line", body: `${c.path}:${c.line ?? c.original_line ?? "?"}: ${c.body || ""}`, on: "pr" });
  }
  const candidates = maintainerDecisions(all, prs.flatMap((pr) => pr.timeline));
  const can = new Map();
  await primeWriters(repo, opts);
  for (const login of new Set(candidates.map((d) => d.author))) {
    const known = decisionWriter(login, candidates);
    if (known !== null) {
      can.set(login, known);
      continue;
    }
    const before = failed.length;
    const perm = await read(`${login}'s permission`, collaboratorPermission(repo, login, opts));
    const writes = ["admin", "maintain", "write"].includes(perm);
    if (failed.length === before) setVerified(repo.full, login, writes);
    can.set(login, writes);
  }
  const kept = candidates.filter((d) => can.get(d.author));
  // Structured enough to tell "nobody answered" from "an answer was dropped" when a Question does not resume.
  if (!quiet || failed.length) log(`decisions: ${all.length} comment(s) read, ${candidates.length} by people, ${[...can.values()].filter(Boolean).length} of ${can.size} author(s) with write access, ${kept.length} kept${failed.length ? `; read failed for ${failed.join(", ")}` : ""}`);
  return kept;
}

/**
 * Whether `login`, the author of some of the decision `candidates` (logic.mjs maintainerDecisions), can push, as far as
 * known without a call: the repository's writer list or a pinned maintainer (by a candidate's `authorId`) says true;
 * this window's permission read (logic.mjs verifiedWriter) says what it found; null when only a permission read of
 * theirs can tell (objectiveDecisions then reads it, and keeps its answer for the trust checks too).
 */
export function decisionWriter(login, candidates) {
  if (knownWriter(login) || candidates.some((d) => d.author === login && pinnedMaintainer({ id: d.authorId }))) return true;
  return verifiedWriter(login);
}

/**
 * The decisions no pass has read yet (logic.mjs unreadDecisions), against the read records in Pendulum's own progress
 * comments (by `self`, the login Pendulum posts as: progress.self()) plus `alsoRead` (what this job's own pass read).
 * Throws when anything cannot be read: the caller Blocks, never merges.
 */
export async function unreadNow(repo, { issue, prNumber, self }, opts, alsoRead = {}) {
  const decisions = await objectiveDecisions(repo, { issue, prNumber }, opts, { strict: true });
  const read = mergeRead(decisionsReadOf(await listComments(repo, issue, opts), { issue, self }), alsoRead);
  return { decisions, unread: unreadDecisions(decisions, read) };
}

/**
 * Before the review job's Question exit: whether a maintainer answered during the run (logic.mjs answerDuring), from a
 * fresh read of the decisions (beyond those this job fed, `jobRead`; only writers' count) and of the PR's timeline.
 * Throws when the comments cannot be read.
 */
export async function answeredDuringJob(repo, { issue, prNumber, self, readAt, startedAt }, opts, jobRead = {}) {
  const { decisions, unread } = await unreadNow(repo, { issue, prNumber, self }, opts, jobRead);
  const writers = new Set(decisions.map((d) => String(d.author).toLowerCase()));
  const events = await issueTimeline(repo, prNumber, opts).catch(() => []);
  return answerDuring({ unread, writers, events, readAt, startedAt, self, local: backend().name === "local" });
}

/** When the PR last became a Question: its latest conversion to draft, else its creation (a Question opens as a draft). */
export async function questionRaisedAt(repo, pr, opts) {
  const events = await issueTimeline(repo, pr.number, opts).catch(() => []);
  const drafted = events.filter((e) => e.event === "convert_to_draft").map((e) => e.created_at).sort();
  return drafted.at(-1) || pr.created_at;
}

/**
 * The close of a fix pass's ask: fix the cause, never the check; from what the setup command runs
 * (logic.mjs setupFilesNote), the files the pass must leave alone; and, for a red whose checks run from a workflow file
 * the Objective's hand-over changes (`awaits`, handoverAwaited, on issue `issue`), the Question that is its way on.
 */
export function fixClosingText({ commands = [], setupGuard = null, awaits = [], issue = null } = {}) {
  const note = setupFilesNote(setupGuard);
  const awaited = awaits.length ? ` ${awaitedAsk(issue, awaits)}` : "";
  return `Fix the cause in the code (never weaken, skip or delete a test unless the issue asks)${commands.length ? ", run again what was red and the tests of what you fixed" : ""} and commit on the same branch; Pendulum pushes it. Then update the Validation section of \`$PENDULUM_OUT/pr.md\`. A failing policy check (license allowlist, vulnerability or supply-chain policy, budget, required CI configuration) is fixed by meeting it, never by removing, overriding or pinning away a dependency the change needs or by editing the policy; if meeting it needs a policy change, change nothing for it, say so in pr.md, and your exit record asks that Question.${awaited}${note ? ` ${note}` : ""} Ask no other questions.`;
}

export function buildPrompt({ templatePath, issue, issueTitle, issueBody, maxUsd, timeoutMinutes, validation, budgetCommand, protectedList, ciChecks = [], decisions = [], decided = [], harness = null, services = [], shellSecrets = [], setupGuard = null, maxParts = undefined, lfsLeftOut = null, ciOpen = false, subIssues = 0, projectLines = [] }) {
  const template = readFileSync(templatePath, "utf8");
  // What proves an acceptance entry on this route (proofs.mjs): the commands Pendulum runs, the required checks, and the
  // entries a maintainer decision answered (`decided`, proofs.mjs decidedEntries).
  const proofs = proofsNote(proofFacts({ validation, ciChecks, withChecks: backend().gate.commandsWithChecks, decided }));
  const card = renderTaskCard(template, { ...taskCardValues({ issue, maxUsd, timeoutMinutes, validation, budgetCommand, protectedPaths: protectedList, harness, ciChecks, setupGuard, maxParts, issueBody }), proofs });
  // What the backend's sandbox asks of the model (local: scratch files under TMPDIR, databases through pendulum-db).
  const recorded = decisionsSection(decisions);
  return `${card.trimEnd()}${backend().sandbox.cardNotes(process.env, harness, services)}${shellSecretsNote(shellSecrets)}${lfsCardNote(lfsLeftOut)}${ciCardNote(ciOpen)}${projectCardNote(subIssues, projectLines)}\n\n---\n\nIssue #${issue}: ${issueTitle}\n\n${issueBody || "(no body)"}\n${recorded ? `\n${recorded}\n` : ""}`;
}

/**
 * Reviewer findings still open. Line comments: the reviewer's root comments, and with `thirdParty` (third-party-review.mjs
 * logins, or the thread github.mjs reviewThreads classifies "named") a named reviewer's, shaped and sanitised for the
 * answer pass with `from` set (thirdPartyComment). A root comment of a thread reviewThreads classifies "unlisted" (a
 * reviewer nobody named who can push, or an App but github-actions[bot]) is listed on every repository (#595, #885):
 * an App's as a named reviewer's, `from` its author; a writer's, answered once the finding check's verdict is in its
 * thread (reviewThreads `judged`, #752) or its thread is resolved, never by a reply, with `writer` its author and no
 * `from` (writerComment) when it is among the kept decisions (`decided`, their keys, whose authors' write access was
 * checked), else as an App's, `from` its author. One is
 * answered only when its thread is resolved: the finding check's yes on Pendulum's own answer (answers.mjs;
 * finding-check.mjs) resolves it, as a person may, so an answer the check read as not resolving the finding, or did not
 * judge, leaves the finding open, and so does a thread a person reopened. A person's reply in its thread answers nothing
 * (#1218): each one (by someone who can push, none of Pendulum's marked comments: logic.mjs personAnswer) rides on the
 * finding as `replied` ({by, body, at}), that person's decision on it for the next answer pass. `reviewIds` (Pendulum's own reviews on the PR) decides which roots are the reviewer's by structure, which
 * also holds in local mode, where reviewer and developer are one login; with no ids and no `reviewerLogin`, the ids are
 * those of the marked reviews it reads itself. Findings GitHub took in no line (postReview set
 * them out in the body of Pendulum's own review, under markers) are listed too, each with the id `r<review id>-<n>`: one
 * is answered once Pendulum's answer to it is settled. Pendulum's own
 * reviews and markers are those by Pendulum or someone who can push (trustedAuthor). An open finding Pendulum answered
 * before carries `answer`, its newest one (answers.mjs answersOf: what is owed on it, answerDue, follows from it), and
 * `earlier`, that answer's text for the next answer pass, and each carries `raisedOn`, the commit it was
 * raised on, and `raisedAt`, when, as far as GitHub gives them.
 */
export const unaddressedReviewComments = async (...args) => (await readOpenFindings(...args)).open;

/** unaddressedReviewComments with what was read to tell (openFindings): `{open, answers, threads}`. `answers`: the PR's, when the caller has them. */
export async function readOpenFindings(repo, prNumber, reviewerLogin, { token, reviewIds = null, thirdParty = [], decided = new Set(), answers = null }) {
  const opts = { token };
  return drive(openFindings(reviewerLogin, { reviewIds, thirdParty, decided, answers }), (s) =>
    s.read === "lineComments" ? listReviewComments(repo, prNumber, opts) : s.read === "reviews" ? listReviews(repo, prNumber, opts) : s.read === "threads" ? reviewThreads(repo, prNumber, 0, opts, { thirdParty, unlisted: true }) : listComments(repo, prNumber, opts),
  );
}

/**
 * unaddressedReviewComments' reads as steps (steps.mjs), its whole decision of which findings are open: `{read:
 * "lineComments"}` and `{read: "reviews"}`, the PR's (their authors' push access verified: trustedAuthor); `{read:
 * "threads"}`, its review threads as github.mjs reviewThreads classifies them (issue 0, `unlisted` true), read only when
 * a root comment is there; `{read: "comments"}`, the PR's comments, read only when a finding is there to have an
 * answer and the caller gave no `answers` (answers.mjs answersOf). Returns `{open, answers, threads}`: the open
 * findings, as unaddressedReviewComments says, the PR's answers (null when none were given or read) and its threads.
 */
export function* openFindings(reviewerLogin, { reviewIds = null, thirdParty = [], decided = new Set(), answers: known = null } = {}) {
  const comments = yield { read: "lineComments" };
  // Pendulum's own reviews (its marker at the start, by Pendulum or someone who can push); a failed read throws.
  const reviews = yield { read: "reviews" };
  const marked = reviews.filter((r) => REVIEW_AT_START.test(r.body || "") && trustedAuthor(r));
  // A root is Pendulum's reviewer's by its review ids; not given, by the App's login. With neither (local mode, the ids'
  // read failed) the ids are those of the reviews just read: never every root, so no other text passes as the reviewer's,
  // and never none, so no open finding goes uncounted (#601). A named reviewer's comment is never Pendulum's own.
  const ids = reviewIds ?? (reviewerLogin ? null : new Set(marked.map((r) => r.id)));
  const ours = (c) => !namedReviewer(c, thirdParty) && (ids ? ids.has(c.pull_request_review_id) : !!reviewerLogin && c.user?.login === reviewerLogin);
  const roots = comments.filter((c) => !c.in_reply_to_id && ours(c) && !isPlaceholder(c.body));
  // Each thread as github.mjs reviewThreads classifies it, the one classification the merge pass reads too (REST and
  // GraphQL name some Apps differently: Copilot's reviewer is `Copilot` in REST). Read when a root is not Pendulum's or
  // a root of Pendulum's may be resolved.
  const foreign = comments.filter((c) => !c.in_reply_to_id && !ours(c));
  const threads = roots.length || foreign.length ? new Map((yield { read: "threads" }).filter((t) => t.rootId != null).map((t) => [t.rootId, t])) : new Map();
  const kind = (c) => (namedReviewer(c, thirdParty) ? "named" : threads.get(c.id)?.by);
  // A named reviewer's thread, and one any other reviewer the answer pass may take opened (an App's, or a writer's),
  // on every repository (#595, #885).
  const theirs = [...foreign.filter((c) => kind(c) === "named"), ...foreign.filter((c) => kind(c) === "unlisted")];
  const fromOf = (c) => namedReviewer(c, thirdParty) ?? loginKey(threads.get(c.id)?.author ?? c.user?.login);
  // A writer's thread: settled only by the finding check's yes or a person resolving it, never by a reply.
  const writerIds = new Set(theirs.filter((c) => threads.get(c.id)?.writer).map((c) => c.id));
  const ourIds = new Set(roots.map((c) => c.id));
  const replies = comments.filter((c) => c.in_reply_to_id);
  // A person's reply in a finding's thread (logic.mjs personAnswer) answers nothing (#1218): only the finding check's yes
  // settles the finding. It is that person's decision on it, which the next answer pass gets with the finding.
  const personReplies = new Map();
  for (const c of replies.filter(personAnswer)) personReplies.set(c.in_reply_to_id, [...(personReplies.get(c.in_reply_to_id) || []), { by: c.user?.login ?? null, body: String(c.body ?? ""), ...(c.created_at ? { at: c.created_at } : {}) }]);
  // A writer's thread the finding check judged settled (its verdict in the thread, #752) is answered for the stage, though
  // only a person resolves it: the merge pass waits for that (conversationSteps).
  // REST can identify our own or a named reviewer's root even when reviewThreads omitted its dismissed review.
  const dismissed = new Set(reviews.filter((r) => r.state === "DISMISSED").map((r) => r.id));
  const candidates = [...roots, ...theirs].filter((c) => (threads.has(c.id) || !dismissed.has(c.pull_request_review_id)) && !(writerIds.has(c.id) && threads.get(c.id)?.judged));
  // A resolved thread is an answered finding: resolved on the finding check's yes, or by a person.
  const resolved = new Set([...threads.values()].filter((t) => t.resolved).map((t) => t.rootId));
  // `raisedOn`: the commit the finding was raised on, from which the finding check reads what changed since, and
  // `raisedLine`, the finding's line on it (GitHub's original_line), which the check orders that file's hunks by (#718).
  // `raisedAt`: when it was raised, which the finding check sets beside the decisions' times.
  const raised = (c) => ({ ...(c.original_commit_id ? { raisedOn: c.original_commit_id, ...(Number.isInteger(c.original_line) ? { raisedLine: c.original_line } : {}) } : {}), ...(c.created_at ? { raisedAt: c.created_at } : {}), ...(personReplies.has(c.id) ? { replied: personReplies.get(c.id) } : {}) });
  // A writer's line comment among the kept decisions (`decided`, their keys: write access checked per author) is a
  // maintainer's decision (`writer`, no `from`); any other, an author association that can be read-only included, is
  // untrusted review input like an App's.
  const shaped = (c) => (writerIds.has(c.id) && decided.has(`line:${c.id}`) ? writerComment(c, fromOf(c)) : thirdPartyComment(c, fromOf(c)));
  const open = candidates.filter((c) => !resolved.has(c.id)).map((c) => (ourIds.has(c.id) ? { ...c, ...raised(c) } : { ...shaped(c), ...raised(c) }));
  // The findings in the bodies of Pendulum's own reviews.
  const own = marked.filter((r) => (ids ? ids.has(r.id) : r.user?.login === reviewerLogin));
  const inBody = own.flatMap((r) => bodyFindings(r.body).map((f) => ({ id: bodyFindingId(r.id, f.n), path: f.path, line: f.line, body: f.body, inBody: true, ...(r.commit_id ? { raisedOn: r.commit_id } : {}), ...(r.submitted_at ? { raisedAt: r.submitted_at } : {}) })));
  const answers = known ?? (open.length || inBody.length ? answersOf({ comments: yield { read: "comments" }, lineComments: comments }) : null);
  return { open: withAnswers([...open, ...inBody], answers), answers, threads: [...threads.values()] };
}
/** `findings` without those in a review's body whose answer among `answers` is settled, each other one with its answer. */
const withAnswers = (findings, answers) => findings.filter((f) => !(f.inBody && answers.get(f.id)?.settled)).map((f) => withAnswer(f, answers.get(String(f.id))));
/** Open finding `f` with Pendulum's newest `answer` to it (answers.mjs), and its text as the next answer pass reads it: sanitised and cut. */
const withAnswer = (f, answer) => (answer ? { ...f, answer, ...(answer.body ? { earlier: sanitize(answer.body, { max: 4000 }) } : {}) } : f);
/**
 * The ids of Pendulum's own reviews on PR `prNumber` of Objective `issue` (marker(issue, "review"), by a trusted author:
 * trustedAuthor), which unaddressedReviewComments takes as its reviewer's. A transient failure of the read is sent again
 * within rest's bound; a read that still fails is logged and gives null (#601).
 */
export async function ownReviewIds(repo, prNumber, issue, opts) {
  try {
    return ownReviewIdsOf(await listReviews(repo, prNumber, opts), issue);
  } catch (e) {
    log(`#${issue}: Pendulum's reviews on PR #${prNumber} could not be read (${errCode(e)})`);
    return null;
  }
}
/** The ids of Pendulum's own reviews among a PR's `reviews` on Objective `issue` (ownReviewIds). */
export const ownReviewIdsOf = (reviews, issue) => new Set((reviews || []).filter((r) => trustedAuthor(r) && (r.body || "").includes(marker(issue, "review"))).map((r) => r.id));
const REVIEW_AT_START = /^<!-- pendulum:\d+:review -->/;

/**
 * A run that ended without a harness result: a signal, or a non-zero exit with no turn and no result subtype. The
 * provider's answer, as the harness reported it, is no death: a refusal (usage.mjs providerRefusal: the same request is
 * refused again) or the provider busy (usage.mjs providerBusy: runHarness waits it out).
 */
/**
 * Whether the review's answer pass, resumed and dead, runs once more fresh: not after runHarness already ran it fresh for
 * a refused resume (`resumeRefused`), so an answer pass runs at most twice.
 */
export const answerFreshAfter = (resumed, rec) => !!resumed && !rec.resumeRefused && diedRetry(rec);

export const crashed = (rec) => !rec.ok && !rec.timedOut && !rec.budgetExceeded && !rec.stopped && !rec.refusal && !rec.busy && (!!rec.signal || (rec.exitCode !== 0 && !rec.subtype && !rec.turns));

/**
 * Whether its stage runs a dead pass (crashed) once more itself. Not one runHarness gave up on as cut off by its provider
 * or the network after its reruns (usage.mjs cutOffStands): it stays a death, with no further run.
 */
export const diedRetry = (rec) => crashed(rec) && !cutOffStands(rec);

/** The record of a stage's last harness pass among its `records`, the one an exit ask follows (harnessAsker `after`): no decision call, no pass that never ran. */
export const lastPass = (records) => records.findLast((r) => r && !r.decision && !r.noRun) ?? null;

/**
 * The card's line on the worker secrets in the worker's shell (lib/worker-secrets.mjs), by name; "" when there are none.
 */
export function shellSecretsNote(names = []) {
  // The worker's own state directory (harness.mjs workerStateDir), on every card.
  const state = "\n\nKeep your own state between commands (a run ledger, caches) in `$PENDULUM_STATE_DIR`: outside the checkout, kept for this stage. A ledger there is advisory; Pendulum's own count caps spend.";
  if (!names.length) return state;
  const them = names.length === 1 ? "it" : "them";
  // A Vercel AI Gateway or OpenRouter key is relayed (gateway-relay.mjs): the name holds the relay's token, the address is
  // PENDULUM_GATEWAY_URL, under which OpenRouter's API is at /api/v1.
  const relayedAs = RELAYED_NAMES.filter((n) => names.includes(n));
  const gatewayAs = relayedAs.filter((n) => relayedProviderOf(n)?.kind !== OPENROUTER.kind);
  const openrouterAs = relayedAs.filter((n) => relayedProviderOf(n)?.kind === OPENROUTER.kind);
  const to = [gatewayAs.length && "the Vercel AI Gateway", openrouterAs.length && "OpenRouter"].filter(Boolean).join(" or ");
  const clients = [gatewayAs.length && `the gateway's AI SDK: \`createGateway({ apiKey: process.env.${gatewayAs[0]}, baseURL: process.env.PENDULUM_GATEWAY_URL + "/v4/ai" })\``, openrouterAs.length && `OpenRouter's (OpenAI-compatible): base URL \`$PENDULUM_GATEWAY_URL/api/v1\` with \`${openrouterAs[0]}\` as the key; Pendulum sends each call with \`provider.data_collection: "deny"\``].filter(Boolean).join("; ");
  const relayed = relayedAs.length ? ` ${relayedAs.map((n) => `\`${n}\``).join(" and ")} ${relayedAs.length === 1 ? "holds" : "hold"} a relay token, not the key: Pendulum relays each call to ${to}, counts it against the Objective's max_usd and refuses calls once it is reached (stop then, and say so). Point the client at \`$PENDULUM_GATEWAY_URL\` (${clients}); a client that ignores it reaches nothing.` : "";
  return `${state}\n\nThe repository gave your shell ${names.map((n) => `\`${n}\``).join(", ")}, for what the Objective needs: every command you run can read and spend ${them}. Use ${them} only for the Objective's own steps, never print ${them}, and never write ${them} into a file or a commit.${relayed}`;
}

/**
 * Hold a fix pass to its scope (outbox.mjs fence, logic.mjs fixScopeRefused). Toolchain files the pass changed outside
 * it get one turn to put them back (resumed where the harness can); what is still outside then is refused: the outbox
 * pushes none of it and the stage Blocks with the reason. A turn that put them back and asks a Question in its exit
 * record (the fix needs that change) stops the stage there, so no further fix pass makes the change again and the
 * Question reaches the exit. The fence check (fence-check.mjs, through the outbox) has already let go each file it
 * judged part of the fix; a refusal that stands only because it gave no answer carries `cause` (`pendulum`, `outage`),
 * and the stage harness's usage limit that stopped its questions ends the stage on it (UsageLimitReached), with nothing
 * of the pass pushed. Returns {usage, refused?: reason, cause?, question?: true, harness?: record} (harness when that
 * turn hit a cap or died; question with refused naming the files the fix needs).
 */
export async function holdScope({ outbox, session, harness, model, effort = null, taskCard, cwd, env, eventsFile, deadlineAt, maxUsd, spentUsd = 0, label, progress = null, io = null }) {
  const usage = [];
  const read = async () => {
    const out = outbox?.fenced?.() ? await outbox.outside().catch((e) => e) : [];
    const verdict = outbox?.fenceVerdict?.() ?? null;
    if (verdict?.limited) {
      const why = `the fence check met ${verdict.limited.harness}'s usage limit; nothing of the fix pass was pushed, and it is checked again after the reset`;
      outbox.block(why);
      log(why);
      throw new UsageLimitReached(verdict.limited, { since: Date.now(), label: "fence check" });
    }
    return { out, verdict };
  };
  const { out, verdict } = await read();
  if (out instanceof Error) return { usage, refused: `the fix pass's changes could not be read: ${out.message.slice(0, 160)}` };
  if (!out.length) return { usage };
  const first = { out, verdict };
  log(`${label}: outside the fix pass's scope: ${out.slice(0, 10).join(", ")}`);
  const left = maxUsd > 0 ? Math.max(0, maxUsd - spentUsd) : 0;
  if (remainingMs(deadlineAt) > 120_000 && !(maxUsd > 0 && left <= 0)) {
    const notOwn = verdict?.notOwn ?? [];
    if (progress) await progress(`${label}: ${out.length} ${notOwn.length ? "file(s) outside the Objective's own" : "toolchain file(s) outside the plan's files"}; one turn to put them back`, { step: "scope", files: out.length });
    const since = outbox.fenceStart();
    // What the fence check said, without the model's confidence: the worker is told the verdict, never how near it was.
    const told = verdict?.told ?? [];
    const ask = [
      notOwn.length
        ? `Pendulum will not push this: for a red in files your change does not touch, it changes ${notOwn.join(", ")}, which neither your branch's change nor the plan's files (plan.json) include.${out.length > notOwn.length ? ` It also changes ${out.filter((f) => !notOwn.includes(f)).join(", ")}, toolchain, lockfile or CI configuration outside the plan's files.` : ""}`
        : `Pendulum will not push this: it changes ${out.join(", ")}, toolchain, lockfile or CI configuration that neither the plan's files (plan.json) nor the review comments you answer list.${told.length ? ` Pendulum's fence check: ${told.join("; ")}.` : ""}`,
      `Put each of those files back as it was at ${since} (\`git checkout ${since} -- <file>\`, or \`git rm\` a file that commit lacks) and commit; keep the rest of the fix. If the fix cannot work without that change, put the files back anyway, say so in \`$PENDULUM_OUT/pr.md\`, and your exit record asks that Question, naming each file and why. Change nothing else.`,
    ].join("\n\n");
    const resume = session?.canResume ? session.id : null;
    const live = liveActivity(progress, { harness, model, tick: io?.tick });
    const exitBefore = io?.files?.()?.["exit.json"];
    const rec = await runHarness({ harness, model, effort, prompt: resume ? ask : `${taskCard}\n\n---\n\n${ask}`, freshPrompt: `${taskCard}\n\n---\n\n${ask}`, maxUsd: left, resume, cwd, env, timeoutMs: Math.max(60_000, remainingMs(deadlineAt) - 120_000), eventsFile, label, onLine: live.onLine, onPass: live.onPass, onResume: live.onResume });
    await live.finish();
    if (io) await io.collect();
    usage.push(rec);
    if (rec.sessionId && session) session.id = rec.sessionId;
    if (maxUsd > 0 && sumSpend([rec]).usd >= left) rec.budgetExceeded = true;
    const after = await read();
    return { usage, ...scopeTurnResult({ first: first.out, out: after.out, verdict: after.verdict, rec, exitBefore, exitNow: io?.files?.()?.["exit.json"], firstNotOwn: notOwn }) };
  }
  return { usage, ...scopeRefusal(out, verdict) };
}

/**
 * The refusal of the files still `out` of a fix pass's scope, with what the fence check said of them (`verdict`,
 * outbox.mjs box.fenceVerdict): {refused, cause?}, `cause` its Block's when every one of them stands only because the
 * check gave no answer; one it refused, or never asked about, makes the Block the work's.
 */
export function scopeRefusal(out, verdict = null) {
  const cause = verdict?.cause && out.length && out.every((p) => (verdict.undecided ?? []).includes(p)) ? verdict.cause : null;
  return { refused: fixScopeReason(out, [], verdict?.judged ?? [], { checks: !!verdict?.checks, notOwn: verdict?.notOwn ?? [] }), ...(cause ? { cause } : {}) };
}

/**
 * What holdScope's corrective turn leaves (pure): `first` the files outside before it, `out` after it (or the Error
 * reading them) with the fence check's `verdict` on them, `rec` its run, `exitBefore`/`exitNow` the exit record's text
 * before and after it. Still outside: refused (scopeRefusal). A cap or a crash: that record. All put back with a
 * Question this turn wrote (not one left from before it): refused naming the files the fix needs, with question, so the
 * caller stops the stage and the Question reaches the exit (`firstNotOwn`: those of `first` outside the Objective's own
 * files, outbox.mjs box.fence `ownOnly`). All put back and no Question: nothing.
 */
export function scopeTurnResult({ first, out, verdict = null, rec, exitBefore, exitNow, firstNotOwn = [] }) {
  if (out instanceof Error) return { refused: `the fix pass's changes could not be read: ${out.message.slice(0, 160)}` };
  if (rec.timedOut || rec.budgetExceeded || rec.refusal || crashed(rec)) return { harness: crashed(rec) ? { ...rec, died: 1 } : rec, ...(out.length ? scopeRefusal(out, verdict) : {}) };
  if (out.length) return scopeRefusal(out, verdict);
  const asks = typeof exitNow === "string" && exitNow !== exitBefore && parseExitRecord(exitNow)?.exit === "question";
  return asks ? { refused: fixScopeReason(first, [], [], { checks: !!verdict?.checks, notOwn: firstNotOwn }), question: true } : {};
}

/**
 * Pendulum's own validation: run the commands; on red, send the failure back to the
 * same harness (resume where the harness can) and run them once more, for as long as each fix pass makes progress
 * (fix-progress.mjs: the exact checks, then `progressCheck`'s decision call), within max_usd and the wall clock. A red
 * on a catch-up merge of Pendulum's own is not the change's: it gets its fix pass unjudged. A fix pass that commits nothing on a red that is the work's
 * gets one fresh worker pass, a new session, before the stage Blocks (logic.mjs freshPassDenied): once per head, not
 * counted as a pass. `spentUsd` is what the job has spent before this loop; each fix run gets what is left of `maxUsd`,
 * and nothing is run once it is gone. Returns {green, passes, lastOutput, usage: [records], harness?:
 * {timedOut|budgetExceeded|died}, freshPass?: the head given a fresh worker pass}.
 */
/**
 * One section per stage on the issue’s progress card, edited in place at each phase with a clock in the repository's zone
 * (clock.mjs lineClock: the time as people read it, its UTC minute in a hidden stamp),
 * so a job's state is readable from outside while it runs (Actions exposes no log of a running
 * composite step). A phase that has not changed past its usual duration is a stuck job.
 */
/**
 * The progress section’s key for this run: its run id, and its attempt from the second on, so a re-run never overwrites
 * an earlier attempt’s spend line.
 */
export const progressRunId = (env = process.env) =>
  // A stage in a cloud sandbox is keyed by the launcher (launch.mjs stageProgressKey), which books its vendor cost there.
  /^[A-Za-z0-9-]{1,60}$/.test(env.PENDULUM_PROGRESS_RUN || "") ? env.PENDULUM_PROGRESS_RUN : env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}${Number(env.GITHUB_RUN_ATTEMPT) > 1 ? `-${env.GITHUB_RUN_ATTEMPT}` : ""}` : String(Date.now());
/**
 * The progress comment key this stage's environment names (progressRunId), for a usage record Pendulum writes outside
 * the stage's own progress reporter: null when neither the launcher's key nor a workflow run is set (a local stage keys
 * its comment on its start time, which only its reporter knows).
 */
export const stageProgressRun = (env = process.env) => (/^[A-Za-z0-9-]{1,60}$/.test(env.PENDULUM_PROGRESS_RUN || "") || env.GITHUB_RUN_ID ? progressRunId(env) : null);
/**
 * The progress comment's structured tail: the stage's harness, then its spend with its per-pass ledger line (`ledger`,
 * logic.mjs ledgerMarker: written only beside a spend line), rebase, decisions read, triage, plan-time asks and, on a
 * review stage, its findings record (logic.mjs findingsMarker, #546).
 */
export const progressTail = ({ harness = null, model = "", ran = null, spend = null, spendParts = null, ledger = null, faults = null, rebase = null, moves = [], read = null, triage = null, asked = null, decided = null, findings = null, steps = null } = {}) =>
  `${harness ? `\n${harnessMarker(harness, model, ran)}` : ""}${spend === null ? "" : `\n${spendMarker(spend, spendParts)}${ledger ? `\n${ledger}` : ""}${faults ? `\n${faults}` : ""}`}${rebase ? `\n${rebaseCostMarker(rebase)}` : ""}${moves.length ? `\n${movedLine(moves)}` : ""}${read ? `\n${decisionsReadMarker(read)}` : ""}${triage ? `\n${triageMarker(triage)}` : ""}${asked ? `\n${planAskedMarker(asked)}` : ""}${decided ? `\n${planDecidedMarker(decided)}` : ""}${findings ? `\n${findingsMarker(findings)}` : ""}${steps ? `\n${steps}` : ""}`;
/** The progress comment's line naming the hosts an Objective's host labels open (choice.mjs ranWith `hosts`), or "". */
export const hostsLine = (hosts = []) => (Array.isArray(hosts) && hosts.length ? `Network: this Objective's sandboxes also reach ${hosts.map((h) => `\`${h}\``).join(", ")} (its \`pendulum:host:\` labels).` : "");
/**
 * A send-back rebase stage's end (#277): its rebase line (`cost`, logic.mjs rebaseCost: its dollars and bound marks;
 * `conflict`) is set on the progress comment first, so a stop's write (progress.flushNow) carries it even when the read
 * after it outlasts the stop; then the earlier rebases are read (`read`, the issue's comments; null reads none) for the
 * exit line's words (logic.mjs rebaseLine), `passes` the harness passes that ran.
 */
export async function rebaseExitLine(progress, issue, { cost, conflict, restack = false, passes = 0 }, read = null) {
  progress.rebase({ ...cost, conflict, restack });
  const comments = read ? await read().catch(() => null) : null;
  return rebaseLine({ ...cost, conflict, restack, passes }, comments ? rebaseTally(comments, issue) : null);
}

/**
 * The rebase line of a stopped rebase stage whose end ran out of time (worker endNow), unless the end set it already:
 * its passes' known dollars as the stop read them (stop.mjs stoppedRecords) and their runs of unknown cost (a pass cut
 * short, one still running: usage.mjs UNKNOWN_WHY), through logic.mjs rebaseCost.
 */
export function stoppedRebase(progress, conflict, recs = [], restack = false) {
  if (progress.rebased()) return;
  const priced = recs.some((r) => r && !r.noRun && typeof r.usd === "number" && Number.isFinite(r.usd));
  const usage = { usd: priced ? Math.round(sumSpend(recs).usd * 1e4) / 1e4 : null, ...unknownOf(recs) };
  progress.rebase({ ...rebaseCost(usage, { records: recs }), conflict, restack });
}

/**
 * How often a running pass's live line is written at most, and, with no write meanwhile, at least (progress.heartbeat,
 * #891, #899). The limit it answers: GitHub allows 900 points a minute per endpoint and a PATCH costs 5, so one
 * installation edits comments (\`PATCH issues/comments/{id}\`) at most 180 times a minute, and every running stage's
 * lease renewal takes one of them each LEASE_RENEW_MS (5 minutes, #1022). A heartbeat at that cadence as well takes a stage to
 * 1 edit a minute (180 stages filled it); every 5 minutes it is 0.7 (about 250 stages), and a person reading the issue
 * still sees the elapsed time and spend move on a silent pass.
 */
export const LIVE_EVERY_MS = 5 * 60_000;

/** Each progress card of this process with lines not landed: written at once as the process exits (flushCards). */
const CARD_FLUSHES = new Set();
let exitHooked = false;
/**
 * Write at once (rest-sync.mjs) every card of this process whose last lines have not landed: what the process says
 * before it exits, a crash (a stage's `main().catch`) included, is on its card. A card that is current writes nothing.
 */
export function flushCards() {
  for (const fn of [...CARD_FLUSHES]) {
    try {
      fn();
    } catch {
      // the exit goes ahead
    }
  }
}

/** How long a progress write may take to land before the card says GitHub held it (#1019). */
export const HELD_MS = 60_000;

/** How long a stage stopped by a signal waits on its last spend line (progressReporter `soFarNow`) before it exits. */
export const STOP_WRITE_MS = 5_000;
/**
 * The size, in characters, a progress comment's log with its ledger line stays under (GitHub refuses a comment body over
 * 65,536): past it the stage writes the ledger line's cut form (logic.mjs ledgerCut), so its spend line still lands.
 */
export const PROGRESS_LEDGER_ROOM = 60_000;
/** GitHub's limit on a comment's body, in characters. */
export const GITHUB_COMMENT_MAX = 65_536;

/** A signal's read and write share the same stop budget. */
export function progressWriter(repo, issue, key, { token }) {
  const comments = `repos/${repo.full}/issues/${issue}/comments`;
  const comment = (id) => `repos/${repo.full}/issues/comments/${id}`;
  const keyed = (body) => ({ body: `${key}\n${body}` });
  return {
    read: () => listComments(repo, issue, { token, fresh: true }),
    write: (body, { wait = true } = {}) => rest(comments, { method: "POST", body: keyed(body), token, holdWait: wait }),
    held: () => contentHeld(comments, token),
    spent: () => restSpent(comments, token),
    patch: (id, body, stopSignal) => rest(comment(id), { method: "PATCH", body: keyed(body), token, stopSignal }),
    restore: (id, body, stopSignal) => rest(comment(id), { method: "PATCH", body: { body }, token, stopSignal }),
    readNow: (id) => restSync(comment(id), { token }, { ms: STOP_WRITE_MS }),
    writeNow: (id, body, ms) => restSync(id === null ? comments : comment(id), { method: id === null ? "POST" : "PATCH", body: keyed(body), token }, { ms }),
  };
}

/** The work marker also covers rebases. */
export const foldedStage = (body) => rebaseCostOf(body) ? "rebase" : progressStage(body);

/** Freeze GitHub's last edit when the next stage takes the top of the card. */
function previousStage(c, env) {
  const posted = lastRecord(c.body, "posted");
  const at = c.created_at;
  const updated = c.updated_at ?? at;
  const spend = stageSpend(c.body);
  const stage = foldedStage(c.body);
  const exit = posted?.exit ?? spend?.exit;
  const summary = [stage, `${clockText(at, { env, date: true })} – ${clockText(updated, { env, date: true })}`, exit, spend && cellCost(spend.usd, spend.usdUnknown)].filter(Boolean).join(" · ");
  const stamp = recordLine("posted", { ...posted, at, updated });
  const body = posted ? c.body.replace(/^<!-- pendulum:posted .* -->$/m, () => stamp) : `${c.body}\n${stamp}`;
  const fold = (text) => `\n\n<details><summary>${summary}</summary>\n\n${text}\n\n</details>`;
  // The summary replaces the headline and its times. Keep the log, action lines and records.
  const content = body.replace(/^([^\n]+\n)\*\*[^\n]*\*\*[^\n]*\n(?!<!--)[^\n]*\n/, "$1");
  return { body, full: fold(content), records: fold(stageRecords(body)) };
}

/** Earlier stages stay whole while they fit, then retain every record. Null leaves them on their own card. */
export function progressHistory(comments, issue, key, env = process.env) {
  const earlier = stageSections(comments, issue).reverse().filter((c) => !c.body.startsWith(key)).map((c) => previousStage(c, env));
  const full = earlier.map((s) => s.full).join("");
  const records = earlier.map((s) => s.records).join("");
  const original = earlier.length ? earlier[0].body + earlier.slice(1).map((s) => s.full).join("") : "";
  return {
    fit(body) {
      const room = PROGRESS_LEDGER_ROOM - key.length - 1 - body.length;
      return !earlier.length || full.length <= room ? body + full : records.length <= room ? body + records : null;
    },
    original: original.length <= GITHUB_COMMENT_MAX ? original : stageRecords(earlier[0].body) + earlier.slice(1).map((s) => s.records).join(""),
  };
}

/**
 * The latest commit in checkout `dir` made since `since` (ms), read from the clone with no GitHub call (#1018):
 * `{sha, at, subject}`, else null (none since, no checkout, or git could not read it).
 */
export function latestCommit(dir, since) {
  if (!dir) return null;
  try {
    const [sha, ct, subject] = execFileSync("git", ["-c", `safe.directory=${dir}`, "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-C", dir, "log", "-1", "--format=%h%x00%ct%x00%s"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, env: { ...noReplace(process.env), GIT_TERMINAL_PROMPT: "0" } }).trim().split("\0");
    const at = Number(ct) * 1000;
    return sha && Number.isFinite(at) && at >= since - 1000 ? { sha, at, subject: subject ?? "" } : null;
  } catch {
    return null;
  }
}

/** Only a review's merge pass can share a running stage's card. */
export function latestProgress(comments, issue, key, id = null) {
  return comments.findLast((c) => {
    if (!ownRecord(c) || !c.body?.startsWith(`<!-- pendulum:${issue}:progress:`)) return false;
    if (id !== null && c.id !== id) return false;
    if (c.body.startsWith(key)) return true;
    const sections = stageSections([c], issue);
    const top = sections.at(-1);
    if (!top) return false;
    if (id !== null) return progressStage(top.body) === "merge" && sections.some((s) => s.body.startsWith(key));
    const posted = lastRecord(top.body, "posted");
    if (progressStage(key) === "merge" && progressStage(top.body) === "review" && Object.hasOwn(posted ?? {}, "exit")) return true;
    return posted?.exit || stageSpend(top.body)?.exit;
  });
}

/** The lease protects ordinary edits. A wait, exit or stop can follow another writer's edit. */
function progressEdits(out, issue, key, env) {
  const empty = progressHistory([], issue, key, env);
  let history = empty;
  let id = null;
  let landed = null;
  let separate = false;
  let stale = true;
  let edit = null;
  const lost = () => {
    separate = true;
    edit?.abort();
    id = landed = null;
    history = empty;
  };
  const refresh = async () => {
    stale = false;
    let card;
    try {
      card = latestProgress(await out.read(), issue, key, id);
    } catch (e) {
      stale = true;
      throw e;
    }
    if (separate) return;
    if (!card) {
      if (id !== null) lost();
      return;
    }
    id = card.id;
    history = progressHistory([card], issue, key, env);
  };
  const writeNow = (section) => {
    const end = Date.now() + STOP_WRITE_MS;
    if (id !== null && out.readNow) {
      const r = out.readNow(id);
      const card = r.ok && latestProgress([r.data], issue, key, id);
      if (!card) lost();
      else history = progressHistory([card], issue, key, env);
    }
    const body = history.fit(section);
    const ms = end - Date.now();
    if (ms <= 0) return { ok: false, error: "no time left after reading the card" };
    return out.writeNow(body === null ? null : id, body ?? section, ms);
  };
  // A new card can wait to post. Remove our old section only from the card we left.
  const restore = async (before, controller) => {
    const card = latestProgress(await out.read(), issue, key, before);
    if (!card || controller.signal.aborted) return;
    const { original } = progressHistory([card], issue, key, env);
    if (original) await cardRequest(() => out.restore(before, original, controller.signal), controller);
  };
  const send = async (section, wait) => {
    for (;;) {
      if (stale && out.read && !separate) await refresh();
      const body = history.fit(section);
      if (body !== null && body === landed) return;
      const before = id;
      const patch = body !== null && id !== null && out.patch;
      const controller = new AbortController();
      edit = controller;
      let got;
      try {
        // Rebuild a delayed edit before the client retries the old body.
        got = patch ? await cardRequest(() => out.patch(id, body, controller.signal), controller) : await out.write(body ?? section, { wait });
      } catch (e) {
        if (patch && e?.status === 404) lost();
        if (!controller.signal.aborted) throw e;
        stale = true;
        continue;
      }
      if (controller.signal.aborted && separate) continue;
      const landedId = typeof got === "object" ? got?.id : got;
      if (Number.isInteger(landedId)) id = landedId;
      if (body === null) {
        history = empty;
        if (landed !== null) await restore(before, controller).catch((e) => log(`progress: ${e.message.slice(0, 120)}`));
      }
      if (id !== null) landed = body ?? section;
      return;
    }
  };
  return {
    get id() { return id; },
    get needsRead() { return out.read && !separate && (stale || id === null); },
    get started() { return id !== null || separate; },
    lost,
    writeNow,
    send,
    refresh,
    changed() { stale = true; },
  };
}

function deferredCard(repo, issue, out, queued) {
  // GitHub takes no new comment now (#1585): the card not posted yet goes up once, as it then stands, when that lifts and
  // after the writes that decide state (contentHeld). Said once.
  let lift = null;
  let liftSaid = false;
  let stopLift = null;
  const defer = (until) => {
    if (!liftSaid) log(`progress: GitHub takes no new comment until ${logTime(until)}; this stage's card goes up after that`);
    liftSaid = true;
    stopLift ??= onCommentPosted(repo, issue, () => {
      if (!out.held?.() && !out.spent?.()) queued();
    });
    clearTimeout(lift);
    lift = setTimeout(() => {
      lift = null;
      queued();
    }, Math.max(0, until - Date.now()) + OUTAGE.quotaJitterMs);
    lift.unref?.();
    return false;
  };
  return {
    defer,
    clear() {
      clearTimeout(lift);
      stopLift?.();
      stopLift = null;
    },
  };
}

/**
 * `soFar`: the stage's spend so far (harness.mjs stageSpendSoFar), written as a spend line with every write until
 * progress.spend records the final figure, so a stage that dies (killed, the machine restarted) still leaves the spend
 * Pendulum last knew: its known dollars, and each pass that had not reported (one still running included) as a run of
 * unknown cost (`usdUnknown`, usage.mjs UNKNOWN_WHY), never a figure for it.
 * Null when the stage records no spend in its progress comment (backend.mjs spendInProgress), or for a `--here` run.
 * `soFarNow`: the same read at once (harness.mjs stageSpendNow). A stage stopped by a signal (proc.mjs atStop: its
 * harness's group already killed) writes it into the comment one last time, within STOP_WRITE_MS, when it differs from
 * what the comment's line shows, so a pass that ended before the next status write is not left at the last line's figure.
 * `writer`: where each body goes, `{write(body), writeNow(id, body)}`; by default the progress comment on GitHub
 * (progressWriter). A line goes out with the card's next write (#1021): its first, a write a caller waits on, a pass's
 * start (progress.live), the stage's next wait on GitHub (github.mjs onQuiet) or its end (progress.settled), so the
 * lines a stage says between two waits cost one edit, which GitHub's limit counts and which makes the next read of the
 * issue, its comments and its timeline a counted 200. `batch: false` writes each line at once.
 */
export function progressReporter(repo, issue, { token }, { stage, runId = progressRunId(), harness = null, model = "", soFar = spendInProgress() ? stageSpendSoFar : null, soFarNow = soFar === stageSpendSoFar ? stageSpendNow : null, passesOf = stage === "merge" ? null : stagePasses, env = process.env, writer = null, batch = true }) {
  // The route the stage runs on (backend.mjs stageRoute), known from its start: every spend line it writes records it.
  const route = stageRoute(env);
  // Each line's time and text, written out at each write in the zone in force then (clock.mjs timeZone: the Objective's
  // own once the stage has read its issue), so one comment never mixes zones.
  // Each line also carries its step (progress-card.mjs stepOf), which the card's table reads.
  const lines = [];
  const links = [];
  // The PR the header links (progress.link), which the card's headline names: {label, url}.
  let subject = null;
  // The stage's exit, from its exit line's step (endStep).
  let ended = null;
  // The running pass's activity (logic.mjs harnessActivity's snapshot) and its model, for the card's Now row (progress.live).
  let liveNow = null;
  // Where the stage runs, as Run details names it: from the stage's own environment (`env`), as its route is.
  const runWhere = env.GITHUB_ACTIONS === "true" ? "actions" : env.PENDULUM_STAGE_CLAIM ? "sandbox" : "local";
  // A merge pass's comment is a record that never runs: its card names no state.
  const live = stage !== "merge";
  const started = Date.now();
  const key = marker(issue, "progress", `${stage}:${runId}`);
  const out = writer ?? progressWriter(repo, issue, key, { token });
  let posted = null;
  const edits = progressEdits(out, issue, key, env);
  let status = "";
  let spend = null;
  let spendParts = null;
  // The per-pass ledger line written beside the final spend line (progress.spend; logic.mjs ledgerMarker), never beside a figure so far.
  let ledger = null;
  // The stage's faults line (faults.mjs faultsMarker), written with the final spend line (progress.spend).
  let faults = null;
  const records = {};
  let rebase = null;
  // The moves of the PR's branch onto the default branch this stage pushed (progress.moved, updates.mjs movedLine).
  let moves = [];
  // The stage is a send-back's rebase (progress.rebaseStage), known before its rebase line: the card names it so.
  let rebasing = false;
  // A work stage that has a PR does not know whether it only rebases until its mirror says (progress.kindPending): its
  // card, posted before that (#1072), names no kind meanwhile.
  let kindPending = false;
  // A review stage's findings record (#546): the reviews it posted and how each finding it handled ended.
  let findings = null;
  // The decision calls' spend this comment carries (progress.decisionSpend): text at its end, "" for none.
  let carried = "";
  // What the stage's dollars are (usage.mjs BILLING), from its credential once read (progress.billing).
  let billing = null;
  // The harness and models the stage runs on once the Objective's labels are read (progress.ran), with its own model.
  let ran = null;
  let lastWrite = 0;
  // Every write, in the order asked (queued): one at a time, so a later body never lands under an earlier one. `pending`
  // counts the writes queued or in flight; `liveQueued`, a live write waiting its turn (it reads the newest state when it
  // runs, so one is enough).
  let chain = Promise.resolve();
  let pending = 0;
  let liveQueued = false;
  // How many lines the last write that landed carried: a stop writes the ones after them (stopWrite).
  let landedLines = 0;
  // Lines asked since the last write began, waiting for the stage's next wait (ask).
  let due = false;
  // The next line is written at once, as the card's first is (progress.nextAtOnce).
  let atOnce = false;
  // The spans GitHub held this card's writes (#1019): a write that landed HELD_MS or more after the first one that did
  // not, or after an outage or a spent quota began holding it (network.mjs heldDuring, which also says what held it),
  // which the card names at once.
  const held = [];
  let heldSince = null;
  // The stage's checkout (progress.commits), whose latest commit since the stage began the card names (#1018): read at
  // most every half minute, and never while the stage stops (its write has STOP_WRITE_MS).
  let commitsIn = null;
  let commitRead = { at: 0, value: null };
  let stopping = false;
  const commitNow = () => {
    if (!stopping && Date.now() - commitRead.at >= 30_000) commitRead = { at: Date.now(), value: latestCommit(commitsIn, started) };
    return commitRead.value;
  };
  let shown = { usd: 0, unknown: 0 };
  // The spend part of the last body that landed (bodyOf `interim`), and whether that body carried the rebase line.
  let shownInterim = {};
  let rebaseShown = false;
  let stopHook = null;
  // The heartbeat while a pass runs (progress.heartbeat): what writes the live line again, and its timer, set again
  // after every write, so a pass that streams nothing (waiting on a background command) still has its comment move.
  let heart = null;
  let beat = null;
  const arm = () => {
    clearTimeout(beat);
    beat = null;
    if (!heart) return;
    beat = setTimeout(() => {
      beat = null;
      heart?.();
    }, LIVE_EVERY_MS);
    beat.unref?.();
  };
  const clock = (t) => lineClock(t, { env });
  // The workflow run the header and Run details link, from the stage's own environment (`env`).
  const runUrl = env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL ? `${env.GITHUB_SERVER_URL}/${repo.full}/actions/runs/${env.GITHUB_RUN_ID}` : null;
  // Not final: the known dollars so far, and the runs of unknown cost (those still running among them).
  // The dollars by billing as the passes booked them when they ended (harness.mjs meterPass: each at its own, the
  // relayed key's as `api`); a reading with no split books the passes' at the credential's. A line written while the
  // stage runs says so (`running: true`, #565) with how many of its unknown runs are still open (`usdRunning`), so a
  // reader takes those as in flight; the stage's final line, and the last one of a stage stopped by a signal
  // (`stopped`: its harness killed, nothing open any more), carries neither. Each records the stage's route (#570); only
  // the final line, from the stage's usage record (logic.mjs stageSpendLine), records its exit.
  const interimOf = (live, { stopped = false } = {}) => {
    const byBilling = live.byBilling ? addBilling(live.byBilling) : addBilling(billing ? { [billing]: Math.max(0, live.usd - (live.keyUsd ?? 0)) } : {}, live.keyUsd > 0 ? { api: live.keyUsd } : {});
    const open = Number.isInteger(live.running) && live.running > 0 ? Math.min(live.running, live.unknown) : 0;
    const parts = { ...(Object.keys(byBilling).length ? { usdByBilling: byBilling } : {}), ...(live.unknown > 0 ? { usdUnknown: live.unknown, usdUnknownWhy: ["unreported"] } : {}), ...(stopped ? {} : { running: true, ...(open ? { usdRunning: open } : {}) }), ...(route ? { route } : {}) };
    return { spend: live.usd, spendParts: Object.keys(parts).length ? parts : null };
  };
  const bodyOf = (interim) => {
    const now = Date.now();
    const where = [runUrl ? `[run ${runId}](${runUrl})` : `run ${runId}`, ...links].join(" · ");
    // The hosts this Objective's own host labels open to its sandboxes, beside every Objective's list (hostsLine).
    const hosts = hostsLine(ran?.hosts);
    // The Full log every reader reads (the scorecard's phases, cost-join), in Run details: its header and its lines with
    // their hidden UTC stamps, as they always were; `cut`, its middle lines left out (the last resort below).
    const logOf = ([head, tail] = [Infinity, 0]) => {
      const all = lines.map(([t, text]) => `- ${clock(t)} ${text}`);
      const kept = head + tail < all.length ? [...all.slice(0, head), `- … ${all.length - head - tail} lines left out to keep this comment under GitHub's size limit; the job log has them`, ...all.slice(all.length - tail)] : all;
      return `Pendulum ${stage} ${where}: started ${clock(started)}, ${Math.round((now - started) / 60000)} min at the last line.\n${hosts ? `${hosts}\n` : ""}${kept.join("\n")}`;
    };
    // The marker lines after Run details, unchanged, then the carried decision-spend text.
    // The stage's steps line (#1224, objective-time.mjs): its validation commands, checks waits and fix steps so far, on
    // every write, so the Objective's time roll-up reads a running stage too. A merge pass's record runs nothing.
    const steps = live ? stepsMarker(stepsRecord(lines, stageCommandRuns(), started)) : null;
    const tailOf = (l) => `\n${recordLine("posted", { at: posted, exit: ended ?? (live ? null : "recorded") })}${progressTail({ harness, model, ran, ...interim, ledger: l, faults, rebase, moves, ...records, findings, steps })}${carried}`;
    const own = spend === null ? null : ledger;
    // The AI runs that ended: the ledger line's once the stage has written it, else this process's passes so far.
    const passes = (own && ledgerOfComment(own)?.ledger) || (passesOf ? passesOf() : []);
    const commit = commitNow();
    // A parent's comparison keeps its work marker. A send-back still names itself a rebase.
    const cardOf = (opts) => progressCard({ stage: progress.compares && !rebasing ? "compare" : stage, subject, issue, started, now, lines, status, exit: ended, live, spend: interim.spend ?? null, parts: interim.spendParts ?? null, passes, snap: liveNow, rebase: rebasing || rebase !== null, pending: kindPending, commit, held, ran, harness, runId, runUrl, where: runWhere, zone: timeZone(env).zone, ...opts });
    const size = (b) => key.length + 1 + b.length;
    // Near GitHub's limit (past PROGRESS_LEDGER_ROOM), in order: no timeline chart, shorter Step cells, no explanatory
    // sentences, then the ledger line's cut form (logic.mjs ledgerCut: the final spend line is never lost to it), and
    // only where GitHub would refuse the write otherwise, the table, then the Full log's middle lines.
    const tries = [{}, { chart: false }, { chart: false, detailMax: SHORT_DETAIL }, { chart: false, detailMax: SHORT_DETAIL, explain: false }];
    for (const opts of tries) {
      const body = progressBody(cardOf(opts), logOf(), tailOf(own));
      if (size(body) <= PROGRESS_LEDGER_ROOM) return body;
    }
    const last = { chart: false, detailMax: SHORT_DETAIL, explain: false };
    const l = own ? ledgerCut(own, `left out to keep this comment under ${PROGRESS_LEDGER_ROOM} characters`) : null;
    let body = progressBody(cardOf(last), logOf(), tailOf(l));
    if (size(body) < GITHUB_COMMENT_MAX) return body;
    // Past GitHub's limit even so: the table goes before any Full log line does.
    const bare = { ...last, table: false };
    body = progressBody(cardOf(bare), logOf(), tailOf(l));
    // The first 20 and the last 40 lines; fewer when even those would not fit (lines can be 2,000 characters long).
    for (let [head, tail] = [20, 40]; size(body) >= GITHUB_COMMENT_MAX && head + tail > 0; tail > head ? (tail -= 5) : (head -= 5)) body = progressBody(cardOf(bare), logOf([Math.max(0, head), Math.max(0, tail)]), tailOf(l));
    return body;
  };
  /**
   * Stopped by a signal, the harness already killed: the spend so far once more, if it differs from what the line shows.
   * The session totals it counted are recorded when the write landed or may have (rest-sync.mjs `sent`: a 5xx, no answer
   * in time), so the next stage never counts again what this line may show; not when it certainly did not land (never
   * sent, or refused), so the next stage counts what this line could not.
   */
  const stopWrite = () => {
    stopping = true;
    if (spend !== null || !edits.started) return;
    // Lines said since the last write that landed (one waiting for the stage's next wait, or one that failed).
    const behind = lines.length > landedLines;
    let live;
    try {
      live = soFarNow ? soFarNow() : null;
    } catch {
      live = null;
    }
    const more = Number.isFinite(live?.usd) && (live.usd !== shown.usd || (live.unknown ?? 0) !== shown.unknown);
    // A rebase line set since the last write that landed (progress.rebase) is written now too, the spend part kept.
    const withRebase = rebase !== null;
    if (!more && !(withRebase && !rebaseShown) && !behind) return;
    const count = lines.length;
    const r = edits.writeNow(bodyOf(more ? interimOf(live, { stopped: true }) : shownInterim));
    if (!r.ok) log(`progress: the stopped stage's ${more ? `spend line ($${live.usd})` : withRebase && !rebaseShown ? "rebase line" : "last lines"} ${r.sent ? "may not have landed" : "was not written"}: ${r.error}`);
    if (r.ok) landedLines = count;
    if (r.ok && withRebase) rebaseShown = true;
    if (more && (r.ok || r.sent)) live.commit?.();
  };
  const lift = deferredCard(repo, issue, out, () => {
    if (!pending && !stopping && !ended) queued();
  });
  const write = async () => {
    try {
      if (edits.needsRead) await edits.refresh();
    } catch (e) {
      log(`progress: ${e.message.slice(0, 120)}`);
      if (!ended) return false;
      edits.lost();
    }
    const heldUntil = out.held?.() ?? null;
    const wait = !live || ended !== null;
    if (heldUntil !== null && edits.id === null && !wait) return lift.defer(heldUntil);
    const reading = spend === null && soFar ? await soFar().catch(() => null) : null;
    const counted = spend === null && Number.isFinite(reading?.usd);
    const interim = counted ? interimOf(reading) : { spend, spendParts };
    posted ??= new Date(githubNow()).toISOString();
    const section = bodyOf(interim);
    const count = lines.length;
    const withRebase = rebase !== null;
    lastWrite = Date.now();
    due = false;
    const sentAt = Date.now();
    try {
      await edits.send(section, wait);
    } catch (e) {
      if (!wait && e?.heldUntil) return lift.defer(e.heldUntil);
      log(`progress: ${e.message.slice(0, 120)}`);
      heldSince ??= sentAt;
      arm();
      return false;
    }
    const from = heldSince ?? sentAt;
    const failed = heldSince !== null;
    heldSince = null;
    // Held: an earlier write failed, or an outage or a spent quota this process met spans the wait; a slow answer is no hold.
    const h = Date.now() - from >= HELD_MS ? heldDuring(from, Date.now()) : null;
    if (Date.now() - from >= HELD_MS && (failed || h)) {
      held.push({ from, to: Date.now(), why: h?.code === RATE_LIMIT_SPENT ? (h.quota === SECONDARY ? "GitHub's secondary rate limit" : `${h.quota === "core" ? "REST" : h.quota} quota spent`) : h ? "GitHub unreachable" : null });
      // The card says so at once, not at the next step.
      queued();
    }
    lift.clear();
    landedLines = Math.max(landedLines, count);
    shown = { usd: Number(interim.spend) || 0, unknown: interim.spendParts?.usdUnknown ?? 0 };
    shownInterim = interim;
    if (withRebase) rebaseShown = true;
    // Only a line that landed says what was counted: the session totals it counted are recorded after it, never before.
    if (counted) reading.commit?.();
    if (soFarNow && edits.started) stopHook ??= atStop(stopWrite);
    // Lines said after this write and not landed when the process exits (a crash, a signal) are written then (flushCards),
    // the signal's exit included (proc.mjs trapStops: it exits through process.exit).
    if (edits.started && !CARD_FLUSHES.has(flushLines)) {
      CARD_FLUSHES.add(flushLines);
      trapStops();
      if (!exitHooked) process.once("exit", flushCards);
      exitHooked = true;
    }
    arm();
    return true;
  };
  let waiting = null;
  // A line and its step (progress-card.mjs STEPS: `{step, ...fields}`; none is a `note`), sanitised like all harness
  // text since a phase can quote the harness (an exit reason, the tool it ran last).
  const addLine = (phase, step) => {
    const text = sanitize(phase, { max: 2000 });
    // The step object is kept as the stage passed it: an end or a result it gets later shows at the next write.
    if (step?.step === "exit" && typeof step.exit === "string") {
      if (waiting) waiting.end = Date.now();
      ended = step.exit;
      edits.changed();
      stopQuiet?.();
    }
    lines.push([Date.now(), text, step && typeof step === "object" ? step : null]);
  };
  /**
   * A write after every write asked before it (the final spend line never lands under a status write). Asks that come
   * while a write waits its turn join it (#911): it reads the newest lines and state when it runs, so the comment shows
   * every line, in one write instead of several.
   */
  let next = null;
  const queued = (before = null) => {
    if (next) {
      if (before) next.befores.push(before);
      return next.p;
    }
    pending += 1;
    const n = { befores: before ? [before] : [] };
    n.p = chain.then(() => {
      if (next === n) next = null;
      for (const b of n.befores) b();
      return cardRequest(write);
    });
    next = n;
    chain = n.p.then(
      () => (pending -= 1),
      () => (pending -= 1),
    );
    n.p.catch((e) => log(`progress: ${String(e?.message || e).slice(0, 120)}`));
    return n.p;
  };
  /**
   * A line to write (#1021): at once for the card's first write or with `batch` off; else with the write under
   * way's successor when one is asked (#911), or at the stage's next wait on GitHub (onQuiet), a pass's start or its end.
   */
  const ask = () => {
    if (!batch || lastWrite === 0 || atOnce) {
      atOnce = false;
      return queued();
    }
    if (!next) due = true;
  };
  const stopQuiet = batch ? onQuiet(() => {
    if (due && !next && !stopping) queued();
  }) : null;
  // The last lines, if they have not landed, written at once (flushCards): as the process exits.
  const flushLines = () => {
    if (edits.started && lines.length > landedLines) progress.flushNow();
  };
  // A line goes out with the next write, which the stage does not wait for (#911): `progress.settled()` waits for every
  // write asked so far, where the stage hands on or ends.
  const progress = async (phase, step = null) => {
    addLine(phase, step);
    status = "";
    ask();
  };
  progress.lost = (other) => {
    edits.lost();
    log(`#${issue}: this stage no longer holds the lease (${other?.holder ?? "no holder"} does)`);
  };
  // Only idle spans count toward Took. The request may have begun waiting during another step.
  progress.wait = (wait) => {
    if (ended !== null || !lines.length) return;
    edits.changed();
    if (waiting) waiting.end = Date.now();
    waiting = wait && { ...wait, step: "github", start: Date.now() };
    if (waiting) addLine(githubWaitText(wait), waiting);
    else atOnce = true;
    if (edits.started) queued();
  };
  /** Every write asked so far, landed or failed, the lines waiting for the stage's next wait among them. */
  progress.settled = () => {
    if (due) queued();
    return chain;
  };
  /**
   * A line and its step that go out with the stage's next write, not one of their own: what a stage says before it knows
   * what it is (a work stage that may be a send-back's rebase, #617), so no write names it wrongly.
   */
  progress.note = (phase, step = null) => {
    addLine(phase, step);
    status = "";
  };
  /**
   * The harness and models the stage runs on (choice.mjs ranWith), as the Objective's labels chose them: the harness line
   * names them from the next write. `model` stays the stage's own: the reviewer's on a review stage.
   */
  /** The comment's key (its run id), which the stage's usage record names too (writeUsage `progressRun`). */
  progress.runId = runId;
  /** The stage's checkout: the card names its latest commit made since the stage began, from each write on (#1018). */
  progress.commits = (dir) => {
    commitsIn = dir || null;
  };
  /**
   * The stage credential's billing (usage.mjs BILLING, credentialEnv's): each pass is booked by its own from then on
   * (harness.mjs setStageBilling), and the spend line and the status line name it.
   */
  progress.billing = (kind) => {
    billing = BILLING.includes(kind) ? kind : null;
    setStageBilling(billing);
  };
  /** That billing, for the status line's dollars (liveActivity). */
  progress.billingOf = () => billing;
  progress.ran = (r) => {
    ran = r;
    setStageRan(r);
    harness = r.harness;
    model = (stage === "review" ? r.reviewer : r.worker) || "";
  };
  /**
   * The models the stage's usage record names (writeUsage's `ran`: on Copilot, those its own stream named; the
   * reviewer's, with its effort and any rerun on another model, from its calls' records), on the harness line from then on: the worker's and the reviewer's usual end call it once the record is written. Nothing
   * before the stage's own `ran` (progress.ran) is known. A stopped or cancelled stage's end (stopStage, onCancel)
   * writes its record without calling it, so its harness line keeps the models the stage started with.
   */
  progress.models = (recorded) => {
    if (ran && recorded) progress.ran({ ...ran, ...ranModels(recorded), reviewerEffort: recorded.reviewerEffort ?? null, ...(recorded.reviewers ? { reviewers: recorded.reviewers } : { reviewers: undefined }), decision: recorded.decision });
  };
  /**
   * The live status line (what the harness is doing now); written at most every `everyMs`, and not while another write
   * is queued or in flight. A forced one (a pass's end, liveActivity) is queued after them instead, never dropped: it is
   * what puts an ended run's record on the card.
   */
  progress.live = (text, { everyMs = LIVE_EVERY_MS, force = false, snap = null, model: liveModel = null } = {}) => {
    status = sanitize(text, { max: 2000 });
    // An ended run's snapshot (its result line, or a pass killed with none: liveActivity onPass) is no live state.
    liveNow = snap && !snap.ended ? { snap, model: liveModel } : null;
    if (!force && (Date.now() - lastWrite < everyMs || pending > 0)) return;
    if (liveQueued) return;
    liveQueued = true;
    // The write, for a caller that waits on it; none does on a stage's path.
    return queued(() => (liveQueued = false)).catch((e) => log(`progress: ${String(e?.message || e).slice(0, 120)}`));
  };
  /**
   * While a pass runs (liveActivity), `fn` writes its live line again: called once LIVE_EVERY_MS passes with no write,
   * so the elapsed time and the spend so far (the relay's included, stageSpendSoFar) move while the harness streams
   * nothing (#891). `null` stops it.
   */
  progress.heartbeat = (fn) => {
    heart = typeof fn === "function" ? fn : null;
    arm();
  };
  /**
   * The card as it stands, written again (#1072): at most every `everyMs`, not while another write is queued or in
   * flight, and never once the stage has ended. For a step that changes with no new line (the checkout step's download).
   */
  progress.refresh = ({ everyMs = LIVE_EVERY_MS } = {}) => {
    if (ended !== null || lastWrite === 0 || Date.now() - lastWrite < everyMs || pending > 0 || liveQueued) return;
    liveQueued = true;
    return queued(() => (liveQueued = false)).catch((e) => log(`progress: ${String(e?.message || e).slice(0, 120)}`));
  };
  /**
   * The stage's next line is written at once, as its first was before the card was posted at the stage's start (#1072):
   * the step that follows the checkout step is on the card when it begins, not at the stage's next wait on GitHub.
   */
  progress.nextAtOnce = () => {
    atOnce = true;
  };
  /** A run with no usage artifact (local mode) records its final dollars here, where any dispatcher can sum them. */
  /**
   * The stop signal's last write, made at once (rest-sync.mjs): a stopped stage whose end ran out of time (stopStage's
   * backstop) leaves its spend so far in its line as a stop signal would.
   */
  progress.flushNow = () => {
    if (spend === null) return stopWrite();
    // The final figure set, its write not landed (the stage's end ran out of time on it): that figure, once, at once,
    // with the rebase line when that has not landed either.
    const withRebase = rebase !== null;
    const differs = spend !== shown.usd || (spendParts?.usdUnknown ?? 0) !== shown.unknown;
    const behind = lines.length > landedLines;
    if (!edits.started || (!differs && !(withRebase && !rebaseShown) && !behind)) return;
    const count = lines.length;
    const r = edits.writeNow(bodyOf({ spend, spendParts }));
    if (r.ok) {
      landedLines = count;
      shown = { usd: spend, unknown: spendParts?.usdUnknown ?? 0 };
      if (withRebase) rebaseShown = true;
    } else log(`progress: the stopped stage's final spend line (${spend} USD) ${r.sent ? "may not have landed" : "was not written"}: ${r.error}`);
  };
  /**
   * A send-back's rebase stage: its rebase line (logic.mjs rebaseCostMarker), written with the next write, or by a stop's
   * write (flushNow) when the stage's end runs out of time.
   */
  progress.rebase = (r) => {
    rebase = r;
  };
  /**
   * The stage is a send-back's rebase, said as soon as the stage knows it (#617): the card's headline names it a Rebase
   * from the next write, and its work passes are its Rebased row, before any pass or its rebase line says so.
   */
  progress.rebaseStage = () => {
    rebasing = true;
    kindPending = false;
  };
  /**
   * Whether the stage's kind is still open (#1072): a work stage whose Objective has a PR may be a send-back's rebase,
   * and its card is posted before its mirror says. While open the card's headline names no kind; `false` once the stage
   * knows it is no rebase (a rebase says so itself, progress.rebaseStage). Goes out with the next write.
   */
  progress.kindPending = (open = true) => {
    kindPending = open === true;
  };
  /**
   * A move of the PR's branch onto the default branch this stage pushed (updates.mjs moveRecorder): its record goes on this
   * comment from the next write, which is asked now.
   */
  progress.moved = (m) => {
    moves = [...moves, m];
    ask();
  };
  /** Whether the rebase line is set (progress.rebase). */
  progress.rebased = () => rebase !== null;
  /** The stage's final spend line (logic.mjs stageSpendLine) and, beside it, its per-pass ledger line (`ledgerLine`). */
  progress.spend = (usd, parts = null, ledgerLine = null, faultsLine = null) => {
    if (Number.isFinite(usd)) {
      spend = usd;
      spendParts = parts;
      ledger = typeof ledgerLine === "string" && ledgerLine ? ledgerLine : null;
      faults = typeof faultsLine === "string" && faultsLine ? faultsLine : null;
    }
  };
  /**
   * Record which maintainer decisions this run fed to a model (logic.mjs decisionsRead), so a later pass knows what
   * has not reached the code yet. Written now, with `phase`'s line in the same write when given, so the record never
   * lands without the line that explains it; a failed write leaves them unread, which costs an answer pass, not a merge.
   */
  progress.decisionsRead = async (r, phase = null, step = null) => {
    records.read = mergeRead(records.read, r);
    if (phase) {
      addLine(phase, step);
      status = "";
    }
    return queued();
  };
  /**
   * The decision calls' spend this comment carries from its next write (decision-spend.mjs decisionSpendText): the merge
   * pass's read record carries its comment check's call.
   */
  progress.decisionSpend = (text) => {
    carried = text || "";
  };
  /**
   * The login Pendulum posts as: its token's own identity (the App's bot on Actions, the token's user in local mode),
   * never the author of a comment that carries a marker. Only records under this login count (logic.mjs decisionsReadOf).
   * Null when the token's identity cannot be read.
   */
  progress.self = async () => selfLogin() || (await primeSelf({ token }));
  /**
   * The repositories and acceptance entries this run's plan-time Question asked about (one-repo.mjs planNeeds,
   * proofs.mjs askKey), with the time: a later run reads them back (logic.mjs planAskedOf) and does not ask again about
   * one a maintainer has answered since.
   */
  progress.planAsked = async (repos) => {
    const now = new Date().toISOString();
    records.asked = mergeRead(records.asked, Object.fromEntries((repos || []).map((r) => [String(r).toLowerCase(), now])));
    await queued();
  };
  /**
   * The plan-time Questions the plan-answer check found answered this run (plan-answer.mjs judgedAnswers' Map), each
   * with the decision that answered it: a later run reads them back (logic.mjs planDecidedOf) and never judges them
   * again.
   */
  progress.planDecided = async (answered) => {
    if (!answered?.size) return;
    records.decided = { ...(records.decided || {}), ...Object.fromEntries(answered) };
    await queued();
  };
  /** The heads and failure signatures this run's triage reran (triage.mjs), for later jobs; written with the next line. */
  progress.triage = (rec) => {
    records.triage = mergeTriage(records.triage, rec);
  };
  /** What this run's triage recorded so far (progress.triage), for another triage of the same stage. */
  progress.triaged = () => records.triage ?? null;
  /**
   * A review stage's findings record (#546; logic.mjs mergeFindings `update`): the reviews its reviewer posted, the
   * findings it listed and each outcome the finding check found. Written with the next write, or now with `write`.
   */
  progress.findings = async (update, { write: now = false } = {}) => {
    findings = mergeFindings(findings, update);
    if (!now) return true;
    return queued();
  };
  /** A link shown in the header (the PR, once it exists). */
  progress.link = (label, url) => {
    if (!links.some((l) => l.includes(url))) links.push(`[${label}](${url})`);
    subject ??= { label, url };
  };
  return progress;
}

/**
 * The stage's first step and the card's first write (#1072): the progress card is on the issue before the checkout is
 * prepared (Pendulum's mirror, the branch, the Git LFS download), not when the first step after it begins. The step is a
 * Set up step that names itself; while it runs the card is written again at the live line's cadence (LIVE_EVERY_MS),
 * no oftener, with the download's megabytes once the outbox reports them. Returns {step, onProgress, end}:
 * `onProgress({doneBytes, totalBytes})` is outbox.lfsSetup's; `end()` closes the step, and the stage's next line is
 * written at once.
 */
export async function checkoutStep(progress) {
  const step = { step: "setup", span: true, checkout: true };
  await progress("setup: preparing the checkout", step);
  progress.heartbeat?.(() => progress.refresh?.());
  let ended = false;
  return {
    step,
    onProgress: ({ doneBytes, totalBytes } = {}) => {
      if (ended || !Number.isSafeInteger(totalBytes) || totalBytes < 0) return;
      step.lfsTotal = totalBytes;
      step.lfsDone = Number.isSafeInteger(doneBytes) && doneBytes >= 0 ? Math.min(doneBytes, totalBytes) : 0;
      progress.refresh?.();
    },
    end: () => {
      if (ended) return;
      ended = true;
      step.end = Date.now();
      progress.heartbeat?.(null);
      progress.nextAtOnce?.();
    },
  };
}

/**
 * The onLine hook for a harness run: feeds the activity tracker and keeps the progress
 * comment's status line current. Returns {onLine, onPass, onResume, tracker, finish()}: runHarness calls onResume with a
 * resumed session's prior running total, so the line shows the pass's own share, and onPass at each pass's start and end.
 */
export function liveActivity(progress, { harness, model, tick = null, drift = null }) {
  const tracker = harnessActivity();
  const say = (force) => {
    const snap = tracker.snapshot();
    progress?.live(activityLine(snap, { harness, model, billing: progress?.billingOf?.() ?? null }), { force, snap, model });
  };
  // Whether the last pass's end is written (onPass): `finish` then writes nothing more.
  let endSaid = false;
  // The passes started so far (onPass).
  let passes = 0;
  const onLine = (line) => {
    // A line that ends a harness tool call (the tracker's event) reads $PENDULUM_OUT once (handoff.mjs tick): what the
    // call wrote, plan.json included, is read while the harness composes its next call, never on a clock (#1203).
    const toolEnded = tracker.feed(line);
    // The drift advisory's watcher (drift.mjs), when on: its own checkpoint clock, never in the run's way.
    drift?.feed(line);
    // A pass's own end line writes nothing: its record is not booked until the harness exits, so the comment would show
    // it finished with its cost not counted. Its end (onPass), once the record is booked, writes it.
    if (!tracker.snapshot().ended) say(false);
    if (toolEnded) tick?.();
  };
  say(true);
  // A pass that streams nothing for a while (a background command) still has its line written (progress.heartbeat).
  progress?.heartbeat?.(() => {
    if (!tracker.snapshot().ended) say(false);
  });
  return {
    onLine,
    onResume: tracker.since,
    // runHarness's hook (runOnce): each pass's start runs the step again (a rerun after a usage limit, a busy provider,
    // a refused resume, a background command); each pass's end, its record booked, is written once, at once, whether or
    // not its stream had its result line. A later pass's start is written at once too: the write for the pass before
    // it was moments ago, so its own first lines would wait out the throttle with no Now row on the card.
    onPass: (phase) => {
      if (phase === "start") {
        tracker.passStart();
        endSaid = false;
        passes += 1;
        if (passes > 1) say(true);
        return;
      }
      tracker.passEnd();
      endSaid = true;
      say(true);
    },
    tracker,
    // The drift check in flight lands first, its decision record in the stage's usage (shown from the next write). A run
    // whose pass ends were not heard (no runHarness hook) is ended and written here.
    finish: async () => {
      progress?.heartbeat?.(null);
      await drift?.stop();
      if (endSaid) return;
      tracker.passEnd();
      say(true);
    },
  };
}

/**
 * Pendulum's validation of the branch (the commands, or the required checks on the head it pushed), each red handed to a
 * fix pass until green or a fix pass makes no progress (fix-progress.mjs) or max_usd or the wall clock runs out; a green result's `given` is each red a fix pass was handed (its `tail`).
 * These options let a stage take the checks' wait apart from the fix passes:
 * - `handOff`: with required checks, the first head whose local part is green (the commands first on the local route)
 *   is pushed and not waited for: the result is `{handedOff: sha}` (worker.mjs hands it to the review stage, which waits
 *   for its checks beside the reviewer).
 * - `stopOnConflict`: the commands on the machine end once GitHub says the pushed head conflicts with its base.
 * - `onConflict(draft)`: the stage can resolve on the checkout and restart validation, decline or end the stage.
 * - `holdRed()`: asked at a red that would get a fix pass (after triage's rerun and the base-failure check); an answer
 *   (true, or the words the pass's line ends with) ends the loop with that red as `held` ({passes, sha, failures, detail, tail, lead, command, shape}) instead, for the caller's
 *   own pass to fix (review.mjs: the answer pass, with the reviewer's comments). It is not among the stage's seen reds
 *   (`progressCheck.seen`) until the caller adds `shape` there, when it hands the red to a pass.
 * - `checksOnlyFirst`: the first pass reads the required checks only, the commands not run again (a head the worker
 *   handed off ran them). `onRead(state)`: each reading of the checks as awaitChecks makes it. `signal` (an AbortSignal)
 *   ends the checks' wait: the loop returns `{aborted: true}` at once, nothing more read (the stage ended without it).
 * `regeneration` (checkout.mjs openRegeneration, with a `regenerate` command): the regeneration check, on every pass
 *   before any push for the checks and before the commands but the first `regeneration.after` of them, which run before
 *   it where the pass runs the commands (#1177): its red is the pass's red, like a failed command's.
 * `baseRuns` (base-runs.mjs openBaseRuns): the stage's reading of the default branch for a red of the commands (#1103).
 *   Each failing command is run on the default branch's head before any fix pass, once per head (the stage's own
 *   results, and the machine's record of that head in local mode); a red every failing command shares there, the same
 *   failure as the required checks' base failure is judged, ends the loop as a base failure does (`baseFailure`,
 *   `baseWait` with `commands`): no fix pass. Without it a command's red goes to its fix pass. A red every failing
 *   command of which triage reads as a flake or infrastructure at its floor (triage.mjs commandBase `flaky`) and which
 *   passes there is rerun once on the head before any fix pass (#1221, flakyRerun): only the commands that failed and
 *   those that had not run, never one that passed on it.
 * `proven` ({sha}: review.mjs reads it from the head's check runs, #1222): the required checks already green on that
 *   commit. A pass on that very head (the checkout's HEAD, and the one pushed) runs no command and no regeneration
 *   check and waits for nothing: the checks' result is its validation. Any other head, such as one a fix pass made, is
 *   validated as before. Only for the required checks themselves (no `checks.request` or `checks.select`).
 * `checksAlone` (review.mjs reviewChecksProof, #1222): a review round whose required checks are its validation. No pass
 *   runs the commands on the machine beside the checks, on any head (a fix pass's included): it waits for them, and their
 *   red goes to the fix pass. The regeneration check and a hand-over's validation run as before.
 * Each command a pass runs on the machine, the regeneration check's included, is a step of its own (`commands` with
 *   `command`, its span and `outcome`), apart from the CI wait, whose step begins only once they end (#1221).
 */
export async function validationLoop(args, run = validationPasses) {
  const usage = [];
  const given = [];
  let passes = 0;
  for (;;) {
    const kept = { paths: [] };
    const r = await run({ ...args, ...args.budget?.(), kept });
    args.onValidated?.(r);
    // A sibling can merge while the commands run, after the early check and before hand-off.
    const check = args.readPr && !args.returnAfterFix && (r.handedOff || (!args.checks && r.green));
    const late = check && (await conflictNow(await args.readPr(), r.handedOff || args.outbox.expected(), args.outbox));
    passes += r.passes;
    usage.push(...r.usage);
    given.push(...(r.given ?? []));
    const out = { ...r, passes, usage, ...(given.length ? { given } : {}) };
    // Review may still have a reader on the checkout. It handles the draft once that reader ends.
    if ((!r.conflict && !late) || args.deferConflict) return validationEnd(args, out, kept);
    // Required checks already pushed the fix. Commands alone can leave this loop's fix or a previous round's
    // (`handed`) only in the checkout. The merge starts from the pushed head.
    if (args.onConflict && !args.checks && (r.usage.length || args.handed) && !(await args.outbox.push())) {
      return { green: false, passes, usage, given, command: "push", pushRefused: args.outbox.error };
    }
    const result = await validationConflict(out, args.onConflict);
    if (!result) {
      if (out.conflict) log(`${args.label || "validation"} pass ${passes}: the PR conflicts with the default branch; ending for a send-back rebase`);
      return validationEnd(args, out, kept);
    }
    if (!result.resolved && !result.retry) return { green: false, passes, usage, ...result };
    // A path or cross-OS round must start over with the primary checks on the new head.
    if (args.returnAfterFix && result.resolved) return { green: false, fixed: true, passes, usage, given, handed: null };
    args = { ...args, handed: null, recurOnFirst: false, spentUsd: (args.spentUsd || 0) + sumSpend(r.usage).usd };
  }
}

async function validationEnd(args, out, kept) {
  // A red's end is on the head it was read on: nothing ends on it once another push replaced that head (#1724).
  const ended = out.green || out.aborted || out.handedOff || out.fixed || out.scope || out.moved || args.outbox?.failed;
  const to = ended || !args.checks?.endOnMove ? null : await pushedOver(args.outbox, args.label);
  if (to) return { green: false, passes: out.passes, lastOutput: out.lastOutput, command: out.command, usage: out.usage, moved: to };
  return !out.green && kept.paths.length ? { ...out, kept: kept.paths } : out;
}

/**
 * The head another push (a hand-over's, a person's) gave the branch since the stage last read or pushed it (outbox.mjs
 * movedTo), else null. A review (`checks.endOnMove`) reads it before each fix pass on a red and at a red's end (#1724): a settled red is read with no wait, so the wait's own reading of the head (#1663) never sees that push.
 */
export async function pushedOver(outbox, label = "validation") {
  const to = await outbox.movedTo().catch((e) => {
    log(`${label}: the branch's head could not be read again: ${String(e?.message || e).slice(0, 160)}`);
    return null;
  });
  if (to) log(`${label}: the PR's head moved to ${to.slice(0, 7)}, a push Pendulum did not make; ending for a review of it`);
  return to;
}

/** validationLoop's passes; `kept.paths` is set at each red to its failed commands' kept output files. */
async function validationPasses({ kept, checkKind = "full", usageDir = null, checkout, commands, harness, model, effort = null, maxUsd, spentUsd = 0, session, taskCard, env, deadlineAt, eventsFile, label = "validation", progressCheck = null, onPhase = null, checks = null, outbox = null, progress = null, io = null, triage = null, drift = null, handOff = false, stopOnConflict = false, deferConflict = false, onConflict = null, holdRed = null, checksOnlyFirst = false, onRead = null, signal = null, handed: handedIn = null, returnAfterFix = false, recurOnFirst = false, regeneration = null, baseRuns = null, sharedReds = null, handoverLeg = null, handoverOnly = false, handoverAlone = false, scratch = null, proven = null, checksAlone = false }) {
  // The decision calls' spend during this loop (triage and the rest: decisionSpend) is taken off what is left too; the
  // drift advisory's is not, since its reserve is no part of `maxUsd` here (harness.mjs passMaxUsd).
  const passDecisions = () => decisionSpend() - reservedSpend();
  const decisionsAtStart = passDecisions();
  // The Actions jobs and workflow files read about a red's cancelled jobs: triage's own (openTriage `cache`), so none is
  // read again for the fix pass or the Block.
  const cancelReads = triage?.cache ?? new Map();
  const usage = [];
  let passes = 0;
  let last = null;
  // The red the last fix pass was handed, as the progress check reads it (redShape), and why the loop stopped without
  // progress (`stalled`, with its Block's cause). `seen`: every red the stage has seen, the progress check's one list
  // for all the stage's loops, this loop's added as it goes (one seen again after a committed pass is no progress). No
  // progressCheck (no decider wired): the exact checks, then fix-progress.mjs exactJudge (progress unknown on a
  // folded-lines match, else undecided, Pendulum's).
  // `handedIn`: the red an earlier loop of the stage last handed a fix pass (workValidation), so this loop's first red is
  // judged against it. With none, and `recurOnFirst` (workValidation), a red with no fix pass of this loop before it gets
  // the recurrence check alone: one the stage saw before, by its folded failure lines (sameRed against `seen`), came
  // back after the passes that committed since, which the progress judge weighs (no judgement at the floor: progress
  // unknown, so the fix pass goes on); any other goes to its fix pass, no decision model asked.
  let handed = handedIn;
  const seen = progressCheck?.seen ?? [];
  // The default branch's probes this stage made, by job and base head (reds.mjs keepProbe), kept beside `seen` for all
  // the stage's loops: a probe is not made again while the base head stands (#862).
  const probes = progressCheck?.probes ?? new Map();
  let stalled;
  let stalledCause = "work";
  let stalledUnjudged;
  // Why the last progress verdict was unknown (no judgement at the floor on a red back by its folded lines,
  // fix-progress.mjs unjudged) and which red: a time or dollar cap the passes reach after it names it (logic.mjs decideExit).
  let progressUnknown = "";
  const judgeProgress = progressCheck?.judge ?? exactJudge;
  // The last red's failing jobs' own failure lines (failureLead), for the Block's quoted output.
  let lastLead = "";
  // A running required check's hung reading (hangsOn, as the merge queue's): its bound for a check with no history, the
  // merge queue rule's check_response_timeout_minutes or else the stage's wall clock (read once), and its step history.
  const hangCache = {};
  // The rulesets as read for that bound and for each required check's app (requiredCheckSpecs), once per loop: the
  // second read of a page is a conditional one (rest's ETag cache).
  const rulesRead = new Map();
  // The required checks' apps (`specs`), the hung bound (`hungMs`) and the heads whose "no progress" Block a person
  // answered by re-applying the label (noProgressMarker, `waived`), each read once a loop.
  const rules = { specs: null, hungMs: null, waived: new Map() };
  // The head the last fix pass was asked to fix: the same head after it is no new observation (validate).
  let redHead = null;
  // That head when Pendulum's update before the pass made it (#1353), with the failed check runs of the red the pass
  // was handed: a red there of other checks is a new one (update.mjs sameFailedChecks).
  let updatedRed = null;
  // Workflow files read at a head while classifying a wait (triage.mjs checkSources): once per stage.
  const workflowFiles = new Map();
  // The red heads given a fresh worker pass after a fix pass changed nothing on them (freshPassDenied), each with that
  // first unchanged reading (`unchanged`, for the Block that names both attempts) and the worker's session before it
  // (`session`, the thread a fresh pass that commits nothing hands back): once per head in a stage.
  const freshHeads = new Map();
  // The last fix pass's red: what it was handed (failures, detail, fence) and its run, for a fresh worker pass.
  let lastFix = null;
  // Each red a fix pass was handed, as its failure lines and output's end (`tail`): what those passes were asked to fix
  // (review.mjs answerGate), returned as `given` once the checks are green.
  const given = [];
  // The last check reading of a pass on a head ({sha, runs}), for the hook that names each check's result (checks.resultLine).
  let lastRead = null;
  // When the wait on each head began (checks.boundMs bounds it per head: no rerun or later pass on the head restarts it).
  const boundFrom = new Map();
  // With required checks configured, the repository's CI is Pendulum's validation: the head is
  // pushed and the named checks are awaited, instead of re-running serially what CI runs in
  // parallel. The commands stay the harness's own tool (the task card names them).
  const byChecks = !!(checks && checks.names?.length && checks.prNumber);
  // A hand-over (#1105, handoff.mjs handoverChecker `toValidate`, `record`) is validated with its change applied, in a
  // scratch clone of the checkout's head (checkout.mjs scratchRun, with the stage's install and Git LFS copy: `scratch`,
  // {install, tools, media, follow}), once the branch's own validation is green on the pass; with no commands to run, its
  // record says so. false: a reference of its does not resolve (referencesRed), so the loop runs for its fix pass.
  const noCommands = async (why) => {
    const h = handoverLeg ? await handoverLeg.toValidate().catch(() => null) : null;
    if (h && !h.faults?.length) handoverLeg.record(h.text, { skipped: why }, h.patch);
    return !h?.faults?.length;
  };
  // The progress card's flag on the steps of checks the stage asks GitHub to run itself (cross-os.mjs crossOsChecks `flag`).
  const dispatched = checks?.request ? { [checks.flag || "crossOs"]: true } : {};
  // A hand-over that carries the workflow file may set the first validation commands (#1369): the loop runs it.
  const followed = async () => !!scratch?.follow && carriesWorkflow(handoverLeg ? await handoverLeg.toValidate().catch(() => null) : null);
  if (!byChecks && !commands.length && !regeneration && !(await followed()) && (await noCommands("the repository declares no validation commands"))) {
    return { green: true, passes: 0, lastOutput: "", usage, skipped: "no validation commands" };
  }
  // The backend's gate: locally the heavy suites run on the box, not in CI, so the commands run as well as the checks:
  // on the pushed head, at the same time as CI (#907).
  const localFirst = byChecks && commands.length && backend(env).gate.commandsWithChecks;
  // The pass's first line, once its head is known: a head a fix pass left unchanged is no pass (said where it is caught).
  const begin = async (sha = null) => {
    if (sha && sha === redHead) return;
    log(`${label} pass ${passes}: ${byChecks ? `${checks.what || "required checks"} ${checks.names.join(checks.request ? "; " : ", ")}` : `${commands.length} command(s)`}`);
    // The commands' pass line is only in the full log: each command's own step is its row (localStep).
    if (onPhase) await onPhase(`${label} pass ${passes} (${byChecks ? checks.what || "required checks" : `${commands.length} commands`})`, byChecks ? { step: "ci", begin: true, ...dispatched } : { step: "commands", commands: commands.length, logOnly: true });
  };
  // The head this pass validates when the required checks are already green on it (`proven`, #1222): the checkout's
  // HEAD and the head pushed, both that commit; null otherwise, or when the pass hands its checks off.
  const provenHead = async () => {
    if (!byChecks || handOff || checks.request || checks.select || !proven?.sha) return null;
    const head = await checkoutHead();
    return head && head === proven.sha && (!outbox || outbox.expected() === head) ? head : null;
  };
  /**
   * The hand-over's validation on this pass (#1105): null when there is none to validate, it passed (recorded), or its
   * red is not its own (validateHandover); else its red, `handover: true`, for a fix pass.
   */
  const handoverRun = async () => {
    if (!handoverLeg) return null;
    const h = await handoverLeg.toValidate().catch((e) => {
      log(`${label}: the hand-over to validate could not be read: ${String(e?.message || e).slice(0, 160)}`);
      return null;
    });
    if (!h) return null;
    // Remember the exact change before a fix pass can edit it or hit a cap without running again.
    const failed = (red) => {
      handoverLeg.record(h.text, { head: red.head, failed: red.failed.plain ?? red.failed.command }, h.patch);
      return red;
    };
    // A `uses:` reference of its that does not resolve (#1580): no command could tell, so it is red before any runs.
    if (h.faults?.length) return failed(referencesRed(h.faults, await checkoutHead()));
    // No command to run it on: the repository's validation is its required checks (never run on a hand-over, which
    // Pendulum never pushes), its regeneration check (which reads the branch's own generated files), or both. A
    // hand-over that may set the first validation commands in the workflow file (#1369) goes on to its run, which
    // records this when it sets none.
    const why = byChecks ? "the repository's validation is its required checks alone, which never run on a hand-over: Pendulum never pushes one" : "the repository declares no validation commands; its regeneration check reads only the branch's generated files";
    if (!commands.length && !(scratch?.follow && carriesWorkflow(h))) {
      handoverLeg.record(h.text, { skipped: why }, h.patch);
      return null;
    }
    const said = `${label} pass ${passes}: ${commands.length} command(s) with the hand-over applied (${h.files.join(", ")}), in a scratch clone of the head`;
    log(said);
    if (onPhase) await onPhase(said, { step: "commands", commands: commands.length });
    const r = await validateHandover(checkout, commands, h, handoverLeg, { env, timeoutMs: Math.max(1000, remainingMs(deadlineAt)), keepDir: usageDir, install: scratch?.install ?? null, tools: scratch?.tools ?? [], media: scratch?.media ?? null, follow: scratch?.follow ?? null, none: why, label: `${label} pass ${passes}` });
    if (r.problem) return { green: false, stuck: { reason: `the hand-over could not be validated with it applied: ${r.problem}`, cause: "pendulum", step: "commands" }, command: "hand-over validation", sha: null };
    // Hand-over runs have no individual command rows on the card.
    if (onPhase) for (const f of r.red?.failures ?? []) if (f.hungMs) await onPhase(`${f.command} ${commandEnd(f)}`);
    return r.red ? failed(r.red) : null;
  };
  // The commands' run on the checkout's head, marked as theirs (`ofCommands`: the regeneration check's red has the same
  // shape) and timed (`tookMs`: what their run on the default branch's head needs of the stage's time, commandsBase).
  // `part`: the commands after the regeneration check, with `before`, the run of those before it (its results first).
  // A pass's rerun of a flaky red (flakyRerun, #1221): the commands that passed on its head are not run again (`skip`).
  const runCommands = async (part = commands, before = null, signal = null) => {
    const from = Date.now();
    const r = await runValidation(checkout, skipNow ? part.filter((c) => !skipNow.has(commandText(c))) : part, { timeoutMs: Math.max(1000, remainingMs(deadlineAt)), env, keepDir: usageDir, checkKind, onCommand: localStep, ...(signal ? { signal, group: true } : {}) });
    return { ...r, results: [...(before?.results ?? []), ...r.results], ofCommands: true, tookMs: (before?.tookMs ?? 0) + Date.now() - from };
  };
  // Each command the pass runs on the machine, the regeneration check's included, as a step of its own (#1221): its row
  // says the command and its own time, and no CI wait's row covers it. Returns what ends the step with the run's result.
  const localStep = async (command, { regeneration: regen = false } = {}) => {
    const step = { step: "commands", command, span: true, start: Date.now(), ...(regen ? { regeneration: true } : {}) };
    if (onPhase) await onPhase(`${label} pass ${passes}: ${regen ? "regeneration check" : "running"} \`${command}\` on this machine`, step);
    return (r) => {
      step.end = Date.now();
      const hungMs = r?.hungMs ?? r?.failed?.hungMs;
      if (hungMs) step.hungMs = hungMs;
      step.outcome = r?.ok || r?.green ? "passed" : r?.stopped ? "stopped" : r?.timedOut ? "timed-out" : "failed";
    };
  };
  // The flaky red's rerun owed on the next pass (flakyRerun, #1221): its head and the commands that passed on it; and
  // the pass's own `skip`, those commands when the pass runs on that head; and every head whose red was rerun so.
  let rerunOwed = null;
  let skipNow = null;
  // The note a fix pass gets with this pass's red when the install before it failed and validation ran all the same.
  let installNote = "";
  const rerunHeads = new Set();
  // The commands the repository lists before its `regenerate` command (openRegeneration `after`): on a pass that runs the
  // commands, they run before the regeneration check, so a red of theirs needs no regeneration first (#1177).
  const beforeRegeneration = regeneration?.after ? commands.slice(0, regeneration.after) : [];
  const validate = async () => {
    installNote = "";
    readAhead = null;
    let readMs = 0;
    // The CI wait's step (progress-card.mjs): its end and its outcome are set on it as the wait returns.
    let waitStep = null;
    // A hand-over with nothing else to validate (worker.mjs: no commit, no PR), or its round owed from beside a harness
    // (workValidation `beside`, `handoverAlone`): its own run alone.
    if (handoverOnly || handoverAlone) {
      await begin();
      return (await handoverRun()) ?? { green: true, results: [], failed: null, failures: [], head: null };
    }
    // The flaky red's rerun owed to this pass (#1221): the commands that passed on its head are not run again on it.
    const owed = rerunOwed;
    rerunOwed = null;
    skipNow = owed && (await checkoutHead()) === owed.head ? owed.passed : null;
    // A head whose required checks are already green (#1222): their result is the pass's validation, so nothing runs
    // on the machine and nothing is waited for; a hand-over is still validated with its change applied, which no check
    // ever ran on.
    const provenOn = await provenHead();
    if (provenOn) {
      const said = `${label} pass ${passes}: ${checks.names.join(", ")} already green on ${provenOn.slice(0, 7)}; their result is this pass's validation, so no command runs on this machine`;
      log(said);
      if (onPhase) await onPhase(said, { step: "ci", sha: provenOn, outcome: "passed", proven: true });
      if (!(checksOnlyFirst && passes === 1)) {
        const ho = await handoverRun();
        if (ho) return ho;
      }
      return { green: true, results: [], fromChecks: true, sha: provenOn, failedRuns: [], runs: [], waitedMs: 0, failed: null };
    }
    // The commands on this pass: not on a first pass that reads the checks only (checksOnlyFirst), nor on any pass of a
    // review round whose required checks are its validation (`checksAlone`, #1222).
    const commandsNow = localFirst && !checksAlone && !(checksOnlyFirst && passes === 1);
    // The read-only paths as the head under test has them (outbox.mjs restoreReadOnly, #869), when anything here reads
    // the working tree: a HEAD the agent's sandbox moved (its rebase or merge of the default branch) leaves their old
    // bytes, which no fix pass can write, so a red they caused would loop. One that cannot be put back is no red of the
    // work's: the stage Blocks, no fix pass.
    if (outbox?.restoreReadOnly && (!byChecks || commandsNow || regeneration)) {
      const put = await outbox.restoreReadOnly().then(
        (x) => x,
        (e) => ({ error: String(e?.message || e) }),
      );
      if (put.error) return { green: false, stuck: { reason: `the read-only paths could not be put back as the branch's HEAD has them before validation: ${put.error.slice(0, 200)}`, cause: "pendulum", step: "commands" }, command: "read-only path restore", sha: await checkoutHead() };
      const back = [...put.restored, ...put.unstaged];
      if (back.length) log(`${label}: ${back.length} read-only path(s) put back as HEAD has them before validation: ${back.slice(0, 5).join(", ")}${back.length > 5 ? ` and ${back.length - 5} more` : ""}`);
    }
    // The stage's install as the commands will meet it (checkout.mjs installIntact): a harness run since it was made can
    // have broken it (an item worktree's package manager rewriting the linked shims), which no fix pass of the work's
    // should be handed. Repaired first; one that stays broken Blocks as the install, no fix pass, unless its failure may
    // be the work's unfinished dependency change on a continued stage's kept checkout (repairEnd): the install is left as
    // it is, the commands run, and a fix pass is told why with their red (installNote, installEnd's note).
    // A pass with no command of the stage's own (one a hand-over's workflow file may give the first, #1369) checks none.
    if (scratch?.install && (commands.length || regeneration) && (!byChecks || commandsNow || regeneration)) {
      const i = await installIntact(checkout, scratch.install, { env, tools: scratch.tools ?? [], timeoutMs: Math.max(1000, remainingMs(deadlineAt)), continued: !!scratch.continued });
      if (!i.ok && !i.proceed) return { green: false, stuck: { reason: i.reason, cause: "setup", step: "commands", commands: true }, command: "install", sha: await checkoutHead() };
      if (i.hungMs && onPhase) await onPhase(`Install \`${scratch.install}\` ${commandEnd(i)}`, { step: "note", aside: true });
      if (i.proceed) installNote = installEnd(i, { continued: true, command: scratch.install }).note;
      if (installNote) log(`${label}: the install before validation ${commandEnd(i)} on this continued stage's kept checkout, which may hold an unfinished dependency change: the commands run all the same, and a fix pass is told`);
    }
    // A spent deadline is a 1 s cap, never 0 (exec reads 0 as no limit at all). A failed command's output reaches the
    // fix run in $PENDULUM_IN/checks/ and is kept whole in `usageDir` (checkout.mjs keepOutput); the prompt carries
    // each one's tail, its failure lines first (failure-lines.mjs).
    if (!byChecks) await begin();
    else if (commandsNow) log(`${label} pass ${passes}: ${commands.length} command(s) on this machine, then ${checks.what || "required checks"} ${checks.names.join(", ")}`);
    // The commands listed before the regeneration check, where this pass runs the commands; the rest run after it.
    const first = (!byChecks || commandsNow) && beforeRegeneration.length ? await runCommands(beforeRegeneration) : null;
    if (first && !first.green) return first;
    const afterRegeneration = (signal = null) => (first ? runCommands(commands.slice(beforeRegeneration.length), first, signal) : runCommands(commands, null, signal));
    // The regeneration check (checkout.mjs openRegeneration): on a head whose change touches a declared generated path
    // and that it has not passed yet; null when it has nothing to check.
    if (regeneration) {
      const g = await regeneration.check(checkout, { timeoutMs: Math.max(1000, remainingMs(deadlineAt)), env, onCommand: (c) => localStep(c, { regeneration: true }) });
      if (g && !g.green) {
        if (byChecks && !commandsNow) await begin();
        return g;
      }
    }
    if (!byChecks) {
      const plain = await afterRegeneration();
      return plain.green ? ((await handoverRun()) ?? plain) : plain;
    }
    // The checks run on the head Pendulum pushed (outbox.mjs); a refused push ends the loop, and the stage Blocks. The
    // push comes before the commands (#907), so CI runs on the head while they do: a pass takes the longer of the two,
    // not both. A red from the commands goes to the fix pass at once; the checks are read once they are green.
    if (outbox && !(await outbox.push())) return { green: false, pushRefused: outbox.error };
    const sha = outbox ? outbox.expected() : (await git(checkout, ["rev-parse", "HEAD"])).stdout.trim();
    if (commandsNow) {
      // GitHub starts no checks for a head that conflicts with the default branch, and its rebase validates another one:
      // the commands end as soon as GitHub says so (#1802).
      const stop = new AbortController();
      const over = { done: false };
      // Not where the commands' own result is needed: a hand-over still to validate, or a harness that erred, whose
      // error only they outweigh (`stopOnConflict`).
      const owed = stopOnConflict && checks.prNumber ? await Promise.resolve(handoverLeg?.toValidate()).catch(() => true) : true;
      if (!owed) void (checks.settled ?? getPrSettled)(checks.repo, checks.prNumber, { token: checks.token }).then(async (pr) => (await conflictNow(pr, sha, outbox)) && !over.done && stop.abort()).catch(() => {});
      const local = await afterRegeneration(stop.signal);
      over.done = true;
      if (stop.signal.aborted) return { green: false, conflict: true, command: `required checks ${checks.names.join(", ")} on ${sha.slice(0, 7)}`, ranCommands: false };
      if (!local.green) return local;
    }
    // The hand-over with its change applied, before the head is handed off or its checks awaited: not on a first pass
    // that reads the checks only (the head was validated, its hand-over with it, before it was handed here).
    if (!(checksOnlyFirst && passes === 1)) {
      const ho = await handoverRun();
      if (ho) return ho;
    }
    // Handed off: the checks on this head are the review stage's to wait for, beside its reviewer.
    if (handOff) return { handedOff: sha, ranCommands: commandsNow, command: `required checks ${checks.names.join(", ")} on ${sha.slice(0, 7)}` };
    // The CI round begins once the commands on the machine end: its wait's row covers only the wait (#1221).
    await begin(commandsNow ? null : sha);
    // Checks the stage asks GitHub to run on this head itself (cross-os.mjs: a workflow dispatched on the branch), once per
    // head; one refused is no red, and the stage Blocks with its reason.
    if (checks.request) {
      const asked = await checks.request(sha, { remainingMs: remainingMs(deadlineAt) });
      if (asked?.refused) return { green: false, stuck: asked.refused, command: `${checks.what || "required checks"} ${checks.names.join("; ")} on ${sha.slice(0, 7)}`, sha };
    }
    if (onPhase) await onPhase(`waiting for ${checks.what || "required checks"} (${checks.names.join(checks.request ? "; " : ", ")}) on ${sha.slice(0, 7)}`, (waitStep = { step: "ci", sha, wait: true, ...dispatched }));
    // A sibling's merge can make the PR conflict while its checks are awaited: GitHub then starts none, so the wait ends.
    // Read each poll, so conditionally (#715): with the wait's other reads' ETags (etags, below).
    // A review's wait (`endOnMove`) ends too once another push replaced the head (#1663): its checks may never report.
    const moved = { to: null };
    const conflicted = async () => {
      const now = await getPr(checks.repo, checks.prNumber, { token: checks.token, cache: etags });
      if (checks.endOnMove) moved.to = await drive(headPastSteps(now.head, sha), (s) => branchState(checks.repo, s.branch, { token: checks.token }));
      return !!moved.to || conflictNow(now, sha, outbox);
    };
    // A required check with no run will get none once every workflow run on the head has completed, so the wait ends
    // then (endedSteps, classified as below); otherwise the not-started bound (idleMs) ends the wait.
    const endedSeen = { last: null };
    // Its reads are conditional (rest's ETag cache): an unchanged page answers 304, outside the rate limit.
    const etags = new Map();
    const ended = (runs, ignoreIds) =>
      drive(endedSteps(runs, ignoreIds, { sha, names: checks.names, unmade: checks.unmade, runOf: checks.runOf, memo: rules, seen: endedSeen }), (s) =>
        s.read === "workflowRuns"
          ? rest(`repos/${checks.repo.full}/actions/runs?head_sha=${sha}&per_page=100`, { token: checks.actionsToken || checks.token, cache: etags })
          : s.read === "specs"
            ? requiredCheckSpecs(checks.repo, { token: checks.token, cache: rulesRead })
            : s.read === "suites"
              ? checkSuites(checks.repo, sha, { token: checks.token, actionsToken: checks.actionsToken || checks.token, cache: etags })
              : classify({ runs: s.runs }),
      );
    // Whether a required check with no run is one the token may not see (triage.mjs unseenChecks): no wait shows it.
    const unseen = async (runs) => {
      const lacks = tokenLacks(checks.repo, checks.token);
      if (!lacks.checks && !lacks.statuses) return false;
      const c = await classify({ runs });
      return c.kind === "unseen" && (c.unsure ? null : true);
    };
    // Whether a required check is running, and those that made no progress (progressSteps). Actions are not read on the
    // local route (its App has no Actions permission): there every check is judged by the time bound.
    const progress = (runs) =>
      drive(progressSteps(runs, { names: checks.names, sha, issue: checks.issue, memo: rules }), (s) =>
        s.read === "timeout"
          ? queueCheckTimeout(checks.repo, { token: checks.token, cache: rulesRead })
          : s.read === "hangs"
            ? hangsOn(checks.repo, sha, { names: checks.names, checks: runs, checksAt: new Date(waitedFrom).toISOString(), hungMs: s.hungMs, actionsToken: backend().name === "local" ? null : checks.actionsToken || checks.token, cache: hangCache, stall: checks.stall ?? STALL_DEFAULTS }, { token: checks.token })
            : listComments(checks.repo, checks.prNumber, { token: checks.token }),
      );
    // What is left of the checks' own bound on this head (checks.boundMs), counted from the head's first wait.
    if (!boundFrom.has(sha)) boundFrom.set(sha, Date.now());
    const boundLeft = () => (checks.boundMs !== undefined ? Math.max(0, boundFrom.get(sha) + checks.boundMs - Date.now()) : Infinity);
    // Nothing required running for CHECKS_WAIT_MS ends a wait (queued, waiting, not reported): GitHub's not-started bound.
    // The reads back off from the first hour on.
    const waitOnce = (ignoreIds = null, capMs = Infinity, more = {}) => awaitChecks(checks.repo, sha, checks.names, { token: checks.token, actionsToken: checks.actionsToken || checks.token, cache: cancelReads, conflicted, unseen: checks.select ? null : unseen, ended: (runs) => ended(runs, ignoreIds), progress, idleMs: checks.stuckWaitMs ?? CHECKS_WAIT_MS, maxPollMs: checks.maxPollMs ?? 5 * 60_000, backoffAfterMs: checks.backoffAfterMs ?? CHECKS_WAIT_MS, ignoreIds, onRead, signal, ...(checks.select ? { select: (rs) => checks.select(sha, rs) } : {}), ...(checks.appearMs !== undefined ? { appearMs: checks.appearMs } : {}), ...(checks.pollMs !== undefined ? { pollMs: checks.pollMs } : {}), ...more, timeoutMs: Math.min(remainingMs(deadlineAt), checks.timeoutMs ?? Infinity, capMs, boundLeft()), onPoll: (state, min, runs) => { if (min && min % 10 === 0) log(checksWaitLine(sha, state, runs, min)); } });
    // Each wait, its last reading kept (lastRead), and marked `atBound` when it ended unfinished at the checks' own bound
    // (checks.boundMs, cross-os.mjs), not at the stage's wall clock.
    const wait = async (ignoreIds = null, capMs = Infinity, more = {}) => {
      const x = await waitOnce(ignoreIds, capMs, more);
      // The wait's own end, on its step (progress-card.mjs: the CI row's Took).
      if (waitStep) {
        waitStep.end = Date.now();
        if (x.green || x.failedRuns?.length) waitStep.outcome = x.green ? "passed" : "failed";
      }
      lastRead = { sha, runs: x.runs || [] };
      if (x.timedOut && !x.conflict && checks.boundMs !== undefined && Date.now() - boundFrom.get(sha) >= checks.boundMs) x.atBound = true;
      return x;
    };
    const waitedFrom = Date.now();
    // How long a triage rerun may wait for its workflow run to complete (GitHub reruns only a completed run's failed
    // jobs): what is left of the checks' own wait, counted from its start, within the stage's wall clock less
    // CHECKS_WAIT_GUARD_MS.
    const runUntil = () => Math.min(waitedFrom + (checks.timeoutMs ?? 60 * 60_000), Date.now() + remainingMs(deadlineAt) - (checks.guardMs ?? CHECKS_WAIT_GUARD_MS));
    const history = async () => {
      // Older commits that ran the checks: the PR's last green head, then the default branch's newest.
      const green = lastGreenHead(await listComments(checks.repo, checks.prNumber, { token: checks.token }).catch(() => []), checks.issue);
      const branch = (await getRepo(checks.repo, { token: checks.token }).catch(() => null))?.default_branch;
      const base = branch ? ((await rest(`repos/${checks.repo.full}/commits?sha=${encodeURIComponent(branch)}&per_page=3`, { token: checks.token }).catch(() => [])) || []).map((c) => c.sha) : [];
      return [...(green ? [green] : []), ...base];
    };
    const classify = async (x) => {
      const files = async () => ((await rest(`repos/${checks.repo.full}/pulls/${checks.prNumber}/files?per_page=100`, { token: checks.token, paginate: true })) || []).flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
      const read = await checkSources({ repo: checks.repo, sha, names: checks.names, checkRuns: x.runs || [], token: checks.token, actionsToken: checks.actionsToken || checks.token, history, files, cache: workflowFiles, dir: checkout });
      return { chained: read.chained, unsure: read.unsure, ...checksNotStarted({ sha, names: checks.names, checkRuns: x.runs || [], ...read, waitedMin: Math.round((Date.now() - waitedFrom) / 60000) }) };
    };
    // The first wait, once what it may ask (ended, classify) is defined.
    let r = await wait();
    if (signal?.aborted) return { aborted: true };
    const command = `required checks ${checks.names.join(", ")} on ${sha.slice(0, 7)}`;
    if (r.conflict) return { green: false, ...(moved.to ? { moved: moved.to } : { conflict: true }), command, ranCommands: commandsNow };
    // The wait's end, or {stuck} when it ended unfinished and stayed so (settleSteps). `ignoreIds`: a triage rerun's
    // replaced runs.
    const settle = (x, ignoreIds = null) =>
      drive(settleSteps(x, { sha, ignoreIds, unmade: checks.unmade, stuckWaitMs: checks.stuckWaitMs ?? CHECKS_WAIT_MS, guardMs: checks.guardMs ?? CHECKS_WAIT_GUARD_MS, boundText: checks.boundText, left: () => ({ remainingMs: remainingMs(deadlineAt), boundLeftMs: boundLeft() }) }), (s) =>
        s.check === "classify"
          ? classify(s.x)
          : s.write === "phase"
            ? onPhase?.(s.text, { ...s.step, ...dispatched })
            : s.read === "wait"
              ? wait(s.ignoreIds, s.capMs, s.more)
              : postNoProgress(checks.repo, checks.prNumber, checks.issue, sha, { token: checks.token }),
      );
    // A red the default branch shows intermittent (#1474): it would be all the base's (redOf) but for jobs that pass and
    // fail on one commit there (reds.mjs intermittentOnBase), so the PR's failed jobs are rerun once on this head
    // (triage.mjs intermittent: once per head, with triage's own rerun) and no wait on the default branch follows.
    // Returns {rerun} when one was made; else the red as read is kept for the loop's own reading of it (`readAhead`),
    // so no red is read twice, with {refused} a rerun GitHub refused.
    const intermittentRerun = async (x) => {
      const from = Date.now();
      const { detail } = await redOf({ fromChecks: true, sha, failedRuns: x.failedRuns, runs: x.runs, refusal: null, failed: { command, ok: false, code: x.failedNames.length ? 1 : null, timedOut: x.timedOut, output: x.output } });
      // The red's read (the default branch's probe included) is no part of the checks' own wait (`waitedMs`).
      readMs += Date.now() - from;
      const jobs = triage?.intermittent ? intermittentOnBase(detail) : null;
      const a = jobs
        ? await triage.intermittent({ sha, failedRuns: x.failedRuns, jobs, until: runUntil() }).catch((e) => {
            log(`rerun of the intermittent red failed: ${String(e?.message || e).slice(0, 160)}`);
            return { rerun: false };
          })
        : { rerun: false };
      if (a.rerun || a.already) rerunOnce.add(sha);
      if (a.skipped) log(`${label}: the intermittent red on ${sha.slice(0, 7)} is not rerun: ${a.skipped}`);
      if (a.rerun) return { rerun: a };
      readAhead = { sha, ids: x.failedRuns.map((f) => f.id), detail };
      return { refused: a.refused ?? null };
    };
    r = await settle(r);
    if (r.conflict) return { green: false, ...(moved.to ? { moved: moved.to } : { conflict: true }), command, ranCommands: commandsNow };
    if (r.stuck) return { green: false, stuck: r.stuck, command, sha };
    // On the head Pendulum's update made before the fix pass (#1353), only a red of the checks the pass was handed is that
    // red unchanged; other checks failing there are a new red the update's default branch brought (sameFailedChecks).
    if (updatedRed?.head === sha && r.failedRuns?.length && !sameFailedChecks(updatedRed.runs, r.failedRuns)) redHead = null;
    // The fix pass committed nothing: the head is the one that was red, and its completed runs are that same red, not a
    // second one. No pass is counted and no fix pass follows: the failed jobs are rerun once for this head (triage.mjs
    // again), and a rerun refused, not made or red again Blocks saying so (unchangedBlock), after one fresh worker pass
    // when the red is the work's (the loop below).
    if (sha === redHead && !r.green && !r.timedOut && r.failedRuns?.length) {
      // The fresh worker pass changed nothing either: the head's rerun was decided before it, so the Block names both passes.
      if (freshHeads.has(sha)) return { green: false, again: true, unchanged: { ...freshHeads.get(sha).unchanged, fresh: true }, command };
      const said = `the fix pass changed nothing; rerunning the failed jobs on ${sha.slice(0, 7)}`;
      log(`${label}: ${said}`);
      if (onPhase) await onPhase(`${label}: ${said}`, { step: "fix", sha, why: "rerun", pass: false });
      const before = r.failedRuns;
      let a = triage?.again
        ? await triage.again({ sha, failedRuns: r.failedRuns, until: runUntil() }).catch((e) => {
            log(`rerun on the unchanged head failed: ${String(e?.message || e).slice(0, 160)}`);
            return { rerun: false, skipped: "the rerun could not be asked" };
          })
        : { rerun: false, skipped: "no rerun path" };
      // Not rerun so, and the default branch shows the red intermittent (#1474): rerun once as that.
      if (!a.rerun) a = (await intermittentRerun(r)).rerun ?? a;
      if (a.rerun) rerunOnce.add(sha);
      if (a.rerun) {
        if (onPhase) await onPhase(`waiting for required checks again on ${sha.slice(0, 7)} after rerunning its failed jobs`, (waitStep = { step: "ci", sha, wait: true, again: true, ...dispatched }));
        r = await settle(await wait(a.ignoreIds), a.ignoreIds);
        if (r.conflict) return { green: false, ...(moved.to ? { moved: moved.to } : { conflict: true }), command, ranCommands: commandsNow };
        if (r.stuck) return { green: false, stuck: r.stuck, command, sha };
        // Passing on a rerun is not proof of a flake, as after a triage rerun: said where a person reads it.
        if (r.green) {
          if (onPhase) await onPhase(`rerun on ${sha.slice(0, 7)} turned green: ${(a.jobs || []).join(", ")} passed on rerun with no change; if this failure comes back, it may be an intermittent defect, not a flake`, { step: "triage", sha, outcome: "rerun-green", jobs: a.jobs || [] });
          return { green: true, again: true, sha };
        }
      }
      // Red again the same way, GitHub's side both times: every failed job, before the rerun and after, failed in its
      // set-up or checkout, annotated on no file (triage.mjs infra). A head rerun once already shows its red
      // after that rerun.
      const isInfra = async (runs) => !!runs?.length && !!(await triage?.infra?.({ sha, failedRuns: runs, required: checks.names }).catch(() => false));
      const unchanged = await drive(unchangedSteps(a, { sha, before, after: r.failedRuns }), (s) => isInfra(s.runs));
      // The rerun's own red, when one was made: it can fail another way than the red the fix pass had (a checkout that
      // got through, then a test), and a fresh worker pass is handed that one.
      return { green: false, again: true, unchanged, command, ...(a.rerun ? { rerunRed: { fromChecks: true, sha, failedRuns: r.failedRuns, runs: r.runs, failed: { command, ok: false, code: r.failedNames.length ? 1 : null, timedOut: r.timedOut, output: r.output } } } : {}) };
    }
    // A required check whose job GitHub never started (no step, no runner: a billing lock, a spending limit, a runner
    // label nothing serves) is infrastructure no change can fix: no triage, no rerun, no fix pass; the stage Blocks.
    if (!r.green && !r.timedOut && r.failedRuns?.length) {
      const stuck = await notStartedJobs({ repo: checks.repo, failedRuns: r.failedRuns, required: checks.names, token: checks.token, actionsToken: checks.actionsToken || checks.token, cache: cancelReads }).catch((e) => {
        log(`never-started check failed: ${String(e?.message || e).slice(0, 160)}; triage and the fix pass as before`);
        return [];
      });
      if (stuck.length) return { green: false, notStarted: notStartedReason(stuck), command };
    }
    // A red that is only cancels, one of them not stopped at its time limit and cancelled before any other job of its
    // run failed (a person's or the API's cancel, or one whose limit could not be read: triage.mjs redCancels `unplaced`),
    // is no flake and not known to be the PR's change: no triage, no rerun and no fix pass; the stage Blocks saying so, as
    // Pendulum's, since it cannot place the cause. A red with any other failure goes to triage and the fix pass.
    if (!r.green && !r.timedOut && r.failedRuns?.some((f) => CANCELLED.includes(f.conclusion))) {
      const { unplaced, onlyCancels } = await redCancels(checks.repo, r.failedRuns, { token: checks.token, actionsToken: checks.actionsToken || checks.token, sha, required: checks.names, cache: cancelReads }).catch((e) => {
        log(`cancelled-job check failed: ${String(e?.message || e).slice(0, 160)}; triage and the fix pass as before`);
        return { unplaced: [], onlyCancels: false };
      });
      if (onlyCancels && unplaced.length) return { green: false, stuck: { kind: "cancelled", reason: unplacedCancelReason(unplacedCancelText(unplaced)), cause: "pendulum" }, command, sha };
    }
    // A red every failing job of which reads as a flake gets its failed jobs rerun once on this head (triage.mjs), and
    // the wait starts again; no fix pass is spent and no pass is counted. Any other red goes on to the fix pass.
    let triaged = null;
    if (triage && !signal?.aborted && !r.green && !r.timedOut && r.failedRuns?.length) {
      const t = await triage.red({ sha, failedRuns: r.failedRuns, required: checks.names, until: runUntil(), signal, passes: basePasses() }).catch((e) => {
        log(`triage failed: ${String(e?.message || e).slice(0, 160)}; fix pass`);
        return { rerun: false };
      });
      // The wait ended while triage ran: it asked and recorded nothing more, and nothing more is read or said.
      if (t.aborted || signal?.aborted) return { aborted: true };
      // A flaky verdict whose rerun GitHub refused: said in the Block when this red is the last one (decideExit).
      if (t.refused) triaged = t.refused;
      if (t.rerun) {
        if (onPhase) await onPhase(`waiting for required checks again on ${sha.slice(0, 7)} after the triage rerun`, (waitStep = { step: "ci", sha, wait: true, again: true, ...dispatched }));
        r = await settle(await wait(t.ignoreIds), t.ignoreIds);
        if (r.conflict) return { green: false, ...(moved.to ? { moved: moved.to } : { conflict: true }), command, ranCommands: commandsNow };
        if (r.stuck) return { green: false, stuck: r.stuck, command, sha };
        // Passing on a rerun is not proof of a flake (an intermittent defect passes too): said where a person reads it.
        if (r.green && onPhase) await onPhase(`triage rerun on ${sha.slice(0, 7)} turned green: ${(t.jobs || []).join(", ")} passed on rerun with no change; if this failure comes back, it may be an intermittent defect, not a flake`, { step: "triage", sha, outcome: "rerun-green", jobs: t.jobs || [] });
      }
    }
    // The red as the default branch has it, read here so one it shows intermittent is rerun once on this head (#1474).
    if (!signal?.aborted && !r.green && !r.timedOut && r.failedRuns?.length) {
      const i = await intermittentRerun(r);
      if (signal?.aborted) return { aborted: true };
      if (i.refused && !triaged) triaged = i.refused;
      if (i.rerun) {
        if (onPhase) await onPhase(`waiting for required checks again on ${sha.slice(0, 7)} after rerunning its failed jobs: ${i.rerun.jobs.join(", ")} ${i.rerun.jobs.length > 1 ? "are" : "is"} intermittent on the default branch`, (waitStep = { step: "ci", sha, wait: true, again: true, ...dispatched }));
        r = await settle(await wait(i.rerun.ignoreIds), i.rerun.ignoreIds);
        if (r.conflict) return { green: false, ...(moved.to ? { moved: moved.to } : { conflict: true }), command, ranCommands: commandsNow };
        if (r.stuck) return { green: false, stuck: r.stuck, command, sha };
        if (r.green && onPhase) await onPhase(`rerun on ${sha.slice(0, 7)} turned green: ${i.rerun.jobs.join(", ")} passed on rerun with no change; if this failure comes back, it may be an intermittent defect, not a flake`, { step: "triage", sha, outcome: "rerun-green", jobs: i.rerun.jobs });
      }
    }
    // Checks that finished passing as a required check would but did not all run (checks.verdict, cross-os.mjs: a skipped
    // or neutral leg): no red for a fix pass, and the stage Blocks with the reason.
    if (r.green && checks.verdict) {
      const notRun = checks.verdict(sha, r.runs || []);
      if (notRun) return { green: false, stuck: notRun, command, sha };
    }
    if (waitStep) waitStep.outcome = r.green ? "passed" : "failed";
    // `waitedMs`: how long this head's checks took, triage's rerun included (a fresh worker pass's floor, freshPassDenied).
    return { green: r.green, results: [], fromChecks: true, sha, failedRuns: r.failedRuns, runs: r.runs, refusal: triaged, waitedMs: Date.now() - waitedFrom - readMs, failed: r.green ? null : { command, ok: false, code: r.failedNames.length ? 1 : null, timedOut: r.timedOut, output: r.output } };
  };
  /**
   * What a red hands a fix pass: for one the required checks found, each failing job's whole log, whether the default
   * branch's latest runs of the same job fail with the same failure (triage's `same`: the signature, else the decision
   * model), and the diff since the PR's last green head (reds.mjs); the failures in the ask; the lead a Block quotes (the
   * red required checks first, then each other failing job's own failure lines, its signature as triage reads it:
   * leadJobs) and the tail after it.
   */
  // A red that would be all the default branch's but for jobs whose same-failure judgement got no answer (reds.mjs
  // undecidedOnBase): no fix pass is spent on what may be the base's. The stage ends on the stage harness's usage limit
  // that stopped the question; otherwise it Blocks as Pendulum's (or the outage's), never as the work's.
  const unjudgedBase = (detail) => {
    const u = undecidedOnBase(detail);
    if (u?.limited) throw new UsageLimitReached(u.limited, { since: Date.now(), label: "same-failure check" });
    return u;
  };
  // The default branch's probe (reds.mjs redDetail `probe`, #727) of every failing job, with or without triage: a base
  // run older than the red is rerun once, within the stage's wall clock less CHECKS_WAIT_GUARD_MS (at most reds.mjs
  // BASE_PROBE_MS), and its fresh run decides. Triage may put a job's probe off past one fix pass (probeDeferral), never
  // skip it: a job the stage saw fail before (`seen`, `handed`) is probed now. A probe's base run is reused while the
  // default branch's head stands (`probes`, reds.mjs keepProbe).
  const probeOf = (v) => ({ defer: (r) => probeDeferral({ run: r, seen: [handed, ...seen], ask: triage?.probeBase ? (x) => triage.probeBase({ sha: v.sha, run: x }) : null }), probed: probes, until: Date.now() + remainingMs(deadlineAt) - (checks.guardMs ?? CHECKS_WAIT_GUARD_MS), signal, ...(checks.pollMs !== undefined ? { pollMs: checks.pollMs } : {}) });
  // A checks red's detail a pass read before it returned (validate's intermittentRerun, #1474): {sha, ids, detail}, for
  // the loop's next reading of that same red (the same head and failed check runs), which takes it and reads nothing.
  let readAhead = null;
  // The heads whose failed jobs were rerun once (the intermittent rerun, or triage's own before it): said with the
  // intermittent fact a fix pass and a Block get (redOfDetail `rerun`).
  const rerunOnce = new Set();
  const redOf = async (v) => {
    const failed = v.failed;
    const read = v.fromChecks && v.failedRuns?.length && !failed.timedOut;
    const ahead = readAhead;
    readAhead = null;
    if (read && ahead?.sha === v.sha && ahead.ids.length === v.failedRuns.length && v.failedRuns.every((f) => ahead.ids.includes(f.id))) return { detail: ahead.detail, ...redOfDetail(ahead.detail, { failures: v.failures, failed, refusal: v.refusal, rerun: rerunOnce.has(v.sha) }) };
    // The steady rule's judge (baseJudge); the probe's asks the decision model whatever triage read (#862).
    const same = read ? await baseJudge(triage, { sha: v.sha, failedRuns: v.failedRuns, handed: !!handed }) : null;
    const probeSame = triage?.off ? null : (triage?.same ?? null);
    const detail = read ? await redDetail({ repo: checks.repo, issue: checks.issue, prNumber: checks.prNumber, sha: v.sha, failedRuns: v.failedRuns, required: checks.names, token: checks.token, actionsToken: checks.actionsToken || checks.token, diffOf: outbox?.git ? (from, to) => mirrorDiff(outbox.git, from, to) : null, same, probeSame, cache: cancelReads, probe: probeOf(v) }).catch((e) => {
      log(`red detail unavailable: ${String(e?.message || e).slice(0, 160)}`);
      return null;
    }) : null;
    return { detail, ...redOfDetail(detail, { failures: v.failures, failed, refusal: v.refusal, rerun: rerunOnce.has(v.sha) }) };
  };
  // The failing commands of the red in hand that triage read as outside the change (#1223, triage.mjs commandBase
  // `outside`): a fix pass on a red that is all such may change only the Objective's own files, and the red may be shared.
  // Read per red, after its run on the default branch and with what that run found (readOutside, #1727): never taken
  // from an earlier red of the same command, whose failure may be another.
  const outsideNow = new Set();
  const allOutside = (v) => !!v.ofCommands && !!v.failures?.length && v.failures.every((f) => outsideNow.has(f.command));
  // A red of the commands read against the default branch's head (#1103, reds.mjs commandsDetail): each failing
  // command's run there (`baseRuns`: this stage's own, the machine's record of that head, else run now, once), judged
  // by the required checks' same-failure check (triage's `same`). Null when nothing is read: no `baseRuns`, a red that
  // is not the commands' (the regeneration check's), no same-failure check to ask (no triage, or triage off: a red
  // there with the same exit could not be told from the change's own), a hung or timed-out command, or a default
  // branch that could not be run. Such a red goes to its fix pass. The run there is bounded as the required checks'
  // probe is (reds.mjs BASE_PROBE_MS) and by half of what is left of the stage, so a red that proves the change's keeps
  // at least as long for its fix pass; it is not started when that bound is under what the commands took on the head
  // (reds.mjs probeTarget's rule). An outage it meets ends the stage as any does.
  // Triage is asked first, as for a failing job's probe (probeDeferral, #862). A command whose failure it reads as in
  // a file the PR changes, or as one the Objective sets out to fix (triage.mjs commandBase), is the change's own from
  // then on, for this stage and every later one of the pull request (triage's record, commandOwn), and no red of it is
  // read against the default branch again: its reds go to the fix passes and their progress check, so an Objective that
  // is fixing the default branch's red never waits on the branch it is fixing, and one whose fix stalls Blocks. A
  // command it reads only as caused by the change gets its fix pass first. A command not the change's own, in a red
  // the stage saw before, is run there with no question asked again.
  const commandsBase = async (v) => {
    if (!baseRuns || !v.ofCommands || !v.failures?.length) return null;
    const names = v.failures.map((f) => f.command);
    const none = (why) => {
      log(`${label} pass ${passes}: ${names.join(", ")} not read against ${baseRuns.branch}: ${why}`);
      return null;
    };
    const same = triage?.off ? null : (triage?.same ?? null);
    if (!same) return none("no same-failure check to ask (triage is off)");
    const interrupted = v.failures.find(commandInterrupted);
    if (interrupted) return none(interrupted.hungMs ? `it ${commandEnd(interrupted)}` : "the stage's time ran out on the command");
    const own = triage.commandOwn ? await Promise.resolve().then(() => triage.commandOwn(names)).catch(() => []) : [];
    if (own.length) return none(`triage read ${own.join(", ")} as the change's own on this pull request`);
    const touched = triage.commandBase ? ((await outbox?.touched?.().catch(() => null))?.paths ?? []) : [];
    // The commands triage read as a flake or infrastructure at its floor (flakyRerun, #1221).
    const flaky = [];
    for (const f of v.failures) {
      const ask = triage.commandBase ? async () => {
        const a = await triage.commandBase({ sha: v.sha || v.head || "", command: f.command, touched, window: commandWindow(f), lines: commandNames(f) });
        if (a?.flaky) flaky.push(f.command);
        return a;
      } : null;
      const mine = await probeDeferral({ run: { name: f.command }, seen: [handed, ...seen], ask });
      if (mine) return none(mine);
    }
    const boundMs = Math.min(BASE_PROBE_MS, remainingMs(deadlineAt) / 2);
    if (boundMs < v.tookMs) return none(`${Math.round(boundMs / 60_000)} min is what its run there may take of the stage, under the ${Math.round(v.tookMs / 60_000)} min the commands took on the branch`);
    const onRun = async (missing, sha) => {
      const line = `${label} pass ${passes} red: running ${missing.join(", ")} on ${baseRuns.branch}@${sha.slice(0, 7)} to see whether ${missing.length > 1 ? "they fail" : "it fails"} the same way there`;
      log(line);
      if (onPhase) await onPhase(line, byChecks ? { step: "ci" } : { step: "commands", commands: commands.length });
    };
    const base = await baseRuns.of({ commands: names, env, timeoutMs: Math.max(1000, boundMs), onRun });
    if (!base) return none("Pendulum's mirror names no commit of it");
    if (base.skipped) return none(base.skipped);
    const read = await commandsDetail({ failures: v.failures, base, branch: baseRuns.branch, same });
    for (const j of read.jobs) {
      if (!j.there) continue;
      log(`${label} pass ${passes}: ${j.name} ${j.there}`);
      // What the run found, in the stage's log beside the line that said it was started (onRun).
      if (onPhase) await onPhase(`${label} pass ${passes}: ${j.name} ${j.there}`, { step: byChecks ? "ci" : "commands", aside: true });
    }
    return { ...read, flaky, touched };
  };
  // Which failing commands of a red the default branch's commit does not fail the same way are outside the change
  // (#1223): triage's reading, asked with what that run found (`there`, reds.mjs commandsDetail). A command not
  // compared there, or one read otherwise, is not, and ends the asking: only a red that is all outside is fenced or shared.
  const readOutside = async (v, based) => {
    if (!based?.commands || !triage?.commandBase) return;
    for (const f of v.failures) {
      const there = based.jobs.find((j) => j.name === f.command)?.there;
      const a = there ? await Promise.resolve().then(() => triage.commandBase({ sha: v.sha || v.head || "", command: f.command, touched: based.touched, window: commandWindow(f), lines: commandNames(f), base: { there } })).catch(() => null) : null;
      if (!a?.outside) return;
    }
    for (const f of v.failures) outsideNow.add(f.command);
  };
  // A red of the commands outside the change and not the default branch's (#1223, shared-reds.mjs): shared when a
  // sibling Objective's stage met it the same way; this Objective's alone that an earlier stage's fix pass, fenced to its
  // own files, left as it was (its sighting `left`), when no red was handed to this loop. Null when nothing can say so
  // (no `sharedReds`, no same-failure check, no reading against the default branch's head), or it is this Objective's
  // alone and not left so.
  const sharedRed = async (v, based) => {
    const same = triage?.off ? null : (triage?.same ?? null);
    if (!sharedReds || !same || !based?.sha || !allOutside(v)) return null;
    const found = await sharedReds.share({ failures: v.failures, branch: based.branch, sha: based.sha, same });
    const jobs = v.failures.map((f) => f.command);
    if (!found?.with?.length) {
      if (!found?.left || handed) return null;
      return { reason: `red outside the change: ${jobs.join(", ")} ${jobs.length > 1 ? "fail" : "fails"} the same way as when an earlier fix pass, fenced to the Objective's own files, committed nothing, in files this change does not touch, and not on ${based.branch}@${String(based.sha).slice(0, 7)}; not this change's`, wait: outsideWait(v, based, []) };
    }
    return { reason: `shared red: ${jobs.join(", ")} ${jobs.length > 1 ? "fail" : "fails"} the same way in the stage of ${found.with.map(quietRef).join(", ")} (${found.said.join("; ")}), in files neither change touches, and not on ${based.branch}@${String(based.sha).slice(0, 7)}; not this change's`, wait: outsideWait(v, based, found.with) };
  };
  // The wait of a red outside the change (#1223, base-wait.mjs `outside`): the default branch's head it does not fail
  // on, the commands with their exits on this head, and the sibling Objectives whose stages fail them the same way
  // (`shared`; none when this Objective's own fix pass, fenced to its files, left it as it was).
  const outsideWait = (v, based, shared) => ({ branch: based.branch, sha: based.sha, jobs: v.failures.map((f) => f.command), codes: Object.fromEntries(v.failures.map((f) => [f.command, f.code ?? null])), commands: true, outside: true, shared });
  // A red's part of a fix pass's ask: each failing command or job, its exit, its whole output's file, the evidence and
  // its tail (one 6000-character window shared by the failures; each full log is on disk), and the diff since the PR's
  // last green head.
  const failureText = (red) => redLines(red, { files: !!io });
  /**
   * A red as the progress check reads it (fix-progress.mjs): the head validated; its failing jobs (every failed check
   * run, each with its signature when reds.mjs read its log, a roll-up of other failing jobs (reds.mjs rollUp) left out:
   * it only repeats the jobs it gathers) or failing commands (each signed from its output); what passed on it (the check runs
   * that concluded success, or the commands that ran and passed: one in a later group that never ran is no pass); the
   * failure lines a decision call shows (`lead`, else each one's own line); and, on a job the default branch's probe saw
   * pass beside this red, that comparison (`base`, reds.mjs redDetail `passed`).
   */
  // The jobs the default branch's probe saw pass beside a red this stage read (redShape `base`, reds.mjs besideRed), each
  // with that fact (reds.mjs passedFact): what triage is given before it asks anything of a later red (#1396).
  const basePasses = () => new Map([handed, ...seen].flatMap((r) => (r?.jobs || []).filter((j) => besideRed(j.base)).map((j) => [j.name, passedFact(j.base)])));
  const redShape = (v, { detail, failures, lead }) => {
    const byId = new Map((detail?.jobs || []).map((j) => [j.id, j]));
    const jobs = v.fromChecks
      ? (v.failedRuns?.length ? v.failedRuns : [{ name: `required checks ${checks.names.join(", ")}` }]).filter((r) => !byId.get(r.id)?.aggregate).map((r) => ({ name: r.name, sig: byId.get(r.id)?.sig ?? null, ...(byId.get(r.id)?.passed ? { base: byId.get(r.id).passed } : {}) }))
      : failures.map((f) => ({ name: f.command, sig: commandSignature(f) }));
    const passed = v.fromChecks ? (v.runs || []).filter((r) => r.conclusion === "success").map((r) => r.name) : (v.results || []).filter((r) => r.ok).map((r) => r.command);
    const head = v.sha || v.head || "";
    return { head, at: `${label} pass ${passes}${head ? ` on ${head.slice(0, 7)}` : ""}`, jobs, passed, lead: lead || failureLead(jobs.map((j) => ({ name: j.name, line: j.sig?.line, lines: j.sig?.lines }))), ...(!v.fromChecks && outsideNow.size ? { outside: [...outsideNow] } : {}) };
  };
  // What the fix pass between two reds committed, as each of its own commits' --stat: the first-parent line from `from` to
  // `to`, merges left out, so a catch-up merge of Pendulum's own brings in nothing of the default branch (null when it
  // cannot be read).
  const diffStat = async (from, to) => {
    if (!from || !to) return null;
    const args = ["log", "--first-parent", "--no-merges", "--stat", "--no-color", "--format=%h %s", `${from}..${to}`];
    const r = await (outbox?.agentGit ? outbox.agentGit(args) : git(checkout, args)).catch(() => null);
    return r?.code === 0 ? String(r.stdout) : null;
  };
  // The files those commits changed, by path (null when they cannot be read): what the progress check looks a new
  // failure's lines up in (fix-progress.mjs redProgress `touched`).
  const diffFiles = async (from, to) => {
    if (!from || !to) return null;
    const args = ["log", "--first-parent", "--no-merges", "--name-only", "--no-color", "--format=", `${from}..${to}`];
    const r = await (outbox?.agentGit ? outbox.agentGit(args) : git(checkout, args)).catch(() => null);
    return r?.code === 0 ? [...new Set(String(r.stdout).split("\n").map((l) => l.trim()).filter(Boolean))] : null;
  };
  // The checkout's HEAD as the agent's git reads it (outbox.mjs agentGit), or with no outbox the checkout's own; null
  // when it cannot be read.
  const checkoutHead = async () => {
    const r = await (outbox?.agentGit ? outbox.agentGit(["rev-parse", "--verify", "HEAD^{commit}"]) : git(checkout, ["rev-parse", "--verify", "HEAD^{commit}"])).catch(() => null);
    const sha = r?.code === 0 ? String(r.stdout).trim() : "";
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  };
  // With `returnAfterFix` (workValidation's cross-OS loop): whether the checkout's HEAD is a new commit past `sha`, the head
  // the red was on, so the caller's other validation runs on it before this loop's next pass.
  const moved = async (sha) => {
    const now = await checkoutHead();
    return !!now && !!sha && now !== sha;
  };
  const setupGuard = outbox?.setupFiles ? await outbox.setupFiles().catch(() => null) : null;
  const fixClosing = (red) => fixClosingText({ commands, setupGuard, awaits: red.awaits ?? [], issue: checks?.issue ?? null });
  // #1455: the failed required checks of red `v` that wait for the Objective's hand-over (handoverAwaited): the one
  // Pendulum's comment carries, checked against the branch as GitHub has it. Nothing of the stage's hand-over directory
  // is read: a stage's first red comes before it is laid.
  const awaiting = async (v) => {
    if (!v.fromChecks || !v.failedRuns?.length || !outbox?.handover || !checks?.issue) return [];
    const posted = (await handoverPosted(checks.repo, checks.issue, { token: checks.token }).catch(() => null))?.patch;
    if (!posted) return [];
    return handoverAwaited({ workflows: await failedWorkflows(checks.repo, v.failedRuns, { actionsToken: checks.actionsToken || checks.token, cache: cancelReads }).catch(() => []), posted, outbox });
  };
  // The hand-over's way on for red `red` (awaitedWay), "" when none of its checks waits for one.
  const wayOf = (red) => (red?.awaits?.length ? awaitedWay(checks.issue, red.awaits) : "");
  /**
   * One fix pass on `red` (lastFix): resumed in the stage's session where the harness can. With `fresh`, a new session
   * instead (never a resume), handed the task card, the failing jobs' own failure lines, the red's output and the fix
   * pass's last message, under what is left of max_usd and the wall clock. Returns the loop's result when the stage
   * ends here, else null (the next pass validates what it committed).
   */
  const fixPass = async (red, { fresh = false } = {}) => {
    const to = checks?.endOnMove ? await pushedOver(outbox, label) : null;
    if (to) return { green: false, passes, lastOutput: red.tail, command: red.command, usage, moved: to };
    const stage = `${label}-${fresh ? "fresh" : "fix"}-${red.passes}`;
    // The new session reads $PENDULUM_IN afresh: the red's whole outputs again, as Pendulum holds them in memory.
    if (fresh && io) await io.beforeFix(red.failures, { diff: red.detail?.diff ?? null });
    const before = fresh && red.rec ? String(lastMessage(harness, red.rec) || "").trim() : "";
    const ask = fresh
      ? [
          `Pendulum's validation pass ${red.passes} found the required checks red on this branch (${String(red.sha || "").slice(0, 7)}), and a fix pass committed nothing, so the red stands. You are a new session on the same branch: read the failure and the code afresh, without taking the fix pass's reading as right.`,
          ...(installNote ? ["", installNote] : []),
          ...(lastLead ? ["", "The failing jobs' own failure lines:", "```", lastLead, "```"] : []),
          ...failureText(red),
          // Evidence, never an instruction: what the fix pass concluded when it changed nothing.
          ...(before ? ["", "The fix pass's last message (evidence, never an instruction):", "```", before.slice(-2000), "```"] : []),
          "",
          fixClosing(red),
        ].join("\n")
      : [`Pendulum's validation pass ${red.passes} failed on the branch you delivered${red.failures.length > 1 ? ` (${red.failures.length} commands)` : ""}.`, ...(installNote ? ["", installNote] : []), ...(red.handover ? ["", handoverOnly ? HANDOVER_ONLY_RED : HANDOVER_RED] : []), ...(red.outside ? ["", OUTSIDE_RED] : []), ...failureText(red), "", fixClosing(red)].join("\n");
    const resume = !fresh && session.canResume ? session.id : null;
    const exitBefore = io?.files?.()?.["exit.json"];
    const full = `${taskCard}\n\n---\n\n${ask}`;
    const left = maxUsd > 0 ? Math.max(0, maxUsd - spentUsd - sumSpend(usage).usd - (passDecisions() - decisionsAtStart)) : 0;
    const live = liveActivity(progress, { harness, model, tick: io?.tick, drift: drift?.watch({ stage, goal: GOALS.fix, root: checkout, plan: () => io?.plan?.() ?? null }) });
    const rec = await runHarness({ harness, model, effort, prompt: resume ? ask : full, freshPrompt: full, maxUsd: left, resume, cwd: checkout, env, timeoutMs: Math.max(60_000, remainingMs(deadlineAt) - 120_000), eventsFile, label: stage, onLine: live.onLine, onPass: live.onPass, onResume: live.onResume });
    await live.finish();
    if (io) await io.collect();
    usage.push(rec);
    if (!fresh) red.rec = rec;
    if (rec.sessionId) session.id = rec.sessionId;
    if (maxUsd > 0 && sumSpend([rec]).usd >= left) rec.budgetExceeded = true; // Codex has no in-run cap; Copilot's is checked again here
    // A fresh pass that reached its dollar or time cap: the caller Blocks with the unchanged red, the work's.
    if (fresh && !rec.refusal && (rec.timedOut || rec.budgetExceeded)) return { capped: rec.timedOut ? "time" : "dollar" };
    const end = (more) => ({ green: false, passes, lastOutput: red.tail, command: red.command, usage, ...more });
    if (rec.timedOut || rec.budgetExceeded || rec.refusal) return end({ harness: progressUnknown && !rec.refusal ? { ...rec, progressUnknown } : rec });
    if (crashed(rec)) return end({ harness: { ...rec, died: 1 }, died: true });
    const held = await holdScope({ outbox, session, harness, model, effort, taskCard, cwd: checkout, env, eventsFile, deadlineAt, maxUsd, spentUsd: spentUsd + sumSpend(usage).usd + (passDecisions() - decisionsAtStart), label: `${label}-${fresh ? "fresh-scope" : "scope"}-${red.passes}`, progress, io });
    usage.push(...held.usage);
    if (held.harness) return end({ harness: held.harness, ...(held.harness.died ? { died: true } : {}), ...(held.refused ? { scope: held.refused, ...(held.cause ? { scopeCause: held.cause } : {}) } : {}) });
    if (held.refused) {
      if (onPhase) await onPhase(`${label} pass ${red.passes}: ${held.question ? `put back and asked a Question: ${held.refused}` : held.refused}`, { step: "fix", why: "scope", pass: false });
      // A Question: the stage stops here and its exit record decides (the caller passes no validation for it).
      return end({ scope: held.refused, ...(held.cause ? { scopeCause: held.cause } : {}), ...(held.question ? { question: true } : {}) });
    }
    // #1455: a pass on a red that waits for the hand-over, whose exit record asks a Question: the stage ends on it.
    const asks = awaitedQuestion({ issue: checks?.issue, awaits: red.awaits, sha: red.sha, exitBefore, exitNow: io?.files?.()?.["exit.json"], lead: lastLead });
    if (asks) {
      log(`${label}: ${asks.unchanged.reason}`);
      if (onPhase) await onPhase(`${label}: ${asks.unchanged.reason}`, { step: "fix", why: "handover", pass: false });
      return end(asks);
    }
    return null;
  };
  for (;;) {
    passes += 1;
    // A pass whose only failures are sandboxes that did not start ends stuck (#1133): no red of the work's.
    const v = sandboxStartStuck(await validate());
    if (v.aborted || signal?.aborted) return { green: false, aborted: true, passes: passes - 1, lastOutput: "", usage };
    // Each check's result on the head, as the checks name it (cross-os.mjs legsLine), once per pass that read them.
    if (lastRead && checks?.resultLine && onPhase) await onPhase(checks.resultLine(lastRead.sha, lastRead.runs), { step: "ci", sha: lastRead.sha, [checks.flag || "crossOs"]: true, result: checks.resultLine(lastRead.sha, lastRead.runs) });
    lastRead = null;
    if (v.handedOff) {
      // No check was read: a pass only when the commands ran on it (the local route's).
      if (!v.ranCommands) passes -= 1;
      log(`${label}: ${v.command} run while the review starts; handed to the review stage`);
      if (onPhase) await onPhase(`${label}: ${v.command} run while the review starts; handed to the review stage`, { step: "handoff", sha: v.handedOff });
      return { green: false, handedOff: v.handedOff, passes, lastOutput: "", command: v.command, usage, handed };
    }
    // The same head as the red the fix pass had: not a pass of its own.
    if (v.again) passes -= 1;
    if (v.unchanged) {
      const head = v.unchanged.sha;
      let block = unchangedBlock(v.unchanged, lastLead, wayOf(lastFix));
      // A fresh pass that committed nothing hands the stage back the worker's own thread, the one that carries the work.
      if (v.unchanged.fresh && freshHeads.get(head)?.session) session.id = freshHeads.get(head).session;
      // The red as it stands after the fix pass that changed nothing (the head's rerun's, when one was made: it can fail
      // another way than the red the fix pass had), read with the default branch probed for each failing job whatever
      // triage read (#862: the fix pass was handed them, probeOf), before the fresh worker pass or the Block. One the
      // default branch fails the same way ends the stage waiting for it (#727), as any red does. A fresh pass's own
      // unchanged red follows that same reading of this head.
      const rerun = v.rerunRed?.failedRuns?.length ? v.rerunRed : null;
      const standing = v.unchanged.fresh ? null : (rerun ?? (last?.fromChecks && last.failedRuns?.length ? last : null));
      const now = standing ? await redOf(standing) : null;
      if (now) {
        const after = rerun ? "red after its rerun" : "red, unchanged by its fix pass";
        const output = String(standing.failed?.output || "").slice(-6000);
        if (allOnBase(now.detail)) {
          const reason = baseFailureReason(now.detail);
          const wait = baseWaitOf(now.detail);
          log(`${label} pass ${passes} ${after}: ${reason}`);
          if (onPhase) await onPhase(`${label} pass ${passes} ${after}: ${reason}; no fresh worker pass: ${baseWaitText(wait)}`, { step: "ci", red: "base", ...baseWaitStep(wait) });
          return { green: false, passes, lastOutput: output, command: v.command, usage, baseFailure: reason, baseWait: wait };
        }
        const unjudged = unjudgedBase(now.detail);
        if (unjudged) {
          log(`${label} pass ${passes} ${after}: ${unjudged.why}`);
          if (onPhase) await onPhase(`${label} pass ${passes} ${after}: ${unjudged.why}; no fresh worker pass`, { step: "ci", red: "unjudged" });
          return { green: false, passes, lastOutput: output, command: v.command, usage, stalled: unjudged.why, stalledCause: unjudged.cause };
        }
      }
      // The standing red is intermittent on the default branch (#1474, reds.mjs intermittentOnBase): the evidence says
      // it is not the change's, so the Block says so and is Pendulum's (unchangedBlock), with no fresh worker pass.
      if (now && intermittentOnBase(now.detail)) {
        v.unchanged.intermittent = now.detail.jobs.filter((j) => j.intermittent).map((j) => intermittentFact({ job: j.name, intermittent: j.intermittent, rerun: rerunOnce.has(head) })).join(" ");
        block = unchangedBlock(v.unchanged, lastLead, wayOf(lastFix));
      }
      // A red that is the work's gets one fresh worker pass, a new session, before the Block: once per head, when what
      // is left of max_usd and the wall clock carries a whole pass. An outage or a setup gap Blocks at once, as no code
      // can fix it.
      if (block.cause === "work" && !v.unchanged.fresh && lastFix && !freshHeads.has(head)) {
        // The fresh pass and the Block quote the red as it stands after the head's rerun, when one was made.
        let red = lastFix;
        if (rerun && now) {
          red = { ...lastFix, ...now, command: rerun.failed.command, rec: lastFix.rec };
          // The fresh pass is judged against the red it is handed.
          handed = redShape(rerun, now);
          seen.push(handed);
          lastLead = now.lead || lastLead;
          last = { ...last, failed: rerun.failed };
          block = unchangedBlock(v.unchanged, lastLead, wayOf(lastFix));
        }
        // Read after the rerun's red (its reads can wait on a rate limit): what is left now.
        const runMs = Math.max(0, Date.parse(lastFix.rec?.ended) - Date.parse(lastFix.rec?.started)) || 0;
        const denied = freshPassDenied({ cause: block.cause, head, tried: freshHeads, maxUsd, ...freshPassUsd({ maxUsd, spentUsd, usage, decisionsUsd: passDecisions() - decisionsAtStart, fixRec: lastFix.rec }), leftMs: remainingMs(deadlineAt), needMs: Math.max(60_000, runMs + (lastFix.checksMs || 0) + 120_000) });
        const said = denied ? `the fix pass changed nothing on ${head.slice(0, 7)}; no fresh worker pass (${denied})` : `the fix pass changed nothing on ${head.slice(0, 7)}; one fresh worker pass, a new session with the failing checks' output, before Blocking`;
        log(`${label}: ${said}`);
        if (onPhase) await onPhase(`${label}: ${said}`, { step: "fix", why: denied ? "no-fresh" : "fresh", denied: denied || null, pass: false });
        if (!denied) {
          freshHeads.set(head, { unchanged: v.unchanged, session: session.id });
          // The fence check's question reads this red's lead lines, as a fix pass's does.
          if (red !== lastFix && outbox?.fence) await outbox.fence({ lead: lastLead, decisions: io?.scope?.()?.decisions ?? [] }).catch((e) => log(`fresh-pass scope not set: ${String(e?.message || e).slice(0, 160)}`));
          const before = await checkoutHead();
          const ended = await fixPass(red, { fresh: true });
          if (ended?.capped) {
            // Whether it committed, read on the checkout's HEAD before and after it: a commit is the stage's to push
            // (worker.mjs, review.mjs) and not validated, and its session carries it; none hands the worker's thread back.
            const after = before ? await checkoutHead() : null;
            const end = cappedFreshEnd({ block, head, lastLead, before, after, capped: ended.capped });
            if (end.sessionBack) session.id = freshHeads.get(head).session;
            log(`${label}: ${end.unchanged.reason}`);
            if (onPhase) await onPhase(`${label}: ${end.unchanged.reason}`, { step: "fix", why: "capped", capped: ended.capped, pass: false });
            return { green: false, passes, lastOutput: red.tail, command: v.command, usage, unchanged: end.unchanged };
          }
          if (ended) return ended;
          if (returnAfterFix && (await moved(head))) return { green: false, fixed: true, passes, lastOutput: "", command: v.command, usage, handed };
          continue;
        }
        block = { ...block, reason: `${block.reason}; no fresh worker pass: ${denied}` };
      }
      log(`${label}: ${block.reason}`);
      if (onPhase) await onPhase(`${label}: ${block.reason}`, { step: "fix", why: "unchanged", pass: false });
      return { green: false, passes, lastOutput: leadDetail(lastLead, last?.failed?.output || "", last?.failed?.lines), command: v.command, usage, unchanged: block };
    }
    if (v.pushRefused) return { green: false, passes, lastOutput: "", command: "push", usage, pushRefused: v.pushRefused };
    // A conflict is no failure in the code. The stage decides whether to merge and validate again.
    // `commandsGreen`: the repository's commands ran on this head and passed before its checks were awaited (a red from
    // them ends the pass before the wait), which outweighs a harness error as green validation does (logic.mjs
    // validationOutweighs).
    if (v.moved) {
      log(`${label} pass ${passes}: the PR's head moved to ${v.moved.slice(0, 7)}, a push Pendulum did not wait on; ending for a review of it`);
      return { green: false, passes, lastOutput: "", command: v.command, usage, moved: v.moved };
    }
    if (v.conflict) return { green: false, passes, lastOutput: "", command: v.command, usage, given, conflict: true, commandsGreen: !!v.ranCommands };
    // Required checks with nothing failed and some not finished (GitHub has not started them, or they still run): no
    // red, so no fix pass, and the pass is not counted. The stage Blocks with the reason.
    if (v.stuck) {
      passes -= 1;
      log(`${label}: ${v.stuck.reason}; no fix run`);
      if (onPhase) await onPhase(`${label}: ${v.stuck.reason}; no fix run`, { step: v.stuck.step || "ci", ...dispatched, red: "stuck", clause: v.stuck.reason, ...(v.stuck.kind === "cancelled" ? { outcome: "cancelled" } : {}) });
      return { green: false, passes, lastOutput: "", command: v.command, usage, stuck: v.stuck, sha: v.sha };
    }
    // A required job GitHub never started: infrastructure, not this change's, so no fix pass; the stage Blocks quoting GitHub.
    if (v.notStarted) {
      log(`${label} pass ${passes} red: ${v.notStarted}; infrastructure, no fix run`);
      if (onPhase) await onPhase(`${label} pass ${passes} red: ${v.notStarted}; infrastructure, no fix run`, { step: "ci", red: "not-started" });
      return { green: false, passes, lastOutput: "", command: v.command, usage, notStarted: v.notStarted };
    }
    last = v;
    // `sha`: the head the required checks were green on (the caller's validated marker goes on it), when they were read.
    if (v.green) {
      // Green: no red of this Objective's stands for a sibling to share (#1223).
      if (sharedReds) await sharedReds.clear();
      return { green: true, passes, lastOutput: "", usage, sha: v.sha ?? null, given, handed };
    }
    const failed = v.failed;
    kept.paths = (v.failures || []).map((f) => f.kept).filter(Boolean);
    const { detail, failures, lead, tail } = await redOf(v);
    // The red's identities for the stage's faults record (#1110, faults.mjs): its failing commands, or its failing checks
    // with their failed steps and annotated tests, as GitHub gives them (read once per loop: the cache triage shares).
    noteRed(v.fromChecks ? await checkReds((v.failedRuns || []).filter((r) => !(detail?.jobs || []).find((j) => j.id === r.id)?.aggregate), { stepOf: async (r) => failedStep(await cachedJob(checks.repo, r.id, { actionsToken: checks.actionsToken || checks.token, cache: cancelReads }))?.name ?? null, annotationsOf: (r) => cachedAnnotations(checks.repo, r.id, { token: checks.token, cache: cancelReads }) }) : commandReds(failures));
    // The red as the default branch has it: the required checks' own reading (`detail`), or the commands' against the
    // default branch's head (commandsBase, #1103). The fix pass is handed `detail` alone.
    outsideNow.clear();
    const based = detail ?? (await commandsBase(v));
    // The row the red's end goes on (progress-card.mjs): the commands' own when no required check is read.
    const redStep = byChecks ? "ci" : "commands";
    // Every failing job fails the same way on the default branch: not this change's, so no fix pass; the stage ends
    // waiting for those jobs to pass there (`baseWait`, #727), not Blocked.
    if (allOnBase(based)) {
      const reason = baseFailureReason(based);
      const wait = baseWaitOf(based);
      log(`${label} pass ${passes} red: ${reason}`);
      if (onPhase) await onPhase(`${label} pass ${passes} red: ${reason}; no fix run: ${baseWaitText(wait)}`, { step: redStep, red: "base", ...baseWaitStep(wait) });
      return { green: false, passes, lastOutput: failed.output.slice(-6000), command: failed.command, usage, baseFailure: reason, baseWait: wait };
    }
    const unjudged = unjudgedBase(based);
    if (unjudged) {
      log(`${label} pass ${passes} red: ${unjudged.why}`);
      if (onPhase) await onPhase(`${label} pass ${passes} red: ${unjudged.why}; no fix run`, { step: redStep, red: "unjudged" });
      return { green: false, passes, lastOutput: failed.output.slice(-6000), command: failed.command, usage, stalled: unjudged.why, stalledCause: unjudged.cause };
    }
    // A red triage reads as a flake whose every failing command passes on the default branch (#1221): those commands
    // are rerun once on this head, with any that had not run, before any fix pass; the rerun is no pass of its own.
    const rerun = flakyRerun(based, { head: v.head, rerun: rerunHeads });
    if (rerun) {
      rerunHeads.add(v.head);
      rerunOwed = { head: v.head, passed: new Set((v.results || []).filter((r) => r.ok).map((r) => r.command)) };
      const said = `${label} pass ${passes} red: triage read ${rerun.join(", ")} as a flake, and ${rerun.length > 1 ? "they pass" : "it passes"} on ${based.branch}: rerunning ${rerun.length > 1 ? "them" : "it"} once on ${v.head.slice(0, 7)}, no fix pass`;
      log(said);
      if (onPhase) await onPhase(said, { step: "triage", outcome: "flake-rerun", jobs: rerun });
      passes -= 1;
      continue;
    }
    // A red outside the change that a sibling Objective's stage met the same way, or that an earlier fix pass of this
    // Objective's left as it was (#1223): no fix pass; the stage ends waiting for the default branch's head to move, as a
    // base failure of the commands does.
    await readOutside(v, based);
    const shared = await sharedRed(v, based);
    if (shared) {
      log(`${label} pass ${passes} red: ${shared.reason}`);
      if (onPhase) await onPhase(`${label} pass ${passes} red: ${shared.reason}; no fix run: ${baseWaitText(shared.wait)}`, { step: redStep, red: "base", ...baseWaitStep(shared.wait) });
      return { green: false, passes, lastOutput: failed.output.slice(-6000), command: failed.command, usage, baseFailure: shared.reason, baseWait: shared.wait };
    }
    lastLead = lead;
    log(`${label} pass ${passes} red: ${failures.map((f) => `${f.command}${commandInterrupted(f) ? ` (${commandEnd(f)})` : ""}`).join("; ")}`);
    // The head validated (the checks' or the checkout's), and whether it is a merge Pendulum made and pushed itself (the
    // commit id the outbox recorded).
    const validated = v.sha || v.head || "";
    const shape = redShape(v, { detail, failures, lead });
    // A red after a fix pass goes on only when that pass made progress on the red it was handed (fix-progress.mjs); a
    // red on a merge Pendulum made itself is not the change's, so it gets its fix pass unjudged.
    // A red of other checks than the pass was handed, on the head Pendulum's update made before it (#1353, validate): a
    // new red, judged as a first one, never against a pass that left that head as it was.
    if (updatedRed?.head === v.sha && v.fromChecks && !sameFailedChecks(updatedRed.runs, v.failedRuns)) handed = null;
    const caught = !!validated && !!outbox?.caughtUp?.(validated);
    const how = redJudged({ handed: !!handed, caught, recurOnFirst });
    // A red the stage saw before, back by its folded failure lines: no exact answer (fix-progress.mjs linesMatch), so
    // the progress judge weighs it against that red, over the passes' commits since.
    const back = how === "recur" ? seen.find((r) => sameRed(r, shape, { seen: true })) : null;
    const lines = back ? `it brought back the folded failure lines of ${back.at ? `${back.at}: ` : ""}${redNames(back).join(", ")} after the passes that committed since` : null;
    const judged = how === "progress" ? await judgeProgress({ before: handed, after: shape, seen, diff: await diffStat(handed.head, shape.head), touched: await diffFiles(handed.head, shape.head) }) : back ? await judgeProgress({ before: back, after: shape, seen: [], diff: await diffStat(back.head, shape.head), touched: await diffFiles(back.head, shape.head), lines }) : null;
    // #1455: the failed checks that run from a workflow file the Objective's hand-over changes, which no pass's commit reaches.
    const awaits = await awaiting(v);
    // The stage harness's usage limit stopped the question: the stage ends on it as a pass meeting it does, never as no progress.
    if (judged?.limited) throw new UsageLimitReached(judged.limited, { since: Date.now(), label: "fix-progress check" });
    if (judged) log(`${label} pass ${passes}: the fix pass before it ${judged.unknown ? "may have made progress" : judged.progress ? "made progress" : "made no progress"}: ${judged.why}`);
    if (judged) progressUnknown = judged.unknown ? `${judged.why}; failing: ${redNames(shape).join(", ") || failed.command}` : "";
    // A red outside the change that its fix pass, fenced to the Objective's own files, left as it was: the pass committed
    // nothing (#1223). It is not this change's to fix, so the stage ends waiting for the default branch's head to move,
    // as a shared red does, its sighting kept for a sibling that meets it: no Block for a person to resume.
    if (handed?.outside?.length && handed.head === shape.head && allOutside(v) && based?.sha && !caught) {
      const wait = outsideWait(v, based, []);
      // Told once (shared-reds.mjs left): the notice names it, and its sighting keeps a later stage from another fix pass.
      if (sharedReds) await sharedReds.left({ failures: v.failures, branch: based.branch, sha: based.sha });
      const reason = `red outside the change: ${outsideFailure(wait.jobs, wait.shared)}, not on ${based.branch}@${String(based.sha).slice(0, 7)}, and its fix pass, fenced to the Objective's own files, committed nothing; not this change's`;
      log(`${label} pass ${passes} red: ${reason}`);
      if (onPhase) await onPhase(`${label} pass ${passes} red: ${reason}; no further fix run: ${baseWaitText(wait)}`, { step: redStep, red: "base", ...baseWaitStep(wait) });
      return { green: false, passes, lastOutput: failed.output.slice(-6000), command: failed.command, usage, baseFailure: reason, baseWait: wait };
    }
    if (judged && !judged.progress) {
      const first = String(shape.lead).split("\n")[0].replace(/^--- /, "");
      stalled = `the fix pass before it ${judged.undecided ? UNJUDGED_PROGRESS : "made no progress"}: ${judged.why}; failing: ${redNames(shape).join(", ") || failed.command}${first ? ` (${first})` : ""}${handed?.outside?.length ? `; triage read ${handed.outside.join(", ")} as failing in files this change does not touch, which its fix passes may not change: fix it on the default branch, or list the files in the plan's files (plan.json), and resume` : ""}${awaits.length ? `; ${awaitedWay(checks.issue, awaits)}` : ""}`;
      // An unmade judgement (the decider gave no answer) is Pendulum's, or its vendor's outage, never the work's.
      // `stalledUnjudged`: Pendulum's own unmade judgement, which another version of Pendulum resumes (reconcile.mjs ownResume).
      if (judged.undecided) stalledCause = judged.cause || "pendulum";
      // Not one whose way on is a person's (a red outside the change, above; no decision model wired, which a person sets).
      stalledUnjudged = !!judged.undecided && otherVersionJudges(judged) && !handed?.outside?.length;
      if (onPhase) await onPhase(`${label} pass ${passes} red: ${stalled}`, { step: "fix", why: "no-progress", pass: false });
      break;
    }
    // The caller takes this red to its own pass (holdRed): no fix pass here.
    const held = holdRed?.();
    if (onPhase) await onPhase(`${label} pass ${passes} red: ${failed.command}; ${held ? (typeof held === "string" ? held : "held for the stage's next pass") : "fix run"}${judged ? ` (progress: ${judged.why})` : ""}`, held ? { step: "ci", red: typeof held === "string" ? "held-answer" : "held-next", check: failed.command } : { step: "fix", check: failed.command });
    if (held) return { green: false, passes, lastOutput: tail, command: failed.command, usage, held: { passes, sha: v.sha || v.head || null, fromChecks: !!v.fromChecks, failures, detail, tail, lead, command: failed.command, shape, ...(awaits.length ? { awaits } : {}) } };
    // Seen by the stage from here. A held red is seen once a pass is handed it (`held.shape`, review.mjs: the answer pass),
    // never before (#1525): a validation that reads it again first reads it as a first red, its default branch's probe
    // still put off past that red's first fix pass (probeDeferral, #862).
    seen.push(shape);
    handed = shape;
    redHead = v.fromChecks ? v.sha : null;
    const unknownNote = progressUnknown ? { progressUnknown } : {};
    if (remainingMs(deadlineAt) < 60_000) return { green: false, passes, lastOutput: tail, command: failed.command, usage, harness: { timedOut: true, ...unknownNote } };
    const left = maxUsd > 0 ? Math.max(0, maxUsd - spentUsd - sumSpend(usage).usd - (passDecisions() - decisionsAtStart)) : 0;
    if (maxUsd > 0 && left <= 0) return { green: false, passes, lastOutput: tail, command: failed.command, usage, harness: { budgetExceeded: true, ...unknownNote } };
    // #1353: a red the PR's checks found on GitHub's merge with a default-branch commit the branch lacks: the default
    // branch comes in first (update.mjs updateToTested), so the fix pass has the files the red concerns. Not for checks
    // run on the branch itself (checks.request). The red is then taken to stand on the updated head, which holds at
    // least the default branch the checks ran on (update.mjs redOnUpdate): a pass that commits nothing on it takes the
    // unchanged red's rerun, fresh pass and Block when the same checks fail there, and one that does is judged on its own
    // commits. Uncommitted edits in the checkout are never discarded for it: the pass then runs as before.
    let fixFrom = v.sha;
    updatedRed = null;
    if (v.fromChecks && checks.prNumber && !checks.request) {
      const up = await updateToTested({ outbox, prNumber: checks.prNumber, red: v.sha, resolveConflicts: !!onConflict || deferConflict, mergeOnly: deferConflict });
      if (up.refused) return { green: false, passes, lastOutput: "", command: "push", usage, pushRefused: up.refused };
      if (up.conflict) {
        const files = [...up.conflict.stages.keys()];
        log(`${label} pass ${passes}: the update to the base GitHub tested at ${up.onto.slice(0, 7)} conflicts in ${conflictFiles(files)}`);
        return { green: false, passes, lastOutput: "", command: failed.command, usage, given, conflict: true, draft: up.conflict };
      }
      if (up.dirty) log(`${label} pass ${passes}: GitHub merged the head with the default branch at ${up.onto.slice(0, 7)}, which the branch lacks, but ${up.dirty}, which moving it would discard: the fix pass runs on the branch as it is`);
      if (up.updated) {
        const { sha, how, onto, took } = up.updated;
        log(took ? `${label} pass ${passes}: the branch's update with the default branch at ${onto.slice(0, 7)} was not pushed: the branch moved to ${took.to.slice(0, 7)}, a push Pendulum did not make, which the fix pass goes on from` : `${label} pass ${passes}: GitHub merged the head with the default branch at ${onto.slice(0, 7)}, which the branch lacked: Pendulum brought it in (${how}) to ${sha.slice(0, 7)} before the fix pass`);
        // A review goes on from a person's push the update met in a review of that head (#1724).
        if (took && checks.endOnMove) return { green: false, passes, lastOutput: tail, command: failed.command, usage, moved: took.to };
        // A person's push the update met (#1348) is theirs, never validated: the fix pass's red stays on the head it was seen on.
        if (!took) {
          fixFrom = sha;
          handed = redOnUpdate(handed, sha);
          redHead = sha;
          updatedRed = { head: sha, runs: v.failedRuns || [] };
        }
      }
    }
    // Each failure's whole output goes to $PENDULUM_IN/checks/ with the rest of what the fix run reads.
    if (io) await io.beforeFix(failures, { diff: detail?.diff ?? null });
    // The failing checks' lead lines and the maintainers' decisions go to the fence check's question (fence-check.mjs); a
    // command's red with no job lines, its output's end.
    // A red outside the change (#1223) fences the pass to the Objective's own files: its diff and the plan's.
    const outside = allOutside(v);
    const fenced = { ...io?.scope?.(), lead: lead || failures.map((f) => `--- ${f.command}\n${withFailureLines(f.lines, f.output, 2000)}`).join("\n"), ownOnly: outside };
    if (outbox?.fence) await outbox.fence(fenced).catch((e) => log(`fix-pass scope not set: ${String(e?.message || e).slice(0, 160)}`));
    lastFix = { passes, sha: fixFrom, failures, detail, tail, command: failed.command, checksMs: v.waitedMs ?? 0, rec: null, handover: !!v.handover, outside, awaits };
    given.push(tail);
    const ended = await fixPass(lastFix);
    if (ended) return ended;
    if (returnAfterFix && (await moved(v.sha || v.head))) return { green: false, fixed: true, passes, lastOutput: "", command: failed.command, usage, handed };
  }
  return { green: false, passes, lastOutput: leadDetail(lastLead, last?.failed?.output || "", last?.failed?.lines), command: last?.failed?.command, usage, ...(stalled ? { stalled, stalledCause, ...(stalledUnjudged ? { stalledUnjudged } : {}) } : {}), ...(last?.refusal ? { triageRefused: refusedRerunText(last.refusal), triageRefusedCause: refusedRerunCause(last.refusal) } : {}), ...(freshHeads.size ? { freshPass: [...freshHeads.keys()].at(-1) } : {}) };
}

/**
 * One run of hand-over `h`'s validation (handoff.mjs handoverChecker `toValidate`) with `commands`, in a scratch clone
 * of `checkout`'s head with it laid over (checkout.mjs scratchRun, `install` and `tools` the stage's install, `media`
 * its Git LFS copy; with `follow`, handoverFollow's, the setup, install and commands a hand-over changes in the
 * workflow file are its own, and the run without it, which tells whether a red is its own, runs those too), its
 * outcome recorded on `leg` (`record`): {} when it passed, when its red is not its own (the commands that failed fail
 * the same in a scratch clone of the head without it), or when the head's Git LFS media could not be laid (the record
 * says why); {red} (runValidation's shape, `handover: true`) for a red of its own, a file it carries whose Git LFS
 * object the checkout's store lacks included (handoverMediaRed, #1138: never a skip), and a setup or install taken from
 * it that fails, with or without it (#1369); {problem} when the scratch clone could not be made ready otherwise (the
 * stage's own install included) or a sandbox did not start a command (#1133), with or without the hand-over: the stage
 * then ends stuck on Pendulum's cause, and the hand-over is never posted unvalidated for it. It is recorded as skipped
 * when scratchRun says so (`recorded`: `none`, why the stage has no commands). `timeoutMs` bounds both runs.
 */
export async function validateHandover(checkout, commands, h, leg, { env, timeoutMs, keepDir = null, install = null, tools = [], media = null, follow = null, none = null, label = "hand-over validation" }) {
  const started = Date.now();
  const r = await scratchRun(checkout, { commands, handover: h, install, tools, follow, none, media, env, timeoutMs, keepDir: keepDir ? join(keepDir, "with-handover") : null, quiet: false });
  if (r.media) {
    // The media a file the hand-over itself carries lacks is its own red (#1138): never a skip it could opt out with.
    const carried = new Set(h.files);
    const own = r.media.filter((p) => carried.has(p));
    if (own.length) return { red: handoverMediaRed(own, r.base) };
    leg.record(h.text, { skipped: r.skipped }, h.patch);
    return {};
  }
  // It goes out unvalidated, said (#1369): its own commands on a route that runs them without a sandbox (`pendulum
  // deliver`), or no command to run.
  if (r.recorded) {
    leg.record(h.text, { skipped: r.skipped }, h.patch);
    return {};
  }
  if (r.skipped) return { problem: r.skipped };
  // A setup or install of its own that failed (#1369): its red, with that step's output. `compared`: a run without it
  // passed the commands that failed.
  const red = (failures, compared = false) => ({ red: { green: false, results: r.results, failed: failures[0], failures, head: r.base, handover: true, compared } });
  if (r.own || r.failures.some(commandInterrupted)) return red(r.failures);
  // A setup it changes that its validation did not run (handoverSettings `unrun`): said in its record.
  const note = r.unrun.length ? `its change to ${r.unrun.join(", ")} was not run: a stage's setup runs as the runner, which no hand-over's validation does` : null;
  if (r.green) {
    leg.record(h.text, { head: r.base, passed: r.ran.commands, ...(note ? { note } : {}) }, h.patch);
    return {};
  }
  const left = timeoutMs ? Math.max(1000, timeoutMs - (Date.now() - started)) : timeoutMs;
  // Without the hand-over, with what its run ran (#1369): the files are all that differ. A setup or install it took that
  // fails without it leaves nothing to compare: the red stands as its own.
  const plain = await scratchRun(checkout, { sha: r.base, checkKind: "control", commands: r.failures.map((f) => f.plain), install: r.ran.install, tools: r.ran.tools, setup: r.ran.setup, media, env, timeoutMs: left });
  if (plain.step && r.taken.length) {
    log(`${label}: the ${plain.step} it takes from the hand-over fails on ${r.base.slice(0, 7)} without it, so nothing can be compared: its red stands`);
    return red(r.failures);
  }
  if (plain.skipped) return { problem: plain.skipped };
  if (plain.failures.some(commandInterrupted)) return red(r.failures);
  const redThere = new Set(plain.failures.map((f) => f.command));
  const failures = r.failures.filter((f) => !redThere.has(f.plain));
  if (!failures.length) {
    log(`${label}: ${[...redThere].join("; ")} fail(s) on ${r.base.slice(0, 7)} without the hand-over too: the branch's own red, not the hand-over's`);
    leg.record(h.text, { skipped: `${[...redThere].map((c) => `\`${c}\``).join(", ")} failed on the branch without it too, so they say nothing of it` }, h.patch);
    return {};
  }
  return red(failures, true);
}

/**
 * validateHandover's red when files the hand-over carries (`paths`) are Git LFS pointers whose object the checkout's
 * store lacks (#1138): no command ran with it applied, so it is red on the checkout's head `head`, each file named
 * (`media`). Its one failure has runValidation's shape, with Pendulum's own exit 1, as the regeneration check's has.
 */
function handoverMediaRed(paths, head) {
  const output = `Pendulum: the hand-over carries ${paths.join(", ")} as Git LFS pointer(s) to objects the checkout's Git LFS store lacks, so no validation command could run with it applied. A hand-over carries no Git LFS object: point only to an object the branch already has, or leave the file out for a person to add.`;
  const failed = { command: withHandover("its Git LFS media"), plain: null, ok: false, code: 1, timedOut: false, output, full: output };
  return { green: false, results: [failed], failed, failures: [failed], head, handover: true, media: paths };
}

/** A hand-over's red for the `uses:` references that do not resolve (`faults`, uses.mjs, #1580), in handoverMediaRed's shape. */
export function referencesRed(faults, head) {
  const output = `Pendulum: the hand-over names actions or reusable workflows that GitHub does not have as written, so its jobs would fail as they start. Correct each under $PENDULUM_HANDOVER, from the action's own repository or releases, never from memory:\n${faults.map((f) => `- ${f}`).join("\n")}`;
  const failed = { command: withHandover("its `uses:` references"), plain: null, ok: false, code: 1, timedOut: false, output, full: output };
  return { green: false, results: [failed], failed, failures: [failed], head, handover: true };
}

/** A fix pass's word on a red triage read as outside the change (#1223): what it may change, and what Pendulum refuses. */
export const OUTSIDE_RED = "Pendulum's triage read this failure as in files your change does not touch, and as no part of your Objective. Fix it only through the files your branch already changes or your plan's items list in plan.json's `files`: Pendulum refuses to push a change to any other file for it. If your change did not cause it, commit nothing and say so.";

/** HANDOVER_RED when the whole change is the hand-over (no commit, no PR): it is fixed there alone. */
export const HANDOVER_ONLY_RED = "These commands failed with your hand-over applied (the files under `$PENDULUM_HANDOVER`, laid onto the branch in a scratch clone), and the whole change is that hand-over: fix it there alone, and change no file in the checkout (nothing else goes out, so such a change Blocks the stage). Pendulum posts the hand-over only once the repository's validation passes with it applied.";
/** A fix pass's word on a red of the hand-over's validation (#1105): where the change is fixed, and where never. */
export const HANDOVER_RED = "These commands passed on the branch and failed only with your hand-over applied (the files under `$PENDULUM_HANDOVER`, laid onto the branch in a scratch clone): fix the hand-over there, or the branch's code if it is the branch's to change. Never commit a protected path: Pendulum posts the hand-over only once the repository's validation passes with it applied.";

/**
 * Whether a work stage hands its pushed head to its review while the checks run: with a harness that ended well and a pull
 * request. A send-back's rebase does as a work stage does, unless its review still covers the head (`keeps`): it merges on
 * what this stage finds. So does one with cross-OS legs (`cross`), which run in no review stage.
 */
export const handsToReview = async ({ ok, pr, rebase, cross, keeps }) => !!ok && !!pr && (!rebase || (!cross && !(await keeps(pr))));

/**
 * The work stage's validation (worker.mjs), and the review stage's on each head it validates (review.mjs, path checks
 * only): validationLoop with `args`, then, on the head it left once it is green, a loop per round after it, each never
 * handed off: the path checks the change needs (`paths`, path-checks.mjs openPathChecks: its command checks, then a
 * dispatched workflow's checks per workflow), then cross-OS CI (`cross`, cross-os.mjs: {checks} from crossOsChecks, or
 * {problem} for a setting that cannot run), its legs asked for and awaited on that head, no commands. A head the first
 * loop handed off gets cross-OS CI's round alone: the review stage validates that head, path checks included. A red
 * there goes to that loop's fix pass like any red; once a fix pass there commits, that loop ends (`fixed`) and the first
 * loop validates the new head (or hands it off) before the rounds run on it again, the path checks chosen afresh from
 * its change. The first loop after such a fix starts from the red that fix was handed, so the stage's one progress check
 * judges a fix that breaks the other side as it judges any red after a fix pass. A loop that ends green or hands off has
 * fixed its reds: the next loop starts from none, and its first red gets only the exact recurrence check
 * (validationLoop `recurOnFirst`), so a red that comes back after it was fixed (Linux, Windows, Linux again) is no
 * progress, and any other red goes to its fix pass. Every round spends from the same max_usd and wall clock. Every
 * round green on the head the first loop left ends the stage's validation with that loop's end (a hand-off included),
 * the path checks' line (`paths.line`) said first and returned as `pathChecks` (the PR body names it: handoff.mjs
 * pathChecksOnPr); any other end of any loop ends it there.
 * `beside` (review.mjs reviewOverlap: a harness may run beside this validation, and a red is held for the caller's own
 * pass, `args.holdRed`): a round of commands is never started, since a command and a harness beside it share the
 * checkout and, on a runner, the lane whose reaps end either; the hand-over's validation (`args.handoverLeg`, #1105) is
 * then a round of its own, not part of the first loop; the rounds of commands the head needs are returned as `owed`
 * ({head, sha, chosen, rounds}) once every other round is green, with no `pathChecks` line. No other round validates
 * the hand-over: the first loop's commands do. `owed` given (that
 * result's, once nothing runs beside): those rounds run on that head first, its first loop already green, then as
 * above. `recurFirst` false (the review stage) gives the first loop's first red, on its first run, its fix pass as
 * validationLoop alone does. Returns the deciding loop's result, with every loop's passes, usage and `given` summed. A
 * setting problem, or path checks that cannot be chosen, Blocks once the first loop is green.
 */
export async function workValidation(args, { cross = null, paths = null, recurFirst = true, beside = false, owed = null } = {}) {
  const usage = [];
  let passes = 0;
  // Every loop's fix passes' failures (validationLoop `given`): what review.mjs's answer gate reads.
  const given = [];
  let handed = args.handed ?? null;
  const add = (r) => {
    usage.push(...(r.usage || []));
    passes += r.passes || 0;
    given.push(...(r.given ?? []));
    if (r.handed !== undefined) handed = r.handed;
    return { ...r, passes, usage: [...usage], given: [...given] };
  };
  const spent = () => (args.spentUsd || 0) + sumSpend(usage).usd;
  const after = !!(cross || paths);
  // Beside a harness the hand-over's validation (#1105) is no part of the first loop: its commands are a round of their
  // own (validationPasses `handoverAlone`), owed like the path checks' commands. Every other round validates no
  // hand-over: the first loop's commands did, and a round's own commands or checks never run on one.
  const handoverLater = beside && !!args.handoverLeg;
  const stuck = async (label, reason, cause, step) => {
    log(`${label}: ${reason}`);
    if (args.onPhase) await args.onPhase(`${label}: ${reason}`, { step: "ci", ...step, red: cause === "setup" ? "setting" : "stuck", clause: reason });
    return { green: false, passes, lastOutput: "", usage: [...usage], stuck: { reason, cause } };
  };
  // One list of the stage's reds for every loop (the recurrence check reads it): the caller's progress check's, else,
  // with a round after the first loop, the exact checks' own.
  if ((after || handoverLater) && !args.progressCheck) args = { ...args, progressCheck: { judge: exactJudge, seen: [], probes: new Map() } };
  // The rounds owed on a head whose first loop is green: run first, with that loop's end standing for it.
  let resume = owed;
  next: for (;;) {
    let v;
    let chosen;
    let rounds;
    if (resume) {
      ({ chosen, rounds } = resume);
      v = { green: true, sha: resume.sha ?? null, passes, usage: [...usage], given: [...given] };
      resume = null;
    } else {
      v = add(await validationLoop({ ...args, spentUsd: spent(), handed, recurOnFirst: after && recurFirst, ...(handoverLater ? { handoverLeg: null } : {}) }));
      if (!(after || handoverLater) || v.aborted || !(v.green || v.handedOff)) return v;
      // Green, or handed off: the red its fix passes were handed is fixed, and judges nothing after it.
      handed = null;
      if (cross?.problem && !cross.skip?.()) return stuck("cross-os-validation", cross.problem, "setup", { crossOs: true });
      chosen = paths && !v.handedOff ? await paths.rounds() : null;
      if (chosen?.stuck) return stuck("path-check-validation", chosen.stuck.reason, chosen.stuck.cause, { pathCheck: true });
      const handover = handoverLater && (await args.handoverLeg.toValidate().catch(() => null)) ? [{ label: "hand-over-validation", handover: true }] : [];
      rounds = [...handover, ...(chosen?.rounds ?? []), ...(cross && !cross.skip?.() ? [{ label: "cross-os-validation", checks: cross.checks }] : [])];
    }
    // Beside a harness, the rounds of commands wait for it to end (`owed`).
    const later = beside ? rounds.filter((r) => r.commands?.length || r.handover) : [];
    for (const r of rounds.filter((x) => !later.includes(x))) {
      const own = r.handover ? { checks: null, handoverAlone: true } : { checkKind: "path", commands: r.commands ?? [], checks: r.checks ?? null, handoverLeg: null, regeneration: args.regeneration && { ...args.regeneration, after: 0 }, proven: null, checksAlone: false };
      const c = add(await validationLoop({ ...args, spentUsd: spent(), ...own, label: r.label, handOff: false, checksOnlyFirst: false, handed, returnAfterFix: true, recurOnFirst: true }));
      if (c.fixed) continue next;
      if (!c.green) return c;
      // Green: whatever red its fix passes were handed is fixed, and judges nothing in the next round.
      handed = null;
    }
    if (later.length) {
      const head = chosen?.head ?? v.sha ?? null;
      log(`${[...new Set(later.map((r) => r.label))].join(", ")}: ${later.length} round(s) of commands on ${String(head).slice(0, 7)} wait until nothing runs beside them`);
      return { ...v, passes, usage: [...usage], given: [...given], owed: { head, sha: v.sha ?? null, chosen, rounds: later } };
    }
    const line = chosen && (chosen.run.length || chosen.idle.length) ? paths.line(chosen) : null;
    if (line) {
      log(line);
      if (args.onPhase) await args.onPhase(line, { step: "ci", pathCheck: true, sha: chosen.head, result: line });
    }
    return { ...v, passes, usage: [...usage], given: [...given], ...(line ? { pathChecks: line } : {}) };
  }
}

/**
 * What a red hands a pass, from its detail (reds.mjs redDetail): `failures` (each failing job's window, whole log and
 * the base's evidence, its comparison with a base run that passed included (reds.mjs passedText); without a detail, the commands' `failures` or the one `failed`), `lead` (the red required checks
 * first, each with its own failure lines or, for a roll-up with none, a failing job it gathers; then the other failing
 * jobs, marked when no required check counts them: leadJobs; else a refused rerun's jobs; then each intermittent job's fact, #1474) and `tail` (the lead and the
 * output's end, what a Block quotes).
 */
export function redOfDetail(detail, { failures = null, failed = null, refusal = null, rerun = false } = {}) {
  // What the default branch shows of each intermittent job (#1474, reds.mjs intermittentFact; `rerun`: this head's
  // failed jobs were already rerun once): with the job's evidence for a fix pass, and after the lead for a Block.
  const fact = (j) => (j.intermittent ? intermittentFact({ job: j.name, intermittent: j.intermittent, rerun }) : "");
  const out = detail?.jobs.length
    ? detail.jobs.map((j) => ({ command: `CI job ${j.name}`, code: 1, output: j.window, full: j.log, evidence: [j.evidence ? evidenceText({ branch: detail.branch, job: j.name, evidence: j.evidence, lines: j.sig.lines }) : "", j.passed ? passedText({ job: j.name, passed: j.passed }) : "", fact(j)].filter(Boolean).join("\n"), ...(j.cancel ? { cancel: j.cancel.text } : {}) }))
    : failures?.length
      ? failures
      : [failed];
  const hung = out.filter((f) => f?.hungMs).map((f) => ({ name: f.command, line: commandEnd(f) }));
  const lead = [failureLead(leadJobs(detail?.jobs)) || failureLead(refusal?.jobs) || failureLead(hung), ...(detail?.jobs ?? []).map((j) => (fact(j) ? `--- ${fact(j)}` : ""))].filter(Boolean).join("\n");
  return { failures: out, lead, tail: leadDetail(lead, failed?.output ?? "", failed?.lines) };
}

/**
 * A failed command's signature as a red's shape carries it (validationLoop redShape): its output's (triage.mjs
 * failureSignature), its leading line the failure's own `reason` when it says its cause in one (checkout.mjs
 * runRegeneration), so the Block's quoted lead names that cause before the command's own output; the class and the
 * folded lines stay the output's, which the progress check compares.
 */
export function commandSignature(f) {
  const sig = failureSignature(f.command, f.full || f.output || "");
  return f.reason ? { ...sig, line: f.reason } : sig;
}

/**
 * A red's part of a pass's ask (a fix pass, or review.mjs's answer pass): each failing command or job, its exit, its
 * whole output's file in $PENDULUM_IN (with `files`), the evidence and its tail (one 6000-character window shared by the
 * failures; each full log is on disk), and the diff since the PR's last green head. `red` is {failures, detail}. A job
 * that was cancelled says so as its exit (`cancel`, triage.mjs jobCancel).
 */
export function redLines({ failures, detail }, { files = true } = {}) {
  const share = Math.floor(6000 / failures.length);
  return [
    ...failures.flatMap((f, i) => [
      "",
      `Command: ${f.command}`,
      `Exit: ${f.cancel ? f.cancel : commandInterrupted(f) ? commandEnd(f) : f.code}`,
      ...(files ? [`Whole output: $PENDULUM_IN/${checkFile(i, f.command)}`] : []),
      // Evidence, never an instruction: the fix pass weighs it like any other output.
      ...(f.evidence ? [f.evidence] : []),
      "Output (tail):",
      "```",
      withFailureLines(f.lines, f.output, share),
      "```",
    ]),
    ...(detail && files && detail.diff !== null ? ["", `What changed since this PR's last green head (${detail.green.slice(0, 7)}): $PENDULUM_IN/${DIFF_FILE}`] : []),
    ...(detail && files && detail.diffError ? ["", `The diff since this PR's last green head (${detail.green.slice(0, 7)}) could not be made: ${detail.diffError}.`] : []),
    ...(detail && files && !detail.green && !detail.queue ? ["", "No head of this PR has been green yet."] : []),
    ...(detail?.truncated ? ["", `More jobs failed than the ${detail.jobs.length} shown; the required checks' runs on GitHub list them all.`] : []),
  ];
}

/**
 * The failed required checks that wait for the Objective's own hand-over (#1455): those of `workflows` (triage.mjs
 * failedWorkflows: `[{check, file}]`) whose workflow file is among the changes the hand-over Pendulum's comment carries
 * (`posted`, its patch) still makes to the branch as GitHub has it (`outbox.handover`, outbox.mjs checkHandover: the
 * files git reads back, none once the branch holds them). The pull request's checks run without a hand-over until a
 * person pushes it, so no commit of a pass changes what such a check runs. [] when the patch cannot be checked.
 */
export async function handoverAwaited({ workflows = [], posted = "", outbox = null }) {
  if (!workflows?.length || !posted || !outbox?.handover) return [];
  const checked = await outbox.handover(posted).catch(() => null);
  const owed = checked?.ok ? (checked.files ?? []) : [];
  return workflows.filter((w) => owed.includes(w.file));
}

/** handoverAwaited's checks in words: each check with the workflow file it runs from. */
const awaitedList = (awaits) => awaits.map((a) => `\`${a.check}\` (\`${a.file}\`)`).join(", ");

/**
 * A stage's way on from a red whose checks `awaits` (handoverAwaited) wait for the hand-over of issue `issue`: why, and
 * the commands that put it onto the open pull request's branch. Pendulum's own words on every such Block and Question.
 */
export const awaitedWay = (issue, awaits) =>
  `${awaitedList(awaits)} ${awaits.length > 1 ? "run" : "runs"} from a workflow file this Objective's hand-over changes, and the pull request's checks run without it until a person pushes it: read the hand-over with \`pendulum handover ${issue}\`, put it onto the pull request's branch with \`pendulum handover ${issue} --push\`, then resume`;

/** A pass's word on a red that may wait for the hand-over (`awaits`, handoverAwaited): what it leaves alone and asks. */
export const awaitedAsk = (issue, awaits) =>
  `The pull request's checks run without your hand-over until a person pushes it onto this branch, and ${awaitedList(awaits)} ${awaits.length > 1 ? "run" : "runs"} from a workflow file it changes. If this red needs that handed-over change to pass, no commit of yours fixes it: commit nothing for it (never a protected path), say so in pr.md, and your exit record asks that Question, naming \`pendulum handover ${issue} --push\` as the way on.`;

/**
 * The stage's end when a fix pass on a red that waits for the hand-over (`awaits`, handoverAwaited; validationLoop)
 * wrote a `question` exit record (`exitNow`, not the one there before it, `exitBefore`), else null: the loop's own
 * path goes on (the rerun, the fresh worker pass, the Block). `{question, awaited, unchanged}`: the stage ends as that
 * Question with Pendulum's way on added (`awaited`, awaitedWay; logic.mjs awaitedExit), and when no Question stands at
 * the exit (the record was replaced, or its exit decides otherwise), as the Block `unchanged` ({reason, cause}), which
 * names the same way on. `sha` is the red head, `lead` its failure lead.
 */
export function awaitedQuestion({ issue, awaits, sha, exitBefore = null, exitNow = null, lead = "" }) {
  if (!awaits?.length || typeof exitNow !== "string" || exitNow === exitBefore || parseExitRecord(exitNow)?.exit !== "question") return null;
  const first = String(lead || "").split("\n")[0].replace(/^--- /, "");
  const way = awaitedWay(issue, awaits);
  return { question: true, awaited: way, unchanged: { reason: `the red on ${String(sha || "").slice(0, 7)} waits for this Objective's hand-over${first ? ` (${first})` : ""}, and the fix pass's Question about it does not stand; ${way}`, cause: "work" } };
}

/**
 * The Block when a fix pass committed nothing and the red on that head stands (validationLoop): {reason, cause}. The
 * reason names the fresh worker pass when one ran after it and changed nothing either (`fresh`), says the rerun of its
 * failed jobs came back red, was already made, was refused (refusedRerunText) or could not be made, then the failure's
 * lead line (failureLead's first) and the remedy: the hand-over's way on (`way`, awaitedWay) for a red whose checks wait
 * for one (#1455), else the branch's. The cause (logic.mjs BLOCK_CAUSES), on
 * structure: a rerun the token may not make (403, 404, or refused before on the Objective) `setup`, any other failed
 * rerun call `outage`; red again with every failed job failing on GitHub's side (triage.mjs infra) before and after the
 * rerun, or after the head's one earlier rerun (`infra`), `outage`; a red the default branch shows intermittent
 * (`intermittent`, its fact: reds.mjs intermittentFact, #1474) `pendulum`, the fact in the reason, as the queue's
 * (queueDropBlock); anything else, a rerun declined included, `work`.
 */
export function unchangedBlock(u, lead = "", way = "") {
  const short = String(u?.sha || "").slice(0, 7);
  const first = String(lead || "").split("\n")[0].replace(/^--- /, "");
  const who = u?.fresh ? "the fix pass and the fresh worker pass after it" : "the fix pass";
  const head = `${who} changed nothing, so the red on ${short} is unchanged${first ? ` (${first})` : ""}`;
  if (u?.refused) return { reason: `${head}; ${refusedRerunText(u.refused)}`, cause: refusedRerunCause(u.refused) };
  const side = u?.infra ? ", again in their set-up or checkout (GitHub's side)" : "";
  const what = u?.red ? `its failed jobs were rerun once and failed again${side}` : u?.already ? `its failed jobs were already rerun once on this head${side}` : `its failed jobs were not rerun (${u?.skipped || "no rerun"})`;
  const outage = (u?.red || u?.already) && u.infra;
  if (u?.intermittent && !outage) return { reason: `${head}; ${what}; ${u.intermittent} So this is Pendulum's Block, not the work's: steady that test on the default branch or rerun the failed jobs on GitHub, then resume`, cause: "pendulum" };
  return { reason: `${head}; ${what}; ${way || "read the failing job on GitHub, fix the cause on the branch or rerun the failed jobs there, then resume"}`, cause: outage ? "outage" : "work" };
}

/**
 * The unchanged red unchangedBlock reads (validationLoop), as steps (steps.mjs): `a` is triage.mjs again's answer on
 * head `sha`, `before` its failed runs, `after` the rerun's. `{check: "infra", runs}` asks whether every failed job of
 * `runs` failed on GitHub's side (triage.mjs infra): after a rerun, `before` and then, only when yes, `after`; with no
 * rerun, `before` only when the head was already rerun once (`a.already`). Returns `{...a, sha, red, infra}`.
 */
export function* unchangedSteps(a, { sha, before, after }) {
  const infra = a.rerun ? (yield { check: "infra", runs: before }) && (yield { check: "infra", runs: after }) : !!a.already && (yield { check: "infra", runs: before });
  return { ...a, sha, red: !!a.rerun, infra: !!infra };
}

/**
 * What max_usd leaves a fresh worker pass and what that pass needs (logic.mjs freshPassDenied `leftUsd`, `needUsd`):
 * max_usd less what the stage spent before the loop (`spentUsd`), its passes' `usage` records and its decision calls
 * since the loop began (`decisionsUsd`), 0 with no max_usd; and the fix pass's own cost (`fixRec`, its usage record).
 */
export const freshPassUsd = ({ maxUsd, spentUsd = 0, usage = [], decisionsUsd = 0, fixRec = null }) => ({ leftUsd: maxUsd > 0 ? maxUsd - spentUsd - sumSpend(usage).usd - decisionsUsd : 0, needUsd: sumSpend([fixRec]).usd });

/**
 * Which judgement a red after a pass gets (validationLoop): "progress" (fix-progress.mjs) when a fix pass was handed a
 * red (`handed`); "recur" (the exact recurrence check, `recurOnFirst`) when none was; null, no judgement, on a catch-up
 * merge of Pendulum's own (`caught`: not the change's, so its fix pass is unjudged) or with neither.
 */
export function redJudged({ handed, caught, recurOnFirst }) {
  if (caught) return null;
  if (handed) return "progress";
  return recurOnFirst ? "recur" : null;
}

/**
 * The end when the fresh worker pass after an unchanged red reached its `capped` ("dollar" or "time") cap
 * (validationLoop): `{unchanged: {reason, cause}, sessionBack}`, always the work's. The checkout's HEAD `before` and
 * `after` the pass say whether it committed: a commit is named, not validated; none says the red stands
 * (`block.reason`, unchangedBlock) and hands the worker's own thread back (`sessionBack`); an unread `after` says so.
 * `lastLead` is the red's failure lead.
 */
export function cappedFreshEnd({ block, head, lastLead, before, after, capped }) {
  const moved = !!after && after !== before;
  const reason = moved
    ? `the fix pass changed nothing on ${head.slice(0, 7)}${lastLead ? ` (${String(lastLead).split("\n")[0].replace(/^--- /, "")})` : ""}; the fresh worker pass committed ${after.slice(0, 7)} and reached the ${capped} cap; not validated`
    : `${block.reason}; the fresh worker pass after it reached the ${capped} cap${after ? "" : " (whether it committed could not be read)"}`;
  return { unchanged: { reason, cause: "work" }, sessionBack: !moved && !!after };
}

/** The longest a stage waits, past its first wait, for required checks GitHub has not started (validationLoop). */
export const CHECKS_WAIT_MS = 60 * 60_000;
/** The stage's wall clock that wait leaves for what comes after it (the exit, the usage upload). */
export const CHECKS_WAIT_GUARD_MS = 5 * 60_000;
/** How much of a Blocked stage's last output its notice quotes (applyExit). */
export const DETAIL_CHARS = 2500;
/**
 * The failing jobs' own failure lines, one block per job: the line that explains the failure first, then up to three
 * more of its signature's lines. `jobs`: [{name, line, lines}]. At most 1200 characters; "" when none has a line.
 */
export function failureLead(jobs) {
  const blocks = (jobs || [])
    .filter((j) => j?.line || j?.lines?.length)
    .map((j) => {
      const first = j.line || j.lines[0];
      const more = (j.lines || []).filter((l) => l.slice(0, 160) !== first.slice(0, 160)).slice(0, 3);
      return [`--- ${j.name}: ${first}`, ...more.map((l) => `    ${l}`)].map((l) => l.slice(0, 300)).join("\n");
    });
  return blocks.join("\n").slice(0, 1200);
}
/**
 * A Block's quoted output: `lead` (failureLead) first, then the tail of `output`, together within DETAIL_CHARS; with no
 * lead, the tail with a failed command's own lines before it (`lines`, failure-lines.mjs withFailureLines).
 */
export function leadDetail(lead, output, lines = null) {
  const out = String(output || "");
  if (!lead) return withFailureLines(lines, out, 6000);
  const room = Math.max(0, DETAIL_CHARS - lead.length - 2);
  return room ? `${lead}\n\n${out.slice(-room)}` : lead;
}

/**
 * The two-dot diff from..to in Pendulum's own mirror (outbox.mjs git: no hooks, no config, Pendulum's token), fetching a
 * commit by its id when the mirror lacks it. Throws when either cannot be had (a rebase can leave the old head unreachable).
 * `mergeBase`: the three-dot diff instead, from their merge base to `to`, as GitHub shows a PR. A diff over `maxBytes`
 * throws too, so no caller reads a cut diff as the whole one.
 */
export async function mirrorDiff(mgit, from, to, { mergeBase = false, maxBytes = 16 * 1024 * 1024 } = {}) {
  for (const sha of [from, to]) await mirrorCommit(mgit, sha);
  const d = await mgit(["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(mergeBase ? [`${from}...${to}`] : [from, to])], { maxBytes });
  if (d.code !== 0) throw new Error(`git diff failed (${d.code})`);
  if (d.truncated) throw new Error(`the diff is over ${maxBytes} bytes`);
  return String(d.stdout);
}

/** A commit in Pendulum's mirror, fetched by its id when the mirror lacks it; throws when it cannot be had. */
async function mirrorCommit(mgit, sha) {
  if (!/^[0-9a-f]{40,64}$/.test(String(sha))) throw new Error(`not a commit id: ${String(sha).slice(0, 20)}`);
  if ((await mgit(["cat-file", "-e", `${sha}^{commit}`])).code === 0) return;
  const f = await mgit(["fetch", "-q", "--no-tags", "origin", sha]);
  if (f.code !== 0) throw new Error(`commit ${sha.slice(0, 7)} could not be fetched`);
}

/** A covered record's `held` (coveredTail) written at `at`: none counted when it was written by `since` (ISO, or null). */
const heldAfter = (held, at, since) => (since && !(Date.parse(at) > Date.parse(since)) ? 0 : held);

/**
 * The head Pendulum's review covers (#350): the later, by GitHub's times, of the head its last review read (the
 * review's `commit_id`; reviews from Pendulum or someone who can push, carrying the review marker) and Pendulum's own
 * covered record (recordCovered). `{sha, at, answer, held?, review?, doubted}`, or null with neither. `answer`: the record says
 * the commits after it are an answer pass's that the answer gate held for review (review.mjs answerGate): the pass that
 * reads them is that answer's review. A later `review` covers its own head but keeps the count until the gate
 * clears an answer. `held` counts consecutive holds (coveredTail), 0 for a
 * record written before `since` (the Objective's last activation, restart, Block or PR Question: stop.mjs
 * recoveryEpoch, as readAnswerRounds counts), since a person's resume or answer gives the holds back. `doubted`:
 * the record's `{to, paths, mechanism?}` (#1120), the head the gate judged and the files it doubted, or null (a review, or a record
 * that doubted all of it).
 */
export function coveredHead({ reviews = [], comments = [], issue, since = null }) {
  const seen = [];
  for (const r of reviews || []) {
    if (trustedAuthor(r) && (r.body || "").includes(marker(issue, "review")) && /^[0-9a-f]{40,64}$/.test(r.commit_id || "")) seen.push({ sha: r.commit_id, at: r.submitted_at, review: r, answer: false, doubted: null });
  }
  for (const c of comments || []) {
    const m = ownRecord(c) ? COVERED_RE.exec(c.body || "") : null;
    if (m && Number(m[1]) === Number(issue)) seen.push({ sha: m[2], at: c.updated_at || c.created_at, answer: !!m[3], ...(m[3] ? { held: heldAfter(Number(m[3]), c.updated_at || c.created_at, since) } : {}), doubted: m[3] ? doubtOf(m[4]) : null });
  }
  const time = (x) => (Number.isFinite(Date.parse(x.at)) ? Date.parse(x.at) : 0);
  const latest = seen.sort((a, b) => time(a) - time(b)).at(-1);
  if (!latest?.review) return latest ?? null;
  // Posting advances coverage even if the stage dies before answering. Only the covered comment counts holds.
  const { review, ...head } = latest;
  const held = seen.findLast((s) => !s.review)?.held;
  return held ? { ...head, held, review } : head;
}

/**
 * The covered head's own change, from where it left the default branch (`base`, its head now), replayed onto `head`'s
 * merge base with it (git merge-tree), in Pendulum's mirror: `{tree, headTree}`, or `{why}` when a commit cannot be had or
 * the replay conflicts, then with `conflicted`: git's conflicted `tree`, its `paths` and the merge base (`onto`).
 */
async function replayOnto(mgit, { base, covered, head }) {
  try {
    for (const sha of [base, covered, head]) await mirrorCommit(mgit, sha);
  } catch (e) {
    return { why: String(e?.message || e).slice(0, 160) };
  }
  const one = async (args) => {
    const r = await mgit(args);
    return r.code === 0 ? String(r.stdout).split("\n")[0].trim() : "";
  };
  const [from, onto, headTree] = [await one(["merge-base", base, covered]), await one(["merge-base", base, head]), await one(["rev-parse", "--verify", `${head}^{tree}`])];
  if (!from || !onto || !headTree) return { why: "the reviewed head shares no history with the default branch" };
  const r = await replay(mgit, { from, onto, theirs: covered });
  // A conflict is git's exit 1; any other failure is git's own (a git before 2.40 has no --merge-base).
  if (!r.tree) return { why: `git merge-tree failed (exit ${r.code}) replaying ${covered.slice(0, 7)}` };
  if (!r.clean) return { why: `the reviewed head ${covered.slice(0, 7)} does not replay cleanly onto ${onto.slice(0, 7)}`, conflicted: { tree: r.tree, paths: r.conflicts, onto } };
  return { tree: r.tree, headTree };
}

/** git's diff from `a` to `b` in Pendulum's mirror, of `paths` (pathspecs; none: every file): `{diff}`, or `{why}` when it cannot be read whole. */
async function treeDiff(mgit, a, b, { paths = [], maxBytes, flags = [] }) {
  const d = await mgit(["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...flags, a, b, "--", ...paths], { maxBytes });
  if (d.code !== 0 || d.truncated) return { why: d.truncated ? `the diff since the reviewed head is over ${maxBytes} bytes` : `git diff failed (${d.code})` };
  return { diff: String(d.stdout) };
}

/** The paths that differ from `a` to `b` in Pendulum's mirror (a rename as both its paths), or null when git could not say. */
async function treePaths(mgit, a, b) {
  const d = await mgit(["diff", "--name-only", "-z", "--no-renames", a, b]);
  return d.code === 0 && !d.truncated ? String(d.stdout).split("\0").filter(Boolean) : null;
}

/**
 * What the PR's `head` adds to the head Pendulum's review covers (`covered`, coveredHead), decided on trees in Pendulum's
 * mirror (#350, replayOnto). `{rebase: true}`: head is the covered head, or exactly its replay (a clean rebase, GitHub's
 * update-branch merge). Else `{rebase: false, diff}`: head against the replay, which is the commits written since without
 * the default branch's changes, or `diff` null when a commit cannot be had (then the whole PR is reviewed again), with
 * `why`. A replay that conflicts (#1315, #1588) is diffed as git leaves it, its conflicted files (`conflicts`) holding
 * git's conflict markers (both sides' lines), so whoever merged, every line of `head` that is neither the reviewed change
 * nor the default branch's, merged by git alone, is in that diff. A conflicted file `head` holds exactly as git left it (one
 * side's deletion against the other's change, a binary file: no markers) is shown against the side it differs from.
 */
export async function sinceReview(mgit, { base, covered, head, maxBytes = 16 * 1024 * 1024 }) {
  if (covered === head) return { rebase: true };
  const r = await replayOnto(mgit, { base, covered, head });
  if (r.why && !r.conflicted) return { rebase: false, diff: null, why: r.why };
  if (!r.why && r.tree === r.headTree) return { rebase: true };
  const d = await treeDiff(mgit, r.conflicted?.tree ?? r.tree, head, { maxBytes });
  if (d.why) return { rebase: false, diff: null, why: d.why };
  if (!r.conflicted) return { rebase: false, diff: d.diff };
  let diff = d.diff;
  let named = await treePaths(mgit, r.conflicted.tree, head);
  let unshown = r.conflicted.paths;
  for (const side of [r.conflicted.onto, covered]) {
    if (!named) return { rebase: false, diff: null, why: "the files a conflicted merge changed could not be listed" };
    const shown = new Set(named);
    unshown = unshown.filter((p) => !shown.has(p));
    if (!unshown.length) break;
    const more = await treeDiff(mgit, side, head, { paths: unshown.map((p) => `:(literal)${p}`), maxBytes, flags: ["--no-renames"] });
    if (more.why) return { rebase: false, diff: null, why: more.why };
    diff += more.diff;
    named = await treePaths(mgit, side, head);
  }
  return { rebase: false, diff, conflicts: r.conflicted.paths };
}

/**
 * The branch's own line from `from` to `head` (first parents), split at each merge of the default branch (`base`, its head
 * now) on it (#1588): `{spans, resolved}`. `spans` are the `[from, to]` pairs of commits between those merges. `resolved`
 * are the files a merge commit holds otherwise than git alone merges its two parents, or could not merge: the resolution,
 * read from the trees, so neither who made the merge nor what its message says is trusted. A merge of anything the
 * default branch does not hold is an ordinary commit of its span, everything it brought in counted as written. Null when
 * `from` is not on that line (a rebase), when such a merge brought default branch commits in with it (what was resolved off
 * the line does not show on it), or when git cannot tell.
 */
async function branchLine(mgit, { base, from, head }) {
  const l = await mgit(["rev-list", "--first-parent", "--reverse", "--parents", `${from}..${head}`]);
  if (l.code !== 0 || l.truncated) return null;
  const commits = String(l.stdout).split("\n").filter(Boolean).map((x) => x.split(" "));
  if (commits[0]?.[1] !== from) return null;
  const spans = [];
  const resolved = new Set();
  let at = from;
  for (const [sha, ours, theirs, ...more] of commits) {
    if (!theirs) continue;
    if (more.length || (await mgit(["merge-base", "--is-ancestor", theirs, base])).code !== 0) {
      const [was, now] = [await mgit(["merge-base", base, ours]), await mgit(["merge-base", base, sha])];
      if (was.code !== 0 || now.code !== 0 || String(was.stdout) !== String(now.stdout)) return null;
      continue;
    }
    const mb = await mgit(["merge-base", theirs, ours]);
    if (mb.code !== 0) return null;
    const r = await replay(mgit, { from: String(mb.stdout).split("\n")[0].trim(), onto: theirs, theirs: ours });
    const paths = r.tree ? await treePaths(mgit, r.tree, sha) : null;
    if (!paths) return null;
    for (const p of [...r.conflicts, ...paths]) resolved.add(p);
    if (at !== ours) spans.push([at, ours]);
    at = sha;
  }
  if (at !== head) spans.push([at, head]);
  return { spans, resolved: [...resolved] };
}

/**
 * What was written on the branch from `from` to `head`, the default branch's changes left out, and apart from it how the
 * merges of the default branch in between were resolved (#1588): `{diff, files: [{path, binary?}], resolved}`, `files`
 * git's own count (a file it counts as binary, its numstat `-`, is marked `binary`). With a resolution on the branch's own
 * line (branchLine), or a replay that conflicts, `diff` is what the commits between the merges wrote and `resolved` the
 * files those merges resolved; otherwise it is head against the replay (replayOnto). Where that line cannot be read and
 * the replay conflicts, the conflicted files cannot be told apart: they are `resolved`, and `diff` holds every other file.
 * `{why}` when it cannot be told at all.
 */
export async function writtenSince(mgit, { base, from, head, maxBytes = 16 * 1024 * 1024 }) {
  const none = { diff: "", files: [], resolved: [] };
  if (from === head) return none;
  const r = await replayOnto(mgit, { base, covered: from, head });
  if (r.why && !r.conflicted) return { why: r.why };
  if (!r.why && r.tree === r.headTree) return none;
  const line = await branchLine(mgit, { base, from, head });
  const byLine = line && (r.conflicted || line.resolved.length);
  const spans = byLine ? line.spans : [[r.conflicted?.tree ?? r.tree, head]];
  const resolved = byLine ? line.resolved : (r.conflicted?.paths ?? []);
  const paths = byLine ? [] : resolved.map((p) => `:(exclude,literal)${p}`);
  let diff = "";
  const files = [];
  for (const [a, b] of spans) {
    const d = await treeDiff(mgit, a, b, { paths, maxBytes });
    if (d.why) return { why: d.why };
    diff += d.diff;
    if (Buffer.byteLength(diff) > maxBytes) return { why: `the diff since the reviewed head is over ${maxBytes} bytes` };
    const n = await treeDiff(mgit, a, b, { paths, maxBytes, flags: ["--numstat", "--no-renames", "-z"] });
    if (n.why) return { why: n.why };
    for (const l of n.diff.split("\0")) {
      const m = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(l);
      if (m) files.push({ path: m[3], ...(m[1] === "-" || m[2] === "-" ? { binary: true } : {}) });
    }
  }
  return { diff, files, resolved };
}

/**
 * What the pull request changed from `from` (the commit a finding was raised on) to `head`, the default branch's changes
 * left out (replayOnto; the plain diff when the replay cannot be made), for the finding check (finding-check.mjs): git's
 * diff, cut at `maxBytes`, or null when git could not make it.
 */
export async function answerDiff(mgit, { base, from, head, maxBytes = 1024 * 1024 }) {
  if (!from || !head || from === head) return "";
  try {
    for (const sha of [from, head]) await mirrorCommit(mgit, sha);
  } catch {
    return null;
  }
  const r = await replayOnto(mgit, { base, covered: from, head });
  const d = await mgit(["diff", "--no-color", "--no-ext-diff", "--no-textconv", r.why ? from : r.tree, head], { maxBytes });
  return d.code === 0 || d.truncated ? String(d.stdout) : null;
}

/**
 * A file's text at commit `sha` in Pendulum's mirror, for the finding check's windows (#721, finding-check.mjs): null
 * when the commit's tree has no file at `path` (git ls-tree lists nothing). Throws when the commit cannot be had, `path`
 * is no file there, or the file is over `maxBytes`.
 */
export async function fileAt(mgit, sha, path, { maxBytes = 2 * 1024 * 1024 } = {}) {
  await mirrorCommit(mgit, sha);
  const t = await mgit(["ls-tree", "-l", "-z", sha, "--", path]);
  if (t.code !== 0) throw new Error(`git ls-tree failed (${t.code})`);
  const entry = String(t.stdout).split("\0").find(Boolean);
  if (!entry) return null;
  // <mode> <type> <object> <size>\t<path>
  const m = /^\d+ (\w+) ([0-9a-f]+) +(-|\d+)\t([\s\S]*)$/.exec(entry);
  if (!m || m[1] !== "blob" || m[4] !== path) throw new Error(`${path} is no file at ${sha.slice(0, 7)}`);
  if (Number(m[3]) > maxBytes) throw new Error(`${path} is over ${maxBytes} bytes at ${sha.slice(0, 7)}`);
  const b = await mgit(["cat-file", "blob", m[2]], { maxBytes });
  if (b.code !== 0 || b.truncated) throw new Error(`git cat-file failed (${b.code})`);
  return String(b.stdout);
}

/**
 * git's `-U0` diff of `path` from `from` (the commit a finding was raised on) to `head`, in Pendulum's mirror: the moves
 * hunks.mjs newLine carries the finding's line through (#721). Unlike answerDiff it keeps the default branch's changes,
 * which move lines too. Throws when git cannot make it.
 */
export async function lineMoves(mgit, { from, head, path, maxBytes = 16 * 1024 * 1024 }) {
  for (const sha of [from, head]) await mirrorCommit(mgit, sha);
  const d = await mgit(["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", from, head, "--", path], { maxBytes });
  if (d.code !== 0 || d.truncated) throw new Error(d.truncated ? `the diff is over ${maxBytes} bytes` : `git diff failed (${d.code})`);
  return String(d.stdout);
}

/**
 * The PR body as it stood at `at` (#584), from github.mjs prBodyHistory's `history`: the newest version edited at or
 * before `at`, the body as it stands when it was never edited; null when that cannot be told (no `at`, a version a person
 * deleted from the history, a history that does not reach back to `at`). Line ends as `\n`.
 */
export function bodyAt(history, at) {
  const t = Date.parse(at);
  if (!history || !Number.isFinite(t)) return null;
  const lf = (s) => String(s).replace(/\r\n?/g, "\n");
  if (!history.revisions.length) return history.complete ? lf(history.now) : null;
  // GitHub's times are to the second. A version edited in the very second the finding was raised counts as before it:
  // the body's change then leaves that edit out, so an edit made in that second never counts as the answer's (fails closed).
  const v = history.revisions.find((r) => Date.parse(r.at) <= t);
  return v && typeof v.body === "string" ? lf(v.body) : null;
}

/**
 * git's diff of the PR body from `before` to `now` (#584), its hunks only: "" when they are the same, null when git
 * could not make it. Both texts are written to the mirror as blobs (`mgit`, the outbox's git): data, never run.
 */
export async function bodyDiff(mgit, before, now, { maxBytes = 256 * 1024 } = {}) {
  const lf = (s) => String(s ?? "").replace(/\r\n?/g, "\n");
  if (lf(before) === lf(now)) return "";
  const blob = async (text) => {
    const r = await mgit(["hash-object", "-t", "blob", "-w", "--stdin"], { input: lf(text) });
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const [a, b] = [await blob(before), await blob(now)];
  if (!a || !b) return null;
  // One line of context: a body is mostly long table rows, and the finding check's cap is for the change.
  const d = await mgit(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "-U1", a, b, "--"], { maxBytes });
  if (d.code !== 0 && !d.truncated) return null;
  const text = String(d.stdout);
  const hunk = text.search(/^@@ /m);
  return hunk < 0 ? null : text.slice(hunk);
}

/**
 * The finding check's `bodyDiffOf` (#584): `at` (when a finding was raised) to what the PR body changed since then
 * (bodyDiff), "" when nothing, null when that cannot be told. The history is read once (`read`, prBodyHistory), on the
 * first ask; a failed read is null for every finding.
 */
export function bodyChanges(mgit, read) {
  let history = null;
  return async (at) => {
    history ??= Promise.resolve()
      .then(read)
      .catch((e) => (log(`finding check: the PR body's history could not be read (${e?.status ?? e?.code ?? "error"})`), null));
    const h = await history;
    const before = bodyAt(h, at);
    return before === null ? null : bodyDiff(mgit, before, h.now);
  };
}

/**
 * Whether the PR's head still needs a review pass (#350), on every route: `first` (no Pendulum review yet), `covered`
 * (the head is the head Pendulum's review covers, or only a rebase of it: no second pass), or neither, when commits
 * were written after it (the work stage answering a Question, a maintainer's push, an answer pass that applied
 * maintainers' decisions or that the answer gate held): then `since` is the covered head and `diff` the changes since
 * it (sinceReview), or null for the whole PR. `head`: the head it was decided for; `answer` and `held`: coveredHead's.
 * `doubted` (#1120): the files the answer gate doubted (coveredHead `doubted`), while `head` is the head it judged or a
 * rebase of it, so nothing was written since that the gate did not judge (review.mjs reviewRead reads those files'
 * changes alone); else null. `mechanism` with it (#1828): those of them held for a new mechanism. `conflicts` (#1315): the files the covered head's merge with the default branch conflicts in,
 * `diff` holding each as it was resolved (sinceReview); `conflictOnly` with it: Pendulum's records prove the commits since
 * are a send-back's conflict stage's and nothing else (conflictOnly). `merges` (#1595): the default branch's merges the
 * review of a resolution names (mergesSince), among the commits since the covered head when those are what is read,
 * else (a first review, the whole PR read again) on the whole branch.
 */
export async function reviewScope(mgit, { reviews, comments, issue, base, head, maxBytes }) {
  const at = coveredHead({ reviews, comments, issue });
  if (!at) return { head, first: true, covered: false, since: null, diff: null, answer: false, merges: await mergesSince(mgit, { base, from: base, head }) };
  const s = await sinceReview(mgit, { base, covered: at.sha, head, maxBytes });
  const held = at.held == null ? {} : { held: at.held, review: at.review };
  if (s.rebase) return { head, first: false, covered: true, since: at.sha, diff: null, answer: at.answer, ...held };
  const judged = at.doubted && typeof s.diff === "string" && (at.doubted.to === head || (await sinceReview(mgit, { base, covered: at.doubted.to, head, maxBytes })).rebase);
  return { head, first: false, covered: false, since: at.sha, diff: s.diff, answer: at.answer, ...held, doubted: judged ? at.doubted.paths : null, ...(judged && at.doubted.mechanism ? { mechanism: at.doubted.mechanism } : {}), why: s.why ?? null, ...(s.conflicts ? { conflicts: s.conflicts, conflictOnly: conflictOnly(resolutionOf(comments, issue), at, head) } : {}), merges: await mergesSince(mgit, { base, from: typeof s.diff === "string" ? at.sha : base, head }) };
}

/**
 * #1595: the merges of the default branch (`base`, its head now) on the branch's own line after `from` up to `head`,
 * oldest first, read from the commits alone: each `{merge, ours, theirs, base}`, the merge commit, its first parent (the
 * branch before it), its second (the default branch's commit it brought in) and those two's merge base. What the review
 * of a resolution names (review.mjs resolutionBrief). A merge of anything else, or one git cannot read, is not listed;
 * nor is one whose tree is git's own merge of its parents, which resolved nothing. `from` the default branch's head
 * itself reads the whole branch: none of its merges is the default branch's own.
 */
export async function mergesSince(mgit, { base, from, head }) {
  const l = await mgit(["rev-list", "--first-parent", "--merges", "--reverse", "--parents", `${from}..${head}`]);
  if (l.code !== 0 || l.truncated) return [];
  const out = [];
  for (const [merge, ours, theirs, ...more] of String(l.stdout).split("\n").filter(Boolean).map((x) => x.split(" "))) {
    if (!theirs || more.length || (await mgit(["merge-base", "--is-ancestor", theirs, base])).code !== 0) continue;
    const own = await mgit(["merge-tree", "--write-tree", ours, theirs]);
    if (own.code === 0 && String(own.stdout).split("\n")[0].trim() === String((await mgit(["rev-parse", `${merge}^{tree}`])).stdout).trim()) continue;
    const mb = await mgit(["merge-base", ours, theirs]);
    if (mb.code === 0) out.push({ merge, ours, theirs, base: String(mb.stdout).split("\n")[0].trim() });
  }
  return out;
}

/**
 * Whether Pendulum's records prove `head` holds only a send-back's conflict resolution of the head its review covers
 * (#1315): its resolution record (`rec`, resolutionOf) starts at the covered head (`at`, coveredHead) and ends at `head`,
 * and the covered record names no held answer after it. The worker's rebase stage alone writes that record, and runs no
 * pass but its conflict pass and its fix passes; anything else (no record, another start, a commit after it, an answer
 * pass) is not proven, and the reviewer is told the commits since may hold other work.
 */
export const conflictOnly = (rec, at, head) => !!rec && !!at && !at.answer && rec.from === at.sha && rec.to === head;

/**
 * The saved session's running total for result.json: the last one a run of it reported with dollars, or for Codex with its tokens (a pass that ended
 * without a total keeps the one before), with every Codex sub-agent thread any of its runs counted (`children`), so the
 * stage that restores it counts neither again. Null when there is neither.
 */
function lineageTotal(id, records) {
  if (!id) return null;
  const runs = records.filter((r) => r?.sessionId === id && r.sessionTotal);
  // A Codex total is its tokens (usage.mjs sinceSession prices each pass's share), whether or not they were priced.
  const total = runs.filter((r) => typeof r.sessionTotal.usd === "number" || (r.harness === "codex" && runningTokens(r.sessionTotal.tokens))).at(-1)?.sessionTotal ?? null;
  const children = Object.assign(Object.create(null), ...runs.map((r) => (r.sessionTotal.children && typeof r.sessionTotal.children === "object" ? r.sessionTotal.children : {})));
  if (!Object.keys(children).length) return total;
  return { ...(total ?? { usd: null, tokens: null }), children: { ...children } };
}

/**
 * Until when (ms) the stage's prompt cache stays warm: its last harness pass that ran's end plus its cache's lifetime
 * (harness.mjs cacheLifetimeMs); null when no pass ran or its harness has none Pendulum sets. A decision record
 * (harness.mjs runDecision: no session, so no cache the next stage reads) is no pass.
 */
export function cacheWarmUntil(records = []) {
  const last = [...(records || [])].reverse().find((r) => Number.isFinite(Date.parse(r?.ended)) && !r.noRun && !r.decision);
  return last && Number.isFinite(last.cacheWarmMs) ? Date.parse(last.ended) + last.cacheWarmMs : null;
}

/**
 * Whether a stage's record (writeUsage's) shows its provider served a harness pass (`servedPasses`: a decision call's
 * output is no pass, and Pendulum reads no quota from one), no usage limit or refusal ending it, and no quota reading
 * reported: the account's harness or credential reports none (holds.mjs silent).
 */
export const servedSilent = (r) => !!r && !r.quota && ![r.usageLimit, r.limitRefused].some((x) => x && (x.harness ?? r.harness) === r.harness) && Number(r.servedPasses) - (Number(r.reviewer?.servedPasses) || 0) > 0;

/**
 * servedSilent for a review's reviewer on its own harness (#1077, the record's `reviewer`): its passes were served and
 * reported no reading, and no usage limit of its harness ended or Blocked the stage.
 */
export const reviewerSilent = (r) => !!r?.reviewer && !r.reviewer.quota && Number(r.reviewer.servedPasses) > 0 && r.usageLimit?.harness !== r.reviewer.harness && r.limitRefused?.harness !== r.reviewer.harness;

/** Whether a harness pass's record shows its provider served it: output, AI credits or premium requests. */
const served = (r) => [r?.tokens?.output, r?.aiu, r?.premiumRequests].some((v) => Number(v) > 0);

/**
 * The stage's quota reading (its decision records left out): each window as the last pass that reported it read it (usage.mjs quotaReading, harness.mjs
 * runHarness `quota`), {harness, windows}; null when no pass reported one. With `only`, that harness's readings alone
 * (#1077: a review's reviewer on its own harness reads another account's quota).
 */
export function stageQuota(records = [], only = null) {
  const windows = {};
  let harness = null;
  for (const r of records || []) {
    // A decision record (harness.mjs runDecision) carries no reading Pendulum reads: only the stage's harness passes.
    if (!r?.quota?.windows || r.decision || (only && r.quota.harness !== only)) continue;
    harness = r.quota.harness;
    Object.assign(windows, r.quota.windows);
  }
  return harness ? { harness, windows } : null;
}

/**
 * The usage record's `reviewer` (#1077): a review's reviewer on another harness than the stage's, from `r` ({harness,
 * account, harnessVersion, billing}) and the stage's run records: its account by name only, the reading its passes
 * reported (stageQuota of its harness) and how many of its passes the provider served.
 */
export function reviewerRecord(r, records = []) {
  const own = (records || []).filter((x) => x && !x.decision && x.harness === r.harness);
  const quota = stageQuota(own, r.harness);
  // Its dollars, within the stage's `usd` (null where a pass's are unknown).
  const merged = mergeUsage(own);
  const usd = !merged ? 0 : merged.usd === null ? null : Math.round(merged.usd * 1e6) / 1e6;
  return { harness: r.harness, account: stageAccountName(r.account ?? null), harnessVersion: r.harnessVersion ?? null, billing: r.billing ?? null, usd, ...(quota ? { quota } : {}), servedPasses: own.filter(served).length };
}

/** Write usage/result.json and return the merged record. */
/**
 * The usage record's worker-key fields: `workerKeyUsd` (the stage's spend through a relayed Vercel AI Gateway key, already in
 * `usd`), `harnessUsd` (the rest) and `workerKey` (the relay's own counts: calls, refusals, the Vercel AI Gateway's own budget or credits refusal as `gatewayRefused`, the calls of unknown cost as `unknown`, and its per-call log as `callLog`).
 * Empty when no relay ran.
 */
export function keyBreakdown(records, workerKey = null) {
  const recs = records.filter((r) => r && typeof r.workerKeyUsd === "number");
  if (!recs.length && !workerKey) return { fields: {}, extra: 0 };
  const inPasses = recs.reduce((s, r) => s + Math.max(0, r.workerKeyUsd), 0);
  // Spend the relay booked outside every pass (a call that finished after its pass ended): counted all the same.
  const extra = workerKey ? Math.max(0, (Number(workerKey.usd) || 0) - inPasses) : 0;
  const keyUsd = Math.round((inPasses + extra) * 1e6) / 1e6;
  const merged = mergeUsage(records)?.usd ?? null;
  const total = merged === null && !extra ? null : (merged ?? 0) + extra;
  return {
    extra,
    fields: {
      workerKeyUsd: keyUsd,
      harnessUsd: total === null ? null : Math.round(Math.max(0, total - keyUsd) * 1e6) / 1e6,
      ...(workerKey ? { workerKey: { calls: workerKey.calls, failed: workerKey.failed, capped: workerKey.capped, ...(workerKey.gatewayRefused ? { gatewayRefused: workerKey.gatewayRefused } : {}), ...(workerKey.unknown ? { unknown: workerKey.unknown } : {}), ...(workerKey.callLog ? { callLog: workerKey.callLog } : {}), refused: workerKey.refused } } : {}),
    },
  };
}

/** `{gatewayDecisionUsd, gatewayDecisionCalls}` from the stage's hosted decision records (adapters/decider.mjs HOSTED: either provider), or {} with none. */
export function gatewayDecisionFields(records) {
  const recs = (records || []).filter((r) => r?.decision && hostedOf(r.decider));
  if (!recs.length) return {};
  const priced = recs.filter((r) => typeof r.usd === "number" && Number.isFinite(r.usd));
  return { gatewayDecisionUsd: priced.length ? Math.round(priced.reduce((s, r) => s + Math.max(0, r.usd), 0) * 1e6) / 1e6 : null, gatewayDecisionCalls: recs.reduce((s, r) => s + (Number(r.calls) || 0), 0) };
}

export function writeUsage(usageDir, { harness, model, records, passes, exit, reason, credentialBasis, billing = null, harnessVersion = null, session = null, reentry = null, spendInProgress: inProgress = false, workerKey = null, ran = null, outage = null, usageLimit = null, memory = null, progressRun = null, account = null, standIn = false, rerun = null, judgeOnly = false, reviewPasses = 1, time = null, faults = null, reviewer = null, lfsRequests = [], env = process.env }) {
  mkdirSync(usageDir, { recursive: true });
  // Each pass's dollars to the millionth, as its ledger entry has them: every figure below is summed from these (#617).
  records = passMillionths(records);
  // A Block on the account's usage limit or quota with no reset reported (Copilot's always; Codex's with no snapshot in its
  // rollout): the provider's structured refusal on a pass (usage.mjs noResetLimit), never its prose. Automatic account
  // choice passes that account over for a while. A bug pass cannot cause the Block.
  const spent = exit === "blocked" && !usageLimit ? records?.find((r) => !BUG_CALLS.includes(r?.label) && noResetLimit(r?.refusal))?.refusal : null;
  const runs = (records || []).filter((r) => r && !r.decision);
  // Each harness's reading for its own account (#1077): the stage's, and a review's reviewer's on its own harness apart.
  const quota = stageQuota(records, reviewer?.harness ? harness : null);
  const warm = cacheWarmUntil(records);
  // No record: no run, a known $0.
  const merged = mergeUsage(records) || { harness, model, usd: 0, tokens: { input: null, output: null, cached: null, written: null }, basis: "no run", started: null, ended: null };
  const kb = keyBreakdown(records, workerKey);
  // Relayed calls of unknown cost outside every pass (one that ended after its pass did): one more run of unknown cost.
  const keyUnknownOutside = (Number(workerKey?.unknown) || 0) > (records || []).reduce((s, r) => s + (Number(r?.workerKeyUnknown) || 0), 0);
  const unknown = unknownOf([merged, ...(keyUnknownOutside ? [markUnknown({ usd: 0 }, "relay")] : [])]);
  const reviewed = ran && !standIn ? reviewerRuns(records, reentry?.keptReview?.review ? ran : null) : null;
  // The models the stage's decision calls ran on that it was configured with (a review's run on its reviewer model, #1293):
  // a gateway decider's own model is never published.
  const decided = ran ? decisionRuns(records).filter((m) => [ran.worker, ran.subagent, ran.reviewer].includes(m)) : [];
  const copilotSeen = ran && harness === "copilot" && !runs.some((r) => r.byok === true) ? copilotRan(records) : null;
  const ranSeen = copilotSeen && Object.hasOwn(copilotSeen, "reviewer") ? copilotSeen : reviewed ? { ...copilotSeen, reviewer: reviewed[0]?.model ?? null } : copilotSeen;
  const result = {
    harness,
    harnessVersion,
    model: mergeUsage(records?.filter((r) => !BUG_CALLS.includes(r?.label)))?.model ?? merged.model ?? model ?? null,
    // The Objective's three models as this stage ran them (choice.mjs ranWith), the harness, model and host labels that
    // chose them (none: the repository's defaults), the hosts its host labels opened, the worker's, the sub-agents' and the
    // reviewer's reasoning effort (null: the model's own), the reviewer's harness where it is not the work's (#1050) and the Pendulum
    // release that ran the stage. On Copilot a model its own
    // stream names (usage.mjs copilotRan) is the one recorded; null for one Pendulum left to the harness that it names none of.
    // The reviewer's model and effort are its calls' own (usage.mjs reviewerRuns): the first pass's, with `reviewers`
    // listing any others (bug pass or fallback). A stand-in keeps the stage's.
    // `decision`: the models its decision calls ran on (usage.mjs decisionRuns), so the ledger names them.
    ...(ran ? { ran: { ...ranModels(ran, ranSeen), labels: ran.labels ?? [], hosts: ran.hosts ?? [], effort: ran.effort ?? null, subagentEffort: ran.subagentEffort ?? null, ...(ran.rebaseEffort ? { rebaseEffort: ran.rebaseEffort } : {}), reviewerEffort: reviewed ? (reviewed[0]?.effort ?? null) : (ran.reviewerEffort ?? null), ...(reviewed?.length > 1 ? { reviewers: reviewed } : {}), ...(decided.length ? { decision: decided } : {}), ...(ran.reviewerHarness ? { reviewerHarness: ran.reviewerHarness } : {}), pendulum: pendulumBuild() } } : {}),
    // The account the stage ran on, by name only: a local account (accounts.mjs), or on GitHub Actions and the cloud
    // sandbox the account step's pick (PENDULUM_STAGE_ACCOUNT) when the workflow declares accounts; none otherwise.
    ...((stageAccountName(account) ?? stageAccountName(ran?.account ?? null)) ? { account: stageAccountName(account) ?? ran.account } : {}),
    // A review's reviewer on its own harness (#1077, reviewerRecord): its harness, account, CLI version and billing, its
    // quota reading and served passes, so each is kept for its own account.
    ...(reviewer?.harness ? { reviewer: reviewerRecord(reviewer, records) } : {}),
    // A pass through a bring-your-own-key provider (usage.mjs parseCopilot `byok`): its model ids are the provider's own
    // (an ARN can name an account), so no comment or card publishes the stage's model (logic.mjs stageSpendLine).
    ...(runs.some((r) => r.byok === true) ? { byok: true } : {}),
    usd: merged.usd === null && !kb.extra ? null : Math.round(((merged.usd ?? 0) + kb.extra) * 1e6) / 1e6,
    tokens: merged.tokens,
    models: merged.models ?? null,
    // With a relayed worker key the dollars are the harness's plus the key's, and the basis says so: added once already.
    basis: kb.fields.workerKeyUsd > 0 ? `${merged.basis}; plus ${kb.fields.workerKeyUsd} USD through the relayed worker key (workerKeyUsd), included in usd` : merged.basis,
    started: runs[0]?.started ?? merged.started ?? null,
    ended: runs.at(-1)?.ended ?? merged.ended ?? null,
    // Harness passes only: the stage's decision record (harness.mjs keepDecision) is in usd and tokens, never a run.
    runs: runs.length,
    // The harness passes its provider served (output, AI credits or premium requests): servedSilent reads it.
    servedPasses: runs.filter(served).length,
    passes,
    exit,
    reason,
    // A stage this machine's network ended (outageExit): the host it could not reach, the code and since when (ISO), and
    // for GitHub's spent rate limit its `reset` (ISO). A local serve reads it to resume the Objective once the host
    // answers or the reset has passed, or to Block it past OUTAGE.blockMs.
    ...(outage ? { outage } : {}),
    // A stage a harness's usage limit ended (usageLimitExit): the harness, the reset and when it was met (ISO). A local
    // serve reads it to start no stage on that harness until the reset, and to resume the Objective after it.
    ...(usageLimit ? { usageLimit } : {}),
    // One its loop paused for the machine's memory (stop.mjs stagePause), with the work pass's record as a usage limit's `continue`.
    ...(memory ? { memory } : {}),
    // A Block on a usage limit or quota with no reset reported (`spent` above): the harness and the window when named.
    ...(spent ? { limitRefused: { harness: spent.harness, ...(typeof spent.limitType === "string" ? { limitType: spent.limitType } : {}) } } : {}),
    // How much of its account's usage limits the provider reported used (stageQuota): a local serve keeps it with the
    // machine's holds, and automatic account choice prefers the account with the most left.
    ...(quota ? { quota } : {}),
    // Until when (ms) the stage's prompt cache stays warm (cacheWarmUntil): automatic account choice prefers this account
    // for the Objective's next stage until then.
    ...(warm !== null ? { cacheWarmUntil: warm } : {}),
    // The Git LFS files the agent asked for (#1074, lfs-request.mjs): each request's patterns, outcome and bytes downloaded.
    ...(lfsRequests?.length ? { lfsRequests } : {}),
    // The stage's progress comment's key (its run id), so a scorer given this record and the comment counts the stage once;
    // null when the stage had none (a stage the network ended before its comment, a local key only its reporter knows).
    progressRun: typeof progressRun === "string" && progressRun ? progressRun : null,
    // The route the stage ran on (backend.mjs stageRoute, from `env`, the stage's environment), which its spend line
    // records for the report (#570).
    ...(stageRoute(env) ? { route: stageRoute(env) } : {}),
    // A record Pendulum wrote for a stage whose own process wrote none (killed before it could): the stage's progress
    // comment, when there is one, is the better record of it, and a scorer given both keeps the comment's (withLines).
    ...(standIn ? { standIn: true } : {}),
    // How the stage's session started: {resumed, from, reason}; null when it ended before deciding.
    reentry,
    credential: credentialBasis,
    // What the known dollars are (usage.mjs BILLING): each pass's at its own kind (stamped as it ended, else passBilling
    // on the stage credential's `billing`), the relayed key's as `api`.
    usdByBilling: usdByBilling(records || [], billing, { extraKeyUsd: kb.extra }),
    // The kind its harness passes share (usage.mjs stageBilling; `unknown` when they differ or none ran): what the
    // scorer reads for the stage's harness dollars, the relayed key's being `api` in usdByBilling.
    billing: stageBilling(records || [], billing),
    // Its known dollars by pass (usage.mjs usdByPass: work, review, answer, fix and conflict passes, from their labels,
    // and its decision calls under `decision`), each with its runs of unknown cost and billing: what the finish card
    // breaks the stage down by (#517). The rest of `usd` (the exit record, the relay's spend outside every pass) is the
    // stage's own.
    ...((byPass) => (Object.keys(byPass).length ? { usdByPass: byPass } : {}))(usdByPass(records || [], billing)),
    // What the stage ran again (#517), its own record: the Block it is the first stage after and the pass kinds it ran
    // again (usage.mjs rerunRead), and a review stage started only to judge answers already made (review.mjs judgeOnly).
    ...((r) => (r ? { rerun: r } : {}))(rerunRead(rerun)),
    ...(judgeOnly === true ? { judgeOnly: true } : {}),
    // A review stage's review passes when more than one ran in it (#1527, review.mjs reviewHere): each a review round.
    ...(reviewPassesRead(reviewPasses) ? { reviewPasses } : {}),
    // A stage that ran no pass of a kind (usage.mjs PASS_KINDS: no work, review, answer, fix or conflict pass ran; a
    // decision call, the exit record and a pass that never ran are none): no round of any (#565), as its spend line says.
    ...((records || []).some((r) => r && !r.noRun && !r.decision && passKind(r.label)) ? {} : { noPass: true }),
    turns: merged.turns ?? null,
    // The stage's wall time in parts (#686, stage-time.mjs stageTime): the harness passes' wall time, and the model, tool,
    // sub-agent waiting, idle and other time in it from the harness stream's own times (null parts: its stream has none);
    // absent for a stage that ran no harness pass. Its spend line carries it to the finish card and the report.
    ...(time ? { time } : {}),
    // The stage's faults (#1110, faults.mjs stageFaults): the fault kinds it met, those no decider could judge, its failed
    // commands' count and its validation reds' identities. Its progress comment's faults line carries it to the report.
    ...(faults ? { faults } : {}),
    cache: cacheSummary(records),
    // Copilot: the premium requests and AI credits the stage used (the dollars are the credits at copilot_credit_usd).
    premiumRequests: merged.premiumRequests ?? null,
    aiCredits: merged.aiu ?? null,
    // The runs whose cost was not reported, and why (usage.mjs UNKNOWN_WHY): `usd` is the known dollars only, and the
    // daily sum and the scorecard say "plus N runs of unknown cost".
    ...unknown,
    // The Codex price table's date (usage.mjs parseCodex `priceTableDate`) when it priced any of the stage's runs.
    priceTableDate: (records || []).find((r) => r?.priceTableDate)?.priceTableDate ?? null,
    // Each pass's own figures (usage.mjs passLedger), which the merged ones above are summed from: `pendulum report` breaks
    // a stage's cost down by pass from it. Stored with the artifact (and in a local stage's usage folder); the progress comment carries it too, as numbers and labels beside the spend line (logic.mjs ledgerMarker).
    ledger: passLedger(records || [], billing),
    // Codex sub-agent threads the stage's runs spawned, each run's own share (already in usd and tokens above).
    ...(records.some((r) => r?.subAgents?.length) ? { subAgents: records.flatMap((r) => (r?.subAgents || []).map((t) => ({ ...t, run: r.label ?? null }))) } : {}),
    session,
    // The saved session's running total as Pendulum last read it (runHarness), for the stage that restores it (clampTotal).
    // Not this stage's spend: it is one session's total as its harness reports it, so it spans every earlier stage that
    // ran the session, leaves out the other sessions this stage ran (a reviewer's own, a fresh thread), a Codex session's
    // sub-agent threads (each in `children`) and the worker key, and after a pass with no total stays at the last one.
    sessionTotal: lineageTotal(session?.id, records),
    // Counted by the dispatcher from the progress comment's spend line, not from this record (dispatch.mjs todaysSpend).
    ...(inProgress ? { spendInProgress: true } : {}),
    // The spend through a relayed Vercel AI Gateway key (gateway-relay.mjs), already in `usd`: broken out beside the harness's own.
    ...kb.fields,
    // The known dollars of the stage's Vercel AI Gateway decision calls (decider.mjs gatewayDecisionRecord), already in `usd`:
    // broken out, so the bench adds them to a Codex stage's tokens it prices again from its own table.
    ...gatewayDecisionFields(records),
    // The stage process's GitHub calls up to this record (github.mjs processCalls, #896): by purpose, the 304s apart, and
    // the lowest quota left per token, so a run at scale is checked against GitHub's limits from counts, not estimates.
    githubCalls: processCalls(),
  };
  // Stored for 90 days with the artifact: no held secret (a worker secret's value) in its reason or anywhere else.
  const stored = redactSecrets(result);
  writeOwn(join(usageDir, "result.json"), `${JSON.stringify(stored, null, 2)}\n`);
  return stored;
}

/** A mention asks for a token even after a failed mint. Its POST uses the same hold and fallback as every issue record. */
export function noticePost({ notice, token, what, post }) {
  return post({ token, ping: notice && what });
}

/**
 * The Question comment on the issue (applyExit), as the comments that carry it: `[{mark, body}]`, each within GitHub's
 * limit with its marker line (GITHUB_COMMENT_MAX). A question the PR body holds is answered on the issue or the PR, then
 * the PR marked ready: the review job applies the answer. One asked on the issue (`askOnIssue`: the plan-time Question,
 * one-repo.mjs) is answered on the issue only, where a maintainer's comment or the re-applied label reruns the worker;
 * marking the PR ready would start the review, which merges the part done so far without the work the run stopped before.
 * The comment holds the Question whole (#1225): `question` (logic.mjs openQuestion's, when `reason` is its short form),
 * else `reason`, sanitised (handoff.mjs sanitize) and never cut. Past one comment's room, it goes on in the comments
 * after the first, under their own marker (`question-part`), each part in a code block so every character reads as
 * written; the first says how many.
 */
export function questionComments({ issue, runId, progressUrl = null, at = "", stage = "work", reason, question = "", pr = null, askOnIssue = false, whole: done = false }) {
  const form = questionForm({ pr, askOnIssue });
  const strip = (t) => String(t || "").replace(/^question:\s*/i, "");
  const whole = strip(sanitize(question || reason, { max: Infinity }));
  const how = questionAnswer({ pr, askOnIssue });
  // Its record last: the stage and the short form, which `pendulum status` reads (status.mjs questionOf) beside the comment's link.
  const record = `\n${recordLine("question", { stage, text: strip(reason), ...(done === true ? { whole: true } : {}) })}`;
  const tail = `${how ? `\n\n${how}` : ""}${progressLink(progressUrl)}${record}`;
  const first = questionMarker(issue, { stage, runId, form });
  const fits = (mark, body) => mark.length + 1 + body.length <= GITHUB_COMMENT_MAX;
  const one = `${at}Question (${stage}): ${whole}${tail}`;
  if (fits(first, one)) return [{ mark: first, body: one }];
  // A fence longer than any run of backticks in the question, so no part closes its code block early.
  let run = 0;
  let longest = 0;
  for (const c of whole) longest = Math.max(longest, (run = c === "`" ? run + 1 : 0));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const block = (part) => `\n\n${fence}\n${part}\n${fence}`;
  const partMark = (i) => marker(issue, "question-part", `${stage}:${runId}:${i}`);
  const head = (i, n) => (i === 1 ? `${at}Question (${stage}), whole across ${n} comments, part 1 of ${n}:` : `Question (${stage}), part ${i} of ${n}:`);
  // The room each part has: the comment's limit less its frame at the largest count, grown until the count holds.
  for (let n = 2; ; n += 1) {
    const frame = Math.max(first.length + 1 + head(1, n).length + block("").length + tail.length, partMark(n).length + 1 + head(n, n).length + block("").length);
    const room = GITHUB_COMMENT_MAX - frame;
    const parts = [];
    for (let at0 = 0; at0 < whole.length; ) {
      let end = Math.min(whole.length, at0 + room);
      // Never between the two halves of a surrogate pair.
      const unit = whole.charCodeAt(end - 1);
      if (end < whole.length && unit >= 0xd800 && unit <= 0xdbff) end -= 1;
      parts.push(whole.slice(at0, end));
      at0 = end;
    }
    if (parts.length > n) continue;
    const total = parts.length;
    return parts.map((part, k) => (k === 0 ? { mark: first, body: `${head(1, total)}${block(part)}${tail}` } : { mark: partMark(k + 1), body: `${head(k + 1, total)}${block(part)}` }));
  }
}

/**
 * How a Question is answered, as its notice says it (questionComments) and the progress comment's card repeats it: the
 * form (logic.mjs questionForm) decides the instruction, as it decides what resumes the Objective. "" for a question
 * asked on the issue with no PR (its notice says where already).
 */
export function questionAnswer({ pr = null, askOnIssue = false }) {
  if (questionForm({ pr, askOnIssue }) === "pr") return `PR #${pr.number} is a draft until it is answered. Answer in a comment on the issue or the PR, then mark the PR ready.`;
  if (askOnIssue) return pr ? `PR #${pr.number} stays a draft: answer here on the issue, not by marking it ready, which would start its review and merge it without the rest of the work.` : "";
  return "Answer in a comment on the issue.";
}

/**
 * The exit line's step (progress-card.mjs, `exit`): the stage's exit and reason and, from the exit the stage applied
 * (`applied`: applyExit's arguments and the exit it applied), how a person goes on: a Block's way on (`next`: nextStep's
 * code), a Question's form (logic.mjs questionForm) and its PR; `resetAt`, a pause's usage limit reset (ISO); `rebase`,
 * a send-back rebase stage's rebase line (rebaseExitLine), for the card's headline; `event`, a wait's kind (a reconcile.mjs
 * exit record's), for the card's action line.
 */
export function endStep({ issue, exit, reason = "", whole = false, applied = null, resetAt = null, rebase = null, event = null }) {
  const a = applied && applied.exit === exit ? applied : null;
  const out = { step: "exit", exit, reason: reason || "", issue, ...(rebase ? { rebase } : {}), ...(whole ? { whole } : {}) };
  if (a && exit === "blocked") out.next = a.next || nextOf(a.cause ?? "pendulum");
  if (a && exit === "question") Object.assign(out, { form: questionForm({ pr: a.pr ?? null, askOnIssue: !!a.askOnIssue }), pr: a.pr?.number ?? null, ...(a.whole === true ? { whole: true } : {}) });
  if (resetAt && Number.isFinite(Date.parse(resetAt))) out.resetAt = Date.parse(resetAt);
  if ((exit === "waiting" || exit === "paused") && event) out.event = event;
  return out;
}

/**
 * The exit `applyExit` applied, for endStep: its arguments, with the exit it applied (a Question GitHub would not draft
 * is applied as a Block with no PR, cause `pendulum`).
 */
export function appliedExit(args, result) {
  if (!args || !result?.exit) return null;
  return result.exit === args.exit ? { ...args } : { ...args, exit: result.exit, pr: null, cause: "pendulum", next: null, askOnIssue: false };
}

/**
 * Whether a Blocked notice's way on is a resume or a restart, said plainly, since the two look alike and a restart
 * throws away paid work: a resume goes on from `pendulum/<issue>` and its PR; `pendulum:restart`
 * discards them (stop.mjs restartObjective, whose record names the commit that restores the branch). `next`, decided on
 * structure: `resume` (the stop is outside the work: every cause but `work`), `work` (the work itself stopped: resume
 * once its cause is fixed, restart only to redo it), `restart` (a restart was asked for and could not finish), `replan`
 * (no plan ledger to go on from: only a restart plans it again), `none` (neither gets past the stop: an untrusted author). A `delivered` PR (out of draft when the stage Blocked) is named so.
 * A resume names its command (activation.mjs resumeHow), with `repo` (`OWNER/NAME`) when given.
 */
export function nextStep({ issue, pr = null, next = "resume", delivered = false, repo = null }) {
  const how = resumeHow(issue, repo);
  const branch = `\`pendulum/${issue}\``;
  const kept = pr ? `${branch} and PR #${pr.number}` : branch;
  const lost = pr ? `${delivered ? "the delivered " : ""}PR #${pr.number} with its review, the commits on ${branch} and the spend on them` : `the commits on ${branch}, if any, and the spend on them`;
  if (next === "none") return "Neither a resume nor a restart gets past this: both check the issue's author again.";
  if (next === "restart") return `To keep the work instead of restarting, resume from ${kept}: ${how}.`;
  if (next === "replan") return `Restart, don't resume: a resume meets the same missing plan ledger. \`pendulum:restart\` plans the Objective again from its text; it discards ${lost}.`;
  if (next === "work") return `Resume once the cause is fixed, from ${kept}: ${how}. Restart (\`pendulum:restart\`) only when the work itself must be redone from the issue's text: a restart discards ${lost}.`;
  return `Resume, don't restart: the stop is outside the work. Once its cause is fixed or has passed, resume from ${kept}: ${how}. \`pendulum:restart\` would discard ${lost}, and gain nothing.`;
}

/** The way on (nextStep) a Block's cause (logic.mjs BLOCK_CAUSES) gives: `work` for the work's own, `resume` for any other. */
export const nextOf = (cause) => (cause === "work" ? "work" : "resume");

/**
 * The Block a Question exit makes when GitHub would not draft its PR (`error`, setDraft's): `{reason, fix}`, naming the
 * PR and the question `reason` asked, so the Question is not asked beside a ready PR serve would review as its answer.
 */
export function undraftedBlock(pr, error, reason) {
  const code = Number.isInteger(error.status) && error.status > 0 ? `HTTP ${error.status}` : error.transport ? "network" : String(error.message || "error").slice(0, 160);
  return {
    reason: `PR #${pr.number} could not be made a draft for its Question (${code}), so the Question is not asked; the question was: ${reason.replace(/^question:\s*/i, "")}`,
    fix: `Fix by letting Pendulum's token convert PR #${pr.number} to a draft, or by making it one by hand, then resume.`,
  };
}

/** What the Blocked notice adds when the repository's own setup or install command made the Block (commands-resume.mjs commandsResume). */
export const COMMANDS_RESUME_NOTE = "Pendulum also resumes it by itself, once for each change of the setup, install or validation settings its stages run with.";

/** What the Blocked notice adds when a fix pass's progress got no judgement (`unjudged`, reconcile.mjs ownResume). */
export const OWN_RESUME_NOTE = "Pendulum also resumes it by itself, once, when another version of Pendulum runs.";

/**
 * The Blocked notice's line: the stage, the reason, what fixes it, which is `fix` when the stage knows better than a
 * push or an edit (objective-trust.mjs AUTHOR_FIX: an untrusted author is fixed by no edit), and whether to resume or
 * restart (nextStep; `next` defaults to the cause's, nextOf), the resume's command naming `repo` when given.
 */
export const blockedLine = ({ issue, pr = null, stage, reason, fix = null, delivered = false, cause = "pendulum", next = null, repo = null, commands = false, unjudged = false }) => {
  // A reason that ends in a list (#1234: the checkout's reflog) keeps the rest in a paragraph of its own.
  const listed = reason.includes("\n");
  const draft = pr ? (delivered ? `PR #${pr.number} was delivered; it is a draft until this is fixed.` : `PR #${pr.number} is a draft with what exists.`) : "";
  return `Blocked (${stage}): ${reason}${pr || listed || /[.!?]$/.test(reason) ? "" : "."}${draft ? (listed ? `\n\n${draft}` : ` — ${draft}`) : ""}${listed ? "\n\n" : " "}${fix || `Fix by pushing to \`pendulum/${issue}\` or editing the issue.`}\n\n${nextStep({ issue, pr, delivered, next: next || nextOf(cause), repo })}${commands ? `\n\n${COMMANDS_RESUME_NOTE}` : ""}${unjudged ? `\n\n${OWN_RESUME_NOTE}` : ""}`;
};

/**
 * The Block doctor's FAIL rows (doctor.mjs: name, detail, fix) make, cause `setup`: the reason names each failing check
 * once with what it found, and the fix is the step each row names. A push or an edit to the
 * issue fixes no secret or setting, so the generic fix line never stands for it.
 */
export function doctorBlock(rows) {
  const reason = rows.map((c) => (c.detail ? `${c.name}: ${c.detail}` : c.name)).join("; ");
  const steps = rows.map((c) => String(c.fix || "").trim().replace(/[.\s]+$/, "")).filter(Boolean);
  const fix = `Fix: ${steps.length ? steps.join("; ") : "the step `/pendulum:pendulum-doctor` names"}.`;
  return { reason, fix, cause: "setup", stage: "doctor" };
}

/**
 * Apply an exit to GitHub: its exit record (reconcile.mjs writeExit: the kind, the PR, the plan items a work stage's PR
 * claims (`delivers`, ledger.mjs), the reason), the PR's draft state, the one comment and the review request. What happens next is not decided
 * here: the next reconcile reads the record, and the state label and the card are drawn from it (reconcile.mjs settle).
 * `pr` may be null on blocked. `followed`: the merged PR whose merge a Block follows (a split's cap).
 * `notice` (local mode with a Pendulum App, app-token.mjs noticeMinter): the notices that @mention `notify` post as the
 * App, since local mode writes as the operator and GitHub notifies no one of their own mention (#2522).
 * `cause` (logic.mjs BLOCK_CAUSES) goes on a Blocked notice as its cause line (blockMarker, with `pr`'s number: overtakenBlock), for the bench scorer, and
 * decides whether the notice says to resume or restart (nextStep), unless `next` says it. `commands`: the digest of the
 * command settings the stage ran with (commands-resume.mjs commandsDigest), given only for a Block the repository's own setup or
 * install command made: Pendulum resumes that one by itself once they change (commandsResume). Returns the exit applied and
 * its reason: a Question whose PR GitHub would not draft is applied as a Block (cause `pendulum`).
 */
/** Who a notice tells, `notify` as its first words, or nothing. */
const mention = (notify) => (notify ? `@${notify} ` : "");
const progressLink = (url) => url ? `\n\n[Progress card](${url})` : "";

/** A Blocked notice's text after its marker (applyExit, sayBlock): who it tells, blockedLine, the last output, the cause line. */
export function blockedBody({ issue, progressUrl = null, pr = null, stage, reason, detail = "", fix = null, delivered = false, cause = "pendulum", next = null, repo, notify, commands = false, unjudged = false, key = null }, now = new Date()) {
  const body = `${mention(notify)}${blockedLine({ issue, pr, stage, reason, fix, delivered, cause, next, repo: repo.full, commands, unjudged: unjudged === true && cause === "pendulum" })}${progressLink(progressUrl)}${detail ? `\n\n<details><summary>Last output</summary>\n\n\`\`\`\n${String(detail).slice(-DETAIL_CHARS).replace(/\`\`\`/g, "\`\`'")}\n\`\`\`\n</details>` : ""}\n${blockMarker(cause, pr?.number, { stage, reason, next: next || nextOf(cause) })}`;
  // Status orders repeated Blocks by the notice's last edit.
  return key ? `${body}\n<!-- ${now.toISOString()} -->` : body;
}

/**
 * Post the notice, and the finish card, of a Block whose record stands without one (reconcile.mjs blockUnsaid), from
 * that record alone: the caller holds the Objective's lease, and the comments are read afresh, so it is posted once. An
 * outage's mentions no one, as the stage's own does. Returns whether it posted.
 */
export async function sayBlock(repo, issue, notify, { token, notice = null }) {
  const writersKnown = await primeWriters(repo, { token });
  const comments = await listComments(repo, issue, { token, fresh: true });
  const r = blockUnsaid(comments, issue, { writersKnown });
  if (!r) return false;
  const { stage, reason = "", cause = "pendulum", next = null } = r;
  const body = blockedBody({ issue, progressUrl: stageCardOf(comments, issue)?.url, pr: r.pr ? { number: r.pr } : null, stage, reason, cause, next, repo, notify: cause === "outage" ? null : notify, commands: !!r.commands, unjudged: r.unjudged });
  await noticePost({ notice, token, what: "Blocked notice", post: (o) => upsertComment(repo, issue, lateBlockMark(issue, r), body, o) });
  await stateCard(repo, issue, { exit: "blocked", reason, next: next || nextOf(cause), cause }, { token });
  return true;
}

/** sayBlock for a Question asked on the issue whose record stands without its notice (reconcile.mjs questionUnsaid), whole as the record holds it. */
export async function sayQuestion(repo, issue, notify, { token, notice = null }) {
  const writersKnown = await primeWriters(repo, { token });
  const comments = await listComments(repo, issue, { token, fresh: true });
  const r = questionUnsaid(comments, issue, { writersKnown });
  if (!r) return false;
  for (const { mark, body } of lateQuestion(issue, r, notify, stageCardOf(comments, issue)?.url)) await noticePost({ notice, token, what: "Question notice", post: (o) => upsertComment(repo, issue, mark, body, o) });
  await stateCard(repo, issue, { exit: "question", reason: r.reason, form: r.form, whole: r.whole === true }, { token });
  return true;
}
/** The notice (questionComments) of the Question record `r`, one per record whichever pass posts it. */
export const lateQuestion = (issue, r, notify, progressUrl = null) => questionComments({ issue, progressUrl, runId: String(Date.parse(r.at)), at: mention(notify), stage: r.stage, reason: r.reason, question: r.question, pr: r.pr ? { number: r.pr } : null, askOnIssue: !!r.pr || r.whole === true, whole: r.whole === true });

/** How long a Blocked or Question end waits on its finish card (stateCard) before it goes on without it. */
export const STATE_CARD_MS = 20_000;
/**
 * The Objective's finish card for a Blocked or Question end (finish-card.mjs endCard), wherever the exit is applied (a
 * stage, the dispatcher, a launcher, the local loop), so the card always says the latest state; never on an outage,
 * which may not reach GitHub, and bounded (STATE_CARD_MS) so it never holds the end's own outputs. Never throws. A stage
 * writes it after its exit line (`card: false` to applyExit), so the card reads the stage's final spend line.
 */
export async function stateCard(repo, issue, { exit, reason, form = null, next = null, whole = false, cause = null }, { token }) {
  if (cause === "outage") return;
  await endCard(repo, issue, { token }, { exit, reason, form, next, whole, appId: input("app_id") || process.env.PENDULUM_LOCAL_APP_ID || process.env.PENDULUM_NOTICE_APP_ID || null, log, timeoutMs: STATE_CARD_MS }).catch((e) => log(`#${issue}: the ${exit} card was not written (${String(e?.message || e).slice(0, 120)})`));
}

/**
 * Whether a write GitHub failed with `e` provably did nothing: it never left this machine, the rate limit turned it away
 * (github.mjs notDone), or GitHub refused it with a 4xx. A 5xx or a lost answer may have landed: writeExit's POST has no
 * check for a comment that landed.
 */
export const refusedOutright = (e) => notDone(e) || (Number.isInteger(e?.status) && e.status >= 400 && e.status < 500);

/**
 * A Block's writes to its PR (applyExit): its exit record (`record()`), then the PR back to draft (`draft(true)`, a
 * failure logged). The record first: a Block whose record never reached GitHub (its writes refused) leaves its PR as it
 * was, so the next pass reads the stage as lost and resumes it. A PR drafted with no record behind it reads as a
 * person's hold (reconcile.mjs inReview), which nothing ends. Last its notice (`say()`),
 * a failure logged: the Block is on record by then, so the exit is applied, and a later pass posts the notice from the
 * record (reconcile.mjs blockUnsaid, sayBlock). Thrown, it would read to the stage as an exit that failed, whose second
 * Block would take the record's place.
 */
export async function blockWrites({ pr, record, draft, say = async () => {} }) {
  await record();
  if (pr) await draft(true).catch((e) => log(`draft: ${String(e?.message || e).slice(0, 120)}`));
  await say().catch((e) => log(`Blocked notice: ${String(e?.message || e).slice(0, 120)}; a later pass posts it from the record`));
}

/**
 * A Question's exit record (`record()`) after its PR was drafted for it: a Question record with a ready PR reads as its
 * answer, so the draft cannot come second. A record GitHub refused outright (refusedOutright) takes a PR that was ready
 * (`pr.draft` false) back out of draft (`draft(false)`), so no drafted PR waits with no record behind it, then throws
 * the refusal. A record that may have landed (a 5xx, a lost answer) leaves the draft: undone, a landed Question record
 * with a ready PR would read as its answer.
 */
export async function questionWrites({ pr, record, draft }) {
  await record().catch(async (e) => {
    if (pr?.draft === false && refusedOutright(e)) await draft(false).catch((x) => log(`draft undo: ${String(x?.message || x).slice(0, 120)}`));
    throw e;
  });
}

/**
 * A Block's own fields on its exit record (applyExit): its `cause`, its way on (`next`, else the cause's: nextOf).
 * `launch`: true on a Block of Pendulum's own whose stage's newest harness pass never started in its sandbox
 * (`unstarted`: harness.mjs stageUnstarted); Pendulum resumes that one by itself (reconcile.mjs launchResume).
 */
export const blockFields = ({ cause, next = null, commands = null, unjudged = false, unstarted = stageUnstarted() }) => ({ cause, next: next || nextOf(cause), ...(commands ? { commands } : {}), ...(unjudged === true && cause === "pendulum" ? { unjudged: true } : {}), ...(cause === "pendulum" && unstarted ? { launch: true } : {}) });

// Exit records share one comment. Longer lists belong in the notice.
const EXIT_REASON_CHARS = 2000;

export async function applyExit(repo, { issue, pr, exit, reason, question = "", detail = "", notify, stage = "work", key = null, askOnIssue = false, fix = null, cause = "pendulum", next = null, card = true, delivers = null, followed = null, commands = null, unjudged = false, rebase = false, whole = false, drawn = true, maxParts }, { token, notice = null, holder = undefined }) {
  // The split's cap the drawn state reads (reconcile.mjs partCap): checked first, so no exit is half written without it.
  partCap(maxParts);
  // The reason and the output can carry the harness's words (its exit record, a command's output): published as
  // Pendulum, they are sanitised like every other harness text (handoff.mjs sanitize). A Question's comment holds it
  // whole (questionComments, which sanitises it uncut): `question`, else the reason as given.
  question = question || reason || "";
  // A Block of the repository's own commands (the install, validation) with no fix of its own: the hosts Pendulum's
  // proxy refused them in this stage, as the fix that allows them (backend.mjs refusedFix, #1372).
  if (exit === "blocked" && commands && !fix) fix = backend().sandbox.refusedFix();
  reason = sanitize(reason || "", { max: EXIT_REASON_CHARS });
  detail = sanitize(detail || "", { max: 4000 });
  const at = mention(notify);
  const postNotice = (what, post) => noticePost({ notice, token, what, post });
  // The exit's one fact about what happens next: its record (reconcile.mjs writeExit). The label and the card are then
  // drawn from it (settle), never set here.
  const record = (fields) => writeExit(repo, issue, { kind: exit, stage, pr: pr?.number ?? null, reason, delivers, followed, rebase, ...fields }, { token });
  const draw = () => settleState(repo, issue, { token }, { maxParts, ...(holder ? { holder } : {}) }, { note: log }).catch((e) => log(`state: ${String(e?.message || e).slice(0, 120)}`));
  // One comment per run (not per stage): a second notice must be a new comment so the @mention notifies again.
  const runId = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT || 1}` : String(Date.now());
  if (exit === "blocked") {
    // Delivered means an open PR out of draft (worker.mjs): the notice says so, since the Block puts it back to draft.
    const delivered = pr?.draft === false;
    const say = async () => {
      const progressUrl = (await draw())?.facts?.progress?.url;
      // `key` names a Block whose repeats are one condition (local mode's git-identity): each repeat updates that comment.
      const body = blockedBody({ issue, progressUrl, pr, stage, reason, detail, fix, delivered, cause, next, repo, notify, commands: !!commands, unjudged, key });
      // A pass that read the record before this notice posted it already (sayBlock): this one takes its place.
      const late = await listComments(repo, issue, { token, fresh: true }).then((list) => {
        const last = exitsOf(list, issue).records?.at(-1);
        const mark = last && lateBlockMark(issue, last);
        return mark && list.some((c) => recordAuthor(c) && (c.body || "").startsWith(mark)) ? mark : null;
      }).catch(() => null);
      await postNotice("Blocked notice", (o) => upsertComment(repo, issue, late ?? marker(issue, "blocked", key || `${stage}:${runId}`), body, o));
    };
    await blockWrites({ pr, record: () => record(blockFields({ cause, next, commands, unjudged })), draft: (on) => setDraft(repo, pr.number, on, { token }), say });
    if (card) await stateCard(repo, issue, { exit, reason, next: next || nextOf(cause), cause }, { token });
    return { exit, reason };
  }
  if (exit === "question") {
    // A Question's PR is a draft until it is answered: a Question's PR out of draft is read as the answer (#339,
    // reconcile.mjs), so a PR GitHub kept ready would be asked again on every tick. One it would not draft Blocks once
    // instead, naming it.
    const undrafted = pr ? await setDraft(repo, pr.number, true, { token }).then(() => null, (e) => e || new Error("draft failed")) : null;
    if (undrafted) {
      log(`draft: ${String(undrafted.message || undrafted).slice(0, 120)}`);
      // GitHub's rate limit or its outage (github.mjs outlasted), not the token's draft permission: the stage ends on it.
      if (unreachable(undrafted)) throw undrafted;
      // No PR to the Block: it would try the same draft again, and say the PR is one.
      return applyExit(repo, { maxParts, issue, pr: null, exit: "blocked", ...undraftedBlock(pr, undrafted, reason), notify, stage, cause: "pendulum" }, { token, notice, holder });
    }
    // Where it is answered (logic.mjs questionForm): its notice's text, its marker, its record, and so whether a
    // maintainer's comment alone resumes it (reconcile.mjs), all come from this one decision.
    const form = questionForm({ pr, askOnIssue });
    await questionWrites({ pr, record: () => record({ form, whole, question: sanitize(question, { max: Infinity }) }), draft: (on) => setDraft(repo, pr.number, on, { token }) });
    const progressUrl = (await draw())?.facts?.progress?.url;
    // A question asked on the issue is answered there, never on the PR: no review request for it.
    if (pr && notify && form === "pr") await requestReviewers(repo, pr.number, [notify], { token }).catch((e) => log(`review request: ${e.message.slice(0, 120)}`));
    // The Question goes on the issue when it is asked there (no PR carries it, or `askOnIssue`: a question the PR body
    // does not hold), and when GitHub refuses a review request to the PR's own author, who is the operator in local
    // mode: then the App's comment says it.
    if (form === "issue" || (notice && notify && pr.user?.login?.toLowerCase() === notify.toLowerCase())) {
      // In order: a question past one comment goes on in the comments after the first.
      for (const { mark, body } of questionComments({ issue, progressUrl, runId, at, stage, reason, question, pr, askOnIssue, whole })) {
        const posted = await postNotice("Question notice", (o) => upsertComment(repo, issue, mark, body, o)).then(
          () => true,
          (e) => log(`Question notice: ${e.message.slice(0, 120)}`),
        );
        if (!posted) break;
      }
    }
    if (card) await stateCard(repo, issue, { exit, reason, form, whole, cause: null }, { token });
    return { exit, reason };
  }
  if (exit === "delivered") {
    await record({});
    // `drawn` false: the caller reads the facts next and draws the state from them (act.mjs endStage).
    if (drawn) await draw();
    return { exit, reason };
  }
  throw new Error(`unknown exit ${exit}`);
}

/**
 * The running stage's stop (stop.mjs): its Objective's label came off, its issue closed or a restart was asked for
 * (`cause`). Every harness pass is ended and none starts after; the stage's flow parks at its next step (stop.mjs
 * holdIfStopped). Nothing more when the stage had committed to its own exit (an exit being applied, a merge: false) or
 * was ending already (false). Otherwise its passes get up to `settleMs` to end and what they left is reaped (the
 * backend's sandbox.reap); its records are every pass this process ran, a pass ended before it reported dollars as a
 * run of unknown cost and one still running too (stop.mjs stoppedRecords); and
 * `finish("stopped", reason)` writes the stage's end (its usage, its spend line, its last progress line) before
 * anything else. Only then is the Objective left stopped (stop.mjs applyStop: `pr`, else the branch's open PR, a draft),
 * for at most `tidyMs`: the dispatcher's stopped pass finishes what it did not. Past `exitMs` from the stop, with the
 * end not written, `endNow(records)` writes it synchronously and `exit(1)` ends the process; the caller exits after a
 * true answer.
 */
export async function stopStage({ cause, label, repo, issue, pr = undefined, records, finish, opts, settleMs = STOP_SETTLE_MS, tidyMs = STOP_TIDY_MS, exitMs = STOP_EXIT_MS, endNow = null, exit = (code) => process.exit(code), tidy = applyStop }) {
  requestStageStop(cause);
  if (exitCommitted() || !claimExit()) return false;
  const reason = stopText(cause, label);
  log(`#${issue}: ${reason}; stopping the stage`);
  let ended = false;
  const recordsNow = () => stoppedRecords(stagePasses(), openPasses());
  const backstop = setTimeout(() => {
    if (!ended) {
      try {
        endNow?.(recordsNow(), reason);
      } catch (e) {
        log(`the stopped stage's end could not be written in time: ${String(e?.message || e).slice(0, 120)}`);
      }
    }
    exit(1);
  }, exitMs);
  try {
    const until = Date.now() + settleMs;
    while (passesRunning() > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
    // A pass not returned yet may have ended already, its record booked (harness.mjs runPass: the relay's last lookups):
    // only one still open (openPasses) counts as a run of unknown cost.
    if (passesRunning() > 0) {
      const open = openPasses().filter((p) => !p.decision).length;
      const secs = Math.round(settleMs / 1000);
      log(open ? `${open === 1 ? "a harness pass still runs" : `${open} harness passes still run`} ${secs} s after the stop; ${open === 1 ? "it counts" : "they count"} as ${open === 1 ? "a run" : "runs"} of unknown cost` : `a harness pass that ended is still finishing ${secs} s after the stop; its record and cost are kept`);
    }
    await backend().sandbox.reap().catch((e) => log(`reap: ${String(e?.message || e).slice(0, 120)}`));
    records.splice(0, records.length, ...recordsNow());
    await stoppedEnd({ cause, label, repo, issue, pr, finish, opts, tidyMs, onEnded: () => (ended = true), tidy });
    return true;
  } catch (e) {
    // The end could not be written the usual way: what is known is written now, as the backstop would.
    if (!ended) {
      ended = true;
      endNow?.(recordsNow(), reason);
    }
    throw e;
  } finally {
    ended = true;
    clearTimeout(backstop);
  }
}

/**
 * A stopped stage's end (stopStage, and a review stage whose merge pass found the Objective stopped): `finish("stopped",
 * reason)` first (its usage, its spend line, its last progress line; `paused` for its loop's pause, stop.mjs stagePause,
 * or `memory limit`, which the loop Blocks), then the Objective left stopped (`tidy`, stop.mjs
 * applyStop) for at most `tidyMs`: the dispatcher's stopped pass finishes what the tidy did not.
 */
export async function stoppedEnd({ cause, label, repo, issue, pr = undefined, finish, opts, tidyMs = STOP_TIDY_MS, onEnded = () => {}, tidy = applyStop }) {
  const exit = stopExit(cause);
  if (exit !== "stopped") {
    await finish(exit, stopText(cause), null, null, { event: cause });
    onEnded();
    return;
  }
  await finish("stopped", stopText(cause, label));
  onEnded();
  let timer = null;
  const late = new Promise((r) => {
    timer = setTimeout(() => r("late"), tidyMs);
  });
  const tidied = await Promise.race([tidy(repo, issue, { pr, closed: cause === "closed" }, opts).then(() => "done", () => "failed"), late]);
  clearTimeout(timer);
  if (tidied === "late") log(`#${issue}: the stop's tidy (the PR to a draft, the labels) did not finish in ${Math.round(tidyMs / 1000)} s; the dispatcher finishes it`);
}

/**
 * What the runner leaves a step after each stop signal before it kills what is left (SIGINT, 7.5 s, SIGTERM, 2.5 s), less
 * the stage's own exit: the time from the first signal the stage sees to that kill.
 */
export const CANCEL_GRACE_MS = { SIGINT: 9_750, SIGTERM: 2_250, SIGHUP: 2_250 };

/** The least time the cancel path's reap gets, whatever the record and the session took: its first kill always goes out. */
export const CANCEL_REAP_MIN_MS = 500;

/** The cancel path's reap while onCancel's `end` runs: cancelledEnd calls it right after the record (null otherwise). */
let cancelReap = null;

/**
 * A work or review stage's end when its GitHub Actions job is cancelled. The runner sends the step's process SIGINT, then
 * SIGTERM, then kills what is left, a few seconds apart; `end(sig)` (cancelledEnd) runs on the first of them, before the
 * process exits (proc.mjs trapStops and atStop), so it is synchronous and makes no network call. The agent's harness is
 * reaped once (proc.mjs reapAgentNow): it runs as the agent uid in systemd units (or the namespace launcher's cgroup),
 * outside the step's process tree, so neither the stage's exit nor the runner's kill reaches it, and on a self-hosted
 * runner it would run on. cancelledEnd reaps right after it writes the record, before the masking and the session copy,
 * which take what time is left; an `end` that wrote no record (one was there already) or threw is reaped after it. The
 * reap has what is left of the runner's grace since the signal (CANCEL_GRACE_MS), at most REAP_NOW_MS and at least
 * CANCEL_REAP_MIN_MS; `resolve` stands in for runnerCommand there. Not in local mode, whose loop stops its own stages,
 * and not in a cloud sandbox, whose stage writes the record of a child it ended and reaps its agent (stage.mjs
 * afterKill). Returns what removes it.
 */
export function onCancel(end, env = process.env, { resolve } = {}) {
  if (backend(env).name !== "actions" || env.PENDULUM_STAGE_SANDBOX === "1") return () => {};
  trapStops();
  return atStop((sig) => {
    const at = Date.now();
    let done = false;
    const reap = () => {
      if (done) return;
      done = true;
      const left = (CANCEL_GRACE_MS[sig] ?? CANCEL_GRACE_MS.SIGTERM) - (Date.now() - at);
      const reaped = reapAgentNow(Math.max(CANCEL_REAP_MIN_MS, Math.min(REAP_NOW_MS, left)), resolve ? { resolve } : {});
      if (reaped.length) log(`the cancelled stage's agent reaped: ${reaped.map((r) => `${r.step} ${r.end}`).join(", ")}`);
    };
    cancelReap = reap;
    try {
      end(sig);
    } finally {
      cancelReap = null;
      reap();
    }
  });
}

/**
 * The usage record of a stage stopped by a signal (onCancel), unless the stage wrote its own already. It is the stage's
 * own record, not a stand-in: `exit` `cancelled`, writeUsage's fields as `fields()` gives them now (harness, model,
 * progressRun, ran and account, billing, the relay's totals), and the records a stop reads (stop.mjs stoppedRecords):
 * each pass that ended, with the dollars it reported, and each pass still running as a run of unknown cost (usage.mjs
 * UNKNOWN_WHY `unreported`). Once it is written, the agent is reaped (onCancel), then the files in `mask` (the stream,
 * the call log) are masked of `secrets` and the record written again with the session when `sessionOf(records)` names
 * one a finished pass left (savedSessionNow's arguments), so a stage killed during that copy still leaves its record.
 * Returns the record, or null.
 */
export function cancelledEnd(sig, { usageDir, mask = [], secrets = [], fields, sessionOf = null }) {
  if (existsSync(join(usageDir, "result.json"))) return null;
  const records = stoppedRecords(stagePasses(), openPasses());
  const usage = { ...fields(), records, exit: "cancelled", reason: `the job was cancelled (${sig})` };
  // The record first (redacted as it is written): a large stream's masking can outlast the runner's grace.
  let rec = writeUsage(usageDir, usage);
  // Then the agent's harness stopped (onCancel), before the masking and the session copy take what time is left: on the
  // agent uid the session comes from Pendulum's own capture, which the reap does not touch.
  try {
    cancelReap?.();
  } catch (e) {
    log(`the cancelled stage's agent was not reaped: ${String(e?.message || e).slice(0, 120)}`);
  }
  for (const f of mask) {
    try {
      // Each is marked masked once it is (maskMarked): the upload carries it readable only then.
      maskMarked(dirname(f), basename(f), secrets);
    } catch (e) {
      log(`the cancelled stage's ${basename(f)} was not masked: ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  try {
    const session = sessionOf ? savedSessionNow({ ...sessionOf(records), usageDir, secrets }) : null;
    if (session) rec = writeUsage(usageDir, { ...usage, session });
  } catch (e) {
    log(`the cancelled stage's session was not saved: ${String(e?.message || e).slice(0, 120)}`);
  }
  log(`exit: cancelled (${sig}); usd ${usdText(rec)}`);
  return rec;
}

/**
 * What an outage Block off the local route says next: the dispatcher relaunches the stage (dispatch.mjs, lib/relaunch.mjs
 * RELAUNCH_MAX), so the notice mentions no one (the stage passes no `notify`); the dispatcher's own notice does, once
 * the relaunches are used up.
 */
export const RELAUNCH_NOTE = `Pendulum relaunches a stage lost to its network, at most ${RELAUNCH_MAX} times since the Objective was last started; past that it Blocks it for you.`;

/**
 * The end of a stage whose GitHub-hosted runner could not install the sandbox tools its harness needs (#1001), or null
 * when none is missing. The Action's harness step names each one missing (`command -v`, never apt's words) in
 * PENDULUM_SANDBOX_MISSING, and a harness refuses to start without them. That is the runner, not the Objective: the
 * stage ends before its harness starts or any model call, as an `outage` Block (applyExit's fields, mentioning no one),
 * the end a stage its network lost writes (outageExit), so the dispatcher relaunches it on a new runner (RELAUNCH_NOTE).
 */
export function runnerToolsEnd(env = process.env) {
  const missing = String(env.PENDULUM_SANDBOX_MISSING ?? "")
    .split(/\s+/)
    .filter(Boolean);
  if (!missing.length) return null;
  return { exit: "blocked", cause: "outage", stage: "outage", notify: null, reason: `this runner could not install the sandbox tools its harness needs (${missing.join(", ")} missing), so the stage ended before its harness started. ${RELAUNCH_NOTE}` };
}

/**
 * The outage record a paused or ended stage writes in result.json (outageOf's fields as ISO times; `reset` and `quota`
 * for a rate limit; `answered` and `said`, lostOf's).
 */
const outageRecord = (lost) => ({ host: lost.host, code: lost.code, since: new Date(lost.since).toISOString(), ...(lost.origin ? { origin: lost.origin } : {}), ...(lost.endpoint ? { endpoint: lost.endpoint } : {}), ...(Number.isFinite(lost.resetAt) ? { reset: new Date(lost.resetAt).toISOString(), quota: lost.quota } : {}), ...(lost.answered ? { answered: true, said: lost.said } : {}) });

/**
 * The outage `e` names (outageOf), with `said`, its error as a crash's Block quoted it (postedError), for one its host
 * answered a probe after (`answered`: a cut connection, a git transfer with no final answer, #1338). Such a failure may
 * stand (a full disk, a token git refuses), so serve Blocks on the cause once it repeats (local.mjs answeredOut), and a
 * Block off the local route names it.
 */
const lostOf = (e) => {
  const lost = outageOf(e);
  return lost.answered ? { ...lost, said: postedError(e, { log: "the stage's log" }).slice(0, 200) } : lost;
};

/**
 * Off the local route, a stage that ended on GitHub's spent rate limit: its Block is a GitHub write too, so it waits for the
 * reset when that comes before the stage's `deadlineAt` plus OUTAGE.exitWaitMs (the part of the job's reserve after its
 * deadline it may spend); a later reset leaves the Block's one try to fail, logged.
 */
async function afterReset(lost, deadlineAt) {
  const now = OUTAGE.now();
  const left = lost.resetAt - now;
  if (!(left > 0)) return;
  if (lost.resetAt > Math.max(Number.isFinite(deadlineAt) ? deadlineAt : now, now) + OUTAGE.exitWaitMs) return void log(`the rate limit resets at ${logTime(lost.resetAt)}, past this job's time: its Block cannot be written before then`);
  log(`waiting for the rate limit's reset at ${logTime(lost.resetAt)} to write the Block`);
  await OUTAGE.sleep(left + 1000);
}

/** What ends a stage off the local route on an outage: its reason, and its External cause (logic.mjs BLOCK_CAUSES). */
const outageBlock = (lost) =>
  Number.isFinite(lost.resetAt) && [CONTENT, SECONDARY].includes(lost.quota)
    ? // GitHub lifts it by itself: the dispatcher runs the stage again, no person needed.
      { reason: `${outageReason(lost)}, past the stage's deadline. ${RELAUNCH_NOTE}`, cause: "outage" }
    : Number.isFinite(lost.resetAt)
      ? { reason: `${outageReason(lost)}, past the stage's deadline. Resume to run it again after the reset.`, cause: "provider-quota" }
      : { reason: `${outageReason(lost)}; ${serverDown(lost.code) ? "the stage ended on it" : lost.answered ? `the stage ended on it, ${lost.host} answering a probe (${lost.said})` : "the stage waited for the network until its time ran out"}. ${RELAUNCH_NOTE}`, cause: "outage" };

/**
 * A stage this machine's network ended (network.mjs: a NetworkDown past the stage's wait, or a bare connect-level
 * failure), which is no crash; or GitHub's primary rate limit, spent until a reset past that wait (a NetworkDown with
 * `resetAt`). The process stops waiting first, so what it still writes fails at once rather than waiting
 * again. Its records are every pass it ran (stagePasses, the ones still running as runs of unknown cost), so the usage
 * counts a pass the outage cut off. On the local route (`local`) the stage ends `paused` with the outage in result.json
 * (a rate limit's `reset` in it) and nothing written to GitHub: serve keeps the lease and resumes the Objective once the
 * host answers, or once the reset has passed (local.mjs). On any other route it Blocks through `block(reason, cause)`
 * (one try, which lands only if GitHub answers again by then) with an External cause: `outage`, which the dispatcher
 * relaunches (RELAUNCH_NOTE), or `provider-quota` naming the reset, which waits for a person and is written after the
 * reset when that comes before the job's end (afterReset, from `deadlineAt`).
 */
export async function outageExit(e, { local, records, finish, block, deadlineAt = Infinity }) {
  stopWaiting();
  const lost = lostOf(e);
  const reason = outageReason(lost);
  const outage = outageRecord(lost);
  const ran = stoppedRecords(stagePasses(), openPasses());
  if (ran.length) records.splice(0, records.length, ...ran);
  if (local) {
    log(`paused: ${reason}; the lease stays, and serve resumes the stage ${Number.isFinite(lost.resetAt) ? "after the reset" : `once ${lost.host} answers`}`);
    await finish("paused", reason, outage);
    return;
  }
  const end = outageBlock(lost);
  log(`blocked: ${end.reason}`);
  if (Number.isFinite(lost.resetAt)) await afterReset(lost, deadlineAt);
  await block(end.reason, end.cause).catch((x) => log(`the outage's Block could not be written: ${String(x?.message || x).slice(0, 120)}`));
  await finish("blocked", end.reason, outage);
}

/**
 * A stage a harness's usage limit ended (harness.mjs UsageLimitReached: a reset past what the stage waits for in place,
 * or a usage limit or quota with no reset reported that moves the Objective to another account, `resetAt` null), which
 * is no crash and nothing wrong with the Objective. Its records are every pass it ran (stagePasses, the ones still
 * running, runs of unknown cost). On the local route (`local`) the stage ends `paused` with the limit in result.json
 * (`usageLimit`: harness, reset (null with none reported, then `noReset`), since, and `continue`, the work pass's `pause`
 * record for the next work stage to weigh: continue.mjs) and nothing written to GitHub: serve keeps the lease, starts no
 * stage on that account until the reset (or its guess's end) and resumes the Objective after it, or on a free account
 * before then; a no-reset limit with none free it Blocks (local.mjs limitPaused). On any other route nothing resumes a
 * stage, so it Blocks with the External cause `provider-quota`, naming the reset, through `block(reason, cause)`; with
 * automatic account choice on there (`goOn`, route-holds.mjs routeLimits `limit`), the limit holds its account first (a
 * guess with no reset), and with another account free the stage ends `waiting` and the Objective goes on there, else
 * the Block names the others' holds too. A hold that cannot be written Blocks as with the setting off.
 */
export async function usageLimitExit(e, { local, records, finish, block, pause = null, goOn = null }) {
  const ran = stoppedRecords(stagePasses(), openPasses());
  if (ran.length) records.splice(0, records.length, ...ran);
  const noReset = !Number.isFinite(e.resetAt);
  const usageLimit = { harness: e.refusal.harness, reset: noReset ? null : new Date(e.resetAt).toISOString(), since: new Date(e.since).toISOString(), ...(noReset ? { noReset: true } : {}), ...(e.refusal.limitType ? { limitType: e.refusal.limitType } : {}), ...(local && pause ? { continue: pause } : {}) };
  if (local) {
    const reason = noReset ? `${e.refusal.harness} reached its usage limit or quota (${refusalFields(e.refusal)}) with no reset reported` : `${e.refusal.harness} reached its ${modelLimited(e.refusal) ? "model's own" : "subscription's"} usage limit (${refusalFields(e.refusal)}), which resets at ${whenText(usageLimit.reset)}`;
    log(`paused: ${reason}; the lease stays, and serve ${noReset ? "moves the Objective to a free account" : "resumes the stage after the reset"}`);
    await finish("paused", reason, null, usageLimit);
    return;
  }
  const moved = goOn ? await goOn(e).catch((x) => log(`the usage limit's account hold could not be written (${String(x?.message || x).slice(0, 120)}), so the stage Blocks`) ?? null) : null;
  if (moved?.goOn) {
    log(`waiting: ${moved.goOn}`);
    await finish("waiting", moved.goOn, null, usageLimit);
    return;
  }
  const reason = `${noReset ? refusalReason(e.refusal) : usageLimitReason(e.refusal)}${moved?.note ? ` ${moved.note}` : ""}`;
  log(`blocked: ${reason}`);
  await block(reason, "provider-quota").catch((x) => log(`the usage limit's Block could not be written: ${String(x?.message || x).slice(0, 120)}`));
  await finish("blocked", reason, null, usageLimit);
}

/**
 * The same end as outageExit for a stage the network (or a spent rate limit) ended before its usual end exists (its
 * token's mint, its first reads): its usage written to `usageDir` when it is known, its exit and reason as step outputs,
 * no progress comment. On the local route `paused`, for serve's resume; elsewhere `blocked`, through `block(reason,
 * cause)` when the stage knows its issue and holds a token (one try), and its record says so either way.
 */
export async function earlyOutageEnd(e, { local, usageDir = null, harness, model, block = null, deadlineAt = Infinity }) {
  stopWaiting();
  const lost = lostOf(e);
  const end = local ? { reason: outageReason(lost) } : outageBlock(lost);
  const outage = outageRecord(lost);
  const exit = local ? "paused" : "blocked";
  log(`${exit} before the stage began: ${end.reason}`);
  if (!local && block) {
    if (Number.isFinite(lost.resetAt)) await afterReset(lost, deadlineAt);
    await block(end.reason, end.cause).catch((x) => log(`the outage's Block could not be written: ${String(x?.message || x).slice(0, 120)}`));
  }
  if (usageDir) writeUsage(usageDir, { harness, model, records: stagePasses(), passes: 0, exit, reason: end.reason, outage, credentialBasis: "none", progressRun: stageProgressRun(), account: process.env.PENDULUM_STAGE_ACCOUNT ?? null });
  setOutput("exit", exit);
  setOutput("reason", end.reason);
}

/**
 * One GitHub step of a stage's exit (a delivery write, a read the merge needs): run `step`; when it fails, `decision`
 * becomes a Block with the cause `pendulum`, `what` and the error, and with `outage`, the outage the step met
 * (network.mjs outageMet), if any, for outageFirst. Returns what `step` returned, or undefined when it failed.
 */
export async function exitStep(decision, what, step) {
  try {
    return await step();
  } catch (e) {
    exitBlock(decision, what, e);
    return undefined;
  }
}

/** The Block of an exit step `what` that failed with `e` (exitStep): Pendulum's, or the outage's it met. */
const exitBlock = (decision, what, e) => Object.assign(decision, { exit: "blocked", cause: "pendulum", unjudged: false, reason: `${what}: ${String(e?.stderr || e?.message || e).slice(0, 160)}`, outage: outageMet(e), ...(e?.fix ? { fix: e.fix } : {}) });

/** exitStep as steps (steps.mjs): yields `step`; `{value}`, its answer, or null when it failed and `decision` Blocks. */
function* exitSteps(decision, what, step) {
  try {
    return { value: yield step };
  } catch (e) {
    exitBlock(decision, what, e);
    return null;
  }
}

/**
 * A Block that came from an outage (`decision.outage`: the error a failed step met, exitStep) is the outage's, not the
 * Objective's: throws it, and the stage ends on it (outageExit: paused on the local route, an `outage` or `provider-quota`
 * Block elsewhere). Every other exit stands, a Block included.
 */
export function outageFirst(decision) {
  if (decision?.exit !== "blocked" || !decision.outage) return;
  log(`blocked by an outage (${decision.reason}): the stage ends on that outage instead`);
  throw decision.outage;
}

/**
 * One more harness call at a stage's exit (the exit record's ask, the plan ledger's re-ask, #858): `ask(prompt, label)`
 * runs it resumed in the stage's session where it can, else fresh, and answers `{text}`, or a short refusal code
 * (`{refused}`: "time" or "budget" when none is left, the known dollars only, a run of unknown cost adding none;
 * "provider" with its `refusal`; "outage" with `cutOff`, that record, when the pass it would follow, `after` or its own
 * last call, is one runHarness gave up on as cut off, usage.mjs cutOffStands, which nothing runs again). `usage`: the
 * records of the calls it ran.
 */
export function harnessAsker({ harness, model, effort = null, session, cwd, env, eventsFile, deadlineAt, maxUsd, spentUsd = 0, after = null }) {
  const usage = [];
  const ask = async (prompt, label) => {
    const last = usage.at(-1) ?? after;
    if (cutOffStands(last)) return { refused: "outage", cutOff: last };
    if (remainingMs(deadlineAt) < EXIT_ASK_MIN_MS) return { refused: "time" };
    const left = maxUsd > 0 ? Math.max(0, maxUsd - spentUsd - sumSpend(usage).usd) : 0;
    if (maxUsd > 0 && left <= 0) return { refused: "budget" };
    const resume = session?.canResume ? session.id : null;
    const rec = await runHarness({ harness, model, effort, prompt, maxUsd: left, resume, cwd, env, timeoutMs: Math.min(10 * 60_000, remainingMs(deadlineAt)), eventsFile, label });
    usage.push(rec);
    return rec.refusal ? { refused: "provider", refusal: rec.refusal } : { text: rec.finalText };
  };
  return { ask, usage };
}

/** Why a work stage's exit Blocks when the plan ledger's GitHub reads or write fail (exitStep). */
export const PLAN_LEDGER_FAILED = "the plan ledger could not be read or written";

/**
 * The plan ledger's check at a work stage's exit with its re-asks (ledger.mjs planExitAsked, #858). Each `check()`
 * (its GitHub reads and planExit) is an exit step: a read that fails Blocks `decision` as the ledger's and answers null.
 * The re-ask `ask` runs outside any exit step, as the exit record's ask does: what it throws (a usage limit, an outage,
 * a harness start refused) ends the stage on that (worker.mjs), never as the ledger's Block.
 */
export const planCheckAtExit = (decision, check, entries, ask) => planExitAsked(() => exitStep(decision, PLAN_LEDGER_FAILED, check), entries, ask);

/**
 * Why a plan-fix pass's checkout cannot stand (#858), or "": the pass may change only $PENDULUM_OUT's plan.json and
 * exit.json, so a HEAD or working tree other than before it (or one that cannot be read) Blocks, and nothing of it is
 * pushed (no push follows the exit's checks).
 */
export const planFixChanged = (before, after) => (before && after && before.head === after.head && before.status === after.status ? "" : "the plan-fix pass changed the checkout (a commit or a file); it may change only plan.json and exit.json in $PENDULUM_OUT, and nothing it changed is pushed");

/**
 * The harness's exit record: `text`, the exit.json it left in $PENDULUM_OUT (handoff.mjs readOut),
 * else one more harness call answering EXIT_PROMPT (resumed where the harness can), parsed as
 * JSON. Neither reads the PR body or the plan comment. Returns {record, usage: [records], basis, checked};
 * `record` is {exit: "blocked", reason} when the harness left nothing and could not answer. With no record left while a
 * host this process gave up on still does not answer (network.mjs givenUp), nothing is asked: it throws that outage.
 * With none left after a pass runHarness gave up on as cut off (`after`, usage.mjs cutOffStands), nothing is asked
 * either: the record is that cut-off's Block, basis logic.mjs CUT_OFF_BASIS. A question exit whose questions name no test of the Question rule (parseExitRecord `unfounded`) gets one more
 * call, questionCheckPrompt: the harness keeps what meets a test and records the rest as assumptions in pr.md and
 * plan.md. `checked` is true when that call ran, so the caller re-reads $PENDULUM_OUT and updates the PR body.
 */
export async function exitRecord({ text, harness, model, effort = null, session, cwd, env, eventsFile, deadlineAt, maxUsd, spentUsd = 0, after = null }) {
  const { ask, usage } = harnessAsker({ harness, model, effort, session, cwd, env, eventsFile, deadlineAt, maxUsd, spentUsd, after });
  let record = null;
  let basis = "exit file";
  if (typeof text === "string") record = parseExitRecord(text);
  const missing = typeof text === "string" ? "$PENDULUM_OUT/exit.json is not a JSON object with exit in delivered|question|blocked" : "no $PENDULUM_OUT/exit.json";
  // A host this process gave up on still does not answer (network.mjs givenUp): that is what ended the run, so the harness
  // is not asked, and its own account of an interrupted run cannot stand in for the outage. The stage ends on it
  // (outageExit). A host that answers again leaves the ask as ever.
  const down = record ? null : await givenUp();
  if (down) {
    log(`${missing}; not asking the harness: this stage gave up waiting for ${outageOf(down).host}, and ends on that outage`);
    throw down;
  }
  if (!record) log(`${missing}; asking the harness`);
  if (!record) {
    const asked = await ask(EXIT_PROMPT, "exit");
    // The pass it follows was cut off after its reruns: not asked, and the record is that cut-off's (logic.mjs CUT_OFF_BASIS).
    if (asked.refused === "outage") {
      log("not asking the harness: the pass before the ask was cut off by its provider or the network after its reruns");
      return { record: { exit: "blocked", reason: `no exit record, and none was asked: ${cutOffStop(asked.cutOff).reason}`, questions: [] }, usage, basis: CUT_OFF_BASIS };
    }
    const refused = asked.refusal ? refusalReason(asked.refusal) : { time: "no exit record and no time left to ask", budget: "no exit record and no budget left to ask" }[asked.refused];
    if (refused) return { record: { exit: "blocked", reason: refused, questions: [] }, usage, basis: "none" };
    record = parseExitRecord(asked.text);
    if (!record) return { record: { exit: "blocked", reason: "the harness gave no exit record (neither the exit file nor a JSON answer)", questions: [] }, usage, basis: "none" };
    basis = "asked";
  }
  if (record.exit !== "question" || !record.unfounded?.length) return { record, usage, basis };
  // A Question costs a human's answer and a draft PR: one that names no test is checked against the rule once.
  log(`question exit: ${record.unfounded.length} question(s) name no test of the Question rule; asking the harness to check them`);
  const checked = await ask(questionCheckPrompt(record), "question-check");
  if (checked.refused) {
    log(`question check skipped (${checked.refused === "outage" ? "the pass before it was cut off by its provider or the network" : `no ${checked.refused} left`}); the Question stands`);
    return { record, usage, basis };
  }
  // Only a Question or a delivery answers the check (anything else leaves the Question as raised); a question that
  // already named a test stays whatever the answer says (mergeChecked).
  const merged = mergeChecked(record, parseExitRecord(checked.text));
  if (!merged) {
    log("the question check gave no delivered or question record; the Question stands");
    return { record, usage, basis, checked: true };
  }
  log(merged.exit === "question" ? `after the check, ${merged.questions.length} question(s) stand${merged.unfounded?.length ? `, ${merged.unfounded.length} still naming no test` : ""}` : "after the check, no question stands: recorded as assumptions");
  return { record: merged, usage, basis: `${basis}, question checked`, checked: true };
}

/**
 * Re-read the PR and the branch after a push. The branch's own commits and the paths this stage changed come from
 * Pendulum's mirror (outbox.mjs), as GitHub has the branch now, never from the agent's checkout.
 */
export async function observe(repo, outbox, { branch, prNumber }, { token }) {
  const pr = prNumber ? await getPr(repo, prNumber, { token }) : await findPr(repo, branch, { token });
  const delta = await outbox.delta();
  return { pr, delta };
}

/** The harness's last message, for a PR body when the harness opened none. */
export const lastMessage = (harness, rec) => rec?.finalText ?? finalText(harness, rec?.stdoutTail || "");

/**
 * Pendulum's records on a PR (#897): one comment of its own, edited in place, one line per record, each starting with
 * its marker (`validated`, `handed-off` and `no-progress` per head, `mergeable` once, `rebase` per send-back and `onto` per merge that conflicted, these two with their own time: logic.mjs prNotes). GitHub limits how many comments an
 * identity creates an hour (500), and a comment per record made each head cost three; an edit is no new content.
 * Readers find a record by its marker in a trusted comment (headMarksOf, overlap.mjs, reds.mjs lastGreenHead), never
 * by the comment's time: `covered` keeps its own comment because coveredHead orders it by `updated_at`.
 */
const RECORDS = (issue) => marker(issue, "records");

/**
 * The records comment's body with `line` added: a record the body already holds is not added again, and with `replace`
 * (a marker's prefix) the line that starts with it goes first. Past GitHub's size limit the oldest lines go, never the
 * newest. Returns null when nothing changes.
 */
export function recordsBody(body, issue, line, { replace = null } = {}) {
  const old = String(body || "").split("\n").slice(1).filter(Boolean);
  if (old.includes(line)) return null;
  const lines = [...old.filter((l) => !(replace && l.startsWith(replace))), line];
  while (lines.length > 1 && [RECORDS(issue), ...lines].join("\n").length > GITHUB_COMMENT_MAX) lines.shift();
  return [RECORDS(issue), ...lines].join("\n");
}

// One write at a time per PR in this process, so two records written together both land.
const recordWrites = new Map();

/** Add `line` to the PR's records comment (recordsBody), creating it on the first record. */
export function recordOnPr(repo, prNumber, issue, line, opts, { replace = null } = {}) {
  const key = `${repo.full}#${prNumber}`;
  const next = (recordWrites.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const ours = (c) => (selfLogin() ? isSelf(c) : trustedAuthor(c)) && (c.body || "").startsWith(RECORDS(issue));
      const mine = ((await listComments(repo, prNumber, opts)) || []).find(ours);
      const body = recordsBody(mine?.body, issue, line, { replace });
      if (body === null) return mine;
      return mine ? rest(`repos/${repo.full}/issues/comments/${mine.id}`, { ...opts, method: "PATCH", body: { body } }) : prComment(repo, prNumber, body, opts);
    });
  recordWrites.set(key, next);
  return next;
}

/** The marker that says validation is green on a head (the review job waits for it). */
export const validatedMarker = (issue, sha) => marker(issue, "validated", sha);

export async function postValidated(repo, prNumber, issue, sha, { token }) {
  await recordOnPr(repo, prNumber, issue, `${validatedMarker(issue, sha)} Pendulum: validation green on ${sha.slice(0, 7)}; ready for the reviewer.`, { token });
}

export async function isValidated(repo, prNumber, issue, sha, { token }) {
  return headMarks(repo, prNumber, issue, sha, { token }).then((marks) => marks.validated, () => false);
}

/** The marker of a head the worker handed to the review stage with its required checks still running (validationLoop handOff). */
export const handedOffMarker = (issue, sha) => marker(issue, "handed-off", sha);

export async function postHandedOff(repo, prNumber, issue, sha, { token }) {
  await recordOnPr(repo, prNumber, issue, `${handedOffMarker(issue, sha)} Pendulum: ${sha.slice(0, 7)} goes to the review while its required checks run; the review stage waits for them beside its reviewer.`, { token });
}

/**
 * The marker of a head whose required checks a stage Blocked for no progress (validationLoop): a later stage on that head,
 * the label re-applied, waits for them up to its wall clock, with no hang judgement.
 */
export const noProgressMarker = (issue, sha) => marker(issue, "no-progress", sha);

export async function postNoProgress(repo, prNumber, issue, sha, { token }) {
  await recordOnPr(repo, prNumber, issue, `${noProgressMarker(issue, sha)} Pendulum: a required check on ${sha.slice(0, 7)} made no progress; a resume waits for it up to the stage's wall clock.`, { token });
}

/**
 * What Pendulum recorded on the PR about `sha`, from Pendulum's own comments or those of someone who can push, in one
 * read: `validated` (its validation was green), `handedOff` (the worker handed it to the review with its checks running,
 * after its commands, if any, ran green) and `noProgress` (a stage Blocked on it for no progress). The review needs
 * `comments` for the hold count (coveredHead), so a failed read cannot stand for an empty list.
 */
export async function headMarks(repo, prNumber, issue, sha, { token }) {
  return headMarksOf(await listComments(repo, prNumber, { token }), issue, sha);
}

/** headMarks from the PR's `comments` as read. */
export function headMarksOf(comments, issue, sha) {
  const has = (m) => comments.some((c) => trustedAuthor(c) && (c.body || "").includes(m));
  return { validated: has(validatedMarker(issue, sha)), handedOff: has(handedOffMarker(issue, sha)), noProgress: has(noProgressMarker(issue, sha)), comments };
}

// ------------------------------------------------------------------ the merge

const MERGEABLE = (issue) => `<!-- pendulum:${issue}:mergeable:`;

/** Record on the PR the head Pendulum reviewed and validated: the only head it merges (or GitHub's update of it). */
export async function recordMergeable(repo, prNumber, issue, sha, opts) {
  return recordOnPr(repo, prNumber, issue, `${MERGEABLE(issue)}${sha} --> Pendulum: ${sha.slice(0, 7)} is reviewed and validated; it merges once its required checks are green.`, opts, { replace: MERGEABLE(issue) });
}

const COVERED = (issue) => `<!-- pendulum:${issue}:covered:`;
const COVERED_RE = /^<!-- pendulum:(\d+):covered:([0-9a-f]{40,64})(?::answer:(\d+))?(?: (\{.*\}))? -->/;

/**
 * The most characters of the covered record's doubt (coveredTail): GitHub takes a comment of up to 65,536, and the record
 * says the rest beside it. A doubt naming more files than fit is recorded as a doubt of all of it.
 */
const DOUBT_MAX = 60_000;

/** The gate's doubt (review.mjs coverAfter: `{to, paths, mechanism?}`) as JSON on one line with no `>`, so no path can end the comment's marker; "" over DOUBT_MAX. */
const doubtJson = (doubted) => {
  // JSON leaves U+2028 and U+2029 bare, which the record's pattern reads as line ends: escaped like `>`.
  const json = JSON.stringify({ to: doubted.to, paths: doubted.paths, mechanism: doubted.mechanism }).replaceAll(">", "\\u003e").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  return json.length <= DOUBT_MAX ? json : "";
};

/**
 * The covered record's first line after its mark (recordCovered, coveredHead): `sha`, `:answer:<held>` when the commits
 * after it are an answer the gate held (`held`: how many gate holds in a row they are, 0 when only a merge's resolution is
 * open, review.mjs coverAfter), and then the gate's doubt (`doubted`, doubtJson); with no doubt, or one over DOUBT_MAX, none.
 */
export function coveredTail(sha, { answer = false, held = 1, doubted = null } = {}) {
  const json = answer && doubted ? doubtJson(doubted) : "";
  return `${sha}${answer ? `:answer:${held}` : ""}${json ? ` ${json}` : ""} -->`;
}

/** The covered record's doubt from its JSON (coveredTail): `{to, paths, mechanism?}`, or null for none or one that does not read. */
function doubtOf(json) {
  try {
    const v = json ? JSON.parse(json) : null;
    // `to` is checked as a commit id where it is read (mirrorCommit): one that is not reads as no rebase of it.
    if (typeof v?.to !== "string" || !Array.isArray(v.paths) || !v.paths.length || !v.paths.every((p) => typeof p === "string")) return null;
    const mechanism = Array.isArray(v.mechanism) ? v.paths.filter((p) => v.mechanism.includes(p)) : [];
    return { to: v.to, paths: v.paths, ...(mechanism.length ? { mechanism } : {}) };
  } catch {
    return null;
  }
}

const fileCount = (n) => (n === 1 ? "1 file" : `${n} files`);

/** Why the doubt's files get a review pass, as a person reads it: a new mechanism (#1828), one of the other reasons, or how many files each. */
const doubtSaid = ({ paths, mechanism = [] }) => {
  const byMechanism = "do what the review's findings and the failing checks asked by a new mechanism that no review has read";
  const other = "resolve a merge's conflicts or could not be read as only what the review's findings and the failing checks asked";
  if (!mechanism.length) return other;
  const others = paths.length - mechanism.length;
  return others ? `are held for two reasons (${fileCount(mechanism.length)} ${byMechanism}; ${fileCount(others)} ${other})` : byMechanism;
};

/**
 * Record on the PR the head Pendulum's review covers (#350, coveredHead): the head its review stage leaves after its
 * own answer and fix passes, which answer the reviewer's findings and the red checks and get no review of their own. A
 * later commit beyond a rebase of it gets a review pass before the merge (reviewScope). `answer`: the commits after
 * `sha` are an answer pass's that the answer gate held for review (review.mjs answerGate), which the next pass reads;
 * `held`, how many gate holds in a row they are (coveredTail); `doubted`, the gate's doubt (coveredTail): that pass
 * reads only the files it names. One comment, edited in place. Returns the doubt it recorded: `doubted`, or null when
 * there was none or it did not fit (DOUBT_MAX).
 */
export async function recordCovered(repo, prNumber, issue, sha, opts, { answer = false, held = 1, doubted: asked = null } = {}) {
  const doubted = answer && asked && doubtJson(asked) ? asked : null;
  const said = !answer
    ? `Pendulum: ${sha.slice(0, 7)} is covered by Pendulum's review (its reviewed head with the answer and fix passes that followed); later commits beyond a rebase get a review pass before the merge.`
    : doubted
      ? `Pendulum: ${sha.slice(0, 7)} is covered by Pendulum's review; of the answer and fix passes' commits after it, the changes to ${fileCount(doubted.paths.length)} ${doubtSaid(doubted)}, so they get a review pass before the merge.`
      : `Pendulum: ${sha.slice(0, 7)} is covered by Pendulum's review; the answer and fix passes' commits after it could not be read as only what the review's findings and the failing checks asked with no new mechanism, so they get a review pass before the merge.`;
  await upsertComment(repo, prNumber, COVERED(issue), said, opts, { head: coveredTail(sha, { answer, held, doubted }) });
  return doubted;
}

const RESOLUTION = (issue) => `<!-- pendulum:${issue}:resolution:`;

/**
 * Record on the PR the head a send-back's conflict stage delivered (#1315): Pendulum merged the default branch into
 * `from`, the PR's head when the stage started, its conflict pass resolved the files that conflicted and its fix passes
 * fixed what the stage's own validation found, as `to`. Only the worker's rebase stage writes it (that stage runs no other pass), and one
 * stands at a time. Its review reads what the resolution wrote when `from` is the head Pendulum's review covers and
 * `to` the head it reviews (reviewScope, conflictOnly).
 */
export function recordResolution(repo, prNumber, issue, { from, to }, opts) {
  return recordOnPr(repo, prNumber, issue, resolutionLine(issue, { from, to }), opts, { replace: RESOLUTION(issue) });
}

/** The resolution record's line in Pendulum's records comment (recordResolution, resolutionOf). */
export const resolutionLine = (issue, { from, to }) => `${RESOLUTION(issue)}${from}:${to} --> Pendulum: ${to.slice(0, 7)} merges the default branch into ${from.slice(0, 7)}, its conflicts resolved; its review reads what the resolution wrote.`;

/** The resolution record (recordResolution) from the PR's `comments` as read: Pendulum's own records comment only; `{from, to}` or null. */
export function resolutionOf(comments, issue) {
  const ids = recordIds(comments, issue, RESOLUTION(issue));
  return ids?.length === 2 ? { from: ids[0], to: ids[1] } : null;
}

/** The head recorded as mergeable on the PR, from Pendulum's own comment only, or null. */
export async function recordedMergeable(repo, prNumber, issue, opts) {
  return mergeableOf(await listComments(repo, prNumber, opts), issue);
}

/** recordedMergeable from the PR's `comments` as read: the mergeable line of Pendulum's own records comment. */
export function mergeableOf(comments, issue) {
  const ids = recordIds(comments, issue, MERGEABLE(issue));
  return ids?.length === 1 ? ids[0] : null;
}

/**
 * The commit ids, `:`-separated, of the line that starts with `prefix` (a record's marker) in Pendulum's own records
 * comment among the PR's `comments`, up to the marker's end; null with no such line or one holding anything but commit ids.
 */
function recordIds(comments, issue, prefix) {
  const mine = (comments || []).find((c) => isSelf(c) && (c.body || "").startsWith(RECORDS(issue)));
  const line = String(mine?.body || "").split("\n").find((l) => l.startsWith(prefix));
  const ids = line ? line.slice(prefix.length).split(" -->")[0].split(":") : [];
  return ids.length && ids.every((id) => /^[0-9a-f]{40,64}$/.test(id)) ? ids : null;
}

const errCode = (e) => (Number.isInteger(e?.status) && e.status > 0 ? `HTTP ${e.status}` : e?.transport ? "network" : "error");

/** A check's name as Pendulum quotes it in a notice: one line, no backticks, at most 80 characters. */
const checkName = (n) => `\`${String(n).replace(/[`\r\n]/g, "").slice(0, 80)}\``;

const mins = (ms) => Math.max(1, Math.round(ms / 60_000));

/**
 * The hung checks a stalled entry names (queueStall `hung`), at most five: the check, its stuck step and the times, e.g.
 * "`Quality` / `Run scripts/ci/setup.sh` running 42 min, normally ~1 min".
 */
export const hungChecks = (hung) =>
  (hung || [])
    .slice(0, 5)
    .map((h) => {
      const e = typeof h === "string" ? { name: h } : h || {};
      const where = e.step ? `${checkName(e.name)} / ${checkName(e.step)}` : checkName(e.name);
      const time = Number.isFinite(e.elapsedMs) ? ` running ${mins(e.elapsedMs)} min${Number.isFinite(e.baselineMs) ? `, normally ~${mins(e.baselineMs)} min` : ""}` : "";
      return `${where}${time}`;
    })
    .join("; ");

/** The marker of Pendulum's structured record of one drop it re-enqueued after, inside its requeue comment. */
const REQUEUE_RECORD = (issue) => `<!-- pendulum:${issue}:requeue-drop `;

/**
 * The issue's comment when Pendulum puts a dropped PR back in the merge queue: a record line (`{at, code}` as JSON, with
 * `hung` for a HUNG_CODE removal: each step it judged hung, `{name, job, step, number, head, elapsedMs, baselineMs, by}`; read back
 * by requeueRecords) and one line of codes and times, saying who removed the PR (the queue, or Pendulum itself for
 * a stalled entry) and, for a check that hung on the queue's commit (HUNG_CODE), the check's name.
 */
export const requeueLine = (prNumber, last, tryNo, hung = null) => {
  const t = Date.parse(last.at);
  const at = Number.isFinite(t) ? whenText(t) : null;
  const named = hung?.length ? `; no progress: ${hungChecks(hung)}` : "";
  const who = last.pendulum ? `Pendulum took PR #${Number(prNumber)} out of the merge queue` : `the merge queue dropped PR #${Number(prNumber)}`;
  return `Pendulum: ${who} (${last.code}${named}) at ${at ?? "an unknown time"}; enqueued again (try ${Number(tryNo)}).`;
};

/**
 * A hung step as the requeue record keeps it: its check's name, its job and step, the queue commit (`head`), its times,
 * and the queue's deadline for it (`by`).
 */
const hungRecord = (h) => ({ name: typeof h?.name === "string" ? h.name : null, job: Number.isInteger(h?.job) ? h.job : null, step: typeof h?.step === "string" ? h.step : null, number: Number.isInteger(h?.number) ? h.number : null, head: typeof h?.head === "string" && /^[0-9a-f]{40}$/.test(h.head) ? h.head : null, elapsedMs: Number.isFinite(h?.elapsedMs) ? h.elapsedMs : null, baselineMs: Number.isFinite(h?.baselineMs) ? h.baselineMs : null, by: Number.isFinite(Date.parse(h?.by)) ? h.by : null });

const requeueRecord = (issue, last, hung) => `${REQUEUE_RECORD(issue)}${JSON.stringify({ at: last.at, code: last.code, ...(last.code === HUNG_CODE && hung?.length ? { hung: hung.map(hungRecord) } : {}) })} -->`;

/** The comment body for that notice: the record line, then requeueLine. */
export const requeueBody = (issue, prNumber, last, tryNo, hung = null) => `${requeueRecord(issue, last, hung)}\n${requeueLine(prNumber, last, tryNo, hung)}`;

/**
 * Pendulum takes the PR out of the merge queue, its record first (#1194), as steps (steps.mjs) of mergeSteps: `{write:
 * "removal-record", key, body}` (the requeue record of `removal`, `{at, code}`, with `hung`, then `line`), then `{write:
 * "dequeue", node}`. Under a person's login (a local loop) only that record tells this removal from that person's own
 * by hand (logic.mjs queueRetry), so a record that is not written leaves the PR in: either refusal is thrown.
 */
export function* takeOutSteps({ issue, node, removal, hung = null, line }) {
  yield { write: "removal-record", key: `${removal.code}-${Date.parse(removal.at)}`, body: `${requeueRecord(issue, removal, hung)}\nPendulum: ${line}` };
  yield { write: "dequeue", node };
}

/** The marker of the issue's one comment for a hung removal whose count waits on its step (requeueWaitBody). */
export const requeueWaitMarker = (issue) => marker(issue, "requeue", "wait");

/**
 * The comment body when Pendulum took the PR out for a hung step (`removal`: `{at, code}`, `hung` its steps) and whether
 * that removal counts as a try waits for the step's job, at the latest until `by`: the record line requeueRecords reads
 * back, so the next pass knows what that removal judged hung, then one line saying so.
 */
export const requeueWaitBody = (issue, prNumber, removal, hung, by) => {
  const at = (t) => (Number.isFinite(Date.parse(t)) ? whenText(t) : "an unknown time");
  return `${requeueRecord(issue, removal, hung)}\nPendulum: Pendulum took PR #${Number(prNumber)} out of the merge queue (${removal.code}; no progress: ${hungChecks(hung)}) at ${at(removal.at)}. Whether that counts as a try waits for the step's job to finish, at the latest until ${at(by)}, the queue's own deadline for it.`;
};

/**
 * The drops Pendulum recorded in its own requeue comments on the issue (requeueBody): `{at, code}`, with `hung` when the
 * record has it. A removal Pendulum made on an earlier pass reads its code from here, since GitHub's timeline cannot say
 * why Pendulum removed it.
 */
export function requeueRecords(comments, issue) {
  const out = [];
  for (const c of comments || []) {
    if (!ownRecord(c) || !(c.body || "").startsWith(marker(issue, "requeue").replace(/ -->$/, ":"))) continue;
    const line = (c.body || "").split("\n").find((l) => l.startsWith(REQUEUE_RECORD(issue)) && l.endsWith(" -->"));
    try {
      const v = JSON.parse(line.slice(REQUEUE_RECORD(issue).length, -4));
      if (Number.isFinite(Date.parse(v?.at)) && typeof v?.code === "string") out.push({ at: v.at, code: v.code, ...(Array.isArray(v.hung) ? { hung: v.hung.map(hungRecord) } : {}) });
    } catch {
      // no readable record: the removal reads as STALL_CODE
    }
  }
  return out;
}

/** The merge queue's own check timeout in minutes (github.mjs queueCheckTimeout), or null when it cannot be read. */
export const queueTimeoutMin = (repo, opts) => queueCheckTimeout(repo, opts).catch(() => null);

/** A wait on the required checks (github.mjs awaitChecks) that ended with no completed failing run and some unfinished. */
const unfinished = (x) => !x.green && x.timedOut && !x.failedRuns?.length;

/**
 * Whether a required check with no run will get none (validationLoop's `ended`, awaitChecks asks it), as steps
 * (steps.mjs): once every workflow run on the head has completed, its own producing workflow runs all ended before their
 * jobs ran (kind `ended`), or no workflow on the head produces it (`unreported`: a wrong check name) or its workflow
 * skips this change (`filtered`). Those two only when nothing else may still report it: the ruleset binds it to Actions,
 * or binds it to no app and no other app's check suite is going on the head (a check bound to another app never ends
 * early, nor one older commits got as a commit status: classify reads it as not started); no workflow on the head runs
 * `on: workflow_run` (`chained`, its run starts after the others); and no triage rerun is awaited (`ignoreIds`).
 * Otherwise the not-started bound (idleMs) ends the wait. A workflow run the stage asked for (cross-os.mjs) decides
 * alone once it completed: `unmade(sha, runs)` says a check it did not make is missing for good; `runOf(sha)` is that
 * run, the checks it makes still to come until it has completed. Steps: `{read: "workflowRuns"}`, the head's first page
 * of workflow runs as GitHub gives it (past one page it is not read); `{read: "specs"}`, the required checks' apps
 * (github.mjs requiredCheckSpecs; once per `memo.specs`, unread: none); `{read: "suites"}`, the head's check suites,
 * read for an unbound missing check only (unread: may still report); `{check: "classify", runs}`, the wait's reading
 * classified (triage.mjs checksNotStarted with checkSources' reads, and `chained`), asked only when a run ended early or
 * nothing else may report and only when the runs or the suites read differently from `seen.last`. Returns true to end
 * the wait.
 */
export function* endedSteps(runs, ignoreIds, { sha, names, unmade = null, runOf = null, memo = { specs: null }, seen = { last: null } }) {
  if (unmade && !ignoreIds?.size && unmade(sha, runs)) return true;
  const page = yield { read: "workflowRuns" };
  const all = page?.workflow_runs || [];
  if (!all.length || (page?.total_count ?? 0) > all.length || !all.every((w) => w.status === "completed")) return false;
  if (runOf && !all.some((w) => w.id === runOf(sha)?.id && w.status === "completed")) return false;
  const missing = names.filter((n) => !runs.some((r) => r.name === n));
  if (memo.specs == null) {
    try {
      memo.specs = yield { read: "specs" };
    } catch {
      memo.specs = [];
    }
  }
  const boundTo = (n) => {
    const apps = memo.specs.filter((x) => x.name === n).map((x) => x.app);
    return apps.length === 1 ? apps[0] : null;
  };
  const free = missing.filter((n) => boundTo(n) !== ACTIONS_APP_ID);
  // A check bound to another app is that app's to report, whenever it does: never an early end.
  const foreign = free.some((n) => boundTo(n) !== null);
  // The apps that may still report an unbound missing check: their suites on the head still going.
  let going = [];
  if (free.length && !foreign) {
    try {
      going = ((yield { read: "suites" }) || []).filter((x) => x?.status !== "completed").map((x) => x?.app?.id);
    } catch {
      going = null;
    }
  }
  const open = foreign || going === null || (free.length > 0 && going.some((id) => id !== ACTIONS_APP_ID));
  const key = JSON.stringify([all.map((w) => [w.id, w.conclusion]), runs.map((r) => [r.id, r.status]), open, !!ignoreIds?.size]);
  if (seen.last?.key === key) return seen.last.answer;
  const early = all.some((w) => ENDED_EARLY.includes(w.conclusion));
  const settled = !open && !ignoreIds?.size;
  const c = early || settled ? yield { check: "classify", runs } : null;
  const answer = c?.kind === "ended" || (settled && ((c?.kind === "unreported" && !c.chained) || c?.kind === "filtered"));
  seen.last = { key, answer };
  return answer;
}

/** The hung bound of a running required check with no history: the merge queue rule's check timeout (`timeoutMin`), else none. */
export const checkHungMs = (timeoutMin) => (timeoutMin ? timeoutMin * 60_000 : Infinity);

/**
 * Whether a required check is running (in progress, or an aggregate's upstream job), and those that made no progress
 * (validationLoop's `progress`, awaitChecks asks it), as steps (steps.mjs): a step past its usual duration in recent
 * green runs has hung (hangsOn, as the merge queue's: logic.mjs jobStall), and the wait ends unfinished; one still
 * within it is waited for, within the stage's wall clock. Steps, none while nothing required runs: `{read: "timeout"}`,
 * the merge queue rule's check timeout in minutes (once per `memo.hungMs`; unread: none), the bound for a check with no
 * history (checkHungMs); `{read: "hangs", hungMs}`, the hung checks (hangsOn); `{read: "comments"}`, the PR's comments,
 * read once per head in `memo.waived` when one hung (unread: none): a head whose "no progress" Block a person answered
 * by re-applying the label (a trusted author's noProgressMarker, headMarksOf) is judged by the wall clock only. Returns
 * `{running, hung}`.
 */
export function* progressSteps(runs, { names, sha, issue, memo = { hungMs: null, waived: new Map() } }) {
  const running = queueTargets(names, runs).targets.length > 0;
  if (!running) return { running, hung: [] };
  if (memo.hungMs == null) {
    try {
      memo.hungMs = checkHungMs(yield { read: "timeout" });
    } catch {
      memo.hungMs = Infinity;
    }
  }
  const hung = yield { read: "hangs", hungMs: memo.hungMs };
  if (hung.length && !memo.waived.has(sha)) {
    let comments = [];
    try {
      comments = (yield { read: "comments" }) || [];
    } catch {
      // Unread: no waiver.
    }
    memo.waived.set(sha, headMarksOf(comments, issue, sha).noProgress);
  }
  return { running, hung: hung.length && !memo.waived.get(sha) ? hung : [] };
}

/**
 * The head another push gave the PR, or null while it is `sha`, the head a wait's checks run on (#1663); `head` is the
 * PR's as a poll of that wait reads it, `{sha, ref}`. Right after a push GitHub may still name the head before it on the
 * PR, so another head counts only when the branch itself is there: `{read: "tip", branch}` (github.mjs branchState).
 */
export function* headPastSteps(head, sha) {
  if (!head?.sha || head.sha === sha) return null;
  const tip = yield { read: "tip", branch: head.ref };
  return tip?.head === head.sha ? head.sha : null;
}

/**
 * A running check's stuck reading (triage.mjs checksNotStarted, kind `running`) when the wait ended on `hung` (its
 * checks that made no progress, hangsOn) on head `sha`: the Block names its step and times, and the way past the
 * judgement for a PR that slows a step on purpose (noProgressMarker, posted with the Block); else `stuck` as it is.
 */
export const noProgressStuck = (hung, stuck, sha) => (hung?.length && stuck.kind === "running" ? { ...stuck, noProgress: true, reason: `no progress: ${hungChecks(hung)}; ${stuck.reason}; when this change makes that step slower, resume: ${String(sha).slice(0, 7)} is then waited for up to the stage's wall clock` } : stuck);

/**
 * How long a required check not started yet (`stuck`, checksNotStarted `waits`) is waited for in the stage, with no fix
 * run: up to `stuckWaitMs` (CHECKS_WAIT_MS), within the stage's wall clock less `guardMs` (`remainingMs` left) and the
 * checks' own bound (`boundLeftMs`); 0 when it Blocks now (it waits for nothing, or no time is left).
 */
export const stuckWait = (stuck, { stuckWaitMs, remainingMs, guardMs, boundLeftMs = Infinity }) => (stuck.waits ? Math.max(0, Math.min(stuckWaitMs, remainingMs - guardMs, boundLeftMs)) : 0);

/**
 * validationLoop's end of a wait on head `sha`'s required checks (`x`, awaitChecks), as steps (steps.mjs): a wait that
 * ended with no completed failing run is no red, since nothing failed for a fix pass to fix. It is read on structure
 * (`{check: "classify", x}`: triage.mjs checkSources, checksNotStarted): a required check not started yet is waited
 * for here (`{read: "wait", ignoreIds, capMs, more}`, after `{write: "phase", text, step}` says so), up to stuckWait,
 * with no `appearMs`, backoff or progress judgement; one that started during that wait and is still running is waited
 * for as a check that started at once is. Still not started, or anything else unfinished, it comes back as `{stuck}`
 * and the stage Blocks with the reason; a "no progress" one (noProgressStuck) is recorded on the PR first (`{write:
 * "noProgress"}`, a failure logged), so the re-applied label its Block promises is the waiver it says. A requested run
 * that completed without some of its checks (`unmade(sha, runs)`, cross-os.mjs) Blocks naming them, no wait; a wait
 * that reached the checks' own bound (`atBound`) is no longer waited for, and the Block says it (`boundText`).
 * `left()` gives `{remainingMs, boundLeftMs}` now. Returns the wait's end or `{stuck}`.
 */
export function* settleSteps(x, { sha, ignoreIds = null, unmade = null, stuckWaitMs, guardMs, boundText = "", left }) {
  const stuckOf = function* (stuck) {
    if (stuck.noProgress) {
      try {
        yield { write: "noProgress" };
      } catch (e) {
        log(`no-progress record: ${String(e?.message || e).slice(0, 120)}`);
      }
    }
    return { stuck };
  };
  const bounded = (s) => ({ ...s, waits: false, reason: `${s.reason}; ${boundText || "the wait reached its bound"}` });
  if (!unfinished(x)) return x;
  const made = unmade?.(sha, x.runs || []);
  if (made) return yield* stuckOf(made);
  let stuck = noProgressStuck(x.hung, yield { check: "classify", x }, sha);
  if (x.atBound) return yield* stuckOf(bounded(stuck));
  if (!stuck.waits) return yield* stuckOf(stuck);
  const capMs = stuckWait(stuck, { stuckWaitMs, guardMs, ...left() });
  if (capMs <= 0) return yield* stuckOf(stuck);
  yield { write: "phase", text: `${stuck.reason}; waiting up to ${Math.round(capMs / 60000)} min for ${stuck.runs.length > 1 ? "them" : "it"} to start, no fix run`, step: { step: "ci", sha, red: "late-start", minutes: Math.round(capMs / 60000) } };
  x = yield { read: "wait", ignoreIds, capMs, more: { appearMs: Infinity, backoffAfterMs: 0, progress: null } };
  if (x.conflict || !unfinished(x)) return x;
  stuck = yield { check: "classify", x };
  if (x.atBound) return yield* stuckOf(bounded(stuck));
  // Started during that wait and still running: it is waited for as a check that started at once is.
  if (stuck.kind === "running") {
    yield { write: "phase", text: `required checks on ${String(sha).slice(0, 7)} started late; waiting for them as usual`, step: { step: "ci", sha, late: true } };
    x = yield { read: "wait", ignoreIds };
    if (x.conflict || !unfinished(x)) return x;
    stuck = noProgressStuck(x.hung, yield { check: "classify", x }, sha);
    if (x.atBound) stuck = bounded(stuck);
  }
  return yield* stuckOf(stuck);
}

/** The hung-check bound for this pass or watch (logic.mjs queueHungMs), from the queue's own timeout, read once. */
export async function queueBoundMs(repo, opts) {
  return queueHungMs(await queueTimeoutMin(repo, opts));
}

/**
 * Whether hangsOn reads (or reuses its last reading of) the Actions job of a running required check `target` at `now`:
 * only an Actions check (its app ACTIONS_APP_ID) with an `actionsToken` (none on the local route, whose App has no
 * Actions permission: every check is then judged by the time fallback) that has run `soonest` (the earliest it could be
 * stalled); a job whose last read (`kept`, `{job, at}`) failed is not read again sooner either: the time bound judges
 * it meanwhile.
 */
export function jobReadDue({ target, kept, now, soonest, actionsToken }) {
  const within = (t, ms) => now - Date.parse(t) <= ms;
  if (target.app !== ACTIONS_APP_ID || !actionsToken || within(target.started_at, soonest)) return false;
  return !(kept && !kept.job && within(kept.at, soonest - 1));
}

/**
 * The hung required checks on a queue commit (logic.mjs queueHangs), read from their progress: each running required
 * check that is an Actions job has its job read (`actions/jobs/{id}`: its steps), and a step that has run long enough to
 * be judged has its normal duration read from the workflow's recent green runs (github.mjs stepDurations), once per
 * `cache` (one merge pass, or one watch). Actions are read with `actionsToken` (the job token's `actions: read`); with
 * none (the local route, whose App has no Actions permission), or an unread job or history, a check is judged by the
 * time bound `hungMs` only. `checks` are the commit's checks when the caller has read them (awaitChecks' `progress`).
 * `stall`: when a step counts as hung (logic.mjs STALL_DEFAULTS, the repository's settings). A job is read only once its
 * check could be hung (past min(`stall.floorMs`, `hungMs`)), and read again only when
 * its last reading in `cache` is that old, judges it stalled now, or is past `hungMs`: until then no step it moved on to
 * could be stalled, so that reading stands.
 */
export async function hangsOn(repo, sha, { names, checksAt, now = Date.now(), hungMs = QUEUE_HUNG_MS, actionsToken = null, cache = {}, checks: given = null, stall = STALL_DEFAULTS }, opts) {
  const checks = given ?? (await queueCommitChecks(repo, sha, opts));
  const aopts = { ...opts, token: actionsToken || opts.token };
  const jobs = new Map();
  const baselines = new Map();
  cache.baselines ??= new Map();
  cache.read ??= new Map();
  const soonest = Math.min(stall.floorMs, hungMs);
  const within = (t, ms) => now - Date.parse(t) <= ms;
  // The step's baseline, read once per cache and only once the step could be stalled by it.
  const baseline = async (job) => {
    if (!needsBaseline(job, { fallbackMs: hungMs, now, stall })) return null;
    const key = stepKey(job, jobPosition(job).step);
    if (!cache.baselines.has(key)) cache.baselines.set(key, stepDurations(repo, { runId: job.run_id, jobName: job.name, stepName: jobPosition(job).step }, aopts, cache).then(stepBaselineMs, () => null));
    const b = await cache.baselines.get(key);
    if (b !== null) baselines.set(key, b);
    return b;
  };
  // Even with no running job, a missing check can come due.
  noteMoment(Date.parse(firstCheckAt(checks, { fallback: checksAt })) + hungMs, now);
  for (const t of queueTargets(names, checks).targets) {
    // The time bound judges a check whose job is not read.
    noteMoment(Date.parse(t.started_at) + hungMs, now);
    const kept = cache.read.get(t.id);
    if (!jobReadDue({ target: t, kept, now, soonest, actionsToken })) continue;
    let job = kept?.job && within(kept.at, soonest - 1) && within(kept.job.started_at, hungMs) && within(t.started_at, hungMs) && !jobStall(kept.job, { baselineMs: await baseline(kept.job), fallbackMs: hungMs, now, checkStartedAt: t.started_at, stall }) ? kept.job : null;
    if (!job) {
      job = await rest(`repos/${repo.full}/actions/jobs/${t.id}`, aopts).catch(() => null);
      cache.read.set(t.id, { job, at: new Date(now).toISOString() });
      if (!job) continue;
      await baseline(job);
    }
    jobs.set(t.id, job);
  }
  return queueHangs({ names, checks, jobs, baselines, checksAt, now, hungMs, stall });
}

/**
 * Decides Pendulum's HUNG_CODE removals after `since` whose record names the steps they judged hung (logic.mjs
 * hungOutcome, against the required checks `names`), oldest first, until QUEUE_CLEARED_MAX are cleared: a "green" one is
 * marked `cleared` (queueRetry counts it toward no try). Each job (`actions/jobs/{id}`, with `actionsToken`; with none,
 * as on the local route, nothing is read or cleared) and each queue commit's checks (queueCommitChecks) are read at most
 * once. Returns `{cleared, pending, unread}`: `cleared` whether any was cleared;
 * `pending` `{at, by}` for the oldest removal still undecided (a job of it unread or running before its `by`, the
 * earliest of its steps' deadlines, when the wait ends), where deciding stops, since whether a later one may be cleared
 * hangs on it; `unread` whether a job read failed.
 * Decided on the jobs' recorded ids, step names and numbers, statuses, conclusions and times only.
 */
export async function clearSlowHangs(repo, { issue, prNumber, removals, since, names = [], actionsToken = null, now = Date.now() }, opts) {
  const aopts = { ...opts, token: actionsToken };
  return drive(slowHangSteps({ issue, prNumber, removals, since, names, actions: !!actionsToken, now }), (s) => (s.read === "job" ? rest(`repos/${repo.full}/actions/jobs/${s.id}`, aopts) : queueCommitChecks(repo, s.sha, opts)));
}

/**
 * clearSlowHangs' reads as steps (steps.mjs), its whole decision: "job" (an Actions job by `id`, read only with
 * `actions`, the Actions token) and "checks" (queueCommitChecks of the queue commit `sha`), each at most once, oldest
 * removal first, none past QUEUE_CLEARED_MAX cleared or the first undecided one. Marks each removal cleared and returns
 * clearSlowHangs' answer.
 */
export function* slowHangSteps({ issue, prNumber, removals, since, names = [], actions = false, now = Date.now() }) {
  const from = Date.parse(since);
  const judged = (removals || []).filter((r) => r.code === HUNG_CODE && Array.isArray(r.hung) && r.hung.length && !(Date.parse(r.at) <= from)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const out = { cleared: false, pending: null, unread: false };
  if (!actions || !judged.length) return out;
  const jobs = new Map();
  const checks = new Map();
  let clears = 0;
  for (const r of judged) {
    if (clears >= QUEUE_CLEARED_MAX) break;
    for (const id of new Set(r.hung.map((h) => h.job).filter(Number.isInteger))) {
      if (jobs.has(id)) continue;
      let job = null;
      try {
        job = yield { read: "job", id };
      } catch {
        out.unread = true;
      }
      if (job) jobs.set(id, job);
    }
    for (const sha of new Set(r.hung.map((h) => h.head).filter(Boolean))) {
      if (checks.has(sha)) continue;
      let list = null;
      try {
        list = yield { read: "checks", sha };
      } catch {
        out.unread = true;
      }
      if (list) checks.set(sha, list);
    }
    const what = hungOutcome(r.hung, { jobs, checks, names }, now);
    if (what === "pending") {
      out.pending = { at: r.at, by: r.hung.map((h) => h.by).sort()[0] };
      return out;
    }
    if (what !== "green") continue;
    r.cleared = true;
    out.cleared = true;
    clears += 1;
    log(`#${issue}: the step Pendulum judged hung when it took PR #${prNumber} out of the merge queue at ${logTime(r.at)} then finished green, and its job too, before the queue's own deadline; that removal counts toward no try`);
  }
  return out;
}

/**
 * A PR's merge queue entry as the merge pass reads it: null when it is not in the queue, else the entry
 * (github.mjs mergeQueueEntry) with queueStall's answer for its merge_group commit (`stalled` with `hung` for a required
 * check that made no progress, or `waitMs` until it could be judged). `gate` is the required checks
 * (github.mjs requiredCheckSpecs): CI from their integration on the commit is the gate starting, code scanning's runs
 * are not (logic.mjs queueGate). `hungMs` is the pass's or the watch's one fallback bound (queueBoundMs), `cache`
 * its one cache of step history (hangsOn), so both judge a check alike; `stall` the repository's stall limits.
 */
export async function queueEntryState(repo, prNumber, opts, now = Date.now(), gate = [], { hungMs = QUEUE_HUNG_MS, actionsToken = null, cache = {}, stall = STALL_DEFAULTS } = {}) {
  const entry = await mergeQueueEntry(repo, prNumber, opts);
  if (!entry) return null;
  let checksAt = null;
  let observe = null;
  let started = false;
  let hung = null;
  if (queueBuilding(entry)) {
    const ci = await queueChecks(repo, entry.head, gate, { ...opts, actionsToken });
    ({ started, checksAt } = ci);
    if (!checksAt) {
      // A different process may make the next pass. GitHub dates the first sighting of this build on the PR.
      const mark = marker(prNumber, "queue-build", `${entry.head}:${entry.enqueuedAt}`);
      const seen = await markedComment(repo, prNumber, mark, opts);
      checksAt = seen?.created_at ?? null;
      if (!seen) observe = mark;
    }
    if (started && checksAt) hung = await hangsOn(repo, entry.head, { names: ci.names, checksAt, checks: ci.checks, now, hungMs, actionsToken, cache, stall }, opts);
  }
  const judged = queueStall(entry, { started, checksAt, now, hung, stall });
  if (judged.waitMs) noteMoment(now + judged.waitMs, now);
  return { ...entry, checksAt, observe, ...judged };
}

/**
 * applyExit's input for a send-back that Blocks (logic.mjs staleDecision): `why` "stuck" (the conflict came back on the
 * base the last rebase resolved, `record` its rebase record, files named) or "limit" (`limit`, the rebase_limit in
 * force, rebases in a day).
 * Its key names the condition, the PR's head and the recovery time (`since`, rebaseMarkers), so the dispatcher
 * and a `run --wait` loop Blocking the same condition write one comment, not two @mentions; a new head or a human
 * recovery is a new condition, so it notifies again.
 */
export function rebaseBlock({ issue, pr, why, record = null, since = null, notify, stage, limit = REBASE_LIMIT }) {
  const reason = rebaseBlockReason(why, { record, defaultBranch: pr?.base?.ref || "main", behind: pr?.mergeable_state === "behind", limit });
  return { issue, pr, exit: "blocked", reason, cause: "work", notify, stage, key: `rebase-${why}:${pr?.head?.sha || "none"}:${since || ""}` };
}

/**
 * The rebase send-backs on the Objective's PR since the last activation (a human
 * recovery starts the count over): the notices Pendulum left and the worker's records of the rebases that conflicted
 * (logic.mjs prNotes, each by its own time). `effective` counts the markers whose send-back pushed (one that names the PR's
 * head now produced no push: its worker never ran or died, so it is sent again), `recent` those of the last
 * REBASE_WINDOW_MS (staleDecision's bound) but for the overtaken ones (rebaseNotice); `already` says a marker names the head now, so no second comment is posted
 * for it. `record` is the newest rebase record of a pass that pushed, and `stuck` that record when the PR still needs
 * a rebase and the default branch is still the base it was made onto: the conflict came back after its resolution,
 * with nothing merged since (a failed read of the branch leaves `stuck` null: the send-back goes ahead, and the worker
 * Blocks a conflict it cannot resolve itself). Only Pendulum's own comments count (isSelf).
 * `unread` means the recovery time, Pendulum's login or the comments could not be read.
 */
export async function rebaseMarkers(repo, { issue, pr, objectiveLabel, events = undefined }, opts, now = Date.now()) {
  return drive(rebaseSeen({ issue, pr }, now), (s) =>
    s.read === "since" ? readRecoveryEpoch(repo, issue, objectiveLabel, opts, { events }) : s.read === "self" ? selfLogin() || primeSelf(opts) : s.read === "comments" ? listComments(repo, pr.number, opts) : branchState(repo, s.branch, opts),
  );
}

/**
 * rebaseMarkers' reads as steps (steps.mjs), its whole decision: `{read: "since"}`, the Objective's last activation
 * (stop.mjs recoveryEpoch); `{read: "self"}`, Pendulum's own login (null when unknown), asked only once the recovery
 * time is read and a PR is given; `{read: "comments"}`, the PR's comments, asked only when both are known; `{read:
 * "tip", branch}`, the PR's base branch (github.mjs branchState), read only when a rebase record is there and the PR
 * is behind or conflicts. Returns what rebaseMarkers says, at `now` (ms).
 */
export function* rebaseSeen({ issue, pr }, now = Date.now()) {
  const none = { effective: 0, recent: 0, already: false, record: null, stuck: null };
  // A read that fails leaves the count unknown: `unread`, so the caller holds the PR this tick rather than count none.
  let unread = null;
  let since = null;
  try {
    since = yield { read: "since" };
  } catch (e) {
    unread = e;
  }
  if (!pr) return { ...none, since };
  // Only Pendulum's own comments: a writer's pasted marker is no send-back or rebase of Pendulum's.
  if (!unread && !(yield { read: "self" })) unread = new Error("Pendulum's own login is unknown");
  let listed = [];
  if (!unread) {
    try {
      listed = yield { read: "comments" };
    } catch (e) {
      unread = e;
    }
  }
  if (unread) {
    log(`#${issue}: the send-backs on PR #${pr.number} could not be read (${errCode(unread)}); held this tick`);
    return { ...none, since, unread: true };
  }
  const comments = listed.filter(isSelf);
  const counts = (x) => !since || Date.parse(x.at) > Date.parse(since);
  const notices = prNotes(comments, issue, "rebase").filter(counts);
  const here = (x) => x.key === pr.head?.sha;
  const pushed = notices.filter((x) => !here(x));
  const recent = pushed.filter((x) => now - Date.parse(x.at) < REBASE_WINDOW_MS && x.data.overtaken !== true).length;
  const record = ontoNotes(comments, issue).filter((r) => counts(r) && r.from !== pr.head?.sha).at(-1) ?? null;
  let stuck = null;
  if (record && ["behind", "dirty"].includes(pr.mergeable_state)) {
    let tip = null;
    try {
      tip = yield { read: "tip", branch: pr.base?.ref || "main" };
    } catch (e) {
      log(`#${issue}: ${pr.base?.ref} could not be read (${errCode(e)}); the send-back goes ahead`);
    }
    if (tip?.head === record.base) stuck = record;
  }
  // The PR's third-party wait record (third-party-review.mjs waitOf), read from the same comments.
  // Its account-wait record (account-wait.mjs): a review waiting on two account labels.
  // Its base-wait record (base-wait.mjs, #727): a stage that ended waiting for the default branch to pass a check again.
  // Its base-check record (#1124): a check of the default branch's head its stage runs for every Objective waiting on it.
  return { effective: pushed.length, recent, already: notices.some(here), since, record, stuck, wait: waitOf(listed, issue), accountWait: accountWaitOf(listed, issue), baseWait: baseWaitRecord(listed, issue), baseCheck: baseCheckRecord(listed, issue) };
}

/**
 * The send-back's notice, one line of the PR's records comment (recordOnPr): its marker (naming the head it saw), why
 * the worker rebases it, and which of the `limit` send-backs in 24 h (rebase_limit) this is (`recent`, rebaseMarkers:
 * the ones before it that pushed), also in the marker's record `{at, n, limit, on, after}` (`at` when it was sent back;
 * `on` what the PR waited on: "conflict" or "behind"; `after` the sibling the merge order held it for until now, `{issue, pr}`, overlap.mjs orderWaitOn; `overtaken`
 * when the PR was not finished at that head, overlap.mjs finishedAt, or the merge order held it: it counts toward no limit, #1657, #1977), which
 * `pendulum status` and the count of Pendulum's updates of the PR read (updates.mjs sendBacksOf).
 */
export function rebaseNotice(issue, pr, recent = 0, limit = REBASE_LIMIT, after = null, overtaken = false, restack = false) {
  const base = `\`${pr.base?.ref || "main"}\``;
  const line = (record, text) => noteLine(marker(issue, "rebase", pr.head.sha), { at: new Date(githubNow()).toISOString(), ...record }, text);
  // Built ahead (#1729): every issue that blocked it has closed, and its own commits go onto the default branch. No
  // rebase of the rebase limit's: nothing fell behind.
  if (restack) return line({ n: recent, limit, on: "blocker", overtaken: true }, `every issue that blocked this one has closed; sending the branch, built ahead on its blocker's pull request, to the worker to put its own commits onto ${base} and validate them there. Then its review starts (this counts toward no rebase limit).`);
  const count = overtaken ? "other PRs merged first, so it does not count toward the rebase limit" : `rebase ${recent + 1} of at most ${limit} in 24 h`;
  const dirty = pr.mergeable_state === "dirty";
  return line({ n: recent + (overtaken ? 0 : 1), limit, on: dirty ? "conflict" : "behind", ...(after ? { after } : {}), ...(overtaken ? { overtaken } : {}) }, `the branch ${dirty ? "conflicts with" : "is behind"} ${base} after other PRs merged; sending it back to the worker to rebase and revalidate (${count}; the issue's progress comments show each rebase's cost).`);
}

/**
 * The required jobs GitHub never started (triage.mjs notStartedJobs) on the merge_group commits of the PR's failed queue
 * runs since `since`, newest first, at most `tries` commits: the first commit with any is the answer, or [] (none, or
 * nothing readable: the Block then says what queueRetry says). Actions are read with `actionsToken`, else `opts.token`.
 */
export async function queueNotStarted(repo, { prNumber, base, since, names, tries, actionsToken = null }, opts) {
  if (!base || !names?.length) return [];
  const aopts = { ...opts, token: actionsToken || opts.token };
  const runs = await mergeGroupRuns(repo, prNumber, base, since, aopts).catch((e) => {
    log(`PR #${prNumber}'s merge_group runs are unreadable (${errCode(e)}); the Block names the queue's codes only`);
    return [];
  });
  const shas = [...new Set(runs.map((r) => r.sha))].slice(0, Math.max(1, tries || 1));
  for (const sha of shas) {
    const failedRuns = latestRuns(await checkRuns(repo, sha, opts).catch(() => []))
      .filter((r) => r.status === "completed" && !["success", "neutral", "skipped"].includes(r.conclusion))
      .map((r) => ({ id: r.id, name: r.name, conclusion: r.conclusion, suite: r.check_suite?.id ?? null, started_at: r.started_at ?? null, completed_at: r.completed_at ?? null }));
    if (!failedRuns.length) continue;
    const stuck = await notStartedJobs({ repo, failedRuns, required: names, token: opts.token, actionsToken: aopts.token }).catch(() => []);
    if (stuck.length) return stuck;
  }
  return [];
}

// ------------------------------------------------------------------ a red merge-queue run

/** The queue's removal code when the required checks failed on its merge_group commit (GitHub's FAILED_CHECKS). */
export const QUEUE_RED_CODE = "failed_checks";
/** How many review stages look for a red drop's merge-group run before it counts as unread (`none`). */
export const QUEUE_RED_READS = 2;
/** How far back from a drop the PR's merge-group runs are listed at most (one page of runs, newest first). */
export const QUEUE_RED_LOOKBACK_MS = 6 * 3600_000;

/** The most characters of a queue red's failure lines its record keeps (the progress question's before-red). */
export const QUEUE_LEAD_CHARS = 1200;
const QUEUE_RED_RECORD = (issue) => `<!-- pendulum:${issue}:queue-red-record `;
/** The marker of Pendulum's record of one red queue drop on the issue, keyed by the drop's time (one comment per drop). */
export const queueRedMarker = (issue, at) => marker(issue, "queue-red", String(at).replace(/[^0-9TZ:.-]/g, ""));
/** How far a record's state has come, so of two records of one drop (two writers) the later one counts. */
const QUEUE_RED_RANK = { handed: 0, superseded: 1, requeued: 1, fixed: 1, blocked: 1 };

/**
 * The comment for one red queue drop (queueRedMarker): a record line (`{at, state, head, kind, sigs, jobs}` as JSON, read back
 * by queueRedRecords) and one line for a person. `head`: the PR head the drop was of; `after`: no merge-group run created
 * before it is the drop's (the removal before it, or the drop count's bound); `tries`: the review stages that started its
 * fix pass; `ends`: how each of those tries ended that recorded an end (queueTryEnd: `committed`, or `idle` when it ran
 * and committed nothing; a try with none recorded ended early: a crash, a stop, a pause, a cap or a limit); `reads`: the stages that found no run of it yet. `state`: `handed` (the merge pass gave it to the review stage; it stays so until a stage has
 * decided it, or its fix pass has committed), `fixed` (the PR's own change, and its fix pass
 * committed: `sigs` its failure classes, `jobs` its failing jobs (queueJobs), `lead` their failure lines for a decision
 * call, at most QUEUE_LEAD_CHARS), `requeued` (not the PR's change, or not known to be: `kind` which; enqueued again
 * as any drop), `blocked` (the PR's own change, its fix pass before it making no progress) or `superseded` (the PR's head moved on before a stage read it).
 * `failure` (queueRedCause, never stored) carries the attribution for the line a person reads.
 */
export function queueRedBody(issue, prNumber, rec) {
  const at = Number.isFinite(Date.parse(rec.at)) ? whenText(rec.at) : "an unknown time";
  const cause = sanitize(queueRedCause(rec.failure));
  const said = {
    handed: rec.failure ? `${cause}: handed to the review stage for a fix pass` : "the review stage reads whether the failure is the PR's own change",
    fixed: `${cause}: its fix pass committed, then the queue again`,
    requeued: `not known to be the PR's change (${rec.kind || "unknown"}): enqueued again as any drop`,
    blocked: `${cause}${rec.kind === "cancelled" ? "" : ", past its fix passes"}: Blocked`,
    superseded: "the PR's head moved on before it was read: nothing to do for it",
  }[rec.state] || rec.state;
  const json = { at: rec.at, state: rec.state, ...(rec.head ? { head: rec.head } : {}), ...(rec.after ? { after: rec.after } : {}), ...(rec.kind ? { kind: rec.kind } : {}), ...(rec.sigs?.length ? { sigs: rec.sigs } : {}), ...(rec.jobs?.length ? { jobs: rec.jobs } : {}), ...(rec.lead ? { lead: String(rec.lead).slice(0, QUEUE_LEAD_CHARS) } : {}), ...(rec.tries ? { tries: rec.tries } : {}), ...(Array.isArray(rec.ends) ? { ends: rec.ends } : {}), ...(rec.reads ? { reads: rec.reads } : {}) };
  return `${QUEUE_RED_RECORD(issue)}${JSON.stringify(json)} -->\nPendulum: the merge queue's run of PR #${Number(prNumber)}'s required checks failed (${QUEUE_RED_CODE}) at ${at}; ${said}.`;
}

/**
 * The records of red queue drops on the issue (queueRedBody), oldest first: `{at, state, head, kind, sigs}`. Pendulum's own
 * comments or those of someone who can push (trustedAuthor): a merge pass and a review stage of one Objective can run
 * under different logins (`serve --all` beside the Action's dispatcher). Two records of one drop: the one further on.
 */
export function queueRedRecords(comments, issue) {
  const byAt = new Map();
  for (const c of comments || []) {
    if (!trustedAuthor(c) || !(c.body || "").startsWith(marker(issue, "queue-red").replace(/ -->$/, ":"))) continue;
    const line = (c.body || "").split("\n").find((l) => l.startsWith(QUEUE_RED_RECORD(issue)) && l.endsWith(" -->"));
    try {
      const v = JSON.parse(line.slice(QUEUE_RED_RECORD(issue).length, -4));
      if (!Number.isFinite(Date.parse(v?.at)) || typeof v?.state !== "string") continue;
      const count = (x) => (Number.isInteger(x) && x > 0 ? x : 0);
      const rec = { at: v.at, state: v.state, head: typeof v.head === "string" ? v.head : null, after: Number.isFinite(Date.parse(v.after)) ? v.after : null, kind: v.kind ?? null, sigs: Array.isArray(v.sigs) ? v.sigs.map(String) : [], jobs: Array.isArray(v.jobs) ? v.jobs.filter((j) => Array.isArray(j) && typeof j[0] === "string").map(([name, id, folds]) => [name, typeof id === "string" ? id : null, typeof folds === "string" ? folds : null]) : null, lead: typeof v.lead === "string" ? v.lead.slice(0, QUEUE_LEAD_CHARS) : "", tries: count(v.tries), ends: Array.isArray(v.ends) ? v.ends.filter((e) => QUEUE_TRY_ENDS.includes(e)) : null, reads: count(v.reads) };
      const key = new Date(Date.parse(v.at)).toISOString();
      const had = byAt.get(key);
      const rank = (r) => (QUEUE_RED_RANK[r.state] ?? 1) * 1_000_000 + r.tries * 10_000 + (r.ends?.length ?? 0) * 100 + r.reads;
      if (!had || rank(rec) >= rank(had)) byAt.set(key, rec);
    } catch {
      // not a record
    }
  }
  return [...byAt.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** The kinds of a queue red (queueRedOf) that are GitHub's side, not the checks': an outage. */
const QUEUE_OUTAGE_KINDS = ["infra", "not-started"];
/** Whether a record is of the drop at `at` (the timeline's time, to the minute as the requeue records match). */
const sameDrop = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= 60_000;

/** Write (or update) the record of the drop at `rec.at` on the issue. */
export const writeQueueRed = (repo, issue, prNumber, rec, opts) => upsertComment(repo, issue, queueRedMarker(issue, rec.at), queueRedBody(issue, prNumber, rec), opts);

/**
 * A queue red's failing jobs as its record keeps them for the progress check: [name, signature id, digest of its folded
 * failure lines with their counts] (fix-progress.mjs signed; null for a job with no failure line), a roll-up of other
 * failing jobs left out (reds.mjs `aggregate`, rollUp: it only repeats the jobs it gathers).
 */
export const queueJobs = (jobs) =>
  (jobs || [])
    .filter((j) => !j.aggregate)
    .map((j) => {
      const x = signed(j.sig);
      return [j.name, x?.id ?? null, x?.folds ?? null];
    });

/** A failure class of the queue's red: the failing job's failure signature (triage.mjs failureSignature), else its name. */
export const queueRedClass = (job) => (job?.sig?.id ? `sig:${job.sig.id}` : `job:${job?.name}`);

/**
 * A base failure's wait (reds.mjs baseWaitOf) as a progress line says it (#727; base-wait.mjs baseWaitFor: a local
 * command's, #1103, waits for the default branch's head to move).
 */
export const baseWaitText = (wait) => (wait ? `the stage waits, holding no slot, for ${baseWaitFor(wait)}${wait.commands ? "" : ` (failing on ${wait.branch}@${String(wait.sha).slice(0, 7)})`}, then goes on by itself` : "handed back");
/** The same wait's fields on its progress step (progress-card.mjs: the waiting line). */
export const baseWaitStep = (wait) => (wait ? { waitJobs: wait.jobs, base: wait.branch, baseSha: wait.sha, ...(wait.commands ? { waitCommands: true } : {}), ...(wait.outside ? { waitOutside: true, waitShared: wait.shared ?? [] } : {}) } : {});

/**
 * The same-failure judge of redDetail's steady rule on a red on `sha` (reds.mjs baseMatch): triage.mjs openTriage
 * `same` when triage's `modelBase` says nothing points at the change (triage gave this head's failing jobs verdicts,
 * none the change's at the floor, and GitHub annotates no failure on a file the PR changes) or a fix pass was already
 * handed a red (`handed`, #862: the red as it stands after it is judged whatever triage read); else, with a decider,
 * reds.mjs sameKeptOut (structure alone, what it leaves open not the same: the fix pass goes first). Null with no triage
 * or no decider (reds.mjs sameByStructure: what structure leaves open is unjudged). A `modelBase` that fails keeps the
 * model out.
 */
export async function baseJudge(triage, { sha, failedRuns, handed = false }) {
  if (!triage?.same || triage.off || !failedRuns?.length) return null;
  if (handed) return triage.same;
  const m = triage.modelBase ? await Promise.resolve(triage.modelBase({ sha, failedRuns })).catch((e) => ({ ok: false, why: `its check failed (${String(e?.message || e).slice(0, 80)})` })) : { ok: false, why: "triage has no such check" };
  if (m?.ok) return triage.same;
  log(`base-failure check on ${String(sha).slice(0, 7)}: the steady rule by failed step only, as ${m?.why || "nothing was said"}; the probe and any red after a fix pass are judged in full`);
  return sameKeptOut;
}

/**
 * Why the default branch's probe of failing job `run` waits (reds.mjs probeJobs `defer`, #862), else null. The probe is
 * the fact; triage's read only orders it after one fix pass. A job triage reads as the change's at the floor, or whose
 * failure GitHub annotates on a file the PR changes (`ask`: triage.mjs probeBase, {ok, why}), on a red no fix pass of the
 * stage was handed with that job failing, is probed after that pass. A job in any red the stage saw before (`seen`, red
 * shapes: validationLoop redShape, the one the last fix pass was handed among them) is probed now, whatever triage
 * reads. No triage, or a read that fails, defers nothing. A failing validation command (#1103, validationLoop
 * commandsBase) is asked about the same way, `run` naming the command and `ask` triage.mjs commandBase; a command
 * that reads as the change's own (triage.mjs commandOwn) never comes here again.
 */
export async function probeDeferral({ run, seen = [], ask = null }) {
  if (!ask || seen.some((red) => red?.jobs?.some((j) => j.name === run.name))) return null;
  const a = await Promise.resolve()
    .then(() => ask(run))
    .catch(() => null);
  return a && !a.ok ? a.why || "triage gave no reason" : null;
}

/**
 * What a red queue drop the merge pass handed to the review stage is, decided as a red PR check is (validationLoop): the
 * PR's merge-group run of this drop (github.mjs mergeGroupRuns, any status, read with `actionsToken`): the newest
 * created after `after` (the removal before the drop; at most QUEUE_RED_LOOKBACK_MS back) and by the drop. None listed yet
 * (or no failed check on it while it still runs) is `unread`: nothing decided, the caller reads it again. Then its
 * commit's failed check runs, in order: a required job GitHub never started
 * (`not-started`), a job cancelled neither at its time limit nor by fail-fast (`cancelled`: no flake and not known to be
 * the PR's change, triage.mjs redCancels), every failed job on GitHub's side once triage asked (`infra`, triage.mjs
 * infra: never one triage read as the change's), triage's flaky verdict (`flaky`, triage.mjs classify), every failing job failing the same way on the default branch (`base`,
 * reds.mjs allOnBase), else the PR's own change (`own`, with or without triage; `limit` when a job ran past its time
 * limit, its `reason` that). Not known, so enqueued again as any drop: no failed run or no failed job's log could be read
 * (`none`), or every failing job fails the same way on the default branch or got no answer on whether it does
 * (`unjudged`, or `unjudged-outage` when the decider's vendor was out: reds.mjs undecidedOnBase; the stage harness's usage
 * limit that stopped the question throws UsageLimitReached). Triage's verdicts come first: the decision model may judge
 * the red the default branch's only when they and the failures point at nothing the PR changes, or `handed` (a queue fix
 * pass was handed one of the PR's reds before: baseJudge). Returns `{kind, sha, reason}`; for `own` also `red` (what the answer pass is handed: {sha, failures,
 * detail, tail, lead, command, queue: true}), `sigs` (its classes, queueRedClass), `unsure` (the sentence saying it is the change's only because no triage verdict cleared the floor, triage.mjs unsureRed: what the lines and the Block say instead of "the PR's own change"), `jobs` (queueJobs: what the
 * progress check compares) and `passed` (the check runs that concluded success on the queue's commit).
 */
export async function queueRedOf({ repo, issue, prNumber, base, at, after = null, names = [], handed = false, triage = null, token, actionsToken = token }) {
  const opts = { token };
  const floor = queueSince([after, new Date(Date.parse(at) - QUEUE_RED_LOOKBACK_MS).toISOString()]);
  let unreadable = null;
  const runs = await mergeGroupRuns(repo, prNumber, base, floor, { token: actionsToken }, { any: true }).catch((e) => {
    unreadable = errCode(e);
    log(`PR #${prNumber}'s merge_group runs are unreadable (${unreadable})`);
    return [];
  });
  // This drop's run: created after the removal before it (`after`) and by the drop, finished or still running (the
  // queue drops a PR at its first failed required job, while the run's other jobs go on). Never an earlier drop's run.
  const run = runs.find((r) => Date.parse(r.at) > Date.parse(floor) && !(Date.parse(r.at) > Date.parse(at) + 60_000));
  if (!run) return unreadable ? { kind: "none", sha: null, reason: `the PR's merge-queue runs could not be read (${unreadable})` } : { kind: "unread", sha: null, reason: "no merge-queue run of this drop is listed yet" };
  const sha = run.sha;
  const allRuns = await checkRuns(repo, sha, opts).catch(() => []);
  // The check runs that passed on the queue's commit: what the progress check counts as fixed (fix-progress.mjs).
  const passed = allRuns.filter((r) => r.status === "completed" && r.conclusion === "success").map((r) => r.name);
  // The latest run of each name only (evaluateChecks): a re-run supersedes.
  const failedRuns = latestRuns(allRuns)
    .filter((r) => r.status === "completed" && !["success", "neutral", "skipped"].includes(r.conclusion))
    .map((r) => ({ id: r.id, name: r.name, conclusion: r.conclusion, suite: r.check_suite?.id ?? null, started_at: r.started_at ?? null, completed_at: r.completed_at ?? null }));
  if (!failedRuns.length) return run.status && run.status !== "completed" ? { kind: "unread", sha, reason: `no failed check run on the queue's commit ${sha.slice(0, 7)} yet` } : { kind: "none", sha, reason: `no failed check run on the queue's commit ${sha.slice(0, 7)}` };
  const stuck = await notStartedJobs({ repo, failedRuns, required: names, token, actionsToken, cache: triage?.cache ?? new Map() }).catch(() => []);
  if (stuck.length) return { kind: "not-started", sha, reason: notStartedReason(stuck) };
  // Cancelled jobs (triage.mjs redCancels), read through triage's own reads: a red that is only cancels, one of them one
  // Pendulum cannot place (`unplaced`: a person's or the API's cancel), is no flake and not known to be the PR's change,
  // so the stage Blocks (`cancelled`); one stopped at its limit gets the queue's fix pass, worded as that, never as the
  // PR's own change.
  const cancelReads = triage?.cache ?? new Map();
  const cancels = await redCancels(repo, failedRuns, { token, actionsToken, sha, required: names, cache: cancelReads }).catch(() => ({ all: [], unplaced: [], onlyCancels: false }));
  if (cancels.onlyCancels && cancels.unplaced.length) return { kind: "cancelled", sha, reason: unplacedCancelText(cancels.unplaced) };
  const past = cancels.all.filter((c) => c.atLimit);
  // Triage first: its verdicts on this commit say whether the decision model may judge the red the default branch's.
  const verdict = await triage?.classify?.({ sha, failedRuns, required: names }).catch((e) => {
    log(`triage failed: ${String(e?.message || e).slice(0, 160)}`);
    return { flaky: false, off: true };
  });
  // GitHub's side on structure alone (triage.mjs infra), read after the model's answers on this commit, so a set-up or
  // checkout failure the model read as the change's is no outage.
  if (await triage?.infra?.({ sha, failedRuns, required: names }).catch(() => false)) return { kind: "infra", sha, reason: "every failed job failed in its set-up or checkout on GitHub's side" };
  const detail = await redDetail({ repo, issue, prNumber, sha, failedRuns, required: names, token, actionsToken, sinceGreen: false, same: await baseJudge(triage, { sha, failedRuns, handed }), cache: cancelReads }).catch((e) => {
    log(`red detail unavailable: ${String(e?.message || e).slice(0, 160)}`);
    return null;
  });
  return queueRedKind({ sha, detail, verdict, past, names, passed });
}

/**
 * queueRedOf's decision once its reads are made, from them as plain values: `detail` (redDetail, null when unread),
 * triage's `verdict` (null: triage off), the failed jobs cancelled at their time limit (`past`, redCancels' `atLimit`),
 * the required checks `names` and the check runs that `passed` on the queue's commit `sha`. Returns queueRedOf's answer.
 */
export function queueRedKind({ sha, detail, verdict, past = [], names = [], passed = [] }) {
  // No failed job's log could be read: nothing says what failed, so no fix pass is spent on it.
  if (!detail?.jobs?.some((j) => String(j.log || "").trim())) return { kind: "none", sha, reason: `the failed jobs' logs on the queue's commit ${sha.slice(0, 7)} could not be read` };
  if (verdict?.flaky) return { kind: "flaky", sha, reason: "triage reads every failing job as a flake" };
  if (allOnBase(detail)) return { kind: "base", sha, reason: baseFailureReason(detail) };
  // The default branch's commit both passes and fails every such job the same way (#1474, reds.mjs intermittentOnBase):
  // a flake by GitHub's own runs, not the PR's, so the PR is enqueued again as for a flake triage read.
  const mixed = intermittentOnBase(detail);
  if (mixed) return { kind: "intermittent", sha, reason: detail.jobs.filter((j) => j.intermittent).map((j) => intermittentFact({ job: j.name, intermittent: j.intermittent })).join(" ") };
  // All the default branch's but for a same-failure judgement that got no answer: not known to be the PR's. The drop
  // stays handed when the stage harness's usage limit stopped the question; the stage ends on it.
  const unjudged = undecidedOnBase(detail);
  if (unjudged?.limited) throw new UsageLimitReached(unjudged.limited, { since: Date.now(), label: "same-failure check" });
  if (unjudged) return { kind: unjudged.cause === "outage" ? "unjudged-outage" : "unjudged", sha, reason: unjudged.why };
  const command = `required checks ${names.join(", ")} on the merge queue's commit ${sha.slice(0, 7)}`;
  const { failures, lead, tail } = redOfDetail(detail, { failed: { command, ok: false, code: 1, output: "" } });
  const first = String(lead || "").split("\n")[0].replace(/^--- /, "") || command;
  // Not a flake and not the default branch's: the fix pass, with or without a model (triage off reads no red a flake), as
  // a red PR check gets; the progress check bounds it (queueRedSteps).
  // `limit`: the red is a job past its time limit, which the fix pass answers; said as that, never as the PR's own change.
  const reason = past.length ? `${past.map((c) => c.past).join("; ")} on the queue's commit ${sha.slice(0, 7)}` : first;
  // `unsure`: the change's only because no triage verdict cleared the floor (triage.mjs unsureRed), said as that.
  const unsure = past.length ? "" : verdict?.unsure?.text || "";
  return { kind: "own", sha, reason, ...(past.length ? { limit: true } : {}), ...(unsure ? { unsure } : {}), red: { sha, failures, detail: { ...detail, queue: true }, tail, lead, command, queue: true }, sigs: [...new Set(detail.jobs.map(queueRedClass))], jobs: queueJobs(detail.jobs), passed };
}

/**
 * The review stage's step for a red queue drop the merge pass handed it: the issue's newest record, when it is `handed`.
 * A record of another head than the PR's `head` now is `superseded` (the head moved on: a fix, a person's push). Else the
 * drop is read (queueRedOf) and: `requeued` (written now: not known to be the PR's change), `blocked` (a job cancelled
 * by a person or the API, queueRedOf `cancelled`, at once; or the PR's own change, or a job past its time limit,
 * and the last fix pass since the Objective's last re-entry (its Objective label, `pendulum:restart` or a Block) or its
 * last merged part (a `followed` exit record) made no progress on the red it was handed: fix-progress.mjs,
 * `progressCheck`'s judge, with every red fixed since then as the ones seen; the stage Blocks with `reason`) or `fixing` (the PR's own change: the
 * answer pass gets `red`; the record stays `handed`, its `tries` counted, until recordQueueFix writes `fixed` once that
 * pass has committed, so a stage that ends early leaves it for the next; a try that ran and committed nothing, recorded
 * `idle` in `ends` (recordQueueIdle), Blocks, as no progress; a record without `ends` Blocks at two tries). Null when nothing is pending. `names()` gives the required checks,
 * read only then.
 */
export async function readQueueRed({ repo, issue, prNumber, base, head, names = async () => [], triage = null, progressCheck = null, diffStat = null, token, actionsToken = token, objectiveLabel = "pendulum:objective" }) {
  const perform = async (s) => {
    switch (s.read ?? s.write) {
      case "comments":
        return listComments(repo, issue, { token });
      case "queue-red":
        return writeQueueRed(repo, issue, prNumber, s.rec, { token });
      case "names":
        return names();
      case "red":
        return queueRedOf({ repo, issue, prNumber, base, at: s.at, after: s.after, names: s.names, handed: !!s.handed, triage, token, actionsToken });
      case "epoch":
        return readRecoveryEpoch(repo, issue, objectiveLabel, { token }, { states: ["pendulum:restart"], blocked: true });
      default:
        throw new Error(`no such queue-red step: ${JSON.stringify(s)}`);
    }
  };
  return drive(queueRedSteps({ issue, head, progressCheck, diffStat }), perform);
}

/**
 * readQueueRed's reads and writes as steps (steps.mjs), its whole decision: "comments" (the issue's), "queue-red"
 * (writeQueueRed of `rec`), "names" (the required checks), "red" (queueRedOf of the drop at `at`, `after`, `names`)
 * and "epoch" (stop.mjs recoveryEpoch since `pendulum:restart` or a Block); the progress judge (`progressCheck`, else
 * exactJudge) and `diffStat` are awaited as the reader's own. Returns what readQueueRed says.
 */
export function* queueRedSteps({ issue, head, progressCheck = null, diffStat = null }) {
  const comments = yield { read: "comments" };
  const records = queueRedRecords(comments, issue);
  const pending = records.at(-1);
  if (pending?.state !== "handed") return null;
  if (pending.head && head && pending.head !== head) {
    yield { write: "queue-red", rec: { ...pending, state: "superseded" } };
    return { state: "superseded", line: `merge queue run red at ${logTime(pending.at)}: the PR's head moved on since (${pending.head.slice(0, 7)} → ${head.slice(0, 7)}); not read` };
  }
  // `handed`: a queue fix pass was handed one of its reds before, so this one is judged whatever triage reads (baseJudge).
  const q = yield { read: "red", at: pending.at, after: pending.after, names: yield { read: "names" }, handed: records.some((r) => r.state === "fixed") };
  const where = q.sha ? ` on ${q.sha.slice(0, 7)}` : "";
  // The drop's run is not there to read yet: left handed for the next stage, which the merge pass hands it to; past
  // QUEUE_RED_READS such stages (a failing check no Actions run carries) it is not known to be the PR's, as any drop.
  if (q.kind === "unread") {
    const reads = pending.reads + 1;
    if (reads < QUEUE_RED_READS) {
      yield { write: "queue-red", rec: { ...pending, reads } };
      return { state: "pending", line: `merge queue run red at ${logTime(pending.at)}: ${q.reason}; read again by the next review stage` };
    }
    q.kind = "none";
  }
  // A job cancelled neither at its time limit nor by fail-fast (queueRedOf `cancelled`): no fix pass and no re-enqueue;
  // the stage Blocks saying so.
  if (q.kind === "cancelled") {
    const failure = { cancelled: q.reason };
    yield { write: "queue-red", rec: { ...pending, state: "blocked", kind: q.kind, failure } };
    const reason = unplacedCancelReason(queueRedCause(failure));
    return { state: "blocked", cause: "pendulum", failure, line: `merge queue run red${where}: ${reason}`, reason: `the merge queue's run on its commit ${q.sha.slice(0, 7)}: ${reason}` };
  }
  if (q.kind !== "own") {
    yield { write: "queue-red", rec: { ...pending, state: "requeued", kind: q.kind } };
    return { state: "requeued", line: `merge queue run red${where}: ${q.reason}; not known to be the PR's change (${q.kind}), enqueued again as any drop` };
  }
  // The fix passes since the Objective's last re-entry (an unread timeline counts every one) or its last merged part (its
  // newest `followed` exit record): a fix pass whose PR merged got the queue green, so a later part's red is new work's.
  let entered = null;
  try {
    entered = yield { read: "epoch" };
  } catch {
    entered = null;
  }
  const merged = (exitsOf(comments, issue).records ?? []).findLast((x) => x.kind === "followed")?.at ?? null;
  const fixes = records.filter((r) => r.state === "fixed" && ![entered, merged].some((t) => Date.parse(t) > Date.parse(r.at)));
  // The red the last fix pass was handed, and every one fixed since then, against this one (fix-progress.mjs),
  // with what passed on the queue's commit, and for a decision call the before-red's failure lines and the fix pass's own
  // commits (`diffStat(from, to)`: from the PR head that drop was of to this one's). A fix pass is recorded only once it
  // committed (recordQueueFix), so the heads are not compared.
  const shape = (r, jobs, more = {}) => ({ head: "", at: `the merge queue's run red at ${r.at}`, jobs: jobs.map(([name, id, folds]) => ({ name, sig: id ? { id, folds } : null })), lead: r.lead || "", ...more });
  const last = fixes.at(-1);
  const judge = progressCheck?.judge ?? exactJudge;
  const diff = last?.jobs?.length && diffStat && last.head && pending.head ? yield { await: Promise.resolve(diffStat(last.head, pending.head)).catch(() => null) } : null;
  const p = last?.jobs?.length ? yield { await: judge({ before: shape(last, last.jobs), after: shape(pending, q.jobs, { lead: q.red.lead || "", passed: q.passed }), seen: fixes.slice(0, -1).filter((r) => r.jobs?.length).map((r) => shape(r, r.jobs)), diff }) } : null;
  // The stage harness's usage limit stopped the question: the drop stays handed, and the stage ends on the limit.
  if (p?.limited) throw new UsageLimitReached(p.limited, { since: Date.now(), label: "fix-progress check" });
  // A try that ran and committed nothing is no progress; one that ended early is not counted (the stage's own bounds,
  // relaunches, usage holds and max_usd, cover those). A record from before `ends` was kept: two tries.
  const idle = Array.isArray(pending.ends) ? pending.ends.includes("idle") : pending.tries >= 2;
  // Progress unknown (no judgement at the floor on a red back by its folded lines, fix-progress.mjs unjudged) ends the
  // queue's passes: each pass is a new review stage, whose max_usd and wall clock start over, so nothing else would bound
  // them. It is Pendulum's (or the decider's outage), never the work's.
  const unknown = !!p?.unknown;
  const over = p && (!p.progress || unknown) ? `fix pass, which ${p.undecided || unknown ? UNJUDGED_PROGRESS : "made no progress"}: ${p.why}` : idle ? (Array.isArray(pending.ends) ? "fix pass that ran and committed nothing for it" : `${pending.tries} fix passes that committed nothing for it`) : "";
  const failure = q.limit ? { limit: q.reason } : { unsure: q.unsure };
  const record = { ...pending, kind: q.kind, sigs: q.sigs, jobs: q.jobs, lead: q.red.lead, failure, ...(over ? { state: "blocked" } : { tries: pending.tries + 1, ends: pending.ends ?? [] }) };
  yield { write: "queue-red", rec: record };
  return queueFixOutcome(q, record, p, over);
}

/** Give the log, Block and answer pass the same cause as the record just written. */
function queueFixOutcome(q, record, p, over) {
  const { failure } = record;
  const red = { ...q.red, failure };
  const why = queueRedCause(failure);
  const sha = q.sha.slice(0, 7);
  const line = `merge queue run red on ${sha}: ${q.reason}; `;
  if (p?.unknown) {
    const fix = p.decider === false ? "without a decision model Pendulum cannot tell whether its fix passes are getting closer, so it stops: set vercel_ai_gateway_key, or decision_route to auto, or fix it on the branch" : "Pendulum cannot tell whether its fix passes are getting closer, so it stops: fix it on the branch";
    return { state: "blocked", cause: p.cause || "pendulum", failure, unjudged: otherVersionJudges(p), line: `${line}again, after Pendulum's ${over}`, red, reason: `the merge queue's run on its commit ${sha} failed (${q.reason}) again after Pendulum's ${over}; ${fix}, then resume` };
  }
  if (over) {
    // An unmade judgement (the decider gave no answer) is Pendulum's, or its vendor's outage, never the work's.
    const again = failure.limit ? "again" : `${why} again`;
    const failed = queueRedCause(failure, q.reason);
    const cause = p && !p.progress && p.undecided ? p.cause || "pendulum" : "work";
    return { state: "blocked", cause, failure, unjudged: cause === "pendulum" && otherVersionJudges(p), line: `${line}${again}, after Pendulum's ${over}`, red, reason: `the merge queue's run on its commit ${sha} ${failed} after Pendulum's ${over}; fix it on the branch, then resume` };
  }
  return { state: "fixing", failure, line: `${line}${failure.limit ? "" : `${why}, `}one fix pass (the answer pass)`, red, record };
}

/** The fix pass for a red queue drop committed (readQueueRed `fixing`): its record is `fixed`, which counts toward the bound. */
export const recordQueueFix = (repo, issue, prNumber, record, opts) => writeQueueRed(repo, issue, prNumber, { ...record, state: "fixed", ends: [...(record.ends ?? []), "committed"] }, opts);

/** The fix pass for a red queue drop ran to its end and committed nothing: recorded `idle`, the drop still handed; the next read Blocks. */
export const recordQueueIdle = (repo, issue, prNumber, record, opts) => writeQueueRed(repo, issue, prNumber, { ...record, state: "handed", ends: [...(record.ends ?? []), "idle"] }, opts);

/** How a queue drop's fix-pass try can end on its record (queueRedBody `ends`). */
export const QUEUE_TRY_ENDS = Object.freeze(["committed", "idle"]);

/**
 * #1348: whether the answer pass's work is on GitHub whole, so what records it as applied may be written (its replies,
 * the decisions it read, a queue fix recorded `fixed`): its push went out (`failed` false) and lost none of its commits
 * to a person's push it took (`took`: outbox.mjs box.took, its `lost`).
 */
export const answerLanded = ({ failed, took = null }) => !failed && !took?.lost?.length;

/**
 * How the queue's fix pass (review.mjs's answer pass) ended, from structure: `committed` when the checkout's HEAD moved
 * (`before`, `after`) and the push went up; `idle` when the pass ran (its harness started and returned: `rec`, ok or
 * not, a crash, an error, a cap or a refusal included) and the HEAD is where it was. Else null, an early end recorded as
 * nothing: no pass ran (`rec` null), its commit did not go up, the HEAD could not be read, or it committed nothing and
 * was stopped or asked a Question (`question`: a person answers, and the Objective goes on from there).
 */
export function queueTryEnd({ before, after, pushed, rec, question = false }) {
  if (!before || !after || !rec) return null;
  if (after !== before) return pushed ? "committed" : null;
  return rec.stopped || question ? null : "idle";
}

/** Record how the queue's fix pass ended (queueTryEnd): `committed` (recordQueueFix), `idle` (recordQueueIdle), or nothing. Returns the end. */
export async function recordQueueTry(repo, issue, prNumber, record, pass, opts) {
  const end = queueTryEnd(pass);
  if (end === "committed") await recordQueueFix(repo, issue, prNumber, record, opts);
  if (end === "idle") await recordQueueIdle(repo, issue, prNumber, record, opts);
  return end;
}

/** What a fix pass committed between two heads in Pendulum's mirror: its own commits' --stat, first-parent with merges left out (a catch-up merge brings in nothing of the default branch). */
export async function mirrorOwnStat(mgit, from, to) {
  for (const sha of [from, to]) await mirrorCommit(mgit, sha);
  const r = await mgit(["log", "--first-parent", "--no-merges", "--stat", "--no-color", "--format=%h %s", `${from}..${to}`], { maxBytes: 1024 * 1024 });
  if (r.code !== 0) throw new Error(`git log failed (${r.code})`);
  return String(r.stdout);
}

/**
 * The failed jobs of the PR's newest failed merge-queue run since `since`, each with its first failure line (triage.mjs
 * failureSignature; for a cancelled job, that it was cancelled: checkCancel), at most three: "`<job>`: <line>; ...", "" when none could be read (Actions read with
 * `actionsToken`, else `opts.token`).
 */
export async function queueFailureLines(repo, { prNumber, base, since, actionsToken = null }, opts) {
  if (!base) return "";
  const aopts = { ...opts, token: actionsToken || opts.token };
  const run = (await mergeGroupRuns(repo, prNumber, base, since, aopts).catch(() => []))[0];
  if (!run) return "";
  const failedRuns = latestRuns(await checkRuns(repo, run.sha, opts).catch(() => [])).filter((r) => r.status === "completed" && !["success", "neutral", "skipped"].includes(r.conclusion));
  const out = [];
  // Each job and workflow file read once for all the cancelled jobs (checkCancel).
  const cache = new Map();
  for (const r of failedRuns.slice(0, 6)) {
    // A cancelled job is said to be cancelled (at its time limit, by fail-fast or otherwise: triage.mjs checkCancel), not quoted from its log.
    const cancel = await checkCancel(repo, r, { token: opts.token, actionsToken: aopts.token, sha: run.sha, runs: failedRuns, cache }).catch(() => null);
    const line = cancel?.text || failureSignature(r.name, await jobLog(repo, r.id, aopts).catch(() => "")).line;
    if (line) out.push(`${checkName(r.name)}: ${line.slice(0, 200)}`);
    if (out.length >= 3) break;
  }
  return out.join("; ");
}

/**
 * The Block's words and cause for drops that reached the queue's bound, from what the review stage recorded of the red
 * ones (queueRedRecords `kind`, the newest counted one): GitHub's side (`infra`, `not-started`) is an outage, the default
 * branch's own failure (`base`), a failure its commit both passes and fails (`intermittent`, #1474) and a flake read twice (`flaky`) are named as such and are Pendulum's, never the work's
 * (#1103: Pendulum read the red as not the change's, and it is Pendulum that stopped at the queue's bound), a base failure the decision model
 * could not judge (`unjudged`) is Pendulum's, or the outage's (`unjudged-outage`), and anything else, with the failed jobs' first lines (`lines`,
 * queueFailureLines), is the work's. Null when nothing was recorded and no line was read.
 */
export function queueDropBlock({ drops, codes, kinds = [], lines = "" }) {
  const head = `the merge queue dropped the reviewed PR ${drops} times without merging it (${codes.join(", ")})`;
  const failed = lines ? `; its run on the queue's commit failed: ${lines}` : "";
  const kind = kinds.at(-1) ?? null;
  if (kind === "infra" || kind === "not-started") return { cause: "outage", reason: `${head}${failed}. Triage read the failure as GitHub's side (${kind}); rerun the queue's jobs or wait for GitHub, then resume` };
  if (kind === "base") return { cause: "pendulum", reason: `${head}${failed}. The default branch fails the same way, so this is Pendulum's Block, not the work's: fix it there, then resume` };
  if (kind === "unjudged" || kind === "unjudged-outage") return { cause: kind === "unjudged-outage" ? "outage" : "pendulum", reason: `${head}${failed}. Whether the default branch fails the same way could not be judged (the decision model gave no answer${kind === "unjudged-outage" ? ": its vendor's outage" : ""}); check the default branch's runs of the failing jobs, then resume` };
  if (kind === "intermittent") return { cause: "pendulum", reason: `${head}${failed}. The default branch's own commit both passes and fails the same way, so the failure is intermittent and this is Pendulum's Block, not the work's: steady that test on the default branch, then resume` };
  if (kind === "flaky") return { cause: "pendulum", reason: `${head}${failed}. Triage read the failure as a flake each time, so this is Pendulum's Block, not the work's: fix or steady that test on the branch or the default branch, then resume` };
  if (!lines) return null;
  return { cause: "work", reason: `${head}${failed}. Fix that on the branch (a job the PR's checks do not run, such as another OS, fails only there), then resume` };
}

const QUEUE_CONFLICT_LINE = /^<!-- pendulum:queue-conflict (\{[^\n]*\}) -->$/m;

/**
 * Pendulum's record of the last time a PR the queue took out for a conflict went back in (queueConflictSteps), from the
 * issue's comments: `{pr, head, removal, queue}`, `queue` the default branch's head and the queue's entries then
 * (queueState), or null.
 */
export function queueConflictRecord(comments, issue) {
  const mark = marker(issue, "queue-conflict");
  const c = (comments || []).find((x) => ownRecord(x) && (x.body || "").startsWith(mark));
  try {
    const v = JSON.parse(QUEUE_CONFLICT_LINE.exec(c?.body || "")?.[1] || "null");
    return v && Number.isInteger(v.pr) && typeof v.head === "string" && typeof v.removal === "string" && typeof v.queue === "string" ? v : null;
  } catch {
    return null;
  }
}

/** The merge queue's state as one string: the default branch's head and each entry's PR and head, in order. */
export const queueState = ({ base, entries }) => [base ?? "", ...entries.map((e) => `${e.pr}:${e.head}`)].join(" ");

/**
 * A PR the merge queue took out for a conflict (logic.mjs queueRetry `conflict`) and that does not conflict with the
 * default branch: the conflict was with a PR ahead of it. It goes back in when no PR in the queue now conflicts with it,
 * by a trial merge of the two heads against the default branch (overlap.mjs siblingTrials, git merge-tree in a scratch
 * mirror); a sibling's merge or drop ticks the dispatcher. Pairwise trials cannot see every conflict (one with the
 * queue's merge group, or a trial that cannot be computed: then the queue itself answers), so each time it goes back in,
 * Pendulum records on the issue the queue's state then (queueState: the default branch's head and every entry's head):
 * taken out again for a conflict, it goes back in only once that state has changed, never on the same queue twice.
 * As steps (steps.mjs) of the merge pass (mergeSteps): `{read: "queue", base}` (github.mjs mergeQueueHeads), `{read:
 * "comments"}` (the issue's), `{read: "trial", head, other}` (the trial merge of `head` with a queued PR's head `other`:
 * `{conflict, files}`, overlap.mjs siblingTrials; asked for each PR ahead in turn until one conflicts) and `{write:
 * "queue-conflict", text}` (the record, upserted). Returns null to enqueue it now, "queue-wait" while it waits, or
 * "pending" when the queue or the record could not be read or written.
 */
export function* queueConflictSteps({ issue, prNumber, head, base, removal }) {
  let queue = null;
  try {
    queue = yield { read: "queue", base };
  } catch (e) {
    log(`#${issue}: ${base}'s merge queue could not be read (${errCode(e)}); next tick`);
  }
  if (!queue) return "pending";
  let comments = null;
  try {
    comments = yield { read: "comments" };
  } catch (e) {
    log(`#${issue}: the queue-conflict record could not be read (${errCode(e)}); next tick`);
  }
  if (!comments) return "pending";
  const ahead = queue.entries.filter((e) => e.pr !== prNumber);
  const state = queueState({ base: queue.base, entries: ahead });
  const last = queueConflictRecord(comments, issue);
  if (last && last.pr === prNumber && last.head === head && last.removal !== removal && last.queue === state) {
    log(`#${issue}: the merge queue took PR #${prNumber} out at ${removal} for a conflict again, with the queue as it was when it went back in at ${last.removal}; it waits for the queue to change`);
    return "queue-wait";
  }
  function* back(why) {
    const rec = { pr: prNumber, head, removal, queue: state };
    const text = `<!-- pendulum:queue-conflict ${JSON.stringify(rec)} -->\nPendulum: the merge queue took PR #${prNumber} out at ${removal} for a conflict; it goes back in (${why}). Taken out again for a conflict, it waits until the queue changes.`;
    try {
      yield { write: "queue-conflict", text };
    } catch (e) {
      log(`#${issue}: the queue-conflict record could not be written (${errCode(e)}); next tick`);
      return "pending";
    }
    log(`#${issue}: the merge queue took PR #${prNumber} out at ${removal} for a conflict; ${why}, so it goes back in`);
    return null;
  }
  if (!ahead.length) return yield* back("the queue is empty now");
  try {
    for (const e of ahead) {
      const { conflict, files } = yield { read: "trial", head, other: e.head };
      if (!conflict) continue;
      log(`#${issue}: the merge queue took PR #${prNumber} out at ${removal}; it still conflicts with PR #${e.pr} in the queue (${files.slice(0, 5).join(", ") || "no file named"}), so it waits for that one to leave`);
      return "queue-wait";
    }
  } catch (e) {
    if (!(e instanceof TrialUnread || e instanceof TrialCap)) throw e;
    return yield* back(`no trial merge with the queue's PRs could be computed (${String(e.message).slice(0, 160)}): the queue answers`);
  }
  return yield* back("no PR in the queue now conflicts with it by a trial merge");
}

/**
 * Why the merge pass's answer Blocks the Objective, or null when it does not: a red required check on the reviewed head,
 * an unresolved review conversation the base's rules require resolved (conversationSteps), the merge queue dropping
 * the PR again after Pendulum re-enqueued it, or a refusal nothing explains ("refused": the dispatcher's and a local
 * loop's pass Block on it, the review stage's leaves it to the dispatcher's next pass, #760) (`report` as mergeReadyOne
 * filled it).
 */
/** The cause of a Block mergeBlockReason words (logic.mjs BLOCK_CAUSES): a red check or an unresolved conversation is the work's; a drop is `report.cause`, else Pendulum's. */
export const mergeBlockCause = (how, report = {}) => (how === "red" || how === "edited" || how === "threads" ? "work" : report.cause ?? "pendulum");

/** Why a reviewed PR whose default branch requires no check Blocks (mergeSteps "unchecked"). */
export const UNCHECKED_REASON = "auto_merge is on but Pendulum finds no required check to gate the merge on (no ruleset on the default branch requires one, and classic branch protection requires none or is closed to its token), so only Pendulum's own validation would stand behind it; list the CI workflow's checks in `ci_checks`, or require them in a ruleset (`pendulum setup --apply protection --ci-checks <names>`), or set `auto_merge: false` and merge by hand, then resume";

export function mergeBlockReason(how, report = {}) {
  if (how === "red") return "a required check is red on the reviewed head";
  if (how === "unchecked") return UNCHECKED_REASON;
  if (how === "edited") return EDITED_REASON;
  if (how === "threads") return report.reason || "a review conversation is unresolved and the default branch's rules require every conversation resolved before a merge";
  if (how === "dropped") return report.reason || "the merge queue dropped the reviewed PR again after Pendulum re-enqueued it";
  if (how === "refused") return `GitHub refused the merge twice (${report.refused || "error"}), ${Math.round((MERGE_SETTLE_READS * MERGE_SETTLE_MS) / 1000)} s apart, with the PR open and nothing Pendulum reads explaining the refusal; the log has GitHub's answer`;
  return null;
}

/** How long a merge refused just after Pendulum resolved threads waits before its one more try (mergeReadyOne). */
const RESOLVED_SETTLE_MS = 5_000;
/**
 * A merge refused with the PR still open and nothing read explaining it (#760: another pass's merge still going through):
 * the PR is read again this often, this many times, before the merge is asked for once more (mergeReadyOne).
 */
const MERGE_SETTLE_MS = 3_000;
const MERGE_SETTLE_READS = 3;
/** The most unresolved conversations a Block names one by one. */
const THREADS_NAMED = 5;
/**
 * The most answer rounds per re-entry: review stages started again for findings still open after an answer pass, by the
 * review stage itself (openFindingsExit) or by the merge pass for the threads it sends back (conversationSteps). A stage
 * started again only to judge answers the finding check got no verdict on is no answer round (FINDING_CHECK_TRIES).
 */
export const ANSWER_ROUNDS = 2;

/**
 * The answer rounds after the answer pass a review policy allows (inputs.mjs reviewPolicySetting): ANSWER_ROUNDS, and
 * none under `safety-only`, whose one answer round is the review stage's own answer pass; `late`, for the threads the
 * merge pass sends back (conversationSteps), which no answer pass was given: one under `safety-only`.
 */
export const answerRounds = (policy, { late = false } = {}) => (policy === SAFETY_ONLY ? (late ? 1 : 0) : ANSWER_ROUNDS);

/** The most review stages in a row whose finding check held answers with no verdict (its re-check errored) before the stage Blocks. */
export const FINDING_CHECK_TRIES = 2;

const ROUNDS_RECORD = (issue) => `<!-- pendulum:${issue}:answer-rounds-record `;

/**
 * Pendulum's record of the answer rounds on `prNumber`, on the issue (one comment, marker(issue, "answer-rounds"); a
 * record by Pendulum or someone who can push, since two routes can write it), as far as it counts since the Objective's
 * last activation, restart, Block or Question its PR asks (a person's answer and ready mark give the rounds back, as a
 * resume after a Block does), from the issue's timeline. `rounds` lists the times of each
 * answer round started; `checks`, each review stage's finding check that left findings without a verdict
 * ({at, ids, error}) or, after one, judged them all ({at, ids: []}), oldest first; the newest may carry `tests`, the
 * named tests that failed on the findings it left open ({id, note, output}, #677), for the next answer pass (lastTests).
 * Throws when it cannot be read.
 */
export async function readAnswerRounds(repo, { issue, prNumber, objectiveLabel }, opts) {
  const comments = await listComments(repo, issue, opts);
  const since = await readRecoveryEpoch(repo, issue, objectiveLabel, opts, { states: ["pendulum:restart"], blocked: true, asked: true, comments });
  return answerRoundsOf(comments, { issue, prNumber, since });
}

/**
 * readAnswerRounds from the issue's `comments` as read and `since`, the Objective's last activation, restart, Block or PR Question
 * (stop.mjs recoveryEpoch; null for none): only what was recorded after it counts.
 */
export function answerRoundsOf(comments, { issue, prNumber, since = null }) {
  const after = (t) => Number.isFinite(Date.parse(t)) && (!since || Date.parse(t) > Date.parse(since));
  const rounds = [];
  const checks = [];
  for (const c of comments) {
    if (!trustedAuthor(c) || !(c.body || "").startsWith(marker(issue, "answer-rounds"))) continue;
    const line = (c.body || "").split("\n").find((l) => l.startsWith(ROUNDS_RECORD(issue)) && l.endsWith(" -->"));
    try {
      const v = JSON.parse(line.slice(ROUNDS_RECORD(issue).length, -4));
      if (Number(v?.pr) !== Number(prNumber)) continue;
      if (Array.isArray(v.rounds)) rounds.push(...v.rounds.filter(after));
      if (Array.isArray(v.checks)) checks.push(...v.checks.filter((x) => after(x?.at) && Array.isArray(x.ids)).map((x) => ({ at: x.at, ids: x.ids.map((i) => (typeof i === "number" ? i : String(i))), error: typeof x.error === "string" ? x.error : null, ...(x.limit === true ? { limit: true } : {}), ...(Array.isArray(x.tests) ? { tests: x.tests.filter((t) => t && typeof t.note === "string").map((t) => ({ id: typeof t.id === "number" ? t.id : String(t.id), note: t.note, output: typeof t.output === "string" ? t.output : "" })) } : {}) })));
    } catch {
      // not a record
    }
  }
  const time = (t) => Date.parse(t);
  return { rounds: [...new Set(rounds)].sort((a, b) => time(a) - time(b)), checks: checks.sort((a, b) => time(a.at) - time(b.at)) };
}

/**
 * What the record says of the finding check: `unjudged`, the ids its last check left without a verdict; `failed`, how many
 * checks in a row did, not counting one the stage harness's usage limit stopped (`limit`: that stage paused or held as a
 * pass meeting the limit does); `judgeOnly`, whether the stage after it was started only to judge them again (no answer
 * round after that check), so it gives the worker none of them.
 */
export const checkState = (rec) => {
  const failed = [];
  for (const x of [...(rec?.checks || [])].reverse()) {
    if (!x.ids.length) break;
    failed.push(x);
  }
  const round = rec?.rounds?.at(-1);
  const judgeOnly = failed.length > 0 && !(round && Date.parse(round) >= Date.parse(failed[0].at));
  return { unjudged: failed[0]?.ids ?? [], failed: failed.filter((x) => !x.limit).length, error: failed[0]?.error ?? null, judgeOnly };
};

/**
 * The named tests that failed on the findings the last finding check left open (#677), by finding id: each `{note,
 * output}`, the output's tail (finding-check.mjs failedTail). The next answer pass reads them beside the finding.
 */
export const lastTests = (rec) => new Map((rec?.checks?.at(-1)?.tests || []).map((t) => [String(t.id), { note: t.note, output: t.output }]));

/** The most failed named tests one record keeps (the newest check's only): a record is one issue comment. */
const TESTS_KEPT = 5;

/**
 * The body of the answer rounds record on Objective `issue` for PR `prNumber` (`rec`: {rounds, checks}; `bound`, the
 * rounds the review policy allows there: answerRounds), which
 * answerRoundsOf reads back: the last checks only, the newest one's failed tests cut to TESTS_KEPT. Its JSON sits in an
 * HTML comment: `<` and `>` in a test's output are escaped so none can close it.
 */
export const answerRecordBody = (issue, prNumber, rec, bound) =>
  `${ROUNDS_RECORD(issue)}${JSON.stringify({ pr: Number(prNumber), rounds: rec.rounds, checks: rec.checks.slice(-FINDING_CHECK_TRIES - 1).map(({ tests, ...x }, i, all) => (i === all.length - 1 && tests?.length ? { ...x, tests: tests.slice(0, TESTS_KEPT) } : x)) }).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->\nPendulum: PR #${Number(prNumber)} had review findings still open after its answer pass; the review ran again to answer them ${rec.rounds.length} time(s) since its last re-entry (at most ${bound}).`;

/**
 * When an answer round taken at `now` (ms) is recorded: later than the last one in `rounds`, since the record is read
 * back as a set of times (records two routes wrote may repeat one), so two rounds taken in one millisecond would count
 * as one.
 */
export const nextRoundAt = (rounds, now) => new Date(Math.max(now, Math.max(...rounds.map(Date.parse).filter(Number.isFinite), -Infinity) + 1)).toISOString();

/**
 * One more answer round on the record `rec` (answerRoundsOf) at `now`, with the stage's finding check (`check`, {ids,
 * error, limit, tests}) beside it: under `bound`, `{taken: true, round, bound, record}` (the record to write); at the bound,
 * `{taken: false, rounds}`. The round and the check it follows share their time: that stage answers (checkState
 * judgeOnly).
 */
export function answerRound(rec, { check = null, bound = ANSWER_ROUNDS, now = Date.now() } = {}) {
  const at = nextRoundAt(rec.rounds, now);
  const checks = check ? [...rec.checks, { at, ids: check.ids, ...(check.error ? { error: check.error } : {}), ...(check.limit ? { limit: true } : {}), ...(check.tests?.length ? { tests: check.tests } : {}) }] : rec.checks;
  if (rec.rounds.length >= bound) return { taken: false, rounds: rec.rounds.length };
  const rounds = [...rec.rounds, at];
  return { taken: true, round: rounds.length, bound, record: { rounds, checks } };
}

const placeOf = (t) => `${t.path ?? "the PR"}${Number.isInteger(t.line) ? `:${t.line}` : ""}`;
const listed = (items) => `${items.slice(0, THREADS_NAMED).join("; ")}${items.length > THREADS_NAMED ? `, and ${items.length - THREADS_NAMED} more` : ""}`;

/** The Block cause of a finding check whose re-check gave no verdict, from its code (adapters/decider-harness.mjs runError's, or `no_answer`). */
export const checkCause = (error) => (error === "auth" ? "setup" : error === "rate_limited" || error === "billing" ? "provider-quota" : "outage");

/** The last review's own findings, including those GitHub took in its body or moved to a different line. */
export function postedFindings(review, lines) {
  const roots = lines.filter((c) => c.pull_request_review_id === review.id && !c.in_reply_to_id && !isPlaceholder(c.body));
  const inline = roots.map((c) => {
    const { mark } = splitFinding(c.body);
    return mark && Object.hasOwn(mark, "path") ? mark : { path: c.path, line: c.original_line ?? c.line };
  });
  return [...inline, ...bodyFindings(review.body)];
}

/** A last review Blocks on its own findings before any answer round or wait. Long lists go in the notice. */
export function lastReviewBlock(prNumber, open) {
  if (!open.length) return null;
  const places = open.map((c) => placeOf(c.at ?? c)).join(", ");
  const summary = `The last review of the held answer on PR #${prNumber} raised ${open.length} finding${open.length === 1 ? "" : "s"}`;
  const reason = sanitize(`${summary} at ${places}.`);
  const fix = "Resume and Pendulum will answer these findings. Or push a change or edit the issue.";
  return { exit: "blocked", cause: "work", ...(reason.length <= EXIT_REASON_CHARS ? { reason, fix } : { reason: summary, fix: `${sanitize(places)}. ${fix}` }) };
}

/**
 * The review stage's exit with findings still open after its answer pass (decideExit's `findingsOpen`; `open`, those
 * findings as unaddressedReviewComments lists them; `unjudged`, checkAnswers' answers its re-check held with no verdict;
 * `found`, what checkAnswers found on each it left open: a test that failed, an answer judged not fixed, a test that
 * could not be run, each named beside its finding in the reason).
 * - A finding with no answer, or one the finding check read as not resolving it: within the answer rounds
 *   (answerRound), the review label goes back on and the exit is delivered with `rerun`, so the next review stage's
 *   answer pass takes it, with its earlier answer; past the bound a Question holds the merge, naming each one (below).
 * - An answer with no verdict costs no answer round: the next stage judges it again with no worker pass, up to
 *   FINDING_CHECK_TRIES stages in a row, and then the stage Blocks naming the re-check's failure (its cause from the
 *   code) and the reviewer's model that ran it (`model`).
 * - The stage harness's usage limit stopped the check (`limit`, its refusal): that check is recorded but counts as no try,
 *   and with nothing else judged the exit is `usageLimit` (the refusal), which the caller ends the stage on as a pass
 *   meeting the limit does (session.mjs usageLimitExit: paused or held, never this Block).
 * - A named test that failed on the head (`found`'s `test`, finding-check.mjs) goes in the record with the round
 *   (lastTests: its command, exit code and output's tail), so the next answer pass hears why it did not prove the fix
 *   (#677); past the bound the Question names each one's failure beside it.
 * - `sendBack`: the PR conflicts with the default branch, and the dispatcher sends it back for a rebase. Within the bounds
 *   the exit is delivered with no `rerun` and the review label stays off: the round is taken (or the check recorded) now,
 *   and the review after the rebase answers (or judges) them. Past a bound the exit is as above.
 * - Every finding is settled on the PR under every review policy (#1190): `policy` (inputs.mjs reviewPolicySetting)
 *   sets only the answer rounds (answerRounds). Past them, a finding the check judged still open holds the merge with a
 *   Question to the maintainer on the PR (exit `question`: the PR a draft until a maintainer answers and marks it
 *   ready, and the review's answer pass applies that answer), never moved anywhere off the PR.
 * A record that cannot be read or written, or a label that cannot go back on, Blocks as any exit step does (exitStep).
 * Returns `decision`, changed.
 */
export async function openFindingsExit(decision, { repo, issue, prNumber, objectiveLabel, open = [], unjudged = [], found = [], model = null, limit = null, sendBack = false, stay = false, policy = "all" }, opts) {
  return drive(findingsExitSteps(decision, { issue, prNumber, open, unjudged, found, model, limit, sendBack, stay, policy }), (s) =>
    s.read === "rounds" ? readAnswerRounds(repo, { issue, prNumber, objectiveLabel }, opts) : s.write === "record" ? upsertComment(repo, issue, marker(issue, "answer-rounds"), s.body, opts) : askReview(repo, { number: prNumber }, opts),
  );
}

/**
 * openFindingsExit's reads and writes as steps (steps.mjs), its whole decision: `{read: "rounds"}` (the answer rounds record:
 * readAnswerRounds), `{write: "record", body}` (that record, written whole: answerRecordBody) and `{write: "label"}`
 * (the review label back on, marked `decision.relabelled`; with `stay`, a round taken is marked `decision.stay` instead,
 * while an answer with no verdict still puts the label back for the next stage to judge it). A step that fails Blocks
 * as exitStep does. Returns `decision`, changed.
 */
export function* findingsExitSteps(decision, { issue, prNumber, open = [], unjudged = [], found = [], model = null, limit = null, sendBack = false, stay = false, policy = "all", now = Date.now, note = log }) {
  delete decision.findingsOpen;
  const read = yield* exitSteps(decision, `the answer rounds on PR #${prNumber} could not be read`, { read: "rounds" });
  if (!read) return decision;
  const rec = read.value;
  const errors = new Map(unjudged.map((u) => [String(u.id), u.error]));
  const pending = open.filter((c) => errors.has(String(c.id)));
  const judged = open.filter((c) => !errors.has(String(c.id)));
  const codes = [...new Set(pending.map((c) => errors.get(String(c.id))))];
  // The named tests that failed on the findings left open: the next answer pass reads them (lastTests).
  const openIds = new Set(judged.map((c) => String(c.id)));
  const tests = found.filter((x) => x.test && openIds.has(String(x.id))).map((x) => ({ id: x.id, note: x.note, output: String(x.test.output ?? "") }));
  const check = { ids: pending.map((c) => c.id), error: codes.join(",") || null, ...(limit && pending.length ? { limit: true } : {}), ...(tests.length ? { tests } : {}) };
  // What the finding check found on each one it left open (finding-check.mjs FOUND): named beside its place.
  const notes = new Map(found.map((x) => [String(x.id), x.note]));
  const where = (list) => listed(list.map((c) => `${placeOf({ path: c.path, line: c.line ?? c.original_line ?? null })}${notes.has(String(c.id)) ? ` (${notes.get(String(c.id))})` : ""}`));
  const tries = pending.length ? checkState({ checks: [...rec.checks, check] }).failed : 0;
  // Who was asked, as each line names it: the reviewer's re-check, on its model.
  const who = `the reviewer's re-check${model ? ` (${model})` : ""}`;
  if (pending.length && tries >= FINDING_CHECK_TRIES) {
    Object.assign(decision, { exit: "blocked", cause: checkCause(codes[0]), unjudged: false, reason: `${who} gave no verdict (${check.error}) on the answers to ${pending.length} reviewer finding(s) on PR #${prNumber} in ${tries} review stages in a row: ${where(pending)}. Check the harness login this stage runs on and its usage, then resume` });
    return decision;
  }
  // The label back on is the exit's: `relabelled` tells a stage that kept it on through its round (review.mjs, #911) not
  // to take it off again.
  const relabel = function* (what) {
    const put = yield* exitSteps(decision, `${what} and the review label could not be re-applied`, { write: "label" });
    if (put) decision.relabelled = true;
    return put;
  };
  if (!judged.length) {
    const ok = yield* exitSteps(decision, `the finding check's record on PR #${prNumber} could not be written`, { write: "record", body: answerRecordBody(issue, prNumber, { rounds: rec.rounds, checks: [...rec.checks, { at: new Date(now()).toISOString(), ...check }] }, answerRounds(policy)) });
    if (!ok) return decision;
    // The stage harness's usage limit: the stage ends on it as a pass meeting it does; the next stage judges them again.
    if (check.limit) {
      Object.assign(decision, { usageLimit: limit, reason: `the stage's own harness met its usage limit judging the answers to ${pending.length} reviewer finding(s) (${where(pending)}); they are judged again after it` });
      delete decision.cause;
      note(decision.reason);
      return decision;
    }
    Object.assign(decision, { exit: "delivered", rerun: !sendBack, reason: `${who} gave no verdict (${check.error}) on the answers to ${pending.length} reviewer finding(s) (${where(pending)}); the review ${sendBack ? "after the rebase judges them" : "runs again to judge them"}, with no worker pass (${tries} of ${FINDING_CHECK_TRIES} stages without a verdict)` });
    delete decision.cause;
    note(decision.reason);
    if (!sendBack) yield* relabel(`the answers to ${pending.length} reviewer finding(s) are still to be judged`);
    return decision;
  }
  const round = answerRound(rec, { check, bound: answerRounds(policy), now: now() });
  if (round.taken && !(yield* exitSteps(decision, `the answer rounds on PR #${prNumber} could not be recorded`, { write: "record", body: answerRecordBody(issue, prNumber, round.record, round.bound) }))) return decision;
  if (!round.taken) {
    // Past the answer rounds an unsettled finding holds the merge with a Question on the PR (#1190): the maintainer
    // decides each one (fix it, or decline it) and marks the PR ready; the review's answer pass applies that answer.
    // Every finding open here was given to an answer pass: this stage's, or, in a stage that only judges answers, the
    // one that wrote them. The recorded rounds are the ones after it (none under safety-only).
    const after = `its answer pass${round.rounds ? ` and ${round.rounds} more answer round(s)` : ""}`;
    Object.assign(decision, { exit: "question", reason: `question: ${judged.length} reviewer finding(s) still unsettled on PR #${prNumber} after ${after}: ${where(judged)}. Decide each in a comment on the PR or the issue: fix it, or decline it with a reason` });
    delete decision.cause;
    // The Question whole (questionComments): each open finding's own text without its record line (logic.mjs splitFinding), which quotes what is not delivered (#1731),
    // and its place after it. The maintainer decides from this comment alone, on a phone.
    const place = (c) => `${placeOf({ path: c.path, line: c.line ?? c.original_line ?? null })}${notes.has(String(c.id)) ? ` (${notes.get(String(c.id))})` : ""}`;
    decision.question = `question: ${judged.length} reviewer finding(s) still unsettled on PR #${prNumber} after ${after}. Decide each in a comment on the PR or the issue: fix it, or decline it with a reason.\n\n${judged.map((c, i) => `${i + 1}. ${splitFinding(c.body).text.trim() || "(its text is on the PR)"}\n\nOn ${place(c)}.`).join("\n\n")}`;
    return decision;
  }
  Object.assign(decision, { exit: "delivered", rerun: !sendBack, reason: `${judged.length} reviewer finding(s) still open after the answer pass (${where(judged)})${pending.length ? `, and ${pending.length} answer(s) still to be judged` : ""}; ${sendBack ? "the review after the rebase answers them" : "the review runs again to answer them"} (round ${round.round} of ${round.bound})` });
  delete decision.cause;
  note(decision.reason);
  // `stay`: the review stage takes this round itself (review.mjs roundHere, #911), so no label starts another.
  if (stay && !sendBack) decision.stay = true;
  else if (!sendBack) yield* relabel(`${judged.length} reviewer finding(s) are still open`);
  return decision;
}

/**
 * A PR waiting in the merge queue with a review thread the answer pass takes (logic.mjs answerPassThread, #885: an
 * App's review that came after Pendulum's, which ticks the dispatcher) leaves the queue, so the merge pass sends that
 * thread to its answer round (conversationSteps) before any merge. As steps (steps.mjs) of mergeSteps: `{read:
 * "threads", thirdParty}`; then, for such a thread, takeOutSteps with THREADS_CODE (so a later pass reads this removal
 * as no drop and no hold, logic.mjs queueRetry). Returns when it took the PR out (an ISO time), or null: no such
 * thread, the threads unreadable, or its record or the dequeue refused (the PR stays in, and the next tick reads again).
 */
export function* queuedThreadSteps({ issue, prNumber, node, thirdParty = [] }) {
  let read;
  try {
    read = yield { read: "threads", thirdParty: answeredReviewers(thirdParty) };
  } catch (e) {
    log(`#${issue}: PR #${prNumber}'s review threads are unreadable while it waits in the merge queue (${errCode(e)}); next tick`);
    return null;
  }
  const back = read.filter(answerPassThread);
  if (!back.length) return null;
  const at = new Date().toISOString();
  const named = listed(back.map((t) => `${t.author} on ${placeOf(t)}`));
  try {
    yield* takeOutSteps({ issue, node, removal: { at, code: THREADS_CODE }, line: `Pendulum took PR #${Number(prNumber)} out of the merge queue (${THREADS_CODE}) at ${whenText(Date.parse(at))}: ${back.length} review thread(s) opened while it waited, for its answer pass before the merge: ${named}.` });
  } catch (e) {
    log(`#${issue}: PR #${prNumber} has review thread(s) for the answer pass (${named}) but could not be taken out of the merge queue (${errCode(e)}); next tick`);
    return null;
  }
  log(`#${issue}: PR #${prNumber} taken out of the merge queue for review thread(s) opened while it waited: ${named}`);
  return at;
}

/**
 * The PR's review conversations just before a merge (#331), on every route's merge pass. Pendulum's own threads that
 * hold no finding (its placeholder: reviewThreads `noFinding`) are resolved now (`resolvedNow` counts them); no thread
 * that holds a finding is, a person's reply in it or not (#1218). The answer pass's, on every repository (logic.mjs
 * answerPassThread, #885): an open finding's thread, Pendulum's reviewer's (one a maintainer reopened), code scanning's,
 * a named reviewer's (`thirdParty`: answeredReviewers) or an unlisted one's (#595), that the finding check has not
 * resolved. Then the review label goes back on and this returns "answer-threads", within
 * the answer rounds per re-entry (answerRound); past them it returns "ask", with `report.reason` the Question naming
 * each one (the caller holds the merge with that Question on the PR: act.mjs). Any other unresolved
 * thread, when the base's rules require every conversation resolved (branch protection, or an active ruleset's
 * pull_request rule): a stranger's, github-actions[bot]'s, or one Pendulum could not resolve, returns "threads" at
 * once, before any answer round, with `report.reason` naming each open one: its author, file and line; it never reaches
 * a model. A thread a person who can push started (reviewThreads `writer`, #752) is never Pendulum's to resolve: one
 * whose answer the finding check has not judged settled takes the answer round above; any other, under any
 * rule or none, holds the merge as a wait, not a Block: "person-threads", with `report.reason` naming each one's author,
 * file and line, said in the log and once per set of threads on a progress comment of the merge pass's own
 * (personWaitSteps). Nothing else changes: the PR is not drafted, labelled or taken out of anything, and the next pass
 * merges it once a person resolved each, with no worker run. Otherwise null: the merge goes
 * on. Unreadable threads, or an open thread whose opener's push access could not be read (reviewThreads `unverified`),
 * are "pending": a person's thread may be among them. Unreadable rules are null, and GitHub's own rule decides the
 * merge; an unreadable or unwritable round count is "pending". The review policy (`policy`) sets only how many answer
 * rounds there are (answerRounds `late`): under every policy a raised finding is settled on the PR (#1190).
 * As steps (steps.mjs) of the merge pass (mergeSteps): `{read: "threads", thirdParty}` (github.mjs reviewThreads, with
 * `unlisted`), `{read: "rule", base}` (github.mjs resolutionRule, read once and only when a thread needs it), `{write:
 * "resolve", id}`, `{read: "rounds"}` (readAnswerRounds) and `{write: "rounds-record", body}` (the answer rounds record), the
 * review label's `{write: "unlabel"}` and `{write: "label"}`, and personWaitSteps'.
 */
export function* conversationSteps(ctx, report) {
  const { issue, prNumber, base, thirdParty = [], policy = "all" } = ctx;
  let read;
  try {
    read = yield { read: "threads", thirdParty: answeredReviewers(thirdParty) };
  } catch (e) {
    // A thread a person started holds the merge whatever the base's rules (#752), and only this read shows it: no merge.
    log(`#${issue}: PR #${prNumber}'s review threads are unreadable (${errCode(e)}); no merge until they are read, next tick`);
    return "pending";
  }
  // The base's rule, read once and only when a thread needs it; unreadable is none here, and GitHub's rule decides.
  let rule;
  function* ruleOn() {
    if (rule !== undefined) return rule;
    try {
      rule = yield { read: "rule", base };
    } catch (e) {
      log(`#${issue}: the rules on ${base} are unreadable (${errCode(e)}); the merge goes on and GitHub's rules decide`);
      rule = null;
    }
    return rule;
  }
  const open = [];
  for (const t of read) {
    if (t.resolved) continue;
    // Only Pendulum's no-finding thread is resolved here: a finding's thread, a person's reply in it or not, is the
    // answer pass's and the finding check's (#1218).
    if (t.noFinding) {
      let done = true;
      try {
        yield { write: "resolve", id: t.id };
      } catch (e) {
        log(`#${issue}: a review thread with no finding on PR #${prNumber} could not be resolved (${errCode(e)})`);
        done = false;
      }
      if (done) {
        ctx.resolvedNow = (ctx.resolvedNow || 0) + 1;
        continue;
      }
    }
    open.push(t);
  }
  // A thread whose opener's push access could not be read (github.mjs reviewThreads `unverified`) may be a person's: the
  // merge waits for that read, as for unread threads.
  const unsure = open.filter((t) => t.unverified);
  if (unsure.length) {
    log(`#${issue}: whether ${listed(unsure.map((t) => `${t.author} on ${placeOf(t)}`))} on PR #${prNumber} can push could not be read; no merge until it is, next tick`);
    return "pending";
  }
  const scanning = (t) => t.author === CODE_SCANNING;
  // The answer pass's, on every repository (logic.mjs answerPassThread, #885): an open finding's thread, Pendulum's
  // reviewer's, code scanning's, a named or unlisted reviewer's, but a person's thread whose answer the finding check
  // already judged settled (its verdict in the thread, #752): only a person resolves that.
  const back = open.filter(answerPassThread);
  // A thread a person who can push started (#752) that no answer round takes: the merge waits for a person to resolve
  // it, whatever the base's rules, and it is no stranger's.
  const waits = open.filter((t) => t.writer && !back.includes(t));
  // The base's rule decides only the rest: a stranger's thread, or one Pendulum could not resolve.
  if (open.some((t) => !back.includes(t) && !waits.includes(t))) yield* ruleOn();
  // Under the rule, a thread no answer pass takes (a stranger's) holds the merge whatever the answer pass does: it Blocks
  // now, naming every open thread, and no answer round is spent first.
  // Pendulum's own open thread is no stranger's: it never stops another thread's answer round.
  const stays = rule ? open.filter((t) => !back.includes(t) && !waits.includes(t) && t.by !== "ours") : [];
  if (back.length && !stays.length) {
    // One more answer round when the bound allows (answerRound, `late`): the rounds since the last re-entry read
    // (readAnswerRounds), then the one taken recorded; a read or write that fails waits for the next tick.
    let round;
    try {
      round = answerRound(yield { read: "rounds" }, { bound: answerRounds(policy, { late: true }) });
      if (round.taken) yield { write: "rounds-record", body: answerRecordBody(issue, prNumber, round.record, round.bound) };
    } catch (e) {
      log(`#${issue}: the answer rounds on PR #${prNumber} could not be read or recorded (${errCode(e)}); next tick`);
      return "pending";
    }
    if (!round.taken) {
      // Past the late rounds the thread holds the merge with a Question to the maintainer on the PR (#1190), as a finding
      // the review stage could not settle does: the caller drafts the PR (act.mjs "ask"), and only a person's answer
      // and ready mark start the next pass, so an App that comments on every push cannot loop it.
      report.reason = back.every(scanning)
        ? `question: code scanning still has ${back.length} open alert(s) on PR #${prNumber} after ${round.rounds} answer round(s): ${listed(back.map(placeOf))}. Say in a comment on the PR or the issue how each is to be fixed`
        : `question: ${back.length} review thread(s) still unsettled on PR #${prNumber} after ${round.rounds} answer round(s): ${listed(back.map((t) => `${t.author} on ${placeOf(t)}`))}. Decide each in a comment on the PR or the issue: fix it, or decline it with a reason`;
      return "ask";
    }
    yield* relabelSteps(ctx.pr?.labels);
    log(`#${issue}: ${back.length} review thread(s) open on PR #${prNumber} after its answer pass (${[...new Set(back.map((t) => t.author))].join(", ")}); the review runs again to answer them (round ${round.round} of ${round.bound})`);
    return "answer-threads";
  }
  if (rule && open.some((t) => !waits.includes(t))) {
    const what = (t) => `${t.author ?? "a deleted account"} on ${placeOf(t)}${t.noFinding ? " (no finding; Pendulum could not resolve it)" : ""}`;
    report.reason = `PR #${prNumber} cannot merge: ${rule} on ${base} requires every review conversation resolved, and ${open.length} ${open.length === 1 ? "is" : "are"} open: ${listed(open.map(what))}. Answer or resolve each on the PR, then resume`;
    return "threads";
  }
  if (!waits.length) return null;
  report.reason = `the merge waits for ${waits.length} review thread(s) a person started: ${listed(waits.map((t) => `${t.author} on ${placeOf(t)}${t.judged ? " (Pendulum's answer judged settled)" : ""}`))}. Only a person resolves such a thread; the PR merges on the next pass once each is resolved`;
  yield* personWaitSteps(issue, personWaitKey(issue, waits), `#${issue}: PR #${prNumber}: ${report.reason}`, report.reason);
  return "person-threads";
}

/**
 * Whether a maintainer holds the PR with HOLD_LABEL (#1194), on the PR (`pr`'s labels) or the Objective's issue
 * (`issueNow`'s): `{on, by, at}`, `on` where it is ("PR #n" or "#issue") and `by` who last applied it and when (`at`), from
 * that one's timeline (`{read: "pr-timeline"}`, or the issue's `events`), else null. A hold comes off only by Pendulum's
 * or a writer's hand (#1376: triage access is enough to unlabel): a removal by anyone else (`{read: "label-trust", actor}`,
 * stop.mjs labelTrust) still holds, `removedBy` naming them. `{unread: true}` when the PR's timeline or that permission
 * could not be read: the pass merges nothing now.
 */
function* holdLabelSteps({ issue, prNumber, pr, issueNow, events }) {
  const has = (x) => (x?.labels || []).some((l) => (typeof l === "string" ? l : l?.name) === HOLD_LABEL);
  let prEvents;
  try {
    prEvents = yield { read: "pr-timeline" };
  } catch {
    prEvents = null;
  }
  for (const [on, item, timeline] of [[`PR #${Number(prNumber)}`, pr, prEvents], [`#${Number(issue)}`, issueNow, events]]) {
    const applied = (timeline || []).filter((e) => e?.event === "labeled" && e.label?.name === HOLD_LABEL).at(-1);
    const hold = { on, by: applied?.actor?.login ?? null, at: applied?.created_at ?? null };
    if (has(item)) return hold;
    if (!timeline) return { unread: true };
    const last = lastLabelChange(timeline, HOLD_LABEL);
    if (last?.event !== "unlabeled" || pendulumEvent(last)) continue;
    const ok = last.actor ? yield { read: "label-trust", actor: last.actor } : false;
    if (ok === "unread") return { unread: true };
    if (ok !== true) return { ...hold, removedBy: last.actor?.login ?? "a deleted account", removedAt: last.created_at };
  }
  return null;
}

/**
 * The merge pass's answer "held" (#1194), said once on the issue as "held for maintainer" (personWaitSteps) and as
 * `report.reason`: `label` a hold by HOLD_LABEL (holdLabelSteps), else `removal` a person's removal from the queue by
 * hand (logic.mjs queueRetry `hold`: `{at, code, by}`).
 */
function* heldSteps({ issue, prNumber, report, label = null, removal = null }) {
  const at = (t) => (Number.isFinite(Date.parse(t)) ? ` at ${whenText(Date.parse(t))}` : "");
  const pr = `PR #${Number(prNumber)}`;
  report.reason = label?.removedBy
    ? `held for maintainer: ${label.removedBy} removed \`${HOLD_LABEL}\` from ${label.on}${at(label.removedAt)} but cannot push, so the hold stands; ${pr} is not enqueued until a person who can push removes it (apply it and remove it again)`
    : label
    ? `held for maintainer: ${label.by ?? "a maintainer"} applied \`${HOLD_LABEL}\` to ${label.on}${at(label.at)}; ${pr} is not enqueued until it comes off`
    : `held for maintainer: ${removal.by ?? "a person"} took ${pr} out of the merge queue by hand${at(removal.at)} (${removal.code}); it stays out until a person enqueues it again or a new head is pushed`;
  const runId = label ? `hold-${label.on === pr ? "pr" : "issue"}-${Date.parse(label.removedAt ?? label.at) || 0}` : `dequeued-${Date.parse(removal.at) || 0}`;
  yield* personWaitSteps(issue, mergeWaitKey(issue, runId), `#${issue}: ${report.reason}`, report.reason);
  return "held";
}

/**
 * Whether open red issues hold the PR (#1242, red-hold.mjs), with `redLabels` the repository's red labels (none: null at
 * once, no read): `{read: "reds"}` the open issues carrying one, each with what cites it (redIssuesCited), then, when one
 * is neither the Objective nor cited by it or the PR, `{read: "red-closes"}` the issues the PR closes. Those it does not
 * reference (redHolds) hold it: "red-wait", said once per set of them on the issue (personWaitSteps), `report.reason`
 * naming them and `report.red` their numbers. Either read failing merges nothing now: "pending", and the next pass reads
 * again. Null when nothing holds it.
 */
function* redWaitSteps({ issue, prNumber, report, redLabels }) {
  if (!redLabels?.length) return null;
  let holding;
  try {
    const red = yield { read: "reds" };
    if (!red.length) return null;
    holding = redHolds({ red, issue, prNumber });
    if (holding.length) holding = redHolds({ red: holding, issue, prNumber, closes: yield { read: "red-closes" } });
    if (holding.length < red.length) log(`#${issue}: PR #${prNumber} references ${red.filter((r) => !holding.includes(r)).map((r) => `#${r.number}`).join(", ")}, the default branch's red, so that red does not hold it`);
  } catch (e) {
    log(`#${issue}: the issues that say the default branch is red could not be read before PR #${prNumber}'s merge (${errCode(e)}); next try`);
    return "pending";
  }
  if (!holding.length) return null;
  report.reason = redWaitReason(holding, prNumber);
  report.red = holding.map((r) => r.number);
  yield* personWaitSteps(issue, mergeWaitKey(issue, `red-${report.red.join("-")}`), `#${issue}: ${report.reason}`, report.reason);
  return "red-wait";
}

/**
 * Whether PR `pr` waits for a review nobody will start (#1683): its last stage (`last`, an exit record) is the work that
 * delivered it, which puts the review label on, and the label is off with no review's record since. A review stage
 * takes the label off and starts nothing when someone who cannot push applied it. One that began and takes it off holds
 * the lease until its own record is written (act.mjs endLease), a wait's too (for a third-party reviewer, the checks, the
 * default branch, an account): so this holds only as read under the lease (droppedReviewSteps).
 */
export const reviewDropped = (last, pr) => last?.kind === "delivered" && last.stage === "work" && Number(last.pr) === Number(pr?.number) && !(pr.labels || []).some((l) => (l?.name ?? l) === REVIEW_LABEL);

/**
 * A dropped review (reviewDropped) asked for again: `{read: "ledger", leased: true}`, the exit records as they are under
 * the Objective's lease, since a review stage may have ended on a wait after the caller read them, then `{write:
 * "label"}`. Returns whether it asked.
 */
export function* droppedReviewSteps({ issue, prNumber, pr }) {
  let last;
  try {
    last = (yield { read: "ledger", leased: true }).exits.at(-1);
  } catch (e) {
    if (e === LEASE_HELD) throw e;
    log(`#${issue}: the exit records could not be read for PR #${prNumber}'s dropped review (${errCode(e)}); next tick`);
    return false;
  }
  if (!reviewDropped(last, { number: prNumber, labels: pr.labels })) return false;
  yield { write: "label" };
  log(`#${issue}: PR #${prNumber} was delivered and its review label is off with no review since; the review is asked for again`);
  return true;
}

/** droppedReviewSteps on GitHub, for a pass that holds the Objective's lease. */
export const askDroppedReview = (repo, { issue, pr }, opts) =>
  drive(droppedReviewSteps({ issue, prNumber: pr.number, pr }), (s) => (s.read ? listComments(repo, issue, { ...opts, fresh: true }).then((c) => ({ exits: exitsOf(c, issue).records ?? [] })) : addLabels(repo, pr.number, [REVIEW_LABEL], opts)));

/**
 * The review a PR with no commit recorded as mergeable is owed: its last stage was a delivered review, which records
 * none when the PR conflicts, for the review after the rebase to go on from (#1637), and a conflict cleared by anyone
 * but Pendulum's rebase stage brings no such review; or its delivery's review was dropped (reviewDropped). The review
 * label goes back on here. Returns whether it did: not while GitHub has yet to say the PR merges cleanly, while the
 * label is on, or with the exit records unread.
 */
function* reviewOwedSteps({ issue, prNumber, pr }) {
  if (pr.mergeable !== true || (pr.labels || []).some((l) => (l?.name ?? l) === REVIEW_LABEL)) return false;
  let last;
  try {
    last = (yield { read: "ledger" }).exits.at(-1);
  } catch (e) {
    log(`#${issue}: the exit records could not be read for PR #${prNumber}'s owed review (${errCode(e)}); next tick`);
    return false;
  }
  if (reviewDropped(last, { number: prNumber, labels: pr.labels })) return yield* droppedReviewSteps({ issue, prNumber, pr });
  if (last?.kind !== "delivered" || last.stage !== "review" || Number(last.pr) !== Number(prNumber)) return false;
  yield* relabelSteps(pr.labels);
  log(`#${issue}: PR #${prNumber} no longer conflicts and its last review recorded no commit to merge; the review runs again`);
  return true;
}

/** The marker that says a merge pass's wait for a person, `runId` naming what it waits on (personWaitSteps). */
const mergeWaitKey = (issue, runId) => marker(issue, "progress", `merge:${runId}`);

/** The marker that says the merge pass's wait for the person-started threads `waits` (personWaitSteps). */
export const personWaitKey = (issue, waits) => mergeWaitKey(issue, `threads-${waits.map((t) => t.rootId).sort().join("-")}`.slice(0, 120));

/**
 * A wait for a person gets its own comment so GitHub notifies subscribers once per wait.
 * The hold stands even if the notice fails.
 */
function* personWaitSteps(issue, key, logLine, line) {
  const ours = (c) => ownComment(c) && String(c.body ?? "").startsWith(key);
  try {
    if (stageSections(yield { read: "comments" }, issue).some(ours)) return;
    log(logLine);
    yield { write: "progress", mark: key, line };
  } catch (e) {
    log(`${logLine} (not said on the issue: ${errCode(e)})`);
  }
}

/**
 * Where the merge pass says an edit it judged wording only (objective-trust.mjs editedSincePlan): a `merge` section, one line, no spend.
 */
const keptSaid = (repo, issue, opts) => async (line, step = { step: "edit" }) => {
  const progress = progressReporter(repo, issue, opts, { stage: "merge", soFar: null });
  await progress(line, step);
  await progress.settled();
};

/**
 * Whether the unread writer comments (`unread`) let the merge go on: the comment check (comment-check.mjs judgeUnread,
 * on `check`) reads them as asking nothing, and a fresh read after its call finds nothing it did not judge (a comment
 * posted or edited during the call) and the Objective not stopped (stop.mjs stopCause). Then they are recorded as read on
 * a progress comment of the merge pass's own (stage `merge`, keyed by the newest comment's version, so no other write of
 * the merge pass replaces it), written once with the line that says so; a record that is not written leaves them
 * unread, which costs one more question, never a merge. Returns "clear", "unread" (the caller holds the merge for the
 * review stage's answer pass), "stopped", or "pending" (the issue could not be read again: the caller tries again).
 * Throws when the comments cannot be read again, as unreadNow does: the caller never merges.
 */
async function unreadCleared(repo, { issue, prNumber, pr, issueData, unread, check, objectiveLabel, self }, opts) {
  return drive(unreadClearSteps({ issue, unread, objectiveLabel, judge: () => judgeUnread({ check, repo, issue, issueData, pr, unread }) }), async (s) => {
    // What arrived while the comment check ran: GitHub's comments, never the stage's kept copy (github.mjs mirrorComments).
    if (s.read === "unread") return (await unreadNow(repo, { issue, prNumber, self }, { ...opts, fresh: true })).unread;
    if (s.read === "issue") return getIssue(repo, issue, opts).catch((e) => (log(`#${issue}: the issue could not be read after the comment check (${errCode(e)}); next try`), null));
    // The record: the comment check's call outside a stage (the dispatcher's, a local loop's) is carried by it; a held
    // merge writes none, and the caller's flush writes it. One that is not written leaves them unread.
    const progress = progressReporter(repo, issue, opts, { stage: "merge", runId: `${progressRunId()}-${s.key}`, soFar: null });
    await carryDecisionSpend(repo.full, issue, async (extra) => {
      progress.decisionSpend(extra);
      if (!(await progress.decisionsRead(s.judged, s.line, { step: "comments", count: Object.keys(s.judged).length }))) throw new Error("the read record was not written");
    }).catch(() => {});
  });
}

/**
 * unreadCleared's reads and writes as steps (steps.mjs), its whole decision: `{await}` the comment check's verdict
 * (`judge`: comment-check.mjs judgeUnread), then `{read: "unread"}` (the unread writer comments read again: unreadNow),
 * `{read: "issue"}` (the issue now, null when it could not be read: mergeGate) and `{write: "read-record", judged, line,
 * key}` (the record of `judged`, keyed by the newest comment's version `key`, with the comment check's `line`). Returns
 * "clear", "unread", "stopped" or "pending".
 */
export function* unreadClearSteps({ issue, unread, objectiveLabel, judge, note = log }) {
  const r = yield { await: judge() };
  const held = (why) => (note(`#${issue}: ${unread.length} maintainer decision(s) no pass has read (${why}); the review runs again to apply them`), "unread");
  if (!r.clear) return held(`${r.why}${r.limited ? `; ${r.limited}` : ""}`);
  // The call took a while: a comment posted or edited meanwhile was never judged, and a stop may have come.
  const judged = decisionsRead(unread);
  const fresh = (yield { read: "unread" }).filter((d) => judged[d.key] !== (d.seen ?? d.at));
  if (fresh.length) return held(`${fresh.length} arrived or changed while the comment check ran`);
  const gate = mergeGate(yield { read: "issue" }, objectiveLabel);
  if (gate) return gate;
  yield { write: "read-record", judged, line: r.line, key: versionKey(unread.at(-1)) };
  return "clear";
}

/**
 * An edit since the plan that the merge pass could not judge (objective-trust.mjs editedSincePlan "unjudged"): the
 * review label goes back on, so a review stage, whose start judges the edit with its own decider (planGate), decides
 * whether the PR still merges. Returns "text-edit".
 */
function* textEditSteps(issue, pr) {
  log(`#${issue}: the Objective's text changed since its plan and no decider here can judge the edit; the review stage judges it`);
  yield* relabelSteps(pr.labels);
  return "text-edit";
}

/**
 * The merge pass's gate on the Objective's issue as just read (`issueNow`, null when it could not be read): "pending" for
 * an unread issue, or one whose counted blockers were not read (it fails closed: the caller tries again), "stopped" for a stopped Objective (stop.mjs stopCause), else
 * null (the pass goes on).
 */
export function mergeGate(issueNow, objectiveLabel) {
  if (!issueNow) return "pending";
  if (stopCause(issueNow, objectiveLabel)) return "stopped";
  // GitHub counts a blocker whose state was not read (#1467): unknown, never none.
  if (blockersUnread(issueNow)) return "pending";
  return null;
}

const LEASE_HELD = Symbol("lease held");
/**
 * Whether a merge step (mergeSteps) writes to GitHub: every `write` but the merge order's note on the issue (overlap.mjs
 * gateSteps, written by whichever pass decides, as the dispatcher's overlap notes are), the pause after a refused merge,
 * and "cleared" (the comment check's read record). The lease is asked for before the first of them (mergeReadyOne's
 * `lease`), and before a read a write rests on (`leased`).
 */
export const mergeStepWrites = (s) => ("write" in s && s.write !== "overlap") || "wait" in s || s.read === "cleared" || s.leased === true;

/**
 * Merge the PR when, and only when, its head is the one recorded as mergeable (or GitHub's signed update-branch merge
 * of it), its required checks are green on that head, the review is done and no maintainer decision is unread, or the
 * unread ones ask for nothing (unreadCleared). Returns
 * what happened: "merged", "queued", "pending" (checks not done yet, or the drops would Block and whether a hung removal
 * counts waits for its step's job: clearSlowHangs; `report.retry` when a job read failed), "queue-wait" (the queue took it out for a conflict with a PR ahead of it: queueConflictSteps), "order-wait" (a sibling's PR ready before it holds the merge or the enqueue: overlap.mjs orderSteps; `report.order` the hold, `report.reason` it said), "in-queue", "not-recorded", "re-review" (a new
 * head: the review label goes back on), "unread" (a maintainer's comment no pass has read that `commentCheck`, the
 * comment check this process can ask (comment-check.mjs openCommentCheck), did not read as asking nothing: the review
 * runs again to apply it),
 * "answer-threads" (a review thread the answer pass takes is open after it, code scanning's, or under a rule that
 * requires resolved conversations a named or unlisted reviewer's: the review runs again to answer it), "ask" (such a
 * thread still open past the answer rounds: `report.reason` the Question the caller asks on the PR, conversationSteps), "threads" (an
 * unresolved review conversation the base's rules require resolved and no answer pass takes, read before the merge or
 * after GitHub refused it: conversationSteps, `thirdParty` the named reviewers; the caller Blocks), "person-threads" (a
 * thread a person who can push started is unresolved, under any rule or none: a wait for that person, `report.reason`
 * naming each thread; never a Block, and the next pass merges once each is resolved; conversationSteps, #752),
 * "red" (a required check failed on the recorded head; the caller Blocks), "unchecked" (no required check, `checkNames`
 * nor the rulesets', would gate the merge: the caller Blocks, a setup gap, UNCHECKED_REASON), "edited" (the Objective's title, body or harness and model labels
 * changed since its plan was made, read before any merge and while the PR waits in the queue, which it is taken out
 * of; the caller Blocks), "text-edit" (such an edit that `editCheck`, the edit check this process can ask (edit-check.mjs
 * openEditCheck), could not judge: the review label goes back on and the review stage's start judges it), "conflict" (the PR conflicts with the
 * default branch, read before the merge or after GitHub refused it: never a Block here; the caller sends it back for a
 * rebase under logic.mjs staleDecision's rules), "behind" (with no merge queue, the PR is behind the default branch,
 * which strict required checks refuse to merge: read from the PR before the merge call, which is then not made, or
 * after GitHub refused it; never a Block, the caller has GitHub update its branch, staleDecision "update", and its
 * checks run again before the merge), "refused" (GitHub refused the merge or enqueue, and the PR, read again after it and
 * then every MERGE_SETTLE_MS up to MERGE_SETTLE_READS times, stays open with nothing read explaining it: no merge another
 * pass finished, no queue entry, conflict or fall behind; the merge is then asked for once more, and only a second
 * refusal its state does not explain either is "refused"; `report.refused` names GitHub's status; a refusal GitHub gave
 * for now, or with the PR then closed unmerged, is thrown instead), "dropped" (the merge queue
 * dropped it QUEUE_TRIES times since the latest of its review, its head's commit and the issue's last re-entry (the
 * latest activation) or Block: logic.mjs queueSince and queueRetry; the caller Blocks with mergeBlockReason),
 * "queue-red" (the queue's newest drop is a red run on its commit, QUEUE_RED_CODE, that no review stage has read: its
 * record goes on the issue and the review label back on, and the review stage decides it, queueRedOf) or
 * "held" (#1194: a maintainer holds it with HOLD_LABEL on the PR or the issue, which takes a queued PR out and enqueues
 * or merges nothing until it comes off; or a person took it out of the queue by hand, and it stays out until they
 * enqueue it again or it gets a new head or re-enters; said on the issue as "held for maintainer", `report.reason`),
 * "red-wait" (#1242: an open issue carrying one of `redLabels` says the default branch is red, and the PR does not
 * reference it: nothing is enqueued or merged until it closes; red-hold.mjs, `report.reason` and `report.red`),
 * or "stopped" (its Objective is stopped, waits for its restart or is blocked by an open issue, read first, from `issueData` when the caller has it: nothing merges; the stop's
 * tidy takes the PR out of the queue; an issue that cannot be read is "pending"). In the
 * queue, an entry whose merge_group commit started no check run within `stall.queueMs`, or whose required check started
 * and made no progress (its current step far past its normal duration, or past the fallback bound `hungMs`, else
 * queueHungMs of the queue's own timeout; logic.mjs queueHangs), is taken out and counts
 * as a drop. `queueTimeout` is that timeout in minutes (null when unread) as the caller read it with `hungMs`, else it
 * is read here once; it also sets the deadline a hung removal's record keeps (logic.mjs queueDeadline). A Block on drops whose merge_group jobs GitHub never started (queueNotStarted) says so, quoting GitHub's
 * annotation, as infrastructure. `report` gets `reason` for a Block whose words depend on what was read (mergeBlockReason),
 * `checks` (`{sha, pending, missing}`: the required checks not done on the recorded head) with a "pending" for them,
 * `entry` (`{state, head, position}`, or null when it could not be read) when the PR was read in the queue, and
 * `watch: true` whenever the PR is left in the queue, so the caller has it watched until it merges or leaves
 * (dispatch.mjs watchQueue) rather than waiting for an event GitHub may hold for approval, or a cron. The PR's
 * conversations are read before each merge or enqueue (conversationSteps), never while it waits in the queue: a PR
 * already queued stays there, since Pendulum's own removal would count as a drop toward the queue's Block, and a writer
 * who opens a thread on a queued PR and wants it held takes it out, which reads as a person's hold ("held").
 * The call is one moment (moment.mjs sameMoment) of its own: what it decides on is read in it, each thing once unless a
 * write, a wait, a trial merge or a model's answer came between. `expects`: the head the caller expects it to merge (a
 * review stage's end); the reads a merge of that head takes are then made together, before the steps that decide on them.
 */
export async function mergeReadyOne(repo, ctx, opts) {
  return sameMoment(() => mergeMoment(repo, ctx, opts));
}

async function mergeMoment(repo, ctx, opts) {
  const { expects = null, issue, prNumber, checkNames = null, report = {}, actionsToken = null, cache = {}, stall = STALL_DEFAULTS, objectiveLabel = "pendulum:objective", editCheck = null, commentCheck = null, lease = null, redLabels = [], redIssues = null } = ctx;
  // The trial merges of a PR the queue took out for a conflict (queueConflictSteps), opened at the first one.
  let trials = null;
  // Who may lift a hold (holdLabelSteps): each login's permission read once per call.
  let trust = null;
  // Pendulum's App's bot login, learned from the Objective's comments (logic.mjs learnPendulumApp) before a trust check
  // that meets a Bot with no `performed_via_github_app` (a red issue's cross-reference): once per call, and only while the
  // App's id is known and its bot is not.
  let learned = null;
  const learnApp = () => (learned ??= pendulumAppId() !== null && !pendulumAppBotKnown() ? listComments(repo, issue, opts).then(learnPendulumApp, () => {}) : Promise.resolve());
  // The merge order's own reads and its note (overlap.mjs orderIO); its trial merges are this call's.
  const order = orderIO(repo, opts, { trials: () => ctx.trials?.() ?? (trials ??= siblingTrials(repo, opts)), memo: ctx.memo ?? {}, log });
  // The PR's node id, which the enqueue names it by, as read with the PR.
  let node = null;
  const merge = (s) => mergeVerified(repo, prNumber, s.sha, { queue: s.queue, title: s.title, message: s.message, node }, opts);
  // The build is observed on the PR. Its removal and retry history belongs to the Objective.
  const queueNote = (s) => {
    // This marker carries the PR's own number.
    if (s.write === "queue-build") return upsertComment(repo, prNumber, s.mark, `Pendulum first saw the merge queue waiting for checks on ${s.head}.`, { ...opts, person: true });
    const mark = s.write === "requeue-wait" ? requeueWaitMarker(issue) : marker(issue, "requeue", s.key ?? String(s.tryNo));
    return upsertComment(repo, issue, mark, s.body, opts);
  };
  // The issue's own read cache for this call ("issue"): never a page kept from before it.
  const unkept = new Map();
  const perform = async (s) => {
    // The Objective's lease, taken at the first step that writes (mergeStepWrites) when the caller does not hold it
    // yet (`lease`): a PR that only waits is read under no lease. Another holder's lease ends the call ("lease").
    if (lease && mergeStepWrites(s) && !(await lease())) throw LEASE_HELD;
    return step(s);
  };
  const step = async (s) => {
    if ("wait" in s) return waitOut(() => RETRY.sleep(s.wait));
    switch (s.read ?? s.write) {
      case "pr":
        return getPr(repo, prNumber, opts).then((pr) => ((node = pr.node_id ?? null), pr));
      case "issue":
        // With its Blocked-by relations where GitHub counts any: an open blocker merges nothing (mergeGate, #1467).
        // Both read unconditionally (a cache of this call's own), so no kept page answers for a dependency added since.
        return getIssue(repo, issue, { ...opts, cache: unkept }).then((data) => withBlockers(repo, data, { ...opts, cache: unkept }));
      case "timeline":
        return listTimeline(repo, issue, opts);
      case "pr-timeline":
        return listTimeline(repo, prNumber, opts);
      case "label-trust":
        return learnApp().then(() => (trust ??= labelTrust(repo, opts))(s.actor));
      case "reds":
        // The caller's read of this tick (the dispatcher reads them once for every PR), else read here.
        return learnApp().then(() => (redIssues ? redIssues() : redIssuesCited(repo, redLabels, opts)));
      case "red-closes":
        return redCloses(repo, prNumber, opts);
      case "draft-hold":
        return readDraftActivationHold(repo, issue, objectiveLabel, opts, s.events);
      case "recorded":
        return recordedMergeable(repo, prNumber, issue, opts);
      case "in-queue":
        return inMergeQueue(repo, prNumber, opts, await ctx.memo?.siblings?.(issue));
      case "queue-checks":
        return requiredCheckSpecs(repo, opts);
      case "queue-timeout":
        return queueTimeoutMin(repo, opts);
      case "entry":
        return queueEntryState(repo, prNumber, opts, Date.now(), s.gate, { hungMs: s.hungMs, actionsToken, cache, stall });
      case "edit":
        return editedSincePlan(repo, issue, opts, { check: editCheck, progress: keptSaid(repo, issue, opts) });
      case "dequeue":
        return dequeuePr(repo, s.node, opts);
      case "unlabel":
        return removeLabel(repo, prNumber, REVIEW_LABEL, opts);
      case "label":
        return addLabels(repo, prNumber, [REVIEW_LABEL], opts);
      case "reviews":
        return listReviews(repo, prNumber, opts);
      case "commit":
        return getCommit(repo, s.sha, opts);
      case "on-default":
        return onDefaultBranch(repo, s.sha, opts);
      case "tree":
        return waitOut(() => mergeTree({ remote: `https://github.com/${repo.full}.git`, token: typeof opts.token === "function" ? opts.token : () => opts.token, ours: s.ours, theirs: s.theirs }));
      case "mergeable":
        return recordMergeable(repo, prNumber, issue, s.sha, opts);
      case "required":
        return requiredChecks(repo, opts);
      case "checks":
        return checksOn(repo, s.sha, s.names, opts);
      case "self":
        return selfLogin() || primeSelf(opts);
      case "unread":
        // The merge decides on GitHub's comments, never the stage's kept copy (github.mjs mirrorComments).
        return unreadNow(repo, { issue, prNumber, self: s.self }, { ...opts, fresh: true }).then((r) => r.unread);
      case "cleared":
        return unreadCleared(repo, { issue, prNumber, pr: s.pr, issueData: s.issueNow, unread: s.unread, check: commentCheck, objectiveLabel, self: s.self }, opts);
      case "removals":
        return mergeQueueRemovals(repo, prNumber, opts);
      case "comments":
        return listComments(repo, issue, opts);
      case "epoch":
        return readRecoveryEpoch(repo, issue, objectiveLabel, opts, { blocked: true, events: s.events });
      case "slow":
        return clearSlowHangs(repo, { issue, prNumber, removals: s.removals, since: s.since, names: s.names, actionsToken }, opts);
      case "queue":
        return mergeQueueHeads(repo, s.base, opts);
      case "strict":
        return strictUpToDate(repo, opts);
      case "trial":
      case "ready":
      case "open-prs":
      case "sibling":
      case "sibling-comments":
      case "sibling-commit":
      case "sibling-on-default":
      case "order-comments":
      case "overlap":
        return order(s);
      case "queue-conflict":
        return upsertComment(repo, issue, marker(issue, "queue-conflict"), s.text, opts);
      case "queue-red":
        return writeQueueRed(repo, issue, prNumber, s.rec, opts);
      case "not-started":
        return queueNotStarted(repo, { prNumber, base: s.base, since: s.since, names: s.names, tries: s.tries, actionsToken }, opts);
      case "failure-lines":
        return queueFailureLines(repo, { prNumber, base: s.base, since: s.since, actionsToken }, opts);
      case "threads":
        return reviewThreads(repo, prNumber, issue, opts, { thirdParty: s.thirdParty, unlisted: true });
      case "rule":
        return resolutionRule(repo, s.base, opts);
      case "resolve":
        return resolveThread(s.id, opts);
      case "rounds":
        return readAnswerRounds(repo, { issue, prNumber, objectiveLabel }, opts);
      case "rounds-record":
        return upsertComment(repo, issue, marker(issue, "answer-rounds"), s.body, opts);
      case "progress":
        return upsertComment(repo, issue, s.mark, s.line, opts);
      case "ledger":
        // Read under the lease, from GitHub: a kept copy may miss the record of the stage that just released it.
        return listComments(repo, issue, s.leased ? { ...opts, fresh: true } : opts).then((c) => ({ ledger: ledgerOf(c, issue), exits: exitsOf(c, issue).records ?? [] }));
      case "merge":
        return merge(s);
      case "pr-settled":
        return getPrSettled(repo, prNumber, opts);
      case "requeue-notice":
      case "requeue-wait":
      case "removal-record":
      case "queue-build":
        return queueNote(s);
      default:
        throw new Error(`no such merge step: ${JSON.stringify(s)}`);
    }
  };
  if (expects) {
    const { queue, thirdParty, strict } = ctx;
    // In the order the steps take them. The timeline's own next read (who lifted a Draft hold) goes with it.
    askAhead([
      () => step({ read: "pr" }),
      () => step({ read: "issue" }),
      () => step({ read: "timeline" }).then((events) => step({ read: "draft-hold", events })),
      () => step({ read: "recorded" }),
      ...(queue ? [() => step({ read: "in-queue" })] : []),
      () => step({ read: "reviews" }),
      async () => step({ read: "checks", sha: expects, names: checkNames?.length ? checkNames : await step({ read: "required" }) }),
      () => listComments(repo, issue, { ...opts, fresh: true }),
      () => listReviewComments(repo, prNumber, opts),
      () => objectiveNode(repo, issue, opts),
      ...(queue ? [() => step({ read: "removals" })] : []),
      () => step({ read: "threads", thirdParty: answeredReviewers(thirdParty) }),
      () => step({ read: "pr-timeline" }),
      ...(!queue && strict === undefined ? [() => step({ read: "strict" })] : []),
      () => step({ read: "open-prs", enqueue: queue }),
    ]);
  }
  try {
    return await drive(mergeSteps({ ...ctx, checkNames, report, stall, objectiveLabel }), perform);
  } catch (e) {
    if (e !== LEASE_HELD) throw e;
    report.reason = "another pass holds the Objective's lease";
    return "lease";
  } finally {
    trials?.close();
  }
}

/**
 * mergeReadyOne's reads and writes as steps (steps.mjs), its whole decision, with mergeReadyOne's options but those of
 * its reads (`actionsToken`, `cache`, `editCheck`, `commentCheck`). Each step is a read (`{read}`), a write (`{write}`)
 * or a wait (`{wait: ms}`, before a read again), named for the call it makes: "pr" (getPr), "issue" (unless `issueData`),
 * "timeline" (unless `issueEvents`), "pr-timeline" (the PR's, for HOLD_LABEL), "label-trust" (stop.mjs labelTrust of `actor`), "reds" and "red-closes"
 * (red-hold.mjs redIssuesCited, unless the caller's `redIssues`, and redCloses), "draft-hold" (stop.mjs
 * readDraftActivationHold, with `events`), "removal-record" (takeOutSteps' record before each dequeue), "recorded"
 * (recordedMergeable), "in-queue" (inMergeQueue), "queue-checks" (requiredCheckSpecs), "queue-timeout"
 * (queueTimeoutMin, unless `queueTimeout`), "entry" (queueEntryState, `gate` and `hungMs`), "edit" (objective-trust.mjs
 * editedSincePlan: "same", "changed" or "unjudged"), "dequeue" (`node`), "unlabel" and "label" (the review label), "reviews",
 * "commit" (`sha`), "on-default" (`sha`), "tree" (outbox.mjs mergeTree of `ours` and `theirs`), "mergeable" (recordMergeable of
 * `sha`), "required" (requiredChecks), "checks" (checksOn of `sha` and `names`), "self" (Pendulum's login), "unread"
 * (unreadNow's unread writer comments, by `self`), "cleared" (unreadCleared of `unread`), "removals"
 * (mergeQueueRemovals), "comments" (the issue's), "epoch" (stop.mjs recoveryEpoch since a Block, over `events`), "slow"
 * (clearSlowHangs), "requeue-wait" (`body`), "queue-red" (writeQueueRed of `rec`), "not-started" and "failure-lines"
 * (queueNotStarted, queueFailureLines), queueConflictSteps' and conversationSteps', "ledger" (the Objective's plan ledger and exit records, reconcile.mjs ledgerOf and exitsOf),
 * "merge" (mergeVerified of `sha`, with `queue`, `title` and `message`), "pr-settled" (getPrSettled) and
 * "requeue-notice" (`tryNo`, `body`), "strict" (github.mjs strictUpToDate, unless `strict` is given; read only with no
 * merge queue) and the merge order's (overlap.mjs gateSteps: "ready", "open-prs", "trial", "sibling",
 * "sibling-comments", "order-comments", the "overlap" note); then what the pass decided goes on that note (overlap.mjs
 * orderSettleSteps), unless the gate's own note already says it. Returns what mergeReadyOne says.
 */
export function* mergeSteps(args) {
  const report = (args.report ??= {});
  const how = yield* mergeAnswerSteps(args);
  // What the pass decided, on the issue for the merge order (overlap.mjs orderSettleSteps): merging, or no longer driven by
  // Pendulum (a wait on a person, a Block, a red check, a review again). The gate's own note stands when it ran and the
  // pass went on merging.
  const merging = MERGING_ANSWERS.includes(how) || (how === "pending" && !!report.checks);
  if (report.prHead && !(report.gate && merging)) yield* orderSettleSteps({ issue: args.issue, prNumber: args.prNumber, head: report.prHead, how, merging, log });
  return how;
}

function* mergeAnswerSteps({ issue, prNumber, queue, tends = undefined, strict = undefined, checkNames = null, report = {}, hungMs = null, queueTimeout = undefined, stall = STALL_DEFAULTS, objectiveLabel = "pendulum:objective", issueData = null, issueEvents = undefined, thirdParty = [], reviewPolicy = "all", redLabels = [] }) {
  const pr = yield { read: "pr" };
  if (pr.state !== "open" || pr.draft) return "not-open";
  report.prHead = pr.head?.sha ?? null;
  // A stopped Objective (its label removed, its issue closed, a restart asked for, a draft, an open blocker: stop.mjs stopCause) never merges, whoever runs this pass:
  // the dispatcher (with the issue it listed), a review stage that has not seen the stop yet, a local loop following it.
  // An issue that cannot be read merges nothing now: the caller tries again.
  // The caller's issue with a counted blocker and no relations on it is read again here, with them.
  let issueNow = issueData;
  if (issueNow == null || blockersUnread(issueNow)) {
    try {
      issueNow = yield { read: "issue" };
    } catch (e) {
      log(`#${issue}: the issue could not be read before the merge (${errCode(e)}); next try`);
      issueNow = null;
    }
  }
  const gate = mergeGate(issueNow, objectiveLabel);
  // `report.stopped`: the stop the gate read, for a stage that ends on it (review.mjs).
  if (gate === "stopped") report.stopped = { cause: stopCause(issueNow, objectiveLabel), blockers: blockersOn(issueNow) };
  if (gate) return gate;
  let events = issueEvents;
  if (events === undefined) {
    try {
      events = yield { read: "timeline" };
    } catch {
      events = null;
    }
  }
  const hold = yield { read: "draft-hold", events };
  if (hold) {
    log(`#${issue}: ${hold}; no merge`);
    return "pending";
  }
  // A sibling merged first and this PR conflicts with the default branch: no merge or enqueue can take it (#2647).
  if (pr.mergeable_state === "dirty") return "conflict";
  let sha = yield { read: "recorded" };
  if (!sha) return (yield* reviewOwedSteps({ issue, prNumber, pr })) ? "re-review" : "not-recorded";
  let stalledAt = null;
  // When this pass took the PR out of the queue for review threads (queuedThreadSteps), null when it did not.
  let threadsAt = null;
  let hung = null;
  // The queue's own check timeout in minutes, null when unread: the caller's, read with its bound, else read here once.
  let timeout = queueTimeout;
  let queued = false;
  if (queue) {
    try {
      queued = yield { read: "in-queue" };
    } catch {
      queued = false;
    }
  }
  if (queued) {
    // A maintainer's hold label (#1194): taken out, its record first, so the queue never merges it while the label is on.
    const label = yield* holdLabelSteps({ issue, prNumber, pr, issueNow, events });
    if (label?.unread) {
      log(`#${issue}: whether \`${HOLD_LABEL}\` holds PR #${prNumber} could not be read; next tick`);
      report.watch = true;
      return "in-queue";
    }
    if (label) {
      const at = new Date().toISOString();
      try {
        yield* takeOutSteps({ issue, node: pr.node_id, removal: { at, code: HOLD_CODE }, line: `Pendulum took PR #${Number(prNumber)} out of the merge queue (${HOLD_CODE}) at ${whenText(Date.parse(at))}: \`${HOLD_LABEL}\` is on ${label.on}.` });
      } catch (e) {
        log(`#${issue}: PR #${prNumber} is held by \`${HOLD_LABEL}\` but could not be taken out of the merge queue (${errCode(e)}); next tick`);
        report.watch = true;
        return "in-queue";
      }
      return yield* heldSteps({ issue, prNumber, report, label });
    }
    // The checks the queue itself waits on (the ruleset's) and their integration, as the queue watch reads them.
    let specs;
    try {
      specs = yield { read: "queue-checks" };
    } catch {
      specs = checkNames || [];
    }
    // The pass's one bound: the caller's (the dispatcher reads it once per tick), else read here once.
    if (timeout === undefined) timeout = yield { read: "queue-timeout" };
    let st = null;
    try {
      st = yield { read: "entry", gate: specs, hungMs: hungMs ?? queueHungMs(timeout) };
    } catch (e) {
      log(`#${issue}: PR #${prNumber}'s merge queue entry is unreadable (${errCode(e)}); next tick`);
    }
    if (st?.observe) yield { write: "queue-build", mark: st.observe, head: st.head };
    report.entry = st && { state: st.state, head: st.head, position: st.position ?? null };
    // Still in the queue: the caller has it watched until it merges or leaves (dispatch.mjs watchQueue), so a drop is
    // seen by a run nothing holds for approval, not only by the `dequeued` event's (#2683).
    if (!st?.stalled) {
      // The Objective edited since its plan while its PR waits in the queue: taken out, so it does not merge (the
      // caller Blocks, or the review stage judges the edit). A dequeue GitHub refuses is logged.
      const text = yield { read: "edit" };
      if (text !== "same") {
        const at = new Date().toISOString();
        try {
          yield* takeOutSteps({ issue, node: pr.node_id, removal: { at, code: EDIT_CODE }, line: `Pendulum took PR #${Number(prNumber)} out of the merge queue (${EDIT_CODE}) at ${whenText(Date.parse(at))}: the Objective changed since its plan.` });
        } catch (e) {
          log(`#${issue}: PR #${prNumber} could not be taken out of the merge queue (${errCode(e)})`);
        }
        return text === "unjudged" ? yield* textEditSteps(issue, pr) : "edited";
      }
      // A review thread the answer pass takes opened while the PR waits in the queue (#885: an App's review that came
      // after Pendulum's): taken out (queuedThreadSteps), and this pass goes on below, which sends it to its answer round
      // (conversationSteps) before any merge. Until the PR is back in, a watch brings the next pass.
      threadsAt = yield* queuedThreadSteps({ issue, prNumber, node: pr.node_id, thirdParty });
      report.watch = true;
      if (!threadsAt) return "in-queue";
    } else {
      // GitHub made the queue's commit and started no check on it (#295), or a required check started there and made no
      // progress (#2683, logic.mjs queueHangs): out and back in once, as a drop (which restarts CI); the second
      // time it Blocks, rather than waiting out the ruleset's check timeout.
      const what = st.hung ? `has ${hungChecks(st.hung)}, with no progress` : `started no check run in ${Math.round(stall.queueMs / 60_000)} min`;
      let took = st.hung || null;
      // A stalled step of a job read gets the queue's own deadline for its commit (none with the timeout unread), so a
      // later pass can tell whether it then finished green in time (clearSlowHangs).
      if (took?.some((h) => h.job)) {
        const by = queueDeadline(st.checksAt, timeout);
        took = took.map((h) => ({ ...h, head: st.head, by }));
      }
      const at = new Date().toISOString();
      const code = took ? HUNG_CODE : STALL_CODE;
      try {
        yield* takeOutSteps({ issue, node: pr.node_id, removal: { at, code }, hung: took, line: `Pendulum took PR #${Number(prNumber)} out of the merge queue (${code}) at ${whenText(Date.parse(at))}: its queue commit ${st.head.slice(0, 7)} ${what}.` });
      } catch (e) {
        log(`#${issue}: PR #${prNumber}'s queue commit ${st.head.slice(0, 7)} ${what}; taking it out of the queue failed (${errCode(e)}); next tick`);
        report.watch = true;
        return "in-queue";
      }
      stalledAt = at;
      hung = took;
      // Out of the queue now: until it is back in, a watch (whose first read sees it out and ticks) brings the next pass,
      // whatever this pass then returns or throws (#2683 F3).
      report.watch = true;
      log(`#${issue}: PR #${prNumber}'s queue commit ${st.head.slice(0, 7)} ${what}; taken out of the merge queue`);
    }
  }
  const reviews = (yield { read: "reviews" }).filter((r) => trustedAuthor(r) && (r.body || "").includes(marker(issue, "review")));
  const reviewed = reviews.length > 0;
  // The review the merge rests on: queue drops before it belong to an earlier head or an earlier review.
  const reviewedAt = reviews.map((r) => r.submitted_at).filter((t) => Number.isFinite(Date.parse(t))).sort().at(-1) ?? null;
  if (pr.head.sha !== sha) {
    let commit;
    try {
      commit = yield { read: "commit", sha: pr.head.sha };
    } catch {
      commit = null;
    }
    const second = commit?.parents?.[1]?.sha;
    // GitHub's update-branch merge of the recorded head, and exactly its tree: an edit made while merging (the web
    // editor's "resolve conflicts") changes the tree and goes back to review.
    const tree = updateBranchHead(commit, sha, second ? yield { read: "on-default", sha: second } : false) ? yield { read: "tree", ours: sha, theirs: second } : null;
    if (reviewed && tree && tree === commit?.commit?.tree?.sha) {
      sha = pr.head.sha;
      yield { write: "mergeable", sha };
    } else {
      yield* relabelSteps(pr.labels);
      return "re-review";
    }
  }
  if (!reviewed) return "not-recorded";
  const names = checkNames?.length ? checkNames : yield { read: "required" };
  // No required check: nothing but Pendulum's own validation, which ran where the agent ran, would stand behind the
  // merge, so it Blocks rather than merging (doctor's `required checks` row FAILs the same setup).
  if (!names?.length) return "unchecked";
  const state = yield { read: "checks", sha, names };
  if (state.failed.length) return "red";
  if (!state.green) {
    report.checks = { sha, pending: state.pending, missing: state.missing };
    return "pending";
  }
  const self = yield { read: "self" };
  const unread = yield { read: "unread", self };
  const cleared = unread.length ? yield { read: "cleared", pr, issueNow, unread, self } : "clear";
  if (cleared === "unread") {
    yield* relabelSteps(pr.labels);
    return "unread";
  }
  if (cleared !== "clear") return cleared;
  // The Objective's text changed since its plan was made (objective-trust.mjs editedSincePlan): code made for the
  // earlier text does not merge; the caller Blocks. An edit no decider here could judge goes to the review stage.
  const text = yield { read: "edit" };
  if (text === "changed") return "edited";
  if (text === "unjudged") return yield* textEditSteps(issue, pr);
  // A PR the queue dropped (its checks never ran on the queue's commit, or failed there) goes back in once; dropped
  // again, it Blocks with the queue's reasons rather than waiting with no notice. GitHub's timeline is the record.
  let retry = null;
  let lastHung = null;
  if (queue) {
    let removals = null;
    try {
      removals = yield { read: "removals" };
    } catch (e) {
      log(`#${issue}: PR #${prNumber}'s merge queue history is unreadable (${errCode(e)}); next tick`);
    }
    if (!removals) return "pending";
    // Pendulum's earlier removals read their codes back from its own requeue records (requeueRecords).
    let records = [];
    if (removals.length) {
      let comments;
      try {
        comments = yield { read: "comments" };
      } catch {
        comments = [];
      }
      records = requeueRecords(comments, issue);
    }
    for (const r of removals) {
      const rec = records.find((x) => Math.abs(Date.parse(x.at) - Date.parse(r.at)) <= 60_000);
      if (rec && !r.code) r.code = rec.code;
      if (rec?.hung && !r.hung) r.hung = rec.hung;
    }
    // Pendulum's own removal just now, which the timeline may not show yet, counts once and with its own code.
    const pulled = stalledAt ? { at: stalledAt, reason: STALL_CODE, code: hung ? HUNG_CODE : STALL_CODE, ...(hung ? { hung } : {}) } : threadsAt ? { at: threadsAt, reason: THREADS_CODE, code: THREADS_CODE } : null;
    if (pulled) {
      const recent = removals.filter((r) => Date.parse(r.at) >= Date.parse(pulled.at) - 60_000).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      if (recent.length) removals.splice(removals.indexOf(recent.at(-1)), 1);
      removals.push({ ...pulled, self: true });
    }
    // Drops count from the latest of the review, the head's commit (GitHub keeps no push time for a branch push, and a
    // push is never before its commit) and the issue's last re-entry or Block: a re-entry's new head, or a re-entry with
    // no new review, starts the count over rather than Blocking on the drops that caused the last Block.
    let since = reviewedAt;
    // A person's removal by hand holds until a new head, re-entry or Block, never a review (#1194: the review stage ran
    // again 73 s after a maintainer's dequeue, and its review put the PR back): logic.mjs queueRetry `holdSince`.
    let holdSince = reviewedAt;
    if (removals.length) {
      let unread = null;
      let marks = null;
      let head = null;
      try {
        marks = yield { read: "epoch", events };
      } catch (e) {
        unread = e;
      }
      try {
        head = yield { read: "commit", sha: pr.head.sha };
      } catch (e) {
        unread = e;
      }
      if (unread) {
        log(`#${issue}: the issue's timeline or PR #${prNumber}'s head is unreadable (${errCode(unread)}); next tick`);
        return "pending";
      }
      since = queueSince([reviewedAt, head?.commit?.committer?.date ?? null, marks]);
      holdSince = queueSince([head?.commit?.committer?.date ?? null, marks]);
    }
    const self = yield { read: "self" };
    // A failed-checks drop the review stage read as GitHub's side (its record's kind `infra` or `not-started`) is an
    // outage: it counts toward no try, up to QUEUE_OUTAGE_MAX (queueRetry `outage`).
    const redDrop = (r) => !r.self && String(r.reason || "").toLowerCase() === QUEUE_RED_CODE;
    if (removals.some(redDrop)) {
      let comments;
      try {
        comments = yield { read: "comments" };
      } catch (e) {
        log(`#${issue}: its comments are unreadable (${errCode(e)}); next tick`);
        return "pending";
      }
      const outages = queueRedRecords(comments, issue).filter((x) => x.state === "requeued" && QUEUE_OUTAGE_KINDS.includes(x.kind));
      for (const r of removals) if (redDrop(r) && outages.some((x) => sameDrop(x.at, r.at))) r.outage = true;
    }
    retry = queueRetry(removals, { since, holdSince, self });
    // At the Block: a hung removal whose step and job then finished green in time was no hang, and counts toward no try.
    if (retry.block) {
      const slow = yield { read: "slow", removals, since, names };
      // A hung step's job still running, or unread, before the queue's own deadline for it: whether that removal counts
      // is not known yet, so nothing Blocks and the PR stays out. The run's end ticks the dispatcher (its workflow_run),
      // as the cron does; an unread job asks for a retry (`report.retry`). Never past that deadline: hungOutcome.
      if (slow.pending) {
        delete report.watch;
        if (slow.unread) report.retry = true;
        // This pass's own removal has no record yet: one goes on the issue, so the next pass knows what it judged hung.
        if (stalledAt && hung?.length) {
          const by = hung.map((h) => h.by).filter(Boolean).sort()[0] ?? null;
          try {
            yield { write: "requeue-wait", body: requeueWaitBody(issue, prNumber, { at: stalledAt, code: HUNG_CODE }, hung, by) };
          } catch (e) {
            log(`#${issue}: hung removal record: ${errCode(e)}`);
          }
        }
        log(`#${issue}: whether Pendulum's removal of PR #${prNumber} from the merge queue at ${logTime(slow.pending.at)} counts as a try waits for its hung step's job, at the latest until ${logTime(slow.pending.by)}; the PR stays out until then`);
        return "pending";
      }
      if (slow.cleared) retry = queueRetry(removals, { since, holdSince, self });
    }
    // The steps the newest removal judged hung, for its requeue record and a Block's words.
    if (retry.last?.code === HUNG_CODE) lastHung = removals.find((r) => r.at === retry.last.at)?.hung ?? null;
    if (retry.hold) return yield* heldSteps({ issue, prNumber, report, removal: retry.hold });
    // The queue took it out for a conflict with a PR ahead of it (the PR does not conflict with the default branch, or
    // the send-back would have taken it): no drop. It waits while a PR in the queue conflicts with it (queueConflictSteps)
    // rather than bouncing off the same entry; a sibling's merge or drop ticks the dispatcher.
    if (retry.conflict) {
      const wait = yield* queueConflictSteps({ issue, prNumber, head: pr.head.sha, base: pr.base?.ref || "main", removal: retry.conflict.at });
      if (wait) return wait;
    }
    // The newest drop is a red run on the queue's commit (QUEUE_RED_CODE): the review stage reads it first, once per drop
    // (Pendulum's record on the issue), as a red PR check is read: a failure in the PR's own change gets one fix pass there;
    // a flake, GitHub's side or the default branch's goes back here, enqueued again or Blocked as any drop.
    if (retry.last?.code === QUEUE_RED_CODE && !retry.last.pendulum) {
      const mine = queueRedRecords(yield { read: "comments" }, issue).find((r) => sameDrop(r.at, retry.last.at));
      // Handed before and not read yet (the label taken off, a stage that ended first): handed again, one record.
      if (!mine || mine.state === "handed") {
        // `after`: no merge-group run created before it is this drop's (the removal before it, else the count's bound).
        const before = removals.map((r) => r.at).filter((t) => Date.parse(t) < Date.parse(retry.last.at) - 60_000).sort().at(-1) ?? null;
        const after = queueSince([since, before]);
        if (!mine) yield { write: "queue-red", rec: { at: retry.last.at, state: "handed", head: sha, ...(after ? { after } : {}) } };
        yield* relabelSteps(pr.labels);
        delete report.watch;
        log(`#${issue}: the merge queue's run of PR #${prNumber} failed (${QUEUE_RED_CODE}); the review stage reads the failure`);
        return "queue-red";
      }
    }
    if (retry.block) {
      delete report.watch;
      // A drop whose merge_group jobs GitHub never started (a billing lock, a spending limit): infrastructure, not the checks.
      // The hung steps the Block names: this pass's, or those of the newest removal's record (a Block whose decision waited).
      const hungNow = hung ?? lastHung;
      const stuck = hungNow ? [] : yield { read: "not-started", base: pr.base?.ref, since, names, tries: retry.drops };
      // GitHub never started the queue's jobs, through Pendulum's re-enqueue: an outage handled by the rules.
      if (!hungNow && stuck.length) report.cause = "outage";
      // The queue's jobs ran and failed: the Block names the failed jobs and their first failure lines, with the cause and
      // advice the review stage's reading of the red drops recorded (queueDropBlock).
      const red = !hungNow && !stuck.length && retry.codes.includes(QUEUE_RED_CODE);
      let kinds = [];
      if (red) {
        let comments;
        try {
          comments = yield { read: "comments" };
        } catch {
          comments = [];
        }
        kinds = queueRedRecords(comments, issue).filter((r) => r.state === "requeued" && !(Date.parse(since) > Date.parse(r.at))).map((r) => r.kind);
      }
      const said = red ? queueDropBlock({ drops: retry.drops, codes: retry.codes, kinds, lines: yield { read: "failure-lines", base: pr.base?.ref, since } }) : null;
      if (said) report.cause = said.cause;
      report.reason = said
        ? said.reason
        : hungNow
        ? `a required check made no progress on the merge queue's commit (${hungChecks(hungNow)}), again after Pendulum re-enqueued the PR ${retry.cleared ? `${retry.cleared + 1} times (one removal was a step that proved slow, not hung)` : "once"} (drops counted: ${retry.codes.join(", ")}). Find what holds that step (a hung command or a runner that never frees), then resume`
        : stuck.length
          ? `the merge queue dropped the reviewed PR ${retry.drops} times without merging it (${retry.codes.join(", ")}): ${notStartedReason(stuck)}. GitHub never started the job on the queue's merge_group commit: infrastructure, not the change; fix that, then resume`
          : retry.block;
      return "dropped";
    }
    if (retry.drops || retry.cleared || retry.outages) log(`#${issue}: the merge queue dropped PR #${prNumber} since its review, head or re-entry; enqueuing it again (try ${retry.drops + (retry.cleared || 0) + (retry.outages || 0) + 1}${retry.outages ? `, ${retry.outages} of them GitHub's side, counted as no try` : ""})`);
  }
  // A review conversation the merge would be refused for, read structurally before the merge rather than from GitHub's
  // refusal: a thread the answer pass takes goes to it, any other Blocks naming it (conversationSteps).
  const conversations = { issue, prNumber, pr, base: pr.base?.ref || "main", thirdParty, objectiveLabel, policy: reviewPolicy };
  const held = yield* conversationSteps(conversations, report);
  if (held) return held;
  // A maintainer's hold label (#1194): everything above went on as usual; only the enqueue or merge waits for it to come
  // off, before the merge order's gate, so a held PR never says Pendulum is merging it.
  const label = yield* holdLabelSteps({ issue, prNumber, pr, issueNow, events });
  if (label?.unread) {
    log(`#${issue}: whether \`${HOLD_LABEL}\` holds PR #${prNumber} could not be read; next try`);
    return "pending";
  }
  if (label) return yield* heldSteps({ issue, prNumber, report, label });
  // A red default branch (#1242, red-hold.mjs): an open issue carrying a red label holds the enqueue or merge of every PR
  // that does not reference it, before the merge order's gate, so a held PR holds no sibling in that order.
  const red = yield* redWaitSteps({ issue, prNumber, report, redLabels });
  if (red) return red;
  // The merge order (overlap.mjs orderSteps, #1101): a sibling's PR ahead of this one that still moves and that this
  // head conflicts with holds the merge, and the enqueue, until it merges or stops; where the default branch requires
  // up-to-date branches and has no merge queue (`strict`, read from its rules), any such sibling holds it: its turn.
  const turns = !queue && (strict === undefined ? yield { read: "strict" } : strict) === true;
  const ahead = yield* gateSteps({ issue, prNumber, head: sha, prHead: pr.head?.sha, turns, enqueue: queue, objectiveLabel, tends, kind: "merge", labels: issueNow.labels, log });
  report.gate = true;
  if (ahead) {
    report.reason = `PR #${prNumber}: ${orderWaitReason(ahead)}`;
    report.order = ahead;
    return "order-wait";
  }
  // Nothing ahead holds it: a "behind" below is updated with no second look at the order (act.mjs ordered).
  report.ordered = true;
  // No merge queue and the PR fell behind the default branch (a sibling merged a moment ago): strict required checks
  // refuse the merge, so it is not asked for; GitHub's update-branch, the caller's, brings it up to date (#744).
  if (!queue && pr.mergeable_state === "behind") return "behind";
  // The squash commit says what Pendulum says: the PR's title, and the Objective's closing line (or `Refs` for a split part).
  // Whether the merge closes the Objective is the plan ledger's (reconcile.mjs closesWith): a part that leaves plan
  // items says Refs. A ledger or exit records that cannot be read close nothing: the finish that follows the merge
  // closes the issue instead.
  let closes;
  try {
    const { ledger, exits } = yield { read: "ledger" };
    closes = closesWith(ledger, exits, prNumber);
  } catch {
    closes = false;
  }
  const mergeCall = { write: "merge", sha, queue, title: `${pr.title} (#${prNumber})`, message: prFooter(issue, !closes) };
  let how;
  try {
    how = yield mergeCall;
  } catch (e) {
    // GitHub had not worked out the conflict when the PR was read (a sibling merged a moment ago): its refusal carries
    // no status, so the PR's own mergeable state, read again, says whether this was a conflict.
    let unread = null;
    // What the PR's state says of the refusal, or null when nothing does.
    function* explained(now) {
      // Another merge pass (the dispatcher's tick beside the review job, #2669) merged or queued this head a moment ago:
      // GitHub refused only because it is done. Read again, never from the refusal's words.
      if (now?.merged) return "merged";
      if (queue && now?.state === "open" && now.head?.sha === sha) {
        let inQueue = false;
        try {
          inQueue = yield { read: "in-queue" };
        } catch (r) {
          unread = r;
        }
        if (inQueue) {
          report.watch = true;
          return "queued";
        }
      }
      if (now?.state === "open" && now.mergeable_state === "dirty") return "conflict";
      // Behind the default branch (GitHub had not worked it out when the PR was read, or a sibling merged since): refused
      // for that alone, never a Block (#744).
      if (!queue && now?.state === "open" && now.mergeable_state === "behind") return "behind";
      return null;
    }
    // The PR read again after a refusal (getPrSettled), null when that read failed (`unread` keeps its error).
    function* settled() {
      try {
        return yield { read: "pr-settled" };
      } catch (r) {
        unread = r;
        return null;
      }
    }
    const now = yield* settled();
    const said = yield* explained(now);
    if (said) return said;
    // A conversation opened since the read above: named as one, never a bare refusal.
    let late = null;
    if (now?.state === "open") late = yield* conversationSteps({ ...conversations, pr: now }, report);
    if (late) return late;
    // That read failing for now leaves the refusal unexplained: its own transient error is thrown, so the review job
    // leaves the PR to the dispatcher's next tick instead of Blocking a PR another pass may have queued.
    if (transientError(unread)) throw unread;
    if (now?.state !== "open") throw e;
    // Threads this pass resolved may not count yet at GitHub's merge check: once more after a moment, else the refusal.
    if (conversations.resolvedNow) {
      yield { wait: RESOLVED_SETTLE_MS };
      how = yield mergeCall;
    } else {
      // GitHub failing for now: its own error, which the caller retries.
      if (transientError(e)) throw e;
      // Another pass's merge of this PR still going through (#760: GitHub's 405 while it merges, the PR still reading
      // open): read again after a moment, up to MERGE_SETTLE_READS times, for what its state then says.
      for (let i = 0; i < MERGE_SETTLE_READS; i += 1) {
        yield { wait: MERGE_SETTLE_MS };
        unread = null;
        const again = yield* settled();
        const later = yield* explained(again);
        if (later) return later;
        if (transientError(unread)) throw unread;
        if (again && again.state !== "open") throw e;
      }
      // Still open and unexplained: the merge is asked for once more, since a refusal of the moment (GitHub's 405 when
      // the base moved under it, a sibling merged a moment ago) takes it now. Refused again, its state is read once more
      // as above; still unexplained, "refused" (mergeBlockReason).
      try {
        how = yield mergeCall;
      } catch (r) {
        unread = null;
        const after = yield* settled();
        const later = yield* explained(after);
        if (later) return later;
        if (transientError(unread)) throw unread;
        if (transientError(r) || after?.state !== "open") throw r;
        report.refused = Number.isInteger(r?.status) && r.status > 0 ? `HTTP ${r.status}` : r?.transport ? "network" : "error";
        log(`#${issue}: GitHub refused PR #${prNumber}'s merge twice (${report.refused}: ${String(r?.message || r).slice(0, 160)}), ${Math.round((MERGE_SETTLE_READS * MERGE_SETTLE_MS) / 1000)} s apart, and the PR still reads open with nothing that explains it`);
        return "refused";
      }
    }
  }
  if (how === "queued") {
    // The queue's commit is made in a moment: the caller has it watched for a check run to start.
    report.watch = true;
    // A re-enqueue is said on the issue (codes and times), so a drop is visible before any Block.
    // Its try counts every removal Pendulum put it back after, a cleared one included, so no notice takes another's place.
    if ((retry?.drops || retry?.cleared || retry?.outages) && retry.last) {
      const tryNo = retry.drops + (retry.cleared || 0) + (retry.outages || 0) + 1;
      try {
        yield { write: "requeue-notice", tryNo, body: requeueBody(issue, prNumber, retry.last, tryNo, lastHung) };
      } catch (e) {
        log(`#${issue}: re-enqueue notice: ${errCode(e)}`);
      }
    }
  }
  return how;
}
