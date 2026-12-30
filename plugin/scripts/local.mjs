#!/usr/bin/env node
// Pendulum local mode: the same worker and reviewer the Action runs, on a developer's own box.
//   node scripts/local.mjs run <issue> [--repo OWNER/NAME] [--checkout CLONE] [--wait]
//   node scripts/local.mjs review <pr> [--wait]      (a review re-run, as re-applying pendulum:review-trigger does on Actions)
//   node scripts/local.mjs serve [--repo OWNER/NAME] [--checkout CLONE] [--once] [--all] [--interval SECONDS (30)]
//   node scripts/local.mjs issue <issue> | deliver <issue> | post-review <pr> <findings.json>   (a session's route)
//   node scripts/local.mjs handover <issue> [--push [--timeout S] [--json]] [--app ID]   (a person applies Pendulum's hand-over of protected-path files: read it, then --push puts it on the Objective's open PR's branch, else follows its own PR to merge)
//   node scripts/local.mjs wait [<issue>...] [--since CURSOR] [--on KINDS] [--follow] [--interval S] [--timeout S]   (an orchestrator waits on the queue)
//   node scripts/local.mjs doctor [--json] [--probe] [--verbose] | token set | --version   (readiness check, saving the local token, the release)
// Without --repo, the repository is the clone's origin remote (lib/local.mjs cloneRepo).
// Routing: an Objective labelled pendulum:local is the local loop's and the Actions path leaves it alone;
// serve takes only those unless --all (PENDULUM_LOCAL_ALL=1). Where no Action runs (the workflow's PENDULUM_ROUTE is
// local, or GitHub lists no active pendulum.yml workflow), serve labels each Objective it picks pendulum:local first.
// A lease comment with a heartbeat marks one in flight.
// Needs git, gh, the harness CLI (claude or codex logged in; copilot with a Copilot Requests token in
// COPILOT_GITHUB_TOKEN or ~/.config/pendulum/copilot-token, plus slirp4netns and iptables on Linux), srt 0.0.83
// or newer (npm i -g @anthropic-ai/sandbox-runtime@~0.0.83), ripgrep and, on Linux and WSL2, bubblewrap and socat; and a
// fine-grained token for this one repository, in PENDULUM_LOCAL_TOKEN or ~/.config/pendulum/tokens/<owner>/<name>
// (contents, issues and pull requests read and write; actions and variables read). That token is all the GitHub reach the
// model gets. No App needed (one in PENDULUM_LOCAL_APP_ID posts the notices), no vendor, no API key; GitHub holds
// every piece of state, and the box holds one clone per Objective under <clone>/.pendulum/<issue>/. Pendulum's own setup, install and validation commands run in the
// same sandbox as the harness, since they run on a tree the model edited. A sandbox has no route to the box's
// services: with PENDULUM_LOCAL_DB=1 every validation command runs through plugin/bin/pendulum-db, which starts a fresh
// Postgres inside the sandbox (init step: PENDULUM_LOCAL_DB_INIT), and the task card tells the model to do the same.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, utimesSync, watch, writeFileSync } from "node:fs";
import { constants as osConstants, cpus, homedir, hostname, platform, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { RELATION_READS, commentHold, dispatch } from "./dispatch.mjs";
import { commandsDigest } from "./lib/commands-resume.mjs";
import { objectiveOfPr, tendedHere } from "./lib/overlap.mjs";
import { defaultClone, layResults, refreshResults, refreshSource, resultCache, resultHead } from "./lib/result-cache.mjs";
import { laySeed, plainDir, seedCaches } from "./lib/seed.mjs";
import { cloneManager, fillManager, layManager } from "./lib/pm-cache.mjs";
import { CONTENT, OUTAGE, causeCode, githubWaitText, isGithubOrigin, limitText, lostText, minutesText, probe as probeHost, quotaWakeAt, serverDown, serverWait, waitOutages } from "./lib/network.mjs";
import { githubStatus } from "./lib/adapters/github-status.mjs";

/** A paused stage's failed request as serve tells its 5xx pauses apart: the request (`endpoint`) and its host. */
const requestKey = (o) => `${o.origin ?? o.host ?? ""} ${o.endpoint ?? ""}`;
const pausesText = (n) => `${n} pause${n === 1 ? "" : "s"}`;
import { PLUGIN_ROOT, handoverFollow, installCommand, installDeps, installTools, runnerFileEnv, runValidation, sh as sandboxSh, throughOutages } from "./lib/checkout.mjs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { pendulumKeys } from "./lib/triage.mjs";
import { PROBE_OWNER, branchLockfiles, commandStatus, gapFixes, secretPresence, staleProbeDirs, holdsStarts, missingWorkerSecrets, probeHold, probeInputs, PROBE_STOP_KEY, probeStopReason, readProbe, resumeGap, violationGaps, writeProbe } from "./lib/probe.mjs";
import { STATUS_MAX_CALLS, readStatus, renderStatus } from "./lib/status.mjs";
import { RESUME_SCHEMA, resumeObjective, resumeText } from "./lib/resume.mjs";
import { HALT_SCHEMA, discardsText, haltCommand, haltObjective, haltText } from "./lib/stop-restart.mjs";
import { ACCEPT_MERGE_SCHEMA, acceptMerge, acceptMergeText, olderKeptRef } from "./lib/accept-merge.mjs";
import { CONTEXT_SCHEMA, contextReport, hasLocalRecords, readContext, renderContext } from "./lib/context-report.mjs";
import { DEFAULT_DAYS, DEFAULT_MAX_CALLS, PARTIAL_CODES, REPORT_SCHEMA, STOPPED_EXIT, buildReport, readReport, renderReport, reportCheck, reportModels, reportScope } from "./lib/report.mjs";
import { LastReads } from "./lib/quiet.mjs";
import { TickReads, pacedRound, quotasOf } from "./lib/tick-reads.mjs";
import { JSON_ACCEPT, ReadCache, labelScope, callPurpose, readKey, waitsNow, labeledAtIn, ownHeadPrs, githubNow, logCallsHourly, ghLoginToken, addLabels, collaboratorPermission, ensureLabel, fileIssue, ownerIssueTypes, hasMergeQueue, findPr, mergeQueueEntry, mergeQueueHeads, getIssue, getPr, getPrSettled, listComments, listIssuesByLabel, markReady, postReview, prDiff, primeSelf, primeWriters, removeLabel, repoOf, rest, upsertComment, organizationVariableNames, repositoryVariables, blockedByRelations, verifyAuthors } from "./lib/github.mjs";
import { drive } from "./lib/steps.mjs";
import { askReview } from "./lib/labels.mjs";
import { filedPlanSteps, filePlanProblems, filePlanRecord, filePlanSteps, planLabels, planShapeLines, problemLine, problemOf, relationsOf, releasePlanSteps, planLines } from "./lib/file-plan.mjs";
import { PRIORITIES, metaOf, metaProblems, SIZE_CHECK, draftNote, filedLabels, isObjective, labelsGiven, untrackedClash, waitingClash, waitingLabel, waitingProblem, parentGiven, parentNote, unlinkedNote, fileIssueSteps } from "./lib/issue-meta.mjs";
import { act, endLease } from "./lib/act.mjs";
import { dropActive } from "./lib/active.mjs";
import { stateSettings, EXIT_KINDS, LEASE_RENEW_MS, LEASE_RETRY_MS, renewEvery, aheadRefs, closesWith, exitsOf, keptAfterEdit, keptGiven, keptOf, keptTimeline, mergedPartsOf, holds as holdsLease, leaseOf, prFact, readFacts, reconcile, releaseLease, renewLease, setHolder, settle, stageHolder, stageRuns, startStage, takeLease, ownLease } from "./lib/reconcile.mjs";
import { APP_ID_VARIABLE, MODEL_DEFAULTS, PENDULUM_VERSION, UNION_LOCAL_SETTINGS, unionList, LOCAL_BOUNDS, localRoute, heldSecrets, holdSecrets, input, settingList, splitValidation, timeZoneName, localBound, localLimits, log, logTo, postedError, readFlags, resolveInputs, workflowDriftLines, workflowSettings, MACHINE_FALLBACK_SETTINGS, MACHINE_SETTINGS, MODEL_SETTINGS, ignoredLines, layerLines, machineSettings, organizationVariablesLine, settingLayers, WORKFLOW_SETTINGS } from "./lib/inputs.mjs";
import { clockText, logTime, machineZone, whenText, zoneMarker } from "./lib/clock.mjs";
import { localSecretValues, openWorkerSecrets, packShellSecrets, parseSecretValues, parseWorkerSecrets, takeShellSecrets } from "./lib/worker-secrets.mjs";
import { RELAY_SOCKET_DIR_ENV, closeWorkerRelay, dropSocketDir, handSocketDir, localRelayDir, relaySocketDir, openWorkerRelay, readSocketDirRecord } from "./lib/worker-relay.mjs";
import { RELAYED_NAMES } from "./lib/gateway-relay.mjs";
import { passMaxUsd, childBilling, runDecision, scrubbedEnv, subscriptionCredential } from "./lib/harness.mjs";
import { localCopilotRelayShim } from "./lib/relay-shim.mjs";
import { GROUP_RECORD, PAUSE_SIGNAL, STOP_SIGNALS, bootId, exec, processRecord, reapRecorded, sameProcess, whichSync, withChildPids, git as gitIn } from "./lib/proc.mjs";
import { SRT_FIX, WORKFLOW_FILE, claudeConfigPrivate, LOCAL_DOMAINS, LOCAL_CREDENTIAL, LOCAL_LABEL, pendulumDir, pendulumKeyDir, keyDirExposedBy, adoptLocal, hasLocalLabel, markLocalRoute, isSandboxHost, claudeProjectLink, claudeTranscript, codexLocalConfig, credentialPaths, writeCodexExecutor, codexStageSessions, harnessLogins, ownLoginProblems, stageLogin, copilotHomeFiles, copilotLocalSettings, copilotPrivateTmp, dropClaudeProjectLink, ensureHarnessHomes, gitDirChanged, gitIdentityKey, gitIdentityReason, gitPinFile, pinGitDir, readGitPin, harnessInstall, harnessHiddenLinks, harnessLinks, startMarkDir, stageReads, toolchainMoved, writeNestedGitScan, gitGuardScript, harnessOuterSettings, outerProbe, sandboxDroppedHosts, gatewayKeyProblem, localApp, localBaseEnv, localEnvNames, localEnvRefusedLine, localEnvFix, workerSecretSources, LOCAL_TOKEN_PERMISSIONS, NOT_FINE_GRAINED, fineGrainedToken, cloneRepo, localToken, prepareClone, tokenFile, variablesRefusedLine, committedWorkflowEnv, committedWorkflowNow, readWorkflowEnv, staleGitLocks, stageTemp, sandboxStartProblems, srtSettings, stopHold, writeBwrapSockets, workflowEnv, writeOuterBwrap, noTokenLine, saveLocalToken, repoCheckout } from "./lib/local.mjs";
import { JOB_TOKEN_LOGIN, longestSteps, stopwatch, openChildrenOf, priorityOf, stageOrder, harnessActivity, waitingText, dependenciesRefused, pooled, REVIEW_LABEL, commandText, SETUP_QUEUE_TIMEOUT_MIN, spendText, queueHungMs, acceptanceEntries, clip, decideExit, openQuestion, unprovenBlocked, planAskedOf, planDecidedOf, protectedPaths, questionCheckPrompt, reviewOfValue, selfLogin, marker, isPendulumApp, pendulumAppRead, setPendulumApp, STATE_LABELS, sameRepo } from "./lib/logic.mjs";
import { postAnswers } from "./lib/answers.mjs";
import { HANDOVER_GONE, HANDOVER_HELD, HANDOVER_WRITERS, currentPlan, exitFromOut, handoverApplied, handoverChecker, handoverOnIssue, handoverOutcome, handoverPosted, handoverState, inFiles, layHandover, readHandover, donePrs, planOf, planSync, postNote, publishPr, readOut, reviewMissed, reviewPost, writeLedger } from "./lib/handoff.mjs";
import { ENTRIES_FILE, PLAN_FILE, claimOf, faultText, partsBlock, keptLine, planExit, planIn, planRefusal, planProofsIn } from "./lib/ledger.mjs";
import { askKey, decidedEntries, proofFacts, proofQuestion, unprovable } from "./lib/proofs.mjs";
import { mergeReadyOne, applyExit, appliedExit, endStep, validateHandover, latestCommit, deadline as stageDeadline, remainingMs, servedSilent, reviewerSilent, commitAuthor, gitIdentity, queueState, queueTimeoutMin, mirrorDiff, objectiveDecisions, progressReporter, rebaseMarkers, ownReviewIds, unaddressedReviewComments } from "./lib/session.mjs";
import { checkHandover, dropTrialStores, handoverBuild, handoverLay, openOutbox, scratchHistory } from "./lib/outbox.mjs";
import { moveRecorder } from "./lib/updates.mjs";
import { HANDOVER_LABEL, HANDOVER_RISK, WORKFLOWS_DIR, addedWorkflows, handoverBranch, handoverMarker, handoverOf, patchFiles, shellQuote } from "./lib/handover.mjs";
import { firstRuns, firstRunsText, landLine, landPr, openedOut, prNumberOf } from "./lib/land.mjs";
import { handoverOrder } from "./lib/owed.mjs";
import { dropOwned, privateTmp, removeTree, writeOwn } from "./lib/fsafe.mjs";
import { MASKED_FILES, plainOnly, readMarked } from "./lib/seal.mjs";
import { BACKENDS, runHere } from "./lib/backend.mjs";
import { jsonLines, modelFamily, passBilling, refusalCause, refusalFields, unknownOf, windowFamily } from "./lib/usage.mjs";
import { referenceReader } from "./lib/uses.mjs";
import { REVIEWER_STAGE_ENV, choiceOf, reviewerOverlay } from "./lib/choice.mjs";
import { bwrapShim, claudeEnvText, localNode, localTools, stageCommands } from "./lib/copilot-runner.mjs";
import { noticeMinter, readerLacks, readerMinter } from "./lib/app-token.mjs";
import { AppReader, setAppReader } from "./lib/app-reads.mjs";
import { appIdOf, appIdSetLine, appIdWhyText, learnAppId, primePendulumApp, readLocalAppId } from "./lib/app-id.mjs";
import { declaredQuestion, planNeeds as planNeedsOf } from "./lib/one-repo.mjs";
import { judgedAnswers, openPlanAnswerCheck } from "./lib/plan-answer.mjs";
import { localDatabaseChecks, noticeAppCheck, pluginVersionCheck, srtCheck, srtVersion } from "./doctor.mjs";
import { RELEASES_URL, checkoutProblem, markInUse, pinDecision, releaseCheckout, runningPendulum, runningName, startProblem } from "./lib/release.mjs";
import { SKIP_SMUDGE_ENV, lfsPinEnv } from "./lib/lfs.mjs";
import { EDITED_REASON, authorGate, foundationTrusted, labelsVouched, objectiveInputs, planStateNow, recordText, settled, startTime, trustedIssue } from "./lib/objective-trust.mjs";
import { openEditCheck } from "./lib/edit-check.mjs";
import { openCommentCheck } from "./lib/comment-check.mjs";
import { settleLabels } from "./lib/objective-labels.mjs";
import { DRAFT_LABEL, blockersOn, draftActivationHold, goTrust, heldText, isDraft, labelTrust, readDraftActivationHold, stopCause, withBlockers } from "./lib/stop.mjs";
import { CPU_WINDOW_MS, STALL, addUse, cpuFits, cpuRoom, cpuWindow, freeOwnSlots, groupMemory, groupPressure, loopCap, machineBudget, machineEnv, machineLimits, machineRoom, noteUrgent, onlyNames, paceOpens, placesBeside, readPressure, readStall, saveCpu, slotHolders, slotsDir, stageToPause, stallStep, stallText, takeSlot, takenSince, stageTakes, stageUse, tally, treeUse, urgentElsewhere, working } from "./lib/machine.mjs";
import { MEMORY_LIMIT, scopeProblem } from "./lib/stage-memory.mjs";
import { STAGE_EXIT, STAGE_FORMAT, STAGE_IDLE, STAGE_RECORD, STAGE_WAIT, liveStage, stageReadsApp, usageDirs, hostAfterFailedLaunch, launchStage, stageExitOf, writeWhole } from "./stage-host.mjs";
import { lapseFacts, lapseInput, openLapseCheck } from "./lib/lapse-check.mjs";
import { flushDecisionSpend } from "./lib/decision-spend.mjs";
import { THIRD_PARTY_POLL_MS, waitOf, waitState } from "./lib/third-party-review.mjs";
import { baseWaitFor, baseWaitRecord } from "./lib/base-wait.mjs";
import { timelineOf } from "./lib/relaunch.mjs";
import { AUTO_ACCOUNT_ENV, HARNESS_NAMES, STAGE_AUTO_ENV, accountEnv, accountLabels, accountPin, accountReason, accountToken, autoAccountSetting, chooseAccount, defaultAccount, harnessAccounts, implicitAccount, loadAccounts, pinLabelText, pinnedAccount, sandboxRoots, validAccountName } from "./lib/accounts.mjs";
import { inheritSourceAttempt, lastStage } from "./lib/continue.mjs";
import { PROBE_EVERY_MS, accountHolds, holdsDir, windowOf } from "./lib/holds.mjs";
import { personHolds, releaseRouteHold } from "./lib/route-holds.mjs";
import { WAIT_KINDS, WAIT_POLL_MS, WAIT_TIMEOUT_EXIT, jsonLine, parseCursor, parseKinds, waitQueue } from "./lib/wait.mjs";
import { HOSTED_LABEL } from "./lib/adapters/decider.mjs";

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
const onPath = (bin) => whichSync(bin) !== null;
/** An account's key in the readiness checks (Local.harnessReady, Local.accountReady): its harness, name and login. */
const readyKey = (a) => `${a.harness}:${a.name}:${a.home || a.tokenFile || ""}`;
/** How long automatic account choice passes over an account whose harness checks failed before it checks it again. */

/** A finished stage's dollars from its result.json (session.mjs writeUsage): the known figure, its runs of unknown cost and how they are billed. */
export const stageSpendOf = (result) => ({ usd: result?.usd ?? null, usdUnknown: Number.isInteger(result?.usdUnknown) ? result.usdUnknown : 0, usdByBilling: result?.usdByBilling ?? null });

/** A stage's exit record (result.json in its usage directory), or null when it wrote none. */
function stageResult(usageDir) {
  try {
    return JSON.parse(readFileSync(join(usageDir, "result.json"), "utf8"));
  } catch {
    return null;
  }
}

/** The serve log's words on a finished stage (`r`: its exit, code and stageSpendOf): "delivered, $1.20 API-equivalent at list prices, on the subscription". */
export const stageEndText = (r) => `${r.exit ?? `no exit record (code ${r.code})`}${r.usd != null || r.usdUnknown ? `, ${spendText({ usd: r.usd, unknown: r.usdUnknown ?? 0, byBilling: r.usdByBilling })}` : ""}`;

export const UNREADY_RETRY_MS = 10 * 60_000;
/**
 * The models a `stage` runs (objective-trust.mjs objectiveInputs' inputs), whose quota windows automatic choice weighs
 * (usage.mjs quotaWindowApplies): a work stage's worker and sub-agent models; a review stage's reviewer and, for its fix
 * passes, the worker's. A reviewer on its own harness (#1050) runs on another account: the work harness's reviewer model
 * (its decision calls') stands in for it.
 */
export const stageModels = (inputs, stage) => (stage === "review" ? [inputs?.reviewerHarness && inputs.reviewerHarness !== inputs.harness ? inputs.workReviewerModel : inputs?.reviewerModel, inputs?.model] : [inputs?.model, inputs?.subagentModel]).map((m) => m || null);

/** How long an account automatic choice picked counts as just started in this loop before its stage's start is recorded. */
const PICK_MS = 60_000;
/** How long a refused variables read (403, 404) stands before it is asked again with the same token (#1020). */
const VARIABLES_REFUSED_MS = 60 * 60_000;
/** Whether readVariables keeps a refusal without asking: the same token, refused less than VARIABLES_REFUSED_MS ago. */
export const variablesHeld = ({ refused, refusedWith, refusedAt, token, now }) => !!refused && refusedWith === token && now - refusedAt < VARIABLES_REFUSED_MS;
/** An account in a hold's log line and reason: the harness alone for the one named after it (none declared). */
const limitName = (harness, account) => (account === harness ? harness : `${harness} account ${account}`);
/** A reviewer on another harness has its own hold. Account labels always pin the work. */
const reviewerPause = (reviewer, hold) => ({ account: reviewer.account.name, hold, reviewerLimit: true, pinned: false, pin: null });

/**
 * The pause notice's text (Local.pauseNotice, #265): the account a usage limit paused the Objective on (`account`, its
 * name; the harness's own name with none declared), its reset (`reset`, ms) and window (`window`, as the harness named
 * it, or null), and `free`, the names of the harness's other accounts free now, each with its label. `note`: a line
 * about the issue's account labels. `auto`: automatic account choice is on (#266), so the loop moves the Objective to a
 * free account itself. `guessed`: `reset` is the end of a no-reset limit's guess (holds.mjs spent), an estimate, never
 * called a reset: the account's own (#332), or, with none free, the first of every held account's to end. Account names
 * only: no path, no login, no @mention.
 */
export function pauseNoticeBody({ stage = "work", harness, account, reset, window = null, free = [], note = null, auto = false, guessed = false, reviewerLimit = false }) {
  const h = HARNESS_NAMES[harness] || harness;
  const who = account === harness ? `${h} (this machine's one ${h} login)` : `${h} account \`${account}\``;
  // The window as the harness named it, only in its own form: harness output never reaches the issue as it is.
  const named = windowOf(window);
  const windowText = named ? ` (window \`${named}\`)` : " (its window was not reported)";
  if (reviewerLimit) {
    const until = guessed ? `with no reset reported and is passed over until about ${whenText(reset)}` : `and resets at ${whenText(reset)}`;
    const resume = auto ? (free.length ? "at its next tick on a free account" : `when a ${h} account comes free`) : "after the reset";
    return [`Pendulum: the ${stage} stage paused. The reviewer's ${who} reached its usage limit${windowText} ${until}. Pendulum resumes this stage ${resume}.`, ...(note ? ["", note] : [])].join("\n");
  }
  const moves = auto
    ? free.length
      ? `Free now: ${free.map((n) => `\`${n}\``).join(", ")}. This machine chooses accounts by itself, so \`pendulum serve\` here resumes this Objective on a free one at its next tick, with no label; a \`pendulum:account:<name>\` label still pins it to one account.`
      : `No other ${h} account on this machine is free now. This machine chooses accounts by itself, so \`pendulum serve\` here resumes this Objective on the first ${h} account that comes free.`
    : free.length
      ? `Free now: ${free.map((n) => `\`${n}\` (apply \`pendulum:account:${n}\`)`).join(", ")}. Applying one moves this Objective to that account: \`pendulum serve\` on this machine starts its stage there at once, and every later stage runs there while the label stays.`
      : `No other ${h} account on this machine is free now.`;
  const head = guessed
    ? free.length
      ? `Pendulum: the ${stage} stage paused on a usage limit. ${who} reached its limit with no reset reported, and is passed over until about ${whenText(reset)}, an estimate.`
      : `Pendulum: the ${stage} stage paused on a usage limit. Every ${h} account on this machine is held; ${who} reached its limit with no reset reported, and is passed over until about ${whenText(reset)}, an estimate. Pendulum resumes this Objective on this machine then, or sooner on an account that comes free.`
    : `Pendulum: the ${stage} stage paused on a usage limit. ${who} reached it${windowText}, which resets at ${whenText(reset)}; Pendulum resumes this Objective on this machine after then.`;
  return [head, "", moves, ...(note ? ["", note] : [])].join("\n");
}

/**
 * How often a loop writes again the lease of an Objective it holds paused (Local.beatPaused): well inside the dispatcher's
 * bound for a lease gone quiet (claim_pause_hours, at least two hours), at one write an hour (the API quota is shared).
 */
export const PAUSED_BEAT_MS = 60 * 60_000;

/**
 * Whether a paused Objective's lease (`lease`, reconcile.mjs leaseOf: `renewed` is GitHub's update time) is written at
 * `now` (beatPaused): at once while it still reads as a running stage's, then once that is `everyMs` old.
 */
export const beatDue = (lease, now, everyMs = PAUSED_BEAT_MS) => stageRuns(lease) || (!!lease?.renewed && now - lease.renewed >= everyMs);

/** How often `run --wait` asks whether a stage paused on an outage may resume (waitPaused): serve's default tick. */
export const RESUME_POLL_MS = 30_000;

/**
 * `pendulum run`'s exit status when its Objective is left paused, resumable (runToEnd): EX_TEMPFAIL of sysexits.h, a
 * temporary failure to retry. 0 is delivered (merged, with --wait), 1 any other end.
 */
export const PAUSED_EXIT = 75;

/** A word of a command line as a shell reads it back: as it is, or quoted when it holds anything else. */
const shellWord = (w) => (/^[\w./:@%+=,-]+$/.test(String(w)) ? String(w) : shellQuote(w));

/** The `--repo` and `--checkout` a command was given, as the resume command repeats them (Local.toEnd). */
const whereFlags = (flags, local) => [flags.repo ? ` --repo ${shellWord(flags.repo)}` : "", flags.checkout ? ` --checkout ${shellWord(local.dev)}` : ""].join("");

/** `pendulum run`'s and `pendulum review`'s exit status for the end `r` (Local.toEnd). */
export const runExit = (r) => (r?.exit === "delivered" ? 0 : r?.exit === "paused" ? PAUSED_EXIT : 1);

/**
 * Local.followMerge as steps (steps.mjs): how long it follows, `inputs` the resolved inputs, `now` the loop's clock and
 * `stopping` whether the loop stops. What is done to the PR at each poll is not decided here: `{read: "merge", queue,
 * hungMs, queueTimeout}` is one pass on the Objective (Local.mergePass: reconcile.mjs, act.mjs), whose answer says
 * what happened. Steps: `{read: "has-queue"}` and `{read: "queue-timeout"}` (once, at the start), then each poll that
 * pass and `{write: "flush"}` (the decisions spend), or with auto_merge off `{read: "entry"}` (the PR's queue entry);
 * `{run: "review"}` (the review stage, waiting), `{run: "send-back"}` (the worker's rebase); `{read: "pr"}` (the PR
 * now); `{read: "queue-heads", base}` while it waits for the queue ahead; `{wait: ms}` (the poll's pause), and at a
 * bound `{read: "pending-line"}` (Local.pendingMergeLine). Returns followMerge's answer.
 */
/** How often a merge follow reads its PR between passes (followSteps, #910): a conditional read, free when unchanged. */
export const FOLLOW_QUICK_MS = 15_000;

export function* followSteps({ issue, prNumber, pollMs = 60_000, inputs, now = Date.now, stopping = () => false }) {
  let queue;
  try {
    queue = yield { read: "has-queue" };
  } catch {
    queue = true;
  }
  // The queue's check timeout and the hung-check bound from it, read once for this follow rather than every poll; with
  // no Actions token here (the local App has no Actions permission), the merge pass judges a queue check by that time
  // bound only (session.mjs hangsOn).
  const queueTimeout = queue ? yield { read: "queue-timeout" } : null;
  const hungMs = queueHungMs(queueTimeout);
  const minutes = (ms) => Math.round(ms / 60_000);
  const timeoutText = queueTimeout ? `the merge queue's ${queueTimeout}-min check timeout` : `setup's default ${SETUP_QUEUE_TIMEOUT_MIN}-min check timeout`;
  // How long the PR may stay in the queue with no change of its entry, or wait for a queue ahead of it that does not
  // change: the queue's check timeout plus the hung bound, past which the queue itself would have dropped its head.
  const stillMs = { queue: (queueTimeout || SETUP_QUEUE_TIMEOUT_MIN) * 60_000 + hungMs };
  stillMs.wait = stillMs.queue;
  const inQueue = (entry) => {
    if (entry === "queued") return { kind: "queue", key: "queued", desc: "just enqueued", text: "put in the merge queue" };
    const desc = entry ? [entry.state, entry.position && `position ${entry.position}`, entry.head && `merge_group commit ${entry.head.slice(0, 7)}`].filter(Boolean).join(", ") : "unread";
    return { kind: "queue", key: entry ? `${entry.state}:${entry.position}:${entry.head}` : "unread", desc, text: `in the merge queue (entry ${desc})` };
  };
  // When this wait outside the merge queue began (null while the PR is in it, or waits for the queue ahead), and
  // since when the PR has been in the queue (or waited for it) with nothing changed.
  let outSince = now();
  let still = null;
  let said = null;
  let pending = "";
  let stop = null;
  while (!stopping()) {
    let phase;
    if (inputs.autoMerge) {
      // One pass on the Objective, as the dispatcher's and a review stage's end (act.mjs): its facts read, reconciled,
      // and the action done under the lease this loop holds: the merge, a behind branch updated by GitHub (#744), a
      // rebase asked for, a Block. `m` is that pass's answer; `how`, what the merge call said.
      let m = {};
      try {
        m = (yield { read: "merge", queue, hungMs, queueTimeout }) ?? {};
      } catch (e) {
        log(`#${issue} merge: ${e.message.slice(0, 160)}`);
      }
      const { how = null, report = {} } = m;
      yield { write: "flush" };
      // Merged and followed: the next part queued, the split's cap Blocked, or the Objective finished.
      if (m.action === "next part") {
        log(`#${issue}: PR #${prNumber} merged; the next part is queued`);
        return "next";
      }
      if (m.action === "finish") {
        log(`#${issue}: PR #${prNumber} merged; Done`);
        return true;
      }
      // A Block or the merge pass's Question on the PR (act.mjs "ask"), applied by the pass: only a person takes it on.
      if (m.applied) return false;
      if (how === "stopped" || m.action === "hold") {
        log(`#${issue}: ${m.action === "hold" ? `held, ${m.why}` : "the Objective was stopped"}; PR #${prNumber} is not merged`);
        return false;
      }
      if (how === "held") {
        log(`#${issue}: ${report.reason ?? `PR #${prNumber} is held for a maintainer`}`);
        return false;
      }
      // A red default branch holds it (#1242): serve's tick enqueues it once the red issue closes.
      if (how === "red-wait") {
        log(`#${issue}: ${report.reason}`);
        return false;
      }
      if (startStage(m) === "review") {
        const r = yield { run: "review" };
        return r.exit === "paused" ? r : r.next ? "next" : r.exit === "delivered";
      }
      if (m.sentBack) {
        const sent = yield { run: "send-back" };
        if (sent !== "retry") return sent;
      }
      if (m.updated) log(`#${issue}: PR #${prNumber} was behind; branch updated by GitHub`);
      // A thread a person started holds the merge (#752): the follow waits for that person within the out-of-queue bound.
      // The merge order holds it (overlap.mjs orderSteps): a sibling's PR ahead of it still moves. The follow keeps
      // going while it does, with no bound of its own: the wait ends on the sibling's merge, Block, Question, Draft or
      // close, and the next pass then merges it, updates it or sends it back.
      const order = how === "order-wait" ? report.order : m.held;
      if (order) phase = { kind: "order", key: `${order.on}:${order.why}`, desc: `#${order.on}`, text: how === "order-wait" ? report.reason : m.why };
      else if (how === "person-threads") phase = { kind: "person", text: report.reason };
      else if (how === "queue-wait") phase = { kind: "wait", text: "out of the merge queue, waiting for the queue ahead of it to move" };
      else if (how === "queued" || how === "in-queue") phase = inQueue(how === "queued" ? "queued" : report.entry);
      else {
        const checks = report.checks;
        pending = checks ? `its required checks on ${checks.sha.slice(0, 7)} (${[...checks.pending.map((n) => `${n} running`), ...checks.missing.map((n) => `${n} not reported`)].join(", ")})` : `the merge pass (${how ?? "unread"})`;
        phase = { kind: "out", text: `${queue ? "out of the merge queue, " : ""}waiting on ${pending}` };
      }
    } else {
      // auto_merge off: a person merges it or puts it in the queue; one read of its queue entry tells which.
      let entry = null;
      if (queue) {
        try {
          entry = yield { read: "entry" };
        } catch {
          entry = null;
        }
      }
      phase = entry ? inQueue(entry) : { kind: "out", text: `waiting for a person to merge it${queue ? " or put it in the merge queue" : ""} (auto_merge is off)` };
    }
    if (phase.text !== said) log(`#${issue}: following PR #${prNumber}: ${(said = phase.text)}`);
    let pr;
    try {
      pr = yield { read: "pr" };
    } catch {
      pr = null;
    }
    if (pr?.merged_at) {
      // Merged by a person or the queue since the pass above: its merge is followed now, the same way.
      let m = {};
      try {
        m = (yield { read: "merge", queue, hungMs, queueTimeout }) ?? {};
      } catch (e) {
        log(`#${issue}: PR #${prNumber} merged; its merge is followed by the next tick (${String(e?.message || e).slice(0, 120)})`);
      }
      log(`#${issue}: PR #${prNumber} merged; ${m.action === "next part" ? "the next part is queued" : m.applied ? `split into ${inputs.maxParts} PRs with work left: Blocked` : "Done"}`);
      return m.action === "next part" ? "next" : true;
    }
    if (pr?.state === "closed") {
      log(`#${issue}: PR #${prNumber} closed without a merge`);
      return false;
    }
    if (phase.kind === "wait") {
      // The queue ahead of it as it stands (session.mjs queueState): any change there is progress for this wait.
      let ahead = null;
      if (pr) {
        try {
          ahead = yield { read: "queue-heads", base: pr.base?.ref || "main" };
        } catch {
          ahead = null;
        }
      }
      const entries = ahead?.entries.filter((e) => e.pr !== prNumber) ?? [];
      phase.key = ahead ? queueState({ base: ahead.base, entries }) : "unread";
      phase.desc = ahead ? (entries.length ? entries.map((e) => `#${e.pr}`).join(", ") : "empty") : "unread";
    }
    if (phase.kind === "out" || phase.kind === "person") {
      still = null;
      outSince ??= now();
    } else {
      outSince = null;
      if (still?.key !== phase.key) still = { kind: phase.kind, key: phase.key, since: now() };
      still.desc = phase.desc;
    }
    if (outSince !== null && now() - outSince >= hungMs) {
      stop = phase.kind === "person"
        ? ` after ${minutes(hungMs)} min waiting for a person to resolve a review thread they started (${phase.text})`
        : inputs.autoMerge
        ? ` after ${minutes(hungMs)} min ${queue ? "out of the merge queue" : "waiting for its merge"}, the bound for a hung required check (from ${timeoutText}); still pending: ${pending}`
        : ` after ${minutes(hungMs)} min with no person merging it${queue ? " or putting it in the merge queue" : ""} (auto_merge is off)`;
      break;
    }
    if (still && still.kind !== "order" && now() - still.since >= stillMs[still.kind]) {
      stop =
        still.kind === "queue"
          ? `: its merge queue entry (${still.desc}) made no progress in ${minutes(stillMs.queue)} min, past ${timeoutText} plus the bound for a hung required check (${minutes(hungMs)} min)`
          : ` after ${minutes(stillMs.wait)} min waiting for the merge queue ahead of it (${still.desc}), which did not change, past ${timeoutText} plus the bound for a hung required check (${minutes(hungMs)} min)`;
      break;
    }
    // The poll's pause (#910): the PR read again every FOLLOW_QUICK_MS, conditionally (an unchanged PR answers 304,
    // which the rate limit does not count); the next pass runs as soon as the PR changed (merged, a label, a push, a
    // comment), else after `pollMs` as before, so no more passes run than before.
    // The baseline is the PR as read after this pass, so a change before the first quick read wakes it too.
    const until = now() + pollMs;
    const prKey = (p) => (p ? `${p.updated_at}|${p.state}|${p.head?.sha}` : null);
    let mark = prKey(pr);
    while (!stopping()) {
      yield { wait: Math.max(1, Math.min(FOLLOW_QUICK_MS, until - now())) };
      if (now() >= until) break;
      let pr;
      try {
        pr = yield { read: "pr-quick" };
      } catch {
        pr = null;
      }
      const seen = prKey(pr);
      if (mark && seen && seen !== mark) break;
      mark = seen ?? mark;
    }
  }
  if (stopping()) return false;
  log(`#${issue}: stopped following PR #${prNumber}${stop}`);
  log((yield { read: "pending-line" }) || `#${issue}: PR #${prNumber} is merged or closed`);
  return false;
}


/** The line for an Objective with more than one account label (#265): it moves nowhere and waits. */
const twoPinsLine = (labels) => `${labels.map(pinLabelText).join(", ")}: more than one account label moves nothing, so the Objective waits, on no account, until one is left`;

/** What a Blocked notice tells a person to do about an account label this machine cannot act on (#265). */
const PIN_FIX = "Apply one `pendulum:account:<name>` naming an account of this Objective's harness that this machine declares (~/.config/pendulum/accounts.json; doctor.mjs --local lists them), as a person who can push, or remove the label to run on the harness's default account; then resume.";
/** Whether a stage's result.json shows a pass its provider served (output or credits), with no usage limit ending it. */
/** A usage limit or quota that Blocked it with no reset reported (`limitRefused`) is a refusal too, never a served pass. */
const servedPass = (r) => !r.usageLimit && !r.limitRefused && [r.tokens?.output, r.aiCredits, r.premiumRequests].some((v) => Number(v) > 0);
/**
 * servedPass for a stage's own account (`harness`, the work's): with a reviewer on its own harness (#1077, the record's
 * `reviewer`), its served passes past the reviewer's, and no usage limit of the work's harness ended or Blocked it.
 */
const workServed = (r, harness) => (r.reviewer ? Number(r.servedPasses) - (Number(r.reviewer.servedPasses) || 0) > 0 && !harnessLimited(r, harness) : servedPass(r));
const harnessLimited = (r, harness) => [r.usageLimit, r.limitRefused].some((x) => x && (x.harness ?? harness) === harness);
/**
 * Whether a probe's record (harness.mjs runDecision) shows an answer its provider served: the harness exited clean
 * with a result of its own (Claude Code's `result` event, read as `subtype`: a stream with none takes its last line
 * for one), not ended by Pendulum, and with output or credits (servedPass: a synthetic result reports none).
 */
const probeServed = (rec) => !!rec && rec.ok === true && !rec.noRun && !rec.timedOut && !rec.stopped && rec.exitCode === 0 && (rec.harness !== "claude" || rec.subtype === "success") && servedPass(rec);
/** A pinned release serve could not fetch or start is tried again after this long (followPin). */
export const PIN_RETRY_MS = 10 * 60_000;
const takingPin = (r) => r?.state === "fetching" || r?.state === "ready";
/**
 * A stage in flight here (serve's slots: `{issue, stage, pr, kind, sendBack}`) by its kind: a send-back's work stage is
 * a rebase, with which send-back of the rebase_limit window it is (dispatch.mjs `sendBacks`).
 */
export function flightName(h) {
  const name = (h.kind === "rebase" ? `rebase stage${h.sendBack ? ` (send-back ${h.sendBack.n} of ${h.sendBack.limit} in 24 h)` : ""}` : `${h.stage === "resume" ? "resumed" : h.stage} stage`);
  return h.wait ? `${name}, ${h.wait}` : name;
}

function stageWait(dir) {
  try {
    const wait = JSON.parse(readFileSync(join(dir, STAGE_WAIT), "utf8"));
    const what = wait.quota === CONTENT ? "waiting to post" : githubWaitText(wait);
    return `${what} since ${whenText(wait.since)}`;
  } catch {
    return null;
  }
}
/**
 * What serve's own process does at a tick about a new pinned release (followPin, #1125): "switch" (start again on it now)
 * once it is fetched (`ready`) and every stage in flight here (`running`, by Objective) runs in its own process
 * (`inStage`: its host started, its end not yet seen), which the next process takes up; "wait" while one is being set
 * up or wound up here, or while serve's own work runs (`busy`: a sandbox probe, an account probe), which no process
 * after it would finish (no new stage starts meanwhile); "none" with no release ready.
 */
export function switchStep({ ready, running = [], inStage = new Set(), busy = false }) {
  if (!ready) return "none";
  return !busy && [...running].every((n) => inStage.has(n)) ? "switch" : "wait";
}
/** The stages in flight here that hold serve's switch (switchStep's "wait"), named for the log: being set up or wound up. */
const holdersText = (held) => held.map((h) => `#${h.issue}'s ${flightName(h)}${h.pr ? ` (PR #${h.pr})` : ""}, in flight since ${whenText(h.since)}`).join("; ");
/**
 * The env name a serve that starts again on a new release (restartOn) hands its loop's lease holder on in: the same
 * loop in the same process, so the leases its stages run under, and their processes, stay its own (inheritedHolder).
 */
const HOLDER_ENV = "PENDULUM_SERVE_HOLDER";
const HANDED_HOLDER = process.env[HOLDER_ENV] || "";
delete process.env[HOLDER_ENV];
/** The loop holder this process was handed by its own earlier image (restartOn), when it names this machine and process; else null. */
export function inheritedHolder(handed = HANDED_HOLDER, { id = machineIdentity(), pid = process.pid } = {}) {
  if (!handed || !sameMachineHolder(handed, id)) return null;
  const [, p, nonce, , boot = ""] = String(handed).split(":");
  return Number(p) === pid && !!nonce && boot === id.boot ? handed : null;
}
/**
 * The env name a serve that starts again on a new release hands its passed token check on in (tokenMark): the same loop
 * in the same process, which checks its token once however long it runs, so a switch sends none of its probes again.
 */
const CHECKED_ENV = "PENDULUM_SERVE_CHECKED";
const HANDED_CHECK = process.env[CHECKED_ENV] || "";
delete process.env[CHECKED_ENV];
/**
 * A token check's mark: this repository and this token, as a digest that gives neither away. A release that checks more
 * (tokenCheckSteps) changes the text digested here, so a loop that switches to it is checked again.
 */
export const tokenMark = (repoFull, token) => createHash("sha256").update(`${repoFull.toLowerCase()} ${token}`).digest("hex");
/** Whether the check of `token` was passed by this loop's own earlier image: its mark, handed with the loop's own holder. */
export const checkedBefore = (repoFull, token, { mark = HANDED_CHECK, holder = inheritedHolder() } = {}) => !!holder && !!mark && mark === tokenMark(repoFull, token);
/** The env name that tells a serve started again on a new release where it came from, for a failure at its start (main). */
const SWITCHED_FROM_ENV = "PENDULUM_SERVE_SWITCHED_FROM";
const SWITCHED_FROM = process.env[SWITCHED_FROM_ENV] || "";
delete process.env[SWITCHED_FROM_ENV];
/** The first wait before the start's read of the repository's variables is tried again (Local.startVariables). */
export const START_VARIABLES_MS = 15_000;
/**
 * The start's next move after its `attempt`-th failed read of the repository's variables (0 at the first;
 * Local.startVariables), failing closed: `run` (`serve` false) stops after three failed reads, with `stop` its error;
 * otherwise `waitMs` (from `baseMs`, doubling to five minutes) and the `line` to say, if any. A refused token (401) never
 * falls back to the workflow's values: it is named with where to replace it (`source`) every third wait, so the log shows
 * it; any other failure is said at the first wait.
 */
export function startVariablesStep({ attempt, error, serve = false, source, baseMs = START_VARIABLES_MS }) {
  if (!serve && attempt >= 2) return { stop: `reading the repository's variables failed 3 times (${String(error?.message || error).slice(0, 160)}); nothing was started, run it again` };
  let line = null;
  if (error?.status === 401) {
    if (attempt % 3 === 0) line = `the local token was refused (401): replace it in ${source}; no stage starts until a read gets through`;
  } else if (attempt === 0) line = serve ? "serve starts no stage until it reads the repository's variables, or GitHub says the token may not" : "trying again before anything starts";
  return { waitMs: Math.min((baseMs ?? START_VARIABLES_MS) * 2 ** attempt, 5 * 60_000), line };
}
/** How long a local command waits on a read of Pendulum's App id, with no rate-limit wait. */
export const APP_ID_READ_MS = 15_000;
/** How many times backfillMark tries to write the mark of a pendulum:local label this process put on. */
const MARK_TRIES = 5;
/** Whether backfillMark is done with a mark after its `tried`-th try (`r`, markLocalRoute's): written or there, a person's label, or MARK_TRIES tries. */
export const markOver = (r, tried) => !!(r.marked || r.person || tried >= MARK_TRIES);
/** How often a running serve fetches the default branch's workflow (refreshSettings); every tick uses the last read. */
export const SETTINGS_EVERY_MS = 3 * 60_000;

/** The harnesses this process has said run without the outer sandbox. */
const OUTER_SAID = new Set();
/** The reasons Codex's executor did not start that this process has said (stageEnv, #1524). */
const EXECUTOR_SAID = new Set();
/** Each harness's PENDULUM_LOCAL_DOMAINS entries already said to be left out of its sandbox (stageEnv): once per distinct list. */
const DROPPED_SAID = new Set();
/** The repository's command words already named as not visible to the harness's commands (stageEnv, #371): once per loop. */
const TOOLS_SAID = new Set();
/** machine.json `read` entries, and toolchain folders kept from Copilot, already named as not opened: each said once per loop. */
const READS_SAID = new Set();
/** After a failed start, this loop holds the Objective this long, doubling per failure up to the cap (Local.unstart). */
export const START_BACKOFF_MS = 5 * 60_000;
export const START_BACKOFF_MAX_MS = 60 * 60_000;
/** The failed starts in a row of one Objective on one loop that Block it, with the error, rather than un-mark it again. */
export const START_FAILURES_BLOCK = 3;
/** The free disk space a machine hold on a full disk waits for before new starts resume (Local.machineProbe). */
export const START_DISK_FLOOR = 2 * 1024 ** 3;
/** A failed start's hold (unstart) after `count` failed starts in a row: START_BACKOFF_MS, doubling per failure up to START_BACKOFF_MAX_MS. */
export const startBackoffMs = (count) => Math.min(START_BACKOFF_MS * 2 ** (Math.max(count, 1) - 1), START_BACKOFF_MAX_MS);
/** A failed start's count in a row (unstart): the earlier count (`prev`), plus this one unless a machine hold charges it to the machine (`machine`). */
export const startCount = (prev, machine) => prev + (machine ? 0 : 1);
/** Whether who holds a failed start's lease is unknown (unstart): its lease could not be read, or was another loop's. */
export const holderUnknown = (e) => e.startFailed === "lease-read" || !!e.othersLease;
/**
 * What unstart does with a failed start, its Objective read just now (`running`: still labelled Running), its `count`
 * in a row (startCount) and whether its holder is `unknown`: "forget" (no longer Running: a person moved it, nothing to
 * undo), "block" (START_FAILURES_BLOCK in a row), "recheck" (who holds it is unknown: it stays as it is, its lease read
 * again after the backoff), else "requeue" (back to Queued).
 */
export function unstartStep({ running, count, unknown }) {
  if (!running) return "forget";
  if (count >= START_FAILURES_BLOCK) return "block";
  return unknown ? "recheck" : "requeue";
}
/** A failed start's Block (unstart): its count, step, code and error (postedError's, `error`). */
export const startBlockReason = (count, e, error) => `could not start on this machine ${count} times in a row (${e.startFailed}${e.code ? `, ${e.code}` : ""}): ${error}. Fix the machine (disk space, the sandbox, the harness login), then resume.`;

/**
 * Whether a stage that lapsed (ended with no exit record) is resumed (Local.lapse), from the lapse check's `verdict`
 * (null for none), this lapse's `count` in a row and PENDULUM_LOCAL_LAPSE_MAX (`max`): never after same_again, up to
 * `max` lapses in a row after transient, and once with no verdict.
 */
export const lapseResumes = ({ verdict, count, max }) => (verdict === "same_again" ? false : verdict === "transient" ? count < max : count < 2);
/** What ended a stage that lapsed (Local.lapse): its exit code or signal, Pendulum's set-up of it failing, or the loop itself throwing (`error`). */
export const lapseSaid = ({ stage, result, failure }, error) => (!failure ? `the ${stage} stage ended with no exit record (${result?.signal ? `signal ${result.signal}` : `exit code ${result?.code ?? "none"}`})` : failure.stageSetup ? `Pendulum's set-up of the ${stage} stage failed (${error})` : `Pendulum's local loop threw (${error})`);
/** The lapse check's verdict as a lapse's line names it, after the model it asked; "" with no verdict. */
export const lapseJudged = (verdict, model) => (verdict ? `; the lapse check (${model ?? HOSTED_LABEL}) judged it ${verdict === "same_again" ? "likely to end the same way again" : "transient"}` : "");
/** A lapse's Block (Local.lapse): what ended the stage (postedError's), the lapses in a row, the verdict (`judged`) and its log on this machine, with the home folder as ~. */
export function lapseReason({ stage, result, failure, count, judged }) {
  const times = count === 1 ? "" : count === 2 ? " twice in a row" : ` ${count} times in a row`;
  return `${lapseSaid({ stage, result, failure }, postedError(failure))}${times} on this machine${judged}${result?.log ? `; its log on this machine: ${result.log}` : ""}`.replaceAll(homedir(), "~");
}

/**
 * Whether an Objective this loop holds paused on an outage (`off`, its outagePaused record) is due to resume at `now`,
 * as serve's tick decides it (pausedHere) and `run --wait` in place (waitPaused). Paused on GitHub's spent rate limit:
 * once its reset has passed, with no probe (GitHub answers while the limit is spent). Paused on GitHub's 5xx or a
 * provider's busy answer: after its doubling wait (serverWait), not on a probe, which answers while one endpoint fails.
 * Paused on a failure its host answered a probe after (`answered`): after its own doubling wait (answeredWait), then
 * once the host answers a probe; at once past its count (answeredOut), so resume Blocks it. Paused on this machine's
 * network: once the host it could not reach answers a probe (`probe`, network.mjs probe: null when it answers). Each of
 * the last three at once past OUTAGE.blockMs, so resume Blocks it (a provider unreachable while GitHub answers would
 * otherwise stay Running with no notice).
 */
export async function outageDue(off, now, probe = probeHost) {
  if (Number.isFinite(off.reset)) return now >= off.reset;
  if (serverDown(off.code) && off.server) return now - off.since >= OUTAGE.blockMs || now >= off.server.at + serverWait(off.server.pauses);
  if (answeredOut(off) || now - off.since >= OUTAGE.blockMs) return true;
  if (off.answered && now < off.answered.at + answeredWait(off.answered.pauses)) return false;
  return !off.origin || (await probe(off.origin)) === null;
}

/**
 * The wait before resuming the `pauses`th pause in a row on a failure its host answered a probe after (answeredOut):
 * 2, 4, 8… minutes, the 5xx path's doubling (serverWait) a step on, so a network that comes and goes for minutes, which
 * the host answering a probe between does not rule out, has passed before the count runs out.
 */
export const answeredWait = (pauses) => serverWait(pauses + 1);

/** Whether a pause (`off`) is one on a host, which an outage's bound Blocks: never one on a usage limit, on account labels or for memory. */
const onHost = (off) => !!off && !off.harness && !off.pinWait && !off.memory;
/** Whether resume asks GitHub's status page about a pause (`off`) at `now`: only GitHub's own 5xx, within OUTAGE.blockMs. */
export const asksStatusPage = (off, now) => onHost(off) && serverDown(off.code) && !!off.server && isGithubOrigin(off.origin) && now - off.since < OUTAGE.blockMs;
/** Whether resume Blocks a pause (`off`) at `now`: one on a host, at its status page's verdict (`own`, serverVerdictOf's block) or past OUTAGE.blockMs from its first loss. */
export const outageBlocks = (off, now, own) => onHost(off) && (!!own || now - off.since >= OUTAGE.blockMs);

/**
 * Whether a pause (`off`) on one request that failed while its host answered a probe (`off.answered`, outagePaused: a
 * cut connection, a git transfer with no final answer, #1338) comes after its count's last wait: past `max`
 * (PENDULUM_LOCAL_LAPSE_MAX when it paused) in a row, each resumed after its doubling wait (answeredWait), no stage
 * getting past it between. With the host answering, a failure that stands (a full disk, a token git refuses) cannot be
 * told from a network that comes and goes for that long, so resume Blocks it on the failure itself (outageBlock
 * `repeated`) rather than resuming it into the same failure until OUTAGE.blockMs. A pause on a host that did not answer
 * has no such count.
 */
export const answeredOut = (off) => onHost(off) && !!off.answered && off.answered.pauses > off.answered.max;

/**
 * The Block of a pause on an outage (resume, once outageBlocks or answeredOut): the same failure with its host answering
 * on each of its pauses in a row (`repeated`, answeredOut) is the failure's own, quoted as a crash's was (`said`), cause
 * `pendulum`; GitHub's 5xx on one request whose status page said operational before and after one more try (`own`) is
 * the request's (cause `pendulum`); a 5xx past the bound names the pauses; a host this machine could not reach names
 * whether the network is `back`. Each a cause `outage`.
 */
export function outageBlock({ off, now, own, back, repeated = false }) {
  if (repeated) return { reason: `${off.answered.said || lostText(off.host, off.code)}; the ${off.stage || "work"} stage ended on it ${off.answered.pauses} times in a row at ${off.endpoint || "the same request"}, ${off.host} answering a probe each time, so it is not this machine's network. Resume to run it again once that is fixed.`, cause: "pendulum" };
  const reason = own
    ? `${lostText(off.host, off.code, off.endpoint)} from ${whenText(off.server.requestSince ?? off.since)}; ${own}, before and after one more try, so the failure is this request's, not a GitHub incident. Resume to run it again once that request is fixed.`
    : serverDown(off.code)
      ? `${lostText(off.host, off.code, off.endpoint)} from ${whenText(off.since)}, through ${pausesText(off.server?.pauses ?? 1)} over ${minutesText(now - off.since)}, past Pendulum's ${minutesText(OUTAGE.blockMs)} bound for ${off.host} failing. Resume to run it again once ${off.host} answers that request.`
      : `${lostText(off.host, off.code)} from ${whenText(off.since)} for ${minutesText(now - off.since)}, past Pendulum's ${minutesText(OUTAGE.blockMs)} bound for an outage. ${back ? "The network is back: resume to run it again." : `${off.host} is still unreachable from this machine: resume once it answers.`}`;
  return { reason, cause: own ? "pendulum" : "outage" };
}

/**
 * What an Objective paused on GitHub's 5xx (`off`, its outagePaused record) does once its doubling wait is over, from
 * GitHub's status `s` (lib/adapters/github-status.mjs githubStatus): `verdict` {block: what the page said} | {once: true}
 * | null (wait on), and the `line` to say (null with a Block). A part of GitHub its requests use degraded, an unresolved
 * incident, a maintenance in progress, or the page not readable (no answer, or no page for this GitHub host): an
 * incident, so it is resumed and waits on, up to OUTAGE.blockMs from its first pause, and an earlier one more try counts
 * no more. All operational: the 5xx is the request's own, so it gets one more try (`once`: resume grants it, and
 * tryStarted marks it made once the stage's process has started); when that try pauses on a 5xx of the same request
 * again with the page still operational, `block`.
 */
export function serverVerdictOf(s, off) {
  const parts = [...s.components.map((c) => `${c.name} ${c.status}`), ...s.incidents.map((n) => `incident "${n}"`), ...s.maintenances.map((n) => `maintenance "${n}" in progress`)].join(", ");
  const missing = s.missing ?? null;
  const said = missing
    ? `GitHub's status page no longer lists its "${missing}" component: Pendulum's contract with the page (lib/adapters/github-status.mjs) is broken`
    : s.state === null
      ? `GitHub's status page could not be read (${s.error})`
      : `GitHub's status page reported ${parts}`;
  if (s.state === "operational" && off.server.tried) return { verdict: { block: said }, line: null };
  off.server.tryGranted = false;
  if (s.state !== "operational") off.server.tried = false;
  const line = `${said}; ${s.state === "operational" ? "the 5xx is this request's: one more try" : `waiting it out as an incident, up to ${minutesText(OUTAGE.blockMs)} from ${whenText(off.since)}`}`;
  return { verdict: s.state === "operational" ? { once: true } : null, line };
}

/**
 * What `run --wait` does with its paused Objective on a read of its issue (`data`, null when unread) and its lease
 * (`lease`: undefined when unread or not read, null for none) (waitPaused): "stopped" when the Objective was stopped
 * (its lease goes, if this run's), "taken" when the lease is no longer this run's (`holder`; left to its holder); else
 * null: it waits on, or resumes.
 */
export function pausedRead({ data, claim, holder, objectiveLabel }) {
  if (data && stopCause(data, objectiveLabel)) return "stopped";
  if (claim !== undefined && !holdsLease(claim?.holder, holder)) return "taken";
  return null;
}

/**
 * followMerge's answer (`merged`) as a stage's end (followToMerge): a stage of the merge path that ended paused is that
 * end; else delivered once merged (`next`: a split Objective's next part is queued), none otherwise.
 */
export const mergeEnd = (merged) => (merged?.exit ? merged : { exit: merged ? "delivered" : null, next: merged === "next" });
/** The system codes of a full disk or a spent disk quota. */
const DISK_CODES = new Set(["ENOSPC", "EDQUOT"]);

/**
 * A failed start's cause, on structure only. `kind`: the lease's read or write (`lease-read`, `lease`), else the step of
 * the stage's set-up that failed (`clone`, `prepare`: the clone's preparation in its sandbox, `setup`: any other).
 * `code`: a system or network code (ENOSPC, ECONNREFUSED), GitHub's HTTP status, a command's exit, or Pendulum's own
 * code; null when the error carries none, and such a failure is never put down to the machine.
 */
export function startCause(e) {
  const kind = e?.startFailed === "work" || !e?.startFailed ? e?.startStep ?? "setup" : e.startFailed;
  const code = causeCode(e) || (Number.isInteger(e?.status) && e.status > 0 ? `HTTP ${e.status}` : "") || (e?.exitCode != null ? `exit ${e.exitCode}` : "") || (typeof e?.code === "string" && /^[a-z][a-z0-9-]*$/.test(e.code) ? e.code : "");
  return { kind, code: code || null };
}

/**
 * What tells that a machine's start fault is gone (Local.machineProbe), by its cause: free disk space for a full disk,
 * the repository read with the local token for a clone (git) or a lease (the API), the sandbox starting for the clone's
 * preparation; with no probe of its own (`retry`), one start is tried again once the backoff ends.
 */
const probesOf = ({ kind, code }) => (DISK_CODES.has(code) ? ["disk"] : kind === "clone" ? ["clone", "disk"] : kind === "prepare" ? ["sandbox", "disk"] : kind === "lease-read" || kind === "lease" ? ["api"] : ["retry"]);
const PROBE_FIX = {
  disk: "free disk space on this machine (the error above names the path)",
  clone: "check this machine's network to github.com, and that the local token still reads the repository",
  api: "check this machine's network to GitHub's API, GitHub's status, and that the local token still reads the repository",
  sandbox: "make the sandbox start again (`pendulum doctor` names what fails)",
  retry: "fix the error above",
};
const PROBE_WAIT = { disk: `${START_DISK_FLOOR / 1024 ** 3} GB free on its disk`, clone: "`git ls-remote` of the repository passing with the local token", api: "GitHub's API reading the repository with the local token", sandbox: "the sandbox starting", retry: "one start tried again after the backoff" };
const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
/** How often a machine hold's probe runs at most (Local.machineWait): the sandbox's can take up to a minute. */
export const MACHINE_PROBE_EVERY_MS = 60_000;
/** sandboxStartProblems on one sandboxed `true`, run without blocking the loop (at most a minute). */
const sandboxProblemsNow = async () => {
  const r = await exec("srt", ["--", "true"], { timeoutMs: 60_000 }).catch((error) => ({ code: null, error }));
  return sandboxStartProblems({ start: () => ({ status: r.code, signal: r.signal, stderr: r.stderr, error: r.error }) });
};
export const COPILOT_OUTER_OFF = "local mode runs Copilot only inside the outer sandbox, which does not start on this host";
/** The Blocked reason when Copilot's outer sandbox stopped starting after serve began: fixed text, no probe output. */
export const copilotOuterReason = "local mode: Copilot runs locally only inside the outer sandbox, which no longer starts on this machine (outer-sandbox); the local loop's log says why; run the Objective with PENDULUM_HARNESS=claude or codex, or on the Action";
/** The Blocked reason when the sandboxes' scan for protected paths fails its check at a stage's start (lib/local.mjs writeNestedGitScan). */
export const loginLinkReason = "local mode: a login file of the harness login this stage runs on links into another harness login on this machine (login-link), which the stage's harness would then read; the local loop's log names the path; make that login's files its own";
/** The Blocked reason when a harness-state path Pendulum makes before a stage leads where it may not make it (lib/local.mjs homePlaces). */
export const homeLinkReason = "local mode: a path Pendulum makes in the harness's state folder before each stage leads, through a link, outside the folders this stage's login may write or into a login or credential store, passes a file or a loop of links, or is a file where the harness keeps a folder (home-link); the local loop's log names the path; create it yourself or remove the link";
export const sandboxScanReason = "local mode: the sandboxes' scan for protected paths (ripgrep, sandbox-scan) failed its check on this machine; the local loop's log says why; check that `rg` on PATH runs";
const list = (v) => String(v || "").split(/[\s,]+/).filter(Boolean);

/**
 * Each command's arguments and flags: a flag is `bool` (takes no value), or takes one value named as usage shows it, a
 * positive number where `number` is set. An argument named `issue` or `pr` is a positive whole number.
 */
const WHERE = { repo: { value: "OWNER/NAME" }, checkout: { value: "CLONE" } };
export const COMMANDS = {
  run: { args: ["issue"], flags: { ...WHERE, wait: "bool", verbose: "bool" }, about: `one Objective, from the stage its state calls for (with --wait, to merged, waiting out a network pause as serve does); exits 0 delivered (with --wait, merged), ${PAUSED_EXIT} paused and resumable (its last line names the command), 1 otherwise` },
  resume: { args: ["issue"], flags: { ...WHERE, json: "bool", app: { value: "ID", number: true } }, about: `a stopped Objective (Blocked, a Question, In review, waiting, paused or made a draft) back to its work stage, from its branch and PR: \`pendulum:draft\` added if absent, then removed, as the person this token is; Pendulum's App id from --app, else as serve reads it; refused with nothing written when a stage still holds it, its stage was lost with Draft off (with Draft on, Draft is only removed and the lost-stage rule takes it), a restart is pending, its Blocked notice says only a restart gets past it, its PR is in the merge queue, this person cannot push, or off the local route no App id is known; --json for ${RESUME_SCHEMA}, the log on stderr; exits 0 once the go counts, 1 refused, 2 written but not yet counted` },
  start: { args: ["issue"], flags: { ...WHERE, check: "bool", sha: { value: "SHA" }, json: "bool", app: { value: "ID", number: true } }, about: `start a draft Objective, as the person this token is: \`pendulum:draft\` removed once the issue's author, last editor and latest title renamer are each seen to be able to push (or a maintainer the workflow names); names them and the open issues it then waits on (--check: names them with the text's \`sha\` and writes nothing; --sha: refused when the text is no longer that one); refused with nothing written when that check fails, the issue is closed or no Objective, it is a draft a stage has run on (pendulum resume lets it go on) or still holds it, or this person cannot push; --json for ${HALT_SCHEMA.start}, the log on stderr; exits 0 once Draft is off (or was already), 1 refused, 2 written but not yet shown` },
  stop: { args: ["issue"], flags: { ...WHERE, waiting: { value: "REASON" }, json: "bool", app: { value: "ID", number: true } }, check: (f) => waitingProblem(f.waiting), about: `put an Objective on hold, as the person this token is: \`pendulum:draft\` applied (--waiting: with the label \`waiting: REASON\`, on a draft too; a start or a resume takes it off), its labels, branch and PR kept (the PR out of the merge queue and a draft), and a running stage ends within two minutes; prints the state it left and the way back (pendulum resume); refused with nothing written, as resume is, when the issue is closed or no Objective, a restart is pending, this person cannot push, or off the local route no App id is known; --json for ${HALT_SCHEMA.stop}, the log on stderr; exits 0 once Draft shows (or was on already), 1 refused, 2 written but not yet shown` },
  restart: { args: ["issue"], flags: { ...WHERE, check: "bool", json: "bool", app: { value: "ID", number: true } }, about: `start an Objective over from its issue's current text, as the person this token is: names what it discards (its open PR, out of the merge queue and closed; the pendulum/<issue> branch at its head, with the command that keeps its commits; its plan comment) before it writes (--check: names them and writes nothing), then applies \`pendulum:restart\`, which the dispatcher acts on once no stage runs (with Draft on, once Draft is removed); refused with nothing written as stop is; --json for ${HALT_SCHEMA.restart}, the log on stderr; exits 0 once the label shows, 1 refused, 2 written but not yet shown` },
  serve: { args: [], flags: { ...WHERE, once: "bool", all: "bool", interval: { value: "SECONDS", number: true }, verbose: "bool" }, about: "a loop: the dispatcher's rules every --interval seconds (30); --verbose also names every setting left at Pendulum's defaults" },
  review: { args: ["pr"], flags: { ...WHERE, wait: "bool", verbose: "bool" }, about: `a review re-run (with --wait, to merged, waiting out a network pause as serve does); exits as run does` },
  doctor: { args: [], flags: { ...WHERE, json: "bool", probe: "bool", "run-setup": "bool", verbose: "bool" }, about: "whether this clone, its repository and this machine are ready for local mode, each check PASS, WARN or FAIL with its fix (doctor.mjs --local); exits 1 on a FAIL" },
  token: {
    args: ["set"],
    flags: WHERE,
    usage: "pendulum token set [--repo OWNER/NAME] [--checkout CLONE]",
    check: (f) => (f._[1] !== "set" ? `token takes set, not ${JSON.stringify(f._[1])}` : null),
    about: "save the repository's local token where local mode reads it, owner-only: asked for without echo, or read from stdin; never printed",
  },
  issue: { args: ["issue"], flags: { ...WHERE, out: { value: "PATH" } }, about: "the issue as a session reads it" },
  deliver: { args: ["issue"], flags: { ...WHERE, out: { value: "PATH" } }, about: "Pendulum's half of an Objective worked in a session" },
  "handover-dir": { args: ["issue"], flags: WHERE, about: "make (or name) a session's hand-over directory and print its path: edit protected-path files there, and deliver hands them over" },
  "post-review": { args: ["pr", "findings.json"], flags: WHERE, about: "post a session's reviewer pass" },
  handover: {
    args: ["issue"],
    flags: { ...WHERE, push: "bool", app: { value: "ID", number: true }, timeout: { value: "SECONDS", number: true }, json: "bool" },
    check: (f) => (!f.push && (f.json || f.timeout !== undefined) ? "--json and --timeout go with --push" : null),
    about: "check and show Pendulum's hand-over of protected-path files, changing nothing in your clone, then stop for you to read it (--push: commit it off the working tree; while the Objective's PR is open, onto that PR's branch, which then carries it, and take the label off; else push it, open its pull request and follow it through its checks and the merge queue to merged, then take the label off; a rerun follows the open one; --json: one JSON line per step, the last with outcome, reason, failed and next; exits 0 pushed onto the PR's branch (the last line's next names the resume a Blocked Objective then needs) or merged, 1 red checks, dropped, closed, refused or off the default branch, 2 a conflict, 3 at --timeout, 4 waiting for a person: a review, a rule that blocks it, a hold or the gh login's workflow scope)",
  },
  wait: {
    args: [],
    more: "issue",
    flags: { ...WHERE, since: { value: "CURSOR" }, on: { value: "KINDS" }, follow: "bool", interval: { value: "SECONDS", number: true }, timeout: { value: "SECONDS", number: true } },
    check: (f) => (f.since !== undefined && !parseCursor(f.since) ? `--since needs a cursor a line printed or a time with its zone, not ${JSON.stringify(f.since)}` : f.on !== undefined && !parseKinds(f.on) ? `--on takes ${WAIT_KINDS.join(", ")}, not ${JSON.stringify(f.on)}` : null),
    about: `one JSON line per event on the queue (or the issues named): ${WAIT_KINDS.join(", ")}; exits 0 after the first, ${WAIT_TIMEOUT_EXIT} at --timeout (with --follow, keeps going)`,
  },
  "accept-merge": {
    args: ["issue"],
    flags: { ...WHERE, accept: { value: "SHA" }, json: "bool", app: { value: "ID", number: true } },
    about: `refused, nothing written: Pendulum keeps no merge to accept (a conflict's resolution is pushed to the PR's branch and its review judges it); names the resume; --json for ${ACCEPT_MERGE_SCHEMA}; exits 1 (through 1.x its exits stay 0 shown or accepted, 1 refused with nothing written, 2 pushed but the resume not yet counted)`,
  },
  "file-issue": {
    args: [],
    flags: { ...WHERE, title: { value: "TITLE" }, body: { value: "FILE" }, type: { value: "TYPE" }, priority: { value: PRIORITIES.join("|") }, labels: { value: "NAME[,NAME...]", many: true }, waiting: { value: "REASON" }, parent: { value: "NUMBER|none" }, untracked: "bool" },
    check: (f) => (f.body === undefined ? "--body names the file that holds the issue's body" : (parentGiven(f.parent).problem ?? untrackedClash(f.untracked === true, labelsGiven(f.labels)) ?? waitingProblem(f.waiting) ?? waitingClash(f.waiting, labelsGiven(f.labels)))),
    about: "file one issue with its native issue type (one of the owner's; none where the owner has no issue types) and exactly one priority label, refused before any write when either is missing, and checked on GitHub after it; in a repository Pendulum runs on it is a draft Objective (`--untracked`: a plain issue Pendulum does not follow; --waiting: what it waits for, as the label `waiting:REASON`; --parent: the number of the issue it is a sub-issue of, a project's parent Objective, or `none` for an Objective that stands alone: always give it, and without it the Objective is filed and told what is missing); prints its URL, and for an Objective the size check to make before starting it (#918)",
  },
  "file-plan": {
    args: ["plan"],
    flags: { ...WHERE, check: "bool", release: "bool", json: "bool" },
    check: (f) => (f.check && f.release ? "--check writes nothing and --release writes; run --check alone, and --release once it says the plan is filed and linked" : null),
    about: "file a plan of many Objectives as Drafts (a JSON file: {plan: SLUG, separate?: why its Objectives serve no common goal, objectives: [{key: SLUG, title, goal, acceptance: [...], context?, files?: [PATH], priority: P0|P1|P2, type: an issue type of the owner's, labels?, blockedBy?: [KEY], parent?: KEY}, with bodyFile: PATH (a Markdown file relative to the plan, with ## Goal and ## Acceptance) in place of goal, acceptance, context and files, or a tracking issue {key, title, objective: false, body or bodyFile, priority, type}]}; docs/LOCAL.md, Filing a plan), with their blockers as issue dependencies and their parents as sub-issues; a rerun files nothing twice; every problem (each body file's too, by line and section, with its fix) refuses the plan before any write, exit 1 (--check: validate, print the plan's waves by blockedBy alone (each wave's Objectives, the depth, the widest wave and the longest chain) and read what is filed, writing nothing; --release: take Draft off every Objective of the plan, once all of it is filed and linked; --json: pendulum-file-plan/1 on stdout, {plan, file, checked, objectives: [{key, number, url, created, draft, body: {source, path, sha256}, blockedBy, parent}], shape: {waves: [[KEY]], depth, widest: {wave, size}, chain: [KEY]}, project: {stated, why, command}, relations, released, problems, next: [{why, command}]}, the log on stderr; a plan of two or more Objectives says whether they are one project, by an Objective as the others' parent or by `separate`, and one that does not is filed all the same and told what is missing, `project`)",
  },
  report: {
    args: [],
    flags: { ...WHERE, since: { value: "DATE" }, until: { value: "DATE" }, issue: { value: "N[,N...]", many: true }, label: { value: "NAME" }, parent: { value: "N", number: true }, compare: { value: "NAME[,NAME]", many: true }, "compare-label": { value: "LABEL", many: true }, json: "bool", "max-calls": { value: "N", number: true }, by: { value: "account" }, rates: { value: "MODEL[,MODEL...]", many: true }, app: { value: "ID", number: true }, self: { value: "LOGIN", many: true }, findings: "bool", context: "bool", artifacts: "bool" },
    check: reportCheck,
    about: `cost and token use of a period (--since, --until; the ${DEFAULT_DAYS} days before --until or now, from UTC midnight, by default) or a set of Objectives (--issue, --label, --parent), or two experiment arms side by side (--compare A,B: the pendulum:experiment:<name> labels; --compare-label for any two labels), every figure precomputed (--rates: the ratio of each named model's published rates to each recorded model's of one vendor, on its recorded token mix, no dollar unit; --findings: each review finding of the Objectives merged in scope too, with its links, outcome, text and answer): --json for the documented schema (${REPORT_SCHEMA}), else Markdown; prints its planned GitHub calls first and stops at --max-calls (${DEFAULT_MAX_CALLS}), exiting ${STOPPED_EXIT} with what it read; --context: the context report instead (schema ${CONTEXT_SCHEMA}), from the sessions saved beside the usage records of a period or of --issue: per harness and model the model calls and their context, the bill by component and by what each call was for, and the size of tool outputs; this machine's own records with no GitHub call, and with --artifacts the Action's usage artifacts too, each downloaded once`,
  },
  status: {
    args: [],
    more: "issue",
    flags: { ...WHERE, json: "bool", "max-calls": { value: "N", number: true }, app: { value: "ID", number: true } },
    about: `with <issue>: that Objective's stage on this machine, from its own files and no GitHub call (its step now, its last activity, its latest commit); else the repository's open issues, read-only: those that need an owner (no assignee) with the evidence, the assigned ones with their linked PRs, the Objectives by state, each stalled one (nothing on any route takes it on) with its \`attention\` and the command that moves it, and each parent's sub-issues with the blocked ones and their recorded reason, anything unread as unknown; writes nothing and starts nothing; --json for the schema; at most --max-calls GitHub calls (${STATUS_MAX_CALLS}), exits ${STOPPED_EXIT} when they stopped it`,
  },
  setup: {
    args: [],
    flags: {},
    passThrough: "setup.mjs",
    usage: "pendulum setup [--repo OWNER/NAME] [--apply STEP[,STEP...]] [--yes] [setup's other flags]",
    about: "set the repository up for Pendulum (scripts/setup.mjs, every argument passed on as given): the workflow file, the GitHub App, labels, board, merge queue and a read-only default workflow token, one --apply step at a time; without --yes it only shows what each step would do; `pendulum setup --help` for its flags",
  },
  zone: { args: [], flags: {}, about: "this machine's time zone as the hidden line an Objective's body starts with (<!-- pendulum:tz NAME -->), so the times its stages write read in its filer's zone; pendulum-file adds it" },
  hold: {
    args: ["list|release"],
    more: "account",
    flags: { repo: WHERE.repo },
    usage: "pendulum hold list [--repo OWNER/NAME] | pendulum hold release <account> [--repo OWNER/NAME]",
    check: (f) => {
      const [, what, ...others] = f._;
      if (what !== "list" && what !== "release") return `hold takes list or release, not ${JSON.stringify(what)}`;
      if (what === "list" && others.length) return `unexpected argument ${JSON.stringify(others[0])}`;
      if (what === "release" && others.length !== 1) return others.length ? `unexpected argument ${JSON.stringify(others[1])}` : "missing <account>";
      return null;
    },
    about: "the usage-limit holds of this machine's accounts (with --repo, of GitHub Actions and the cloud sandbox), or release one account's: every serve may start on it again at its next tick",
  },
};
const usageOf = (cmd) => COMMANDS[cmd].usage ?? `pendulum ${cmd} ${[...COMMANDS[cmd].args.map((a) => `<${a}>`), ...(COMMANDS[cmd].more ? [`[<${COMMANDS[cmd].more}>...]`] : []), ...Object.entries(COMMANDS[cmd].flags).map(([k, t]) => `[--${k}${t === "bool" ? "" : ` ${t.value}`}]`)].join(" ")}`;
/** The usage text: one command's, or every command's. */
export const usage = (cmd = null) =>
  cmd
    ? `usage: ${usageOf(cmd)}\n  ${COMMANDS[cmd].about}\n`
    : `usage:\n${Object.keys(COMMANDS).map((c) => `  ${usageOf(c)}\n      ${COMMANDS[c].about}\n`).join("")}  pendulum --version\n      this Pendulum release's version\nWithout --repo, the repository is the origin remote of the clone (--checkout, else here).\n`;

/**
 * The command line, checked before anything runs: {help, cmd} for --help or -h anywhere, else {cmd, flags, _}. Throws an
 * error with `usage` set for an unknown command or flag, a flag's missing or non-numeric value, a value given to a flag
 * that takes none, or a missing, extra or non-numeric argument.
 */
export function parseArgs(argv) {
  const cmd = Object.hasOwn(COMMANDS, argv[0] ?? "") ? argv[0] : null;
  // A command another script runs takes its whole command line as given, its --help included: that script checks it.
  if (cmd && COMMANDS[cmd].passThrough) return { cmd, passThrough: argv.slice(1) };
  if (argv.some((a) => a === "--help" || a === "-h")) return { help: true, cmd };
  if (argv[0] === "--version" && argv.length === 1) return { version: true };
  const fail = (why) => Object.assign(new Error(`${why}\n${usage(cmd)}`), { usage: true });
  if (!cmd) throw fail(argv[0] === undefined ? "no command" : `unknown command ${JSON.stringify(argv[0])}`);
  const spec = COMMANDS[cmd];
  const flags = readFlags(argv.slice(1), spec.flags, fail);
  flags._.unshift(cmd);
  const given = flags._.slice(1);
  if (given.length < spec.args.length || (given.length > spec.args.length && !spec.more)) throw fail(given.length < spec.args.length ? `missing <${spec.args[given.length]}>` : `unexpected argument ${JSON.stringify(given[spec.args.length])}`);
  given.forEach((arg, i) => {
    const name = spec.args[i] ?? spec.more;
    if (name !== "issue" && name !== "pr") return;
    const n = Number(arg);
    if (!/^\d+$/.test(arg) || !Number.isSafeInteger(n) || n <= 0) throw fail(`<${name}> must be a number, not ${JSON.stringify(arg)}`);
  });
  const bad = spec.check?.(flags);
  if (bad) throw fail(bad);
  return { cmd, flags };
}

const readId = (file) => {
  try {
    return readFileSync(file, "utf8").trim().replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  } catch {
    return "";
  }
};

/** This process's boot (proc.mjs bootId), read once: a boot cannot change while the process runs (macOS reads it with a subprocess). */
let bootRead = null;
export const thisBoot = () => (bootRead ??= { id: bootId() }).id;

/**
 * Who this machine is and which boot it is on, for lease holders: a host name alone is not unique (a devcontainer on
 * host networking, two laptops called the same), and a pid is only meaningful within one boot. Linux gives both ids;
 * elsewhere the machine is its host name and the boot is proc.mjs bootId's (macOS: the boot time's exact second, as
 * liveStage and the slots read it), or none where that is unreadable: a holder's pid is then probed alone.
 */
export function machineIdentity({ boot = thisBoot } = {}) {
  const machine = readId("/etc/machine-id") || readId("/var/lib/dbus/machine-id");
  return { host: hostname(), machine, boot: String(boot() ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 12) };
}

/** A loop's lease holder: `host:pid:nonce:machine:boot`. */
export const holderId = (id = machineIdentity(), pid = process.pid) => `${id.host}:${pid}:${randomBytes(3).toString("hex")}:${id.machine}:${id.boot}`;

const parseHolder = (holder) => {
  const [host, pid, , machine = "", boot = ""] = String(holder || "").split(":");
  return { host, pid: Number(pid), machine, boot };
};

/** True when the holder is a loop on this machine (same host name and, where known, the same machine id). */
export function sameMachineHolder(holder, id = machineIdentity()) {
  const h = parseHolder(holder);
  return h.host === id.host && h.machine === id.machine;
}

/**
 * A lease left by a loop on this machine whose process is gone (serve stopped, crashed, the machine restarted): its
 * Objective is this machine's to resume at once, fresh heartbeat or not.
 */
export function deadHereHolder(holder, { id = machineIdentity(), self = process.pid, own = null } = {}) {
  if (!sameMachineHolder(holder, id)) return false;
  const { pid, boot } = parseHolder(holder);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  // This process's pid: its own loop (`own`) is alive; any other holder with it was the loop this process ran before it
  // started again on a new pinned release (Local.restartOn), whose image is gone.
  if (pid === self) return !!own && !holdsLease(holder, own);
  // Another boot: every process of that one is gone, whatever pid now runs.
  if (boot && boot !== id.boot) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === "ESRCH";
  }
}

/** Whether a lease read on an Objective (`held`, null for none) is another holder's live one, and not a dead loop's of this machine. */
export const othersLease = (held, holder) => !!held && held.live && !holdsLease(held.holder, holder) && !deadHereHolder(held.holder, { own: holder });

/**
 * What becomes of the lease when its stage ends under withLease: "ceded" (another holder took it, read at a renewal),
 * "kept" (serve stopping pauses the work; a failed start is unstart's to settle), "paused" (an outage, a usage limit, a
 * wait or memory ended the stage: outagePaused), "lapse" (the stage's own end, or a throw, with no exit record), else "drop" (an
 * exit record, or anything else that ends, such as a merge followed and not merged yet).
 */
export function leaseEnd({ lost, stopping, failure, result }) {
  if (lost) return "ceded";
  if (stopping || failure?.startFailed) return "kept";
  if (result?.exit === "paused") return "paused";
  if (!result?.exit && (failure || result?.stage)) return "lapse";
  return "drop";
}

/** Whether `holder`'s loop may resume an Objective from its lease `c` at all (pausedHere): a local loop's of this machine, and not one this loop stepped aside from (`ceded`). */
export const leaseHere = (c, { holder, ceded }) => !!c && c.route === "local" && sameMachineHolder(c.holder) && !(holdsLease(c.holder, holder) && ceded);

/**
 * Whether `holder`'s loop resumes an Objective from its lease `c` (pausedHere, with no outage pause of its own): its own
 * lease at once when its stage ended here with no exit record (`lapsed`, its one resume) or this loop's process took it
 * before it started again on a new release (`left`: paused there, restartOn), else once stale; another loop's of this
 * machine once stale or its process gone.
 */
export const leaseResumable = (c, { holder, lapsed, left = false }) => (holdsLease(c.holder, holder) ? lapsed || left || !c.live : !c.live || deadHereHolder(c.holder, { own: holder }));

/**
 * What a stopping serve does with a pick its dispatch marked Running, from the lease read then (`read`: {lease}, null for
 * none; null when unread): "unpick" (back to Queued) only with no lease on it; a lease (another loop picked it too and
 * holds it) or an unread one leaves it as it is.
 */
export const stopAfterMark = (read, holder) => (read && (!read.lease || holdsLease(read.lease.holder, holder)) ? "unpick" : null);

/** What holds new starts by a room machineBox read: its pace on this machine's CPU (`limit`) where that is what cut it, before the budget's count, which it is under. */
export const startsHeld = (box) => (box.force ? box.why : box.limit || box.why) || "this loop is at PENDULUM_LOCAL_MAX_CONCURRENT";

/** The P0s among `stages` (logic.mjs stageOrder's). */
const urgentOf = (stages) => stages.filter((x) => x.priority === 0);

const besideCpu = (issue) => `P0 #${issue} started beside a full CPU`;

/** A rebase runs work. A resume takes the stage it paused until the fresh read says otherwise. */
const startKind = (x) => (x?.kind === "review" || (x?.kind === "resume" && x.stage === "review")) ? "review" : "work";

/** Stages (`{issue, stage}`) by name: "#5's work stage and #7's review stage". */
const stagesText = (stages) => stages.map((s) => `#${s.issue}'s ${s.stage} stage`).join(" and ");

/** A dispatch's held starts (dispatch.mjs heldStarts) by what holds them, `[{why, issues}]`, for the tick line. */
export function heldLines(held) {
  const by = new Map();
  for (const { number, reason } of held || []) by.set(reason, [...(by.get(reason) ?? []), number]);
  return [...by].map(([why, issues]) => ({ why, issues }));
}

/** The stops a dispatch released (`released`) that serve forgets: the entries it was `given`, never a newer stop recorded while it ran. */
export function releaseStops(stopped, given, released) {
  for (const n of released || []) if (stopped.get(n) === given.get(n)) stopped.delete(n);
}

/**
 * The open PRs (`prs`, repository `full`'s listing) pendingReviews reads the Objective of, each `{pr, at, issue}` with
 * its place in the listing: not a draft, not a fork's on a pendulum/<n> branch (objectiveOfPr), nor one in `busy`.
 */
export const reviewable = (prs, full, busy) => prs.map((pr, at) => ({ pr, at, issue: objectiveOfPr(pr, full) })).filter((x) => x.issue && !x.pr.draft && !busy.has(x.issue));

/**
 * What serve's dispatch may take of pendingReviews' reads this tick (#911): each Objective's comments, timeline and
 * open PR, unless a stage of this loop touched it since they were read, which writes its lease and exit records: a
 * review this tick started after them (`started`, ended by now or not), or one running now (`running`). One running
 * when the reads began is not among them (reviewable).
 */
export const reusableReads = (reads, { started = [], running = [] }) => {
  const skip = new Set([...started, ...running]);
  return new Map([...(reads || [])].filter(([n]) => !skip.has(n)));
};

/** What serve's dispatch holds (localHeld): a failed start's backoff (`starts`, startHolds), every paused stage (`paused`) and review (`pending`) this loop owes, and each stage running here (`running`). */
export const heldHere = ({ starts, paused = [], pending, running }) => ({ ...starts, ...Object.fromEntries(paused.map((n) => [n, "its paused stage resumes on this box"])), ...Object.fromEntries(pending.map((r) => [r.issue, "its review runs on this box"])), ...Object.fromEntries(running.map((n) => [n, "its stage runs on this box"])) });

/**
 * The repository's settings (the default branch's workflow and the repository's variables) a running serve takes at its
 * next tick (refreshSettings): how many run, on which models and effort (held with the harness when it changes), a
 * local stage's setup and install (#1392: a Block on one resumes once they change, commands-resume.mjs), what
 * validation runs and the regeneration command placed among it (PENDULUM_REGENERATE, which goes with the default branch's
 * `pendulum-generated` declarations a stage reads as it runs), how a session resumes and its cache, whether hand-offs wait for siblings, how many rebases a PR
 * gets, how long a usage limit with no reset passes its account over, the zone visible times are written in, and the
 * hosts every stage's sandboxes allow (PENDULUM_LOCAL_DOMAINS, #846: read through domains() and baseEnv() as each stage
 * is set up, with this shell's own list still added to it), the Git LFS media a branch may add (#993), and whether it takes
 * the Objectives without pendulum:local (PENDULUM_ROUTE, actionState). One this shell sets (inputs.mjs machineSettings)
 * keeps the shell's value whatever the repository says. What a stage may receive (secrets, PENDULUM_LOCAL_ENV), spend or protect,
 * and the harness, are taken only when serve starts.
 */
export const HOT_SETTINGS = ["PENDULUM_MAX_CONCURRENT", "PENDULUM_LOCAL_MAX_CONCURRENT", "PENDULUM_MODEL", "PENDULUM_SUBAGENT_MODEL", "PENDULUM_SUBAGENT_EFFORT", "PENDULUM_REVIEWER_MODEL", "PENDULUM_EFFORT", "PENDULUM_REVIEWER_EFFORT", "PENDULUM_REBASE_EFFORT", "PENDULUM_VALIDATION", "PENDULUM_LOCAL_VALIDATION", "PENDULUM_LOCAL_CACHE_PATHS", "PENDULUM_LOCAL_SETUP", "PENDULUM_INSTALL", "PENDULUM_REGENERATE", "PENDULUM_RESUME_POLICY", "PENDULUM_PROMPT_CACHE_TTL", "PENDULUM_REBASE_LIMIT", "PENDULUM_GUESS_HOURS", "PENDULUM_TIME_ZONE", "PENDULUM_LOCAL_DOMAINS", "PENDULUM_LOCAL_MEDIA_MAX_MB", "PENDULUM_ROUTE"];

// The zone this shell set when serve started (inputs.mjs MACHINE_FALLBACK_SETTINGS), before takeZone wrote the repository's.
const SHELL_ZONE = process.env.PENDULUM_TIME_ZONE;
/**
 * Serve's own visible times (its log, the notices it posts) in the zone its stages write theirs in (lib/clock.mjs
 * timeZone reads PENDULUM_TIME_ZONE from this process's env): the repository's settings in force (`wf`), else this
 * shell's own (`shell`), else none.
 */
export function takeZone(wf, env = process.env, shell = SHELL_ZONE) {
  const zone = wf?.PENDULUM_TIME_ZONE || shell;
  if (zone) env.PENDULUM_TIME_ZONE = zone;
  else delete env.PENDULUM_TIME_ZONE;
}

/**
 * The repository's route (PENDULUM_ROUTE, #1227) in serve's own env, which its in-process dispatch reads to route an
 * Objective (backend.mjs LOCAL.trigger.routes); workflow-only, so a shell value never stands.
 */
export function takeRoute(wf, env = process.env) {
  if (localRoute(wf?.PENDULUM_ROUTE)) env.PENDULUM_ROUTE = "local";
  else delete env.PENDULUM_ROUTE;
}

/**
 * What changed between two sets of the repository's settings (settingLayers's values), one `NAME: old → new` each, in
 * name order, with the layer the new value comes from when `layers` (settingLayers's `from`) is given; one this shell
 * sets (inputs.mjs machineSettings: a PENDULUM_LOCAL_* name, the harness, models and session settings) says that the
 * shell's value still wins, as in baseEnv. Values are the workflow's or a variable's own (no secret is ever one: `${{ }}`
 * values are not read), cut at 80 characters.
 */
export function settingsChanges(before = {}, after = {}, env = process.env, layers = null) {
  const shell = machineSettings(env, after);
  const show = (v) => (v === undefined ? "unset" : JSON.stringify(v.length > 80 ? `${v.slice(0, 77)}...` : v));
  const layer = (k) => (!layers ? "" : after[k] === undefined ? " (Pendulum's default)" : layers[k] === "variable" ? " (repository variable)" : " (workflow)");
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((k) => before[k] !== after[k])
    .sort()
    .map((k) => `${k}: ${show(before[k])} → ${show(after[k])}${layer(k)}${k in shell ? (UNION_LOCAL_SETTINGS.includes(k) ? " (this shell adds its own to it)" : " (this shell sets it, and its value wins)") : ""}`);
}

/**
 * Why local mode cannot start here, one line each. `outer` is lib/local.mjs outerProbe: Copilot runs locally only inside
 * the outer sandbox, since its own sandbox applies its file policy only best-effort, so on a host where that does not
 * start (macOS, or Linux without what its sandbox's network needs) local Copilot is refused before any lease.
 * `wf` is the workflow's settings and `env` this shell's, which wins (as in baseEnv); `os` is the platform; `account` the
 * one the loop starts on (lib/accounts.mjs), whose probe result outerProbe keeps apart from every other account's.
 */
export function preflight(harness, repoFull, token, copilotToken, { outer = outerProbe, wf = {}, env = process.env, os = platform(), account = null } = {}) {
  const problems = [];
  if (!onPath("git")) problems.push("git is not on PATH; install git (https://git-scm.com/downloads)");
  if (!onPath("gh")) problems.push("gh is not on PATH; install the GitHub CLI (https://cli.github.com)");
  if (!onPath("srt")) problems.push(`srt is not on PATH; Pendulum's own commands run in it (${SRT_FIX})`);
  else {
    const srt = srtCheck(true, srtVersion());
    if (srt.status === "FAIL") problems.push(`${srt.detail} (${srt.fix})`);
  }
  if (!onPath("rg")) problems.push("rg (ripgrep) is not on PATH; the sandbox needs it");
  if (platform() === "linux") for (const bin of ["bwrap", "socat"]) if (!onPath(bin)) problems.push(`${bin} is not on PATH; the sandbox needs it (sudo apt-get install -y bubblewrap socat)`);
  const startProblems = platform() === "linux" && onPath("srt") && onPath("bwrap") ? sandboxStartProblems() : [];
  problems.push(...startProblems);
  if (platform() === "win32") problems.push("native Windows has no sandbox for the harness; run local mode inside WSL2");
  // macOS's sandbox has no network namespace of its own: a throwaway Postgres there would listen on the box's loopback.
  // Whichever source set it: the shell's value, else the workflow's (baseEnv), which every stage then runs with.
  if (os === "darwin" && (env.PENDULUM_LOCAL_DB ?? wf.PENDULUM_LOCAL_DB ?? "") === "1") problems.push("PENDULUM_LOCAL_DB runs on Linux and WSL2 only: macOS's sandbox shares the box's loopback, so a throwaway database would be reachable from outside it");
  problems.push(...harnessProblems(harness, copilotToken, { outer, sandboxStarts: !startProblems.length, account, env: account ? accountEnv(env, account) : env }));
  if (!token) problems.push(noTokenLine(repoFull));
  return problems;
}

/** How to put each harness's CLI on PATH, for the line that says it is missing. */
const HARNESS_INSTALL = {
  claude: "install Claude Code (npm i -g @anthropic-ai/claude-code) and log in (claude, then /login)",
  codex: "install Codex (npm i -g @openai/codex) and log in (codex login)",
  copilot: "install GitHub Copilot CLI (npm i -g @github/copilot)",
};

/**
 * Why one harness cannot run here, one line each: the loop's own at its start (preflight), and another an Objective's
 * harness label names before its first stage on this machine (Local.harnessFor). `sandboxStarts`: whether srt's sandbox
 * starts here (preflight's own check), without which Copilot's outer sandbox is not probed. `account`: the one the
 * harness runs on, for outerProbe; `env` that account's (lib/accounts.mjs accountEnv), which the probe runs on.
 */
export function harnessProblems(harness, copilotToken, { outer = outerProbe, sandboxStarts = true, account = null, env: given = process.env } = {}) {
  const problems = [];
  if (!["claude", "codex", "copilot"].includes(harness)) return [`unknown harness ${harness}`];
  if (!onPath(harness)) problems.push(`${harness} is not on PATH; ${HARNESS_INSTALL[harness]}`);
  if (harness === "copilot") {
    // Copilot's sandbox reads its policy from its own home, so the developer's `copilot login` is not used there.
    if (!copilotToken) problems.push(`no Copilot token: create a fine-grained token with the Copilot Requests permission and save it to ${copilotTokenFile()} (chmod 600) or export COPILOT_GITHUB_TOKEN`);
    // Without these Copilot's sandbox cannot start, and every command fails while the run still exits 0.
    if (platform() === "linux") for (const bin of ["slirp4netns", "iptables", "iptables-restore", "ip6tables", "ip6tables-restore"]) if (!onPath(bin)) problems.push(`${bin} is not on PATH; Copilot's sandbox needs it (sudo apt-get install -y slirp4netns iptables)`);
    // Probed only where it can start at all; off Linux outerProbe answers without starting anything.
    if (platform() !== "linux" || (["srt", "bwrap", "copilot"].every(onPath) && sandboxStarts)) {
      // Without the developer's own COPILOT_HOME: the probe makes and seeds the home it is given, and Pendulum leaves theirs alone.
      const { COPILOT_HOME: _own, ...env } = given;
      const o = outer("copilot", { env, account });
      if (!o.on) problems.push(`${COPILOT_OUTER_OFF}: ${o.why}; use PENDULUM_HARNESS=claude or codex locally, or run Copilot Objectives on the Action${o.cacheFile ? ` (a yes is kept in ${o.cacheFile})` : ""}`);
    }
  }
  return problems;
}

export const copilotTokenFile = (home = homedir()) => join(home, ".config", "pendulum", "copilot-token");
function copilotToken() {
  if (process.env.COPILOT_GITHUB_TOKEN) return process.env.COPILOT_GITHUB_TOKEN.trim();
  const f = copilotTokenFile();
  return existsSync(f) ? readFileSync(f, "utf8").trim() : "";
}
/** The Copilot token a stage on `account` runs on: a declared account's file alone, else copilotToken(). */
const copilotTokenOf = (account) => (account?.declared ? accountToken(account) : copilotToken());
/** Local settings for this process only, never copied into a stage's env: the token, where the App's key is, and automatic account choice. */
export const HOST_ONLY = ["PENDULUM_LOCAL_TOKEN", "PENDULUM_LOCAL_APP_ID", "PENDULUM_LOCAL_APP_KEY", AUTO_ACCOUNT_ENV];

/**
 * The repository's settings (`wf`: settingLayers's values, the default branch's workflow under its variables) with this
 * shell's (`env`) over them only where serve's stages take the shell's: the host-only names left out, the workflow's
 * models dropped when `harness` is another than the workflow's, this machine's harness, model and session settings
 * (inputs.mjs MACHINE_SETTINGS; a MACHINE_FALLBACK_SETTINGS one only where the repository names none) and its own
 * PENDULUM_LOCAL_* settings (a host list added to the workflow's). No other PENDULUM_* name of the shell is taken, so
 * serve (baseEnv) and every reader of an Objective's state outside it (settingsEnv, #1312) resolve a setting alike.
 */
export function servedSettings(wf = {}, env = process.env, harness = "claude") {
  const out = { ...wf };
  // Host-only settings stay out of a stage's env from the workflow too, not only from this shell.
  for (const k of HOST_ONLY) delete out[k];
  // The workflow's models belong to its harness: a developer who picks another one locally gets that one's defaults.
  if ((out.PENDULUM_HARNESS || "claude").toLowerCase() !== harness) for (const k of MODEL_SETTINGS) delete out[k];
  // The developer's own harness, model and session settings win over the repository's (inputs.mjs MACHINE_SETTINGS).
  // The zone visible times are written in is the shell's only where the repository's names none (MACHINE_FALLBACK_SETTINGS).
  for (const k of MACHINE_SETTINGS) if (k !== "PENDULUM_HARNESS" && env[k] && !(out[k] && MACHINE_FALLBACK_SETTINGS.includes(k))) out[k] = env[k];
  // The developer's own PENDULUM_LOCAL_* settings win over the workflow's; a host list adds to it (UNION_LOCAL_SETTINGS).
  for (const [k, v] of Object.entries(env)) if (k.startsWith("PENDULUM_LOCAL_") && !HOST_ONLY.includes(k)) out[k] = UNION_LOCAL_SETTINGS.includes(k) ? unionList(wf[k], v) : v;
  return out;
}

/** Whether `name` is a shell variable that would set one of the repository's settings, or the Objective label, in resolveInputs. */
const settingName = (name) => {
  const k = String(name).replace(/^PENDULUM_INPUT_/, "PENDULUM_");
  return WORKFLOW_SETTINGS.has(k) || k === "PENDULUM_OBJECTIVE_LABEL";
};

/**
 * The env a command outside serve resolves its inputs with (resolveInputs) when it reads or draws an Objective's state
 * (`pendulum wait`, `status`, `resume`, `accept-merge`, the session commands), so it reads every setting as serve's
 * stages and the dispatcher do (#1312): the default branch's workflow env block (`workflow`, workflowEnv's) under the
 * repository's variables (`variables`, as GitHub lists them; settingLayers), this shell's (`env`) over them only where
 * servedSettings takes it, and the harness serve would run (the shell's, else the repository's). The shell's other
 * PENDULUM_* setting names (max_parts, auto_merge, claim_pause_hours, the Objective label and the rest) are not read, as
 * serve never reads them. `keep`: the shell's names that are no setting stay too, for a command that reads a secret.
 */
export function settingsEnv({ workflow = {}, variables = {}, env = process.env, keep = false } = {}) {
  const layers = settingLayers({ workflow: workflowSettings(workflow).kept, variables });
  const harness = String(env.PENDULUM_HARNESS || layers.values.PENDULUM_HARNESS || "claude").trim().toLowerCase();
  const shell = keep ? Object.fromEntries(Object.entries(env).filter(([k]) => !settingName(k))) : {};
  // Where the validation came from (inputs.mjs commandSources, #1369); the setup and install are the workflow file's alone.
  const sources = { validation: layers.from.PENDULUM_VALIDATION === "variable" ? "variable" : "workflow" };
  return { ...shell, ...servedSettings(layers.values, env, harness), PENDULUM_HARNESS: harness, PENDULUM_COMMAND_SOURCES: JSON.stringify(sources) };
}

/**
 * A local stage's setup and validation settings, as its env names them (stageEnv), from the settings serve read (`wf`)
 * and this shell's. Its setup is PENDULUM_LOCAL_SETUP alone: the workflow's setup assumes a runner (sudo, a fresh VM),
 * and on a box the toolchain is the box's own. Its validation is PENDULUM_LOCAL_VALIDATION where one is set: the
 * commands that can run in this machine's sandboxes, when not all can (a suite that needs a unix socket); the task card
 * names these, and the repository's required checks on GitHub still run the full set. Serve's dispatcher digests the
 * same at each tick (commands-resume.mjs commandsDigest), so a Block's digest and the tick's are of one reading (#1392).
 */
export function localStageCommands(wf = {}, env = process.env) {
  const validation = env.PENDULUM_LOCAL_VALIDATION ?? wf.PENDULUM_LOCAL_VALIDATION;
  return { PENDULUM_SETUP: env.PENDULUM_LOCAL_SETUP ?? wf.PENDULUM_LOCAL_SETUP ?? "", ...(validation ? { PENDULUM_VALIDATION: validation } : {}) };
}

// A refresh costs one validation. Two fresh clones can save more than it costs.
const REFRESH_AFTER = 2;

// How many waiting starts have a place ahead of this refresh, independent of this loop's cap.
function peerStarts(box, ahead) {
  const peers = box.waiting.filter(ahead).sort((a, b) => Number(a.issue === null) - Number(b.issue === null));
  if (!box.cpu) return Math.min(peers.length, box.places);
  const first = peers.findIndex((peer, i) => i >= box.budget - box.held || !box.cpu.after(peers.slice(0, i), peer));
  return first < 0 ? peers.length : first;
}

// Yield only if returning the slot admits a start ahead of this refresh.
function cacheBlocks(box, waiting, urgent, earned, last) {
  const local = earned ? urgent : waiting;
  const ahead = (w) => !earned || w.issue !== null;
  const open = (room) => Math.min(local, placesBeside(room, urgent, last, 0).open);
  const here = open(box);
  const peers = peerStarts(box, ahead);
  if (here === local && peers === box.waiting.filter(ahead).length) return false;
  const freed = box.withoutCache();
  return open(freed) > here || peerStarts(freed, ahead) > peers;
}

/**
 * A local stage's setup, install and validation sources (inputs.mjs commandSources, #1369), as stageEnv maps them:
 * its setup is PENDULUM_LOCAL_SETUP and its validation PENDULUM_LOCAL_VALIDATION where one is set, else
 * PENDULUM_VALIDATION; this shell's PENDULUM_LOCAL_* wins over the repository's (`machine`), else the layer serve read it
 * from (`from`, settingLayers's).
 */
export function localCommandSources(wf = {}, from = {}, env = process.env) {
  const layer = (k) => (from?.[k] === "variable" ? "variable" : "workflow");
  const local = env.PENDULUM_LOCAL_VALIDATION ?? wf.PENDULUM_LOCAL_VALIDATION;
  const validation = !local ? layer("PENDULUM_VALIDATION") : env.PENDULUM_LOCAL_VALIDATION !== undefined ? "machine" : layer("PENDULUM_LOCAL_VALIDATION");
  return { setup: env.PENDULUM_LOCAL_SETUP !== undefined ? "machine" : "workflow", install: "workflow", validation };
}

/** The settings beside max_parts a reader of an Objective's state gives readFacts (reconcile.mjs stateSettings), from resolveInputs's. */
export const stateInputs = (inputs) => ({ autoMerge: inputs.autoMerge, pauseMs: inputs.claimPauseMs });

/**
 * `pendulum wait`'s refresh of the repository's settings (lib/wait.mjs waitQueue `refresh`): `read` is repoSettings's
 * read, `say(notes, key)` says its notes once a key (noteKey). Answers `{maxParts, settings}` read now, or null to keep
 * the last (`was`) when a read did not get through (a failed workflow or variables read would leave only a lower
 * layer's, and flip the settings back at the next good one); a steady refusal of the variables passes. A change from
 * `was` is said.
 */
export function settingsRefresh(read, { say = (notes) => notes.forEach((n) => log(n)) } = {}) {
  return async (was) => {
    const r = await read();
    say(r.notes, noteKey(r));
    if (was && ![r.reads.workflow, r.reads.variables].every((x) => ["read", "none", "refused"].includes(x))) return null;
    if (!was && r.reads.workflow === "failed") return null;
    const next = { maxParts: r.inputs.maxParts, settings: stateInputs(r.inputs) };
    const shown = (x) => JSON.stringify({ max_parts: x.maxParts, auto_merge: !!x.settings?.autoMerge, claim_pause_ms: x.settings?.pauseMs });
    if (was && shown(was) !== shown(next)) say([`the repository's settings changed (${shown(was)} → ${shown(next)}): each watched Objective is read again under them`]);
    return next;
  };
}

/**
 * The key repoSettings's notes are said once by (`pendulum wait`): how each read went when one did not get through, so
 * the same failure with another error's words is not said again; else the notes themselves.
 */
export const noteKey = (r) => ([r.reads.workflow, r.reads.variables].some((x) => x === "failed" || x === "refused") ? `reads ${r.reads.workflow} ${r.reads.variables}` : r.notes.join("\n"));

/** What a reader says when the repository's variables are not read: the workflow's values stand. */
const variablesUnreadNote = (why) => `the repository's variables could not be read (${why}), so a PENDULUM_* variable that sets max_parts or another setting is not taken here and the workflow's values stand; the dispatcher takes them`;

/**
 * The repository's settings for a command that reads an Objective's state from GitHub outside serve (#1312): one read
 * of .github/workflows/pendulum.yml on the default branch (the contents API, so it runs outside a clone too) and one of
 * the repository's variables, resolved by settingsEnv. Returns `{inputs, reads, notes}`: `reads` says how each read went
 * (`workflow`: read, none or failed; `variables`: read, refused, failed or, after a failed workflow read, unread), and
 * `notes` names each that did not get through and what stands instead, for the command to say in its output. A workflow
 * that cannot be read or parsed leaves this shell's values and Pendulum's defaults (#1312); variables that
 * cannot be read, the workflow's.
 * `readWorkflow` answers the file's text (null when it has none) and `readVariables` github.mjs repositoryVariables's
 * answer; both throw on a failed read. `read`: options for the two GitHub reads (a deadline, a signal).
 */
export async function repoSettings(repoFull, { token, env = process.env, read = {}, readWorkflow = null, readVariables = null } = {}) {
  const repo = repoOf(repoFull);
  readWorkflow ??= async () => {
    try {
      const file = await rest(`repos/${repo.full}/contents/.github/workflows/pendulum.yml`, { token, ...read });
      return typeof file?.content === "string" ? Buffer.from(file.content, "base64").toString("utf8") : "";
    } catch (e) {
      if (e?.status === 404 && !e.rateLimited) return null;
      throw e;
    }
  };
  readVariables ??= () => repositoryVariables(repo, { token, ...read });
  const shellOnly = (why) => ({ inputs: resolveInputs({ args: { repo: repoFull }, env }), reads: { workflow: "failed", variables: "unread" }, notes: [`the repository's settings could not be read (${why}), so max_parts, auto_merge, claim_pause_hours and the rest are this shell's or Pendulum's defaults here, which may not be the dispatcher's`] });
  const notes = [];
  const reads = { workflow: "read", variables: "read" };
  let workflow = {};
  try {
    const text = await readWorkflow();
    if (text === null) {
      reads.workflow = "none";
      notes.push(`the default branch has no .github/workflows/pendulum.yml (or it is not visible to this token): its settings are the repository's variables over Pendulum's defaults`);
    } else workflow = workflowEnv(text, { warn: (line) => notes.push(line) });
  } catch (e) {
    return shellOnly(`the default branch's .github/workflows/pendulum.yml: ${String(e?.message || e).slice(0, 160)}`);
  }
  let variables = {};
  try {
    const r = await readVariables();
    if (r?.refused) {
      reads.variables = "refused";
      notes.push(variablesUnreadNote(`HTTP ${r.refused}: the token has no Variables: read`));
    } else variables = r?.vars ?? {};
  } catch (e) {
    reads.variables = "failed";
    notes.push(variablesUnreadNote(String(e?.message || e).slice(0, 160)));
  }
  return { inputs: resolveInputs({ args: { repo: repoFull }, env: settingsEnv({ workflow, variables, env }) }), reads, notes };
}

/** How often serve tries a refused local token again (a 401 GitHub gave for a moment). */
export const REFUSED_PROBE = { ms: 60_000 };

/**
 * What serve does at a tick while GitHub refuses the local token `refused` (Local.serve), `now` being the token its source
 * gives at `at` (ms): "check" a new token (one not yet tried, or tried when its check could not tell and `againAt` has
 * come), "probe" the refused one again once `probeAt` has come and the source still gives it, else "wait".
 */
export function tokenStep({ refused, now, tried, againAt, probeAt, at }) {
  if (now && now !== refused && (now !== tried || at >= againAt)) return "check";
  if (now === refused && at >= probeAt) return "probe";
  return "wait";
}

/**
 * What a dispatch that failed with a 401 leads to, once the local token was read again (`taken`: GitHub took it, false
 * when it refused it, null for any other answer or a failure that was no 401): "refused" (no new work until it is
 * renewed); "rerun" the tick's dispatch, once (`again`), when GitHub took it (a 401 for a moment) and serve is not
 * stopping; else "failed".
 */
/**
 * serve's record after a tick that took no token (Local.serve): a token from the source other than the refused one is
 * `tried`; a check that failed (`failed`, checkToken's error) is tried again at `againAt`, a minute on when it could not
 * tell (`again`), else not until the source gives another (Infinity).
 */
export const tokenMiss = ({ refused, now, tried, againAt }, failed = null, at = Date.now()) => ({ tried: now !== refused ? now : tried, againAt: failed ? (failed.again ? at + REFUSED_PROBE.ms : Infinity) : againAt });

export const after401 = (taken, again, stopping = false) => (taken === false ? "refused" : taken && again && !stopping ? "rerun" : "failed");

/** Where the local token comes from, to name in a log line: the variable or the file, never the value. */
const tokenSource = (repoFull) => (process.env.PENDULUM_LOCAL_TOKEN ? "PENDULUM_LOCAL_TOKEN (then start serve again)" : tokenFile(repoFull));

/** Whether a listed repository's `permissions` (its person's, as GitHub lists them) let that person push to it. */
const personPushes = (p) => !!(p.push || p.maintain || p.admin);

/**
 * The token can write to this repository and nothing else. A fine-grained token lists another private repository only
 * when it was granted it, so any listed private one but this refuses it outright, with no probe. It also lists every
 * public repository it may read, with its person's permissions on each, not the token's. The token can push only where
 * its person can, and can open issues on a public repository only when it was granted it, which needs that repository
 * to share its resource owner with this one. So a listed public repository is probed when its person can push to it
 * (push, maintain or admin), when this repository's owner owns it, or when it is listed with no permissions; others are
 * out of its write reach. A probe is an issue with no title, refused before anything is created, with 422 where the token
 * may write and 403 or 404 where it may not. A listing that fails, more than `max` repositories to probe
 * (PENDULUM_LOCAL_TOKEN_PROBE_MAX), or a probe that gets any other answer refuses the token, since its reach is then
 * unknown; that error carries `again`, as a check worth making again later. GitHub's rate limit on a probe ends the
 * check there: one probe at a time, each thrown at once rather than waited out, and no probe after it. Its reads are
 * tokenCheckSteps', made on GitHub with the token.
 */
export function checkToken(repoFull, token, { max = LOCAL_BOUNDS.PENDULUM_LOCAL_TOKEN_PROBE_MAX.fallback } = {}) {
  return drive(tokenCheckSteps(repoFull, token, max), (step) => (step.read === "repos" ? rest("user/repos?per_page=100", { token, paginate: true }) : rest(`repos/${step.name}/issues`, { token, method: "POST", body: {}, noRateWait: true })));
}

/**
 * checkToken's reads as steps (steps.mjs): `{read: "repos"}`, the repositories the token lists, then `{read: "probe",
 * name}`, one write probe at a time; each answered with GitHub's data or its refusal thrown in. Its whole check is here:
 * what refuses the token, what is probed and when the probes stop.
 */
export function* tokenCheckSteps(repoFull, token, max) {
  if (!fineGrainedToken(token)) throw new Error(NOT_FINE_GRAINED);
  const unknownReach = (message) => Object.assign(new Error(message), { again: true });
  let reach;
  try {
    reach = yield { read: "repos" };
  } catch (e) {
    throw unknownReach(`the repositories the local token can reach could not be listed (${e.rateLimited ? "GitHub's rate limit" : e.status || String(e.message).slice(0, 80)}), so its reach is not verified`);
  }
  const others = (Array.isArray(reach) ? reach : []).filter((r) => !sameRepo(r?.full_name, repoFull));
  const secret = others.filter((r) => r.private === true).map((r) => r.full_name);
  if (secret.length) throw new Error(`the local token can reach ${secret.length} other private repositor${secret.length === 1 ? "y" : "ies"} (${secret.slice(0, 3).join(", ")}${secret.length > 3 ? ", ..." : ""}); limit it to ${repoFull}`);
  const owner = repoFull.split("/")[0].toLowerCase();
  const sameOwner = (r) => String(r.full_name).split("/")[0].toLowerCase() === owner;
  const toProbe = others.filter((r) => !r.permissions || typeof r.permissions !== "object" || personPushes(r.permissions) || sameOwner(r)).map((r) => r.full_name);
  if (toProbe.length > max) throw new Error(`the local token lists ${toProbe.length} other repositories it could write to, more than the ${max} Pendulum probes for write access (PENDULUM_LOCAL_TOKEN_PROBE_MAX); make a token whose repository access is limited to ${repoFull}, or raise the setting`);
  const writable = [];
  const unknown = [];
  for (const name of toProbe) {
    let status = 201;
    try {
      yield { read: "probe", name };
    } catch (e) {
      status = e.rateLimited ? "rate limited" : e.status || 0;
    }
    if (status === 422 || status === 201) writable.push(name);
    else if (status !== 403 && status !== 404) unknown.push(`${name}: ${status || "no answer"}`);
    if (status === "rate limited") break;
  }
  if (writable.length) throw new Error(`the local token can write to ${writable.length} other repositor${writable.length === 1 ? "y" : "ies"} (${writable.slice(0, 3).join(", ")}${writable.length > 3 ? ", ..." : ""}); limit it to ${repoFull}`);
  if (unknown.length) throw unknownReach(`the local token's write access to ${unknown.length} other repositor${unknown.length === 1 ? "y" : "ies"} could not be probed (${unknown.slice(0, 3).join(", ")}${unknown.length > 3 ? ", ..." : ""}); try again`);
}

/**
 * serve's pendingReviews on one open PR of an Objective, from what reconcile decided on its facts (`decision`): the
 * review it is due, or null. Due when the review is the Objective's next action: its PR's review label is on, or it is
 * the answer pass of a Question its PR asks, marked ready (#339). `routed`: the Objective is this route's; `hold`: an
 * activation of a draft that does not count (stop.mjs draftActivationHold).
 */
export const reviewDue = ({ decision, routed, hold }) => routed && !hold && startStage(decision) === "review";

/** The review or answer pass reconcile decides on `facts` (with `pr`, the PR as its own read gave it, when given), or null for any other action. */
export function reviewAsked(facts, pr = null) {
  const decision = reconcile(pr ? { ...facts, pr: prFact(pr) } : facts);
  return startStage(decision) === "review" ? decision : null;
}

/**
 * What comes next for an Objective a resume here runs no stage of (resumeOne), from its reconciled `decision` and its
 * open `pr` (null for none): `{next, text}`, `next` one of "merge" (reviewed: the dispatcher's tick merges it),
 * "update" (behind: the dispatcher's tick updates its branch), "wait" (a wait the decision names: the dispatcher's tick
 * takes it on when that ends, to its review again when that is owed), "person" (auto_merge off: a person merges it),
 * "dispatcher" (anything else, a PR gone included: the dispatcher's tick decides), and `text` saying it.
 */
export function resumeLeaves(decision, pr) {
  const a = decision?.action;
  const why = decision?.why ?? "unread";
  if (!pr) return { next: "dispatcher", text: `it has no open PR (${decision?.state ?? "state unread"}: ${why}); the dispatcher's tick decides what is next` };
  const on = `PR #${pr.number}`;
  if (a === "merge") return { next: "merge", text: `${on} is reviewed; the dispatcher's next tick takes it to its merge, in the merge order` };
  if (a === "update branch") return { next: "update", text: `${on} is behind its base; the dispatcher's next tick updates its branch, in the merge order` };
  if (a === "wait") return { next: "wait", text: `${on} waits (${why}); the dispatcher's tick takes it on when that ends, to its review again when one is owed` };
  if (a === "nothing") return { next: "person", text: `${on}: ${why}` };
  return { next: "dispatcher", text: `${on} is ${decision?.state ?? "unread"} (${why}); the dispatcher's tick takes it on` };
}

/**
 * The stage an Objective's state calls for when a loop takes it up (serve's resume, `pendulum run`), from reconcile's
 * decision on its facts: "review" when its review (or a Question's answer pass on its PR) is next; "work" when its work
 * is (a start, an answer pass, a send-back's rebase, a lost stage this machine resumes); "merge" while it is In review
 * with nothing to run (reviewed, waiting for its merge); else null.
 */
export function stageFor(decision) {
  const stage = startStage(decision);
  if (stage) return stage;
  if (decision?.state === "Running") return "work";
  if (decision?.state === "In review") return "merge";
  return null;
}

/**
 * Reconcile's decision on an Objective a loop here takes up (serve's resume, `pendulum run`), from its `facts` (read
 * with `resume`), for the loop whose holder is `own`: a live lease left by a loop of this machine whose process is gone
 * (deadHereHolder) runs nothing, so it is read as expired. A stage that ended with its exit record is gone on from by
 * that record (a delivered work's review); one with none is a stage lost here, resumed.
 */
export function resumeDecision(facts, own) {
  const { lease } = facts;
  const unread = [lease, facts.ledger].find((r) => r?.unread);
  if (unread) throw Object.assign(new Error(unread.why ?? "The Objective's records could not be read."), { unread: true });
  const dead = lease?.live && deadHereHolder(lease.holder, { own });
  return reconcile(dead ? { ...facts, lease: { ...lease, live: false } } : facts);
}

/**
 * Stop the harness runs a dead stage of this Objective left on this machine (proc.mjs reapRecorded: each named in a
 * file in its stage's usage directory, verified before any signal). Returns how many were stopped.
 */
export function reapLeftRuns(ws) {
  let n = 0;
  let dirs;
  try {
    dirs = readdirSync(ws).filter((d) => d.startsWith("usage-"));
  } catch {
    return 0;
  }
  for (const d of dirs) {
    let files;
    try {
      files = readdirSync(join(ws, d)).filter((f) => GROUP_RECORD.test(f));
    } catch {
      continue;
    }
    for (const f of files) if (reapRecorded(join(ws, d, f))) n += 1;
  }
  return n;
}

export { STAGE_RECORD, liveStage };

const TRANSCRIPT_KEEP_MS = 14 * 24 * 3600_000;

/** Every serve clears expired sessions for the whole machine, even when no Objective closed in its own checkout. */
function sweepTranscripts(home, harness, cutoff) {
  const root = join(pendulumKeyDir(home), "transcripts");
  // Every sandbox denies ~/.config/pendulum by its literal path, outside the harness's own login.
  if (!plainDir({ root: home, parts: relative(home, root).split("/") })) throw new Error(`a link leads to ${root}`);
  const exposed = keyDirExposedBy(harness, process.env, home);
  if (exposed) throw new Error(`${root} is inside the harness home ${exposed}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st?.isDirectory() && st.mtimeMs <= cutoff) removeTree(dir);
  }
  return root;
}

/** stageRelay redacts stage.log on write. saveTranscript publishes all harnesses' sessions only after masking. */
async function keepTranscripts(root, repo, ws, closedAt) {
  let kept;
  try {
    for (const usage of usageDirs(ws)) {
      if (!lstatSync(usage, { throwIfNoEntry: false })?.isDirectory()) continue;
      const dest = (name) => {
        // One archive per close: a cleanup that could not remove the folder copies over its own files the next time.
        kept ??= join(root, `${repo.owner}.${repo.name}-${basename(ws)}-${closedAt.getTime()}`);
        const dir = join(kept, basename(usage));
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return join(dir, name);
      };
      const logFile = join(usage, "stage.log");
      if (lstatSync(logFile, { throwIfNoEntry: false })?.isFile()) copyFileSync(logFile, dest("stage.log"));
      const transcript = join(usage, "transcript");
      if (lstatSync(transcript, { throwIfNoEntry: false })?.isDirectory()) await cp(transcript, dest("transcript"), { recursive: true, filter: plainOnly });
      for (const name of MASKED_FILES) {
        const bytes = readMarked(usage, name);
        if (bytes) writeOwn(dest(name), bytes);
      }
    }
  } finally {
    // Even a partial copy ages from the issue's close, however long serve was stopped.
    if (kept) utimesSync(kept, closedAt, closedAt);
  }
}

/** Whether a stage running `script` with this env relays the gateway key: the work and review stages that opt it in. */
export const relaysGatewayKey = (script, env) => (script === "worker.mjs" || script === "review.mjs") && parseWorkerSecrets(input("worker_secrets", { env })).entries.some((e) => RELAYED_NAMES.includes(e.name));

/**
 * Remove the gateway relay socket directories dead stages of this Objective left (lib/worker-relay.mjs handSocketDir's
 * record in each usage directory): a stage whose process (STAGE_RECORD) is gone, or, where it never started, whose loop is.
 * A live one, or one whose process cannot be told, is left. Returns how many were removed.
 */
export function reapSocketDirs(ws, opts = {}) {
  let n = 0;
  let dirs;
  try {
    dirs = readdirSync(ws).filter((d) => d.startsWith("usage-"));
  } catch {
    return 0;
  }
  for (const d of dirs) {
    const usageDir = join(ws, d);
    const rec = readSocketDirRecord(usageDir);
    if (!rec) continue;
    let stage = null;
    try {
      stage = JSON.parse(readFileSync(join(usageDir, STAGE_RECORD), "utf8"));
    } catch {
      // never started, or ended
    }
    if (sameProcess(stage ?? rec.owner) !== false) continue;
    if (dropSocketDir(usageDir, opts)) n += 1;
  }
  return n;
}

/**
 * Objective `issue`'s latest stage on this machine, read from its own files in `checkout`'s `.pendulum/<issue>/` with no
 * GitHub call (#1019), so an owner can tell a live stage from a stalled card while GitHub holds its writes: {issue, stage
 * (work, review, null for none here), running (its process lives: liveStage), pid, release (the Pendulum it runs on, while
 * it runs), started (ms), now (what it is doing,
 * from its harness's own stream: progress-card's words), lastActivity (ms: the stream's last line), commit (its latest
 * commit since it began: session.mjs latestCommit)}.
 */
export function localStageStatus(checkout, issue, { now = Date.now() } = {}) {
  const ws = join(checkout, ".pendulum", String(issue));
  const live = liveStage(ws);
  let dirs;
  try {
    // Oldest first by start time, whatever the stage: usage-<stage>-<time>.
    const startOf = (d) => d.split("-").slice(2).join("-");
    dirs = readdirSync(ws).filter((d) => d.startsWith("usage-")).sort((a, b) => (startOf(a) < startOf(b) ? -1 : startOf(a) > startOf(b) ? 1 : 0));
  } catch {
    dirs = [];
  }
  const dir = live ? basename(dirname(live.file)) : dirs.at(-1);
  if (!dir) return { issue, stage: null, running: false, pid: null, release: null, started: null, now: null, lastActivity: null, commit: null };
  // usage-<stage>-<ISO time with : and . as ->, as startStage names it.
  const [, stage, y, mo, dT, mi, se, msZ] = dir.split("-");
  const started = Date.parse(`${y}-${mo}-${dT}:${mi}:${se}.${msZ}`);
  // The harness's stream, replayed on its own times: what it last did, and when.
  let at = 0;
  let last = null;
  const tracker = harnessActivity(() => at);
  let text;
  try {
    text = readFileSync(join(ws, dir, "events.jsonl"), "utf8");
  } catch {
    text = "";
  }
  for (const line of text.split("\n")) {
    let t;
    try {
      const e = JSON.parse(line);
      // Claude Code stamps its own lines `timestamp`, the lines it relays `written_at`.
      t = Date.parse(e?.timestamp ?? e?.written_at);
    } catch {
      continue;
    }
    if (Number.isFinite(t)) at = last = t;
    tracker.feed(line);
  }
  // A stream whose lines carry no time of their own (Codex's): the file's last write.
  if (last === null && text) last = statSync(join(ws, dir, "events.jsonl")).mtimeMs;
  at = now;
  const snap = tracker.snapshot();
  const doing = (live && stageWait(join(ws, dir))) || (!snap.events ? "starting" : snap.ended ? "its harness run ended" : snap.waiting ? `waiting on ${waitingText(snap)}` : snap.lastTool ? `last tool: ${snap.lastTool}` : "working");
  return { issue, stage: stage ?? null, running: !!live, pid: live?.pid ?? null, release: live?.release ?? null, started: Number.isFinite(started) ? started : null, now: doing, lastActivity: last, commit: latestCommit(join(ws, "repo"), Number.isFinite(started) ? started : 0) };
}

/**
 * Where each serve on this machine names its own process, loop, release, checkout and repository (Local.serve): one
 * record per checkout it ran from, in Pendulum's cache, so a command in any clone finds the serves of its repository.
 */
export const servesDir = (home = homedir()) => join(home, ".cache", "pendulum", "serves");

/** The serve record of `checkout` (a clone's top, canonical as cloneTop gives it) in servesDir. */
export const serveRecordFile = (checkout, home = homedir()) => join(servesDir(home), `${createHash("sha256").update(checkout).digest("hex")}.json`);

/** A serve record as its view (localServeStatus), or null when it is none. */
function serveView(rec) {
  if (!rec || typeof rec !== "object") return null;
  const same = sameProcess(rec);
  return { running: same === null ? null : same, pid: rec.pid ?? null, holder: rec.holder ?? null, release: rec.release ?? null, since: Number.isFinite(rec.since) ? rec.since : null, settingsAt: Number.isFinite(rec.settingsAt) ? rec.settingsAt : null, checkout: typeof rec.checkout === "string" ? rec.checkout : null, repo: typeof rec.repo === "string" ? rec.repo : null };
}

const readRecord = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/**
 * The serve of `checkout` on this machine, from the record it writes at each start (serveRecordFile), with no GitHub
 * call: {running (its process lives: sameProcess; null when that cannot be told), pid, holder, release, since (ms),
 * settingsAt (ms of its last settings read that got through, while later ones fail; else null), checkout, repo}, or
 * null when no serve ever ran there.
 */
export function localServeStatus(checkout, { home = homedir() } = {}) {
  return serveView(readRecord(serveRecordFile(checkout, home)));
}

/**
 * The serve that takes up `repo`'s local Objectives on this machine, as a command run in clone `checkout` (null outside
 * one) sees it: this clone's own (localServeStatus) while it runs or may, else a live serve of the same repository from
 * any other checkout here (one whose process is known to run first), else this clone's record (null: none ran here;
 * undefined outside a clone). Each view names its `checkout`; a file there that is no record (one being written) is none.
 */
export function repoServe({ checkout = null, repo, home = homedir() }) {
  // A clone's record names its repository: a clone of another one (--repo naming a different repository) has no serve of this one.
  const record = checkout ? localServeStatus(checkout, { home }) : undefined;
  const own = record && record.repo && !sameRepo(record.repo, repo) ? null : record;
  if (own && own.running !== false) return own;
  let names;
  try {
    names = readdirSync(servesDir(home));
  } catch {
    names = [];
  }
  const live = names.map((n) => serveView(readRecord(join(servesDir(home), n)))).filter((v) => v && v.running !== false && v.checkout !== checkout && sameRepo(v.repo, repo));
  return live.find((v) => v.running) ?? live[0] ?? own;
}

/** repoServe's view, run in clone `checkout`, as one line, times in this machine's zone. */
export function localServeText(s, { now = Date.now(), checkout = null } = {}) {
  if (!s) return "serve: none has run in this clone, and none of this repository runs on this machine\n";
  const at = s.since ? ` since ${clockText(s.since, { date: now - s.since >= 12 * 3600_000 })}` : "";
  const stale = s.settingsAt ? `; ${settingsAgeText(s.settingsAt, now)}` : "";
  const where = s.checkout && s.checkout !== checkout ? ` from ${s.checkout}` : "";
  return s.running === false ? `serve: not running (it last ran ${s.release}, pid ${s.pid}${at})\n` : `serve: ${s.running ? "running" : "probably running"} ${s.release} (pid ${s.pid})${where}${at}${stale}\n`;
}

/** The age of serve's settings while its reads of them fail (`at`: the last read that got through), for its tick line and status. */
export const settingsAgeText = (at, now = Date.now()) => (Number.isFinite(at) ? `settings last read ${minutesText(Math.max(0, now - at))} ago, later reads failed` : "settings unread, reads failing");

/**
 * Serve's settings read (refreshSettings) against the one before: `read` committedWorkflowNow's, `failed` null or the
 * first failure of a run of them ({at, cause}), `readAt` when the last read got through (serve's start when none has).
 * Returns the next {failed, readAt} and the line to log, if any: a failure once, with its cause, until a read gets
 * through, and that one once, with how old the settings serve kept had grown (`staleMs`). A failed read leaves `readAt` as it was,
 * so the next tick tries again; one that gets through sets it to `now`, and the next waits the settings interval.
 */
export function settingsReadStep({ read, failed, readAt, branch, now }) {
  if (read.unfetched) {
    if (failed) return { failed, readAt, line: null };
    const kept = Number.isFinite(readAt) ? `it read ${minutesText(Math.max(0, now - readAt))} ago` : "it has";
    return { failed: { at: now, cause: read.cause ?? null }, readAt, line: `settings: origin/${branch} could not be fetched${read.cause ? ` (${read.cause})` : ""}; serve keeps the settings ${kept}, and tries again at each tick` };
  }
  if (!failed) return { failed: null, readAt: now, line: null };
  const staleMs = Math.max(0, now - (Number.isFinite(readAt) ? readAt : failed.at));
  return { failed: null, readAt: now, staleMs, line: `settings: origin/${branch} read again; the settings serve kept were ${minutesText(staleMs)} old` };
}

/** localStageStatus's view as text, times in this machine's zone. */
export function localStageText(v, { now = Date.now() } = {}) {
  if (!v.stage) return `#${v.issue}: no stage of this Objective has run on this machine\n`;
  // A time of another day names its date.
  const when = (t) => clockText(t, { date: now - t >= 12 * 3600_000 });
  const ago = (t) => `${when(t)} (${minutesText(Math.max(0, now - t))} ago)`;
  return [
    `#${v.issue}: ${v.stage} stage on this machine, ${v.running ? `running (pid ${v.pid}${v.release ? `, on ${v.release}` : ""})` : "not running"}${v.started ? `, started ${when(v.started)}` : ""}`,
    `  now: ${v.now}`,
    `  last activity: ${v.lastActivity ? ago(v.lastActivity) : "none recorded"}`,
    `  latest commit: ${v.commit ? `${v.commit.sha} at ${when(v.commit.at)}: ${v.commit.subject}` : "none since it started"}`,
  ].join("\n") + "\n";
}

/** What a start says when it finds a stage of the Objective running here (liveStage), and how to clear it. */
export const liveStageLine = (issue, live) =>
  live.sure
    ? `#${issue}: a stage of this Objective is running on this machine (pid ${live.pid}); stop it (kill ${live.pid}, which pauses it) or let it end`
    : `#${issue}: ${live.file} names pid ${live.pid} as a running stage of this Objective, and this machine cannot tell whether it still is; if pid ${live.pid} is no Pendulum worker, delete that file`;

/** A GitHub read, tried `tries` times with a growing wait; then an error that names it and says nothing was started. */
async function retried(what, fn, { tries = 3, waitMs = 2_000 } = {}) {
  for (let i = 1; ; i += 1) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw new Error(`${what} failed ${tries} times (${String(e?.message || e).slice(0, 160)}); nothing was started, run it again`, { cause: e });
      await new Promise((r) => setTimeout(r, waitMs * i));
    }
  }
}

/**
 * serve's line for the Queued Objectives it does not take because they lack pendulum:local (dispatch's `unrouted`): how
 * many, which, and what to do. `action`: actionState's answer, "live" (the Action takes them) or null (unread).
 */
export function unroutedLine(numbers, action) {
  const n = numbers.length;
  const shown = numbers.slice(0, 10).map((x) => `#${x}`).join(", ") + (n > 10 ? ` and ${n - 10} more` : "");
  const head = `${n} queued Objective${n === 1 ? "" : "s"} without ${LOCAL_LABEL} (${shown})`;
  if (action !== "live") return `${head}: this loop takes only Objectives labelled ${LOCAL_LABEL}, and whether an Action runs them could not be read; add ${LOCAL_LABEL} to one to run it on this machine`;
  return `${head} ${n === 1 ? "is" : "are"} the Action's: its pendulum.yml workflow is active. To run one on this machine instead, add ${LOCAL_LABEL} to it. (For a repository whose Action should run none, setup.mjs --apply workflow --route local sets the local route; serve --all with the Action active would race it for every Objective without ${LOCAL_LABEL})`;
}

/**
 * Whether GitHub's Action runs Objectives in `repo` (#455): "none" on the local route (`route`, the workflow's
 * PENDULUM_ROUTE, #1227), where the Action takes no Objective, with no read; else from the repository's workflow list
 * (one read): "live" when it lists .github/workflows/pendulum.yml as active, "none" when it lists it disabled or
 * deleted, or answers with the whole list and no such workflow; null for anything else (a failed read, a 404 or 403 a
 * token without Actions read gets, a list cut short, an unknown state): unknown, which changes nothing.
 */
export async function readActionState(repo, opts, { route = "" } = {}) {
  if (localRoute(route)) return actionStateOf(null, { route });
  return actionStateOf(await rest(`repos/${repo.full}/actions/workflows?per_page=100`, { ...opts, noRateWait: true }).catch(() => null), { route });
}

/** readActionState's answer from the route and the repository's workflow `list` as GitHub answers it (null when unread). */
export function actionStateOf(list, { route = "" } = {}) {
  if (localRoute(route)) return "none";
  if (!list || !Array.isArray(list.workflows)) return null;
  const w = list.workflows.find((x) => x?.path === ".github/workflows/pendulum.yml");
  if (!w) return Number(list.total_count) === list.workflows.length ? "none" : null;
  return w.state === "active" ? "live" : /^(disabled_\w+|deleted)$/.test(w.state ?? "") ? "none" : null;
}

/** A probe run's usage directory, in its own folder. */
const usageDirOf = (ws) => join(ws, "usage-probe");

/**
 * `pendulum doctor --probe` and setup's last step (#805): the sandbox probe for the clone `checkout` (Local.sandboxProbe),
 * with the loop's harness as serve would take it. Returns the probe record.
 */
export async function probeHere({ checkout, repo = null }) {
  const l = new Local({ checkout, repo });
  l.harness = (process.env.PENDULUM_HARNESS || l.wf.PENDULUM_HARNESS || "claude").toLowerCase();
  return l.sandboxProbe();
}

/** The start's line when this plugin, which runs every stage here, is older than the release the committed workflow pins; else null. */
export function pluginLine(committed) {
  const c = committed?.text ? pluginVersionCheck(committed.text, PENDULUM_VERSION, () => runningPendulum().commit) : null;
  return c?.status === "WARN" ? `${c.detail}; ${c.fix}` : null;
}

export class Local {
  constructor(flags) {
    // This process is the local backend: the dispatcher it runs in-process routes pendulum:local Objectives here.
    process.env.PENDULUM_LOCAL = "1";
    if (flags.all) process.env.PENDULUM_LOCAL_ALL = "1";
    // Canonical, so every sandbox path derived from it is real (lib/local.mjs refuses one that resolves elsewhere).
    ({ checkout: this.dev, repoFull: this.repoFull } = repoCheckout(flags, { required: true, command: flags._?.[0] ?? "doctor" }));
    this.verbose = !!flags.verbose;
    this.repo = repoOf(this.repoFull);
    // The workflow's settings as committed on the default branch (#122), never this working tree's, whatever branch is
    // checked out: as the Action runs the reviewed workflow. A working tree that differs is named (doctor too).
    const committed = committedWorkflowEnv(this.dev);
    // serve reads the default branch's workflow again at each tick (refreshSettings), and follows its Pendulum pin (followPin).
    this.settingsBranch = committed.branch;
    this.nodeRange = committed.nodeRange;
    this.pins = committed.pins || [];
    // A workflow that does not parse holds settings no one can read (protected paths, maintainers, caps): nothing starts.
    if (committed.parseError) throw new Error(`local mode reads its settings from the default branch's .github/workflows/pendulum.yml: ${committed.error}; fix the file on ${committed.branch} and start again`);
    if (committed.error) log(`local mode reads its settings from the default branch's .github/workflows/pendulum.yml: ${committed.error}, so it uses none`);
    for (const line of workflowDriftLines(readWorkflowEnv(this.dev), committed)) log(line);
    const plugin = pluginLine(committed);
    if (plugin) log(plugin);
    // The workflow file is repository content: only its settings reach a stage, never a name Pendulum reads as its own
    // control (#119). Every other PENDULUM_* name in it is dropped and named here (doctor warns too).
    const wf = workflowSettings(committed.wf);
    if (wf.dropped.length) log(`.github/workflows/pendulum.yml: ${wf.dropped.join(", ")} ${wf.dropped.length === 1 ? "is" : "are"} no Pendulum setting; left out of every stage`);
    this.workflowWf = wf.kept;
    this.wf = wf.kept;
    takeZone(this.wf);
    takeRoute(this.wf);
    this.token = localToken(this.repoFull);
  }

  /**
   * Whether the Action runs Objectives here (readActionState, for this loop's repository, --repo's when given), read at
   * most once per settings interval (SETTINGS_EVERY_MS) and kept across an unknown read. Said when it is first known and
   * when it changes: with none, the Objectives this loop picks without pendulum:local get the label (dispatch `adopt`).
   */
  async actionState() {
    const every = this.settingsEveryMs ?? SETTINGS_EVERY_MS;
    // The local route is the workflow's own word (refreshSettings keeps it current): no read, and none kept past it.
    const route = localRoute(this.wf?.PENDULUM_ROUTE);
    if (!route && this.actionReadAt !== undefined && Date.now() - this.actionReadAt < every) return this.action ?? null;
    this.actionReadAt = route ? undefined : Date.now();
    const now = await readActionState(this.repo, this.opts ?? { token: this.token }, { route: this.wf?.PENDULUM_ROUTE });
    if (now === null) {
      if (this.action === undefined && !this.actionUnreadSaid) log(`whether GitHub's Action runs Objectives in ${this.repoFull} could not be read (its pendulum.yml workflow): this loop takes only those labelled ${LOCAL_LABEL} until it can`);
      this.actionUnreadSaid = true;
      return this.action ?? null;
    }
    if (now !== this.action || route !== this.actionRoute) {
      if (now === "none") log(`no Action runs Objectives in ${this.repoFull} (${route ? "the workflow's PENDULUM_ROUTE is local" : "no active pendulum.yml workflow"}): this loop takes the Objectives without ${LOCAL_LABEL} too, and labels each ${LOCAL_LABEL} as it picks it`);
      else if (this.action === "none") log(`GitHub's Action runs Objectives in ${this.repoFull} now (its pendulum.yml workflow is active): it takes the Objectives without ${LOCAL_LABEL}; those labelled ${LOCAL_LABEL} stay this machine's`);
    }
    this.action = now;
    this.actionRoute = route;
    return now;
  }

  /**
   * Pendulum's mark of the pendulum:local label this process itself put on `issue` (serve's pick or `pendulum run`, left in
   * `unmarked` when its own write could not be made: a failed post, a timeline that did not show the event yet), written
   * at the lease's start and its heartbeats (lib/local.mjs markLocalRoute), so the scorer counts the label as Pendulum's.
   * Only those: Pendulum posts as the developer here, so any other pendulum:local label of this login may be their own,
   * and stays a person's action. Ends when the mark is there, a person put the label on now, or after MARK_TRIES reads
   * that show no such label event; an adoption whose loop stopped first stays unmarked, a person's action in the score.
   */
  async backfillMark(issue, opts = this.opts ?? { token: this.token }) {
    if (!this.unmarked?.has(issue)) return;
    const tries = (this.markTries ??= new Map());
    const r = await markLocalRoute(this.repo, issue, opts, { check: true, timeline: (repo, n, opts) => timelineOf(repo, n, { ...opts, cache: (this.timelines ??= new ReadCache()) }) });
    // Ended by its caller (withLease's heartbeat at its stage's end): no try.
    if (opts.stopSignal?.aborted) return;
    const tried = (tries.get(issue) ?? 0) + 1;
    tries.set(issue, tried);
    if (markOver(r, tried)) {
      this.unmarked.delete(issue);
      if (!r.marked && !r.person) log(`#${issue}: Pendulum's mark of its ${LOCAL_LABEL} label is still not written after ${tried} tries (${r.why}); the label counts as a person's action`);
      return;
    }
    if (tried === 1) log(`#${issue}: Pendulum's mark of its ${LOCAL_LABEL} label is not written yet (${r.why}); tried again at the next heartbeat, up to ${MARK_TRIES} times`);
  }

  /** Labels `issue` pendulum:local, said once, when no Action runs here: `pendulum run` on it, as serve's pick does (#455). */
  async adoptForRun(issue, data) {
    if (hasLocalLabel(data) || (await this.actionState()) !== "none") return;
    await adoptLocal(this.repo, issue, this.opts ?? { token: this.token }).then(
      (m) => {
        if (!m.marked) (this.unmarked ??= new Set()).add(issue);
        log(`#${issue}: labelled ${LOCAL_LABEL}, since no Action runs Objectives here: this machine's loop tends it${m.marked ? "" : `; Pendulum's mark of that label is not written yet (${m.why}), so a later tick of the loop that holds it writes it`}`);
      },
      (e) => log(`#${issue}: ${LOCAL_LABEL} could not be added (${String(e?.message || e).slice(0, 120)}); add it, or no loop tends this Objective's merge while none runs here`),
    );
  }

  /**
   * The settings this loop starts with (#284): the workflow's, under the repository's variables (readVariables, read just
   * before), each named with its layer, this machine's own over both; then what they decide: the harness and its account,
   * what must hold before anything starts, and the App that posts the notices.
   */
  takeSettings() {
    this.startSettings();
    this.harness = (process.env.PENDULUM_HARNESS || this.wf.PENDULUM_HARNESS || "claude").toLowerCase();
    // This machine's declared accounts (lib/accounts.mjs): the loop's harness starts on its default one, checked here as
    // every stage checks them again; a declaration that cannot be used starts nothing, naming the accounts only.
    const accounts = loadAccounts({ home: homedir(), env: process.env, roots: sandboxRoots(this.dev) });
    this.startAccount = accounts.ok ? defaultAccount(accounts, this.harness) : implicitAccount(this.harness);
    // Automatic account choice (#266): this shell's setting only, read once; off, every stage runs on its pin or default.
    const auto = autoAccountSetting(process.env);
    this.auto = auto.on;
    if (auto.problem) log(auto.problem);
    if (auto.on) log(`${AUTO_ACCOUNT_ENV}=1: a stage with no account label starts on a free account of its harness, the one limited least recently, then in turn`);
    this.copilotToken = this.harness === "copilot" ? copilotTokenOf(this.startAccount) : "";
    const problems = accounts.ok ? [] : accounts.problems.map((p) => `account ${p.account} (~/.config/pendulum/accounts.json): ${p.why}`);
    problems.push(...preflight(this.harness, this.repoFull, this.token, this.copilotToken, { wf: this.wf, account: this.startAccount }));
    // Only this process and each stage's host hold the key. Stages ask for both scoped tokens over IPC.
    const startEnv = accountEnv(process.env, this.startAccount);
    const { app, problem } = localApp(startEnv, homedir(), this.harness);
    if (problem) problems.push(problem);
    const gateway = gatewayKeyProblem(startEnv, homedir(), this.harness);
    if (gateway) problems.push(gateway);
    if (problems.length) throw new Error(`local mode cannot start:\n- ${problems.join("\n- ")}`);
    this.logSettings();
    // Handed to each stage's host alone (stage-host.mjs), which mints that stage's notice and reader tokens as this does.
    this.noticeApp = app ? { appId: app.id, privateKey: app.key, owner: this.repo.owner, repo: this.repo.name } : null;
    const cues = () => [input("objective_label", { env: this.wf }), ...settingList(input("red_fix_labels", { env: this.wf }))];
    const compatible = (n) => stageReadsApp(this.ws(n), this.pendulum ??= runningPendulum());
    this.reader = app ? new AppReader({ repo: this.repoFull, login: () => this.token, mint: readerMinter(this.noticeApp), notice: noticeMinter(this.noticeApp), appId: appIdOf(app.id), variable: () => this.appVariable, compatible, cues }) : null;
    this.notice = this.reader?.notice ?? null;
    // `project`: the board's node id from the repository's settings (github.mjs findProject), read when a call is made.
    const settings = () => this.wf || {};
    // Every GET this loop repeats is conditional (rest's `cache`, #715, #996): a page unchanged since its last read answers
    // 304, which GitHub's rate limit does not count. `kept`: each Objective's comments and timeline as last read
    // (reconcile.mjs keptOf), taken while its listing shows it unchanged (keptReads).
    this.timelines = new ReadCache();
    this.kept = new Map();
    this.opts = {
      token: this.token,
      notice: this.notice,
      cache: this.timelines,
      get project() {
        return settings().PENDULUM_PROJECT || "";
      },
    };
    // One holder id per loop: two loops (two boxes, or run beside serve) never share or clear each other's lease. A serve
    // that started again on its workflow's pinned release, in its own process (restartOn), is the same loop and keeps its
    // id: the leases its stages in flight run under stay its own, and it takes those stages up (leftHere).
    this.inherited = inheritedHolder();
    this.holder = this.inherited ?? holderId();
    // Every pass this process makes (its ticks, its stages' children) takes the Objective's lease as this loop.
    setHolder(this.holder);
    // This machine's usage-limit holds, per account (lib/holds.mjs): shared with every serve here and kept across restarts.
    this.holds = accountHolds({ dir: holdsDir(homedir()), onError: (e) => log(`a usage-limit hold could not be kept in ${holdsDir(homedir())} for the machine's other serves (${String(e?.message || e).slice(0, 160)}); this loop still holds it`) });
    this.firstSetup = new Map();
    this.children = new Set();
    // Where the machine's stage budget, its slots and its load are read (lib/machine.mjs): shared by every loop here.
    this.machine = { home: homedir(), proc: "/proc" };
    // <clone>/.pendulum/ never shows up in the developer's git status.
    pendulumDir(this.dev);
  }

  /** The repository's settings this loop starts with: the workflow's, the repository's variables over them (`variables`, readVariables's). */
  startSettings() {
    const layers = settingLayers({ workflow: this.workflowWf, variables: this.variables || {} });
    this.wf = layers.values;
    takeZone(this.wf);
    takeRoute(this.wf);
    this.from = layers.from;
    this.ignoredKey = ignoredLines(layers).join("\n");
  }

  /**
   * The start's settings, logged once nothing stops the start (takeSettings): each one set, named once with its layer,
   * this machine's own included, and each variable ignored. Every setting left at Pendulum's default is named only with
   * --verbose (`verbose`); with none set and none ignored, nothing is said. Then the shell variables this machine does
   * not allow (sayLocalEnv), when there are any.
   */
  logSettings(verbose = this.verbose) {
    const lines = layerLines(settingLayers({ workflow: this.workflowWf, variables: this.variables || {}, machine: machineSettings(process.env) }), { defaults: !!verbose });
    if (lines.length) {
      log(`settings, each over the one below (Pendulum's defaults, the workflow${this.settingsBranch ? ` on origin/${this.settingsBranch}` : ""}, the repository's variables, this machine)${verbose ? "" : "; --verbose names the ones left at Pendulum's defaults too"}:`);
      for (const line of lines) log(`  ${line}`);
    }
    this.sayLocalEnv();
  }

  /**
   * A bounded local setting (inputs.mjs LOCAL_BOUNDS) as this loop takes it now: this machine's environment over the
   * repository's settings; a value it cannot take is its default, logged once.
   */
  bounded(name) {
    const r = localBound(name, process.env[name] ?? this.wf?.[name]);
    if (r.problem && !(this.boundSaid ??= new Set()).has(r.problem)) {
      this.boundSaid.add(r.problem);
      log(r.problem);
    }
    return r.value;
  }

  /**
   * The local token as its source holds it now, for a running loop: "" (with the reason logged, once per reason) when
   * its file is reached through a symbolic link (lib/local.mjs tokenPlaceProblem), so the loop keeps the token it has.
   */
  tokenNow() {
    try {
      const token = localToken(this.repoFull);
      // Read cleanly: a link that comes back later is said again.
      this.tokenPlaceSaid = null;
      return token;
    } catch (e) {
      if (this.tokenPlaceSaid !== e.message) log(`the local token is not read again: ${e.message}`);
      this.tokenPlaceSaid = e.message;
      return "";
    }
  }

  /** The start's token check, unless this loop's own earlier image passed it for this token (checkedBefore). */
  async checkTokenOnce({ check = checkToken, before = checkedBefore, serve = false } = {}) {
    if (before(this.repoFull, this.token)) return;
    for (;;) {
      try {
        return await check(this.repoFull, this.token, { max: this.bounded("PENDULUM_LOCAL_TOKEN_PROBE_MAX") });
      } catch (e) {
        // A loop started while GitHub limits this login (after a reboot, say) waits for the answer, as a running one does.
        if (!serve || !e.again) throw e;
        log(`${e.message}. No Objective starts until it can be checked.`);
        await OUTAGE.sleep(REFUSED_PROBE.ms);
      }
    }
  }

  /** The repository's settings and App id, the token check and the routing label. */
  async init({ serve = false } = {}) {
    // What this process said before it started again (restartOn): the reads below may wait without end.
    if (serve) this.sayReady();
    else {
      const wait = this.nodeWait();
      if (wait) throw new Error(wait);
    }
    await this.startVariables({ serve });
    this.takeSettings();
    await this.checkTokenOnce({ serve });
    if (this.notice) {
      const minted = await this.notice().catch((e) => log(`GitHub: no issues token for ${this.repoFull} (${e.message.slice(0, 200)}). The login writes.`));
      if (minted) {
        const c = noticeAppCheck(minted);
        log(`${c.status} ${c.name}: ${c.detail}`);
        log(this.reader.posts() ? `issue records post as ${minted.appSlug}[bot]` : `the login posts issue records, ${minted.appSlug}[bot] posts notices`);
      }
      await this.startReader();
    }
    // Before any run: a repository that uses Postgres needs PENDULUM_LOCAL_DB=1 here, or its database commands fail (#2601).
    for (const c of localDatabaseChecks({ checkout: this.dev, env: process.env, wf: this.wf })) log(`${c.status} ${c.name}: ${c.detail}${c.status !== "PASS" ? ` — fix: ${c.fix}` : ""}`);
    this.codexSelfTest(this.harness, accountEnv(process.env, this.startAccount));
    await ensureLabel(this.repo, LOCAL_LABEL, "0e8a16", "Pendulum: run this Objective in a developer's local loop, not on Actions", this.opts).catch((e) => log(`label ${LOCAL_LABEL}: ${e.message.slice(0, 120)}`));
    return this;
  }

  /**
   * This process's reads through the App from here on (lib/app-reads.mjs), with what its installation does not let it
   * read named once. No token for it stops nothing: the login reads until one comes.
   */
  async startReader() {
    setAppReader(this.reader);
    const minted = await this.reader.renew();
    if (!minted) return;
    const lacks = readerLacks(minted.permissions);
    log(`GitHub is read with ${minted.appSlug}[bot]'s own rate limit where the answer is the same for it${lacks.length ? `; the App lacks ${lacks.map((k) => `${k}: read`).join(", ")}, so on a private repository the local token makes those reads` : ""}`);
  }

  /**
   * Codex reports success even when its sandbox cannot start (the command just never runs), so a local Codex loop
   * first runs one command under the same profile, which must run and must fail to write the home directory.
   */
  codexSelfTest(harness = this.harness, env = process.env) {
    if (harness !== "codex") return;
    const probe = 'f="$HOME/.pendulum-sandbox-check"; if touch "$f" 2>/dev/null; then rm -f "$f"; exit 9; fi';
    try {
      execFileSync("codex", ["sandbox", ...codexLocalConfig({ domains: this.domains(), clone: this.dev, env }), "--", "sh", "-c", probe], { cwd: this.dev, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    } catch (e) {
      const why = e.status === 9 ? "a command in it could write the home directory" : `it does not run here (${String(e.stderr || e.message).trim().slice(0, 200)})`;
      throw new Error(`local mode cannot start: Codex's sandbox is not confining: ${why}`, { cause: e });
    }
  }

  /**
   * The harness an Objective's stage runs on here (objective-trust.mjs objectiveInputs): its harness and model labels
   * over this loop's settings, read before the stage's sandbox is set up for it, and the hosts its approved host labels
   * open (`hosts`: stageEnv sets this stage's sandboxes up with them). Another harness than the loop's is checked on this
   * machine as the loop's own was at its start (harnessReady), on the account the stage runs on: the one its
   * `pendulum:account:<name>` label pins it to (pinFor, #265; its labeler read afresh at each stage start), else its
   * harness's default (accountFor). A pin this machine cannot act on (an untrusted labeler, a name no account of its
   * harness has) Blocks; two pins start nothing ({ok: false, wait}: the Objective waits, never Blocked). With automatic
   * account choice on (#266) and no pin, the account is chosen (autoAccount, `auto`) among those ready here, preferring
   * the one the Objective's last stage here paused on (pausedOn; `own`, this stage's usage directory, is not that stage),
   * then the one its last stage here ran on while that stage's prompt cache is warm (warmOn), its quota ranked for the
   * models `stage` runs (stageModels);
   * with none of its harness's accounts ready, it Blocks naming them.
   * A review stage, or a project parent's compare (a work stage of an Objective with a sub-issue open, #1738), whose reviewer runs on another harness (#1050, choice.mjs reviewerHarnessOf) gets `reviewer`
   * ({harness, account}, reviewerAccount): Pendulum's default reviewer harness only where one of its accounts can run here
   * now, else the reviewer stays on the work harness; one a label or setting names that cannot run here Blocks.
   * {ok, harness, hosts, account, pinned, pin, auto, reviewer} or {ok: false, reason, fix} or {ok: false, wait}.
   */
  async harnessFor(issue, { own = null, stage = "work" } = {}) {
    const env = this.baseEnv();
    const args = { repo: this.repoFull };
    // `trustRead` (a test's): the issue, labeler and permission reads as plain answers (objective-trust.mjs `gh`), and the writers' priming.
    // The issue is read once for this start: by the check below and by `reviews`.
    const given = this.trustRead ?? {};
    let issueRead = null;
    const read = { ...given, issue: (...a) => (issueRead ??= (given.issue ?? getIssue)(...a)) };
    await (read.prime ?? primeWriters)(this.repo, this.opts, { maintainers: resolveInputs({ args, env }).maintainers });
    // The reviewer's account, read once for whichever reviewer harness the choice asks about (reviewerAccount).
    const seen = new Map();
    // `model`: the reviewer's resolved model once the choice is read (a label's or the harness's default); the default
    // harness's readiness check, before it, weighs that harness's default reviewer model.
    const reviewerOn = (h, model = null) => (seen.has(h) ? seen.get(h) : seen.set(h, this.reviewerAccount(h, model)).get(h));
    // Pendulum's default reviewer harness only on an account that is ready, not held and a subscription login (#1050).
    // A work stage of a project's parent with a sub-issue open is its compare (lib/project.mjs), whose reader is the
    // reviewer: the stage is prepared for the reviewer as a review stage is.
    const reviews = stage === "review" || openChildrenOf(await read.issue(this.repo, issue, this.opts)).open > 0;
    const chosen = await objectiveInputs({ repo: this.repo, issue, args, env, opts: this.opts, gh: read, ...(reviews ? { ready: (h) => !!reviewerOn(h).account && !reviewerOn(h).held && reviewerOn(h).subscription } : {}) });
    if (!chosen.ok) return chosen;
    const harness = chosen.inputs.harness;
    let reviewer = null;
    if (reviews && chosen.inputs.reviewerHarness !== harness) {
      const h = chosen.inputs.reviewerHarness;
      const r = reviewerOn(h, chosen.inputs.reviewerModel || null);
      if (!r.account) {
        log(`#${issue}: ${h} cannot run here for the reviewer: ${r.problem}`);
        return { ok: false, reason: `local mode on this machine cannot run ${h}, which this Objective's reviewer harness asks for; the loop's log names what is missing`, fix: "Set that harness up on this machine (doctor.mjs --local with PENDULUM_HARNESS set to it names what is missing) and resume, or set the reviewer harness to one this machine runs." };
      }
      reviewer = { harness: h, account: r.account };
    }
    if (stage === "review" && chosen.note) log(`#${issue}: ${chosen.note}`);
    let account;
    let pin;
    let auto = false;
    let unready = null;
    try {
      account = this.accountFor(harness);
      pin = await this.pinFor(issue, chosen.names, harness);
      if (this.auto && !pin.account && !pin.problem && !pin.two) {
        const pick = this.autoAccount(harness, { prefer: this.pausedOn(issue, own), warm: this.warmOn(issue, own), models: stageModels(chosen.inputs, stage), pick: true });
        if (pick.account) [account, auto] = [pick.account, true];
        else unready = pick.unready;
      }
    } catch (e) {
      // Only a declaration that cannot be used Blocks, with its fixed reason; any other failure is Pendulum's own.
      if (e?.code !== "account" || typeof e.reason !== "string") throw e;
      log(`#${issue}: refusing to run: ${e.message}`);
      return { ok: false, reason: e.reason, fix: "Fix those accounts in ~/.config/pendulum/accounts.json on this machine (doctor.mjs --local names what is wrong with each), then resume." };
    }
    if (pin.problem) {
      // A Block: the kept labeler check goes with it, so whatever is applied next is read afresh.
      this.pinTrusts?.delete(issue);
      return { ok: false, reason: `local mode: ${pin.problem}, so no stage of it starts`, fix: PIN_FIX };
    }
    // Two account labels: no move, to the default or anywhere else. The stage does not start; the Objective waits.
    if (pin.two) return { ok: false, wait: twoPinsLine(pin.two) };
    this.pinClear(issue);
    if (unready) {
      // Each account's problems are in this machine's log already (accountReady); GitHub gets the names alone.
      const h = HARNESS_NAMES[harness] || harness;
      log(`#${issue}: no ${h} account can run here: ${unready.map((u) => u.name).join(", ")}`);
      return { ok: false, reason: `local mode on this machine cannot run ${h} on any of its accounts (${unready.map((u) => `\`${u.name}\``).join(", ")}); the loop's log names what is missing for each`, fix: "Set those accounts' logins up on this machine (doctor.mjs --local checks each), then resume." };
    }
    if (pin.account) account = pin.account;
    const problems = this.harnessReady(harness, account);
    if (!problems.length) return { ok: true, harness, hosts: chosen.hosts, account, ...(pin.account ? { pinned: true, pin: pin.label } : {}), ...(auto ? { auto } : {}), ...(reviewer ? { reviewer } : {}) };
    // What is missing stays in this machine's log: a path or a probe's output never reaches GitHub (block()).
    log(`#${issue}: ${harness} cannot run here: ${problems.join("; ")}`);
    return { ok: false, reason: `local mode on this machine cannot run ${harness}, which this Objective's harness label asks for; the loop's log names what is missing`, fix: "Set that harness up on this machine (doctor.mjs --local with PENDULUM_HARNESS set to it names what is missing) and resume, or run the Objective where that harness is set up." };
  }

  /**
   * The account a review stage's reviewer runs on when its harness is another than the work's (#1050): with automatic
   * account choice on, the one autoAccount picks for it, else its harness's default (accountFor), checked as a stage's
   * own (harnessReady). No account label pins it: those name the work harness's accounts. {account, held, subscription}
   * (`held`: its usage-limit hold's end, else null; `subscription`: its credential is a subscription login,
   * harness.mjs subscriptionCredential) or {problem}, a line for this machine's log alone.
   */
  reviewerAccount(harness, model = null) {
    try {
      let account = this.accountFor(harness);
      if (this.auto) {
        const pick = this.autoAccount(harness, { models: [model || MODEL_DEFAULTS[harness]?.reviewer_model].filter(Boolean) });
        if (!pick.account) return { problem: `none of its accounts is ready (${pick.unready.map((u) => u.name).join(", ")})` };
        account = pick.account;
      }
      const problems = this.harnessReady(harness, account);
      if (problems.length) return { problem: problems.join("; ") };
      return { account, held: this.limitUntil(this.holdOf(account), { guess: !!this.auto }), subscription: subscriptionCredential(harness, accountEnv(process.env, account)) };
    } catch (e) {
      if (e?.code !== "account" || typeof e.reason !== "string") throw e;
      return { problem: e.message };
    }
  }

  /**
   * What a finished review stage's reviewer on its own harness (#1077, the usage record's `reviewer`) leaves with the
   * machine's holds for its account (`reviewer`: {harness, account}, `hold` its holds' key): a served pass ends its
   * back-off streak, its quota reading or a served silence is kept for automatic choice, and a Block on its usage limit
   * with no reset reported is a guess there, never on the work account.
   */
  reviewerHolds(issue, reviewer, hold, result, started) {
    const now = (this.clock ?? Date.now)();
    const r = result.reviewer;
    const store = this.holdStore(hold);
    const own = { harness: reviewer.harness, account: hold.key };
    if (Number(r.servedPasses) > 0 && result.usageLimit?.harness !== reviewer.harness && result.limitRefused?.harness !== reviewer.harness) store.served({ ...own, now, started });
    if (r.quota?.windows && r.quota.harness === reviewer.harness) store.reading({ ...own, now, windows: r.quota.windows });
    else if (reviewerSilent(result)) store.silent({ ...own, now });
    if (this.auto && result.exit === "blocked" && result.limitRefused?.harness === reviewer.harness) {
      const end = store.spent({ ...own, now, window: result.limitRefused.limitType ?? null, steps: this.guessSteps() });
      log(`#${issue}: ${limitName(reviewer.harness, reviewer.account.name)} reached its usage limit with no reset reported; automatic account choice passes it over until ${logTime(end)}`);
    }
  }

  /**
   * The account a `harness` stage runs on (lib/accounts.mjs): its default, from this machine's declaration read and
   * checked afresh. Throws (code `account`, `reason` the Blocked reason naming the accounts alone) when any declared
   * account cannot be used; the why, which names no path either, goes to this machine's log.
   */
  accountFor(harness) {
    return defaultAccount(this.loadedAccounts(), harness);
  }

  /**
   * The account a `harness` stage with no account label runs on with automatic choice on (#266; lib/accounts.mjs
   * chooseAccount): a free one (no hold, limitUntil), `prefer` first when it is free, then `warm` (warmOn), else by the
   * readings kept with the holds (#391): one never measured, then one with a reading, then one that reports nothing
   * (holds.mjs reportsNothing); within each, the fewest stages started since its reading (holds.mjs startsSince, and this
   * loop's picks of the last PICK_MS, whose stages are still starting), then the most quota left for `models` (holds.mjs
   * left); then the one limited least recently, then the one started on least recently (the machine's round-robin, kept
   * with the holds, and those picks); with every one held, the one whose hold ends first. Held includes a
   * no-reset limit's guess (holds.mjs spent). Of those, the first that is ready here (accountReady); one that is not is
   * passed over. `pick`: a stage starts on it, so this loop counts it as just started meanwhile. {account, unready:
   * [{name, problems}]}, account null when none is ready. Throws as accountFor.
   */
  autoAccount(harness, { prefer = null, warm = null, models = [], pick = false } = {}) {
    const now = (this.clock ?? Date.now)();
    const list = harnessAccounts(this.loadedAccounts(), harness);
    const holds = new Map(list.map((a) => [a, this.holdOf(a)]));
    // This loop's picks whose stages have not started yet (startedOn takes one off), of the last PICK_MS.
    const pending = (key) => (this.picked?.get(key) || []).filter((t) => t > now - PICK_MS);
    const store = (a) => this.holdStore(holds.get(a));
    const opts = {
      until: (a) => this.limitUntil(holds.get(a), { guess: true }),
      left: (a) => store(a).left(holds.get(a).key, now, models),
      silent: (a) => store(a).reportsNothing(holds.get(a).key, now),
      startsSince: (a) => store(a).startsSince(holds.get(a).key, now) + pending(holds.get(a).key).length,
      limitedAt: (a) => store(a).limitedAt(holds.get(a).key, now),
      startedAt: (a) => Math.max(store(a).startedAt(holds.get(a).key, now) ?? -Infinity, ...pending(holds.get(a).key)),
      prefer,
      warm,
    };
    const left = [...list];
    const unready = [];
    while (left.length) {
      const a = chooseAccount(left, opts);
      const problems = this.accountReady(harness, a);
      if (!problems.length) {
        if (pick) (this.picked ??= new Map()).set(holds.get(a).key, [...pending(holds.get(a).key), now]);
        return { account: a, unready };
      }
      unready.push({ name: a.name, problems });
      left.splice(left.indexOf(a), 1);
    }
    return { account: null, unready: list.map((a) => unready.find((u) => u.name === a.name)).filter(Boolean) };
  }

  /**
   * Why `account` cannot run a `harness` stage here (harnessReady), for automatic choice: a failure is kept for
   * UNREADY_RETRY_MS, so a broken login is not probed at every start, and logged once until it changes or clears.
   */
  accountReady(harness, account) {
    const key = readyKey(account);
    const now = (this.clock ?? Date.now)();
    const seen = this.unready?.get(key);
    if (seen && now < seen.until) return seen.problems;
    const problems = this.harnessReady(harness, account);
    if (!problems.length) {
      this.unready?.delete(key);
      return [];
    }
    const text = problems.join("; ");
    if (seen?.text !== text) log(`${limitName(harness, account.name)} cannot run here: ${text}; automatic account choice passes it over, and checks it again in ${minutesText(UNREADY_RETRY_MS)}`);
    (this.unready ??= new Map()).set(key, { until: now + UNREADY_RETRY_MS, problems, text });
    return problems;
  }

  /** Whether automatic choice passes `account` over now: its harness checks failed within UNREADY_RETRY_MS (accountReady). */
  knownUnready(account) {
    return (this.unready?.get(readyKey(account))?.until ?? 0) > (this.clock ?? Date.now)();
  }

  /**
   * A stage starts on `account` now (its process is about to run): the round-robin automatic choice reads (autoAccount),
   * kept with the holds. The start records of names this machine no longer declares go.
   */
  startedOn(account) {
    const hold = this.holdOf(account);
    const store = this.holdStore(hold);
    store.started({ harness: account.harness, account: hold.key, now: (this.clock ?? Date.now)() });
    // One of this loop's picks of it has started: it counts in the start record from here on.
    const left = (this.picked?.get(hold.key) || []).slice(1);
    if (left.length) this.picked.set(hold.key, left);
    else this.picked?.delete(hold.key);
    try {
      store.forgetStarts(Object.values(this.loadedAccounts().accounts).flat().map((a) => a.name));
    } catch {
      // a declaration that cannot be used: kept until it can be read
    }
  }

  /**
   * The name of the account the Objective's newest earlier stage on this machine (continue.mjs lastStage; `own` is the
   * stage starting now) ran on when that stage ended paused on its usage limit, else null: automatic choice resumes it
   * there when that account is free, where its harness session carries over (a Codex thread does nowhere else).
   */
  pausedOn(issue, own = null) {
    const r = lastStage(this.ws(issue), own)?.result;
    return r?.exit === "paused" && r.usageLimit && typeof r.account === "string" ? r.account : null;
  }

  /**
   * The name of the account the Objective's newest earlier stage on this machine ran on while that stage's prompt cache
   * is still warm (its `result.json` `cacheWarmUntil`, session.mjs cacheWarmUntil: its last pass's end plus the cache
   * lifetime Pendulum sets), else null: automatic choice keeps the Objective there while it is free (#391).
   */
  warmOn(issue, own = null) {
    const r = lastStage(this.ws(issue), own)?.result;
    return typeof r?.account === "string" && Number.isSafeInteger(r.cacheWarmUntil) && r.cacheWarmUntil > (this.clock ?? Date.now)() ? r.account : null;
  }

  /** This machine's account declaration, read and checked afresh (loadAccounts); throws as accountFor says. */
  loadedAccounts() {
    const loaded = loadAccounts({ home: homedir(), env: process.env, roots: sandboxRoots(this.dev) });
    if (loaded.ok) return loaded;
    const why = loaded.problems.map((p) => `account ${p.account}: ${p.why}`).join("; ");
    throw Object.assign(new Error(`this machine's account declaration cannot be used: ${why}`), { code: "account", reason: accountReason(loaded.problems) });
  }

  /**
   * The account an Objective's `pendulum:account:<name>` label pins its `harness` stages to (#265), from `names`, the
   * issue's labels as last read: {account} (null with no label: the harness's default), {account: null, two} (more than
   * one label: no move, the Objective waits) or {account: null, problem} (a fixed line naming the label: one whose latest
   * labeler cannot push, or a name that is no account of this harness on this machine). The labeler is read from the
   * timeline before any account is named. `at`: the issue's `updated_at` from the read `names` came from, which keys the
   * kept labeler check (pinTrust, the per-tick paths); with none (a stage start) it is read afresh. Throws as accountFor
   * does on a declaration that cannot be used, and on a failed read.
   */
  async pinFor(issue, names, harness, at = null) {
    const pin = accountPin(names);
    if (pin.two) return { account: null, two: pin.two };
    if (!pin.label) return { account: null };
    // A name that is no account name: no read, and nothing of the label echoed.
    if (!validAccountName(pin.name)) return { account: null, problem: `${pinLabelText(pin.label)} names no account` };
    const untrusted = await this.pinTrust(issue, pin.label, at);
    if (untrusted) return { account: null, problem: untrusted };
    const r = pinnedAccount(this.loadedAccounts(), harness, pin.name);
    return r.problem ? { account: null, problem: r.problem } : { account: r.account, label: pin.label };
  }

  /**
   * Why Pendulum does not act on account label `label` on `issue` (objective-trust.mjs labelsVouched: its latest
   * labeler, or with `event` "unlabeled" its latest remover, cannot push and is no pinned maintainer), or null. With `at`
   * (the issue's `updated_at` as a listing read it) the answer is kept for that label, event and `at`: any change to the
   * issue's labels moves `at`, so a label removed and applied again is read afresh. With no `at`, always read. A read
   * that fails is not kept, and throws.
   */
  async pinTrust(issue, label, at = null, event = "labeled") {
    const key = `${event}:${label}@${at}`;
    const seen = at ? this.pinTrusts?.get(issue) : null;
    if (seen?.key === key) return seen.refused;
    const refused = await labelsVouched(this.repo, issue, [label], this.opts, this.trustRead ?? {}, event === "labeled" ? "Pendulum does not move the Objective to that account" : "Pendulum does not move the Objective off that account", event);
    if (at) (this.pinTrusts ??= new Map()).set(issue, { key, label, event, refused });
    return refused;
  }

  /**
   * The kept answer for account label `label` on `issue` at `at` (pinTrust), or, with none, a read started in the
   * background (once at a time per issue; `pinReading` holds it) for the next tick, and undefined meanwhile.
   */
  pinTrustKept(issue, label, at) {
    const seen = this.pinTrusts?.get(issue);
    if (at && seen?.key === `labeled:${label}@${at}`) return seen.refused;
    if (!at || !this.repo || this.pinReading?.has(issue)) return undefined;
    const read = this.pinTrust(issue, label, at).catch((e) => log(`#${issue}: who applied \`${label}\` could not be read (${String(e?.message || e).slice(0, 120)}); read again next tick`));
    (this.pinReading ??= new Map()).set(issue, read.finally(() => this.pinReading.delete(issue)));
    return undefined;
  }

  /**
   * A line about an Objective's account labels in this loop's log, once while it holds (pinClear forgets it), and on
   * the issue (pinNote) when `note`. Returns whether it was said now.
   */
  async saidPin(issue, line, { note = false } = {}) {
    const said = (this.pinSaid ??= new Map()).get(issue) ?? new Set();
    if (said.has(line)) return false;
    said.add(line);
    this.pinSaid.set(issue, said);
    log(`#${issue}: ${line}`);
    if (note) await this.pinNote(issue, line);
    return true;
  }

  /** The Objective's account labels are fine again: a problem said before is said again if it comes back. */
  pinClear(issue) {
    this.pinSaid?.delete(issue);
  }

  /**
   * A line about the issue's account labels on the issue: on the pause notice while the Objective is paused on a usage
   * limit here, else as that comment's only text. A write that fails is logged.
   */
  async pinNote(issue, line) {
    const pause = this.offline?.get(issue)?.harness ? this.pauses?.get(issue) : null;
    if (pause) return this.pauseNotice(issue, { ...pause, note: line });
    if (!this.repo) return;
    this.pauseBodies?.delete(issue);
    await this.noteWrite(issue, `Pendulum: ${line}.`).catch((e) => log(`#${issue}: the account note could not be written (${String(e?.message || e).slice(0, 120)})`));
  }

  /**
   * Why `harness` cannot run on this machine on `account` (local.mjs harnessProblems, the App key, the gateway key,
   * Codex's sandbox), each checked with that account's login; a yes is kept per account.
   */
  harnessReady(harness, account = implicitAccount(harness)) {
    const key = readyKey;
    this.ready ??= new Set([key(this.startAccount ?? implicitAccount(this.harness))]);
    if (this.ready.has(key(account))) return [];
    const env = accountEnv(process.env, account);
    const problems = harnessProblems(harness, harness === "copilot" ? copilotTokenOf(account) : "", { account, env });
    const app = localApp(env, homedir(), harness).problem;
    const gateway = gatewayKeyProblem(env, homedir(), harness);
    for (const p of [app, gateway]) if (p) problems.push(p);
    if (!problems.length && harness === "codex") {
      try {
        this.codexSelfTest(harness, env);
      } catch (e) {
        problems.push(e.message.replace(/^local mode cannot start: /, ""));
      }
    }
    if (!problems.length) this.ready.add(key(account));
    return problems;
  }

  /** This machine's seed store for the repository (seed.mjs), in Pendulum's own directory of the clone. */
  seedDir() {
    return join(pendulumDir(this.dev), "seed");
  }

  ws(issue) {
    return join(this.dev, ".pendulum", String(issue));
  }

  /** The Objective label this repository's workflow names (pendulum:objective by default). */
  objectiveLabel() {
    return resolveInputs({ args: { repo: this.repoFull }, env: this.baseEnv() }).objectiveLabel;
  }

  /** The max_parts setting this repository's workflow sets (6 by default): the split's cap reconcile reads. */
  maxParts() {
    return resolveInputs({ args: { repo: this.repoFull }, env: this.baseEnv() }).maxParts;
  }

  /**
   * The hosts this machine's sandboxes allow: LOCAL_DOMAINS and PENDULUM_LOCAL_DOMAINS (the workflow's and this shell's
   * together, #761) for every Objective, plus `hosts`,
   * those one Objective's approved host labels open for its own stage (harnessFor), never another's.
   */
  domains(hosts = []) {
    return [...new Set([...LOCAL_DOMAINS, ...list(unionList(this.wf.PENDULUM_LOCAL_DOMAINS, process.env.PENDULUM_LOCAL_DOMAINS)), ...hosts.filter(isSandboxHost)])];
  }

  /** Only the loop sees the store. The setting itself contains repository-relative names. */
  results() {
    const setting = process.env.PENDULUM_LOCAL_CACHE_PATHS ?? this.wf?.PENDULUM_LOCAL_CACHE_PATHS;
    if (!setting?.trim()) return null;
    const protectedAdditions = settingList(this.wf?.PENDULUM_PROTECTED_PATHS);
    return resultCache(this.repoFull, setting, protectedAdditions, this.machinePlaces().home);
  }

  async copyResults(clone) {
    try {
      const cache = this.results();
      if (!cache) return;
      const id = await layResults(cache, clone);
      if (this.cacheUses?.id !== id || this.cacheUses.key !== cache.key) this.cacheUses = { id, key: cache.key, count: 0 };
      this.cacheUses.count++;
    } catch (e) {
      log(`validation cache: starting empty (${e.message})`);
    }
  }

  /** One clone per Objective, kept between stages so the dependencies and the transcript wait for the next one. Cloned without blocking heartbeats. */
  async ensureClone(issue) {
    const dir = join(this.ws(issue), "repo");
    const pin = gitPinFile(this.ws(issue));
    if (existsSync(join(dir, ".git"))) {
      if (readGitPin(pin)) return dir;
      // A clone with no pinned .git cannot be trusted to hold the .git it cloned: made afresh.
      log(`#${issue}: the clone has no pinned .git identity; cloning it again`);
      rmSync(dir, { recursive: true, force: true });
    }
    mkdirSync(this.ws(issue), { recursive: true });
    const started = Date.now();
    const helper = "!f() { echo username=x-access-token; echo \"password=$PENDULUM_LOCAL_TOKEN\"; }; f";
    let said = "";
    const code = await new Promise((done) => {
      // The token goes to https://github.com only (the empty entry clears every inherited helper, for any host).
      // No commit-graph: the developer's checkout's graph is read while it is still an alternate, and a tip it covers
      // cannot be parsed once --dissociate has copied the objects ("unable to parse commit", git 2.53).
      const child = spawn("git", ["-c", "core.commitGraph=false", "-c", "credential.helper=", "-c", `credential.https://github.com.helper=${helper}`, "clone", "-q", "--reference-if-able", this.dev, "--dissociate", `https://github.com/${this.repoFull}.git`, dir], { env: { ...localBaseEnv(process.env), PENDULUM_LOCAL_TOKEN: this.token, ...SKIP_SMUDGE_ENV }, stdio: ["ignore", "inherit", "pipe"] });
      // git's own words, kept (the last 600 characters) for the Block and passed through to the log as before.
      child.stderr.on("data", (b) => {
        process.stderr.write(b);
        said = (said + b.toString("utf8")).slice(-600);
      });
      child.on("close", done);
    });
    if (code !== 0) throw Object.assign(new Error(`git clone of ${this.repoFull} failed (exit ${code})${said.trim() ? `: ${said.trim().split("\n").slice(-3).join(" / ")}` : ""}`), { startStep: "clone", exitCode: code });
    // Its package caches start as its own copy of this machine's seed store (seed.mjs), which its first install adds to.
    // One that fails (a full disk) leaves that cache empty, a cold start; the stage goes on. The clone is pinned after
    // them, so one whose copy a stopped loop cut short is made afresh.
    for (const f of await laySeed(this.seedDir(), seedCaches(this.ws(issue), dir))) log(`seed store: ${f.name}'s cache starts empty: ${String(f.error?.message || f.error).slice(0, 160)}`);
    await this.copyResults(dir);
    pinGitDir(dir, pin);
    // The Objective's first stage on this machine pays for this clone and a cold install: reported apart (worker.mjs).
    this.firstSetup.set(issue, Date.now() - started);
    return dir;
  }

  /**
   * The package manager the clone pins (packageManager), laid into the stage's own Corepack home from this machine's
   * cache, which this process fills once per version (lib/pm-cache.mjs). One that cannot be filled or laid is logged:
   * the stage's Corepack fetches it as before, through the install's retries (checkout.mjs installDeps).
   */
  async layPackageManager(issue, clone, corepackHome) {
    const spec = cloneManager(clone);
    if (!spec) return;
    try {
      const r = layManager(spec, await fillManager(spec, { env: process.env }), corepackHome);
      if (r.refused) log(`#${issue}: ${spec.name}@${spec.version} is not laid from this machine's cache: ${r.refused}`);
    } catch (e) {
      log(`#${issue}: ${spec.name}@${spec.version} is not laid from this machine's cache: ${String(e?.message || e).slice(0, 200)}`);
    }
  }

  /**
   * The shell variables a stage may get, split by this machine's own allow-lists (lib/local.mjs localEnvNames, machine.mjs
   * machineEnv): those PENDULUM_LOCAL_ENV names (this shell's list, else the default branch's workflow's) against
   * machine.json's `env`, never a name its `secrets` lists, `passed` reaching every stage and `refused` none; and the
   * worker secrets' SOURCEs (`secrets`, the worker_secrets setting a stage reads: servedSettings) against its `secrets`
   * (`allowed`), whose values serve hands the worker only when listed (localSecretValues); `names`, its `env` (a refused
   * SOURCE there is localEnvFix's to move). `problem`: machine.json could not be read, so none pass.
   */
  localEnv() {
    const machine = machineEnv({ home: this.machinePlaces().home });
    const spec = servedSettings(this.wf || {}, process.env, this.harness).PENDULUM_WORKER_SECRETS || "";
    return { ...localEnvNames(list(process.env.PENDULUM_LOCAL_ENV || this.wf?.PENDULUM_LOCAL_ENV), machine.names, machine.secrets), secrets: localEnvNames(workerSecretSources(spec), machine.secrets), allowed: machine.secrets, names: machine.names, problem: machine.problem };
  }

  /**
   * Says once, at start (logSettings) and at each read of the settings after (refreshSettings), the shell variables this
   * machine does not allow (localEnv), when that list changed since it was last said (`localEnvKey`, as `ignoredKey`).
   */
  sayLocalEnv() {
    const env = this.localEnv();
    const line = localEnvRefusedLine({ refused: env.refused, secrets: env.secrets.refused, problem: env.problem });
    if (line === (this.localEnvKey ?? "")) return;
    this.localEnvKey = line;
    if (line) log(`${line}; ${localEnvFix(env.secrets.refused.filter((n) => env.names.includes(n)))}`);
  }

  /** The env every child starts from: an allow-list plus the repository's PENDULUM_* settings, never the whole shell. */
  baseEnv() {
    // The repository's settings with this shell's over them where it wins (servedSettings): the same layering every
    // reader of an Objective's state outside serve resolves with (settingsEnv).
    const wf = servedSettings(this.wf, process.env, this.harness);
    // PENDULUM_LOCAL_ENV's names that machine.json allows (localEnv); a worker secret's NAME or SOURCE never joins every
    // stage's env through it (lib/local.mjs localBaseEnv).
    const env = { ...localBaseEnv(process.env, this.localEnv().passed, { workerSecrets: wf.PENDULUM_WORKER_SECRETS || "" }), ...wf };
    // A local id identifies existing records. Only the variable confirms the writer of new ones.
    const appId = this.noticeApp?.appId;
    if (appId) {
      env.PENDULUM_NOTICE_APP_ID = appId;
      env.PENDULUM_APP_ID_CONFIRMED = String(this.appVariable ?? "");
    }
    if (pendulumAppRead() !== null) env.PENDULUM_APP_ID_READ = String(pendulumAppRead());
    return { ...env, PENDULUM_HARNESS: this.harness, PENDULUM_LOCAL: "1", PENDULUM_LEASE_HOLDER: this.holder, PENDULUM_SERVE_STAGE: this.serving ? "1" : "", PENDULUM_LOCAL_ALL: process.env.PENDULUM_LOCAL_ALL || "" };
  }

  /**
   * One stage's env: the base, the scoped token, and the sandbox both the harness and Pendulum's own commands run in.
   * `stageTmp` is the stage's own temp directory (stage() makes it and removes it on every path). `script`: the stage's.
   * `account`: the one it runs on (harnessFor), else its harness's default (accountFor, which throws code `account`).
   */
  stageEnv(issue, usageDir, clone, stageTmp, script = null, harness = this.harness, hosts = [], account = null, role = "") {
    account ??= this.accountFor(harness);
    // This machine's env with the account's login set explicitly (lib/accounts.mjs accountEnv): every check and setting
    // below is made for that login, and serve's own environment never picks it.
    const host = accountEnv(process.env, account);
    const ws = this.ws(issue);
    // The hosts this machine's sandboxes allow, with the ones this Objective's approved host labels open (harnessFor).
    const domains = this.domains(hosts);
    // The package managers' caches, one set per Objective: the sandboxes cannot write the developer's own (pnpm's
    // store sits in the home directory), and a cache shared between Objectives would let one plant code in another.
    // pnpm and Bun hardlink from theirs, which only works on the clone's own mount (each writable directory is a
    // separate mount in the sandboxes): those two live in the clone's node_modules, which every tool already skips.
    const npmCache = join(ws, "npm-cache");
    const yarnCache = join(ws, "yarn-cache");
    // pnpm's `cacheDir`: the registry metadata it checks a lockfile against, which `--offline` needs beside the store.
    const pnpmCache = join(ws, "pnpm-cache");
    // Corepack keeps the package-manager versions a repository pins (packageManager) in ~/.cache/node/corepack, which no
    // sandbox may write: a version not already there failed every install. Each Objective gets its own, and each stage a
    // copy there of the version from this machine's cache (layManager; lib/pm-cache.mjs), which only this process writes.
    const corepackHome = join(ws, "corepack");
    const pnpmStore = join(clone, "node_modules", ".pnpm-store");
    const bunCache = join(clone, "node_modules", ".bun-cache");
    const caches = [npmCache, yarnCache, pnpmCache, corepackHome];
    // The caches outside the clone are Pendulum's; the two inside it, and srt's protected paths, are made in the clone's
    // own sandbox before the stage starts (stage(): prepareClone), never by this process.
    for (const d of caches) mkdirSync(d, { recursive: true });
    // The settings Pendulum's own commands run under sit outside every writable directory: in the usage directory
    // the model could loosen the sandbox its own validation runs in.
    const sandboxDir = join(ws, ".sandbox");
    mkdirSync(sandboxDir, { recursive: true });
    // A review stage's reviewer on another harness (`role` "reviewer", #1050) has files of its own beside the stage's.
    const tag = role ? `-${role}` : "";
    const srtFile = join(sandboxDir, `srt${tag}-${basename(usageDir)}.json`);
    // The stage's usage directory is Pendulum's (its record, the event log, the transcript copy): every sandbox may read
    // it (pendulum-db is in its bin), none may write it.
    // Linux: the ripgrep srt and Claude Code's sandbox scan with, which leaves a nested checkout's .git writable, so a resumed
    // stage can replace one (lib/local.mjs nestedGitScanScript). In the usage directory, which no sandbox may write: srt and
    // Claude Code run it outside their sandboxes. Checked as it is written; a failed check Blocks (sandboxScanReason).
    // An rg in or linked into a directory a sandbox may write is refused (the stage Blocks).
    const ripgrep = platform() === "linux" ? writeNestedGitScan(join(usageDir, "scan"), undefined, { writable: [clone, ...caches, stageTmp, join(usageDir, "harness")] }) : null;
    // Every harness login on this machine, the one this stage runs on denied by its login files only (lib/local.mjs
    // credentialPaths): one list for Pendulum's commands and, through PENDULUM_LOCAL_SANDBOX, the harness's own sandbox. A
    // Copilot stage runs on a home Pendulum makes, which holds no login.
    // A login file of the stage's own that really is another login's (a link planted in its folder) would be read by its
    // harness: the stage refuses, naming the path in this machine's log only.
    const linked = harness === "copilot" ? [] : ownLoginProblems(harness, host);
    if (linked.length) throw Object.assign(new Error(`the ${harness} login this stage runs on leads into another login: ${linked.map((l) => `${l.path} -> ${l.real}`).join(", ")}`), { code: "login-link" });
    const credentials = credentialPaths(homedir(), host, { own: harness === "copilot" ? null : stageLogin(harness, host) });
    const base = accountEnv(this.baseEnv(), account);
    // The stage runs on its own harness's login folder alone (lib/local.mjs stageLogin): the other harness's variable stays out.
    for (const [h, k] of [["claude", "CLAUDE_CONFIG_DIR"], ["codex", "CODEX_HOME"]]) if (h !== harness) delete base[k];
    // A stage that relays the gateway key (lib/worker-relay.mjs): its socket's directory, made here so the sandboxes
    // written below name it (the outer one reaches it, Pendulum's commands never), and handed to the stage, from this
    // loop alone. A private one when the per-user directory is refused; none when /tmp itself is refused, and the stage
    // then Blocks naming why. Removed when the stage ends (stage()), or by a later loop's reap when this one dies with it
    // (reapSocketDirs).
    delete base[RELAY_SOCKET_DIR_ENV];
    let socketDir = null;
    if (relaysGatewayKey(script, base)) {
      try {
        const m = handSocketDir(usageDir);
        socketDir = base[RELAY_SOCKET_DIR_ENV] = m.dir;
        if (m.refused) log(`#${issue}: the gateway relay's socket goes in a private directory: ${m.refused}`);
      } catch (e) {
        log(`#${issue}: no directory for the gateway relay's socket: ${String(e?.message || e).slice(0, 200)}`);
      }
    }
    // A repository's tests may bind a unix socket under TMPDIR, as on a CI runner (#1211). Linux: through Pendulum's
    // bubblewrap wrapper (lib/local.mjs writeBwrapSockets), in the usage directory, which no sandbox may write.
    const socketBwrap = platform() === "linux" ? writeBwrapSockets(join(usageDir, "sockets")) : null;
    const srtGitFile = join(sandboxDir, `srt-git${tag}-${basename(usageDir)}.json`);
    // Pendulum's helpers (pendulum-db) are copied into the stage's usage directory and lead PATH: Claude Code's sandbox
    // shows nothing under the home directory beyond the working and added directories, so plugin/bin is out of its sight.
    const binDir = join(usageDir, "bin");
    mkdirSync(binDir, { recursive: true });
    // Only the sandbox's own helpers: the `pendulum` front end (local mode itself) has no business inside a stage.
    for (const tool of readdirSync(join(this.stageRoot(), "bin")).filter((t) => t !== "pendulum")) {
      copyFileSync(join(this.stageRoot(), "bin", tool), join(binDir, tool));
      chmodSync(join(binDir, tool), 0o755);
    }
    // git-lfs installed under the home directory (~/.local/bin, a version manager) is out of the harness sandboxes' sight,
    // and git runs it for every commit and push of a repository that uses LFS: the stage gets its own copy.
    const lfs = whichSync("git-lfs");
    if (lfs && realpathSync(lfs).startsWith(`${homedir()}/`)) {
      copyFileSync(lfs, join(binDir, "git-lfs"));
      chmodSync(join(binDir, "git-lfs"), 0o755);
    }
    const addDirs = [...caches, stageTmp];
    // Linux: the stage's node (#111), the repository's package manager (#137) and the tools its own commands run (#371) for
    // every harness's commands and Pendulum's own, read-only: every sandbox hides the home but what its settings name
    // (#1370). Never in or above what a sandbox may write (this repository's Objectives, the stages' temp directories), the
    // home or a credential store. A command word not made visible is named once per loop.
    const commands = stageCommands(base);
    const tools = localTools({ harness, clone, checkout: this.dev, range: this.nodeRange, commands: { ...commands, install: installCommand(clone, commands.install) }, path: base.PATH, off: [this.dev, join(this.dev, ".pendulum"), dirname(stageTmp)], usageDir });
    for (const u of tools.unresolved) {
      if (TOOLS_SAID.has(u.word)) continue;
      TOOLS_SAID.add(u.word);
      log(`local: \`${u.word}\` (${u.from}) is not visible to ${harness === "claude" ? "Claude Code's" : harness === "codex" ? "Codex's" : "Copilot's"} commands: ${u.why}`);
    }
    const lead = tools.lead;
    // What a stage reads under the hidden home beyond its own directories (lib/local.mjs stageReads): the resolved tools,
    // the toolchain folders and this machine's machine.json `read`, read now, so a change there needs no restart; never
    // the workflow's or a variable's. One list for Pendulum's commands, the outer sandbox and Codex's sandbox (its own
    // profile hides the home entry by entry where no outer sandbox does, `homeRead` below: inside the outer one the home
    // is hidden already). An entry not taken is named once per loop.
    const fence = [this.dev, dirname(stageTmp)];
    const reads = stageReads({ env: host, credentials, off: fence, tools: tools.readable });
    const once = (key, line) => {
      if (READS_SAID.has(key)) return;
      READS_SAID.add(key);
      log(line);
    };
    // A toolchain folder kept outside the home behind a link in it: its variable says where (lib/local.mjs toolchainMoved).
    for (const [k, v] of Object.entries(toolchainMoved(undefined, host, { credentials, off: fence }))) base[k] ||= v;
    if (reads.problem) once(reads.problem, `local: ${reads.problem}; stages read no path it names`);
    for (const d of reads.dropped) once(d.entry, `local: machine.json "read": ${JSON.stringify(d.entry)} is not opened to stages: ${d.why}`);
    // Claude Code's and Copilot's own sandboxes show their commands the same folders (the toolchain folders and `read`),
    // read-only. Copilot's on Linux denies no file inside a readable folder, so it gets none that holds a credential
    // store (~/.cargo, for its credentials file), said once per loop.
    const shown = [...new Set([...reads.toolchain, ...reads.named])];
    const holds = (p) => credentials.find((c) => c.startsWith(`${p}/`));
    if (harness === "copilot") for (const p of shown.filter(holds)) once(`copilot ${p}`, `local: ${p} is not shown to Copilot's commands: it holds a credential store (${holds(p)}), which Copilot's sandbox cannot deny inside a readable folder`);
    // Where each sandbox's launches mark their start (lib/local.mjs startMarkDir): readable in every one, or with the
    // home hidden no command would start. Made now: srt leaves out an allowed path that is not there.
    const starts = startMarkDir(srtFile);
    mkdirSync(starts, { recursive: true, mode: 0o700 });
    // Pendulum's own commands (setup, install, validation): the clone, the caches and the temp directory writable; the
    // usage directory (pendulum-db, git-lfs) and `reads` readable; nothing else of the home.
    writeFileSync(srtFile, JSON.stringify(srtSettings({ domains, writable: [clone, ...caches, stageTmp], clone, env: host, credentials, readOnly: [usageDir], readable: [usageDir, starts, ...reads.all], denied: tools.denied, ripgrep, sockets: [stageTmp], bwrapPath: socketBwrap, hide: [dirname(stageTmp), dirname(relaySocketDir(usageDir)), ...(socketDir ? [socketDir] : [])] }), null, 2));
    // Pendulum's own git work on the clone (backend.mjs sandbox.git): the clone writable, its .git included; no network.
    // Of the home it reads the usage directory, its own working directory (backend.mjs ownCwd) and what the sandbox runs.
    mkdirSync(join(sandboxDir, "cwd"), { recursive: true, mode: 0o700 });
    writeFileSync(srtGitFile, JSON.stringify(srtSettings({ domains: [], writable: [clone, stageTmp], credentials, readOnly: [usageDir], readable: [usageDir, join(sandboxDir, "cwd"), starts, ...reads.own] }), null, 2));
    const extra = this.harnessEnv(issue, addDirs, clone, usageDir, tools, harness, domains, account, shown.filter((p) => !holds(p)));
    // Linux: the harness process itself runs in srt too (lib/local.mjs harnessOuterSettings), writing only the clone, the
    // stage's directories, its own state and the usage directory's `harness` folder (Copilot's usage file).
    const outerFile = join(sandboxDir, `srt-harness${tag}-${basename(usageDir)}.json`);
    // Whether the harness runs in it on this host: Claude Code on Linux, Codex where its own sandbox starts inside it (probed
    // once per host and version, lib/local.mjs outerProbe), Copilot where its sandbox's network starts inside it (probed the
    // same way). Said once when it does not.
    const outer = outerProbe(harness, { domains, env: { ...host, ...extra }, account });
    const outerOn = outer.on;
    // Entries Codex's and Copilot's sandboxes cannot enforce as written (a loopback name, an IP address, host:port) are left
    // out of their policies (lib/local.mjs sandboxHosts: #106, #108).
    const dropped = ["codex", "copilot"].includes(harness) ? sandboxDroppedHosts(domains) : [];
    if (dropped.length && !DROPPED_SAID.has(`${harness} ${dropped.join(" ")}`)) {
      DROPPED_SAID.add(`${harness} ${dropped.join(" ")}`);
      log(`PENDULUM_LOCAL_DOMAINS: ${dropped.map((d) => JSON.stringify(d)).join(", ")} left out of ${harness === "codex" ? "Codex's" : "Copilot's"} sandbox: not host names (a port or an address it cannot enforce as written)`);
    }
    // Copilot never runs without it (preflight refuses such a host): here it stopped starting after serve began, for
    // example a new Copilot, bubblewrap or slirp4netns version probed again. The stage refuses; stage() Blocks.
    if (!outerOn && harness === "copilot") throw Object.assign(new Error(`${COPILOT_OUTER_OFF}: ${outer.why}${outer.cacheFile ? ` (probe cache: ${outer.cacheFile})` : ""}`), { code: "outer-sandbox" });
    if (!outerOn && !OUTER_SAID.has(harness)) {
      OUTER_SAID.add(harness);
      log(`local: ${harness} runs without the outer sandbox on this host: ${outer.why}. What it runs on the host itself relies on the file-level guards and Pendulum's git guard.`);
    }
    // Claude Code in the outer sandbox: where its transcript goes there, which the launch checks before it starts
    // (lib/local.mjs claudeTranscript; lib/harness.mjs runHarness and claudeLocalCheck).
    let transcript = null;
    let sessions = null;
    // Codex in the outer sandbox runs its commands and file tools in an executor that has no login to read, so its
    // profile denies no read and its first turn starts at once (#1524, lib/codex-executor.mjs). Its files in the usage
    // directory, which no sandbox may write; its own home in the `harness` folder, which only the outer sandbox writes.
    // Where the executor does not start there, the stage keeps the profile's denies and starts slowly: said once.
    let executor = null;
    if (outerOn && harness === "codex") {
      if (outer.executor) executor = writeCodexExecutor(join(usageDir, `codex-executor${tag}`), join(usageDir, "harness", `codex-executor${tag}`), { keep: [clone, ...addDirs, usageDir, this.stageRoot(), ...reads.all] });
      else if (!EXECUTOR_SAID.has(outer.executorWhy)) {
        EXECUTOR_SAID.add(outer.executorWhy);
        log(`local: codex starts each pass slowly on this host: its executor does not start inside the outer sandbox (${outer.executorWhy}), so Codex reads every file through a sandbox process of its own; doctor --local --probe checks it again`);
      }
    }
    if (outerOn) {
      mkdirSync(join(usageDir, "harness"), { recursive: true });
      ensureHarnessHomes(harness, { ...host, ...extra });
      // Claude Code's projects are read-only in it; the clone's own project links to a directory of the Objective's.
      const projectDir = harness === "claude" ? claudeProjectLink(clone, join(ws, "claude-project"), { ...host, ...extra }) : null;
      if (harness === "claude") transcript = claudeTranscript(clone, projectDir, { ...host, ...extra });
      // The outer sandbox runs bwrap through Pendulum's wrapper (lib/local.mjs writeOuterBwrap: its socket filter, and
      // Copilot's TUN device), in the usage directory, which no sandbox may write: srt runs it on the host. One per role, so a
      // reviewer on another harness never swaps the stage's wrapper for its own.
      // Codex's sessions there are the Objective's own directory, mounted by that wrapper (lib/local.mjs
      // codexStageSessions): a later stage resumes an earlier one's session in it, and the developer's are out of reach.
      if (harness === "codex" && writeOuterBwrap(harness, join(usageDir, `outer${tag}`))) sessions = codexStageSessions(join(ws, "codex-sessions"), { ...host, ...extra });
      const bwrapPath = writeOuterBwrap(harness, join(usageDir, `outer${tag}`), undefined, sessions ? [sessions.bind] : []);
      // The harness through its link in the usage directory, which leads the stage's PATH: the folder its own PATH entry
      // is in is hidden with the rest of the home (lib/local.mjs harnessLinks). Of the home it reads its own state, the
      // stage's directories, Pendulum's scripts (its probes run inside) and `reads`.
      // `starts`: the harness's own launch in this sandbox, and each decision call's, marks its start there too (#1398:
      // harness.mjs hands this settings file to backend.mjs markStart, whose directory is startMarkDir, the same one).
      const links = harnessLinks(harness, join(usageDir, `harnessbin${tag}`), { env: host, credentials, off: fence });
      if (links) base.PATH = `${links.dir}:${base.PATH || ""}`;
      writeFileSync(outerFile, JSON.stringify(harnessOuterSettings({ harness, domains, writable: [clone, ...addDirs, join(usageDir, "harness")], clone, env: { ...host, ...extra }, credentials, install: harnessInstall(whichSync(harness)), projectDir, bwrapPath, ownSessions: !!sessions, relaySocketDir: socketDir, ripgrep, readable: [usageDir, this.stageRoot(), starts, ...(links?.reads || []), ...reads.all], denied: tools.denied }), null, 2));
      // No link at the top of the harness's own folder is followed by itself (a stage could have made it), and a
      // headless stage loads nothing through one: said once per loop, by name.
      const unread = harnessHiddenLinks(harness, { ...host, ...extra }, undefined, { reads: [clone, ...reads.all], credentials }).map((l) => basename(l.link));
      if (unread.length) once(`links ${unread.join(" ")}`, `local: ${unread.length} link${unread.length > 1 ? "s" : ""} in the ${harness} folder this stage runs on lead${unread.length > 1 ? "" : "s"} into the hidden home (${unread.join(", ")}); the stage loads none of them and runs on Pendulum's own settings`);
    }
    // Last on PATH, so nothing there can ever stand in for git, gh, srt or claude in Pendulum's own unsandboxed calls;
    // and neither sandbox may write it (PENDULUM_LOCAL_SANDBOX.readOnly, srt denyWrite), so nothing can be planted.
    base.PATH = `${base.PATH || ""}:${binDir}`;
    // The harness's own `git`, first on its PATH only (lib/harness.mjs): refused once the clone's .git was replaced.
    const gitBin = join(usageDir, "gitbin");
    mkdirSync(gitBin, { recursive: true });
    writeFileSync(join(gitBin, "git"), gitGuardScript(realpathSync(whichSync("git"))), { mode: 0o755 });
    // Linux: Copilot's own `bwrap`, first on its PATH only (lib/harness.mjs): Copilot starts its sandbox's bubblewrap with
    // its whole environment, the token included, and bubblewrap stays as every command's pid 1, readable to each (#100).
    // Pendulum's starts the real one with none (lib/copilot-runner.mjs bwrapShim). In the usage directory, which no
    // sandbox may write; harness.mjs copilotLocalCheck proves it before every start.
    // It also gives each command the stage's temp directory as its TMPDIR: Copilot itself runs with its own
    // (lib/local.mjs copilotPrivateTmp), where it writes each command's network rules.
    const bwrapBin = outerOn && harness === "copilot" ? join(usageDir, "bwrapbin") : null;
    if (bwrapBin) {
      mkdirSync(bwrapBin, { recursive: true });
      // Each command's PATH led by the stage's node where it is bound (after Pendulum's git): a version manager's shim
      // before it on PATH is outside the sandbox.
      writeFileSync(join(bwrapBin, "bwrap"), bwrapShim(realpathSync(whichSync("bwrap")), null, stageTmp, lead.length ? [gitBin, ...lead].join(":") : null, localCopilotRelayShim(localRelayDir(usageDir))), { mode: 0o755 });
    }
    // Claude Code sources this before each command, inside its sandbox (CLAUDE_ENV_FILE): the same PATH lead. In the
    // usage directory, which no sandbox may write.
    const claudeEnv = harness === "claude" && lead.length ? join(usageDir, "claude-env.sh") : null;
    if (claudeEnv) writeFileSync(claudeEnv, claudeEnvText([gitBin, ...lead]), { mode: 0o644 });
    return {
      ...base,
      PENDULUM_CREDENTIAL: LOCAL_CREDENTIAL,
      ...localStageCommands(this.wf, process.env),
      // Where those two and the install came from (inputs.mjs commandSources): a hand-over's change to the workflow file
      // reaches only one the file sets (#1369).
      PENDULUM_COMMAND_SOURCES: JSON.stringify(localCommandSources(this.wf, this.from, process.env)),
      PENDULUM_PLUGIN_ROOT: this.stageRoot(),
      // The stage's own lease holder, which this loop took its lease as (withLease).
      PENDULUM_LEASE_HOLDER: this.stageOf(issue),
      PENDULUM_USAGE_DIR: usageDir,
      // This machine's record of how the validation commands ran on the default branch's head (lib/base-runs.mjs, #1103):
      // one file beside the Objectives' directories, which every stage here reads and no sandbox may write.
      PENDULUM_LOCAL_BASE_RUNS: join(dirname(ws), "base-runs.json"),
      // This machine's record of green regeneration checks by tree (lib/regenerated.mjs, #1222), beside it.
      PENDULUM_LOCAL_REGENERATED: join(dirname(ws), "regenerated"),
      // Pendulum's own temp directory (its mirror and bundles) under the Objective's directory, which no sandbox may write
      // (fsafe.mjs privateTmp).
      PENDULUM_PRIVATE_DIR: join(ws, ".private"),
      npm_config_cache: npmCache,
      // pnpm 12 reads pnpm_config_* (npm_config_store_dir would make npm warn on every command).
      pnpm_config_store_dir: pnpmStore,
      pnpm_config_cache_dir: pnpmCache,
      BUN_INSTALL_CACHE_DIR: bunCache,
      YARN_CACHE_FOLDER: yarnCache,
      COREPACK_HOME: corepackHome,
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      // The sandboxes reach the network only through their proxy; Node's own fetch (Corepack, scripts) ignores
      // HTTPS_PROXY unless told, and failed DNS. NO_PROXY still keeps loopback direct.
      NODE_USE_ENV_PROXY: "1",
      PENDULUM_LOCAL_SRT: srtFile,
      PENDULUM_LOCAL_SRT_GIT: srtGitFile,
      ...(outerOn ? { PENDULUM_LOCAL_SRT_HARNESS: outerFile } : {}),
      // Writable beyond the clone: this stage's usage directory, the package caches and its temp directory (not the spend log).
      TMPDIR: stageTmp,
      // pnpm 12 locks its stores in $XDG_RUNTIME_DIR (else /tmp) and chmods that directory: both are read-only in the
      // sandboxes, so every pnpm command failed there. The stage's own temp directory is writable and owner-only.
      XDG_RUNTIME_DIR: stageTmp,
      // Claude Code points its sandboxed commands' TMPDIR at /tmp/claude, shared by every sandbox on the box, unless told.
      CLAUDE_CODE_TMPDIR: stageTmp,
      // claudeDir: Claude Code's skills and agents for this stage, copied out of the clone into the usage directory, which
      // no sandbox may write (checkout.mjs claudePlugin). codexDir: Codex's agent roles, likewise (checkout.mjs codexRoles).
      // claudePrivate: what else of the developer's own the stage's Claude Code folder holds (lib/local.mjs
      // claudeConfigPrivate), for the account's folder as this env names it: unreadable in Claude Code's sandbox.
      // cacheDirs: writable to commands, but no harness's added directory (Claude Code would read a CLAUDE.md there,
      // Copilot .github/agents and skills).
      PENDULUM_LOCAL_SANDBOX: JSON.stringify({ gitId: readGitPin(gitPinFile(ws)), gitPin: gitPinFile(ws), gitBin, ...(bwrapBin ? { bwrapBin, copilotTmp: copilotPrivateTmp(usageDir) } : {}), ...(tools.probe ? { toolchain: tools.probe } : {}), ...(claudeEnv ? { claudeEnv } : {}), ...(transcript ? { transcript } : {}), ...(executor ? { executor } : {}), ...(sessions ? { codexSessions: sessions.dir, codexSessionsMark: sessions.mark } : {}), ...(shown.length ? { readable: shown } : {}), ...(outerOn ? {} : { homeRead: reads.all }), ...(lead.length ? { lead, codexPath: [gitBin, ...lead, base.PATH].join(":") } : {}), ...(ripgrep ? { ripgrep } : {}), addDirs, cacheDirs: caches, readDirs: [usageDir], domains, clone, readOnly: [usageDir], claudeDir: join(usageDir, "claude"), codexDir: join(usageDir, "codex"), credentials, ...(harness === "claude" ? { claudePrivate: claudeConfigPrivate(host) } : {}) }),
      // Every git-lfs transfer of Pendulum's own host-side git (lfs pull, checkout, rebase, push) goes to the repository's
      // own endpoint, whatever .lfsconfig the model wrote (env config outranks that file), over the real history (no
      // refs/replace). scrubbedEnv drops both (with PENDULUM_LFS_PIN) from every child: the harness and the repository's
      // commands never see them.
      ...lfsPinEnv(`https://github.com/${this.repoFull}.git`),
      GIT_NO_REPLACE_OBJECTS: "1",
      PENDULUM_LFS_PIN: "1",
      // The harness this sandbox is set up for: a stage whose labels name another by the time it runs Blocks (choiceGate).
      PENDULUM_STAGE_HARNESS: harness,
      // The hosts this Objective's host labels opened in these sandboxes: a stage whose labels name others by the time it
      // runs Blocks (choiceGate).
      PENDULUM_STAGE_HOSTS: [...new Set(hosts.filter(isSandboxHost))].sort().join(","),
      // The account it runs on, by name only: its result.json, progress comment and the scorecard record it.
      PENDULUM_STAGE_ACCOUNT: account.name,
      ...extra,
    };
  }

  /** What the harness's own sandbox needs beyond the shared env: Copilot its home and its account's token. */
  harnessEnv(issue, addDirs, clone, usageDir, tools = null, harness = this.harness, domains = this.domains(), account = null, shown = tools?.readable || []) {
    if (harness !== "copilot") return {};
    // One Copilot home per Objective, outside every writable directory: it holds the sandbox policy (which the
    // model must not loosen) and the sessions a later stage resumes.
    const home = join(this.ws(issue), ".sandbox", "copilot-home");
    mkdirSync(home, { recursive: true });
    // Its policy, config and MCP servers, as Pendulum's own: whatever an earlier run left there (a link included) is replaced.
    // Linux: Copilot's own TMPDIR (its commands' network rules), denied to its commands.
    // The stage's node, package manager and repository tools (stageEnv) read-only, its global npmrc denied.
    const alsoDenied = platform() === "linux" ? [copilotPrivateTmp(usageDir), ...(tools?.denied || [])] : [];
    const files = { "settings.json": JSON.stringify(copilotLocalSettings({ domains, clone, addDirs, readOnly: [usageDir], readable: shown, alsoDenied }), null, 2), ...copilotHomeFiles() };
    for (const [f, text] of Object.entries(files)) {
      // A directory an earlier run left under the name too.
      rmSync(join(home, f), { force: true, recursive: true });
      writeFileSync(join(home, f), text, { mode: 0o600, flag: "wx" });
    }
    // On macOS Copilot's sandbox cannot read ~/.gitconfig and git then refuses to run; the clone's own config carries
    // Pendulum's identity and credential helper, so git skips the global file (which may hold credentials anyway).
    // The stage's account's token, read now: a declared account's from its own file (none from serve's environment
    // then), the implicit one's from where it always came (never a declared account's token kept from serve's start).
    const token = account ? copilotTokenOf(account) : this.copilotToken || copilotToken();
    return { COPILOT_HOME: home, COPILOT_GITHUB_TOKEN: token, GIT_CONFIG_GLOBAL: "/dev/null" };
  }

  /**
   * Run worker.mjs or review.mjs as a child; its lines are echoed with the issue and stage. A failure before its process
   * starts is marked as Pendulum's own set-up of stage `name` failing (`stageSetup`), which lapse names: never the work's,
   * and never another stage's. Under `pendulum run` or `review` (`solo`: the command), the stage holds one slot of the
   * machine's budget while it runs and none between stages, so following a PR to its merge holds none (serve's own
   * stages hold the slot serve took for them).
   */
  async stage(issue, name, script, args, { left = null } = {}) {
    const end = await this.runStage(issue, name, script, args, left);
    if (end.exit !== MEMORY_LIMIT) return end;
    // Ordinary Block (bench resume-block): no automatic retry on a tick or a change of commands.
    await this.block(issue, name, end.reason, { fix: `Use fewer workers, run the command in parts or raise \`pressure.stage_gb\` in \`~/.cache/pendulum/machine.json\`, then run \`pendulum resume ${issue}\`.` });
    return { ...end, exit: "blocked" };
  }

  async runStage(issue, name, script, args, left) {
    // A stage taken up (takeUp): nothing is set up. One this loop left at a switch: its end awaited. A dead loop's: its
    // end as takeUp collected it under this loop's lease, never one of this loop's stages, so no signal reaches its host.
    if (left) {
      left.ran = true;
      return left.end ?? this.awaitStage(left.usageDir, left.rec, null, left.handle);
    }
    const slot = this.solo ? this.holdSlot({ issue, stage: name }) : null;
    if (slot) (this.stagesHere ??= new Map()).set(issue, { issue, stage: name, since: Date.now(), slot });
    // A stage is set up with one set of settings: from its harness's choice to its env. A change the workflow brings
    // meanwhile waits for every set-up under way to end (refreshSettings).
    this.settingUp = (this.settingUp || 0) + 1;
    let settingUp = true;
    const setUp = () => {
      if (settingUp) this.settingUp -= 1;
      settingUp = false;
    };
    try {
      return await this.startStage(issue, name, script, args, setUp);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      throw err.stageStarted ? err : Object.assign(err, { stageSetup: name });
    } finally {
      setUp();
      if (slot) this.stagesHere.delete(issue);
      slot?.release();
      // A probe's window holds a serve start until its first work stage ends (probeStart).
      if (name === "work") this.probeStarts?.delete(issue);
    }
  }

  async startStage(issue, name, script, args, setUp = () => {}) {
    // Stopping: nothing new starts (the lease stays and this machine's next serve resumes the Objective).
    if (this.stopping) return { code: null, exit: null, usd: null, usageDir: null };
    // A harness a dead stage of this Objective left running (a killed loop, a SIGKILL) goes before a new one starts.
    this.reapHere(issue);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const usageDir = join(this.ws(issue), `usage-${name}-${stamp}`);
    mkdirSync(usageDir, { recursive: true });
    if (name === "work") inheritSourceAttempt(this.ws(issue), usageDir);
    const logFile = join(usageDir, "stage.log");
    const clone = await this.ensureClone(issue);
    // Every stage: the clone's .git is the one Pendulum cloned, or nothing runs in it. The Objective is Blocked rather than
    // the stage failing, which serve would pick up again every tick.
    const pin = gitPinFile(this.ws(issue));
    const moved = gitDirChanged(clone, readGitPin(pin), pin);
    if (moved) {
      log(`#${issue}: refusing to run: ${moved}; remove ${this.ws(issue)} to start the Objective from a fresh clone`);
      await this.blockForClone(issue, name);
      return { code: null, exit: "blocked", usd: null, usageDir };
    }
    // The harness this Objective runs on here (harnessFor): a label no writer applied, a model its harness cannot run or a
    // harness this machine cannot run Blocks before anything is set up for it.
    const runs = script === "worker.mjs" || script === "review.mjs" ? await this.harnessFor(issue, { own: usageDir, stage: script === "review.mjs" ? "review" : "work" }) : { ok: true, harness: this.harness };
    // Two account labels (#265): nothing starts and nothing Blocks; the Objective waits here for one to be left (pinWaiting).
    if (runs.wait) {
      rmSync(usageDir, { recursive: true, force: true });
      return { code: null, exit: "paused", usd: null, usageDir: null, stage: name, pinWait: runs.wait };
    }
    if (!runs.ok) {
      log(`#${issue}: refusing to run: ${runs.reason}`);
      await this.block(issue, name, runs.reason, { fix: runs.fix });
      return { code: null, exit: "blocked", usd: null, usageDir };
    }
    // The account it runs on has its usage limit spent (a stage on this machine met it, limitPaused, in any serve): no
    // stage starts on it until the reset. The Objective pauses as that stage did, and pausedHere resumes it after the reset.
    const account = runs.account?.name ?? runs.harness;
    const hold = this.holdOf(runs.account ?? implicitAccount(runs.harness));
    // An account automatic choice picked is held by a no-reset limit's guess too (it was the first to end).
    const until = runs.harness && (script === "worker.mjs" || script === "review.mjs") ? this.limitUntil(hold, { guess: !!runs.auto }) : null;
    if (until !== null) {
      rmSync(usageDir, { recursive: true, force: true });
      // A guess's end (no reset was reported: holds.mjs spent) is no reset, and is said as an estimate.
      const guessed = until !== this.limitUntil(hold);
      this.saidLimit(runs.harness, account, hold, until, guessed);
      return { code: null, exit: "paused", usd: null, usageDir: null, stage: name, account, hold, pinned: !!runs.pinned, pin: runs.pin ?? null, usageLimit: { harness: runs.harness, reset: new Date(until).toISOString(), since: new Date((this.clock ?? Date.now)()).toISOString(), held: true, ...(guessed ? { guessed: true } : {}) } };
    }
    // The reviewer's account (#1050), when the reviewer runs on another harness: held by its usage limit, the stage pauses
    // on it as on the work's (a reviewer harness a label or setting names; Pendulum's default one gave way already).
    const reviewerHold = runs.reviewer ? this.holdOf(runs.reviewer.account) : null;
    // Automatic choice picks the reviewer's account whenever it is on (reviewerAccount): a no-reset limit's guess holds it too.
    const reviewerUntil = reviewerHold ? this.limitUntil(reviewerHold, { guess: !!this.auto }) : null;
    if (reviewerUntil !== null) {
      rmSync(usageDir, { recursive: true, force: true });
      const guessed = reviewerUntil !== this.limitUntil(reviewerHold);
      this.saidLimit(runs.reviewer.harness, runs.reviewer.account.name, reviewerHold, reviewerUntil, guessed);
      return { code: null, exit: "paused", usd: null, usageDir: null, stage: name, ...reviewerPause(runs.reviewer, reviewerHold), usageLimit: { harness: runs.reviewer.harness, reset: new Date(reviewerUntil).toISOString(), since: new Date((this.clock ?? Date.now)()).toISOString(), held: true, ...(guessed ? { guessed: true } : {}) } };
    }
    if (runs.auto) log(`#${issue}: the ${name} stage runs on ${limitName(runs.harness, account)}, chosen automatically`);
    if (runs.reviewer) log(`#${issue}: the ${name} stage's reviewer runs on ${limitName(runs.reviewer.harness, runs.reviewer.account.name)}`);
    // The stage's own temp directory, short (srt's sockets live there; a socket path has a 108-byte limit) and the
    // only temp space any sandbox may write: with /tmp itself writable, sandboxed code could swap this directory for
    // a symlink into the home directory before the next sandbox opens it. Removed when the stage ends or fails to
    // start; one a killed loop left is cleared when the next stage on this machine makes its own (lib/local.mjs stageTemp).
    const stageTmp = stageTemp(`${issue}-`);
    // The gateway relay's socket directory, when stageEnv made one (handSocketDir's record): removed with the stage.
    // Pendulum's teardown: a failure here is logged, never the stage's end.
    const dropStage = () => this.dropStageDirs(issue, name, stageTmp, usageDir);
    let env;
    try {
      env = this.stageEnv(issue, usageDir, clone, stageTmp, script, runs.harness, runs.hosts || [], runs.account ?? null);
      // The reviewer on its own harness (#1050): that harness's sandbox, login and outer sandbox, made as a stage's own
      // (stageEnv, its files apart), handed to the stage as what its reviewer calls' env changes (reviewerOverlay); the
      // stage is prepared for both harnesses (PENDULUM_STAGE_HARNESS, choiceGate).
      if (runs.reviewer) {
        const reviewerEnv = this.stageEnv(issue, usageDir, clone, stageTmp, null, runs.reviewer.harness, runs.hosts || [], runs.reviewer.account, "reviewer");
        // Automatic choice picked the reviewer's account (reviewerAccount, whenever it is on): a no-reset limit there ends
        // the stage for this loop to move the Objective, as the work account's does (#1077).
        if (this.auto) reviewerEnv[STAGE_AUTO_ENV] = "1";
        env[REVIEWER_STAGE_ENV] = JSON.stringify(reviewerOverlay(env, reviewerEnv));
        env.PENDULUM_STAGE_HARNESS = `${runs.harness},${runs.reviewer.harness}`;
      }
      // Its account chosen automatically (no pin): a usage limit or quota with no reset pauses the stage for this loop to
      // move the Objective (limitPaused), where it would otherwise Block (#332).
      if (runs.auto) env[STAGE_AUTO_ENV] = "1";
      // Git locks an interrupted stage left (a reboot, a killed serve) go first, unless a live process may hold them
      // (lib/local.mjs staleGitLocks); then, fresh: what an earlier stage or run left untracked in this reused clone
      // (prepareClone). Not for a work stage: it may continue the pass its usage limit paused on this clone, and decides
      // that itself, cleaning when it starts fresh (lib/continue.mjs enterStage).
      const locks = staleGitLocks(clone);
      for (const l of locks.live) log(`#${issue}: leaving git lock ${l}: a process on this machine has the clone open`);
      // That git runs on the model's clone: with no secret in its env (scrubbedEnv), as every other git there.
      const gitEnv = scrubbedEnv(env);
      const prepared = await prepareClone(clone, [env.pnpm_config_store_dir, env.BUN_INSTALL_CACHE_DIR], (inner) => exec(...BACKENDS.local.sandbox.git(inner, gitEnv), { env: gitEnv }), { fresh: script !== "worker.mjs", locks: locks.stale }).catch((e) => {
        // A failed start's step (unstart: startCause), which says what probe tells a machine's fault is gone.
        throw Object.assign(e instanceof Error ? e : new Error(String(e)), { startStep: "prepare" });
      });
      for (const l of prepared.locks) log(`#${issue}: removed stale git lock ${l} (no live process holds it)`);
      await this.layPackageManager(issue, clone, env.COREPACK_HOME);
    } catch (e) {
      dropStage();
      const reason = { "outer-sandbox": copilotOuterReason, "sandbox-scan": sandboxScanReason, "login-link": loginLinkReason, "home-link": homeLinkReason, account: e.reason }[e.code];
      if (!reason) throw e;
      log(`#${issue}: refusing to run: ${e.message}`);
      await this.block(issue, name, reason);
      return { code: null, exit: "blocked", usd: null, usageDir };
    }
    // Its env is made: the settings may change from here on.
    setUp();
    // Stopping, or another loop took the lease meanwhile (withLease's heartbeat): no process starts.
    if (this.stopping || this.lost?.has(issue)) {
      // Refused for the lost lease: withLease reports the stage as ended for it.
      if (this.lost?.has(issue)) this.lost.get(issue).ended = true;
      dropStage();
      return { code: null, exit: null, usd: null, usageDir };
    }
    // A sandbox gap the probe found that this work stage would meet (stopProbeStart): no process starts, and it Blocks.
    if (this.probeStopOf(issue, name)) {
      dropStage();
      return this.probeStopped(issue, name, { code: null, exit: null, usd: null, usageDir });
    }
    // With automatic account choice on, the round-robin counts this start (a pinned one too): its process runs now.
    if (this.auto && runs.account) this.startedOn(runs.account);
    if (this.firstSetup.has(issue)) {
      env.PENDULUM_LOCAL_FIRST_SETUP_MS = String(this.firstSetup.get(issue));
      // Its first install adds to the seed (worker.mjs), before any harness runs on its caches.
      env.PENDULUM_LOCAL_SEED = JSON.stringify({ seed: this.seedDir(), caches: seedCaches(this.ws(issue), join(this.ws(issue), "repo")) });
      this.firstSetup.delete(issue);
    }
    // The token goes to the stage on a pipe (fd 3) that it reads once and closes: never in its env, where every process
    // it starts would inherit it, nor in a file. With an App, the stage asks its host for each notice token and reader
    // token over Node's IPC channel (fd 4), which Node keeps from everything the stage starts (app-token.mjs
    // serveNotices, serveReader). All come from the stage's host (stage-host.mjs), which this process hands them to on a
    // pipe of its own; the reader token is this loop's own while it lasts.
    const notice = this.noticeApp ? ["--notice", "ipc", "--reader", "ipc"] : [];
    // The work and review stages: the worker secrets' values from this shell (lib/worker-secrets.mjs), which the worker
    // carries to its harness only and the review stage to its fix and answer passes only (never the reviewer), as the
    // workflow's `worker_secret_values` reaches a runner's; nothing before the stage gets them.
    // Only the SOURCEs machine.json's `secrets` lists (localEnv): the setting may come from the workflow, repository content.
    const values = script === "worker.mjs" || script === "review.mjs" ? localSecretValues(input("worker_secrets", { env }), process.env, this.localEnv().allowed) : "";
    // This process posts what the stage leaves too: none of those values. Its host redacts every one it relays. Only
    // the handed ones: a stage here never sees another, and holding one would refuse a push that writes it.
    holdSecrets([...parseSecretValues(values).values()]);
    const root = this.stageRoot();
    const pr = args.includes("--pr") ? Number(args[args.indexOf("--pr") + 1]) : null;
    // What any loop of this checkout needs to collect the stage's end (stageEnded): this process, this loop started
    // again on a new pinned release, or a later serve here once this loop's process is gone (`loop`: leftHere).
    const card = { holder: this.holder, loop: processRecord(process.pid), issue, stage: name, pr, release: this.releaseOf(root), started: (this.clock ?? Date.now)(), stageTmp, log: logFile, harness: runs.harness ?? null, account: runs.account ? account : null, hold, pinned: !!runs.pinned, pin: runs.pin ?? null, reviewer: runs.reviewer ? { harness: runs.reviewer.harness, account: { name: runs.reviewer.account.name } } : null, reviewerHold };
    // The stage's host names it (STAGE_RECORD, with `card`) before it starts it: from then on a later start on this
    // machine never runs a second stage beside it (liveStage), and this loop collects its end once, in this process or
    // the one it starts again as, or a later serve does once this process is gone.
    const recorded = () => {
      try {
        return JSON.parse(readFileSync(join(usageDir, STAGE_RECORD), "utf8"));
      } catch {
        return null;
      }
    };
    let host;
    try {
      host = await launchStage({ home: this.machinePlaces().home, script: join(root, "scripts", script), args: ["--repo", this.repoFull, ...args, "--checkout", clone, "--usage-dir", usageDir, "--token-fd", "3", ...notice], env: values ? { ...env, PENDULUM_INPUT_WORKER_SECRET_VALUES: values } : env, usageDir, prefix: `[#${issue} ${name}]`, payload: { token: this.token, notice: this.noticeApp ?? null, reader: this.reader?.cur ?? null, secrets: heldSecrets(), card } });
    } catch (e) {
      // A host that named its stage runs it, whatever became of its launch: its end is watched for, never its temp removed.
      // One gone by now ran no stage: its record and exit record go with its temp (hostAfterFailedLaunch).
      const named = hostAfterFailedLaunch(usageDir);
      if (!named) {
        dropStage();
        throw e;
      }
      host = { pid: named.pid, gone: null };
    }
    // Its process started: a failure from here on is no failure of its set-up (stage(): `stageStarted`).
    const rec = recorded() ?? { ...processRecord(host.pid), format: STAGE_FORMAT, ...card };
    const ended = await (async () => {
      // The release it runs from stays on this machine while it runs, whatever serve runs by then (pruneReleases).
      markInUse(dirname(root), { ...this.releaseOpts, pid: host.pid });
      // The one more try resume granted a 5xx (serverVerdict) is made now, its stage's process started; never before.
      this.tryStarted(issue);
      return this.awaitStage(usageDir, rec, host.gone);
    })().catch((e) => {
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { stageStarted: true });
    });
    // Ended for a sandbox gap the probe found meanwhile (stopProbeStart): Blocked naming it, whatever its exit was.
    return this.probeStopOf(issue, name) ? this.probeStopped(issue, name, ended) : ended;
  }

  /** The release a stage that starts from `root` (stageRoot) runs, as the log and `pendulum status <issue>` name it. */
  releaseOf(root) {
    return root === PLUGIN_ROOT ? runningName((this.pendulum ??= runningPendulum())) : `clockgrove/pendulum@${this.repin?.ref}`;
  }

  /**
   * Wait for the end of the stage `rec` names (STAGE_RECORD: its host's process and what stageEnded reads), then collect
   * it. `gone`: launchStage's, for a host this process started; else its exit record is watched for (watchStage). While
   * it runs it is one of this loop's stages (`children`: a stop or a lost lease ends it) and in its own process
   * (`inStage`: serve's switch to a new release waits for nothing it does, switchStep). `handle`: its stageHandle, when
   * the caller made it one of this loop's stages before (takeUp).
   */
  async awaitStage(usageDir, rec, gone = null, handle = this.stageHandle(usageDir, rec)) {
    this.children.add(handle);
    // Told to stop before it was one of this loop's stages: stopped now, as stopOnSignals stops the others.
    if (this.stopping) handle.kill("SIGTERM");
    this.trackUse(rec);
    // A switch that waited for this stage's set-up goes on now (serve's tick).
    if (this.switchWaits) this.wake?.();
    try {
      // Watched beside the launch's own end too, for what the stage says of its slot (noteIdle).
      const seen = this.watchStage(usageDir, rec);
      await (gone ?? seen);
    } finally {
      // Its end is this process's from here: a switch now waits for its collection.
      this.endUse(rec);
      this.children.delete(handle);
    }
    const ended = this.stageEnded(usageDir, rec);
    // One that ended with no exit (killed, out of memory) left its label on (active.mjs).
    if (!ended.exit) await dropActive(this.repo, rec.issue, this.holder, this.opts);
    // Paused for memory (pauseNewest) and gone before it wrote its end: no lapse, a pause all the same.
    return !ended.exit && rec.paused ? { ...ended, exit: "paused", memory: rec.paused } : ended;
  }

  /** The stage `rec` names as one of this loop's stages (`children`): by its Objective, signalled through its host (signalStage). */
  stageHandle(usageDir, rec) {
    return { issue: rec.issue, stage: rec.stage, kill: (sig) => this.signalStage(usageDir, rec, sig) };
  }

  /**
   * Settles once the stage `rec` names has ended: its host's exit record is there, or its host is gone without one
   * (killed), or its record is (collected). Watched in its usage directory; serve's tick checks it too (stageChecks), for a host killed outright.
   */
  watchStage(usageDir, rec) {
    return new Promise((done) => {
      let watcher = null;
      let over = false;
      const check = () => {
        if (!over) this.noteIdle(usageDir, rec.issue);
        if (over || (!existsSync(join(usageDir, STAGE_EXIT)) && existsSync(join(usageDir, STAGE_RECORD)) && sameProcess(rec) !== false)) return;
        over = true;
        watcher?.close();
        this.stageChecks.delete(check);
        done();
      };
      (this.stageChecks ??= new Set()).add(check);
      try {
        // Its log and events are written there all the time: only the stage's own marks are looked at.
        watcher = watch(usageDir, (_, name) => void ((!name || [STAGE_EXIT, STAGE_RECORD, STAGE_IDLE, STAGE_WAIT].includes(name)) && check()));
        watcher.on("error", () => {});
      } catch {
        // no watch on this directory: serve's tick checks it
      }
      check();
    });
  }

  /**
   * A signal from this loop to its stage (a stop, a lost lease, a probe's gap): to its host, which passes it on; SIGKILL
   * to the host's whole process group. Its record says so first: a stage this loop stopped is never taken up after a
   * switch (leftHere), and its Objective resumes as any paused one does.
   */
  signalStage(usageDir, rec, sig) {
    if (sameProcess(rec) === false) return;
    rec.stopped = true;
    try {
      writeWhole(join(usageDir, STAGE_RECORD), JSON.stringify(rec));
    } catch {
      // the signal still goes
    }
    try {
      process.kill(sig === "SIGKILL" ? -rec.pid : rec.pid, sig);
    } catch {
      // gone
    }
  }

  /**
   * Collect the end of the stage `rec` names, once: its records go, its temp and relay socket directories with them, its
   * account's holds learn what it met (served, a quota reading, a no-reset limit), and the end comes back as stage()
   * returns it: {code, signal, exit, spend, usageDir, stage, log, served, account fields, outage, usageLimit, memory}.
   */
  stageEnded(usageDir, rec) {
    const { code, signal } = stageExitOf(usageDir) ?? { code: null, signal: null };
    try {
      for (const f of [STAGE_RECORD, STAGE_EXIT, STAGE_IDLE, STAGE_WAIT]) rmSync(join(usageDir, f), { force: true });
    } catch {
      // left: liveStage finds its process gone
    }
    const result = stageResult(usageDir);
    this.dropStageDirs(rec.issue, rec.stage, rec.stageTmp, usageDir);
    const { issue, harness, account, hold, reviewer, reviewerHold, started } = rec;
    const now = (this.clock ?? Date.now)();
    // A pass on its account completed (the provider served it, and no usage limit ended it): its back-off streak ends,
    // when the stage started after the newest limit met there (holds.mjs served).
    if (account && result && workServed(result, harness)) this.holdStore(hold).served({ harness, account: hold.key, now, started });
    // The provider's quota reading for the account (session.mjs writeUsage `quota`): kept with the machine's holds,
    // for every serve's automatic account choice (#391); only the stage's own harness's.
    if (account && result?.quota?.windows && result.quota.harness === harness) this.holdStore(hold).reading({ harness, account: hold.key, now, windows: result.quota.windows });
    // A served stage that reported none: the account reports nothing (an API key, Copilot), kept as a fact.
    else if (account && servedSilent(result)) this.holdStore(hold).silent({ harness, account: hold.key, now });
    // Blocked on its usage limit with no reset reported (session.mjs writeUsage `limitRefused`): automatic account
    // choice, in this serve and any other here that has it on, passes the account over for a while (holds.mjs spent);
    // nothing else holds on it, and a serve with it off writes no guess.
    if (this.auto && account && result?.exit === "blocked" && result.limitRefused && result.limitRefused.harness !== reviewer?.harness) {
      const end = this.holdStore(hold).spent({ harness, account: hold.key, now, window: result.limitRefused.limitType ?? null, steps: this.guessSteps() });
      log(`#${issue}: ${limitName(harness, account)} reached its usage limit with no reset reported; automatic account choice passes it over until ${logTime(end)}`);
    }
    // The reviewer on its own harness (#1077): its served passes, quota reading and no-reset limit are its own
    // account's, kept with the machine's holds as the work account's are.
    if (reviewer && result?.reviewer?.harness === reviewer.harness) this.reviewerHolds(issue, reviewer, reviewerHold, result, started);
    // `served`: a harness pass the provider served in this stage (writeUsage's servedPasses, which leaves the stage's
    // decision calls out), the progress outagePaused reads between pauses.
    // A usage limit the reviewer met on its own harness (#1050) holds the reviewer's account, not the work's.
    const reviewerLimit = reviewer && result?.usageLimit?.harness === reviewer.harness && reviewer.harness !== harness;
    return { code, signal, exit: result?.exit ?? null, ...(result?.exit === MEMORY_LIMIT ? { reason: result.reason } : {}), ...stageSpendOf(result), usageDir, stage: rec.stage, log: rec.log, served: Number(result?.servedPasses) > 0, ...(reviewerLimit ? reviewerPause(reviewer, reviewerHold) : account ? { account, hold, pinned: !!rec.pinned, pin: rec.pin ?? null } : {}), ...(result?.exit === "paused" && result.outage ? { outage: result.outage } : {}), ...(result?.exit === "paused" && result.usageLimit ? { usageLimit: result.usageLimit } : {}), ...(result?.exit === "paused" && result.memory ? { memory: result.memory } : {}) };
  }

  /** Remove a stage's own temp directory and its gateway relay socket directory (handSocketDir's record): Pendulum's teardown, a failure logged and never the stage's end. */
  dropStageDirs(issue, name, stageTmp, usageDir) {
    try {
      dropOwned(stageTmp);
      dropSocketDir(usageDir);
    } catch (e) {
      log(`#${issue}: the ${name} stage's temp or relay socket directory could not be removed (${String(e?.message || e).slice(0, 160)}); left in place`);
    }
  }

  /**
   * The stages whose end this serve collects, from their records in the Objectives' usage directories, none whose end a
   * task here awaits (`running`) [{issue, usageDir, rec, collect}]:
   * - one this loop left running when it started again on a new pinned release in this process (restartOn), or one a
   *   loop of this machine started whose process is gone (deadLoop: serve or `run` crashed or was killed, the machine
   *   restarted): taken up (takeUp), and ended as the loop that started it would have ended it;
   * - one stopped (`collect`: by this loop meanwhile, or by the dead loop before it went): its end collected
   *   (collectEnd), its Objective resumed as paused.
   */
  leftHere(running) {
    const root = join(this.dev, ".pendulum");
    let names;
    try {
      names = readdirSync(root);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      const issue = Number(name);
      if (String(issue) !== name || issue <= 0 || running.has(issue) || this.inStage?.has(issue)) continue;
      for (const usageDir of usageDirs(join(root, name))) {
        let rec;
        try {
          rec = JSON.parse(readFileSync(join(usageDir, STAGE_RECORD), "utf8"));
        } catch {
          continue;
        }
        // Another release's stage (its record's form): left to end, then resumed as paused (liveStage).
        if (rec?.issue !== issue || rec.format !== STAGE_FORMAT) continue;
        const mine = rec.holder === this.holder;
        if (!mine && !this.deadLoop(rec)) continue;
        out.push({ issue, usageDir, rec, collect: !!rec.stopped });
        break;
      }
    }
    return out;
  }

  /**
   * Whether the loop that started the stage `rec` names was a loop of this machine whose process is gone: its process
   * record (`loop`: pid, start time and boot) is no live process, or is this process under another holder (an image it
   * ran before, restartOn).
   */
  deadLoop(rec) {
    if (!rec?.holder || rec.holder === this.holder || !sameMachineHolder(rec.holder) || !rec.loop) return false;
    return Number(rec.loop.pid) === process.pid || sameProcess(rec.loop) === false;
  }

  /**
   * Collect the end of a stopped stage no loop of this process runs under its lease (leftHere's `collect`), once it
   * ends (waitEnd, claimed). Its Objective resumes as any paused one does. Returns the end, or null when another
   * collector had it.
   */
  async collectEnd({ issue, usageDir, rec }) {
    await this.waitEnd(issue, usageDir, rec, "collecting its end");
    return this.claimed(issue, usageDir, rec);
  }

  /**
   * Wait for the end of a stage no loop of this process runs (`then`: what follows, for the log). While it runs it
   * counts as in its own process (switchStep). Its record stays in place: another loop here lists it (leftHere), so it
   * never resumes the Objective afresh beside it.
   */
  async waitEnd(issue, usageDir, rec, then) {
    log(`#${issue}: its ${rec.stage} stage on ${rec.release}, started ${whenText(rec.started)} by ${rec.holder === this.holder ? "this loop, which stopped it" : "a loop whose process is gone"}: ${then} ${existsSync(join(usageDir, STAGE_EXIT)) || sameProcess(rec) === false ? "now" : "once it ends"}`);
    this.trackUse(rec);
    if (this.switchWaits) this.wake?.();
    try {
      await this.watchStage(usageDir, rec);
    } finally {
      this.endUse(rec);
    }
  }

  /**
   * Claim the end of a stage that has ended and collect it, in one step with no wait between: its record renamed, so
   * a second collector finds none, then stageEnded (its account's holds, temp and relay directories and records dealt
   * with once). Returns the end, or null when another collector had it.
   */
  claimed(issue, usageDir, rec) {
    const claim = join(usageDir, `${STAGE_RECORD}.collecting`);
    try {
      renameSync(join(usageDir, STAGE_RECORD), claim);
    } catch {
      return null;
    }
    const end = this.stageEnded(usageDir, rec);
    rmSync(claim, { force: true });
    log(`#${issue}: its ${rec.stage} stage's end, collected: ${stageEndText(end)}`);
    return end;
  }

  /**
   * Take up a stage under this loop's lease and end it as the loop that started it would have: its exit applied (work
   * delivered goes on to its review or merge, followed to the merge with `wait`; a Question or a Block stands as
   * recorded), never started again.
   * - One this loop left running when it started again on a new release: taken up at once, one of this loop's stages
   *   from then (a stop, or the lease lost while it is taken, ends it); its lease stays this loop's.
   * - One a loop of this machine left whose process is gone: once it ends (waitEnd; its lease stays that loop's until
   *   then, as the stage runs under it), the lease taken over from that loop, and only then its end claimed and
   *   collected (claimed), so no loop here resumes the Objective afresh between the two: its record is there until the
   *   lease is this loop's. A loop that dies before the claim leaves the record for the next one here. One that ended
   *   with no exit record has nothing to go on from: collected, and its Objective resumed as paused.
   * Returns the Objective's end, or null when another collector had the stage's.
   */
  async takeUp({ issue, usageDir, rec }, { wait = false } = {}) {
    const dead = rec.holder !== this.holder;
    if (dead) {
      await this.waitEnd(issue, usageDir, rec, "going on from its exit");
      // Its record gone meanwhile: another loop here went on from it.
      if (!existsSync(join(usageDir, STAGE_RECORD))) return null;
      if (!stageResult(usageDir)?.exit) return this.claimed(issue, usageDir, rec);
    } else log(`#${issue}: taking up its ${rec.stage} stage, in flight on ${rec.release} since ${whenText(rec.started)}, which this loop started before it switched releases`);
    const left = { usageDir, rec, handle: this.stageHandle(usageDir, rec), ran: false, end: null };
    if (!dead) this.children.add(left.handle);
    // A dead loop's stage: claimed under the lease. Gone by then, another loop here went on from it before this one
    // took the lease, and there is nothing left to do.
    const go = (fn) => (lease) => {
      if (!dead) return fn(lease);
      left.end = this.claimed(issue, usageDir, rec);
      return left.end ? fn(lease) : { exit: "skipped" };
    };
    try {
      const out = rec.stage === "review" ? await this.withLease(issue, "review", go((lease) => this.review(issue, rec.pr, { left, wait, lease }))) : await this.withLease(issue, "work", go((lease) => this.work(issue, { left, wait, lease })));
      if (left.ran || left.end) return out;
      if (!dead) {
        // Not taken (another holder's live lease, or this loop stopping): the stage runs under no lease of this loop's,
        // so it is stopped, and its end is collected as a stopped stage's (leftHere, collectEnd).
        log(`#${issue}: its ${rec.stage} stage was not taken up (${out?.exit ?? "no lease"}); stopping it, and its end is collected once it stops`);
        this.signalStage(usageDir, rec, "SIGTERM");
      } else if (out?.holder && !sameMachineHolder(out.holder)) {
        // Another machine's or the Action's lease: the Objective is that holder's, and this stage's end is only
        // collected. A loop of this machine that holds it takes the stage up itself; a stop leaves it for the next one.
        this.claimed(issue, usageDir, rec);
      }
      return out;
    } finally {
      this.children.delete(left.handle);
    }
  }

  /**
   * The work stage `ended` that a probe's sandbox gap stopped (stopProbeStart): the Objective Blocked naming the gap. A
   * Block that could not be written leaves the stage's end as it was.
   */
  async probeStopped(issue, name, ended) {
    const reason = this.probeStopOf(issue, name);
    this.probeStarts?.delete(issue);
    // A Block that could not be written ends the stage as a lapse (leaseEnd), whether its process ran or not: the lease
    // stays, and the resume meets the same gap (probeStopOf) and Blocks again, never running in it.
    return this.block(issue, name, reason, { key: PROBE_STOP_KEY }).then(
      () => ({ ...ended, exit: "blocked" }),
      (e) => (log(`#${issue}: its Block for the probe's sandbox gap could not be written: ${String(e?.message || e).slice(0, 160)}`), { ...ended, exit: null, stage: name }),
    );
  }

  /**
   * Block the Objective whose clone's .git is not the one Pendulum cloned: a fixed reason, no local path. A repeat on the
   * same clone updates its Blocked comment rather than adding one. `gh`: the GitHub calls (a test's own).
   */
  async blockForClone(issue, name, gh = { findPr, removeLabel, applyExit }) {
    await this.block(issue, name, gitIdentityReason(issue), { key: gitIdentityKey(name, readGitPin(gitPinFile(this.ws(issue)))), gh });
  }

  /**
   * Block the Objective with a fixed reason (never probe or harness output). Its PR loses the review label (the reviewer,
   * which drops it on every exit, never starts here), so serve does not pick it again. `key`: the Blocked comment a
   * repeat of the same condition updates.
   */
  async block(issue, name, reason, { key = null, cause = "setup", fix = null, gh = { findPr, removeLabel, applyExit } } = {}) {
    const inputs = resolveInputs({ args: { repo: this.repoFull }, env: this.baseEnv() });
    const pr = await gh.findPr(this.repo, `pendulum/${issue}`, this.opts).catch(() => null);
    if (pr) await gh.removeLabel(this.repo, pr.number, REVIEW_LABEL, this.opts).catch((e) => log(`#${issue} review label: ${e.message.slice(0, 120)}`));
    await gh.applyExit(this.repo, { maxParts: inputs.maxParts, issue, pr, exit: "blocked", reason, key, cause, ...(fix ? { fix } : {}), notify: inputs.notify, stage: name }, this.opts);
  }

  /**
   * SIGINT, SIGTERM or SIGHUP to `run`, `review` or `serve`: stop. Nothing new starts, every stage process gets SIGTERM
   * (it stops its harness's process group before it exits: proc.mjs stopGroups), and the leases stay, so the Objectives
   * pause and this machine's next `pendulum run` or `pendulum serve` takes them up again. A start that has written no lease
   * yet writes none and puts its Objective back to Queued (withLease's `onStop`, serve's unpick), so none is left Running
   * with no lease. Exits once `whenSettled()` resolves (the work in flight, wound down) or 30 s pass.
   */
  stopOnSignals(whenSettled) {
    let stoppedAt = 0;
    const stop = async (sig) => {
      const code = 128 + (osConstants.signals[sig] || 2);
      // A second signal, not the echo of the first (Ctrl-C reaches the front end and this process at once), ends it now.
      if (stoppedAt) {
        if (Date.now() - stoppedAt > 1_000) process.exit(code);
        return;
      }
      stoppedAt = Date.now();
      this.stopping = true;
      for (const wake of this.wakers || []) wake();
      log(`stopping (${sig}): ending ${this.children.size} stage process(es); their Objectives stay Running, paused, and the next pendulum run or serve on this machine takes them up (the dispatcher Blocks one only after the claim pause away, claim_pause_hours, a day by default); a start with no lease yet goes back to Queued; signal again to exit at once`);
      for (const child of this.children) child.kill("SIGTERM");
      // A probe of a held account under way (probeHold) ends with the loop.
      this.probeStop?.abort();
      this.cacheStop?.abort();
      await Promise.race([Promise.resolve(whenSettled()).catch(() => {}), new Promise((r) => setTimeout(r, 30_000))]);
      process.exit(code);
    };
    for (const s of STOP_SIGNALS) process.on(s, () => void stop(s));
  }

  /** Wait `ms`, or less when this loop is told to stop. */
  pause(ms) {
    if (this.stopping) return Promise.resolve();
    this.wakers ??= new Set();
    return new Promise((r) => {
      const done = () => {
        clearTimeout(t);
        this.wakers.delete(done);
        r();
      };
      const t = setTimeout(done, ms);
      this.wakers.add(done);
    });
  }

  /** Stop the harness runs a dead stage of the Objective left on this machine (reapLeftRuns), and say so. */
  reapHere(issue) {
    const reaped = reapLeftRuns(this.ws(issue));
    if (reaped) log(`#${issue}: stopped ${reaped} harness run(s) an earlier stage left running on this machine`);
    const dirs = reapSocketDirs(this.ws(issue));
    if (dirs) log(`#${issue}: removed ${dirs} gateway relay socket director${dirs === 1 ? "y" : "ies"} a dead stage left`);
  }

  /**
   * The Objective's lease as GitHub shows it now (reconcile.mjs leaseOf; null for none), read up to `tries` times: a
   * read that fails or cannot check its author is read again after a pause, never taken for "no lease". Throws when
   * every read failed.
   */
  async readLease(issue, tries = 3, opts = this.opts, { listed = null, listedAt = 0 } = {}) {
    for (let i = 1; ; i += 1) {
      try {
        const comments = listed ? await this.commentsOf(listed, opts, listedAt) : await listComments(this.repo, issue, opts);
        const lease = leaseOf(comments, issue, githubNow(), { writersKnown: await primeWriters(this.repo, opts) });
        if (lease?.unread) throw new Error(lease.why ?? "the Objective's lease could not be checked (its author's access is unread)");
        return lease;
      } catch (e) {
        if (i >= tries) throw e;
        await new Promise((r) => setTimeout(r, this.leaseRetryMs ?? 2000));
      }
    }
  }

  /**
   * An Objective's comments, for `listed` as this tick's listing (asked for at `listedAt`) gives it: its kept read while
   * that listing shows it unchanged (reconcile.mjs keptReads, #996), its authors' access checked as a read's would be;
   * else read, and kept.
   */
  async commentsOf(listed, opts, listedAt) {
    const n = listed.number;
    const kept = (this.kept ??= new Map()).get(n);
    const given = await keptGiven(this.repo, kept, listed, opts);
    if (given.comments) {
      kept.checked = listedAt;
      return given.comments;
    }
    const comments = await listComments(this.repo, n, opts);
    this.kept.set(n, { ...keptOf(listed, { comments }), checked: listedAt });
    return comments;
  }

  /**
   * One renewal of this loop's lease on `issue` (reconcile.mjs renewLease), `wroteAt` when its last renewal was
   * answered. Serve's bound on its own calls per active Objective (#996): one PATCH a LEASE_RENEW_MS (12 an hour) and
   * no read for it, once a tick's listing asked for after that write found the issue unchanged (the kept read's
   * `checked`); the edit is then kept as GitHub made it (keptAfterEdit), so neither this renewal nor the tick reads the
   * issue back. While its stage runs here, its comments and timeline are read again only for a changed label or comment
   * count, or once the lease the kept read shows has run out (keptReads `since`); after it, once per change; plus each tick's one listing of the open Objectives and one of the open PRs, shared
   * by every Objective. Without such a listing (a tick still to come) the renewal reads the comments (conditionally).
   */
  async renewHere(issue, who, opts, wroteAt) {
    const kept = (this.kept ??= new Map()).get(issue);
    const known = kept && kept.checked > wroteAt;
    const comments = known ? await verifyAuthors(this.repo, kept.comments, opts) : null;
    const r = await renewLease(this.repo, issue, who, opts, { comments });
    const next = r.ok && known && this.kept.get(issue) === kept ? keptAfterEdit(kept, r.comment) : null;
    if (next) this.kept.set(issue, next);
    return r;
  }

  /**
   * Hold the Objective's lease (lib/reconcile.mjs) for the length of fn, for `action` ("work", "review", "merge"): the
   * one hold every route's passes respect; `fn(lease)` may name another action it goes on with (`lease.act`). A stage
   * that ends with an exit record releases it. One that ends without (killed, crashed, threw) keeps it and this loop
   * resumes it once (pausedHere); a second such end in a row Blocks it here with the stage's exit and log (lapse). A
   * lease that cannot be read or written is a failed start (`startFailed`, runObjective's unstart).
   *
   * The lease is taken by write-then-read-back, and the oldest unexpired holder wins: of two loops that write at once,
   * the later reads the other's name back, deletes its own and leaves the Objective alone. A lease left by this
   * machine's own dead loop (deadHereHolder) is over at once. Each renewal reads the holder first: one that names
   * another pass ends this loop's stage of the Objective (`lost`): no lapse, and this loop never resumes it from that.
   * Not taken, fn never runs: {exit: "skipped"}, with the `holder` that has the lease when another does.
   */
  /** The holder this loop's stages of Objective `issue` take its lease as (reconcile.mjs stageHolder): never the loop's own. */
  stageOf(issue) {
    return stageHolder(this.holder, "stage", issue);
  }

  /**
   * The plugin a stage that starts now runs from: the pinned release's once serve has it ready (followPin, #739), else
   * the one serve itself runs. A checkout that changed since its fetch is never run (restartOn checks the same).
   */
  stageRoot() {
    const r = this.repin;
    if (r?.state !== "ready" || !r.checkout?.dir) return PLUGIN_ROOT;
    if (r.rootOk === undefined) r.rootOk = !checkoutProblem(r.checkout);
    return r.rootOk ? join(r.checkout.dir, "plugin") : PLUGIN_ROOT;
  }

  async withLease(issue, action, fn, { onStop = null } = {}) {
    let held;
    try {
      held = await this.readLease(issue);
    } catch (e) {
      // Who holds it is unknown: nothing about the Objective may change on this (unstart).
      throw Object.assign(e, { startFailed: "lease-read" });
    }
    const gone = (l) => deadHereHolder(l.holder, { own: this.holder });
    const others = othersLease(held, this.holder);
    if (others) {
      log(`#${issue}: ${held.holder} holds it for ${held.action}; leaving it alone`);
      return { exit: "skipped", holder: held.holder };
    }
    // Told to stop before the lease: none is taken. With no lease on the issue at all, `onStop` settles it (a work
    // start puts a picked Objective back to Queued); one already there stays, for the loop that resumes it.
    if (this.stopping) {
      if (!held && onStop) await onStop().catch((e) => log(`#${issue}: stopping before its lease, it could not be put back to Queued (${String(e?.message || e).slice(0, 120)}); the next serve's tick does it`));
      return { exit: "skipped" };
    }
    // The stage's own holder (stageOf): this loop's tick reads the stage's lease as another holder's and waits for it,
    // so it never merges beside its own review stage. This loop's own pick (its `start` lease) is taken over in place.
    const who = { holder: this.stageOf(issue), route: "local", action };
    let took;
    try {
      took = await takeLease(this.repo, issue, who, this.opts, { gone, adopt: (l) => l.holder === this.holder && String(l.action).startsWith("start ") });
    } catch (e) {
      throw Object.assign(e, { startFailed: "lease", othersLease: others });
    }
    if (took.unread) throw Object.assign(new Error(took.why ?? "the Objective's lease could not be read back"), { startFailed: "lease-read" });
    if (!took.ok) {
      log(`#${issue}: ${took.other.holder} took it first (for ${took.other.action}); leaving it alone`);
      (this.ceded ??= new Set()).add(issue);
      return { exit: "skipped", holder: took.other.holder };
    }
    this.ceded?.delete(issue);
    (this.leased ??= new Set()).add(issue);
    // The Objectives this loop runs a stage of now, and since when it holds their lease: a tick takes its kept reads of
    // them (reconcile.mjs keptReads `since`).
    const runs = (this.runs ??= new Map()).set(issue, Date.now());
    // Pendulum's mark of the pendulum:local label this process put on it, when the pick could not write it (backfillMark).
    await this.backfillMark(issue).catch((e) => log(`#${issue}: local-route mark: ${String(e?.message || e).slice(0, 120)}`));
    // One renewal at a time: while this machine's network is down a write waits for it (lib/network.mjs), and the
    // renewals due meanwhile are skipped rather than queued behind it. `stop` ends them with the stage: one in flight
    // then has its read, or its wait for the network, ended and starts no write (rest's `stopSignal`).
    let beating = null;
    let lost = null;
    const stop = new AbortController();
    const opts = { ...this.opts, stopSignal: stop.signal };
    // When this loop's last write of the lease was answered (renewHere): the take, then each renewal.
    let wroteAt = Date.now();
    const heartbeat = async () => {
      const r = await this.renewHere(issue, who, opts, wroteAt);
      if (r.ok) wroteAt = Date.now();
      if (stop.signal.aborted || r.ok || r.unread) {
        // The mark's own failure is no failed renewal: logged, and the lease's next renewal is a whole beat away.
        if (r.ok) await this.backfillMark(issue, opts).catch((e) => log(`#${issue}: the local route mark could not be written (${String(e?.message || e).slice(0, 120)})`));
        return r.ok ? "ok" : "retry";
      }
      // Gone with no other holder (a person deleted the comment): written again, as a new lease.
      if (!r.lost) {
        await takeLease(this.repo, issue, who, opts, { gone }).finally(() => (wroteAt = Date.now()));
        return "ok";
      }
      lost = r.lost;
      runs.delete(issue);
      log(`#${issue}: ${lost} holds it now; ending this loop's stage of it`);
      // `ended`: a stage of it ended here for the lost lease (a process killed, or stage() refusing to start one).
      const mark = { ended: false };
      (this.lost ??= new Map()).set(issue, mark);
      for (const child of this.children || []) {
        if (child.issue !== issue) continue;
        child.kill("SIGTERM");
        mark.ended = true;
      }
    };
    // Every LEASE_RENEW_MS, and a renewal that did not land again in a minute (renewEvery, #1022); a lost lease ends them.
    const stopBeating = renewEvery(
      () =>
        (beating = heartbeat().then(
          (r) => (lost ? "end" : r),
          (e) => {
            if (!stop.signal.aborted) log(`#${issue} lease: ${e.message.slice(0, 120)}; tried again in a minute`);
            return "retry";
          },
        )).finally(() => {
          beating = null;
        }),
      { everyMs: this.heartbeatMs ?? LEASE_RENEW_MS },
    );
    // The body's hold on the lease: `act` names the action it goes on with (a review chained after its work, #1161),
    // renewed at once after the renewal in flight and by every renewal after, so the issue shows the stage that runs and
    // a loop that takes the Objective up after this one resumes that stage.
    const lease = {
      act: async (next) => {
        if (next === who.action || stop.signal.aborted) return;
        who.action = next;
        await beating;
        await heartbeat().catch((e) => log(`#${issue} lease: ${String(e?.message || e).slice(0, 120)}; its next renewal names ${next}`));
      },
    };
    let result = null;
    let failure = null;
    try {
      result = await fn(lease);
      // A stage ended for the lost lease is skipped; anything else the body did (a merge it followed to the end) stands.
      return lost && this.lost?.get(issue)?.ended ? { exit: "skipped" } : result;
    } catch (e) {
      failure = e;
      throw e;
    } finally {
      // What a tick kept of it while the stage ran misses the stage's last edits: the next one reads it.
      runs.delete(issue);
      this.kept?.delete(issue);
      // The stage has ended: no renewal starts, and the one in flight is ended and has settled before the lease is
      // released, lapsed or kept below, so none writes it back after.
      const stopped = stopBeating();
      stop.abort();
      await stopped;
      this.lost?.delete(issue);
      const end = leaseEnd({ lost, stopping: !!this.stopping, failure, result });
      // The lease went to another holder (a renewal read its name): its stage is that holder's.
      if (end === "ceded") {
        (this.ceded ??= new Set()).add(issue);
        this.lapsed?.delete(issue);
        this.offline?.delete(issue);
      }
      // Stopping serve pauses its work ("kept"): the lease stays, expires, and this machine's next serve resumes it. A
      // failed start is unstart's to settle.
      // A stage this machine's network ended (`paused`): no lapse, the lease stays, and pausedHere resumes it once
      // the host answers again (outagePaused).
      else if (end === "paused") await this.outagePaused(issue, result);
      // Only a stage's own end (or a throw) without an exit record lapses; anything else that ends (a merge followed
      // and not merged yet) releases the lease as an exit does.
      else if (end === "lapse") {
        this.offline?.delete(issue);
        await this.lapse(issue, result, failure);
      } else if (end === "drop") {
        this.lapsed?.delete(issue);
        this.offline?.delete(issue);
        // A stage's exit releases the lease only once its record reads back: else the lease stays, expires, and this
        // machine's serve takes the stage up again (the lost-stage rule), never an Objective with no lease and no record.
        // The loop's own lease: no parent holds it for this process (act.mjs endLease's `env`).
        const exit = result?.stage && EXIT_KINDS.includes(result.exit) ? { kind: result.exit, stage: result.stage } : null;
        await endLease(this.repo, issue, { holder: this.holder, route: "local" }, this.opts, { env: {}, exit });
      }
    }
  }

  /**
   * A stage that ended with no exit record under this loop (`result` its stage's end, or `failure` what threw): the lease
   * stays and pausedHere resumes it, or it Blocks here (cause `pendulum`), naming the stage, its exit code or signal and
   * its log on this machine, so the cause reaches GitHub and nothing retries forever. Whether to start it again is the
   * lapse check's (lib/lapse-check.mjs, a decision call on the gateway): given this end and the one before it, would
   * the same stage started again end the same way? `same_again` Blocks at once; `transient` resumes it, and the
   * PENDULUM_LOCAL_LAPSE_MAX-th lapse in a row (3 by default) Blocks. With no verdict (no key, no answer, a lower confidence) it is resumed
   * once and a second lapse in a row Blocks. A throw names what threw: Pendulum's set-up of a stage (`stageSetup`, stage()), or else
   * the local loop itself; never the work; and the error as postedError has it. The count is this loop's memory:
   * another serve on the machine resumes the Objective afresh.
   */
  async lapse(issue, result, failure) {
    const stage = result?.stage || failure?.stageSetup || "local";
    // This machine's log gets the whole error; GitHub gets it as postedError has it (lapseReason).
    const what = lapseSaid({ stage, result, failure }, String(failure?.message || failure).slice(0, 200));
    const where = result?.log ? `; its log on this machine: ${result.log}` : "";
    const lapsed = (this.lapsed ??= new Map());
    const before = lapsed.get(issue) ?? null;
    let pressure = null;
    try {
      pressure = readPressure({ root: this.machinePlaces().proc });
    } catch {
      // unknown: the check is told so
    }
    const facts = lapseFacts({ result, failure, pressure });
    // Opened for each lapse, so a key file or decision route set since serve started is read (`lapseCheck`: a test's own).
    const check = this.lapseCheck ?? openLapseCheck({ inputs: resolveInputs({ args: { repo: this.repoFull }, env: this.baseEnv() }), env: this.baseEnv() });
    const verdict = await check.judge(lapseInput(facts, before?.facts ?? null), { issue, repo: this.repoFull }).catch(() => null);
    // The call's cost, outside any stage: written now on the Objective's issue (decision-spend.mjs).
    await flushDecisionSpend(this.repo, this.opts, { role: "serve" });
    const count = (before?.count ?? 0) + 1;
    const judged = lapseJudged(verdict, verdict ? check.asked()?.model : null);
    if (lapseResumes({ verdict, count, max: this.bounded("PENDULUM_LOCAL_LAPSE_MAX") })) {
      lapsed.set(issue, { count, facts });
      log(`#${issue}: ${what}${judged}; the lease stays and this loop resumes it (lapse ${count} in a row)${where}`);
      return;
    }
    lapsed.delete(issue);
    const times = count === 1 ? "" : count === 2 ? " twice in a row" : ` ${count} times in a row`;
    log(`#${issue}: ${what}${times ? " again" : ""}${judged}; Blocking it${where}`);
    try {
      await this.block(issue, stage, lapseReason({ stage, result, failure, count, judged }), { cause: "pendulum", ...(failure ? { fix: "Fix it on this machine (the local loop's log has the failure), then resume." } : {}) });
      await releaseLease(this.repo, issue, this.holder, this.opts);
    } catch (e) {
      log(`#${issue}: the Block could not be written (${String(e?.message || e).slice(0, 120)}); the lease stays`);
    }
  }

  /**
   * A stage that ended `paused` on this machine's network (session.mjs outageExit): the outage it names (`result.outage`:
   * host, origin, code, since, and `reset` for GitHub's spent rate limit) is kept in this loop's memory. A pause that
   * comes within OUTAGE.stageWaitMs of this loop resuming the Objective from an earlier one is the same outage (a network
   * that comes and goes): its `since` stays the earlier one, so OUTAGE.blockMs counts from when the Objective first lost
   * the network. A pause on GitHub's spent rate limit after an earlier one, with no other end between, is the same however
   * long the run between them lasted, so repeated quota pauses stay within OUTAGE.blockMs too. Either holds only while
   * nothing was done between them: a stage that paused after its provider served a harness pass (`result.served`,
   * result.json's servedPasses; a decision call is none) made progress since the earlier pause, so its pause counts
   * afresh from its own `since`. A pause on GitHub answering
   * 5xx past the client's retries (network.mjs serverDown) is counted in `server` ({since, pauses, at, request,
   * requestSince, tried}: the request that failed, its first failure and whether its one more try was made) across
   * every pause of the Objective however far apart, until a stage ends any other way (withLease): a probe of the host
   * answers while one endpoint fails, so pausedHere resumes it after a doubling wait instead (serverWait), and resume
   * asks GitHub's status page whether to go on (serverVerdict), Blocking it at OUTAGE.blockMs from the first whatever the
   * page says. A pause on a failure its host answered a probe after (`answered`: a cut connection, a git transfer with no
   * final answer) is counted in `answered` ({pauses, max, at, request, said}) while each comes on the same request, a pass
   * served between or not, resumed after a doubling wait (answeredWait), and Blocked past PENDULUM_LOCAL_LAPSE_MAX
   * (answeredOut). No lapse is counted; the lease stays. The memory is this loop's: another serve on the machine resumes
   * the Objective with the bound counted afresh.
   */
  outagePaused(issue, result) {
    if (result?.usageLimit) return this.limitPaused(issue, result);
    if (result?.pinWait) return this.pinWaiting(issue, result);
    if (result?.memory) return this.memoryPaused(issue, result);
    const o = result?.outage || {};
    const at = Date.parse(o.since);
    const own = Number.isFinite(at) ? at : (this.clock ?? Date.now)();
    const earlier = this.offline?.get(issue);
    const reset = Date.parse(o.reset);
    const quotaAgain = Number.isFinite(reset) && Number.isFinite(earlier?.reset) && !earlier?.harness;
    const same = earlier && !result?.served && (quotaAgain || (Number.isFinite(earlier.resumedAt) && own - earlier.resumedAt < OUTAGE.stageWaitMs));
    const since = same ? Math.min(own, earlier.since) : own;
    const now = (this.clock ?? Date.now)();
    const before = earlier?.harness ? null : (earlier?.server ?? null);
    // The one more try (`tried`) and its request's first failure (`requestSince`) belong to the request that failed: a
    // 5xx on another request, or a pause on anything but a 5xx, starts them afresh.
    const sameRequest = !!before && serverDown(o.code) && before.request === requestKey(o);
    const server = serverDown(o.code)
      ? { since: Math.min(own, before?.since ?? own), pauses: (before?.pauses ?? 0) + 1, at: now, request: requestKey(o), requestSince: sameRequest ? before.requestSince : own, tried: sameRequest && !!before.tried }
      : before && { since: before.since, pauses: before.pauses, at: before.at };
    // A failure its host answered a probe after (`o.answered`): counted while each such pause is on the same request,
    // with no other pause between (answeredOut), a harness pass served between included, as `server` is: a request that
    // fails after its pass (the review POST) would otherwise loop a paid pass a time; anything else starts it afresh.
    const sameFailure = !!o.answered && earlier?.answered?.request === requestKey(o);
    const answered = o.answered ? { pauses: sameFailure ? earlier.answered.pauses + 1 : 1, max: this.bounded("PENDULUM_LOCAL_LAPSE_MAX"), at: now, request: requestKey(o), said: o.said || null } : null;
    (this.offline ??= new Map()).set(issue, { since: serverDown(o.code) ? server.since : since, stage: result?.stage || "work", origin: o.origin ?? null, host: o.host || "the network", code: o.code || "no answer", ...(o.endpoint ? { endpoint: o.endpoint } : {}), ...(Number.isFinite(reset) ? { reset } : {}), ...(server ? { server } : {}), ...(answered ? { answered } : {}) });
    this.lapsed?.delete(issue);
    const what = Number.isFinite(reset)
      ? `${limitText(o.quota || "core", o.host || "GitHub", whenText(reset))}; the lease stays and this loop resumes it after the reset`
      : serverDown(o.code)
        ? `${lostText(o.host || "GitHub", o.code, o.endpoint)} since ${whenText(server.since)}; the lease stays and this loop resumes it in ${minutesText(serverWait(server.pauses))} (pause ${server.pauses})${isGithubOrigin(o.origin) ? ", going by GitHub's status page" : ""}`
        : answered
          ? `${lostText(o.host || "the network", o.code || "no answer")} since ${whenText(since)}, the host answering a probe; the lease stays and this loop ${answeredOut({ answered }) ? `Blocks it: the same failure ${answered.pauses} times in a row` : `resumes it in ${minutesText(answeredWait(answered.pauses))} (pause ${answered.pauses} of ${answered.max} before it Blocks)`}`
          : `${lostText(o.host || "the network", o.code || "no answer")} since ${whenText(since)}; the lease stays and this loop resumes it once that host answers`;
    log(`#${issue}: the ${result?.stage || "work"} stage paused: ${what}`);
  }

  /**
   * A stage that ended `paused` on its usage limit (session.mjs usageLimitExit): the reset it names (`result.usageLimit`:
   * harness, reset, since) holds the account the stage ran on (`result.hold`, holdOf; else its harness's login) in
   * this machine's holds (lib/holds.mjs), which every serve here reads: no stage starts on that account
   * until then (startStage, limitHold), in this loop or another, now or after a restart. The Objective is kept in this
   * loop's memory, and pausedHere resumes it after the reset, with no bound: the reset is known. No lapse is counted; the
   * lease stays. A provider that refuses again past the reset it stated is held at least 2, 5, 10, then 15 minutes per
   * such pause in a row on that account (lib/holds.mjs accountHolds.limit). A stage held before it ran (`held`) adds no
   * hold and counts nothing. Either way the issue gets the pause notice (pauseNotice), which says which other accounts
   * of the harness are free to move the Objective to (#265); pausedHere resumes it early on the one its label then names.
   */
  async limitPaused(issue, result) {
    const l = result.usageLimit;
    if (l.noReset) return this.spentPaused(issue, result);
    const now = (this.clock ?? Date.now)();
    const stated = Date.parse(l.reset);
    const since = Date.parse(l.since);
    const account = result.account || l.harness;
    const hold = result.hold ?? this.holdOf(implicitAccount(l.harness));
    let reset = Number.isFinite(stated) ? stated : now;
    if (!l.held && l.harness) reset = this.holdStore(hold).limit({ harness: l.harness, account: hold.key, reset, now, window: l.limitType ?? null });
    const pause = { stage: result.stage || "work", harness: l.harness, account, hold: hold.key, reset, pinned: !!result.pinned, reviewerLimit: !!result.reviewerLimit };
    (this.offline ??= new Map()).set(issue, { ...pause, since: Number.isFinite(since) ? since : now, origin: null, host: l.harness, code: "usage limit", pin: result.pin ?? null });
    this.lapsed?.delete(issue);
    const until = l.guessed ? `is passed over until about ${whenText(reset)} (no reset was reported)` : `is spent until ${whenText(reset)}${reset !== stated ? ` (the provider stated ${l.reset})` : ""}`;
    log(`#${issue}: the ${pause.stage} stage paused: ${limitName(l.harness, account)}'s usage limit ${until}; the lease stays`);
    if (l.harness) await this.pauseNotice(issue, { ...pause, window: l.limitType ?? this.holdStore(hold).window(hold.key, now) ?? null, ...(l.guessed ? { guessed: true } : {}) });
  }

  /**
   * A stage whose account automatic choice picked that ended `paused` on a usage limit or quota with no reset reported
   * (session.mjs usageLimitExit `noReset`, #332): the account is passed over for a guessed while (holds.mjs spent, by machine.json's guess_hours), in
   * every serve here. With another account of the harness free (freeAccounts), the Objective stays paused as on a known
   * reset, until the guess's end, and pausedHere moves it to a free one at the next tick (movesEarly): never back to the
   * account it left, which the guess holds. Each stage makes one such move at most, and each move holds the account it
   * leaves, so an Objective's moves end once every account is held: with none free, it Blocks once (`provider-quota`)
   * naming each account's state, and the lease goes.
   */
  async spentPaused(issue, result) {
    const l = result.usageLimit;
    const now = (this.clock ?? Date.now)();
    const account = result.account || l.harness;
    const hold = result.hold ?? this.holdOf(implicitAccount(l.harness));
    // Only a serve with automatic choice on keeps a guess (a stage this serve did not pick for cannot end here: its env
    // never says so, accounts.mjs STAGE_AUTO_ENV); one with it off Blocks the stage as on any no-reset limit.
    const end = this.auto ? this.holdStore(hold).spent({ harness: l.harness, account: hold.key, now, window: l.limitType ?? null, steps: this.guessSteps() }) : null;
    if (end !== null) log(`#${issue}: ${limitName(l.harness, account)} reached its usage limit or quota with no reset reported; automatic account choice passes it over until ${logTime(end)}`);
    if (end !== null && !result.pinned && this.freeAccounts(l.harness, hold.key).length) return this.limitPaused(issue, { ...result, usageLimit: { ...l, noReset: false, reset: new Date(end).toISOString(), held: true, guessed: true } });
    const h = HARNESS_NAMES[l.harness] || l.harness;
    const states = this.accountStates(l.harness);
    const reason = `${h} account \`${account}\` reached its usage limit or quota with no reset reported, and no other ${h} account on this machine is free${states.length ? `: ${states.join("; ")}` : ""}.`;
    this.offline?.delete(issue);
    this.lapsed?.delete(issue);
    log(`#${issue}: Blocking it: ${reason}`);
    try {
      await this.block(issue, result?.stage || "work", reason, { cause: "provider-quota", fix: `Resume once a ${h} account is free again.` });
      await this.dropOwnLease(issue);
    } catch (e) {
      log(`#${issue}: the Block could not be written (${String(e?.message || e).slice(0, 120)}); the lease stays`);
    }
  }

  /** Drop this loop's lease on `issue` (reconcile.mjs releaseLease). */
  dropOwnLease(issue) {
    return releaseLease(this.repo, issue, this.holder, this.opts);
  }

  /** Each declared account of `harness` as a Block names it: held until its reset, passed over until a guess's end, unready here, or free. */
  accountStates(harness) {
    let list;
    try {
      list = harnessAccounts(this.loadedAccounts(), harness);
    } catch {
      return [];
    }
    return list.map((a) => {
      const hold = this.holdOf(a);
      const hard = this.limitUntil(hold);
      const any = this.limitUntil(hold, { guess: true });
      if (any !== null && any !== hard) return `\`${a.name}\` passed over until about ${whenText(any)} (no reset reported)`;
      if (hard !== null) return `\`${a.name}\` held until ${whenText(hard)}`;
      return this.knownUnready(a) ? `\`${a.name}\` cannot run here` : `\`${a.name}\` free`;
    });
  }

  /**
   * A stage that did not start because the Objective has more than one account label (harnessFor `wait`, #265): it is
   * kept in this loop's memory as paused, its lease kept, never Blocked and with no bound; pausedHere resumes it once
   * the issue shows at most one. Said once, in the log and on the issue.
   */
  async pinWaiting(issue, result) {
    (this.offline ??= new Map()).set(issue, { since: (this.clock ?? Date.now)(), stage: result?.stage || "work", origin: null, host: "its account labels", code: "two account labels", pinWait: true });
    this.lapsed?.delete(issue);
    (this.twoNoted ??= new Set()).add(issue);
    await this.saidPin(issue, result.pinWait, { note: true });
  }

  /** The two-label line (twoPinsLine) for `issue`, said once in the log and on the issue; twoCleared takes it back. */
  async sayTwo(issue, labels) {
    (this.twoNoted ??= new Set()).add(issue);
    await this.saidPin(issue, twoPinsLine(labels), { note: true });
  }

  /**
   * The issue's account labels are down to one or none after the two-label line was said: the issue's note says the
   * Objective goes on (the pause notice without that line, while it is paused on a usage limit), and the line would be
   * said again if it came back. Nothing written when no such line was said.
   */
  async twoCleared(issue) {
    if (!this.twoNoted?.delete(issue)) return;
    this.pinClear(issue);
    const pause = this.offline?.get(issue)?.harness ? this.pauses?.get(issue) : null;
    if (pause) {
      const { note: _note, ...plain } = pause;
      return this.pauseNotice(issue, plain);
    }
    if (!this.repo) return;
    await this.noteWrite(issue, "Pendulum: one account label or none is left, so the Objective goes on.").catch((e) => log(`#${issue}: the account note could not be written (${String(e?.message || e).slice(0, 120)})`));
  }

  /** A note write from a path that cannot wait on it (limitHold): kept in `notesInFlight` until it settles. */
  noting(p) {
    const set = (this.notesInFlight ??= new Set());
    const kept = p.finally(() => set.delete(kept));
    set.add(kept);
  }

  /**
   * A lease this loop holds on an Objective it keeps paused (a usage limit's reset, its account labels: pausedHere),
   * written as a paused stage's (reconcile.mjs leaseBody `paused`) at the first look after the pause began, so the issue
   * shows a waiting status, and again once its comment is PAUSED_BEAT_MS old (`everyMs`: `run --wait` beats as a stage does, waitPaused;
   * `lease`, the lease as read: `renewed` is GitHub's update time). No stage runs to heartbeat it, and a lease a day old is a loop gone away, which the dispatcher Blocks. A
   * write that fails is logged; the next tick tries again. One that lands drops the kept read, so this tick's dispatch reads it. Returns true when written, "early" when not due, false when it did not land.
   */
  async beatPaused(issue, claim, everyMs = PAUSED_BEAT_MS) {
    // GitHub's clock, as the lease's `renewed` stamp is: an off machine clock never moves a beat.
    if (!beatDue(claim, (this.clock ?? githubNow)(), everyMs)) return "early";
    return renewLease(this.repo, issue, { holder: this.holder, route: "local", paused: true }, this.opts).then(
      (r) => {
        if (r.ok) this.kept?.delete(issue);
        return !!r.ok;
      },
      (e) => {
        log(`#${issue}: the paused lease's heartbeat could not be written (${String(e?.message || e).slice(0, 120)}); next tick tries again`);
        return false;
      },
    );
  }

  /**
   * The pause notice (#265): one comment on the issue, updated in place, with no @mention. It names the account whose
   * usage limit paused the Objective, its reset and window, and how the stage can move. Only the work's accounts
   * can be chosen by label. `note` is a line about the issue's account
   * labels (pausedHere). Written only when its text changes; a write that fails is logged, never the pause's end. A
   * loop made without the constructor (a test's) writes none.
   */
  async pauseNotice(issue, pause) {
    if (!this.repo) return;
    (this.pauses ??= new Map()).set(issue, pause);
    const auto = !!this.auto && !pause.pinned;
    const free = pause.reviewerLimit && !auto ? [] : this.freeAccounts(pause.harness, pause.hold);
    const body = pauseNoticeBody({ ...pause, free, auto });
    if ((this.pauseBodies ??= new Map()).get(issue) === body) return;
    await this.noteWrite(issue, body).then(
      () => this.pauseBodies.set(issue, body),
      (e) => log(`#${issue}: the pause notice could not be written (${String(e?.message || e).slice(0, 120)}); the pause stands`),
    );
  }

  /** The issue's account note (`body`: the pause notice, or a line about its account labels): one comment, updated in place by its marker. */
  noteWrite(issue, body) {
    return upsertComment(this.repo, issue, marker(issue, "account-limit"), body, this.opts);
  }

  /** The pause notice of an Objective paused on a pin that is gone (movesEarly), said again as automatic choice words it. */
  async unpinnedNotice(issue) {
    const pause = this.offline?.get(issue)?.harness ? this.pauses?.get(issue) : null;
    if (pause?.pinned) await this.pauseNotice(issue, { ...pause, pinned: false });
  }

  /**
   * The names of `harness`'s declared accounts free now (no hold), but the one held under `heldKey`; none on a bad
   * declaration. With automatic choice on, the ones it would choose: no guess holds them and none is known unready.
   */
  freeAccounts(harness, heldKey) {
    let loaded;
    try {
      loaded = this.loadedAccounts();
    } catch {
      return [];
    }
    return (loaded.accounts?.[harness] || []).filter((a) => {
      const hold = this.holdOf(a);
      return hold.key !== heldKey && this.limitUntil(hold, { guess: !!this.auto }) === null && !(this.auto && this.knownUnready(a));
    }).map((a) => a.name);
  }

  /**
   * Whether an Objective paused on a usage limit here (`off`, limitPaused) resumes before that limit's reset, on the
   * account its labels (`names`, the issue's as pausedHere's listing read them at `at`, its `updated_at`) now name
   * (#265): the one its single `pendulum:account:` label pins, read through the kept labeler check (pinTrust); with none,
   * after a pin came off, its harness's default, but only when the person who removed it can push (a removal anyone
   * else made moves nothing). Yes when that account is another than the one it paused on and is not held; a pinned
   * account that is held waits for its own reset. A label this machine cannot act on (pinFor) keeps it paused, said once
   * in the log and on the pause notice; at the reset the stage starts and Blocks on it (harnessFor). A failed read keeps
   * it paused for the next tick. More than one account label is pausedHere's to hold. With automatic account choice on
   * (#266), no label moves it to a free account by itself (autoAccount), where it would otherwise wait for the default.
   */
  async movesEarly(issue, off, names, at) {
    // pausedDue already held two labels. A single label belongs to the work, even during this pause.
    if (off.reviewerLimit) return this.freeElsewhere(issue, off);
    let to;
    try {
      if (!accountLabels(names).length) {
        if (!off.pinned || !off.pin) {
          // Paused on no label: with automatic choice, on whichever account is free; else nothing to move to, and nothing read.
          if (!this.auto) return false;
          try {
            to = this.autoAccount(off.harness, { prefer: this.pausedOn(issue) }).account;
          } catch {
            // A declaration that cannot be used Blocks the stage at its start, after the reset (harnessFor).
            return false;
          }
          if (!to) return false;
        } else {
          const refused = await this.pinTrust(issue, off.pin, at, "unlabeled");
          if (refused) {
            await this.saidPin(issue, `${refused}, so it stays paused`, { note: true });
            return false;
          }
          if (this.auto) {
            // The pin is gone: the loop moves it itself now, which its notice says.
            await this.unpinnedNotice(issue);
            to = this.autoAccount(off.harness, { prefer: this.pausedOn(issue) }).account;
            if (!to) return false;
          } else to = this.accountFor(off.harness);
        }
      } else {
        const pin = await this.pinFor(issue, names, off.harness, at);
        if (pin.problem) {
          await this.saidPin(issue, `${pin.problem}, so it stays paused`, { note: true });
          return false;
        }
        if (!pin.account) return false;
        to = pin.account;
      }
    } catch (e) {
      await this.saidPin(issue, `its account label could not be checked (${String(e?.message || e).slice(0, 120)}); it stays paused, and the next tick checks again`);
      return false;
    }
    this.pinClear(issue);
    const hold = this.holdOf(to);
    if (hold.key === off.hold || this.limitUntil(hold, { guess: this.auto && !accountLabels(names).length }) !== null) return false;
    log(`#${issue}: moving to ${limitName(off.harness, to.name)}, which is free, before ${limitName(off.harness, off.account)}'s reset${this.auto && !accountLabels(names).length ? " (chosen automatically)" : ""}`);
    return true;
  }

  /**
   * Whether the account an Objective paused on (`off`, limitPaused) is no longer held before the reset the pause kept: its
   * hold and guess are read again from the store each tick (this machine's files, or this loop's memory for a hold kept
   * there), so a person's release (`pendulum hold release`, holds.mjs release), the folder cleared by hand, or any other
   * end of the hold resumes it at the next tick, on that account. Said once, as it resumes.
   */
  heldNoMore(issue, off, now) {
    if (this.stillHeld(off, now)) return false;
    const at = this.holdStore().releasedAt?.(off.hold, now) ?? null;
    const probe = this.holdStore().probe?.(off.hold, now) ?? null;
    // A release a probe made (probeHold) is said as one: a serve's, not a person's.
    const by = at !== null && probe?.released === at ? "answered a serve's probe and was released" : "was released (pendulum hold release)";
    const how = at !== null && at > off.since ? `${by} at ${whenText(at)}` : "is no longer held on this machine";
    log(`#${issue}: ${limitName(off.harness, off.account)} ${how}; resuming it now, before the reset it paused for`);
    return true;
  }

  /** Whether the hold an Objective paused on (`off`) still stands on this machine or in this loop. */
  stillHeld(off, now) {
    return [this.holdStore(), this.ownHolds].filter(Boolean).some((st) => st.avoidUntil(off.hold, now) !== null);
  }

  /**
   * A hold work of this loop waits on at this tick (limitHold: a review or new work it holds; pausedHere: an Objective
   * paused on it): the ones probeHolds weighs, so a hold nothing waits on is never probed.
   */
  wantHold(harness, key) {
    (this.holdWants ??= new Map()).set(key, harness);
  }

  /**
   * The re-check of usage-limit holds (#613): a provider may lift a limit before the reset it named (a reset on the
   * account, a plan change), and nothing else would find out before that reset, days away on a weekly window. For each
   * hold work of this loop waited on this tick (wantHold), on Claude Code or Codex (Copilot reports no reset, so nothing
   * of its is held to one), whose reset is more than PROBE_NEAR_MS ahead and that no serve on this machine probed within
   * PROBE_EVERY_MS (holds.mjs probeDue), it takes the turn in the machine's holds (so another serve here probes nothing
   * meanwhile) and starts one probe (probeHold), without waiting for it: the tick goes on, and a hold the probe releases
   * is read at the next one (heldNoMore, limitHold). One probe per account at a time in this loop. The turn is a record
   * read and then replaced, with no lock: two serves that read it in the same moment may each probe once. A hold of a
   * per-model window this loop runs no model of is not probed (said once per hold). Returns the
   * probes it started, settled together (a test's wait).
   */
  probeHolds() {
    const wants = this.holdWants ?? new Map();
    this.holdWants = new Map();
    const started = [];
    for (const [key, harness] of wants) {
      if (harness === "copilot" || this.probing?.has(key) || this.stopping) continue;
      let found = null;
      try {
        const account = harnessAccounts(this.loadedAccounts(), harness).find((a) => this.holdOf(a).key === key);
        if (account) found = { account, hold: this.holdOf(account) };
      } catch {
        // A declaration that cannot be used: nothing to probe on.
      }
      if (!found) continue;
      const now = (this.clock ?? Date.now)();
      const store = this.holdStore(found.hold);
      if (!store.probeDue(key, now)) continue;
      const who = limitName(harness, found.account.name);
      // A per-model window (usage.mjs windowFamily) that none of this loop's models is of: no probe of this loop's
      // could release it (probeHold), so none is made and nothing is spent. Said once per hold.
      const window = store.window(key, now);
      const family = windowFamily(window);
      if (family && harness === this.harness && modelFamily(this.probeModel(harness, accountEnv(this.baseEnv(), found.account), family)) !== family) {
        const said = `${key}@${store.until(key, now)}`;
        if (!(this.probeSkipSaid ??= new Set()).has(said)) {
          this.probeSkipSaid.add(said);
          log(`${who}: its usage limit is of the ${window} window, and this loop runs no ${family} model to check it with, so it is not probed: the hold stands until its reset (${logTime(store.until(key, now))}) or \`pendulum hold release ${key}\``);
        }
        continue;
      }
      store.probed({ harness, account: key, now });
      const p = this.probeHold(harness, found.account, found.hold, now)
        .catch((e) => log(`${who}: the probe of its usage limit failed (${String(e?.message || e).slice(0, 160)}); the hold stands`))
        .finally(() => {
          this.probing.delete(key);
          // A switch that waited for this probe goes on now (followPin).
          if (this.switchWaits) this.wake?.();
        });
      (this.probing ??= new Map()).set(key, p);
      started.push(p);
    }
    return Promise.all(started);
  }

  /**
   * The model a probe of `harness` runs on, for a hold whose window limits `family` (usage.mjs windowFamily; null: a
   * window of every model): of the models this loop's stages run when the harness is the loop's (worker, reviewer,
   * sub-agent), the first of that family, else the worker's; the harness's default for another harness's account.
   */
  probeModel(harness, env, family) {
    if (harness !== this.harness) return null;
    const inputs = resolveInputs({ args: { repo: this.repoFull }, env });
    const models = [inputs.model, inputs.reviewerModel, inputs.subagentModel].filter(Boolean);
    return (family ? models.find((m) => modelFamily(m) === family) : null) ?? models[0] ?? null;
  }

  /**
   * One probe of a held account (probeHolds): a single decision-free call through the account's own harness and login
   * (harness.mjs runDecision: a fixed prompt, no tool, no file write, no session kept, one turn, under its dollar and
   * time cap). It is no stage's and no Objective's: nothing of it is a stage's work, spend or record.
   * - Its model is one the hold's window limits (probeModel): a hold kept for a per-model window (`seven_day_opus`) is
   *   probed on a model of that family, since another model's answer says nothing of that window.
   * - Answered (probeServed: a real result the provider served, with output; and, for a per-model window, by a model of
   *   its family that the harness itself reports output for): the hold is released as `pendulum hold release` does (holds.mjs release: one release record, for
   *   every serve here), so the Objectives paused on it resume at the next tick and new stages start on it.
   * - Refused for the usage limit or quota: the hold stands, and the next probe is PROBE_EVERY_MS on.
   * - Anything else (no answer, another refusal, a harness that did not start, the time cap): the hold stands, the same.
   * Its cost is kept with the account's last probe in the machine's holds (holds.mjs probed: with `released`, when it
   * released the hold) and said in the log, as its harness reported it: dollars, or a run of unknown cost with its
   * reason (usage.mjs UNKNOWN_WHY), never an estimate.
   * `tookAt`: when probeHolds took the turn.
   */
  async probeHold(harness, account, hold, tookAt) {
    const who = limitName(harness, account.name);
    const store = this.holdStore(hold);
    // The probe runs on its own harness's login folder alone, as a stage does (stageEnv).
    const env = { ...accountEnv(this.baseEnv(), account) };
    for (const [h, k] of [["claude", "CLAUDE_CONFIG_DIR"], ["codex", "CODEX_HOME"]]) if (h !== harness) delete env[k];
    const window = store.window(hold.key, tookAt);
    const family = windowFamily(window);
    const model = this.probeModel(harness, env, family);
    // runDecision is a stage's call, run here in serve's own process: it meters into harness.mjs's STAGE_SPEND, which
    // serve never reads or writes anywhere (a stage's spend is its worker process's), and it ends on stageStopSignal,
    // which nothing in serve raises; serve's own stop ends it through `probeStop`.
    const rec = await runDecision({ harness, model, prompt: "Reply with the single word ok.", env, label: "limit probe", signal: (this.probeStop ??= new AbortController()).signal });
    // The models that answered: only those the harness itself reported with output (Claude Code's `modelUsage`, as
    // `rec.models`), never `rec.model`, which is the model Pendulum asked for when the harness names none. A per-model
    // window is lifted only by one of its family among them; a record with no such report lifts none.
    const answeredBy = Object.entries(rec.models ?? {}).filter(([, m]) => Number(m?.output) > 0).map(([name]) => name);
    const onWindow = !family || answeredBy.some((m) => modelFamily(m) === family);
    const outcome = rec.refusal ? (refusalCause(rec.refusal) === "provider-quota" ? "limited" : "failed") : probeServed(rec) && onWindow ? "answered" : "failed";
    const now = (this.clock ?? Date.now)();
    const cost = { usd: typeof rec.usd === "number" && Number.isFinite(rec.usd) ? rec.usd : null, ...unknownOf([rec]) };
    const record = { harness, account: hold.key, now: tookAt, outcome, ...cost, billing: passBilling(childBilling(harness, env), rec), model: rec.model ?? model };
    const spent = `${cost.usd !== null ? `$${cost.usd.toFixed(4)}` : "no cost reported"}${cost.usdUnknown ? `, of unknown cost (${cost.usdUnknownWhy.join(", ") || "unreported"})` : ""}`;
    const until = store.until(hold.key, now);
    if (outcome !== "answered") {
      store.probed(record);
      const why = outcome === "limited" ? "its usage limit still refuses it" : rec.refusal ? `the provider refused it (${refusalFields(rec.refusal) || "no status"})` : probeServed(rec) ? `it was answered by ${answeredBy.join(", ") || "no model its harness named"}, and by none its ${window} window limits` : `it got no answer (${String(rec.error || "no result the provider served").slice(0, 120)})`;
      log(`${who}: probed before its usage limit's reset${until !== null ? ` (${logTime(until)})` : ""}: ${why}; the hold stands, and it is probed again in ${minutesText(PROBE_EVERY_MS)} at the soonest (the probe: ${spent})`);
      return outcome;
    }
    // Released only while the hold the probe was started for still stands: a limit met since is a later fact.
    if (until === null || store.limitedAt(hold.key, now) > tookAt) {
      store.probed(record);
      log(`${who}: answered a probe (${spent}); ${until === null ? "its hold had ended already" : "a stage met its usage limit again meanwhile, so the hold stands"}`);
      return outcome;
    }
    // Checked, then written, with no lock: a limit another serve's stage meets between the two is ended by this release
    // too. That stage's Objective then resumes, meets the limit again and holds the account again: one start, no more.
    store.release({ account: hold.key, now });
    store.probed({ ...record, released: now });
    // Answered on paid extra usage (usage.mjs `overage`): the plan's own limit may still stand, and stages would run on it.
    const overage = rec.overage === true ? "; the answer ran on paid extra usage past the plan's limit, so stages on it may too" : "";
    log(`${who}: answered a probe before its usage limit's reset (${logTime(until)}): the limit was lifted early, so its hold is released, as \`pendulum hold release ${hold.key}\` does; stages start on it again at the next tick${overage} (the probe: ${spent})`);
    return outcome;
  }

  /**
   * Where `hold`'s record is kept (holdOf): this machine's holds (lib/holds.mjs), else this loop's memory. A loop made
   * without the constructor (a test's) keeps all of them in its memory.
   */
  holdStore(hold = { shared: true }) {
    return hold.shared ? (this.holds ??= accountHolds()) : (this.ownHolds ??= accountHolds());
  }

  /**
   * The hold an account's usage limit is kept under, {key, shared}: a declared account's name; for the one a harness
   * has with none declared, its login, as `<harness>@<hash>` of the login's real path (CLAUDE_CONFIG_DIR else ~/.claude,
   * CODEX_HOME else ~/.codex, ~/.config/pendulum/copilot-token), never of a secret: so two serves on two logins never
   * hold each other. A Copilot token from serve's environment (COPILOT_GITHUB_TOKEN) names no login: its hold stays in
   * this loop's memory (`shared` false).
   */
  holdOf(account) {
    if (account.declared) return { key: account.name, shared: true };
    const home = homedir();
    if (account.harness === "copilot" && process.env.COPILOT_GITHUB_TOKEN) return { key: "copilot@env", shared: false };
    const path = account.harness === "copilot" ? copilotTokenFile(home) : stageLogin(account.harness, process.env, home)?.dir;
    if (!path) return { key: `${account.harness}@env`, shared: false };
    let at = resolve(path);
    try {
      at = realpathSync(at);
    } catch {
      // not made yet: its path as named
    }
    return { key: `${account.harness}@${createHash("sha256").update(at).digest("hex").slice(0, 12)}`, shared: true };
  }

  /**
   * The reset (ms) of `hold`'s usage limit (holdOf) when a stage on this machine met it and it is still ahead, else null.
   * With `guess`, for automatic account choice, a no-reset limit's guess too (holds.mjs avoidUntil).
   */
  limitUntil(hold, { guess = false } = {}) {
    const now = (this.clock ?? Date.now)();
    return guess ? this.holdStore(hold).avoidUntil(hold.key, now) : this.holdStore(hold).until(hold.key, now);
  }

  /**
   * Why an Objective with these labels starts nothing now, or null: more than one account label (#265: it waits on no
   * account, said once), or the account it runs on (its harness, from its harness label, choice.mjs choiceOf, else the
   * loop's; the account its one `pendulum:account:<name>` label names when its labeler is known to be trusted, else that
   * harness's default, accountFor) has its usage limit spent (limitUntil). Read on labels the caller already holds (the
   * dispatcher's listing, pendingReviews' read; `issue` and `at`, its number and `updated_at` there), never a read in its
   * own path: an account label's labeler is the kept check (pinTrustKept), read in the background for the next tick, and
   * until it is known (or when it is refused) the default account is the one weighed. A pin this machine cannot act on
   * starts, and Blocks at the start (harnessFor). The account declaration is read only while an account of that
   * harness is held. Each hold is said once. With automatic account choice on (#266), an Objective the pin does not
   * place is held only while every account of its harness is held, until the first of them resets.
   */
  limitHold(labels, issue = null, at = null) {
    const c = choiceOf(labels || []);
    const harness = (c.ok && c.choice.harness) || this.harness;
    const pin = accountPin(labels);
    if (pin.two) {
      if (issue !== null) this.noting(this.sayTwo(issue, pin.two));
      return twoPinsLine(pin.two);
    }
    if (issue !== null && this.twoNoted?.has(issue)) this.noting(this.twoCleared(issue));
    const now = (this.clock ?? Date.now)();
    if (!this.holdStore().held(harness, now, !!this.auto) && !this.ownHolds?.held(harness, now, !!this.auto)) return null;
    let account;
    let every = null;
    try {
      const loaded = this.loadedAccounts();
      account = defaultAccount(loaded, harness);
      if (pin.label && validAccountName(pin.name) && issue !== null && this.pinTrustKept(issue, pin.label, at) === null) {
        const r = pinnedAccount(loaded, harness, pin.name);
        // A name this machine cannot run the Objective on Blocks its stage at the start (harnessFor): not a hold.
        if (r.problem) return null;
        account = r.account;
      } else if (this.auto) every = harnessAccounts(loaded, harness);
    } catch {
      // A declaration that cannot be used Blocks the stage at its start (harnessFor): not a hold.
      return null;
    }
    if (every) {
      const ends = every.map((a) => ({ a, hold: this.holdOf(a), until: this.limitUntil(this.holdOf(a), { guess: true }) }));
      // One free and not known unready: it starts. None held (each unready): the start Blocks, naming them (harnessFor).
      if (ends.some((e) => e.until === null && !this.knownUnready(e.a))) return null;
      const held = ends.filter((e) => e.until !== null);
      if (!held.length) return null;
      const first = held.reduce((x, y) => (y.until < x.until ? y : x));
      for (const e of held) this.saidLimit(harness, e.a.name, e.hold, e.until, e.until !== this.limitUntil(e.hold));
      for (const e of held) this.wantHold(harness, e.hold.key);
      const h = HARNESS_NAMES[harness] || harness;
      // The first to end may be a guess (no reset reported): an estimate, said as one.
      const at = `${first.until !== this.limitUntil(first.hold) ? "about " : ""}${whenText(first.until)}`;
      if (every.length === 1) return `${limitName(harness, first.a.name)}'s usage limit is spent until ${at}`;
      return held.length === every.length ? `every ${h} account on this machine has its usage limit spent; the first, ${limitName(harness, first.a.name)}, resets at ${at}` : `every ${h} account on this machine has its usage limit spent or cannot run here; the first to reset, ${limitName(harness, first.a.name)}, resets at ${at}`;
    }
    const hold = this.holdOf(account);
    const until = this.limitUntil(hold);
    if (until === null) return null;
    this.saidLimit(harness, account.name, hold, until);
    this.wantHold(harness, hold.key);
    return `${limitName(harness, account.name)}'s usage limit is spent until ${whenText(until)}`;
  }

  /** The log line that no stage starts on `account` until its usage limit's reset (`until`, ms): once per reset. */
  saidLimit(harness, account, hold, until, guessed = false) {
    const key = `${hold.key}@${until}`;
    if ((this.limitSaid ??= new Set()).has(key)) return;
    this.limitSaid.add(key);
    const who = limitName(harness, account);
    if (guessed) log(`${who} reached its usage limit with no reset reported; automatic account choice passes it over until about ${logTime(until)}`);
    else log(`${who}'s usage limit is spent until ${logTime(until)}; no stage starts on ${who} until then`);
  }

  /**
   * Running or In-review Objectives a loop on this machine held when it went away (serve stopped, the machine slept or
   * restarted): ours to resume, at once when that loop's process is gone, else once its heartbeat is stale. One of this
   * loop's own counts too: at once when its stage ended here with no exit record (its one resume, lapse), else once
   * stale (its read-back after claiming failed).
   */
  async pausedHere(running) {
    const out = [];
    const issues = [];
    // Read every tick, so conditionally (#715): an unchanged list or lease answers 304, which the rate limit does not count.
    const cached = { ...this.opts, cache: (this.timelines ??= new ReadCache()) };
    // Every open Objective: the one a loop of this machine left is known by its lease, never by a label. The listing is
    // this tick's (pendingReviews takes it), and its lease is read from the kept comments while it shows them current.
    const listedAt = Date.now();
    issues.push(...(await listIssuesByLabel(this.repo, this.objectiveLabel(), cached).catch(() => [])));
    this.listing = { at: listedAt, issues: new Map(issues.map((i) => [i.number, i])) };
    const ours = issues.filter((i) => !running.has(i.number) && BACKENDS.local.trigger.routes(i, this.baseEnv()));
    // The leases, a few at a time: one after another, a queue of a hundred whose issues had all changed took half a minute (#1776).
    const leases = new Map();
    this.listing.leases = leases;
    await pooled(ours.filter((i) => !stopCause(i, this.objectiveLabel())), RELATION_READS, async (i) => void leases.set(i.number, await this.readLease(i.number, 1, cached, { listed: i, listedAt }).catch(() => null)));
    for (const issue of ours) {
      if (out.includes(issue.number)) continue;
      // A stopped Objective (its label removed: stop.mjs) is not resumed; the dispatcher's stopped pass tidies it. Its
      // outage pause, if it had one, is over with it.
      if (stopCause(issue, this.objectiveLabel())) {
        this.offline?.delete(issue.number);
        continue;
      }
      const c = leases.get(issue.number);
      // Only this machine's leases; not one this loop stepped aside from (cede): another loop's under its name until that
      // loop's next heartbeat.
      if (!leaseHere(c, { holder: this.holder, ceded: !!this.ceded?.has(issue.number) })) continue;
      // Paused on an outage: resumed once outageDue says so (GitHub answered these reads).
      const off = holdsLease(c.holder, this.holder) ? this.offline?.get(issue.number) : null;
      if (off) {
        // Paused on a usage limit (limitPaused: its hold, the backoff floor included) or GitHub's spent rate limit:
        // resumed once its reset has passed, with no probe; on a usage limit, sooner on another account that is free
        // (movesEarly: its account label moved it, or came off).
        const names = (issue.labels || []).map((l) => (typeof l === "string" ? l : l?.name));
        const due = await this.pausedDue(issue.number, off, names, issue.updated_at ?? null, (this.clock ?? Date.now)());
        if (due) out.push(issue.number);
        // Whatever paused it, and also when it is due and may still wait for a slot: its lease says so, written once.
        // Waiting on a usage limit's reset, on its account labels, for memory or on GitHub's 5xx: its lease kept alive while this loop is.
        if (stageRuns(c) || (!due && (off.pinWait || off.harness || off.memory || (serverDown(off.code) && off.server)))) await this.beatPaused(issue.number, c);
        continue;
      }
      // A lease of this loop's that this process never took: its process held it before it started again (restartOn).
      const left = !!this.inherited && !this.leased?.has(issue.number);
      if (leaseResumable(c, { holder: this.holder, lapsed: !!this.lapsed?.has(issue.number), left })) out.push(issue.number);
    }
    return out;
  }

  /**
   * Whether an Objective this loop keeps paused (`off`) resumes at `now`, from its labels (`names`, read at `at`, the
   * issue's `updated_at`). More than one account label (#265): a stage that waited on them, or a usage-limit pause,
   * waits on, past its reset too, until one is left; said once (sayTwo), never Blocked for it. Else that line is taken
   * back (twoCleared); a usage-limit pause resumes at its reset, or sooner once its hold ends (heldNoMore) or another
   * account is free to move to (movesEarly); an outage once outageDue says so. One still waiting on its account's hold
   * is one of the holds this tick's probe pass weighs (wantHold, probeHolds). One paused for memory resumes once none of
   * the stages it ran beside then still runs (stillBeside), as the machine's room admits it.
   */
  async pausedDue(issue, off, names, at, now) {
    if (off.memory) return !this.stillBeside(off).length;
    const two = accountPin(names).two;
    if (two && (off.pinWait || off.harness)) {
      await this.sayTwo(issue, two);
      return false;
    }
    await this.twoCleared(issue);
    const due = off.pinWait || (off.harness && Number.isFinite(off.reset) ? now >= off.reset || (!!off.hold && (this.heldNoMore(issue, off, now) || (await this.movesEarly(issue, off, names, at)))) : await this.outageDue(off, now));
    if (!due && off.harness && off.hold) this.wantHold(off.harness, off.hold);
    return due;
  }

  /** Whether automatic choice has a free account for an Objective paused on another's usage limit, with no account label (movesEarly). */
  freeElsewhere(issue, off) {
    if (!this.auto || off.pinned) return false;
    try {
      const to = off.reviewerLimit ? this.reviewerAccount(off.harness).account : this.autoAccount(off.harness, { prefer: this.pausedOn(issue) }).account;
      const hold = to && this.holdOf(to);
      return !!hold && hold.key !== off.hold && this.limitUntil(hold, { guess: true }) === null;
    } catch {
      // A declaration that cannot be used: movesEarly's case, which waits for the reset.
      return false;
    }
  }

  /**
   * A page a tick read (tick-reads.mjs) as GitHub has it now, `{etag, text}`, through the cache the ticks read with. One
   * the login or the App's reader answered (app-reads.mjs) is asked as any read of the login's is, whichever answers now;
   * one of the App's that a login's read never goes to it for (a list's later page) is asked with the App's token, since
   * GitHub gives another reader another ETag.
   */
  async askAgain({ url, accept, token }) {
    const raw = accept === JSON_ACCEPT ? false : accept;
    const again = new TickReads();
    const reader = this.reader?.mine(token) ? this.reader : null;
    const as = !reader ? token : reader.answers(url, callPurpose(url)) ? this.token : (reader.token() ?? this.token);
    await again.during(() => rest(url, { token: as, raw, cache: (this.timelines ??= new ReadCache()), noRateWait: true }));
    again.keepTexts((p) => this.keptPage(p));
    return [...again.pages.values()][0];
  }

  /** That page as the ticks' cache has it, or undefined. */
  keptPage({ url, accept, token }) {
    return this.timelines?.get(readKey(url, { raw: accept === JSON_ACCEPT ? null : accept, token }));
  }

  /**
   * What serve's last whole tick leaves to the rounds after it (tickOwed): `reads`, what it read (tick-reads.mjs), kept to
   * be asked again (`last`, quiet.mjs); when it began (`at`) and what it took; the Objectives in flight after it
   * (`own`); whether a start waits for a slot (`forRoom`), which stages wait (`ready`, readyLeft) and those an account's usage limit holds (`limited`); the failed
   * starts in their backoff (`backoffs`); the first moment only time changes something (`until`), and whether something else than a
   * change on GitHub is waited for (`unsettled`: a read to make again, a fault of this machine, a review not due yet).
   */
  wholeTick({ reads, began, running, until, ...left }) {
    reads.keepTexts((p) => this.keptPage(p));
    const last = new LastReads(reads, { repo: this.repoFull, label: this.objectiveLabel(), size: RELATION_READS });
    return { ...left, until: Math.min(until, reads.until), last, quotas: reads, at: began, took: Date.now() - began, own: new Set(running.keys()), backoffs: Object.keys(this.startHolds()).length, settingsAt: this.settingsReadAt };
  }

  /** Whether this loop itself, with no read of GitHub, now has a stage's end or a start that `was` (wholeTick) had not. */
  async startsHere(was, { running, slots, now }) {
    if (running.size !== was.own.size || [...running.keys()].some((n) => !was.own.has(n))) return true;
    if (was.forRoom && slots.left(stageOrder(was.ready ?? [])) > 0) return true;
    if (was.limited.some((x) => !this.limitHold(x.labels, x.issue, x.updatedAt))) return true;
    if (Object.keys(this.startHolds()).length < was.backoffs) return true;
    // An Objective paused here, as pausedDue decides it; its account labels, which may resume it too, its listing shows.
    // One whose stage runs again, or that has closed since, waits for nothing.
    for (const [issue, off] of this.offline ?? []) {
      if (off.pinWait || running.has(issue) || (this.listing && !this.listing.issues.has(issue))) continue;
      if (off.memory ? !this.stillBeside(off).length : off.harness && Number.isFinite(off.reset) ? now >= off.reset || (!!off.hold && (!this.stillHeld(off, now) || this.freeElsewhere(issue, off))) : await this.outageDue(off, now)) return true;
    }
    return false;
  }

  /**
   * What serve does now, `was` its last whole tick (wholeTick) and `intervalMs` its interval: "tick" (a whole one), or
   * `{quiet: true}`, nothing it decided on having changed, or `{until, quota}`, a tick owed and put off so that the login's
   * requests last until GitHub's reset (tick-reads.mjs pacedRound). A stage's end or a start that may be ready is never
   * put off: this loop's own, and one the listings show.
   */
  async tickOwed(was, { running, slots, intervalMs }) {
    const now = Date.now();
    if (now >= was.contentUntil || (was.ready?.length && commentHold(this.token)?.until < was.contentUntil)) return "tick";
    if (await this.startsHere(was, { running, slots, now })) return "tick";
    const ask = { page: (page) => this.askAgain(page), waits: (waits) => waitsNow(waits, this.opts) };
    const round = pacedRound(quotasOf(was.quotas), { roundMs: was.took + intervalMs, now });
    if (round.quota && now < was.at + round.ms) return (await was.last.startReady(ask, was.own)) ? "tick" : { until: was.at + round.ms, quota: round.quota };
    const due = was.unsettled || now >= was.until || now - was.at >= (this.settingsEveryMs ?? SETTINGS_EVERY_MS) || was.settingsAt !== this.settingsReadAt || was.backoffs > 0 || this.pinReading?.size > 0;
    return due || (await was.last.changed(ask, was.own)) ? "tick" : { quiet: true };
  }

  /** serve's dispatch, or a test's own. */
  dispatchTick(inputs, given) {
    return dispatch(inputs, { ...given, checkDir: join(this.dev, ".pendulum") });
  }

  /** Whether an Objective this loop holds paused on an outage (`off`) is due to resume at `now` (outageDue). */
  async outageDue(off, now) {
    return outageDue(off, now);
  }

  /**
   * Remove only closed Objectives' directories. Open ones stay, Blocked included, so a re-label can resume them.
   * Never remove one while running here or on a failed lookup.
   */
  async cleanup(running) {
    const root = join(this.dev, ".pendulum");
    let names;
    try {
      names = readdirSync(root).filter((n) => /^\d+$/.test(n));
    } catch {
      names = [];
    }
    // Those the last tick's listing showed open are left unread; the rest are read a few at a time.
    const closed = new Map();
    await pooled(names.map(Number).filter((n) => !running.has(n) && !this.listing?.issues.has(n)), RELATION_READS, async (n) => {
      const data = await getIssue(this.repo, n, { ...this.opts, cache: (this.timelines ??= new ReadCache()) }).catch(() => null);
      if (data?.state === "closed") closed.set(n, data.closed_at);
    });
    await this.cleanupClosed(closed);
  }

  /** Keep each Objective's sessions and logs for two weeks from its GitHub closed_at, then remove them too. */
  async cleanupClosed(closed, now = githubNow()) {
    const cutoff = now - TRANSCRIPT_KEEP_MS;
    let root;
    try {
      root = sweepTranscripts(this.machinePlaces().home, this.harness, cutoff);
    } catch (e) {
      log(`transcript cleanup: ${e.message}`);
    }
    for (const [issue, closedAt] of closed) {
      const ws = this.ws(issue);
      if (!lstatSync(ws, { throwIfNoEntry: false })?.isDirectory()) continue;
      // A harness a dead stage left goes first: its record is in the directory removed below. A stage still running is left.
      this.reapHere(issue);
      const live = liveStage(ws);
      if (live) {
        log(`${liveStageLine(issue, live)}; the closed Objective's directory stays until then`);
        continue;
      }
      const at = new Date(closedAt);
      if (root && at > cutoff) await keepTranscripts(root, this.repo, ws, at).catch((e) => log(`#${issue}: could not keep its transcripts: ${e.message}`));
      rmSync(ws, { recursive: true, force: true });
      // And the link to its Claude Code project, if a stage made one (lib/local.mjs claudeProjectLink).
      // In every Claude Code folder on the machine: a stage may have run on any of them.
      for (const l of harnessLogins(homedir(), process.env).filter((x) => x.harness === "claude")) dropClaudeProjectLink(join(ws, "repo"), { CLAUDE_CONFIG_DIR: l.dir });
      log(`#${issue}: closed; removed its local directory .pendulum/${issue}`);
    }
  }

  /**
   * What an Objective paused on GitHub's 5xx (`off`, its outagePaused record) does once its doubling wait is over,
   * decided by GitHub's own status page (lib/adapters/github-status.mjs, serverVerdictOf): {block} | {once} | null.
   * Logged once per pause.
   */
  async serverVerdict(issue, off) {
    const { verdict, line } = serverVerdictOf(await githubStatus(), off);
    if (!line) return verdict;
    if (off.server.said !== `${off.server.pauses} ${line}`) log(`#${issue}: ${line}`);
    off.server.said = `${off.server.pauses} ${line}`;
    return verdict;
  }

  /**
   * A stage of `issue` has started its process (stage()): the one more try resume granted its 5xx (serverVerdict) is
   * made now, so it is not made again.
   */
  tryStarted(issue) {
    const server = this.offline?.get(issue)?.server;
    if (server?.tryGranted) Object.assign(server, { tried: true, tryGranted: false });
  }

  /**
   * Pick a paused Objective up where it stands: its open PR's review, else its work from the clone and saved sessions.
   * One paused on this machine's network for OUTAGE.blockMs or more is Blocked instead, with the External cause
   * `outage`, naming the host and since when; so is one paused on GitHub's 5xx for as long, naming the request and the
   * status. One paused on GitHub's 5xx while GitHub's status page reports its parts operational is Blocked naming the
   * request after one more try (serverVerdict), with the cause `pendulum`: GitHub has no incident, so the request fails
   * on its own. `wait` (`run --wait`): the stage resumed follows its PR to the merge, as the run would have.
   */
  /**
   * Resume `issue` (pausedHere, waitPaused): while it runs, its work stage is checked against a sandbox gap a probe of
   * the current inputs found (probeStopOf, lib/probe.mjs resumeGap), since nothing marked it when it first started.
   */
  async resume(issue, opts = {}) {
    (this.resuming ??= new Set()).add(issue);
    try {
      return await this.resumeOne(issue, opts);
    } finally {
      this.resuming.delete(issue);
    }
  }

  async resumeOne(issue, { wait = false, now: at = null } = {}) {
    const off = this.offline?.get(issue);
    // `now`: the moment the caller judged the pause by (waitPaused), so the bound is read at the same time.
    const now = at ?? (this.clock ?? Date.now)();
    // Only GitHub's own 5xx is GitHub's status page's to judge: a pause on another host waits on, within the bound.
    const verdict = asksStatusPage(off, now) ? await this.serverVerdict(issue, off) : null;
    const own = verdict?.block ?? null;
    const draftOpts = { ...this.opts, cache: (this.timelines ??= new ReadCache()) };
    const repeated = answeredOut(off);
    if (repeated || outageBlocks(off, now, own)) {
      const data = await getIssue(this.repo, issue, this.opts).catch(() => null);
      if (!data || stopCause(data, this.objectiveLabel()) || await readDraftActivationHold(this.repo, issue, this.objectiveLabel(), draftOpts)) return { exit: "skipped" };
      // GitHub answers here; the host the stage could not reach may still not (a provider), and the notice says which.
      const back = serverDown(off.code) || !off.origin || (await probeHost(off.origin)) === null;
      const { reason, cause } = outageBlock({ off, now, own, back, repeated });
      log(`#${issue}: ${reason}`);
      try {
        await this.block(issue, off.stage || "work", reason, { cause });
        await releaseLease(this.repo, issue, this.holder, this.opts);
        this.offline.delete(issue);
        return { exit: "blocked" };
      } catch (e) {
        log(`#${issue}: the outage's Block could not be written (${String(e?.message || e).slice(0, 120)}); the next tick tries again`);
        return { exit: "skipped" };
      }
    }
    if (off) off.resumedAt = now;
    this.reapHere(issue);
    const live = liveStage(this.ws(issue));
    if (live) {
      // Once per stage process, not every tick.
      this.saidLive ??= new Set();
      if (!this.saidLive.has(`${issue}:${live.pid}`)) log(`${liveStageLine(issue, live)}; not resuming beside it`);
      this.saidLive.add(`${issue}:${live.pid}`);
      return { exit: "skipped" };
    }
    // A stage of it a loop here left, its end not collected (leftHere: one that ended after its loop died, between this
    // tick's leftHere and its pausedHere): never resumed afresh beside it. The next tick takes it up, as runIssue does.
    if (this.leftHere(new Map()).some((t) => t.issue === issue)) {
      log(`#${issue}: a stage of it a loop here left has an end not collected yet; not resuming beside it, the next tick takes it up`);
      return { exit: "skipped" };
    }
    // Both reads answer, or nothing changes: a failed one is no "nothing left", so the lease stays for the next tick.
    let pr;
    let data;
    try {
      pr = await findPr(this.repo, `pendulum/${issue}`, this.opts);
      data = await getIssue(this.repo, issue, this.opts);
    } catch (e) {
      log(`#${issue}: its PR or issue could not be read (${String(e.message).slice(0, 120)}); the lease stays and the next tick tries again`);
      return { exit: "skipped" };
    }
    if (stopCause(data, this.objectiveLabel()) || await readDraftActivationHold(this.repo, issue, this.objectiveLabel(), draftOpts)) return { exit: "skipped" };
    // A PR still waiting for its review pass goes to review (as pendingReviews); Running work (a first run, or a
    // send-back rebase) runs again; anything else (reviewed, waiting in the merge queue) needs nothing here.
    const decided = resumeDecision(await readFacts(this.repo, issue, { ...this.opts, cache: (this.timelines ??= new ReadCache()) }, { issue: data, openPr: pr, label: this.objectiveLabel(), holder: this.stageOf(issue), maxParts: this.maxParts(), resume: true }), this.holder);
    const next = stageFor(decided);
    // The one more try a 5xx got (serverVerdict) is only granted here: it is made when the stage's process starts
    // (tryStarted), so a resume skipped above, a lease that cannot be read or written, or a start that fails makes none.
    if (verdict?.once) off.server.tryGranted = true;
    if (next === "review") return this.withLease(issue, "review", (lease) => this.review(issue, pr.number, { wait, lease }));
    if (next === "work") return this.runObjective(issue, { wait });
    // A review this loop holds paused after its label came off (an outage met on its merge path: session.mjs outageFirst)
    // ends nothing by the label: the review runs again, and its exit or merge follows.
    if (next === "merge" && off?.stage === "review") return this.withLease(issue, "review", (lease) => this.review(issue, pr.number, { wait, lease }));
    // `run --wait` paused on its merge path (a send-back's rebase): following the merge goes on, as the run did.
    if (next === "merge" && wait) return this.withLease(issue, "merge", (lease) => this.followToMerge(issue, pr.number, lease));
    log(`#${issue}: no stage of it runs here now: ${resumeLeaves(decided, pr).text}; releasing the lease`);
    const held = await this.readLease(issue, 1, this.opts).catch(() => null);
    if (held?.commentId && sameMachineHolder(held.holder)) await rest(`repos/${this.repo.full}/issues/comments/${held.commentId}`, { ...this.opts, method: "DELETE" }).catch(() => {});
    this.lapsed?.delete(issue);
    return { exit: "skipped" };
  }

  /**
   * Name Objective `issue`'s stage in flight here (serve's `stagesHere`, which the tick line and a switch's hold name:
   * flightName) as the `stage` that runs in it now, on PR `pr`: a review chained after its work, a work stage taken up
   * or a resume is a review from the review's start (#1163). Changed in place: the slot that ends drops its own entry.
   */
  inFlightAs(issue, stage, pr = null) {
    const h = this.stagesHere?.get(issue);
    if (!h || h.stage === stage) return;
    delete h.wait;
    delete h.kind;
    delete h.sendBack;
    Object.assign(h, { stage, since: Date.now(), pr: pr ?? h.pr ?? null });
    h.slot?.assign({ stage });
  }

  /**
   * The review stage of PR `prNumber`, and with `wait` its merge. `lease`: the withLease hold it runs in, which it names
   * as a review's (a review chained after work in one lease), so a loop that takes the Objective up resumes the review.
   */
  async review(issue, prNumber, { wait = false, reruns = 0, left = null, lease = null } = {}) {
    await lease?.act("review");
    this.inFlightAs(issue, "review", prNumber);
    const review = await this.stage(issue, "review", "review.mjs", ["--pr", String(prNumber)], { left });
    log(`#${issue} review of PR #${prNumber}: ${stageEndText(review)}`);
    // Waiting for a third-party reviewer (third-party-review.mjs): serve's dispatcher ticks put the label back. `run` and
    // `review`, which may have no serve behind them, do the same here, so the label is never left off with nothing to
    // put it back, and then review again.
    if (!this.serving && review.exit === "waiting") return (await this.thirdPartyWait(issue, prNumber)) ? this.review(issue, prNumber, { wait, reruns, lease }) : review;
    if (wait && review.exit === "delivered") {
      // A maintainer commented during the review: it re-applied the label instead of arming the merge. Run it again,
      // at most twice here; after that the label stays and the next serve tick (or a `review` run) takes it.
      const pr = await getPr(this.repo, prNumber, this.opts).catch(() => null);
      if ((pr?.labels || []).some((l) => l.name === REVIEW_LABEL)) {
        if (reruns < 2) return this.review(issue, prNumber, { wait, reruns: reruns + 1, lease });
        log(`#${issue}: PR #${prNumber} still has comments arriving after ${reruns} review re-runs; left labelled ${REVIEW_LABEL} for the next serve tick`);
        // With --wait, delivered is merged: this one is not.
        return { exit: null };
      }
      // Delivered only once merged (followToMerge): a stage of its merge path that ended paused (a review again, a
      // send-back's rebase) is this end, so the lease stays for its resume; any other end of the follow (Blocked at the
      // merge, stopped, held, closed, the follow's bound) is none.
      const merged = await this.followToMerge(issue, prNumber, lease);
      if (merged.exit !== "delivered") return merged;
      if (merged.next) return { ...review, next: true };
    }
    return review;
  }

  /**
   * `run` or `review` (not serve), a review stage that ended waiting for a third-party reviewer: what serve's dispatcher
   * does for it (third-party-review.mjs waitState), read once a minute: true once the review label is back on (put back
   * here, that review of the head existing, the bound passed or the head moved, or by another loop or the Action), false
   * when there is nothing to wait for (no record, the PR closed, a review asked for since) or this loop is stopping.
   * `gh` is for tests.
   */
  async thirdPartyWait(issue, prNumber, { pollMs = THIRD_PARTY_POLL_MS, gh = { getPr, listComments, addLabels } } = {}) {
    const reads = new Map();
    // Its PR and comments read conditionally (#910: an unchanged page answers 304, outside the rate limit), so the
    // first reads come quickly (FOLLOW_QUICK_MS), each pause doubling to `pollMs`.
    const ropts = { ...this.opts, cache: new ReadCache() };
    let pause = Math.min(FOLLOW_QUICK_MS, pollMs);
    while (!this.stopping) {
      const pr = await gh.getPr(this.repo, prNumber, ropts).catch(() => null);
      const comments = pr ? await gh.listComments(this.repo, prNumber, ropts).catch(() => null) : null;
      if (pr && (pr.labels || []).some((l) => (typeof l === "string" ? l : l.name) === REVIEW_LABEL)) return true;
      if (pr && comments) {
        const state = await waitState({ repo: this.repo, pr, wait: waitOf(comments, issue), opts: this.opts, now: (this.clock ?? Date.now)(), reads });
        // A base failure's wait (base-wait.mjs, #727) is no third-party wait: it may last hours, so nothing here waits on it.
        const based = state ? null : baseWaitRecord(comments, issue);
        if (based) log(`#${issue}: PR #${prNumber} waits for ${baseWaitFor(based)} (${based.outside ? "a red outside the change" : "a base failure"}, not this change's); serve or the Action's dispatcher resumes its review then, not this run`);
        if (!state || state.stale) return false;
        if (state.resume) {
          const back = await gh.addLabels(this.repo, prNumber, [REVIEW_LABEL], this.opts).then(() => true, (e) => log(`#${issue}: the review label could not be put back (${String(e?.message || e).slice(0, 120)}); trying again`));
          if (back) {
            log(`#${issue}: PR #${prNumber}: the third-party wait is over (${state.resume}); the review goes on`);
            return true;
          }
        }
      }
      await this.pause(pause);
      pause = Math.min(pause * 2, pollMs);
    }
    return false;
  }

  /** One Objective, start to delivered review (and, with `wait`, to merged). */
  async runObjective(issue, { wait = false } = {}) {
    // A stage of this Objective still running on this machine (an earlier serve's, orphaned): never a second beside it,
    // and its lease stays as it is.
    this.reapHere(issue);
    const live = liveStage(this.ws(issue));
    if (live) {
      log(`${liveStageLine(issue, live)}; not starting beside it`);
      return { exit: "skipped" };
    }
    try {
      return await this.withLease(issue, "work", (lease) => this.work(issue, { wait, lease }), { onStop: () => this.unpickStopped(issue) });
    } catch (e) {
      if (!e?.startFailed) throw e;
      return this.unstart(issue, e);
    }
  }

  /**
   * The Objectives whose last start on this loop failed, still in their backoff: issue -> the reason serve's dispatch
   * holds it with (localHeld), so it is not picked, nor marked Running, before its backoff ends. This loop's memory only.
   * One with no failed start counted (it failed only during a machine hold) is held only while its lease waits to be
   * read again: the machine hold (machineWait) holds new starts meanwhile.
   */
  startHolds(now = (this.clock ?? Date.now)()) {
    const out = {};
    for (const [n, f] of this.startFailures ?? []) {
      if (now >= f.retryAt || (f.count === 0 && !f.recheck)) continue;
      out[n] = f.count === 0 ? `its start here failed on a fault of this machine; its lease is read again after ${whenText(f.retryAt)}` : `its last start here failed (${f.count} in a row); tried again after ${whenText(f.retryAt)}`;
    }
    return out;
  }

  /**
   * A start that failed before its work stage ran (the lease, the clone, prepareClone, a directory): the real error is
   * logged and the Objective goes back to Queued, its lease dropped, rather than sitting Running for the dispatcher to
   * Block with no cause. This loop then holds it for a backoff (START_BACKOFF_MS, doubling to START_BACKOFF_MAX_MS).
   * The same cause (startCause: its kind and code) on two or more Objectives within START_BACKOFF_MS is the machine's (a
   * full disk, a broken sandbox, GitHub out of reach): this loop holds new starts until a probe of that cause passes, and
   * no failed start is counted while the hold lasts (machineFault, machineWait). A cause seen on one Objective alone, or
   * again after its probe passed, is counted: the third failed start of an Objective in a row Blocks it once, with the
   * error as postedError has it (cause `setup`).
   * When the lease could not be read, or was another loop's, who holds it is unknown: nothing changes now, and after the
   * backoff this loop reads the lease again (recheckStarts). Only an Objective still labelled Running is un-marked or
   * Blocked; otherwise, or on a failed read, the lease stays, goes stale and this loop resumes it (pausedHere).
   */
  async unstart(issue, e) {
    const out = { code: null, exit: null, usd: null, usageDir: null, startFailed: e.startFailed };
    log(`#${issue}: could not start (${e.startFailed}): ${String(e?.message || e).slice(0, 300)}`);
    const error = postedError(e).slice(0, 300);
    const failures = (this.startFailures ??= new Map());
    const cause = startCause(e);
    const machine = this.machineFault(issue, cause, e);
    // While the machine's hold lasts, a failed start charges no Objective: its count stays as it is.
    const count = startCount(failures.get(issue)?.count ?? 0, machine);
    const unknown = holderUnknown(e);
    const backoff = (recheck = unknown) => {
      const retryAt = (this.clock ?? Date.now)() + startBackoffMs(count);
      failures.set(issue, { count, retryAt, recheck });
      return logTime(retryAt);
    };
    // Only serve reads its failed starts again (recheckStarts); `run --wait` waiting a pause out polls again (waitPaused).
    const readAgain = (at) => (this.serving ? `this loop reads its lease again after ${at}` : this.waitingOn === issue ? `this run reads it again after ${at}` : "a later `pendulum run` or serve on this machine reads it again");
    try {
      const data = await getIssue(this.repo, issue, this.opts);
      // Still this loop's to settle: an open Objective no other pass has taken since (its lease is this loop's, or none).
      const lease = unknown ? null : await this.readLease(issue, 1).catch(() => null);
      const step = unstartStep({ running: data?.state === "open" && (!lease || holdsLease(lease.holder, this.holder)), count, unknown });
      if (step === "forget") {
        // No longer Running (a person moved it): nothing of this loop's to undo or read again.
        failures.delete(issue);
      } else if (step === "block") {
        await this.block(issue, "work", startBlockReason(count, e, error));
        failures.delete(issue);
        if (!unknown) await releaseLease(this.repo, issue, this.holder, this.opts);
        this.lapsed?.delete(issue);
        return { ...out, exit: "blocked" };
      } else if (step === "recheck") log(`#${issue}: who holds it is unknown here, so it stays as it is; ${readAgain(backoff())}`);
      else {
        await this.requeue(issue);
        if (machine) {
          backoff();
          log(`#${issue}: back to Queued; it waits with every new start here for this machine's fault to clear`);
        } else log(`#${issue}: back to Queued; ${this.serving ? `this loop starts it again after ${backoff()}` : (backoff(), "the next pick starts it again (a serve's, or a `pendulum run`)")}`);
      }
    } catch (x) {
      // GitHub failed here too (the issue read, the requeue or the Block): the Objective may still be Running, so this
      // loop reads its lease again after the backoff and settles it then (recheckStarts).
      log(`#${issue}: could not settle the failed start (${String(x?.message || x).slice(0, 120)}); ${readAgain(backoff(true))}`);
    }
    this.lapsed?.delete(issue);
    return out;
  }

  /**
   * Whether this failed start's cause is the machine's: a machine hold on that cause is on, or another Objective's start
   * failed here with the same kind and code within the last START_BACKOFF_MS. Each failed start is recorded here, before
   * anything is awaited, so two starts that fail at once see each other. The hold starts said once in this log, with the
   * cause, what to fix and what new starts wait for. A cause with no code is never the machine's, and neither is one
   * that failed again within an hour of its hold's probe passing: that probe did not explain it, so each Objective is
   * charged and Blocks on its own count (one hold per cause an hour).
   */
  machineFault(issue, cause, e) {
    if (!cause.code) return false;
    const now = (this.clock ?? Date.now)();
    this.startLog = [...(this.startLog ?? []).filter((f) => f.at > now - START_BACKOFF_MS), { issue, kind: cause.kind, code: cause.code, at: now }];
    const key = `${cause.kind} ${cause.code}`;
    const holds = (this.machineHolds ??= new Map());
    const held = holds.get(key);
    if (held) {
      held.issues.add(issue);
      return true;
    }
    const lifted = (this.machineLifts ??= new Map()).get(key);
    if (lifted && now - lifted.at < START_BACKOFF_MAX_MS) {
      if (!lifted.said) log(`#${issue} failed to start the same way (${cause.kind}, ${cause.code}) after this machine's probe for it passed, so the probe does not explain it: each Objective that fails so is charged for it, and Blocks on its own count`);
      lifted.said = true;
      return false;
    }
    const others = [...new Set(this.startLog.filter((f) => f.issue !== issue && f.kind === cause.kind && f.code === cause.code).map((f) => f.issue))];
    if (!others.length) return false;
    const probes = probesOf(cause);
    // The disk the start failed on: the path a system error names, else this repository's Objective directories.
    const path = typeof e?.path === "string" && e.path.startsWith("/") ? e.path : join(this.dev, ".pendulum");
    const issues = new Set([...others, issue]);
    // A clone's fault holds new work only: a resume or a review runs in the clone its work made.
    const all = cause.kind !== "clone";
    holds.set(key, { ...cause, key, probes, path, issues, all, since: now, retryAt: now + START_BACKOFF_MS });
    const list = [...issues].sort((a, b) => a - b).map((n) => `#${n}`).join(", ");
    log(`holding every new ${all ? "stage" : "work start"} on this machine: ${list} failed to start the same way (${cause.kind}, ${cause.code}), which is this machine's fault, not theirs; no Objective is charged for it while the hold lasts. Fix: ${probes.map((p) => PROBE_FIX[p]).join("; ")}. New starts resume once the probe passes: ${probes.map((p) => PROBE_WAIT[p]).join(" and ")}.`);
    return true;
  }

  /** A missing Node holds starts before dispatch takes a lease. Check again on the next tick. */
  nodeWait(env = process.env) {
    const { problem } = localNode({ checkout: this.dev, range: this.nodeRange, env });
    return problem ? `${problem.detail}. ${problem.fix}` : null;
  }

  /**
   * Each tick: the machine holds' probes (machineProbe), each at most once every MACHINE_PROBE_EVERY_MS. A hold whose
   * probe passes ends, said once, and the Objectives it held are free to pick again. Returns what the holds still on
   * hold: `work`, the reason no new work starts (serve's dispatch), and `all`, the reason no resume or review starts
   * either (any hold but a clone's); each null with none.
   */
  async machineWait(env = process.env) {
    const wait = this.nodeWait(env);
    const out = { work: wait, all: wait };
    for (const [key, h] of [...(this.machineHolds ?? [])]) {
      const now = (this.clock ?? Date.now)();
      if (h.probedAt === undefined || now - h.probedAt >= (this.machineProbeEveryMs ?? MACHINE_PROBE_EVERY_MS)) {
        h.problem = await this.machineProbe(h);
        h.probedAt = now;
      }
      if (h.problem === null) {
        this.machineHolds.delete(key);
        (this.machineLifts ??= new Map()).set(key, { at: now, said: false });
        log(`this machine's start fault (${h.kind}, ${h.code}) is gone (${h.probes.map((p) => PROBE_WAIT[p]).join(" and ")}): new starts resume`);
        continue;
      }
      const why = `this machine's starts fail (${h.kind}, ${h.code}): ${h.problem}`;
      out.work ??= why;
      if (h.all) out.all ??= why;
    }
    return out;
  }

  /**
   * Null when every probe of a machine hold's cause passes, else what still fails: the disk's free space against
   * START_DISK_FLOOR (statfs on the failed path, or its nearest folder that exists); `git ls-remote` of the repository
   * with the local token; GitHub's API reading the repository with the local token (a 2xx); srt's sandbox starting
   * (lib/local.mjs sandboxStartProblems on one sandboxed `true`); or, with no probe of its own, the backoff since the
   * hold began. `machineProbes`: a test's own statfs, lsRemote or sandbox.
   */
  async machineProbe(h) {
    const p = { statfs: statfsSync, lsRemote: () => this.lsRemote(), sandbox: () => sandboxProblemsNow(), ...this.machineProbes };
    for (const what of h.probes) {
      if (what === "disk") {
        let free = null;
        for (let dir = h.path; free === null; dir = dirname(dir)) {
          try {
            const s = p.statfs(dir);
            free = Number(s.bavail) * Number(s.bsize);
          } catch {
            if (dir === dirname(dir)) break;
          }
        }
        if (free !== null && free < START_DISK_FLOOR) return `${gb(free)} free on its disk, under the ${PROBE_WAIT.disk} it waits for`;
      } else if (what === "clone") {
        const code = await p.lsRemote();
        if (code !== 0) return `git ls-remote of ${this.repoFull} with the local token failed (exit ${code})`;
      } else if (what === "api") {
        const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
        try {
          const r = await fetch(`${api}/repos/${this.repoFull}`, { headers: { authorization: `Bearer ${this.token ?? this.opts?.token}`, accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(OUTAGE.probeTimeoutMs) });
          await r.body?.cancel?.().catch(() => {});
          if (!r.ok) return `GitHub's API answered HTTP ${r.status} to reading ${this.repoFull} with the local token`;
        } catch (e) {
          return `GitHub's API does not answer (${causeCode(e) || "no answer"})`;
        }
      } else if (what === "sandbox") {
        const problems = await p.sandbox();
        if (problems.length) return problems[0];
      } else if ((this.clock ?? Date.now)() < h.retryAt) return `one start is tried again after ${whenText(h.retryAt)}`;
    }
    return null;
  }

  /** `git ls-remote` of this repository with the local token, as ensureClone clones it: its exit code. */
  async lsRemote() {
    const helper = "!f() { echo username=x-access-token; echo \"password=$PENDULUM_LOCAL_TOKEN\"; }; f";
    const r = await exec("git", ["-c", "credential.helper=", "-c", `credential.https://github.com.helper=${helper}`, "ls-remote", "-q", `https://github.com/${this.repoFull}.git`, "HEAD"], { env: { ...localBaseEnv(process.env), PENDULUM_LOCAL_TOKEN: this.token, GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 60_000 }).catch(() => ({ code: null }));
    return r.code;
  }

  /** Back to Queued: the Running label off, the card to Queued, this loop's lease dropped. */
  async requeue(issue) {
    await releaseLease(this.repo, issue, this.holder, this.opts);
    await settle(this.repo, issue, this.opts, { label: this.objectiveLabel(), holder: this.holder, maxParts: this.maxParts() }, { note: log });
  }

  /** A pick this loop marked and never started, back to Queued: only pendulum:running comes off, and the card to Queued. */
  async unpick(issue) {
    await this.requeue(issue);
  }

  /**
   * A work start told to stop before it wrote its lease, with no lease on the issue: an Objective labelled Running (serve's
   * dispatch marked it) goes back to Queued, so it is never left Running with nothing to resume it. Any other state stays.
   */
  async unpickStopped(issue) {
    const lease = await this.readLease(issue);
    if (lease && !holdsLease(lease.holder, this.holder)) return;
    await this.unpick(issue);
    log(`#${issue}: stopping before its lease was written; back to Queued`);
  }

  /**
   * Each tick: the Objectives whose start failed on a lease this loop could not read, or another loop's, read again once
   * their backoff ends. No live lease of another loop's: back to Queued, for the next pick. A fresh one: that loop has
   * it, and this loop lets it go. Unread again: another failed start (the count goes up; the third Blocks).
   */
  async recheckStarts(running) {
    const now = (this.clock ?? Date.now)();
    for (const [n, f] of [...(this.startFailures ?? [])]) {
      if (!f.recheck || now < f.retryAt || running.has(n)) continue;
      let c;
      try {
        c = await this.readLease(n);
      } catch (e) {
        await this.unstart(n, Object.assign(e, { startFailed: "lease-read" }));
        continue;
      }
      if (othersLease(c, this.holder)) {
        this.startFailures.delete(n);
        log(`#${n}: another local loop holds it (${c.holder}); leaving it alone`);
        continue;
      }
      f.recheck = false;
      try {
        await this.requeue(n);
        log(`#${n}: its lease reads free now; back to Queued for the next pick`);
      } catch (x) {
        f.recheck = true;
        log(`#${n}: could not put it back to Queued (${String(x?.message || x).slice(0, 120)}); tried again next tick`);
      }
    }
  }

  /**
   * `pendulum run <issue>`: the stage the Objective's state calls for (stageFor, as serve's resume): its review, its merge
   * (followed with `wait`, else named), or else its work; or, where a loop here that is gone left a stage of it that
   * ended with an exit, that exit gone on from (takeUp). Refused, with nothing started, for a closed issue, a stage of
   * it still running on this machine, or a GitHub read that keeps failing (retried first): never a work pass on a branch
   * whose state could not be read. `gh`: the GitHub reads, `waitMs` the retry wait (a test's own).
   */
  async runIssue(issue, { wait = false, gh: given = {}, waitMs = 2_000 } = {}) {
    const gh = { findPr, getIssue, listComments, timelineOf, primeWriters, ...given };
    this.reapHere(issue);
    const live = liveStage(this.ws(issue));
    if (live) throw new Error(`${liveStageLine(issue, live)}, then run again`);
    const data = await retried(`reading issue #${issue}`, () => gh.getIssue(this.repo, issue, this.opts), { waitMs });
    if (data?.state === "closed") throw new Error(`#${issue} is closed; nothing to run`);
    // Before any lease: a draft is never run (lib/stop.mjs).
    if (isDraft(data)) throw draftRefusal(issue, "nothing to run");
    await refuseBlocked(this.repo, issue, data, this.opts, "nothing to run");
    const events = await retried(`reading the activation of #${issue}`, () => gh.timelineOf(this.repo, issue, this.opts), { waitMs });
    const hold = await readDraftActivationHold(this.repo, issue, this.objectiveLabel(), this.opts, events);
    if (hold) throw new Error(`#${issue}: ${hold}; nothing to run`);
    await this.adoptForRun(issue, data);
    // A stage of it a loop here left, whose process is gone (leftHere): one that ended with an exit is gone on from as a
    // serve here would (takeUp); a stopped one, or one with no exit record, has its end collected and is resumed below.
    const left = this.leftHere(new Map()).find((t) => t.issue === issue);
    if (left && !left.collect && stageResult(left.usageDir)?.exit) return (await this.takeUp(left, { wait })) ?? { exit: "skipped" };
    if (left) await this.collectEnd(left);
    const pr = await retried(`reading the open PR of pendulum/${issue}`, () => gh.findPr(this.repo, `pendulum/${issue}`, this.opts), { waitMs });
    const comments = await retried(`reading the records of #${issue}`, () => gh.listComments(this.repo, issue, this.opts), { waitMs });
    const next = stageFor(resumeDecision(await readFacts(this.repo, issue, { ...this.opts, cache: (this.timelines ??= new ReadCache()) }, { issue: data, comments, events, openPr: pr, writersKnown: await gh.primeWriters(this.repo, this.opts), label: this.objectiveLabel(), holder: this.stageOf(issue), maxParts: this.maxParts(), resume: true }), this.holder)) ?? "work";
    if (next === "review") log(`#${issue}: PR #${pr.number} waits for its review; starting there`);
    if (next === "merge") log(`#${issue}: PR #${pr.number} has no review pending (reviewed, or waiting for its rebase); ${wait ? "following it to its merge" : "nothing to run here"}`);
    if (next === "review") return this.withLease(issue, "review", (lease) => this.review(issue, pr.number, { wait, lease }));
    if (next === "merge") {
      // Its review ended waiting for a third-party reviewer (a run stopped meanwhile, or a serve's): taken up here, the
      // label put back once the wait is over, then the review.
      const prComments = await gh.listComments(this.repo, pr.number, this.opts).catch(() => []);
      if (waitOf(prComments, issue)) {
        log(`#${issue}: PR #${pr.number}'s review waits for a third-party reviewer; waiting here, then reviewing`);
        const resumed = await this.withLease(issue, "review", async (lease) => ((await this.thirdPartyWait(issue, pr.number)) ? this.review(issue, pr.number, { wait, lease }) : null));
        if (resumed) return resumed;
      }
      if (!wait) return { exit: "delivered" };
      return this.withLease(issue, "merge", (lease) => this.followToMerge(issue, pr.number, lease));
    }
    return this.runObjective(issue, { wait });
  }

  /**
   * --wait on a reviewed PR: followMerge's answer as a stage's end. A stage of the merge path that ended paused is that
   * end; else delivered once merged (`next`: a split Objective's next part is queued), none otherwise.
   */
  async followToMerge(issue, prNumber, lease = null) {
    return mergeEnd(await this.followMerge(issue, prNumber, { lease }));
  }

  /**
   * `pendulum run <issue>` to its end: runIssue, then with `wait` each part of a split Objective once the one before it
   * merged, and each stage that ends paused on an outage waited out in place and resumed as serve resumes it
   * (waitPaused). A run that ends paused (an outage past the bound, a usage limit, a stage without --wait) logs the
   * command that resumes it; runExit gives it PAUSED_EXIT. `resumeWith`: that command's flags after `--wait`.
   */
  async runToEnd(issue, { wait = false, resumeWith = "", ...given } = {}) {
    return this.toEnd(issue, this.runIssue(issue, { wait, ...given }), { wait, resumeWith, parts: true });
  }

  /**
   * `pendulum review <pr>` to its end: a review re-run on its own (as a person re-applying pendulum:review-trigger), in the
   * Objective's clone under its lease, and with `wait` a stage that ends paused on an outage
   * waited out in place and resumed (waitPaused), as runToEnd does; its split parts are left to the loop or a run.
   */
  async reviewToEnd(prNumber, { wait = false, resumeWith = "" } = {}) {
    const issue = await this.reviewIssueOf(prNumber);
    const data = await getIssue(this.repo, issue, this.opts);
    await checkDraftRelease(this.repo, issue, this.objectiveLabel(), this.opts, data, "nothing to review");
    return this.toEnd(issue, this.withLease(issue, "review", (lease) => this.review(issue, prNumber, { wait, lease })), { wait, resumeWith, parts: false });
  }

  /**
   * The end `r` of a run or review of `issue` (or its promise), carried on: with `wait`, a pause waited out in place (waitPaused), and
   * with `parts` each next part of a split Objective run once the one before it merged. One that ends paused logs the
   * command that resumes it (`pendulum run <issue> --wait`, then `resumeWith`), and runExit gives it PAUSED_EXIT.
   */
  async toEnd(issue, r, { wait = false, resumeWith = "", parts = true } = {}) {
    try {
      r = await this.carryOn(issue, await r, { wait, parts });
    } catch (e) {
      // Its stage threw under a lease this run took: that ends the run too. One refused before any changes nothing.
      if (this.leased?.has(issue)) await this.settleEnd(issue);
      throw e;
    }
    await this.settleEnd(issue);
    // With --wait, delivered is merged: work delivered with its PR conflicting, left to the send-back, is not.
    if (wait && r?.exit === "delivered" && r.unreviewed) {
      log((await this.pendingMergeLine(issue)) || `#${issue}: its PR is not merged`);
      r = { ...r, exit: null };
    }
    if (r?.exit === "paused" && !this.stopping) {
      const resume = `\`pendulum run ${issue} --wait${resumeWith}\``;
      // A lease another local loop took over while the stage ran (withLease's heartbeat): that loop resumes it.
      if (this.ceded?.has(issue)) log(`#${issue}: paused, resumable (exit ${PAUSED_EXIT}): another local loop holds its lease now and resumes it; ${resume} takes it up once that loop is gone`);
      else log(`#${issue}: paused, resumable (exit ${PAUSED_EXIT}): its lease stays on this machine; ${resume} resumes it here, as does a \`pendulum serve\` of this repository on this machine`);
    }
    return r;
  }

  /** toEnd's end `r`, its pauses waited out and its next parts run. */
  async carryOn(issue, r, { wait, parts }) {
    for (;;) {
      if (wait && r?.exit === "paused") r = await this.waitPaused(issue, r);
      if (!parts || !r?.next) return r;
      r = await this.runObjective(issue, { wait: true });
    }
  }

  /**
   * The Objective's labels as a run or review that ended leaves them, read afresh (objective-labels.mjs settleLabels): no
   * serve may come after it to set them. Its own lease, kept by a pause, a lapse or a signal, runs nothing any more. A PR
   * left to merge is asked of the merge pass (mergeReadyOne) with its lease refused, so it answers and merges nothing; at
   * most it writes the merge order's note.
   */
  async settleEnd(issue) {
    try {
      const data = await withBlockers(this.repo, await getIssue(this.repo, issue, this.opts), this.opts);
      const inputs = resolveInputs({ args: { repo: this.repoFull }, env: this.baseEnv() });
      const queue = await hasMergeQueue(this.repo, this.opts).catch(() => true);
      const facts = await readFacts(this.repo, issue, this.opts, { issue: data, label: this.objectiveLabel(), holder: this.holder, queue, maxParts: this.maxParts(), ...stateSettings(stateInputs(inputs)) });
      const merge = async (prNumber) => {
        const report = {};
        const how = await mergeReadyOne(this.repo, { issue, prNumber, queue, report, lease: async () => false, checkNames: inputs.ciChecks, stall: inputs.stall, objectiveLabel: inputs.objectiveLabel, thirdParty: inputs.thirdPartyReviewers, reviewPolicy: inputs.reviewPolicy, redLabels: inputs.redLabels }, this.opts);
        return { how, report };
      };
      await settleLabels(this.repo, data, facts, this.opts, { merge, over: (holder) => holdsLease(holder, this.holder) || deadHereHolder(holder, { own: this.holder }) });
    } catch (e) {
      log(`#${issue}: its labels could not be settled (${String(e?.message || e).slice(0, 120)}); the next dispatcher round sets them`);
    }
  }

  /**
   * `run --wait` or `review --wait`, a stage that ended paused on an outage (`r`; outagePaused keeps its record): what
   * serve's tick does for it, in place. Every RESUME_POLL_MS (serve's tick) it asks outageDue, under the same bound as
   * serve (OUTAGE.blockMs, PENDULUM_LOCAL_OUTAGE_HOURS, from the first loss), and once due, or once the lease's
   * renewal is due (LEASE_RENEW_MS, so no pass takes the lease for a loop gone away: LEASE_MS), reads the issue and
   * its lease as serve's tick does. A stopped Objective is not resumed and its lease goes, as a stage stopped under
   * withLease drops it; a lease no longer this run's is left to its holder; one still this run's is written again when
   * its heartbeat is due (beatPaused, on any poll that resumes nothing), and resumed when the pause is (resume, judged at
   * the same moment) and no failed start's backoff holds it (unstart's retryAt, as serve's tick). A resume that starts
   * nothing (a read that fails, a lease it cannot read, a stage of it still running here) leaves the pause as it stands,
   * for the next poll, as serve's next tick; a stage that pauses again is waited out the same way. Past the
   * bound it stops waiting and returns the paused end: where serve Blocks it with the cause `outage`, a run leaves its
   * lease for the command that resumes it (toEnd). A pause on a usage limit or on account labels is returned as it is.
   */
  async waitPaused(issue, r) {
    const clock = this.clock ?? Date.now;
    const beatEvery = this.heartbeatMs ?? LEASE_RENEW_MS;
    let said = false;
    let heldSaid = null;
    let beatAt = clock();
    this.waitingOn = issue;
    try {
      while (r?.exit === "paused" && !this.stopping) {
        this.applyLocalLimits();
        const off = this.offline?.get(issue);
        if (!off || off.harness || off.pinWait) return r;
        const now = clock();
        if (now - off.since >= OUTAGE.blockMs) {
          log(`#${issue}: still paused on ${lostText(off.host, off.code, off.endpoint)} from ${logTime(off.since)}, past Pendulum's ${minutesText(OUTAGE.blockMs)} bound for an outage; this run stops waiting`);
          return r;
        }
        if (!said) log(`#${issue}: waiting here for ${off.host} to answer, as serve would, up to ${minutesText(OUTAGE.blockMs)} from ${logTime(off.since)}`);
        said = true;
        const due = await this.outageDue(off, now);
        if (due || now - beatAt >= beatEvery) {
          const data = await getIssue(this.repo, issue, this.opts).catch(() => null);
          let c = data ? await this.readLease(issue, 1, this.opts).catch(() => undefined) : undefined;
          const read = pausedRead({ data, claim: c, holder: this.holder, objectiveLabel: this.objectiveLabel() });
          if (read === "stopped") {
            this.offline.delete(issue);
            if (holdsLease(c?.holder, this.holder)) await releaseLease(this.repo, issue, this.holder, this.opts).catch((e) => log(`#${issue}: its lease could not be dropped (${String(e?.message || e).slice(0, 120)})`));
            log(`#${issue}: stopped while paused; not resuming it`);
            return { exit: "stopped" };
          }
          if (read === "taken") {
            this.offline.delete(issue);
            log(`#${issue}: its lease is no longer this run's (${c?.holder ?? "none"}); not resuming it`);
            return { exit: "skipped" };
          }
          // A failed start's backoff (unstart's retryAt, which serve's tick honours too): no resume before it.
          const held = this.startFailures?.get(issue);
          const backoff = !!held && Number.isFinite(held.retryAt) && now < held.retryAt;
          if (due && backoff && heldSaid !== held.retryAt) {
            heldSaid = held.retryAt;
            log(`#${issue}: its last resume could not start; the next waits for its backoff, until ${new Date(held.retryAt).toISOString()}`);
          }
          if (c !== undefined && due && !backoff) {
            log(`#${issue}: resuming (${off.host} answers again)`);
            const was = r;
            try {
              r = await this.resume(issue, { wait: true, now });
            } catch (e) {
              // A start that threw before its stage (a lease it could not read: startFailed) leaves the pause standing.
              if (!e?.startFailed || !this.offline?.has(issue)) throw e;
              log(`#${issue}: the resume could not start (${e.startFailed}: ${String(e?.message || e).slice(0, 160)}); the pause stands and this run tries again at its next poll`);
              r = { exit: "skipped" };
            }
            // Nothing started (a read that failed, a lease it could not read, a stage of it still running here): the
            // pause stands, and the next poll tries again, as serve's next tick does.
            const none = r?.exit === "skipped" || (!!r?.startFailed && !r?.exit);
            if (!none || !this.offline?.has(issue)) {
              said = false;
              beatAt = clock();
              continue;
            }
            r = was;
            // Read again: a start that failed may have put it back to Queued, its lease dropped (unstart), and that
            // lease is not written back here.
            c = await this.readLease(issue, 1, this.opts).catch(() => undefined);
            if (c && !holdsLease(c.holder, this.holder)) c = undefined;
          }
          // Waiting on (not due, held for a backoff, or a resume that started nothing): the lease's heartbeat, when due.
          // One that did not land is tried again in a minute (#1022), not a whole beat later.
          // One not due yet beats once the lease is `beatEvery` old by GitHub's clock, not a whole beat from now.
          if (c !== undefined) {
            const beat = await this.beatPaused(issue, c, beatEvery);
            beatAt = beat === "early" ? now - Math.max(0, (this.clock ?? githubNow)() - c.renewed) : beat ? now : now - beatEvery + Math.min(LEASE_RETRY_MS, beatEvery);
          }
        }
        await this.pause(this.resumePollMs ?? RESUME_POLL_MS);
      }
      return r;
    } finally {
      this.waitingOn = null;
    }
  }

  /**
   * The last line when this loop stops following an Objective whose PR is not merged yet: who tends it now and, for a
   * local Objective, the fix. Null when its PR is merged or gone.
   */
  async pendingMergeLine(issue) {
    const pr = await findPr(this.repo, `pendulum/${issue}`, this.opts).catch(() => null);
    if (!pr) return null;
    const data = await getIssue(this.repo, issue, this.opts).catch(() => null);
    const local = !data || BACKENDS.local.trigger.routes(data, this.baseEnv());
    return `#${issue}: PR #${pr.number} is not merged yet; ${local ? `nothing tends a local Objective while no pendulum serve runs for this repository: start \`pendulum serve\` (or \`pendulum run ${issue} --wait\`) to merge it` : "the Action's dispatcher tends its merge"}`;
  }

  /**
   * The work stage, then its review: in a lease this loop holds (`lease`: withLease's, which the review names as its own).
   * `wait`: a run a person named, followed to its merge.
   */
  async work(issue, { wait = false, left = null, lease = null } = {}) {
    this.inFlightAs(issue, "work");
    // The stage only rejects before its process starts: a failed start (runObjective).
    const work = await this.stage(issue, "work", "worker.mjs", ["--issue", String(issue)], { left }).catch((e) => {
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { startFailed: "work" });
    });
    // The stage started: this loop's count of failed starts for it is over.
    this.startFailures?.delete(issue);
    log(`#${issue} work: ${stageEndText(work)}`);
    // While new stages must wait, leave the review to pendingReviews on the next tick.
    if (work.exit !== "delivered" || this.waitingForFirstPin() || (this.serving && this.nodeWait())) return work;
    const pr = await findPr(this.repo, `pendulum/${issue}`, this.opts).catch(() => null);
    if (pr && (pr.labels || []).some((l) => l.name === REVIEW_LABEL)) return this.review(issue, pr.number, { wait, lease });
    // A delivered PR without the review label conflicts with the default branch, so the dispatcher's send-back takes it
    // (`unreviewed` tells sendBack it conflicts again after its rebase).
    return { ...work, unreviewed: true };
  }

  /**
   * One pass on an Objective whose PR this loop follows to its merge (followSteps' `{read: "merge"}`): its facts read
   * with the PR as GitHub has it now and its send-backs so far, reconciled, and the action done (act.mjs act), under
   * the lease this loop holds. The same pass the dispatcher's tick and a review stage's end make, so a refusal, a
   * branch that fell behind or a conflict means here what it means there. Send-backs that cannot be counted wait for
   * the next poll.
   */
  async mergePass(issue, prNumber, inputs, s, cache) {
    const pr = await getPrSettled(this.repo, prNumber, this.opts);
    const seen = pr?.state === "open" ? await rebaseMarkers(this.repo, { issue, pr, objectiveLabel: inputs.objectiveLabel }, this.opts) : {};
    if (seen.unread) return { action: "wait" };
    const facts = await readFacts(this.repo, issue, { ...this.opts, cache: (this.timelines ??= new ReadCache()) }, { pr, label: inputs.objectiveLabel, holder: this.stageOf(issue), queue: s.queue, autoMerge: !!inputs.autoMerge, maxParts: inputs.maxParts, rebase: { rebases: seen.recent ?? 0, stuck: seen.stuck ?? null, limit: inputs.rebaseLimit } });
    // Only a serve tends the queue: a one-shot `run --wait` trusts no note or label, so only a live lease holds it.
    const merge = { queue: s.queue, tends: this.serving ? tendedHere : undefined, checkNames: inputs.ciChecks, hungMs: s.hungMs, queueTimeout: s.queueTimeout, cache, stall: inputs.stall, objectiveLabel: inputs.objectiveLabel, thirdParty: inputs.thirdPartyReviewers, reviewPolicy: inputs.reviewPolicy, redLabels: inputs.redLabels, editCheck: () => openEditCheck({ inputs }), commentCheck: () => openCommentCheck({ inputs }) };
    return act(this.repo, issue, facts, reconcile(facts), { prData: pr, notify: inputs.notify, stage: "merge", rebase: seen, rebaseLimit: inputs.rebaseLimit, merge }, this.opts);
  }

  /**
   * A conflicting PR's rebase, once the merge pass asked for it (act.mjs "send back"): the worker runs again on the
   * branch, waiting. `"retry"` when its delivery came without the review label (it conflicts again): followMerge's
   * next poll decides again, under the same rules.
   */
  async sendBack(issue, prNumber, lease = null) {
    await lease?.act("work");
    log(`#${issue}: PR #${prNumber} conflicts with its base after other PRs merged; sending it back to the worker to rebase`);
    const r = await this.work(issue, { wait: true, lease });
    // Its rebase paused (an outage, a usage limit): followMerge ends on that pause.
    if (r.exit === "paused") return r;
    if (r.next) return "next";
    if (r.exit !== "delivered") return false;
    return r.unreviewed ? "retry" : true;
  }

  /** The Objective of a PR on a pendulum/<issue> branch; throws for any other PR. */
  async reviewIssueOf(prNumber) {
    const pr = await getPr(this.repo, prNumber, this.opts);
    const issue = Number(/^pendulum\/(\d+)$/.exec(pr.head?.ref || "")?.[1]);
    if (!issue) throw new Error(`PR #${prNumber} is not on a pendulum/<issue> branch`);
    return issue;
  }

  /**
   * Open PRs labelled pendulum:review-trigger whose Objective is routed here and held by no loop: the label is the review trigger,
   * as on Actions. Not a draft PR (a Question or a Block: the reviewer waits for a person) nor a Blocked Objective's.
   * A Question's PR a person marked ready (#339) is one too, as the Action's ready_for_review event makes it: out of
   * draft, its issue still a Question, and without an activation
   * by a person who can push since it was asked (the dispatcher requeues those for work). The review applies the answer;
   * with none since the Question, it is a Question again (review.mjs questionStands). One in `busy` (this loop runs a
   * stage of it, or is about to) is due no review and is not read.
   */
  async pendingReviews(busy = new Set()) {
    // Conditional reads (a 304 for an unchanged page is not counted), every tick: the open PRs, the Questions (only when
    // a PR may be one's), each review's issue, timeline and lease.
    const cached = { ...this.opts, cache: (this.timelines ??= new ReadCache()) };
    const prs = (await rest(`repos/${this.repo.full}/pulls?state=open&per_page=100`, { ...cached, paginate: true }).catch(() => [])) || [];
    // In the listing's order, whatever order the reads end in.
    const due = [];
    const hold = labelTrust(this.repo, cached);
    // Each Objective's reads, kept for this tick's dispatch (tickReads, reusableReads, #911); a few at a time.
    const reads = (this.tickReads = new Map());
    await pooled(reviewable(prs, this.repo.full, busy), RELATION_READS, async ({ pr, at, issue }) => {
      try {
        // The issue as this tick's listing gave it (pausedHere), with its kept comments and timeline while that shows
        // them current (keptReads, #996); else read.
        const listing = this.listing;
        const listed = listing?.issues.get(issue) ?? null;
        const data = listed ?? (await getIssue(this.repo, issue, cached));
        if (!data || data.state !== "open" || !BACKENDS.local.trigger.routes(data, this.baseEnv())) return;
        const given = listed ? await keptGiven(this.repo, this.kept?.get(issue), listed, cached) : {};
        const facts = await readFacts(this.repo, issue, cached, { issue: data, openPr: pr, label: this.objectiveLabel(), holder: this.holder, maxParts: this.maxParts(), ...given });
        if (listed) (this.kept ??= new Map()).set(issue, { ...keptOf(listed, facts.read), checked: listing.at });
        reads.set(issue, { ...facts.read, openPr: pr });
        const decision = reviewAsked(facts);
        if (!decision) return;
        const events = facts.events ?? (await keptTimeline(this.repo, (this.kept ??= new Map()), data, cached, () => timelineOf(this.repo, issue, cached)));
        if (reviewDue({ decision, routed: true, hold: await draftActivationHold(events, issue, this.objectiveLabel(), hold) })) {
          // The listing omits conflicts. With no stage running, a conflicting PR stays with the dispatcher for a
          // send-back or a wait in the merge order. This loop still owes it (`waits`: heldHere). An unread PR waits
          // a tick. `since` is when its review label went on.
          const [now, since] = await Promise.all([getPr(this.repo, pr.number, this.opts).catch(() => null), timelineOf(this.repo, pr.number, cached).then((list) => labeledAtIn(list || [], REVIEW_LABEL), () => null)]);
          const waits = !now ? "GitHub to answer for it" : reviewAsked(facts, now) ? null : now.mergeable_state === "dirty" ? "its rebase" : "the next read of it";
          due[at] = { issue, pr: pr.number, labels: data.labels || [], updatedAt: data.updated_at ?? null, since: since ?? pr.created_at ?? null, waits };
        }
      } catch {
        // A read that failed is no review due: the next tick reads again.
      }
    });
    return due.filter(Boolean);
  }

  /**
   * --wait: follow the PR through the merge queue, then do the bookkeeping the dispatcher does on a merge. The follow's
   * bounds are the repository's own, from the merge queue's check timeout (setup's default when unread), with `hungMs`
   * the bound past which the queue calls a running required check hung (logic.mjs queueHungMs). In the queue, it follows
   * while the entry makes progress (its state, merge_group commit or place changes), and stops once it has not for the
   * check timeout plus `hungMs`; waiting for the queue ahead of it (queue-wait), it follows while that queue changes (the
   * default branch's head or any entry ahead: session.mjs queueState, one read per poll) and stops once it has not for
   * the same bound. Out of the queue (its own checks, or a person's merge with auto_merge off), it stops once it has
   * waited `hungMs`, counted from its start or from when it last saw the PR in the queue, held for a thread a person
   * started (mergeReadyOne "person-threads", #752) included: it merges on the poll after they resolve it, within that bound. With auto_merge off, one read of
   * the PR's queue entry per poll tells whether a person put it in the queue. It logs where the PR is whenever that
   * changes, and its stop line names the bound and what is still pending. Its decision is followSteps'; this makes its reads.
   */
  async followMerge(issue, prNumber, { pollMs = 60_000, lease = null } = {}) {
    const inputs = resolveInputs({ args: { repo: this.repoFull }, env: this.baseEnv() });
    const cache = {};
    // Each poll's reads conditional (#715): an unchanged page answers 304, which the rate limit does not count.
    const reads = { ...this.opts, cache: new ReadCache() };
    return drive(followSteps({ issue, prNumber, pollMs, inputs, now: () => (this.clock ?? Date.now)(), stopping: () => this.stopping }), async (s) => {
      if ("wait" in s) return this.pause(s.wait);
      switch (s.read ?? s.write ?? s.run) {
        case "has-queue":
          return hasMergeQueue(this.repo, this.opts);
        case "queue-timeout":
          return queueTimeoutMin(this.repo, this.opts);
        case "merge":
          // The lease names what runs under it: siblings wait for a merge, and pass a review or a rebase (overlap.mjs).
          await lease?.act("merge");
          return this.mergePass(issue, prNumber, inputs, s, cache);
        // Its edit and comment checks outside a stage that no record carried: this loop's decisions comment.
        case "flush":
          return flushDecisionSpend(this.repo, this.opts, { role: "serve" });
        case "review":
          return this.review(issue, prNumber, { wait: true, lease });
        case "send-back":
          return this.sendBack(issue, prNumber, lease);
        case "entry":
          return mergeQueueEntry(this.repo, prNumber, this.opts);
        case "pr":
        case "pr-quick":
          return getPr(this.repo, prNumber, reads);
        case "queue-heads":
          return mergeQueueHeads(this.repo, s.base, this.opts);
        case "pending-line":
          return this.pendingMergeLine(issue);
        default:
          throw new Error(`no such follow step: ${JSON.stringify(s)}`);
      }
    });
  }

  /**
   * The repository's variables (#284), the layer of its settings over the workflow's: one conditional list call with
   * the local token (an unchanged list costs no rate limit), at the start and with each settings read
   * (refreshSettings). A token without Variables: read (403, 404) is said once, with the fix, and the workflow's values
   * stand until a read gets through; any other failure is said once and keeps the last read. Returns `read`, `refused`,
   * `failed` (the error in `variablesError`) or `none` (no repository or token to read with). A refusal is not asked
   * again for VARIABLES_REFUSED_MS with the same token: it is not kept as a 304 is, so each ask would cost a call (#1020).
   */
  async readVariables({ now = Date.now() } = {}) {
    if (!this.repo || !this.token) return "none";
    if (variablesHeld({ refused: this.variablesRefused, refusedWith: this.variablesRefusedToken, refusedAt: this.variablesRefusedAt, token: this.token, now })) return "refused";
    this.variablesCache ??= new Map();
    let r;
    try {
      r = await repositoryVariables(this.repo, { token: this.token, cache: this.variablesCache });
    } catch (e) {
      if (!this.variablesFailed) log(`the repository's variables could not be read (${String(e?.message || e).slice(0, 160)}); serve keeps the ones it has`);
      this.appVariable = null;
      this.variablesFailed = true;
      this.variablesError = e;
      return "failed";
    }
    return this.takeVariables(r, now);
  }

  /** Apply a variables list or refusal at startup and on every refresh. */
  async takeVariables(r, now) {
    this.variablesFailed = false;
    if (r.refused) {
      if (this.variablesRefused !== r.refused) log(variablesRefusedLine(r.refused));
      this.variablesRefused = r.refused;
      this.variablesRefusedToken = this.token;
      this.variablesRefusedAt = now;
      this.variables = {};
    } else {
      if (this.variablesRefused) log("the local token reads the repository's variables now: they apply over the workflow's settings");
      this.variablesRefused = null;
      this.variables = r.vars;
    }
    await this.keepAppId();
    return r.refused ? "refused" : "read";
  }

  /**
   * The start's read of the repository's variables (#284), which fails closed: a variable may lower a cap, so nothing
   * starts on the workflow's values alone after a failed read. `serve` waits outages out (lib/network.mjs) and tries
   * again, every START_VARIABLES_MS doubling to five minutes, until a read gets through or GitHub says the token may not
   * read them (403, 404: the workflow's values, as readVariables says); a refused token (401) is named every third wait,
 * and one replaced in its source is taken at the next try; `run` and `review` try three times, then stop
   * with nothing started. A read that gets through also names the organization PENDULUM_* variables shared with the
   * repository, which Pendulum does not take (inputs.mjs organizationVariablesLine).
   */
  async startVariables({ serve = false } = {}) {
    if (serve) waitOutages();
    let state = await this.readVariables();
    for (let i = 0; state === "failed"; i += 1) {
      const step = startVariablesStep({ attempt: i, error: this.variablesError, serve, source: tokenSource(this.repoFull), baseMs: this.startVariablesMs });
      if (step.stop) throw new Error(step.stop);
      if (step.line) log(step.line);
      await new Promise((r) => setTimeout(r, step.waitMs));
      // A token replaced in its source meanwhile is the one read with.
      this.token = this.tokenNow() || this.token;
      state = await this.readVariables();
    }
    if (state !== "read") return;
    const org = organizationVariablesLine(await organizationVariableNames(this.repo, { token: this.token }));
    if (org) log(org);
  }

  /**
   * Keep the App id from each list for this loop, its stages and `pendulum report`. With a refused list, try the gh
   * login at startup, while there is no copy and whenever this loop has an App, bounded by APP_ID_READ_MS.
   */
  async keepAppId({ fallback = ghLoginToken } = {}) {
    if (!this.repo || (!this.variables && !this.variablesRefused)) return null;
    const listed = this.variablesRefused ? { refused: this.variablesRefused } : { vars: this.variables };
    try {
      const ms = this.appIdReadMs ?? APP_ID_READ_MS;
      const local = appIdOf(process.env.PENDULUM_LOCAL_APP_ID);
      const r = await learnAppId(this.repo, { listed, token: this.token, fallback: (copy) => !local && copy.id && this.appIdSource ? null : fallback(), read: { noRateWait: true, deadlineAt: Date.now() + ms, signal: AbortSignal.timeout(ms) } });
      this.appVariable = r.id;
      const id = r.id ?? (r.from === "unset" ? "" : local ?? r.copy);
      if (pendulumAppRead() !== id) setPendulumApp(id);
      if (!r.saved && this.appIdSource === r.from && !r.problem) return r;
      this.appIdSource = r.from;
      if (r.saved) log(`saved Pendulum's App id ${r.id} (the repository variable ${r.from === "variable-gh" ? "as the gh login reads it" : "PENDULUM_APP_ID"}) for \`pendulum report\` to ${r.file}`);
      if (r.problem) log(`the local copy of Pendulum's App id for \`pendulum report\`: ${r.problem}`);
      if (r.from === "unset") log(`the repository variable PENDULUM_APP_ID ${appIdWhyText(r)}, so \`pendulum report\` cannot tell Pendulum's App's comments from another App's${r.copy ? ` (it takes the local copy, ${r.copy}, meanwhile)` : ""}; set it once: ${appIdSetLine(this.repoFull)}`);
      if (r.from === "forbidden") log(`the repository variable PENDULUM_APP_ID could not be read (the local token may not read variables, and no gh login could either), so ${r.copy ? `\`pendulum report\` takes the local copy, ${r.copy}, unverified` : "no local copy of Pendulum's App id was saved for `pendulum report`"}; log in with gh, or give the token Variables: read`);
      return r;
    } catch (e) {
      this.appVariable = null;
      await primePendulumApp(this.repo);
      log(`Pendulum's App id was not read (${String(e?.message || e).slice(0, 160)}); \`pendulum report\` reads it itself`);
      return null;
    }
  }

  /**
   * The repository's settings as they are now, read at each serve tick (#276, #284): the default branch's workflow and
   * the repository's variables over it (readVariables). Only HOT_SETTINGS (caps, models and effort, a local stage's setup and install, validation, resume
   * policy, cache TTL, the sandboxes' hosts) apply while serve runs: from that tick, to this loop's limit, the dispatcher's
   * caps and every stage that starts from then on, never to a stage in flight or being set up, and said once, by name,
   * with the layer each comes from when a variable is involved. Every other setting (what a stage may receive, budgets,
   * maintainers, protected paths, the harness) keeps its value from serve's start until serve starts again, said once. The
   * read also brings the workflow's Pendulum pin (followPin).
   */
  /**
   * Serve's own outage bounds as now set (localLimits over baseEnv, each its default when unset): how long an Objective
   * stays paused on one outage before it Blocks (PENDULUM_LOCAL_OUTAGE_HOURS, OUTAGE.blockMs), and the window in which a
   * new outage after a resume is the same one (PENDULUM_LOCAL_WAIT_MINUTES, OUTAGE.stageWaitMs). Taken each tick.
   */
  applyLocalLimits() {
    const { waitMs, outageMs } = localLimits(this.baseEnv());
    OUTAGE.blockMs = outageMs;
    OUTAGE.stageWaitMs = waitMs;
  }

  /** The default branch's workflow as its origin has it now (committedWorkflowNow), for refreshSettings. */
  fetchSettings() {
    return committedWorkflowNow(this.dev, this.settingsBranch, { token: this.token });
  }

  /** Serve's record for `pendulum status` and resume (serveRecordFile): its start's fields, and while settings reads fail, the last good one's time. */
  writeServeRecord() {
    if (!this.serveRecord) return;
    try {
      const { home } = this.machinePlaces();
      mkdirSync(servesDir(home), { recursive: true, mode: 0o700 });
      const file = serveRecordFile(this.dev, home);
      writeFileSync(`${file}.part`, JSON.stringify({ ...this.serveRecord, settingsAt: this.settingsFailed ? (this.settingsReadAt ?? this.serveRecord.since) : null }), { mode: 0o600 });
      renameSync(`${file}.part`, file);
    } catch (e) {
      log(`serve's own record for pendulum status could not be written (${String(e?.message || e).slice(0, 160)})`);
    }
  }

  async refreshSettings() {
    if (!this.settingsBranch) return;
    // Fetched SETTINGS_EVERY_MS after a read that got through, and at the next tick after one that failed (settingsReadStep);
    // each tick between takes what the last read brought.
    if (Date.now() - (this.settingsReadAt ?? 0) >= (this.settingsEveryMs ?? SETTINGS_EVERY_MS)) {
      const read = await this.fetchSettings();
      const step = settingsReadStep({ read, failed: this.settingsFailed ?? null, readAt: this.settingsReadAt ?? this.serveRecord?.since ?? null, branch: this.settingsBranch, now: Date.now() });
      this.settingsFailed = step.failed;
      if (step.line) {
        log(step.line);
        this.writeServeRecord();
      }
      // A failed fetch reads nothing and changes nothing; the variables are read with each read that gets through.
      if (!read.unfetched) {
        Object.assign(this, { settingsReadAt: step.readAt, settingsRead: read, nodeRange: read.nodeRange });
        await this.readVariables();
      }
    }
    const now = this.settingsRead;
    if (!now) return;
    if (now.error) {
      if (now.error !== this.settingsError) log(`${now.error}: serve keeps the settings it has`);
      this.settingsError = now.error;
      return;
    }
    this.settingsError = null;
    this.pins = now.pins;
    // A stage being set up keeps the settings it started with (stage()): the change is taken at a later tick.
    if (this.settingUp > 0) return;
    const layers = settingLayers({ workflow: workflowSettings(now.wf).kept, variables: this.variables || {} });
    const ignored = ignoredLines(layers);
    if (ignored.join("\n") !== (this.ignoredKey ?? "")) {
      for (const line of ignored) log(line);
      this.ignoredKey = ignored.join("\n");
    }
    this.sayLocalEnv();
    const next = layers.values;
    const from = this.from || {};
    const hot = { ...this.wf };
    const hotFrom = { ...from };
    // The models and effort belong to their harness, which waits for a restart: a change of harness holds them too.
    const harnessOf = (wf) => String(wf.PENDULUM_HARNESS || "claude").trim().toLowerCase();
    const live = harnessOf(next) === harnessOf(this.wf) ? HOT_SETTINGS : HOT_SETTINGS.filter((k) => !MODEL_SETTINGS.includes(k));
    for (const k of live) {
      if (next[k] === undefined) {
        delete hot[k];
        delete hotFrom[k];
      } else {
        hot[k] = next[k];
        hotFrom[k] = layers.from[k];
      }
    }
    // A variable on either side of a change: the lead names both layers, and each change the layer it comes from now.
    const lead = (after, layerOf) => {
      const changed = Object.keys({ ...this.wf, ...after }).filter((k) => this.wf[k] !== after[k]);
      const viaVariable = changed.some((k) => from[k] === "variable" || layerOf[k] === "variable");
      return viaVariable ? { text: `the repository's settings (the workflow on origin/${this.settingsBranch} and its variables) changed`, layers: layerOf } : { text: `the workflow's settings on origin/${this.settingsBranch} changed`, layers: null };
    };
    const hotLead = lead(hot, hotFrom);
    const changes = settingsChanges(this.wf, hot, process.env, hotLead.layers);
    // The rest, against what serve started with: said once for each set of differences.
    const heldTo = { ...next, ...Object.fromEntries(live.map((k) => [k, this.wf[k]])) };
    const heldLead = lead(heldTo, layers.from);
    const held = settingsChanges(this.wf, heldTo, process.env, heldLead.layers);
    const heldKey = held.join("\n");
    if (heldKey !== (this.settingsHeld ?? "")) {
      if (held.length) log(`${heldLead.text}; these take effect when serve restarts, and until then serve keeps the values it started with: ${held.join("; ")}`);
      this.settingsHeld = heldKey;
    }
    if (!changes.length) return;
    log(`${hotLead.text}; each stage that starts from now on runs with them, and stages in flight keep theirs: ${changes.join("; ")}`);
    this.wf = hot;
    takeZone(this.wf);
    takeRoute(this.wf);
    this.from = hotFrom;
  }

  /** Hold starts only at startup, until the switch or a failed attempt. A loop restarted by a switch is already running. */
  waitingForFirstPin() {
    return !this.pinSettled && !this.inherited && takingPin(this.repin);
  }

  /**
   * The workflow's Pendulum pin against the Pendulum this serve runs (#276), at each tick. A new release tag or commit
   * SHA there is fetched from Pendulum's own repository (lib/release.mjs); once it is ready, every stage that starts
   * here starts on it (stageRoot, #739), and serve's own process starts again on it (restartOn) at the first tick every
   * stage in flight here (`running`, by Objective) runs in its own process (switchStep, #1125). Those stages run on, each
   * on the release it began on, and the loop started again takes them up (leftHere). While one is being set up or wound
   * up here, no new stage starts, so the switch comes at the next tick that finds none (`this.switchWaits`, which a stage
   * reaching its process wakes). `this.pinWait` says what the switch waits for, for each tick's log line. Only a serve
   * that runs a release follows a pin (a checkout at its own release tag, one serve fetched, or an npm install, whose
   * commit the publish stamped into its package.json): one started from any
   * other checkout, a branch or a change of your own, keeps running what you started, and says the pin differs. Never an
   * older release (pinDecision, releaseCheckout). Said once per pin. Returns true while the switch waits (no new stage
   * starts), else false (or restartOn's answer).
   */
  async followPin(running = [], { once = false } = {}) {
    this.pinWait = null;
    this.switchWaits = false;
    this.pendulum ??= runningPendulum();
    const name = runningName(this.pendulum);
    const d = pinDecision(this.pins, this.pendulum);
    // Remember a failed attempt before replacing it. The clone's pin alone cannot settle startup.
    if ((this.repin && !takingPin(this.repin)) || (!d.follow && this.settingsRead)) this.pinSettled = true;
    const ref = d.follow ? d.ref : null;
    if (this.repin && this.repin.ref !== ref) {
      log(`clockgrove/pendulum@${this.repin.ref} is no longer the workflow's pin: serve stays on ${name}`);
      this.repin = null;
    }
    if (d.same) {
      this.pinNoted = null;
      return false;
    }
    const where = `origin/${this.settingsBranch}`;
    const note = (line) => {
      if (this.pinNoted !== d.ref) log(line);
      this.pinNoted = d.ref;
      return false;
    };
    if (!d.follow) return note(`the workflow on ${where} pins ${d.why}; serve runs no code from it and keeps running ${name}`);
    if (once) return note(`the workflow on ${where} pins clockgrove/pendulum@${ref}; this serve runs ${name}; a serve that keeps running takes the pin, --once does not`);
    if (!this.pendulum.release) return note(`the workflow on ${where} pins clockgrove/pendulum@${ref}; this serve runs ${name} from ${this.pendulum.root}, which is not a release checkout, so it keeps running that: start serve from ${ref} to run it`);
    if (this.repin?.state === "failed" && Date.now() >= this.repin.retryAt) this.repin = null;
    if (!this.repin) {
      log(`the workflow on ${where} pins clockgrove/pendulum@${ref}; this serve runs ${name}. It fetches ${ref} from ${RELEASES_URL} and, once it has it, starts every stage on it and starts again on it itself; a stage in flight runs on to its end on the release it began on`);
      const r = (this.repin = { ref, state: "fetching", since: Date.now() });
      r.fetch = releaseCheckout(ref, { ...this.releaseOpts, running: this.pendulum })
        .then(async (c) => {
          const problem = await startProblem(c.dir);
          if (problem) throw new Error(problem);
          r.checkout = c;
          r.state = "ready";
        })
        .catch((e) => {
          // An older commit than this one, or a SHA not on Pendulum's main: never tried again until the pin changes.
          r.state = e?.code === "older" || e?.code === "refused" ? "refused" : "failed";
          r.retryAt = Date.now() + PIN_RETRY_MS;
          if (this.repin !== r) return;
          if (r.state === "refused") log(`${String(e.message).slice(0, 300)}; serve keeps running ${name}`);
          else log(`clockgrove/pendulum@${ref} could not be taken (${String(e?.message || e).slice(0, 300)}); serve goes on with ${name} and tries again in ${Math.round(PIN_RETRY_MS / 60_000)} minutes`);
        });
    }
    const r = this.repin;
    if (!takingPin(r)) return false;
    const own = [...(this.probeRun ? ["the sandbox probe"] : []), ...(this.probing?.size ? [`${this.probing.size} account probe(s)`] : [])];
    const step = switchStep({ ready: r.state === "ready", running, inStage: this.inStage ?? new Set(), busy: own.length > 0 });
    // An execve would leave the refresh lock held by our pid. Wind down the refresh while stages keep starting.
    if (step === "switch" && this.cacheRun) {
      this.cacheStop.abort();
      return false;
    }
    if (step === "switch") return this.stopping ? false : this.restartOn(r);
    const pinned = `clockgrove/pendulum@${ref} (pinned on ${where}, seen ${whenText(r.since)})`;
    if (step === "none") {
      const hold = this.waitingForFirstPin();
      this.pinWait = hold ? `serve runs ${name} and fetches ${pinned}. No stage starts or resumes until serve switches releases` : `serve fetches ${pinned}; stages start on ${name} meanwhile`;
      return hold;
    }
    // Ready, and a stage here is being set up or wound up, or serve's own work runs: it holds serve's own process, and
    // the picks, resumes and reviews that would start meanwhile.
    const held = running.filter((n) => !this.inStage?.has(n)).map((n) => this.stagesHere?.get(n) ?? { issue: n, stage: "work", since: Date.now() });
    const now = [...(held.length ? [holdersText(held)] : []), ...own].join("; ");
    this.pinWait = `serve runs ${name} and has fetched ${pinned}. No stage starts or resumes until serve can switch after setup, cleanup and probes finish (now ${now})`;
    this.switchWaits = true;
    return true;
  }

  /**
   * Start serve again on the release `r` names, in this same process (process.execve): its pid, its terminal, its front
   * end and its loop's holder (HOLDER_ENV) stay, so the leases this loop holds stay its own. Called only when every stage
   * of this loop runs in its own process (switchStep): those run on, on the release each began on, and the loop started
   * again takes them up (leftHere) and the Objectives it holds paused (pausedHere). The checkout is checked once more
   * first, without git (checkoutProblem: every file's SHA-256 against the manifest taken at its fetch): one changed since
   * is not run, and is fetched afresh later. If the new release fails at its start, it says it switched from here
   * (main). Where the process cannot be replaced, says how to restart instead and goes on with the release it runs.
   * Returns false when it did not restart.
   */
  restartOn(r) {
    const script = join(r.checkout.dir, "plugin", "scripts", "local.mjs");
    if (typeof process.execve !== "function") {
      r.state = "manual";
      log(`this Node (${process.version}) has no process.execve to start serve again in its own process: serve goes on with ${runningName(this.pendulum)}; restart it with ${join(r.checkout.dir, "plugin", "bin", "pendulum")} serve to run clockgrove/pendulum@${r.ref}`);
      return false;
    }
    const problem = checkoutProblem(r.checkout);
    if (problem) {
      r.state = "failed";
      r.retryAt = Date.now() + PIN_RETRY_MS;
      log(`the checkout of clockgrove/pendulum@${r.ref} at ${r.checkout.dir} changed since serve fetched it (${problem}); serve does not run it, goes on with ${runningName(this.pendulum)} and fetches it afresh in ${Math.round(PIN_RETRY_MS / 60_000)} minutes`);
      return false;
    }
    const going = [...(this.inStage?.values() ?? [])].map((s) => `#${s.issue}'s ${s.stage} stage on ${s.release}`);
    log(`serve starts again on clockgrove/pendulum@${r.ref} from ${r.checkout.dir}, in this process; it takes up the Objectives this loop holds paused${going.length ? ` and the stages in flight, which run on in their own processes: ${going.join("; ")}` : ""}`);
    const env = { ...process.env, [HOLDER_ENV]: this.holder, [CHECKED_ENV]: tokenMark(this.repoFull, this.token), [SWITCHED_FROM_ENV]: PLUGIN_ROOT };
    // The new release's skills and agents, from beside its own scripts.
    delete env.PENDULUM_PLUGIN_ROOT;
    try {
      // An execve runs no exit handler: what this process keeps on disk goes first.
      dropTrialStores();
      this.sayReady();
      (this.execve ?? process.execve)(process.execPath, [process.execPath, ...process.execArgv, script, ...process.argv.slice(2)], env);
    } catch (e) {
      r.state = "manual";
      log(`serve could not start again on clockgrove/pendulum@${r.ref} (${String(e?.message || e).slice(0, 200)}): it goes on with ${runningName(this.pendulum)}; restart it with ${join(r.checkout.dir, "plugin", "bin", "pendulum")} serve`);
    }
    return false;
  }

  /**
   * How long a usage limit with no reset passes its account over, by how many in a row: machine.json's guess_hours, this
   * machine's own, else the repository's (the guess_hours setting).
   */
  guessSteps() {
    const machine = machineLimits({ home: this.machinePlaces().home });
    return machine.from.guess === "setting" ? machine.guessMs : resolveInputs({ args: { repo: this.repoFull }, env: this.baseEnv() }).guessMs;
  }

  /** Where this loop reads the machine's budget, slots and load: the user's home, /proc and the cgroup tree, or a test's own. */
  machinePlaces() {
    const home = this.machine?.home ?? homedir();
    return { home, dir: slotsDir(home), proc: this.machine?.proc ?? "/proc", cgroups: this.machine?.cgroups ?? (this.machine?.proc ? null : "/sys/fs/cgroup") };
  }

  /** How many of this loop's stages use the machine now: all in `running` but those that only wait for their checks (noteIdle). */
  workingHere(running) {
    return running.size - [...(this.stagesHere?.values() ?? [])].filter((s) => s.idle).length;
  }

  /** Whether the stage in `usageDir` only waits for its checks (STAGE_IDLE), on its slot for every loop here to read. */
  noteIdle(usageDir, issue) {
    const mine = this.stagesHere?.get(issue);
    if (mine) mine.wait = stageWait(usageDir);
    const idle = existsSync(join(usageDir, STAGE_IDLE));
    if (!mine || !!mine.idle === idle) return;
    mine.idle = idle;
    mine.slot.assign({ idle });
    // A start this loop has no slot for can have this one.
    if (idle && this.noRoom?.length) this.wake?.();
  }

  /**
   * The machine's room for this loop's new starts now (lib/machine.mjs machineRoom), with its cap: PENDULUM_LOCAL_MAX_CONCURRENT,
   * else the machine's budget, and its saturation limits (machineLimits). A budget or limit that cannot be used is said once.
   * Its pace of starts (cpuRoom), one per CPU reading, is from the snapshots every loop here leaves (cpuWindow); `fits`
   * asks it again of the slots held at each take (slotFor). `opens`: when that pace alone leaves no room, the moment it
   * next admits a start (paceOpens), else null. `waiting`: the starts other loops have no place for (urgentElsewhere).
   */
  machineBox(running, stage = "work", urgent = false) {
    const { home, dir, proc, cgroups } = this.machinePlaces();
    const budget = machineBudget({ home });
    if (budget.problem && budget.problem !== this.saidBudget) log(`machine budget: ${budget.problem}; using ${budget.stages}, from this machine's size`);
    this.saidBudget = budget.problem;
    const limits = machineLimits({ home, budget });
    const problems = limits.problems.filter((p) => p !== budget.problem).join("; ");
    if (problems && problems !== this.saidLimits) log(`machine limits: ${problems}; Pendulum's defaults stand for those`);
    this.saidLimits = problems;
    // The local cap is for Objectives. A refresh still consumes a machine slot and the loop's memory.
    const cap = stage === "refresh" ? budget.stages : loopCap(process.env.PENDULUM_LOCAL_MAX_CONCURRENT ?? this.wf.PENDULUM_LOCAL_MAX_CONCURRENT, budget.stages);
    let holders = [];
    try {
      holders = working(slotHolders(dir));
    } catch (e) {
      this.slotTrouble(e);
    }
    // What a memory group at a limit of its own waits for is its own, not the machine's.
    const groups = cgroups ? groupPressure({ root: proc, cgroups, looks: this.memoryLooks }) : null;
    this.memoryLooks = groups?.looks;
    const pressure = readPressure({ root: proc, groups });
    const win = cpuWindow({ home, root: proc, cpus: pressure.cpus });
    const { stageBytes: limit, memAvailable: keep } = limits.pressure;
    const unlimited = cgroups && scopeProblem(limit);
    if (unlimited && unlimited !== this.saidUnlimited) log(`stage memory: stages have no limit of their own (${unlimited}); pendulum doctor --local says what helps`);
    this.saidUnlimited = unlimited;
    if (unlimited) {
      const left = groupMemory({ root: proc, cgroups });
      if (left !== null) pressure.memAvailable = Math.min(pressure.memAvailable ?? Infinity, left);
    }
    const memory = { available: pressure.memAvailable, keep, limit };
    const use = win && stage ? stageUse(home, budget.stages) : null;
    const cache = this.cacheSlot && holders.find((h) => h.file === this.cacheSlot.file);
    // Only one writer can claim a refresh. Even an earlier notice must leave no turn while it runs.
    const writer = holders.some((h) => h.stage === "refresh");
    // A hypothetical release returns slots. Only a new reading can show more free memory.
    const read = (without) => {
      const empty = without === "all";
      const slots = empty ? [] : without ? holders.filter((h) => h !== cache) : holders;
      const extra = this.cacheSlot && !without ? 1 : 0;
      const active = empty ? 0 : running + extra;
      const next = { repo: this.repoFull, stage: empty ? "refresh" : stage };
      const cpu = win && stage ? cpuRoom(win.cpu, slots.length, takenSince(slots, win.cpu.from, win.cpu.at - win.cpu.from), { use, next, cpus: pressure.cpus, holders: slots, memory }) : null;
      // A refresh counts for an empty loop's exception, but never against its Objective cap.
      const room = machineRoom({ running: active, cap: cap + extra, budget: budget.stages, held: slots.length, pressure, limits: limits.pressure, cpu, urgent, stage: next.stage });
      if (empty) return room;
      const waiting = urgentElsewhere({ dir, repo: this.repoFull });
      return { ...room, waiting: writer ? waiting.filter((w) => w.stage !== "refresh") : waiting };
    };
    const room = read();
    const { cpu } = room;
    if (win) saveCpu(home, win.shots, cpu, win.cpu);
    return { ...room, stage, cap, from: budget.from, file: budget.file, dir, fits: cpuFits(cpu, win?.cpu.from), withoutCache: () => read("cache"), emptyRefresh: writer ? null : () => read("all"), opens: room.limit && room.room === 0 && !cpu.full ? paceOpens(win.shots, holders) : null };
  }

  /** The last dispatch's rank, raised by the Objective's current priority. */
  startRank(n, issue = this.listing?.issues.get(n) ?? {}) {
    const rank = this.ranks?.get(n);
    return { ...rank, priority: Math.min(priorityOf(issue), rank?.priority ?? Infinity) };
  }

  /** A paused Objective gets one turn, even when its review is also due. */
  dueStages(paused, pending) {
    const reviews = new Map(pending.filter((r) => !r.waits).map((r) => [r.issue, r]));
    const due = new Map();
    for (const issue of paused) {
      const stage = reviews.has(issue) ? "review" : this.offline?.get(issue)?.stage ?? this.listing?.leases?.get(issue)?.action;
      due.set(issue, { issue, kind: "resume", stage, ...this.startRank(issue) });
    }
    for (const [issue, r] of reviews) if (!due.has(issue)) due.set(issue, { ...r, kind: "review", ...this.startRank(issue, r) });
    return due;
  }

  /** A resume under its own live lease can renew in place. Every other new start needs a comment. */
  needsComment({ kind, issue }) {
    const lease = kind === "resume" && this.listing?.leases?.get(issue);
    return !(lease?.expires > githubNow() && ownLease(lease, this.stageOf(issue)));
  }

  /** Only starts that can go now compete for the machine. Paused stages already have an account. */
  ableStarts(stages) {
    const hold = commentHold(this.token);
    return stages.filter((x) => !(hold && this.needsComment(x)) && (x.kind === "resume" || !this.limitHold(x.labels, x.issue, x.updatedAt ?? null)));
  }

  /**
   * Keep a turn only while work is ready under this loop's own limits. Refresh the notice on quiet rounds too,
   * without changing its last start while a long dispatch runs.
   */
  sayReady(stages = [], slots = null, tickMs) {
    const able = this.stopping ? [] : stageOrder(this.ableStarts(stages));
    const urgent = urgentOf(able);
    // Announce the refresh at its own price, even at the Objective cap.
    const ordinary = able.length ? slots.look(startKind(able[0])) : null;
    const refresh = !urgent.length && slots?.turn?.(ordinary);
    const box = refresh || ordinary;
    const ready = refresh ? 1 : Math.min(able.length, box?.capLeft ?? able.length);
    const kinds = refresh ? ["refresh"] : able.slice(0, ready).map(startKind);
    this.writeUrgent({ stages: kinds, issues: urgent.slice(0, ready).map((x) => x.issue), ready }, tickMs);
    return able;
  }

  /** The waiting starts and the P0s among them, for the other loops (machine.mjs noteUrgent). */
  writeUrgent(said, tickMs = RESUME_POLL_MS) {
    // Taking some places during dispatch updates the count without extending the turn.
    this.urgentSaid = { ...said, until: said.until ?? Date.now() + tickMs };
    try {
      noteUrgent({ dir: this.machinePlaces().dir, repo: this.repoFull, last: this.lastStart, ...this.urgentSaid });
    } catch (e) {
      this.slotTrouble(e);
    }
  }

  /** Starts that got slots no longer wait. At the cap the loop leaves no turn behind. */
  tookPlaces(count, urgent, box) {
    if (!count) return;
    this.lastStart = Date.now();
    const said = this.urgentSaid;
    if (!said?.ready) return;
    const ready = Math.max(0, Math.min(said.ready, box.capLeft) - count);
    const issues = said.issues.filter((n) => !urgent.some((x) => x.issue === n)).slice(0, ready);
    this.writeUrgent({ ...said, ready, issues, stages: said.stages.slice(count) });
  }

  /** A tick's starts held only for a place, from both the dispatcher and the loop's reviews and resumes. */
  readyLeft({ waitLine, due, deadlines = [] }) {
    if (deadlines.some((d) => d.kind === "rate-limit")) return [];
    const picks = waitLine ? [] : this.noRoom.map((x) => ({ ...x, labels: this.listing?.issues.get(x.issue)?.labels ?? [], updatedAt: this.listing?.issues.get(x.issue)?.updated_at }));
    return [...picks, ...due];
  }

  /** What the tick's line says for the work, resumes and reviews that did not start. */
  startWaits({ result, unstarted, due, slots, holdAll }) {
    const content = commentHold(this.token);
    const slotWait = !content && unstarted.length && (slots.left([...this.noRoom, ...this.ableStarts([...due.values()])], "review") && this.noRoom.length ? `the start of #${this.noRoom[0].issue}, which goes first` : `a slot: ${startsHeld(slots.box())}`);
    const waits = heldLines(unstarted.map((r) => ({ number: r.pr, reason: r.waits || holdAll || content?.reason || this.limitHold(r.labels, r.issue, r.updatedAt ?? null) || slotWait })));
    const resumes = content ? [...due.values()].filter((x) => x.kind === "resume" && this.needsComment(x)).map((x) => ({ number: x.issue, reason: content.reason })) : [];
    const work = (result.held ?? []).filter((s) => !(content && due.has(s.number)));
    const held = heldLines([...work, ...resumes]);
    const said = [result.reason, ...held.map((h) => h.why), ...(waits.some((w) => w.why === slotWait) ? [startsHeld(slots.box())] : [])];
    const room = slots.box();
    const hold = !content && room.why && !said.includes(startsHeld(room)) && !said.includes(room.why) ? `; holding new starts: ${room.why}` : "";
    return { contentUntil: content?.until ?? result.contentUntil ?? Infinity, held, waits, said, hold };
  }

  /** On a new release (restartOn), discard this process's old slots and turn. */
  clearOwnPlaces() {
    this.sayReady();
    try {
      freeOwnSlots(this.machinePlaces().dir);
    } catch (e) {
      this.slotTrouble(e);
    }
  }

  /** A slot directory this loop cannot use: said once per cause; its stages then start uncounted, as the room allows. */
  slotTrouble(e) {
    const why = String(e?.code || e?.message || e).slice(0, 160);
    if (why !== this.saidSlots) log(`machine slots: ${this.machinePlaces().dir} cannot be used (${why}); this loop's stages run without a slot there`);
    this.saidSlots = why;
    return { assign() {}, release() {} };
  }

  /** One slot of the machine's budget, held while a stage runs; a slot directory that cannot be used gives a slot of none. */
  slotFor(box, must, holder) {
    try {
      return takeSlot({ dir: box.dir, budget: box.budget, force: must || box.force, fits: must ? null : box.fits, holder: { repo: this.repoFull, ...holder } });
    } catch (e) {
      return this.slotTrouble(e);
    }
  }

  /** A refresh competes for an ordinary place from the first take of a busy tick. */
  async tickSlots(running, refresh) {
    if (refresh) await this.planCache();
    return this.takeSlots(this.machineBox(this.workingHere(running), null), running);
  }

  /**
   * Reserve in priority order against a fresh reading at each take. A dispatch can take minutes.
   * Marked picks keep their work slots. Other reservations go to the next take or are released.
   * Stages already running keep their original start time for the CPU reading.
   */
  takeSlots(box, running) {
    let now = box;
    const held = [];
    const exceptions = new Set();
    const busy = () => this.workingHere(running) + held.length;
    const look = (stage, urgent = false) => {
      const read = this.machineBox(busy(), stage, urgent);
      if (stage !== "refresh") now = read;
      return read;
    };
    // Held slots no start is promised (reclaim): a take hands these out before it takes new ones.
    let unclaimed = 0;
    const turn = (room) => {
      const plan = this.cachePlan();
      if (!this.cacheTurn(plan)) return null;
      const read = room ?? look("refresh");
      if (!read.emptyRefresh) return null;
      const empty = read.emptyRefresh();
      if (empty.room) return empty;
      if (this.cacheSaid !== plan.sha) log(`validation cache: refresh of ${plan.sha} takes no turn, only spare room, for now (${empty.why})`);
      this.cacheSaid = plan.sha;
      return null;
    };
    const refreshAhead = (room) => room.waiting?.find((w) => w.stage === "refresh")?.repo ?? (turn(room) ? this.repoFull : null);
    const available = (stage, urgent) => {
      const room = look(stage, !!urgent);
      const refresh = !urgent && refreshAhead(room);
      if (refresh) {
        now = { ...room, force: false, limit: null, leaves: true, why: `waiting for the validation cache refresh of ${refresh}` };
        return 0;
      }
      const { open, leaves } = placesBeside(room, urgent, this.lastStart, unclaimed);
      if (leaves) now = { ...now, force: false, limit: null, leaves: true, why: `the next place on this machine is left to ${leaves.map((x) => x.issue === null ? x.repo : `${x.repo}#${x.issue} (P0)`).join(", ")}` };
      return open;
    };
    const left = (order = [], stage = startKind(order[0])) => available(stage, urgentOf(order).length);
    // `must`: slots for stages that run already (taken up after a switch), taken whatever the room and the budget.
    const take = (n, { force: must = false, urgent = [], stage = "work", collect } = {}) => {
      if (!n) return 0;
      if (must) look(collect ? null : stage);
      // A refused P0 cannot pass its CPU exception on to ordinary work.
      else if (unclaimed) {
        const room = look(stage, !!urgent.length);
        const refresh = !urgent.length && refreshAhead(room);
        if (refresh || held.slice(-unclaimed).some((s) => s.besideCpu && !urgent.length)) spare(held.length - unclaimed);
      }
      if (!must && n > unclaimed) this.refreshCache(look, n - unclaimed, Math.max(0, urgent.length - unclaimed), stage);
      const may = must ? n : Math.min(n, available(stage, urgent.length));
      let got = must ? 0 : Math.min(may, unclaimed);
      unclaimed -= got;
      const read = now;
      while (got < may) {
        const slot = this.slotFor(now, must, { stage });
        if (!slot) {
          // Another loop took it since the look: what holds the rest is read again.
          available(stage, Math.max(0, urgent.length - got));
          break;
        }
        got += 1;
        held.push({ ...slot, stage, besideCpu: read.cpuOnly && got <= urgent.length });
      }
      if (!must) this.tookPlaces(got, urgent.slice(0, got), read);
      return got;
    };
    // Claim P0s before offering an earned refresh a turn, even within one kind of stage.
    const reserve = (order) => {
      let got = 0;
      while (got < order.length) {
        const stage = startKind(order[got]);
        const urgent = order[got].priority === 0;
        let end = got + 1;
        while (end < order.length && startKind(order[end]) === stage && (order[end].priority === 0) === urgent) end++;
        got += take(end - got, { stage, urgent: urgent ? order.slice(got, end) : [] });
        if (got < end) break;
      }
      return order.slice(0, got);
    };
    const start = (n, stage, task, pr = null, more = {}, since = null) => {
      // One stage per Objective here, whatever path starts it (#1352): a second start finds the first in `running` and
      // does nothing; the slot taken for it goes to the next take.
      if (running.has(n)) {
        if (held.length > unclaimed) unclaimed += 1;
        log(`#${n}: its ${this.stagesHere?.has(n) ? flightName(this.stagesHere.get(n)) : "stage"} runs here; no ${stage} start beside it`);
        return;
      }
      // A start without a slot taken for it would be a bug in the counts above: it then holds none rather than fail.
      const at = held.findIndex((s) => s.stage === stage);
      const slot = (at < 0 ? held.shift() : held.splice(at, 1)[0]) ?? { assign() {}, release() {} };
      if (slot.besideCpu) exceptions.add(besideCpu(n));
      slot.assign({ issue: n, stage, cap: now.cap, ...(Number.isFinite(since) ? { since: new Date(since).toISOString() } : {}) });
      // What each stage in flight is (`more`: a send-back's rebase, flightName) and since when, for a switch it holds
      // (followPin) and the tick line.
      const stages = (this.stagesHere ??= new Map());
      const mine = { issue: n, stage, since: Date.now(), pr, slot, ...more };
      stages.set(n, mine);
      running.set(
        n,
        task().finally(() => {
          running.delete(n);
          if (stages.get(n) === mine) stages.delete(n);
          slot.release();
        }),
      );
    };
    const spare = (keep = 0) => {
      unclaimed = 0;
      for (const slot of held.splice(keep)) slot.release();
    };
    // The slots held beyond the `promised` starts still to come go to the next take: those of a dispatch that threw
    // (serve's tick, run again on a 401 GitHub took back), and those a finished one took and did not use.
    const reclaim = (promised = 0) => {
      // Marked dispatcher picks always run work, even when a review took its slot first.
      held.sort((a, b) => Number(b.stage === "work") - Number(a.stage === "work"));
      unclaimed = Math.max(0, held.length - promised);
    };
    // Weigh the picks again with the stages due here after each refusal. Only marked starts keep their slots.
    const picks = (stages, started, due, waitLine) => {
      reclaim(started.size);
      const order = stageOrder([...this.ableStarts([...due.values()]), ...(waitLine ? [] : stages)]);
      const places = reserve(order);
      const got = places.filter((x) => !due.has(x.issue)).length;
      const release = (marked) => {
        reclaim(marked);
        spare(marked + this.ableStarts([...due.values()]).length);
      };
      return { got, why: waitLine || startsHeld(now), release };
    };
    const opens = (order = []) => this.machineBox(busy(), order.length ? startKind(order[0]) : now.stage, !!urgentOf(order).length).opens;
    const notes = (picks) => [...exceptions, ...picks.flatMap((n, i) => held[i]?.besideCpu ? [besideCpu(n)] : [])];
    return { take, reserve, picks, left, look, turn, box: () => now, start, spare, reclaim, opens, notes };
  }

  /** Share one sampler. A refresh has no Objective to pause, resume or hand off. */
  trackUse(rec) {
    if (rec.stage !== "refresh") (this.inStage ??= new Map()).set(rec.issue, rec);
    if (this.measuring) return;
    this.measureStages();
    this.measuring = setInterval(() => this.measureStages(), CPU_WINDOW_MS);
    this.measuring.unref();
  }

  endUse(rec) {
    if (rec.stage !== "refresh") this.inStage.delete(rec.issue);
    const all = this.took?.stages.get(rec);
    if (all) addUse(this.machinePlaces().home, { ...all, repo: this.repoFull, stage: rec.stage });
    this.took?.stages.delete(rec);
    if (this.inStage?.size || this.cacheSlot) return;
    clearInterval(this.measuring);
    this.measuring = null;
    this.took = null;
  }

  /** Publish this minute's use in the slot and keep the whole stage for endUse. */
  measureStages() {
    const now = (this.clock ?? Date.now)();
    const { proc } = this.machinePlaces();
    const stages = [...(this.inStage?.values() ?? [])].filter((r) => Number(r.pid) > 0)
      .map((rec) => ({ rec, host: Number(rec.pid), slot: this.stagesHere?.get(rec.issue)?.slot }));
    if (this.cacheSlot) stages.push({ rec: this.cacheSlot, host: this.cacheSlot.pids, slot: this.cacheSlot });
    const look = treeUse(stages.map((s) => s.host), { root: proc, now });
    const takes = stageTakes(this.took?.look, look, cpus().length);
    const measured = this.took?.stages ?? new Map();
    for (const { rec, host, slot } of stages) {
      const take = takes.get(host);
      // The lesser of its last two minutes: a CPU reading covers another minute than this one, and what a stage no longer takes would hide other work's.
      if (!take || rec.pids?.length === 0) continue;
      slot?.assign({ use: { ...take, threads: Math.min(take.threads, this.took.takes.get(host)?.threads ?? take.threads), at: now } });
      measured.set(rec, tally(measured.get(rec), take));
    }
    this.took = { look, takes, stages: measured };
  }

  /**
   * serve's look at memory (lib/machine.mjs readStall), every STALL.everyMs: a stall that lasted pauses the newest stage
   * running here (stageToPause), so the others get on; its only stage is never paused, and the tick line says what holds
   * it (`stalled`). One at a time: while a stage here is ending, stopped or paused, or another loop on this machine
   * pauses one, the count starts over. Reads one small file, and the machine's slots only once a stall has lasted.
   */
  watchMemory() {
    // One that only waits for its checks holds next to no memory, and pausing it frees none.
    const stages = [...(this.inStage?.values() ?? [])].filter((r) => !this.stagesHere?.get(r.issue)?.idle);
    const now = (this.clock ?? Date.now)();
    const stall = (stages.length || this.cacheRun) && !this.stopping ? readStall({ root: this.machinePlaces().proc, scoped: stages.some((r) => r.scopeBytes) }) : null;
    const { since, held } = stallStep({ stall, since: this.stallSince, ending: this.cacheStop?.signal.aborted || stages.some((r) => r.stopped), now });
    this.stallSince = since;
    const was = this.stalled;
    this.stalled = null;
    if (!held) return;
    if (this.cacheRun) {
      this.cacheStop.abort();
      this.stallSince = null;
      return;
    }
    const why = stallText(stall, since, now);
    const rec = stageToPause(stages);
    if (rec) {
      this.pauseNewest(rec, stages.filter((r) => r !== rec), why);
      this.stallSince = null;
      return;
    }
    this.stalled = { issue: stages[0].issue, stage: stages[0].stage, why };
    if (!was) log(this.memoryLine());
  }

  /**
   * Pause the stage `rec` for memory, `beside` the stages it stalled with: told through its host (PAUSE_SIGNAL), it ends
   * its passes and commands and writes its end `paused` (stop.mjs stagePause), its branch, PR, session and checkout kept.
   * Its slot says so first (`pausing`), counted before and again after, as takeSlot counts: of loops pausing at once
   * each may let go, and then none pauses until the stall has lasted again.
   */
  pauseNewest(rec, beside, why) {
    const stage = [...(this.children ?? [])].find((c) => c.issue === rec.issue);
    if (!stage) return;
    const { dir } = this.machinePlaces();
    const slot = this.stagesHere?.get(rec.issue)?.slot;
    const elsewhere = () => slotHolders(dir, { reap: false }).some((h) => h.pausing && h.file !== slot?.file);
    try {
      if (elsewhere()) return;
      slot?.assign({ pausing: true });
      if (elsewhere()) return void slot?.assign({ pausing: false });
    } catch (e) {
      this.slotTrouble(e);
    }
    rec.paused = { why, beside: beside.map(({ issue, stage: name, started }) => ({ issue, stage: name, started })) };
    log(`#${rec.issue}: pausing its ${rec.stage} stage, the newest of ${beside.length + 1} here: ${why}; it goes on by itself after the end of ${stagesText(rec.paused.beside)}`);
    stage.kill(PAUSE_SIGNAL);
  }

  /**
   * A stage pauseNewest paused: its Objective is kept in this loop's memory, its lease kept, never Blocked and counted
   * against no limit; pausedHere resumes it (pausedDue). The memory is this loop's, whose stages those are: after a
   * restart the Objective resumes as any paused one, by the machine's room alone.
   */
  memoryPaused(issue, result) {
    (this.offline ??= new Map()).set(issue, { since: (this.clock ?? Date.now)(), stage: result.stage || "work", origin: null, host: "this machine's memory", code: "memory pressure", memory: result.memory });
    this.lapsed?.delete(issue);
    log(`#${issue}: the ${result.stage || "work"} stage paused: ${result.memory.why}; the lease stays and this loop resumes it`);
  }

  /** The stages an Objective paused for memory (`off`) stalled with that still run here. */
  stillBeside(off) {
    return off.memory.beside.filter((b) => this.inStage?.get(b.issue)?.started === b.started && !this.stagesHere?.get(b.issue)?.idle);
  }

  /** What the review of an Objective paused for memory waits for while the stages it stalled with run, or null. */
  besideText(issue) {
    const off = this.offline?.get(issue);
    const beside = off?.memory ? this.stillBeside(off) : [];
    return beside.length ? `the end of ${stagesText(beside)}, which it stalled the memory with` : null;
  }

  /** What memory holds here, for the tick line: each Objective paused for it and what it waits for, and a lone stage it stalls. "" for nothing. */
  memoryLine() {
    const paused = [...(this.offline ?? [])].filter(([n, off]) => off.memory && !this.stagesHere?.has(n));
    const lines = paused.map(([n, off]) => `#${n} is paused until ${this.stillBeside(off).length ? `the end of ${stagesText(this.stillBeside(off))}` : "a stage may start here"} (${off.memory.why})`);
    if (this.stalled) lines.push(`${stagesText([this.stalled])} is stalled and the only one running here, so it is not paused (${this.stalled.why})`);
    return lines.join("; ");
  }

  /** A named run or review holds only its own stage. Take its slot even when the machine would hold a serve start. */
  holdSlot(holder) {
    const box = this.machineBox(0, holder.stage);
    if (box.why) log(`#${holder.issue}: ${box.why}`);
    return this.slotFor(box, true, holder);
  }

  /**
   * The dispatcher's own rules (caps, order, blocking, send-backs, Done), every interval; picks run here, as many as the
   * machine's room allows (machineBox), each holding one slot of the machine's budget while it runs.
   */
  /**
   * The probe's inputs now (lib/probe.mjs probeInputs): the default branch's lockfiles in this clone, the install,
   * validation, setup, hosts and worker-secrets settings as a stage gets them, and the hosts its sandbox allows.
   */
  probeInputsNow() {
    const env = this.baseEnv();
    const branch = this.settingsBranch ? `refs/remotes/origin/${this.settingsBranch}` : "HEAD";
    const read = (ref) => String(spawnSync("git", ["-C", this.dev, "rev-parse", "-q", "--verify", `${ref}^{commit}`], { encoding: "utf8", timeout: 30_000 }).stdout || "").trim();
    const rev = read(branch) || read("HEAD");
    if (!rev) throw new Error(`no commit of ${this.dev} to probe`);
    return { rev, ...probeInputs({ lockfiles: branchLockfiles(this.dev, rev), settings: env, hosts: this.domains(), secrets: secretPresence(input("worker_secrets", { env }) || "", onlyNames(process.env, this.localEnv().allowed)) }) };
  }

  /** The same sandbox and package manager for both kinds of default-branch run. */
  async baseSandbox(ws, clone, stageTmp, script = null) {
    const issue = basename(ws);
    pinGitDir(clone, gitPinFile(ws));
    const usageDir = usageDirOf(ws);
    mkdirSync(usageDir, { recursive: true });
    const env = this.stageEnv(issue, usageDir, clone, stageTmp, script);
    const gitEnv = scrubbedEnv(env);
    await prepareClone(clone, [env.pnpm_config_store_dir, env.BUN_INSTALL_CACHE_DIR], (inner) => exec(...BACKENDS.local.sandbox.git(inner, gitEnv), { env: gitEnv }), { fresh: true });
    await this.layPackageManager(issue, clone, env.COREPACK_HOME);
    return env;
  }

  /** No harness, worker secrets, Objective package seed or prior base-run verdict enters a refresh. */
  async validateResults(ws, clone, signal) {
    const tmp = stageTemp("probe-");
    try {
      const env = { ...(await this.baseSandbox(ws, clone, tmp)), CI: "true" };
      const inputs = resolveInputs({ args: { repo: this.repoFull }, env });
      const deadlineAt = stageDeadline(Date.now(), inputs.timeoutMinutes);
      signal = AbortSignal.any([signal, AbortSignal.timeout(remainingMs(deadlineAt))]);
      const options = () => {
        signal.throwIfAborted();
        const timeoutMs = remainingMs(deadlineAt);
        if (!timeoutMs) throw new Error("validation deadline reached");
        return { env, timeoutMs, signal, quiet: true, background: true };
      };
      if (inputs.setup) {
        const setup = await throughOutages("setup", () => sandboxSh(clone, inputs.setup, { ...options(), echo: false }), { deadlineAt, signal });
        if (!setup.ok) throw new Error("setup failed");
        Object.assign(env, runnerFileEnv(env));
      }
      const install = installCommand(clone, inputs.install);
      if (install && !(await installDeps(clone, install, { ...options(), tools: installTools(clone, inputs.install) })).ok) throw new Error("install failed");
      const run = await runValidation(clone, inputs.validationRun, options());
      return signal.aborted ? null : run;
    } finally {
      dropOwned(tmp);
    }
  }

  /** Read the fetched head once per settings read, before the tick starts handing out places. */
  async planCache() {
    const read = this.settingsRead;
    if (!read || read === this.cacheRead || this.settingUp || this.settingsFailed) return;
    this.cacheRead = read;
    this.cachePending = null;
    if (read.error) return;
    try {
      const cache = this.results();
      if (!cache) return;
      const env = { ...this.wf, ...localStageCommands(this.wf, process.env) };
      if (!resolveInputs({ args: { repo: this.repoFull }, env }).validationRun.length) return;
      this.cachePending = { cache, sha: await resultHead(this.dev, this.settingsBranch) };
    } catch (e) {
      log(`validation cache: refresh skipped (${e.message})`);
    }
  }

  cachePlan() {
    if (this.probeRun || this.stopping || this.settingsFailed || this.cacheRead !== this.settingsRead || takingPin(this.repin)) return null;
    return this.cachePending;
  }

  /** Keep the next ordinary start only for a generation still due. The writer checks it again under the lock. */
  cacheTurn(plan = this.cachePlan()) {
    const uses = this.cacheUses;
    if (!plan || this.cacheSlot || uses?.key !== plan.cache.key || uses.count < REFRESH_AFTER) return false;
    try {
      return uses.id === refreshSource(plan.cache, plan.sha);
    } catch {
      // An unreadable store cannot hold starts. A spare refresh reports the failure.
      return false;
    }
  }

  /** Before ordinary starts, and again at rest. Claim synchronously under the writer lock, then run in the background. */
  refreshCache(look, waiting = 0, urgent = 0, stage = "work") {
    const blocks = () => cacheBlocks(look(stage, !!urgent), waiting, urgent, this.cacheOrdinary, this.lastStart);
    if (this.cacheRun) {
      if (this.cacheSlot && blocks()) this.cacheStop.abort();
      return;
    }
    const plan = this.cachePlan();
    if (!plan || urgent) return;
    const { cache, sha } = plan;
    const uses = this.cacheUses;
    const earned = this.cacheTurn(plan);
    if (waiting && !earned) return;
    const box = look("refresh");
    if (!box.room || box.waiting.some((w) => w.issue !== null)) return;
    const busy = waiting || box.waiting.length;
    if (busy && !earned) return;
    const pids = [];
    const admit = (id) => {
      // A publication here or elsewhere starts a new count, even if the old copy had already earned a turn.
      this.cacheOrdinary = earned && uses.id === id;
      if (earned && !this.cacheOrdinary) this.cacheUses = null;
      if (busy && !this.cacheOrdinary) return false;
      const slot = takeSlot({ dir: box.dir, budget: box.budget, fits: box.fits, holder: { repo: this.repoFull, stage: "refresh" } });
      if (!slot) return false;
      this.cacheSlot = { ...slot, stage: "refresh", pids };
      // Recheck beside the actual claim, before recording an attempt or delaying a waiting start.
      if (busy && blocks()) {
        slot.release();
        this.cacheSlot = null;
        return false;
      }
      this.lastStart = Date.now();
      if (this.urgentSaid?.stages[0] === "refresh") this.sayReady();
      this.trackUse(this.cacheSlot);
      return true;
    };
    const { signal } = (this.cacheStop = new AbortController());
    this.cacheRun = withChildPids(pids, () => refreshResults(cache, { dev: this.dev, sha, validate: this.validateResults.bind(this), signal, admit }))
      .catch((e) => {
        if (!signal.aborted) log(`validation cache: refresh skipped (${e.message})`);
        return true;
      })
      .then((checked) => {
        if (checked && plan === this.cachePending) this.cachePending = null;
      })
      .finally(() => {
        this.cacheRun = this.cacheStop = null;
        if (this.cacheSlot) {
          const slot = this.cacheSlot;
          this.cacheSlot = null;
          this.endUse(slot);
          slot.release();
          this.wake?.();
        }
      });
  }

  /**
   * The sandbox probe (#805): the repository's setup (local mode's), install and validation commands, each run once on a
   * fresh clone of the default branch in the sandbox a work stage gets, with what the work stage runs them with: its
   * settings (stageEnv, prepareClone), the worker's shell secrets (openWorkerSecrets, packShellSecrets, as the harness's
   * own runs of the commands hold them), setup through the outage wait with what it wrote to GITHUB_PATH and GITHUB_ENV
   * after it (runnerFileEnv), install through installDeps (its repair and outage wait), and the stage's wall clock and
   * hang check. Each command runs through srt's library so the hosts its proxy refused are read (lib/probe-srt.mjs).
   * Every run has a directory of its own under .pendulum (doctor's and serve's never touch each other's). Each gap gets
   * the setting that fixes it (lib/probe.mjs gapFixes); `hold` says whether one is a sandbox gap. A launcher that cannot
   * run is the probe's own error (`error`), never a gap. The result is kept as this clone's probe record, which serve's
   * hold reads (probeGate), and returned.
   */
  async sandboxProbe() {
    const now = this.probeInputsNow();
    const root = pendulumDir(this.dev);
    const ws = await mkdtemp(join(root, "probe-"));
    const issue = basename(ws);
    writeFileSync(join(ws, PROBE_OWNER), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    // Folders a crashed run left (its process gone, or older than a stage's wall clock), never another live run's.
    const maxAgeMs = Math.max(5, Number(resolveInputs({ args: { repo: this.repoFull }, env: this.baseEnv() }).timeoutMinutes) || 300) * 60_000;
    for (const n of staleProbeDirs(root, { current: issue, maxAgeMs })) await rm(join(root, n), { recursive: true, force: true });
    const clone = join(ws, "repo");
    const stageTmp = stageTemp("probe-");
    const commands = [];
    let relay = null;
    try {
      // A copy of the default branch's commit from this clone (no network, no token): no object shared with it.
      await defaultClone(this.dev, clone, now.rev);
      const usageDir = usageDirOf(ws);
      const env = await this.baseSandbox(ws, clone, stageTmp, "worker.mjs");
      // The worker secrets' values as serve hands a work stage them, opened as the worker opens them.
      const values = localSecretValues(input("worker_secrets", { env }), process.env, this.localEnv().allowed);
      holdSecrets([...parseSecretValues(values).values()]);
      const inputs = resolveInputs({ args: { repo: this.repoFull }, env: values ? { ...env, PENDULUM_INPUT_WORKER_SECRET_VALUES: values } : env });
      // An opted-in Vercel AI Gateway or OpenRouter key stays in this process behind the relay, opened with the stage's cap; the shell gets
      // its token (lib/worker-relay.mjs). A relay that cannot start is this machine's, never the repository's gap.
      const opened = await openWorkerRelay({ inputs: { ...inputs, maxUsd: passMaxUsd(inputs.maxUsd) }, shell: openWorkerSecrets(inputs, { pendulumKey: () => pendulumKeys({ inputs }) }), usageDir, env });
      relay = opened.relay;
      holdSecrets(opened.masked);
      if (opened.blocked) throw Object.assign(new Error(opened.blocked), { probeTool: true });
      const shell = takeShellSecrets(packShellSecrets(opened.shell)).shell;
      // The worker's own children's env (worker.mjs childBase): CI set, the stage's temp directory; the shell's secrets.
      const base = { ...env, CI: "true" };
      const deadlineAt = stageDeadline(Date.now(), inputs.timeoutMinutes);
      let step = 0;
      const run = async (kind, command, go) => {
        const file = join(usageDir, `violations-${step++}.txt`);
        log(`probe: ${kind}: ${command}`);
        const r = await go(file);
        if (existsSync(`${file}.error`)) throw Object.assign(new Error(readFileSync(`${file}.error`, "utf8").trim()), { probeTool: true });
        const lines = existsSync(file) ? jsonLines(readFileSync(file, "utf8")) : [];
        const own = violationGaps(lines);
        log(`probe: ${kind}: ${commandStatus(r)}${own.hosts.length ? `; refused ${own.hosts.join(", ")}` : ""}`);
        commands.push({ step: kind, command, ok: r.ok, code: r.code ?? null, timedOut: !!r.timedOut, hungMs: r.hungMs, tail: String(r.output ?? r.reason ?? "").split("\n").slice(-40).join("\n").slice(-4000), lines, refused: own.hosts.length + own.sockets.length > 0 });
        return r;
      };
      if (env.PENDULUM_SETUP) {
        const s = await run("setup", env.PENDULUM_SETUP, (probe) => throughOutages("setup", () => sandboxSh(clone, env.PENDULUM_SETUP, { env: base, extraEnv: shell, timeoutMs: remainingMs(deadlineAt), echo: false, probe }), { deadlineAt }));
        if (s.ok) Object.assign(base, runnerFileEnv(base));
      }
      const install = installCommand(clone, inputs.install);
      if (install) await run("install", install, (probe) => installDeps(clone, install, { env: { ...base, ...shell }, timeoutMs: remainingMs(deadlineAt), tools: installTools(clone, inputs.install), probe }));
      for (const c of splitValidation(inputs.validation).whole.map(commandText)) await run("validation", c, (probe) => throughOutages("validation", () => sandboxSh(clone, c, { env: base, extraEnv: { ...shell, PENDULUM_DB_WRAP: "1", GITHUB_SHA: now.rev }, timeoutMs: remainingMs(deadlineAt), echo: false, probe }), { deadlineAt }));
      const found = violationGaps(commands.flatMap((c) => c.lines));
      const spec = input("worker_secrets", { env }) || "";
      // With the relay, each provider it holds a key for is reached through it alone: its host refused to a command is no gap.
      // A SOURCE machine.json's `secrets` does not list is missing as the worker would see it, and its fix names that list.
      const allowed = this.localEnv().allowed;
      const gaps = gapFixes({ ...found, secrets: missingWorkerSecrets(spec, onlyNames(process.env, allowed)), commands }, { route: "local", spec, relayed: relay?.hosts ?? [], allowed });
      const record = { key: now.key, inputs: { lockfiles: now.lockfiles, settings: now.settings, hosts: now.hosts, secrets: now.secrets }, rev: now.rev, at: new Date().toISOString(), passed: gaps.length === 0, hold: holdsStarts(gaps), gaps: gaps.length, rows: gaps, commands: commands.map(({ lines: _l, ...c }) => c) };
      writeProbe(this.dev, record);
      return record;
    } catch (e) {
      if (!e?.probeTool) throw e;
      // The launcher, not the repository: no gap, no hold.
      const record = { key: now.key, rev: now.rev, at: new Date().toISOString(), passed: false, hold: false, gaps: 0, rows: [], commands: commands.map(({ lines: _l, ...c }) => c), error: `the probe's launcher (lib/probe-srt.mjs) could not run: ${e.message.slice(0, 300)}` };
      writeProbe(this.dev, record);
      return record;
    } finally {
      await closeWorkerRelay(relay);
      dropSocketDir(usageDirOf(ws));
      dropOwned(stageTmp);
      await rm(ws, { recursive: true, force: true });
    }
  }

  /**
   * Serve's hold on NEW starts (#805, #908, lib/probe.mjs probeHold): the probe runs again, in the background, when its
   * inputs changed since the last one (or none ran for this clone); new work starts go on meanwhile (probeStart), and a
   * sandbox gap a probe of these inputs found holds them. A failed command alone, or a probe that could not run, holds
   * nothing (said in the log). The hold's line, said when it changes; null when starts go on. Resumes and reviews are
   * never held by it.
   */
  probeGate() {
    let current;
    try {
      current = this.probeInputsNow().key;
    } catch (e) {
      log(`probe: its inputs could not be read (${String(e?.message || e).slice(0, 160)}); new starts go on`);
      return null;
    }
    const d = probeHold({ recorded: readProbe(this.dev), current, running: !!this.probeRun });
    if (d.rerun) {
      // The probe's window (#908): serve's tick puts each work start it makes while the probe runs in it (probeStart),
      // and `reason` is set once the probe finds a sandbox gap.
      const window = (this.probeWindow = { reason: null });
      this.probeRun = Promise.resolve()
        .then(() => this.sandboxProbe())
        .then(async (r) => {
          if (r.error) log(`probe: ${r.error}; new starts are not held for it`);
          else if (r.passed) log("probe: passed");
          else log(`probe: ${r.gaps} gap(s)${r.hold ? "" : ", none of them the sandbox's (new starts are not held)"}: ${r.rows.map((g) => `${g.subject.split("\n")[0]}: ${g.fix.split("\n")[0]}`).join("; ")}`);
          if (!r.hold) return;
          window.reason = probeStopReason(r);
          for (const [n, w] of this.probeStarts || []) if (w === window) this.stopProbeStart(n);
        })
        .catch((e) => {
          // A probe that could not run holds nothing: serve's own checks still guard each start.
          writeProbe(this.dev, { key: current, passed: false, hold: false, gaps: 0, rows: [], error: String(e?.message || e).slice(0, 300), at: new Date().toISOString() });
          log(`probe: could not run (${String(e?.message || e).slice(0, 200)}); new starts are not held for it`);
        })
        .finally(() => {
          this.probeRun = null;
          if (this.probeWindow === window) this.probeWindow = null;
          if (this.switchWaits) this.wake?.();
        });
    }
    if (d.line !== this.probeSaid) {
      this.probeSaid = d.line;
      if (d.line) log(d.line);
    }
    return d.start ? null : d.line;
  }

  /**
   * Serve's work start of `n` made while a probe ran (`window`, the tick's probeGate's): held in `probeStarts` until its
   * first work stage ends, or its run does without one (a run that goes straight to review). Once the probe finds a
   * sandbox gap, that stage is stopped (stopProbeStart), a start made after the gap was found included.
   */
  probeStart(window, n) {
    const starts = (this.probeStarts ??= new Map());
    starts.set(n, window);
    if (window.reason) this.stopProbeStart(n);
  }

  /**
   * The probe found a sandbox gap the work stage of `n` would meet: its process, when one runs, is ended (SIGTERM, as a
   * lost lease ends one), and startStage Blocks the Objective naming the gap (probeStopOf), at the stage's end or before
   * its process starts. Only the work stage: a review of its delivered PR runs on (its window entry is gone by then).
   */
  stopProbeStart(n) {
    if (!this.probeStarts?.get(n)?.reason) return;
    log(`#${n}: stopping its work stage: ${this.probeStarts.get(n).reason}`);
    for (const child of this.children || []) if (child.issue === n && child.stage === "work") child.kill("SIGTERM");
  }

  /**
   * The Blocked reason of `issue`'s stage `name` when a probe's sandbox gap stops it, else null: a work start made while
   * the probe ran (stopProbeStart), or a resumed one (resume) that a probe of the current inputs found a gap for.
   */
  probeStopOf(issue, name) {
    if (name !== "work") return null;
    const started = this.probeStarts?.get(issue)?.reason;
    if (started || !this.resuming?.has(issue)) return started ?? null;
    let current;
    try {
      current = this.probeInputsNow().key;
    } catch {
      return null;
    }
    return resumeGap({ recorded: readProbe(this.dev), current });
  }

  async serve({ once = false, intervalMs = RESUME_POLL_MS } = {}) {
    // A review that ends waiting for a third-party reviewer is resumed by this loop's dispatcher ticks, not in its slot.
    this.serving = true;
    const running = new Map();
    // Objectives whose stage here ended with a Question or a Block: held until a trusted answer re-queues one or a
    // fresh read shows it Queued (dispatch.mjs localStopped), so a read from before the exit landed never re-leases one.
    // Each entry is its own object: a dispatch releases only the entries it was given, never a stop recorded during it.
    const stopped = new Map();
    // A stage that ends wakes the tick's pause (#910): its slot and its Objective's next step are taken at once, not at
    // the next interval. So does one that reaches its own process while a switch waits for it (awaitStage). One that ends
    // while a tick runs (`ended`) leaves that tick no pause. Not one the same tick started: a resume or a review that
    // finds nothing to run ends at once, every tick, and its next try waits the interval.
    this.wake = null;
    let ticks = 0;
    let ended = false;
    // Whether a stage ended in the tick that started it: it may be tried again with nothing changed on GitHub.
    let atOnce;
    // What the last whole tick leaves to the rounds after it (wholeTick), or null: the next one is whole.
    let was = null;
    const track = (n, p) => {
      const startedIn = ticks;
      return p.then((r) => {
        const why = stopHold(r);
        if (why) stopped.set(n, { why });
      }).finally(() => {
        if (startedIn !== ticks) ended = true;
        else atOnce = true;
        this.wake?.();
      });
    };
    const first = this.machineBox(0, null);
    let shownCap = Math.min(first.cap, first.budget);
    log(`machine budget: ${first.budget} Objective stage(s) at once on this machine, shared by every Pendulum loop here (${first.from === "setting" ? first.file : "one per CPU thread"}); this loop: at most ${Math.min(first.cap, first.budget)}${first.cap > first.budget ? `, the budget (PENDULUM_LOCAL_MAX_CONCURRENT ${first.cap} is above it)` : " (PENDULUM_LOCAL_MAX_CONCURRENT)"}`);
    this.pendulum ??= runningPendulum();
    log(`serve runs Pendulum ${runningName(this.pendulum)} from ${this.pendulum.root}`);
    // A release checkout serve fetched stays while this process runs from it: no serve on this machine prunes it.
    markInUse(this.pendulum.root, this.releaseOpts);
    // Named for `pendulum status`: this process, its loop and the release it runs, written again at each start.
    this.serveRecord = { ...processRecord(process.pid), holder: this.holder, release: runningName(this.pendulum), root: this.pendulum.root, since: Date.now(), checkout: this.dev, repo: this.repoFull };
    this.writeServeRecord();
    // Its stages in flight take their slots again as they are taken up (leftHere), so none counts twice.
    this.clearOwnPlaces();
    // This machine's network (lib/network.mjs): serve's own GitHub calls wait for it to come back, with no bound, one log
    // line when it is lost and one when it answers; its stages wait in place for fifteen minutes and then pause. GitHub's
    // primary rate limit spent is waited out the same way, to its reset: no tick reads, resumes or starts anything until
    // then, said once. No P0 of this loop's can start meanwhile, so none keeps a place from the other loops.
    waitOutages({ onWait: () => this.sayReady() });
    // Once an hour, this process's GitHub calls by purpose, the 304s apart, and the quota left (#715).
    if (!once) logCallsHourly();
    // The stop waits for the dispatch under way (it may be marking picks Running), then for every start and stage,
    // those started after the signal included.
    this.stopOnSignals(async () => {
      this.sayReady();
      await this.dispatching;
      while (running.size) await Promise.allSettled(running.values());
      await this.cacheRun;
    });
    // A loop that ends after its tick (`once`) resumes nothing, so it pauses nothing.
    const memory = once ? null : setInterval(() => this.watchMemory(), STALL.everyMs);
    memory?.unref();
    let cleaned = 0;
    // The token GitHub refused (401: expired or revoked), or null. While set, nothing new starts; each tick reads the
    // token's source again and takes a new token once it passes the start's own check (checkToken), and once a minute
    // the refused token is tried again, so a 401 GitHub gave for a moment does not stop the loop for good.
    let refused = null;
    let tried = null;
    let probeAt = 0;
    // When a new token whose check could not tell its reach (checkToken's `again`: a rate limit, a failed listing) is
    // checked again; a token the check refused is not, until its source changes.
    let againAt = Infinity;
    while (!this.stopping) {
      const began = Date.now();
      const steps = stopwatch();
      ticks += 1;
      ended = false;
      atOnce = false;
      if (refused !== null) {
        const now = this.tokenNow();
        const check = () =>
          checkToken(this.repoFull, now, { max: this.bounded("PENDULUM_LOCAL_TOKEN_PROBE_MAX") }).then(
            () => null,
            (e) => {
              log(`the new token in ${tokenSource(this.repoFull)} is not taken: ${e.message.slice(0, 200)}${e.again ? "; it is checked again in a minute" : ""}`);
              return e;
            },
          );
        const step = tokenStep({ refused, now, tried, againAt, probeAt, at: Date.now() });
        const missed = step === "check" ? await check() : null;
        let fresh = step === "check" && !missed;
        if (step === "probe") {
          probeAt = Date.now() + REFUSED_PROBE.ms;
          fresh = await rest(`repos/${this.repo.full}`, { token: refused, noRateWait: true }).then(() => true, () => false);
          if (fresh) log("GitHub takes the local token again: taking work again");
        }
        if (!fresh) {
          ({ tried, againAt } = tokenMiss({ refused, now, tried, againAt }, missed, Date.now()));
          if (once) return void (await Promise.all(running.values()));
          await new Promise((r) => setTimeout(r, intervalMs));
          continue;
        }
        if (now !== refused) log(`a new token in ${tokenSource(this.repoFull)}: taking work again`);
        this.token = now;
        this.opts.token = now;
        refused = null;
      }
      // The workflow as the default branch has it now: its settings, and its Pendulum pin, taken at this stage boundary.
      await this.refreshSettings().catch((e) => log(`settings: ${e.message.slice(0, 160)}`));
      this.applyLocalLimits();
      // A stage taken up after a switch whose host was killed outright: its end is seen here (watchStage).
      for (const check of [...(this.stageChecks ?? [])]) check();
      // A new pinned release: once fetched, stages start on it (stageRoot, #739); serve's own process starts again on it
      // at the first tick no stage here is being set up or wound up (switchStep). Stages in flight run on as they are.
      const switching = await this.followPin([...running.keys()], { once }).catch((e) => {
        log(`pin: ${e.message.slice(0, 160)}`);
        return false;
      });
      // The stages this loop left running when it started again on a new release, and the ends of stages whose loop is
      // gone, taken up below before anything else.
      const left = this.leftHere(running);
      // Every 10 minutes, and at start: closed Objectives' directories go.
      if (Date.now() - cleaned > 10 * 60_000) {
        cleaned = Date.now();
        await this.cleanup(new Set([...running.keys(), ...left.map((t) => t.issue)])).catch((e) => log(`cleanup: ${e.message.slice(0, 160)}`));
      }
      const inputs = resolveInputs({ args: { repo: this.repoFull }, env: { ...this.baseEnv(), PENDULUM_INPUT_GITHUB_TOKEN: this.token } });
      // The command settings a stage started now would run with (localStageCommands), as the dispatcher's resume of a
      // Block on them compares (dispatch.mjs, #1392): a stage's own, never the workflow's runner setup.
      const commands = commandsDigest(resolveInputs({ args: { repo: this.repoFull }, env: { ...this.baseEnv(), ...localStageCommands(this.wf, process.env) } }));
      // Failed starts whose holder was unknown: read their leases again once their backoff ends.
      await this.recheckStarts(running).catch((e) => log(`start recheck: ${e.message.slice(0, 160)}`));
      // The machine's room for new starts (machineBox): its budget, shared by every loop here, this loop's cap and the
      // machine's load. Each start takes its slot of the budget just before it is started or picked (takeSlots), and
      // holds it while it runs.
      const slots = await this.tickSlots(running, !once && !switching);
      const box = slots.box();
      // This loop's cap, read again at each tick from the settings as they are then (refreshSettings), said when it changes.
      const capNow = Math.min(box.cap, box.budget);
      if (capNow !== shownCap) log(`this loop: at most ${capNow} Objective stage(s) at once on this machine (${box.cap >= box.budget ? `the machine's budget${box.cap > box.budget ? `; PENDULUM_LOCAL_MAX_CONCURRENT ${box.cap} is above it` : ""}` : "PENDULUM_LOCAL_MAX_CONCURRENT"})`);
      shownCap = capNow;
      if (this.urgentSaid?.ready && commentHold(this.token)) this.sayReady();
      const nextTick = async (ready, opens, took, immediate = ended) => {
        const waiting = switching ? [] : ready;
        if (!immediate) {
          const next = tickWakeAt(opens, was?.contentUntil);
          const ms = Math.min(intervalMs, Math.max(0, next - Date.now()));
          const able = this.sayReady(waiting, slots, ms + took);
          if (!switching) this.refreshCache(slots.look, able.length, urgentOf(able).length, startKind(able[0]));
          await tickPause(ms, (wake) => {
            this.wake = wake;
            // While the initial fetch holds starts, wake on either outcome, even if it settled during this tick.
            if (switching && !this.switchWaits) this.repin.fetch.then(wake);
          });
          this.wake = null;
          if (!this.urgentSaid?.ready) return;
        }
        // Recheck at wake before any reads. A slower dispatch gets the interval plus the last
        // whole tick, but a stuck one cannot renew again.
        this.sayReady(waiting, slots, intervalMs + took);
      };
      // Each on a slot whatever the machine's room: they run already (their slots were freed with the process before).
      for (const t of left) slots.take(1, { force: true, stage: t.rec.stage, collect: t.collect });
      // A stage still running keeps its own start in its slot (takeSlots); one that ended, its end only collected, was not held through any reading.
      for (const t of left) slots.start(t.issue, t.rec.stage, () => track(t.issue, t.collect ? this.collectEnd(t) : this.takeUp(t)).catch((e) => log(`#${t.issue}: taking up its ${t.rec.stage} stage failed: ${e.message.slice(0, 200)}; the next tick tries again`)), t.rec.pr, {}, t.collect ? null : t.rec.started);
      // Nothing changed since the last whole tick, or this one is put off for the login's requests: the interval again.
      const turn = was ? await this.tickOwed(was, { running, slots, intervalMs }) : "tick";
      const inFlight = () => `${running.size} in flight here${running.size ? ` (${[...running.keys()].map((n) => `#${n} ${this.stagesHere?.has(n) ? flightName(this.stagesHere.get(n)) : "stage"}`).join(", ")})` : ""}`;
      if (turn !== "tick" && !this.stopping) {
        // As after a whole tick: a start only the CPU's pace holds comes when that admits one, if sooner.
        const opens = was.forRoom ? slots.opens(stageOrder(was.ready ?? [])) : null;
        slots.spare();
        // The usage-limit holds its starts still wait on, re-checked when due as after a whole tick.
        void this.probeHolds();
        log(turn.quiet ? `tick: nothing changed${slots.box().leaves ? `; ${slots.box().why}` : ""}; ${inFlight()}; the tick took ${Math.round((Date.now() - began) / 1000)} s` : `tick: put off until about ${whenText(turn.until)}, so that the login's GitHub requests last until they are reset at ${whenText(turn.quota.resetAt)} (${turn.quota.remaining} left); ${inFlight()}`);
        await nextTick(turn.quota?.remaining === 0 ? [] : was.ready, opens, was.took);
        continue;
      }
      was = null;
      const reads = new TickReads();
      // A fault of this machine that failed the starts of two Objectives or more (machineFault): no new stage starts here
      // until its probe passes, so none is charged for it.
      const machine = switching ? {} : await this.machineWait().catch((e) => (log(`machine probe: ${String(e?.message || e).slice(0, 160)}`), {}));
      // The sandbox probe's hold (#805): no NEW Objective while a probe of the current lockfile and settings found a gap.
      const probeLine = switching || machine.work ? null : this.probeGate();
      // The probe running now, if any: this tick's work starts are its, even when it ends before they launch (#908).
      const probeWindow = probeLine === null ? this.probeWindow : null;
      const waitLine = switching ? this.pinWait || `no new stage until serve runs on clockgrove/pendulum@${this.repin?.ref}` : machine.work || probeLine;
      // A switch the stages in flight hold while new ones still start: each tick's line names them (#739).
      const pinLine = !switching && this.pinWait ? `; ${this.pinWait}` : "";
      // Resumes and reviews too, unless the hold is a clone's. The tick already names both releases in waitLine.
      const holdAll = switching ? "the release switch" : machine.all;
      // This tick's listing of the open Objectives (pausedHere's), or none: pendingReviews never takes an earlier tick's.
      this.listing = null;
      // The Objectives a stage of this loop runs on, those taken up above whose take-up failed included: never resumed,
      // reviewed or picked beside it.
      const busy = new Set([...running.keys(), ...left.map((t) => t.issue)]);
      steps.mark("setup");
      // Even while starts wait, the dispatcher needs to know which paused stages this loop will resume.
      const paused = await reads.during(() => this.pausedHere(busy));
      reads.keepTexts((p) => this.keptPage(p));
      steps.mark("leases");
      // Nor beside a stage of the Objective still running here that no loop collects (a serve that died, liveStage).
      const pending = (await reads.during(() => this.pendingReviews(busy))).filter((r) => !liveStage(this.ws(r.issue))).map((r) => ({ ...r, waits: this.besideText(r.issue) ?? r.waits }));
      reads.keepTexts((p) => this.keptPage(p));
      steps.mark("reviews due");
      const starts = this.startHolds();
      // The stages this loop owes a slot, paused ones and reviews, in one order with the dispatch's picks (stageOrder).
      const due = holdAll ? new Map() : this.dueStages(paused, pending);
      // An account whose usage limit is spent (limitPaused, in any serve on this machine): no review and no new work on
      // it starts until its reset, said once; work on any other account goes on (limitHold names each Objective's).
      const able = () => this.ableStarts([...due.values()]);
      const reviews = [];
      const begin = (x) => {
        due.delete(x.issue);
        // Its stage has no record until its first reads end: never picked, or started again, beside it (#1352).
        busy.add(x.issue);
        if (x.kind === "resume") {
          log(`#${x.issue}: resuming (this machine held it when it went away)`);
          slots.start(x.issue, startKind(x), () => track(x.issue, this.resume(x.issue)).catch((e) => log(`#${x.issue} resume failed: ${e.message.slice(0, 200)}`)));
          return;
        }
        reviews.push(x);
        slots.start(x.issue, "review", () => track(x.issue, this.withLease(x.issue, "review", () => this.review(x.issue, x.pr))).catch((e) => log(`PR #${x.pr} review failed: ${e.message.slice(0, 200)}`)), x.pr);
      };
      // Let the dispatcher weigh a pick and everything behind it together.
      const startDue = (others) => {
        const order = stageOrder([...able(), ...others]);
        const firstPick = order.findIndex((x) => !due.has(x.issue));
        for (const x of slots.reserve(firstPick < 0 ? order : order.slice(0, firstPick))) begin(x);
      };
      // No Action runs here (actionState): this loop picks the Objectives without pendulum:local too, labelling each first.
      const adopt = this.stopping ? false : (await reads.during(() => this.actionState()).catch(() => null)) === "none";
      // What the dispatch may start, as far as is known before it: the picks the last one had no room for, and the
      // listing's Queued Objectives. One whose turn comes first keeps its slot through the dispatch, which says whether it starts.
      const queued = [...(this.listing?.issues.values() ?? [])].filter((i) => !stopCause(i, this.objectiveLabel()) && !(i.labels || []).some((l) => STATE_LABELS[typeof l === "string" ? l : l.name]) && (adopt || BACKENDS.local.trigger.routes(i, this.baseEnv())) && !this.limitHold(i.labels, i.number, i.updated_at ?? null));
      const expected = new Map([...queued.map((i) => ({ issue: i.number, kind: "work", ...this.startRank(i.number, i) })), ...(this.noRoom ?? [])].map((x) => [x.issue, x]));
      const owed = new Set([...busy, ...due.keys(), ...stopped.keys(), ...Object.keys(starts).map(Number)]);
      startDue(waitLine ? [] : [...expected.values()].filter((x) => !owed.has(x.issue)));
      // Held from this tick's dispatch: a failed start's backoff, a stage running here, and every stage this loop owes
      // (starting now or waiting for a slot), so the dispatcher never Blocks one this live loop is about to run.
      const localHeld = heldHere({ starts, paused, pending, running: [...busy] });
      const given = new Map(stopped);
      const localStopped = Object.fromEntries([...given].map(([n, s]) => [n, s.why]));
      // Stopping: no dispatch starts (it would mark picks Running).
      if (this.stopping) {
        slots.spare();
        break;
      }
      // localStopping: a stop mid-dispatch marks no more picks.
      // localMarked: each pick the dispatch marks Running, named before its write, so a stop puts back even those of a
      // dispatch that threw midway.
      const marked = [];
      // The starts an account's usage limit holds this tick, and whether its dispatch failed (wholeTick).
      const limited = new Map();
      let failedTick = false;
      // The Objectives due here whose stage the dispatch picked anew.
      const replaced = new Set();
      // When the CPU's pace is all that holds a pick or a due stage: the moment it next admits a start (takeSlots `opens`).
      let opens = null;
      const tick = (fresh = false) => this.dispatchTick(inputs, { token: this.token, decisionRole: "serve", commands, adopt, notice: this.notice, localTake: (picks, started = new Set()) => {
          // The dispatch read the Objective after this loop did: one it picks for a rebase is due nothing else.
          for (const x of picks) if (due.delete(x.issue)) replaced.add(x.issue);
          const places = slots.picks(picks, started, due, waitLine);
          if (places.got < picks.length && !waitLine) opens = slots.opens(picks.slice(places.got));
          return places;
        }, localHeld, localHold: (issue) => {
          const held = this.limitHold(issue.labels, issue.number, issue.updated_at ?? null);
          if (held) limited.set(issue.number, { issue: issue.number, labels: issue.labels, updatedAt: issue.updated_at ?? null });
          return held;
        }, localStopped, localStopping: () => !!this.stopping, localMarked: (n) => marked.push(n), localSince: (n) => this.runs?.get(n) ?? null, thirdPartyReads: (this.thirdPartyReads ??= new Map()), known: fresh ? new Map() : reusableReads(this.tickReads, { started: reviews.map((r) => r.issue), running: running.keys() }), readCache: (this.timelines ??= new ReadCache()), kept: (this.kept ??= new Map()) });
      // A 401 on the dispatch: the local token is read again at once. GitHub refusing it again means it no longer takes it
      // (said once, by source). GitHub taking it means the 401 was GitHub's for a moment (#659): the tick's dispatch runs
      // again, once; a second 401 is checked the same way and, taken again, fails the tick.
      const failed = (again) => async (e) => {
        const taken = e?.status === 401 ? await rest(`repos/${this.repo.full}`, { token: this.token }).then(() => true, (x) => (x?.status === 401 ? false : null)) : null;
        const verdict = after401(taken, again, !!this.stopping);
        if (verdict === "refused") {
          refused = this.token;
          this.sayReady();
          probeAt = Date.now() + REFUSED_PROBE.ms;
          log(`GitHub refused the local token (HTTP 401: expired or revoked): no new work starts on this box until it is renewed in ${tokenSource(this.repoFull)}; stages already running end as they can`);
          return { ready: [], refused: true };
        }
        if (verdict === "rerun") {
          log(`GitHub refused the local token once (HTTP 401: ${e.message.slice(0, 160)}) and accepted it on the re-check; the tick runs again`);
          slots.reclaim();
          // The first try's reads came before the refusal: the rerun reads afresh.
          return tick(true).catch(failed(false));
        }
        log(`dispatch failed: ${e.message.slice(0, 200)}`);
        failedTick = true;
        return { ready: [] };
      };
      this.dispatching = reads.during(() => tick().catch(failed(true))).then(async (r) => {
        // The tick's decision calls outside a stage that no record carried: this loop's decisions comment (decision-spend.mjs).
        await flushDecisionSpend(this.repo, this.opts, { role: "serve" });
        // A stop that came while it ran: the picks it marked Running start nothing and go back to Queued, before the exit,
        // unless a lease is on the issue now (another loop picked it too and holds it) or cannot be read: those stay.
        if (!this.stopping) return r;
        for (const n of [...new Set(marked)].filter((x) => !running.has(x))) {
          const c = await this.readLease(n, 1, this.opts).then((lease) => ({ lease }), () => null);
          if (stopAfterMark(c, this.holder) !== "unpick") {
            log(`#${n}: stopping before it started; ${c ? `${c.lease.holder} holds it, so it stays as it is` : "its lease could not be read, so it stays as it is; the next serve's tick settles it"}`);
            continue;
          }
          await this.unpick(n).then(
            () => log(`#${n}: stopping before it started; back to Queued`),
            (e) => log(`#${n}: stopping before it started, it could not be put back to Queued (${String(e?.message || e).slice(0, 120)}); the next serve's tick does it`),
          );
        }
        return { ...r, ready: [], halted: true };
      });
      const result = await this.dispatching;
      this.noRoom = result.noRoom ?? [];
      this.ranks = result.ranks ?? null;
      if (result.halted) {
        slots.spare();
        break;
      }
      // The usage-limit holds this tick's work waited on (pausedHere, limitHold), re-checked when due: never waited for.
      if (!once) void this.probeHolds();
      // Picks labelled pendulum:local whose mark is not written yet: their lease's start writes it (backfillMark).
      for (const n of result.unmarked || []) (this.unmarked ??= new Set()).add(n);
      // Queued Objectives this loop does not take only for want of pendulum:local: said once per start (#455).
      if (result.unrouted?.length && !this.unroutedSaid) {
        this.unroutedSaid = true;
        log(unroutedLine(result.unrouted, this.action ?? null));
      }
      if (result.refused) {
        slots.spare();
        if (once) return void (await Promise.all(running.values()));
        await new Promise((r) => setTimeout(r, intervalMs));
        continue;
      }
      releaseStops(stopped, given, result.released);
      // A restarted Objective starts over here too: no failed start or lapse of its earlier run counts against it.
      for (const n of result.restarted || []) {
        this.startFailures?.delete(n);
        this.lapsed?.delete(n);
        this.offline?.delete(n);
      }
      const picks = (result.ready || []).filter((n) => !running.has(n) && !reviews.some((r) => r.issue === n));
      // What the dispatch left: the slots it took for this loop's own, those of a pick it then did not start, and any freed meanwhile.
      slots.reclaim(picks.length);
      startDue(waitLine ? [] : this.noRoom);
      if (able().length) opens = slots.opens(stageOrder(able())) ?? opens;
      // Each review still due, by what it waits for.
      const unstarted = pending.filter((r) => !busy.has(r.issue) && !replaced.has(r.issue) && !picks.includes(r.issue));
      const { contentUntil, held, waits, said, hold } = this.startWaits({ result, unstarted, due, slots, holdAll });
      // Each stage in flight here by its kind (flightName): a rebase says so.
      const memoryLine = [...slots.notes(picks), this.memoryLine()].filter(Boolean).join("; ");
      const longest = longestSteps({ ...steps.ms, ...result.ms });
      log(`tick: ${picks.length ? `starting ${picks.map((n) => `#${n}`).join(", ")}` : held.length ? "nothing started" : "nothing ready"}${held.map((h) => `; holding ${h.issues.map((n) => `#${n}`).join(", ")} (${h.why})`).join("")}${reviews.length ? `; reviewing ${reviews.map((r) => `PR #${r.pr}`).join(", ")}` : ""}${waits.map((w) => `; the review of ${w.issues.map((n) => `PR #${n}`).join(", ")} waits for ${w.why}`).join("")}${result.reason && !held.some((h) => h.why === result.reason) ? ` (${result.reason})` : ""}${waitLine && !said.includes(waitLine) ? `; ${waitLine}` : ""}${pinLine}${hold}${memoryLine ? `; ${memoryLine}` : ""}${this.settingsFailed ? `; ${settingsAgeText(this.settingsReadAt ?? this.serveRecord?.since, Date.now())}` : ""}; ${inFlight()}, ${Number.isFinite(result.spentToday) ? spendText({ usd: result.spentToday, unknown: result.unknownToday ?? 0, byBilling: result.billingToday }) : "?"} spent today; the tick took ${Math.round((Date.now() - began) / 1000)} s${longest ? ` (${longest})` : ""}`);
      for (const n of picks) {
        if (probeWindow) this.probeStart(probeWindow, n);
        const run = () => this.runObjective(n).finally(() => probeWindow && this.probeStarts?.get(n) === probeWindow && this.probeStarts.delete(n));
        // A send-back's work stage is its rebase (dispatch.mjs sentBack), named so in flight.
        const more = (result.sentBack || []).includes(n) ? { kind: "rebase", sendBack: result.sendBacks?.[n] ?? null } : {};
        slots.start(n, "work", () => track(n, run()).catch((e) => log(`#${n} failed: ${e.message.slice(0, 200)}`)), null, more);
      }
      slots.spare();
      if (once) {
        await Promise.all(running.values());
        return;
      }
      const ready = this.readyLeft({ waitLine, due: able(), deadlines: result.deadlines });
      // A tick that changed what the next one would start (tickAgain) runs the next at once, so a blocker's close and
      // its Waiting Objective's start, or a review label put back and its review, are one tick apart, not a pause (#1526).
      const again = this.stopping ? [] : tickAgain(result, (this.closesSeen ??= new Set()));
      if (again.length) {
        await nextTick(ready, null, Date.now() - began, true);
        log(`next tick at once: ${again.map((n) => `#${n}`).join(", ")} changed this tick`);
        continue;
      }
      // What this tick leaves to the rounds after it, until something it decided on changes (tickOwed).
      for (const x of due.values()) if (this.limitHold(x.labels, x.issue, x.updatedAt ?? null)) limited.set(x.issue, x);
      const times = (result.deadlines ?? []).map((d) => Date.parse(d.at));
      const unsettled = failedTick || atOnce || !!waitLine || unstarted.some((r) => r.waits) || (result.deadlines ?? []).some((d) => READ_AGAIN.has(d.kind));
      // A stage that ended while the tick ran is nothing it decided on: the next round is a whole one.
      was = ended ? null : this.wholeTick({ reads, began, running, ready, contentUntil, forRoom: this.noRoom.length > 0 || able().length > 0, limited: [...limited.values()], until: Math.min(result.until ?? Infinity, ...times), unsettled: unsettled || reads.failed });
      // A start only the CPU's pace holds comes when that admits one, if sooner. The moment is of the slots as this tick
      // found them, so a loop another one beat to it reads a later one from the winner's slot.
      await nextTick(ready, opens, was?.took ?? Date.now() - began);
    }
    clearInterval(memory);
  }
}

/** The deadlines (logic.mjs WAKE_KINDS) of a tick GitHub's rate limit or a failed read cut short: what it did not read is read again. */
const READ_AGAIN = new Set(["rate-limit", "retry"]);

/**
 * The Objectives a dispatch tick's `result` (dispatch.mjs) changed after its starts were read, in a way the next tick
 * starts work on (#1526): closed and first tidied (`closed`: a Waiting Objective it blocked is ready), merged by the
 * tick's merge pass (`landed`: the same, and a sibling's send-back), or their review label put back (`checksResumed`,
 * `thirdPartyResumed`, `accountResumed`, `reviewResumed`: serve reads pending reviews before the dispatch). A close counts once per
 * process (`seen`, which this adds to), so a tidy that repeats never runs ticks back to back. A tick GitHub's rate limit
 * or a failed read cut short (`deadlines` of kind rate-limit or retry) gives none: the next tick waits its interval.
 * Sorted, once each.
 */
export function tickAgain(result, seen = new Set()) {
  if ((result?.deadlines || []).some((d) => READ_AGAIN.has(d?.kind))) return [];
  const closes = (result?.closed || []).filter((n) => !seen.has(n));
  for (const n of closes) seen.add(n);
  const keys = ["landed", "checksResumed", "thirdPartyResumed", "accountResumed", "reviewResumed"];
  return [...new Set([...closes, ...keys.flatMap((k) => (Array.isArray(result?.[k]) ? result[k] : []))])].sort((a, b) => a - b);
}

/** Wake at the next CPU opening or just after the shared content hold lifts. */
export const tickWakeAt = (opens, contentUntil) => Math.min(opens ?? Infinity, Number.isFinite(contentUntil) ? quotaWakeAt(contentUntil) : Infinity);

/**
 * serve's pause between ticks: `ms`, or until a stage it started ends (`onWake` is handed the function that ends it
 * early, track's `wake`, #910).
 */
export function tickPause(ms, onWake) {
  return new Promise((done) => {
    const t = setTimeout(done, ms);
    onWake(() => {
      clearTimeout(t);
      done();
    });
  });
}

/** One account's holds as `pendulum hold` says them (holds.mjs list's entry), at `now`: `state` alone, its state's words. */
export function holdText(h, now, { state = false } = {}) {
  const parts = [];
  if (h.until !== null) parts.push(`${h.until > now ? `held until ${whenText(h.until)}${h.window ? ` (${h.window})` : ""}` : `hold ended ${whenText(h.until)}`}, back-off count ${h.streak}`);
  if (h.guess) parts.push(`${h.guess.until > now ? `passed over until about ${whenText(h.guess.until)}` : `guess ended ${whenText(h.guess.until)}`} (no reset reported), ${h.guess.streak} in a row`);
  return state ? parts.join("; ") : `${h.account} (${HARNESS_NAMES[h.harness] || h.harness}): ${parts.join("; ")}`;
}

/**
 * `pendulum hold list | release <account> [--repo OWNER/NAME]` (#376): the usage-limit holds this machine's serves share
 * (lib/holds.mjs, read with the same checks as serve), or with --repo those of GitHub Actions and the cloud sandbox
 * (lib/route-holds.mjs, read and written with the person's own token: local mode's, else their gh login). `release`
 * writes one release record for the account named exactly as `list` shows it, which ends its holds and guesses and its
 * back-off count for every reader at once; it removes no file and changes no other account. A name with nothing held
 * is refused (exit 1), naming the ones that are. `home`, `now` and `out`/`err` are a test's own.
 */
export async function holdCommand(flags, { home = homedir(), now = Date.now(), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  const [, what, account] = flags._;
  const repo = flags.repo ? repoOf(flags.repo) : null;
  const where = repo ? `on ${repo.full}'s holds issue (GitHub Actions and the cloud sandbox)` : `on this machine (${holdsDir(home)})`;
  const opts = repo ? { token: sessionToken(repo.full) } : null;
  if (what === "list") {
    const list = repo ? (await personHolds(repo, opts, { now })).store.list(now) : accountHolds({ dir: holdsDir(home), onError: () => {} }).list(now);
    out(list.length ? `${list.map((h) => holdText(h, now)).join("\n")}\n` : `no account is held or passed over ${where}\n`);
    return 0;
  }
  let released;
  let known;
  let refused = null;
  let issue = null;
  if (repo) ({ released, known, refused, issue } = await releaseRouteHold(repo, account, opts, { now }));
  else {
    let failed = null;
    const store = accountHolds({ dir: holdsDir(home), onError: (e) => (failed = e) });
    known = store.list(now).map((h) => h.account);
    released = store.release({ account, now });
    // A record that could not be written to the folder is kept in this process alone, which ends with it: nothing released.
    if (failed) {
      err(`pendulum: the release could not be written to ${holdsDir(home)} (${String(failed?.message || failed).slice(0, 160)}); nothing was released\n`);
      return 1;
    }
  }
  if (!released) {
    err(`pendulum: nothing is held or passed over for ${JSON.stringify(account)} ${where}; ${known.length ? `the accounts that are: ${known.join(", ")}` : "no account is"}\n`);
    return 1;
  }
  if (refused) {
    err(`pendulum: the release of ${account} was posted on ${repo.full}#${issue}, Pendulum's holds issue, but it will not count: ${refused}; delete that comment, and release it again with a token of a person who can push\n`);
    return 1;
  }
  out(`released ${released.account} (${HARNESS_NAMES[released.harness] || released.harness}), which was ${holdText(released, now, { state: true })}\n${repo ? "the next stage on GitHub Actions or the cloud sandbox may start on it, when its workflow pins this Pendulum release or later; a job on an earlier release still holds it until its reset" : `every serve on this Pendulum release or later on this machine may start on it at its next tick, and an Objective paused on it resumes then; a serve on an earlier release still holds it until its reset: restart that serve on this release for it to see the release`}\n`);
  return 0;
}

/**
 * The token for Pendulum's own writes from a session (`deliver`, `post-review`): the local token when set up, else the
 * developer's gh login. These commands run no model, so the writes are Pendulum's, made on the developer's behalf.
 */
function sessionToken(repoFull) {
  const t = localToken(repoFull) || ghLoginToken();
  if (t) return t;
  throw new Error(`no token: save one for local mode with \`pendulum token set\` (${tokenFile(repoFull)}), or log in with gh`);
}

/**
 * Where sessionToken's token for a repository comes from, for a refusal that names it (resume.mjs unreadRefusal):
 * `{repo, env}` PENDULUM_LOCAL_TOKEN, `{repo, file}` the saved token, else `{repo}`, the gh login.
 */
function sessionTokenFrom(repoFull, env = process.env) {
  if (env.PENDULUM_LOCAL_TOKEN?.trim()) return { repo: repoFull, env: "PENDULUM_LOCAL_TOKEN" };
  return localToken(repoFull, env) ? { repo: repoFull, file: tokenFile(repoFull) } : { repo: repoFull };
}

/** Check the clone and any push destinations before reading the token. Filing a plan or issue needs only the repository. */
function sessionClone(flags, { required = true, push = false } = {}) {
  const { checkout: dir, repoFull } = repoCheckout(flags, { required, push, command: flags._[0] });
  return { dir, repoFull, repo: repoOf(repoFull), opts: { token: sessionToken(repoFull) } };
}

/**
 * A session command's inputs: the workflow as committed on the default branch (never the working tree), so its
 * maintainers and protected paths are the repository's, under the repository's variables, so the max_parts its exit
 * draws the state with is the dispatcher's (#1312), with the writers and pinned maintainers primed for the check of
 * who wrote the issue (objective-trust.mjs).
 */
async function sessionInputs({ dir, repoFull, repo, opts }) {
  const defaultBranch = (await rest(`repos/${repo.full}`, opts)).default_branch;
  const inputs = await committedInputs(dir, repoFull, defaultBranch, opts);
  await primeWriters(repo, opts, { maintainers: inputs.maintainers });
  return { defaultBranch, inputs };
}

/**
 * The inputs of the workflow as committed on the default branch (fetched now), never the working tree's, resolved as
 * serve resolves them (settingsEnv): with `opts`, the repository's variables over it (read with its token; a read that
 * does not get through is said, and the workflow's values stand), this shell's settings only where serve takes them.
 */
async function committedInputs(dir, repoFull, defaultBranch, opts = null) {
  await gitIn(dir, ["fetch", "-q", "origin", defaultBranch]);
  const text = await gitIn(dir, ["show", `origin/${defaultBranch}:.github/workflows/pendulum.yml`]).then(
    (r) => r.stdout,
    (e) => (log(`origin/${defaultBranch}'s .github/workflows/pendulum.yml could not be read (${String(e?.message || e).slice(0, 160)}): Pendulum's defaults stand for its settings`), null),
  );
  // One that does not parse holds protected paths, maintainers and worker secrets no one can read: nothing goes on, as
  // serve, run and review do not start on it (never the defaults, which would protect less).
  let workflow;
  try {
    workflow = text === null ? {} : workflowEnv(text);
  } catch (e) {
    throw new Error(`origin/${defaultBranch}'s ${e.message}: nothing was done; fix the file on ${defaultBranch} and run this again`, { cause: e });
  }
  let variables = {};
  if (opts) {
    const r = await repositoryVariables(repoOf(repoFull), { token: opts.token }).catch((e) => ({ failed: String(e?.message || e).slice(0, 160) }));
    if (r.refused || r.failed) log(variablesUnreadNote(r.refused ? `HTTP ${r.refused}: the token has no Variables: read` : r.failed));
    else variables = r.vars;
  }
  // The committed workflow's own worker_secrets too (workflow-only, #284), which a secret scan holds beside this shell's.
  return { ...resolveInputs({ args: { repo: repoFull }, env: settingsEnv({ workflow, variables, env: process.env, keep: true }) }), repoWorkerSecrets: String(workflow.PENDULUM_WORKER_SECRETS ?? "") };
}

/** Where `pendulum issue` writes the issue for a session by default, and where `deliver` reads what the session was given. */
const sessionIssueFile = (dir) => join(process.env.PENDULUM_IN || resolve(dir, sh("git", ["-C", dir, "rev-parse", "--git-dir"]), "pendulum-in"), "issue.md");

/** A session's refusal of an issue whose author, last editor or latest title renamer cannot vouch for it: the Blocked notice's words. */
const untrustedRefusal = (t, what) => new Error(`${what}: ${t.reason}. ${t.fix}`);
/** A draft (pendulum:draft) is run on no route, a session's included (lib/stop.mjs stopCause): the refusal and its fix. */
const draftRefusal = (issue, what) => new Error(`${what}: #${issue} is a draft (${DRAFT_LABEL}), which Pendulum never runs; start it first (ensure it has the Objective label, then remove ${DRAFT_LABEL}, or ask "Start Pendulum Objective ${issue}")`);

/**
 * An Objective an open issue blocks (a GitHub issue dependency, read where GitHub counts any: stop.mjs withBlockers) is
 * run on no route, a session's `issue` and `deliver` included (#1467): the refusal names the blockers.
 */
async function refuseBlocked(repo, issue, data, opts, what) {
  const open = blockersOn(await withBlockers(repo, data, opts));
  if (open.length) throw new Error(`${what}: #${issue} is ${heldText(open)}`);
}

async function checkDraftRelease(repo, issue, label, opts, data, what) {
  if (isDraft(data)) throw draftRefusal(issue, what);
  const events = await timelineOf(repo, issue, opts);
  const mayGo = labelTrust(repo, opts);
  const hold = await draftActivationHold(events, issue, label, mayGo);
  if (hold) throw new Error(`${what}: ${hold}`);
  return { events, mayGo };
}

/**
 * The gates each local session command runs, in order, before Pendulum acts on the issue's text (sessionGates):
 * `draftRelease`, the latest Draft removal was a person's go (checkDraftRelease); `activation`, when that go was
 * (startTime, read before the checked text, as the worker does); `trustedIssue`, the title and body read with an author,
 * last editor and latest title renamer who can push or are pinned maintainers (objective-trust.mjs). Each of these
 * commands hands on or acts on the issue's text, so each has trustedIssue.
 */
export const LOCAL_COMMAND_GATES = Object.freeze({
  issue: Object.freeze(["draftRelease", "trustedIssue"]),
  deliver: Object.freeze(["draftRelease", "activation", "trustedIssue"]),
  "post-review": Object.freeze(["draftRelease", "trustedIssue"]),
});

/** The checks sessionGates runs for each gate. */
const SESSION_GATES = { checkDraftRelease, startTime, authorGate, trustedIssue };

/**
 * Session command `command`'s gates (LOCAL_COMMAND_GATES) on the issue as read (`data`), each by its check in `gates`
 * (SESSION_GATES): {events, mayGo, labeledAt, trusted}. A refusal throws `<what>: <reason>`; with `block` ({notify, maxParts}:
 * deliver's), an untrusted issue is Blocked (authorGate) and comes back with `trusted.ok` false instead.
 */
export async function sessionGates(command, { repo, issue, label, opts, data, what, block = null }, gates = SESSION_GATES) {
  const out = {};
  for (const gate of LOCAL_COMMAND_GATES[command]) {
    if (gate === "draftRelease") {
      Object.assign(out, await gates.checkDraftRelease(repo, issue, label, opts, data, what));
      // A blocked Objective is neither handed on nor delivered (#1467); a review may still be posted on its PR.
      if (command !== "post-review") await refuseBlocked(repo, issue, data, opts, what);
    }
    else if (gate === "activation") out.labeledAt = await gates.startTime(out.events, label, goTrust(out.events, issue, out.mayGo), data);
    else if (gate === "trustedIssue") {
      out.trusted = block ? await gates.authorGate({ repo, issue, issueData: data, notify: block.notify, opts, apply: (r, exit, o) => applyExit(r, { ...exit, maxParts: block.maxParts }, o) }) : await gates.trustedIssue(repo, issue, data, opts);
      if (!block && !out.trusted.ok) throw untrustedRefusal(out.trusted, what);
    } else throw new Error(`${command}: no gate ${gate}`);
  }
  return out;
}

/**
 * Whether the Objective changed after the session read it: `given`, the issue.md `pendulum issue` gave it (null when
 * none is here), against the title and body read now (`issueData`), settled (a save that changed nothing is no change).
 */
export const givenChanged = (given, issue, issueData) => given !== null && settled(given) !== settled(inFiles({ issue, issueTitle: issueData.title, issueBody: issueData.body })["issue.md"]);

/**
 * `pendulum issue <issue> [--out FILE]`: the issue as a session reads it (/pendulum:pendulum-run --here, /pendulum:pendulum-review-here), written
 * to --out (default $PENDULUM_IN/issue.md, else <git dir>/pendulum-in/issue.md) as the worker writes it: the title and
 * body read with their author, last editor and latest title renamer, only when each can push or is a pinned maintainer. Otherwise nothing is
 * written, the reason and its fix go to stderr, and the exit code is 1: the body never reaches the session. Without
 * --out, also acceptance.json beside it (the acceptance entries by id, as the worker writes it), and plan.md: the plan comment, only when the plan was made from this text (else none, and an
 * earlier one is removed), and plan.json, the plan ledger (ledger.mjs planIn) whenever the plan comment holds one.
 * Writes nothing to GitHub.
 */
async function issueForSession(issue, flags) {
  const clone = sessionClone(flags);
  const { inputs } = await sessionInputs(clone);
  const data = await getIssue(clone.repo, issue, clone.opts);
  const { trusted: t } = await sessionGates("issue", { repo: clone.repo, issue, label: inputs.objectiveLabel, opts: clone.opts, data, what: `#${issue} is not given to this session` });
  const file = resolve(flags.out || sessionIssueFile(clone.dir));
  // In the session's hand-off directory, the plan beside the issue, only when it was made from this text
  // (objective-trust.mjs planTextState, as a work stage hands its harness): after an edit the session plans again from
  // the new text. No plan.md from an earlier run stays, even when the plan cannot be read: it goes before anything else.
  const planFile = flags.out ? null : join(dirname(file), "plan.md");
  const ledgerFile = flags.out ? null : join(dirname(file), PLAN_FILE);
  if (planFile) rmSync(planFile, { force: true });
  if (ledgerFile) rmSync(ledgerFile, { force: true });
  // An edit since the plan is judged by the edit check on the gateway alone (a session has no stage harness here).
  const { posted, state } = planFile ? await planStateNow(clone.repo, issue, t, clone.opts, {}, () => openEditCheck({ inputs })) : {};
  // The edit check's call, outside any stage: the CLI's decisions comment (decision-spend.mjs).
  await flushDecisionSpend(clone.repo, clone.opts, { role: "cli" });
  mkdirSync(resolve(file, ".."), { recursive: true });
  const given = inFiles({ issue, issueTitle: t.issueData.title, issueBody: t.issueData.body });
  writeFileSync(file, given["issue.md"]);
  // The acceptance entries by the ids the plan ledger names them by (ledger.mjs entriesIn), beside the issue.
  if (!flags.out) writeFileSync(join(dirname(file), ENTRIES_FILE), given[ENTRIES_FILE]);
  log(`#${issue}: written by ${t.people.map(([role, login]) => `${role} ${login}`).join(", ")}; ${file}`);
  // A foundation Objective (`pendulum:foundation`, vouched for as the review job vouches for it): its review has two passes.
  const found = await foundationTrusted(clone.repo, issue, t.labels, clone.opts);
  if (!found.ok) log(`#${issue}: ${found.reason}. ${found.fix} Until then post-review posts no review for it.`);
  else if (found.foundation) log(`#${issue}: a foundation Objective (pendulum:foundation): its review runs the foundation pass too`);
  if (!planFile) return 0;
  // The ledger whatever the text: its booked items stand after any edit, and the session revises it (ledger.mjs revise).
  if (posted?.ledger) writeFileSync(ledgerFile, planIn(posted.ledger));
  const plan = state === "same" ? (posted.text ?? null) : null;
  if (plan !== null) writeFileSync(planFile, plan);
  log(plan !== null ? `#${issue}: its plan in ${planFile}` : state === "unplanned" ? `#${issue}: no plan yet` : `#${issue}: the plan comment was not made from this text, so no plan.md: plan from the issue`);
  return 0;
}

/**
 * A session's hand-over directory: $PENDULUM_HANDOVER, else <git dir>/pendulum-handover; `<dir>.json` records what it
 * was laid as. Refused outside the clone's git directory, where nothing in it could be committed or swept by mistake.
 */
export function sessionHandoverDir(dir, env = process.env) {
  const gitDir = sh("git", ["-C", dir, "rev-parse", "--absolute-git-dir"]);
  const own = join(gitDir, "pendulum-handover");
  const hd = resolve(env.PENDULUM_HANDOVER || own);
  if (hd !== own) throw new Error(`PENDULUM_HANDOVER is ${hd}, not this clone's ${own}; unset it, and \`pendulum handover-dir\` uses ${own}`);
  return hd;
}

/** The record of a session's hand-over directory `hd` ({issue, state, published}), whichever issue it is for; null for none. */
const handoverRecord = (hd) => {
  try {
    const r = JSON.parse(readFileSync(`${hd}.json`, "utf8"));
    return Number.isSafeInteger(r?.issue) && /^[0-9a-f]{40,64}$/.test(r.state?.base) ? r : null;
  } catch {
    return null;
  }
};
const cloneGit = (dir) => (args, o = {}) => exec("git", ["-C", dir, ...args], { maxBytes: 64 * 1024 * 1024, ...o });
/** Which hand-over a directory was laid from, as its record keeps it: the published text's digest; null for none, or one applied. */
const laidFrom = (patch, applied) => (!applied && String(patch ?? "").trim() ? createHash("sha256").update(patch).digest("hex") : null);

/**
 * `pendulum handover-dir <issue>`: the session's hand-over directory (/pendulum:pendulum-run --here), its path printed on
 * stdout: an existing one for this issue named, never laid again over the session's edits, else made (sessionHandoverDir)
 * from the hand-over Pendulum published on the issue. One laid before Pendulum published anew, or before someone applied
 * it, is laid again, unless the session has edited it (then it is refused, naming both). No GitHub write.
 */
async function handoverDirForSession(issue, flags) {
  const clone = sessionClone(flags);
  const { inputs } = await sessionInputs(clone);
  await primeSelf(clone.opts);
  await readAppIdFor(clone.repoFull, process.env, clone.opts.token);
  const published = (await handoverPosted(clone.repo, issue, clone.opts))?.patch ?? null;
  const applied = !!published && (await handoverApplied(clone.repo, issue, clone.opts));
  const hd = await sessionHandoverFor(clone.dir, issue, { published, applied, protectedList: protectedPaths(inputs.protectedAdditions) });
  process.stdout.write(`${hd}\n`);
  return 0;
}

/**
 * `pendulum handover-dir`'s decision in clone `dir`: the directory as it stands for `issue` when it was laid from
 * `published` as it stands (`applied`: someone who can write took its label off); laid again when that has changed
 * and the session has not edited it; else made.
 */
export async function sessionHandoverFor(dir, issue, { published = null, applied = false, protectedList, env = process.env }) {
  const hd = sessionHandoverDir(dir, env);
  const rec = handoverRecord(hd);
  if (rec?.issue === issue && existsSync(hd) && rec.published !== laidFrom(published, applied)) {
    const tmp = mkdtempSync(join(tmpdir(), "pendulum-handover-dir-"));
    try {
      // Edited: what it holds is no longer what was laid (a pending conflict, untouched, is no edit).
      const read = await readHandover(hd, env, rec.state);
      const built = await handoverBuild(cloneGit(dir), { base: rec.state.base, ...read, index: join(tmp, "handover.index"), protectedList });
      if (!built.ok || built.patch !== rec.state.current) throw new Error(`#${issue}'s hand-over on the issue has changed since ${hd} was laid (published anew, or applied), and this session has edited it; deliver it first, or remove ${hd} and ${hd}.json to lay it afresh`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    dropSessionHandover(dir, issue, env);
  }
  if (handoverRecord(hd)?.issue === issue && existsSync(hd)) return hd;
  return makeSessionHandover(dir, issue, { published, applied, protectedList, env });
}

/**
 * A session's hand-over directory made in clone `dir` for `issue`, as a stage's $PENDULUM_HANDOVER is (handoff.mjs):
 * HEAD's files on the protected paths, base B, with `published` (the hand-over Pendulum published) laid onto them
 * (outbox.mjs handoverLay). One that conflicts with HEAD is not laid; it is saved beside it as `<dir>.patch`, for the
 * session to redo. Another issue's directory there is refused, never laid over. Returns the directory.
 */
export async function makeSessionHandover(dir, issue, { published = null, applied = false, protectedList, env = process.env }) {
  const hd = sessionHandoverDir(dir, env);
  const other = handoverRecord(hd);
  if (other && other.issue !== issue && existsSync(hd)) throw new Error(`${hd} holds #${other.issue}'s hand-over; deliver #${other.issue} first, or remove ${hd} and ${hd}.json`);
  const tmp = mkdtempSync(join(tmpdir(), "pendulum-handover-dir-"));
  try {
    const lay = await handoverLay(cloneGit(dir), { tree: "HEAD", published, applied, index: join(tmp, "lay.index"), against: "HEAD", protectedList });
    if (lay.problem) throw new Error(`no hand-over directory: ${lay.problem}`);
    rmSync(`${hd}.json`, { force: true });
    rmSync(`${hd}.patch`, { force: true });
    await layHandover(hd, lay, env);
    if (lay.conflict) {
      writeFileSync(`${hd}.patch`, published);
      log(`#${issue}: the hand-over Pendulum published ${lay.conflict}, so it is not in ${hd}: redo it there, with ${hd}.patch as reference`);
    }
    writeFileSync(`${hd}.json`, `${JSON.stringify({ issue, state: handoverState(lay), published: laidFrom(published, applied) })}\n`);
    return hd;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The hand-over a session left in its hand-over directory (handoverDirForSession), as handoff.mjs handoverOutcome
 * gives it: built in the clone (`dir`, whose objects hold what was laid) from what the directory holds. undefined when
 * the session made none for `issue`; {problem} when its record stands and the directory is gone.
 */
export async function sessionHandover(dir, issue, { protectedList, env = process.env, scratch }) {
  const hd = sessionHandoverDir(dir, env);
  const rec = handoverRecord(hd);
  if (rec?.issue !== issue) return undefined;
  const read = await readHandover(hd, env, rec.state);
  if (read.gone) return { problem: HANDOVER_GONE };
  return handoverOutcome(rec.state, await handoverBuild(cloneGit(dir), { base: rec.state.base, ...read, index: join(scratch, "handover.index"), protectedList }));
}

/** After `issue`'s delivery, its session hand-over directory goes (another issue's stays): the next session lays it afresh. */
export const dropSessionHandover = (dir, issue, env = process.env) => {
  const hd = sessionHandoverDir(dir, env);
  if (handoverRecord(hd)?.issue !== issue) return;
  for (const f of [hd, `${hd}.json`, `${hd}.patch`]) rmSync(f, { recursive: true, force: true });
};

/** Why `pendulum deliver` posts a hand-over it did not run (hereValidates false). */
export const HERE_UNSANDBOXED = "this route runs commands without a sandbox";

/**
 * Whether `pendulum deliver` may run its validation on a hand-over (#1105): only when the session's working tree holds
 * exactly the hand-over's files already, so running them adds nothing the session's own unsandboxed commands did not.
 * `kept` and `tree`: {path: {mode, id} | null (none there)}, git's blob ids, for the hand-over's files and the tree's.
 */
export const hereValidates = (kept, tree) =>
  Object.entries(kept).every(([f, k]) => {
    const t = tree[f] ?? null;
    return k === null ? t === null : !!t && t.mode === k.mode && t.id === k.id;
  });

/** The hand-over's files (outbox.mjs checkHandover `kept`) as git's blob ids in clone `dir`: {path: {mode, id} | null}. */
async function keptIds(dir, kept) {
  const out = {};
  for (const [f, e] of Object.entries(kept)) {
    const r = e ? await cloneGit(dir)(["hash-object", "--no-filters", "--stdin"], { input: e.bytes }) : null;
    out[f] = e ? { mode: e.mode, id: r.code === 0 ? r.stdout.trim() : null } : null;
  }
  return out;
}

/** What clone `dir`'s working tree holds at each of `paths`, as git's blob ids: {path: {mode, id} | null}; anything but a regular file is mode "other". */
async function treeIds(dir, paths) {
  const out = {};
  for (const f of paths) {
    const st = lstatSync(join(dir, f), { throwIfNoEntry: false });
    if (!st) out[f] = null;
    else if (!st.isFile()) out[f] = { mode: "other", id: null };
    else {
      const r = await cloneGit(dir)(["hash-object", "--no-filters", "--", f]);
      out[f] = { mode: st.mode & 0o111 ? "100755" : "100644", id: r.code === 0 ? r.stdout.trim() : "" };
    }
  }
  return out;
}

/**
 * `pendulum deliver <issue>`: Pendulum's half of an Objective worked in a session (/pendulum:pendulum-run --here). The session
 * committed on pendulum/<issue> in this clone and left its hand-off files in --out (default <git dir>/pendulum-out);
 * Pendulum checks the issue's author, last editor and latest title renamer (objective-trust.mjs: a Block, nothing pushed,
 * when one cannot vouch for it), checks the protected paths, pushes, opens or updates the PR from pr.md, posts the plan comment, the
 * replies and the note, and applies the exit record. Returns the process exit code.
 */
async function deliver(issue, flags) {
  const card = { reporter: null, applied: null };
  let stop = null;
  try {
    return await deliverOn(issue, flags, card);
  } catch (e) {
    stop = clip(String(e?.message || e));
    throw e;
  } finally {
    if (card.reporter) await endDelivery(card.reporter, issue, card.applied, stop);
  }
}

/**
 * Ends deliver's comment (progressReporter stage `deliver`) with its exit line, as a stage's ends (worker.mjs
 * finishNow): the exit deliver applied (session.mjs appliedExit), else `stopped` with what stopped it (`stop`), so the
 * card never reads as running. Every line asked lands before it returns.
 */
export async function endDelivery(progress, issue, applied, stop) {
  const exit = stop === null && applied ? applied.exit : "stopped";
  const reason = stop ?? applied?.reason ?? "";
  await progress(`exit: ${exit}${reason ? ` (${reason})` : ""}`, endStep({ issue, exit, reason, applied }));
  await progress.settled?.();
}

/** deliver's comment (`extra`: progressReporter's other options), stage `deliver`: no spend line, no stage (deliverOn). */
export const deliveryCard = (repo, issue, opts, extra = {}) => progressReporter(repo, issue, opts, { ...extra, stage: "deliver", soFar: null });

/**
 * deliver's work. `card`: its comment (deliveryCard), made only when it has a record to write (a plan answer judged in this run, a
 * plan-time ask, a move of the PR's branch onto the default branch, #1127), and the exit applied, which ends it. The
 * comment is stage `deliver`, never `work`: the session ran the work, so it is no stage, and neither `pendulum report`
 * nor the finish card counts it (a `--here` run is not counted, skills/pendulum-score); its records read as any
 * progress comment's (logic.mjs ownRecords, updates.mjs movesOf).
 */
async function deliverOn(issue, flags, card) {
  const clone = sessionClone(flags);
  const { dir, opts } = clone;
  const repo = labelScope(clone.repo);
  const branch = `pendulum/${issue}`;
  const current = sh("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]);
  if (current !== branch) throw new Error(`the clone is on ${current}; deliver runs on ${branch}`);
  // Run from a session (/pendulum:pendulum-run --here): the developer's explicit choice to run commands unsandboxed
  // (backend.mjs LOCAL `command`), and the App's key is not read here: notices post with this token.
  runHere();
  if (process.env.PENDULUM_LOCAL_APP_ID) log("notices post with your own token here, so their @mention notifies no one; the App posts them only for serve and run");
  const { defaultBranch, inputs } = await sessionInputs(clone);
  await readAppIdFor(repo.full, process.env, opts.token);
  const issueNow = await getIssue(repo, issue, opts);
  // The worker's checks, made again here: the body the session read may have been edited since by someone who cannot
  // push; the activation clock is read before the checked text, as the worker does.
  const { labeledAt, trusted } = await sessionGates("deliver", { repo, issue, label: inputs.objectiveLabel, opts, data: issueNow, what: "nothing was delivered", block: { notify: inputs.notify, maxParts: inputs.maxParts } });
  if (!trusted.ok) {
    log(`#${issue}: blocked, nothing pushed: ${trusted.reason}`);
    return 1;
  }
  const { issueData } = trusted;
  // The text the session planned from is the issue.md `pendulum issue` gave it: changed since, nothing is delivered, and
  // the session reads the issue again. That text is the plan's record (objective-trust.mjs planGate); with no issue.md
  // here (written elsewhere with --out), the plan comment keeps the record it has (handoff.mjs planSync).
  const given = (() => {
    try {
      return readFileSync(sessionIssueFile(dir), "utf8");
    } catch {
      return null;
    }
  })();
  if (givenChanged(given, issue, issueData)) throw new Error(`nothing was delivered: the Objective's title or body changed after this session read it; run \`pendulum issue ${issue}\` again and make the plan again from the new text`);
  // An edit since the plan the edit check keeps (as `pendulum issue` judged it, on the gateway alone) keeps the plan's own
  // record, its text the baseline the next edit is judged against; else the text the session was given.
  const kept = given === null ? null : await planStateNow(repo, issue, trusted, opts, {}, () => openEditCheck({ inputs }));
  await flushDecisionSpend(repo, opts, { role: "cli" });
  const planRecord = given === null ? null : kept.state === "same" && kept.record && kept.record.sha256 !== trusted.sha ? { ...kept.record, label: labeledAt } : { sha256: trusted.sha, label: labeledAt, text: recordText({ ...issueData, labels: trusted.labels }) };
  const out = resolve(flags.out || process.env.PENDULUM_OUT || resolve(dir, sh("git", ["-C", dir, "rev-parse", "--git-dir"]), "pendulum-out"));
  const { files, refused } = await readOut({ out }, process.env);
  if (refused.length) log(`hand-off files refused: ${refused.join(", ")}`);
  const record = exitFromOut(files) || { exit: "blocked", reason: "the session left no exit record ($PENDULUM_OUT/exit.json)", questions: [] };
  // An issue body or a plan that needs another repository (one-repo.mjs), or a plan proof no stage here can run
  // (proofs.mjs), is the owner's Question: the plan comment and
  // the Question go up, and nothing is pushed. As in the worker, a repository the maintainers' comments answer (as the
  // plan-answer check judges them) since Pendulum asked (its own progress record, written as this token's login) is not asked again, and the ask is recorded
  // for the next run.
  const planText = typeof files["plan.md"] === "string" ? files["plan.md"] : await currentPlan(repo, issue, opts).catch(() => null);
  const asking = await findPr(repo, branch, opts).catch(() => null);
  await primeSelf(opts);
  const refusedPlan = planRefusal(await listComments(repo, issue, opts), issue);
  if (refusedPlan) {
    await applyExit(repo, { maxParts: inputs.maxParts, issue, pr: asking, exit: "blocked", reason: refusedPlan.reason, cause: "setup", fix: refusedPlan.fix, notify: inputs.notify, stage: "work" }, opts);
    log(`#${issue}: blocked: ${refusedPlan.reason}`);
    return 1;
  }
  const ownComments = await listComments(repo, issue, opts).catch(() => []);
  const askedAt = planAskedOf(ownComments, { issue, self: selfLogin() });
  // Whether the comments since the ask answer it is the plan-answer check's to judge, as in the worker; no verdict keeps it open.
  // With no decider (decision_route off, or no gateway key here) no reply can answer it: the Question says so (planNeeds `off`).
  const planCheck = openPlanAnswerCheck({ inputs });
  const decided = await objectiveDecisions(repo, { issue, prNumber: asking?.number ?? null }, opts).catch(() => []);
  const proofEntries = acceptanceEntries(issueData.body);
  const recorded = planDecidedOf(ownComments, { issue, self: selfLogin() });
  const answered = await judgedAnswers(askedAt, decided, { source: repo, label: inputs.objectiveLabel, check: planCheck, issue, entries: proofEntries, decided: recorded });
  // One progress comment for both records, posted only when there is one to write: an answer judged in this run (a
  // recorded one is already on a comment) or an ask.
  const judgedNow = new Map([...answered].filter(([k, d]) => recorded[k] !== d));
  const report = () => (card.reporter ??= deliveryCard(repo, issue, opts));
  if (judgedNow.size) await report().planDecided(judgedNow);
  await flushDecisionSpend(repo, opts, { role: "cli" });
  const named = declaredQuestion(issueData.body, { source: repo, label: inputs.objectiveLabel });
  const needs = named ? { reason: named, repos: [] } : planNeedsOf(planText, { source: repo, label: inputs.objectiveLabel, answered, off: planCheck.off });
  // A proof the session's plan.json states that no stage here can run is the other plan-time Question (lib/proofs.mjs), as in the worker.
  // An entry a maintainer decision answered (the plan-answer check, as for a repository) is no Question, whatever its plan says.
  // The session ran its commands in no sandbox of Pendulum's, so no host is out of a stage proof's reach (`hosts` unset).
  const facts = proofFacts({ validation: inputs.validation, ciChecks: inputs.ciChecks, withChecks: BACKENDS.local.gate.commandsWithChecks, decided: decidedEntries(answered, proofEntries), off: planCheck.off, issue });
  const unproved = named || typeof files[PLAN_FILE] !== "string" ? [] : unprovable(planProofsIn(files[PLAN_FILE]), proofEntries, facts);
  const planNeeds = [needs.reason, proofQuestion(unproved, facts)].filter(Boolean).join("; ");
  if (planNeeds) {
    await planSync(repo, issue, opts, planRecord)(files["plan.md"], files[PLAN_FILE] ?? null);
    await postNote(repo, issue, files["note.md"], opts);
    const asked = { maxParts: inputs.maxParts, issue, pr: asking, exit: "question", reason: planNeeds, notify: inputs.notify, stage: "work", askOnIssue: true };
    card.applied = appliedExit(asked, await applyExit(repo, asked, opts));
    const askedKeys = [...(needs.repos ?? []), ...unproved.map((u) => askKey(u))];
    if (askedKeys.length) await report().planAsked(askedKeys);
    log(`#${issue}: question at plan time (${planNeeds}); nothing pushed`);
    return 1;
  }
  // A plan past max_parts (ledger.mjs partsBlock, #1325) Blocks before anything is pushed while the branch holds no
  // commit of its part (none ahead of the default branch), as in the worker; the session ran before Pendulum saw its
  // plan, so this is the earliest point on this route. A built part delivers; a later part's cap is reconcile's.
  const unbuilt = (() => {
    try {
      return Number(sh("git", ["-C", dir, "rev-list", "--count", `origin/${defaultBranch}..HEAD`])) === 0;
    } catch {
      return false;
    }
  })();
  const partsHold = unbuilt && partsBlock({ ledger: planOf(ownComments, issue)?.ledger ?? null, planText: files[PLAN_FILE], parts: mergedPartsOf(exitsOf(ownComments, issue).records ?? []).length, maxParts: inputs.maxParts });
  if (partsHold) {
    await planSync(repo, issue, opts, planRecord)(files["plan.md"], files[PLAN_FILE] ?? null);
    await postNote(repo, issue, files["note.md"], opts);
    const held = { maxParts: inputs.maxParts, issue, pr: asking, exit: "blocked", reason: partsHold.reason, cause: "work", notify: inputs.notify, stage: "work" };
    card.applied = appliedExit(held, await applyExit(repo, held, opts));
    log(`#${issue}: blocked at plan time (${partsHold.reason}); nothing pushed`);
    return 1;
  }
  // A Question that names no test of the Question rule is checked in the session before anything is delivered.
  if (record.unfounded?.length) throw new Error(`nothing was delivered: ${questionCheckPrompt(record, { file: true })} Then run deliver again.`);
  // The plan ledger, as on every route (worker.mjs, lib/ledger.mjs planExit): the session's plan.json checked against the
  // ledger on the plan comment, its claim (`delivers`) recorded on the exit's record for the merge to book, and the PR's
  // footer from what the ledger leaves. Checked before anything is pushed: a plan or claim fault the session made is its
  // own to fix here, as the worker's harness gets it back (#858), so nothing is delivered and the fault is printed with
  // the ids; only one with a `fix` (Pendulum's own) Blocks. One listing of the issue's comments decides it; a read that
  // fails ends the command, never "no ledger" or "no merged part".
  let end = deliverExit(record, inputs.ciChecks, facts.decided.map((d) => d.entry));
  const entries = acceptanceEntries(issueData.body);
  const comments = await listComments(repo, issue, opts);
  const priorExits = exitsOf(comments, issue).records ?? [];
  const planJson = files[PLAN_FILE] ?? null;
  const ledger = planOf(comments, issue)?.ledger ?? null;
  const plan = planExit({ ledger, planText: planJson, entries, claim: record.delivers, exit: end.exit, parts: mergedPartsOf(priorExits).length, pr: asking?.number ?? null, issue, merged: await donePrs(repo, planJson, ledger, opts), followed: mergedPartsOf(priorExits), facts, held: end.unprovenEntries });
  if (plan.fault && !plan.fix) throw new Error(`nothing was delivered: ${faultText(plan, entries)} Fix plan.json, or "delivers" in exit.json, in ${out}, naming entries and items only by these ids, then run deliver again.`);
  if (plan.kept?.length) log(keptLine(plan.kept));
  // Pendulum's push (lib/outbox.mjs): checked in its own mirror (protected paths, Git LFS), leased, read back.
  const tmp = privateTmp({ ...process.env });
  // The session's hand-over (handoff.mjs handoverChecker), checked in Pendulum's mirror once the branch is up.
  let handover;
  let checker;
  let ahead;
  try {
    const outbox = await openOutbox({ branch, defaultBranch, regenerate: inputs.regenerate, ahead: aheadRefs(comments, issue), checkout: dir, remote: `https://github.com/${repo.full}.git`, token: () => opts.token, agentEnv: process.env, local: true, protectedList: protectedPaths(inputs.protectedAdditions), setup: inputs.setup, setupContext: { env: process.env, roots: [dir] }, base: tmp.pendulum });
    // A merge Pendulum makes itself here (the default branch's workflow change, an unsynced checkout) carries the
    // identity of the token that pushes it, as on every other route.
    outbox.author = commitAuthor(await gitIdentity(null, opts.token));
    // A move of the PR's branch onto the default branch this delivery pushes (the session's rebase, Pendulum's merge as
    // it pushes) goes on this run's progress comment, made only then, and is counted, as on every route (#1127, updates.mjs).
    outbox.onMoved = moveRecorder({ repo, issue, branch: defaultBranch, progress: { moved: (m) => report().moved(m), settled: () => report().settled() }, prOf: () => asking?.number ?? null, notify: inputs.notify, log }, opts);
    if (!(await outbox.push())) throw new Error(`nothing was delivered: ${outbox.error}`);
    // #1729: a branch built on a commit the default branch lacks (its blocker's, outbox.mjs box.carried) gets no ready
    // mark and no review here; a work stage of Pendulum's moves its own commits onto the default branch first.
    const builtOn = await outbox.carried();
    if (builtOn) throw new Error(`the branch is pushed, nothing else was delivered: it is built on ${builtOn.slice(0, 7)}, a commit of its blocker's pull request that ${defaultBranch} does not have; Pendulum moves its own commits onto ${defaultBranch} once every Blocked-by issue has closed`);
    const protectedList = protectedPaths(inputs.protectedAdditions);
    const read = () => sessionHandover(dir, issue, { protectedList, scratch: tmp.pendulum });
    checker = handoverChecker(read, outbox, () => null, async () => {
      const t = await read();
      return typeof t === "string" && t ? t : null;
    }, undefined, referenceReader(repo, opts));
    // A session validates a new hand-over with its change applied before publishing it (#1105): the
    // repository's validation commands in a scratch clone of this clone's HEAD with it laid over (checkout.mjs
    // scratchRun). A red of its own is the session's to fix, as a plan fault is: nothing else is delivered.
    async function checked() {
      const h = await checker.now({ hold: true });
      if (checker.refused()) throw new Error(`the branch is pushed, nothing else was delivered: ${checker.refused()}; fix it and run deliver again`);
      return h;
    }
    handover = await checked();
    const h = checker.held() ? await checker.toValidate() : null;
    if (h?.faults.length) throw new Error(`the branch is pushed, nothing else was delivered: the hand-over's \`uses:\` references do not all resolve:\n${h.faults.map((f) => `- ${f}`).join("\n")}\nfix the hand-over under ${sessionHandoverDir(dir)} and run deliver again`);
    if (h) {
      const commands = inputs.validationRun;
      // This route runs commands without a sandbox: a hand-over is run only when this clone's working tree holds exactly
      // its files already (the session's own commands ran on them); else it goes out unvalidated, for the next stage's.
      const here = hereValidates(await keptIds(dir, h.kept), await treeIds(dir, Object.keys(h.kept)));
      if (!commands.length) checker.record(h.text, { skipped: "the repository declares no validation commands" }, h.patch);
      else if (!here) checker.record(h.text, { skipped: HERE_UNSANDBOXED }, h.patch);
      else {
        log(`#${issue}: validating the hand-over (${h.files.join(", ")}) with ${commands.length} command(s), in a scratch clone of this clone's HEAD`);
        const v = await validateHandover(dir, commands, h, checker, { env: process.env, timeoutMs: remainingMs(stageDeadline(Date.now(), inputs.timeoutMinutes)), install: installCommand(dir, inputs.install), tools: installTools(dir, inputs.install), follow: handoverFollow(inputs, { installTree: dir, sandboxed: false }) });
        if (v.problem) throw new Error(`the branch is pushed, nothing else was delivered: the hand-over could not be validated with it applied: ${v.problem}; run deliver again`);
        // Worded from the red's kind: its media, commands that passed without it (`compared`), or its own setup or install.
        const failed = v.red?.failures.map((f) => `\`${f.plain}\``).join(", ");
        const red = v.red?.media ? `the hand-over carries ${v.red.media.join(", ")} as Git LFS pointer(s) to objects this clone's store lacks` : v.red?.compared ? `with the hand-over applied, ${failed} failed, though not without it` : `with the hand-over applied, ${failed} failed`;
        if (v.red) throw new Error(`the branch is pushed, nothing else was delivered: ${red}; fix the hand-over under ${sessionHandoverDir(dir)} and run deliver again`);
      }
      handover = await checked();
    }
    if (checker.held()) throw new Error(`the branch is pushed, nothing else was delivered: ${HANDOVER_HELD}; run deliver again`);
    ahead = (await outbox.delta()).count;
  } finally {
    dropOwned(tmp.pendulum);
  }
  // Nothing pushed but a hand-over: no PR can carry it, so it goes on the issue and the Objective Blocks, as on every route.
  const openNow = await findPr(repo, branch, opts).catch(() => null);
  const only = !ahead && !openNow && handover ? decideExit({ harness: { ok: true }, pr: null, commits: 0, record, handoverOnly: true }) : null;
  async function publishDelivery() {
    const written = checker.written();
    // A hand-over the session withdrew ("") with no PR to say so: the issue's comment and label say it.
    if (!ahead && !openNow && handover === "") await handoverOnIssue(repo, { issue, handover, defaultBranch, written }, opts);
    await planSync(repo, issue, opts, planRecord)(files["plan.md"], files[PLAN_FILE] ?? null);
    if (only?.handoverOnly) {
      await handoverOnIssue(repo, { issue, handover, defaultBranch, written }, opts);
      return null;
    }
    const open = await findPr(repo, branch, opts).catch(() => null);
    // The ledger goes on the plan comment as it stands now, which planSync may have just posted.
    if (plan.write) await writeLedger(repo, issue, plan.ledger, opts, await listComments(repo, issue, opts));
    if (plan.fault && end.exit !== "blocked") end = { exit: "blocked", reason: plan.fault, cause: plan.fix ? "pendulum" : "work", ...(plan.fix ? { fix: plan.fix, next: "replan" } : {}) };
    const closes = closesWith(plan.ledger, priorExits, open?.number ?? null, plan.delivers ?? (open ? claimOf(priorExits, open.number) : []));
    return publishPr(repo, { branch, base: defaultBranch, issue, issueTitle: issueData.title, prText: files["pr.md"], splitPart: !closes, pr: open, handover, written }, opts);
  }
  // Only a matching write acknowledges a session edit (#875), including a hand-over posted without a PR.
  let pr = await publishDelivery().finally(() => {
    if (checker.settled()) {
      dropSessionHandover(dir, issue);
      if (handover) log(`#${issue}: hand-over posted on the issue`);
    } else log(`#${issue}: the hand-over comment was not written; ${sessionHandoverDir(dir)} is kept: run \`pendulum deliver\` again to send it`);
  });
  if (only?.handoverOnly) {
    const blocked = { maxParts: inputs.maxParts, issue, pr: null, exit: only.exit, reason: only.reason, cause: only.cause, notify: inputs.notify, stage: "work" };
    card.applied = appliedExit(blocked, await applyExit(repo, blocked, opts));
    log(`#${issue}: blocked: ${only.reason}`);
    return 1;
  }
  const replied = await deliverReplies(repo, pr, issue, files["replies.json"], opts);
  await postNote(repo, issue, files["note.md"], opts);
  if (end.exit === "delivered") {
    pr = await markReady(repo, pr, opts);
    // The label from a person's token fires the Action's review job, as the App's does.
    await askReview(repo, pr, opts);
  }
  const fix = end.deniedHosts ? BACKENDS.local.sandbox.deniedFix(end.deniedHosts) : (end.fix ?? null);
  const ended = { maxParts: inputs.maxParts, issue, pr, exit: end.exit, reason: end.reason, question: end.question ?? "", cause: end.cause, fix, next: end.next ?? null, notify: inputs.notify, stage: "work", delivers: plan.delivers };
  card.applied = appliedExit(ended, await applyExit(repo, ended, opts));
  log(`#${issue}: ${end.exit}; PR #${pr.number} ${pr.html_url}${replied ? `; ${replied} repl${replied === 1 ? "y" : "ies"} posted` : ""}`);
  return end.exit === "delivered" ? 0 : 1;
}

/**
 * The exit `pendulum deliver` applies from the session's exit record: its own, except that one naming unproven
 * acceptance entries Blocks instead (logic.mjs unprovenBlocked, #792), so it never gets the ready mark or review label.
 */
export const deliverExit = (record, ciChecks = [], answered = []) => unprovenBlocked(record, ciChecks, answered) ?? { ...(record.exit === "question" ? openQuestion(record) : { exit: record.exit, reason: record.reason }), cause: "work" };

/**
 * The session's replies (replies.json) on delivery, posted as the review stage's answer pass posts them: only to the open
 * findings of Pendulum's own reviews on the PR (session.mjs ownReviewIds, unaddressedReviewComments). A reply to any
 * other comment is not posted, and the log says how many and which: a stranger's comment, a finding already answered,
 * or a review by an App this login cannot tell is Pendulum's (the Action's own App, say); every reply, when the PR's
 * review comments cannot be read. Returns how many were posted.
 */
export async function deliverReplies(repo, pr, issue, text, opts) {
  const prNumber = pr.number;
  let open;
  let unread = null;
  try {
    open = await unaddressedReviewComments(repo, prNumber, null, { ...opts, reviewIds: await ownReviewIds(repo, prNumber, issue, opts) });
  } catch (e) {
    open = [];
    unread = String(e?.message || e).slice(0, 120);
  }
  const allowed = open.map((c) => c.id);
  const named = (() => {
    try {
      const list = JSON.parse(String(text ?? ""));
      return Array.isArray(list) ? [...new Set(list.map((r) => String(r?.id ?? "")).filter(Boolean))] : [];
    } catch {
      return [];
    }
  })();
  const dropped = named.filter((id) => !allowed.some((a) => String(a) === id));
  if (dropped.length) {
    const which = `${dropped.slice(0, 10).map((id) => id.slice(0, 40)).join(", ")}${dropped.length > 10 ? ", …" : ""}`;
    const why = unread ? `the PR's review comments could not be read (${unread})` : "not an open finding of a review this login can tell is Pendulum's own";
    log(`PR #${prNumber}: ${dropped.length} repl${dropped.length === 1 ? "y" : "ies"} not posted (${which}): ${why}`);
  }
  return (await postAnswers(repo, { prNumber, issue, head: pr.head.sha, text, findings: open }, { ...opts, person: true })).length;
}

/**
 * The body of the pull request `pendulum handover <issue> --push` opens: it names the Objective (Refs, not Closes: the
 * Objective's own PR closes it), links Pendulum's hand-over comment, and says the person read the change before pushing.
 */
export function handoverPrBody({ issue, url = "", defaultBranch = "", base = "", order = { pr: null } }) {
  return [
    `Refs #${issue}`,
    "",
    `The change to protected paths Pendulum handed over for #${issue}: Pendulum never pushes a protected path, so a person applies it. ${url ? `Pendulum's hand-over comment: ${url}` : `Pendulum's hand-over comment is on #${issue}.`}`,
    "",
    `Derived from: that hand-over, checked against \`${defaultBranch}\`${base ? ` at ${base}` : ""} and applied there exactly.`,
    `Depends on: ${order.pr ? `PR #${order.pr}, the Objective's own, which it applies after: it merged first${order.mergedAt ? `, at ${order.mergedAt}` : ""}.` : `no other PR: the hand-over is the whole change of #${issue}.`}`,
    "",
    `The person who pushed this branch reviewed the change before pushing it: \`pendulum handover ${issue}\` showed it, and \`pendulum handover ${issue} --push\` committed and pushed it only once the hand-over was exactly the diff shown.`,
  ].join("\n");
}

/**
 * The hand-over `pendulum handover` may apply, or a refusal (an Error whose message says why; nothing is changed then).
 * The label must have been applied. A person must have applied it themselves. Trusted are only:
 *  - the Pendulum App named by --app, PENDULUM_LOCAL_APP_ID or the repository or shared organization variable
 *    PENDULUM_APP_ID, known by GitHub's own `performed_via_github_app` on the comment (that id, and the author being
 *    that App's `<slug>[bot]`). An App's comment is never trusted without the id, and the comment's own App id is never
 *    offered as the value to pass;
 *  - a person (an author whose `type` is not Bot) whose repository permission, read from GitHub now, is write, maintain or admin; local
 *    mode's operator, who posts Pendulum's comments, is one.
 * `github-actions[bot]` (the job token, which any workflow can post as) is refused outright, and so is a permission
 * that cannot be read: there is no fallback. The newest trusted comment wins; with none, the newest one's refusal is
 * given. Returns {patch, who, url, at, app?}.
 */
export async function trustedHandover(repo, issue, opts, { appId, localAppId } = {}) {
  let events;
  try {
    events = (await rest(`repos/${repo.full}/issues/${issue}/timeline?per_page=100`, { ...opts, paginate: true })) || [];
  } catch (e) {
    throw handoverRefusal(`#${issue}'s timeline could not be read (${String(e?.message || e).slice(0, 120)}), so who applied ${HANDOVER_LABEL} is unknown`);
  }
  const comments = labelersOf(events).size ? await listComments(repo, issue, opts) : [];
  // Candidate by candidate: a person's permission is read, now, only when the verdict reaches their comment (an Error
  // when it could not be read).
  const permissions = new Map();
  const settings = { appId, localAppId };
  for (;;) {
    const v = handoverVerdict({ issue, repoFull: repo.full, events, comments, permissions, ...settings });
    if (v.read) {
      const listed = await repositoryVariables(repo, { ...opts, organization: v.read === "organization", noRateWait: true, deadlineAt: Date.now() + APP_ID_READ_MS, signal: AbortSignal.timeout(APP_ID_READ_MS) }).catch(() => null);
      settings[v.read] = listed?.vars ?? null;
      continue;
    }
    if (!v.need) return v;
    permissions.set(v.need, await collaboratorPermission(repo, v.need, opts).catch((e) => (e instanceof Error ? e : new Error(String(e)))));
  }
}

const handoverRefusal = (why) => Object.assign(new Error(why), { refusal: true });
const labelersOf = (events) => new Set(events.filter((e) => e.event === "labeled" && e.label?.name === HANDOVER_LABEL).map((e) => e.actor?.login).filter(Boolean));
const appSource = (source) => source === "repository" || source === "organization" ? `the ${source} variable ${APP_ID_VARIABLE}` : source;

/**
 * Only an absent variable in a successful repository list lets an organization variable decide. A 404 reading
 * one variable by name could also mean that the token cannot read it. Never infer the id from a comment.
 */
function handoverApp({ appId, localAppId, repository, organization }) {
  const named = (value, source) => {
    const id = appIdOf(value);
    return id ? { id, source } : { problem: "invalid", why: `${appSource(source)} does not name a valid App id` };
  };
  if (appId != null && appId !== "") return named(appId, "--app");
  if (localAppId) return named(localAppId, "PENDULUM_LOCAL_APP_ID");
  for (const [source, vars] of Object.entries({ repository, organization })) {
    if (vars === undefined) return { read: source };
    if (!vars) return { problem: "unreadable", why: `could not read the ${source} variable ${APP_ID_VARIABLE}` };
    if (Object.hasOwn(vars, APP_ID_VARIABLE)) return named(vars[APP_ID_VARIABLE], source);
  }
  return { problem: "unset", why: `neither the repository nor its organization sets ${APP_ID_VARIABLE} for this repository` };
}

/**
 * Judge the marked comments newest first. Ask for a variable list only for an App comment, and for a person's
 * current permission only when their comment is reached. A missing App id never vouches for a bot.
 */
export function handoverVerdict({ issue, repoFull, events, comments, permissions, ...settings }) {
  const labelers = labelersOf(events);
  if (!labelers.size) throw handoverRefusal(`#${issue} carries no hand-over (nobody applied ${HANDOVER_LABEL})`);
  const marked = comments.filter((c) => (c.body || "").startsWith(`${handoverMarker(issue)}\n`));
  const trusted = marked.some((c) => c.performed_via_github_app) ? handoverApp(settings) : {};
  if (trusted.read) return trusted;
  const { id = null } = trusted;
  const candidates = marked.filter((c) => labelers.has(c.user?.login) || isPendulumApp(c, id)).reverse();
  const verdict = (c) => {
    const login = c.user?.login ?? "";
    const app = c.performed_via_github_app;
    if (login === JOB_TOKEN_LOGIN || app?.slug === "github-actions") return { why: `the hand-over comment is ${JOB_TOKEN_LOGIN}'s, which any workflow can post as; it never hands a change over` };
    if (app) {
      if (!id) return { why: "the hand-over comment is from an unverified GitHub App" };
      if (app.id !== id) return { why: `the hand-over comment is from the GitHub App ${app.slug}, not your Pendulum App (id ${id})` };
      if (!isPendulumApp(c, id)) return { why: `the hand-over comment came through your Pendulum App (id ${id}), but its author ${login} is not that App's bot` };
      return { who: `the Pendulum App ${login} (id ${id})`, app: trusted };
    }
    if (c.user?.type === "Bot") return { why: `the hand-over comment is ${login}'s, a bot that is not the Pendulum App you named` };
    if (!permissions.has(login)) return { need: login };
    const permission = permissions.get(login);
    if (permission instanceof Error) throw handoverRefusal(`${login}'s permission on ${repoFull} could not be read (${String(permission.message).slice(0, 120)}), so the hand-over comment is not trusted`);
    if (!HANDOVER_WRITERS.has(permission)) return { why: `${login}, who wrote the hand-over comment, cannot write to ${repoFull} (${permission || "no access"}); only Pendulum's App or someone who can write hands a change over` };
    return { who: `${login} (${permission} permission)` };
  };
  let first = null;
  for (const c of candidates) {
    const v = verdict(c);
    if (v.need) return v;
    if (!v.who) {
      first ??= v.why;
      continue;
    }
    const patch = handoverOf(c.body.slice(handoverMarker(issue).length + 1));
    if (!patch) throw handoverRefusal(`${c.user.login}'s hand-over comment on #${issue} carries no patch`);
    return { patch, ...v, url: c.html_url ?? "", at: c.updated_at ?? c.created_at ?? null };
  }
  const why = first ?? `#${issue} has no hand-over comment from anyone who applied ${HANDOVER_LABEL}`;
  if (trusted.problem) throw Object.assign(handoverRefusal(`${why}. ${trusted.why}. Name your Pendulum App with --app ID`), { appProblem: trusted.problem });
  throw handoverRefusal(why);
}

/**
 * `pendulum handover <issue> [--push] [--app ID]`: a person applies Pendulum's hand-over (handover.mjs) from their
 * clone, in two steps, and neither touches its working tree, index or HEAD: a handed-over file (`.claude/settings.json`,
 * a skill) never goes live in the session that is about to show it. The first takes the hand-over trustedHandover
 * accepts, says whose it is, checks it again here as Pendulum did (outbox.mjs checkHandover, against the default branch
 * as fetched now and the protected paths its workflow sets), prints git's own diff of it and stops. The second,
 * `--push`, takes and checks the hand-over again and goes on only when that diff is exactly the one shown, then builds
 * the commit from a scratch index. While the Objective's PR is open it pushes that commit onto the PR's branch (#1451:
 * the PR's own checks may need it, and it may need the PR) and takes the label off; else it pushes it to
 * `pendulum-handover/<issue>`, opens its pull request with `gh` and follows it to its merge (land.mjs). Nothing here runs a shell: every value goes to git or gh as one argument. Returns
 * the exit code (land.mjs LAND_EXIT).
 */
/** GitHub's guidance for many writes: at least a second between mutative requests (REST API docs, Rate limits). */
const PLAN_WRITE_GAP_MS = 1000;
/**
 * A secondary rate limit the client's own retries did not outlast: GitHub's guidance is to wait at least a minute and
 * back off exponentially. The longest wait is the hour its content-creation limit (500 an hour) counts over.
 */
const PLAN_LIMIT_WAIT_MS = 60_000;
const PLAN_LIMIT_WAIT_MAX_MS = 60 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * `pendulum file-plan <plan.json> [--check] [--release] [--json]` (#898, lib/file-plan.mjs): validates the plan and its
 * body files, then files its entries as Drafts with their relations, or releases them, or (--check) reads what is filed
 * and writes nothing. Writes as the person's own token (sessionToken), so the issues are theirs, as a trusted
 * Objective's must be. Returns the exit code: 0 done (filed, checked valid, released), 1 refused (a problem with the
 * plan, a release before it is all filed), 64 an unreadable file.
 */
async function filePlanCommand(planFile, flags) {
  // --json: stdout is the record alone (filePlanRecord, pendulum-file-plan/1); the log goes to stderr.
  if (flags.json) logTo(process.stderr);
  let plan;
  try {
    plan = JSON.parse(readFileSync(resolve(planFile), "utf8"));
  } catch (e) {
    process.stderr.write(`pendulum file-plan: ${planFile} is no readable JSON (${String(e?.message || e).slice(0, 160)})\n`);
    return 64;
  }
  const { repo, opts } = sessionClone(flags, { required: false });
  // The next commands repeat the plan and the --repo and --checkout this one was given.
  const where = `${flags.repo ? ` --repo ${shellWord(flags.repo)}` : ""}${flags.checkout ? ` --checkout ${shellWord(resolve(flags.checkout))}` : ""}`;
  const commands = { file: (extra) => `pendulum file-plan ${shellWord(planFile)}${where}${extra}`, status: `pendulum status${where}` };
  const done = (record, code) => {
    if (flags.json) process.stdout.write(`${JSON.stringify(record)}\n`);
    return code;
  };
  const said = (record) => {
    for (const line of planLines(record)) log(line);
  };
  const types = await ownerIssueTypes(repo, opts);
  const zone = zoneMarker(timeZoneName(machineZone()) ?? "UTC");
  // --release reads no body, so body files moved or edited after the filing do not hold it back.
  const { bodies, problems } = filePlanProblems(plan, planFile, { types, zone, release: Boolean(flags.release) });
  if (problems.length) {
    const record = filePlanRecord(plan, planFile, { checked: Boolean(flags.check), bodies, problems }, commands);
    const relativeTo = problems.some((p) => p.file) ? ` (body files are relative to ${dirname(resolve(planFile))})` : "";
    process.stderr.write(`pendulum file-plan: the plan cannot be filed; nothing was written${relativeTo}:\n${problems.map((p) => `- ${problemLine(p)}`).join("\n")}\nNext: ${record.next[0].command}\n`);
    return done(record, 1);
  }
  let lastWrite = 0;
  const write = async (what, fn) => {
    for (let wait = PLAN_LIMIT_WAIT_MS; ; wait = Math.min(wait * 2, PLAN_LIMIT_WAIT_MAX_MS)) {
      await sleep(Math.max(0, lastWrite + PLAN_WRITE_GAP_MS - Date.now()));
      lastWrite = Date.now();
      try {
        return await fn();
      } catch (e) {
        if (!e?.rateLimited) throw e;
        log(`${what}: GitHub's rate limit (HTTP ${e.status}); waiting ${Math.round(wait / 60_000)} min, then again`);
        await sleep(wait);
      }
    }
  };
  const perform = (s) => {
    if (s.read === "issues") return rest(`repos/${repo.full}/issues?state=all&per_page=100`, { ...opts, paginate: true });
    if (s.read === "issue")
      return rest(`repos/${repo.full}/issues/${s.number}`, opts).catch((e) => {
        // None by that number yet (404), or one deleted or moved (410, 301): the newest issue is behind it.
        if (e?.status === 404 || e?.status === 410 || e?.status === 301) return null;
        throw e;
      });
    // A host with no issue dependencies (or a token that may not read them) has no blockers to read; the write that
    // links one fails on its own.
    if (s.read === "blocked-by")
      return blockedByRelations(repo, s.number, opts).then(
        (r) => r.map((i) => i.number),
        (e) => {
          if (dependenciesRefused(e)) return [];
          throw e;
        },
      );
    if (s.read === "sub-issues") return rest(`repos/${repo.full}/issues/${s.number}/sub_issues?per_page=100`, { ...opts, paginate: true }).then((r) => (r || []).map((i) => i.number));
    if (s.write === "issue")
      return write(`filing ${s.key}`, () => rest(`repos/${repo.full}/issues`, { ...opts, method: "POST", body: { title: s.title, body: s.body, labels: s.labels, ...(s.type ? { type: s.type } : {}) } })).then((i) => {
        filedWhole(i, types, "file-plan");
        log(`filed #${i.number} ${s.key}`);
        return { number: i.number, id: i.id, url: i.html_url ?? null };
      });
    if (s.write === "blocked-by") return write(`#${s.number}'s blocker`, () => rest(`repos/${repo.full}/issues/${s.number}/dependencies/blocked_by`, { ...opts, method: "POST", body: { issue_id: s.blocker } }));
    if (s.write === "sub-issue") return write(`#${s.number}'s sub-issue`, () => rest(`repos/${repo.full}/issues/${s.number}/sub_issues`, { ...opts, method: "POST", body: { sub_issue_id: s.child } }));
    if (s.write === "undraft") return write(`releasing #${s.number}`, () => removeLabel(repo, s.number, DRAFT_LABEL, opts));
    throw new Error(`file-plan: unknown step ${JSON.stringify(s)}`);
  };
  if (flags.check) {
    const { filed } = await drive(filedPlanSteps(plan), perform);
    const record = filePlanRecord(plan, planFile, { checked: true, filed, bodies, relations: { ...relationsOf(plan, filed), added: 0 } }, commands);
    said(record);
    for (const line of planShapeLines(record.shape)) log(line);
    return done(record, 0);
  }
  if (flags.release) {
    const r = await drive(releasePlanSteps(plan), perform);
    const relations = { ...relationsOf(plan, r.filed), added: 0 };
    if (r.missing) {
      const missing = r.missing.map((key) => problemOf(key, "not-filed", `${key}: not filed and linked yet${r.filed.has(key) ? ` (#${r.filed.get(key).number} lacks a blocker or sub-issue by GitHub's count)` : ""}`));
      const record = filePlanRecord(plan, planFile, { filed: r.filed, bodies, relations, problems: missing, invalid: false }, commands);
      process.stderr.write(`pendulum file-plan: not released; nothing was changed. Not yet filed and linked: ${r.missing.join(", ")}.\nNext: ${record.next[0].command}\n`);
      return done(record, 1);
    }
    const record = filePlanRecord(plan, planFile, { filed: r.filed, bodies, relations, released: r.released }, commands);
    said(record);
    return done(record, 0);
  }
  // The labels the plan puts on, each made first where the repository lacks it.
  for (const name of new Set(plan.objectives.flatMap(planLabels))) await ensureLabel(repo, name, "ededed", "", opts);
  const r = await drive(filePlanSteps(plan, { zone, bodies }), perform);
  const record = filePlanRecord(plan, planFile, { filed: r.filed, created: r.created, bodies, relations: { planned: relationsOf(plan, new Map()).planned, added: r.relations, missing: 0 } }, commands);
  said(record);
  return done(record, 0);
}

/** An issue just filed (GitHub's answer `i`) checked for its type and one priority (#918): throws, naming it, when GitHub does not hold both. */
function filedWhole(i, types, cmd) {
  const missing = metaProblems(metaOf(i), types);
  if (missing.length) throw Object.assign(new Error(`pendulum ${cmd}: #${i.number} (${i.html_url}) was filed, but GitHub holds it without ${missing.join("; ")}: set it on the issue`), { filedIssue: i.number });
}

/**
 * `pendulum file-issue --title T --body FILE --priority P --type TYPE [--labels A,B] [--waiting REASON] [--parent NUMBER|none] [--untracked]` (#918): one issue, with its native
 * type (where the owner has issue types) and exactly one priority, as the person's own token (sessionToken). Refused,
 * writing nothing, when either is missing or not the owner's; the issue GitHub then holds is checked for both. Prints
 * its URL alone on stdout. In a repository with Pendulum's workflow the issue is a draft Objective by default
 * (filedLabels). That a draft is one, with the command that starts it (draftNote), is said on stderr, with the size
 * check (SIZE_CHECK), which an agent that filed without the pendulum-file skill has not read. `--parent NUMBER` links
 * it as that issue's sub-issue, `--parent none` says it stands alone (issue-meta.mjs parentGiven); an Objective filed
 * with neither is told so, with the command that links it (parentNote). Returns the exit code: 0 filed, 1 refused or filed incomplete (named), 64 an unreadable body file.
 */
async function fileIssueCommand(flags) {
  // stdout is the issue's URL alone: the log (a wait on GitHub's rate limit, say) goes to stderr.
  logTo(process.stderr);
  let body;
  try {
    body = readFileSync(resolve(flags.body), "utf8");
  } catch (e) {
    process.stderr.write(`pendulum file-issue: --body ${flags.body} is no readable file (${String(e?.code || e?.message || e).slice(0, 80)})\n`);
    return 64;
  }
  const { repo, opts } = sessionClone(flags, { required: false });
  const types = await ownerIssueTypes(repo, opts);
  const labels = [...new Set([...(flags.priority ? [flags.priority] : []), ...labelsGiven(flags.labels), ...(flags.waiting === undefined ? [] : [waitingLabel(flags.waiting)])])];
  const problems = [...(String(flags.title ?? "").trim() ? [] : ["a title (--title)"]), ...metaProblems({ type: flags.type ?? null, labels }, types)];
  if (problems.length) {
    process.stderr.write(`pendulum file-issue: not filed; nothing was written. It needs:\n${problems.map((p) => `- ${p}`).join("\n")}\n`);
    return 1;
  }
  // The parent it is filed under is read first: one that is no issue here refuses the filing before any write.
  const { parent = null, unsaid = false } = parentGiven(flags.parent);
  let filed = labels;
  const perform = async (s) => {
    if (s.read === "issue") return rest(`repos/${repo.full}/issues/${s.number}`, opts).catch((e) => (e?.status === 404 || e?.status === 410 ? null : Promise.reject(e)));
    if (s.write === "sub-issue") return rest(`repos/${repo.full}/issues/${s.number}/sub_issues`, { ...opts, method: "POST", body: { sub_issue_id: s.child } });
    const runsHere = flags.untracked || isObjective(labels) ? false : await rest(`repos/${repo.full}/contents/${WORKFLOW_FILE}`, opts).then(() => true, (e) => (e?.status === 404 ? false : Promise.reject(e)));
    filed = filedLabels(labels, { runsHere, untracked: flags.untracked === true });
    const i = await fileIssue(repo, { title: flags.title, body, labels: filed, type: flags.type ?? null }, { ...opts, person: true });
    filedWhole(i, types, "file-issue");
    return i;
  };
  let r;
  try {
    r = await drive(fileIssueSteps({ parent }), perform);
  } catch (e) {
    if (!e?.filedIssue) throw e;
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
  if (r.refused) {
    process.stderr.write(`pendulum file-issue: not filed; nothing was written. --parent ${parent} is no issue of ${repo.full}\n`);
    return 1;
  }
  const i = r.issue;
  process.stdout.write(`${i.html_url}\n`);
  const say = (line) => process.stderr.write(`pendulum file-issue: ${line}\n`);
  if (r.unlinked) say(unlinkedNote({ repo: repo.full, number: i.number, parent, id: i.id, why: String(r.unlinked?.message || r.unlinked).slice(0, 120) }));
  if (r.warning) say(r.warning);
  const draft = draftNote(filed, { start: haltCommand("start", i.number, repo.full), accepted: acceptanceEntries(body).length > 0 });
  if (draft) say(`#${i.number} is ${draft}${filed !== labels ? " (--untracked files a plain issue)" : ""}`);
  if (isObjective(filed)) say(SIZE_CHECK);
  if (isObjective(filed) && unsaid) say(parentNote({ repo: repo.full, id: i.id }));
  return r.unlinked ? 1 : 0;
}

/** Refuse a wrong clone before any read of GitHub, through the same output as a refused patch. */
export function handoverRequest(issue, flags) {
  const emit = (e) => (flags.json ? process.stdout.write(`${JSON.stringify(e)}\n`) : log(landLine(e)));
  const fail = (why, next = []) => {
    if (flags.json) emit({ event: "stopped", issue, pr: null, head: null, at: new Date(githubNow()).toISOString(), outcome: "refused", reason: why, failed: [], next, exit: 1 });
    process.stderr.write(`pendulum handover: ${why}\n`);
    return 1;
  };
  try {
    return { ...sessionClone(flags, { push: !!flags.push }), emit, fail };
  } catch (e) {
    return { exit: fail(e.message) };
  }
}

function handoverAuthor(issue, { who, url, app }) {
  const link = url ? ` (${url})` : "";
  return `#${issue}: the hand-over is ${who}'s comment${link}${app ? `. Trusted App id from ${appSource(app.source)}.` : ""}`;
}

async function handoverForPerson(issue, flags) {
  const { dir, repo, opts, emit, fail, exit } = handoverRequest(issue, flags);
  if (exit) return exit;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  // --push: the log goes to stderr; stdout carries the PR's URL, or with --json one JSON line per step (land.mjs).
  if (flags.push) logTo(process.stderr);
  const echoed = ["--repo", repo.full, ...(flags.checkout ? ["--checkout", shellQuote(flags.checkout)] : []), ...(flags.app ? ["--app", flags.app] : [])];
  const show = ["pendulum", "handover", issue, ...echoed].join(" ");
  const again = ["pendulum", "handover", issue, "--push", ...(flags.timeout ? ["--timeout", flags.timeout] : []), ...(flags.json ? ["--json"] : []), ...echoed].join(" ");
  const defaultBranch = (await rest(`repos/${repo.full}`, opts)).default_branch;
  if ((await exec("git", ["check-ref-format", "--branch", String(defaultBranch)], { env })).code !== 0) return fail(`GitHub's default branch name ${JSON.stringify(defaultBranch)} is no branch name git takes`);
  let trusted;
  try {
    trusted = await trustedHandover(repo, issue, opts, { appId: flags.app, localAppId: process.env.PENDULUM_LOCAL_APP_ID });
  } catch (e) {
    if (!e.refusal) throw e;
    return fail(`${e.message}; nothing was changed here`);
  }
  log(handoverAuthor(issue, trusted));
  const branch = handoverBranch(issue);
  // --push follows the hand-over's PR to its merge (land.mjs) as the gh login, which pushed it: the local token lacks the
  // Workflows permission a workflow change needs. Only a head that carries exactly the diff shown merges.
  const land = async (number, url, already) => {
    const token = ghLoginToken();
    if (!token) return fail(`${url} is open, but there is no gh login to follow it to merge as; log in with gh and run it again`, [{ why: "log in with gh", command: "gh auth login" }, { why: "follow it to merge", command: again }]);
    const shown = await exec("git", ["-C", dir, "cat-file", "blob", handoverShownRef(issue)], { env });
    if (shown.code !== 0) return fail(`this clone holds no hand-over diff shown for #${issue}, so ${url} is not followed to merge; show it, read it, then run --push again`, [{ why: "show the hand-over and read it", command: show }]);
    // The PR's URL on stdout on either path, a first push's or a rerun's (with --json, in its first line).
    process.stdout.write(openedOut({ issue, number, url, already, json: !!flags.json, at: new Date(githubNow()).toISOString() }));
    log(`#${issue}: ${already ? `${url} is open for ${branch}` : `the hand-over is on ${branch} and in ${url}, its commit unsigned`}; following it to merge`);
    return landPr({ repo, issue, number, dir, defaultBranch, shown: shown.stdout, token, emit, again, show, timeoutMs: flags.timeout ? flags.timeout * 1000 : Infinity, env });
  };
  // The hand-over's open PR, as GitHub lists it for its branch: a rerun of --push follows it.
  if (flags.push) {
    const open = ownHeadPrs(await rest(`repos/${repo.full}/pulls?head=${encodeURIComponent(`${repo.owner}:${branch}`)}&state=open`, opts)).find((p) => Number.isInteger(p?.number));
    if (open) return land(open.number, open.html_url, true);
  }
  // The protected paths as the default branch's workflow sets them: the hand-over may change only files under them.
  const protectedList = protectedPaths((await committedInputs(dir, repo.full, defaultBranch)).protectedAdditions);
  // Where it goes (#1104, #1451): onto the Objective's PR's branch while that PR is open, so the two are checked and
  // merged as one; onto the default branch through its own PR once that PR merged, or with none.
  const order = handoverOrder(ownHeadPrs(await rest(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:pendulum/${issue}`)}&per_page=100`, { ...opts, paginate: true })), issue, trusted.at);
  const r = await applyHandover({ dir, issue, repoFull: repo.full, trusted, defaultBranch, protectedList, push: !!flags.push && order.push, order, env });
  if (r.why) return fail(r.why);
  if (!r.steps) {
    process.stdout.write(r.shown);
    if (flags.push) return fail(`${order.why}; the diff above is shown, and nothing was committed or pushed`);
    log(`#${issue}: above is the hand-over (${trusted.who}'s) against ${order.onto ?? defaultBranch}; nothing is committed or pushed, and your working tree is as it was.`);
    if (!order.push) log(`Not to push: ${order.why}.`);
    else log(`Read the diff above before you push it: ${HANDOVER_RISK}. When you have, run \`pendulum handover ${issue} --push\` to ${order.onto ? `commit it onto ${order.onto}, the branch of PR #${order.pr}, which is open: that PR's checks run with it, and it is reviewed and merged with that PR` : `commit it on ${defaultBranch}, push it as ${branch}, open its pull request and follow it to merge`}.`);
    return 0;
  }
  // #1451: onto the Objective's open PR's branch, as the person. Pendulum takes their head as the branch's newest
  // state, reviews it and delivers the PR; the label goes, since the hand-over is applied.
  if (r.onto) {
    const done = await exec(...r.steps[0], { env, cwd: dir });
    // A workflow file needs the pushing login's workflow scope, as the hand-over's own PR does (land.mjs).
    const scope = patchFiles(trusted.patch).some((f) => f.startsWith(WORKFLOWS_DIR)) ? [{ why: "if GitHub refused the workflow file, give your gh login the workflow scope", command: "gh auth refresh -h github.com -s workflow" }] : [];
    if (done.code !== 0) return fail(`git push failed: ${gitFailure(done.stderr)}`, [...scope, { why: "push it again", command: again }]);
    // #1456: the push put the branch at this commit, and the branch as git's refs have it now says whether it still holds
    // it. The PR is read only for whether it is open: the head it reports lags the branch after a push.
    const pr = await getPr(repo, order.pr, opts).catch(() => null);
    const head = (await rest(`repos/${repo.full}/git/ref/heads/${r.onto}`, opts).catch(() => null))?.object?.sha ?? null;
    const behind = head && head !== r.commit ? await rest(`repos/${repo.full}/compare/${r.commit}...${head}`, opts).then((c) => c?.behind_by ?? null, () => null) : null;
    const carried = ontoCarried({ pr, commit: r.commit, head, behind });
    const labels = carried ? await getIssue(repo, issue, opts).then((i) => (i.labels || []).map((l) => l?.name ?? l), () => []) : [];
    const label = carried ? await removeLabel(repo, issue, HANDOVER_LABEL, opts).then(() => true, () => false) : false;
    const end = pushedOnto({ issue, repoFull: repo.full, onto: r.onto, commit: r.commit, pr: order.pr, carried, unread: !pr, blocked: labels.some((l) => STATE_LABELS[l] === "Blocked"), label, show, echoed });
    const runs = await firstRuns(repo, addedWorkflows(trusted.patch), r.commit, opts);
    if (flags.json) emit({ event: "pushed", issue, pr: order.pr, head: r.commit, at: new Date(githubNow()).toISOString(), onto: r.onto, label, ...(runs.length ? { firstRuns: runs } : {}), ...end });
    else log(`#${issue}: ${end.reason}${firstRunsText(runs, r.commit)}${end.next.map((n) => `\n  ${n.why}: ${n.command}`).join("")}`);
    return end.exit;
  }
  let opened = null;
  for (const [cmd, args] of r.steps) {
    const done = await exec(cmd, args, { env, cwd: dir });
    if (cmd === "git") {
      if (done.code !== 0) return fail(`git push failed: ${gitFailure(done.stderr)}`);
      continue;
    }
    // A failed create: GitHub's list of the branch's open pull requests says whether one is already there.
    const open = done.code === 0 ? [] : ownHeadPrs(await rest(`repos/${repo.full}/pulls?head=${encodeURIComponent(`${repo.owner}:${branch}`)}&state=open`, opts).catch(() => []));
    opened = prCreated(done, open);
    if (opened.why) return fail(`gh pr create failed: ${opened.why}; run \`pendulum handover ${issue} --push\` again to open it`, [{ why: "open it", command: again }]);
  }
  // The PR gh opened, by the URL it printed (or GitHub listed): no list read right after the create, which can lag.
  const number = prNumberOf(opened?.url);
  if (!number) return fail(`gh named no pull request (${JSON.stringify(opened?.url ?? "")}), so it is not followed to merge`, [{ why: "follow it to merge", command: again }]);
  return land(number, opened.url, !!opened.already);
}

/**
 * Whether the Objective's PR (`pr`, GitHub's object read after the push, null unread) carries the hand-over
 * `pendulum handover --push` just pushed to its branch as `commit` (#1456): it is open, and the branch still holds the
 * commit. The push itself put the branch there, so only a branch read to have moved since (`head`, git's ref for it,
 * null unread) to a commit that lacks it (`behind`, how many commits GitHub's compare of `commit...head` says the head
 * is behind, null unread) says otherwise. Never the head the PR reports, which lags the branch after a push.
 */
export const ontoCarried = ({ pr, commit, head = null, behind = null }) => pr?.state === "open" && !(head && head !== commit && behind > 0);

/**
 * How `pendulum handover --push` ends once its commit is on the Objective's PR's branch `onto` (#1451): `carried`,
 * whether PR `pr` is still open with that commit on its branch (ontoCarried); `blocked`, whether the Objective
 * is Blocked now (its state label); `label`, whether the hand-over label came off. {outcome, reason, failed, next,
 * exit}: `pushed` (exit 0) when the PR carries it, its `next` the resume a Blocked Objective waits for (the person's
 * call, never made here) and the label's removal when that failed; `moved` (exit 1) when the PR merged or closed
 * meanwhile, or its branch moved to a commit without it, the label kept: the hand-over is shown again against where it goes now; so too when the PR
 * could not be read after the push (`unread`), which the reason says.
 */
export function pushedOnto({ issue, repoFull, onto, commit, pr, carried, unread = false, blocked = false, label = true, show = `pendulum handover ${issue}`, echoed = ["--repo", repoFull] }) {
  const at = String(commit).slice(0, 12);
  if (!carried) return { outcome: "moved", reason: `the hand-over was pushed to ${onto} as ${at}, but ${unread ? `PR #${pr} could not be read, so whether it still carries it is not known` : `PR #${pr} is no longer open with it`}; the ${HANDOVER_LABEL} label stays on #${issue}`, failed: [], next: [{ why: "show the hand-over against where it goes now", command: show }], exit: 1 };
  const next = [
    ...(blocked ? [{ why: `#${issue} is Blocked and stays so until you resume it`, command: ["pendulum", "resume", issue, ...echoed].join(" ") }] : []),
    ...(label ? [] : [{ why: "take the hand-over label off the issue", command: `gh issue edit ${issue} --repo ${repoFull} --remove-label ${HANDOVER_LABEL}` }]),
  ];
  const then = blocked ? `#${issue} is Blocked: Pendulum goes on with that PR only once you resume it` : "Pendulum reviews and delivers that PR";
  return { outcome: "pushed", reason: `the hand-over is on ${onto} as ${at}, its commit unsigned: PR #${pr} carries it; ${then}${label ? "" : `; the ${HANDOVER_LABEL} label could not be taken off #${issue}`}`, failed: [], next, exit: 0 };
}

/** The line of git's stderr that says why it failed (`! [rejected] ...`, `error:`, `fatal:`), else its last line. */
export const gitFailure = (stderr) => {
  const lines = String(stderr ?? "").trim().split("\n");
  return (lines.find((l) => /^\s*! \[|^(error|fatal): /.test(l)) ?? lines.at(-1) ?? "").trim().slice(0, 200);
};

/**
 * What `gh pr create` (`done`: {code, stdout, stderr}) came to: {url} for a pull request it opened (the URL gh prints
 * on stdout); after a failure, {url, already} for one GitHub lists open for the branch (`open`, its answer to
 * GET pulls?head=<owner>:<branch>&state=open, read after the failure: a rerun of a --push that opened it), else {why},
 * gh's last line. gh's words never decide.
 */
export function prCreated(done, open = []) {
  if (done.code === 0) return { url: String(done.stdout ?? "").trim().split("\n").at(-1) ?? "" };
  const listed = (open || []).find((p) => typeof p?.html_url === "string");
  if (listed) return { url: listed.html_url, already: true };
  return { why: String(done.stderr || done.stdout || "").trim().split("\n").at(-1)?.slice(0, 200) ?? "" };
}

/** Where `pendulum handover` keeps the diff it showed (a blob, in the clone's refs: no file, index or HEAD), for --push. */
export const handoverShownRef = (issue) => `refs/pendulum/handover-shown/${issue}`;

/**
 * `pendulum handover`'s work in the person's clone (`dir`), once GitHub has been read: the default branch
 * (`defaultBranch`, a name git takes), the hand-over trustedHandover accepted (`trusted`) and the protected paths
 * (`protectedList`). The hand-over is checked against the branch it goes on as fetched now: `order.onto` (owed.mjs
 * handoverOrder: the Objective's open PR's branch, #1451), else the default branch. Without `push`: {shown}, git's
 * diff of it, kept as a blob under handoverShownRef. With `push`: only when that diff is exactly the one shown, the
 * commit (that branch's tree, the diff applied in a scratch index, written as a tree and committed on its head, so no
 * hook runs and nothing signs it) and {steps}, each value one argument, which the caller runs. Onto the Objective's
 * PR's branch that is one push of the commit to that branch, never forced, and {onto}: the PR carries it from there.
 * Onto the default branch it is the push of the commit to `pendulum-handover/<issue>` and the pull request (`gh pr
 * create`), whose body says what it depends on (`order`). A branch already there with that tree on the default branch
 * (an earlier --push whose pull request step failed) is not pushed again; one with anything else is refused.
 * Neither touches the working tree, the index or HEAD. A refusal is {why}.
 */
export async function applyHandover({ dir, issue, repoFull, trusted, defaultBranch, protectedList, push = false, order = { push: true, pr: null }, env = { ...process.env, GIT_TERMINAL_PROMPT: "0" } }) {
  const branch = handoverBranch(issue);
  const git = (args, o = {}) => exec("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], { env: o.env ?? env, input: o.input, maxBytes: 64 * 1024 * 1024 });
  git.env = () => env;
  const nothing = push ? "nothing was pushed" : "nothing was changed here";
  const scratch = mkdtempSync(join(tmpdir(), "pendulum-handover-"));
  try {
    // Where it goes: the Objective's open PR's branch (#1451), else the default branch.
    const target = order.onto ?? defaultBranch;
    const fetched = await git(["fetch", "-q", "--no-tags", "origin", `+refs/heads/${target}:refs/remotes/origin/${target}`]);
    if (fetched.code !== 0) return { why: `git fetch failed: ${String(fetched.stderr).trim().split("\n").at(-1)?.slice(0, 200)}` };
    const base = (await git(["rev-parse", "--verify", `refs/remotes/origin/${target}^{commit}`])).stdout.trim();
    const checked = await checkHandover(git, { patch: trusted.patch, tree: base, index: join(scratch, "check.index"), against: target, protectedList });
    if (!checked.ok) return { why: `the hand-over ${checked.problem}; ${nothing}` };
    if (!checked.patch) return { why: `${target} has every change the hand-over makes already; ${nothing}` };
    const shownRef = handoverShownRef(issue);
    if (!push) {
      const blob = await git(["hash-object", "-w", "--stdin"], { input: checked.patch });
      if (blob.code !== 0 || (await git(["update-ref", shownRef, blob.stdout.trim()])).code !== 0) return { why: `git could not keep the diff shown for --push; ${nothing}` };
      return { shown: checked.patch };
    }
    const shown = await git(["cat-file", "blob", shownRef]);
    if (shown.code !== 0) return { why: `run \`pendulum handover ${issue}\` first and read the change it shows; ${nothing}` };
    if (shown.stdout !== checked.patch) return { why: `the hand-over against ${target} is not the diff shown (it or ${target} changed since); ${nothing}. Run \`pendulum handover ${issue}\` again and read it` };
    const indexEnv = { ...env, GIT_INDEX_FILE: join(scratch, "commit.index") };
    const title = `#${issue}: the change Pendulum handed over`;
    if ((await git(["read-tree", base], { env: indexEnv })).code !== 0 || (await git(["apply", "--cached", "-"], { env: indexEnv, input: checked.patch })).code !== 0) return { why: `git could not apply the hand-over to ${target}; ${nothing}` };
    const tree = (await git(["write-tree"], { env: indexEnv })).stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return { why: `git could not write the hand-over's tree; ${nothing}` };
    // The tree is the one the check built, compared as trees (no diff text, so no attribute of this clone counts),
    // whatever this clone's apply.* settings did.
    if (tree !== checked.tree) return { why: `git applied the hand-over here as something other than the diff shown (check this clone's apply settings); ${nothing}` };
    if (order.onto) {
      // commit-tree signs nothing (commit.gpgsign is not read): the commit is unsigned, and the person's as this clone names them.
      const commit = await git(["commit-tree", tree, "-p", base, "-m", title]);
      if (commit.code !== 0) return { why: `git could not commit the hand-over; ${nothing}` };
      return { commit: commit.stdout.trim(), onto: order.onto, steps: [["git", ["-C", dir, "push", "origin", `${commit.stdout.trim()}:refs/heads/${order.onto}`]]] };
    }
    const pr = ["gh", ["pr", "create", "--repo", repoFull, "--base", defaultBranch, "--head", branch, "--title", title, "--body", handoverPrBody({ issue, url: trusted.url, defaultBranch, base, order })]];
    // A branch already there is this hand-over pushed by an earlier --push whose pull request step failed (its tree on
    // the default branch as it is now: only the PR is left to open), or anything else, which is refused.
    const there = await git(["ls-remote", "origin", `refs/heads/${branch}`]);
    if (there.code !== 0) return { why: `git ls-remote failed: ${gitFailure(there.stderr)}; ${nothing}` };
    // ls-remote matches a pattern by its tail (refs/heads/x/refs/heads/<branch> too): only the exact ref counts.
    const remote = there.stdout.split("\n").map((l) => l.split("\t")).find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
    if (remote !== undefined && !/^[0-9a-f]{40,64}$/.test(remote)) return { why: `git ls-remote gave no commit for ${branch}; ${nothing}` };
    if (remote) {
      const got = (await git(["fetch", "-q", "--no-tags", "origin", `refs/heads/${branch}`])).code === 0 ? await git(["show", "-s", "--format=%T %P", remote]) : { code: 1 };
      if (got.code !== 0 || got.stdout.trim() !== `${tree} ${base}`) return { why: `${branch} is already on origin with another change; delete it, or merge or close its pull request and then delete it, and run --push again; ${nothing}` };
      return { commit: remote, steps: [pr] };
    }
    // commit-tree signs nothing (commit.gpgsign is not read): the commit is unsigned.
    const commit = await git(["commit-tree", tree, "-p", base, "-m", title]);
    if (commit.code !== 0) return { why: `git could not commit the hand-over; ${nothing}` };
    return { commit: commit.stdout.trim(), steps: [["git", ["-C", dir, "push", "origin", `${commit.stdout.trim()}:refs/heads/${branch}`]], pr] };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The review `pendulum post-review` posts from a findings file's text, or a throw when the file is no reviewer pass: it
 * holds no reviewer JSON, or it judges no acceptance entry (handoff.mjs reviewMissed). On a foundation
 * Objective (`foundation`, foundationTrusted) the file also holds the foundation pass, `"foundation": {"comments": [...]}`,
 * posted as the review job posts it; a file without it, or with it on any other Objective, is refused. Nothing is
 * posted then, so the user fixes the file and runs the command again; a review carrying the marker would stop the
 * Action's own reviewer pass.
 */
export function reviewPostFor({ issue, text, file, diff, entries, foundation = false }) {
  // The file as one JSON object, read once, each pass taken from it by its key in any order; text that is not one JSON
  // value (a fenced block, prose around it) is no answer, as a reviewer run's schema refuses it.
  let whole;
  try {
    whole = JSON.parse(String(text));
  } catch {
    whole = undefined;
  }
  const review = reviewOfValue(whole, entries.map((e) => e.id));
  if (!review.parsed) throw new Error(`${file} holds no reviewer JSON (one JSON object, nothing around it); nothing posted`);
  if (reviewMissed({ review, entries })) throw new Error(entries.length ? `${file} judges none of the issue's acceptance entries (${entries.map((e) => e.id).join(", ")}); nothing posted` : `${file} judges no acceptance entry (its "acceptance" list is empty); nothing posted`);
  const pass = whole && typeof whole === "object" && !Array.isArray(whole) ? whole.foundation : undefined;
  if (foundation && !Array.isArray(pass?.comments)) throw new Error(`${file} holds no foundation pass ("foundation": {"comments": [...]}), which #${issue}'s pendulum:foundation label asks for; nothing posted`);
  if (!foundation && pass !== undefined) throw new Error(`${file} holds a foundation pass, but #${issue} is not a foundation Objective (no trusted pendulum:foundation label); nothing posted`);
  return reviewPost({ issue, review, diff, entries, foundation: foundation ? { comments: pass.comments, acceptance: null, parsed: true } : null });
}

/**
 * `pendulum post-review <pr> <findings.json>`: post a reviewer pass made in a session (/pendulum:pendulum-review-here) as Pendulum's one
 * comment-only review (handoff.mjs reviewPost): the findings fitted to the diff and their text sanitised, a comment for
 * each entry judged not met without one, the judgments in the body, under the review marker.
 */
async function postFindings(prNumber, file, flags) {
  const clone = sessionClone(flags);
  const { dir, repo, opts } = clone;
  const pr = await getPr(repo, prNumber, opts);
  const issue = Number(/^pendulum\/(\d+)$/.exec(pr.head?.ref || "")?.[1]);
  if (!issue) throw new Error(`PR #${prNumber} is not on a pendulum/<issue> branch`);
  // The review job's check: a review judged against text no writer vouches for is not posted.
  const { inputs } = await sessionInputs(clone);
  const data = await getIssue(repo, issue, opts);
  const { trusted } = await sessionGates("post-review", { repo, issue, label: inputs.objectiveLabel, opts, data, what: "nothing posted" });
  // The review job's second check: a review of code made from earlier text than the Objective's now is not posted. An
  // edit since the plan is judged by the edit check on the gateway alone (a session has no stage harness here).
  const textState = (await planStateNow(repo, issue, trusted, opts, {}, () => openEditCheck({ inputs }))).state;
  await flushDecisionSpend(repo, opts, { role: "cli" });
  if (textState === "changed") throw new Error(`nothing posted: ${EDITED_REASON}`);
  // The review job's third: a foundation label it would Block on is refused here; a trusted one asks for both passes.
  const found = await foundationTrusted(repo, issue, trusted.labels, opts);
  if (!found.ok) throw new Error(`nothing posted: ${found.reason}. ${found.fix}`);
  // The diff from this clone's history in a scratch repository (no file limit), GitHub's files API when that fails.
  const tmp = privateTmp({ ...process.env });
  let diff;
  try {
    let objects = null;
    try {
      objects = realpathSync(resolve(dir, sh("git", ["-C", dir, "rev-parse", "--git-common-dir"]), "objects"));
    } catch {
      // no object store to borrow: the scratch repository fetches what it needs
    }
    const history = await scratchHistory({ remote: `https://github.com/${repo.full}.git`, token: () => opts.token, objects, base: tmp.pendulum }).catch(() => null);
    const prd = await prDiff(repo, pr, opts, { diffOf: history ? (base, head) => mirrorDiff(history.git, base, head, { mergeBase: true, maxBytes: 256 * 1024 * 1024 }) : null });
    if (prd.source !== "history") log(`PR #${prNumber}'s diff came from GitHub's files API (local history: ${prd.historyError})${prd.unlisted ? `; ${prd.unlisted} file(s) are past the API's listing` : ""}`);
    diff = prd.text;
  } finally {
    dropOwned(tmp.pendulum);
  }
  const post = reviewPostFor({ issue, text: readFileSync(file, "utf8"), file, diff, entries: acceptanceEntries(trusted.issueData.body), foundation: found.foundation });
  const { comments } = post;
  const posted = await postReview(repo, prNumber, { body: post.body, comments, commitId: pr.head.sha }, opts);
  log(`PR #${prNumber}: review posted with ${comments.length} comment(s)${posted.moved ? `; ${posted.moved} moved to a line GitHub takes` : ""}${posted.inBody ? `; ${posted.inBody} in the review body${posted.retried ? ` (GitHub answered ${posted.retried} to the line comments)` : " (no line GitHub can take)"}` : ""}`);
  return 0;
}

/**
 * `pendulum wait [<issue>...]` (lib/wait.mjs): one JSON line per event on the queue, read from GitHub, so it tells every
 * route's Objectives with or without `serve`. The repository from --repo, else the clone's origin; the local token,
 * else the gh login (it only reads). A spent rate limit or this machine's network waits, as serve's do, within --timeout.
 * Stdout carries only the events; log lines go to stderr.
 */
async function waitForQueue(flags) {
  const repoFull = cloneRepo(resolve(flags.checkout || process.cwd()), flags.repo);
  // Stdout is the events, one JSON line each; Pendulum's log lines (a retry, a rate limit's wait) go to stderr.
  logTo(process.stderr);
  const timeoutMs = flags.timeout ? flags.timeout * 1000 : null;
  const deadline = timeoutMs ? Date.now() + timeoutMs : Infinity;
  waitOutages({ until: () => deadline });
  // Once it has run an hour, and each hour after: its GitHub calls by purpose, the 304s apart, and the quota left (#715).
  logCallsHourly();
  const token = sessionToken(repoFull);
  const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : null;
  // The repository's settings as the dispatcher and serve read them (repoSettings, #1312), each read conditional (a 304
  // costs no rate limit) and bounded by --timeout; a read that fails is said here, once a message.
  const cache = new Map();
  const read = () => repoSettings(repoFull, { token, read: { deadlineAt: deadline, cache, ...(signal ? { signal } : {}) } });
  const said = new Set();
  const say = (notes, key = notes.join("\n")) => {
    if (!notes.length || said.has(key)) return;
    said.add(key);
    for (const n of notes) log(n);
  };
  const first = await read();
  say(first.notes, noteKey(first));
  const { inputs } = first;
  const { objectiveLabel, maxParts } = inputs;
  const r = await waitQueue(repoOf(repoFull), {
    // Pendulum's App, whose hand-over comments and records count as Pendulum's beside the token's own login (as `pendulum status`).
    appId: await readAppIdFor(repoFull, process.env, token),
    // At --timeout a read in flight is ended, not waited for (lib/wait.mjs: the timeout line, exit 3).
    opts: { token, deadlineAt: deadline, ...(signal ? { signal } : {}) },
    objectiveLabel,
    maxParts,
    settings: stateInputs(inputs),
    // Read again after each poll's sleep, so a long wait (--follow) follows a change of them as the dispatcher does.
    refresh: settingsRefresh(read, { say }),
    issues: flags._.slice(1).map(Number),
    kinds: parseKinds(flags.on),
    since: flags.since !== undefined ? parseCursor(flags.since) : null,
    follow: !!flags.follow,
    intervalMs: flags.interval ? flags.interval * 1000 : WAIT_POLL_MS,
    timeoutMs,
    emit: (line) => process.stdout.write(`${jsonLine(line)}\n`),
  });
  return r.code;
}

/**
 * `pendulum report --context`: the context report (context-report.mjs) of the sessions saved beside the usage records in
 * scope: this machine's own in the clone, and with --artifacts the Action's usage artifacts too (read with `token`). As JSON with --json, else Markdown. Returns 0, or STOPPED_EXIT when the call budget stopped the
 * artifact reads.
 */
async function contextCommand(flags, { repoFull, checkout, out, err, token, download, now }) {
  // A clone with no stage records, read without --artifacts, would report nothing as if nothing ran (#1082).
  if (!flags.artifacts && !hasLocalRecords(checkout)) throw new Error(`pendulum report --context: ${checkout ? `${join(checkout, ".pendulum")} holds no stage records` : "no clone to read stage records from"}; local mode keeps them in the clone its serve runs in (pendulum serve --checkout): run the report there or name it with --checkout, or read the Action's with --artifacts`);
  const scope = reportScope(flags, now);
  const read = await readContext(repoOf(repoFull), scope, { checkout, artifacts: !!flags.artifacts, token: token || null, maxCalls: flags["max-calls"] ?? DEFAULT_MAX_CALLS, log: (line) => err(`${line}\n`), ...(download ? { download } : {}) });
  const report = contextReport(read.sessions, { scope, source: read.source, repository: repoFull, now: new Date(now).toISOString() });
  out(flags.json ? `${JSON.stringify(report, null, 2)}\n` : renderContext(report));
  if (read.source.actions?.stopped) err(`pendulum report --context: ${read.source.actions.stopped}\n`);
  return read.source.actions?.stopped ? STOPPED_EXIT : 0;
}

/**
 * `pendulum report`: the cost and token report of the repository (--repo, else the clone's origin; with --repo it runs
 * outside a clone too) for the scope its flags name (report.mjs), read with the local token, else the gh login. The
 * planned calls go to stderr first; the report to stdout, as JSON with --json, else Markdown. Returns 0, or STOPPED_EXIT
 * when the call budget stopped the reads (the report printed is partial).
 */
export async function reportCommand(flags, { out = (t) => process.stdout.write(t), err = (t) => process.stderr.write(t), token = null, download = undefined, env = process.env, now = Date.now() } = {}) {
  const { repoFull, checkout } = repoCheckout(flags);
  if (flags.context) return contextCommand(flags, { repoFull, checkout, out, err, token: token || localToken(repoFull) || ghLoginToken(), download, now });
  // Pendulum's App: --app, else the repository variable PENDULUM_APP_ID (readReport; on a 403, read again with the gh
  // login's token), else its local copy beside the local token (lib/app-id.mjs), else local mode's notice App.
  const envAppId = /^\d+$/.test(String(env.PENDULUM_LOCAL_APP_ID ?? "").trim()) ? Number(env.PENDULUM_LOCAL_APP_ID) : null;
  const main = token ?? sessionToken(repoFull);
  const fallback = () => {
    const gh = ghLoginToken();
    return gh && gh !== main ? gh : null;
  };
  const read = await readReport(repoOf(repoFull), reportScope(flags, now), { token: main, fallback, localCopy: flags.app ? null : readLocalAppId(repoFull), maxCalls: flags["max-calls"] ?? DEFAULT_MAX_CALLS, appId: flags.app ?? null, envAppId, self: flags.self ?? [], by: flags.by ? [flags.by] : [], stages: !!flags.rates, findings: !!flags.findings, checkout, log: (line) => err(`${line}\n`), ...(download ? { download } : {}) });
  const report = buildReport(read, { by: flags.by ? [flags.by] : [], rates: flags.rates ? reportModels(flags.rates) : null, now: new Date(now).toISOString() });
  out(flags.json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
  // A partial report (a call budget stop) says why on stderr and exits STOPPED_EXIT.
  for (const m of report.source.missing.filter((x) => PARTIAL_CODES.includes(x.code))) err(`pendulum report: ${m.text}\n`);
  return report.source.stoppedAt === null ? 0 : STOPPED_EXIT;
}

/** Bounded read of Pendulum's App id for a local command. */
async function readAppIdFor(repoFull, env, token) {
  return primePendulumApp(repoOf(repoFull), { token, env, read: { noRateWait: true, deadlineAt: Date.now() + APP_ID_READ_MS, signal: AbortSignal.timeout(APP_ID_READ_MS) } }).catch(() => null);
}

/**
 * `pendulum status`: the repository's open issues as a read-only triage view (lib/status.mjs) of the repository (--repo,
 * else the clone's origin; with --repo it runs outside a clone too), read with the local token, else the gh login. JSON
 * with --json, else Markdown, on stdout; Pendulum's log lines on stderr. Returns 0, or STOPPED_EXIT when the call budget
 * stopped the reads (the view printed is partial).
 */
export async function statusCommand(flags, { out = (t) => process.stdout.write(t), err = (t) => process.stderr.write(t), token = null, env = process.env, settings = repoSettings, readView = readStatus } = {}) {
  const { repoFull, checkout } = repoCheckout(flags);
  // `pendulum status <issue>`: the Objective's stage on this machine, from its own files alone (#1019).
  const issues = flags._.slice(1).map(Number);
  if (issues.length) {
    if (!checkout) throw new Error(`pendulum status <issue> reads this machine's stages. Run it in a clone of ${repoFull} or name it with --checkout`);
    const views = issues.map((n) => localStageStatus(checkout, n));
    const serve = repoServe({ checkout, repo: repoFull });
    out(flags.json ? `${JSON.stringify({ serve, stages: views }, null, 2)}\n` : `${localServeText(serve, { checkout })}${views.map((v) => localStageText(v)).join("")}`);
    return 0;
  }
  logTo(process.stderr);
  const readToken = token ?? sessionToken(repoFull);
  // The repository's settings as the dispatcher and serve read them (repoSettings, #1312); a read that fails is in the view.
  const { inputs, notes } = await settings(repoFull, { token: readToken, env });
  const { objectiveLabel, maxParts } = inputs;
  const appId = flags.app ?? (await readAppIdFor(repoFull, env, readToken));
  // The repository's serve on this machine (repoServe): this clone's, else one from another checkout; no GitHub call.
  const serve = repoServe({ checkout, repo: repoFull });
  const view = await readView(repoOf(repoFull), { token: readToken, appId, objectiveLabel, maxParts, settings: stateInputs(inputs), here: { serve, checkout }, maxCalls: flags["max-calls"] ?? STATUS_MAX_CALLS, log: (line) => err(`${line}\n`) });
  view.unknown.unshift(...notes);
  out(flags.json ? `${JSON.stringify(checkout || serve ? { ...view, serve } : view, null, 2)}\n` : `${renderStatus(view)}${checkout || serve ? `\n${localServeText(serve, { checkout })}` : ""}`);
  return view.stoppedAt === null ? 0 : STOPPED_EXIT;
}

/**
 * Where `pendulum start`, `resume`, `stop` and `restart` act and as whom: the repository (--repo, else the clone's origin; with
 * --repo they run outside a clone too), the clone (null when none, or one of another repository), the person's token
 * (the local token, else the gh login), the repository's settings as the dispatcher and serve read them (repoSettings,
 * #1312; a read that fails is said on the log), the bounded read of Pendulum's App id (app-id.mjs primePendulumApp) and
 * the repository's serve on this machine (repoServe: this clone's, else one from another checkout; no GitHub call), for a
 * local Objective's next command.
 */
async function objectiveCommandContext(flags, env) {
  logTo(process.stderr);
  const { repoFull, checkout } = repoCheckout(flags);
  const token = sessionToken(repoFull);
  const { inputs, notes } = await repoSettings(repoFull, { token, env });
  for (const line of notes) log(line);
  const appRead = { noRateWait: true, deadlineAt: Date.now() + APP_ID_READ_MS, signal: AbortSignal.timeout(APP_ID_READ_MS) };
  return { repo: repoOf(repoFull), token, checkout, serve: repoServe({ checkout, repo: repoFull }), how: { label: inputs.objectiveLabel, maxParts: inputs.maxParts, settings: stateInputs(inputs), appId: flags.app ?? null, appRead, checkout, tokenFrom: sessionTokenFrom(repoFull) } };
}

/**
 * `pendulum resume <issue>`: lib/resume.mjs resumeObjective on Objective `issue` (objectiveCommandContext). The result
 * on stdout, as JSON with --json, else its lines; Pendulum's log on stderr. Returns its exit code.
 */
export async function resumeObjectiveCommand(issue, flags, { out = (t) => process.stdout.write(t), env = process.env } = {}) {
  const c = await objectiveCommandContext(flags, env);
  const r = await resumeObjective(c.repo, issue, { token: c.token }, { ...c.how, serve: c.serve });
  out(flags.json ? `${JSON.stringify(r, null, 2)}\n` : resumeText(r));
  return r.exit;
}

/**
 * `pendulum start <issue>`, `pendulum stop <issue>` and `pendulum restart <issue>` (`kind`): lib/stop-restart.mjs haltObjective on Objective
 * `issue` (objectiveCommandContext). A restart's discards are said before its write (with --check, nothing is written):
 * on stdout, or with --json on the log (stderr) and in the result. The result on stdout, as JSON with --json, else its
 * lines. Returns its exit code.
 */
export async function haltObjectiveCommand(kind, issue, flags, { out = (t) => process.stdout.write(t), env = process.env } = {}) {
  const c = await objectiveCommandContext(flags, env);
  const show = (d) => (flags.json ? log(discardsText(issue, d).trimEnd()) : out(discardsText(issue, d)));
  const r = await haltObjective(kind, c.repo, issue, { token: c.token }, { ...c.how, over: (holder) => deadHereHolder(holder), serve: c.serve, check: !!flags.check, sha: flags.sha ?? null, waiting: flags.waiting === undefined ? null : waitingLabel(flags.waiting), show });
  out(flags.json ? `${JSON.stringify(r, null, 2)}\n` : haltText(r));
  return r.exit;
}

/**
 * `pendulum accept-merge <issue>`: lib/accept-merge.mjs acceptMerge's refusal for Objective `issue` of the clone this
 * runs in (--checkout; --repo must name the same repository), nothing written. One read of GitHub, with the clone's
 * own git: whether an older version's kept merge is still there (olderKeptRef), which the refusal then names; a read
 * that fails says nothing of it. The result
 * on stdout, as JSON with --json, else its line. Returns its exit code.
 */
export async function acceptMergeCommand(issue, flags, { out = (t) => process.stdout.write(t) } = {}) {
  const { checkout: dir, repoFull } = repoCheckout(flags, { required: true, requireOrigin: true, command: "accept-merge" });
  let older = null;
  try {
    older = execFileSync("git", ["-C", dir, "ls-remote", "origin", olderKeptRef(issue)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\t")[0].trim() || null;
  } catch {
    // unread: the refusal stands without it
  }
  const r = acceptMerge(issue, { repo: repoFull, accept: flags.accept ?? null, older });
  out(flags.json ? `${JSON.stringify(r, null, 2)}\n` : acceptMergeText(r));
  return r.exit;
}

/**
 * `pendulum doctor`: doctor.mjs --local on the clone (its top directory) and its repository, --repo else the clone's
 * origin (repoCheckout); with --repo, it runs outside a clone too. Returns doctor's exit code.
 */
function doctorCommand(flags) {
  const { checkout, repoFull } = repoCheckout(flags);
  const pass = ["json", "probe", "run-setup", "verbose"].filter((k) => flags[k]).map((k) => `--${k}`);
  const r = spawnSync(process.execPath, [join(PLUGIN_ROOT, "scripts", "doctor.mjs"), "--repo", repoFull, "--checkout", checkout ?? resolve(flags.checkout || process.cwd()), "--local", ...pass], { stdio: "inherit" });
  if (r.error) throw new Error(`doctor did not start: ${r.error.message}`);
  return r.status ?? 1;
}

/**
 * A secret typed at the terminal, never echoed: readline over the terminal (`stdin`, in raw mode) with its echo written
 * nowhere, the prompt on stderr once the echo is off. From a pipe or a file, every byte of stdin. Ctrl-C or Ctrl-Z refuses.
 */
export function readSecret(prompt, { stdin = process.stdin, err = process.stderr } = {}) {
  if (!stdin.isTTY)
    return new Promise((res, rej) => {
      const chunks = [];
      stdin.on("data", (c) => chunks.push(c));
      stdin.on("end", () => res(Buffer.concat(chunks).toString("utf8")));
      stdin.on("error", rej);
    });
  // The terminal's echo is off (readline's raw mode) before the prompt shows: nothing typed after it is echoed.
  const rl = createInterface({ input: stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: true });
  err.write(prompt);
  return new Promise((res, rej) => {
    let answered = false;
    const end = (fn) => {
      answered = true;
      rl.close();
      err.write("\n");
      fn();
    };
    rl.on("line", (line) => end(() => res(line)));
    // Ctrl-C, and Ctrl-Z: a stop would turn the echo back on with the prompt still reading, and leave the front waiting.
    for (const key of ["SIGINT", "SIGTSTP"]) rl.on(key, () => end(() => rej(new Error("cancelled; nothing saved"))));
    rl.on("close", () => {
      if (!answered) end(() => res(""));
    });
  });
}

/**
 * `pendulum token set`: the repository's local token (--repo, else the clone's origin, cloneRepo) read without echo
 * (readSecret) and saved where localToken reads it (saveLocalToken). Prints the file, never the token. Returns 0.
 */
async function tokenSet(flags, { out = (t) => process.stdout.write(t), err = (t) => process.stderr.write(t) } = {}) {
  const repoFull = cloneRepo(resolve(flags.checkout || process.cwd()), flags.repo);
  const token = await readSecret(`fine-grained token for ${repoFull} (${LOCAL_TOKEN_PERMISSIONS}): `);
  const file = saveLocalToken(repoFull, token);
  out(`saved the local token for ${repoFull} to ${file} (owner-only)\n`);
  if (process.env.PENDULUM_LOCAL_TOKEN) err(`pendulum: PENDULUM_LOCAL_TOKEN is set in this shell, and local mode takes it over the saved file; unset it for the saved token to apply\n`);
  return 0;
}

/**
 * Runs `script` with `args` on this Node, its terminal its own, and resolves to its exit code: a signal to this process
 * goes on to it (setup's app step waits on a browser for up to 30 minutes, and must not outlive the command that started it).
 */
function passThrough(script, args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: "inherit" });
    const forward = (s) => {
      try {
        child.kill(s);
      } catch {
        // gone already
      }
    };
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, forward);
    child.on("error", (e) => {
      process.stderr.write(`pendulum: ${basename(script)} did not start: ${e.message}\n`);
      done(1);
    });
    child.on("exit", (code, sig) => done(code ?? 128 + (osConstants.signals[sig] || 1)));
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (!e.usage) throw e;
    process.stderr.write(`pendulum: ${e.message}`);
    process.exit(64);
  }
  if (parsed.help) {
    process.stdout.write(usage(parsed.cmd));
    return;
  }
  if (parsed.version) {
    process.stdout.write(`pendulum ${PENDULUM_VERSION}\n`);
    return;
  }
  if (parsed.passThrough) {
    process.exitCode = await passThrough(join(PLUGIN_ROOT, "scripts", COMMANDS[parsed.cmd].passThrough), parsed.passThrough);
    return;
  }
  const { cmd, flags } = parsed;
  const [, arg, file] = flags._;
  if (cmd === "run") {
    const issue = Number(arg);
    const local = await new Local(flags).init();
    // Each stage holds one slot of the machine's budget while it runs (stage()); following the PR to its merge holds none.
    local.solo = "run";
    let task = null;
    local.stopOnSignals(() => task);
    task = local.runToEnd(issue, { wait: !!flags.wait, resumeWith: whereFlags(flags, local) });
    const r = await task;
    // Delivered, not followed to its merge: the last line says who tends it now.
    if (r.exit === "delivered" && !flags.wait) {
      const line = await local.pendingMergeLine(issue);
      if (line) log(line);
    }
    process.exitCode = runExit(r);
    return;
  }
  if (cmd === "resume") {
    process.exitCode = await resumeObjectiveCommand(Number(arg), flags);
    return;
  }
  if (cmd === "start" || cmd === "stop" || cmd === "restart") {
    process.exitCode = await haltObjectiveCommand(cmd, Number(arg), flags);
    return;
  }
  if (cmd === "issue") {
    process.exitCode = await issueForSession(Number(arg), flags);
    return;
  }
  if (cmd === "deliver") {
    process.exitCode = await deliver(Number(arg), flags);
    return;
  }
  if (cmd === "handover-dir") {
    process.exitCode = await handoverDirForSession(Number(arg), flags);
    return;
  }
  if (cmd === "handover") {
    process.exitCode = await handoverForPerson(Number(arg), flags);
    return;
  }
  if (cmd === "post-review") {
    process.exitCode = await postFindings(Number(arg), file, flags);
    return;
  }
  if (cmd === "review") {
    const local = await new Local(flags).init();
    local.solo = "review";
    let task = null;
    local.stopOnSignals(() => task);
    task = local.reviewToEnd(Number(arg), { wait: !!flags.wait, resumeWith: whereFlags(flags, local) });
    process.exitCode = runExit(await task);
    return;
  }
  if (cmd === "wait") {
    process.exitCode = await waitForQueue(flags);
    return;
  }
  if (cmd === "accept-merge") {
    process.exitCode = await acceptMergeCommand(Number(arg), flags);
    return;
  }
  if (cmd === "file-issue") {
    process.exitCode = await fileIssueCommand(flags);
    return;
  }
  if (cmd === "file-plan") {
    process.exitCode = await filePlanCommand(arg, flags);
    return;
  }
  if (cmd === "report") {
    process.exitCode = await reportCommand(flags);
    return;
  }
  if (cmd === "status") {
    process.exitCode = await statusCommand(flags);
    return;
  }
  if (cmd === "zone") {
    process.stdout.write(`${zoneMarker(timeZoneName(machineZone()) ?? "UTC")}\n`);
    return;
  }
  if (cmd === "hold") {
    process.exitCode = await holdCommand(flags);
    return;
  }
  if (cmd === "doctor") {
    process.exitCode = doctorCommand(flags);
    return;
  }
  if (cmd === "token") {
    process.exitCode = await tokenSet(flags);
    return;
  }
  if (cmd === "serve") await (await new Local(flags).init({ serve: true })).serve({ once: !!flags.once, intervalMs: (flags.interval ?? 30) * 1000 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`[pendulum] local: ${e.message}\n`);
    // Right after a switch to a new pinned release (restartOn): say so, and how to go back.
    if (SWITCHED_FROM) process.stderr.write(`[pendulum] local: serve stopped at the start of the release it switched to, ${PLUGIN_ROOT}, from ${SWITCHED_FROM}; start serve from ${join(SWITCHED_FROM, "bin", "pendulum")} to run that one again\n`);
    process.exit(1);
  });
}
